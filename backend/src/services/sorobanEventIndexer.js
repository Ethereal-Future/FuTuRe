'use strict';

/**
 * Soroban contract event indexer.
 *
 * Polls the Soroban RPC `getEvents` method starting from a persisted checkpoint
 * (lastLedger / lastCursor), decodes ScVal event payloads into normalized JSON,
 * and persists them into PostgreSQL via Prisma. Event batches and the updated
 * checkpoint are written inside a single transaction so that restarts never
 * drop events. Writes are idempotent via an upsert on the
 * (ledger, txHash, eventIndex) unique key.
 */

const { xdr, scValToNative, Address } = require('@stellar/stellar-sdk');

const prisma = require('../config/prisma');
const logger = require('../utils/logger');
const sorobanServer = require('../utils/sorobanServer');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const DEFAULT_POLL_INTERVAL_MS = Number(process.env.SOROBAN_EVENT_POLL_INTERVAL_MS || 5000);
const DEFAULT_BATCH_LIMIT = Number(process.env.SOROBAN_EVENT_BATCH_LIMIT || 100);
const DEFAULT_MAX_PAGES_PER_POLL = Number(process.env.SOROBAN_EVENT_MAX_PAGES || 20);
const DEFAULT_MAX_RETRIES = Number(process.env.SOROBAN_EVENT_MAX_RETRIES || 5);
const DEFAULT_RETRY_BASE_MS = Number(process.env.SOROBAN_EVENT_RETRY_BASE_MS || 500);
const DEFAULT_RETRY_MAX_MS = Number(process.env.SOROBAN_EVENT_RETRY_MAX_MS || 30000);
const DEFAULT_START_LEDGER = Number(process.env.SOROBAN_EVENT_START_LEDGER || 0);
const CHECKPOINT_KEY = process.env.SOROBAN_EVENT_CHECKPOINT_KEY || 'soroban_event_indexer';

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let pollTimer = null;
let isPolling = false;
let isRunning = false;
let inMemoryCheckpoint = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientRpcError(err) {
  if (!err) return false;
  const message = String(err.message || err).toLowerCase();
  const transientPatterns = [
    'timeout',
    'timed out',
    'econnreset',
    'econnrefused',
    'enotfound',
    'socket hang up',
    'network',
    'rate limit',
    'too many requests',
    '429',
    '502',
    '503',
    '504',
    'temporarily unavailable',
    'service unavailable',
    'circuit',
    'breaker',
    'fetch failed',
  ];
  return transientPatterns.some((pattern) => message.includes(pattern));
}

async function withRetry(fn, { maxRetries = DEFAULT_MAX_RETRIES, baseMs = DEFAULT_RETRY_BASE_MS, maxMs = DEFAULT_RETRY_MAX_MS } = {}) {
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt += 1;
      if (attempt > maxRetries || !isTransientRpcError(err)) {
        throw err;
      }
      const delay = Math.min(maxMs, baseMs * Math.pow(2, attempt - 1));
      const jitter = Math.floor(Math.random() * Math.min(250, delay));
      logger.warn(
        `[sorobanEventIndexer] transient RPC error (attempt ${attempt}/${maxRetries}), retrying in ${delay + jitter}ms: ${err.message}`
      );
      await sleep(delay + jitter);
    }
  }
}

/**
 * Resolve the Soroban RPC server instance from the shared helper module.
 * Supports several common export shapes so the indexer keeps working
 * regardless of how the helper is wired.
 */
function getSorobanServer() {
  if (!sorobanServer) {
    throw new Error('sorobanServer helper module is not available');
  }
  if (typeof sorobanServer.getServer === 'function') {
    return sorobanServer.getServer();
  }
  if (typeof sorobanServer.getSorobanServer === 'function') {
    return sorobanServer.getSorobanServer();
  }
  if (sorobanServer.server) {
    return sorobanServer.server;
  }
  if (typeof sorobanServer.getEvents === 'function') {
    return sorobanServer;
  }
  return sorobanServer;
}

