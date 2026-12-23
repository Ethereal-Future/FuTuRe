# ISSUE-1830: Treat a missing trustline limit as zero instead of unlimited

**Area:** Backend · **Complexity:** Low
**File:** `backend/src/services/trustline.js`

## Summary

`trustline` builds change-trust operations and interprets stored limits when displaying balances. When the `limit` field is absent, the code falls back to the maximum int64 value, treating the trustline as having an unlimited ceiling. A trustline with a limit of exactly `0` is disabled in Stellar — it cannot receive payments — so conflating a missing limit with an unlimited one allows disabled assets to appear spendable in the UI.

## Current behaviour

```js
const limit = trustline.limit ?? MAX_INT64; // absent and unlimited are both MAX_INT64
```

A trustline stored without an explicit `limit` and a trustline deliberately set to `0` both resolve to `MAX_INT64`. The asset passes the spendable check in both cases, so a user can attempt to send funds against a disabled trustline and receive a network-level rejection with no prior warning.

## Problems

1. **Disabled assets appear spendable.** `limit === 0` means the trustline is closed, but the code never distinguishes this from `limit === MAX_INT64`.
2. **No validation on negative limits.** A negative limit value is not meaningful in Stellar but is not rejected before the operation is submitted, producing an opaque network error.
3. **Missing and unlimited are conflated.** The model has no way to represent "this limit was not provided" separately from "this limit is intentionally uncapped".

## Remediation

Represent the limit with an explicit three-state model, validate on input, and filter disabled assets from the spendable list:

```js
// Parsing: null = unlimited, 0 = disabled, positive number = explicit ceiling
function parseTrustlineLimit(raw) {
  if (raw === undefined || raw === null) {
    return null; // unlimited — no stored ceiling
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new TrustlineValidationError(
      `Trustline limit must be a non-negative number, got: ${raw}`
    );
  }
  return value;
}

// Display: hide assets whose limit is exactly 0
function isAssetSpendable(trustline) {
  return trustline.limit !== 0;
}
```

- `parseTrustlineLimit` must be called at every point where a raw limit value arrives (from storage, API responses, or user input) before the trustline object is constructed.
- Display logic must call `isAssetSpendable` and exclude disabled assets from balances, send forms, and asset selectors.
- `TrustlineValidationError` should be a typed error class so callers can surface a user-facing message rather than propagating an opaque network error.

## Acceptance criteria

- [ ] A trustline with `limit` of `0` is excluded from the spendable asset list.
- [ ] A trustline stored without a `limit` field renders as unlimited, not as `0`.
- [ ] A negative `limit` value is rejected with a typed `TrustlineValidationError` before any network operation is attempted.
- [ ] The change-trust operation builder uses `null` to mean unlimited and `0` to mean disabled, with no silent coercion.
