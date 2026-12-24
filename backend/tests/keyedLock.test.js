import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { KeyedLock, LockRenewalError } from '../src/eventSourcing/keyedLock.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Minimal stand-in for the ioredis SET and Lua commands used by KeyedLock. */
class FakeRedis {
  constructor() {
    this.values = new Map();
    this.expiries = new Map();
    this.evalCalls = [];
    this.failRenew = false;
  }

  evict(key) {
    const expiresAt = this.expiries.get(key);
    if (expiresAt !== undefined && Date.now() >= expiresAt) {
      this.values.delete(key);
      this.expiries.delete(key);
    }
  }

  async set(key, value, ...args) {
    this.evict(key);
    if (args.includes('NX') && this.values.has(key)) return null;
    this.values.set(key, value);
    const px = args.indexOf('PX');
    const ex = args.indexOf('EX');
    if (px !== -1) this.expiries.set(key, Date.now() + Number(args[px + 1]));
    else if (ex !== -1) this.expiries.set(key, Date.now() + Number(args[ex + 1]) * 1000);
    else this.expiries.delete(key);
    return 'OK';
  }

  async eval(script, _numKeys, key, ...args) {
    this.evalCalls.push({ script, key, args });
    if (this.failRenew && script.includes('pexpire')) throw new Error('redis down');
    this.evict(key);
    const token = args[0];
    if (this.values.get(key) !== token) return 0;
    if (script.includes('pexpire')) {
      this.expiries.set(key, Date.now() + Number(args[1]));
      return 1;
    }
    if (script.includes('del')) {
      this.values.delete(key);
      this.expiries.delete(key);
      return 1;
    }
    return 0;
  }

  renewCalls() {
    return this.evalCalls.filter((call) => call.script.includes('pexpire'));
  }
}

describe('KeyedLock', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('serializes calls per key in-process without Redis', async () => {
    const lock = new KeyedLock({ redis: null });
    let finishFirst;
    const order = [];
    const first = lock.run('a', async () => {
      order.push('a1-start');
      await new Promise((resolve) => {
        finishFirst = resolve;
      });
      order.push('a1-end');
      return 'first';
    });
    const second = lock.run('a', async () => {
      order.push('a2');
      return 'second';
    });
    const otherKey = lock.run('b', async () => 'other');

    await expect(otherKey).resolves.toBe('other');
    expect(order).toEqual(['a1-start']);

    finishFirst();
    await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second']);
    expect(order).toEqual(['a1-start', 'a1-end', 'a2']);
  });

  it('keeps exclusive ownership when a handler outlives the lock TTL', async () => {
    const redis = new FakeRedis();
    const lock = new KeyedLock({ redis, ttlMs: 30, renewIntervalMs: 10 });
    const handler = lock.run('agg', async () => {
      await sleep(100);
      return 'done';
    });

    await vi.advanceTimersByTimeAsync(50);
    // The original TTL has passed, but the heartbeat must still hold the lock.
    await expect(redis.set('keyed-lock:agg', 'other-worker', 'PX', 30, 'NX')).resolves.toBeNull();
    expect(redis.values.get('keyed-lock:agg')).not.toBe('other-worker');

    await vi.advanceTimersByTimeAsync(50);
    await expect(handler).resolves.toBe('done');
    expect(redis.renewCalls().length).toBeGreaterThanOrEqual(2);
    expect(redis.values.has('keyed-lock:agg')).toBe(false);
  });

  it('releases only when the stored token still matches', async () => {
    const redis = new FakeRedis();
    const lock = new KeyedLock({ redis, ttlMs: 30, renewIntervalMs: 10 });
    const result = await lock.run('agg', async () => {
      // Simulate the lock expiring and another worker claiming it.
      redis.values.set('keyed-lock:agg', 'other-worker');
      return 'done';
    });

    expect(result).toBe('done');
    expect(redis.values.get('keyed-lock:agg')).toBe('other-worker');

    await vi.advanceTimersByTimeAsync(100);
    expect(redis.renewCalls()).toHaveLength(0);
  });

  it('aborts the handler and surfaces an error when the lock is lost', async () => {
    const redis = new FakeRedis();
    const lock = new KeyedLock({ redis, ttlMs: 30, renewIntervalMs: 10 });
    let signal;
    const handler = lock.run('agg', async (abortSignal) => {
      signal = abortSignal;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 1000);
        abortSignal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(abortSignal.reason);
        });
      });
    });
    const rejection = expect(handler).rejects.toMatchObject({
      name: 'LockRenewalError',
      code: 'LOCK_RENEWAL_FAILED',
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(redis.values.has('keyed-lock:agg')).toBe(true);
    redis.values.set('keyed-lock:agg', 'other-worker');
    await vi.advanceTimersByTimeAsync(10);

    await rejection;
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBeInstanceOf(LockRenewalError);
    expect(redis.values.get('keyed-lock:agg')).toBe('other-worker');
  });

  it('surfaces transient renewal errors and releases its own lock', async () => {
    const redis = new FakeRedis();
    const lock = new KeyedLock({ redis, ttlMs: 30, renewIntervalMs: 10 });
    const handler = lock.run('agg', async (abortSignal) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 1000);
        abortSignal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(abortSignal.reason);
        });
      });
    });
    const rejection = expect(handler).rejects.toMatchObject({
      name: 'LockRenewalError',
      code: 'LOCK_RENEWAL_FAILED',
      cause: { message: 'redis down' },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(redis.values.has('keyed-lock:agg')).toBe(true);
    redis.failRenew = true;
    await vi.advanceTimersByTimeAsync(10);

    await rejection;
    expect(redis.values.has('keyed-lock:agg')).toBe(false);
  });
});
