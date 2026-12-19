/**
 * Base64url and WebAuthn Level 3 passkey helpers for biometric account recovery.
 */

export function isWebAuthnSupported() {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.credentials?.create === 'function' &&
    typeof navigator.credentials?.get === 'function'
  );
}

export function base64UrlToUint8Array(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function arrayBufferToBase64Url(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Derive an AES-GCM 256-bit key from a WebAuthn assertion signature/credential
 * material using Web Crypto PBKDF2/HKDF, or fallback to SHA-256 when subtle is
 * available, to encrypt/decrypt wallet recovery shares client-side.
 */
async function deriveRecoveryKey(materialBytes, saltBytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API is not available in this browser');
  }
  const keyMaterial = await subtle.importKey(
    'raw',
    materialBytes,
    { name: 'HKDF' },
    false,
    ['deriveKey'],
  );
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltBytes,
      info: new TextEncoder().encode('FuTuRe-WebAuthn-Recovery-Share-v1'),
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptRecoveryShare(sharePlaintext, keyMaterial) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API is not available in this browser');
  }
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const materialBytes =
    typeof keyMaterial === 'string'
      ? new TextEncoder().encode(keyMaterial)
      : new Uint8Array(keyMaterial);
  const aesKey = await deriveRecoveryKey(materialBytes, salt);
  const ciphertext = await subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    new TextEncoder().encode(sharePlaintext),
  );
  return {
    salt: arrayBufferToBase64Url(salt.buffer),
    iv: arrayBufferToBase64Url(iv.buffer),
    ciphertext: arrayBufferToBase64Url(ciphertext),
  };
}

export async function decryptRecoveryShare(encryptedPayload, keyMaterial) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API is not available in this browser');
  }
  const { salt, iv, ciphertext } = encryptedPayload || {};
  if (!salt || !iv || !ciphertext) {
    throw new Error('Invalid encrypted recovery share payload');
  }
  const materialBytes =
    typeof keyMaterial === 'string'
      ? new TextEncoder().encode(keyMaterial)
      : new Uint8Array(keyMaterial);
  const aesKey = await deriveRecoveryKey(materialBytes, base64UrlToUint8Array(salt));
  const plaintextBuffer = await subtle.decrypt(
    { name: 'AES-GCM', iv: base64UrlToUint8Array(iv) },
    aesKey,
    base64UrlToUint8Array(ciphertext),
  );
  return new TextDecoder().decode(plaintextBuffer);
}
