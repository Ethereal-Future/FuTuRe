/**
 * Core notification service.
 * Orchestrates template rendering, preference checks, channel dispatch, and delivery tracking.
 */
import logger from '../config/logger.js';
import prisma from '../config/prisma.js';
import { getRenderedTemplate } from './templates.js';
import { isChannelEnabled, getPreferences } from './preferences.js';
import { recordDelivery } from './delivery.js';
import { sendEmail } from './channels/email.js';
import { sendPush } from './channels/push.js';
import { sendSms } from './channels/sms.js';
import { sendInApp } from './channels/inApp.js';
import { getSubscription, sendWebPush } from './webPush.js';

const CHANNELS = ['email', 'push', 'sms', 'inApp'];

// Retention policy (issue #1350): read notifications are kept for 30 days,
// unread notifications for 90 days. Older records are pruned by the daily
// cleanup worker so notification storage growth stays bounded.
export const READ_RETENTION_DAYS = 30;
export const UNREAD_RETENTION_DAYS = 90;

const DAY_MS = 24 * 3600 * 1000;

/**
 * Compute exact retention cutoffs from a reference time.
 * Pure helper: uses exact millisecond subtraction (no local-midnight rounding)
 * so rows are never deleted before their retention window elapses.
 *
 * @param {Date} now - Reference time.
 * @returns {{ readCutoff: Date, unreadCutoff: Date }}
 */
export function computeRetentionCutoffs(now) {
  const nowMs = now.getTime();
  return {
    readCutoff: new Date(nowMs - READ_RETENTION_DAYS * DAY_MS),
    unreadCutoff: new Date(nowMs - UNREAD_RETENTION_DAYS * DAY_MS),
  };
}

/**
 * Prune stale in-app notifications according to the retention policy.
 * Deletes read notifications older than 30 days and unread notifications
 * older than 90 days.
 *
 * @param {object} [options]
 * @param {Date} [options.now] - Reference time (defaults to now); useful for tests.
 * @returns {Promise<number>} Number of deleted notification records
 */
export async function cleanupStaleNotifications({ now = new Date() } = {}) {
  const { readCutoff, unreadCutoff } = computeRetentionCutoffs(now);

  try {
    const { count } = await prisma.notification.deleteMany({
      where: {
        OR: [
          { read: true, createdAt: { lte: readCutoff } },
          { read: false, createdAt: { lte: unreadCutoff } },
        ],
      },
    });

    logger.info('notification.cleanup', { deleted: count, readCutoff, unreadCutoff });
    return count;
  } catch (err) {
    logger.error('notification.cleanup.error', { error: err.message });
    throw err;
  }
}

/**
 * Send a notification to a user across all enabled channels.
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.type - Template key (e.g. 'transaction_received')
 * @param {object} params.data - Template interpolation data
 * @param {string} [params.email] - User's email address (for email channel)
 * @param {string} [params.phone] - User's phone number, E.164 preferred (for SMS channel)
 * @param {string} [params.phoneRegion] - ISO 3166-1 alpha-2 region used to normalize a national-format phone
 * @param {string} [params.publicKey] - Stellar public key (for in-app WebSocket broadcast)
 * @param {string} [params.actionUrl] - Action URL for in-app notifications
 * @param {object} [params.actionRetryParams] - Retry parameters for failed transactions
 * @param {string[]} [params.channels] - Override which channels to attempt
 * @param {string} [params.locale] - Override locale; if omitted, read from user preferences
 * @returns {Promise<object>} Results per channel
 */
