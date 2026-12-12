const CACHE = 'nexia-mobile-__BUILD__';
const FILES = __OFFLINE_FILES__;
const scope = new URL(self.registration.scope);
const urls = new Set(FILES.map((file) => new URL(file, scope).href));
const homepage = new URL('index.html', scope).href;
const pages = new Map([[scope.href, homepage]]);
for (const url of urls) {
  if (url.endsWith('.html')) pages.set(url.slice(0, -5), url);
}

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

async function loadPage(request, cache, file) {
  let fresh;
  try {
    fresh = await fetch(request, { cache: 'no-cache' });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
  }
  // Let the browser follow the host's clean-URL redirects and display sign-in pages.
  if (fresh?.type === 'opaqueredirect' || fresh?.status === 401 || fresh?.status === 403) return fresh;
  if (fresh?.ok) return fresh.redirected ? Response.redirect(fresh.url) : fresh;

  const saved = await cache.match(file);
  if (!saved) return fresh ?? Response.error();
  if (!saved.redirected) return saved;

  // WebKit rejects navigations served from a response with a redirect history.
  // Keep the cached HTML and its security headers, dropping the network encoding.
  const headers = new Headers(saved.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  return new Response(saved.body, { headers, status: saved.status });
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET' || !event.request.url.startsWith(self.registration.scope)) return;
  const url = new URL(event.request.url);
  const navigation = event.request.mode === 'navigate';
  const path = url.origin + url.pathname;
  const file = navigation ? pages.get(path) ?? path : path;
  const oldRelease = /^(?:release|blade)-[a-f0-9]{12}\//.test(url.pathname.slice(scope.pathname.length));
  if (!urls.has(file)) {
    if (oldRelease) event.respondWith((async () => (await caches.match(file)) ?? fetch(event.request))());
    return;
  }
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (navigation) return loadPage(event.request, cache, file);
    return (await cache.match(file)) ?? fetch(event.request);
  })());
});
