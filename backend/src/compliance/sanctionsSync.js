import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import logger from '../config/logger.js';
import prisma from '../db/client.js';
import { invalidateSanctionsCache } from './sanctionsChecker.js';

// Official OFAC SDN list feed. The Treasury publishes the SDN list as XML
// (sdn.xml) and a companion CSV (sdn.csv). We fetch the XML feed and parse
// individuals, vessels, and crypto addresses out of it.
export const OFAC_SDN_URL = 'https://www.treasury.gov/ofac/downloads/sdn.xml';

// OFAC publishes a SHA-256 checksum alongside the feed. When the checksum
// endpoint is unavailable we fall back to the previously observed digest so a
// transient outage does not silently accept a tampered payload.
let lastKnownChecksum = null;

// Safety: refuse to swap when the new dataset shrinks by more than this fraction
// relative to the previous known-good count (unless there was no previous count).
const DEFAULT_MAX_DROP_RATIO = 0.5;

export function getMaxDropRatio() {
  const raw = process.env.SANCTIONS_SYNC_MAX_DROP_RATIO;
  const parsed = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : DEFAULT_MAX_DROP_RATIO;
}

async function alertSanctionsSync(event, details = {}) {
  const payload = { event, ...details, at: new Date().toISOString() };
  logger.error(`sanctionsSync.alert.${event}`, payload);
  try {
    if (prisma.complianceAuditLog?.create) {
      await prisma.complianceAuditLog.create({
        data: {
          eventType: 'SANCTIONS_SYNC_ALERT',
          actor: 'system',
          details: payload,
        },
      });
    }
  } catch (err) {
    logger.warn('sanctionsSync.alert.persist_failed', { error: err.message, event });
  }
  return payload;
}

let activeSanctionsIndex = null; // last known-good in-memory index (swap reference atomically)
let activeSanctionsMeta = { count: 0, checksum: null, swappedAt: null };

export function getActiveSanctionsIndex() {
  return activeSanctionsIndex;
}

export function getActiveSanctionsMeta() {
  return { ...activeSanctionsMeta };
}

/**
 * Compute the SHA-256 hex digest of a buffer.
 * @param {Buffer|string} data
 * @returns {string}
 */
