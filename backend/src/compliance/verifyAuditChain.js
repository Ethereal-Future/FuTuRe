import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

/**
 * Compute the chained hash for a compliance audit log entry.
 *
 * currentHash = sha256(prevHash + eventType + userId + JSON.stringify(metadata) + createdAt)
 *
 * This mirrors the hashing performed when entries are appended in
 * complianceAudit.js so that the chain can be independently verified.
 */
export function computeAuditHash({ prevHash, eventType, userId, metadata, createdAt }) {
  const payload =
    (prevHash || '') +
    eventType +
    userId +
    JSON.stringify(metadata ?? null) +
    new Date(createdAt).toISOString();

  return crypto.createHash('sha256').update(payload).digest('hex');
}

/**
 * Traverse the compliance audit log chain from genesis to latest and verify
 * that every entry's stored currentHash matches the recomputed hash and that
 * prevHash correctly links to the previous entry.
 *
 * Detects:
 *  - mutated rows (recomputed hash != stored currentHash)
 *  - deleted rows (broken prevHash linkage)
 *  - reordered rows (broken linkage / timestamp ordering)
 *
 * @returns {{ valid: boolean, checked: number, errors: Array<object>, firstFailure: object|null }}
 */
export async function verifyAuditChain() {
  const entries = await prisma.complianceAuditLog.findMany({
    orderBy: { createdAt: 'asc' },
  });

  const errors = [];
  let expectedPrevHash = null;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const previousEntry = i > 0 ? entries[i - 1] : null;

    // Verify linkage to the previous entry (genesis has no prevHash).
    if (i === 0) {
      if (entry.prevHash) {
        errors.push({
          id: entry.id,
          index: i,
          type: 'GENESIS_PREV_HASH',
          reason: 'genesis entry has a non-null prevHash',
          expectedPrevHash: null,
          actualPrevHash: entry.prevHash,
          expectedHash: null,
          storedHash: entry.currentHash,
          gap: null,
        });
      }
    } else if (entry.prevHash !== expectedPrevHash) {
      errors.push({
        id: entry.id,
        index: i,
        type: 'BROKEN_LINK',
        reason: 'prevHash does not match previous entry currentHash (possible deletion or reorder)',
        expectedPrevHash,
        actualPrevHash: entry.prevHash,
        expectedHash: expectedPrevHash,
        storedHash: entry.prevHash,
        gap: {
          afterId: previousEntry?.id ?? null,
          beforeId: entry.id,
          afterIndex: i - 1,
          beforeIndex: i,
        },
      });
    }

    // Recompute the hash and compare against the stored value.
    const recomputed = computeAuditHash({
      prevHash: entry.prevHash,
      eventType: entry.eventType,
      userId: entry.userId,
      metadata: entry.metadata,
      createdAt: entry.createdAt,
    });

    if (recomputed !== entry.currentHash) {
      errors.push({
        id: entry.id,
        index: i,
        type: 'HASH_MISMATCH',
        reason: 'currentHash mismatch (entry has been mutated)',
        expectedPrevHash,
        actualPrevHash: entry.prevHash,
        expectedHash: recomputed,
        storedHash: entry.currentHash,
        gap: previousEntry ? { afterId: previousEntry.id, beforeId: entry.id, afterIndex: i - 1, beforeIndex: i } : null,
      });
    }

    expectedPrevHash = entry.currentHash;
  }

  const firstFailure = errors.length > 0
    ? {
        index: errors[0].index,
        id: errors[0].id,
        expectedHash: errors[0].expectedHash,
        storedHash: errors[0].storedHash,
        reason: errors[0].reason,
        gap: errors[0].gap ?? null,
      }
    : null;

  return {
    valid: errors.length === 0,
    checked: entries.length,
    errors,
    firstFailure,
  };
}

async function main() {
  try {
    const result = await verifyAuditChain();
    const summary = {
      valid: result.valid,
      checked: result.checked,
      errorCount: result.errors.length,
      firstFailure: result.firstFailure,
      errors: result.errors,
    };

    if (result.valid) {
      console.log(JSON.stringify(summary, null, 2));
      process.exitCode = 0;
    } else {
      console.error(JSON.stringify(summary, null, 2));
      process.exitCode = 1;
    }
  } catch (err) {
    const summary = {
      valid: false,
      checked: 0,
      errorCount: 1,
      firstFailure: null,
      errors: [{ reason: err?.message || String(err) }],
    };
    console.error(JSON.stringify(summary, null, 2));
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
