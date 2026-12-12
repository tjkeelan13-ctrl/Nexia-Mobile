import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { waitForUpdatedWorker, withLauncher } from './browser-harness.mjs';

const gameFile = process.env.NEXIA_TEST_IPA;
const gameFile2 = process.env.NEXIA_TEST_CW2_IPA;
const bladeFile = process.env.NEXIA_TEST_BLADE_IPA;
const infinityBladeFile = process.env.NEXIA_TEST_INFINITY_BLADE_IPA;
const GAME = Object.freeze({
  menu: '43,102,36',
  stage: '19,76,97',
  tutorial: '20,77,90',
  clear: '39,92,32',
});

// The observer reads rendered pixels and the audio signal. Input comes from the browser.
function observeGame() {
  const observation = { frames: 0, peak: 0, corner: '' };
  window.gameObservation = observation;
  const getContext = HTMLCanvasElement.prototype.getContext;
  const observed = new WeakSet();
  HTMLCanvasElement.prototype.getContext = function (type, ...args) {
    const gl = getContext.call(this, type, ...args);
    if (type !== 'webgl' || !gl || this.id !== 'game' || observed.has(gl)) return gl;
    observed.add(gl);
    observation.corner = '';
    let framebuffer;
    const bind = gl.bindFramebuffer.bind(gl);
    gl.bindFramebuffer = (target, value) => {
      framebuffer = value;
      bind(target, value);
    };
    const draw = gl.drawArrays.bind(gl);
    const pixel = new Uint8Array(4);
    gl.drawArrays = (...params) => {
      draw(...params);
      if (framebuffer) return;
      const scale = gl.drawingBufferWidth / 320;
      const center = Math.floor(scale / 2);
      gl.readPixels(center, center, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      observation.corner = [pixel[0], pixel[1], pixel[2]].join(',');
      observation.frames++;
      if (observation.region) {
        const [x, y, width, height] = observation.region;
        const bytes = new Uint8Array(width * height * scale ** 2 * 4);
        gl.readPixels(x * scale, y * scale, width * scale, height * scale, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        let signature = 2166136261;
        for (const byte of bytes) signature = Math.imul(signature ^ byte, 16777619);
        observation.signature = signature >>> 0;
        observation.region = null;
      }
    };
    return gl;
  };

  const Audio = window.AudioContext;
  if (Audio) {
    window.AudioContext = class extends Audio {
      createGain() {
        const gain = super.createGain();
        if (!this.observer) {
          this.observer = this.createAnalyser();
          this.observer.fftSize = 256;
          const samples = new Float32Array(256);
          const timer = setInterval(() => {
            if (this.state === 'closed') {
              clearInterval(timer);
              return;
            }
            this.observer.getFloatTimeDomainData(samples);
            for (const sample of samples) observation.peak = Math.max(observation.peak, Math.abs(sample));
          }, 80);
        }
        gain.connect(this.observer);
        return gain;
      }
    };
  }
}

const options = { skip: !gameFile, timeout: 360000 };
async function show(page, scene, timeout = 45000) {
  await page.waitForFunction((expected) => expected.every((value, i) =>
    Math.abs(Number(window.gameObservation.corner.split(',')[i]) - value) <= 3),
  scene.split(',').map(Number), { timeout });
}
function matchesScene(actual, expected) {
  return expected.split(',').every((value, i) => Math.abs(Number(actual.split(',')[i]) - Number(value)) <= 3);
}
async function waitForFrames(page, count = 5) {
  const before = await page.evaluate(() => window.gameObservation.frames);
  await page.waitForFunction((target) => window.gameObservation.frames >= target, before + count);
}
async function play(page) {
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await show(page, GAME.menu);
}
async function tap(page, x, y, hold = 100) {
  const box = await page.locator('#game').boundingBox({ timeout: 15000 });
  assert.ok(box);
  const px = box.x + box.width * x / 480;
  const py = box.y + box.height * y / 320;
  await page.mouse.move(px, py);
  await page.mouse.down();
  await page.waitForTimeout(hold);
  await page.mouse.up();
}
async function touch(page, x, y) {
  const box = await page.locator('#game').boundingBox({ timeout: 15000 });
  assert.ok(box);
  await page.touchscreen.tap(box.x + box.width * x / 480, box.y + box.height * y / 320);
}
async function importGame(page, file = gameFile) {
  await page.locator('#import-file').setInputFiles(file);
  await page.waitForFunction(() => document.querySelector('#offline-status').textContent.includes('available offline.'));
  await page.waitForFunction(() => document.querySelector('#package-status').textContent.includes('Stored on this device'));
}

function observeInfinityBlade() {
  const getContext = HTMLCanvasElement.prototype.getContext;
  const observed = new WeakSet();
  window.originalSceneVisible = false;
  HTMLCanvasElement.prototype.getContext = function (type, ...args) {
    const gl = getContext.call(this, type, ...args);
    if (this.id !== 'game' || type !== 'webgl2' || !gl || observed.has(gl)) return gl;
    observed.add(gl);
    let frame = 0;
    let framebuffer;
    const bind = gl.bindFramebuffer.bind(gl);
    gl.bindFramebuffer = (target, buffer) => {
      if (target !== gl.READ_FRAMEBUFFER) framebuffer = buffer;
      return bind(target, buffer);
    };
    const draw = gl.drawArrays.bind(gl);
    const size = 32;
    const pixels = new Uint8Array(size * size * 4);
    gl.drawArrays = (...params) => {
      draw(...params);
      if (framebuffer || window.originalSceneVisible || ++frame % 24) return;
      // Read the presented image before WebKit clears the drawing buffer.
      gl.readPixels((gl.drawingBufferWidth - size) >> 1, (gl.drawingBufferHeight - size) >> 1,
        size, size, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let lit = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] + pixels[i + 1] + pixels[i + 2] > 90) lit++;
      }
      window.originalSceneVisible = lit > size * size / 4;
    };
    return gl;
  };
}

