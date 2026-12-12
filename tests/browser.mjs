import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apkFixture, ipaFixture, linkedIpaFixture, makeZip } from './fixtures.mjs';

import { waitForUpdatedWorker, withLauncher } from './browser-harness.mjs';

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
    await page.getByRole('alert').getByText(/does not match a supported game package/).waitFor();
    await page.getByText('Choose a game file to check compatibility.').waitFor();

    await picker.setInputFiles({ name: 'game.ipa', mimeType: 'application/octet-stream', buffer: ipaFixture() });
    await page.getByText('IPA · ARM32 · Stored on this device', { exact: true }).waitFor();
    await picker.setInputFiles({ name: 'game.apk', mimeType: 'application/octet-stream', buffer: apkFixture() });
    await page.getByText('APK 1.1.7 · ARM32 · Stored on this device', { exact: true }).waitFor();
  });
});

test('updates a cached pre-Blade launcher without closing its tabs or losing the stored IPA', async (t) => {
  await withLauncher(t, async ({ page, context, url, publishUpdate }) => {
    const picker = page.locator('#import-file');
    const blade = { name: 'Blade.ipa', mimeType: 'application/octet-stream', buffer: ipaFixture({ app: 'CW_Blade' }) };
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    await picker.setInputFiles(blade);
    await page.getByRole('alert').getByText(/does not match a supported game package/).waitFor();
    await picker.setInputFiles({ name: 'one.ipa', mimeType: 'application/octet-stream', buffer: ipaFixture() });
    await page.getByText('IPA · ARM32 · Stored on this device', { exact: true }).waitFor();

    publishUpdate();
    const fresh = await context.newPage();
    await fresh.goto(new URL('refresh.html', url).href);
    await fresh.getByText('IPA · ARM32 · Stored on this device', { exact: true }).waitFor();
    await waitForUpdatedWorker(fresh);
    await fresh.getByRole('heading', { name: 'Cartoon Wars 1', exact: true }).waitFor();
    assert.equal(page.isClosed(), false);
    await fresh.locator('#import-file').setInputFiles(blade);
    await fresh.getByRole('heading', { name: 'Cartoon Wars Blade', exact: true }).waitFor();
    await context.setOffline(true);
    await fresh.reload();
    await fresh.getByRole('heading', { name: 'Cartoon Wars Blade', exact: true }).waitFor();
    await fresh.getByText('IPA · ARM32 · Stored on this device', { exact: true }).waitFor();
  }, { previousBladeBuild: true });
});

test('loads the current homepage online and falls back to the cached page offline', async (t) => {
  await withLauncher(t, async ({ page, context, url }) => {
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    const label = page.locator('#build-label');
    const current = await label.textContent();
    await page.evaluate(async (homepage) => {
      const keys = await caches.keys();
      const cache = await caches.open(keys.find((key) => key.startsWith('nexia-mobile-')));
      const entry = await cache.match(homepage);
      const stale = (await entry.text()).replace(/(<meta name="app-build" content=")[^"]+/, '$1cached-example');
      await cache.put(homepage, new Response(stale, { headers: { 'Content-Type': 'text/html' } }));
    }, new URL('index.html', url).href);
    await page.reload();
    await label.getByText(current, { exact: true }).waitFor();
    await context.setOffline(true);
    await page.reload();
    await page.getByText('Build cached-example', { exact: true }).waitFor();
  });
});

test('reopens the installed launcher offline when the host redirects index.html to the root', async (t) => {
  await withLauncher(t, async ({ page, context }) => {
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    await page.locator('#import-file').setInputFiles({
      name: 'one.ipa', mimeType: 'application/octet-stream', buffer: ipaFixture(),
    });
    const stored = page.getByText('IPA · ARM32 · Stored on this device', { exact: true });
    await stored.waitFor();
    await context.setOffline(true);
    await page.reload();
    await stored.waitFor();
  }, { standalone: true, cleanUrls: true });
});

test('lets the owner sign in again when the private site session expires', async (t) => {
  await withLauncher(t, async ({ page, context, url }) => {
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    await context.addCookies([{ url, name: 'session', value: 'expired' }]);
    const response = await page.reload();
    assert.equal(response.status(), 401);
    await page.getByText('Sign in required').waitFor();
    await context.clearCookies();
    await page.reload();
    await page.getByText('Choose a game file to check compatibility.').waitFor();
  }, { cleanUrls: true });
});

test('can reopen the clean refresh and legacy Home Screen addresses offline', async (t) => {
  await withLauncher(t, async ({ page, context, url }) => {
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
    await page.goto(new URL('refresh.html', url).href);
    assert.equal(page.url(), new URL('refresh', url).href);
    await page.getByText('The Nexia launcher is available offline.').waitFor();
    await context.setOffline(true);
    await page.reload();
    await page.getByText('Choose a game file to check compatibility.').waitFor();
    await page.goto(new URL('home-cartoon-wars-1', url).href);
    await page.getByText('Choose a game file to check compatibility.').waitFor();
  }, { cleanUrls: true, standalone: true });
});

test('detects imports on one launcher and restores the last import offline without a title list', async (t) => {
  await withLauncher(t, async ({ page, context, url }) => {
    const heading = (name) => page.getByRole('heading', { level: 1, name, exact: true });
    const importIpa = (buffer) => page.locator('#import-file').setInputFiles({
      name: 'renamed.ipa', mimeType: 'application/octet-stream', buffer,
    });
    await heading('Import a game').waitFor();
    assert.equal(await page.locator('#all-games, #stored-games, #new-home-install').count(), 0);
    const one = ipaFixture();
    const two = ipaFixture({ app: 'CW2', encrypted: true });
    await importIpa(one);
    await heading('Cartoon Wars 1').waitFor();
    await importIpa(two);
    await heading('Cartoon Wars 2').waitFor();
    await page.getByText(/contains an encrypted executable/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Check engine startup' }).count(), 0);
    assert.equal(page.url(), url);

    await page.getByText('The Nexia launcher is available offline.').waitFor();
    await context.setOffline(true);
    await page.reload();
    await heading('Cartoon Wars 2').waitFor();
    await importIpa(one);
    await heading('Cartoon Wars 1').waitFor();
    await page.reload();
    await heading('Cartoon Wars 1').waitFor();
    await page.getByRole('button', { name: 'Remove file' }).click();
    await heading('Cartoon Wars 2').waitFor();
  });
});

test('stores an Infinity Blade IPA above the legacy limit and restores it offline', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'nexia-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ipa = join(directory, 'synthetic.ipa');
  const bytes = linkedIpaFixture({ infinityBlade: true, padding: 64 * 1024 * 1024 });
  const expectedId = createHash('sha256').update(bytes).digest('hex');
  await writeFile(ipa, bytes);
  await withLauncher(t, async ({ context, page }) => {
    await page.locator('#import-file').setInputFiles(ipa);
    await page.getByRole('heading', { name: 'Infinity Blade I' }).waitFor({ timeout: 15000 });
    const status = page.getByText('IPA 1.4.3 · ARM32 · Stored on this device');
    await status.waitFor();
    const stored = () => page.evaluate(async () => {
      const { openStorage } = await import('./storage.js');
      const entry = await (await openStorage()).activePackage();
      return { id: entry.metadata.id, size: entry.file.size, name: entry.file.name };
    });
    const first = await stored();
    assert.equal(first.id, expectedId);
    assert.equal(first.size, bytes.length);
    assert.match(first.name, /^package-.*\.ipa$/);
    assert.equal(await page.locator('#play').isVisible(), false);
    await page.getByText('The Nexia launcher is available offline.').waitFor();
    await context.setOffline(true);
    await page.reload();
    await status.waitFor();
    await page.getByRole('heading', { name: 'Infinity Blade I' }).waitFor();
    await page.locator('#import-file').setInputFiles(ipa);
    await status.waitFor();
    assert.deepEqual(await stored(), first);
    await page.getByRole('button', { name: 'Manage saves' }).click();
    assert.equal(await page.locator('#frame-timing').isVisible(), false);
  }, { storageDirectory: join(directory, 'profile') });
});

