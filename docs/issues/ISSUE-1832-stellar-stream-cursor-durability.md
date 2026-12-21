# ISSUE-1832: Persist the Horizon cursor only on clean shutdown

**Area:** Backend · **Complexity:** Medium
**File:** `backend/src/services/stellarStream.js`

## Summary

`stellarStream` follows Horizon payment streams and writes a cursor to storage so that restarts resume without gaps. The cursor is currently written only during graceful shutdown. A crash, OOM kill, or deploy-time `SIGKILL` leaves the in-memory cursor unsaved, so the restarted process resumes from the last durable checkpoint — which may be many events in the past — and replays those events as fresh notifications.

## Current behaviour

```js
process.on('SIGTERM', async () => {
  await redis.set('horizon:cursor', currentCursor); // only path that persists
  process.exit(0);
});
```

Any exit that bypasses the `SIGTERM` handler (crash, `SIGKILL`, container restart) leaves the Redis value at the previous checkpoint. On restart, the stream replays from that stale cursor and each replayed event is processed as if it were new.

## Problems

1. **Duplicate notifications on unclean exit.** Events between the last persisted cursor and the in-memory cursor are replayed and processed again.
2. **No deduplication.** There is no guard against processing the same transaction hash or operation ID twice, so the problem compounds when deploys happen frequently.
3. **Checkpoint gap grows with uptime.** The longer the process runs between clean shutdowns, the larger the replay window on the next crash.

## Remediation

Persist the cursor periodically and after every N events, and deduplicate on replay using the transaction hash and operation ID:

```js
const CURSOR_FLUSH_INTERVAL_MS = 5_000; // configurable
const CURSOR_FLUSH_EVERY_N_EVENTS = 100; // configurable

let eventsSinceFlush = 0;

async function onEvent(event) {
  await processEvent(event); // existing handler

  currentCursor = event.pagingToken;
  eventsSinceFlush += 1;

  if (eventsSinceFlush >= CURSOR_FLUSH_EVERY_N_EVENTS) {
    await flushCursor();
  }
}

async function flushCursor() {
  await redis.set('horizon:cursor', currentCursor);
  eventsSinceFlush = 0;
}

// Interval-based flush
setInterval(flushCursor, CURSOR_FLUSH_INTERVAL_MS);

// Deduplication on replay
async function processEvent(event) {
  const key = `seen:${event.transactionHash}:${event.operationId}`;
  const alreadySeen = await redis.set(key, '1', 'NX', 'EX', 86400);
  if (!alreadySeen) return; // duplicate — skip silently

  // existing processing logic
}
```

- Both `CURSOR_FLUSH_INTERVAL_MS` and `CURSOR_FLUSH_EVERY_N_EVENTS` must be read from environment/config so they can be tuned per environment.
- The deduplication TTL (86400 seconds in the example) must also be configurable; it should exceed the maximum credible replay window.
- Tests must simulate a hard stop (kill the process mid-stream without calling shutdown handlers) and verify that the restarted process does not emit duplicate notifications.

## Acceptance criteria

- [ ] Killing the process mid-stream and restarting it resumes within one configured flush interval's worth of events.
- [ ] Replayed events with a transaction hash and operation ID already seen do not produce duplicate notifications.
- [ ] `CURSOR_FLUSH_INTERVAL_MS` and `CURSOR_FLUSH_EVERY_N_EVENTS` are read from configuration, not hardcoded.
- [ ] Tests simulate a hard stop (bypassing shutdown handlers) and assert no duplicates are emitted after restart.
