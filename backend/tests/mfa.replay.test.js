import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const prismaMock = {
  mFASettings: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
};

vi.mock('../src/db/client.js', () => ({ default: prismaMock }));
vi.mock('../src/config/logger.js', () => ({ default: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('../src/config/secrets.js', () => ({
  encryptToEnvValue: (v) => v,
  decryptFromEnvValue: (v) => v,
}));

import speakeasy from 'speakeasy';
import mfaManager from '../src/security/mfa.js';

describe('MFA TOTP replay protection', () => {
  const userId = 'user-1';
  const secret = 'JBSWY3DPEHPK3PXP'; // base32

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects replay within the accepted window and allows the next step', async () => {
    // Simulate clock skew at window edge: token belongs to previous step (delta -1)
    const now = new Date('2026-01-01T00:00:45Z'); // step 1767225601/30? compute below
    vi.setSystemTime(now);

    const stepSeconds = 30;
    const currentStep = Math.floor(now.getTime() / 1000 / stepSeconds);
    // token for previous step (window edge)
    const prevStepTime = (currentStep - 1) * stepSeconds;
    const token = speakeasy.totp({ secret, encoding: 'base32', time: prevStepTime });

    // DB has no last accepted step
    prismaMock.mFASettings.findUnique.mockResolvedValue({ userId, secret: null, lastTotpStep: null });
    prismaMock.mFASettings.updateMany.mockResolvedValue({ count: 1 });

    await expect(mfaManager.verifyTOTP(userId, token, secret)).resolves.toBe(true);

    // Same code replayed: DB now shows lastTotpStep as accepted step
    const acceptedStep = currentStep - 1;
    prismaMock.mFASettings.findUnique.mockResolvedValue({ userId, secret: null, lastTotpStep: acceptedStep });
    prismaMock.mFASettings.updateMany.mockResolvedValue({ count: 0 });

    await expect(mfaManager.verifyTOTP(userId, token, secret)).rejects.toThrow('Invalid TOTP token');

    // Next time step works
    vi.setSystemTime(new Date((currentStep + 1) * stepSeconds * 1000 + 1000));
    const nextToken = speakeasy.totp({ secret, encoding: 'base32', time: (currentStep + 1) * stepSeconds });
    prismaMock.mFASettings.findUnique.mockResolvedValue({ userId, secret: null, lastTotpStep: acceptedStep });
    prismaMock.mFASettings.updateMany.mockResolvedValue({ count: 1 });

    await expect(mfaManager.verifyTOTP(userId, nextToken, secret)).resolves.toBe(true);
  });
});