test('launches the supported Infinity Blade IPA immediately after import in Safari',
  { skip: !process.env.NEXIA_ENGINE_WASM_FILE }, async (t) => {
    await withLauncher(t, async ({ page }) => {
      await page.locator('#import-file').setInputFiles({ name: 'fixture.ipa', mimeType: 'application/octet-stream',
        buffer: linkedIpaFixture({ infinityBlade: true, playable: true }) });
      // This synthetic executable stops at the missing delegate. Reaching that error proves it launched by itself.
      await page.getByText('The original engine stopped. Export diagnostics to report the failure.').waitFor();
      assert.ok(await page.getByRole('button', { name: 'Play', exact: true }).isVisible());
    });
  });

test('keeps Infinity Blade startup awake and exports diagnostics before the first frame',
  { skip: !process.env.NEXIA_ENGINE_WASM_FILE }, async (t) => {
    await withLauncher(t, async ({ page }) => {
      await page.locator('#import-file').setInputFiles({ name: 'fixture.ipa', mimeType: 'application/octet-stream',
        buffer: linkedIpaFixture({ infinityBlade: true, playable: true }) });
      const notice = page.locator('#startup-notice');
      await notice.waitFor();
      assert.match(await notice.textContent(), /Build [a-f0-9]{12}/);
      assert.deepEqual(await page.evaluate(() => window.testWakeLock), ['screen']);
      const download = page.waitForEvent('download');
      await notice.getByRole('button', { name: 'Export diagnostics' }).click();
      assert.equal((await download).suggestedFilename(), 'nexia-mobile-diagnostics.json');
      await page.evaluate(() => window.finishStartup());
      await page.getByText('The original engine stopped. Export diagnostics to report the failure.').waitFor();
      assert.equal(await notice.isVisible(), false);
      assert.deepEqual(await page.evaluate(() => window.testWakeLock), ['screen', 'released']);
    }, { observe: () => {
      const fetch = window.fetch.bind(window);
      const setTimeout = window.setTimeout.bind(window);
      window.setTimeout = (callback, delay, ...args) => setTimeout(callback, delay === 20000 ? 50 : delay, ...args);
      window.fetch = (url, ...args) => String(url).endsWith('/runtime.wasm')
        ? new Promise((resolve) => { window.finishStartup = () => resolve(fetch(url, ...args)); }) : fetch(url, ...args);
      window.testWakeLock = [];
      Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: {
        async request(type) {
          window.testWakeLock.push(type);
          return { async release() { window.testWakeLock.push('released'); } };
        },
      } });
    } });
  });

test('reads staged Unreal archive fields without reopening an OPFS slice for every field',
  { skip: !process.env.NEXIA_ENGINE_WASM_FILE }, async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'nexia-opfs-test-'));
    t.after(() => rm(profile, { recursive: true, force: true }));
    await withLauncher(t, async ({ page }) => {
      const result = await page.evaluate(async () => {
        const [{ createGuest }, { createObjc }, { bindIosFiles }] = await Promise.all([
          import('./engine/guest.mjs'), import('./engine/objc.mjs'), import('./engine/ios-files.mjs'),
        ]);
        const { instance } = await WebAssembly.instantiateStreaming(fetch('./engine/runtime.wasm'));
        const guest = createGuest(instance.exports, []);
        const objc = createObjc(guest, {});
        const bundlePath = '/Application/Fixture.app';
        const size = 8 * 1024 * 1024 + 80;
        const contents = Uint8Array.from({ length: size }, (_, i) => i % 251);
        const files = bindIosFiles(guest, objc, {
          game: 'infinity-blade-1', bundlePath, bundleMember: (path) => path.split('/').at(-1),
          stat: (name) => name === 'archive.xxx' ? { size } : undefined,
          stream: () => new Blob([contents]).stream(),
        });
        const read = files('_read');
        const seek = files('_lseek');
        const scratch = objc.allocate(384 * 1024);
        const slice = File.prototype.slice;
        const slices = [];
        try {
          const opened = await guest.callAsync(files('_open'), [objc.cString(bundlePath + '/archive.xxx'), 0]);
          if (opened.stop !== 'return' || opened.value !== 3) throw new Error(JSON.stringify(opened));
          File.prototype.slice = function (...args) {
            const part = slice.apply(this, args);
            slices.push(part.size);
            return part;
          };
          const readAt = async (offset, count) => {
            await guest.callAsync(seek, [opened.value, offset, 0, 0]);
            const result = await guest.callAsync(read, [opened.value, scratch, count]);
            const bytes = guest.bytes(scratch, result.value);
            const expected = contents.subarray(offset, offset + count);
            if (bytes.length !== expected.length || !bytes.every((v, i) => v === expected[i])) {
              throw new Error('Staged read mismatch at ' + offset);
            }
          };
          for (const [at, count] of [[0, 5], [14, 8], [4, 5], [65531, 8], [65612, 3], [size - 3, 8], [size, 8]]) {
            await readAt(at, count);
          }
          const windowSize = 2 * 1024 * 1024;
          await readAt(0, 131072);
          await readAt(127494, 350101);
          await readAt(477595, 350101);
          await readAt(windowSize - 12, 12);
          await readAt(windowSize - 10, 131072);
          await readAt(size - 80000, 131072);
          await guest.callAsync(files('_close'), [opened.value]);
          return slices;
        } finally {
          File.prototype.slice = slice;
          await files.close();
          guest.close();
        }
      });
      assert.deepEqual(result, [65536, 65536, 3, 2097152, 2097152, 80000]);
    }, { storageDirectory: profile });
  });

test('requests fullscreen landscape for the Home Screen app', async (t) => {
  await withLauncher(t, async ({ page }) => {
    const href = await page.locator('link[rel=manifest]').getAttribute('href');
    const response = await page.request.get(new URL(href, page.url()).href);
    assert.ok(response.ok());
    const manifest = await response.json();
    assert.equal(manifest.display, 'fullscreen');
    assert.equal(manifest.orientation, 'landscape');
    assert.equal(manifest.id, './');
    assert.equal(manifest.scope, './');
    assert.equal(await page.locator('meta[name=apple-mobile-web-app-capable]').getAttribute('content'), 'yes');
    const appleIcon = await page.locator('link[rel=apple-touch-icon]').getAttribute('href');
    for (const [path, pixels] of [[appleIcon, 180], ...manifest.icons.map((icon) => [icon.src, parseInt(icon.sizes)])]) {
      const icon = await page.request.get(new URL(path, page.url()).href);
      assert.ok(icon.ok());
      const png = await icon.body();
      assert.equal(png.readUInt32BE(16), pixels);
      assert.equal(png.readUInt32BE(20), pixels);
    }
  });
});

test('shows embedded game art, updates the touch icon and preserves legacy Home Screen URLs', async (t) => {
  await withLauncher(t, async ({ page, context, url }) => {
    for (const game of ['cartoon-wars-1', 'cartoon-wars-2', 'cartoon-wars-blade']) {
      const path = `./home-${game}.html`;
      await page.goto(new URL(path, url).href);
      await page.getByRole('heading', { level: 1, name: 'Import a game' }).waitFor();
      assert.equal(await page.locator('link[rel=apple-touch-icon]').getAttribute('href'), `./${game}-180.png`);
      const href = await page.locator('link[rel=manifest]').getAttribute('href');
      const legacy = await (await page.request.get(new URL(href, url).href)).json();
      assert.equal(legacy.id, path);
      assert.equal(legacy.start_url, path);
    }

    async function icon(color) {
      const payload = await page.evaluate((color) => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 12;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 12, 12);
        return canvas.toDataURL().split(',')[1];
      }, color);
      return Buffer.from(payload, 'base64');
    }
    const first = ipaFixture({ icon: await icon('red') });
    const second = ipaFixture({ app: 'CW2', icon: await icon('blue') });
    const setPackage = (buffer) => page.locator('#import-file').setInputFiles({
      name: 'game.ipa', mimeType: 'application/octet-stream', buffer,
    });
    await page.goto(url);
    await setPackage(first);
    const embedded = page.locator('#game-icon[src^="data:"]');
    await embedded.waitFor();
    const firstIcon = await embedded.getAttribute('src');
    assert.equal(await page.locator('link[rel=apple-touch-icon]').getAttribute('href'), './cartoon-wars-1-180.png');
    await setPackage(second);
    await page.getByRole('heading', { level: 1, name: 'Cartoon Wars 2' }).waitFor();
    await embedded.waitFor();
    const secondIcon = await embedded.getAttribute('src');
    assert.notEqual(firstIcon, secondIcon);
    assert.equal(await page.locator('link[rel=apple-touch-icon]').getAttribute('href'), './cartoon-wars-2-180.png');
    assert.equal(await page.getByRole('link', { name: 'Save game icon' }).getAttribute('download'), 'cartoon-wars-2-icon.png');

    await page.getByText('The Nexia launcher is available offline.').waitFor();
    await context.setOffline(true);
    await page.goto(new URL('home-cartoon-wars-1.html', url).href);
    await page.getByRole('heading', { level: 1, name: 'Cartoon Wars 2' }).waitFor();
    await embedded.waitFor();
    assert.equal(await embedded.getAttribute('src'), secondIcon);
    await setPackage(ipaFixture({ app: 'CW_Blade' }));
    await page.getByRole('heading', { level: 1, name: 'Cartoon Wars Blade' }).waitFor();
    await page.locator('#game-icon[src="./cartoon-wars-blade-180.png"]').waitFor();
    assert.equal(await page.locator('link[rel=apple-touch-icon]').getAttribute('href'), './cartoon-wars-blade-180.png');
  });
});

