/**
 * Event Store — durable, cross-instance implementation backed by Postgres via
 * Prisma. Replaces the old local-file JSONL approach that stored events under
 * backend/data/events/ and was not visible to other process instances.
 *
 * Migrated as part of Issue #1125.
 *
 * Every event is stamped with the schema version it was written in
 * (`metadata.schemaVersion`) and is upcast to the latest schema on read (#1359),
 * so stored rows are never rewritten.
 */
import prisma from '../db/client.js';
import logger from '../config/logger.js';
import eventSerializer from './eventSerializer.js';
import { KeyedLock } from './keyedLock.js';

/** Take an aggregate snapshot every N events (#1362). */
export const SNAPSHOT_INTERVAL = parseInt(process.env.EVENT_SNAPSHOT_INTERVAL, 10) || 500;

export const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 1000;

export class ConcurrencyError extends Error {
  constructor(aggregateId, expectedVersion, actualVersion) {
    super(
      `Concurrency conflict on aggregate ${aggregateId}: ` +
        `expected version ${expectedVersion}, actual version ${actualVersion}`,
    );
    this.name = 'ConcurrencyError';
    this.code = 'CONCURRENCY_CONFLICT';
    this.aggregateId = aggregateId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

function toEvent(record) {
  const { schemaVersion, ...metadata } = record.metadata ?? {};
  return eventSerializer.deserializeEvent({
    id: record.id,
    aggregateId: record.aggregateId,
    type: record.eventType,
    data: record.payload,
    version: record.version,
    // Rows written before schema versions were persisted are v1.
    schemaVersion: schemaVersion ?? 1,
    timestamp: record.createdAt.toISOString(),
    metadata,
  });
}

function isUniqueConstraintError(error) {
  // Prisma P2002 (unique constraint failed) and raw Postgres 23505
  // (unique_violation). Both mean another writer already claimed the version.
  return error?.code === 'P2002' || error?.code === '23505';
}

async function readLatestVersion(client, aggregateId) {
  if (typeof client.eventStore?.aggregate === 'function') {
    const latest = await client.eventStore.aggregate({
      where: { aggregateId },
      _max: { version: true },
    });
    return latest?._max?.version ?? 0;
  }

  if (typeof client.eventStore?.findFirst === 'function') {
    const latest = await client.eventStore.findFirst({
      where: { aggregateId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    return latest?.version ?? 0;
  }

  return 0;
}

export function clampLimit(limit) {
  const n = parseInt(limit, 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_PAGE_SIZE;
  return Math.min(n, MAX_PAGE_SIZE);
}

class EventStore {
  constructor() {
    this.events = [];
    this.initialized = false;
    this.locks = new KeyedLock();
  }

  async initialize() {
    this.initialized = true;
  }

  /**
   * Runs fn while holding the in-process write lock for an aggregate's stream.
   */
  withAggregateLock(aggregateId, fn) {
    return this.locks.run(aggregateId, fn);
  }

  /**
   * Return the version of the latest event in an aggregate's stream, or 0 when
   * the stream has no events.
   * @param {string} aggregateId
   * @returns {Promise<number>}
   */
  async getCurrentVersion(aggregateId) {
    if (!this.initialized) await this.initialize();
    return readLatestVersion(prisma, aggregateId);
  }

  /**
   * Append a new event for an aggregate.
   *
   * The aggregate version is assigned here as (latest version + 1) inside a
   * transaction that holds a per-aggregate advisory lock, so versions form a
   * gap-free sequence that replay and snapshotting can rely on. Any
   * `event.version` supplied by the caller is ignored.
   *
   * When `expectedVersion` is given, the stream must currently be at exactly
   * that version (0 for a new stream). Otherwise the append is rejected with a
   * ConcurrencyError so the caller can reload state and retry. The unique
   * constraint on (aggregateId, version) is the final guard against two
   * concurrent writers claiming the same version; a violation is mapped to the
   * same typed ConcurrencyError.
   *
   * @param {string} aggregateId
   * @param {{ type: string, data: object, metadata?: object }} event
   * @param {number|null} [expectedVersion] stream version the caller read
   * @returns {Promise<object>} the persisted event, in its latest schema shape
   * @throws {ConcurrencyError} when the stream is not at `expectedVersion`
   */
  async append(aggregateId, event, expectedVersion) {
    if (!this.initialized) await this.initialize();

    if (
      expectedVersion !== undefined &&
      expectedVersion !== null &&
      (!Number.isInteger(expectedVersion) || expectedVersion < 0)
    ) {
      throw new TypeError('expectedVersion must be a non-negative integer');
    }

    const schemaVersion = eventSerializer.currentVersion(event.type);
    const metadata = { ...(event.metadata ?? {}) };
    if (schemaVersion !== undefined) metadata.schemaVersion = schemaVersion;

    // Reject payloads that would fail validation on read before they become
    // an immutable part of the log. Validation errors never become a
    // ConcurrencyError, so callers can tell the two apart.
    eventSerializer.deserializeEvent({ type: event.type, data: event.data ?? {}, schemaVersion });

    const appendInTransaction = async (tx) => {
      if (typeof tx.$queryRaw === 'function') {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${aggregateId}))::text`;
      }

      const currentVersion = await readLatestVersion(tx, aggregateId);
      if (
        expectedVersion !== undefined &&
        expectedVersion !== null &&
        expectedVersion !== currentVersion
      ) {
        throw new ConcurrencyError(aggregateId, expectedVersion, currentVersion);
      }

      return tx.eventStore.create({
        data: {
          aggregateId,
          eventType: event.type,
          payload: event.data ?? {},
          version: currentVersion + 1,
          metadata,
        },
      });
    };

    return this.withAggregateLock(aggregateId, async () => {
      let record;
      try {
        record =
          typeof prisma.$transaction === 'function'
            ? await prisma.$transaction(appendInTransaction)
            : await appendInTransaction(prisma);
      } catch (error) {
        if (error instanceof ConcurrencyError) throw error;
        if (!isUniqueConstraintError(error)) throw error;

        const expected = expectedVersion ?? null;
        let actualVersion = expected !== null ? expected + 1 : null;
        try {
          actualVersion = Math.max(
            actualVersion ?? 0,
            await readLatestVersion(prisma, aggregateId),
          );
        } catch {
          // Best effort: the conflict itself is already known.
        }
        throw new ConcurrencyError(aggregateId, expected, actualVersion);
      }

      if (record.version % SNAPSHOT_INTERVAL === 0) {
        await this.takeSnapshot(aggregateId, record.version);
      }

      return toEvent(record);
    });
  }

  /**
   * Snapshot failures must not fail the append (the event is already
   * committed); the next interval will try again.
   */
  async takeSnapshot(aggregateId, version) {
    try {
      // Imported lazily: eventReplayer depends on this module.
      const { default: eventReplayer } = await import('./eventReplayer.js');
      await eventReplayer.createSnapshot(aggregateId, version);
    } catch (error) {
      logger.warn('Failed to create aggregate snapshot', {
        aggregateId,
        version,
        error: error.message,
      });
    }
  }

  /**
   * Fetch one bounded page of an aggregate's events, oldest first.
   * Passing a numeric `fromVersion` or no second argument keeps the legacy
   * array return shape used by replay callers.
   * @param {string} aggregateId
   * @param {object|number} [optionsOrFromVersion]
   * @param {number|null} [toVersion] - inclusive upper bound (legacy numeric mode)
   * @returns {Promise<{ events: object[], nextCursor: string|null }|object[]>}
   */
  async getEvents(aggregateId, optionsOrFromVersion, toVersion = null) {
    if (!this.initialized) await this.initialize();

    if (optionsOrFromVersion === undefined || typeof optionsOrFromVersion === 'number') {
      const fromVersion = optionsOrFromVersion ?? 0;
      const version = { gt: fromVersion };
      if (toVersion != null) version.lte = toVersion;

      const records = await prisma.eventStore.findMany({
        where: { aggregateId, version },
        orderBy: [{ version: 'asc' }, { createdAt: 'asc' }],
      });

      return records.map(toEvent);
    }

    const options = optionsOrFromVersion ?? {};
    const { fromVersion = 0, cursor = null } = options;
    const limit = clampLimit(options.limit);

    const events = [];
    let hasMore = false;
    for await (const event of this.streamEvents(aggregateId, { fromVersion, cursor })) {
      if (events.length === limit) {
        hasMore = true;
        break;
      }
      events.push(event);
    }

    return {
      events,
      nextCursor: hasMore ? events[events.length - 1].id : null,
    };
  }

  /**
   * Iterate over an aggregate's events one at a time, oldest first.
   * @param {string} aggregateId
   * @param {object} [options]
   * @param {number} [options.fromVersion=0]
   * @param {string|null} [options.cursor] - Resume after the event with this id
   */
  async *streamEvents(aggregateId, { fromVersion = 0, cursor = null } = {}) {
    if (!this.initialized) await this.initialize();

    let afterVersion = fromVersion;
    if (cursor) {
      const cursorRecord = await prisma.eventStore.findFirst({
        where: { id: cursor, aggregateId },
        select: { version: true },
      });
      if (cursorRecord) afterVersion = Math.max(afterVersion, cursorRecord.version);
    }

    const records = await prisma.eventStore.findMany({
      where: { aggregateId, version: { gt: afterVersion } },
      orderBy: [{ version: 'asc' }, { createdAt: 'asc' }],
    });

    for (const record of records) {
      yield toEvent(record);
    }
  }

  /**
   * Every stored event across all aggregates, ordered by timestamp and, within
   * an aggregate, by version.
   * @returns {Promise<object[]>}
   */
  async readAllEvents() {
    if (!this.initialized) await this.initialize();

    const records = await prisma.eventStore.findMany({
      orderBy: [{ createdAt: 'asc' }, { version: 'asc' }],
    });

    return records.map(toEvent);
  }

  /**
   * Retrieve a paginated, time-ordered view of all events across all aggregates.
   * @param {number} [limit=1000]
   * @param {number} [offset=0]
   * @returns {Promise<object[]>}
   */
  async getAllEvents(limit = 1000, offset = 0) {
    if (!this.initialized) await this.initialize();

    const records = await prisma.eventStore.findMany({
      orderBy: { createdAt: 'asc' },
      take: limit,
      skip: offset,
    });

    return records.map(toEvent);
  }

  /**
   * Persist an aggregate snapshot at a given version. Snapshots are kept per
   * version; re-saving the same version overwrites it.
   * @param {string} aggregateId
   * @param {object} state
   * @param {number} version
   * @param {number} [reducerVersion=1]  version of the fold logic that produced `state`
   */
  async saveSnapshot(aggregateId, state, version, reducerVersion = 1) {
    await prisma.eventSnapshot.upsert({
      where: { aggregateId_version: { aggregateId, version } },
      update: { state, reducerVersion },
      create: { aggregateId, state, version, reducerVersion },
    });
  }

  /**
   * Load the most recent snapshot for an aggregate.
   * @param {string} aggregateId
   * @param {{ maxVersion?: number|null, reducerVersion?: number }} [options]
   *   `maxVersion` limits the search to snapshots at or below that version;
   *   `reducerVersion` ignores snapshots produced by different fold logic.
   * @returns {Promise<object|null>}
   */
  async getSnapshot(aggregateId, { maxVersion = null, reducerVersion } = {}) {
    const where = { aggregateId };
    if (maxVersion != null) where.version = { lte: maxVersion };
    if (reducerVersion !== undefined) where.reducerVersion = reducerVersion;

    const record = await prisma.eventSnapshot.findFirst({
      where,
      orderBy: { version: 'desc' },
    });
    if (!record) return null;

    return {
      aggregateId: record.aggregateId,
      state: record.state,
      version: record.version,
      timestamp: record.updatedAt.toISOString(),
    };
  }
}

export default new EventStore();
