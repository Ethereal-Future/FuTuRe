# ISSUE-1831: SSE reconnect drops the first event after the last cursor

**Area:** Backend · **Complexity:** Medium
**File:** `backend/src/services/streaming.js`

## Summary

`streaming` exposes server-sent events with a cursor so clients can resume a stream after a disconnect. The replay query filters by `createdAt > cursor` on a millisecond timestamp. When two or more events share the same millisecond, the cursor stored after the first of them equals the shared timestamp. On reconnect, the query skips every event at that timestamp — including undelivered ones — because `>` excludes the cursor value entirely.

## Current behaviour

```js
// Replay query
db.events.findMany({ where: { createdAt: { gt: cursor } } });
```

If events A, B, and C were all created at `t=1000` and the client received only A before disconnecting, the cursor is `1000`. On reconnect the query asks for `createdAt > 1000`, which skips B and C.

## Problems

1. **Events lost on reconnect.** Any events sharing a millisecond timestamp with the last delivered event are silently dropped.
2. **Unstable ordering within a millisecond.** Without a secondary sort key, the order of same-millisecond events is not guaranteed to be stable across pages or reconnects.
3. **Single-field cursor is insufficient.** A millisecond timestamp alone cannot uniquely identify a position in the stream.

## Remediation

Replace the single-field cursor with a composite `(createdAt, id)` cursor and update the replay query to match:

```js
// Composite cursor shape
// { createdAt: number (ms), lastId: string }

function buildReplayQuery(cursor) {
  if (!cursor) return {}; // no cursor: stream from the beginning

  return {
    OR: [
      { createdAt: { gt: cursor.createdAt } },
      {
        createdAt: { equals: cursor.createdAt },
        id: { gt: cursor.lastId },
      },
    ],
  };
}

// Emit cursor with every event
function formatEvent(event) {
  return {
    data: event.payload,
    cursor: { createdAt: event.createdAt, lastId: event.id },
  };
}
```

- Every SSE frame must include the composite cursor so the client always has a precise resume position.
- The client `Last-Event-ID` header must carry the full composite cursor (JSON-encoded or as two header values, depending on the transport).
- All queries over `events` must use `ORDER BY createdAt ASC, id ASC` to guarantee stable ordering.
- Existing single-field cursor values in flight when this ships are invalid; the server must fall back to a full replay when it cannot parse the cursor.

## Acceptance criteria

- [ ] Three events emitted within the same millisecond are all delivered to a client that reconnects after receiving only the first.
- [ ] Ordering is stable across pages and reconnects — the same events appear in the same order on every replay.
- [ ] Every emitted SSE frame carries a composite `(createdAt, id)` cursor.
- [ ] An unparseable or absent cursor causes the server to replay from the beginning rather than returning an error.
