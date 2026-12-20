'use strict';

/**
 * Shared pagination cursor helper.
 *
 * Cursors are opaque strings of the form base64url(JSON.stringify({ timestamp, id })).
 * They are designed to survive URL encoding round trips (encodeURIComponent / URLSearchParams).
 */

class CursorError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CursorError';
    this.status = 400;
  }
}

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function toBase64Url(input) {
  return Buffer.from(input, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function fromBase64Url(input) {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, 'base64').toString('utf8');
}

/**
 * Encode a cursor object { timestamp, id } into an opaque base64url string.
 *
 * @param {{ timestamp: string | Date, id: string | number }} cursor
 * @returns {string}
 */
function encodeCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') {
    throw new CursorError('Invalid cursor');
  }

  const timestamp =
    cursor.timestamp instanceof Date ? cursor.timestamp.toISOString() : cursor.timestamp;

  if (typeof timestamp !== 'string' || !ISO_TIMESTAMP_RE.test(timestamp)) {
    throw new CursorError('Invalid cursor timestamp');
  }

  if (cursor.id === undefined || cursor.id === null || String(cursor.id).length === 0) {
    throw new CursorError('Invalid cursor id');
  }

  return toBase64Url(JSON.stringify({ timestamp, id: String(cursor.id) }));
}

/**
 * Decode and validate an opaque cursor string.
 *
 * Accepts cursors that have been URL-encoded (e.g. via encodeURIComponent or URLSearchParams).
 *
 * @param {string} raw
 * @returns {{ timestamp: string, id: string }}
 */
function decodeCursor(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new CursorError('Invalid cursor');
  }

  let value = raw.trim();

  // Undo URL encoding if present (encodeURIComponent / URLSearchParams).
  if (/%[0-9A-Fa-f]{2}/.test(value)) {
    try {
      value = decodeURIComponent(value);
    } catch (err) {
      throw new CursorError('Invalid cursor encoding');
    }
  }

  // Some clients may send '+' for spaces; base64url never contains '+'.
  value = value.replace(/ /g, '+');

  if (!/^[A-Za-z0-9\-_+/=]+$/.test(value)) {
    throw new CursorError('Invalid cursor');
  }

  let decoded;
  try {
    decoded = fromBase64Url(value);
  } catch (err) {
    throw new CursorError('Invalid cursor');
  }

  let parsed;
  try {
    parsed = JSON.parse(decoded);
  } catch (err) {
    throw new CursorError('Invalid cursor');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CursorError('Invalid cursor');
  }

  const { timestamp, id } = parsed;

  if (typeof timestamp !== 'string' || !ISO_TIMESTAMP_RE.test(timestamp)) {
    throw new CursorError('Invalid cursor timestamp');
  }

  if (Number.isNaN(Date.parse(timestamp))) {
    throw new CursorError('Invalid cursor timestamp');
  }

  if (id === undefined || id === null || String(id).length === 0) {
    throw new CursorError('Invalid cursor id');
  }

  return { timestamp, id: String(id) };
}

module.exports = {
  CursorError,
  encodeCursor,
  decodeCursor,
};