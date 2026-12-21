# ISSUE-1834: Deduplicate alerts across retried payment attempts

**Area:** Backend · **Complexity:** Low
**File:** `backend/src/services/paymentAlerting.js`

## Summary

`paymentAlerting` emits a notification on every retry attempt. A payment that fails twice and then succeeds produces two spurious failure alerts followed by a success alert. Only the terminal state should generate an alert.

## Current behaviour

Each call into the alerting service emits independently. There is no record of prior alerts for the same transaction, so retry attempt N always fires an alert regardless of what attempts 1 through N-1 already emitted.

## Problems

1. **Alert storm on retried payments.** A user receives failure notifications for attempts that were never final, causing unnecessary anxiety and support load.
2. **Duplicate success/failure alerts on repeated webhooks.** If the terminal webhook is delivered more than once, the alert fires again.

## Remediation

Key each alert on a composite of `transactionHash` + `finalStatus` and emit only once per key:

```js
const emitted = new Map(); // or a persistent store (Redis, DB) for multi-instance deployments

function alertOnce(transactionHash, finalStatus, payload) {
  const key = `${transactionHash}:${finalStatus}`;
  if (emitted.has(key)) return;
  emitted.set(key, true);
  emit(payload);
}
```

- Intermediate attempt failures should be written to the application log at `warn` level but not sent as user-facing alerts.
- The deduplication store should expire entries after a reasonable window (e.g. 24 hours) to avoid unbounded memory growth.
- For multi-instance deployments, move the seen-key store to Redis or the database rather than an in-process `Map`.

## Acceptance criteria

- [ ] A payment that fails on attempts 1 and 2 and succeeds on attempt 3 emits exactly one success alert and zero failure alerts.
- [ ] A terminal webhook delivered a second time does not produce a duplicate alert.
- [ ] Intermediate attempt failures appear in the application log.
- [ ] Tests cover the full retry sequence (fail → fail → succeed) and the repeated-webhook case.
