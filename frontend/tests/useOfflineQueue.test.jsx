import { renderHook, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fetchAccountSequence, getLastKnownSequence } from '../src/api/accountSequence';
import { useOfflineQueue } from '../src/hooks/useOfflineQueue';

vi.mock('../src/api/accountSequence', () => ({
  fetchAccountSequence: vi.fn(),
  getLastKnownSequence: vi.fn(() => null),
}));

// ── In-memory IndexedDB mock ──────────────────────────────────────────────────

let mockStore;
let autoId;

function makeStore(data) {
  return {
    getAll() {
      const req = { result: [...data.values()] };
      Promise.resolve().then(() => req.onsuccess?.({ target: req }));
      return req;
    },
    add(item) {
      const id = ++autoId;
      data.set(id, { ...item, id });
      const req = {};
      Promise.resolve().then(() => req.onsuccess?.());
      return req;
    },
    put(item) {
      data.set(item.id, item);
      const req = {};
      Promise.resolve().then(() => req.onsuccess?.());
      return req;
    },
    delete(id) {
      data.delete(id);
      const req = {};
      Promise.resolve().then(() => req.onsuccess?.());
      return req;
    },
  };
}

function makeDB(data) {
  return {
    createObjectStore() {},
    transaction(_name, _mode) {
      const tx = {
        objectStore() { return makeStore(data); },
      };
      // Fire oncomplete once all request callbacks (microtasks) have run
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx;
    },
  };
}

function setupIDBMock() {
  mockStore = new Map();
  autoId = 0;

  const db = makeDB(mockStore);

  Object.defineProperty(global, 'indexedDB', {
    value: {
      open: vi.fn(() => {
        const openReq = { result: db };
        Promise.resolve().then(() => {
          openReq.onupgradeneeded?.({ target: openReq });
          openReq.onsuccess?.({ target: openReq });
        });
        return openReq;
      }),
    },
    configurable: true,
    writable: true,
  });
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const mockPayment = { destination: 'GDEST123', amount: '10', assetCode: 'XLM' };

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('useOfflineQueue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupIDBMock();
    // Silence navigator.serviceWorker missing in jsdom
    if (!('serviceWorker' in navigator)) {
      Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true });
    }
  });

  it('starts with empty pending items', async () => {
    const { result } = renderHook(() => useOfflineQueue());
    await waitFor(() => expect(result.current.pendingCount).toBe(0));
  });

  it('persists a queued payment to IndexedDB and updates pendingItems', async () => {
    const { result } = renderHook(() => useOfflineQueue());
    await waitFor(() => expect(result.current.pendingCount).toBe(0));

    await act(async () => {
      await result.current.queue(mockPayment);
    });

    await waitFor(() => expect(result.current.pendingCount).toBe(1));
    expect(result.current.pendingItems[0]).toMatchObject(mockPayment);
  });

  it('dequeues a payment and removes it from pendingItems', async () => {
    const { result } = renderHook(() => useOfflineQueue());

    await act(async () => { await result.current.queue(mockPayment); });
    await waitFor(() => expect(result.current.pendingCount).toBe(1));

    const itemId = result.current.pendingItems[0].id;
    await act(async () => { await result.current.dequeue(itemId); });
    await waitFor(() => expect(result.current.pendingCount).toBe(0));
  });

  it('replayAll calls replayFn for each pending item and dequeues on success', async () => {
    const replayFn = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useOfflineQueue({ replayFn }));

    await act(async () => { await result.current.queue(mockPayment); });
    await waitFor(() => expect(result.current.pendingCount).toBe(1));

    await act(async () => { await result.current.replayAll(); });

    expect(replayFn).toHaveBeenCalledWith(expect.objectContaining(mockPayment));
    await waitFor(() => expect(result.current.pendingCount).toBe(0));
  });

  it('shows a success notification after a queued payment is replayed', async () => {
    const replayFn = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useOfflineQueue({ replayFn }));

    await act(async () => { await result.current.queue(mockPayment); });
    await waitFor(() => expect(result.current.pendingCount).toBe(1));

    await act(async () => { await result.current.replayAll(); });

    await waitFor(() => expect(result.current.notifications).toHaveLength(1));
    expect(result.current.notifications[0].type).toBe('success');
    expect(result.current.notifications[0].message).toMatch(/10 XLM/i);
  });

  it('keeps a failed item in queue and shows an error notification', async () => {
    const replayFn = vi.fn().mockRejectedValue(new Error('network error'));
    const { result } = renderHook(() => useOfflineQueue({ replayFn }));

    await act(async () => { await result.current.queue(mockPayment); });
    await waitFor(() => expect(result.current.pendingCount).toBe(1));

    await act(async () => { await result.current.replayAll(); });

    // Item remains in queue
    await waitFor(() => expect(result.current.pendingCount).toBe(1));

    // Error notification is shown
    await waitFor(() => expect(result.current.notifications).toHaveLength(1));
    expect(result.current.notifications[0].type).toBe('error');
    expect(result.current.notifications[0].message).toContain('network error');
  });

  it('auto-replays pending items when browser fires the online event', async () => {
    const replayFn = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useOfflineQueue({ replayFn }));

    await act(async () => { await result.current.queue(mockPayment); });
    await waitFor(() => expect(result.current.pendingCount).toBe(1));

    // Simulate reconnect
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      // Give async replay time to run
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(replayFn).toHaveBeenCalled();
  });

  it('dismissNotification removes the notification by id', async () => {
    const replayFn = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useOfflineQueue({ replayFn }));

    await act(async () => { await result.current.queue(mockPayment); });
    await waitFor(() => expect(result.current.pendingCount).toBe(1));
    await act(async () => { await result.current.replayAll(); });
    await waitFor(() => expect(result.current.notifications).toHaveLength(1));

    const notifId = result.current.notifications[0].id;
    act(() => { result.current.dismissNotification(notifId); });
    expect(result.current.notifications).toHaveLength(0);
  });

  it('replayAll without replayFn does nothing when items are pending', async () => {
    const { result } = renderHook(() => useOfflineQueue());

    await act(async () => { await result.current.queue(mockPayment); });
    await waitFor(() => expect(result.current.pendingCount).toBe(1));

    // replayAll without a replayFn should do nothing
    await act(async () => { await result.current.replayAll(); });
    await waitFor(() => expect(result.current.pendingCount).toBe(1));
    expect(result.current.notifications).toHaveLength(0);
  });

  it('can replay pending items after unmount/remount (tab close/reopen scenario)', async () => {
    const { result: result1, unmount } = renderHook(() => useOfflineQueue());

    // Queue an item
    await act(async () => { await result1.current.queue(mockPayment); });
    await waitFor(() => expect(result1.current.pendingCount).toBe(1));

    // Unmount (simulating tab close) - the hook has no replayFn, so secret is lost
    unmount();

    // Remount with replayFn now available (user has re-authenticated)
    const replayFn = vi.fn().mockResolvedValue(undefined);
    const { result: result2 } = renderHook(() => useOfflineQueue({ replayFn }));

    // Pending items should still be found
    await waitFor(() => expect(result2.current.pendingCount).toBe(1));

    // Now replay should work
    await act(async () => { await result2.current.replayAll(); });

    expect(replayFn).toHaveBeenCalledWith(expect.objectContaining(mockPayment));
    await waitFor(() => expect(result2.current.pendingCount).toBe(0));
  });
});

