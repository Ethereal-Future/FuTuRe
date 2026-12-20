import crypto from 'crypto';
import prisma from '../db/client.js';

/**
 * Query-string stream tokens are deprecated. During the deprecation window they
 * are still accepted (with a warning); after STREAM_QUERY_TOKEN_SUNSET they are
 * rejected with 401.
 *
 * Configure via env:
 *   STREAM_QUERY_TOKEN_SUNSET  ISO-8601 date, e.g. 2025-01-01T00:00:00Z
 *                              (defaults to 30 days after process start)
 *   STREAM_TICKET_TTL_SECONDS  lifetime of one-time tickets (default 60)
 */
const DEFAULT_DEPRECATION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_TICKET_TTL_SECONDS = 60;

function parseSunsetDate() {
  const raw = process.env.STREAM_QUERY_TOKEN_SUNSET;
  if (raw) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date(Date.now() + DEFAULT_DEPRECATION_WINDOW_MS);
}

const QUERY_TOKEN_SUNSET = parseSunsetDate();

function getTicketTtlSeconds() {
  const raw = Number(process.env.STREAM_TICKET_TTL_SECONDS);
  if (Number.isFinite(raw) && raw > 0) return Math.min(raw, 60);
  return DEFAULT_TICKET_TTL_SECONDS;
}

/**
 * In-memory single-use ticket store. Tickets are opaque random values mapped to
 * the authenticated user id and an expiry timestamp. Entries are removed on
 * redemption and swept lazily.
 */
const ticketStore = new Map();

function sweepExpiredTickets(now = Date.now()) {
  for (const [key, entry] of ticketStore) {
    if (entry.expiresAt <= now) ticketStore.delete(key);
  }
}

/**
 * Issue a short-lived, single-use ticket for the given user.
 * Returns { ticket, expiresAt, expiresIn }.
 */
export function issueStreamTicket(user) {
  const userId = user?.id || user?.sub;
  if (!userId) {
    throw new Error('Cannot issue stream ticket without an authenticated user');
  }
  sweepExpiredTickets();
  const ticket = crypto.randomBytes(32).toString('base64url');
  const ttlSeconds = getTicketTtlSeconds();
  const expiresAt = Date.now() + ttlSeconds * 1000;
  ticketStore.set(ticket, { userId, expiresAt });
  return { ticket, expiresAt: new Date(expiresAt).toISOString(), expiresIn: ttlSeconds };
}

/**
 * Redeem a single-use ticket. Returns the userId or null if invalid/expired.
 */
export function redeemStreamTicket(ticket) {
  if (typeof ticket !== 'string' || ticket.length === 0) return null;
  const entry = ticketStore.get(ticket);
  if (!entry) return null;
  // Always delete: tickets are single-use even if expired.
  ticketStore.delete(ticket);
  if (entry.expiresAt <= Date.now()) return null;
  return entry.userId;
}

/**
 * Extract the bearer credential from the Authorization header.
 */
