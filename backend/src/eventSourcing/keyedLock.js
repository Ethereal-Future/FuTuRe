import { randomUUID } from 'node:crypto';
import { createRedisBackend } from '../cache/redis.js';

export const DEFAULT_LOCK_TTL_MS = 15_000;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_MS = 50;
const DEFAULT_KEY_PREFIX = 'keyed-lock:';

// Extend only if we still own the lock.
const RENEW_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
// Release only if we still own the lock.
const RELEASE_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class LockRenewalError extends Error {
  constructor(key, cause) {
    super(`Failed to renew lock for key ${key}${cause ? `: ${cause.message}` : ''}`);
    this.name = 'LockRenewalError';
    this.code = 'LOCK_RENEWAL_FAILED';
    this.key = key;
    if (cause) this.cause = cause;
  }
}

/**
 * Serializes async work per key within this process and, when Redis is
 * configured, across processes via a token-owned lock with a TTL. A heartbeat
 * extends the TTL while the handler runs; losing the lock aborts the handler
 * with a LockRenewalError and a matching AbortSignal.
 */
export class KeyedLock {
  constructor(options = {}) {
    if (options && typeof options.set === 'function') options = { redis: options };
    const {
      redis,
      client,
      ttlMs = options.lockTtlMs ?? options.ttl ?? DEFAULT_LOCK_TTL_MS,
      renewIntervalMs = options.heartbeatIntervalMs ??
        options.renewMs ??
        Math.max(1, Math.floor(ttlMs / 3)),
      acquireTimeoutMs = DEFAULT_ACQUIRE_TIMEOUT_MS,
      retryMs = DEFAULT_RETRY_MS,
      keyPrefix = DEFAULT_KEY_PREFIX,
    } = options;

    this.tails = new Map();
    this.redisSource =
      redis !== undefined ? redis : client !== undefined ? client : createRedisBackend();
    this.redisIsClient = typeof this.redisSource?.set === 'function';
    this.redisConnection = null;
    this.ttlMs = ttlMs;
    this.renewIntervalMs = renewIntervalMs;
    this.acquireTimeoutMs = acquireTimeoutMs;
    this.retryMs = retryMs;
    this.keyPrefix = keyPrefix;
  }

  async getRedis() {
    const source = this.redisSource;
    if (!source) return null;
    if (this.redisIsClient && (!source.status || source.status === 'ready')) return source;

    try {
      this.redisConnection ??= (async () => {
        if (this.redisIsClient) {
          await source.connect?.();
          return source;
        }
        await source.connect?.();
        return source.client ?? null;
      })();
      const client = await this.redisConnection;
      if (!client) return null;
      return !client.status || client.status === 'ready' ? client : null;
    } catch {
      this.redisConnection = null;
      return null;
    }
  }

  async acquire(redis, lockKey, token) {
    const deadline = Date.now() + this.acquireTimeoutMs;
    for (;;) {
      const result = await redis.set(lockKey, token, 'PX', this.ttlMs, 'NX');
      if (result === 'OK' || result === true) return;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring keyed lock for ${lockKey}`);
      }
      await sleep(this.retryMs);
    }
  }

  async runRenewing(redis, lockKey, token, fn) {
    const controller = new AbortController();
    let stopped = false;
    let renewing = false;
    let rejectRenewal;
    const renewalFailed = new Promise((_, reject) => {
      rejectRenewal = reject;
    });
    // The handler may finish first; a later renewal failure is then irrelevant.
    renewalFailed.catch(() => {});

    const timer = setInterval(async () => {
      if (stopped || renewing) return;
      renewing = true;
      try {
        const renewed = await redis.eval(RENEW_SCRIPT, 1, lockKey, token, String(this.ttlMs));
        if (renewed !== 1 && renewed !== '1' && renewed !== true) {
          throw new LockRenewalError(lockKey);
        }
      } catch (error) {
        if (stopped) return;
        const failure =
          error instanceof LockRenewalError ? error : new LockRenewalError(lockKey, error);
        stopped = true;
        clearInterval(timer);
        rejectRenewal(failure);
        controller.abort(failure);
      } finally {
        renewing = false;
      }
    }, this.renewIntervalMs);
    timer.unref?.();

    try {
      return await Promise.race([
        Promise.resolve().then(() => fn(controller.signal)),
        renewalFailed,
      ]);
    } finally {
      stopped = true;
      clearInterval(timer);
    }
  }

  async runWithRedis(key, fn) {
    const redis = await this.getRedis();
    if (!redis) return fn();

    const lockKey = `${this.keyPrefix}${key}`;
    const token = randomUUID();
    await this.acquire(redis, lockKey, token);
    try {
      return await this.runRenewing(redis, lockKey, token, fn);
    } finally {
      await redis.eval(RELEASE_SCRIPT, 1, lockKey, token).catch(() => {});
    }
  }

  async run(key, fn) {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);

    await previous;
    try {
      return await this.runWithRedis(key, fn);
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
