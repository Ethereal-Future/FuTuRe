import crypto from 'crypto';
import eventStore from './eventStore.js';
import logger from '../config/logger.js';

/**
 * Bump whenever `applyEvent` changes how state is folded. Snapshots taken by an
 * older reducer are then ignored and the aggregate is rebuilt from events.
 */
export const REDUCER_VERSION = 1;

/** Hash algorithm recorded with every snapshot written by this replayer. */
export const SNAPSHOT_HASH_ALGORITHM = 'sha256';

/** Raised internally when a stored snapshot fails its integrity check. */
export class SnapshotIntegrityError extends Error {
  constructor(aggregateId, version, reason) {
    super(`Snapshot for ${aggregateId} at version ${version} rejected: ${reason}`);
    this.name = 'SnapshotIntegrityError';
    this.code = 'SNAPSHOT_INTEGRITY';
    this.aggregateId = aggregateId;
    this.version = version;
  }
}

/** JSON with object keys sorted, so equal state always hashes the same. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/**
 * Hash binding a snapshot's state to its aggregate, event version and reducer
 * version, so a snapshot copied to another aggregate or version also fails.
 */
export function snapshotHash(aggregateId, version, reducerVersion, state) {
  return crypto
    .createHash(SNAPSHOT_HASH_ALGORITHM)
    .update(canonicalJson({ aggregateId, version, reducerVersion, state }))
    .digest('hex');
}

/** Wrap folded state with its integrity hash for storage. */
export function sealSnapshot(aggregateId, version, state, reducerVersion = REDUCER_VERSION) {
  return {
    state,
    integrity: {
      algorithm: SNAPSHOT_HASH_ALGORITHM,
      hash: snapshotHash(aggregateId, version, reducerVersion, state),
    },
  };
}

/**
 * Verify a stored snapshot and return its folded state.
 * @throws {SnapshotIntegrityError} when the snapshot has no integrity record,
 *   an unknown algorithm, or a hash that does not match its contents.
 */
export function openSnapshot(snapshot, reducerVersion = REDUCER_VERSION) {
  const { aggregateId, version } = snapshot;
  const sealed = snapshot.state;
  if (!Number.isInteger(version) || version < 0) {
    throw new SnapshotIntegrityError(aggregateId, version, 'invalid version');
  }
  if (!sealed || typeof sealed !== 'object' || !sealed.integrity || !('state' in sealed)) {
    throw new SnapshotIntegrityError(aggregateId, version, 'missing integrity hash');
  }
  if (sealed.integrity.algorithm !== SNAPSHOT_HASH_ALGORITHM) {
    throw new SnapshotIntegrityError(
      aggregateId,
      version,
      `unsupported hash algorithm ${String(sealed.integrity.algorithm)}`,
    );
  }
  const expected = snapshotHash(aggregateId, version, reducerVersion, sealed.state);
  const actual = String(sealed.integrity.hash ?? '');
  const matches =
    actual.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
  if (!matches) {
    throw new SnapshotIntegrityError(aggregateId, version, 'hash mismatch');
  }
  return sealed.state;
}

export class EventReplayer {
  /**
   * @param {object} [options]
   * @param {object} [options.store] - event store; defaults to the shared one
   * @param {object} [options.log] - logger with a `warn` method
   */
  constructor({ store = eventStore, log = logger } = {}) {
    this.store = store;
    this.log = log;
  }

  /**
   * Rebuild aggregate state from the latest valid snapshot at or below
   * `toVersion` plus only the events recorded after it (#1362, #1876).
   *
   * - Events at or below the snapshot version are already folded into the
   *   snapshot and are never applied again.
   * - With no usable snapshot, replay starts from version 0.
   * - A snapshot whose integrity hash does not match is rejected and the
   *   aggregate is rebuilt from version 0.
   */
  async replay(aggregateId, toVersion = null) {
    const { state } = await this.replayWithVersion(aggregateId, toVersion);
    return state;
  }