/**
 * Invoke `getEvents` on the Soroban RPC server, going through the shared
 * circuit-breaker helper when available.
 */
async function callGetEvents(params) {
  const server = getSorobanServer();

  const invoke = async () => {
    if (typeof server.getEvents === 'function') {
      return server.getEvents(params);
    }
    if (typeof sorobanServer.getEvents === 'function') {
      return sorobanServer.getEvents(params);
    }
    throw new Error('Soroban server does not expose getEvents');
  };

  if (typeof sorobanServer.withCircuitBreaker === 'function') {
    return sorobanServer.withCircuitBreaker(invoke);
  }
  if (typeof sorobanServer.executeWithCircuitBreaker === 'function') {
    return sorobanServer.executeWithCircuitBreaker(invoke);
  }
  return invoke();
}

// ---------------------------------------------------------------------------
// ScVal decoding
// ---------------------------------------------------------------------------

function decodeScValToJson(scVal) {
  if (scVal === undefined || scVal === null) {
    return null;
  }

  try {
    // Accept base64 XDR strings, xdr.ScVal instances, or already-decoded values.
    let value = scVal;
    if (typeof scVal === 'string') {
      value = xdr.ScVal.fromXDR(scVal, 'base64');
    }

    if (value && typeof value.switch === 'function') {
      const native = scValToNative(value);
      return normalizeNativeValue(native);
    }

    return normalizeNativeValue(value);
  } catch (err) {
    logger.debug(`[sorobanEventIndexer] ScVal decode failed, falling back to raw XDR: ${err.message}`);
    return fallbackRawXdr(scVal);
  }
}

function fallbackRawXdr(scVal) {
  try {
    if (typeof scVal === 'string') {
      return { __rawXdr: scVal };
    }
    if (scVal && typeof scVal.toXDR === 'function') {
      return { __rawXdr: scVal.toXDR('base64') };
    }
    return { __rawXdr: String(scVal) };
  } catch (err) {
    return { __rawXdr: null, __decodeError: err.message };
  }
}

function normalizeNativeValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString('base64');
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64');
  }
  if (Array.isArray(value)) {
    return value.map(normalizeNativeValue);
  }
  if (typeof value === 'object') {
    // Address-like objects
    if (typeof value.toString === 'function' && value.constructor && value.constructor.name === 'Address') {
      try {
        return value.toString();
      } catch (_) {
        /* fall through */
      }
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = normalizeNativeValue(v);
    }
    return out;
  }
  return String(value);
}

function decodeTopics(topics) {
  if (!Array.isArray(topics)) return [];
  return topics.map((topic) => decodeScValToJson(topic));
}

function decodeValue(value) {
  return decodeScValToJson(value);
}

/**
 * Extract a human-readable topic name (first topic) for filtering.
 */
function extractTopicName(decodedTopics) {
  if (!Array.isArray(decodedTopics) || decodedTopics.length === 0) return null;
  const first = decodedTopics[0];
  if (typeof first === 'string') return first;
  if (first && typeof first === 'object') {
    if (typeof first.symbol === 'string') return first.symbol;
    if (typeof first.__rawXdr === 'string') return first.__rawXdr;
  }
  return null;
}

/**
 * Normalize a single raw event returned by `getEvents` into a DB row.
 */
