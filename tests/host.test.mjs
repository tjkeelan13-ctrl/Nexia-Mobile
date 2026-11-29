import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDiagnostics } from '../web/diagnostics.js';
import { fingerprint, inspectPackage } from '../web/package.js';
import { runtimeFor } from '../web/runtime.js';
import { toViewport } from '../web/touch.js';
import { apkFixture, ipaFixture, makeZip } from './fixtures.mjs';

test('recognizes the Android manifest and deflated ARM ELF despite a misleading filename', async () => {
  const input = new File([apkFixture()], 'other.zip');
  assert.deepEqual(await inspectPackage(input), { kind: 'apk', architecture: 'ARM32', version: '1.1.7' });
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

test('rejects ZIP archives with duplicate member names', async () => {
  const entry = ['duplicate', Buffer.from('fixture')];
  await assert.rejects(() => inspectPackage(new Blob([makeZip([entry, entry])])), { code: 'invalid-archive' });
});

test('maps viewport coordinates without stretching and excludes letterbox touch starts', () => {
  const bounds = { left: 20, top: 40, width: 400, height: 400 };
  assert.deepEqual(toViewport(220, 240, bounds, 800, 400), { x: 400, y: 200, inside: true });
  assert.equal(toViewport(200, 100, bounds, 800, 400).inside, false);
  assert.equal(toViewport(420, 240, bounds, 800, 400).inside, false);
  assert.equal(toViewport(0, 0, { ...bounds, width: 0 }, 800, 400), null);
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
