import crypto from 'crypto';
import speakeasy from 'speakeasy';
import QRCode from 'qrcode';
import prisma from '../db/client.js';
import { encryptToEnvValue, decryptFromEnvValue } from '../config/secrets.js';
import logger from '../config/logger.js';

export class CryptographicError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'CryptographicError';
    this.code = 'MFA_DECRYPTION_FAILED';
    if (options.cause) this.cause = options.cause;
  }
}

class MFAManager {
  constructor() {
    // Removed in-memory storage - now using database
  }

  getEncryptionKey() {
    const key = process.env.CONFIG_ENCRYPTION_KEY;
    if (!key) throw new Error('CONFIG_ENCRYPTION_KEY is not set');
    return key;
  }

  encryptField(value) {
    return encryptToEnvValue(value, this.getEncryptionKey());
  }

  decryptField(value) {
    if (!value) return value;
    try {
      return decryptFromEnvValue(value, this.getEncryptionKey());
    } catch (err) {
      logger.error(
        { err, severity: 'CRITICAL' },
        'CRITICAL SECURITY ALERT: Failed to decrypt MFA field - the encryption key does not match stored records'
      );
      throw new CryptographicError(
        'Failed to decrypt MFA field: encryption key does not match stored records',
        { cause: err }
      );
    }
  }

  generateSecret(userId, appName = 'FuTuRe') {
    const secret = speakeasy.generateSecret({
      name: `${appName} (${userId})`,
      issuer: appName,
      length: 32
    });

    return {
      secret: secret.base32,
      qrCode: secret.otpauth_url
    };
  }

  async generateQRCode(otpauthUrl) {
    return QRCode.toDataURL(otpauthUrl);
  }

  encryptSecret(secret, encryptionKey) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(encryptionKey, 'hex'), iv);
    let encrypted = cipher.update(secret, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
  }

  decryptSecret(encryptedSecret, encryptionKey) {
    const [ivHex, authTagHex, encrypted] = encryptedSecret.split(':');
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(encryptionKey, 'hex'), iv);
    decipher.setAuthTag(authTag);
    let decrypted = decipher.update(encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  }

  async enableMFA(userId, secret) {
    const backupCodes = Array.from({ length: 10 }, () =>
      crypto.randomBytes(4).toString('hex')
    );

    // Encrypt and store secret in database
    let encryptedSecret;
    try {
      encryptedSecret = this.encryptField(secret);
    } catch (err) {
      logger.error(
        { err, userId, severity: 'CRITICAL' },
        'CRITICAL SECURITY ALERT: Failed to encrypt MFA secret during enableMFA'
      );
      throw new CryptographicError(
        'Failed to encrypt MFA secret: encryption key is invalid or unavailable',
        { cause: err }
      );
    }
    
    await prisma.mFASettings.upsert({
      where: { userId },
      create: {
        userId,
        secret: encryptedSecret,
        enabled: true,
        createdAt: new Date(),
      },
      update: {
        secret: encryptedSecret,
        enabled: true,
        updatedAt: new Date(),
      },
    });

    // Store backup codes in database (they will be hashed by auth route handler)
    return backupCodes;
  }

  async verifyTOTP(userId, token, secret) {
    let secretToVerify = secret;
    let mfaSettings = null;

    // If secret is not provided, fetch from database
    if (!secretToVerify) {
      mfaSettings = await prisma.mFASettings.findUnique({
        where: { userId },
      });

      if (!mfaSettings || !mfaSettings.secret) {
        throw new Error('MFA not enabled for this user');
      }

      try {
        secretToVerify = this.decryptField(mfaSettings.secret);
      } catch (err) {
        if (err instanceof CryptographicError) {
          logger.error(
            { err, userId, severity: 'CRITICAL' },
            'CRITICAL SECURITY ALERT: MFA secret decryption failed during TOTP verification - encryption key does not match stored records'
          );
        }
        throw err;
      }
    } else {
      mfaSettings = await prisma.mFASettings.findUnique({
        where: { userId },
      });
    }

    const stepSeconds = 30;
    const window = 2;
    const result = speakeasy.totp.verifyDelta({
      secret: secretToVerify,
      encoding: 'base32',
      token,
      window,
      step: stepSeconds,
    });

    if (!result) {
      throw new Error('Invalid TOTP token');
    }

    const acceptedStep = Math.floor(Date.now() / 1000 / stepSeconds) + result.delta;
    const lastAcceptedStep = mfaSettings?.lastTotpStep ?? null;
    if (lastAcceptedStep !== null && acceptedStep <= lastAcceptedStep) {
      throw new Error('Invalid TOTP token');
    }

    // Persist the accepted step atomically with the successful verification.
    const updated = await prisma.mFASettings.updateMany({
      where: {
        userId,
        OR: [{ lastTotpStep: null }, { lastTotpStep: { lt: acceptedStep } }],
      },
      data: { lastUsed: new Date(), lastTotpStep: acceptedStep },
    });

    if (updated.count !== 1) {
      throw new Error('Invalid TOTP token');
    }

    return true;
  }

  async verifyBackupCode(userId, code) {
    // Backup codes are now stored in RecoveryCode table
    // This is handled by the auth route handler
    const codes = await prisma.recoveryCode.findMany({
      where: { userId, used: false },
    });

    if (!codes || codes.length === 0) {
      throw new Error('No backup codes found');
    }

    // The actual verification is done in the route handler with bcrypt
    // This method is kept for backward compatibility
    throw new Error('Use recovery code verification endpoint');
  }

  async disableMFA(userId) {
    await prisma.$transaction([
      prisma.mFASettings.update({
        where: { userId },
        data: { enabled: false, secret: null },
      }),
      prisma.recoveryCode.deleteMany({
        where: { userId },
      }),
    ]);
    
    logger.info({ userId }, 'MFA disabled for user');
  }

  async isMFAEnabled(userId) {
    const mfaSettings = await prisma.mFASettings.findUnique({
      where: { userId },
    });
    return mfaSettings ? mfaSettings.enabled : false;
  }

  async getMFASecret(userId) {
    const mfaSettings = await prisma.mFASettings.findUnique({
      where: { userId },
    });
    
    if (!mfaSettings || !mfaSettings.secret) {
      return null;
    }

    try {
      return this.decryptField(mfaSettings.secret);
    } catch (err) {
      if (err instanceof CryptographicError) {
        logger.error(
          { err, userId, severity: 'CRITICAL' },
          'CRITICAL SECURITY ALERT: MFA secret decryption failed in getMFASecret - encryption key does not match stored records'
        );
      }
      throw err;
    }
  }
}

export default new MFAManager();