export async function sendNotification({ userId, type, data = {}, email, phone, phoneRegion, publicKey, actionUrl, actionRetryParams, channels = CHANNELS, locale }) {
  const results = {};

  // Resolve locale: caller may supply it explicitly (e.g. from a webhook
  // payload), otherwise read it from stored user preferences.
  let resolvedLocale = locale;
  if (!resolvedLocale) {
    try {
      const prefs = await getPreferences(userId);
      resolvedLocale = prefs.locale ?? 'en';
    } catch {
      resolvedLocale = 'en';
    }
  }

  await Promise.all(
    channels.map(async (channel) => {
      const enabled = await isChannelEnabled(userId, type, channel);
      if (!enabled) {
        results[channel] = { skipped: true };
        recordDelivery({ userId, type, channel, status: 'skipped' });
        return;
      }

      const content = getRenderedTemplate(type, channel, data, resolvedLocale);
      if (!content) {
        results[channel] = { skipped: true, reason: 'no_template' };
        recordDelivery({ userId, type, channel, status: 'skipped' });
        return;
      }

      try {
        let result;
        switch (channel) {
          case 'email':
            if (!email) { results[channel] = { skipped: true, reason: 'no_email' }; return; }
            result = await sendEmail(email, content);
            break;
          case 'push': {
            result = await sendPush(userId, content);
            // In addition to the mobile FCM/APNs channel above, also deliver
            // to any registered browser Web Push subscription (RFC 8291 /
            // VAPID — see notifications/webPush.js, issue #1123). Best-effort:
            // a missing subscription or delivery failure here must not
            // affect the mobile push result already recorded.
            const webSubscription = getSubscription(userId);
            if (webSubscription) {
              const webPushResult = await sendWebPush(webSubscription, {
                title: content.title,
                body: content.body,
                data,
              });
              result = { ...result, webPush: webPushResult };
            }
            break;
          }
          case 'sms':
            if (!phone) { results[channel] = { skipped: true, reason: 'no_phone' }; return; }
            result = await sendSms(phone, content, { defaultRegion: phoneRegion });
            break;
          case 'inApp':
            result = await sendInApp(userId, publicKey, { ...content, type, actionUrl, actionRetryParams });
            break;
          default:
            results[channel] = { skipped: true, reason: 'unknown_channel' };
            return;
        }

        results[channel] = result;
        recordDelivery({ userId, type, channel, status: result.success ? 'sent' : 'failed', error: result.error });
      } catch (err) {
        logger.error('notification.channel.error', { userId, type, channel, error: err.message });
        results[channel] = { success: false, error: err.message };
        recordDelivery({ userId, type, channel, status: 'failed', error: err.message });
      }
    })
  );

  logger.info('notification.dispatched', { userId, type, channels: Object.keys(results) });
  return results;
}

/**
 * Convenience: notify a user about a received transaction.
 */
export async function notifyTransactionReceived(userId, { amount, asset, senderPublicKey, txHash, email, phone, publicKey }) {
  return sendNotification({
    userId, type: 'transaction_received',
    data: { amount: String(amount), asset, senderPublicKey, txHash },
    email, phone, publicKey,
  });
}

/**
 * Convenience: notify a user about a sent transaction.
 */
export async function notifyTransactionSent(userId, { amount, asset, recipientPublicKey, txHash, email, phone, publicKey }) {
  return sendNotification({
    userId, type: 'transaction_sent',
    data: { amount: String(amount), asset, recipientPublicKey, txHash },
    email, phone, publicKey,
  });
}

/**
 * Convenience: notify a user about a failed transaction.
 */
export async function notifyTransactionFailed(userId, { amount, asset, reason, email, phone, publicKey }) {
  return sendNotification({
    userId, type: 'transaction_failed',
    data: { amount: String(amount), asset, reason },
    email, phone, publicKey,
  });
}

/**
 * Convenience: notify a user about a failed transaction with retry capability.
 * Includes action URL and retry parameters for the in-app notification.
 */
export async function notifyTransactionFailedWithRetry(userId, {
  amount,
  asset,
  reason,
  retryable,
  retryParams,
  email,
  phone,
  publicKey,
}) {
  return sendNotification({
    userId,
    type: 'transaction_failed',
    data: { amount: String(amount), asset, reason },
    email,
    phone,
    publicKey,
    actionUrl: retryable ? '/send' : null,
    actionRetryParams: retryable ? retryParams : null,
  });
}
