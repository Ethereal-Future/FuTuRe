/**
 * Example: Multi-Level Cache
 */

import { describe, it, expect } from 'vitest';
import { createMultiLevelCache } from '../src/cache/multi-level.js';

describe('Multi-Level Cache', () => {
  it('should set and get from L1', async () => {
    const cache = createMultiLevelCache();
    await cache.set('key1', 'value1');
    const value = await cache.get('key1');
    expect(value).toBe('value1');
  });

  it('should track hits and misses', async () => {
    const cache = createMultiLevelCache();
    await cache.set('key1', 'value1');
    await cache.get('key1');
    await cache.get('key2');

    const stats = cache.getStats();
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(1);
  });

  it('should delete keys', async () => {
    const cache = createMultiLevelCache();
    await cache.set('key1', 'value1');
    await cache.delete('key1');
    const value = await cache.get('key1');
    expect(value).toBeNull();
  });

  it('should clear cache', async () => {
    const cache = createMultiLevelCache();
    await cache.set('key1', 'value1');
    await cache.set('key2', 'value2');
    await cache.clear();
    expect(cache.getStats().size).toBe(0);
  });

  it('should handle TTL expiration', async () => {
    const cache = createMultiLevelCache({ ttl: 100 });
    await cache.set('key1', 'value1', 100);
    expect(await cache.get('key1')).toBe('value1');

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await cache.get('key1')).toBeNull();
  });

  it('invalidates negative L1 entries when another instance populates L2', async () => {
    const store = new Map();
    const subscribers = new Map();
    const channel = 'cache:invalidation';
    const l2 = {
      async get(key) {
        return store.has(key) ? store.get(key) : null;
      },
      async set(key, value) {
        store.set(key, value);
      },
      async delete(key) {
        store.delete(key);
      },
      async clear() {
        store.clear();
      },
      async subscribe(incomingChannel, handler) {
        if (!subscribers.has(incomingChannel)) subscribers.set(incomingChannel, []);
        subscribers.get(incomingChannel).push(handler);
      },
      async publish(incomingChannel, message) {
        const handlers = subscribers.get(incomingChannel) || [];
        setImmediate(() => handlers.forEach((handler) => handler(incomingChannel, message)));
      },
    };

    const cacheA = createMultiLevelCache({ l2, negativeTTL: 1000 });
    const cacheB = createMultiLevelCache({ l2, negativeTTL: 1000 });
    await cacheA.get('account:missing');
    expect(await cacheA.get('account:missing')).toBeNull();

    await cacheB.set('account:missing', 'created');
    await new Promise((resolve) => setImmediate(resolve));

    expect(await cacheA.get('account:missing')).toBe('created');
  });

  it('supports disabling negative caching per namespace', async () => {
    const l2 = {
      async get() { return null; },
      async set() {},
    };
    const cache = createMultiLevelCache({
      l2,
      negativeTTL: 100,
      negativeCaching: { enabled: true, namespaces: { session: false } },
    });

    cache.setNegativeCaching('account', false);
    await cache.get('account:1');
    expect(cache.l1.has('account:1')).toBe(false);

    await cache.get('session:1');
    expect(cache.l1.has('session:1')).toBe(false);
  });
});