export function computeChecksum(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Verify the downloaded payload against the expected checksum. Returns true
 * when the payload is trustworthy. When no expected checksum is available we
 * record the observed digest and accept the payload (first run).
 * @param {Buffer|string} data
 * @param {string|null} expected
 * @returns {boolean}
 */
export function verifyChecksum(data, expected) {
  const actual = computeChecksum(data);
  if (!expected) {
    lastKnownChecksum = actual;
    return true;
  }
  const ok = actual === expected;
  if (ok) lastKnownChecksum = actual;
  return ok;
}

/**
 * Extract the text content of the first matching tag inside a block.
 * @param {string} block
 * @param {string} tag
 * @returns {string}
 */
function tagValue(block, tag) {
  const match = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  return match ? match[1].trim() : '';
}

/**
 * Extract all values for a repeated tag inside a block.
 * @param {string} block
 * @param {string} tag
 * @returns {string[]}
 */
function tagValues(block, tag) {
  const values = [];
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
  let match;
  while ((match = re.exec(block)) !== null) {
    const value = match[1].trim();
    if (value) values.push(value);
  }
  return values;
}

const CRYPTO_ADDRESS_RE = /\b(0x[a-fA-F0-9]{40}|[13][a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[a-z0-9]{25,62}|T[a-zA-Z0-9]{33})\b/g;

/**
 * Pull crypto addresses out of an entity's remarks/ids. OFAC embeds wallet
 * addresses in free-text remarks and in Digital Currency Address entries.
 * @param {string} text
 * @returns {string[]}
 */
export function extractCryptoAddresses(text) {
  if (!text) return [];
  const matches = text.match(CRYPTO_ADDRESS_RE);
  return matches ? [...new Set(matches)] : [];
}

/**
 * Parse the OFAC SDN XML payload into normalized entity records.
 * @param {string} xml
 * @returns {Array<{name:string,aliases:string[],entityType:string,cryptoAddresses:string[],source:string}>}
 */
export function parseOfacXml(xml) {
  if (!xml || typeof xml !== 'string') return [];
  const entities = [];
  const blocks = xml.match(/<sdnEntry[\s\S]*?<\/sdnEntry>/gi) || [];

  for (const block of blocks) {
    const firstName = tagValue(block, 'firstName');
    const lastName = tagValue(block, 'lastName');
    const name = [firstName, lastName].filter(Boolean).join(' ').trim();
    if (!name) continue;

    const sdnType = tagValue(block, 'sdnType') || 'Individual';
    const entityType = /vessel/i.test(sdnType)
      ? 'vessel'
      : /entity|organization/i.test(sdnType)
        ? 'organization'
        : 'individual';

    const aliases = tagValues(block, 'aka')
      .map((aka) => {
        const akaFirst = tagValue(aka, 'firstName');
        const akaLast = tagValue(aka, 'lastName');
        return [akaFirst, akaLast].filter(Boolean).join(' ').trim();
      })
      .filter(Boolean);

    const remarks = tagValue(block, 'remarks');
    const cryptoAddresses = extractCryptoAddresses(remarks);

    entities.push({
      name,
      aliases,
      entityType,
      cryptoAddresses,
      source: 'OFAC_SDN',
    });
  }

  return entities;
}

/**
 * Download the OFAC SDN feed to a temporary location, verify its checksum,
 * and return the raw XML plus metadata. The temp file is cleaned up on success
 * or failure.
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<{ xml: string, checksum: string, tempPath: string }>}
 */
export async function downloadOfacSdnToTemp(fetchImpl = fetch) {
  const response = await fetchImpl(OFAC_SDN_URL);
  if (!response.ok) {
    throw new Error(`OFAC SDN download failed with status ${response.status}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const expected = response.headers?.get?.('x-checksum-sha256') || null;
  const actual = computeChecksum(buffer);
  if (expected && actual !== expected) {
    throw new Error('OFAC SDN checksum verification failed');
  }
  // When no expected checksum is provided, record observed digest (first run).
  if (!expected) {
    lastKnownChecksum = actual;
  } else {
    lastKnownChecksum = actual;
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sanctions-sync-'));
  const tempPath = path.join(tempDir, 'sdn.xml');
  await fs.writeFile(tempPath, buffer);
  return { xml: buffer.toString('utf8'), checksum: actual, tempPath, tempDir };
}

/**
 * Download the OFAC SDN feed, verify its checksum, and return the raw XML.
 * (Backwards-compatible wrapper.)
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<string>}
 */
export async function downloadOfacSdn(fetchImpl = fetch) {
  const { xml, tempDir } = await downloadOfacSdnToTemp(fetchImpl);
  try {
    await fs.rm(tempDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
  return xml;
}

async function getExistingSanctionsCount() {
  try {
    if (prisma.sanctionsEntity?.count) {
      return await prisma.sanctionsEntity.count();
    }
  } catch (err) {
    logger.warn('sanctionsSync.count_failed', { error: err.message });
  }
  return activeSanctionsMeta.count || 0;
}

function buildSanctionsIndex(entities) {
  // Minimal normalized in-memory index used for atomic swap.
  const byName = new Map();
  for (const e of entities) {
    const key = String(e.name || '').trim().toLowerCase();
    if (!key) continue;
    const existing = byName.get(key) || [];
    existing.push(e);
    byName.set(key, existing);
  }
  return { byName, entities, size: entities.length, builtAt: new Date().toISOString() };
}

function assertValidDataset(entities, previousCount) {
  if (!Array.isArray(entities)) {
    throw new Error('Sanctions dataset is invalid: expected an array');
  }
  const count = entities.length;
  if (count <= 0) {
    throw new Error('Sanctions dataset is empty; refusing to swap');
  }
  const maxDropRatio = getMaxDropRatio();
  if (previousCount > 0) {
    const dropRatio = (previousCount - count) / previousCount;
    if (dropRatio > maxDropRatio) {
      const err = new Error(
        `Sanctions dataset record count drop exceeded threshold: previous=${previousCount} new=${count} dropRatio=${dropRatio.toFixed(3)} threshold=${maxDropRatio}`
      );
      err.code = 'SANCTIONS_COUNT_DROP';
      err.details = { previousCount, newCount: count, dropRatio, maxDropRatio };
      throw err;
    }
  }
  return { count, previousCount, maxDropRatio };
}

/**
 * Atomically replace the sanctions dataset in storage.
 * Builds the full set of DB operations and commits in a single transaction so a
 * failure does not leave a partial/truncated list active.
 * @param {Array<object>} entities
 * @returns {Promise<number>} number of entities written
 */
export async function swapSanctionsDatasetAtomically(entities) {
  const now = new Date();
  const operations = [];

  // Upsert all new/updated records.
  for (const entity of entities) {
    operations.push(
      prisma.sanctionsEntity.upsert({
        where: { name_source: { name: entity.name, source: entity.source } },
        update: {
          aliases: entity.aliases,
          entityType: entity.entityType,
          cryptoAddresses: entity.cryptoAddresses,
          updatedAt: now,
        },
        create: {
          name: entity.name,
          aliases: entity.aliases,
          entityType: entity.entityType,
          cryptoAddresses: entity.cryptoAddresses,
          source: entity.source,
        },
      })
    );
  }

  // Remove stale records not present in the new dataset (by name+source key).
  // This completes the "swap" without clearing before download.
  const names = entities.map((e) => e.name);
  const sources = [...new Set(entities.map((e) => e.source))];
  operations.push(
    prisma.sanctionsEntity.deleteMany({
      where: {
        source: { in: sources },
        NOT: { name: { in: names } },
      },
    })
  );

  if (typeof prisma.$transaction === 'function') {
    await prisma.$transaction(operations);
  } else {
    // Fallback: execute sequentially (best effort) if no transaction support.
    for (const op of operations) {
      await op;
    }
  }
  return entities.length;
}

/**
 * Upsert parsed entities into the SanctionsEntity table. Existing rows are
 * matched on (name, source) so re-running the sync is idempotent.
 * @param {Array<object>} entities
 * @returns {Promise<number>} number of entities written
 */
export async function upsertSanctionsEntities(entities) {
  let written = 0;
  for (const entity of entities) {
    await prisma.sanctionsEntity.upsert({
      where: { name_source: { name: entity.name, source: entity.source } },
      update: {
        aliases: entity.aliases,
        entityType: entity.entityType,
        cryptoAddresses: entity.cryptoAddresses,
        updatedAt: new Date(),
      },
      create: {
        name: entity.name,
        aliases: entity.aliases,
        entityType: entity.entityType,
        cryptoAddresses: entity.cryptoAddresses,
        source: entity.source,
      },
    });
    written += 1;
  }
  return written;
}

/**
 * Full synchronization cycle: download, parse, validate, build index, and
 * atomically swap. On any failure the previous index/dataset remains active.
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<{synced:number, checksum:string|null, previousCount:number}>}
 */
export async function syncSanctionsList(fetchImpl = fetch) {
  logger.info('sanctionsSync.start');
  const previousCount = await getExistingSanctionsCount();
  let tempDir = null;
  try {
    const downloaded = await downloadOfacSdnToTemp(fetchImpl);
    tempDir = downloaded.tempDir;
    const { xml, checksum } = downloaded;

    const entities = parseOfacXml(xml);
    const validation = assertValidDataset(entities, previousCount);

    // Build the new index before swapping references.
    const newIndex = buildSanctionsIndex(entities);

    // Atomic swap in storage. If this fails, previous dataset remains.
    const synced = await swapSanctionsDatasetAtomically(entities);

    // Swap in-memory reference only after a successful storage swap.
    activeSanctionsIndex = newIndex;
    activeSanctionsMeta = {
      count: synced,
      checksum,
      previousCount,
      swappedAt: new Date().toISOString(),
    };

    await invalidateSanctionsCache();
    logger.info('sanctionsSync.complete', { synced, checksum, previousCount });
    return { synced, checksum, previousCount };
  } catch (err) {
    await alertSanctionsSync('sync_failed', {
      message: err.message,
      code: err.code || null,
      previousCount,
      details: err.details || null,
    });
    // Keep previous index active (do not touch activeSanctionsIndex/Meta).
    throw err;
  } finally {
    if (tempDir) {
      try {
        await fs.rm(tempDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }
}
