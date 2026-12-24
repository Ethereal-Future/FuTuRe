/**
 * Snapshot boundary tests for the event replayer (#1876).
 *
 * The real event store is replaced with an in-memory fake, so these tests need
 * no database or filesystem.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/eventSourcing/eventStore.js', () => ({ default: {} }));
vi.mock('../src/config/logger.js', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const {
  EventReplayer,
  REDUCER_VERSION,
  SnapshotIntegrityError,
  canonicalJson,
  openSnapshot,
  sealSnapshot,
  snapshotHash,
} = await import('../src/eventSourcing/eventReplayer.js');

const AGG = 'acct-1';

/** In-memory store with the same contract as the Prisma event store. */
function createFakeStore({ streaming = false } = {}) {
  const events = [];
  const snapshots = [];
  const store = {
    events,
    snapshots,
    append(aggregateId, type, data) {
      const version = events.filter((e) => e.aggregateId === aggregateId).length + 1;
      const event = {
        id: `${aggregateId}-${version}`,
        aggregateId,
        type,
        data,
        version,
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, version)).toISOString(),
      };
      events.push(event);
      return event;
    },
    getEvents: vi.fn(async (aggregateId, fromVersion = 0, toVersion = null) =>
      events.filter(
        (e) =>
          e.aggregateId === aggregateId &&
          e.version > fromVersion &&
          (toVersion == null || e.version <= toVersion),
      ),
    ),
    saveSnapshot: vi.fn(async (aggregateId, state, version, reducerVersion = 1) => {
      const existing = snapshots.findIndex((s) => s.aggregateId === aggregateId && s.version === version);
      const record = { aggregateId, state, version, reducerVersion, timestamp: new Date().toISOString() };
      if (existing >= 0) snapshots[existing] = record;
      else snapshots.push(record);
    }),
    getSnapshot: vi.fn(async (aggregateId, { maxVersion = null, reducerVersion } = {}) => {
      const candidates = snapshots
        .filter(
          (s) =>
            s.aggregateId === aggregateId &&
            (maxVersion == null || s.version <= maxVersion) &&
            (reducerVersion === undefined || s.reducerVersion === reducerVersion),
        )
        .sort((a, b) => b.version - a.version);
      if (!candidates[0]) return null;
      const { reducerVersion: _rv, ...snapshot } = candidates[0];
      return structuredClone(snapshot);
    }),
  };
  if (streaming) {
    store.streamEvents = vi.fn(async function* (aggregateId, { fromVersion = 0 } = {}) {
      for (const e of events) {
        if (e.aggregateId === aggregateId && e.version > fromVersion) yield e;
      }
    });
  }
  return store;
}

/**
 * A replayer whose reducer accumulates a balance, so applying an event twice
 * visibly double-counts, exactly the failure described in #1876.
 */
class BalanceReplayer extends EventReplayer {
  applyEvent(state, event) {
    if (event.type === 'Deposited') {
      return { ...state, balance: (state.balance ?? 0) + event.data.amount, applied: (state.applied ?? 0) + 1 };
    }
    return super.applyEvent(state, event);
  }
}

function seedDeposits(store, amounts) {
  for (const amount of amounts) store.append(AGG, 'Deposited', { amount });
}

