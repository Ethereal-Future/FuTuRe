import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { getConfig } from '../config/env.js';
import prisma from '../db/client.js';

const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
const BCRYPT_ROUNDS = 12;

/**
 * Constant-time comparison of two strings.
 * Both inputs are hashed to fixed-length digests so that the comparison
 * never short-circuits on length or content differences.
 */
function timingSafeStringEqual(a, b) {
  const aDigest = crypto.createHash('sha256').update(String(a)).digest();
  const bDigest = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(aDigest, bDigest);
}

const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const PKCE_METHODS = new Set(['S256']);

function validatePkceVerifier(codeVerifier) {
  if (typeof codeVerifier !== 'string' || !PKCE_VERIFIER_RE.test(codeVerifier)) {
    throw new Error('Invalid PKCE code verifier');
  }
  return codeVerifier;
}

function validatePkce(codeChallenge, codeChallengeMethod) {
  if (codeChallenge == null && codeChallengeMethod == null) return;
  if (typeof codeChallenge !== 'string' || !PKCE_VERIFIER_RE.test(codeChallenge)) {
    throw new Error('Invalid PKCE code challenge');
  }
  const method = codeChallengeMethod || 'S256';
  if (!PKCE_METHODS.has(method)) {
    throw new Error('Unsupported PKCE code challenge method');
  }
}

function verifyPkce(codeVerifier, codeChallenge, codeChallengeMethod) {
  if (!codeChallenge) return true;
  // Enforce RFC 7636 verifier length/character rules before exchange.
  validatePkceVerifier(codeVerifier);
  const method = codeChallengeMethod || 'S256';
  if (method !== 'S256') {
    throw new Error('Unsupported PKCE code challenge method');
  }
  const digest = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return timingSafeStringEqual(digest, codeChallenge);
}

class OAuth2Provider {
  /**
   * Register a new OAuth2 client
   * Persists to database, replacing in-memory Map (fixes #968)
   */
  async registerClient(clientId, clientSecret, redirectUris) {
    const hashedSecret = await bcrypt.hash(clientSecret, BCRYPT_ROUNDS);

    return await prisma.oAuth2Client.create({
      data: {
        clientId,
        clientSecretHash: hashedSecret,
        redirectUris
      }
    });
  }

  /**
   * Generate an authorization code for OAuth2 flow
   * Persists to database with 10-minute expiry (fixes #968)
   */
  async generateAuthorizationCode(clientId, userId, scope, codeChallenge = null, codeChallengeMethod = null) {
    validatePkce(codeChallenge, codeChallengeMethod);
    const code = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Store only the S256 challenge server-side; plain is refused.
    await prisma.oAuth2AuthorizationCode.create({
      data: {
        code,
        clientId,
        userId,
        scope,
        codeChallenge: codeChallenge || null,
        codeChallengeMethod: codeChallenge ? 'S256' : null,
        expiresAt
      }
    });

    return code;
  }

  /**
   * Exchange authorization code for access and refresh tokens
   * Validates code, issues tokens with database persistence (fixes #968, #967)
   */
  async exchangeCodeForToken(code, clientId, clientSecret, codeVerifier = null) {
    const authCode = await prisma.$transaction(async (tx) => {
      const candidate = await tx.oAuth2AuthorizationCode.findUnique({ where: { code } });
      if (!candidate || candidate.expiresAt <= new Date()) {
        throw new Error('Invalid or expired authorization code');
      }
      if (candidate.clientId !== clientId) throw new Error('Client ID mismatch');

      const client = await tx.oAuth2Client.findUnique({ where: { clientId } });
      if (!client || !(await bcrypt.compare(clientSecret, client.clientSecretHash))) {
        throw new Error('Invalid client credentials');
      }
      if (!verifyPkce(codeVerifier, candidate.codeChallenge, candidate.codeChallengeMethod)) {
        throw new Error('Invalid PKCE code verifier');
      }

      // Claim the code atomically. Concurrent exchanges may both read the
      // candidate, but only one conditional delete can claim it.
      const claimed = await tx.oAuth2AuthorizationCode.deleteMany({
        where: { code, clientId, expiresAt: { gt: new Date() } },
      });
      if (claimed.count !== 1) throw new Error('Invalid or expired authorization code');
      return candidate;
    });

    // Generate access token (short-lived JWT)
    const accessToken = jwt.sign(
      { userId: authCode.userId, clientId, scope: authCode.scope },
      getConfig().security.jwtSecret,
      { expiresIn: '1h' }
    );

    // Generate and persist refresh token with expiry (fixes #967)
    const refreshToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);

