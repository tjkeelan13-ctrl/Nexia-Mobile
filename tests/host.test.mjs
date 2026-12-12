import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { bindUpgradeCheckpoint } from '../probes/browser-cpu/cartoon-wars-save.mjs';
import { createDrawSubmission } from '../probes/browser-cpu/eagl.mjs';
import { mobileGraphicsSettings } from '../probes/browser-cpu/infinity-blade-settings.mjs';
import { decodeWave } from '../probes/browser-cpu/ios-audio.mjs';
import { decodeCgbi, describePng } from '../probes/browser-cpu/ios-png.mjs';
import { bindIosRunLoop } from '../probes/browser-cpu/ios-run-loop.mjs';
import { createDiagnostics, createFrameTiming } from '../web/diagnostics.js';
import { createGameAudio } from '../web/game-audio.js';
import { fingerprint, inspectPackage, openIosBundle } from '../web/package.js';
import { runtimeFor } from '../web/runtime.js';
import { toGameViewport, toViewport } from '../web/touch.js';
import { drawableScale } from '../web/ios-runtime.js';
import { layoutIosText } from '../probes/browser-cpu/ios-text.mjs';
import { apkFixture, ipaFixture, linkedIpaFixture, makeZip } from './fixtures.mjs';

test('sets fixed medium detail on the active iPhone profile and preserves the original file', () => {
  const integer = value => { const word = Buffer.alloc(4); word.writeInt32LE(value); return word; };
  function field(value, wide = true) {
    return Buffer.concat([integer((wide ? -1 : 1) * (value.length + 1)),
      Buffer.from(value + '\0', wide ? 'utf16le' : 'latin1')]);
  }
  function settings(wide, { shadows = 'True', detail = '2', scale = '2.0', cap = '35', msaa = 'True' } = {}) {
    return Buffer.concat([integer(1), field('Config/TestEngine.ini', wide), integer(3),
      field('SystemSettingsIPhone4S', wide), integer(9),
      field('DynamicShadows', wide), field(shadows, wide),
      field('MobileModShadows', wide), field(shadows, wide),
      field('bAllowLightShafts', wide), field(shadows, wide),
      field('MobileEnableMSAA', wide), field(msaa, wide),
      field('ParticleLODBias', wide), field('0', wide),
      field('MaxAnisotropy', wide), field('2', wide),
      field('DetailMode', wide), field(detail, wide),
      field('MobileContentScaleFactor', wide), field(scale, wide),
      field('GameplayOption', wide), field('True', wide),
      field('Engine.Engine', wide), integer(1), field('MaxSmoothedFrameRate', wide), field(cap, wide),
      field('OtherDevice', wide), integer(1), field('DynamicShadows', wide), field('True', wide)]);
  }
  for (const wide of [true, false]) {
    const original = settings(wide);
    const copy = Buffer.from(original);
    const expected = { cap: '30', detail: '1', scale: '1.5', shadows: '0000', msaa: '0000' };
    const result = mobileGraphicsSettings(original);
    assert.deepEqual(Buffer.from(result.bytes), settings(wide, expected));
    assert.deepEqual(Buffer.from(mobileGraphicsSettings(result.bytes).bytes), settings(wide, expected));
    assert.deepEqual(Buffer.from(mobileGraphicsSettings(settings(wide, { msaa: 'auto' })).bytes),
      settings(wide, { ...expected, msaa: 'auto' }));
    assert.deepEqual(Buffer.from(mobileGraphicsSettings(settings(wide, { cap: '25' })).bytes),
      settings(wide, { ...expected, cap: '25' }));
    assert.deepEqual(original, copy);
    const truncated = original.subarray(0, -3);
    assert.deepEqual(mobileGraphicsSettings(truncated), { bytes: truncated });
    const unsupported = Buffer.concat([original, Buffer.from([1, 2])]);
    assert.equal(mobileGraphicsSettings(unsupported).bytes, unsupported);
  }
});

