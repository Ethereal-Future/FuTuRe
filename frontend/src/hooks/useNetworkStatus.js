import { useCallback, useEffect, useRef, useState } from 'react';
import { getNetworkStatus } from '../api/stellar.js';

export const HEALTH_CHECK_INTERVAL_MS = 15000;
export const HEALTH_CHECK_TIMEOUT_MS = 5000;

const HEALTH_URL = `${import.meta.env.VITE_API_URL ?? ''}/api/health`;

/**
 * Stellar network status, combined with the device's own connectivity.
 *
 * Mobile browsers (notably iOS Safari) don't reliably fire `offline` when
 * cellular data drops, so `/api/health` is also polled every 15 seconds.
 * While the device is disconnected, `status.online` is always false.
 *
 * @param {number} [intervalMs] - Stellar network-status polling interval
 */
export function useNetworkStatus(intervalMs = 30000) {
  const [status, setStatus] = useState(null);
  const [connected, setConnected] = useState(() => navigator.onLine !== false);
  const mounted = useRef(false);

  const check = useCallback(async () => {
    try {
      const data = await getNetworkStatus();
      if (mounted.current) setStatus(data);
    } catch {
      if (mounted.current) {
        setStatus((prev) => (prev ? { ...prev, online: false } : { online: false }));
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Also re-runs on reconnect, so a status that failed while the device was
  // offline is refreshed straight away rather than on the next poll.
  useEffect(() => {
    if (!connected) return undefined;
    check();
    const id = setInterval(check, intervalMs);
    return () => clearInterval(id);
  }, [check, connected, intervalMs]);

  useEffect(() => {
    let controller = null;
    let timeoutId = null;

    const cancelPending = () => {
      clearTimeout(timeoutId);
      const pending = controller;
      controller = null; // marks the pending request as superseded
      pending?.abort();
    };

    const heartbeat = async () => {
      cancelPending();
      const current = new AbortController();
      controller = current;
      timeoutId = setTimeout(() => current.abort(), HEALTH_CHECK_TIMEOUT_MS);

      let healthy;
      try {
        const response = await fetch(HEALTH_URL, { cache: 'no-store', signal: current.signal });
        // A 4xx (e.g. rate limiting) still proves the server is reachable. A 5xx
        // does not: the service worker answers 503 itself when the network is down.
        healthy = response.status < 500;
      } catch {
        healthy = false;
      }

      if (controller !== current) return; // superseded or unmounted
      clearTimeout(timeoutId);
      controller = null;
      setConnected(healthy);
    };

    const onOnline = () => {
      setConnected(true);
      heartbeat(); // confirm, since `online` only means an interface came up
    };
    const onOffline = () => {
      cancelPending();
      setConnected(false);
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    heartbeat();
    const intervalId = setInterval(heartbeat, HEALTH_CHECK_INTERVAL_MS);

    return () => {
      clearInterval(intervalId);
      cancelPending();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  return { status: connected ? status : { ...status, online: false }, refresh: check };
}
