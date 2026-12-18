const CACHE_NAME = 'stellar-app-v1';
const STATIC_ASSETS = ['/', '/index.html'];

// Install: cache static shell
self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

// Activate: clean old caches
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Fetch: network-first for API, cache-first for static assets
self.addEventListener('fetch', (e) => {
  const { request } = e;
  const url = new URL(request.url);

  // API calls: network-first, queue if offline
  if (url.pathname.startsWith('/api/')) {
    e.respondWith(
      fetch(request).catch(() =>
        new Response(JSON.stringify({ error: 'You are offline. Request queued.' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );
    return;
  }

  // Navigation requests (e.g. a PWA shortcut opening /send directly): fall
  // back to the cached app shell so deep links work offline instead of 404ing.
  if (request.mode === 'navigate') {
    e.respondWith(
      fetch(request).catch(() => caches.match('/index.html'))
    );
    return;
  }

  // Static assets: cache-first
  e.respondWith(
    caches.match(request).then((cached) => cached || fetch(request).then((res) => {
      if (res.ok) {
        const clone = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
      }
      return res;
    }))
  );
});

// Background sync: replay queued payment intents when connectivity returns.
// Intents that carry a signed XDR can be broadcast autonomously; intents that
// still require the user's secret key are handed back to the client.
const SYNC_TAG = 'sync-transactions';
const BROADCAST_ENDPOINT = '/api/stellar/transaction/submit';
const MAX_SYNC_ATTEMPTS = 5;

self.addEventListener('sync', (e) => {
  if (e.tag === SYNC_TAG) {
    e.waitUntil(processQueuedTransactions());
  }
});

async function processQueuedTransactions() {
  let db;
  try {
    db = await openDB();
  } catch (err) {
    await broadcastToClients({ type: 'SYNC_FAILED', error: String(err) });
    return;
  }

  let items = [];
  try {
    items = await db.getAll('pending-transactions');
  } catch (err) {
    await broadcastToClients({ type: 'SYNC_FAILED', error: String(err) });
    return;
  }

  if (!items || items.length === 0) {
    await broadcastToClients({ type: 'SYNC_COMPLETE', synced: 0, failed: 0 });
    return;
  }

  let synced = 0;
  let failed = 0;
  let needsAuthorization = false;

  for (const item of items) {
    // Intents without a signed XDR cannot be broadcast by the SW; the user
    // must re-enter their secret key to authorise them.
    if (!item.signedXdr) {
      needsAuthorization = true;
      continue;
    }

    try {
      const res = await fetch(BROADCAST_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signedXdr: item.signedXdr,
          recipient: item.recipient,
          amount: item.amount,
          asset: item.asset,
          memo: item.memo,
          sourcePublicKey: item.sourcePublicKey,
          createdAt: item.createdAt,
        }),
      });

      if (res.ok) {
        await db.delete('pending-transactions', item.id);
        synced += 1;
      } else {
        failed += 1;
        await markRetry(db, item, `HTTP ${res.status}`);
      }
    } catch (err) {
      failed += 1;
      await markRetry(db, item, String(err));
    }
  }

  if (needsAuthorization) {
    await notifyClientToReplay();
  }

  if (failed > 0) {
    await broadcastToClients({ type: 'SYNC_FAILED', synced, failed });
  } else {
    await broadcastToClients({ type: 'SYNC_COMPLETE', synced, failed });
  }
}

async function markRetry(db, item, error) {
  const attempts = (item.attempts || 0) + 1;
  const updated = {
    ...item,
    status: attempts >= MAX_SYNC_ATTEMPTS ? 'failed' : 'queued',
    attempts,
    lastError: error,
    lastAttemptAt: Date.now(),
  };
  try {
    await db.put('pending-transactions', updated);
  } catch (_) {
    // Best-effort retry metadata update.
  }
}

async function notifyClientToReplay() {
  await broadcastToClients({ type: 'REPLAY_QUEUED_PAYMENTS' });
}

async function broadcastToClients(message) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of clients) {
    client.postMessage(message);
  }
}

// Minimal IndexedDB helper
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('stellar-offline', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('pending-transactions')) {
        db.createObjectStore('pending-transactions', { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      resolve({
        getAll: (store) => new Promise((res, rej) => {
          const tx = db.transaction(store, 'readonly');
          const r = tx.objectStore(store).getAll();
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        }),
        put: (store, value) => new Promise((res, rej) => {
          const tx = db.transaction(store, 'readwrite');
          const r = tx.objectStore(store).put(value);
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        }),
        delete: (store, id) => new Promise((res, rej) => {
          const tx = db.transaction(store, 'readwrite');
          const r = tx.objectStore(store).delete(id);
          r.onsuccess = () => res();
          r.onerror = () => rej(r.error);
        }),
      });
    };
    req.onerror = () => reject(req.error);
  });
}

// Push notifications
self.addEventListener('push', (e) => {
  const data = e.data?.json() ?? { title: 'Stellar', body: 'New notification' };
  e.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
    })
  );
});

// App update notification
self.addEventListener('message', (e) => {
  if (e.data?.type === 'SKIP_WAITING') self.skipWaiting();
});
