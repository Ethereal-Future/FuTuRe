import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchAccountSequence, getLastKnownSequence } from '../api/accountSequence.js';

const DB_NAME = 'stellar-offline';
const STORE = 'pending-transactions';

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () =>
      req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const byQueueOrder = (a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0) || a.id - b.id;

/** Run `work(store)` in one readwrite transaction and wait for it to commit. */
async function writeStore(work) {
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    work(tx.objectStore(STORE));
  });
}

/** All queued items, oldest first. */
async function readItems() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
    req.onsuccess = () => resolve([...(req.result ?? [])].sort(byQueueOrder));
    req.onerror = () => reject(req.error);
  });
}

const isTracked = (item) => Boolean(item.sourceAccount) && item.expectedSequence != null;

const trackedFor = (items, account) =>
  items.filter((item) => isTracked(item) && item.sourceAccount === account);

/**
 * Sequence a new item should find on the ledger: one past the last item already
 * queued for the account, or the last known sequence if that is further ahead.
 */
function nextExpectedSequence(items, account, lastKnownSequence) {
  return trackedFor(items, account)
    .reduce((next, item) => {
      const afterItem = BigInt(item.expectedSequence) + 1n;
      return afterItem > next ? afterItem : next;
    }, BigInt(lastKnownSequence))
    .toString();
}

/** Ids of items that cannot be replayed in order from `currentSequence`. */
function findStaleIds(items, currentSequence) {
  let cursor = currentSequence;
  const stale = [];
  for (const item of items) {
    if (BigInt(item.expectedSequence) === cursor) cursor += 1n;
    else stale.push(item.id);
  }
  return stale;
}

function isBadSequenceError(err) {
  return `${err?.message ?? ''} ${JSON.stringify(err?.response?.data ?? '')}`.includes(
    'tx_bad_seq',
  );
}

/**
 * Queue a payment intent for later replay when back online.
 * Only stores the intent and public account/sequence data — never the secret key.
 *
 * Each item records the account sequence it expects to find on the ledger. Replay
 * re-fetches the live sequence first; if it has moved on (e.g. another device sent
 * a payment) nothing more is sent for that account and `sequenceDrift` is set until
 * the user calls `resignDrifted` or `discardStale`. Items queued without a known
 * sequence cannot be checked and are replayed as-is.
 *
 * @param {object} [options]
 * @param {function} [options.replayFn] - Called with each pending item on reconnect.
 *   Receives the payment intent object. Should throw on failure.
 * @param {function} [options.fetchSequence] - Resolves an account's live sequence.
 *
 * @returns {{ queue, dequeue, replayAll, pendingItems, pendingCount, notifications,
 *   dismissNotification, sequenceDrift, resignDrifted, discardStale }}
 */
