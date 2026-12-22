/**
 * Mobile sessions, persisted in the unified Prisma `Session` table alongside
 * web sessions (issue #1381). This replaces the previous Redis-only store
 * (issue #1124), which a web "log out everywhere" could not see — mobile
 * tokens kept working after a global logout.
 *
 * Every mobile session is bound to the `deviceId` it was issued to;
 * `validate()` rejects any request whose `X-Device-Id` doesn't match.
 */
import {
  createSession,
  getActiveSessionForDevice,
  listUserSessions,
  revokeSession,
  revokeAllSessions,
  SessionDeviceMismatchError,
} from '../auth/sessionStore.js';
import redis from '../redis.js';

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Access tokens are short-lived; revoked session ids are denylisted for at
// least this long so any token minted before revocation is rejected on its
// next use (#1867). Entries expire automatically via the Redis TTL.
export const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes

const REVOKED_SESSION_PREFIX = 'mobile:session:revoked:';

function revokedKey(sessionId) {
  return `${REVOKED_SESSION_PREFIX}${sessionId}`;
}

async function markSessionRevoked(sessionId, ttlMs = ACCESS_TOKEN_TTL_MS) {
  if (!sessionId) return;
  const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
  await redis.set(revokedKey(sessionId), '1', 'EX', ttlSeconds);
}

function toMobileSession(session) {
  return {
    sessionId: session.id,
    userId: session.userId,
    deviceId: session.deviceId,
    metadata: {
      deviceModel: session.deviceModel ?? null,
      osVersion: session.osVersion ?? null,
      appVersion: session.appVersion ?? null,
    },
    createdAt: new Date(session.createdAt).getTime(),
    lastActiveAt: new Date(session.lastActiveAt).getTime(),
    expiresAt: new Date(session.expiresAt).getTime(),
  };
}

class MobileSessions {
  /**
   * @param {string} userId
   * @param {string} deviceId - Required: the device this session is bound to.
   * @param {{ deviceModel?: string, osVersion?: string, appVersion?: string,
   *           userAgent?: string, ipAddress?: string, ttlMs?: number }} [metadata]
   * @returns {Promise<string>} The new session id.
   */
  async create(userId, deviceId, metadata = {}) {
    if (!deviceId) throw new Error('deviceId is required to create a mobile session');
    const session = await createSession(userId, {
      deviceId,
      deviceModel: metadata?.deviceModel,
      osVersion: metadata?.osVersion,
      appVersion: metadata?.appVersion,
      userAgent: metadata?.userAgent,
      ipAddress: metadata?.ipAddress,
      ttlMs: metadata?.ttlMs ?? SESSION_TTL_MS,
    });
    return session.id;
  }

  /**
   * Read a session straight from the unified Prisma store. There is no
   * separate Redis-only session state anymore (#1381), so a Redis outage
   * can never log users out (#1385).
   */
  async get(sessionId) {
    const session = await getActiveSessionForDevice(sessionId);
    return session ? toMobileSession(session) : null;
  }

  /**
   * Resolve an active session and enforce its device binding.
   * @returns {Promise<object|null>} null when the session is missing, expired or revoked.
   * @throws {SessionDeviceMismatchError} When `deviceId` doesn't match the bound device,
   *   or the session isn't a device-bound (mobile) session at all.
   */
  async validate(sessionId, deviceId) {
    if (!deviceId) throw new SessionDeviceMismatchError('X-Device-Id header is required');
    if (await this.isSessionRevoked(sessionId)) return null;
    const session = await getActiveSessionForDevice(sessionId, deviceId);
    if (!session) return null;
    if (!session.deviceId) {
      throw new SessionDeviceMismatchError('Session is not a device-bound mobile session');
    }
    return toMobileSession(session);
  }

  /**
   * True when the session id has been denylisted by a recent revocation.
   * Entries expire automatically after the access token lifetime.
   */
  async isSessionRevoked(sessionId) {
    if (!sessionId) return false;
    const value = await redis.get(revokedKey(sessionId));
    return value != null;
  }

  /**
   * Throw when the session has been revoked. Used by token refresh paths so a
   * revoked device cannot mint new access tokens.
   */
  async assertActive(sessionId) {
    if (await this.isSessionRevoked(sessionId)) {
      const err = new Error('Session has been revoked');
      err.code = 'SESSION_REVOKED';
      throw err;
    }
    return true;
  }

  /**
   * Revoke a single session. Pass `userId` to scope the revocation to the
   * caller's own sessions.
   */
  async revoke(sessionId, userId) {
    const result = await revokeSession(sessionId, userId);
    if (result) await markSessionRevoked(sessionId);
    return result;
  }

  /** Global logout — revokes the user's web and mobile sessions together. */
  async revokeAll(userId) {
    const sessions = await listUserSessions(userId);
    const result = await revokeAllSessions(userId);
    await Promise.all(
      sessions
        .filter((s) => s.deviceId)
        .map((s) => markSessionRevoked(s.id)),
    );
    return result;
  }

  async listForUser(userId) {
    const sessions = await listUserSessions(userId);
    return sessions
      .filter((s) => s.deviceId)
      .map((s) => toMobileSession({ ...s, userId }));
  }
}

export default new MobileSessions();