test('first audio activation skips expired intro sounds and starts music at the current position', async (t) => {
  let time = 0;
  let permitted = false;
  const starts = [];
  const failures = [];
  const pending = [];
  t.mock.method(performance, 'now', () => time);
  const context = {
    state: 'suspended',
    currentTime: 0,
    destination: {},
    resume() {
      if (!permitted) return new Promise((resolve) => pending.push(resolve));
      this.state = 'running';
      pending.splice(0).forEach((resolve) => resolve());
      return Promise.resolve();
    },
    createBuffer(_channels, length, rate) {
      const samples = new Float32Array(length);
      return { duration: length / rate, getChannelData: () => samples };
    },
    createBufferSource() {
      return { connect() {}, start(_time, offset) { starts.push({ duration: this.buffer.duration, offset }); } };
    },
    createGain: () => ({ gain: {}, connect() {} }),
  };
  const audio = createGameAudio(context, () => failures.push(true), { waitForActivation: true });
  assert.equal(audio.needsActivation, true);
  const sound = (length) => ({ samples: new Int16Array(length), channels: 1, sampleRate: 4 });
  audio.resume();
  audio.play(sound(10));
  await Promise.resolve();
  time = 2000;
  audio.play(sound(40), { receiver: 1, loops: -1 });
  await Promise.resolve();
  assert.deepEqual(starts, []);
  time = 5500;
  permitted = true;
  audio.resume();
  await Promise.resolve();
  assert.deepEqual(starts, [{ duration: 10, offset: 3.5 }]);
  assert.equal(audio.needsActivation, false);
  assert.deepEqual(failures, []);

  audio.play(sound(10));
  await Promise.resolve();
  assert.deepEqual(starts.at(-1), { duration: 2.5, offset: 0 });
});

test('uses only active game audio for a muted intro and synchronizes after a stall or seek', async () => {
  const starts = [];
  let stops = 0, decodes = 0;
  const context = {
    state: 'suspended', currentTime: 5, destination: {},
    async decodeAudioData() { decodes++; return { duration: 66.33, numberOfChannels: 2 }; },
    createBufferSource() {
      return { connect() {}, disconnect() {}, start(_, time) { starts.push(time); }, stop() { stops++; } };
    },
  };
  const audio = createGameAudio(context, assert.fail);
  const movie = new Blob(['intro']);
  assert.equal(await audio.movieTrack(movie), undefined);
  context.state = 'running';
  assert.equal(await audio.movieTrack({ size: 9 * 1024 * 1024 }), undefined);
  const track = await audio.movieTrack(movie);
  assert.equal(decodes, 1);
  assert.equal(track.sync(0, 50), false);
  assert.ok(track.sync(0, 66.33));
  context.currentTime = 6;
  assert.ok(track.sync(1.05, 66.33));
  assert.ok(track.sync(6, 66.33));
  track.stop();
  assert.ok(track.sync(7, 66.33));
  track.stop();
  track.stop();
  assert.deepEqual(starts, [0, 6, 7]);
  assert.equal(stops, 3);
});

test('processes queued input before a late iOS game tick and skips the stalled simulation time', async () => {
  const controller = new AbortController();
  const handlers = new Map();
  const order = [];
  let ready = false;
  let ticks = 0;
  let skipped = 0;
  const runLoop = bindIosRunLoop({ readWord: () => 1, string: () => 'tick' }, {
    on: (_type, selector, handler) => handlers.set(selector, handler),
    newObject: () => 1,
    retain() {},
    release() {},
    drainAutoreleased() {},
    invoke() {
      order.push('timer');
      if (++ticks === 1) {
        setTimeout(() => { ready = true; }, 0);
        const busyUntil = performance.now() + 24;
        while (performance.now() < busyUntil) {}
      } else {
        controller.abort();
      }
      return { stop: 'return' };
    },
  }, { frameClock: { selector: 'tick', skip(seconds) { skipped += seconds; } } });
  const seconds = new DataView(new ArrayBuffer(8));
  seconds.setFloat64(0, 0.008, true);
  handlers.get('+scheduledTimerWithTimeInterval:target:selector:userInfo:repeats:')(
    1, seconds.getUint32(0, true), seconds.getUint32(4, true), 0,
  );
  await runLoop.run({
    signal: controller.signal,
    drainInput() {
      if (ready) {
        order.push('input');
        ready = false;
      }
    },
  });
  assert.deepEqual(order, ['timer', 'input', 'timer']);
  assert.ok(skipped > 0.008, 'The late callback should advance the frame clock by one timer interval');
});

