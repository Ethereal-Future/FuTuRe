/**
 * Field encryption + blind index search tokens (ISSUE-066)
 * BLIND_INDEX_KEY must be distinct from FIELD_ENCRYPTION_KEY.
 *
 * Ciphertext is tagged with the key version that produced it: `v<version>:<iv>:<tag>:<data>`.
 * Key ring configuration:
 *   - DATABASE_ENCRYPTION_KEY_RING: JSON map of { "<version>": "<hex key>" }
 *   - DATABASE_ENCRYPTION_KEY_ID: version used for new encryptions (defaults to highest ring version)
 *   - FIELD_ENCRYPTION_KEY: legacy single key, exposed as version 1 when no ring is configured
 */
import crypto from 'crypto';

const LEGACY_VERSION = '1';
const VERSION_PREFIX = /^v(\d+):/;

const key = (name) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return Buffer.from(v, 'hex');
};

function assertSegregated() {
  if (process.env.BLIND_INDEX_KEY === process.env.FIELD_ENCRYPTION_KEY) {
    throw new Error('BLIND_INDEX_KEY must differ from FIELD_ENCRYPTION_KEY');
  }
}

/**
 * Returns the configured key ring as { [version]: Buffer } plus the active version.
 * Falls back to FIELD_ENCRYPTION_KEY as version 1 when no ring is configured.
 */
export function getKeyRing() {
  const raw = process.env.DATABASE_ENCRYPTION_KEY_RING;
  const keys = {};
  if (raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('DATABASE_ENCRYPTION_KEY_RING must be valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('DATABASE_ENCRYPTION_KEY_RING must be a JSON object of version -> hex key');
    }
    for (const [version, hex] of Object.entries(parsed)) {
      if (!/^\d+$/.test(version)) throw new Error(`Invalid key version in ring: ${version}`);
      if (typeof hex !== 'string' || !hex) throw new Error(`Missing key material for version ${version}`);
      keys[version] = Buffer.from(hex, 'hex');
    }
  }
  if (Object.keys(keys).length === 0) {
    keys[LEGACY_VERSION] = key('FIELD_ENCRYPTION_KEY');
  }
  const configured = process.env.DATABASE_ENCRYPTION_KEY_ID;
  const activeVersion = configured
    ? String(configured)
    : Object.keys(keys).sort((a, b) => Number(b) - Number(a))[0];
  if (!keys[activeVersion]) {
    throw new Error(`Active encryption key version ${activeVersion} is not present in the key ring`);
  }
  return { keys, activeVersion };
}

function resolveKeyRing(keyRing) {
  if (!keyRing) return getKeyRing();
  if (keyRing.keys && keyRing.activeVersion) return keyRing;
  // Allow a plain { version: Buffer|hex } map for convenience.
  const keys = {};
  for (const [version, material] of Object.entries(keyRing)) {
    keys[String(version)] = Buffer.isBuffer(material) ? material : Buffer.from(material, 'hex');
  }
  const activeVersion = Object.keys(keys).sort((a, b) => Number(b) - Number(a))[0];
  return { keys, activeVersion };
}

export function encrypt(plaintext, keyRing) {
  const { keys, activeVersion } = resolveKeyRing(keyRing);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keys[activeVersion], iv);
  const data = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const body = [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64')).join(':');
  return `v${activeVersion}:${body}`;
}

export function decrypt(payload, keyRing) {
  const { keys } = resolveKeyRing(keyRing);
  const str = String(payload);
  const match = str.match(VERSION_PREFIX);
  let version;
  let body;
  if (match) {
    version = match[1];
    body = str.slice(match[0].length);
  } else {
    // Legacy untagged ciphertext was produced with the original single key (version 1).
    version = LEGACY_VERSION;
    body = str;
  }
  const material = keys[version];
  if (!material) {
    throw new Error(`Unknown encryption key version: v${version}`);
  }
  const parts = body.split(':');
  if (parts.length !== 3) {
    throw new Error(`Malformed ciphertext for key version v${version}`);
  }
  const [iv, tag, data] = parts.map((s) => Buffer.from(s, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', material, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/**
 * Decrypts a value with the key version recorded in its tag and re-encrypts it
 * with the active key version. Returns the value unchanged if already current.
 */
export function reencryptValue(value, keyRing) {
  const ring = resolveKeyRing(keyRing);
  const str = String(value);
  const match = str.match(VERSION_PREFIX);
  const version = match ? match[1] : LEGACY_VERSION;
  if (version === ring.activeVersion) return str;
  const plaintext = decrypt(str, ring);
  return encrypt(plaintext, ring);
}

export const normalize = (v) => String(v).trim().toLowerCase().replace(/[\s\-().]/g, '');

/** Deterministic HMAC-SHA256 search token for equality lookups. */
export function generateBlindIndex(plaintext, salt = '') {
  assertSegregated();
  return crypto.createHmac('sha256', key('BLIND_INDEX_KEY')).update(salt + normalize(plaintext)).digest('hex');
}

/** Returns { [field]: ciphertext, [field + 'Hash']: blindIndex } for persistence. */
export function encryptSearchable(field, plaintext, salt = field, keyRing) {
  return { [field]: encrypt(plaintext, keyRing), [`${field}Hash`]: generateBlindIndex(plaintext, salt) };
}
