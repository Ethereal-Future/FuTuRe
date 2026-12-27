// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { hashPhrase } from './recoveryPhrase.js';
import { setupRecoveryPhrase, verifyRecoveryPhrase } from './recoveryStore.js';

describe('recovery phrase verification', () => {
  it('verifies the generated phrase and rejects incorrect input', () => {
    const phrase = setupRecoveryPhrase('timing-safe-user');

    expect(verifyRecoveryPhrase('timing-safe-user', phrase)).toBe(true);
    expect(verifyRecoveryPhrase('timing-safe-user', `${phrase} wrong`)).toBe(false);
    expect(verifyRecoveryPhrase('timing-safe-user', 'not a valid phrase')).toBe(false);
  });

  it('uses a fixed-length salted digest for each recovery hash', () => {
    const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const first = hashPhrase(phrase, Buffer.alloc(16, 1));
    const second = hashPhrase(phrase, Buffer.alloc(16, 2));

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(first).not.toBe(second);
  });

  it('does not verify an unknown user', () => {
    expect(
      verifyRecoveryPhrase(
        'unknown-user',
        'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
      ),
    ).toBe(false);
  });
});
