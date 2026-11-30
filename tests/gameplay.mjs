import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withLauncher } from './browser-harness.mjs';

const gameFile = process.env.NEXIA_TEST_IPA;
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
async function show(page, scene) {
  await page.waitForFunction((expected) => expected.every((value, i) =>
    Math.abs(Number(window.gameObservation.corner.split(',')[i]) - value) <= 3),
  scene.split(',').map(Number), { timeout: 45000 });
}
function matchesScene(actual, expected) {
  return expected.split(',').every((value, i) => Math.abs(Number(actual.split(',')[i]) - Number(value)) <= 3);
}
async function play(page) {
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await show(page, GAME.menu);
}
async function tap(page, x, y, hold = 100) {
  const box = await page.locator('#game').boundingBox();
  assert.ok(box);
  const px = box.x + box.width * x / 480;
  const py = box.y + box.height * y / 320;
  await page.mouse.move(px, py);
  await page.mouse.down();
  await page.waitForTimeout(hold);
  await page.mouse.up();
}
async function touch(page, x, y) {
  const box = await page.locator('#game').boundingBox();
  assert.ok(box);
  await page.touchscreen.tap(box.x + box.width * x / 480, box.y + box.height * y / 320);
}
async function importGame(page) {
  await page.locator('#import-file').setInputFiles(gameFile);
  await page.getByText('The Nexia launcher is available offline.').waitFor();
  await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
}
async function savedBytes(page) {
  return page.evaluate(async () => {
    const { openStorage } = await import('./storage.js');
    const storage = await openStorage();
    const { metadata } = await storage.activePackage();
    const data = await storage.saveSlot(metadata.id).load();
    return data ? Array.from(data) : [];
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

test('starts a normal new game, uses the native save prompt, and reloads offline', options, async (t) => {
  await withLauncher(t, async ({ context, page }) => {
    await importGame(page);
    await context.setOffline(true);
    await page.reload();
    await play(page);
    assert.equal(await page.getByRole('button', { name: 'Exit game' }).count(), 0);
    assert.deepEqual(await page.locator('#game').evaluate((canvas) => [canvas.width, canvas.height]), [960, 1440]);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    const paused = await page.evaluate(() => window.gameObservation.frames);
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => window.gameObservation.frames), paused);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await page.waitForFunction((frames) => window.gameObservation.frames > frames, paused);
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

    await page.reload();
    assert.deepEqual(await savedBytes(page), written);
    await play(page);
    await touch(page, 400, 164);
    await show(page, GAME.stage);
    assert.equal(await frameRegion(page), headline);
    const audio = await page.evaluate(() => window.gameObservation.peak);
    assert.ok(audio > 0.02, 'Original audio reaches the Web Audio mixer');
  }, { landscape: true, observe: observeGame });
});

test('wins the original first battle and continues the earned stage offline', options, async (t) => {
  await withLauncher(t, async ({ context, page }) => {
    await importGame(page);
    await play(page);
    await tap(page, 400, 164);
    await show(page, GAME.stage);
    const stageOne = await frameRegion(page);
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
    await tap(page, 415, 294);
    await show(page, GAME.stage);

    await tap(page, 330, 215);
    const alert = page.getByRole('dialog');
    await alert.getByText('Successfully Saved', { exact: true }).waitFor();
    await alert.getByRole('button', { name: 'OK', exact: true }).click();
    await context.setOffline(true);
    await page.reload();
    await play(page);
    await tap(page, 400, 164);
    await show(page, GAME.stage);
    assert.equal(await frameRegion(page), earnedStage);
    await tap(page, 330, 151);
    await page.waitForFunction((stage) => window.gameObservation.corner !== stage, GAME.stage);
    await page.waitForTimeout(350);
    assert.equal(await frameRegion(page, warrior), levelTwo);
  }, { landscape: true, observe: observeGame });
});
