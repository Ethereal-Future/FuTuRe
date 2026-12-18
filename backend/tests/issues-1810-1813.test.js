/**
 * Coverage for Stellar Wave issues #1810-#1813:
 *  - #1810 typed, bounded slippage tolerance validation
 *  - #1811 clamped SEP-31 anchor polling delays
 *  - #1812 complete terminal SEP-31 status set
 *  - #1813 constant-time HMAC signature verification (hex/base64)
 */
import { createHmac } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@stellar/stellar-sdk', () => ({
  Asset: class {},
  Networks: { TESTNET: 'testnet', PUBLIC: 'public' },
  BASE_FEE: '100',
  Keypair: { fromSecret: vi.fn() },
  TransactionBuilder: class {},
  Operation: {},
}));

vi.mock('../src/config/env.js', () => ({
  getConfig: () => ({ stellar: { network: 'testnet' } }),
}));

vi.mock('../src/config/assets.js', () => ({ getIssuer: vi.fn(() => null) }));

vi.mock('../src/config/logger.js', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../src/db/client.js', () => ({
  default: {
    $transaction: vi.fn(),
    user: { upsert: vi.fn() },
    transaction: { create: vi.fn() },
    sep31Transaction: {
      create: vi.fn(),
      findMany: vi.fn(() => Promise.resolve([])),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

vi.mock('../src/eventSourcing/index.js', () => ({
  eventMonitor: { publishEvent: vi.fn() },
}));

vi.mock('../src/services/stellar.js', () => ({
  getHorizonServer: vi.fn(),
  withHorizonRetry: vi.fn(),
}));

vi.mock('../src/utils/stellarErrors.js', () => ({
  extractStellarErrorCode: vi.fn(),
  getStellarErrorInfo: vi.fn(() => ({ userMessage: 'Stellar error' })),
}));

vi.mock('../src/cache/balanceCache.js', () => ({ invalidateBalanceCache: vi.fn() }));

vi.mock('../src/services/sep10.js', () => ({
  authenticateWithAnchor: vi.fn(),
  validateSep31AnchorDomain: vi.fn(),
}));

vi.mock('../src/utils/ssrfValidator.js', () => ({
  assertDnsPin: vi.fn(),
  validatePublicHttpsUrl: vi.fn(),
}));

const FIXED_NOW = new Date('2026-12-18T12:00:00.000Z');
const makeRow = () => ({ createdAt: new Date(FIXED_NOW.getTime() - 30 * 1000) });

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.SEP31_MIN_POLL_DELAY_MS;
  delete process.env.SEP31_MAX_POLL_DELAY_MS;
});

describe('#1810 validateSlippageTolerance', () => {
  it('keeps the default and permits values across the documented 0-5 range', async () => {
    const { validateSlippageTolerance } = await import('../src/services/pathPayment.js');

    expect(validateSlippageTolerance(undefined)).toBe(0.5);
    expect(validateSlippageTolerance(0)).toBe(0);
    expect(validateSlippageTolerance(0.5)).toBe(0.5);
    expect(validateSlippageTolerance(5)).toBe(5);
  });

  it.each([
    ['above maximum', 5.1],
    ['unsafe high value', 50],
    ['negative', -0.1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['numeric string', '0.5'],
    ['malformed string', '5abc'],
    ['boolean', true],
  ])('rejects %s with a typed HTTP 400 error', async (_label, value) => {
    const { validateSlippageTolerance, SlippageToleranceError } = await import(
      '../src/services/pathPayment.js'
    );

    expect(() => validateSlippageTolerance(value)).toThrow(SlippageToleranceError);
    try {
      validateSlippageTolerance(value);
    } catch (error) {
      expect(error.status).toBe(400);
      expect(error.statusCode).toBe(400);
      expect(error.field).toBe('slippageTolerancePercent');
    }
  });
});

describe('#1811 calculateNextSep31PollAt delay clamping', () => {
  it('uses the phase-based delay when the anchor supplies no guidance', async () => {
    const { calculateNextSep31PollAt } = await import('../src/services/sep31.js');

    expect(
      calculateNextSep31PollAt(makeRow(), { status: 'pending_anchor' }, FIXED_NOW).toISOString(),
    ).toBe('2026-12-18T12:00:15.000Z');
  });

  it('applies the configured minimum to zero, missing, and negative delays', async () => {
    const { calculateNextSep31PollAt } = await import('../src/services/sep31.js');

    for (const transaction of [
      { status: 'pending_anchor', retry_after: 0 },
      { status: 'pending_anchor', retry_after: '' },
      { status: 'pending_anchor', retry_after: -10 },
    ]) {
      expect(
        calculateNextSep31PollAt(makeRow(), transaction, FIXED_NOW).toISOString(),
      ).toBe('2026-12-18T12:00:05.000Z');
    }
  });

  it('applies the configured maximum to oversized delays and logs the clamp', async () => {
    const logger = (await import('../src/config/logger.js')).default;
    const { calculateNextSep31PollAt } = await import('../src/services/sep31.js');

    expect(
      calculateNextSep31PollAt(
        makeRow(),
        { status: 'pending_anchor', retry_after: 3600 },
        FIXED_NOW,
      ).toISOString(),
    ).toBe('2026-12-18T12:10:00.000Z');
    expect(logger.warn).toHaveBeenCalledWith(
      'sep31.calculateNextPollAt.anchorDelayClamped',
      expect.objectContaining({ recommendedDelayMs: 3600000, clampedDelayMs: 600000 }),
    );
  });

  it('honours configurable bounds', async () => {
    process.env.SEP31_MIN_POLL_DELAY_MS = '1000';
    process.env.SEP31_MAX_POLL_DELAY_MS = '2000';
    const { calculateNextSep31PollAt } = await import('../src/services/sep31.js');

    expect(
      calculateNextSep31PollAt(makeRow(), { status: 'pending_anchor', retry_after: 0 }, FIXED_NOW)
        .toISOString(),
    ).toBe('2026-12-18T12:00:01.000Z');
    expect(
      calculateNextSep31PollAt(makeRow(), { status: 'pending_anchor', retry_after: 600 }, FIXED_NOW)
        .toISOString(),
    ).toBe('2026-12-18T12:00:02.000Z');
  });
});

describe('#1812 terminal SEP-31 statuses', () => {
  const terminalStatuses = ['completed', 'error', 'expired', 'refunded', 'rejected'];
  const nonTerminalStatuses = [
    'pending_sender',
    'pending_receiver',
    'pending_anchor',
    'pending_stellar',
    'pending_external',
    'unknown',
  ];

  it.each(terminalStatuses)('marks %s as terminal', async (status) => {
    const { isTerminalStatus, TERMINAL_SEP31_STATUSES } = await import(
      '../src/services/sep31.js'
    );

    expect(isTerminalStatus(status)).toBe(true);
    expect(TERMINAL_SEP31_STATUSES.has(status)).toBe(true);
  });

  it.each(nonTerminalStatuses)('continues polling %s', async (status) => {
    const { isTerminalStatus, calculateNextSep31PollAt } = await import(
      '../src/services/sep31.js'
    );

    expect(isTerminalStatus(status)).toBe(false);
    expect(calculateNextSep31PollAt(makeRow(), { status }, FIXED_NOW)).toBeInstanceOf(Date);
  });

  it.each(terminalStatuses)('schedules no further poll for %s', async (status) => {
    const { calculateNextSep31PollAt } = await import('../src/services/sep31.js');

    expect(calculateNextSep31PollAt(makeRow(), { status }, FIXED_NOW)).toBeNull();
  });
});

describe('#1813 verifyHmacSignature', () => {
  const secret = 'webhook-secret';
  const body = Buffer.from('{"amount":"10.00"}');
  const digest = createHmac('sha256', secret).update(body).digest();

  it('verifies hex and base64 signatures using timingSafeEqual', async () => {
    const { verifyHmacSignature } = await import('../src/webhooks/verifySignature.js');

    expect(verifyHmacSignature(body, `sha256=${digest.toString('hex')}`, secret)).toBe(true);
    expect(verifyHmacSignature(body, `sha256=${digest.toString('base64')}`, secret)).toBe(true);
  });

  it('rejects wrong, truncated, and malformed signatures without throwing', async () => {
    const { verifyHmacSignature } = await import('../src/webhooks/verifySignature.js');

    expect(verifyHmacSignature(body, 'a'.repeat(64), secret)).toBe(false);
    expect(verifyHmacSignature(body, 'not-valid-hex-or-base64!', secret)).toBe(false);
    expect(verifyHmacSignature(body, digest.toString('hex').slice(0, 62), secret)).toBe(false);
    expect(verifyHmacSignature(body, '', secret)).toBe(false);
  });
});
