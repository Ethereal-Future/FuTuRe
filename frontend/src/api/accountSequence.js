import apiClient from './client.js';

const KEY_PREFIX = 'stellar_last_sequence:';

/**
 * Fetch the account's live (uncached) ledger sequence number and remember it,
 * so payments queued while offline have a baseline to be checked against.
 *
 * @returns {Promise<string>} sequence as a decimal string (it exceeds 2^53)
 */
export async function fetchAccountSequence(publicKey) {
  const { data } = await apiClient.get(`/api/stellar/account/${publicKey}/sequence`);
  const sequence = BigInt(data.sequence).toString();
  try {
    localStorage.setItem(`${KEY_PREFIX}${publicKey}`, sequence);
  } catch {
    // storage unavailable — later offline payments simply have no baseline
  }
  return sequence;
}

/** Last sequence seen for the account while online, or null if unknown. */
export function getLastKnownSequence(publicKey) {
  try {
    const stored = localStorage.getItem(`${KEY_PREFIX}${publicKey}`);
    return stored && /^\d+$/.test(stored) ? stored : null;
  } catch {
    return null;
  }
}
