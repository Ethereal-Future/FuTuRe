/**
 * Testnet Account Manager
 * Creates and funds Stellar testnet accounts for integration tests.
 * Uses Friendbot to fund accounts so no real XLM is needed.
 */

import * as StellarSDK from '@stellar/stellar-sdk';

const HORIZON_TESTNET = 'https://horizon-testnet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';
const server = new StellarSDK.Horizon.Server(HORIZON_TESTNET);

const FRIENDBOT_MAX_ATTEMPTS = 3;
const RETRY_AFTER_DEFAULT_MS = 1000;
const RETRY_AFTER_MAX_MS = 30000;

/**
 * Parse a Retry-After header value (delta-seconds or HTTP-date) into milliseconds.
 * Falls back to a sane default and caps the wait to avoid stalling CI.
 * @param {string | null} headerValue
 * @returns {number}
 */
function parseRetryAfterMs(headerValue) {
  if (!headerValue) return RETRY_AFTER_DEFAULT_MS;

  const trimmed = headerValue.trim();

  // delta-seconds format, e.g. "5"
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return Math.min(Math.max(ms, 0), RETRY_AFTER_MAX_MS);
  }

  // HTTP-date format, e.g. "Wed, 21 Oct 2015 07:28:00 GMT"
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const ms = dateMs - Date.now();
    return Math.min(Math.max(ms, 0), RETRY_AFTER_MAX_MS);
  }

  return RETRY_AFTER_DEFAULT_MS;
}

/**
 * Generate a fresh keypair and fund it via Friendbot.
 * Retries up to 3 attempts, honoring Retry-After on HTTP 429 responses.
 * @returns {{ publicKey: string, secretKey: string }}
 */
export async function createFundedTestAccount() {
  const keypair = StellarSDK.Keypair.random();
  const publicKey = keypair.publicKey();

  let lastError;
  for (let attempt = 1; attempt <= FRIENDBOT_MAX_ATTEMPTS; attempt++) {
    const res = await fetch(`${FRIENDBOT_URL}?addr=${publicKey}`);

    if (res.ok) {
      return { publicKey, secretKey: keypair.secret() };
    }

    lastError = `Friendbot failed for ${publicKey}: ${res.status} ${res.statusText}`;

    if (res.status === 429 && attempt < FRIENDBOT_MAX_ATTEMPTS) {
      const delayMs = parseRetryAfterMs(res.headers.get('Retry-After'));
      await new Promise((r) => setTimeout(r, delayMs));
      continue;
    }

    if (attempt < FRIENDBOT_MAX_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, RETRY_AFTER_DEFAULT_MS));
      continue;
    }
  }

  throw new Error(
    `${lastError} (exhausted ${FRIENDBOT_MAX_ATTEMPTS} attempts)`
  );
}

/**
 * Load the XLM balance for an account.
 * @param {string} publicKey
 * @returns {string} balance string e.g. "10000.0000000"
 */
export async function getXLMBalance(publicKey) {
  const account = await server.loadAccount(publicKey);
  const xlm = account.balances.find((b) => b.asset_type === 'native');
  return xlm ? xlm.balance : '0';
}

/**
 * Wait until an account exists on the testnet (poll up to maxAttempts).
 * Useful after Friendbot to ensure the account is indexed.
 */
export async function waitForAccount(publicKey, maxAttempts = 10, delayMs = 1000) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      await server.loadAccount(publicKey);
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error(`Account ${publicKey} not found after ${maxAttempts} attempts`);
}
