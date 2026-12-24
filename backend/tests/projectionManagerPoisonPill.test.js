import { describe, it, expect, beforeEach, vi } from 'vitest';

const { db } = vi.hoisted(() => {
  const projections = new Map();
  const pills = new Map();
  let pillSeq = 0;

  const matches = (row, where = {}) =>
    Object.entries(where).every(([key, value]) => row[key] === value);

  const prisma = {
    eventProjection: {
      upsert: vi.fn(async ({ where, update, create }) => {
        const existing = projections.get(where.name);
        const record = existing
          ? { ...existing, ...update }
          : { name: where.name, ...create };
        projections.set(where.name, record);
        return record;
      }),
      findUnique: vi.fn(async ({ where }) => projections.get(where.name) ?? null),
    },
    projectionPoisonPill: {
      upsert: vi.fn(async ({ where, create, update }) => {
        const key = `${where.projectionName_eventId.projectionName}\u0000${where.projectionName_eventId.eventId}`;
        for (const row of pills.values()) {
          if (row._key === key) {
            const merged = { ...row, ...update };
            pills.set(row.id, merged);
            return merged;
          }
        }
        const row = { id: `pill-${++pillSeq}`, _key: key, createdAt: new Date(), ...create };
        pills.set(row.id, row);
        return row;
      }),
      findMany: vi.fn(async ({ where, orderBy, take } = {}) => {
        let rows = [...pills.values()].filter((row) => matches(row, where));
        if (orderBy?.createdAt === 'asc') rows.sort((a, b) => a.createdAt - b.createdAt);
        if (orderBy?.createdAt === 'desc') rows.sort((a, b) => b.createdAt - a.createdAt);
        if (take) rows = rows.slice(0, take);
        return rows;
      }),
      findUnique: vi.fn(async ({ where }) => pills.get(where.id) ?? null),
      update: vi.fn(async ({ where, data }) => {
        const row = pills.get(where.id);
        if (!row) return null;
        const next = { ...row };
        for (const [key, value] of Object.entries(data)) {
          if (value && typeof value === 'object' && 'increment' in value) {
            next[key] = (next[key] ?? 0) + value.increment;
          } else {
            next[key] = value;
          }
        }
        pills.set(where.id, next);
        return next;
      }),
      count: vi.fn(async ({ where } = {}) =>
        [...pills.values()].filter((row) => matches(row, where)).length
      ),
      groupBy: vi.fn(async ({ where } = {}) => {
        const counts = new Map();
        for (const row of pills.values()) {
          if (!matches(row, where)) continue;
          counts.set(row.projectionName, (counts.get(row.projectionName) ?? 0) + 1);
        }
        return [...counts].map(([projectionName, count]) => ({
          projectionName,
          _count: { id: count },
        }));
      }),
    },
    _projections: projections,
    _pills: pills,
    _reset() {
      projections.clear();
      pills.clear();
      pillSeq = 0;
      for (const model of [prisma.eventProjection, prisma.projectionPoisonPill]) {
        for (const fn of Object.values(model)) fn.mockClear?.();
      }
    },
  };
  return { db: prisma };
});

vi.mock('../src/db/client.js', () => ({ default: db }));
vi.mock('../src/eventSourcing/eventStore.js', () => ({ default: {} }));

const { default: projectionManager } = await import('../src/eventSourcing/projectionManager.js');
const { toPrometheusText } = await import('../src/monitoring/metrics.js');

const makeEvent = (id, version, type = 'TestEvent') => ({
  id,
  aggregateId: 'agg-1',
  version,
  type,
  data: { value: id },
  timestamp: new Date().toISOString(),
});

describe('ProjectionManager poison-pill recovery', () => {
  let failOnType = null;

  beforeEach(() => {
    db._reset();
    projectionManager.parkedCounts.clear();
    failOnType = 'BadEvent';
    projectionManager.registerProjection('test-rebuild', (projection, event) => {
      if (event.type === failOnType) throw new Error('poison');
      if (!projection.applied) projection.applied = [];
      projection.applied.push(event.id);
      return projection;
    });
  });

  it('parks a failing event, keeps processing later events, and exposes parked metrics', async () => {
    const result = await projectionManager.project('test-rebuild', [
      makeEvent('e1', 1, 'BadEvent'),
      makeEvent('e2', 2, 'GoodEvent'),
    ]);

    expect(result.applied).toEqual(['e2']);
    expect(db._pills.size).toBe(1);
    const pill = [...db._pills.values()][0];
    expect(pill.status).toBe('QUARANTINED');
    expect(projectionManager.getParkedEventCounts()).toEqual({ 'test-rebuild': 1 });
    expect(toPrometheusText()).toContain('projection_parked_events{projection="test-rebuild"} 1');
  });

  it('reports affected projections in dry-run mode without writing', async () => {
    await projectionManager.project('test-rebuild', [makeEvent('e1', 1, 'BadEvent')]);
    db.eventProjection.upsert.mockClear();
    db.projectionPoisonPill.update.mockClear();

    const dry = await projectionManager.rebuildFromCheckpoint({ dryRun: true });

    expect(dry.dryRun).toBe(true);
    expect(dry.affectedProjections).toEqual(['test-rebuild']);
    expect(dry.projections[0].parkedEvents).toBe(1);
    expect(dry.resolved).toBe(0);
    expect(db.eventProjection.upsert).not.toHaveBeenCalled();
    expect(db.projectionPoisonPill.update).not.toHaveBeenCalled();
  });

  it('replays a parked event after the handler is fixed and advances the checkpoint', async () => {
    await projectionManager.project('test-rebuild', [
      makeEvent('e1', 1, 'BadEvent'),
      makeEvent('e2', 2, 'GoodEvent'),
    ]);

    failOnType = null;
    const result = await projectionManager.rebuildFromCheckpoint('test-rebuild');

    expect(result.resolved).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.remaining).toBe(0);

    const saved = db._projections.get('test-rebuild').data;
    expect(saved.applied).toEqual(['e2', 'e1']);
    expect([...db._pills.values()][0].status).toBe('RESOLVED');
    expect(projectionManager.getParkedEventCounts()).toEqual({});
  });

  it('bounds replay to batchSize and leaves the rest parked', async () => {
    await projectionManager.project('test-rebuild', [
      makeEvent('e1', 1, 'BadEvent'),
      makeEvent('e2', 1, 'BadEvent'),
      makeEvent('e3', 1, 'BadEvent'),
    ]);

    failOnType = null;
    const first = await projectionManager.rebuildFromCheckpoint('test-rebuild', { batchSize: 2 });
    expect(first.processed).toBe(2);
    expect(first.resolved).toBe(2);
    expect(first.remaining).toBe(1);

    const second = await projectionManager.rebuildFromCheckpoint('test-rebuild', { batchSize: 2 });
    expect(second.processed).toBe(1);
    expect(second.resolved).toBe(1);
    expect(second.remaining).toBe(0);
  });

  it('keeps the event parked when replay still fails', async () => {
    await projectionManager.project('test-rebuild', [makeEvent('e1', 1, 'BadEvent')]);

    const result = await projectionManager.rebuildFromCheckpoint('test-rebuild');
    expect(result.failed).toBe(1);
    expect(result.resolved).toBe(0);
    expect(result.remaining).toBe(1);
    expect([...db._pills.values()][0].status).toBe('QUARANTINED');
  });
});
