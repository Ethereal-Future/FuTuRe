# ISSUE-1836: Validate challenge timebounds and server signing key in SEP-10

**Area:** Backend & Security · **Complexity:** Medium
**File:** `backend/src/services/sep10.js`

## Summary

`sep10.js` verifies the signature on SEP-10 challenge transactions but does not check the challenge timebounds or the embedded server account. An expired challenge or one signed by a foreign server key is accepted, enabling replay attacks.

## Current behaviour

Verification confirms that the transaction carries a valid signature but stops there. `minTime`, `maxTime`, and the source account of the server operation are not inspected.

## Problems

1. **Replay of expired challenges.** An attacker who captures a valid challenge transaction can present it arbitrarily far in the future and it will still be accepted.
2. **Foreign server key accepted.** A challenge signed by a different server's key (e.g. from a parallel environment or a compromised key) passes verification, allowing cross-server token issuance.
3. **No nonce tracking.** Even within the valid time window, the same challenge can be submitted multiple times to obtain multiple session tokens.

## Remediation

Add the following assertions after signature verification:

```js
const now = Math.floor(Date.now() / 1000);
const { minTime, maxTime } = tx.timeBounds;

// 1. Timebounds check (allow a small clock-skew tolerance, e.g. 5 s)
if (now < minTime - CLOCK_SKEW || now > maxTime) {
  throw new Error('Challenge has expired or is not yet valid');
}

// 2. maxTime sanity (reject unreasonably long windows)
if (maxTime - minTime > MAX_CHALLENGE_WINDOW_SECONDS) {
  throw new Error('Challenge window is too large');
}

// 3. Server account check
const serverOp = tx.operations[0];
if (serverOp.source !== config.sep10.serverPublicKey) {
  throw new Error('Challenge signed by unexpected server key');
}

// 4. Nonce tracking
if (await nonces.has(tx.hash)) {
  throw new Error('Challenge already used');
}
await nonces.add(tx.hash, { expiresAt: maxTime });
```

Configuration values to introduce:
- `CLOCK_SKEW` — maximum tolerated clock difference (recommended: 5 seconds).
- `MAX_CHALLENGE_WINDOW_SECONDS` — maximum allowed `maxTime - minTime` (recommended: 900 seconds / 15 minutes, per the SEP-10 spec).

The nonce store should be backed by Redis or the database with TTL set to `maxTime` so entries expire automatically.

## Acceptance criteria

- [ ] A challenge whose `maxTime` is in the past is rejected.
- [ ] A challenge signed by a server key other than the configured one is rejected.
- [ ] A valid challenge submitted twice within the time window is rejected on the second submission.
- [ ] A fresh, correctly signed challenge within the time window is accepted.
- [ ] Tests cover: expired challenge, future-only challenge, wrong server key, duplicate nonce, and valid challenge.
