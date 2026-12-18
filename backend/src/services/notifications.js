/**
 * Multi-channel push notification service (WebPush, SMS, Email) via AWS SNS/SES
 * Tracking ID: ISSUE-371
 *
 * Unified notification service dispatching WebPush notifications via VAPID keys,
 * SMS alerts via AWS SNS, and confirmation emails via AWS SES.
 *
 * Users can select notification preferences per event type in account settings.
 * Notifications dispatch reliably upon ledger payment confirmation.
 */
import logger from '../config/logger.js';
import prisma from '../config/prisma.js';
import { sendNotification } from '../notifications/service.js';

/**
 * Event types supported for notification preferences.
 */
export const NOTIFICATION_EVENT_TYPES = {
  PAYMENT_RECEIVED: 'payment_received',
  PAYMENT_SENT: 'payment_sent',
  PAYMENT_FAILED: 'payment_failed',
  ACCOUNT_CREATED: 'account_created',
  BALANCE_LOW: 'balance_low',
  CLAIMABLE_BALANCE_AVAILABLE: 'claimable_balance_available',
  TRUSTLINE_CREATED: 'trustline_created',
  MULTISIG_PENDING: 'multisig_pending',
  KYC_STATUS_CHANGED: 'kyc_status_changed',
  SECURITY_ALERT: 'security_alert',
};

/**
 * Channel types for notification delivery.
 */
export const NOTIFICATION_CHANNELS = {
  EMAIL: 'email',
  SMS: 'sms',
  WEB_PUSH: 'push',
  IN_APP: 'inApp',
};

/**
 * Get user notification preferences for a specific event type.
 *
 * @param {string} userId - User ID
 * @param {string} eventType - Event type from NOTIFICATION_EVENT_TYPES
 * @returns {Promise<{ email: boolean, sms: boolean, push: boolean, inApp: boolean }>}
 */
export async function getUserNotificationPreferences(userId, eventType) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        phone: true,
        notificationPreferences: true,
      },
    });

    if (!user) {
      throw new Error(`User ${userId} not found`);
    }

    // Parse stored preferences or use defaults
    const preferences = user.notificationPreferences || {};
    const eventPrefs = preferences[eventType] || {
      email: true,
      sms: false,
      push: true,
      inApp: true,
    };

    return eventPrefs;
  } catch (err) {
    logger.error('notifications.getPreferences.failed', { userId, eventType, error: err.message });
    // Return safe defaults on error
    return { email: true, sms: false, push: true, inApp: true };
  }
}

/**
 * Update user notification preferences for specific event types.
 *
 * @param {string} userId - User ID
 * @param {object} preferences - Preference object mapping event types to channel settings
 * @returns {Promise<object>}
 */
export async function updateUserNotificationPreferences(userId, preferences) {
  try {
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        notificationPreferences: preferences,
      },
      select: {
        id: true,
        notificationPreferences: true,
      },
    });

    logger.info('notifications.preferences.updated', { userId, preferences });
    return user;
  } catch (err) {
    logger.error('notifications.preferences.update.failed', { userId, error: err.message });
    throw err;
  }
}

/**
 * Dispatch a multi-channel notification based on user preferences.
 *
 * @param {object} params
 * @param {string} params.userId - User ID
 * @param {string} params.eventType - Event type from NOTIFICATION_EVENT_TYPES
 * @param {object} params.data - Template data for the notification
 * @param {object} [params.overrideChannels] - Override specific channels (useful for critical notifications)
 * @returns {Promise<object>} Delivery results per channel
 */
export async function dispatchNotification({ userId, eventType, data = {}, overrideChannels }) {
  try {
    // Get user data
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        phone: true,
        publicKey: true,
        locale: true,
        notificationPreferences: true,
      },
    });

    if (!user) {
      throw new Error(`User ${userId} not found`);
    }

    // Determine which channels to use based on preferences or overrides
    const prefs = await getUserNotificationPreferences(userId, eventType);
    const channels = [];

    if (overrideChannels?.email ?? prefs.email) channels.push('email');
    if (overrideChannels?.sms ?? prefs.sms) channels.push('sms');
    if (overrideChannels?.push ?? prefs.push) channels.push('push');
    if (overrideChannels?.inApp ?? prefs.inApp) channels.push('inApp');

    // Dispatch notification through the core notification service
    const result = await sendNotification({
      userId,
      type: eventType,
      data,
      email: user.email,
      phone: user.phone,
      publicKey: user.publicKey,
      channels,
      locale: user.locale,
    });

    logger.info('notifications.dispatched', {
      userId,
      eventType,
      channels,
      success: Object.values(result).filter((r) => r.success).length,
    });

    return result;
  } catch (err) {
    logger.error('notifications.dispatch.failed', { userId, eventType, error: err.message });
    throw err;
  }
}

