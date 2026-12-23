#!/usr/bin/env node
/**
 * db:rotate-encryption-keys
 *
 * Re-encrypt database rows from an old key version to the current key.
 *
 * Usage:
 *   node scripts/rotate-encryption-keys.mjs --model=User --fields=recoverySecret
 *   node scripts/rotate-encryption-keys.mjs --model=WebhookSubscription --fields=secret
 *
 * Required environment variables:
 *   DATABASE_ENCRYPTION_KEY        New (current) key, hex-encoded 32 bytes.
 *   DATABASE_ENCRYPTION_KEY_ID     Numeric id for the new key (e.g. "2").
 *   DATABASE_ENCRYPTION_KEY_RING   JSON map that includes the OLD key(s),
 *                                  e.g. '{"1":"<old-hex-key>","2":"<new-hex-key>"}'.
 *   DATABASE_URL                   PostgreSQL connection string.
 *
 * The script:
 *   1. Pages through every row of the target model.
 *   2. For each row where the target field starts with the OLD key version
 *      prefix (or has the bare legacy format), decrypts and re-encrypts to
 *      the current key.
 *   3. Writes the updated value back with a targeted UPDATE so only changed
 *      rows are touched.
 *   4. Prints a progress summary and exits non-zero on any error.
 *
 * The script is idempotent: rows already encrypted with the current key are
 * skipped.
 */

import 'dotenv/config';
import { parseArgs } from 'node:util';
import pkg from '@prisma/client';
const { PrismaClient } = pkg;
import {
  getKeyRing,
  reencryptValue,
  parseCiphertext,
  formatCiphertext,
} from '../src/db/encryption.js';

// ── CLI arg parsing ────────────────────────────────────────────────────────────

const { values: args } = parseArgs({
  options: {
    model:     { type: 'string' },
    fields:    { type: 'string' },
    batchSize: { type: 'string', default: '100' },
    dryRun:    { type: 'boolean', default: false },
    resume:    { type: 'boolean', default: true },
  },
});

if (!args.model || !args.fields) {
  console.error('Usage: node scripts/rotate-encryption-keys.mjs --model=<Model> --fields=<field1,field2>');
  process.exit(1);
}

const MODEL      = args.model;
const FIELDS     = args.fields.split(',').map((f) => f.trim());
const BATCH_SIZE = parseInt(args.batchSize, 10);
const DRY_RUN    = args.dryRun;
const RESUME     = args.resume;

// ── Checkpoint helpers ─────────────────────────────────────────────────────────

/**
 * Load the last committed checkpoint for this model/field/target key, if any.
 * Returns the lastProcessedId (or null) and the checkpoint row id.
 */
async function loadCheckpoint(prisma, field, targetKeyVersion) {
  const row = await prisma.keyRotationCheckpoint.findFirst({
    where: { model: MODEL, field, targetKeyVersion },
    orderBy: { updatedAt: 'desc' },
  });
  return row ?? null;
}

/**
 * Upsert the checkpoint for this model/field/target key after a batch commits.
 */
async function saveCheckpoint(prisma, field, targetKeyVersion, lastProcessedId, status) {
  const existing = await prisma.keyRotationCheckpoint.findFirst({
    where: { model: MODEL, field, targetKeyVersion },
    orderBy: { updatedAt: 'desc' },
  });

  if (existing) {
    return prisma.keyRotationCheckpoint.update({
      where: { id: existing.id },
      data: { lastProcessedId, status, updatedAt: new Date() },
    });
  }

  return prisma.keyRotationCheckpoint.create({
    data: {
      model: MODEL,
      field,
      targetKeyVersion,
      lastProcessedId,
      status,
    },
  });
}

// ── Main ───────────────────────────────────────────────────────────────────────

const prisma = new PrismaClient();

