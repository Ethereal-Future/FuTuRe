/**
 * Tests for #1729 — SES bounce & complaint SNS notification handling and
 * automated email suppression list management.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/config/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

const { redisStore, mockIsAvailable } = vi.hoisted(() => ({
  redisStore: new Map(),
  mockIsAvailable: vi.fn(() => false),
}));
vi.mock('../src/cache/appCache.js', () => ({
  redisBackend: {
    isAvailable: mockIsAvailable,
    get: vi.fn(async (key) => redisStore.get(key) ?? null),
    set: vi.fn(async (key, value) => {
      redisStore.set(key, value);
    }),
    delete: vi.fn(async (key) => {
      redisStore.delete(key);
    }),
  },
}));

import {
  sendEmail,
  sendVerificationEmail,
  handleSesSnsNotification,
  isEmailSuppressed,
  suppressEmailAddress,
  unsuppressEmailAddress,
  getSuppressedEmails,
  clearSuppressionState,
} from '../src/notifications/channels/email.js';

describe('SES bounce and complaint notification handling (#1729)', () => {
  beforeEach(() => {
    clearSuppressionState();
    redisStore.clear();
    mockIsAvailable.mockReturnValue(false);
  });

  it('suppresses recipients on permanent SES bounce SNS Notification and blocks future sends', async () => {
    const snsPayload = JSON.stringify({
      Type: 'Notification',
      TopicArn: 'arn:aws:sns:us-east-1:123456789012:future-production-ses-bounces',
      Message: JSON.stringify({
        eventType: 'Bounce',
        bounce: {
          bounceType: 'Permanent',
          bounceSubType: 'General',
          timestamp: '2026-12-17T10:00:00.000Z',
          bouncedRecipients: [{ emailAddress: 'BouncedUser@Example.com' }],
        },
      }),
    });

    const result = await handleSesSnsNotification(snsPayload);
    expect(result).toEqual({
      handled: true,
      type: 'Bounce',
      suppressed: ['bounceduser@example.com'],
      transient: [],
    });

    expect(await isEmailSuppressed('bounceduser@example.com')).toBe(true);
    expect(await isEmailSuppressed('BouncedUser@Example.com')).toBe(true);

    const sendResult = await sendEmail('bounceduser@example.com', {
      subject: 'Payment Receipt',
      body: 'Confirmed',
    });
    expect(sendResult.success).toBe(false);
    expect(sendResult.suppressed).toBe(true);
  });

  it('suppresses recipients on SES complaint SNS Notification', async () => {
    const snsPayload = {
      Type: 'Notification',
      TopicArn: 'arn:aws:sns:us-east-1:123456789012:future-production-ses-complaints',
      Message: JSON.stringify({
        notificationType: 'Complaint',
        complaint: {
          complaintFeedbackType: 'abuse',
          timestamp: '2026-12-17T10:05:00.000Z',
          complainedRecipients: [{ emailAddress: 'complainer@example.com' }],
        },
      }),
    };

    const result = await handleSesSnsNotification(snsPayload);
    expect(result.handled).toBe(true);
    expect(result.type).toBe('Complaint');
    expect(result.suppressed).toEqual(['complainer@example.com']);
    expect(await isEmailSuppressed('complainer@example.com')).toBe(true);
    expect(getSuppressedEmails()).toHaveLength(1);
  });

  it('suppresses transient bounces only after repeated failures', async () => {
    const makeTransient = () => ({
      eventType: 'Bounce',
      bounce: {
        bounceType: 'Transient',
        bounceSubType: 'MailboxFull',
        bouncedRecipients: [{ emailAddress: 'fullbox@example.com' }],
      },
    });

    const r1 = await handleSesSnsNotification(makeTransient());
    expect(r1.transient).toEqual(['fullbox@example.com']);
    expect(await isEmailSuppressed('fullbox@example.com')).toBe(false);

    const r2 = await handleSesSnsNotification(makeTransient());
    expect(r2.transient).toEqual(['fullbox@example.com']);
    expect(await isEmailSuppressed('fullbox@example.com')).toBe(false);

    const r3 = await handleSesSnsNotification(makeTransient());
    expect(r3.suppressed).toEqual(['fullbox@example.com']);
    expect(await isEmailSuppressed('fullbox@example.com')).toBe(true);
  });

  it('handles SNS SubscriptionConfirmation and manual unsuppression', async () => {
    const confirmResult = await handleSesSnsNotification({
      Type: 'SubscriptionConfirmation',
      TopicArn: 'arn:aws:sns:us-east-1:123456789012:future-production-ses-bounces',
      SubscribeURL: 'https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription',
    });

    expect(confirmResult.handled).toBe(true);
    expect(confirmResult.type).toBe('SubscriptionConfirmation');
    expect(confirmResult.subscribeUrl).toContain('ConfirmSubscription');

    await suppressEmailAddress('recover@example.com', { reason: 'manual' });
    expect(await isEmailSuppressed('recover@example.com')).toBe(true);
    expect(await unsuppressEmailAddress('recover@example.com')).toBe(true);
    expect(await isEmailSuppressed('recover@example.com')).toBe(false);
  });

  it('persists suppression state to Redis when available and blocks sendVerificationEmail', async () => {
    mockIsAvailable.mockReturnValue(true);

    await handleSesSnsNotification({
      Type: 'Notification',
      Message: JSON.stringify({
        eventType: 'Bounce',
        bounce: {
          bounceType: 'Permanent',
          bouncedRecipients: [{ emailAddress: 'persisted@example.com' }],
        },
      }),
    });

    expect(redisStore.has('email:suppressed:persisted@example.com')).toBe(true);

    // Clear L1 cache to verify L2 Redis lookup succeeds
    clearSuppressionState();
    expect(await isEmailSuppressed('persisted@example.com')).toBe(true);

    const verifyRes = await sendVerificationEmail({
      to: 'persisted@example.com',
      token: '123456',
    });
    expect(verifyRes.success).toBe(false);
    expect(verifyRes.suppressed).toBe(true);
  });
});
