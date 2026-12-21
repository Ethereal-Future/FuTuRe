import { createRedisBackend } from '../cache/redis.js';
import prisma from '../db/client.js';
import logger from '../config/logger.js';
import { sendEmail } from '../notifications/channels/email.js';

const LOCKOUT_THRESHOLD = 5;
const DEFAULT_LOCKOUT_DURATION_MS = 30 * 60 * 1000; // 30 minutes
// Per account/IP pair: lock the pair quickly so a single attacker cannot
// keep hammering an account from one address.
const PAIR_LOCKOUT_THRESHOLD = 5;
// Global per account: higher threshold so distributed attempts across many
// IPs still lock the account, while a NAT-wide burst from one IP cannot lock
// unrelated accounts.
const ACCOUNT_LOCKOUT_THRESHOLD = 15;
const LOCKOUT_THRESHOLD = PAIR_LOCKOUT_THRESHOLD;
const LOCKOUT_DURATION_MS = 30 * 60 * 1000; // 30 minutes
const FAILED_ATTEMPT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const IP_BLOCK_DURATION_MS = 60 * 60 * 1000; // 1 hour

/**
 * Resolve the lockout duration from configuration.
 *
 * Reads `ACCOUNT_LOCKOUT_DURATION_MS` (or `LOCKOUT_DURATION_MS`) from the
 * environment on every call so the duration is configurable at runtime and
 * in tests. Falls back to the 30 minute default when unset or invalid.
 *
 * @returns {number} Lockout duration in milliseconds
 */
