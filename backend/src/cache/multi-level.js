/**
 * Multi-Level Cache
 * Implement in-memory and distributed caching layers
 */

export class MultiLevelCache {
  constructor(options = {}) {
    this.l1 = new Map(); // In-memory cache
    this.l2 = options.l2 || null; // Distributed cache (Redis, etc.)
    this.ttl = options.ttl || 3600000; // 1 hour default
    this.namespace = options.namespace || 'default';
    this.negativeTTL = this.normalizeTTL(
      options.negativeTTL ?? options.negativeTtl ?? options.negativeCacheTTL ?? 5000,
    );
    this.negativeCacheConfig = this.normalizeNegativeCacheConfig(options);
    this.invalidationChannel = options.invalidationChannel || 'cache:invalidation';
    this.stats = { hits: 0, misses: 0, sets: 0 };
    this.subscribePromise = null;
    void this.subscribeToInvalidations();
  }

  normalizeTTL(ttl) {
    const value = Number(ttl);
    return Number.isFinite(value) && value > 0 ? value : 5000;
  }

  normalizeNegativeCacheConfig(options) {
    const config = options.negativeCaching ?? options.negativeCache ?? true;
    if (typeof config === 'boolean') {
      return { default: config, namespaces: {} };
    }
    if (typeof config === 'object' && config !== null) {
      const namespaces = {
        ...(config.namespaces || {}),
        ...(options.negativeCachingNamespaces || {}),
      };
      for (const [namespace, value] of Object.entries(config)) {
        if (!['enabled', 'ttl', 'namespaces'].includes(namespace)) {
          namespaces[namespace] = value;
        }
      }
      return {
        default: config.enabled !== false,
        ttl: this.normalizeTTL(config.ttl ?? this.negativeTTL),
        namespaces,
      };
    }
    return { default: true, namespaces: {} };
  }

  namespaceForKey(key) {
    if (this.namespace && this.namespace !== 'default') return this.namespace;
    const text = String(key);
    const separator = text.indexOf(':');
    return separator > 0 ? text.slice(0, separator) : 'default';
  }

  isNegativeCachingEnabled(key) {
    const namespace = this.namespaceForKey(key);
    const configured = this.negativeCacheConfig.namespaces[namespace];
    if (typeof configured === 'boolean') return configured;
    if (typeof configured === 'object' && configured !== null) {
      if (typeof configured.enabled === 'boolean') return configured.enabled;
    }
    return this.negativeCacheConfig.default;
  }

  negativeTTLForKey(key) {
    const namespace = this.namespaceForKey(key);
    const configured = this.negativeCacheConfig.namespaces[namespace];
    if (typeof configured === 'object' && configured !== null) {
      if (configured.ttl !== undefined) return this.normalizeTTL(configured.ttl);
    }
    return this.negativeCacheConfig.ttl ?? this.negativeTTL;
  }

  setNegativeCaching(namespace, enabled) {
    this.negativeCacheConfig.namespaces[namespace] = Boolean(enabled);
  }

  setNegativeCacheNamespace(namespace, enabled) {
    this.setNegativeCaching(namespace, enabled);
  }

  setNegativeCacheEnabled(namespace, enabled) {
    this.setNegativeCaching(namespace, enabled);
  }

  async subscribeToInvalidations() {
    if (!this.l2 || typeof this.l2.subscribe !== 'function') return;
    this.subscribePromise = this.l2.subscribe(
      this.invalidationChannel,
      (channel, message) => {
        if (channel !== this.invalidationChannel) return;
        try {
          const update = typeof message === 'string' ? JSON.parse(message) : message;
          if (update?.action === 'delete') this.l1.delete(update.key);
          if (update?.action === 'clear') this.l1.clear();
        } catch {
          // Ignore malformed invalidation messages.
        }
      },
    );
  }

  async publishInvalidation(action, key = null) {
    if (!this.l2 || typeof this.l2.publish !== 'function') return;
    try {
      await this.l2.publish(
        this.invalidationChannel,
        JSON.stringify({ action, key, namespace: key ? this.namespaceForKey(key) : this.namespace }),
      );
    } catch {
      // Pub/sub failure must not make cache writes fail.
    }
  }

  async get(key) {
    // Try L1 first
    if (this.l1.has(key)) {
      const entry = this.l1.get(key);
      if (entry.expires > Date.now()) {
        if (entry.negative) {
          this.stats.hits++;
          return null;
        }
        this.stats.hits++;
        return entry.value;
      }
      this.l1.delete(key);
    }

    // Try L2
    if (this.l2) {
      try {
        const value = await this.l2.get(key);
        if (value !== null && value !== undefined) {
          if (value?.__negativeCacheMiss === true) {
            if (this.isNegativeCachingEnabled(key)) {
              this.l1.set(key, {
                value: null,
                negative: true,
                expires: Date.now() + this.negativeTTLForKey(key),
              });
              this.stats.hits++;
            }
            return null;
          }
          this.l1.set(key, { value, expires: Date.now() + this.ttl });
          this.stats.hits++;
          return value;
        }
      } catch (error) {
        // L2 failure, continue
      }
    }

    if (this.isNegativeCachingEnabled(key)) {
      const negativeTTL = this.negativeTTLForKey(key);
      this.l1.set(key, {
        value: null,
        negative: true,
        expires: Date.now() + negativeTTL,
      });
      if (this.l2) {
        try {
          await this.l2.set(
            key,
            { __negativeCacheMiss: true },
            Math.max(1, Math.ceil(negativeTTL / 1000)),
          );
        } catch {
          // Negative L1 caching still works if L2 is unavailable.
        }
      }
    }

    this.stats.misses++;
    return null;
  }

  async set(key, value, ttl = this.ttl) {
    this.l1.delete(key);
    this.l1.set(key, { value, expires: Date.now() + ttl });

    if (this.l2) {
      try {
        await this.l2.set(key, value, ttl);
      } catch (error) {
        // L2 failure, continue with L1
      }
      await this.publishInvalidation('delete', key);
    }

    this.stats.sets++;
  }

  async delete(key) {
    this.l1.delete(key);
    if (this.l2) {
      try {
        await this.l2.delete(key);
      } catch (error) {
        // L2 failure
      }
      await this.publishInvalidation('delete', key);
    }
  }

  async clear() {
    this.l1.clear();
    if (this.l2) {
      try {
        await this.l2.clear();
      } catch (error) {
        // L2 failure
      }
      await this.publishInvalidation('clear');
    }
  }

  getStats() {
    const total = this.stats.hits + this.stats.misses;
    return {
      ...this.stats,
      hitRate: total > 0 ? ((this.stats.hits / total) * 100).toFixed(2) + '%' : '0%',
      size: this.l1.size,
    };
  }
}

export const createMultiLevelCache = (options) => new MultiLevelCache(options);