test('starts the original Infinity Blade I encounter automatically after offline import',
  { skip: !infinityBladeFile, timeout: 660000 }, async (t) => {
    const profile = await mkdtemp(join(tmpdir(), 'nexia-infinity-test-'));
    t.after(() => rm(profile, { recursive: true, force: true }));
    await withLauncher(t, async ({ context, page }) => {
      await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
      await context.setOffline(true);

      await page.evaluate(() => {
        document.addEventListener('ended', (event) => {
          if (event.target instanceof HTMLVideoElement) {
            window.originalIntroDuration = event.target.currentTime;
            window.introAudioEnabled = !event.target.muted && event.target.volume > 0;
          }
        }, true);
      });
      await page.locator('#import-file').setInputFiles(infinityBladeFile);
      await page.waitForFunction(() => document.querySelector('#game-title').textContent === 'Infinity Blade I' ||
        document.querySelector('#import-error').textContent, undefined, { timeout: 60000 });
      assert.equal(await page.locator('#import-error').textContent(), '');
      const movie = page.locator('.intro-film');
      await movie.waitFor({ timeout: 120000 });
      await page.waitForFunction(() => document.querySelector('.intro-film video')?.currentTime > 0.5);
      assert.equal(await movie.locator('button, video[controls]').count(), 0);
      if (await movie.getAttribute('aria-label') === 'Turn on intro sound') await movie.tap();
      await page.locator('#game[data-native-landscape]').waitFor({ timeout: 420000 });
      assert.deepEqual(await page.locator('#game').evaluate((node) => [node.width, node.height]), [768, 432]);
      // Unreal can prepare its drawable while the original intro is still on screen.
      await page.waitForFunction(() => window.originalIntroDuration > 0, undefined, { timeout: 100000 });
      const movieSeconds = await page.evaluate(() => window.originalIntroDuration);
      assert.ok(movieSeconds >= 66 && movieSeconds < 67, `Unexpected intro playback time ${movieSeconds}`);
      assert.equal(await page.evaluate(async () => {
        if (window.introAudioEnabled) return true;
        const db = await (await import('./storage.js')).openStorage();
        return (await db.loadDiagnostics()).some(({ code }) => code === 'startup-intro-soundtrack');
      }), true);
      const start = page.locator('.game-surface canvas[aria-hidden=true]');
      await page.locator('#play-options').waitFor({ timeout: 30000 });
      await page.waitForFunction(() => window.originalSceneVisible, undefined, { timeout: 180000, polling: 500 });
      await start.waitFor({ state: 'hidden', timeout: 30000 });
      assert.equal(await movie.count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Play intro video' }).count(), 0);
      assert.equal(await page.locator('#play-screen').isVisible(), true);
      assert.equal(await page.locator('#engine-status').textContent(), 'Original engine running.');
      // Frame stats are session-local and need at least one second of active play.
      await page.waitForTimeout(1250);
      await page.locator('#play-options').tap();
      await page.locator('#frame-timing').waitFor();
      assert.match(await page.locator('#frame-timing').innerText(), /^\d+\.\d FPS over \d+\.\d s · 768 × 432$/);
      await page.locator('#close-device').tap();
      await page.locator('#device-dialog').waitFor({ state: 'hidden' });
    }, { landscape: true, standalone: true, storageDirectory: profile, observe: observeInfinityBlade });
  });

test('runs the original Cartoon Wars 2 new game, hero purchase, Act I combat and offline relaunch',
  { skip: !gameFile2, timeout: 260000 }, async (t) => {
    await withLauncher(t, async ({ context, page, url }) => {
      const title = '19,127,151';
      const hero = '232,235,25';
      const acts = '148,148,148';
      const kingdom = '25,25,25';
      const tutorial = '0,0,107';
      const battle = '139,139,139';
      await page.goto(new URL('home-cartoon-wars-2.html', url).href);
      await page.getByText('The Nexia launcher is available offline.').waitFor();
      await importGame(page, gameFile2);
      await show(page, title);
      await page.waitForFunction(() => window.gameObservation.peak > 0.05);
      const originalSave = await savedBytes(page);
      assert.ok(originalSave.length);

      await touch(page, 60, 285);
      await waitForFrames(page, 5);
      await touch(page, 188, 267);
      await show(page, hero, 95000);
      await touch(page, 240, 267);
      await waitForFrames(page, 5);
      await touch(page, 195, 297);
      await waitForFrames(page, 5);
      await touch(page, 335, 297);
      await waitForFrames(page, 5);
      await touch(page, 451, 28);
      await show(page, acts);
      await touch(page, 81, 248);
      await show(page, kingdom);
      await touch(page, 413, 258);
      await waitForFrames(page, 6);
      await touch(page, 188, 267);
      await waitForFrames(page, 12);
      const checkpoint = await savedBytes(page);
      assert.ok(checkpoint.length);
      assert.notDeepEqual(checkpoint, originalSave, 'Original hero selection did not update the save');
      // The game displays a save notice before returning to the map.
      await touch(page, 240, 267);
      await waitForFrames(page, 10);
      await touch(page, 411, 162);
      await show(page, tutorial);
      await touch(page, 183, 295);
      await waitForFrames(page, 5);
      await touch(page, 183, 295);
      await show(page, battle);
      for (let i = 0; i < 10; i++) {
        await touch(page, 183, 295);
        await waitForFrames(page, 12);
      }
      await tap(page, 444, 291, 650);
      await waitForFrames(page, 12);
      assert.equal(await page.locator('#play-screen').isVisible(), true);

      await context.setOffline(true);
      await page.reload();
      await show(page, title);
      assert.deepEqual(await savedBytes(page), checkpoint);
    }, { standalone: true, landscape: true, observe: observeGame });
  });
async function savedBytes(page) {
  return page.evaluate(async () => {
    const { openStorage } = await import('./storage.js');
    const storage = await openStorage();
    const { metadata } = await storage.activePackage();
    const data = await storage.saveSlot(metadata.id).load();
    return data ? Array.from(data) : [];
  });
}
async function savedProgress(page) {
  return page.evaluate(async () => {
    const [{ openStorage }, { decodeFiles }] = await Promise.all([
      import('./storage.js'), import('./engine/save-data.mjs'),
    ]);
    const storage = await openStorage();
    const { metadata } = await storage.activePackage();
    const bytes = decodeFiles(await storage.saveSlot(metadata.id).load()).get('lev.bz');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { stage: view.getUint32(0, true), gold: view.getUint32(4, true), warrior: view.getUint32(8, true) };
  });
}
async function frameRegion(page, region = [220, 100, 80, 280]) {
  return page.evaluate(async (coords) => {
    const observation = window.gameObservation;
    observation.region = coords;
    const deadline = performance.now() + 3000;
    while (observation.region && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    if (observation.region) throw new Error('Frame did not render');
    return observation.signature;
  }, region);
}

test('clears the original Blade first battle and restores Stage 2 offline',
  { skip: !bladeFile, timeout: 360000 }, async (t) => {
    await withLauncher(t, async ({ context, page, url }) => {
      const title = '46,46,29';
      const stageMenu = '144,161,168';
      const tutorialBattle = '132,179,78';
      const nativeLevel = async () => {
        const [{ openStorage }, { decodeFiles }] = await Promise.all([
          import('./storage.js'), import('./engine/save-data.mjs'),
        ]);
        const storage = await openStorage();
        const { metadata } = await storage.activePackage();
        const files = decodeFiles(await storage.saveSlot(metadata.id).load());
        return Array.from(files.get('lev2.bz') ?? []);
      };
      await page.goto(new URL('home-cartoon-wars-blade.html', url).href);
      await importGame(page, bladeFile);
      await show(page, title);
      assert.equal(await page.locator('main').isVisible(), false);
      assert.deepEqual(await page.locator('#game').evaluate((canvas) => [canvas.width, canvas.height]), [960, 1440]);
      await page.waitForFunction(() => window.gameObservation.peak > 0.05);

      await touch(page, 240, 155);
      await show(page, '0,0,0');
      await show(page, stageMenu, 65000);
      const beforeBattle = await page.evaluate(nativeLevel);
      assert.ok(beforeBattle.length);
      await touch(page, 304, 285);
      await show(page, tutorialBattle);
      const contact = (phase, id, x, y) => page.evaluate(({ phase, id, x, y }) => {
        const canvas = document.querySelector('#game');
        const bounds = canvas.getBoundingClientRect();
        canvas.setPointerCapture = () => {};
        canvas.dispatchEvent(new PointerEvent('pointer' + phase, {
          pointerId: id, pointerType: 'touch', button: 0, bubbles: true,
          clientX: bounds.x + bounds.width * x / 480, clientY: bounds.y + bounds.height * y / 320,
        }));
      }, { phase, id, x, y });
      await touch(page, 419, 263);
      await page.waitForTimeout(450);
      await contact('down', 2, 397, 253);
      // The solid gray results panel covers this portrait framebuffer point at Stage Clear.
      const clearPanel = new Uint8Array(9 * 4).map((_, index) => index % 4 === 3 ? 255 : 30);
      let clearSignature = 2166136261;
      for (const byte of clearPanel) clearSignature = Math.imul(clearSignature ^ byte, 16777619);
      let cleared = false;
      for (let turn = 0; turn < 330; turn++) {
        assert.equal(await page.locator('#game').isVisible(), true, 'Original engine stopped before Stage Clear');
        if (turn % 12 === 0 && await frameRegion(page, [195, 470, 1, 1]) === clearSignature >>> 0) {
          cleared = true;
          break;
        }
        const attackX = turn % 16 < 8 ? 450 : 344;
        await contact('move', 2, attackX, 253);
        if (turn % 18 === 0) {
          const x = turn % 36 === 0 ? 112 : 57;
          const y = [222, 273, 250][Math.floor(turn / 18) % 3];
          await contact('down', 1, 85, 249);
          await contact('move', 1, x, y);
          await page.waitForTimeout(300);
          await contact('up', 1, x, y);
        }
        if (turn % 10 === 0) {
          await contact('up', 2, attackX, 253);
          await contact('down', 2, 397, 253);
        }
        await page.waitForTimeout(260);
      }
      assert.ok(cleared, 'Blade Stage 1 was not cleared by the original controls');
      await contact('up', 2, 397, 253);
      await touch(page, 240, 218);
      await show(page, stageMenu);
      const deadline = Date.now() + 3000;
      let progress;
      do {
        progress = await page.evaluate(nativeLevel);
        if (progress.some((byte, index) => byte !== beforeBattle[index])) break;
        await page.waitForTimeout(50);
      } while (Date.now() < deadline);
      assert.notDeepEqual(progress, beforeBattle, 'Stage Clear did not advance the native level save');

      await context.setOffline(true);
      await page.reload();
      await show(page, title);
      assert.equal(await page.locator('main').isVisible(), false);
      assert.deepEqual(await page.evaluate(nativeLevel), progress);
      await touch(page, 240, 155);
      await show(page, stageMenu);
      await touch(page, 304, 285);
      await page.waitForFunction((menu) => {
        const { corner } = window.gameObservation;
        return corner !== menu && corner !== '0,0,0' && corner !== '';
      }, stageMenu);
      await waitForFrames(page, 20);
      assert.equal(await page.locator('#game').isVisible(), true, 'Original engine stopped starting the next battle');
    }, { standalone: true, landscape: true, observe: observeGame });
  });

test('opens the original title from the Home Screen and keeps a native save through an offline update', options, async (t) => {
  await withLauncher(t, async ({ context, page, url, openContext, publishUpdate }) => {
    await importGame(page);
    await show(page, GAME.menu);
    assert.equal(await page.locator('main').isVisible(), false);
    await context.setOffline(true);
    await page.reload();
    await show(page, GAME.menu);
    assert.equal(await page.getByRole('button', { name: 'Exit game' }).count(), 0);
    assert.deepEqual(await page.locator('#game').evaluate((canvas) => [canvas.width, canvas.height]), [960, 1440]);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    const paused = await page.evaluate(() => window.gameObservation.frames);
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => window.gameObservation.frames), paused);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await page.waitForFunction((frames) => window.gameObservation.frames > frames, paused);
    await show(page, GAME.menu);
    await waitForFrames(page);
    const settingsBefore = await savedBytes(page);
    await tap(page, 270, 222, 150);
    await waitForFrames(page);
    await tap(page, 360, 232, 150); // Original Blood toggle.
    await waitForFrames(page);
    await tap(page, 240, 285, 150); // Original Config OK checkpoint.
    await waitForFrames(page);
    await show(page, GAME.menu);
    assert.notDeepEqual(await savedBytes(page), settingsBefore, 'Original Config did not save its changed setting');
    await touch(page, 270, 163);
    const alert = page.getByRole('dialog');
    await alert.getByRole('button', { name: 'Cancel', exact: true }).click();
    await show(page, GAME.menu);
    await touch(page, 270, 163);
    await alert.getByRole('button', { name: 'New Game', exact: true }).click();
    await show(page, GAME.stage);
    const headline = await frameRegion(page);
    await touch(page, 330, 215);
    await alert.getByText('Successfully Saved', { exact: true }).waitFor();
    await alert.getByRole('button', { name: 'OK', exact: true }).click();
    const written = await savedBytes(page);
    assert.ok(written.length > 0);
    await page.locator('#play-options').click();
    const device = page.getByRole('dialog', { name: 'Device options' });
    const downloaded = page.waitForEvent('download');
    await device.getByRole('link', { name: 'Export save backup' }).click();
    const backup = await downloaded;
    const backupPath = await backup.path();
    await device.getByRole('button', { name: 'Done' }).click();

    const audio = await page.evaluate(() => window.gameObservation.peak);
    assert.ok(audio > 0.02, 'Original audio reaches the Web Audio mixer');
    await context.setOffline(false);
    publishUpdate();
    await page.evaluate(async () => (await navigator.serviceWorker.ready).update());
    await waitForUpdatedWorker(page);
    const metadata = await page.locator('meta[name=app-build]').getAttribute('content');
    assert.equal(metadata.startsWith('update-'), false);
    await page.close();

    const reopened = await context.newPage();
    await reopened.goto(new URL('/outside-app', url).href);
    await reopened.waitForFunction(async (scope) => {
      const registration = await navigator.serviceWorker.getRegistration(scope);
      return registration?.active?.state === 'activated' && !registration.waiting;
    }, url);
    await context.setOffline(true);
    await reopened.goto(url);
    assert.equal(await reopened.locator('meta[name=app-build]').getAttribute('content'), 'update-' + metadata);
    await show(reopened, GAME.menu);
    assert.equal(await reopened.locator('main').isVisible(), false);
    assert.deepEqual(await savedBytes(reopened), written);
    await touch(reopened, 400, 164);
    await show(reopened, GAME.stage);
    assert.equal(await frameRegion(reopened), headline);
    await reopened.close();

    const separate = await openContext();
    const migrated = await separate.newPage();
    await migrated.goto(url);
    await migrated.getByText('Choose a game file to check compatibility.').waitFor();
    await importGame(migrated);
    await show(migrated, GAME.menu);
    await migrated.locator('#play-options').click();
    const tools = migrated.getByRole('dialog', { name: 'Device options' });
    await tools.locator('#backup-file').setInputFiles(backupPath);
    await tools.getByRole('button', { name: 'Restore selected backup' }).click();
    await tools.getByText('Save restored.', { exact: true }).waitFor();
    await separate.setOffline(true);
    await tools.getByRole('button', { name: 'Done' }).click();
    await migrated.locator('#play-options').waitFor({ timeout: 15000 });
    await show(migrated, GAME.menu);
    assert.deepEqual(await savedBytes(migrated), written);
    await tap(migrated, 400, 164, 150);
    await show(migrated, GAME.stage);
    assert.equal(await frameRegion(migrated), headline);
  }, { landscape: true, standalone: true, observe: observeGame });
});

