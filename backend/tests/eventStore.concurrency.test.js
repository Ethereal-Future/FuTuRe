/**
 * Tests for issue #1874: expected stream version enforcement on append.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { fakeState, fakePrisma } = vi.hoisted(() => {
  const state = { rows: [], nextId: 1 };

  const aggregate = vi.fn(async ({ where }) => {
    const versions = state.rows
      .filter((row) => row.aggregateId === where.aggregateId)
      .map((row) => row.version);
    return { _max: { version: versions.length ? Math.max(...versions) : null } };
  });

  const create = vi.fn(async ({ data }) => {
    // Yield so concurrent appends in the same event-loop turn overlap before
    // either writer reaches the uniqueness check.
    await Promise.resolve();
    if (
      state.rows.some((row) => row.aggregateId === data.aggregateId && row.version === data.version)
    ) {
      throw Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
        meta: { target: ['aggregateId', 'version'] },
      });
    }
    const record = {
      id: `event-${state.nextId++}`,
      createdAt: new Date(),
      ...data,
    };
    state.rows.push(record);
    return record;
  });

  const prisma = {
    $queryRaw: vi.fn(async () => []),
    $transaction: vi.fn(async (fn) => fn(prisma)),
    eventStore: { aggregate, create },
  };

  return { fakeState: state, fakePrisma: prisma };
});

vi.mock('../src/db/client.js', () => ({ default: fakePrisma }));

const { default: eventStore, ConcurrencyError } = await import(
  '../src/eventSourcing/eventStore.js'
);

describe('EventStore expected stream version (#1874)', () => {
  beforeEach(() => {
    fakeState.rows = [];
    fakeState.nextId = 1;
    vi.clearAllMocks();
  });

  it('rejects a stale expectedVersion with a typed ConcurrencyError', async () => {
    await eventStore.append('agg-1', { type: 'AccountCreated', data: { publicKey: 'G1' } }, 0);

    await expect(
      eventStore.append('agg-1', { type: 'AccountFunded', data: { amount: 1 } }, 0),
    ).rejects.toMatchObject({
      name: 'ConcurrencyError',
      code: 'CONCURRENCY_CONFLICT',
      aggregateId: 'agg-1',
      expectedVersion: 0,
      actualVersion: 1,
    });
  });

  it('lets exactly one of two concurrent appends at the same version win', async () => {
    const results = await Promise.allSettled([
      eventStore.append('agg-2', { type: 'AccountCreated', data: { publicKey: 'G2' } }, 0),
      eventStore.append('agg-2', { type: 'AccountCreated', data: { publicKey: 'G2' } }, 0),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ConcurrencyError);
    expect(fakeState.rows).toHaveLength(1);
  });

  it('maps a unique constraint violation to ConcurrencyError', async () => {
    fakePrisma.eventStore.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
    );

    await expect(
      eventStore.append('agg-5', { type: 'AccountCreated', data: { publicKey: 'G5' } }, 0),
    ).rejects.toMatchObject({
      name: 'ConcurrencyError',
      code: 'CONCURRENCY_CONFLICT',
      aggregateId: 'agg-5',
      expectedVersion: 0,
      actualVersion: 1,
    });
  });

  it('keeps validation failures distinguishable from conflicts', async () => {
    await expect(
      eventStore.append('agg-3', { type: 'AccountCreated', data: {} }, 0),
    ).rejects.not.toBeInstanceOf(ConcurrencyError);
    expect(fakeState.rows).toHaveLength(0);
  });

  it('succeeds when retried with the latest version', async () => {
    await eventStore.append('agg-4', { type: 'AccountCreated', data: { publicKey: 'G4' } }, 0);

    await expect(
      eventStore.append('agg-4', { type: 'AccountFunded', data: { amount: 5 } }, 0),
    ).rejects.toBeInstanceOf(ConcurrencyError);

    const current = await eventStore.getCurrentVersion('agg-4');
    const retried = await eventStore.append(
      'agg-4',
      { type: 'AccountFunded', data: { amount: 5 } },
      current,
    );

    expect(retried.version).toBe(2);
    expect(fakeState.rows.map((row) => row.version)).toEqual([1, 2]);
  });
});
