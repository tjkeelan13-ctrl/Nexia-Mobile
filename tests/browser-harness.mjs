import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium, devices, webkit } from 'playwright';

const mime = {
  'html': 'text/html', 'js': 'text/javascript', 'mjs': 'text/javascript', 'css': 'text/css',
  'webmanifest': 'application/manifest+json', 'wasm': 'application/wasm',
};

export async function withLauncher(t, execute, { landscape = false, observe } = {}) {
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const name = pathname.slice('/Nexia-Mobile/'.length) || 'index.html';
    if (!pathname.startsWith('/Nexia-Mobile/') || !/^(engine\/)?[a-z0-9-]+\.(html|js|mjs|wasm|css|webmanifest)$/.test(name)) {
      response.writeHead(404).end();
      return;
    }
    try {
      const bytes = await readFile(new URL('../dist/' + name, import.meta.url));
      response.writeHead(200, { 'Content-Type': mime[name.split('.').at(-1)] }).end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const browserType = process.env.NEXIA_BROWSER === 'webkit' ? webkit : chromium;
  const executablePath = browserType === chromium ? process.env.NEXIA_CHROMIUM_PATH : undefined;
  const browser = await browserType.launch({ executablePath });
  t.after(() => browser.close());
  const profile = landscape ? 'iPhone 15 landscape' : 'iPhone 15';
  const context = await browser.newContext({ ...devices[profile], defaultBrowserType: browserType.name() });
  if (observe) await context.addInitScript(observe);
  context.setDefaultTimeout(5000);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/Nexia-Mobile/`);
  await page.getByText('Choose a game file to check compatibility.').waitFor();
  await execute({ context, page });
  assert.deepEqual(errors, []);
}
