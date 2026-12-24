import { createHash } from 'node:crypto';
import { RedisBackend } from './redis.js';
import logger from '../config/logger.js';
import { getNetworkPassphrase } from '../config/stellar.js';

const TTL = parseInt(process.env.BALANCE_CACHE_TTL_SECONDS ?? '10', 10);
const KEY_PREFIX = 'balance';

let _backend = null;
function backend() {
  if (!_backend) _backend = new RedisBackend(process.env.REDIS_URL ?? null);
  return _backend;
}

/** Short, stable hash of the active Stellar network passphrase. */
export function getNetworkPassphraseHash(passphrase = getNetworkPassphrase()) {
  return createHash('sha256').update(String(passphrase)).digest('hex').slice(0, 16);
}

/** Normalize an asset identifier into the segment used in cache keys. */
export function normalizeAssetKey(asset) {
  if (asset === undefined || asset === null || asset === '' || asset === '*' || asset === 'all') {
    return '*';
  }
  if (typeof asset === 'object') {
    if (asset === 'native' || asset.asset_type === 'native') return 'XLM';
    const code = asset.asset_code ?? asset.code;
    const issuer = asset.asset_issuer ?? asset.issuer;
    return code ? (issuer ? `${code}:${issuer}` : String(code)) : '*';
  }
  return String(asset).trim() || '*';
}

/**
 * Build a cache key scoped by network passphrase hash, account id and asset.
 * Testnet and mainnet entries sharing Redis never collide.
 */
export function buildBalanceCacheKey({
  accountId,
  asset = '*',
  networkPassphrase = getNetworkPassphrase(),
} = {}) {
  return `${KEY_PREFIX}:${getNetworkPassphraseHash(networkPassphrase)}:${String(accountId).trim()}:${normalizeAssetKey(asset)}`;
}

function normalizeOptions(options) {
  if (typeof options === 'string') return { asset: options };
  return options ?? {};
}

/**
 * Return a cached balance for accountId (and optional asset), or call fetchFn
 * to populate it. Falls open on Redis errors — balance fetch is never blocked
 * by cache failure.
 */
export async function getCachedBalance(accountId, fetchFn, options = {}) {
  const { asset, networkPassphrase } = normalizeOptions(options);
  const key = buildBalanceCacheKey({ accountId, asset, networkPassphrase });
  try {
    const cached = await backend().get(key);
    if (cached !== null) {
      logger.debug('cache.balance.hit', { accountId, asset: normalizeAssetKey(asset) });
      return cached;
    }
  } catch {
    // Redis unavailable — fall through to live fetch
  }

  const value = await fetchFn();

  try {
    await backend().set(key, value, TTL);
  } catch {
    // Non-critical — serve the value even if caching fails
  }

  return value;
}

/**
 * Invalidate cached balances for accountId on successful payment submission.
 * When an asset is provided, both that asset's entry and the aggregate
 * (`*`) entry are removed; other assets remain cached. With no asset, the
 * aggregate entry is removed.
 */
export async function invalidateBalanceCache(accountId, options = {}) {
  const { asset, networkPassphrase } = normalizeOptions(options);
  const passphrase = networkPassphrase ?? getNetworkPassphrase();
  const keys = [buildBalanceCacheKey({ accountId, asset: '*', networkPassphrase: passphrase })];
  const assetKey = normalizeAssetKey(asset);
  if (assetKey !== '*') {
    keys.push(buildBalanceCacheKey({ accountId, asset: assetKey, networkPassphrase: passphrase }));
  }
  try {
    await Promise.all(keys.map((key) => backend().delete(key)));
  } catch {
    // Non-critical
  }
}