  /**
   * Like {@link replay}, but also reports the last version folded into the
   * state and where replay started.
   * @returns {Promise<{ state: object, version: number, fromVersion: number, snapshotUsed: boolean }>}
   */
  async replayWithVersion(aggregateId, toVersion = null) {
    const limit = toVersion == null ? null : Number(toVersion);
    const base = await this.loadSnapshot(aggregateId, limit);

    let state = base.state;
    let version = base.version;
    for await (const event of this.eventsAfter(aggregateId, base.version, limit)) {
      // Defensive boundary check: never re-apply an event already in the
      // snapshot, even if the store returns it, and never pass `toVersion`.
      if (!(event.version > version)) continue;
      if (limit != null && event.version > limit) break;
      state = this.applyEvent(state, event);
      version = event.version;
    }

    return { state, version, fromVersion: base.version, snapshotUsed: base.snapshotUsed };
  }

  /**
   * Latest verified snapshot at or below `maxVersion`, or an empty state at
   * version 0 when none exists or the stored one is corrupted.
   */
  async loadSnapshot(aggregateId, maxVersion = null) {
    const empty = { state: {}, version: 0, snapshotUsed: false };
    const snapshot = await this.store.getSnapshot(aggregateId, {
      maxVersion,
      reducerVersion: REDUCER_VERSION,
    });
    if (!snapshot) return empty;

    try {
      const state = openSnapshot({ ...snapshot, aggregateId }, REDUCER_VERSION);
      if (maxVersion != null && snapshot.version > maxVersion) return empty;
      return { state, version: snapshot.version, snapshotUsed: true };
    } catch (error) {
      if (!(error instanceof SnapshotIntegrityError)) throw error;
      this.log?.warn?.('Rejected aggregate snapshot; replaying from version 0', {
        aggregateId,
        version: snapshot.version,
        reason: error.message,
      });
      return empty;
    }
  }

  /**
   * Events with version > `fromVersion` (and <= `toVersion` when given), in
   * version order. Uses the store's streaming reader when it has one.
   */
  async *eventsAfter(aggregateId, fromVersion, toVersion = null) {
    if (typeof this.store.streamEvents === 'function') {
      yield* this.store.streamEvents(aggregateId, { fromVersion });
      return;
    }
    const result = await this.store.getEvents(aggregateId, fromVersion, toVersion);
    const events = Array.isArray(result) ? result : (result?.events ?? []);
    yield* [...events].sort((a, b) => a.version - b.version);
  }

  /**
   * Fold the aggregate up to `version` and persist the result as a sealed
   * snapshot at the last version actually folded in.
   */
  async createSnapshot(aggregateId, version) {
    const { state, version: folded } = await this.replayWithVersion(aggregateId, version);
    if (folded > 0) {
      await this.store.saveSnapshot(
        aggregateId,
        sealSnapshot(aggregateId, folded, state),
        folded,
        REDUCER_VERSION,
      );
    }
    return state;
  }

  applyEvent(state, event) {
    switch (event.type) {
      case 'AccountCreated':
        return {
          ...state,
          publicKey: event.data.publicKey,
          secretKey: event.data.secretKey,
          createdAt: event.timestamp
        };

      case 'AccountFunded':
        return {
          ...state,
          funded: true,
          fundedAt: event.timestamp
        };

      case 'BalanceChecked':
        return {
          ...state,
          lastBalance: event.data.balances,
          lastBalanceCheck: event.timestamp
        };

      case 'PaymentSent':
        return {
          ...state,
          lastPayment: {
            destination: event.data.destination,
            amount: event.data.amount,
            hash: event.data.hash,
            asset: event.data.asset,
            feeBump: event.data.feeBump,
            memoType: event.data.memoType,
            timestamp: event.timestamp
          }
        };

      default:
        return state;
    }
  }

  async replayToPoint(aggregateId, timestamp) {
    const point = new Date(timestamp);
    let state = {};
    for await (const event of this.eventsAfter(aggregateId, 0)) {
      if (new Date(event.timestamp) > point) continue;
      state = this.applyEvent(state, event);
    }
    return state;
  }
}

export default new EventReplayer();