describe('EventReplayer snapshot boundary (#1876)', () => {
  let store;
  let log;
  let replayer;

  beforeEach(() => {
    store = createFakeStore();
    log = { warn: vi.fn() };
    replayer = new BalanceReplayer({ store, log });
  });

  it('replays from zero when no snapshot exists', async () => {
    seedDeposits(store, [10, 20, 30]);

    const result = await replayer.replayWithVersion(AGG);

    expect(result).toMatchObject({ version: 3, fromVersion: 0, snapshotUsed: false });
    expect(result.state.balance).toBe(60);
    expect(store.getEvents).toHaveBeenCalledWith(AGG, 0, null);
  });

  it('starts from the snapshot version and does not re-apply folded events', async () => {
    seedDeposits(store, [10, 20, 30, 40, 50]);
    await replayer.createSnapshot(AGG, 3);
    const applySpy = vi.spyOn(replayer, 'applyEvent');

    const result = await replayer.replayWithVersion(AGG);

    expect(result).toMatchObject({ version: 5, fromVersion: 3, snapshotUsed: true });
    expect(store.getEvents).toHaveBeenLastCalledWith(AGG, 3, null);
    expect(applySpy).toHaveBeenCalledTimes(2);
    expect(result.state.balance).toBe(150);
    expect(result.state.applied).toBe(5);
  });

  it('replay from a snapshot equals a full replay', async () => {
    seedDeposits(store, [5, 15, 25, 35, 45, 55, 65]);
    const full = await new BalanceReplayer({ store: createFakeStoreFrom(store), log }).replay(AGG);

    await replayer.createSnapshot(AGG, 4);
    const fromSnapshot = await replayer.replayWithVersion(AGG);

    expect(fromSnapshot.snapshotUsed).toBe(true);
    expect(fromSnapshot.state).toEqual(full);
  });

  it('replay to a version equals a full replay to that version, with or without snapshots', async () => {
    seedDeposits(store, [1, 2, 3, 4, 5, 6]);
    await replayer.createSnapshot(AGG, 2);
    await replayer.createSnapshot(AGG, 5);

    for (const to of [1, 2, 3, 4, 5, 6]) {
      const expected = [1, 2, 3, 4, 5, 6].slice(0, to).reduce((a, b) => a + b, 0);
      const state = await replayer.replay(AGG, to);
      expect(state.balance).toBe(expected);
      expect(state.applied).toBe(to);
    }
  });

  it('skips events at or below the snapshot version even if the store returns them', async () => {
    seedDeposits(store, [10, 20, 30, 40]);
    await replayer.createSnapshot(AGG, 2);
    // A store that ignores fromVersion and returns the whole stream.
    store.getEvents.mockImplementation(async (aggregateId) => store.events.filter((e) => e.aggregateId === aggregateId));

    const state = await replayer.replay(AGG);

    expect(state.balance).toBe(100);
    expect(state.applied).toBe(4);
  });

  it('never applies events past toVersion even if the store returns them', async () => {
    seedDeposits(store, [10, 20, 30]);
    store.getEvents.mockImplementation(async (aggregateId) => store.events.filter((e) => e.aggregateId === aggregateId));

    const state = await replayer.replay(AGG, 2);

    expect(state.balance).toBe(30);
  });

  it('uses the streaming reader when the store has one', async () => {
    const streaming = createFakeStore({ streaming: true });
    const r = new BalanceReplayer({ store: streaming, log });
    seedDeposits(streaming, [10, 20, 30, 40]);
    await r.createSnapshot(AGG, 2);

    const result = await r.replayWithVersion(AGG, 3);

    expect(streaming.streamEvents).toHaveBeenLastCalledWith(AGG, { fromVersion: 2 });
    expect(result).toMatchObject({ version: 3, fromVersion: 2 });
    expect(result.state.balance).toBe(60);
  });

  it('accepts a paginated { events } result from getEvents', async () => {
    seedDeposits(store, [7, 8]);
    store.getEvents.mockImplementation(async () => ({ events: [...store.events].reverse(), nextCursor: null }));

    const state = await replayer.replay(AGG);

    expect(state.balance).toBe(15);
  });

  describe('corrupted snapshots', () => {
    beforeEach(async () => {
      seedDeposits(store, [10, 20, 30, 40]);
      await replayer.createSnapshot(AGG, 2);
    });

    it('rejects a snapshot whose state was tampered with and replays from zero', async () => {
      store.snapshots[0].state.state.balance = 1_000_000;

      const result = await replayer.replayWithVersion(AGG);

      expect(result).toMatchObject({ snapshotUsed: false, fromVersion: 0, version: 4 });
      expect(result.state.balance).toBe(100);
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Rejected aggregate snapshot'),
        expect.objectContaining({ aggregateId: AGG, version: 2, reason: expect.stringContaining('hash mismatch') }),
      );
    });

    it('rejects a snapshot whose recorded version was changed', async () => {
      store.snapshots[0].version = 3;

      const result = await replayer.replayWithVersion(AGG);

      expect(result.snapshotUsed).toBe(false);
      expect(result.state.balance).toBe(100);
    });

    it('rejects a snapshot with a forged hash', async () => {
      store.snapshots[0].state.integrity.hash = 'f'.repeat(64);
      const result = await replayer.replayWithVersion(AGG);
      expect(result.snapshotUsed).toBe(false);
      expect(result.state.balance).toBe(100);
    });

    it('rejects a legacy snapshot without an integrity hash', async () => {
      store.snapshots[0].state = { balance: 30, applied: 2 };
      const result = await replayer.replayWithVersion(AGG);
      expect(result.snapshotUsed).toBe(false);
      expect(result.state.balance).toBe(100);
      expect(log.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ reason: expect.stringContaining('missing integrity hash') }),
      );
    });

    it('rejects a snapshot copied from another aggregate', async () => {
      const other = 'acct-2';
      store.snapshots.push({ ...structuredClone(store.snapshots[0]), aggregateId: other });
      seedDepositsFor(store, other, [1, 1]);

      const state = await replayer.replay(other);

      expect(state.balance).toBe(2);
    });

    it('propagates store failures instead of silently replaying', async () => {
      store.getSnapshot.mockRejectedValueOnce(new Error('db down'));
      await expect(replayer.replay(AGG)).rejects.toThrow('db down');
    });
  });

  describe('createSnapshot', () => {
    it('saves a sealed snapshot at the last folded version', async () => {
      seedDeposits(store, [10, 20]);

      await replayer.createSnapshot(AGG, 99);

      expect(store.saveSnapshot).toHaveBeenCalledTimes(1);
      const [aggregateId, sealed, version, reducerVersion] = store.saveSnapshot.mock.calls[0];
      expect(aggregateId).toBe(AGG);
      expect(version).toBe(2);
      expect(reducerVersion).toBe(REDUCER_VERSION);
      expect(sealed.state).toEqual({ balance: 30, applied: 2 });
      expect(sealed.integrity.hash).toBe(snapshotHash(AGG, 2, REDUCER_VERSION, sealed.state));
    });

    it('does not save a snapshot for an aggregate with no events', async () => {
      const state = await replayer.createSnapshot('empty', 10);
      expect(state).toEqual({});
      expect(store.saveSnapshot).not.toHaveBeenCalled();
    });

    it('builds on an earlier snapshot without double counting', async () => {
      seedDeposits(store, [10, 20, 30, 40]);
      await replayer.createSnapshot(AGG, 2);
      await replayer.createSnapshot(AGG, 4);

      const latest = store.snapshots.find((s) => s.version === 4);
      expect(openSnapshot({ ...latest }, REDUCER_VERSION)).toEqual({ balance: 100, applied: 4 });
    });
  });

  it('replayToPoint folds events up to a timestamp', async () => {
    seedDeposits(store, [10, 20, 30]);
    const state = await replayer.replayToPoint(AGG, store.events[1].timestamp);
    expect(state.balance).toBe(30);
  });

  it('keeps the account reducer behaviour for built-in event types', async () => {
    store.append(AGG, 'AccountCreated', { publicKey: 'GABC', secretKey: 'S' });
    store.append(AGG, 'PaymentSent', { destination: 'GDEST', amount: '5', hash: 'h' });
    const plain = new EventReplayer({ store, log });
    await plain.createSnapshot(AGG, 1);

    const state = await plain.replay(AGG);

    expect(state.publicKey).toBe('GABC');
    expect(state.lastPayment).toMatchObject({ destination: 'GDEST', amount: '5' });
  });
});

