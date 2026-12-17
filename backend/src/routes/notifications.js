/**
 * Notification routes.
 *
 * GET    /api/notifications              - Get in-app notifications
 * POST   /api/notifications/:id/read     - Mark notification as read
 * POST   /api/notifications/read-all     - Mark all as read
 * GET    /api/notifications/preferences  - Get notification preferences
 * PUT    /api/notifications/preferences  - Update notification preferences
 * GET    /api/notifications/delivery     - Get delivery history
 * GET    /api/notifications/stats        - Get delivery stats
 */
import express from 'express';
import { body, query, validationResult } from 'express-validator';
import { requireAuth } from '../middleware/auth.js';
import {
  getInAppNotifications,
  markAsRead,
  deleteNotification,
  clearReadNotifications,
  getPreferences,
  updatePreferences,
  getDeliveryHistory,
  getDeliveryStats,
  handleSesSnsNotification,
  getSuppressedEmails,
  unsuppressEmailAddress,
} from '../notifications/index.js';

const router = express.Router();

// All notification routes require authentication
router.use(requireAuth);

const validate = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });
  next();
};

/**
 * @swagger
 * /api/notifications:
 *   get:
 *     summary: Get in-app notifications for authenticated user
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: unreadOnly
 *         schema: { type: boolean }
 *         description: Return only unread notifications
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100 }
 *         description: Max notifications to return
 *     responses:
 *       200:
 *         description: List of notifications
 *       401:
 *         description: Unauthorized
 */
router.get('/', [
  query('unreadOnly').optional().isBoolean().toBoolean(),
  query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
], validate, async (req, res) => {
  try {
    const { unreadOnly = false, limit = 50 } = req.query;
    const notifications = await getInAppNotifications(req.user.sub, { unreadOnly, limit });
    res.json({ data: notifications });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch notifications' });
  }
});

/**
 * @swagger
 * /api/notifications/read-all:
 *   post:
 *     summary: Mark all notifications as read
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: All notifications marked as read
 *       401:
 *         description: Unauthorized
 */
router.post('/read-all', async (req, res) => {
  try {
    const result = await markAsRead(req.user.sub, 'all');
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark notifications as read' });
  }
});

/**
 * @swagger
 * /api/notifications/{id}/read:
 *   post:
 *     summary: Mark a notification as read
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Notification marked as read
 *       401:
 *         description: Unauthorized
 */
