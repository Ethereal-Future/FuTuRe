import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import prisma from '../db/client.js';
import logger from '../config/logger.js';
import { incrementCounter, registerMetricProvider } from '../monitoring/metrics.js';
import { KeyedLock } from './keyedLock.js';
import eventStore from './eventStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECTIONS_DIR = path.join(__dirname, '../../data/projections');
/**
 * Projection Manager — stores and retrieves read-model projections in Postgres
 * via Prisma.  Replaces the old local-file approach that wrote per-projection
 * JSON files to backend/data/projections/ and was not visible to other process
 * instances.
 *
 * Migrated as part of Issue #1125.
 */

// Consecutive failures after which an event is treated as a poison pill.
export const MAX_PROJECTION_ATTEMPTS = 3;

const DEFAULT_REBUILD_BATCH_SIZE = 100;
const MAX_REBUILD_BATCH_SIZE = 1000;

function escapeMetricLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

class ProjectionManager {
  constructor() {
    this.projections = new Map();
    this.locks = new KeyedLock();
    this.parkedCounts = new Map();
  }

  async initialize() {
    await fs.mkdir(PROJECTIONS_DIR, { recursive: true });
    this.writeQueues = new Map();
  }

  registerProjection(name, handler) {
    this.projections.set(name, handler);
  }

  hasProjection(name) {
    return this.projections.has(name);
  }

  getProjectionNames() {
    return [...this.projections.keys()];
  }

  getHandler(name) {
    const handler = this.projections.get(name);
    if (!handler) {
      throw new Error(`Projection handler not found: ${name}`);
    }
    return handler;
  }

  /**
   * Folds events into a projection. Each projection records, per aggregate,
   * the last version (and event id) it applied, and events at or below that
   * version are skipped, so re-projecting or replaying events is a no-op
   * instead of applying them twice.
   */
  async applyEvents(name, handler, projection, events) {
    const applied = projection._applied ?? {};

    for (const event of events) {
      const last = applied[event.aggregateId];
      // Streams written before versions were store-assigned can repeat a
      // version, so an equal version only counts as seen if it is the same event.
      if (last && (event.version < last.version ||
          (event.version === last.version && event.id === last.eventId))) {
        continue;
      }

      const result = this.applyWithRetry(handler, projection, event);
      if (result.ok) {
        projection = result.projection;
        applied[event.aggregateId] = { version: event.version, eventId: event.id };
        continue;
      }

      // Poison pill: quarantine it and skip it so the healthy events behind it
      // keep flowing. It is left out of the checkpoint so rebuild-from-checkpoint
      // can replay it once the cause is fixed.
      await this.quarantine(name, event, result.error, result.retryCount);
    }

    projection._applied = applied;
    return projection;
  }

  /**
   * Apply `handler` to `event`, retrying up to MAX_PROJECTION_ATTEMPTS times.
   * Each attempt runs against a fresh copy of the projection so a handler that
   * throws midway through mutating state can't leave it half-applied.
   */
  applyWithRetry(handler, projection, event) {
    let lastError;
    for (let attempt = 1; attempt <= MAX_PROJECTION_ATTEMPTS; attempt++) {
      try {
        return { ok: true, projection: handler(structuredClone(projection), event) };
      } catch (error) {
        lastError = error;
        event.retryCount = attempt;
      }
    }
    return { ok: false, error: lastError, retryCount: MAX_PROJECTION_ATTEMPTS };
  }

  async quarantine(name, event, error, retryCount) {
    logger.error('Poison-pill event quarantined', {
      severity: 'fatal',
      projection: name,
      event,
      error: { message: error?.message, stack: error?.stack },
    });
    incrementCounter('projection_poison_pill_quarantined_total');

    const record = {
      aggregateId: String(event?.aggregateId ?? 'unknown'),
      eventType: String(event?.type ?? 'unknown'),
      event: JSON.parse(JSON.stringify(event ?? null)),
      errorMessage: String(error?.message ?? error),
      errorStack: error?.stack ?? null,
      retryCount,
      status: 'QUARANTINED',
      resolvedAt: null,
    };

    try {
      await prisma.projectionPoisonPill.upsert({
        where: { projectionName_eventId: { projectionName: name, eventId: String(event?.id) } },
        create: { projectionName: name, eventId: String(event?.id), ...record },
        update: record,
      });
      const refreshed = await this.refreshParkedEventCounts();
      if (!refreshed) this.adjustParkedCount(name, 1);
    } catch (dbError) {
      // Never let the quarantine store itself stall the pipeline; the fatal log
      // above carries the full event so it can still be recovered by hand.
      logger.error('Failed to persist poison-pill event', {
        projection: name,
        eventId: event?.id,
        error: dbError.message,
      });
    }
  }