export function useOfflineQueue({ replayFn, fetchSequence = fetchAccountSequence } = {}) {
  const [pendingItems, setPendingItems] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [sequenceDrift, setSequenceDrift] = useState(null);

  // Keep stable refs so the online listener doesn't need to be re-registered
  // on every render.
  const replayFnRef = useRef(replayFn);
  const fetchSequenceRef = useRef(fetchSequence);
  const pendingItemsRef = useRef(pendingItems);
  const replayingRef = useRef(false);
  useEffect(() => {
    replayFnRef.current = replayFn;
  }, [replayFn]);
  useEffect(() => {
    fetchSequenceRef.current = fetchSequence;
  }, [fetchSequence]);
  useEffect(() => {
    pendingItemsRef.current = pendingItems;
  }, [pendingItems]);

  const refresh = useCallback(async () => {
    try {
      setPendingItems(await readItems());
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const queue = useCallback(
    async ({ destination, amount, assetCode, sourceAccount, lastKnownSequence }) => {
      const intent = { destination, amount, assetCode, queuedAt: Date.now() };
      const baseline =
        lastKnownSequence ?? (sourceAccount ? getLastKnownSequence(sourceAccount) : null);

      await writeStore((store) => {
        if (!sourceAccount || baseline == null) {
          store.add(intent);
          return;
        }
        // Read and add in one transaction so concurrent calls can't claim the
        // same sequence.
        const req = store.getAll();
        req.onsuccess = () => {
          const expectedSequence = nextExpectedSequence(req.result ?? [], sourceAccount, baseline);
          store.add({ ...intent, sourceAccount, expectedSequence });
        };
      });
      refresh();
      if ('serviceWorker' in navigator && 'SyncManager' in window) {
        const reg = await navigator.serviceWorker.ready;
        await reg.sync.register('sync-transactions').catch(() => {});
      }
    },
    [refresh],
  );

  const dequeue = useCallback(
    async (id) => {
      await writeStore((store) => store.delete(id));
      refresh();
    },
    [refresh],
  );

  const notify = useCallback((notification) => {
    setNotifications((prev) => [...prev.filter((n) => n.id !== notification.id), notification]);
  }, []);

  /**
   * Replay pending items oldest first.
   * @returns {Promise<{ sent: number, failed: number, drifted: boolean }>}
   */
  const replayAll = useCallback(
    async (overrideFn) => {
      const summary = { sent: 0, failed: 0, drifted: false };
      const fn = overrideFn || replayFnRef.current;
      // The guard stops a reconnect and a manual replay from double-sending.
      if (!fn || replayingRef.current) return summary;
      replayingRef.current = true;

      const loadSequence = async (account) => BigInt(await fetchSequenceRef.current(account));

      try {
        const items = await readItems();
        const sequences = new Map();
        // Later items of a blocked account depend on the one that stopped it.
        const blocked = new Set();
        setSequenceDrift(null);

        const haltForDrift = (item, currentSequence) => {
          const remaining = trackedFor(items, item.sourceAccount).filter(
            (other) => byQueueOrder(other, item) >= 0,
          );
          const staleIds = currentSequence === null ? [] : findStaleIds(remaining, currentSequence);
          blocked.add(item.sourceAccount);
          summary.drifted = true;
          setSequenceDrift({
            account: item.sourceAccount,
            expectedSequence: item.expectedSequence,
            currentSequence: currentSequence === null ? null : currentSequence.toString(),
            staleIds: staleIds.length > 0 ? staleIds : [item.id],
          });
        };

        for (const item of items) {
          const account = item.sourceAccount;
          const tracked = isTracked(item);
          if (tracked && blocked.has(account)) continue;
          const label = `Queued payment of ${item.amount} ${item.assetCode}`;

          try {
            if (tracked) {
              if (!sequences.has(account)) sequences.set(account, await loadSequence(account));
              const current = sequences.get(account);
              if (BigInt(item.expectedSequence) !== current) {
                haltForDrift(item, current);
                continue;
              }
            }
            await fn(item);
            await dequeue(item.id);
            if (tracked) sequences.set(account, sequences.get(account) + 1n);
            summary.sent += 1;
            notify({
              id: `${item.id}-ok`,
              type: 'success',
              message: `${label} sent successfully`,
            });
          } catch (err) {
            if (tracked && isBadSequenceError(err)) {
              // The account advanced between our check and the submission.
              haltForDrift(item, await loadSequence(account).catch(() => null));
              continue;
            }
            // Keep item in queue; surface the error as a notification
            if (tracked) blocked.add(account);
            summary.failed += 1;
            notify({
              id: `${item.id}-err`,
              type: 'error',
              message: `${label} failed: ${err.message}`,
            });
          }
        }
        return summary;
      } finally {
        replayingRef.current = false;
      }
    },
    [dequeue, notify],
  );

  /**
   * Recovery: keep every queued payment of the drifted account and line them up
   * with the live sequence. They are signed afresh on the next `replayAll`.
   */
  const resignDrifted = useCallback(async () => {
    if (!sequenceDrift) return;
    const current = BigInt(await fetchSequenceRef.current(sequenceDrift.account));
    const items = trackedFor(await readItems(), sequenceDrift.account);
    await writeStore((store) => {
      items.forEach((item, i) =>
        store.put({ ...item, expectedSequence: (current + BigInt(i)).toString() }),
      );
    });
    setSequenceDrift(null);
    await refresh();
  }, [sequenceDrift, refresh]);

  /** Recovery: drop only the stale payments; those still in sequence are kept. */
  const discardStale = useCallback(async () => {
    if (!sequenceDrift) return;
    await writeStore((store) => sequenceDrift.staleIds.forEach((id) => store.delete(id)));
    setSequenceDrift(null);
    await refresh();
  }, [sequenceDrift, refresh]);

  const dismissNotification = useCallback((notificationId) => {
    setNotifications((prev) => prev.filter((n) => n.id !== notificationId));
  }, []);

  // Auto-replay all pending items whenever the browser reports back online
  useEffect(() => {
    const handleOnline = () => {
      if (replayFnRef.current && pendingItemsRef.current.length > 0) {
        replayAll();
      }
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [replayAll]);

  return {
    queue,
    dequeue,
    replayAll,
    pendingItems,
    pendingCount: pendingItems.length,
    notifications,
    dismissNotification,
    sequenceDrift,
    resignDrifted,
    discardStale,
  };
}
