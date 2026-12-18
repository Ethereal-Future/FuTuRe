/**
 * Stroop math utilities for precise XLM ↔ stroop conversions.
 *
 * 1 XLM = 10,000,000 stroops (1e7).
 *
 * All intermediate calculations use BigInt to avoid floating-point
 * rounding errors. Fee percentage calculations round *up* to the nearest
 * valid stroop so that sub-cent amounts never produce 1-stroop
 * underpayments that cause `tx_bad_fee` rejections on Horizon.
 *
 * Fixes ISSUE-316.
 */

const STROOPS_PER_XLM = 10_000_000n;
const STROOPS_PER_XLM_NUM = 10_000_000;

/**
 * Maximum XLM supply (integer part cap for xlmToStroops).
 */
const MAX_XLM_SUPPLY = 50_000_000_000n;

/**
 * Strict decimal pattern: optional sign, digits, optional fractional part.
 * Exponent notation (e.g. "1e-7", "2.5E2") and non-numeric characters are
 * rejected.
 */
const DECIMAL_PATTERN = /^[+-]?\d+(?:\.\d+)?$/;

/**
 * Convert an XLM amount (string or number) to an integer stroop count.
 * Fractional stroops are rounded up so the resulting fee always meets
 * the network minimum.
 *
 * The input must be a plain decimal string (or number) — exponent notation
 * such as `1e-7` or `2.5E2` is rejected. The integer part is capped at the
 * documented maximum XLM supply (50,000,000,000 XLM).
 *
 * @param {string|number} xlm - Amount in XLM
 * @returns {bigint} Stroop count (≥ 0)
 * @throws {TypeError} If the input is not a finite, non-negative decimal
 */
export function xlmToStroops(xlm) {
  const raw = typeof xlm === 'number' ? String(xlm) : xlm;
  if (typeof raw !== 'string' || !DECIMAL_PATTERN.test(raw.trim())) {
    throw new TypeError(
      `xlmToStroops: invalid XLM amount "${xlm}" (expected a plain decimal, exponent notation is not allowed)`
    );
  }
  const str = raw.trim();
  if (str.startsWith('-')) {
    throw new TypeError(`xlmToStroops: invalid XLM amount "${xlm}" (must be ≥ 0)`);
  }
  const unsigned = str.startsWith('+') ? str.slice(1) : str;
  const [wholePart, fracPart = ''] = unsigned.split('.');

  const whole = BigInt(wholePart);
  if (whole > MAX_XLM_SUPPLY) {
    throw new TypeError(
      `xlmToStroops: XLM amount "${xlm}" exceeds maximum supply of ${MAX_XLM_SUPPLY} XLM`
    );
  }

  const wholeStroops = whole * STROOPS_PER_XLM;
  // Pad/truncate the fractional part to 7 digits, then round up any remainder.
  const padded = fracPart.padEnd(7, '0');
  const fracStroops = BigInt(padded.slice(0, 7));
  const hasRemainder = /[1-9]/.test(fracPart.slice(7));
  const fractionalStroops = hasRemainder ? fracStroops + 1n : fracStroops;

  return wholeStroops + fractionalStroops;
}

/**
 * Convert a stroop count to an XLM amount string with up to 7 decimal
 * places (the maximum Stellar precision).
 *
 * @param {bigint|number|string} stroops - Integer stroop count
 * @returns {string} XLM amount, e.g. "1.2345678"
 * @throws {TypeError} If the input is not a valid non-negative integer
 */
export function stroopsToXlm(stroops) {
  const n = BigInt(stroops);
  if (n < 0n) throw new TypeError(`stroopsToXlm: stroop count must be ≥ 0, got ${stroops}`);
  const whole = n / STROOPS_PER_XLM;
  const remainder = n % STROOPS_PER_XLM;
  if (remainder === 0n) return `${whole}`;
  // Zero-pad the fractional part to 7 digits then trim trailing zeros.
  const frac = remainder.toString().padStart(7, '0').replace(/0+$/, '');
  return `${whole}.${frac}`;
}

/**
 * Calculate a fee given a base stroop amount and a percentage rate.
 *
 * Rounding rule: the result is rounded half up to the nearest whole stroop
 * (a fractional part of exactly 0.5 stroops rounds up). The returned value
 * is always an integer stroop count.
 *
 * @param {bigint|number|string} baseStroops - Base fee in stroops
 * @param {number} ratePercent - Fee rate in percent (e.g. 1.5 for 1.5%)
 * @returns {bigint} Fee in whole stroops (round-half-up)
 * @throws {TypeError} If inputs are invalid (negative or non-finite)
 */
export function calculateFeeStroops(baseStroops, ratePercent) {
  if (typeof baseStroops === 'number' && !Number.isFinite(baseStroops)) {
    throw new TypeError(`calculateFeeStroops: baseStroops must be a finite number`);
  }
  let base;
  try {
    base = BigInt(baseStroops);
  } catch {
    throw new TypeError(`calculateFeeStroops: baseStroops must be an integer, got ${baseStroops}`);
  }
  if (base < 0n) throw new TypeError(`calculateFeeStroops: baseStroops must be ≥ 0`);
  const rate = Number(ratePercent);
  if (!Number.isFinite(rate) || rate < 0) {
    throw new TypeError(`calculateFeeStroops: ratePercent must be a non-negative finite number`);
  }
  if (rate === 0) return 0n;

  // Compute using scaled integer arithmetic to preserve sub-cent precision.
  // We scale the rate by 1e9 to retain fractional stroop accuracy before
  // applying round-half-up.
  const SCALE = 1_000_000_000n;
  const scaledRate = BigInt(Math.round(rate * Number(SCALE)));
  const scaledFee = base * scaledRate;
  // Round half up: floor((a + b/2) / b)
  const fee = (scaledFee + SCALE / 2n) / SCALE;
  return fee;
}

/**
 * Add a surge multiplier to a base fee, rounding up.
 *
 * @param {bigint|number|string} baseStroops
 * @param {number} multiplier - e.g. 1.5 for 1.5×
 * @returns {bigint}
 */
export function applyFeeMultiplier(baseStroops, multiplier) {
  const base = BigInt(baseStroops);
  const factor = Number(multiplier);
  if (!Number.isFinite(factor) || factor < 1) {
    throw new TypeError(`applyFeeMultiplier: multiplier must be ≥ 1, got ${multiplier}`);
  }
  const SCALE = 1_000_000_000n;
  const scaledFactor = BigInt(Math.round(factor * Number(SCALE)));
  const scaled = base * scaledFactor;
  return (scaled + SCALE - 1n) / SCALE;
}
