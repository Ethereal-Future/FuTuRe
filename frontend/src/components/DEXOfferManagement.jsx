import { useState, useEffect } from 'react';
import apiClient from '../api/client.js';
import { AmountInput } from './AmountInput.jsx';
import { StatusMessage } from './StatusMessage.jsx';
import { DEXDepthChart } from './DEXDepthChart.jsx';
import { formatAssetAmount } from '../utils/formatAmount';
import { getFriendlyError } from '../utils/errorMessages';
import { signTransaction } from '../wallet/signing.js';

// Error thrown when the user dismisses the wallet signing prompt.
export class SigningRejectedError extends Error {
  constructor(message = 'Transaction signing was rejected in your wallet') {
    super(message);
    this.name = 'SigningRejectedError';
  }
}

/**
 * Build an unsigned DEX offer transaction via the backend, then have the
 * connected wallet (Freighter/Albedo/session signer) sign it. Returns the
 * signed XDR to be submitted to the backend for broadcasting.
 */
async function buildAndSignOfferTx(endpoint, payload) {
  const { data: built } = await apiClient.post(endpoint, {
    ...payload,
    buildOnly: true,
  });
  if (!built?.xdr) {
    throw new Error('Server did not return a transaction to sign');
  }
  const signedXdr = await signTransaction(built.xdr, {
    networkPassphrase: built.networkPassphrase,
    publicKey: built.sourceAccount || payload.sourceAccount,
  });
  if (!signedXdr) {
    throw new SigningRejectedError();
  }
  return signedXdr;
}

// Per-offer cancellation lifecycle. Offers are never removed from the table
// until Horizon confirms the cancel; failures roll back to an interactive row.
export const CANCEL_STATUS = {
  CANCELLING: 'cancelling',
  FAILED: 'failed',
};

/**
 * Component for creating, viewing, modifying, and canceling DEX offers
 */