test('fits the scene into the safe viewport without a reserved Exit gutter', async (t) => {
  await withLauncher(t, async ({ page }) => {
    await page.setViewportSize({ width: 560, height: 380 });
    assert.equal(await page.locator('#leave-game').count(), 0);
    const rect = await page.evaluate(() => {
      const screen = document.querySelector('#play-screen');
      screen.hidden = false;
      [['top', 12], ['right', 20], ['bottom', 18], ['left', 65]].forEach(([side, inset]) =>
        screen.style.setProperty('--safe-' + side, inset + 'px'));
      const box = () => document.querySelector('#game').getBoundingClientRect().toJSON();
      const left = box();
      screen.style.setProperty('--safe-left', '20px');
      screen.style.setProperty('--safe-right', '65px');
      return { left, right: box() };
    });
    for (const [box, x] of [[rect.left, 65], [rect.right, 20]]) {
      assert.ok(Math.abs(box.x - x) < 0.5);
      assert.ok(Math.abs(box.width - 475) < 0.5);
      assert.ok(Math.abs(box.height * 1.5 - box.width) < 0.5);
      assert.ok(box.y >= 12 && box.bottom <= 362);
    }
  }, { landscape: true });
});

test('fits the widescreen drawable and its touch targets between iPhone safe areas', async (t) => {
  await withLauncher(t, async ({ page }) => {
    for (const [width, height] of [[874, 402], [402, 874]]) {
      await page.setViewportSize({ width, height });
      const { screen, box, menu, point } = await page.evaluate(async () => {
        const { toGameViewport } = await import('./touch.js');
        const play = document.querySelector('#play-screen');
        play.hidden = false;
        play.toggleAttribute('data-widescreen', true);
        play.style.setProperty('--safe-left', '62px');
        play.style.setProperty('--safe-right', '48px');
        play.style.setProperty('--safe-bottom', '21px');
        const game = document.querySelector('#game');
        game.toggleAttribute('data-native-landscape', true);
        const options = document.querySelector('#play-options');
        options.hidden = false;
        const box = game.getBoundingClientRect();
        return { screen: document.querySelector('.game-viewport').getBoundingClientRect().toJSON(),
          box: box.toJSON(), menu: options.getBoundingClientRect().toJSON(),
          point: toGameViewport(box.x + box.width / 4, box.y + box.height * 0.9, box, 512, 288) };
      });
      assert.ok(Math.abs(box.width - Math.min(screen.width, screen.height * 16 / 9)) < 0.5);
      assert.ok(Math.abs(box.height * 16 / 9 - box.width) < 0.5);
      assert.ok(box.left >= 62 && box.right <= width - 48 && box.bottom <= height - 21);
      assert.ok(menu.width > 0 && menu.height > 0 && (menu.right <= box.left + 0.5 || menu.bottom <= box.top + 0.5));
      assert.ok(point.inside && Math.abs(point.x - 128) < 0.1 && Math.abs(point.y - 259.2) < 0.1);
    }
  }, { landscape: true });
});

test('suppresses WebKit selection and zoom gestures while preserving game taps', async (t) => {
  await withLauncher(t, async ({ page }) => {
    const input = await page.evaluate(async () => {
      const { bindGameGestures, bindTouches } = await import('./touch.js');
      const controller = new AbortController();
      const status = document.querySelector('#package-status');
      const range = document.createRange();
      range.selectNodeContents(status);
      document.getSelection().addRange(range);
      const viewport = document.querySelector('.game-viewport');
      const canvas = document.querySelector('#game');
      viewport.parentElement.hidden = false;
      bindGameGestures(viewport, canvas, controller.signal);
      const received = [];
      const unbind = bindTouches(canvas, (input) => received.push(input.phase), 'left');
      canvas.setPointerCapture = () => {};
      const { x, y, width, height } = canvas.getBoundingClientRect();
      for (let i = 0; i < 12; i++) {
        for (const type of ['pointerdown', 'pointerup']) {
          canvas.dispatchEvent(new PointerEvent(type, { pointerId: 1, pointerType: 'touch', button: 0,
            clientX: x + width / 2, clientY: y + height / 2 }));
        }
      }
      function prevented(target, type, contacts) {
        const event = new Event(type, { bubbles: true, cancelable: true });
        if (contacts) Object.defineProperty(event, 'touches', { value: new Array(contacts) });
        target.dispatchEvent(event);
        return event.defaultPrevented;
      }
      const blocked = ['touchstart', 'selectstart', 'contextmenu', 'dblclick', 'dragstart', 'gesturestart', 'gesturechange'].map((name) =>
        prevented(canvas, name));
      const zoom = [prevented(canvas, 'touchmove', 1), prevented(canvas, 'touchmove', 2), prevented(document, 'gesturestart')];
      const outside = [prevented(status, 'selectstart'), prevented(status, 'gesturestart'),
        prevented(document.querySelector('#play-options'), 'touchstart')];
      const css = getComputedStyle(viewport);
      const result = { blocked, zoom, outside, received, select: css.userSelect, touchAction: css.touchAction,
        viewport: document.querySelector('meta[name=viewport]').content, remainingSelection: document.getSelection().toString() };
      controller.abort();
      unbind();
      return { ...result, afterGame: prevented(canvas, 'gesturestart') };
    });
    assert.deepEqual(input.blocked, Array(7).fill(true));
    assert.deepEqual(input.zoom, [false, true, true]);
    assert.deepEqual(input.outside, [false, false, false]);
    assert.deepEqual(input.received, Array.from({ length: 24 }, (_, i) => i % 2 ? 'up' : 'down'));
    assert.equal(input.select, 'none');
    assert.equal(input.touchAction, 'none');
    assert.doesNotMatch(input.viewport, /user-scalable|maximum-scale/i);
    assert.equal(input.remainingSelection, '');
    assert.equal(input.afterGame, false);
  }, { landscape: true });
});

test('opens audio during the Play tap and cleans up failed sessions',
  { skip: !process.env.NEXIA_ENGINE_WASM_FILE }, async (t) => {
    await withLauncher(t, async ({ page }) => {
      await page.locator('#import-file').setInputFiles({
        name: 'engine.ipa', mimeType: 'application/octet-stream', buffer: linkedIpaFixture({ playable: true }),
      });
      const play = page.getByRole('button', { name: 'Play', exact: true });
      for (let i = 0; i < 2; i++) {
        await play.click();
        await page.getByText(/original engine stopped/).waitFor();
        assert.equal(await page.locator('#play-screen').isVisible(), false);
        assert.equal(await page.locator('main').getAttribute('inert'), null);
      }
      assert.deepEqual(await page.evaluate(() => window.launchAudio), ['gesture', 'closed', 'gesture', 'closed']);
    }, { observe: () => {
      let playClick;
      window.launchAudio = [];
      document.addEventListener('click', (event) => {
        if (event.target.closest('#play')) playClick = event;
      }, true);
      window.AudioContext = class extends window.AudioContext {
        resume() {
          window.launchAudio.push(playClick?.isTrusted && playClick.eventPhase > 0 ? 'gesture' : 'late');
          return super.resume();
        }
        async close() {
          await super.close();
          window.launchAudio.push('closed');
        }
      };
    } });
  });