  adjustParkedCount(name, delta) {
    const next = Math.max(0, (this.parkedCounts.get(name) ?? 0) + delta);
    if (next === 0) this.parkedCounts.delete(name);
    else this.parkedCounts.set(name, next);
  }

  getParkedEventCounts() {
    return Object.fromEntries(this.parkedCounts);
  }

  /**
   * Refresh the per-projection parked-event gauge from durable storage.
   * Returns false when the underlying store cannot provide grouped counts so
   * callers can fall back to their in-memory adjustment.
   */
  async refreshParkedEventCounts() {
    try {
      const rows = await prisma.projectionPoisonPill.groupBy({
        by: ['projectionName'],
        where: { status: 'QUARANTINED' },
        _count: { id: true },
      });
      if (!Array.isArray(rows)) return false;
      this.parkedCounts.clear();
      for (const row of rows) {
        const count = row?._count?.id ?? row?._count?._all ?? 0;
        if (count > 0) this.parkedCounts.set(row.projectionName, count);
      }
      return true;
    } catch (error) {
      logger.debug('Failed to refresh parked poison-pill counts', { error: error.message });
      return false;
    }
  }

  async countParkedEvents(where) {
    if (typeof prisma.projectionPoisonPill.count === 'function') {
      return prisma.projectionPoisonPill.count({ where });
    }
    const rows = await prisma.projectionPoisonPill.findMany({ where });
    return rows.length;
  }

