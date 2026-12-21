# ISSUE-1828: Enforce quote TTL server-side when executing conversions

**Area:** Backend · **Complexity:** Medium
**File:** `backend/src/services/conversionQuote.js`

## Summary

`conversionQuote` issues short-lived quotes with an expiry timestamp that the frontend displays as a countdown. The expiry is not validated when the quote is executed: the execute endpoint accepts expired quote IDs and performs the conversion at the stale price.

## Current behaviour

The quote expiry is stored when the quote is created but is never read during execution. Any quote ID, regardless of age, is accepted by the execute endpoint and the conversion proceeds at the originally quoted rate.

## Problems

1. **Stale-price execution.** A client can hold a quote obtained minutes or hours earlier and execute it after the market has moved, receiving a price that no longer reflects current rates.
2. **Race condition at expiry boundary.** Even with a fix, a quote submitted at the exact expiry instant should be handled deterministically. Without a clock-skew allowance, network latency alone can cause false rejections.
3. **No machine-readable rejection.** If the server did reject an expired quote, the client has no structured error to act on (e.g. to automatically re-quote).

## Remediation

Persist the expiry timestamp with the quote record and validate it on the execute path:

```js
const CLOCK_SKEW_MS = 2000; // 2-second allowance for network latency

async function executeConversion(quoteId, userId) {
  const quote = await QuoteStore.findById(quoteId);
  if (!quote) throw new NotFoundError('Quote not found');

  const now = Date.now();
  if (now > quote.expiresAt + CLOCK_SKEW_MS) {
    throw new QuoteExpiredError('Quote has expired', {
      code: 'quote_expired',
      quoteId,
      expiredAt: quote.expiresAt,
    });
  }

  return performConversion(quote);
}
```

- The execute route should return HTTP 409 with a JSON body of `{ code: "quote_expired", expiredAt: <iso> }` when a `QuoteExpiredError` is thrown, so clients can branch on `code` without parsing the message string.
- `CLOCK_SKEW_MS` should be a named constant with a comment explaining its purpose.
- The quote store migration must add `expires_at` to any existing quote records that lack it, defaulting to the creation time plus the standard TTL.

## Acceptance criteria

- [ ] Expired quotes are rejected at execution time and never converted.
- [ ] The 409 response body includes a machine-readable `code: "quote_expired"` field.
- [ ] A quote submitted exactly at the expiry instant (within the clock-skew window) is accepted.
- [ ] A quote submitted after the expiry instant plus the clock-skew window is rejected.
- [ ] Tests include boundary cases: exactly at expiry, within skew window, and beyond it.
