import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => {
  const store = new Map();
  return {
    store,
    get: vi.fn(async (key) => store.get(key) ?? null),
    set: vi.fn(async (key, value) => { store.set(key, value); }),
    delete: vi.fn(async (key) => { store.delete(key); }),
  };
});

vi.mock('../src/cache/redis.js', () => ({
  RedisBackend: class {
    get(key) { return mock.get(key); }
    set(key, value) { return mock.set(key, value); }
    delete(key) { return mock.delete(key); }
  },
}));

const {
  buildBalanceCacheKey,
  getCachedBalance,
  getNetworkPassphraseHash,
  invalidateBalanceCache,
} = await import('../src/cache/balanceCache.js');

const TESTNET = 'Test SDF Network ; September 2015';
const PUBLIC = 'Public Global Stellar Network ; September 2015';
const ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

beforeEach(() => {
  mock.store.clear();
  vi.clearAllMocks();
});

describe('balanceCache key shape', () => {
  it('includes the network passphrase hash so testnet and mainnet never collide', () => {
    const testnetKey = buildBalanceCacheKey({ accountId: ACCOUNT, networkPassphrase: TESTNET });
    const publicKey = buildBalanceCacheKey({ accountId: ACCOUNT, networkPassphrase: PUBLIC });
    expect(testnetKey).toContain(getNetworkPassphraseHash(TESTNET));
    expect(testnetKey).not.toBe(publicKey);
    expect(testnetKey).toBe(buildBalanceCacheKey({ accountId: ACCOUNT, networkPassphrase: TESTNET }));
  });

  it('includes the asset key', () => {
    expect(buildBalanceCacheKey({ accountId: ACCOUNT, asset: 'XLM', networkPassphrase: TESTNET }))
      .toContain(':XLM');
    expect(buildBalanceCacheKey({
      accountId: ACCOUNT,
      asset: { asset_code: 'USDC', asset_issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5' },
      networkPassphrase: TESTNET,
    })).toContain(':USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
  });

  it('caches separately per network', async () => {
    const fetchTestnet = vi.fn(async () => ({ network: 'testnet' }));
    const fetchPublic = vi.fn(async () => ({ network: 'public' }));

    const first = await getCachedBalance(ACCOUNT, fetchTestnet, { networkPassphrase: TESTNET });
    const second = await getCachedBalance(ACCOUNT, fetchTestnet, { networkPassphrase: TESTNET });
    const third = await getCachedBalance(ACCOUNT, fetchPublic, { networkPassphrase: PUBLIC });

    expect(first).toEqual(second);
    expect(fetchTestnet).toHaveBeenCalledTimes(1);
    expect(third).toEqual({ network: 'public' });
    expect(fetchPublic).toHaveBeenCalledTimes(1);
  });

  it('invalidates the affected account/asset and the aggregate entry on payment success', async () => {
    const aggregateKey = buildBalanceCacheKey({ accountId: ACCOUNT, networkPassphrase: TESTNET });
    const xlmKey = buildBalanceCacheKey({ accountId: ACCOUNT, asset: 'XLM', networkPassphrase: TESTNET });
    const usdcKey = buildBalanceCacheKey({ accountId: ACCOUNT, asset: 'USDC', networkPassphrase: TESTNET });

    await getCachedBalance(ACCOUNT, async () => 'aggregate', { networkPassphrase: TESTNET });
    await getCachedBalance(ACCOUNT, async () => 'xlm', { asset: 'XLM', networkPassphrase: TESTNET });
    await getCachedBalance(ACCOUNT, async () => 'usdc', { asset: 'USDC', networkPassphrase: TESTNET });

    await invalidateBalanceCache(ACCOUNT, { asset: 'XLM', networkPassphrase: TESTNET });

    expect(mock.store.has(aggregateKey)).toBe(false);
    expect(mock.store.has(xlmKey)).toBe(false);
    expect(mock.store.has(usdcKey)).toBe(true);
  });
});
