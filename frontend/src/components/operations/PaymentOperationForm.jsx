import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StrKey } from '@stellar/stellar-base';
import { isValidStellarAddress } from '../../utils/validateStellarAddress';

// Same rules as the rest of the app: G... or M... with a valid checksum.
const isValidDestination = (value) => isValidStellarAddress(value);
// Issuers are always plain accounts: a muxed address can't issue an asset.
const isValidIssuer = (value) => StrKey.isValidEd25519PublicKey(value);

export function PaymentOperationForm({ onAdd, publicKey }) {
  const { t } = useTranslation();
  const [destination, setDestination] = useState('');
  const [amount, setAmount] = useState('');
  const [asset, setAsset] = useState('XLM');
  const [issuer, setIssuer] = useState('');
  const [memo, setMemo] = useState('');
  const [error, setError] = useState('');
  const [destinationError, setDestinationError] = useState('');
  const [issuerError, setIssuerError] = useState('');

  const destinationInvalid = destinationError !== '';
  const issuerInvalid = issuerError !== '';
  const needsIssuer = asset !== 'XLM';

  const checkDestination = (value) => {
    const trimmed = value.trim();
    const message = trimmed && !isValidDestination(trimmed) ? t('paymentOperationForm.invalidDestination') : '';
    setDestinationError(message);
    return message === '';
  };

  const checkIssuer = (value) => {
    const trimmed = value.trim();
    const message = trimmed && !isValidIssuer(trimmed) ? t('paymentOperationForm.invalidIssuer') : '';
    setIssuerError(message);
    return message === '';
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    setError('');

    if (!destination) {
      setError(t('paymentOperationForm.destinationRequired'));
      return;
    }

    if (!checkDestination(destination)) {
      setError(t('paymentOperationForm.invalidDestination'));
      return;
    }

    if (!amount || isNaN(amount) || parseFloat(amount) <= 0) {
      setError(t('paymentOperationForm.amountRequired'));
      return;
    }

    if (needsIssuer && !issuer) {
      setError(t('paymentOperationForm.issuerRequired'));
      return;
    }

    if (needsIssuer && !checkIssuer(issuer)) {
      setError(t('paymentOperationForm.invalidIssuer'));
      return;
    }

    if (destination.trim() === publicKey) {
      setError(t('paymentOperationForm.selfSendError'));
      return;
    }

    onAdd({
      destination: destination.trim(),
      amount: parseFloat(amount).toString(),
      asset: asset === 'XLM' ? { code: 'XLM' } : { code: asset, issuer: issuer.trim() },
      memo: memo || undefined,
    });

    setDestination('');
    setAmount('');
    setAsset('XLM');
    setIssuer('');
    setMemo('');
    setDestinationError('');
    setIssuerError('');
  };

  const submitDisabled = destinationInvalid || (needsIssuer && issuerInvalid);

  return (
    <form onSubmit={handleSubmit}>
      {error && (
        <p role="alert" style={{ color: '#ef4444', fontSize: '0.85rem', marginBottom: 8 }}>
          {error}
        </p>
      )}
      <div style={{ marginBottom: 8 }}>
        <label htmlFor="payment-destination" style={{ display: 'block', marginBottom: 4, fontSize: '0.85rem' }}>
          {t('paymentOperationForm.destinationLabel')}
        </label>
        <input
          id="payment-destination"
          type="text"
          value={destination}
          onChange={(e) => {
            setDestination(e.target.value);
            // Re-check on change only once the field has shown an error, so the
            // user isn't interrupted mid-typing.
            if (destinationError) checkDestination(e.target.value);
          }}
          onBlur={(e) => checkDestination(e.target.value)}
          aria-invalid={destinationInvalid}
          aria-describedby={destinationInvalid ? 'payment-destination-error' : undefined}
          placeholder="G..."
          style={{ width: '100%' }}
        />
        {destinationInvalid && (
          <p id="payment-destination-error" role="alert" style={{ color: '#ef4444', fontSize: '0.85rem', margin: '4px 0 0' }}>
            {destinationError}
          </p>
        )}
      </div>

      <div style={{ marginBottom: 8 }}>
        <label htmlFor="payment-amount" style={{ display: 'block', marginBottom: 4, fontSize: '0.85rem' }}>
          {t('paymentOperationForm.amountLabel')}
        </label>
        <input
          id="payment-amount"
          type="number"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder="0.0"
          step="0.0000001"
          min="0"
          style={{ width: '100%' }}
        />
      </div>

      <div style={{ marginBottom: 8, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <div>
          <label htmlFor="payment-asset" style={{ display: 'block', marginBottom: 4, fontSize: '0.85rem' }}>
            {t('paymentOperationForm.assetLabel')}
          </label>
          <select
            id="payment-asset"
            value={asset}
            onChange={(e) => setAsset(e.target.value)}
            style={{ width: '100%' }}
          >
            <option value="XLM">XLM</option>
            <option value="USDC">USDC</option>
            <option value="EURC">EURC</option>
            <option value="other">{t('paymentOperationForm.other')}</option>
          </select>
        </div>

        {needsIssuer && (
          <div>
            <label htmlFor="payment-issuer" style={{ display: 'block', marginBottom: 4, fontSize: '0.85rem' }}>
              {t('paymentOperationForm.issuerLabel')}
            </label>
            <input
              id="payment-issuer"
              type="text"
              value={issuer}
              onChange={(e) => {
                setIssuer(e.target.value);
                if (issuerError) checkIssuer(e.target.value);
              }}
              onBlur={(e) => checkIssuer(e.target.value)}
              aria-invalid={issuerInvalid}
              aria-describedby={issuerInvalid ? 'payment-issuer-error' : undefined}
              placeholder="G..."
              style={{ width: '100%' }}
            />
            {issuerInvalid && (
              <p id="payment-issuer-error" role="alert" style={{ color: '#ef4444', fontSize: '0.85rem', margin: '4px 0 0' }}>
                {issuerError}
              </p>
            )}
          </div>
        )}
      </div>

      <div style={{ marginBottom: 8 }}>
        <label htmlFor="payment-memo" style={{ display: 'block', marginBottom: 4, fontSize: '0.85rem' }}>
          {t('paymentOperationForm.memoLabel')}
        </label>
        <input
          id="payment-memo"
          type="text"
          value={memo}
          onChange={(e) => setMemo(e.target.value)}
          placeholder={t('paymentOperationForm.memoPlaceholder')}
          style={{ width: '100%' }}
        />
      </div>

      <button type="submit" disabled={submitDisabled} style={{ width: '100%', marginTop: 8 }}>
        {t('paymentOperationForm.submit')}
      </button>
    </form>
  );
}