test('recognizes the Android manifest and deflated ARM ELF despite a misleading filename', async () => {
  const input = new File([apkFixture()], 'other.zip');
  assert.deepEqual(await inspectPackage(input), { kind: 'apk', game: 'cartoon-wars-1', architecture: 'ARM32', version: '1.1.7' });
  assert.match(await fingerprint(input), /^[a-f0-9]{64}$/);
});

test('rejects a different Android package ID and an incompatible executable', async () => {
  await assert.rejects(() => inspectPackage(new Blob([apkFixture({ id: 'other.game' })])), { code: 'unsupported-package' });
  await assert.rejects(() => inspectPackage(new Blob([apkFixture({ cpu: 62 })])), { code: 'unsupported-engine' });
});

test('recognizes a legacy IPA layout and detects a cut-off executable', async () => {
  assert.equal((await inspectPackage(new Blob([ipaFixture()]))).kind, 'ipa');
  await assert.rejects(() => inspectPackage(new Blob([ipaFixture({ truncate: true })])), { code: 'truncated-ios-executable' });
  await assert.rejects(() => inspectPackage(new Blob([ipaFixture({ architecture: 7 })])), { code: 'unsupported-engine' });
});

test('recognizes the second game in both formats and identifies the encrypted IPA', async () => {
  const apk = new Blob([apkFixture({ id: 'com.gamevil.cartoonwars.two.global', version: '1.1.2' })]);
  assert.deepEqual(await inspectPackage(apk), { kind: 'apk', game: 'cartoon-wars-2', architecture: 'ARM32', version: '1.1.2' });
  const ipa = new Blob([ipaFixture({ app: 'CW2', encrypted: true })]);
  assert.deepEqual(await inspectPackage(ipa), { kind: 'ipa', game: 'cartoon-wars-2', architecture: 'ARM32', version: null, encrypted: true });
  const bundle = await openIosBundle(ipa);
  assert.equal(bundle.executable, 'CW2');
  assert.equal(bundle.applicationPath, '/Application/CW2.app');
  assert.equal((await bundle.read(bundle.executable)).length, 4096);
});

test('recognizes an original Blade iOS bundle without treating it as either numbered game', async () => {
  const ipa = new Blob([ipaFixture({ app: 'CW_Blade' })]);
  assert.deepEqual(await inspectPackage(ipa), { kind: 'ipa', game: 'cartoon-wars-blade', architecture: 'ARM32', version: null });
  assert.equal((await openIosBundle(ipa)).executable, 'CW_Blade');
});

test('rejects ZIP archives with duplicate member names', async () => {
  const entry = ['duplicate', Buffer.from('fixture')];
  await assert.rejects(() => inspectPackage(new Blob([makeZip([entry, entry])])), { code: 'invalid-archive' });
});

test('validates the Infinity Blade bundle identifier and reads the IPA version', async () => {
  const ipa = new Blob([linkedIpaFixture({ infinityBlade: true })]);
  assert.deepEqual(await inspectPackage(ipa), {
    kind: 'ipa', game: 'infinity-blade-1', architecture: 'ARM32', version: '1.4.3',
  });
  const other = new Blob([linkedIpaFixture({ infinityBlade: true, bundleId: 'example.sword-game' })]);
  await assert.rejects(() => inspectPackage(other), { code: 'unsupported-package' });
});

test('preserves the SHA-256 package ID using bounded reads', async () => {
  const data = Buffer.alloc(2 * 1024 * 1024 + 1, 49);
  data[data.length - 1] = 63;
  const blob = new Blob([data]);
  const file = {
    size: blob.size,
    slice(start, end) {
      assert.ok(end - start <= 1024 * 1024);
      return blob.slice(start, end);
    },
  };
  const expected = createHash('sha256').update(data).digest('hex');
  assert.equal(await fingerprint(file), expected);
  const chunks = [];
  let writing = false;
  const id = await fingerprint(file, {
    async write(bytes) {
      assert.equal(writing, false);
      writing = true;
      await new Promise((resolve) => setImmediate(resolve));
      chunks.push(bytes);
      writing = false;
    },
  });
  assert.equal(id, expected);
  assert.equal(chunks.length, 3);
  assert.deepEqual(Buffer.concat(chunks), data);
  await assert.rejects(fingerprint(file, { write: async () => { throw new Error('Disk full'); } }), /Disk full/);
});