test('mixes guest PCM into the browser audio destination', async (t) => {
  await withLauncher(t, async ({ page }) => {
    const result = await page.evaluate(async () => {
      const { createGameAudio } = await import('./game-audio.js');
      const context = new OfflineAudioContext(1, 256, 22050);
      const failures = [];
      const audio = createGameAudio(context, () => failures.push(true));
      let decodes = 0;
      context.decodeAudioData = async () => {
        decodes++;
        const decoded = context.createBuffer(1, 128, 22050);
        decoded.getChannelData(0).fill(0.5);
        return decoded;
      };
      const music = { mp3: new Uint8Array([1]) };
      await audio.prepare(music);
      const prepared = decodes;
      audio.play(music, { volume: 0.25 });
      audio.play({ channels: 1, sampleRate: 22050, samples: new Int16Array(128).fill(16384) }, { volume: 0.25 });
      await Promise.resolve();
      const output = (await context.startRendering()).getChannelData(0);
      return { level: output[20], silence: output[200], failures: failures.length, prepared, decodes };
    });
    assert.deepEqual(result, { level: 0.25, silence: 0, failures: 0, prepared: 1, decodes: 1 });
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
    const startup = data.events.find(({ code }) => code === 'engine-ios-uikit');
    assert.equal(startup.engine.stop, 'missing-service');
    assert.equal(startup.engine.phase, 'uikit');
    assert.equal(startup.engine.service, 'UIKit launch delegate');
  });
});

test('draws a native UIKit image in landscape and routes taps within its transformed bounds',
  { skip: !process.env.NEXIA_ENGINE_WASM_FILE }, async (t) => {
    await withLauncher(t, async ({ page }) => {
      const observed = await page.evaluate(async () => {
        const base = new URL('.', document.querySelector('script[type=module]').src);
        const { bindNativeImageViews } = await import(new URL('engine/ios-image-views.mjs', base));
        const { wordFromFloat } = await import(new URL('engine/ios-text.mjs', base));
        const parent = document.createElement('div');
        const canvas = document.createElement('canvas');
        parent.append(canvas);
        document.body.append(parent);
        const icon = document.createElement('canvas');
        const pixels = icon.getContext('2d');
        pixels.fillStyle = '#ff0000';
        pixels.fillRect(0, 0, icon.width, icon.height);
        const view = {
          sourceImage: 3, center: [350, 250].map(wordFromFloat), bounds: [0, 0, 60, 100].map(wordFromFloat),
          transform: [0, -1, 1, 0, 0, 0].map(wordFromFloat),
        };
        const objc = {
          objects: new Map([[1, { children: [2] }], [2, view], [3, { decodedImage: icon }]]),
          find: (_class, selector) => selector === 'touchesEnded:withEvent:',
        };
        const images = bindNativeImageViews(objc, canvas, 480, 320);
        images.draw(1);
        const surface = canvas.nextElementSibling;
        const sample = Array.from(surface.getContext('2d').getImageData(395, 250, 1, 1).data);
        const hit = images.hit(395, 250);
        const missed = images.hit(350, 290) ?? 0;
        view.hidden = true;
        images.draw(1);
        const hidden = surface.hidden;
        const hiddenHit = images.hit(395, 250) ?? 0;
        images.close();
        return { sample, hit, missed, hidden, hiddenHit, removed: !surface.isConnected };
      });
      assert.deepEqual(observed, { sample: [255, 0, 0, 255], hit: 2, missed: 0, hidden: true, hiddenHit: 0, removed: true });
    }, { landscape: true });
  });

test('activates the visible native startup control once through its UIKit touch handlers',
  { skip: !process.env.NEXIA_ENGINE_WASM_FILE }, async (t) => {
    await withLauncher(t, async ({ page }) => {
      const result = await page.evaluate(async () => {
        const [{ createGuest }, { createObjc }, { createUIKit }, { wordFromFloat }] = await Promise.all([
          import('./engine/guest.mjs'), import('./engine/objc.mjs'), import('./engine/uikit-boot.mjs'),
          import('./engine/ios-text.mjs'),
        ]);
        const { instance } = await WebAssembly.instantiateStreaming(fetch('./engine/runtime.wasm'));
        const guest = createGuest(instance.exports, []);
        const objc = createObjc(guest, {});
        const canvas = document.createElement('canvas');
        const host = document.createElement('div');
        host.append(canvas);
        document.body.append(host);
        const ui = createUIKit(guest, objc, { orientation: 'UIInterfaceOrientationLandscapeLeft' }, undefined, undefined,
          { imageCanvas: canvas, pixelsPerPoint: 2 });
        const actions = [];
        const icon = objc.newObject(objc.hostClass('UIImage'), { decodedImage: canvas });
        const launchControl = objc.newObject(objc.hostClass('StartButtonView'), {
          sourceImage: icon, hidden: true, bounds: [0, 0, 40, 80].map(wordFromFloat),
          center: [350, 250].map(wordFromFloat), transform: [0, -1, 1, 0, 0, 0].map(wordFromFloat),
        });
        const menuControl = objc.newObject(objc.hostClass('MenuButtonView'), {
          sourceImage: icon, bounds: [0, 0, 60, 60].map(wordFromFloat),
        });
        objc.on('MenuButtonView', '-touchesEnded:withEvent:', () => actions.push('menu'));
        for (const phase of ['Began', 'Ended']) {
          objc.on('StartButtonView', `-touches${phase}:withEvent:`, (view, set) => {
            const touch = objc.objects.get(objc.objects.get(set).items[0]);
            actions.push([view === launchControl, touch.phase, touch.x, touch.y, touch.pixelsPerPoint]);
          });
        }
        const window = objc.newObject(objc.hostClass('UIWindow'), { children: [menuControl, launchControl] });
        try {
          await objc.invoke(window, 'makeKeyAndVisible');
          ui.drawImageViews();
          await ui.startFromSplash();
          objc.objects.get(launchControl).hidden = false;
          ui.drawImageViews();
          await ui.startFromSplash();
          await ui.startFromSplash();
          return actions;
        } finally {
          ui.close();
          guest.close();
          host.remove();
        }
      });
      assert.deepEqual(result, [[true, 0, 350, 250, 1], [true, 3, 350, 250, 1]]);
    }, { landscape: true });
  });