  async listPoisonPills({ status = 'QUARANTINED', limit = 100 } = {}) {
    const pills = await prisma.projectionPoisonPill.findMany({
      where: status ? { status } : {},
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 1000),
    });
    if (status === 'QUARANTINED') await this.refreshParkedEventCounts();
    return pills;
  }

  /**
   * Apply a parked event to a projection and advance its per-aggregate
   * checkpoint without ever moving the checkpoint backwards.
   */
  applyParkedEvent(handler, projection, event) {
    const updated = handler(structuredClone(projection), event);
    const applied = { ...(projection._applied ?? updated._applied ?? {}) };
    if (event.aggregateId !== undefined) {
      const last = applied[event.aggregateId];
      if (!last || (event.version ?? 0) >= (last.version ?? 0)) {
        applied[event.aggregateId] = { version: event.version, eventId: event.id };
      }
    }
    updated._applied = applied;
    return updated;
  }

  preparePoisonPillEvent(pill, repairedData) {
    const event = { ...pill.event };
    delete event.retryCount;
    if (repairedData !== undefined) event.data = repairedData;
    return event;
  }

  /**
   * Re-run a quarantined event through its projection. `repairedData`, when
   * given, replaces the event's `data` payload before replay.
   * @returns {Promise<{ resolved: boolean, pill: object, error?: string }>}
   */
  async retryPoisonPill(id, repairedData) {
    const pill = await prisma.projectionPoisonPill.findUnique({ where: { id } });
    if (!pill) {
      const err = new Error('Poison-pill event not found');
      err.code = 'NOT_FOUND';
      throw err;
    }
    if (pill.status === 'RESOLVED') {
      return { resolved: true, pill };
    }

    const handler = this.projections.get(pill.projectionName);
    if (!handler) {
      throw new Error(`Projection handler not found: ${pill.projectionName}`);
    }

    return this.locks.run(pill.projectionName, async () => {
      const event = this.preparePoisonPillEvent(pill, repairedData);
      const projection = await this.loadProjection(pill.projectionName) || {};
      try {
        const updated = this.applyParkedEvent(handler, projection, event);
        await this.saveProjection(pill.projectionName, updated);
      } catch (error) {
        const failed = await prisma.projectionPoisonPill.update({
          where: { id },
          data: {
            event,
            errorMessage: error.message,
            errorStack: error.stack ?? null,
            retryCount: { increment: 1 },
          },
        });
        return { resolved: false, pill: failed, error: error.message };
      }

      const resolved = await prisma.projectionPoisonPill.update({
        where: { id },
        data: { event, status: 'RESOLVED', resolvedAt: new Date() },
      });
      const refreshed = await this.refreshParkedEventCounts();
      if (!refreshed) this.adjustParkedCount(pill.projectionName, -1);
      logger.info('Poison-pill event replayed', { id, projection: pill.projectionName, eventId: pill.eventId });
      return { resolved: true, pill: resolved };
    });
  }

  /**
   * Replay quarantined (parked) events from each projection's saved checkpoint.
   * With `dryRun`, reports affected projections and counts without writing.
   * `batchSize` bounds how many parked events are replayed per projection.
   *
   * @param {string|object} [name] projection name, or an options object
   * @param {{ dryRun?: boolean, batchSize?: number, limit?: number }} [options]
   */
  async rebuildFromCheckpoint(name, options = {}) {
    if (name && typeof name === 'object') {
      options = name;
      name = options.name ?? options.projection ?? null;
    }
    const dryRun = Boolean(options.dryRun);
    const requestedBatch = parseInt(options.batchSize ?? options.limit ?? DEFAULT_REBUILD_BATCH_SIZE, 10);
    const batchSize = Number.isFinite(requestedBatch)
      ? Math.min(Math.max(requestedBatch, 1), MAX_REBUILD_BATCH_SIZE)
      : DEFAULT_REBUILD_BATCH_SIZE;

    let projectionNames;
    if (name) {
      if (!dryRun) this.getHandler(name);
      projectionNames = [name];
    } else {
      let rows = null;
      try {
        rows = await prisma.projectionPoisonPill.groupBy({
          by: ['projectionName'],
          where: { status: 'QUARANTINED' },
          _count: { id: true },
        });
      } catch {
        rows = null;
      }
      if (Array.isArray(rows) && rows.length > 0) {
        projectionNames = rows.map((row) => row.projectionName);
      } else {
        const pills = await prisma.projectionPoisonPill.findMany({
          where: { status: 'QUARANTINED' },
          select: { projectionName: true },
        });
        projectionNames = [...new Set((pills ?? []).map((pill) => pill.projectionName))];
      }
    }

    const projections = [];
    const errors = [];
    let processed = 0;
    let resolved = 0;
    let failed = 0;
    let remaining = 0;

    for (const projectionName of projectionNames) {
      const where = { projectionName, status: 'QUARANTINED' };
      const outcome = await this.locks.run(projectionName, async () => {
        const parkedEvents = await this.countParkedEvents(where);
        if (dryRun) {
          return { name: projectionName, projectionName, parkedEvents, processed: 0, resolved: 0, failed: 0, remaining: parkedEvents };
        }

        const handler = this.getHandler(projectionName);
        const pills = await prisma.projectionPoisonPill.findMany({
          where,
          orderBy: { createdAt: 'asc' },
          take: batchSize,
        });

        let projection = await this.loadProjection(projectionName) || {};
        let changed = false;
        let localProcessed = 0;
        let localResolved = 0;
        let localFailed = 0;

        for (const pill of pills ?? []) {
          localProcessed++;
          const event = this.preparePoisonPillEvent(pill);
          try {
            projection = this.applyParkedEvent(handler, projection, event);
            changed = true;
            await prisma.projectionPoisonPill.update({
              where: { id: pill.id },
              data: { event, status: 'RESOLVED', resolvedAt: new Date() },
            });
            localResolved++;
          } catch (error) {
            localFailed++;
            errors.push({ projection: projectionName, poisonPillId: pill.id, eventId: pill.eventId, error: error.message });
            await prisma.projectionPoisonPill.update({
              where: { id: pill.id },
              data: {
                errorMessage: error.message,
                errorStack: error.stack ?? null,
                retryCount: { increment: 1 },
              },
            });
          }
        }

        if (changed) await this.saveProjection(projectionName, projection);
        const refreshed = await this.refreshParkedEventCounts();
        if (!refreshed && localResolved > 0) this.adjustParkedCount(projectionName, -localResolved);

        return {
          name: projectionName,
          projectionName,
          parkedEvents,
          processed: localProcessed,
          resolved: localResolved,
          failed: localFailed,
          remaining: Math.max(0, parkedEvents - localResolved),
        };
      });

      processed += outcome.processed;
      resolved += outcome.resolved;
      failed += outcome.failed;
      remaining += outcome.remaining;
      projections.push({
        ...outcome,
        projection: outcome.name,
        parked: outcome.parkedEvents,
      });
    }

    const affected = projections
      .filter((entry) => entry.parkedEvents > 0)
      .map((entry) => entry.name);

    if (dryRun) {
      await this.refreshParkedEventCounts();
    }

    return {
      dryRun,
      batchSize,
      affected,
      affectedProjections: affected,
      projections,
      processed,
      resolved,
      failed,
      remaining,
      errors,
    };
  }

  async project(name, events) {
    const handler = this.getHandler(name);

    // Serialize load-apply-save per projection so concurrent publishes for
    // different aggregates don't overwrite each other's updates.
    return this.locks.run(name, async () => {
      const projection = await this.applyEvents(name, handler, await this.loadProjection(name) || {}, events);
      await this.saveProjection(name, projection);
      return projection;
    });
  }

  /**
   * Discards a projection's state and rebuilds it by folding every stored
   * event, in order, into an empty projection.
   */
  async rebuildFromGenesis(name) {
    const handler = this.getHandler(name);

    return this.locks.run(name, async () => {
      const events = await eventStore.readAllEvents();
      const projection = await this.applyEvents(name, handler, {}, events);
      await this.saveProjection(name, projection);
      return projection;
    });
  }

  async saveProjection(name, data) {
    await prisma.eventProjection.upsert({
      where: { name },
      update: { data, updatedAt: new Date() },
      create: { name, data },
    });
  }

  async loadProjection(name) {
    const record = await prisma.eventProjection.findUnique({ where: { name } });
    return record?.data ?? null;
  }

  async getProjection(name) {
    return this.loadProjection(name);
  }
}

