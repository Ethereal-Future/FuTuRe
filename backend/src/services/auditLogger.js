'use strict';

/**
 * Audit logger service.
 *
 * Sanitizes request payloads before writing them to audit logs so that
 * customer PII (phone numbers, emails, etc.) is never persisted in plaintext.
 */

// E.164-compliant phone number pattern.
// Matches an optional leading '+', a country code and subscriber number
// (7-15 digits total), allowing common separators (spaces, dots, dashes,
// parentheses). The final 4 digits are captured so they can be preserved
// in the redacted output.
const PHONE_REGEX = /(?:\+?\d[\d\s().-]{5,}\d)/g;

// Fields whose values should always be treated as phone numbers.
const PHONE_FIELD_NAMES = new Set([
  'phone',
  'phoneNumber',
  'phone_number',
  'mobile',
  'mobileNumber',
  'mobile_number',
  'telephone',
  'tel',
  'msisdn',
  'contactPhone',
  'contact_phone',
]);

// Fields whose values should be masked entirely.
const SENSITIVE_FIELD_NAMES = new Set([
  'password',
  'passwd',
  'secret',
  'token',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'authorization',
  'apiKey',
  'api_key',
  'ssn',
  'creditCard',
  'credit_card',
  'cardNumber',
  'card_number',
  'cvv',
  'cvc',
]);

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/**
 * Redact a single phone number to the form `***-***-XXXX`, preserving the
 * final four digits.
 *
 * @param {string} value
 * @returns {string}
 */
function maskPhoneNumber(value) {
  if (typeof value !== 'string') {
    return value;
  }

  const digits = value.replace(/\D/g, '');

  if (digits.length < 4) {
    return '***-***-****';
  }

  const lastFour = digits.slice(-4);
  return `***-***-${lastFour}`;
}

/**
 * Mask any phone numbers embedded in a free-form string.
 *
 * @param {string} value
 * @returns {string}
 */
function maskPhoneNumbersInString(value) {
  if (typeof value !== 'string') {
    return value;
  }

  return value.replace(PHONE_REGEX, (match) => {
    const digits = match.replace(/\D/g, '');

    // Only treat as a phone number if it has a plausible number of digits
    // (E.164 allows up to 15 digits; minimum practical length is 7).
    if (digits.length < 7 || digits.length > 15) {
      return match;
    }

    return maskPhoneNumber(match);
  });
}

/**
 * Mask email addresses embedded in a free-form string.
 *
 * @param {string} value
 * @returns {string}
 */
function maskEmailsInString(value) {
  if (typeof value !== 'string') {
    return value;
  }

  return value.replace(EMAIL_REGEX, (match) => {
    const [local, domain] = match.split('@');
    const maskedLocal = local.length > 1 ? `${local[0]}***` : '***';
    return `${maskedLocal}@${domain}`;
  });
}

/**
 * Recursively sanitize a value for audit logging.
 *
 * @param {*} value
 * @param {number} [depth]
 * @returns {*}
 */
function sanitizeValue(value, depth = 0) {
  if (value === null || value === undefined) {
    return value;
  }

  // Guard against excessively deep structures.
  if (depth > 10) {
    return '[TRUNCATED]';
  }

  if (typeof value === 'string') {
    return maskEmailsInString(maskPhoneNumbersInString(value));
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }

  if (typeof value === 'object') {
    const sanitized = {};

    for (const [key, val] of Object.entries(value)) {
      if (SENSITIVE_FIELD_NAMES.has(key)) {
        sanitized[key] = '[REDACTED]';
        continue;
      }

      if (PHONE_FIELD_NAMES.has(key)) {
        sanitized[key] = typeof val === 'string' ? maskPhoneNumber(val) : '[REDACTED]';
        continue;
      }

      sanitized[key] = sanitizeValue(val, depth + 1);
    }

    return sanitized;
  }

  return value;
}

/**
 * Sanitize an audit log payload.
 *
 * @param {object} payload
 * @returns {object}
 */
function sanitizePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return payload;
  }

  return sanitizeValue(payload);
}

/**
 * Write an audit log entry with sanitized payload.
 *
 * @param {string} action
 * @param {object} [payload]
 * @param {object} [context]
 */
function logAudit(action, payload = {}, context = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    action,
    payload: sanitizePayload(payload),
    context: sanitizePayload(context),
  };

  // eslint-disable-next-line no-console
  console.log(JSON.stringify(entry));

  return entry;
}

module.exports = {
  PHONE_REGEX,
  maskPhoneNumber,
  maskPhoneNumbersInString,
  maskEmailsInString,
  sanitizeValue,
  sanitizePayload,
  logAudit,
};