test('uploads a guest texture and presents a fixed-function frame in WebKit', { skip: !process.env.NEXIA_ENGINE_WASM_FILE }, async (t) => {
  await withLauncher(t, async ({ page }) => {
    const frame = await page.evaluate(async () => {
      const { bindEagl } = await import('./engine/eagl.mjs');
      const { createGuest } = await import('./engine/guest.mjs');
      const { wordFromFloat } = await import('./engine/ios-text.mjs');
      const { createObjc } = await import('./engine/objc.mjs');
      const response = await fetch('./engine/runtime.wasm');
      const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
      const guest = createGuest(instance.exports, [{ address: 0x2000, length: 1024, writable: true }]);
      const canvas = new OffscreenCanvas(1, 1);
      const gl = canvas.getContext('webgl', { alpha: false, depth: true, stencil: false, antialias: false });
      if (!gl) throw new Error('WebGL context unavailable for test');
      const color = new Uint8Array(4);
      const objc = createObjc(guest, {});
      const bridge = bindEagl(guest, objc, {
        canvas, scale: 3,
        onFrame: (size) => {
          presentedSize = size;
          gl.readPixels(6, 6, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, color);
        },
      });
      let presentedSize;
      const contextClass = objc.hostClass('EAGLContext');
      const context = objc.newObject(contextClass);
      await objc.invoke(context, 'initWithAPI:', 1);
      await objc.invoke(contextClass, 'setCurrentContext:', context);
      const layer = objc.newObject(objc.hostClass('CAEAGLLayer'), {
        view: objc.newObject(objc.hostClass('UIView'), { bounds: [0, 0, wordFromFloat(4), wordFromFloat(4)] }),
        scale: wordFromFloat(2),
      });

      function glCall(name, ...args) {
        const stack = 0xffffff00;
        args.slice(4).forEach((word, i) => guest.writeWord(stack + 4 * i, word));
        const registers = [];
        registers[13] = stack;
        const result = guest.call(bridge.resolve('_gl' + name), args.slice(0, 4), 0x10, registers);
        if (result.stop !== 'return') throw new Error(JSON.stringify(result));
        return result.value;
      }

      const names = 0x2000;
      glCall('GenFramebuffersOES', 1, names);
      glCall('BindFramebufferOES', gl.FRAMEBUFFER, guest.readWord(names));
      glCall('GenRenderbuffersOES', 1, names);
      const renderbuffer = guest.readWord(names);
      glCall('BindRenderbufferOES', gl.RENDERBUFFER, renderbuffer);
      const storage = await objc.invoke(context, 'renderbufferStorage:fromDrawable:', gl.RENDERBUFFER, layer);
      if (storage.value !== 1) throw new Error(JSON.stringify(storage));
      glCall('FramebufferRenderbufferOES', gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, renderbuffer);
      const status = glCall('CheckFramebufferStatusOES', gl.FRAMEBUFFER);
      glCall('Viewport', 0, 0, 8, 8);
      glCall('GetRenderbufferParameterivOES', gl.RENDERBUFFER, gl.RENDERBUFFER_WIDTH, names);
      const logicalWidth = guest.readWord(names);
      glCall('GetIntegerv', gl.VIEWPORT, names);
      const logicalViewport = [0, 4, 8, 12].map((offset) => guest.readWord(names + offset));
      const physicalViewport = Array.from(gl.getParameter(gl.VIEWPORT));
      glCall('ClearColor', 0, 0, 0, wordFromFloat(1));
      glCall('Clear', gl.COLOR_BUFFER_BIT);
      glCall('GenTextures', 1, names);
      glCall('BindTexture', gl.TEXTURE_2D, guest.readWord(names));
      guest.bytes(0x2010, 4).set([32, 144, 224, 255]);
      glCall('TexImage2D', gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, 0x2010);
      glCall('TexParameteri', gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      glCall('TexParameteri', gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      glCall('Enable', gl.TEXTURE_2D);
      glCall('TexEnvi', 0x2300, 0x2200, 0x8570); // GL_COMBINE
      glCall('TexEnvi', 0x2300, 0x8572, 0x2100); // GL_COMBINE_ALPHA = GL_MODULATE
      [-1, -1, 1, -1, -1, 1, 1, 1].forEach((word, index) => guest.writeWord(0x2040 + 4 * index, wordFromFloat(word)));
      glCall('EnableClientState', 0x8074);
      glCall('VertexPointer', 2, gl.FLOAT, 0, 0x2040);
      glCall('DrawArrays', gl.TRIANGLE_STRIP, 0, 4);
      const presented = await objc.invoke(context, 'presentRenderbuffer:', gl.RENDERBUFFER);
      const rgba = [...color];
      guest.bytes(0x2010, 1)[0] = 127;
      glCall('TexImage2D', gl.TEXTURE_2D, 0, gl.ALPHA, 1, 1, 0, gl.ALPHA, gl.UNSIGNED_BYTE, 0x2010);
      glCall('TexEnvi', 0x2300, 0x2200, 0x2100); // GL_MODULATE
      glCall('Color4f', wordFromFloat(1), wordFromFloat(0.5), 0, wordFromFloat(1));
      glCall('DrawArrays', gl.TRIANGLE_STRIP, 0, 4);
      await objc.invoke(context, 'presentRenderbuffer:', gl.RENDERBUFFER);
      guest.close();
      return { rgba, alphaTexture: [...color], status, complete: gl.FRAMEBUFFER_COMPLETE, frames: bridge.frames,
        draws: bridge.drawCalls, presented: presented.value, presentedSize, logicalWidth, logicalViewport, physicalViewport };
    });
    assert.deepEqual(frame, { rgba: [32, 144, 224, 255], alphaTexture: [255, 128, 0, 255],
      status: frame.complete, complete: frame.complete, frames: 2, draws: 2, presented: 1,
      presentedSize: { width: 4, height: 4, scale: 3 },
      logicalWidth: 8, logicalViewport: [0, 0, 8, 8], physicalViewport: [0, 0, 12, 12] });
  });
});

test('draws a guest GLES2 shader with both single-sample and multisample renderbuffers',
  { skip: !process.env.NEXIA_ENGINE_WASM_FILE }, async (t) => {
    await withLauncher(t, async ({ page }) => {
      const draw = (multisampling) => page.evaluate(async (multisampling) => {
        const [{ bindEagl }, { createGuest }, { createObjc }, { wordFromFloat }] = await Promise.all([
          import('./engine/eagl.mjs'), import('./engine/guest.mjs'),
          import('./engine/objc.mjs'), import('./engine/ios-text.mjs'),
        ]);
        const { instance } = await WebAssembly.instantiate(await (await fetch('./engine/runtime.wasm')).arrayBuffer());
        const guest = createGuest(instance.exports, [{ address: 0x2000, length: 8192, writable: true }]);
        const objc = createObjc(guest, {});
        const canvas = new OffscreenCanvas(8, 8);
        const gl = canvas.getContext('webgl2', { alpha: false, depth: true, stencil: true, antialias: false });
        const color = new Uint8Array(4);
        const bridge = bindEagl(guest, objc, { canvas, multisampling,
          onFrame: () => gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, color) });
        const cls = objc.hostClass('EAGLContext');
        const context = objc.newObject(cls);
        await objc.invoke(context, 'initWithAPI:', 2);
        await objc.invoke(cls, 'setCurrentContext:', context);
        const layer = objc.newObject(objc.hostClass('CAEAGLLayer'), {
          view: objc.newObject(objc.hostClass('UIView'), { bounds: [0, 0, wordFromFloat(8), wordFromFloat(8)] }),
        });
        const call = (name, ...args) => {
          const stack = 0xffffff00;
          args.slice(4).forEach((word, i) => guest.writeWord(stack + i * 4, word));
          const registers = [];
          registers[13] = stack;
          const result = guest.call(bridge.resolve('_gl' + name), args.slice(0, 4), 0x10, registers);
          if (result.stop !== 'return') throw new Error(JSON.stringify(result));
          return result.value;
        };
        const createName = (kind) => {
          call('Gen' + kind, 1, 0x2000);
          return guest.readWord(0x2000);
        };
        const colorBuffer = createName('Renderbuffers');
        const destination = createName('Framebuffers');
        const drawBuffer = createName('Renderbuffers');
        const source = createName('Framebuffers');
        call('BindRenderbuffer', gl.RENDERBUFFER, colorBuffer);
        if ((await objc.invoke(context, 'renderbufferStorage:fromDrawable:', gl.RENDERBUFFER, layer)).value !== 1) {
          throw new Error('Drawable creation failed');
        }
        call('BindFramebuffer', gl.FRAMEBUFFER, destination);
        call('FramebufferRenderbuffer', gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colorBuffer);
        call('BindRenderbuffer', gl.RENDERBUFFER, drawBuffer);
        call('RenderbufferStorageMultisampleAPPLE', gl.RENDERBUFFER, 4, gl.RGBA8, 8, 8);
        call('GetIntegerv', gl.MAX_SAMPLES, 0x2290);
        call('GetRenderbufferParameteriv', gl.RENDERBUFFER, gl.RENDERBUFFER_SAMPLES, 0x2294);
        const samplesSupported = guest.readWord(0x2290) > 0 && guest.readWord(0x2294) > 0;
        call('BindFramebuffer', gl.FRAMEBUFFER, source);
        call('FramebufferRenderbuffer', gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, drawBuffer);
        const shader = (type, source) => {
          const bytes = new TextEncoder().encode(source + '\0');
          guest.bytes(0x2100, bytes.length).set(bytes);
          guest.writeWord(0x2004, 0x2100);
          const id = call('CreateShader', type);
          call('ShaderSource', id, 1, 0x2004, 0);
          call('CompileShader', id);
          return id;
        };
        const program = call('CreateProgram');
        call('AttachShader', program, shader(gl.VERTEX_SHADER, `
          attribute vec2 p;
          void main() {
            vec2 offsets[2];
            offsets[0] = vec2(0.);
            offsets[1] = vec2(0.);
            gl_Position = vec4(p + offsets[int(p.x > 0.)], 0., 1.);
          }
        `));
        call('AttachShader', program, shader(gl.FRAGMENT_SHADER, 'precision mediump float; void main(){gl_FragColor=vec4(0.,1.,0.,1.);}'));
        call('LinkProgram', program);
        call('UseProgram', program);
        guest.bytes(0x2110, 2).set([112, 0]);
        const position = call('GetAttribLocation', program, 0x2110);
        [-1, -1, 3, -1, -1, 3].forEach((v, i) => guest.writeWord(0x2200 + i * 4, wordFromFloat(v)));
        call('BindBuffer', gl.ARRAY_BUFFER, createName('Buffers'));
        call('BufferData', gl.ARRAY_BUFFER, 24, 0x2200, gl.STATIC_DRAW);
        call('EnableVertexAttribArray', position);
        call('VertexAttribPointer', position, 2, gl.FLOAT, 0, 0, 0);
        call('Viewport', 0, 0, 8, 8);
        call('DrawArrays', gl.TRIANGLES, 0, 3);
        const indexBuffer = createName('Buffers');
        guest.bytes(0x2240, 3).set([1, 2, 3]);
        call('BindBuffer', gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
        call('BufferData', gl.ELEMENT_ARRAY_BUFFER, 3, 0x2240, gl.STATIC_DRAW);
        call('BindBuffer', gl.ARRAY_BUFFER, 0);
        call('VertexAttribPointer', position, 2, gl.FLOAT, 0, 0, 0x2218);
        [0, 0, -1, -1, 3, -1, -1, 3].forEach((value, index) =>
          guest.writeWord(0x2218 + index * 4, wordFromFloat(value)));
        function readClientDraw(draw) {
          call('Clear', gl.COLOR_BUFFER_BIT);
          draw();
          const pixels = new Uint8Array(4);
          call('BindFramebuffer', gl.READ_FRAMEBUFFER, source);
          call('BindFramebuffer', gl.DRAW_FRAMEBUFFER, destination);
          call('ResolveMultisampleFramebufferAPPLE');
          call('BindFramebuffer', gl.READ_FRAMEBUFFER, destination);
          gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          call('BindFramebuffer', gl.FRAMEBUFFER, source);
          return [...pixels];
        }
        const clientDraws = [
          readClientDraw(() => call('DrawArrays', gl.TRIANGLES, 1, 3)),
          readClientDraw(() => call('DrawElements', gl.TRIANGLES, 3, gl.UNSIGNED_BYTE, 0)),
        ];
        call('BindBuffer', gl.ELEMENT_ARRAY_BUFFER, 0);
        clientDraws.push(readClientDraw(() => call('DrawElements', gl.TRIANGLES, 3, gl.UNSIGNED_BYTE, 0x2240)));
        const restoredBindings = [gl.ARRAY_BUFFER_BINDING, gl.ELEMENT_ARRAY_BUFFER_BINDING]
          .every((binding) => gl.getParameter(binding) === null);
        call('BindFramebuffer', gl.READ_FRAMEBUFFER, source);
        call('BindFramebuffer', gl.DRAW_FRAMEBUFFER, destination);
        call('ResolveMultisampleFramebufferAPPLE');
        call('BindFramebuffer', gl.READ_FRAMEBUFFER, destination);
        call('ReadPixels', 4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, 0x2280);
        call('GetBooleanv', gl.COLOR_WRITEMASK, 0x2284);
        const guestRead = [...guest.bytes(0x2280, 8)];
        call('BindRenderbuffer', gl.RENDERBUFFER, colorBuffer);
        for (let frame = 0; frame < 2; frame++) {
          const presented = await objc.invoke(context, 'presentRenderbuffer:', gl.RENDERBUFFER);
          if (presented.value !== 1) throw new Error(JSON.stringify(presented));
        }
        bridge.close();
        guest.close();
        return { rgba: [...color], guestRead, clientDraws, restoredBindings, samplesSupported };
      }, multisampling);
      const expected = {
        rgba: [0, 255, 0, 255], guestRead: [0, 255, 0, 255, 1, 1, 1, 1],
        clientDraws: Array.from({ length: 3 }, () => [0, 255, 0, 255]), restoredBindings: true,
      };
      for (const multisampling of [true, false]) {
        assert.deepEqual(await draw(multisampling), { ...expected, samplesSupported: multisampling });
      }
    });
  });

test('uses intro taps for sound and skip, and recovers from blocked or stalled playback',
  { skip: !process.env.NEXIA_ENGINE_WASM_FILE, timeout: 15000 }, async (t) => {
    await withLauncher(t, async ({ page }) => {
      const runMovie = (mode) => page.evaluate(async (mode) => {
        const [{ bindIosMovies }, { createGuest }, { createObjc }] = await Promise.all([
          import('./engine/ios-movies.mjs'), import('./engine/guest.mjs'), import('./engine/objc.mjs'),
        ]);
        const { instance } = await WebAssembly.instantiate(await (await fetch('./engine/runtime.wasm')).arrayBuffer());
        const guest = createGuest(instance.exports, []);
        const objc = createObjc(guest, {});
        const root = document.createElement('div');
        const canvas = document.createElement('canvas');
        root.append(canvas);
        document.body.append(root);
        let video;
        let replayed;
        const playback = new Promise((resolve) => { replayed = resolve; });
        const create = document.createElement.bind(document);
        const setTimer = window.setTimeout;
        let watchdog;
        window.setTimeout = (callback, delay, ...args) => {
          if (delay !== 20000) return setTimer(callback, delay, ...args);
          watchdog = callback;
          return -1;
        };
        const taps = ['early', 'ready', 'denied', 'audible', 'track'].includes(mode);
        const attempts = [];
        document.createElement = (tag, options) => {
          const node = create(tag, options);
          if (tag !== 'video') return node;
          video = node;
          Object.defineProperty(video, 'src', { writable: true });
          video.play = () => {
            const scheme = video.src.split(':')[0];
            attempts.push([scheme, video.muted]);
            if (attempts.length === (mode === 'audible' ? 1 : 2)) replayed(video.src);
            if (mode === 'decode' && scheme === 'blob') {
              return Promise.reject(new DOMException('Decode failed', 'NotSupportedError'));
            }
            if (mode === 'blocked' || (['muted', 'denied'].includes(mode) && !video.muted) ||
                (taps && mode !== 'audible' && attempts.length === 1)) {
              return Promise.reject(new DOMException('Playback denied', 'NotAllowedError'));
            }
            return Promise.resolve();
          };
          return video;
        };
        const completed = [];
        const stages = [];
        let resumed = 0;
        const movies = bindIosMovies(objc, {
          game: taps ? 'infinity-blade-1' : undefined,
          bundleMember: (path) => path,
          has: (path) => path === 'intro.mp4',
          read: () => Uint8Array.of(1, 2, 3),
        }, canvas, (name, _sender, info) => {
          const reason = objc.objects.get(info).values.get('MPMoviePlayerPlaybackDidFinishReasonUserInfoKey');
          completed.push([name, objc.objects.get(reason).number]);
        }, (stage) => stages.push(stage), {
          resume() { resumed++; },
          movieTrack: mode === 'track' ? async () => ({ sync: () => true, stop() {} }) : undefined,
        });
        try {
          const address = objc.newObject(objc.hostClass('MPMoviePlayerController'));
          const url = objc.newObject(objc.hostClass('NSURL'), { path: 'intro.mp4' });
          await objc.invoke(address, 'initWithContentURL:', url);
          await objc.invoke(address, 'play');
          if (mode === 'stalled') watchdog();
          const source = await playback;
          await new Promise(queueMicrotask);
          if (taps) {
            const film = root.querySelector('.intro-film');
            if (!film || video.controls || root.querySelector('button')) throw new Error('Unexpected movie controls');
            if (mode !== 'early') await movies.drain(true);
            if (mode !== 'audible' && mode !== 'track') {
              if (!video.muted) throw new Error('Missing muted fallback');
              film.click();
              await new Promise((resolve) => setTimer(resolve, 0));
              if (video.muted !== (mode === 'denied') || resumed !== 1 || !movies.playing) {
                throw new Error('First tap must activate sound without skipping');
              }
            }
            if (mode === 'early') {
              film.click();
              if (!movies.playing) throw new Error('Skipped before the first drawable');
              await movies.drain(true);
            }
            if (!movies.playing || film.getAttribute('aria-label') !== 'Continue to game') {
              throw new Error('Expected movie to stay on screen until a fresh tap');
            }
            film.click();
            film.click();
            video.dispatchEvent(new Event('ended'));
          }
          if (mode === 'stalled') watchdog();
          if (mode === 'decode' || mode === 'muted') {
            video.dispatchEvent(new Event('ended'));
            video.dispatchEvent(new Event('ended'));
          }
          const hidden = video.parentElement.style.display === 'none';
          const buttons = root.querySelectorAll('button').length;
          await movies.drain();
          await movies.drain();
          return { ...(taps ? { stages } : {}), attempts, source: source.startsWith('data:') ? source : 'blob', completed,
            failures: movies.failures, hidden, buttons, attached: root.contains(video) };
        } finally {
          document.createElement = create;
          window.setTimeout = setTimer;
          movies.close();
          guest.close();
          root.remove();
        }
      }, mode);
      const completed = (reason) => [['MPMoviePlayerPlaybackDidFinishNotification', reason]];
      const expected = { hidden: true, buttons: 0, attached: false };
      const skipped = { ...expected, completed: completed(2), source: 'blob', failures: 0 };
      for (const mode of ['early', 'ready']) {
        assert.deepEqual(await runMovie(mode), {
          ...skipped, attempts: [['blob', false], ['blob', true], ['blob', false]],
          stages: ['intro-loading', 'intro-muted', 'intro-unmuted', 'intro-skipped'],
        });
      }
      assert.deepEqual(await runMovie('audible'), {
        ...skipped, attempts: [['blob', false]], stages: ['intro-loading', 'intro-skipped'],
      });
      assert.deepEqual(await runMovie('track'), {
        ...skipped, attempts: [['blob', false], ['blob', true]], stages: ['intro-loading', 'intro-skipped'],
      });
      assert.deepEqual(await runMovie('denied'), {
        ...skipped, attempts: [['blob', false], ['blob', true], ['blob', false], ['blob', true]],
        stages: ['intro-loading', 'intro-muted', 'intro-muted', 'intro-skipped'],
      });
      assert.deepEqual(await runMovie('decode'), {
        ...expected, completed: completed(0), attempts: [['blob', false], ['data', false]], source: 'data:video/mp4;base64,AQID', failures: 0,
      });
      assert.deepEqual(await runMovie('muted'), {
        ...expected, completed: completed(0), attempts: [['blob', false], ['blob', true]], source: 'blob', failures: 0,
      });
      assert.deepEqual(await runMovie('blocked'), {
        ...expected, completed: completed(1), attempts: [['blob', false], ['blob', true]], source: 'blob', failures: 1,
      });
      assert.deepEqual(await runMovie('stalled'), {
        ...expected, completed: completed(1), attempts: [['blob', false], ['data', false]], source: 'data:video/mp4;base64,AQID', failures: 1,
      });
    });
  });

test('wraps the original battle tile edges into texture padding without changing sprite padding',
  { skip: !process.env.NEXIA_ENGINE_WASM_FILE }, async (t) => {
    await withLauncher(t, async ({ page }) => {
      const result = await page.evaluate(async () => {
        const { bindCoreGraphics } = await import('./engine/core-graphics.mjs');
        const { createGuest } = await import('./engine/guest.mjs');
        const { wordFromFloat: f } = await import('./engine/ios-text.mjs');
        const { createObjc } = await import('./engine/objc.mjs');
        const { instance } = await WebAssembly.instantiate(await (await fetch('./engine/runtime.wasm')).arrayBuffer());
        const guest = createGuest(instance.exports, [{ address: 0x2000, length: 1024, writable: true }]);
        const objc = createObjc(guest, {});
        const artwork = new OffscreenCanvas(3, 2);
        const ctx = artwork.getContext('2d');
        for (const [x, color] of ['#ff0000', '#00ff00', '#0000ff'].entries()) {
          ctx.fillStyle = color;
          ctx.fillRect(x, 0, 1, 2);
        }
        const bytes = new Uint8Array(await (await artwork.convertToBlob()).arrayBuffer());
        const resolve = bindCoreGraphics(guest, objc, { bundleMember: (name) => name, has: () => true, read: async () => bytes });
        function call(name, ...args) {
          const registers = [];
          registers[13] = 0xffffff00;
          args.slice(4).forEach((word, i) => guest.writeWord(registers[13] + i * 4, word));
          const result = guest.call(resolve(name), args.slice(0, 4), 0x10, registers);
          if (result.stop !== 'return') throw new Error(JSON.stringify(result));
          return result.value;
        }
        const colors = call('_CGColorSpaceCreateDeviceRGB');
        async function draw(name, address) {
          const image = await objc.invoke(objc.hostClass('UIImage'), 'imageWithContentsOfFile:', objc.stringObject(name));
          const source = await objc.invoke(image.value, 'CGImage');
          const target = call('_CGBitmapContextCreate', address, 8, 2, 8, 32, colors, 1);
          call('_CGContextDrawImage', target, f(0), f(0), f(3), f(2), source.value);
          const pixels = guest.bytes(address, 32);
          return Array.from({ length: 8 }, (_, x) => Array.from(pixels.subarray(x * 4, x * 4 + 4)));
        }
        const tiles = [await draw('bg_0.png', 0x2000), await draw('bg_7.png', 0x2040)];
        const sprite = await draw('sprite.png', 0x2080);
        guest.close();
        return { tiles, sprite };
      });
      const red = [255, 0, 0, 255];
      const green = [0, 255, 0, 255];
      const blue = [0, 0, 255, 255];
      const empty = [0, 0, 0, 0];
      for (const tile of result.tiles) assert.deepEqual(tile, [red, green, blue, red, empty, empty, empty, blue]);
      assert.deepEqual(result.sprite, [red, green, blue, empty, empty, empty, empty, empty]);
    });
  });

test('preserves gray glyph coverage and centers text inside the guest bitmap',
  { skip: !process.env.NEXIA_ENGINE_WASM_FILE }, async (t) => {
    await withLauncher(t, async ({ page }) => {
      const result = await page.evaluate(async () => {
        const { bindCoreGraphics } = await import('./engine/core-graphics.mjs');
        const { createGuest } = await import('./engine/guest.mjs');
        const { bindIosText, wordFromFloat } = await import('./engine/ios-text.mjs');
        const { createObjc } = await import('./engine/objc.mjs');
        const wasm = await WebAssembly.instantiate(await (await fetch('./engine/runtime.wasm')).arrayBuffer());
        const guest = createGuest(wasm.instance.exports, [{ address: 0x2000, length: 4096, writable: true }]);
        const objc = createObjc(guest, {});
        bindIosText(guest, objc);
        const resolve = bindCoreGraphics(guest, objc);
        const registers = [];
        registers[13] = 0xffffff00;
        function call(entry, ...args) {
          args.slice(4).forEach((word, index) => guest.writeWord(registers[13] + 4 * index, word));
          const result = guest.call(entry, args.slice(0, 4), 0x10, registers);
          if (result.stop !== 'return') throw new Error(JSON.stringify(result));
          return result.value;
        }
        const f = wordFromFloat;
        const gray = call(resolve('_CGColorSpaceCreateDeviceGray'));
        const context = call(resolve('_CGBitmapContextCreate'), 0x2000, 48, 24, 8, 48, gray, 0);
        call(resolve('_CGContextTranslateCTM'), context, 0, f(24));
        call(resolve('_CGContextScaleCTM'), context, f(1), f(-1));
        call(resolve('_CGContextSetGrayFillColor'), context, f(1), f(0.75));
        call(resolve('_UIGraphicsPushContext'), context);
        const font = (await objc.invoke(objc.hostClass('UIFont'), 'fontWithName:size:', objc.stringObject('Arial'), f(16))).value;
        call(objc.resolve('_objc_msgSend_stret'), 0x2800, objc.stringObject('Av'),
          objc.cString('drawInRect:withFont:lineBreakMode:alignment:'), 0, 0, f(48), f(24), font, 2, 1);
        const pixels = Array.from(guest.bytes(0x2000, 48 * 24));
        const columns = pixels.flatMap((value, index) => value ? [index % 48] : []);
        guest.close();
        return { translucentEdge: pixels.some((value) => value > 0 && value < 255),
          bright: Math.max(...pixels), left: Math.min(...columns), right: Math.max(...columns) };
      });
      assert.equal(result.translucentEdge, true, JSON.stringify(result));
      assert.ok(result.bright >= 190 && result.bright <= 192);
      assert.ok(result.left >= 10 && result.left < 24);
      assert.ok(result.right > 24 && result.right <= 37);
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
      const { encodeFiles } = await import('./engine/save-data.mjs');
      await slot.commit(encodeFiles(new Map([['progress', new Uint8Array([2, 4, 8])]])));
      return metadata.id;
    });
    await page.getByRole('button', { name: 'Remove file' }).click();
    await page.getByText('Choose a game file to check compatibility.').waitFor();
    await page.reload();
    const saves = await page.evaluate(async (id) => {
      const { openStorage } = await import('./storage.js');
      const storage = await openStorage();
      const { decodeFiles } = await import('./engine/save-data.mjs');
      return [
        Array.from(decodeFiles(await storage.saveSlot(id).load()).get('progress')),
        await storage.saveSlot('e'.repeat(64)).load(),
      ];
    }, packageId);
    assert.deepEqual(saves, [[2, 4, 8], null]);
  });
});

