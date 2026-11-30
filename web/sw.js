const CACHE = 'nexia-mobile-__BUILD__';
const FILES = __OFFLINE_FILES__;
const urls = new Set(FILES.map((file) => new URL(file, self.registration.scope).href));

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll([...urls].map((url) => new Request(url, { cache: 'reload' })));
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('nexia-mobile-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET' || !event.request.url.startsWith(self.registration.scope)) return;
  const url = new URL(event.request.url);
  const fallback = new URL('./index.html', self.registration.scope).href;
  const page = url.pathname === new URL(self.registration.scope).pathname ? fallback : url.origin + url.pathname;
  if (event.request.mode === 'navigate' && page.endsWith('.html') && urls.has(page)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      return (await cache.match(page)) ?? fetch(event.request);
    })());
  } else if (urls.has(url.href)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      return (await cache.match(url.href)) ?? fetch(event.request);
    })());
  }
});
