import { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';

const DB_NAME = 'pwa-payment-sync';
const DB_VERSION = 1;
const STORE_NAME = 'payment-intents';

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function countPendingIntents() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.count();
      req.onsuccess = () => resolve(req.result || 0);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return 0;
  }
}

export function OfflineIndicator() {
  const { t } = useTranslation();
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [pendingCount, setPendingCount] = useState(0);
  const [syncStatus, setSyncStatus] = useState(null); // 'complete' | 'failed' | null

  const refreshPending = useCallback(async () => {
    const count = await countPendingIntents();
    setPendingCount(count);
  }, []);

  useEffect(() => {
    refreshPending();

    const goOnline = () => {
      setIsOnline(true);
      refreshPending();
    };
    const goOffline = () => setIsOnline(false);

    const onMessage = (event) => {
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'SYNC_COMPLETE') {
        setSyncStatus('complete');
        refreshPending();
      } else if (data.type === 'SYNC_FAILED') {
        setSyncStatus('failed');
        refreshPending();
      } else if (data.type === 'PAYMENT_QUEUED') {
        refreshPending();
      }
    };

    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
      navigator.serviceWorker.addEventListener('message', onMessage);
    }

    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
        navigator.serviceWorker.removeEventListener('message', onMessage);
      }
    };
  }, [refreshPending]);

  useEffect(() => {
    if (!syncStatus) return undefined;
    const timer = setTimeout(() => setSyncStatus(null), 5000);
    return () => clearTimeout(timer);
  }, [syncStatus]);

  const showOffline = !isOnline;
  const showQueued = pendingCount > 0;
  const showSyncFeedback = syncStatus !== null;

  if (!showOffline && !showQueued && !showSyncFeedback) return null;

  const baseStyle = {
    position: 'fixed',
    bottom: 16,
    left: '50%',
    transform: 'translateX(-50%)',
    padding: '8px 20px',
    borderRadius: 8,
    fontSize: 14,
    fontWeight: 500,
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    zIndex: 9999,
    boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
  };

  let background = '#1f2937';
  let color = '#f9fafb';
  let icon = '⚡';
  let message = t('offlineIndicator.message');

  if (syncStatus === 'complete') {
    background = '#065f46';
    icon = '✓';
    message = t('offlineIndicator.syncComplete', 'Queued payments synced');
  } else if (syncStatus === 'failed') {
    background = '#991b1b';
    icon = '⚠';
    message = t('offlineIndicator.syncFailed', 'Sync failed — will retry');
  } else if (showOffline && showQueued) {
    icon = '⏳';
    message = t('offlineIndicator.queuedForSync', {
      count: pendingCount,
      defaultValue: `Queued for sync (${pendingCount})`,
    });
  } else if (showOffline) {
    message = t('offlineIndicator.message');
  } else if (showQueued) {
    background = '#92400e';
    icon = '⏳';
    message = t('offlineIndicator.queuedForSync', {
      count: pendingCount,
      defaultValue: `Queued for sync (${pendingCount})`,
    });
  }

  return (
    <div
      role="status"
      aria-live="polite"
      style={{ ...baseStyle, background, color }}
    >
      <span aria-hidden="true">{icon}</span>
      {message}
    </div>
  );
}