async function main() {
  const keyRing = getKeyRing();
  const { currentKeyId } = keyRing;
  const currentPrefix = formatCiphertext(currentKeyId, '').slice(0, -1);
  const targetKeyVersion = String(currentKeyId);

  console.log(`\nKey rotation — model: ${MODEL}, fields: ${FIELDS.join(', ')}`);
  console.log(`Current key id: ${currentKeyId}  |  dry-run: ${DRY_RUN}  |  resume: ${RESUME}\n`);

  const modelClient = prisma[MODEL.charAt(0).toLowerCase() + MODEL.slice(1)];
  if (!modelClient) {
    throw new Error(`Prisma model "${MODEL}" not found. Check --model spelling.`);
  }

  let processed = 0;
  let skipped = 0;
  let rotated = 0;
  let errors = 0;

  // Resume from the last committed checkpoint per field, if enabled.
  const cursors = {};
  for (const field of FIELDS) {
    let lastId = null;
    if (RESUME) {
      const cp = await loadCheckpoint(prisma, field, targetKeyVersion);
      if (cp && cp.lastProcessedId != null) {
        lastId = cp.lastProcessedId;
        console.log(`  Resuming field ${field} from checkpoint id=${lastId} (status=${cp.status})`);
      }
    }
    cursors[field] = lastId;
  }

  // Process each field independently so checkpoints are per-field and resumable.
  for (const field of FIELDS) {
    let cursor = cursors[field];

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const rows = await modelClient.findMany({
        take: BATCH_SIZE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        select: { id: true, [field]: true },
        orderBy: { id: 'asc' },
      });

      if (rows.length === 0) break;

      // Build the batch of updates up front so a single failure aborts the batch.
      const batchUpdates = [];
      for (const row of rows) {
        processed++;
        const value = row[field];
        if (!value || typeof value !== 'string') continue;

        // Inspect the version tag without decrypting. Unknown versions are
        // rejected explicitly by parseCiphertext so we never silently skip or
        // corrupt a row encrypted with a key we do not know about.
        let parsed;
        try {
          parsed = parseCiphertext(value);
        } catch (err) {
          console.error(`  ERROR row ${row.id} field ${field}: ${err.message}`);
          errors++;
          throw new Error(
            `Batch aborted at row ${row.id} field ${field}: ${err.message}`
          );
        }

        if (parsed.keyVersion === currentKeyId) {
          skipped++;
          continue; // already on the current key
        }

        try {
          // Decrypts with the key identified by the tag (or the legacy key for
          // untagged values) and re-encrypts with the current key version.
          const { ciphertext, keyVersion } = reencryptValue(value, keyRing);
          batchUpdates.push({
            id: row.id,
            data: {
              [field]: ciphertext,
              [`${field}KeyVersion`]: keyVersion,
            },
          });
          rotated++;
        } catch (err) {
          console.error(`  ERROR row ${row.id} field ${field}: ${err.message}`);
          errors++;
          // Abort the whole batch: roll back and leave checkpoint at last commit.
          throw new Error(
            `Batch aborted at row ${row.id} field ${field}: ${err.message}`
          );
        }
      }

      const lastId = rows[rows.length - 1].id;

      if (!DRY_RUN && batchUpdates.length > 0) {
        // Apply all updates for this batch atomically, then advance the checkpoint.
        await prisma.$transaction(async (tx) => {
          for (const u of batchUpdates) {
            await tx[MODEL.charAt(0).toLowerCase() + MODEL.slice(1)].update({
              where: { id: u.id },
              data: u.data,
            });
          }
          await saveCheckpoint(tx, field, targetKeyVersion, lastId, 'in_progress');
        });
      } else if (!DRY_RUN) {
        // Nothing to write for this batch, but still advance the checkpoint so
        // a resumed run does not re-scan already-current rows.
        await saveCheckpoint(prisma, field, targetKeyVersion, lastId, 'in_progress');
      }

      cursor = lastId;

      process.stdout.write(
        `\r  field=${field}  processed=${processed}  rotated=${rotated}  skipped=${skipped}  errors=${errors}`
      );
    }

    if (!DRY_RUN) {
      await saveCheckpoint(prisma, field, targetKeyVersion, cursor, 'completed');
    }
  }

  console.log('\n\nDone.');
  if (DRY_RUN) console.log('(dry-run — no rows were written)');
  if (errors === 0 && rotated > 0) {
    console.log(
      `All rows for ${MODEL}.${FIELDS.join(',')} are now tagged with key version ${currentKeyId}. ` +
        'Older keys can be retired from DATABASE_ENCRYPTION_KEY_RING once verified.'
    );
  }
  if (errors > 0) {
    console.error(`\n${errors} error(s) encountered. Review output above.`);
    process.exit(1);
  }
}

main()
  .catch((err) => {
    console.error('\nFatal:', err.message);
    console.error('Current batch was rolled back; checkpoint left at last committed batch.');
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
