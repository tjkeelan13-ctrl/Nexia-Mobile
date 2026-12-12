import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium, devices, webkit } from 'playwright';

const mime = {
  'html': 'text/html', 'js': 'text/javascript', 'mjs': 'text/javascript', 'css': 'text/css',
  'webmanifest': 'application/manifest+json', 'wasm': 'application/wasm', 'png': 'image/png',
};

function oldLauncherWorker(source) {
  const files = JSON.parse(source.match(/const FILES = (\[.*\]);/)[1]).filter((file) =>
    file !== 'refresh.html' && !file.includes('cartoon-wars-blade') && !file.startsWith('release-'));
  return `
    const CACHE = 'nexia-mobile-before-blade';
    const scope = new URL(self.registration.scope);
    const files = new Set(${JSON.stringify(files)}.map((file) => new URL(file, scope).href));
    self.addEventListener('install', (event) =>
      event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll([...files]))));
    self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
    self.addEventListener('fetch', (event) => {
      const url = new URL(event.request.url);
      const file = url.pathname === scope.pathname ? new URL('index.html', scope).href : url.origin + url.pathname;
      if (event.request.method === 'GET' && files.has(file)) {
        event.respondWith(caches.open(CACHE).then(async (cache) => (await cache.match(file)) ?? fetch(event.request)));
      }
    });
  `;
}

export async function withLauncher(t, execute, { landscape = false, standalone = false, observe, previousBladeBuild = false,
  storageDirectory, cleanUrls = false } = {}) {
  let newBuild = false;
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const path = pathname.slice('/Nexia-Mobile/'.length);
    if (cleanUrls && /^[a-z0-9-]+\.html$/.test(path)) {
      const page = path === 'index.html' ? '' : path.slice(0, -5);
      response.writeHead(307, { Location: '/Nexia-Mobile/' + page }).end();
      return;
    }
    const name = cleanUrls && /^[a-z0-9-]+$/.test(path) ? path + '.html' : path || 'index.html';
    if (cleanUrls && request.headers.cookie === 'session=expired') {
      response.writeHead(401, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end('Sign in required');
      return;
    }
    if (!pathname.startsWith('/Nexia-Mobile/') || !/^(release-[a-f0-9]{12}\/)?(engine\/)?[a-z0-9-]+\.(html|js|mjs|wasm|css|webmanifest|png)$/.test(name)) {
      response.writeHead(404).end();
      return;
    }
    try {
      let bytes = await readFile(new URL('../dist/' + name, import.meta.url));
      if (previousBladeBuild && !newBuild) {
        if (name === 'sw.js') bytes = oldLauncherWorker(bytes.toString());
        if (name === 'index.html') bytes = bytes.toString()
          .replace(/^.*home-cartoon-wars-blade\.html.*\n/m, '').replaceAll(/\.\/release-[a-f0-9]{12}\//g, './');
        if (name === 'package.js') bytes = bytes.toString().replace(/^.*app: 'CW_Blade'.*\n/m, '');
      }
      if (newBuild && name === 'sw.js') bytes = bytes.toString().replace("const CACHE = 'nexia-mobile-", "const CACHE = 'nexia-mobile-update-");
      if (newBuild && name === 'index.html') bytes = bytes.toString().replace(/(name="app-build" content=")/, '$1update-');
      response.writeHead(200, { 'Content-Type': mime[name.split('.').at(-1)], 'Cache-Control': 'no-cache' }).end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const browserType = process.env.NEXIA_BROWSER === 'webkit' ? webkit : chromium;
  const executablePath = browserType === chromium ? process.env.NEXIA_CHROMIUM_PATH : undefined;
  const browser = storageDirectory ? null : await browserType.launch({ executablePath });
  if (browser) t.after(() => browser.close());
  const profile = landscape ? 'iPhone 15 landscape' : 'iPhone 15';
  async function openContext() {
    const options = { ...devices[profile], defaultBrowserType: browserType.name() };
    const context = browser ? await browser.newContext(options)
      : await browserType.launchPersistentContext(storageDirectory, { ...options, executablePath });
    if (!browser) t.after(() => context.close());
    if (standalone) await context.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
    if (observe) await context.addInitScript(observe);
    context.setDefaultTimeout(5000);
    return context;
  }
  const context = await openContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const url = `http://127.0.0.1:${server.address().port}/Nexia-Mobile/`;
  await page.goto(url);
  await page.getByText('Choose a game file to check compatibility.').waitFor();
  await execute({ context, page, url, openContext, publishUpdate: () => { newBuild = true; } });
  assert.deepEqual(errors, []);
}

export async function waitForUpdatedWorker(page) {
  await page.waitForFunction(async () => {
    const registration = await navigator.serviceWorker.ready;
    const keys = await caches.keys();
    return registration.active === navigator.serviceWorker.controller &&
      registration.active?.state === 'activated' && !registration.installing && !registration.waiting &&
      keys.some((key) => key.startsWith('nexia-mobile-update-'));
  });
}