    await prisma.oAuth2Token.create({
      data: {
        refreshToken,
        clientId,
        userId: authCode.userId,
        scope: authCode.scope,
        expiresAt
      }
    });

    return { accessToken, refreshToken, expiresIn: 3600 };
  }

  /**
   * Refresh an access token using a refresh token
   * Validates expiry and revocation status (fixes #967)
   */
  async refreshAccessToken(refreshToken, clientId) {
    // Find refresh token with expiry and revocation checks
    const tokenData = await prisma.oAuth2Token.findUnique({
      where: { refreshToken }
    });

    if (!tokenData || tokenData.clientId !== clientId) {
      throw new Error('Invalid refresh token');
    }

    // Check if refresh token is expired (fixes #967)
    if (tokenData.expiresAt < new Date()) {
      throw new Error('Refresh token expired');
    }

    // Check if refresh token is revoked
    if (tokenData.revokedAt) {
      throw new Error('Refresh token revoked');
    }

    // Issue new access token
    const accessToken = jwt.sign(
      { userId: tokenData.userId, clientId, scope: tokenData.scope },
      getConfig().security.jwtSecret,
      { expiresIn: '1h' }
    );

    return { accessToken, expiresIn: 3600 };
  }

  /**
   * Revoke a refresh token (logout)
   */
  async revokeRefreshToken(refreshToken) {
    const result = await prisma.oAuth2Token.updateMany({
      where: { 
        refreshToken,
        revokedAt: null
      },
      data: { revokedAt: new Date() }
    });

    return result.count > 0;
  }

  /**
   * Clean up expired authorization codes and tokens
   * Should be run periodically as a maintenance job
   */
  async cleanupExpired() {
    const now = new Date();

    const [deletedCodes, deletedTokens] = await Promise.all([
      prisma.oAuth2AuthorizationCode.deleteMany({
        where: { expiresAt: { lt: now } }
      }),
      prisma.oAuth2Token.deleteMany({
        where: { 
          expiresAt: { lt: now },
          revokedAt: { not: null }
        }
      })
    ]);

    return {
      deletedCodes: deletedCodes.count,
      deletedTokens: deletedTokens.count
    };
  }

  validateToken(token) {
    try {
      return jwt.verify(token, getConfig().security.jwtSecret);
    } catch (error) {
      throw new Error('Invalid token');
    }
  }

  /**
   * Generate a cryptographically random OAuth state value.
   */
  generateOAuthState() {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Cookie options for binding OAuth state to the initiating browser session.
   * Short expiry limits replay/login-CSRF window.
   */
  getOAuthStateCookieOptions() {
    return {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 10 * 60 * 1000, // 10 minutes
      path: '/api/auth/oauth',
    };
  }

  /**
   * Validate OAuth callback state against the session-bound cookie value.
   * Uses constant-time comparison and rejects missing/mismatched values.
   */
  verifyOAuthState(providedState, storedState) {
    if (typeof providedState !== 'string' || typeof storedState !== 'string') {
      return false;
    }
    if (!providedState || !storedState) {
      return false;
    }
    return timingSafeStringEqual(providedState, storedState);
  }

  /**
   * Generate OAuth2 authorization URL for Google
   */
  getGoogleAuthURL(clientId, redirectUri, state) {
    if (typeof state !== 'string' || !state) {
      throw new Error('OAuth state is required');
    }
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid profile email',
      state
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  /**
   * Exchange Google authorization code for tokens
   */
  async exchangeGoogleCode(code, clientId, clientSecret, redirectUri) {
    const params = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code'
    });

    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: params
    });

    if (!response.ok) {
      throw new Error('Failed to exchange Google code');
    }

    return response.json();
  }

  /**
   * Get Google user info from access token
   */
  async getGoogleUserInfo(accessToken) {
    const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` }
    });

    if (!response.ok) {
      throw new Error('Failed to get Google user info');
    }

    return response.json();
  }
}

export { validatePkce, verifyPkce };
export default new OAuth2Provider();
