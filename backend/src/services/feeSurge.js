import { createRedisBackend } from '../cache/redis.js';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const REDIS_KEY = 'fee:samples';
export const SURGE_THRESHOLD = 5;

// Documented sampling rate: one sample per minute. The ring buffer is sized so
// it can hold the entire seven-day window at that rate, keeping memory constant
// under sustained writes.
const DEFAULT_SAMPLING_INTERVAL_MS = 60 * 1000;
const SAMPLING_INTERVAL_MS = Number(process.env.FEE_SAMPLING_INTERVAL_MS) > 0
  ? Number(process.env.FEE_SAMPLING_INTERVAL_MS)
  : DEFAULT_SAMPLING_INTERVAL_MS;
export const FEE_BUFFER_CAPACITY = Math.max(1, Math.ceil(SEVEN_DAYS_MS / SAMPLING_INTERVAL_MS));

// Fixed-size ring buffer (time-ordered) backed by a Redis sorted set so history
// survives restarts. Redis is optional; without it we fall back to memory only.
const feeBuffer = new Array(FEE_BUFFER_CAPACITY).fill(null);
let head = 0; // index of the oldest sample
let count = 0;
let redis = null;
let hydrating = false;
if (process.env.NODE_ENV !== 'test') {
  try {
    const backend = createRedisBackend();
    if (backend.isConfigured()) redis = backend.client;
  } catch { /* Redis unavailable — memory only */ }
}

/** Index of the i-th sample in chronological order (0 = oldest). */
function slotAt(i) {
  return (head + i) % FEE_BUFFER_CAPACITY;
}

/** Append a sample to the ring buffer, overwriting the oldest slot when full. */
function pushSample(sample) {
  if (count < FEE_BUFFER_CAPACITY) {
    feeBuffer[slotAt(count)] = sample;
    count++;
  } else {
    feeBuffer[head] = sample;
    head = (head + 1) % FEE_BUFFER_CAPACITY;
  }
}

/** Drop samples older than the cutoff. Samples are time-ordered, so only the head is scanned. */
function pruneExpired(cutoff) {
  let i = 0;
  while (i < count && feeBuffer[slotAt(i)].timestamp <= cutoff) i++;
  if (i > 0) {
    for (let j = 0; j < i; j++) feeBuffer[slotAt(j)] = null;
    head = (head + i) % FEE_BUFFER_CAPACITY;
    count -= i;
  }
}

/** Snapshot of the buffer contents in chronological order. */
function getSamples() {
  const out = new Array(count);
  for (let i = 0; i < count; i++) out[i] = feeBuffer[slotAt(i)];
  return out;
}

/** Replace the buffer contents with the given samples (assumed time-ordered). */
function replaceSamples(samples) {
  feeBuffer.fill(null);
  head = 0;
  count = 0;
  for (const s of samples) pushSample(s);
}

/**
 * Load persisted fee samples from Redis into memory.
 * @returns {Promise<void>}
 */
export async function hydrateFeeHistory() {
  if (!redis) return;
  hydrating = true;
  try {
    const cutoff = Date.now() - SEVEN_DAYS_MS;
    await redis.zremrangebyscore(REDIS_KEY, '-inf', cutoff);
    const raw = await redis.zrangebyscore(REDIS_KEY, cutoff, '+inf', 'WITHSCORES');
    const byTimestamp = new Map();
    for (let i = 0; i < raw.length; i += 2) {
      const timestamp = Number(raw[i + 1]);
      if (!Number.isFinite(timestamp)) continue;
      byTimestamp.set(timestamp, { fee: Number(raw[i].split(':')[0]), timestamp });
    }
    for (const existing of getSamples()) {
      if (!byTimestamp.has(existing.timestamp)) byTimestamp.set(existing.timestamp, existing);
    }
    const merged = [...byTimestamp.values()].sort((a, b) => a.timestamp - b.timestamp);
    replaceSamples(merged);
  } catch { /* fall back to in-memory only */ } finally {
    hydrating = false;
  }
}

function persistSample(feeStroops, now) {
  if (!redis || hydrating) return;
  const cutoff = now - SEVEN_DAYS_MS;
  redis
    .multi()
    .zadd(REDIS_KEY, now, `${feeStroops}:${now}:${Math.random().toString(36).slice(2, 8)}`)
    .zremrangebyscore(REDIS_KEY, '-inf', cutoff)
    .pexpire(REDIS_KEY, SEVEN_DAYS_MS)
    .exec()
    .catch(() => {});
}

hydrateFeeHistory();

/**
 * Record an observed network fee sample for rolling surge detection.
 * Samples older than seven days are pruned on every call.
 * @param {number} feeStroops - Observed fee in stroops
 * @returns {void}
 */
export function recordFeeSample(feeStroops) {
  const now = Date.now();
  pruneExpired(now - SEVEN_DAYS_MS);
  pushSample({ fee: feeStroops, timestamp: now });
  persistSample(feeStroops, now);
}

/**
 * Compute the average fee across all samples recorded in the last seven days.
 * @returns {number|null} Average fee in stroops, or null if no samples are in range
 */
export function getSevenDayAverageFee() {
  pruneExpired(Date.now() - SEVEN_DAYS_MS);
  if (count === 0) return null;
  let sum = 0;
  for (let i = 0; i < count; i++) sum += feeBuffer[slotAt(i)].fee;
  return sum / count;
}

/**
 * Determine whether a current fee represents a surge relative to the recent average.
 * @param {number} currentFee - Fee to evaluate, in stroops
 * @param {number|null} averageFee - Baseline average fee (e.g. from getSevenDayAverageFee)
 * @param {number} [threshold=SURGE_THRESHOLD] - Ratio above which a surge is flagged
 * @returns {{surge: boolean, ratio: number, threshold: number}} Whether a surge was detected, the fee ratio, and the threshold used
 */
export function detectFeeSurge(currentFee, averageFee, threshold = SURGE_THRESHOLD) {
  if (!averageFee || averageFee <= 0) {
    return { surge: false, ratio: 1, threshold };
  }
  const ratio = currentFee / averageFee;
  return {
    surge: ratio > threshold,
    ratio: Math.round(ratio * 100) / 100,
    threshold,
  };
}

/**
 * Clear all recorded fee samples.
 * @returns {void}
 */
export function resetFeeHistory() {
  feeBuffer.fill(null);
  head = 0;
  count = 0;
  redis?.del(REDIS_KEY).catch(() => {});
}

/**
 * Replace the recorded fee samples wholesale (e.g. to seed state for tests or from persisted history).
 * @param {Array<{fee: number, timestamp: number}>} samples - Samples to install
 * @returns {void}
 */
export function setFeeHistory(samples) {
  replaceSamples([...samples].sort((a, b) => a.timestamp - b.timestamp));
}
