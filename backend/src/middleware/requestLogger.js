import { randomUUID } from 'crypto';
import logger from '../config/logger.js';
import { createRequestAbortSignal, runWithRequestContext } from '../db/requestContext.js';
import { sanitizeLogData } from '../utils/logSanitizer.js';

// Query parameters that may carry credentials and must never be written to logs.
const SENSITIVE_QUERY_PARAMS = ['token', 'access_token', 'ticket', 'auth', 'key'];

/**
 * Redact sensitive query parameter values from a URL before logging.
 * Handles both absolute and relative URLs and preserves the rest of the query.
 */
export function redactSensitiveUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return rawUrl;

  const queryIndex = rawUrl.indexOf('?');
  if (queryIndex === -1) return rawUrl;

  const base = rawUrl.slice(0, queryIndex);
  const query = rawUrl.slice(queryIndex + 1);
  if (!query) return rawUrl;

  const redactedQuery = query
    .split('&')
    .map((pair) => {
      if (!pair) return pair;
      const eqIndex = pair.indexOf('=');
      const rawKey = eqIndex === -1 ? pair : pair.slice(0, eqIndex);
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      } catch {
        // Keep the raw key if it is not valid percent-encoding.
      }
      if (SENSITIVE_QUERY_PARAMS.includes(decodedKey.toLowerCase())) {
        return `${rawKey}=[REDACTED]`;
      }
      return pair;
    })
    .join('&');

  return `${base}?${redactedQuery}`;
}

export function requestLogger(req, res, next) {
  const correlationId = req.headers['x-correlation-id'] || randomUUID();
  req.correlationId = correlationId;
  res.setHeader('x-correlation-id', correlationId);

  const startAt = process.hrtime.bigint();
  const safeUrl = redactSensitiveUrl(req.originalUrl);

  res.on('finish', () => {
    const durationMs = parseFloat((Number(process.hrtime.bigint() - startAt) / 1e6).toFixed(2));
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';

    logger[level](
      'http',
      sanitizeLogData({
        correlationId,
        method: req.method,
        path: req.path,
        url: safeUrl,
        status: res.statusCode,
        durationMs,
        contentLength: res.getHeader('content-length') ?? null,
        userAgent: req.headers['user-agent'] ?? null,
      })
    );
  });

  // Expose an AbortSignal that fires if the client disconnects before the
  // response completes, and bind it to the async context so database helpers
  // (db/client.js) can stop issuing queries and roll back transactions.
  if (!req.signal) {
    Object.defineProperty(req, 'signal', {
      value: createRequestAbortSignal(req, res),
      configurable: true,
    });
  }

  req.signal.addEventListener(
    'abort',
    () =>
      logger.warn(
        'http.client.aborted',
        sanitizeLogData({ correlationId, method: req.method, url: safeUrl })
      ),
    { once: true }
  );

  runWithRequestContext({ signal: req.signal, correlationId }, next);
}