describe('snapshot integrity helpers', () => {
  it('canonicalJson is independent of key order and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe(
      canonicalJson({ a: { d: [1, { x: 1, y: 2 }] }, b: 1 }),
    );
    expect(canonicalJson(null)).toBe('null');
  });

  it('sealSnapshot / openSnapshot round-trip', () => {
    const sealed = sealSnapshot(AGG, 7, { balance: 5 });
    expect(openSnapshot({ aggregateId: AGG, version: 7, state: sealed })).toEqual({ balance: 5 });
  });

  it('openSnapshot rejects an unknown algorithm and an invalid version', () => {
    const sealed = sealSnapshot(AGG, 7, { balance: 5 });
    expect(() =>
      openSnapshot({ aggregateId: AGG, version: 7, state: { ...sealed, integrity: { ...sealed.integrity, algorithm: 'md5' } } }),
    ).toThrow(SnapshotIntegrityError);
    expect(() => openSnapshot({ aggregateId: AGG, version: -1, state: sealed })).toThrow(/invalid version/);
  });

  it('the hash changes with the reducer version', () => {
    expect(snapshotHash(AGG, 1, 1, {})).not.toBe(snapshotHash(AGG, 1, 2, {}));
  });
});

function createFakeStoreFrom(source) {
  const copy = createFakeStore();
  copy.events.push(...source.events);
  return copy;
}

function seedDepositsFor(store, aggregateId, amounts) {
  for (const amount of amounts) store.append(aggregateId, 'Deposited', { amount });
}
