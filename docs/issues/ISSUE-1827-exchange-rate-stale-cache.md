# ISSUE-1827: Serve stale exchange rates with a bounded max-age instead of caching forever on provider errors

**Area:** Backend · **Complexity:** Medium
**File:** `backend/src/services/exchangeRate.js`

## Summary

`exchangeRate` caches provider quotes and falls back to the last known value when the provider is unavailable. The cache entry is treated as perpetually fresh on provider failure, so the UI can display arbitrarily old rates and produce badly mispriced conversions.

## Current behaviour

When a provider fetch fails, the last cached quote is returned with no timestamp check. The cache entry has no expiry set on failure, so successive failures extend the staleness window indefinitely. Clients receive no signal that the rate is old.

## Problems

1. **Unbounded staleness.** A provider outage lasting hours or days causes the app to price conversions with rates that are significantly out of date.
2. **No client warning.** The API response contains no age information, so the UI cannot surface a staleness warning to the user.
3. **No forced revalidation.** Once the provider recovers, the stale entry is not refreshed until the next request that happens to trigger a new fetch, which may never happen if the cache is considered fresh.

## Remediation

Record the fetch timestamp on every successful provider response and enforce a staleness limit:

```js
const STALE_LIMIT_SECONDS = config.exchangeRate.staleLimitSeconds ?? 300;

async function getRate(pair) {
  const cached = cache.get(pair);
  const ageSeconds = cached
    ? Math.floor((Date.now() - cached.fetchedAt) / 1000)
    : Infinity;

  const isStale = ageSeconds > STALE_LIMIT_SECONDS;

  if (!cached || isStale) {
    try {
      const fresh = await provider.fetchRate(pair);
      cache.set(pair, { rate: fresh, fetchedAt: Date.now() });
      return { rate: fresh, rateAgeSeconds: 0, stale: false };
    } catch (err) {
      if (!cached) throw err; // no fallback available
      logger.warn({ pair, ageSeconds }, 'Provider unavailable; serving stale rate');
    }
  }

  return {
    rate: cached.rate,
    rateAgeSeconds: ageSeconds,
    stale: ageSeconds > STALE_LIMIT_SECONDS,
  };
}
```

- `STALE_LIMIT_SECONDS` must be configurable via environment variable so it can be tightened per deployment.
- `rateAgeSeconds` and `stale` must be included in all API responses that contain a rate, so the frontend can display a staleness warning.
- When serving a stale rate, log at `warn` with the pair and age so operations can observe provider degradation.

## Acceptance criteria

- [ ] Rates older than the configured limit are marked `stale: true` in the API response and trigger a background refetch.
- [ ] The API response always includes `rateAgeSeconds`.
- [ ] The staleness limit is configurable and defaults to a documented value.
- [ ] Tests simulate a provider outage and verify: stale flag is set, age is reported, rate is refreshed on recovery.
