# ISSUE-1829: Parse absolute-time claim predicates as UTC seconds, not milliseconds

**Area:** Backend · **Complexity:** Low
**File:** `backend/src/services/claimableBalance.js`

## Summary

`claimableBalance` supports claim predicates including `beforeAbsoluteTime` and `not` wrappers. The absolute time value from the Stellar network is seconds since Unix epoch, but the code passes it directly to `new Date(value)`. JavaScript's `Date` constructor treats a numeric argument as milliseconds, producing a timestamp in January 1970 or an `Invalid Date` for values too large.

## Current behaviour

```js
const predicate = new Date(value); // value is seconds, Date expects milliseconds
```

A `beforeAbsoluteTime` of `1_753_000_000` (approximately July 2025) is interpreted as 1,753,000 milliseconds from epoch, placing the expiry on 21 January 1970. The balance therefore appears permanently unclaimable or the predicate is silently wrong.

## Problems

1. **Wrong expiry epoch.** All absolute-time predicates are off by a factor of 1,000, placing them 50+ years in the past.
2. **Silent `Invalid Date`.** Very large second values exceed the maximum safe millisecond value and produce `NaN` from `Date`, which propagates silently through comparisons.
3. **Inconsistent relative-time handling.** `beforeRelativeTime` applies a similar conversion differently, creating two code paths with different semantics for the same underlying unit.

## Remediation

Convert seconds to milliseconds explicitly before constructing the `Date`, validate the range, and return a typed predicate object:

```js
const MAX_UNIX_SECONDS = 8_640_000_000_000; // Date's max safe value in seconds

function parseAbsoluteTimePredicate(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) {
    throw new PredicateParseError('beforeAbsoluteTime must be a finite number');
  }
  if (seconds < 0 || seconds > MAX_UNIX_SECONDS) {
    throw new PredicateParseError(
      `beforeAbsoluteTime ${seconds} is outside the valid range`
    );
  }
  return {
    type: 'beforeAbsoluteTime',
    date: new Date(seconds * 1000), // seconds → milliseconds
  };
}

function parseRelativeTimePredicate(seconds) {
  // Apply the same unit conversion for consistency.
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    throw new PredicateParseError('beforeRelativeTime must be a non-negative finite number');
  }
  return {
    type: 'beforeRelativeTime',
    offsetSeconds: seconds,
  };
}
```

- Both `parseAbsoluteTimePredicate` and `parseRelativeTimePredicate` must be called from every place that currently calls `new Date(value)` on a predicate value.
- Tests must use fixed timestamps (not `Date.now()`) so they remain deterministic.
- `PredicateParseError` should be a typed error class so callers can distinguish parse failures from other errors.

## Acceptance criteria

- [ ] A `beforeAbsoluteTime` predicate set to `now + 3600` seconds is claimable within one hour and unclaimable after it.
- [ ] A value of `0` or a negative number is rejected with a typed error.
- [ ] A value that would overflow JavaScript's `Date` maximum is rejected with a typed error.
- [ ] `beforeRelativeTime` uses the same seconds-to-milliseconds conversion as `beforeAbsoluteTime`.
- [ ] All tests use fixed timestamps rather than `Date.now()`.
