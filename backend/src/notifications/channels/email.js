/**
 * Email notification channel.
 * Uses nodemailer in production; stubs in development/test.
 *
 * Outbound mail is DKIM-signed when DKIM_DOMAIN, DKIM_KEY_SELECTOR and
 * DKIM_PRIVATE_KEY are configured. See docs/guides/email-setup.md for the
 * SPF / DKIM / DMARC DNS records required for inbox deliverability.
 *
 * Sends transactional emails (registration verification, alerts, etc.)
 * through the configured SMTP transport. When SMTP is not configured the
 * channel falls back to a no-op logger so local/dev environments keep
 * working without credentials.
 *
 * Handles AWS SES bounce and complaint notifications delivered via SNS by
 * maintaining an automated suppression list (Redis-backed with in-memory
 * fallback) so future sends to bounced or complained recipients are blocked.
 */
import logger from '../../config/logger.js';
import { redisBackend } from '../../cache/appCache.js';

const SUPPRESSION_KEY_PREFIX = 'email:suppressed:';
const TRANSIENT_BOUNCE_KEY_PREFIX = 'email:transient-bounce:';
const SUPPRESSION_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days
const TRANSIENT_BOUNCE_THRESHOLD = 3;

const suppressedEmails = new Map();
const transientBounceCounts = new Map();

function normalizeEmail(address) {
  if (typeof address !== 'string') return '';
  const trimmed = address.trim().toLowerCase();
  const bracketMatch = /<([^>\s]+)>/.exec(trimmed);
  return (bracketMatch ? bracketMatch[1] : trimmed).trim();
}

function isRedisReady() {
  return typeof redisBackend?.isAvailable === 'function' && redisBackend.isAvailable();
}

/**
 * Add an email address to the automated suppression list.
 * @param {string} email
 * @param {{ reason: 'bounce'|'complaint'|'manual', bounceType?: string, bounceSubType?: string, complaintType?: string, source?: string, timestamp?: string }} [metadata]
 * @returns {Promise<object|null>}
 */
export async function suppressEmailAddress(email, metadata = {}) {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;

  const entry = {
    email: normalized,
    reason: metadata.reason || 'bounce',
    bounceType: metadata.bounceType ?? null,
    bounceSubType: metadata.bounceSubType ?? null,
    complaintType: metadata.complaintType ?? null,
    source: metadata.source ?? 'ses',
    suppressedAt: metadata.timestamp || new Date().toISOString(),
  };

  suppressedEmails.set(normalized, entry);

  if (isRedisReady()) {
    try {
      await redisBackend.set(`${SUPPRESSION_KEY_PREFIX}${normalized}`, entry, SUPPRESSION_TTL_SECONDS);
    } catch (err) {
      logger.warn('email.suppression.redisWriteFailed', { email: normalized, error: err.message });
    }
  }

  logger.warn('email.recipient.suppressed', entry);
  return entry;
}

/**
 * Check whether an email address is currently suppressed due to a prior bounce or complaint.
 * @param {string} email
 * @returns {Promise<boolean>}
 */
export async function isEmailSuppressed(email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return false;

  if (suppressedEmails.has(normalized)) return true;

  if (isRedisReady()) {
    try {
      const entry = await redisBackend.get(`${SUPPRESSION_KEY_PREFIX}${normalized}`);
      if (entry) {
        suppressedEmails.set(normalized, entry);
        return true;
      }
    } catch (err) {
      logger.warn('email.suppression.redisReadFailed', { email: normalized, error: err.message });
    }
  }

  return false;
}

/**
 * Remove an email address from the suppression list (e.g. after manual verification).
 * @param {string} email
 * @returns {Promise<boolean>}
 */
