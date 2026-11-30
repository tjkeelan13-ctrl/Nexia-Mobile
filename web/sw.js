const CACHE = 'nexia-mobile-__BUILD__';
const FILES = __OFFLINE_FILES__;
const scope = new URL(self.registration.scope);
const urls = new Set(FILES.map((file) => new URL(file, scope).href));
const homepage = new URL('index.html', scope).href;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll([...urls].map((url) => new Request(url, { cache: 'reload' })));
    // A complete update can take over requests while older tabs remain open.
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Older documents can still request their release-specific modules during gameplay.
    const previous = (await caches.keys()).filter((key) => key.startsWith('nexia-mobile-') && key !== CACHE);
    await Promise.all(previous.slice(0, Math.max(0, previous.length - 2)).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET' || !event.request.url.startsWith(self.registration.scope)) return;
  const url = new URL(event.request.url);
  const navigation = event.request.mode === 'navigate';
  const file = navigation && url.pathname === scope.pathname ? homepage : url.origin + url.pathname;
  const oldRelease = /^(?:release|blade)-[a-f0-9]{12}\//.test(url.pathname.slice(scope.pathname.length));
  if (!urls.has(file)) {
    if (oldRelease) event.respondWith((async () => (await caches.match(file)) ?? fetch(event.request))());
    return;
  }
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (navigation) {
      try {
        const fresh = await fetch(event.request, { cache: 'no-cache' });
        if (fresh.ok) return fresh;
        return (await cache.match(file)) ?? fresh;
      } catch (error) {
        const saved = await cache.match(file);
        if (saved) return saved;
        throw error;
      }
    }
    return (await cache.match(file)) ?? fetch(event.request);
  })());
});