export function DEXOfferManagement({ accountId, onSuccess }) {
  const [offers, setOffers] = useState([]);
  const [assets, setAssets] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [mode, setMode] = useState('view'); // 'view', 'create', 'modify', 'cancel'
  const [selectedOffer, setSelectedOffer] = useState(null);

  // Form state for creating/modifying offers
  const [sellingAsset, setSellingAsset] = useState('XLM');
  const [buyingAsset, setBuyingAsset] = useState('USD');
  const [sellingAmount, setSellingAmount] = useState('');
  const [price, setPrice] = useState('');
  const [offerId, setOfferId] = useState('0');
  const [submitting, setSubmitting] = useState(false);
  // { [offerId]: { status: CANCEL_STATUS.*, error?: string } }
  const [cancelState, setCancelState] = useState({});
  // Trading pair used by the real-time depth chart (selling/buying assets).
  const [depthPair, setDepthPair] = useState({ selling: 'XLM', buying: 'USD' });

  const fetchOffers = async ({ silent = false } = {}) => {
    if (!silent) {
      setLoading(true);
      setError('');
    }
    try {
      const { data } = await apiClient.get(`/api/stellar/offers/${accountId}`);
      const next = data.offers || [];
      setOffers(next);
      return next;
    } catch (err) {
      if (!silent) setError('Failed to fetch offers');
      return null;
    } finally {
      if (!silent) setLoading(false);
    }
  };

  const setOfferCancelState = (id, value) => {
    setCancelState((prev) => {
      const next = { ...prev };
      if (value) next[id] = value;
      else delete next[id];
      return next;
    });
  };

  const fetchAssets = async () => {
    try {
      const { data } = await apiClient.get('/api/stellar/trustline/assets');
      setAssets(data.assets || []);
    } catch (err) {
      setError('Failed to fetch assets');
    }
  };

  useEffect(() => {
    if (accountId) {
      fetchOffers();
      fetchAssets();
    }
  }, [accountId]);

  const calculateBuyAmount = (amount, priceVal) => {
    if (!amount || !priceVal) return '';
    return (parseFloat(amount) * parseFloat(priceVal)).toFixed(7);
  };

  const handleCreateOffer = async (e) => {
    e.preventDefault();
    if (!sellingAmount || !price) {
      setError('Please fill in all required fields');
      return;
    }

    setSubmitting(true);
    setError('');
    setSuccess('');

    try {
      const offerPayload = {
        sourceAccount: accountId,
        sellingAsset,
        buyingAsset,
        sellingAmount: parseFloat(sellingAmount),
        price: parseFloat(price),
      };
      const signedXdr = await buildAndSignOfferTx(
        '/api/stellar/offers/create',
        offerPayload
      );
      const { data } = await apiClient.post('/api/stellar/offers/create', {
        ...offerPayload,
        signedXdr,
      });

      setSuccess(
        `Offer created successfully! Offer ID: ${data.offerId}`
      );
      setSellingAmount('');
      setPrice('');
      setMode('view');
      await fetchOffers();
      if (onSuccess) onSuccess();
    } catch (err) {
      if (err instanceof SigningRejectedError) {
        setError(err.message);
      } else {
        setError(getFriendlyError(err) || 'Failed to create offer');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleModifyOffer = async (e) => {
    e.preventDefault();
    if (!sellingAmount || !price || !offerId) {
      setError('Please fill in all required fields');
      return;
    }

    setSubmitting(true);
    setError('');
    setSuccess('');

    try {
      const offerPayload = {
        sourceAccount: accountId,
        offerId,
        sellingAsset,
        buyingAsset,
        sellingAmount: parseFloat(sellingAmount),
        price: parseFloat(price),
      };
      const signedXdr = await buildAndSignOfferTx(
        '/api/stellar/offers/modify',
        offerPayload
      );
      await apiClient.post('/api/stellar/offers/modify', {
        ...offerPayload,
        signedXdr,
      });

      setSuccess('Offer modified successfully!');
      setSellingAmount('');
      setPrice('');
      setOfferId('0');
      setMode('view');
      await fetchOffers();
      if (onSuccess) onSuccess();
    } catch (err) {
      if (err instanceof SigningRejectedError) {
        setError(err.message);
      } else {
        setError(getFriendlyError(err) || 'Failed to modify offer');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelOffer = async (offer) => {
    if (cancelState[offer.id]?.status === CANCEL_STATUS.CANCELLING) return;
    if (!window.confirm(`Cancel offer ${offer.id}?`)) return;

    setError('');
    setSuccess('');
    // Keep the row visible with a pending badge until the ledger confirms.
    setOfferCancelState(offer.id, { status: CANCEL_STATUS.CANCELLING });

    try {
      const cancelPayload = {
        sourceAccount: accountId,
        offerId: String(offer.id),
      };
      const signedXdr = await buildAndSignOfferTx(
        '/api/stellar/offers/cancel',
        cancelPayload
      );
      const { data } = await apiClient.post('/api/stellar/offers/cancel', {
        ...cancelPayload,
        signedXdr,
      });
      if (!data?.success || !data?.hash) {
        throw new Error('Cancellation was not confirmed by the network');
      }

      setOffers((prev) => prev.filter((o) => o.id !== offer.id));
      setOfferCancelState(offer.id, null);
      setSuccess(`Offer ${offer.id} canceled (ledger ${data.ledger ?? '—'}).`);
      fetchOffers({ silent: true });
      if (onSuccess) onSuccess();
    } catch (err) {
      if (err instanceof SigningRejectedError) {
        // Nothing was submitted; the offer is untouched, so just clear the
        // pending badge and surface the rejection.
        setOfferCancelState(offer.id, null);
        setError(err.message);
        return;
      }
      const message = getFriendlyError(err) || 'Failed to cancel offer';
      // Reconcile with Horizon: the tx may have landed despite a timeout, or the
      // offer may have been filled meanwhile. Only the orderbook is authoritative.
      const latest = await fetchOffers({ silent: true });
      const stillOpen = latest ? latest.some((o) => o.id === offer.id) : true;
      if (stillOpen) {
        setOfferCancelState(offer.id, { status: CANCEL_STATUS.FAILED, error: message });
        setError(`Offer ${offer.id} is still OPEN on the DEX — cancellation failed: ${message}`);
      } else {
        setOfferCancelState(offer.id, null);
        setSuccess(`Offer ${offer.id} is no longer open on the DEX (filled or already canceled).`);
      }
    }
  };

  const handleEditOffer = (offer) => {
    setSelectedOffer(offer);
    setMode('modify');
    setOfferId(offer.id.toString());
    setSellingAsset(offer.selling.asset_code || 'XLM');
    setBuyingAsset(offer.buying.asset_code || 'XLM');
    setSellingAmount(offer.amount);
    setPrice((parseFloat(offer.price_r.n) / parseFloat(offer.price_r.d)).toFixed(7));
  };

  const buyAmount = calculateBuyAmount(sellingAmount, price);

  if (loading) {
    return <div>Loading DEX offers...</div>;
  }

  return (
    <section className="section" aria-labelledby="offers-heading">
      <h2 id="offers-heading">DEX Offers Management</h2>

      {error && (
        <StatusMessage
          messages={[{ id: 'offers-error', type: 'error', message: error, icon: '⚠️' }]}
          onRemove={() => setError('')}
        />
      )}
      {success && (
        <StatusMessage
          messages={[{ id: 'offers-success', type: 'success', message: success, icon: '✅' }]}
          onRemove={() => setSuccess('')}
        />
      )}

      <div style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', gap: 10 }}>
          <button
            type="button"
            onClick={() => {
              setMode('view');
              setError('');
              setSuccess('');
            }}
            style={{
              padding: '8px 16px',
              backgroundColor: mode === 'view' ? '#3b82f6' : '#f3f4f6',
              color: mode === 'view' ? '#fff' : '#000',
              cursor: 'pointer',
              borderRadius: 4,
            }}
          >
            View Offers
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('create');
              setSellingAmount('');
              setPrice('');
              setSellingAsset('XLM');
              setBuyingAsset('USD');
              setError('');
              setSuccess('');
            }}
            style={{
              padding: '8px 16px',
              backgroundColor: mode === 'create' ? '#3b82f6' : '#f3f4f6',
              color: mode === 'create' ? '#fff' : '#000',
              cursor: 'pointer',
              borderRadius: 4,
            }}
          >
            Create Offer
          </button>
        </div>
      </div>

      {mode === 'view' ? (
        <>
          <div style={{ marginBottom: 16 }}>
            <label htmlFor="depth-pair-selling">Depth Chart Pair:</label>
            <select
              id="depth-pair-selling"
              aria-label="Depth chart selling asset"
              value={depthPair.selling}
              onChange={(e) =>
                setDepthPair((prev) => ({ ...prev, selling: e.target.value }))
              }
              style={{ marginLeft: 10, padding: 8 }}
            >
              {(assets.length ? assets : [{ code: 'XLM' }, { code: 'USD' }]).map((asset) => (
                <option key={`sell-${asset.code}`} value={asset.code}>
                  {asset.code}
                </option>
              ))}
            </select>
            <span style={{ margin: '0 8px' }}>/</span>
            <select
              id="depth-pair-buying"
              aria-label="Depth chart buying asset"
              value={depthPair.buying}
              onChange={(e) =>
                setDepthPair((prev) => ({ ...prev, buying: e.target.value }))
              }
              style={{ padding: 8 }}
            >
              {(assets.length ? assets : [{ code: 'XLM' }, { code: 'USD' }]).map((asset) => (
                <option key={`buy-${asset.code}`} value={asset.code}>
                  {asset.code}
                </option>
              ))}
            </select>
          </div>

          <DEXDepthChart pair={depthPair} />

          {offers.length === 0 ? (
            <p style={{ color: '#888' }}>No open offers yet.</p>
          ) : (
            <div
              role="list"
              style={{
                display: 'grid',
                gap: 12,
                gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))',
              }}
            >
              {offers.map((offer) => {
                const cancel = cancelState[offer.id];
                const isCancelling = cancel?.status === CANCEL_STATUS.CANCELLING;
                const cancelFailed = cancel?.status === CANCEL_STATUS.FAILED;
                return (
                <div
                  key={offer.id}
                  role="listitem"
                  aria-busy={isCancelling || undefined}
                  data-cancel-status={cancel?.status}
                  style={{
                    padding: 12,
                    border: `1px solid ${cancelFailed ? '#fca5a5' : '#e5e7eb'}`,
                    borderRadius: 6,
                    opacity: isCancelling ? 0.6 : 1,
                  }}
                >
                  {isCancelling && (
                    <span role="status" style={badgeStyle('#fef3c7', '#92400e')}>Cancelling… awaiting ledger confirmation</span>
                  )}
                  {cancelFailed && (
                    <div role="alert" style={{ marginBottom: 8 }}>
                      <span style={badgeStyle('#fee2e2', '#b91c1c')}>Cancel failed — offer still open</span>
                      <p style={{ margin: '4px 0 0', fontSize: '0.8rem', color: '#b91c1c' }}>{cancel.error}</p>
                    </div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <div>
                      <h3 style={{ margin: '0 0 8px 0', fontSize: '0.95rem' }}>
                        {offer.selling.asset_code || 'XLM'} / {offer.buying.asset_code || 'XLM'}
                      </h3>
                      <p style={{ margin: '4px 0', fontSize: '0.9rem', color: '#666' }}>
                        Offer ID: <strong>{offer.id}</strong>
                      </p>
                    </div>
                    <div style={{ fontSize: '0.85rem', textAlign: 'right' }}>
                      <p style={{ margin: '0 0 4px 0', color: '#10b981' }}>
                        Sell: <strong>{offer.amount}</strong>
                      </p>
                      <p style={{ margin: '0 0 4px 0', color: '#3b82f6' }}>
                        Price: <strong>{formatAssetAmount(parseFloat(offer.price_r.n) / parseFloat(offer.price_r.d))}</strong>
                      </p>
                    </div>
                  </div>

                  <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid #e5e7eb' }}>
                    <p style={{ margin: 0, fontSize: '0.85rem' }}>
                      Est. Receive: {formatAssetAmount(parseFloat(offer.amount) * (parseFloat(offer.price_r.n) / parseFloat(offer.price_r.d)))}
                    </p>
                    <p style={{ margin: '4px 0 0 0', fontSize: '0.85rem', color: '#666' }}>
                      Created: {new Date(offer.created_at).toLocaleDateString()}
                    </p>
                  </div>

                  <div style={{ marginTop: 10, display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      onClick={() => handleEditOffer(offer)}
                      disabled={submitting || isCancelling}
                      style={{ flex: 1, padding: 6, fontSize: '0.85rem' }}
                    >
                      Modify
                    </button>
                    <button
                      type="button"
                      onClick={() => handleCancelOffer(offer)}
                      disabled={submitting || isCancelling}
                      style={{
                        flex: 1,
                        padding: 6,
                        fontSize: '0.85rem',
                        backgroundColor: '#fee2e2',
                        color: '#dc2626',
                      }}
                    >
                      {isCancelling ? 'Cancelling…' : cancelFailed ? 'Retry Cancel' : 'Cancel'}
                    </button>
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </>
      ) : mode === 'create' || mode === 'modify' ? (
        <form onSubmit={mode === 'create' ? handleCreateOffer : handleModifyOffer}>
          <div style={{ marginBottom: 15 }}>
            <label htmlFor="selling-asset">Selling Asset:</label>
            <select
              id="selling-asset"
              value={sellingAsset}
              onChange={(e) => setSellingAsset(e.target.value)}
              disabled={submitting}
              style={{ marginLeft: 10, padding: 8 }}
            >
              {assets.map((asset) => (
                <option key={asset.code} value={asset.code}>
                  {asset.code}
                </option>
              ))}
            </select>
          </div>

          <div style={{ marginBottom: 15 }}>
            <label htmlFor="buying-asset">Buying Asset:</label>
            <select
              id="buying-asset"
              value={buyingAsset}
              onChange={(e) => setBuyingAsset(e.target.value)}
              disabled={submitting}
              style={{ marginLeft: 10, padding: 8 }}
            >
              {assets.map((asset) => (
                <option key={asset.code} value={asset.code}>
                  {asset.code}
                </option>
              ))}
            </select>
          </div>

          <div style={{ marginBottom: 15 }}>
            <label htmlFor="selling-amount">Amount to Sell:</label>
            <AmountInput
              id="selling-amount"
              value={sellingAmount}
              onChange={setSellingAmount}
              placeholder="0.00"
              disabled={submitting}
            />
          </div>

          <div style={{ marginBottom: 15 }}>
            <label htmlFor="price-input">Price ({buyingAsset}/{sellingAsset}):</label>
            <input
              id="price-input"
              type="number"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              placeholder="0.00"
              step="0.0000001"
              min="0"
              disabled={submitting}
              style={{ width: '100%', padding: 8, marginTop: 4 }}
            />
          </div>

          {buyAmount && (
            <div
              style={{
                padding: 10,
                backgroundColor: '#dbeafe',
                borderRadius: 4,
                marginBottom: 15,
                fontSize: '0.9rem',
              }}
            >
              Expected to receive: <strong>{buyAmount} {buyingAsset}</strong>
            </div>
          )}

          <div style={{ display: 'flex', gap: 10 }}>
            <button type="submit" disabled={submitting} style={{ flex: 1 }}>
              {submitting ? 'Processing...' : mode === 'create' ? 'Create Offer' : 'Modify Offer'}
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('view');
                setSellingAmount('');
                setPrice('');
              }}
              disabled={submitting}
              style={{
                flex: 1,
                backgroundColor: '#f3f4f6',
                cursor: 'pointer',
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

function badgeStyle(background, color) {
  return {
    display: 'inline-block',
    marginBottom: 8,
    padding: '2px 8px',
    borderRadius: 999,
    fontSize: '0.75rem',
    fontWeight: 600,
    background,
    color,
  };
}