export async function unsuppressEmailAddress(email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return false;

  const existed = suppressedEmails.delete(normalized);
  transientBounceCounts.delete(normalized);

  if (isRedisReady()) {
    try {
      await redisBackend.delete(`${SUPPRESSION_KEY_PREFIX}${normalized}`);
      await redisBackend.delete(`${TRANSIENT_BOUNCE_KEY_PREFIX}${normalized}`);
    } catch (err) {
      logger.warn('email.suppression.redisDeleteFailed', { email: normalized, error: err.message });
    }
  }

  return existed;
}

/**
 * Return all currently suppressed email entries cached in this process.
 * @returns {Array<object>}
 */
export function getSuppressedEmails() {
  return [...suppressedEmails.values()];
}

/**
 * Reset in-memory suppression state (intended for unit tests).
 */
export function clearSuppressionState() {
  suppressedEmails.clear();
  transientBounceCounts.clear();
}

async function recordTransientBounce(email, bounceInfo) {
  const normalized = normalizeEmail(email);
  if (!normalized) return { suppressed: false, count: 0 };

  let nextCount = (transientBounceCounts.get(normalized) ?? 0) + 1;
  if (isRedisReady()) {
    try {
      const stored = await redisBackend.get(`${TRANSIENT_BOUNCE_KEY_PREFIX}${normalized}`);
      nextCount = Math.max(nextCount, (Number(stored?.count) || 0) + 1);
      await redisBackend.set(
        `${TRANSIENT_BOUNCE_KEY_PREFIX}${normalized}`,
        { count: nextCount },
        SUPPRESSION_TTL_SECONDS,
      );
    } catch {
      // Fall back to in-memory counter
    }
  }
  transientBounceCounts.set(normalized, nextCount);

  if (nextCount >= TRANSIENT_BOUNCE_THRESHOLD) {
    await suppressEmailAddress(normalized, {
      reason: 'bounce',
      bounceType: bounceInfo?.bounceType || 'Transient',
      bounceSubType: bounceInfo?.bounceSubType || 'RepeatedTransient',
      source: 'ses-sns',
      timestamp: bounceInfo?.timestamp,
    });
    return { suppressed: true, count: nextCount };
  }

  logger.info('email.bounce.transient', {
    email: normalized,
    count: nextCount,
    threshold: TRANSIENT_BOUNCE_THRESHOLD,
    bounceSubType: bounceInfo?.bounceSubType ?? null,
  });
  return { suppressed: false, count: nextCount };
}

function parseSesSnsEnvelope(rawPayload) {
  let envelope = rawPayload;
  if (typeof rawPayload === 'string') {
    envelope = JSON.parse(rawPayload);
  }
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Invalid SNS notification payload');
  }

  if (envelope.Type === 'SubscriptionConfirmation' || envelope.Type === 'UnsubscribeConfirmation') {
    return {
      snsType: envelope.Type,
      subscribeUrl: envelope.SubscribeURL || null,
      topicArn: envelope.TopicArn || null,
      event: null,
    };
  }

  if (envelope.Type === 'Notification' && envelope.Message) {
    const parsedMessage =
      typeof envelope.Message === 'string' ? JSON.parse(envelope.Message) : envelope.Message;
    return {
      snsType: 'Notification',
      topicArn: envelope.TopicArn || null,
      event: parsedMessage,
    };
  }

  return {
    snsType: 'Direct',
    topicArn: null,
    event: envelope,
  };
}

/**
 * Process an AWS SES bounce or complaint notification received via SNS.
 * Permanent bounces and complaints immediately add recipients to the
 * suppression list; transient bounces are counted and suppressed after
 * repeated failures.
 *
 * @param {string|object} rawPayload - SNS HTTP JSON/text body or SES event object
 * @returns {Promise<{ handled: boolean, type: string, suppressed: string[], transient: string[], subscribeUrl?: string|null }>}
 */
