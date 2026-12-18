import { createHmac, timingSafeEqual } from 'crypto';
import logger from '../config/logger.js';

const EXPECTED_SIGNATURE_BYTES = 32; // HMAC-SHA256 output length

/**
 * Decode an expected-length signature from hex or base64.
 * `Buffer.from(value, 'hex'|'base64')` is lenient, so the input is validated
 * first — malformed encodings return null instead of a silently truncated
 * buffer (#1813).
 * @param {string} value
 * @returns {Buffer|null}
 */
function decodeSignature(value) {
  if (typeof value !== 'string' || value.length === 0) return null;

  const candidates = [];

  if (/^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0) {
    candidates.push(Buffer.from(value, 'hex'));
  }

  // Accept standard and URL-safe base64, with or without padding.
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  if (/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(padded)) {
    const buffer = Buffer.from(padded, 'base64');
    const canonical = buffer.toString('base64');
    if (canonical === padded || canonical.replace(/=+$/, '') === normalized) {
      candidates.push(buffer);
    }
  }

  return candidates.find((buffer) => buffer.length === EXPECTED_SIGNATURE_BYTES) ?? null;
}

/**
 * Verify an HMAC-SHA256 signature from an incoming webhook request.
 * Both values are decoded to equal-length buffers and compared with
 * `timingSafeEqual` to avoid leaking timing information (#1813).
 *
 * @param {Buffer|string} rawBody - Raw request body (before JSON parsing)
 * @param {string} signature - Signature header (hex or base64, optional `sha256=` prefix)
 * @param {string} secret - The shared signing secret
 * @returns {boolean}
 */
export function verifyHmacSignature(rawBody, signature, secret) {
  if (!signature || !secret) return false;

  // Normalize the header: strip an optional "sha256=" prefix and trim whitespace.
  const receivedSignature = String(signature).replace(/^sha256=/i, '').trim();
  const receivedBuf = decodeSignature(receivedSignature);
  if (!receivedBuf) return false;

  let expectedBuf;
  try {
    expectedBuf = createHmac('sha256', secret).update(rawBody).digest();
  } catch {
    return false;
  }

  // Guard against length mismatches to avoid timingSafeEqual range exceptions.
  if (expectedBuf.length !== receivedBuf.length) return false;

  try {
    return timingSafeEqual(expectedBuf, receivedBuf);
  } catch {
    return false;
  }
}

/**
 * Express middleware that verifies incoming webhook signatures.
 * Reads the secret from WEBHOOK_SIGNING_SECRET env variable.
 * Returns 401 on failure without revealing why.
 */
export function webhookSignatureMiddleware(req, res, next) {
  const secret = process.env.WEBHOOK_SIGNING_SECRET;
  if (!secret) {
    logger.warn('WEBHOOK_SIGNING_SECRET not set — skipping signature verification');
    return next();
  }

  const signature = req.headers['x-webhook-signature'] ?? req.headers['x-hub-signature-256'];
  const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body));

  if (!verifyHmacSignature(rawBody, signature, secret)) {
    logger.warn({ ip: req.ip, path: req.path }, 'Invalid webhook signature rejected');
    return res.status(401).json({ error: 'Unauthorized' });
  }

  next();
}
