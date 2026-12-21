import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { PasskeyRecovery } from './PasskeyRecovery.jsx';
import apiClient from '../../api/client.js';

vi.mock('../../api/client.js', () => ({
  default: {
    post: vi.fn(),
    get: vi.fn(),
  },
}));

describe('PasskeyRecovery (WebAuthn Level 3)', () => {
  const originalPublicKeyCredential = window.PublicKeyCredential;
  const originalCredentials = navigator.credentials;

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    window.PublicKeyCredential = function PublicKeyCredential() {};
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        create: vi.fn(),
        get: vi.fn(),
      },
    });
  });

  afterEach(() => {
    cleanup();
    window.PublicKeyCredential = originalPublicKeyCredential;
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: originalCredentials,
    });
  });

  it('registers a WebAuthn passkey and encrypts the recovery share', async () => {
    const rawId = new Uint8Array([1, 2, 3, 4]).buffer;
    const pubKey = new Uint8Array([5, 6, 7, 8]).buffer;

    apiClient.post
      .mockResolvedValueOnce({
        data: {
          challenge: 'AQIDBA',
          challengeId: 'chal-reg-1',
          rp: { name: 'FuTuRe', id: 'localhost' },
          user: { id: 'dXNlci0x', name: 'alice', displayName: 'Alice' },
        },
      })
      .mockResolvedValueOnce({
        data: { verified: true, credentialId: 'cred-1' },
      });

    navigator.credentials.create.mockResolvedValueOnce({
      id: 'cred-1',
      rawId,
      type: 'public-key',
      response: {
        getPublicKey: () => pubKey,
        clientDataJSON: new Uint8Array([9, 10]).buffer,
        attestationObject: new Uint8Array([11, 12]).buffer,
      },
    });

    const onPasskeyRegistered = vi.fn();
    render(
      <PasskeyRecovery
        userId="user-1"
        publicKey="GABC123"
        recoveryShare="abandon ability able about above absent"
        onPasskeyRegistered={onPasskeyRegistered}
      />,
    );

    fireEvent.change(screen.getByLabelText('Passkey device name'), {
      target: { value: 'MacBook Touch ID' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Register Passkey/i }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(
        'Passkey "MacBook Touch ID" registered for account recovery.',
      );
    });

    expect(navigator.credentials.create).toHaveBeenCalledTimes(1);
    expect(onPasskeyRegistered).toHaveBeenCalledWith(
      expect.objectContaining({
        credentialId: 'cred-1',
        deviceName: 'MacBook Touch ID',
        encryptedShare: expect.objectContaining({
          salt: expect.any(String),
          iv: expect.any(String),
          ciphertext: expect.any(String),
        }),
      }),
    );
  });

  it('unlocks encrypted recovery share after verified passkey assertion', async () => {
    const { encryptRecoveryShare } = await import('./webauthnUtils.js');
    const encryptedShare = await encryptRecoveryShare('secret-wallet-share-123', 'cred-unlock-1');
    localStorage.setItem(
      'future_passkey_recovery_shares',
      JSON.stringify({
        'cred-unlock-1': {
          credentialId: 'cred-unlock-1',
          deviceName: 'iPhone Face ID',
          encryptedShare,
        },
      }),
    );

    apiClient.get.mockResolvedValueOnce({
      data: {
        challenge: 'AQIDBA',
        challengeId: 'chal-auth-1',
        rpId: 'localhost',
        allowCredentials: [{ id: 'Y3JlZC11bmxvY2stMQ', type: 'public-key' }],
      },
    });
    apiClient.post.mockResolvedValueOnce({
      data: { verified: true },
    });

    navigator.credentials.get.mockResolvedValueOnce({
      id: 'cred-unlock-1',
      rawId: new Uint8Array([1, 2, 3]).buffer,
      type: 'public-key',
      response: {
        clientDataJSON: new Uint8Array([4, 5]).buffer,
        authenticatorData: new Uint8Array([6, 7]).buffer,
        signature: new Uint8Array([8, 9]).buffer,
        userHandle: null,
      },
    });

    const onShareUnlocked = vi.fn();
    render(
      <PasskeyRecovery
        userId="user-1"
        publicKey="GABC123"
        onShareUnlocked={onShareUnlocked}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Unlock Recovery Share with Passkey/i }));

    await waitFor(() => {
      expect(screen.getByLabelText('Unlocked recovery share')).toHaveTextContent(
        'secret-wallet-share-123',
      );
    });
    expect(onShareUnlocked).toHaveBeenCalledWith('secret-wallet-share-123');
  });

  it('shows unsupported alert when WebAuthn is unavailable', () => {
    delete window.PublicKeyCredential;
    render(<PasskeyRecovery userId="user-1" publicKey="GABC123" />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'WebAuthn passkeys are not supported in this browser.',
    );
  });
});
