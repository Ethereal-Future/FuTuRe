import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/utils/errorLogger', () => ({ logError: vi.fn() }));

import { logError } from '../src/utils/errorLogger';
import { useWebSocket } from '../src/hooks/useWebSocket';

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.send = vi.fn();
    this.close = vi.fn(() => {
      this.readyState = MockWebSocket.CLOSED;
    });
    MockWebSocket.instances.push(this);
  }
}

const sockets = MockWebSocket.instances;
const latest = () => sockets[sockets.length - 1];
const fail = () => act(() => latest().onerror({ type: 'error', target: latest() }));
const advance = (ms) => act(() => vi.advanceTimersByTime(ms));

describe('useWebSocket error handling (#1706)', () => {
  const onUnhandled = vi.fn();

  beforeEach(() => {
    sockets.length = 0;
    logError.mockClear();
    onUnhandled.mockClear();
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('logs socket errors and reconnects without unhandled rejections', async () => {
    const { result } = renderHook(() => useWebSocket('GTEST', vi.fn()));
    const socket = latest();

    expect(fail).not.toThrow();

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ source: 'websocket', phase: 'error' }),
    );
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(result.current).toBe('reconnecting');

    advance(1000);
    expect(sockets).toHaveLength(2);

    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onUnhandled).not.toHaveBeenCalled();
  });

  it('does not leak the access token into the log', () => {
    localStorage.setItem('accessToken', 'top-secret-jwt');
    renderHook(() => useWebSocket('GTEST', vi.fn()));
    expect(latest().url).toContain('top-secret-jwt');

    fail();

    const [error, info] = logError.mock.calls[0];
    expect(error.message).not.toContain('top-secret-jwt');
    expect(JSON.stringify(info)).not.toContain('top-secret-jwt');
  });

  it('doubles the delay after each consecutive error, capped at 30s', () => {
    renderHook(() => useWebSocket('GTEST', vi.fn()));

    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      const count = sockets.length;
      fail();
      advance(delay - 1);
      expect(sockets).toHaveLength(count);
      advance(1);
      expect(sockets).toHaveLength(count + 1);
    }
  });

  it('applies jitter that only ever shortens the delay', () => {
    Math.random.mockReturnValue(0.5);
    renderHook(() => useWebSocket('GTEST', vi.fn()));
    fail();
    advance(899);
    expect(sockets).toHaveLength(1);
    advance(1);
    expect(sockets).toHaveLength(2);
  });

  it('logs an abrupt server close and reconnects', () => {
    const { result } = renderHook(() => useWebSocket('GTEST', vi.fn()));
    act(() => {
      latest().readyState = MockWebSocket.OPEN;
      latest().onopen();
    });
    act(() => {
      latest().readyState = MockWebSocket.CLOSED;
      latest().onclose({ wasClean: false, code: 1006 });
    });

    expect(logError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ source: 'websocket', phase: 'close', code: 1006 }),
    );
    expect(result.current).toBe('reconnecting');
    advance(1000);
    expect(sockets).toHaveLength(2);
  });

  it('survives a WebSocket constructor that throws', () => {
    vi.stubGlobal(
      'WebSocket',
      class extends MockWebSocket {
        // eslint-disable-next-line constructor-super
        constructor() {
          throw new DOMException('Blocked', 'SecurityError');
        }
      },
    );
    const { result } = renderHook(() => useWebSocket('GTEST', vi.fn()));
    expect(logError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ source: 'websocket', phase: 'connect' }),
    );
    expect(result.current).toBe('reconnecting');
  });

  it('cancels a scheduled reconnect on unmount', () => {
    const { unmount } = renderHook(() => useWebSocket('GTEST', vi.fn()));
    fail();
    unmount();
    advance(60000);
    expect(sockets).toHaveLength(1);
  });

  it('detaches handlers and closes the live socket on unmount', () => {
    const { unmount } = renderHook(() => useWebSocket('GTEST', vi.fn()));
    const socket = latest();
    unmount();
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(socket.onerror).toBeNull();
    expect(socket.onclose).toBeNull();
  });
});
