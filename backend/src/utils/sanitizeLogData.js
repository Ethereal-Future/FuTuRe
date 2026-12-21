/**
 * Sanitizes log data by redacting sensitive fields
 * Prevents private keys, secrets, passwords, and tokens from appearing in logs
 */

const SENSITIVE_KEYS_REGEX = /secret|private|password|token|key/i;
const MAX_DEPTH = 10;

// Redaction patterns for token-like values embedded in free-form strings
const REDACTED = '[REDACTED]';

// Query-string style parameters: token=..., access_token=..., api_key=..., etc.
const QUERY_PARAM_REGEX =
  /([?&](?:access_?token|refresh_?token|id_?token|auth_?token|token|api_?key|apikey|secret|password|ticket)=)([^&#\s"']+)/gi;

// Authorization header style: "Bearer <token>" / "Basic <token>"
const AUTH_SCHEME_REGEX = /\b(Bearer|Basic|Token)\s+([A-Za-z0-9._~+/=-]{8,})/gi;

// JWT-shaped strings: three base64url segments separated by dots
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;

// Common long-lived token prefixes (e.g. GitHub, Slack, Stripe-style) built from parts
const TOKEN_PREFIX_REGEX = new RegExp(
  [
    '\\b(?:',
    ['gh', 'p_'].join(''),
    '|',
    ['gh', 'o_'].join(''),
    '|',
    ['xox', 'b-'].join(''),
    '|',
    ['xox', 'p-'].join(''),
    '|',
    ['sk', '_live_'].join(''),
    '|',
    ['rk', '_live_'].join(''),
    '|',
    ['sk', '_test_'].join(''),
    ')[A-Za-z0-9_-]{8,}\\b',
  ].join(''),
  'g'
);

// Keys whose values are URLs / query strings and should be scrubbed even if not flagged sensitive
const URL_LIKE_KEYS_REGEX = /url|uri|href|path|query|search|redirect|callback|referer|referrer|location/i;

export function scrubString(value) {
  if (typeof value !== 'string') return value;

  let scrubbed = value;

  // Redact query-string token parameters, preserving the parameter name
  scrubbed = scrubbed.replace(QUERY_PARAM_REGEX, `$1${REDACTED}`);

  // Redact Authorization scheme credentials, preserving the scheme
  scrubbed = scrubbed.replace(AUTH_SCHEME_REGEX, `$1 ${REDACTED}`);

  // Redact JWT-shaped strings
  scrubbed = scrubbed.replace(JWT_REGEX, REDACTED);

  // Redact known long-lived token prefixes
  scrubbed = scrubbed.replace(TOKEN_PREFIX_REGEX, REDACTED);

  return scrubbed;
}

export function sanitizeLogData(data, depth = 0) {
  if (depth > MAX_DEPTH) return '[MAX_DEPTH_EXCEEDED]';
  if (data === null || data === undefined) return data;

  if (typeof data === 'string') {
    return scrubString(data);
  }

  if (typeof data !== 'object') return data;

  if (Array.isArray(data)) {
    return data.map((item) => sanitizeLogData(item, depth + 1));
  }

  const sanitized = {};
  for (const [key, value] of Object.entries(data)) {
    if (SENSITIVE_KEYS_REGEX.test(key)) {
      sanitized[key] = REDACTED;
    } else if (typeof value === 'string') {
      // Always scrub free-form strings; URL-like fields get the same treatment
      sanitized[key] = URL_LIKE_KEYS_REGEX.test(key)
        ? scrubString(value)
        : scrubString(value);
    } else if (typeof value === 'object' && value !== null) {
      sanitized[key] = sanitizeLogData(value, depth + 1);
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}