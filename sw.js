/* Fuel Log service worker.
   Online: always fetch the latest files (so page and code never get out of step).
   Offline or very slow: fall back to the saved copy. */
const CACHE = 'fuellog-v11';
const FILES = ['./', 'index.html', 'app.css?v=11', 'app.js?v=11', 'manifest.webmanifest',
  'icon-192.png', 'icon-512.png', 'apple-touch-icon.png',
  'barlow-latin-400-normal.woff2', 'barlow-latin-500-normal.woff2', 'barlow-latin-600-normal.woff2',
  'barlow-semi-condensed-latin-300-normal.woff2', 'barlow-semi-condensed-latin-500-normal.woff2'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, {cache: 'reload'})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // never touch API calls
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const r = await fetch(e.request, {cache: 'no-cache', signal: ctrl.signal});
      clearTimeout(timer);
      if (r.ok) c.put(e.request, r.clone());
      return r;
    } catch {
      clearTimeout(timer);
      return (await c.match(e.request)) || (e.request.mode === 'navigate' ? await c.match('index.html') : Response.error());
    }
  })());
});
