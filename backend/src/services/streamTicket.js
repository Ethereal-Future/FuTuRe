'use strict';

const crypto = require('crypto');

const TICKET_TTL_MS = 60 * 1000;
const CLEANUP_INTERVAL_MS = 30 * 1000;

/**
 * In-memory single-use ticket store for SSE authentication.
 *
 * Tickets are cryptographically random opaque strings. Only a SHA-256 hash of
 * each ticket is stored, so a memory dump or log line never reveals a usable
 * ticket. Each ticket is bound to a user id, expires after TICKET_TTL_MS, and
 * can be consumed exactly once.
 */
class StreamTicketStore {
  constructor(options = {}) {
    this.ttlMs = options.ttlMs || TICKET_TTL_MS;
    this.cleanupIntervalMs = options.cleanupIntervalMs || CLEANUP_INTERVAL_MS;
    this.tickets = new Map();
    this.cleanupTimer = null;
    this._startCleanup();
  }

  _hash(ticket) {
    return crypto.createHash('sha256').update(String(ticket)).digest('hex');
  }

  _startCleanup() {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => this._cleanup(), this.cleanupIntervalMs);
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }

  _cleanup() {
    const now = Date.now();
    for (const [hash, entry] of this.tickets) {
      if (entry.expiresAt <= now) {
        this.tickets.delete(hash);
      }
    }
  }

  /**
   * Issue a new single-use ticket for the given user.
   * @param {string|number} userId
   * @returns {{ ticket: string, expiresAt: number, ttlMs: number }}
   */
  issueTicket(userId) {
    if (userId === undefined || userId === null || userId === '') {
      throw new Error('issueTicket requires a userId');
    }
    const ticket = crypto.randomBytes(32).toString('base64url');
    const hash = this._hash(ticket);
    const expiresAt = Date.now() + this.ttlMs;
    this.tickets.set(hash, { userId, expiresAt });
    return { ticket, expiresAt, ttlMs: this.ttlMs };
  }

  /**
   * Atomically consume a ticket. Returns the associated userId only if the
   * ticket exists, is unexpired, and has not been used before.
   * @param {string} ticket
   * @returns {string|number|null}
   */
  consumeTicket(ticket) {
    if (typeof ticket !== 'string' || ticket.length === 0) {
      return null;
    }
    const hash = this._hash(ticket);
    const entry = this.tickets.get(hash);
    if (!entry) {
      return null;
    }
    // Delete before checking expiry so the ticket is single-use regardless.
    this.tickets.delete(hash);
    if (entry.expiresAt <= Date.now()) {
      return null;
    }
    return entry.userId;
  }

  /**
   * Stop the periodic cleanup timer. Primarily for tests and shutdown.
   */
  stop() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  /**
   * Number of currently stored (possibly expired) tickets.
   */
  size() {
    return this.tickets.size;
  }
}

const defaultStore = new StreamTicketStore();

module.exports = {
  StreamTicketStore,
  TICKET_TTL_MS,
  issueTicket: (userId) => defaultStore.issueTicket(userId),
  consumeTicket: (ticket) => defaultStore.consumeTicket(ticket),
  defaultStore,
};