test('publishes only closed Bloodline saves and preserves the previous checkpoint across settings writes',
  { skip: !process.env.NEXIA_ENGINE_WASM_FILE }, async (t) => {
    await withLauncher(t, async ({ page }) => {
      const result = await page.evaluate(async () => {
        const [{ openStorage }, { createGuest }, { createObjc }, { bindIosFiles, iosResources }, { decodeFiles }] = await Promise.all([
          import('./storage.js'), import('./engine/guest.mjs'), import('./engine/objc.mjs'),
          import('./engine/ios-files.mjs'), import('./engine/save-data.mjs'),
        ]);
        const { instance } = await WebAssembly.instantiateStreaming(fetch('./engine/runtime.wasm'));
        const guest = createGuest(instance.exports, []);
        const objc = createObjc(guest, {});
        const slot = (await openStorage()).saveSlot('b'.repeat(64));
        const actions = [];
        const resources = iosResources({ game: 'infinity-blade-1', has: () => false }, null, {
          ...slot, onCheckpoint: (action) => actions.push(action),
        });
        const files = bindIosFiles(guest, objc, resources);
        const path = objc.cString('/Documents/SwordSave.bin');
        const data = objc.allocate(4);
        guest.bytes(data, 4).set([1, 2, 3, 4]);
        const read = async () => Array.from(decodeFiles(await slot.load()).get('SwordSave.bin') ?? []);
        const call = async (name, ...args) => {
          const r = await guest.callAsync(files(name), args);
          if (r.stop !== 'return' || r.value === 0xffffffff) throw new Error(name);
          return r.value;
        };
        try {
          const first = await call('_open', path, 0x0601);
          await call('_write', first, data, 2);
          await call('_close', first);
          const second = await call('_open', path, 0x0601);
          await call('_write', second, data + 2, 1);
          await call('_fsync', second);
          const partial = await read();
          await call('_write', second, data + 3, 1);
          await call('_fsync', second);
          await call('_close', second);
          await resources.commit(new Map(resources.documents).set('preferences', Uint8Array.of(5)));
          const latest = await read();
          await slot.restorePrevious();
          return { partial, latest, previous: await read(), actions };
        } finally {
          await files.close();
          guest.close();
        }
      });
      assert.deepEqual(result, { partial: [1, 2], latest: [3, 4], previous: [1, 2], actions: ['saved', 'saved'] });
    });
  });

