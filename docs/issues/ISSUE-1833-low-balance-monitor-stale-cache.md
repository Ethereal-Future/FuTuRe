# ISSUE-1833: Re-check fresh balances instead of trusting the cache for thresholds

**Area:** Backend · **Complexity:** Medium
**File:** `backend/src/services/lowBalanceMonitor.js`

## Summary

`lowBalanceMonitor` alerts when an account balance drops below its configured threshold. The monitor evaluates thresholds against the cached balance rather than fetching a fresh one. If a payment moves funds out during the cache TTL window, the monitor sees the pre-payment balance, misses the threshold crossing, and the alert fires late — potentially after the account can no longer transact.

## Current behaviour

```js
const balance = await cache.get(`balance:${accountId}`); // may be up to TTL seconds old
if (balance < threshold) {
  await sendAlert(accountId, balance);
}
```

The cache entry is populated on demand and expires after a configured TTL. A payment that reduces the balance below the threshold is not visible to the monitor until the cache expires and is refreshed by the next read.

## Problems

1. **Alerts lag by up to the cache TTL.** A fast sequence of outgoing payments can drain an account before any alert fires.
2. **No balance source recorded.** The alert payload does not indicate whether the balance came from the cache or a fresh fetch, making post-incident debugging harder.
3. **Unconstrained concurrency.** The monitor checks all accounts without a concurrency limit, so a large account list can saturate the network or the Horizon rate limit.

## Remediation

Bypass the cache for monitored accounts at evaluation time, or invalidate the cache entry immediately on outgoing payment success. Record the balance source in every alert payload. Gate concurrent evaluations with a semaphore:

```js
import pLimit from 'p-limit';

const concurrencyLimit = pLimit(config.monitorConcurrency ?? 5);

async function evaluateAccount(accountId, threshold) {
  return concurrencyLimit(async () => {
    // Option A: bypass cache entirely for monitored accounts
    const balance = await horizon.fetchBalance(accountId);
    const balanceSource = 'live';

    // Option B (alternative): invalidate on payment success, then read cache
    // await cache.del(`balance:${accountId}`);
    // const balance = await getBalance(accountId); // repopulates from Horizon
    // const balanceSource = 'cache-invalidated';

    if (balance < threshold) {
      await sendAlert(accountId, { balance, balanceSource, threshold });
    }
  });
}

// Call evaluateAccount from the outgoing-payment success handler
async function onPaymentSuccess(payment) {
  const threshold = await getThreshold(payment.sourceAccountId);
  if (threshold !== null) {
    await evaluateAccount(payment.sourceAccountId, threshold);
  }
}
```

- The concurrency limit value must be read from configuration (`monitorConcurrency`) with a documented default.
- `balanceSource` must be present on every alert payload, with a value that distinguishes `live`, `cache`, or `cache-invalidated`.
- Both remediation options (bypass vs. invalidate) are acceptable; the team should pick one and document the choice. Mixing them is not.

## Acceptance criteria

- [ ] An outgoing payment that pushes an account below its threshold triggers an alert evaluated with a fresh balance, not a cached one.
- [ ] Every alert payload includes a `balanceSource` field.
- [ ] Concurrent account evaluations are bounded by the configured `monitorConcurrency` limit.
- [ ] The chosen strategy (bypass cache or invalidate on payment) is recorded in a code comment or ADR.