function normalizeEvent(rawEvent, fallbackLedger) {
  const ledger = Number(
    rawEvent.ledger ?? rawEvent.ledgerSequence ?? rawEvent.ledgerCloseTime ?? fallbackLedger ?? 0
  );
  const txHash = rawEvent.txHash || rawEvent.transactionHash || rawEvent.tx_hash || '';
  const eventIndex = Number(
    rawEvent.eventIndex ?? rawEvent.index ?? rawEvent.event_index ?? 0
  );

  const rawTopics = rawEvent.topic ?? rawEvent.topics ?? [];
  const rawValue = rawEvent.value ?? rawEvent.data ?? null;

  const decodedTopics = decodeTopics(rawTopics);
  const decodedValue = decodeValue(rawValue);

  const contractId =
    rawEvent.contractId ||
    rawEvent.contract_id ||
    (rawEvent.contract && (rawEvent.contract.contractId || rawEvent.contract.id)) ||
    null;

  const topicName = extractTopicName(decodedTopics);

  return {
    ledger,
    txHash,
    eventIndex,
    contractId: contractId ? String(contractId) : null,
    topicName,
    topics: decodedTopics,
    value: decodedValue,
    rawTopics: rawTopics.map((t) => (typeof t === 'string' ? t : safeToXdr(t))),
    rawValue: typeof rawValue === 'string' ? rawValue : safeToXdr(rawValue),
    ledgerClosedAt: rawEvent.ledgerClosedAt ? new Date(rawEvent.ledgerClosedAt) : null,
    inSuccessfulContractCall:
      rawEvent.inSuccessfulContractCall !== undefined
        ? Boolean(rawEvent.inSuccessfulContractCall)
        : true,
  };
}