test('streams an IPA asset and validates its full decompressed length and checksum', async () => {
  const content = Buffer.alloc(256 * 1024 + 3, 0x6d);
  content.set([0, 254, 1], content.length - 3);
  const root = 'Payload/Cartoon-Wars.app/';
  const name = 'Data/asset.bin';
  const zip = makeZip([
    [root + 'Info.plist', Buffer.from('fixture')],
    [root + 'Cartoon-Wars', Buffer.alloc(28)],
    [root + name, content],
  ]);
  const bundle = await openIosBundle(new Blob([zip]));
  assert.deepEqual(bundle.list(''), [
    { name: 'Info.plist', directory: false }, { name: 'Cartoon-Wars', directory: false }, { name: 'Data', directory: true },
  ]);
  assert.deepEqual(bundle.stat(name), { size: content.length, directory: false });
  assert.deepEqual(Buffer.from(await new Response(await bundle.stream(name)).arrayBuffer()), content);
  const central = zip.lastIndexOf(Buffer.from(root + name)) - 46;
  zip[central + 16] ^= 1;
  const corrupt = await openIosBundle(new Blob([zip]));
  await assert.rejects(async () => new Response(await corrupt.stream(name)).arrayBuffer(), { code: 'invalid-archive' });
});

test('maps viewport coordinates without stretching and excludes letterbox touch starts', () => {
  const bounds = { left: 20, top: 40, width: 400, height: 400 };
  assert.deepEqual(toViewport(220, 240, bounds, 800, 400), { x: 400, y: 200, inside: true });
  assert.equal(toViewport(200, 100, bounds, 800, 400).inside, false);
  assert.equal(toViewport(420, 240, bounds, 800, 400).inside, false);
  assert.equal(toViewport(0, 0, { ...bounds, width: 0 }, 800, 400), null);
});

test('maps landscape pointer coordinates back to the portrait guest framebuffer', () => {
  const rect = { left: 70, top: 9, width: 720, height: 480 };
  assert.deepEqual(toGameViewport(670, 255, rect, 320, 480, 'left'), { x: 156, y: 400, inside: true });
  assert.equal(toGameViewport(69, 9, rect, 320, 480, 'left').inside, false);
  assert.ok(toGameViewport(70, 9, rect, 320, 480, 'left').x < 320);
});

test('selects bounded Retina raster density independently of guest touch coordinates', () => {
  assert.equal(drawableScale({ width: 480, height: 320 }, 3), 3);
  assert.equal(drawableScale({ width: 360, height: 240 }, 2), 2);
  assert.equal(drawableScale({ width: 960, height: 640 }, 3), 3);
  assert.equal(drawableScale({ width: 0, height: 0 }, 3), 1);
});

test('uses the original checkpoint only after an accepted Upgrade purchase with Auto Save enabled', async () => {
  const container = 0x10000;
  const state = 0x72000000;
  const scene = state + 0x1a070;
  const enabled = state + 0x33fc4;
  const gold = state + 0x33ff4;
  const level = state + 0x33ffc;
  const memory = new Map([[0x27544, container], [container + 0x44, state], [scene, 2], [enabled, 1], [level, 1], [gold, 800]]);
  const calls = [];
  const sample = bindUpgradeCheckpoint({
    readWord: (address) => memory.get(address) ?? 0,
    async callAsync(entry, args) { calls.push([entry, ...args]); return { stop: 'return' }; },
  });
  await sample();
  memory.set(scene, 9);
  await sample();
  memory.set(gold, 600);
  await sample();
  assert.deepEqual(calls, []);
  memory.set(level, 2);
  memory.set(gold, 400);
  await sample();
  assert.deepEqual(calls, [[0xae2d, state]]);
  memory.set(enabled, 0);
  memory.set(level, 3);
  memory.set(gold, 200);
  await sample();
  assert.equal(calls.length, 1);
});

