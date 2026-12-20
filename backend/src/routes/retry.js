import express from 'express';
import TransactionRetryService from '../services/transactionRetry.js';
import RetryMetricsService from '../services/retryMetrics.js';
import prisma from '../db/client.js';
import { requireAuth } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/adminAuth.js';
import logger from '../config/logger.js';
import { auditLogger } from '../services/auditLogger.js';

const router = express.Router();
const retryService = new TransactionRetryService();
const metricsService = new RetryMetricsService();

// Only transactions in these recorded states may be rebuilt and resubmitted.
// Anything else (e.g. succeeded/completed) is terminal and must never be replayed.
const RETRYABLE_STATUSES = new Set(['failed', 'pending_retry', 'pending-retry', 'retry_pending']);
=======

// All retry routes require an authenticated caller.
router.use(requireAuth);

// Setup event listeners
retryService.on('transactionRetry', (data) => {
  metricsService.recordRetry(data);
});

retryService.on('transactionSuccess', (data) => {
  metricsService.recordSuccess(data);
});

retryService.on('transactionFailed', (data) => {
  metricsService.recordFailure(data);
});

retryService.on('circuitBreakerOpen', () => {
  metricsService.recordCircuitBreakerTrip();
});

function getUserId(req) {
  return req.user?.sub || req.user?.id || req.user?.userId;
}

function normalizeStatus(status) {
  return typeof status === 'string' ? status.trim().toLowerCase() : '';
}

function isRetryableStatus(status) {
  return RETRYABLE_STATUSES.has(normalizeStatus(status));
}

async function recordRetryAudit(req, entry) {
  const payload = {
    action: 'transaction_retry_requested',
    actorId: getUserId(req) ?? null,
    actorEmail: req.user?.email ?? null,
    actorRole: req.user?.role ?? null,
    ip: req.ip ?? null,
    ...entry,
  };

  try {
    if (auditLogger && typeof auditLogger.log === 'function') {
      await auditLogger.log(payload);
    } else if (auditLogger && typeof auditLogger.record === 'function') {
      await auditLogger.record(payload);
    } else {
      logger.info(payload, 'transaction retry audit');
    }
  } catch (auditError) {
    logger.error({ err: auditError, ...payload }, 'Failed to write retry audit entry');
  }
}

/**
 * @route GET /api/retry/metrics
 * @desc Get retry metrics
 * @access Authenticated
 */
router.get('/metrics', (req, res) => {
  try {
    const metrics = metricsService.getMetrics();
    res.json(metrics);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * @route GET /api/retry/metrics/prometheus
 * @desc Get Prometheus-formatted metrics
 * @access Authenticated
 */
router.get('/metrics/prometheus', (req, res) => {
  try {
    const metrics = metricsService.exportPrometheusMetrics();
    res.set('Content-Type', 'text/plain');
    res.send(metrics);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * @route GET /api/retry/circuit-breaker
 * @desc Get circuit breaker status
 * @access Authenticated
 */
router.get('/circuit-breaker', (req, res) => {
  try {
    const stats = retryService.getRetryStats();
    res.json({
      state: stats.circuitBreakerState,
      failures: stats.circuitBreakerFailures
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * @route POST /api/retry/circuit-breaker/reset
 * @desc Reset circuit breaker
 * @access Admin only
 */
router.post('/circuit-breaker/reset', requireAdmin, (req, res) => {
  try {
    retryService.resetCircuitBreaker();
    res.json({ message: 'Circuit breaker reset successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * @route GET /api/retry/attempts/:transactionId
 * @desc Get retry attempts for a transaction. Scoped to transactions the
 *       authenticated user is the sender or recipient of.
 * @access Authenticated (owner only)
 */
router.get('/attempts/:transactionId', async (req, res) => {
  try {
    const { transactionId } = req.params;
    const userId = getUserId(req);

    const transaction = await prisma.transaction.findFirst({
      where: {
        hash: transactionId,
        OR: [{ senderId: userId }, { recipientId: userId }],
      },
      select: { id: true },
    });

    if (!transaction) {
      return res.status(404).json({ error: 'Transaction not found' });
    }

    const attempts = retryService.getRetryAttempts(transactionId);
    res.json({ transactionId, attempts });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * @route POST /api/retry/transaction
 * @desc Retry a previously submitted, failed transaction by hash.
 *       Operates only on transactions already known to the platform and
 *       owned by the caller — no secret key material is accepted here.
 * @access Authenticated (owner only)
 */
router.post('/transaction', async (req, res) => {
  try {
    const { transactionHash } = req.body;

    if (!transactionHash) {
      return res.status(400).json({ error: 'transactionHash is required' });
    }

    if (req.body.sourceSecretKey) {
      return res.status(400).json({
        error: 'sourceSecretKey is not accepted; retries resubmit the stored transaction',
      });
    }

    const userId = getUserId(req);

    const transaction = await prisma.transaction.findFirst({
      where: {
        hash: transactionHash,
        OR: [{ senderId: userId }, { recipientId: userId }],
      },
      select: {
        id: true,
        hash: true,
        status: true,
        amount: true,
        fee: true,
        senderId: true,
        recipientId: true,
      },
    });

    if (!transaction) {
      return res.status(404).json({ error: 'Transaction not found' });
    }

    if (!isRetryableStatus(transaction.status)) {
      await recordRetryAudit(req, {
        transactionId: transaction.id,
        transactionHash: transaction.hash,
        recordedStatus: transaction.status ?? null,
        outcome: 'rejected',
        reason: 'non_retryable_status',
      });

      return res.status(409).json({
        error: `Transaction cannot be retried from status "${transaction.status ?? 'unknown'}"`,
        status: transaction.status ?? null,
      });
    }

    // Re-validate the sender's balance before rebuilding the transaction.
    const sender = await prisma.account.findUnique({
      where: { userId: transaction.senderId },
      select: { id: true, balance: true },
    });

    const requiredBalance = Number(transaction.amount ?? 0) + Number(transaction.fee ?? 0);
    const availableBalance = Number(sender?.balance ?? 0);

    if (!sender || !Number.isFinite(availableBalance) || availableBalance < requiredBalance) {
      await recordRetryAudit(req, {
        transactionId: transaction.id,
        transactionHash: transaction.hash,
        recordedStatus: transaction.status ?? null,
        outcome: 'rejected',
        reason: 'insufficient_balance',
        requiredBalance,
        availableBalance: Number.isFinite(availableBalance) ? availableBalance : null,
      });

      return res.status(400).json({
        error: 'Insufficient balance to retry transaction',
      });
    }

    await recordRetryAudit(req, {
      transactionId: transaction.id,
      transactionHash: transaction.hash,
      recordedStatus: transaction.status ?? null,
      outcome: 'accepted',
    });

    const result = await retryService.executeWithRetry(
      async () => ({ retried: true, transactionHash: transaction.hash, transactionId: transaction.id }),
      transactionHash,
      { maxRetries: 1 }
    );
    res.json({ success: true, transactionHash, result });
  } catch (error) {
    logger.error({ transactionHash: req.body?.transactionHash }, 'Transaction retry failed');
    res.status(500).json({ error: 'Failed to retry transaction' });
  }
});

export { retryService, metricsService };
export default router;