function safeToXdr(val) {
  try {
    if (val === null || val === undefined) return null;
    if (typeof val === 'string') return val;
    if (typeof val.toXDR === 'function') return val.toXDR('base64');
    return null;
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Checkpoint persistence
// ---------------------------------------------------------------------------

async function loadCheckpoint() {
  if (inMemoryCheckpoint) return inMemoryCheckpoint;

  try {
    if (prisma.sorobanEventCheckpoint && typeof prisma.sorobanEventCheckpoint.findUnique === 'function') {
      const row = await prisma.sorobanEventCheckpoint.findUnique({
        where: { key: CHECKPOINT_KEY },
      });
      if (row) {
        inMemoryCheckpoint = {
          lastLedger: Number(row.lastLedger ?? DEFAULT_START_LEDGER),
          lastCursor: row.lastCursor || null,
        };
        return inMemoryCheckpoint;
      }
    }
  } catch (err) {
    logger.warn(`[sorobanEventIndexer] failed to load checkpoint: ${err.message}`);
  }

  inMemoryCheckpoint = {
    lastLedger: DEFAULT_START_LEDGER,
    lastCursor: null,
  };
  return inMemoryCheckpoint;
}

function buildCheckpointUpsert(checkpoint) {
  if (!prisma.sorobanEventCheckpoint || typeof prisma.sorobanEventCheckpoint.upsert !== 'function') {
    return null;
  }
  return prisma.sorobanEventCheckpoint.upsert({
    where: { key: CHECKPOINT_KEY },
    create: {
      key: CHECKPOINT_KEY,
      lastLedger: checkpoint.lastLedger,
      lastCursor: checkpoint.lastCursor,
    },
    update: {
      lastLedger: checkpoint.lastLedger,
      lastCursor: checkpoint.lastCursor,
    },
  });
}

// ---------------------------------------------------------------------------
// Event persistence
// ---------------------------------------------------------------------------

async function persistBatch(events, checkpoint) {
  const rows = events.map((e) => normalizeEvent(e));

  const writeEvents = async (tx) => {
    const model = tx.sorobanEvent || tx.sorobanContractEvent || tx.contractEvent;
    if (!model) {
      throw new Error('Prisma model for Soroban events is not available');
    }

    for (const row of rows) {
      await model.upsert({
        where: {
          ledger_txHash_eventIndex: {
            ledger: row.ledger,
            txHash: row.txHash,
            eventIndex: row.eventIndex,
          },
        },
        create: row,
        update: {
          contractId: row.contractId,
          topicName: row.topicName,
          topics: row.topics,
          value: row.value,
          rawTopics: row.rawTopics,
          rawValue: row.rawValue,
          ledgerClosedAt: row.ledgerClosedAt,
          inSuccessfulContractCall: row.inSuccessfulContractCall,
        },
      });
    }

    const checkpointModel = tx.sorobanEventCheckpoint;
    if (checkpointModel && typeof checkpointModel.upsert === 'function') {
      await checkpointModel.upsert({
        where: { key: CHECKPOINT_KEY },
        create: {
          key: CHECKPOINT_KEY,
          lastLedger: checkpoint.lastLedger,
          lastCursor: checkpoint.lastCursor,
        },
        update: {
          lastLedger: checkpoint.lastLedger,
          lastCursor: checkpoint.lastCursor,
        },
      });
    }
  };

  if (typeof prisma.$transaction === 'function') {
    await prisma.$transaction(async (tx) => writeEvents(tx));
  } else {
    await writeEvents(prisma);
  }

  inMemoryCheckpoint = { ...checkpoint };
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

/**
 * Detect whether the RPC window has advanced past our checkpoint, meaning we
 * may have missed ledgers. Returns true when a re-scan from lastLedger is
 * required.
 */
function detectGap(latestLedger, checkpoint) {
  if (!latestLedger || !checkpoint) return false;
  // If the RPC's latest ledger is far ahead of our checkpoint and we have no
  // cursor to resume from, we must re-scan from lastLedger.
  if (!checkpoint.lastCursor && latestLedger > checkpoint.lastLedger + DEFAULT_BATCH_LIMIT) {
    return true;
  }
  return false;
}

async function pollOnce() {
  if (isPolling) {
    logger.debug('[sorobanEventIndexer] poll already in progress, skipping');
    return { skipped: true };
  }
  isPolling = true;

  let totalProcessed = 0;
  let pages = 0;

  try {
    const checkpoint = await loadCheckpoint();
    let cursor = checkpoint.lastCursor;
    let lastLedger = checkpoint.lastLedger;

    // Determine the current RPC ledger to detect gaps.
    let latestLedger = null;
    try {
      const health = await withRetry(() => callGetEvents({
        startLedger: Math.max(1, lastLedger || 1),
        limit: 1,
        cursor: cursor || undefined,
      }));
      if (health && health.latestLedger) {
        latestLedger = Number(health.latestLedger);
      }
    } catch (err) {
      logger.debug(`[sorobanEventIndexer] could not determine latest ledger: ${err.message}`);
    }

    if (detectGap(latestLedger, { lastLedger, lastCursor: cursor })) {
      logger.warn(
        `[sorobanEventIndexer] gap detected (latestLedger=${latestLedger}, checkpoint=${lastLedger}); re-scanning from lastLedger`
      );
      cursor = null;
    }

    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (pages >= DEFAULT_MAX_PAGES_PER_POLL) {
        logger.debug('[sorobanEventIndexer] reached max pages per poll, yielding');
        break;
      }

      const params = {
        limit: DEFAULT_BATCH_LIMIT,
      };
      if (cursor) {
        params.cursor = cursor;
      } else {
        params.startLedger = Math.max(1, lastLedger || 1);
      }

      const response = await withRetry(() => callGetEvents(params));

      const events = (response && (response.events || response.result?.events)) || [];
      const nextCursor = response && (response.cursor || response.result?.cursor);
      const responseLatestLedger = response && (response.latestLedger || response.result?.latestLedger);

      if (events.length === 0) {
        // Advance checkpoint to the latest ledger if we know it.
        if (responseLatestLedger && Number(responseLatestLedger) > lastLedger) {
          lastLedger = Number(responseLatestLedger);
          await persistBatch([], { lastLedger, lastCursor: nextCursor || cursor });
        }
        break;
      }

      // Compute the highest ledger in this batch.
      let batchMaxLedger = lastLedger;
      for (const ev of events) {
        const l = Number(ev.ledger ?? ev.ledgerSequence ?? 0);
        if (l > batchMaxLedger) batchMaxLedger = l;
      }

      const newCheckpoint = {
        lastLedger: batchMaxLedger,
        lastCursor: nextCursor || cursor || null,
      };

      await persistBatch(events, newCheckpoint);

      totalProcessed += events.length;
      lastLedger = batchMaxLedger;
      cursor = newCheckpoint.lastCursor;
      pages += 1;

      if (!nextCursor) {
        break;
      }
    }

    return { processed: totalProcessed, pages };
  } catch (err) {
    logger.error(`[sorobanEventIndexer] poll failed: ${err.message}`);
    throw err;
  } finally {
    isPolling = false;
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function startSorobanEventIndexer(options = {}) {
  if (isRunning) {
    logger.warn('[sorobanEventIndexer] already running');
    return;
  }

  const intervalMs = options.intervalMs || DEFAULT_POLL_INTERVAL_MS;
  isRunning = true;

  const tick = async () => {
    if (!isRunning) return;
    try {
      await pollOnce();
    } catch (err) {
      logger.error(`[sorobanEventIndexer] tick error: ${err.message}`);
    }
    if (isRunning) {
      pollTimer = setTimeout(tick, intervalMs);
    }
  };

  logger.info(`[sorobanEventIndexer] starting (interval=${intervalMs}ms)`);
  // Kick off immediately.
  tick();
}

function stopSorobanEventIndexer() {
  isRunning = false;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  logger.info('[sorobanEventIndexer] stopped');
}

// ---------------------------------------------------------------------------
// Query helper
// ---------------------------------------------------------------------------

/**
 * Query indexed contract events.
 *
 * @param {Object} params
 * @param {string} [params.contractId]
 * @param {number} [params.fromLedger]
 * @param {number} [params.toLedger]
 * @param {string} [params.topic]
 * @param {number} [params.limit]
 * @param {string} [params.cursor]
 * @returns {Promise<{ events: Array, nextCursor: string|null }>}
 */
async function getContractEvents({
  contractId,
  fromLedger,
  toLedger,
  topic,
  limit = 100,
  cursor,
} = {}) {
  const model = prisma.sorobanEvent || prisma.sorobanContractEvent || prisma.contractEvent;
  if (!model || typeof model.findMany !== 'function') {
    throw new Error('Prisma model for Soroban events is not available');
  }

  const take = Math.min(Math.max(Number(limit) || 100, 1), 1000);

  const where = {};
  if (contractId) where.contractId = String(contractId);
  if (fromLedger !== undefined || toLedger !== undefined) {
    where.ledger = {};
    if (fromLedger !== undefined) where.ledger.gte = Number(fromLedger);
    if (toLedger !== undefined) where.ledger.lte = Number(toLedger);
  }
  if (topic) where.topicName = String(topic);

  // Cursor-based pagination using the composite ordering key.
  if (cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8'));
      where.OR = [
        { ledger: { gt: decoded.ledger } },
        { ledger: decoded.ledger, txHash: { gt: decoded.txHash } },
        {
          ledger: decoded.ledger,
          txHash: decoded.txHash,
          eventIndex: { gt: decoded.eventIndex },
        },
      ];
    } catch (err) {
      logger.warn(`[sorobanEventIndexer] invalid cursor: ${err.message}`);
    }
  }

  const events = await model.findMany({
    where,
    orderBy: [
      { ledger: 'asc' },
      { txHash: 'asc' },
      { eventIndex: 'asc' },
    ],
    take: take + 1,
  });

  let nextCursor = null;
  let page = events;
  if (events.length > take) {
    page = events.slice(0, take);
    const last = page[page.length - 1];
    nextCursor = Buffer.from(
      JSON.stringify({
        ledger: last.ledger,
        txHash: last.txHash,
        eventIndex: last.eventIndex,
      })
    ).toString('base64');
  }

  return { events: page, nextCursor };
}

module.exports = {
  startSorobanEventIndexer,
  stopSorobanEventIndexer,
  pollOnce,
  getContractEvents,
  // Exported for testing / reuse
  decodeScValToJson,
  normalizeEvent,
  loadCheckpoint,
};