function getBearerCredential(req) {
  const header = req.headers?.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

/**
 * Extract a ticket from the Authorization header ("Bearer ticket:<value>")
 * or from the dedicated X-Stream-Ticket header.
 */
function getTicketCredential(req) {
  const dedicated = req.headers?.['x-stream-ticket'];
  if (typeof dedicated === 'string' && dedicated.trim()) return dedicated.trim();

  const bearer = getBearerCredential(req);
  if (bearer && bearer.toLowerCase().startsWith('ticket:')) {
    return bearer.slice('ticket:'.length).trim();
  }
  return null;
}

/**
 * Resolve the authenticated user for a streaming request.
 *
 * Order of precedence:
 *   1. Authorization header (JWT already verified upstream, or ticket:<value>)
 *   2. X-Stream-Ticket header
 *   3. Query-string token (deprecated; rejected after sunset)
 *
 * Never logs raw token values.
 */
export function resolveStreamUser(req, res) {
  // 1. Ticket supplied via header.
  const ticket = getTicketCredential(req);
  if (ticket) {
    const userId = redeemStreamTicket(ticket);
    if (!userId) {
      return { error: { status: 401, message: 'Invalid or expired stream ticket' } };
    }
    return { user: { id: userId } };
  }

  // 2. Existing JWT flow: user already attached by upstream auth middleware.
  if (req.user) {
    return { user: req.user };
  }

  // 3. Deprecated query-string token.
  const queryToken = req.query?.token;
  if (typeof queryToken === 'string' && queryToken.length > 0) {
    const now = Date.now();
    if (now >= QUERY_TOKEN_SUNSET.getTime()) {
      console.warn(
        '[streamAuth] Rejected query-string stream token after sunset date',
        { path: req.path, sunset: QUERY_TOKEN_SUNSET.toISOString() }
      );
      return {
        error: {
          status: 401,
          message:
            'Query-string stream tokens are no longer accepted. Use the Authorization header or a stream ticket.',
        },
      };
    }

    // Still inside the deprecation window: warn and advertise the sunset.
    console.warn(
      '[streamAuth] Deprecated query-string stream token used; migrate to Authorization header or stream ticket',
      { path: req.path, sunset: QUERY_TOKEN_SUNSET.toISOString() }
    );
    if (res && typeof res.set === 'function') {
      res.set('Deprecation', 'true');
      res.set('Sunset', QUERY_TOKEN_SUNSET.toUTCString());
      res.set(
        'Warning',
        `299 - "Query-string stream tokens are deprecated; use Authorization header or stream ticket"`
      );
    }
    // The token itself is validated by the upstream auth middleware which
    // populates req.user; if it did not, treat as unauthenticated.
    if (req.user) {
      return { user: req.user };
    }
    return { error: { status: 401, message: 'Unauthorized' } };
  }

  return { error: { status: 401, message: 'Unauthorized' } };
}

/**
 * Express middleware enforcing stream authentication for SSE clients.
 * Attaches req.user when a valid ticket is redeemed.
 */
export function requireStreamAuth(req, res, next) {
  const result = resolveStreamUser(req, res);
  if (result.error) {
    return res.status(result.error.status).json({ error: result.error.message });
  }
  req.user = result.user;
  next();
}

/**
 * Load a payment stream and attach it to req.stream.
 * Enforces ownership: caller must be the sender, recipient, or an admin.
 * Mutation routes should additionally use requireStreamSender.
 */
export async function requireStreamAccess(req, res, next) {
  try {
    const streamId = req.params.id;
    const stream = await prisma.paymentStream.findUnique({
      where: { id: streamId },
      include: { sender: true, recipient: true },
    });

    if (!stream) {
      return res.status(404).json({ error: 'Stream not found' });
    }

    const userId = req.user?.id || req.user?.sub;
    const isAdmin = req.user?.isAdmin === true || req.user?.role === 'ADMIN';

    if (
      !isAdmin &&
      stream.senderId !== userId &&
      stream.recipientId !== userId
    ) {
      return res.status(403).json({
        error: 'Forbidden: You do not have access to this payment stream',
      });
    }

    req.stream = stream;
    next();
  } catch (err) {
    return res.status(500).json({ error: 'Failed to verify stream access' });
  }
}

/**
 * Restrict stream mutations (pause/resume/cancel/update) to the sender or admin.
 * Must run after requireStreamAccess (or load the stream itself).
 */
export async function requireStreamOwner(req, res, next) {
  try {
    let stream = req.stream;
    if (!stream) {
      stream = await prisma.paymentStream.findUnique({
        where: { id: req.params.id },
        include: { sender: true },
      });
      if (!stream) {
        return res.status(404).json({ error: 'Stream not found' });
      }
      req.stream = stream;
    }

    const userId = req.user?.id || req.user?.sub;
    const isAdmin = req.user?.isAdmin === true || req.user?.role === 'ADMIN';

    if (!isAdmin && stream.senderId !== userId) {
      return res.status(403).json({
        error: 'Forbidden: You do not own this payment stream',
      });
    }

    next();
  } catch (err) {
    return res.status(500).json({ error: 'Failed to verify stream ownership' });
  }
}