export async function handleSesSnsNotification(rawPayload) {
  const { snsType, subscribeUrl, topicArn, event } = parseSesSnsEnvelope(rawPayload);

  if (snsType === 'SubscriptionConfirmation') {
    logger.info('email.ses.snsSubscriptionConfirmation', { topicArn, subscribeUrl });
    return {
      handled: true,
      type: 'SubscriptionConfirmation',
      suppressed: [],
      transient: [],
      subscribeUrl,
    };
  }

  if (snsType === 'UnsubscribeConfirmation') {
    return {
      handled: true,
      type: 'UnsubscribeConfirmation',
      suppressed: [],
      transient: [],
    };
  }

  const eventType = String(event?.eventType || event?.notificationType || '').toLowerCase();
  const suppressed = [];
  const transient = [];

  if (eventType === 'bounce') {
    const bounce = event.bounce || {};
    const bounceType = bounce.bounceType || 'Permanent';
    const recipients = Array.isArray(bounce.bouncedRecipients) ? bounce.bouncedRecipients : [];

    for (const recipient of recipients) {
      const address = normalizeEmail(recipient?.emailAddress);
      if (!address) continue;

      if (String(bounceType).toLowerCase() === 'transient') {
        const res = await recordTransientBounce(address, bounce);
        if (res.suppressed) suppressed.push(address);
        else transient.push(address);
      } else {
        await suppressEmailAddress(address, {
          reason: 'bounce',
          bounceType,
          bounceSubType: bounce.bounceSubType ?? null,
          source: 'ses-sns',
          timestamp: bounce.timestamp,
        });
        suppressed.push(address);
      }
    }

    return { handled: true, type: 'Bounce', suppressed, transient };
  }

  if (eventType === 'complaint') {
    const complaint = event.complaint || {};
    const recipients = Array.isArray(complaint.complainedRecipients)
      ? complaint.complainedRecipients
      : [];

    for (const recipient of recipients) {
      const address = normalizeEmail(recipient?.emailAddress);
      if (!address) continue;
      await suppressEmailAddress(address, {
        reason: 'complaint',
        complaintType: complaint.complaintFeedbackType ?? null,
        source: 'ses-sns',
        timestamp: complaint.timestamp,
      });
      suppressed.push(address);
    }

    return { handled: true, type: 'Complaint', suppressed, transient };
  }

  logger.debug('email.ses.unhandledEvent', { eventType: eventType || 'unknown', topicArn });
  return { handled: false, type: eventType || 'unknown', suppressed, transient };
}

// Lazily-created nodemailer transport (cached promise so concurrent sends share one)
let transportPromise = null;
let fromAddress = 'noreply@futureremit.app';

/**
 * Lazily initialise and cache a nodemailer transport.
 * Uses dynamic import() so `nodemailer` remains an optional dependency.
 *
 * @returns {Promise<object|null>}
 */
function getTransport() {
  const { EMAIL_HOST, EMAIL_USER } = process.env;

  if (!EMAIL_HOST || !EMAIL_USER) {
    // No SMTP configured — use stub transport
    return Promise.resolve(null);
  }

  transportPromise ??= createTransport(EMAIL_HOST, EMAIL_USER).catch((err) => {
    transportPromise = null;
    throw err;
  });
  return transportPromise;
}

async function createTransport(host, user) {
  let nodemailer;
  try {
    ({ default: nodemailer } = await import('nodemailer'));
  } catch {
    logger.warn('email.transport.unavailable', { reason: 'nodemailer not installed' });
    return null;
  }

  const { getConfig } = await import('../../config/env.js');
  const { from, dkim } = getConfig().email;
  fromAddress = from;

  if (dkim) {
    const fromDomain = extractDomain(from);
    if (fromDomain && !isAlignedDomain(fromDomain, dkim.domainName)) {
      // DMARC requires the From: domain to align with the DKIM d= domain
      logger.warn('email.dkim.misaligned', { fromDomain, dkimDomain: dkim.domainName });
    }
  } else if (process.env.NODE_ENV === 'production') {
    logger.warn('email.dkim.disabled', {
      reason: 'DKIM_DOMAIN / DKIM_KEY_SELECTOR / DKIM_PRIVATE_KEY not set; mail is likely to be rejected or marked as spam',
    });
  }

  const port = parseInt(process.env.EMAIL_PORT ?? '587', 10);
  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass: process.env.EMAIL_PASS },
    ...(dkim && {
      dkim: {
        domainName: dkim.domainName,
        keySelector: dkim.keySelector,
        privateKey: dkim.privateKey,
      },
    }),
  });
}

