import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium, devices, webkit } from 'playwright';
import { apkFixture, ipaFixture, linkedIpaFixture, makeZip } from './fixtures.mjs';

const mime = {
  'html': 'text/html', 'js': 'text/javascript', 'mjs': 'text/javascript', 'css': 'text/css',
  'webmanifest': 'application/manifest+json', 'wasm': 'application/wasm',
};

async function withLauncher(t, execute) {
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
  const context = await browser.newContext({ ...devices['iPhone 15'], defaultBrowserType: browserType.name() });
  context.setDefaultTimeout(5000);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/Nexia-Mobile/`);
  await page.getByText('Choose a game file to check compatibility.').waitFor();
  await execute({ context, page });
  assert.deepEqual(errors, []);
}

test('opens an unrestricted file picker and validates files after selection', async (t) => {
  await withLauncher(t, async ({ page }) => {
    const picker = page.locator('#import-file');
    assert.equal(await picker.getAttribute('accept'), null);
    assert.equal(await picker.getAttribute('webkitdirectory'), null);

    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByText('Choose APK or IPA', { exact: true }).click(),
    ]);
    await chooser.setFiles({
      name: 'unrelated.zip',
      mimeType: 'application/octet-stream',
      buffer: makeZip([['notes.txt', Buffer.from('unrelated file')]]),
    });
    await page.getByRole('alert').getByText(/does not match the supported Cartoon Wars 1 package layouts/).waitFor();
    await page.getByText('Choose a game file to check compatibility.').waitFor();

    await picker.setInputFiles({ name: 'game.ipa', mimeType: 'application/octet-stream', buffer: ipaFixture() });
    await page.getByText('IPA · ARM32 · Stored on this device', { exact: true }).waitFor();
    await picker.setInputFiles({ name: 'game.apk', mimeType: 'application/octet-stream', buffer: apkFixture() });
    await page.getByText('APK 1.1.7 · ARM32 · Stored on this device', { exact: true }).waitFor();
  });
});

test('requests fullscreen landscape for the Home Screen app', async (t) => {
  await withLauncher(t, async ({ page }) => {
    const href = await page.locator('link[rel=manifest]').getAttribute('href');
    const response = await page.request.get(new URL(href, page.url()).href);
    assert.ok(response.ok());
    const manifest = await response.json();
    assert.equal(manifest.display, 'fullscreen');
    assert.equal(manifest.orientation, 'landscape');
  });
});

test('runs the engine startup check offline in a worker', { skip: !process.env.NEXIA_ENGINE_WASM_FILE }, async (t) => {
  await withLauncher(t, async ({ context, page }) => {
    await page.locator('#import-file').setInputFiles({
      name: 'engine.ipa', mimeType: 'application/octet-stream', buffer: linkedIpaFixture(),
    });
    await page.getByText('IPA · ARM32 · Stored on this device', { exact: true }).waitFor();
    await page.getByText('The Nexia launcher is available offline.').waitFor();
    await context.setOffline(true);
    await page.reload();
    await page.getByRole('button', { name: 'Check engine startup', exact: true }).click();
    await page.getByText(/Original iOS code reached UIKit startup/).waitFor({ timeout: 18000 });
    assert.equal(await page.getByRole('button', { name: 'Play', exact: true }).count(), 0);
    const [report] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export diagnostics' }).click(),
    ]);
    const data = JSON.parse(await readFile(await report.path(), 'utf8'));
    assert.ok(data.events.some(({ code }) => code === 'engine-ios-uikit'));
  });
});

test('keeps the imported package available offline and exports private diagnostics', async (t) => {
  await withLauncher(t, async ({ context, page }) => {
    const picker = page.locator('#import-file');
    await picker.setInputFiles({ name: 'broken.ipa', mimeType: 'application/zip', buffer: ipaFixture({ truncate: true }) });
    await page.getByRole('alert').getByText(/cuts off inside the iOS executable/).waitFor();
    const requests = [];
    page.on('request', (request) => requests.push(request.method()));
    await picker.setInputFiles({ name: 'PRIVATE.apk', mimeType: 'application/zip', buffer: apkFixture() });
    await page.getByText(/APK 1\.1\.7 · ARM32 · Stored on this device/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Play', exact: true }).count(), 0);
    await page.getByText('The Nexia launcher is available offline.').waitFor();
    const [report] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export diagnostics' }).click(),
    ]);
    const raw = await readFile(await report.path(), 'utf8');
    assert.ok(!raw.includes('PRIVATE'));
    const reportData = JSON.parse(raw);
    assert.equal(reportData.packageVersion, '1.1.7');
    assert.equal(reportData.offlineShellReady, true);
    for (const code of ['truncated-ios-executable', 'package-imported', 'engine-unavailable']) {
      assert.ok(reportData.events.some((entry) => entry.code === code));
    }
    assert.ok(requests.every((method) => method === 'GET'));

    await context.setOffline(true);
    await page.reload();
    await page.getByText(/APK 1\.1\.7 · ARM32 · Stored on this device/).waitFor();
    const reloaded = await page.evaluate(async () => {
      const { openStorage } = await import('./storage.js');
      const stored = await (await openStorage()).activePackage();
      return Array.from(new Uint8Array(await stored.file.arrayBuffer()));
    });
    assert.deepEqual(reloaded, Array.from(apkFixture()));
    await page.getByRole('button', { name: 'Remove file' }).click();
    await page.getByText('Choose a game file to check compatibility.').waitFor();
    await page.reload();
    await page.getByText('Choose a game file to check compatibility.').waitFor();
  });
});

test('commits per-package saves across browser reloads and keeps them after file removal', async (t) => {
  await withLauncher(t, async ({ page }) => {
    const file = apkFixture();
    await page.locator('#import-file').setInputFiles({ name: 'fixture.apk', mimeType: 'application/zip', buffer: file });
    await page.getByText(/APK 1\.1\.7 · ARM32 · Stored on this device/).waitFor();
    const packageId = await page.evaluate(async () => {
      const { openStorage } = await import('./storage.js');
      const storage = await openStorage();
      const { metadata } = await storage.activePackage();
      const slot = storage.saveSlot(metadata.id);
      await slot.commit(new Uint8Array([2, 4, 8]));
      return metadata.id;
    });
    await page.getByRole('button', { name: 'Remove file' }).click();
    await page.getByText('Choose a game file to check compatibility.').waitFor();
    await page.reload();
    const saves = await page.evaluate(async (id) => {
      const { openStorage } = await import('./storage.js');
      const storage = await openStorage();
      return [
        Array.from(await storage.saveSlot(id).load()),
        await storage.saveSlot('e'.repeat(64)).load(),
      ];
    }, packageId);
    assert.deepEqual(saves, [[2, 4, 8], null]);
  });
});
