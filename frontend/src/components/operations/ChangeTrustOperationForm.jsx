import { useState } from 'react';
import { useTranslation } from 'react-i18next';

// (2^63 - 1) stroops, the largest trustline limit the protocol accepts.
export const MAX_TRUST_LIMIT = '922337203685.4775807';

const AMPLITUDE = 7; // decimal places allowed by the protocol

/**
 * Check a trustline limit string. A limit of `0` removes the trustline, so it
 * is only valid when the caller has confirmed the removal separately.
 *
 * @param {string} raw - The raw input value (trimmed here).
 * @returns {'ok'|'empty'|'invalid'|'tooManyDecimals'|'aboveMax'}
 */
export function checkTrustLimit(raw) {
  const value = raw.trim();
  if (value === '') return 'empty';
  if (!/^\d+(\.\d+)?$/.test(value)) return 'invalid';

  const [, fraction = ''] = value.split('.');
  if (fraction.length > AMPLITUDE) return 'tooManyDecimals';
  // String comparison avoids the precision loss of parseFloat near the maximum.
  if (compareDecimalStrings(value, MAX_TRUST_LIMIT) > 0) return 'aboveMax';
  return 'ok';
}

// Compare two non-negative decimal strings with no exponent notation.
function compareDecimalStrings(a, b) {
  const [aInt, aFrac = ''] = a.split('.');
  const [bInt, bFrac = ''] = b.split('.');
  const intA = aInt.replace(/^0+/, '');
  const intB = bInt.replace(/^0+/, '');
  if (intA.length !== intB.length) return intA.length - intB.length;
  if (intA !== intB) return intA < intB ? -1 : 1;
  const fracA = aFrac.padEnd(Math.max(aFrac.length, bFrac.length), '0');
  const fracB = bFrac.padEnd(Math.max(aFrac.length, bFrac.length), '0');
  if (fracA === fracB) return 0;
  return fracA < fracB ? -1 : 1;
}

export function ChangeTrustOperationForm({ onAdd, publicKey }) {
  const { t } = useTranslation();
  const [assetCode, setAssetCode] = useState('');
  const [issuer, setIssuer] = useState('');
  const [limit, setLimit] = useState(MAX_TRUST_LIMIT);
  const [error, setError] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);

  const isZeroLimit = limit.trim() !== '' && parseFloat(limit) === 0;

  const handleSubmit = (e) => {
    e.preventDefault();
    setError('');

    if (!assetCode || assetCode.length === 0 || assetCode.length > 12) {
      setError(t('changeTrustForm.assetCodeRequired'));
      return;
    }

    if (!issuer) {
      setError(t('changeTrustForm.issuerRequired'));
      return;
    }

    const check = checkTrustLimit(limit);
    if (check === 'invalid') {
      setError(t('changeTrustForm.invalidLimit'));
      return;
    }
    if (check === 'tooManyDecimals') {
      setError(t('changeTrustForm.tooManyDecimals'));
      return;
    }
    if (check === 'aboveMax') {
      setError(t('changeTrustForm.limitAboveMax'));
      return;
    }

    // A zero limit deletes the trustline. Require an explicit confirmation.
    if (isZeroLimit && !confirmRemove) {
      setConfirmRemove(true);
      return;
    }

    onAdd({
      asset: {
        code: assetCode,
        issuer,
      },
      // An empty field means "maximum", never "remove".
      limit: check === 'empty' ? MAX_TRUST_LIMIT : limit.trim(),
    });

    setAssetCode('');
    setIssuer('');
    setLimit(MAX_TRUST_LIMIT);
    setConfirmRemove(false);
  };

  return (
    <form onSubmit={handleSubmit}>
      {error && (
        <p role="alert" style={{ color: '#ef4444', fontSize: '0.85rem', marginBottom: 8 }}>
          {error}
        </p>
      )}

      <div style={{ marginBottom: 8 }}>
        <label htmlFor="trust-asset-code" style={{ display: 'block', marginBottom: 4, fontSize: '0.85rem' }}>
          {t('changeTrustForm.assetCodeLabel')}
        </label>
        <input
          id="trust-asset-code"
          type="text"
          value={assetCode}
          onChange={(e) => setAssetCode(e.target.value.toUpperCase())}
          placeholder="USDC"
          maxLength="12"
          style={{ width: '100%' }}
        />
      </div>

      <div style={{ marginBottom: 8 }}>
        <label htmlFor="trust-issuer" style={{ display: 'block', marginBottom: 4, fontSize: '0.85rem' }}>
          {t('changeTrustForm.issuerLabel')}
        </label>
        <input
          id="trust-issuer"
          type="text"
          value={issuer}
          onChange={(e) => setIssuer(e.target.value)}
          placeholder="G..."
          style={{ width: '100%' }}
        />
      </div>

      <div style={{ marginBottom: 8 }}>
        <label htmlFor="trust-limit" style={{ display: 'block', marginBottom: 4, fontSize: '0.85rem' }}>
          {t('changeTrustForm.limitLabel')}
        </label>
        <input
          id="trust-limit"
          type="number"
          value={limit}
          onChange={(e) => {
            setLimit(e.target.value);
            setConfirmRemove(false);
          }}
          placeholder="922337203685.4775807"
          step="0.0000001"
          min="0"
          style={{ width: '100%' }}
        />
        <p style={{ margin: '4px 0 0', fontSize: '0.75rem', color: '#64748b' }}>
          {t('changeTrustForm.limitHint')}
        </p>
      </div>

      {confirmRemove && isZeroLimit && (
        <p role="alert" style={{ color: '#b45309', background: '#fffbeb', border: '1px solid #fcd34d', borderRadius: 4, padding: '6px 8px', fontSize: '0.85rem' }}>
          {t('changeTrustForm.confirmRemove', { code: assetCode })}
        </p>
      )}

      <button type="submit" style={{ width: '100%', marginTop: 8 }}>
        {confirmRemove && isZeroLimit
          ? t('changeTrustForm.confirmRemoveAction')
          : t('changeTrustForm.submit')}
      </button>
    </form>
  );
}