// ── Default projections ────────────────────────────────────────────────────────

const projectionManager = new ProjectionManager();

registerMetricProvider((lines) => {
  if (projectionManager.parkedCounts.size === 0) return;
  lines.push('# HELP projection_parked_events Number of quarantined poison-pill events currently parked per projection');
  lines.push('# TYPE projection_parked_events gauge');
  for (const [projection, count] of projectionManager.parkedCounts) {
    lines.push(`projection_parked_events{projection="${escapeMetricLabel(projection)}"} ${count}`);
  }
});

projectionManager.registerProjection('account-summary', (projection, event) => {
  if (!projection.accounts) projection.accounts = {};

  switch (event.type) {
    case 'AccountCreated':
      projection.accounts[event.aggregateId] = {
        publicKey: event.data.publicKey,
        createdAt: event.timestamp,
        status: 'created',
      };
      break;

    case 'AccountFunded':
      if (projection.accounts[event.aggregateId]) {
        projection.accounts[event.aggregateId].status = 'funded';
        projection.accounts[event.aggregateId].fundedAt = event.timestamp;
      }
      break;

    case 'BalanceChecked':
      if (projection.accounts[event.aggregateId]) {
        projection.accounts[event.aggregateId].lastBalance = event.data.balances;
        projection.accounts[event.aggregateId].lastBalanceCheck = event.timestamp;
      }
      break;
  }

  return projection;
});

projectionManager.registerProjection('payment-history', (projection, event) => {
  if (!projection.payments) projection.payments = [];

  if (event.type === 'PaymentSent') {
    projection.payments.push({
      aggregateId: event.aggregateId,
      destination: event.data.destination,
      amount: event.data.amount,
      asset: event.data.asset,
      hash: event.data.hash,
      feeBump: event.data.feeBump,
      memoType: event.data.memoType,
      timestamp: event.timestamp,
    });
  }

  return projection;
});

export default projectionManager;