router.post('/:id/read', async (req, res) => {
  try {
    const result = await markAsRead(req.user.sub, req.params.id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark notification as read' });
  }
});

/**
 * @swagger
 * /api/notifications/{id}/read:
 *   patch:
 *     summary: Mark a notification as read (PATCH)
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Notification marked as read
 *       401:
 *         description: Unauthorized
 */
router.patch('/:id/read', async (req, res) => {
  try {
    const result = await markAsRead(req.user.sub, req.params.id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark notification as read' });
  }
});

/**
 * @swagger
 * /api/notifications/{id}:
 *   delete:
 *     summary: Delete a notification
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Notification deleted
 *       401:
 *         description: Unauthorized
 */
router.delete('/:id', async (req, res) => {
  try {
    const result = await deleteNotification(req.user.sub, req.params.id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete notification' });
  }
});

/**
 * @swagger
 * /api/notifications/clear/read:
 *   delete:
 *     summary: Clear all read notifications
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Read notifications cleared
 *       401:
 *         description: Unauthorized
 */
router.delete('/clear/read', async (req, res) => {
  try {
    const result = await clearReadNotifications(req.user.sub);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Failed to clear notifications' });
  }
});

/**
 * @swagger
 * /api/notifications/preferences:
 *   get:
 *     summary: Get notification preferences
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Notification preferences
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.get('/preferences', async (req, res) => {
  try {
    const prefs = await getPreferences(req.user.sub);
    res.json({ preferences: prefs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * @swagger
 * /api/notifications/preferences:
 *   put:
 *     summary: Update notification preferences
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               notificationsOn: { type: boolean }
 *               email: { type: boolean }
 *               push: { type: boolean }
 *               sms: { type: boolean }
 *               inApp: { type: boolean }
 *               quietHoursStart: { type: integer, minimum: 0, maximum: 23 }
 *               quietHoursEnd: { type: integer, minimum: 0, maximum: 23 }
 *     responses:
 *       200:
 *         description: Updated preferences
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Server error
 */
router.put('/preferences', [
  body('notificationsOn').optional().isBoolean(),
  body('email').optional().isBoolean(),
  body('push').optional().isBoolean(),
  body('sms').optional().isBoolean(),
  body('inApp').optional().isBoolean(),
  body('quietHoursStart').optional().isInt({ min: 0, max: 23 }),
  body('quietHoursEnd').optional().isInt({ min: 0, max: 23 }),
  body('weeklyDigestEnabled').optional().isBoolean(),
  body('weeklyDigestDay').optional().isInt({ min: 0, max: 6 }),
  body('weeklyDigestTime').optional().isInt({ min: 0, max: 23 }),
  body('lowBalanceAlertEnabled').optional().isBoolean(),
  body('lowBalanceThreshold').optional().isFloat({ min: 0 }),
  body('lowBalanceAsset').optional().isString().trim(),
  body('types').optional().isObject(),
], validate, async (req, res) => {
  try {
    const prefs = await updatePreferences(req.user.sub, req.body);
    res.json({ preferences: prefs });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * @swagger
 * /api/notifications/delivery:
 *   get:
 *     summary: Get notification delivery history
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: type
 *         schema: { type: string }
 *       - in: query
 *         name: channel
 *         schema: { type: string, enum: [email, push, sms, inApp] }
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [pending, sent, failed, skipped] }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 200 }
 *     responses:
 *       200:
 *         description: Delivery history
 *       401:
 *         description: Unauthorized
 */
router.get('/delivery', [
  query('type').optional().isString(),
  query('channel').optional().isIn(['email', 'push', 'sms', 'inApp']),
  query('status').optional().isIn(['pending', 'sent', 'failed', 'skipped']),
  query('limit').optional().isInt({ min: 1, max: 200 }).toInt(),
], validate, (req, res) => {
  const { type, channel, status, limit } = req.query;
  const history = getDeliveryHistory(req.user.sub, { type, channel, status, limit });
  res.json({ history });
});

/**
 * @swagger
 * /api/notifications/stats:
 *   get:
 *     summary: Get notification delivery stats
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Delivery statistics
 *       401:
 *         description: Unauthorized
 */
router.get('/stats', (req, res) => {
  const stats = getDeliveryStats(req.user.sub);
  res.json({ stats });
});

import { saveSubscription, getSubscription } from '../notifications/webPush.js';
import { startPaymentMonitoring, stopPaymentMonitoring, isMonitoring } from '../services/paymentNotificationMonitor.js';
import { requireKYC } from '../middleware/kyc.js';

/**
 * @swagger
 * /api/notifications/push/subscribe:
 *   post:
 *     summary: Subscribe to web push notifications
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [subscription]
 *             properties:
 *               subscription:
 *                 type: object
 *                 properties:
 *                   endpoint: { type: string, format: uri }
 *               publicKey:
 *                 type: string
 *     responses:
 *       201:
 *         description: Subscribed
 *       401:
 *         description: Unauthorized
 */
router.post('/push/subscribe', [
  body('subscription').isObject(),
  body('subscription.endpoint').isURL(),
  body('publicKey').optional().isString(),
], validate, (req, res) => {
  saveSubscription(req.user.sub, req.body.subscription, req.body.publicKey);
  res.status(201).json({ subscribed: true });
});

/** GET /api/notifications/push/subscription — for testing */
router.get('/push/subscription', (req, res) => {
  res.json({ subscription: getSubscription(req.user.sub) });
});

/**
 * @swagger
 * /api/notifications/push/monitor:
 *   post:
 *     summary: Start monitoring account for incoming payments
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [publicKey]
 *             properties:
 *               publicKey:
 *                 type: string
 *                 description: Stellar public key to monitor
 *     responses:
 *       200:
 *         description: Monitoring started
 *       400:
 *         description: Invalid public key
 *       401:
 *         description: Unauthorized
 */
router.post('/push/monitor', [
  body('publicKey').isString().matches(/^G[A-Z2-7]{55}$/),
], validate, requireKYC, (req, res) => {
  const { publicKey } = req.body;
  try {
    startPaymentMonitoring(publicKey);
    res.json({ monitoring: true, publicKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * @swagger
 * /api/notifications/push/monitor/{publicKey}:
 *   delete:
 *     summary: Stop monitoring account for incoming payments
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: publicKey
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Monitoring stopped
 *       401:
 *         description: Unauthorized
 */
router.delete('/push/monitor/:publicKey', (req, res) => {
  const { publicKey } = req.params;
  try {
    stopPaymentMonitoring(publicKey);
    res.json({ monitoring: false, publicKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * @swagger
 * /api/notifications/push/monitor/{publicKey}:
 *   get:
 *     summary: Check if account is being monitored
 *     tags: [Notifications]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: publicKey
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Monitor status
 *       401:
 *         description: Unauthorized
 */
router.get('/push/monitor/:publicKey', (req, res) => {
  const { publicKey } = req.params;
  res.json({ monitoring: isMonitoring(publicKey), publicKey });
});

/**
 * GET /api/v1/notifications/email/suppressions
 * List email addresses suppressed due to SES bounce or complaint events.
 */
router.get('/email/suppressions', (req, res) => {
  res.json({ suppressions: getSuppressedEmails() });
});

/**
 * DELETE /api/v1/notifications/email/suppressions/:email
 * Remove an email address from the automated suppression list.
 */
router.delete('/email/suppressions/:email', async (req, res) => {
  try {
    const removed = await unsuppressEmailAddress(req.params.email);
    if (!removed) {
      return res.status(404).json({ error: 'Email address not found in suppression list' });
    }
    res.json({ removed: true, email: req.params.email.toLowerCase() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Express handler for AWS SNS SES bounce and complaint notifications.
 * Mounted before CSRF middleware because SNS delivers text/plain webhook POSTs.
 */
export async function sesSnsHandler(req, res) {
  try {
    const raw = typeof req.body === 'string' ? req.body : req.body;
    const allowedTopics = [
      process.env.SES_BOUNCE_TOPIC_ARN,
      process.env.SES_COMPLAINT_TOPIC_ARN,
    ].filter(Boolean);

    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (allowedTopics.length > 0 && parsed?.TopicArn && !allowedTopics.includes(parsed.TopicArn)) {
      return res.status(403).json({ error: 'Unexpected SNS TopicArn' });
    }

    const result = await handleSesSnsNotification(parsed);
    res.status(200).json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Invalid SES SNS payload' });
  }
}

export default router;