test('automatically saves the original battle victory and Warrior upgrade', options, async (t) => {
  await withLauncher(t, async ({ context, page }) => {
    await importGame(page);
    await play(page);
    await tap(page, 400, 164);
    await show(page, GAME.stage);
    const stageOne = await frameRegion(page);
    const initialSave = await savedProgress(page);
    await tap(page, 150, 152);
    await show(page, GAME.tutorial);
    for (let i = 0; i < 9; i++) {
      await tap(page, 25, 300);
      await page.waitForTimeout(380);
    }
    const deadline = Date.now() + 240000;
    for (let turn = 0; Date.now() < deadline; turn++) {
      const scene = await page.evaluate(() => window.gameObservation.corner);
      if (matchesScene(scene, GAME.clear)) break;
      assert.equal(await page.locator('#play-screen').isVisible(), true, 'Original engine stopped during combat');
      await tap(page, 25, 300, 50);
      if (turn % 4 === 0) await tap(page, 438, 298, 45);
      await page.waitForTimeout(310);
    }
    assert.ok(matchesScene(await page.evaluate(() => window.gameObservation.corner), GAME.clear), 'Stage 1 was not cleared');
    await tap(page, 240, 289);
    await show(page, GAME.stage);
    const earnedStage = await frameRegion(page);
    assert.notEqual(earnedStage, stageOne);
    const victorySave = await savedProgress(page);
    assert.ok(victorySave.stage > initialSave.stage && victorySave.gold > initialSave.gold,
      'Original victory and earned gold did not save automatically');

    await tap(page, 330, 151);
    await page.waitForFunction((stage) => window.gameObservation.corner !== stage, GAME.stage);
    await page.waitForTimeout(350);
    const warrior = [265, 369, 48, 108];
    const levelOne = await frameRegion(page, warrior);
    await tap(page, 65, 294);
    let levelTwo;
    const upgradeDeadline = Date.now() + 3000;
    do levelTwo = await frameRegion(page, warrior);
    while (levelTwo === levelOne && Date.now() < upgradeDeadline);
    assert.notEqual(levelTwo, levelOne, 'The original Warrior upgrade did not change its level');
    await page.waitForTimeout(300);
    const upgradedSave = await savedProgress(page);
    assert.equal(upgradedSave.warrior, victorySave.warrior + 1, 'Original upgrade did not save automatically');
    assert.ok(upgradedSave.gold < victorySave.gold, 'The original gold cost did not persist');
    await tap(page, 415, 294);
    await show(page, GAME.stage);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await page.waitForTimeout(550);
    assert.deepEqual(await savedProgress(page), upgradedSave);
    await context.setOffline(true);
    await page.reload();
    await play(page);
    assert.deepEqual(await savedProgress(page), upgradedSave);
    await tap(page, 400, 164);
    await show(page, GAME.stage);
    assert.equal(await frameRegion(page), earnedStage);
    await tap(page, 330, 151);
    await page.waitForFunction((stage) => window.gameObservation.corner !== stage, GAME.stage);
    await page.waitForTimeout(350);
    assert.equal(await frameRegion(page, warrior), levelTwo);
  }, { landscape: true, observe: observeGame });
});