describe('useOfflineQueue – sequence drift (#1711)', () => {
  const ACCOUNT = 'GSOURCE';
  const payment = (amount, extra = {}) => ({
    ...mockPayment,
    amount,
    sourceAccount: ACCOUNT,
    lastKnownSequence: '100',
    ...extra,
  });

  async function setup(payments) {
    const replayFn = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useOfflineQueue({ replayFn }));
    for (const p of payments) {
      await act(async () => { await result.current.queue(p); });
    }
    await waitFor(() => expect(result.current.pendingCount).toBe(payments.length));
    const replay = async () => {
      let summary;
      await act(async () => { summary = await result.current.replayAll(); });
      return summary;
    };
    return { result, replayFn, replay };
  }

  const sentAmounts = (fn) => fn.mock.calls.map(([item]) => item.amount);

  beforeEach(() => {
    setupIDBMock();
    fetchAccountSequence.mockReset().mockResolvedValue('100');
    getLastKnownSequence.mockReset().mockReturnValue(null);
  });

  it('assigns consecutive expected sequences from the last known baseline', async () => {
    getLastKnownSequence.mockReturnValue('9007199254740993');
    const { result } = await setup([
      payment('1', { lastKnownSequence: undefined }),
      payment('2', { lastKnownSequence: undefined }),
    ]);
    expect(result.current.pendingItems.map((i) => i.expectedSequence)).toEqual([
      '9007199254740993',
      '9007199254740994',
    ]);
  });

  it('replays in chronological order when the sequence matches', async () => {
    const { result, replayFn, replay } = await setup([payment('1'), payment('2'), payment('3')]);
    // Make storage order differ from queue order
    const [first, second, third] = [...mockStore.values()];
    mockStore.clear();
    [third, first, second].forEach((i) => mockStore.set(i.id, i));

    expect(await replay()).toEqual({ sent: 3, failed: 0, drifted: false });
    expect(fetchAccountSequence).toHaveBeenCalledWith(ACCOUNT);
    expect(sentAmounts(replayFn)).toEqual(['1', '2', '3']);
    expect(result.current.sequenceDrift).toBeNull();
    await waitFor(() => expect(result.current.pendingCount).toBe(0));
  });

  it('halts without sending when another device advanced the sequence', async () => {
    const { result, replayFn, replay } = await setup([payment('1'), payment('2')]);
    fetchAccountSequence.mockResolvedValue('105');

    expect(await replay()).toEqual({ sent: 0, failed: 0, drifted: true });
    expect(replayFn).not.toHaveBeenCalled();
    expect(result.current.pendingCount).toBe(2);
    expect(result.current.sequenceDrift).toEqual({
      account: ACCOUNT,
      expectedSequence: '100',
      currentSequence: '105',
      staleIds: [1, 2],
    });
  });

  it('resignDrifted realigns the queue so the next replay succeeds', async () => {
    const { result, replayFn, replay } = await setup([payment('1'), payment('2')]);
    fetchAccountSequence.mockResolvedValue('105');
    await replay();

    await act(async () => { await result.current.resignDrifted(); });
    expect(result.current.sequenceDrift).toBeNull();
    expect(result.current.pendingItems.map((i) => i.expectedSequence)).toEqual(['105', '106']);

    expect(await replay()).toEqual({ sent: 2, failed: 0, drifted: false });
    expect(sentAmounts(replayFn)).toEqual(['1', '2']);
  });

  it('discardStale drops only stale items and leaves the rest replayable', async () => {
    const { result, replayFn, replay } = await setup([payment('1'), payment('2')]);
    fetchAccountSequence.mockResolvedValue('101');
    await replay();
    expect(result.current.sequenceDrift.staleIds).toEqual([1]);

    await act(async () => { await result.current.discardStale(); });
    expect(result.current.pendingItems.map((i) => i.amount)).toEqual(['2']);

    await replay();
    expect(sentAmounts(replayFn)).toEqual(['2']);
  });

  it('still replays other accounts when one has drifted', async () => {
    const { replayFn, replay } = await setup([
      payment('1'),
      payment('2', { sourceAccount: 'GOTHER' }),
    ]);
    fetchAccountSequence.mockImplementation(async (a) => (a === ACCOUNT ? '105' : '100'));

    expect(await replay()).toEqual({ sent: 1, failed: 0, drifted: true });
    expect(sentAmounts(replayFn)).toEqual(['2']);
  });

  it('turns a tx_bad_seq rejection during submission into a recoverable drift', async () => {
    const { result, replayFn, replay } = await setup([payment('1'), payment('2')]);
    fetchAccountSequence.mockResolvedValueOnce('100').mockResolvedValue('101');
    replayFn.mockRejectedValue(new Error('tx_bad_seq'));

    expect(await replay()).toEqual({ sent: 0, failed: 0, drifted: true });
    expect(replayFn).toHaveBeenCalledTimes(1);
    expect(result.current.sequenceDrift).toMatchObject({ currentSequence: '101', staleIds: [1] });
  });

  it('sends nothing when the live sequence cannot be fetched', async () => {
    const { result, replayFn, replay } = await setup([payment('1'), payment('2')]);
    fetchAccountSequence.mockRejectedValue(new Error('offline'));

    expect(await replay()).toEqual({ sent: 0, failed: 1, drifted: false });
    expect(replayFn).not.toHaveBeenCalled();
    expect(result.current.pendingCount).toBe(2);
    expect(result.current.notifications[0].message).toContain('offline');
  });

  it('stops after a failed payment so later ones are not sent out of order', async () => {
    const { result, replayFn, replay } = await setup([payment('1'), payment('2')]);
    replayFn.mockRejectedValueOnce(new Error('timeout'));

    expect(await replay()).toEqual({ sent: 0, failed: 1, drifted: false });
    expect(replayFn).toHaveBeenCalledTimes(1);
    expect(result.current.pendingCount).toBe(2);
  });
});
