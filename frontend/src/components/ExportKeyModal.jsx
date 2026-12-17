import React, { useState, useEffect, useRef, useCallback } from 'react';
import PropTypes from 'prop-types';
import BiometricConfirmation from './BiometricConfirmation';
import { verifyPassword } from '../api/auth';
import { decryptSecretKey } from '../utils/crypto';
import './ExportKeyModal.css';

const AUTO_MASK_TIMEOUT_MS = 30000;

const ExportKeyModal = ({
  isOpen,
  onClose,
  encryptedSecretKey,
  publicKey,
  accountId,
  biometricAvailable = false,
}) => {
  const [password, setPassword] = useState('');
  const [isVerifying, setIsVerifying] = useState(false);
  const [isRevealed, setIsRevealed] = useState(false);
  const [secretKey, setSecretKey] = useState(null);
  const [error, setError] = useState(null);
  const [showBiometric, setShowBiometric] = useState(false);
  const [copied, setCopied] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState(
    AUTO_MASK_TIMEOUT_MS / 1000
  );

  const maskTimerRef = useRef(null);
  const countdownTimerRef = useRef(null);
  const passwordInputRef = useRef(null);

  const clearTimers = useCallback(() => {
    if (maskTimerRef.current) {
      clearTimeout(maskTimerRef.current);
      maskTimerRef.current = null;
    }
    if (countdownTimerRef.current) {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
  }, []);

  const maskSecret = useCallback(() => {
    clearTimers();
    setSecretKey(null);
    setIsRevealed(false);
    setCopied(false);
    setRemainingSeconds(AUTO_MASK_TIMEOUT_MS / 1000);
  }, [clearTimers]);

  const startAutoMaskTimer = useCallback(() => {
    clearTimers();
    setRemainingSeconds(AUTO_MASK_TIMEOUT_MS / 1000);

    maskTimerRef.current = setTimeout(() => {
      maskSecret();
    }, AUTO_MASK_TIMEOUT_MS);

    countdownTimerRef.current = setInterval(() => {
      setRemainingSeconds((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
  }, [clearTimers, maskSecret]);

  const resetInactivityTimer = useCallback(() => {
    if (!isRevealed) return;
    startAutoMaskTimer();
  }, [isRevealed, startAutoMaskTimer]);

  const resetModalState = useCallback(() => {
    clearTimers();
    setPassword('');
    setIsVerifying(false);
    setIsRevealed(false);
    setSecretKey(null);
    setError(null);
    setShowBiometric(false);
    setCopied(false);
    setRemainingSeconds(AUTO_MASK_TIMEOUT_MS / 1000);
  }, [clearTimers]);

  useEffect(() => {
    if (!isOpen) {
      resetModalState();
    }
  }, [isOpen, resetModalState]);

  useEffect(() => {
    if (isOpen && !isRevealed && passwordInputRef.current) {
      passwordInputRef.current.focus();
    }
  }, [isOpen, isRevealed]);

  useEffect(() => {
    if (!isRevealed) return undefined;

    const events = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll'];
    events.forEach((eventName) =>
      window.addEventListener(eventName, resetInactivityTimer, {
        passive: true,
      })
    );

    return () => {
      events.forEach((eventName) =>
        window.removeEventListener(eventName, resetInactivityTimer)
      );
    };
  }, [isRevealed, resetInactivityTimer]);

  useEffect(() => {
    return () => {
      clearTimers();
    };
  }, [clearTimers]);

  const revealSecretKey = useCallback(async () => {
    if (!encryptedSecretKey) {
      setError('No encrypted secret key is available for this account.');
      return;
    }

    try {
      const decrypted = await decryptSecretKey(encryptedSecretKey);
      setSecretKey(decrypted);
      setIsRevealed(true);
      setPassword('');
      setError(null);
      startAutoMaskTimer();
    } catch (decryptError) {
      setSecretKey(null);
      setIsRevealed(false);
      setError('Unable to decrypt the secret key. Please try again.');
    }
  }, [encryptedSecretKey, startAutoMaskTimer]);

  const handlePasswordSubmit = useCallback(
    async (event) => {
      event.preventDefault();
      if (isVerifying) return;

      if (!password) {
        setError('Please enter your account password.');
        return;
      }

      setIsVerifying(true);
      setError(null);

      try {
        const verified = await verifyPassword(accountId, password);
        if (!verified) {
          setError('Incorrect password. Please try again.');
          setPassword('');
          return;
        }
        await revealSecretKey();
      } catch (verifyError) {
        setError('Password verification failed. Please try again.');
        setPassword('');
      } finally {
        setIsVerifying(false);
      }
    },
    [accountId, isVerifying, password, revealSecretKey]
  );

  const handleBiometricSuccess = useCallback(async () => {
    setShowBiometric(false);
    setIsVerifying(true);
    setError(null);
    try {
      await revealSecretKey();
    } finally {
      setIsVerifying(false);
    }
  }, [revealSecretKey]);

  const handleBiometricCancel = useCallback(() => {
    setShowBiometric(false);
  }, []);

  const handleCopy = useCallback(async () => {
    if (!secretKey) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(secretKey);
      }
      setCopied(true);
      resetInactivityTimer();
      setTimeout(() => setCopied(false), 2000);
    } catch (copyError) {
      setError('Unable to copy the secret key to the clipboard.');
    }
  }, [secretKey, resetInactivityTimer]);

  const handleClose = useCallback(() => {
    resetModalState();
    if (onClose) onClose();
  }, [onClose, resetModalState]);

  const handleOverlayClick = useCallback(
    (event) => {
      if (event.target === event.currentTarget) {
        handleClose();
      }
    },
    [handleClose]
  );

  if (!isOpen) {
    return null;
  }

  return (
    <div
      className="export-key-modal__overlay"
      role="presentation"
      onClick={handleOverlayClick}
    >
      <div
        className="export-key-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-key-modal-title"
      >
        <div className="export-key-modal__header">
          <h2 id="export-key-modal-title">Export Secret Key</h2>
          <button
            type="button"
            className="export-key-modal__close"
            aria-label="Close"
            onClick={handleClose}
          >
            &times;
          </button>
        </div>

        <div className="export-key-modal__body">
          <p className="export-key-modal__warning">
            Your secret key grants full access to your account. Never share it
            with anyone. Anyone with this key can control your funds.
          </p>

          {publicKey && (
            <div className="export-key-modal__field">
              <span className="export-key-modal__label">Public Key</span>
              <code className="export-key-modal__value">{publicKey}</code>
            </div>
          )}

          {error && (
            <div className="export-key-modal__error" role="alert">
              {error}
            </div>
          )}

          {!isRevealed && !showBiometric && (
            <form
              className="export-key-modal__form"
              onSubmit={handlePasswordSubmit}
            >
              <label
                className="export-key-modal__label"
                htmlFor="export-key-modal-password"
              >
                Confirm your password to reveal the secret key
              </label>
              <input
                id="export-key-modal-password"
                ref={passwordInputRef}
                type="password"
                className="export-key-modal__input"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                disabled={isVerifying}
                placeholder="Account password"
              />

              <div className="export-key-modal__actions">
                <button
                  type="submit"
                  className="export-key-modal__button export-key-modal__button--primary"
                  disabled={isVerifying || !password}
                >
                  {isVerifying ? 'Verifying...' : 'Reveal Secret Key'}
                </button>

                {biometricAvailable && (
                  <button
                    type="button"
                    className="export-key-modal__button"
                    disabled={isVerifying}
                    onClick={() => setShowBiometric(true)}
                  >
                    Use Biometrics
                  </button>
                )}

                <button
                  type="button"
                  className="export-key-modal__button"
                  onClick={handleClose}
                  disabled={isVerifying}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          {showBiometric && (
            <BiometricConfirmation
              onSuccess={handleBiometricSuccess}
              onCancel={handleBiometricCancel}
            />
          )}

          {isRevealed && secretKey && (
            <div className="export-key-modal__revealed">
              <div className="export-key-modal__field">
                <span className="export-key-modal__label">Secret Key</span>
                <code className="export-key-modal__value export-key-modal__value--secret">
                  {secretKey}
                </code>
              </div>

              <p className="export-key-modal__timer" role="status">
                Secret key will be hidden in {remainingSeconds} second
                {remainingSeconds === 1 ? '' : 's'} of inactivity.
              </p>

              <div className="export-key-modal__actions">
                <button
                  type="button"
                  className="export-key-modal__button export-key-modal__button--primary"
                  onClick={handleCopy}
                >
                  {copied ? 'Copied!' : 'Copy Secret Key'}
                </button>
                <button
                  type="button"
                  className="export-key-modal__button"
                  onClick={maskSecret}
                >
                  Hide Secret Key
                </button>
                <button
                  type="button"
                  className="export-key-modal__button"
                  onClick={handleClose}
                >
                  Close
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

ExportKeyModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  encryptedSecretKey: PropTypes.string,
  publicKey: PropTypes.string,
  accountId: PropTypes.string,
  biometricAvailable: PropTypes.bool,
};

export default ExportKeyModal;