test('lays out text at its original point size with wrapping, clipping, and ellipsis', () => {
  const ctx = { measureText: (value) => ({ width: Array.from(value).length * 5,
    fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2 }) };
  const face = { font: '10px Arial', pointSize: 10 };
  const options = { width: 21, height: 32 };
  assert.deepEqual(layoutIosText(ctx, face, 'one two\nfour', { ...options, mode: 0 }),
    { lines: ['one', 'two', 'four'], width: 20, height: 30, ascent: 8, lineHeight: 10 });
  assert.deepEqual(layoutIosText(ctx, face, 'ab𝒞def', { ...options, mode: 1 }).lines, ['ab𝒞d', 'ef']);
  assert.deepEqual(layoutIosText(ctx, face, 'abcdef', { ...options, mode: 2 }).lines, ['abcdef']);
  assert.deepEqual(layoutIosText(ctx, face, 'abcdef', { ...options, mode: 3 }).lines, ['…def']);
  assert.deepEqual(layoutIosText(ctx, face, 'abcdef', { ...options, mode: 4 }).lines, ['abc…']);
  assert.deepEqual(layoutIosText(ctx, face, 'abcdef', { ...options, mode: 5 }).lines, ['ab…f']);
});

test('only submits extra graphics batches for repeated slow resolves or presents and stops after recovery', () => {
  let flushes = 0;
  const scheduler = createDrawSubmission({ flush() { flushes++; } });
  function frame(draws, wait, presentMs = 0) {
    const before = flushes;
    for (let i = 0; i < draws; i++) scheduler.drawn();
    scheduler.resolved(wait / 2);
    scheduler.resolved(wait / 2);
    const sample = scheduler.presented(presentMs);
    assert.deepEqual(sample, { draws, submissions: flushes - before, resolveMs: wait, presentMs });
    return sample.submissions;
  }
  for (let i = 0; i < 10; i++) assert.equal(frame(190, 0.5), 0);
  assert.equal(frame(190, 15), 0);
  assert.equal(frame(190, 0.5), 0);
  for (let i = 0; i < 3; i++) assert.equal(frame(190, 5), 0);
  assert.equal(frame(190, 5), 5);
  assert.equal(frame(1200, 5), 8);
  assert.equal(frame(31, 5), 0);
  for (let i = 0; i < 60; i++) assert.equal(frame(64, 0), 2);
  assert.equal(frame(190, 0), 0);
  for (let i = 0; i < 3; i++) assert.equal(frame(190, 0, 10), 0);
  assert.equal(frame(190, 0, 2), 5);
});

test('keeps resolve and presentation latency and draw counts aligned with active gameplay intervals', () => {
  const timing = createFrameTiming();
  for (let i = 0; i <= 310; i++) {
    timing.present(i * 40, i <= 10 ? { draws: 10000, submissions: 8, resolveMs: 25, presentMs: 25 } :
      { draws: i % 2 ? 100 : 200, submissions: i % 2, resolveMs: i % 2 ? 2 : 4, presentMs: i % 2 ? 1 : 2 });
  }
  const sample = timing.suspend();
  assert.deepEqual(sample, { intervals: 300, durationMs: 12000, averageFps: 25, medianFrameMs: 40,
    p95FrameMs: 40, averageDrawCalls: 150, averageResolveMs: 3, averagePresentMs: 1.5, batchedFrames: 150 });
  timing.present(50000, { draws: 9999, submissions: 8, resolveMs: 9999, presentMs: 9999 });
  assert.equal(timing.suspend(), undefined);
  const diagnostics = createDiagnostics();
  const game = 'infinity-blade-1';
  diagnostics.add('game-frame-timing', { ...sample, game, privateData: 'PRIVATE' });
  diagnostics.add('game-frame-timing', { ...sample, game, averageDrawCalls: -1, averageResolveMs: Infinity,
    averagePresentMs: -1, batchedFrames: 301 });
  const events = createDiagnostics(diagnostics.export({}).events).export({}).events;
  assert.deepEqual(events[0].timing, { game, ...sample });
  for (const key of ['averageDrawCalls', 'averageResolveMs', 'averagePresentMs', 'batchedFrames']) {
    assert.ok(!(key in events[1].timing));
  }
});

