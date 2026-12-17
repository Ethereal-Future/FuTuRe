import { renderHook, act, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/api/stellar.js', () => ({ getNetworkStatus: vi.fn() }));

import { getNetworkStatus } from '../src/api/stellar.js';
import { NetworkStatusBanner } from '../src/components/NetworkStatusBanner';
import {
  useNetworkStatus,
  HEALTH_CHECK_INTERVAL_MS,
  HEALTH_CHECK_TIMEOUT_MS,
} from '../src/hooks/useNetworkStatus';

const advance = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));

// Never responds, but rejects on abort like the real fetch.
const hangingFetch = (_url, { signal }) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  });

describe('useNetworkStatus heartbeat (#1702)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    getNetworkStatus.mockReset().mockResolvedValue({ online: true, status: 'healthy' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 200 }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('polls /api/health every 15 seconds', async () => {
    renderHook(() => useNetworkStatus());
    await advance(0);
    expect(HEALTH_CHECK_INTERVAL_MS).toBe(15000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toMatch(/\/api\/health$/);

    await advance(HEALTH_CHECK_INTERVAL_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('detects a disconnect the browser never reported, then recovers', async () => {
    const { result } = renderHook(() => useNetworkStatus());
    await advance(0);
    expect(result.current.status.online).toBe(true);

    fetch.mockRejectedValue(new TypeError('Load failed'));
    await advance(HEALTH_CHECK_INTERVAL_MS);
    expect(result.current.status.online).toBe(false);

    fetch.mockResolvedValue({ status: 200 });
    await advance(HEALTH_CHECK_INTERVAL_MS);
    expect(result.current.status.online).toBe(true);
  });

  it('treats the service worker 503 as offline, but a 429 as reachable', async () => {
    const { result } = renderHook(() => useNetworkStatus());
    fetch.mockResolvedValue({ status: 503 });
    await advance(HEALTH_CHECK_INTERVAL_MS);
    expect(result.current.status.online).toBe(false);

    fetch.mockResolvedValue({ status: 429 });
    await advance(HEALTH_CHECK_INTERVAL_MS);
    expect(result.current.status.online).toBe(true);
  });

  it('goes offline when the heartbeat times out', async () => {
    fetch.mockImplementation(hangingFetch);
    const { result } = renderHook(() => useNetworkStatus());

    await advance(HEALTH_CHECK_TIMEOUT_MS - 1);
    expect(result.current.status.online).toBe(true);
    await advance(1);
    expect(result.current.status.online).toBe(false);
  });

  it('reacts to browser offline and online events immediately', async () => {
    const { result } = renderHook(() => useNetworkStatus());
    await advance(0);

    act(() => window.dispatchEvent(new Event('offline')));
    expect(result.current.status.online).toBe(false);

    act(() => window.dispatchEvent(new Event('online')));
    await advance(0);
    expect(result.current.status.online).toBe(true);
  });

  it('refreshes a failed network status as soon as the connection returns', async () => {
    getNetworkStatus.mockRejectedValue(new Error('Network Error'));
    fetch.mockRejectedValue(new TypeError('Load failed'));
    const { result } = renderHook(() => useNetworkStatus());
    await advance(0);
    expect(result.current.status.online).toBe(false);

    getNetworkStatus.mockResolvedValue({ online: true, status: 'healthy' });
    fetch.mockResolvedValue({ status: 200 });
    act(() => window.dispatchEvent(new Event('online')));
    await advance(0);
    expect(result.current.status.online).toBe(true);
  });

  it('aborts the pending request and clears all timers on unmount', async () => {
    fetch.mockImplementation(hangingFetch);
    const { unmount } = renderHook(() => useNetworkStatus());
    await advance(0);
    const { signal } = fetch.mock.calls[0][1];

    unmount();

    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await advance(HEALTH_CHECK_INTERVAL_MS * 2);
    window.dispatchEvent(new Event('online'));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('renders the offline banner when the heartbeat fails', async () => {
    render(<NetworkStatusBanner />);
    await advance(0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    fetch.mockRejectedValue(new TypeError('Load failed'));
    await advance(HEALTH_CHECK_INTERVAL_MS);
    expect(screen.getByRole('alert')).toHaveTextContent(/offline/i);
  });
});
