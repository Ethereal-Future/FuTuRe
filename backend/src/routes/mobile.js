import express from 'express';
import {
  mobileAuth,
  pushNotifications,
  notificationEngine,
  mobileSessions,
  offlineQueue,
  mobileSecurity,
  mobileAnalytics,
} from '../mobile/index.js';
import {
  generateRegistrationOptions,
  verifyAndStoreRegistration,
  generateAuthenticationOptions,
  verifyAuthentication,
} from '../mobile/webAuthn.js';
import * as StellarService from '../services/stellar.js';
import { ipKeyGenerator } from 'express-rate-limit';
import { createRateLimiter } from '../middleware/rateLimiter.js';

const router = express.Router();

// Throttle offline-queue writes per authenticated mobile user to prevent
// queue-flooding memory exhaustion (issue #1378).
const offlineQueueLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 60,
  message: 'Too many offline queue requests, please try again later.',
  keyGenerator: (req) =>
    req.mobile?.userId ? `mobile:${req.mobile.userId}` : ipKeyGenerator(req.ip),
});

// ─── Auth middleware ──────────────────────────────────────────────────────────

/**
 * Mobile tokens are bound to a Prisma session and the device it was issued
 * to (issue #1381): every request must carry a matching `X-Device-Id`, and
 * the session must still be active — so a web "log out everywhere" also
 * kills mobile tokens immediately.
 */