test('samples the last 300 intervals between original frames and excludes time spent paused', () => {
  const timing = createFrameTiming();
  for (let i = 0; i <= 300; i++) timing.present(i * 100);
  assert.equal(timing.suspend().averageFps, 10);
  assert.equal(timing.suspend(), undefined);
  for (let i = 0; i <= 300; i++) timing.present(90000 + i * 1000 / 30);
  const sample = timing.suspend();
  assert.deepEqual(sample, { intervals: 300, durationMs: 10000, averageFps: 30, medianFrameMs: 33.3, p95FrameMs: 33.3 });
  const build = '1234567890ab';
  const diagnostics = createDiagnostics([], undefined, build);
  diagnostics.add('game-frame-timing', { game: 'infinity-blade-1', ...sample, filename: 'PRIVATE' });
  const previous = diagnostics.export({ build }).events;
  const restored = createDiagnostics(previous).export({ build: 'abc' }).events;
  assert.deepEqual(restored[0].timing, { game: 'infinity-blade-1', build, ...sample });
});

test('limits diagnostics and exports only known event codes and timestamps', () => {
  const diagnostics = createDiagnostics([{ code: 'offline-ready', at: 1, file: 'PRIVATE' }]);
  diagnostics.add('PRIVATE');
  const data = () => diagnostics.export({ build: 'test', offlineReady: true });
  assert.deepEqual(data().events, [{ code: 'offline-ready', at: 1 }]);
  for (let i = 0; i < 120; i++) diagnostics.add('engine-unavailable');
  assert.equal(data().events.length, 100);
  assert.ok(data().events.every(({ code }) => code === 'engine-unavailable'));
  assert.ok(!JSON.stringify(data()).includes('PRIVATE'));
});

test('does not advertise an unimplemented runtime', () => {
  assert.equal(runtimeFor('apk'), null);
  assert.equal(runtimeFor('ipa'), null);
});

test('keeps structured engine failures and removes guest data from diagnostics', () => {
  const diagnostics = createDiagnostics([{
    code: 'engine-ios-graphics', at: 1,
    engine: { phase: 'nib-initialization', stop: 'missing-service', service: 'Objective-C NSString.initWithFormat:',
      pc: 4096, path: 'PRIVATE', arguments: ['PRIVATE'] },
  }]);
  diagnostics.add('engine-android-stopped', {
    phase: 'native-initializer', stop: 'undefined-instruction', mode: 'thumb',
    instructionWidth: 16, instruction: 0xde00, pc: 8192, service: '/PRIVATE',
  });
  diagnostics.add('engine-failed', {
    phase: 'run-loop', stop: 'missing-service', service: 'Objective-C object heap',
    objcHeapBytes: 524288, objcLiveObjects: 64000, allocationBytes: 8,
  });
  const { events } = diagnostics.export({ build: 'test' });
  assert.deepEqual(events[0].engine, {
    phase: 'nib-initialization', stop: 'missing-service', service: 'Objective-C NSString.initWithFormat:', pc: 4096,
  });
  assert.deepEqual(events[1].engine, {
    phase: 'native-initializer', stop: 'undefined-instruction', mode: 'thumb',
    instructionWidth: 16, pc: 8192, instruction: 0xde00,
  });
  assert.deepEqual(events[2].engine, {
    phase: 'run-loop', stop: 'missing-service', service: 'Objective-C object heap',
    objcHeapBytes: 524288, objcLiveObjects: 64000, allocationBytes: 8,
  });
  assert.ok(!JSON.stringify(events).includes('PRIVATE'));
});

test('preserves the emitting build, bridge and caller when a diagnostic rolls over to a new release', () => {
  const original = createDiagnostics([], undefined, '4382ed09b305');
  original.add('engine-failed', {
    phase: 'run-loop', stop: 'missing-service', service: 'NSDictionary nil key or value',
    bridge: '_objc_msgSend', pc: 0x7000000c, link: 0x1235,
  });
  const updated = createDiagnostics(original.export({}).events, undefined, '4db66767be6d');
  updated.add('engine-failed', {
    phase: 'run-loop', stop: 'missing-service', service: '/PRIVATE',
    bridge: '/PRIVATE', pc: 0x7000000c, link: 0x1237,
  });
  assert.deepEqual(updated.export({ build: '4db66767be6d' }).events.map(({ engine }) => engine), [
    { phase: 'run-loop', stop: 'missing-service', build: '4382ed09b305',
      service: 'NSDictionary nil key or value', bridge: '_objc_msgSend', pc: 0x7000000c, link: 0x1235 },
    { phase: 'run-loop', stop: 'missing-service', build: '4db66767be6d', pc: 0x7000000c, link: 0x1237 },
  ]);
});

