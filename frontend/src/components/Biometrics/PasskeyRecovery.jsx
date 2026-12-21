import { useState } from 'react';
import apiClient from '../../api/client.js';
import {
  isWebAuthnSupported,
  base64UrlToUint8Array,
  arrayBufferToBase64Url,
  encryptRecoveryShare,
  decryptRecoveryShare,
} from './webauthnUtils.js';

const RECOVERY_SHARE_STORAGE_KEY = 'future_passkey_recovery_shares';

function loadStoredShares() {
  try {
    const raw = localStorage.getItem(RECOVERY_SHARE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveStoredShare(credentialId, record) {
  const shares = loadStoredShares();
  shares[credentialId] = record;
  localStorage.setItem(RECOVERY_SHARE_STORAGE_KEY, JSON.stringify(shares));
}

/**
 * WebAuthn Level 3 Passkey registration and recovery share unlocking component.
 * Allows users to register Touch ID / Face ID / Windows Hello as an
 * encryption/recovery authenticator and unlock encrypted wallet recovery shares
 * with verified passkey assertions.
 */
export function PasskeyRecovery({
  userId,
  publicKey,
  recoveryShare,
  onPasskeyRegistered,
  onShareUnlocked,
}) {
  const supported = isWebAuthnSupported();
  const [deviceName, setDeviceName] = useState('');
  const [status, setStatus] = useState('idle'); // idle | registering | authenticating | error | success
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [unlockedShare, setUnlockedShare] = useState('');
  const [registeredPasskeys, setRegisteredPasskeys] = useState(() =>
    Object.values(loadStoredShares()),
  );

  const handleRegisterPasskey = async (e) => {
    e?.preventDefault?.();
    if (!supported) {
      setStatus('error');
      setError('WebAuthn passkeys are not supported in this browser.');
      return;
    }

    setStatus('registering');
    setError('');
    setMessage('');

    try {
      const label = deviceName.trim() || 'Primary Passkey';

      // Phase 1: request WebAuthn Level 3 registration options from backend
      const { data: options } = await apiClient.post('/api/mobile/auth/webauthn/register', {
        userId,
        deviceName: label,
      });

      if (!options?.challenge || !options?.user?.id) {
        throw new Error('Server did not return valid WebAuthn registration options');
      }

      const createOptions = {
        challenge: base64UrlToUint8Array(options.challenge),
        rp: options.rp || { name: 'FuTuRe', id: window.location.hostname },
        user: {
          id: base64UrlToUint8Array(options.user.id),
          name: options.user.name || userId || 'wallet-user',
          displayName: options.user.displayName || label,
        },
        pubKeyCredParams: options.pubKeyCredParams || [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: options.authenticatorSelection || {
          authenticatorAttachment: 'platform',
          residentKey: 'required',
          requireResidentKey: true,
          userVerification: 'required',
        },
        timeout: typeof options.timeout === 'number' ? options.timeout : 60000,
        attestation: options.attestation || 'none',
        extensions: options.extensions || { credProps: true },
      };

      const credential = await navigator.credentials.create({ publicKey: createOptions });
      if (!credential) {
        throw new Error('Passkey registration was cancelled.');
      }

      const rawPublicKey = credential.response?.getPublicKey?.();
      const encodedPublicKey = rawPublicKey
        ? arrayBufferToBase64Url(rawPublicKey)
        : arrayBufferToBase64Url(credential.rawId);

      // Phase 2: verify and store passkey credential on the backend
      const { data: stored } = await apiClient.post('/api/mobile/auth/webauthn/register', {
        userId,
        challengeId: options.challengeId,
        deviceName: label,
        credential: {
          id: credential.id,
          rawId: arrayBufferToBase64Url(credential.rawId),
          type: credential.type,
          publicKey: encodedPublicKey,
          clientDataJSON: credential.response?.clientDataJSON
            ? arrayBufferToBase64Url(credential.response.clientDataJSON)
            : undefined,
          attestationObject: credential.response?.attestationObject
            ? arrayBufferToBase64Url(credential.response.attestationObject)
            : undefined,
        },
      });

      let encryptedShare = null;
      if (recoveryShare) {
        encryptedShare = await encryptRecoveryShare(recoveryShare, credential.id);
      }

      const passkeyRecord = {
        credentialId: credential.id,
        deviceName: label,
        createdAt: new Date().toISOString(),
        encryptedShare,
        serverVerified: stored?.verified ?? true,
      };

      saveStoredShare(credential.id, passkeyRecord);
      setRegisteredPasskeys(Object.values(loadStoredShares()));
      setDeviceName('');
      setStatus('success');
      setMessage(`Passkey "${label}" registered for account recovery.`);
      onPasskeyRegistered?.(passkeyRecord);
    } catch (err) {
      setStatus('error');
      setError(
        err.response?.data?.error || err.message || 'Failed to register recovery passkey.',
      );
    }
  };

  const handleUnlockRecoveryShare = async () => {
    if (!supported) {
      setStatus('error');
      setError('WebAuthn passkeys are not supported in this browser.');
      return;
    }

    setStatus('authenticating');
    setError('');
    setMessage('');

    try {
      const { data: options } = await apiClient.get('/api/auth/webauthn/challenge', {
        params: { publicKey },
      });

      if (!options?.challenge || !options?.challengeId) {
        throw new Error('Server did not return a valid WebAuthn challenge');
      }

      const publicKeyOptions = {
        challenge: base64UrlToUint8Array(options.challenge),
        timeout: typeof options.timeout === 'number' ? options.timeout : 60000,
        userVerification: options.userVerification || 'required',
      };
      if (options.rpId) publicKeyOptions.rpId = options.rpId;
      if (Array.isArray(options.allowCredentials) && options.allowCredentials.length > 0) {
        publicKeyOptions.allowCredentials = options.allowCredentials.map((cred) => ({
          ...cred,
          id: typeof cred.id === 'string' ? base64UrlToUint8Array(cred.id) : cred.id,
        }));
      }

      const assertion = await navigator.credentials.get({ publicKey: publicKeyOptions });
      if (!assertion) {
        throw new Error('Passkey authentication was cancelled.');
      }

      const response = assertion.response;
      const { data: verifiedResult } = await apiClient.post('/api/auth/webauthn/verify', {
        challengeId: options.challengeId,
        publicKey,
        assertion: {
          id: assertion.id,
          rawId: arrayBufferToBase64Url(assertion.rawId),
          type: assertion.type,
          clientDataJSON: arrayBufferToBase64Url(response.clientDataJSON),
          authenticatorData: arrayBufferToBase64Url(response.authenticatorData),
          signature: arrayBufferToBase64Url(response.signature),
          userHandle: response.userHandle
            ? arrayBufferToBase64Url(response.userHandle)
            : null,
        },
      });

      if (!verifiedResult?.verified) {
        throw new Error(verifiedResult?.error || 'Passkey assertion could not be verified.');
      }

      const shares = loadStoredShares();
      const matched = shares[assertion.id];
      let share = null;
      if (matched?.encryptedShare) {
        share = await decryptRecoveryShare(matched.encryptedShare, assertion.id);
        setUnlockedShare(share);
      }

      setStatus('success');
      setMessage('Passkey verified. Wallet recovery share unlocked.');
      onShareUnlocked?.(share);
    } catch (err) {
      setStatus('error');
      setError(
        err.response?.data?.error || err.message || 'Passkey verification failed.',
      );
    }
  };

  return (
    <div className="passkey-recovery" aria-labelledby="passkey-recovery-heading">
      <h3 id="passkey-recovery-heading">Biometric Passkey Recovery</h3>
      <p style={{ color: '#6b7280', fontSize: '0.9rem' }}>
        Register Touch ID, Face ID, or Windows Hello as a passwordless WebAuthn Level 3
        recovery authenticator.
      </p>

      {!supported && (
        <p role="alert" style={{ color: '#ef4444' }}>
          WebAuthn passkeys are not supported in this browser.
        </p>
      )}

      {error && (
        <p role="alert" style={{ color: '#ef4444', marginBottom: 8 }}>
          {error}
        </p>
      )}

      {message && (
        <p role="status" style={{ color: '#22c55e', marginBottom: 8 }}>
          {message}
        </p>
      )}

      <form onSubmit={handleRegisterPasskey} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        <input
          type="text"
          placeholder="Passkey device name (e.g. MacBook Touch ID)"
          value={deviceName}
          onChange={(e) => setDeviceName(e.target.value)}
          aria-label="Passkey device name"
          disabled={!supported || status === 'registering'}
        />
        <button
          type="submit"
          disabled={!supported || status === 'registering'}
          aria-busy={status === 'registering'}
        >
          {status === 'registering' ? 'Registering…' : 'Register Passkey'}
        </button>
      </form>

      {registeredPasskeys.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          <strong>Registered Passkeys:</strong>
          <ul style={{ listStyle: 'none', padding: 0, margin: '6px 0' }}>
            {registeredPasskeys.map((pk) => (
              <li key={pk.credentialId} style={{ padding: '4px 0', fontSize: '0.9rem' }}>
                {pk.deviceName} {pk.encryptedShare ? '🔒 Encrypted share stored' : ''}
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={handleUnlockRecoveryShare}
            disabled={!supported || status === 'authenticating'}
            aria-busy={status === 'authenticating'}
          >
            {status === 'authenticating' ? 'Verifying Passkey…' : 'Unlock Recovery Share with Passkey'}
          </button>
        </div>
      )}

      {unlockedShare && (
        <div
          role="region"
          aria-label="Unlocked recovery share"
          style={{ background: '#ecfdf5', padding: 12, borderRadius: 6, border: '1px solid #10b981' }}
        >
          <strong>Unlocked Recovery Share:</strong>
          <p style={{ fontFamily: 'monospace', wordBreak: 'break-all', margin: '4px 0 0' }}>
            {unlockedShare}
          </p>
        </div>
      )}
    </div>
  );
}

export default PasskeyRecovery;