function extractDomain(address) {
  const match = /@([^>\s]+)>?\s*$/.exec(address ?? '');
  return match ? match[1].toLowerCase() : null;
}

// Relaxed DMARC alignment: From domain equals, or is a subdomain of, the DKIM domain
function isAlignedDomain(fromDomain, dkimDomain) {
  const d = dkimDomain.toLowerCase();
  return fromDomain === d || fromDomain.endsWith(`.${d}`);
}

/**
 * Send an email notification.
 * @param {string} to - Recipient email address
 * @param {{ subject: string, body: string, html?: string }} content - `body` is plain text; `html` is an already-escaped HTML version
 * @returns {Promise<{ success: boolean, messageId?: string, stub?: boolean }>}
 */
export async function sendEmail(to, { subject, body, html }) {
  if (await isEmailSuppressed(to)) {
    logger.warn('email.send.suppressed', { to: normalizeEmail(to), subject });
    return {
      success: false,
      suppressed: true,
      error: 'Recipient email address is suppressed due to prior bounce or complaint',
    };
  }

  let t;
  try {
    t = await getTransport();
  } catch (err) {
    logger.error('email.transport.failed', { error: err.message });
    return { success: false, error: err.message };
  }

  if (!t) {
    // No SMTP configured — stub in dev/test environments
    logger.warn('email.stub', { to, subject });
    return { success: true, stub: true };
  }

  const configSet = process.env.SES_CONFIGURATION_SET?.trim();
  const headers = configSet ? { 'X-SES-CONFIGURATION-SET': configSet } : undefined;

  try {
    const info = await t.sendMail({
      from: fromAddress,
      to,
      subject,
      text: body,
      ...(html && { html }),
      ...(headers && { headers }),
    });
    logger.info('email.sent', { to, subject, messageId: info.messageId });
    return { success: true, messageId: info.messageId };
  } catch (err) {
    logger.error('email.send.failed', { to, subject, error: err.message });
    return { success: false, error: err.message };
  }
}

/**
 * Dispatch a registration verification challenge (OTP / token) to a newly
 * registered account. The token is short-lived (15 minutes) and must be
 * presented back to POST /api/auth/verify-email before the account is
 * promoted to ACTIVE.
 *
 * @param {Object} params
 * @param {string} params.to    Recipient email address.
 * @param {string} params.token Verification token / OTP.
 * @param {number} [params.ttlMinutes=15] Token lifetime in minutes.
 * @returns {Promise<{success: boolean, suppressed?: boolean, stub?: boolean, messageId?: string, error?: string}>}
 */
async function sendVerificationEmail({ to, token, ttlMinutes = 15 }) {
  if (!to || !token) {
    throw new Error('sendVerificationEmail requires "to" and "token"');
  }

  const subject = 'Verify your email address';
  const text =
    `Your verification code is: ${token}\n\n` +
    `This code expires in ${ttlMinutes} minutes. ` +
    'If you did not create an account, you can safely ignore this email.';
  const html =
    `<p>Your verification code is: <strong>${token}</strong></p>` +
    `<p>This code expires in ${ttlMinutes} minutes.</p>` +
    '<p>If you did not create an account, you can safely ignore this email.</p>';

  return sendEmail(to, { subject, body: text, html });
}

export { sendVerificationEmail };
export default {
  sendEmail,
  sendVerificationEmail,
  handleSesSnsNotification,
  suppressEmailAddress,
  isEmailSuppressed,
  unsuppressEmailAddress,
  getSuppressedEmails,
  clearSuppressionState,
};