export function getLockoutDuration() {
  const raw = process.env.ACCOUNT_LOCKOUT_DURATION_MS ?? process.env.LOCKOUT_DURATION_MS;
  if (raw !== undefined && raw !== null && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_LOCKOUT_DURATION_MS;
}

let redisBackend = null;

async function initRedis() {
  if (!redisBackend) {
    const redisUrl = process.env.REDIS_URL;
    redisBackend = createRedisBackend(redisUrl);
    if (redisBackend.client) {
      await redisBackend.connect();
    }
  }
  return redisBackend;
}

// ── Atomic failed-attempt counter via Lua ────────────────────────────────────
//
// Problem (ISSUE-150 / #1397):
//   The previous implementation used a read-modify-write sequence:
//     1. GET key           (read array)
//     2. filter + push     (local mutation)
//     3. SET key newArray  (write back)
//   Between steps 1 and 3 a concurrent request could read the same stale
//   array, meaning two simultaneous failures both saw count N and wrote N+1
//   instead of N+2.  An attacker could exploit this to stay permanently
//   below the lockout threshold across distributed login bursts.
//
// Fix:
//   Replace the array with a simple integer counter and use a Lua script that
//   executes INCR + conditional EXPIRE atomically on the Redis server.
//   Because Lua scripts run single-threaded inside Redis, no two callers can
//   interleave between the INCR and the EXPIRE — the counter is always exact.
//
//   Fixed-window semantics (ISSUE-1845):
//     The window is anchored at the first failed attempt. The counter TTL is
//     only set when the window is created (current == 1) and is never
//     refreshed on subsequent failures. Previously the no-Redis fallback
//     re-set the TTL on every increment, which let an attacker pace attempts
//     just under the threshold and keep the counter alive forever.
//
//   Script contract:
//     KEYS[1]  = failed_login:<username>  counter key
//     ARGV[1]  = window TTL in seconds
//     Returns  = new counter value (integer)
//
const ATOMIC_INCR_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current
`;

/**
 * Atomically increment the failed-login counter for `username` and return
 * the new total within the current fixed window.
 *
 * The window starts on the first failure and is never extended by later
 * failures: the TTL is only applied when the counter is created. Once the
 * window expires the counter is gone and the next failure starts a fresh
 * window.
 *
 * Falls back gracefully to a non-atomic in-memory path when Redis is not
 * configured (dev/test environments), preserving existing behaviour.
 *
 * @param {object} redis  RedisBackend instance
 * @param {string} key    Redis key for the counter
 * @returns {Promise<number>}  New attempt count
 */
async function atomicIncrFailedAttempt(redis, key) {
  const windowTtlSeconds = Math.ceil(FAILED_ATTEMPT_WINDOW_MS / 1000);

  if (redis.client) {
    // Atomic path: Lua script guarantees INCR + EXPIRE are one unit of work
    const result = await redis.client.eval(
      ATOMIC_INCR_LUA,
      1,           // number of keys
      key,         // KEYS[1]
      String(windowTtlSeconds), // ARGV[1]
    );
    return Number(result);
  }

  // No-Redis fallback (dev / test): simple in-memory counter.
  // Not safe under concurrency but acceptable outside production.
  // The TTL is only set when the window is created so the window stays
  // fixed from the first failure and is not refreshed by later attempts.
  const existing = await redis.get(key);
  const current = existing || 0;
  const next = current + 1;
  if (current === 0) {
    await redis.set(key, next, windowTtlSeconds);
  } else {
    await redis.set(key, next);
  }
  return next;
}

// ── Key helpers ──────────────────────────────────────────────────────────────

function accountCounterKey(username) {
  return `failed_login:${username}`;
}

function pairCounterKey(username, ipAddress) {
  return `failed_login_pair:${username}:${ipAddress}`;
}

function accountLockKey(username) {
  return `account_locked:${username}`;
}

function pairLockKey(username, ipAddress) {
  return `account_ip_locked:${username}:${ipAddress}`;
}

/**
 * Record an audit event describing which counter fired a lockout.
 * Written both to the structured logger and the suspicious_patterns store.
 */
async function recordLockoutAudit(redis, { counter, username, ipAddress, attempts, threshold }) {
  const event = {
    type: 'LOGIN_LOCKOUT',
    counter, // 'pair' | 'account'
    username,
    ipAddress,
    attempts,
    threshold,
    timestamp: new Date().toISOString(),
  };

  logger.warn(
    { ...event },
    counter === 'pair'
      ? 'Account/IP pair locked due to excessive failed login attempts'
      : 'Account locked due to excessive failed login attempts across IPs',
  );

  try {
    const patternKey = 'suspicious_patterns';
    const patterns = (await redis.get(patternKey)) || [];
    patterns.push(event);
    if (patterns.length > 1000) {
      patterns.shift();
    }
    await redis.set(patternKey, patterns, 24 * 60 * 60); // 24 hours TTL
  } catch (err) {
    logger.error({ err, username, ipAddress }, 'Failed to record lockout audit event');
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

export async function recordFailedLogin(username, ipAddress) {
  const redis = await initRedis();
  const acctKey = accountCounterKey(username);
  const pairKey = pairCounterKey(username, ipAddress);
  const acctLockKey = accountLockKey(username);
  const pairLock = pairLockKey(username, ipAddress);

  // Check if IP is blocked
  const ipBlocked = await isIPBlocked(ipAddress);
  if (ipBlocked) {
    return { locked: true, reason: 'IP address is temporarily blocked', ipBlocked: true };
  }

  // Check if the account is already globally locked
  const isLocked = await redis.get(acctLockKey);
  if (isLocked) {
    return { locked: true, reason: 'Account is temporarily locked', counter: 'account' };
  }

  // Check if this account/IP pair is already locked
  const isPairLocked = await redis.get(pairLock);
  if (isPairLocked) {
    return {
      locked: true,
      reason: 'Too many failed attempts from this IP for this account',
      counter: 'pair',
    };
  }

  // Atomically increment both counters — no read-modify-write race possible
  const pairCount = await atomicIncrFailedAttempt(redis, pairKey);
  const accountCount = await atomicIncrFailedAttempt(redis, acctKey);

  // 1. Pair counter: lock only this account/IP pair (and block the IP)
  if (pairCount >= PAIR_LOCKOUT_THRESHOLD) {
    const now = Date.now();
    const lockoutDurationMs = getLockoutDuration();

    await redis.set(
      lockoutKey,
      { lockedAt: now, ipAddress },
      Math.ceil(lockoutDurationMs / 1000),
      pairLock,
      { lockedAt: now, ipAddress, attempts: pairCount },
      Math.ceil(LOCKOUT_DURATION_MS / 1000),
    );

    // Block the originating IP — this does not affect other accounts
    await blockIP(ipAddress, `Excessive failed login attempts for ${username}`);

    await recordLockoutAudit(redis, {
      counter: 'pair',
      username,
      ipAddress,
      attempts: pairCount,
      threshold: PAIR_LOCKOUT_THRESHOLD,
    });

    return {
      locked: true,
      reason: 'Too many failed attempts from this IP for this account',
      counter: 'pair',
      attempts: pairCount,
    };
  }

  // 2. Global account counter: lock the account across all IPs
  if (accountCount >= ACCOUNT_LOCKOUT_THRESHOLD) {
    const now = Date.now();

    await redis.set(
      acctLockKey,
      { lockedAt: now, ipAddress, attempts: accountCount },
      Math.ceil(LOCKOUT_DURATION_MS / 1000),
    );

    await recordLockoutAudit(redis, {
      counter: 'account',
      username,
      ipAddress,
      attempts: accountCount,
      threshold: ACCOUNT_LOCKOUT_THRESHOLD,
    });

    // Send email notification to the account holder
    try {
      const user = await prisma.user.findUnique({ where: { username } });
      if (user?.email) {
        await sendEmail({
          to: user.email,
          subject: 'Security Alert: Your account has been locked',
          text:
            `Hi ${username},\n\n` +
            `Your account has been temporarily locked after ${attemptCount} failed ` +
            `login attempts from IP ${ipAddress}.\n\n` +
            `It will unlock at ${new Date(now + lockoutDurationMs).toISOString()}.\n\n` +
            `Your account has been temporarily locked after ${accountCount} failed ` +
            `login attempts from multiple IP addresses (most recent: ${ipAddress}).\n\n` +
            `It will unlock at ${new Date(now + LOCKOUT_DURATION_MS).toISOString()}.\n\n` +
            `If this was not you, please contact support immediately.`,
        });
      }
    } catch (err) {
      logger.error({ err, username }, 'Failed to send account lockout email');
    }

    return {
      locked: true,
      reason: 'Account locked due to too many failed attempts',
      counter: 'account',
      attempts: accountCount,
    };
  }

  return { locked: false, attempts: accountCount, pairAttempts: pairCount };
}

export async function isAccountLocked(username, ipAddress) {
  const redis = await initRedis();
  const lockoutData = await redis.get(accountLockKey(username));
  if (lockoutData) {
    return true;
  }
  if (ipAddress) {
    const pairData = await redis.get(pairLockKey(username, ipAddress));
    if (pairData) {
      return true;
    }
  }
  return false;
}

export async function unlockAccount(username) {
  const redis = await initRedis();

  await redis.delete(accountLockKey(username));
  await redis.delete(accountCounterKey(username));

  // Clear any per-IP pair locks/counters for this account
  const pairLockPrefix = `account_ip_locked:${username}:`;
  const pairCounterPrefix = `failed_login_pair:${username}:`;
  try {
    if (redis.client && typeof redis.client.scanIterator === 'function') {
      for (const prefix of [pairLockPrefix, pairCounterPrefix]) {
        for await (const key of redis.client.scanIterator({ MATCH: `${prefix}*`, COUNT: 100 })) {
          await redis.delete(key);
        }
      }
    }
  } catch (err) {
    logger.error({ err, username }, 'Failed to clear per-IP lockout keys');
  }

  logger.info({ username }, 'Account manually unlocked');
}

export async function clearFailedAttempts(username, ipAddress) {
  const redis = await initRedis();

  await redis.delete(accountCounterKey(username));

  if (ipAddress) {
    await redis.delete(pairCounterKey(username, ipAddress));
    await redis.delete(pairLockKey(username, ipAddress));
  }
}

/**
 * Record a successful login: clears the failed-attempt counter so the next
 * failure starts a fresh fixed window.
 */
export async function recordSuccessfulLogin(username) {
  await clearFailedAttempts(username);
  logger.info({ username }, 'Failed login attempts cleared after successful login');
}

export function getLockoutThresholds() {
  return {
    pair: PAIR_LOCKOUT_THRESHOLD,
    account: ACCOUNT_LOCKOUT_THRESHOLD,
  };
}

// ── Unified Brute-Force Protection (IP-based) ─────────────────────────────────

export async function isIPBlocked(ipAddress) {
  const redis = await initRedis();
  const key = `blocked_ip:${ipAddress}`;
  const blocked = await redis.get(key);
  return !!blocked;
}

export async function blockIP(ipAddress, reason = 'Excessive failed login attempts') {
  const redis = await initRedis();
  const key = `blocked_ip:${ipAddress}`;
  const patternKey = `suspicious_patterns`;

  await redis.set(key, { blockedAt: Date.now(), reason }, Math.ceil(IP_BLOCK_DURATION_MS / 1000));

  // Store suspicious pattern
  const pattern = {
    type: 'IP_BLOCKED',
    ipAddress,
    reason,
    timestamp: new Date().toISOString(),
  };

  const patterns = (await redis.get(patternKey)) || [];
  patterns.push(pattern);

  // Keep last 1000 patterns
  if (patterns.length > 1000) {
    patterns.shift();
  }

  await redis.set(patternKey, patterns, 24 * 60 * 60); // 24 hours TTL

  logger.warn({ ipAddress, reason }, 'IP address blocked');
}

export async function unblockIP(ipAddress) {
  const redis = await initRedis();
  const key = `blocked_ip:${ipAddress}`;
  await redis.delete(key);
  logger.info({ ipAddress }, 'IP address manually unblocked');
}

export async function getSuspiciousPatterns(limit = 100) {
  const redis = await initRedis();
  const patternKey = `suspicious_patterns`;
  const patterns = (await redis.get(patternKey)) || [];
  return patterns.slice(-limit);
}

export async function clearOldPatterns(olderThanHours = 24) {
  const redis = await initRedis();
  const patternKey = `suspicious_patterns`;
  const patterns = (await redis.get(patternKey)) || [];
  const cutoff = Date.now() - olderThanHours * 60 * 60 * 1000;

  const filtered = patterns.filter(p => new Date(p.timestamp).getTime() > cutoff);
  await redis.set(patternKey, filtered, 24 * 60 * 60);

  return patterns.length - filtered.length;
}

// ── Threat Detection ──────────────────────────────────────────────────────────

export function detectAnomalousActivity(userId, activity) {
  const threats = [];

  // Detect rapid location changes
  if (activity.previousLocation && activity.currentLocation) {
    if (activity.previousLocation !== activity.currentLocation) {
      threats.push({
        type: 'LOCATION_CHANGE',
        severity: 'MEDIUM',
        message: 'Unusual location change detected',
      });
    }
  }

  // Detect unusual access times
  const hour = new Date().getHours();
  if (hour < 6 || hour > 22) {
    threats.push({
      type: 'UNUSUAL_TIME',
      severity: 'LOW',
      message: 'Access outside normal hours',
    });
  }

  // Detect large transactions
  if (activity.amount && activity.amount > 10000) {
    threats.push({
      type: 'LARGE_TRANSACTION',
      severity: 'MEDIUM',
      message: 'Unusually large transaction detected',
    });
  }

  return threats;
}