test('keeps a previous valid save after failed writes and recovers a damaged latest save', async (t) => {
  await withLauncher(t, async ({ page }) => {
    const observed = await page.evaluate(async () => {
      const { openStorage } = await import('./storage.js');
      const { decodeFiles, encodeFiles } = await import('./engine/save-data.mjs');
      const id = 'b'.repeat(64);
      const save = (value) => encodeFiles(new Map([['progress', new Uint8Array([value])]]));
      const read = (bytes) => decodeFiles(bytes).get('progress')[0];
      const raw = await new Promise((resolve, reject) => {
        const request = indexedDB.open('nexia-mobile');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      async function edit(fetchRecord) {
        await new Promise((resolve, reject) => {
          const tx = raw.transaction('saves', 'readwrite');
          const store = tx.objectStore('saves');
          const request = store.get(id);
          request.onsuccess = () => store.put(fetchRecord(request.result), id);
          tx.oncomplete = resolve;
          tx.onabort = reject;
        });
      }
      await edit(() => save(1)); // version 1 stored the native container directly
      const storage = await openStorage();
      const slot = storage.saveSlot(id);
      const legacy = read(await slot.load());
      await slot.commit(save(2));
      await slot.commit(save(2));
      const rejected = await slot.commit(new Uint8Array()).then(() => false, () => true);
      const before = await slot.inspect();
      await edit((record) => {
        record.current.bytes[record.current.bytes.length - 1] ^= 255;
        return record;
      });
      const recovered = await slot.inspect();
      const restored = read(await slot.load());
      await slot.commit(save(3));
      await slot.restorePrevious();
      const rolledBack = read(await slot.load());
      return [legacy, rejected, read(before.current.bytes), read(before.previous.bytes), recovered.recovered, restored, rolledBack];
    });
    assert.deepEqual(observed, [1, true, 2, 1, true, 1, 1]);
  });
});

test('exports and restores a save in an isolated Home Screen storage context', async (t) => {
  await withLauncher(t, async ({ page, url, openContext }) => {
    const importPackage = (target) => target.locator('#import-file').setInputFiles({
      name: 'fixture.apk', mimeType: 'application/octet-stream', buffer: apkFixture(),
    });
    await importPackage(page);
    await page.getByText(/Stored on this device/).waitFor();
    await page.evaluate(async () => {
      const { openStorage } = await import('./storage.js');
      const { encodeFiles } = await import('./engine/save-data.mjs');
      const storage = await openStorage();
      const id = (await storage.activePackage()).metadata.id;
      await storage.saveSlot(id).commit(encodeFiles(new Map([['progress', new Uint8Array([27])]])));
    });
    await page.getByRole('button', { name: 'Manage saves' }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Export save backup' }).click();
    const exported = await download;
    assert.equal(exported.suggestedFilename(), 'cartoon-wars.nexiasave');

    const isolated = await openContext();
    await isolated.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
    const other = await isolated.newPage();
    await other.goto(url);
    await other.getByText('Choose a game file to check compatibility.').waitFor();
    await importPackage(other);
    await other.getByText(/Stored on this device/).waitFor();
    await other.getByRole('button', { name: 'Manage saves' }).click();
    await other.getByText('No progress has been saved yet.').waitFor();
    await other.locator('#backup-file').setInputFiles({ name: 'bad.nexiasave', mimeType: 'application/octet-stream', buffer: Buffer.from('bad') });
    await other.getByText(/not a valid Nexia Mobile save backup/).waitFor();
    await other.locator('#backup-file').setInputFiles(await exported.path());
    await other.getByRole('button', { name: 'Restore selected backup' }).click();
    await other.getByText('Save restored.', { exact: true }).waitFor();
    assert.equal(await other.evaluate(async () => {
      const { openStorage } = await import('./storage.js');
      const { decodeFiles } = await import('./engine/save-data.mjs');
      const storage = await openStorage();
      const id = (await storage.activePackage()).metadata.id;
      return decodeFiles(await storage.saveSlot(id).load()).get('progress')[0];
    }), 27);
  });
});
