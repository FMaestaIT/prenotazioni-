'use strict';

// Service worker minimo: rende l'app installabile e permette di aprirla anche
// con rete assente (mostra l'ultima versione dell'interfaccia).
// I dati (/api) NON vengono mai messi in cache: le prenotazioni sono sempre lette dal server.

const CACHE = 'prenotazioni-v4';
// solo file pubblici: le pagine protette entrano in cache alla prima apertura dopo il login
const SHELL = ['/login.html', '/style.css', '/manifest.webmanifest', '/icons/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/webhook')) return;
  if (url.pathname === '/login' || url.pathname === '/logout') return;

  // Network first: l'interfaccia è sempre aggiornata, la cache serve solo offline
  event.respondWith(
    fetch(req)
      .then((res) => {
        // non salvare i redirect (es. verso il login a sessione scaduta)
        if (res.ok && !res.redirected) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(async () => (await caches.match(req)) || (await caches.match('/')) || caches.match('/login.html')),
  );
});

// ---- Notifiche push --------------------------------------------------------

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data.json();
  } catch { /* mostra comunque una notifica: iOS revoca il permesso se non compare nulla */ }
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(data.title || 'Prenotazioni', {
        body: data.body || '',
        tag: data.tag,
        renotify: Boolean(data.tag),
        icon: '/icons/icon-192.png',
        data: { url: data.url || '/' },
      });
      for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type: 'aggiorna' });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || '/';
  event.waitUntil(
    (async () => {
      const [client] = await self.clients.matchAll({ type: 'window' });
      if (!client) return self.clients.openWindow(url);
      client.postMessage({ type: 'apri', url });
      return client.focus();
    })(),
  );
});
