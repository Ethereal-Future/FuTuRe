import { z } from 'zod';
import prisma from '../db/client.js';
import { encryptToEnvValue, decryptFromEnvValue } from '../config/secrets.js';
import auditLogger from '../security/auditLogger.js';
import { normalizePhoneNumber, isSupportedRegion } from '../utils/phone.js';

const KYC_STATUS = { PENDING: 'PENDING', APPROVED: 'APPROVED', REJECTED: 'REJECTED', UNDER_REVIEW: 'UNDER_REVIEW' };

const DEFAULT_EXPIRY_GRACE_DAYS = 0;

export function getExpiryGraceDays() {
  const raw = process.env.KYC_EXPIRY_GRACE_DAYS;
  const parsed = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_EXPIRY_GRACE_DAYS;
}

/**
 * Parse a YYYY-MM-DD calendar date as a UTC date (start of day UTC).
 * Returns null for invalid formats/values.
 */
export function parseUtcCalendarDate(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt;
}

function utcStartOfDay(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/**
 * Returns true when the document is expired relative to current UTC date.
 * A document expiring today is accepted until UTC midnight (i.e. valid for the
 * entire expiry UTC day). Grace period extends acceptance by N calendar days.
 */
export function isDocumentExpired(expiryDateStr, now = new Date(), graceDays = getExpiryGraceDays()) {
  const expiry = parseUtcCalendarDate(expiryDateStr);
  if (!expiry) return { invalid: true, expired: false };
  // Accept through the full expiry day in UTC, plus grace days.
  const expiryEndExclusive = new Date(expiry.getTime());
  expiryEndExclusive.setUTCDate(expiryEndExclusive.getUTCDate() + 1 + Math.max(0, graceDays));
  const todayUtc = utcStartOfDay(now);
  return { invalid: false, expired: todayUtc >= expiryEndExclusive, expiryUtc: expiry, expiryEndExclusive };
}

const kycSchema = z.object({
  fullName:       z.string().min(1),
  dateOfBirth:    z.string().date(),
  nationality:    z.string().min(1),
  documentType:   z.enum(['PASSPORT', 'NATIONAL_ID', 'DRIVERS_LICENSE', 'RESIDENCE_PERMIT']),
  documentNumber: z.string().min(1),
  // Optional document expiry date as YYYY-MM-DD calendar date, parsed in UTC.
  documentExpiryDate: z.string().optional(),
  expiryDate:     z.string().optional(), // alias
  address:        z.string().min(1),
  phoneNumber:    z.string().optional(),
  // ISO 3166-1 alpha-2 region of the phone number; needed for national-format input like '0712345678'
  phoneCountry:   z.string().length(2).optional(),
  email:          z.string().email().optional(),
}).transform((data, ctx) => {
  let next = { ...data };

  const expiryDate = data.documentExpiryDate ?? data.expiryDate;
  if (expiryDate !== undefined) {
    const parsedExpiry = parseUtcCalendarDate(expiryDate);
    if (!parsedExpiry) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['documentExpiryDate'],
        message: 'Invalid document expiry date format; expected YYYY-MM-DD',
      });
      return z.NEVER;
    }
    const status = isDocumentExpired(expiryDate, new Date(), getExpiryGraceDays());
    if (status.expired) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['documentExpiryDate'],
        message: 'Document is expired',
      });
      return z.NEVER;
    }
    next.documentExpiryDate = expiryDate;
  }

  if (data.phoneNumber !== undefined) {
    // Fall back to nationality when it is an ISO region code
    const region = data.phoneCountry ?? (isSupportedRegion(data.nationality) ? data.nationality : undefined);
    const phoneNumber = normalizePhoneNumber(data.phoneNumber, region);
    if (!phoneNumber) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['phoneNumber'],
        message: 'Invalid phone number; use international format (e.g. +2348031234567) or provide phoneCountry',
      });
      return z.NEVER;
    }
    next = { ...next, phoneNumber };
  }
  return next;
});

function getEncryptionKey() {
  const key = process.env.CONFIG_ENCRYPTION_KEY;
  if (!key) throw new Error('CONFIG_ENCRYPTION_KEY is not set');
  return key;
}

function encryptField(value) {
  return encryptToEnvValue(value, getEncryptionKey());
}

function decryptField(value) {
  if (!value) return value;
  try {
    return decryptFromEnvValue(value, getEncryptionKey());
  } catch {
    return value; // return as-is if not encrypted (migration safety)
  }
}

function decryptRecord(record) {
  if (!record) return record;
  return {
    ...record,
    documentNumber: decryptField(record.documentNumber),
    address: decryptField(record.address),
  };
}

class KYCCollector {
  async submitKYC(userId, data) {
    const parsed = kycSchema.parse(data);
    const dob = new Date(parsed.dateOfBirth);

    const record = await prisma.kYCRecord.upsert({
      where: { userId },
      create: {
        userId,
        status: KYC_STATUS.PENDING,
        fullName: parsed.fullName,
        dateOfBirth: dob,
        nationality: parsed.nationality,
        documentType: parsed.documentType,
        documentNumber: encryptField(parsed.documentNumber),
        address: encryptField(parsed.address),
        phoneNumber: parsed.phoneNumber ?? null,
        email: parsed.email ?? null,
      },
      update: {
        status: KYC_STATUS.PENDING,
        fullName: parsed.fullName,
        dateOfBirth: dob,
        nationality: parsed.nationality,
        documentType: parsed.documentType,
        documentNumber: encryptField(parsed.documentNumber),
        address: encryptField(parsed.address),
        phoneNumber: parsed.phoneNumber ?? null,
        email: parsed.email ?? null,
      },
    });

    return decryptRecord(record);
  }

  async getKYCRecord(userId) {
    const record = await prisma.kYCRecord.findUnique({ where: { userId } });
    return decryptRecord(record);
  }

  async updateStatus(userId, status, note = null) {
    const record = await prisma.kYCRecord.findUnique({ where: { userId } });
    if (!record) throw new Error(`KYC record not found for user ${userId}`);
    const updated = await prisma.kYCRecord.update({
      where: { userId },
      data: { status },
    });
    await auditLogger.logEvent('KYC_STATUS_CHANGED', userId, {
      previousStatus: record.status,
      newStatus: status,
      note: note ?? null,
    }, 'INFO');
    return decryptRecord(updated);
  }

  async isVerified(userId) {
    const record = await prisma.kYCRecord.findUnique({ where: { userId } });
    return record?.status === KYC_STATUS.APPROVED;
  }
}

export { KYC_STATUS };
export default new KYCCollector();