test('decodes filtered iOS PNG pixels from premultiplied BGRA', async () => {
  const chunk = (tag, data) => {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length, 0);
    bytes.write(tag, 4);
    bytes.set(data, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(1, 4);
  header.set([8, 6], 8);
  const filtered = [1, 64, 0, 0, 128, 192, 16, 32, 127];
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('CgBI', Buffer.alloc(4)),
    chunk('IHDR', header), chunk('IDAT', deflateRawSync(Buffer.from(filtered))), chunk('IEND', Buffer.alloc(0)),
  ]);
  const info = describePng(png);
  assert.equal(info.hasAlpha, true);
  assert.equal(info.crushed, true);
  assert.deepEqual([...await decodeCgbi(info)], [0, 0, 128, 128, 32, 16, 0, 255]);
  assert.throws(() => describePng(png.subarray(0, -1)), /PNG structure/);
});

test('decodes Microsoft ADPCM WAVE blocks for original sound effects', () => {
  const bytes = Buffer.alloc(62);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(26, 16);
  for (const [offset, value] of [[20, 2], [22, 1], [32, 8], [34, 4], [36, 8], [38, 4], [40, 1], [42, 256]]) {
    bytes.writeUInt16LE(value, offset);
  }
  bytes.writeUInt32LE(12048, 24);
  bytes.write('data', 46);
  bytes.writeUInt32LE(8, 50);
  bytes.set([0, 16, 0, 100, 0, 90, 0, 0x17], 54);
  const decoded = decodeWave(bytes);
  assert.equal(decoded.channels, 1);
  assert.equal(decoded.sampleRate, 12048);
  assert.deepEqual([...decoded.samples], [90, 100, 116, 228]);
  assert.throws(() => decodeWave(bytes.subarray(0, -1)), /WAVE bounds/);

  const shortBlock = bytes.subarray(0, -1);
  shortBlock.writeUInt32LE(shortBlock.length - 8, 4);
  shortBlock.writeUInt32LE(7, 50);
  assert.deepEqual([...decodeWave(shortBlock).samples], [90, 100]);
});

test('decodes a GSM WAV49 block to the reference PCM and preserves the WAVE metadata', async () => {
  // 40 ms of a generated 440 Hz sine wave, encoded with FFmpeg libgsm_ms.
  const bytes = Buffer.from('UklGRpgAAABXQVZFZm10IBQAAAAxAAEAQB8AAFkGAABBAAAAAgBAAWZhY3QEAAAAQAEAAExJU1QaAAAASU5GT0lTRlQNAAAATGF2ZjYxLjcuMTAzAABkYXRhQQAAAIjd4RqFQu8WQJvSioLmHNtpJEcFYkP6L1mLRwLxv2Qthdg97lF4CMRJayfR2wSG0J5Cm7YGorrKak5IBcZyEltJAA==', 'base64');
  bytes.writeUInt32LE(44100, 24);
  const decoded = await decodeWave(bytes);
  assert.equal(decoded.channels, 1);
  assert.equal(decoded.sampleRate, 44100);
  assert.equal(decoded.samples.length, 320);
  const sampleBytes = Buffer.alloc(decoded.samples.length * 2);
  decoded.samples.forEach((value, index) => sampleBytes.writeInt16LE(value, index * 2));
  const digest = createHash('sha256').update(sampleBytes).digest('hex');
  assert.equal(digest, 'f681f10593eefd0995718f16073f9a0a17628e646ff5226c13450659d4274477');

  bytes.writeUInt32LE(100, bytes.indexOf('fact') + 8);
  assert.deepEqual((await decodeWave(bytes)).samples, decoded.samples.subarray(0, 100));
});