/**
 * Handle payment confirmation event and dispatch notifications.
 * This is called when a ledger payment is confirmed.
 *
 * @param {object} params
 * @param {string} params.recipientUserId - User ID of payment recipient
 * @param {string} params.senderPublicKey - Stellar public key of sender
 * @param {string} params.amount - Payment amount
 * @param {string} params.asset - Asset code
 * @param {string} params.txHash - Transaction hash
 * @returns {Promise<object>}
 */
export async function notifyPaymentReceived({
  recipientUserId,
  senderPublicKey,
  amount,
  asset,
  txHash,
}) {
  return dispatchNotification({
    userId: recipientUserId,
    eventType: NOTIFICATION_EVENT_TYPES.PAYMENT_RECEIVED,
    data: {
      amount: String(amount),
      asset,
      senderPublicKey,
      txHash,
      timestamp: new Date().toISOString(),
    },
  });
}

/**
 * Handle payment sent event and dispatch notifications.
 *
 * @param {object} params
 * @param {string} params.senderUserId - User ID of payment sender
 * @param {string} params.recipientPublicKey - Stellar public key of recipient
 * @param {string} params.amount - Payment amount
 * @param {string} params.asset - Asset code
 * @param {string} params.txHash - Transaction hash
 * @returns {Promise<object>}
 */
export async function notifyPaymentSent({ senderUserId, recipientPublicKey, amount, asset, txHash }) {
  return dispatchNotification({
    userId: senderUserId,
    eventType: NOTIFICATION_EVENT_TYPES.PAYMENT_SENT,
    data: {
      amount: String(amount),
      asset,
      recipientPublicKey,
      txHash,
      timestamp: new Date().toISOString(),
    },
  });
}

/**
 * Handle payment failure and dispatch notifications.
 *
 * @param {object} params
 * @param {string} params.userId - User ID
 * @param {string} params.amount - Payment amount
 * @param {string} params.asset - Asset code
 * @param {string} params.reason - Failure reason
 * @param {boolean} [params.critical] - Whether this is a critical notification (overrides user preferences)
 * @returns {Promise<object>}
 */
export async function notifyPaymentFailed({ userId, amount, asset, reason, critical = false }) {
  return dispatchNotification({
    userId,
    eventType: NOTIFICATION_EVENT_TYPES.PAYMENT_FAILED,
    data: {
      amount: String(amount),
      asset,
      reason,
      timestamp: new Date().toISOString(),
    },
    overrideChannels: critical
      ? { email: true, sms: true, push: true, inApp: true }
      : undefined,
  });
}

/**
 * Notify user about low balance condition.
 *
 * @param {object} params
 * @param {string} params.userId - User ID
 * @param {string} params.balance - Current balance
 * @param {string} params.asset - Asset code
 * @param {string} params.threshold - Balance threshold
 * @returns {Promise<object>}
 */
export async function notifyLowBalance({ userId, balance, asset, threshold }) {
  return dispatchNotification({
    userId,
    eventType: NOTIFICATION_EVENT_TYPES.BALANCE_LOW,
    data: {
      balance: String(balance),
      asset,
      threshold: String(threshold),
      timestamp: new Date().toISOString(),
    },
  });
}

/**
 * Notify user about security alerts (e.g., suspicious login, password change).
 *
 * @param {object} params
 * @param {string} params.userId - User ID
 * @param {string} params.alertType - Type of security alert
 * @param {object} params.details - Alert details
 * @returns {Promise<object>}
 */
export async function notifySecurityAlert({ userId, alertType, details }) {
  return dispatchNotification({
    userId,
    eventType: NOTIFICATION_EVENT_TYPES.SECURITY_ALERT,
    data: {
      alertType,
      details,
      timestamp: new Date().toISOString(),
    },
    overrideChannels: { email: true, sms: true, push: true, inApp: true },
  });
}

export default {
  NOTIFICATION_EVENT_TYPES,
  NOTIFICATION_CHANNELS,
  getUserNotificationPreferences,
  updateUserNotificationPreferences,
  dispatchNotification,
  notifyPaymentReceived,
  notifyPaymentSent,
  notifyPaymentFailed,
  notifyLowBalance,
  notifySecurityAlert,
};