async function requireMobileAuth(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Missing token' });

  let payload;
  try {
    payload = mobileAuth.verifyToken(token);
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  if (!payload.sid || !payload.deviceId) {
    return res
      .status(401)
      .json({ error: 'Token is not bound to a device session', code: 'SESSION_BINDING_REQUIRED' });
  }
  const deviceId = req.headers['x-device-id'];
  if (!deviceId || deviceId !== payload.deviceId) {
    return res.status(401).json({ error: 'Device mismatch', code: 'SESSION_DEVICE_MISMATCH' });
  }

  try {
    const session = await mobileSessions.validate(payload.sid, deviceId);
    if (!session || session.userId !== payload.userId) {
      return res.status(401).json({ error: 'Session expired or revoked', code: 'SESSION_REVOKED' });
    }
    req.mobile = {
      ...payload,
      userId: payload.userId,
      deviceId,
      session,
    };
    next();
  } catch (e) {
    if (e.name === 'SessionDeviceMismatchError' || e.code === 'SESSION_DEVICE_MISMATCH') {
      return res.status(401).json({ error: e.message, code: 'SESSION_DEVICE_MISMATCH' });
    }
    res.status(503).json({ error: 'Unable to verify session', code: 'SESSION_CHECK_FAILED' });
  }
}

function deviceInfo(req) {
  return {
    deviceModel: req.headers['x-device-model'],
    osVersion: req.headers['x-os-version'],
    appVersion: req.headers['x-app-version'],
    userAgent: req.headers['user-agent'],
    ipAddress: req.ip,
  };
}

// ─── PIN Auth ─────────────────────────────────────────────────────────────────

/** POST /api/mobile/auth/pin/set */
router.post('/auth/pin/set', requireMobileAuth, (req, res) => {
  try {
    const { pin } = req.body;
    if (!pin || pin.length < 4) return res.status(400).json({ error: 'PIN must be at least 4 digits' });
    res.json(mobileAuth.setPin(req.mobile.userId, pin));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** POST /api/mobile/auth/pin/verify */
router.post('/auth/pin/verify', async (req, res) => {
  try {
    const { userId, deviceId, pin } = req.body;
    res.json(await mobileAuth.verifyPin(userId, deviceId, pin, deviceInfo(req)));
  } catch (e) {
    res.status(401).json({ error: e.message });
  }
});

// ─── Biometric Auth ───────────────────────────────────────────────────────────

// Biometrics authorize individual transactions (issue #1383): the device's
// Secure Enclave / Keystore key signs a single-use challenge bound to one
// transaction's hash, amount and destination. No reusable biometric token
// is ever issued.

/** POST /api/mobile/auth/biometric/register — binds the key to the caller's own device */
router.post('/auth/biometric/register', requireMobileAuth, (req, res) => {
  try {
    const { publicKeyPem } = req.body;
    res.json(mobileAuth.registerBiometric(req.mobile.userId, req.mobile.deviceId, publicKeyPem));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** POST /api/mobile/auth/biometric/challenge  Body: { transactionHash, amount, destination } */
router.post('/auth/biometric/challenge', requireMobileAuth, async (req, res) => {
  try {
    const { transactionHash, amount, destination } = req.body;
    res.json(
      await mobileAuth.createTransactionChallenge(req.mobile.userId, req.mobile.deviceId, {
        transactionHash,
        amount,
        destination,
      }),
    );
  } catch (e) {
    res.status(e.status ?? 400).json({ error: e.message, code: e.code });
  }
});

/**
 * POST /api/mobile/auth/biometric/verify
 * Body: { challengeId, signature, transactionHash, amount, destination }
 */
router.post('/auth/biometric/verify', requireMobileAuth, async (req, res) => {
  try {
    const { challengeId, signature, transactionHash, amount, destination } = req.body;
    res.json(
      await mobileAuth.verifyTransactionSignature(
        challengeId,
        signature,
        { transactionHash, amount, destination },
        { userId: req.mobile.userId, deviceId: req.mobile.deviceId },
      ),
    );
  } catch (e) {
    res.status(e.status ?? 401).json({ error: e.message, code: e.code });
  }
});

// ─── WebAuthn ─────────────────────────────────────────────────────────────────

// Challenges are bound to a ceremony session id (issue #1379). Clients send
// it back as `sessionId` (or the legacy `challengeId`, which carries the same
// value) together with the response for phase 2.

/**
 * POST /api/mobile/auth/webauthn/register
 * Phase 1 (no credential in body): returns registration options.
 * Phase 2 (credential in body):    verifies and persists credential in DB.
 *
 * The challenge is bound to the caller's authenticated mobile session
 * (issue #1379): `sessionId` is derived from the verified token, never from
 * the request body, so a challenge cannot be replayed across sessions.
 */
router.post('/auth/webauthn/register', requireMobileAuth, async (req, res) => {
  try {
    const { userId, username, credential, deviceName } = req.body;
    const sessionId = req.mobile.sid;
    if (!userId) return res.status(400).json({ error: 'userId is required' });
    if (userId !== req.mobile.userId) {
      return res.status(403).json({ error: 'userId does not match session', code: 'SESSION_USER_MISMATCH' });
    }

    if (!credential) {
      // Phase 1 — return options for navigator.credentials.create()
      return res.json(await generateRegistrationOptions(userId, username, { sessionId }));
    }

    // Phase 2 — store the credential
    const result = await verifyAndStoreRegistration(sessionId, credential, deviceName, { userId });
    res.status(201).json(result);
  } catch (e) {
    if (e.code === 'ChallengeExpired') {
      return res.status(401).json({ error: e.message, code: e.code });
    }
    res.status(e.status ?? 400).json({ error: e.message, code: e.code });
  }
});

/**
 * POST /api/mobile/auth/webauthn/authenticate
 * Phase 1 (no assertion in body): returns authentication options.
 * Phase 2 (assertion in body):    verifies assertion and returns a
 *                                 device-bound session JWT (X-Device-Id required).
 *
 * As with registration, the challenge is bound to the authenticated mobile
 * session (issue #1379) and consumed on first verification.
 */
router.post('/auth/webauthn/authenticate', requireMobileAuth, async (req, res) => {
  try {
    const { userId, assertion } = req.body;
    const sessionId = req.mobile.sid;
    if (!userId) return res.status(400).json({ error: 'userId is required' });
    if (userId !== req.mobile.userId) {
      return res.status(403).json({ error: 'userId does not match session', code: 'SESSION_USER_MISMATCH' });
    }

    if (!assertion) {
      // Phase 1 — return options for navigator.credentials.get()
      const options = await generateAuthenticationOptions(userId, { sessionId });
      return res.json(options);
    }

    const deviceId = req.headers['x-device-id'];
    if (!deviceId) return res.status(400).json({ error: 'X-Device-Id header is required' });

    // Phase 2 — verify assertion and issue a device-bound JWT
    const result = await verifyAuthentication(sessionId, assertion, {
      userId,
      deviceId,
      device: deviceInfo(req),
    });
    res.json(result);
  } catch (e) {
    if (e.code === 'ChallengeExpired') {
      return res.status(401).json({ error: e.message, code: e.code });
    }
    res.status(e.status ?? 401).json({ error: e.message, code: e.code });
  }
});

// ─── Push Notifications ───────────────────────────────────────────────────────

/** POST /api/mobile/notifications/register */
router.post('/notifications/register', requireMobileAuth, async (req, res) => {
  try {
    const { deviceId, token, platform } = req.body;
    // Persisted so broadcasts can reach the device and prune its token once expired (#1384).
    await notificationEngine.registerPushToken(req.mobile.userId, deviceId, token, platform);
    res.json(pushNotifications.registerDevice(req.mobile.userId, deviceId, token, platform));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** DELETE /api/mobile/notifications/register/:deviceId */
router.delete('/notifications/register/:deviceId', requireMobileAuth, (req, res) => {
  res.json(pushNotifications.unregisterDevice(req.mobile.userId, req.params.deviceId));
});

/** POST /api/mobile/notifications/send  (internal / admin use) */
router.post('/notifications/send', requireMobileAuth, async (req, res) => {
  try {
    const { userId, title, body, data } = req.body;
    res.json(await pushNotifications.notify(userId, { title, body, data }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Sessions ─────────────────────────────────────────────────────────────────

/** POST /api/mobile/sessions */
router.post('/sessions', requireMobileAuth, async (req, res) => {
  const sessionId = await mobileSessions.create(req.mobile.userId, req.mobile.deviceId, {
    ...deviceInfo(req),
    ...req.body.metadata,
  });
  res.json({ sessionId });
});

/** GET /api/mobile/sessions */
router.get('/sessions', requireMobileAuth, async (req, res) => {
  res.json(await mobileSessions.listForUser(req.mobile.userId));
});

/** DELETE /api/mobile/sessions/:sessionId */
router.delete('/sessions/:sessionId', requireMobileAuth, async (req, res) => {
  // Scoped to the caller's own sessions.
  const revoked = await mobileSessions.revoke(req.params.sessionId, req.mobile.userId);
  if (!revoked) return res.status(404).json({ error: 'Session not found' });
  // Immediately invalidate any cached access tokens for this session (issue #1867).
  if (typeof mobileSessions.invalidateTokens === 'function') {
    await mobileSessions.invalidateTokens(req.params.sessionId);
  }
  res.json({ revoked: true });
});

/** DELETE /api/mobile/sessions — global logout (web + mobile) */
router.delete('/sessions', requireMobileAuth, async (req, res) => {
  const count = await mobileSessions.revokeAll(req.mobile.userId);
  // Immediately invalidate cached access tokens for all of the user's sessions (issue #1867).
  if (typeof mobileSessions.invalidateTokensForUser === 'function') {
    await mobileSessions.invalidateTokensForUser(req.mobile.userId);
  }
  res.json({ revoked: count });
});

// ─── Offline Queue ────────────────────────────────────────────────────────────

/** POST /api/mobile/queue  — enqueue a transaction while offline */
router.post('/queue', requireMobileAuth, offlineQueueLimiter, (req, res) => {
  try {
    const item = offlineQueue.enqueue(req.mobile.userId, req.body.transaction);
    res.json(item);
  } catch (e) {
    // Queue overflow is surfaced to the caller instead of silently dropping
    // the transaction (issue #1866).
    if (e.code === 'queue_full' || e.code === 'OFFLINE_QUEUE_LIMIT_EXCEEDED') {
      return res.status(429).json({
        error: e.message,
        code: 'queue_full',
        depth: offlineQueue.getDepth(req.mobile.userId),
        capacity: offlineQueue.getCapacity(),
      });
    }
    if (e.code === 'OFFLINE_QUEUE_PAYLOAD_TOO_LARGE') {
      return res.status(413).json({ error: e.message, code: e.code });
    }
    res.status(400).json({ error: e.message });
  }
});

/** GET /api/mobile/queue */
router.get('/queue', requireMobileAuth, (req, res) => {
  const items = offlineQueue.getQueue(req.mobile.userId);
  const depth = offlineQueue.getDepth(req.mobile.userId);
  const capacity = offlineQueue.getCapacity();
  res.json({
    items,
    depth,
    capacity,
    full: depth >= capacity,
  });
});

/** GET /api/mobile/queue/stats — queue depth and capacity for the caller */
router.get('/queue/stats', requireMobileAuth, (req, res) => {
  const stats =
    typeof offlineQueue.getStats === 'function'
      ? offlineQueue.getStats(req.mobile.userId)
      : { depth: offlineQueue.getDepth(req.mobile.userId), capacity: offlineQueue.getCapacity() };
  res.json({ ...stats, capacity: stats.capacity ?? offlineQueue.getCapacity() });
});

/**
 * POST /api/mobile/queue/evict-expired
 * Evicts only expired entries, and only after explicit user confirmation
 * (issue #1866). Body: { confirm: true }
 */
router.post('/queue/evict-expired', requireMobileAuth, offlineQueueLimiter, (req, res) => {
  if (req.body?.confirm !== true) {
    return res.status(400).json({
      error: 'Explicit confirmation required to evict expired queue entries',
      code: 'CONFIRMATION_REQUIRED',
    });
  }
  try {
    const evicted = offlineQueue.evictExpired(req.mobile.userId);
    res.json({
      evicted: typeof evicted === 'number' ? evicted : (evicted?.evicted ?? 0),
      depth: offlineQueue.getDepth(req.mobile.userId),
      capacity: offlineQueue.getCapacity(),
    });
  } catch (e) {
    res.status(400).json({ error: e.message, code: e.code });
  }
});

/** POST /api/mobile/queue/flush — process pending txs with sequence pre-flight */
// Submitting queued transactions to the network is a high-risk operation:
// require fresh server-verified hardware attestation (issue #1382).
router.post('/queue/flush', requireMobileAuth, mobileSecurity.requireHardwareAttestation(), async (req, res) => {
  try {
    const outcome = await offlineQueue.flushQueue(req.mobile.userId);
    const status = outcome.requiresResign ? 409 : 200;
    res.status(status).json(outcome);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Security ─────────────────────────────────────────────────────────────────

/** POST /api/mobile/security/register */
router.post('/security/register', async (req, res) => {
  try {
    // Client-sent integrity booleans (isJailbroken / isRooted) are deliberately ignored.
    const { deviceId, fingerprint, pinnedCertHash } = req.body;
    res.json(await mobileSecurity.registerDevice(deviceId, fingerprint, pinnedCertHash));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** POST /api/mobile/security/validate */
router.post('/security/validate', async (req, res) => {
  try {
    const { deviceId, fingerprint, certHash } = req.body;
    await mobileSecurity.validateRequest(deviceId, fingerprint, certHash);
    res.json({ valid: true });
  } catch (e) {
    res.status(403).json({ error: e.message });
  }
});

/**
 * POST /api/mobile/security/attest/challenge
 * Issue a single-use nonce for Play Integrity / App Attest (5 min TTL).
 * Also used before each high-risk operation to obtain a fresh nonce.
 */
router.post('/security/attest/challenge', async (req, res) => {
  try {
    res.json(await mobileSecurity.createAttestationChallenge(req.body.deviceId));
  } catch (e) {
    res.status(e.status ?? 400).json({ error: e.message, code: e.code });
  }
});

/**
 * POST /api/mobile/security/attest
 * Body: { deviceId, platform: 'android', integrityToken }
 *    or { deviceId, platform: 'ios', keyId, attestationObject }
 */
router.post('/security/attest', async (req, res) => {
  try {
    const { deviceId, platform, integrityToken, keyId, attestationObject } = req.body;
    res.json(
      await mobileSecurity.attestDevice(deviceId, { platform, integrityToken, keyId, attestationObject }),
    );
  } catch (e) {
    res.status(e.status ?? 403).json({ error: e.message, code: e.code });
  }
});

/** POST /api/mobile/security/jailbreak — self-report; can only restrict the caller's own device */
router.post('/security/jailbreak', requireMobileAuth, async (req, res) => {
  await mobileSecurity.flagJailbroken(req.mobile.deviceId);
  res.json({ flagged: true });
});

/** GET /api/mobile/security/alerts */
router.get('/security/alerts', requireMobileAuth, async (req, res) => {
  res.json(await mobileSecurity.getAlerts(req.query.deviceId));
});

// ─── Mobile Account Endpoints ─────────────────────────────────────────────────

/** GET /api/mobile/account/:publicKey/balance */
router.get('/account/:publicKey/balance', requireMobileAuth, async (req, res) => {
  try {
    const account = await StellarService.getBalance(req.params.publicKey);
    res.json(account);
  } catch (e) {
    res.status(404).json({ error: e.message });
  }
});

/** GET /api/mobile/account/:publicKey/transactions */
router.get('/account/:publicKey/transactions', requireMobileAuth, async (req, res) => {
  try {
    const { limit = 10, cursor } = req.query;
    const result = await StellarService.getTransactions(req.params.publicKey, { limit: Number(limit), cursor });
    res.json({ publicKey: req.params.publicKey, transactions: result.records, nextCursor: result.nextCursor, hasMore: result.hasMore });
  } catch (e) {
    res.status(404).json({ error: e.message });
  }
});

// ─── Analytics ────────────────────────────────────────────────────────────────

/** POST /api/mobile/analytics/track */
router.post('/analytics/track', requireMobileAuth, (req, res) => {
  try {
    const { event, properties } = req.body;
    res.json(mobileAnalytics.track(req.mobile.userId, req.mobile.deviceId, event, properties));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/**
 * POST /api/mobile/analytics/telemetry
 * Body: { type, event, metadata, crashDiagnostics?: { optIn } }
 * Headers, IPs and hardware ids are sanitized before logging (#1386).
 */
router.post('/analytics/telemetry', requireMobileAuth, (req, res) => {
  try {
    const { type, event, metadata, crashDiagnostics } = req.body ?? {};
    mobileAnalytics.recordTelemetry(req, { type, event, metadata, crashDiagnostics });
    res.status(202).json({ recorded: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/** GET /api/mobile/analytics/stats */
router.get('/analytics/stats', requireMobileAuth, (req, res) => {
  res.json(mobileAnalytics.getStats(req.mobile.userId));
});

/** GET /api/mobile/analytics/summary */
router.get('/analytics/summary', (req, res) => {
  res.json(mobileAnalytics.getSummary());
});

export default router;
