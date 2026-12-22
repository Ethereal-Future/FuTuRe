import { Keypair } from 'stellar-sdk';
import prisma from '../db/client.js';
import logger from '../config/logger.js';

const DEFAULT_CONCURRENCY = 10;
const DEFAULT_BUDGET_MS = 5000;

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;

  const worker = async () => {
    while (next < items.length) {
      const current = next++;
      results[current] = await fn(items[current], current);
    }
  };

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => worker()
  );
  await Promise.all(workers);
  return results;
}

/**
 * Validates that active PaymentStream senderSecret values are encrypted
 * and not raw Stellar secret keys. Loads streams from the shared store (DB)
 * so audits include streams opened before process start or by other instances.
 */
export async function validateStreamSecretsEncrypted(options = {}) {
  const concurrency = Number.isFinite(options.concurrency)
    ? Math.max(1, options.concurrency)
    : DEFAULT_CONCURRENCY;
  const budgetMs = Number.isFinite(options.budgetMs)
    ? Math.max(1, options.budgetMs)
    : DEFAULT_BUDGET_MS;
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;

  const streams = await prisma.paymentStream.findMany({
    where: { status: 'ACTIVE', senderSecret: { not: null } },
    select: { id: true, senderSecret: true },
  });

  const issues = [];
  const sampled = new Set();

  await mapWithConcurrency(streams, concurrency, async (stream) => {
    if (Date.now() > deadline) {
      issues.push({
        streamId: stream.id,
        issue: 'senderSecret could not be verified before audit budget elapsed',
      });
      return;
    }

    sampled.add(stream.id);
    try {
      if (!stream.senderSecret) {
        issues.push({ streamId: stream.id, issue: 'senderSecret could not be verified (missing value)' });
        return;
      }

      // Check if it's a valid Stellar secret key (which would be bad)
      let isValidKeypair = false;
      try {
        Keypair.fromSecret(stream.senderSecret);
        isValidKeypair = true;
      } catch {
        // Expected - secret should not be a valid keypair
      }

      if (isValidKeypair) {
        issues.push({
          streamId: stream.id,
          issue: 'senderSecret is a valid Stellar keypair (not encrypted)',
        });
      }

      // Check if it looks like plaintext (Stellar secrets start with 'S')
      if (stream.senderSecret.startsWith('S') && stream.senderSecret.length === 56) {
        issues.push({
          streamId: stream.id,
          issue: 'senderSecret appears to be plaintext Stellar secret',
        });
      }
    } catch (err) {
      // Unverifiable streams are reported as findings rather than skipped.
      logger.warn({ err, streamId: stream.id }, 'Stream encryption could not be verified');
      issues.push({
        streamId: stream.id,
        issue: 'senderSecret could not be verified',
        error: err.message,
      });
    }
  });

  // Defensive: any stream not sampled (e.g. budget/early exit) is a finding.
  for (const stream of streams) {
    if (!sampled.has(stream.id) && !issues.some((i) => i.streamId === stream.id)) {
      issues.push({
        streamId: stream.id,
        issue: 'senderSecret could not be verified before audit budget elapsed',
      });
    }
  }

  const durationMs = Date.now() - startedAt;
  if (issues.length > 0) {
    logger.error({ issues, durationMs, sampled: sampled.size, total: streams.length }, 'Stream encryption audit found issues');
    return { valid: false, issues, count: streams.length, sampled: sampled.size, durationMs };
  }

  logger.info({ count: streams.length, sampled: sampled.size, durationMs }, 'All active PaymentStream senderSecret values are properly encrypted');
  return { valid: true, count: streams.length, sampled: sampled.size, durationMs };
}

/**
 * Audit function to check encryption consistency
 */
export async function auditStreamEncryption(options = {}) {
  const result = await validateStreamSecretsEncrypted(options);

  if (!result.valid) {
    throw new Error(`Encryption audit failed: ${result.issues.length} issue(s) found`);
  }

  return result;
}
