import { createDiagnostics } from './diagnostics.js';
import { fingerprint, inspectPackage } from './package.js';
import { runtimeFor, startRuntime } from './runtime.js';
import { openStorage } from './storage.js';

const element = (id) => document.getElementById(id);
const picker = element('import-file');
const remove = element('remove-package');
const play = element('play');
const checkEngine = element('check-engine');
const canvas = element('game');
const build = document.querySelector('meta[name=app-build]').content;
const engineProbe = document.querySelector('meta[name=engine-probe]')?.content === 'enabled';

const messages = {
  'archive-size': 'Choose an APK or IPA under 64 MB.',
  'invalid-archive': 'The archive could not be read. Try a fresh copy.',
  'missing-zip-directory': 'The archive is incomplete or missing its ZIP directory.',
  'truncated-ios-executable': 'This IPA cuts off inside the iOS executable. A complete copy is required.',
  'unsupported-package': 'This file does not match the supported Cartoon Wars 1 package layouts.',
  'unsupported-engine': 'The file contains an unexpected executable format.',
};

let storage;
let active;
let closeRuntime;
let offlineReady = false;
let busy = true;
let engineCheckStatus;

const engineCheckMessages = {
  'engine-ios-uikit': 'Original iOS code reached UIKit startup. Gameplay is unavailable in this build.',
  'engine-ios-nib': 'The original game started initializing its bundled UIKit view.',
  'engine-ios-graphics': 'The original engine initialized graphics. Export diagnostics for the startup result.',
  'engine-ios-frame': 'The original engine reached its render loop. Export diagnostics for the startup result.',
  'engine-ios-stopped': 'Original iOS code stopped before UIKit startup.',
  'engine-android-jni-ready': 'The original Android engine returned from JNI startup. Gameplay is unavailable in this build.',
  'engine-android-stopped': 'The original Android engine stopped during native startup.',
  'engine-probe-error': 'The engine startup check could not finish. Export diagnostics to report it.',
};

try {
  storage = await openStorage();
  active = await storage.activePackage();
} catch {
  storage = null;
}

const history = storage ? await storage.loadDiagnostics().catch(() => []) : [];
const diagnostics = createDiagnostics(history, (events) => storage?.storeDiagnostics(events));
diagnostics.add('host-opened');
if (!storage) diagnostics.add('storage-unavailable');

function render() {
  picker.disabled = busy || !storage;
  element('import-label').setAttribute('aria-disabled', String(picker.disabled));
  remove.hidden = !active || Boolean(closeRuntime);
  remove.disabled = busy;
  const metadata = active?.metadata;
  const adapter = runtimeFor(metadata?.kind);
  play.hidden = !adapter || Boolean(closeRuntime);
  play.disabled = busy;
  checkEngine.hidden = !engineProbe || !active || Boolean(adapter);
  checkEngine.disabled = busy;
  element('package-status').textContent = !storage ? 'Local storage is unavailable in this browser.'
    : metadata ? `${metadata.kind.toUpperCase()}${metadata.version ? ' ' + metadata.version : ''} · ${metadata.architecture} · Stored on this device`
      : 'Choose a game file to check compatibility.';
  if (metadata && !adapter) {
    element('engine-status').textContent = engineCheckStatus ??
      'Package recognized. The original game runtime is unavailable in this build.';
  } else if (adapter && !closeRuntime) {
    element('engine-status').textContent = 'Ready to start the original engine.';
  } else if (!adapter) {
    element('engine-status').textContent = 'The game runtime is unavailable in this build.';
  }
}

picker.addEventListener('change', async () => {
  const file = picker.files[0];
  picker.value = '';
  if (!file || busy || !storage) return;
  busy = true;
  render();
  const feedback = element('import-error');
  feedback.textContent = '';
  try {
    const metadata = await inspectPackage(file);
    metadata.id = await fingerprint(file);
    await storage.importPackage(metadata, file);
    if (closeRuntime) {
      await closeRuntime().catch(() => diagnostics.add('engine-failed'));
      closeRuntime = null;
      canvas.hidden = true;
    }
    active = { metadata, file };
    engineCheckStatus = undefined;
    diagnostics.add('package-imported');
    if (!runtimeFor(metadata.kind)) diagnostics.add('engine-unavailable');
  } catch (error) {
    diagnostics.add(messages[error.code] ? error.code : 'package-store-failed');
    feedback.textContent = messages[error.code] ?? 'The game file could not be saved to this device.';
  } finally {
    busy = false;
    render();
  }
});

remove.addEventListener('click', async () => {
  if (busy || !storage) return;
  busy = true;
  render();
  const feedback = element('import-error');
  feedback.textContent = '';
  try {
    await storage.clearActivePackage();
    active = null;
    engineCheckStatus = undefined;
    diagnostics.add('package-removed');
  } catch {
    diagnostics.add('package-store-failed');
    feedback.textContent = 'The stored game file could not be removed.';
  } finally {
    busy = false;
    render();
  }
});

checkEngine.addEventListener('click', async () => {
  if (!active || busy || !engineProbe) return;
  busy = true;
  engineCheckStatus = 'Checking original engine startup…';
  render();
  let worker;
  let timer;
  let result;
  try {
    worker = new Worker(new URL('./engine/boot-worker.mjs', import.meta.url), { type: 'module' });
    result = await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => resolve(data);
      worker.onerror = reject;
      timer = setTimeout(() => reject(new Error('Engine startup timeout')), 25000);
      worker.postMessage({ kind: active.metadata.kind, file: active.file });
    });
  } catch {
    result = { code: 'engine-probe-error' };
  } finally {
    clearTimeout(timer);
    worker?.terminate();
    busy = false;
  }
  const code = Object.hasOwn(engineCheckMessages, result?.code) ? result.code : 'engine-probe-error';
  engineCheckStatus = engineCheckMessages[code];
  diagnostics.add(code, result?.engine);
  render();
});

play.addEventListener('click', async () => {
  const adapter = runtimeFor(active?.metadata.kind);
  if (!adapter || busy || closeRuntime) return;
  busy = true;
  render();
  canvas.hidden = false;
  try {
    closeRuntime = await startRuntime(adapter, {
      canvas, file: active.file, save: storage.saveSlot(active.metadata.id), diagnostics,
    });
    element('engine-status').textContent = 'Original engine running.';
  } catch {
    canvas.hidden = true;
  } finally {
    busy = false;
    render();
    if (!closeRuntime) element('engine-status').textContent = 'Engine startup failed. Export diagnostics to report the failure.';
  }
});

element('export-diagnostics').addEventListener('click', () => {
  const data = diagnostics.export({
    build, kind: active?.metadata.kind, version: active?.metadata.version, offlineReady,
  });
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'nexia-mobile-diagnostics.json';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  element('report-status').textContent = 'Diagnostics exported.';
});

const offlineStatus = element('offline-status');
async function prepareOffline() {
  if (!('serviceWorker' in navigator)) throw new Error('Service workers unavailable');
  const registration = await navigator.serviceWorker.register('./sw.js');
  const worker = registration.installing ?? registration.waiting;
  if (worker && worker.state !== 'activated') {
    await new Promise((resolve, reject) => {
      const changed = () => {
        if (worker.state === 'activated') resolve();
        if (worker.state === 'redundant') reject(new Error('Offline installation failed'));
      };
      worker.addEventListener('statechange', changed);
      changed();
    });
  }
  if (!registration.active) throw new Error('No active offline service worker');
}

prepareOffline().then(() => {
  offlineReady = true;
  diagnostics.add('offline-ready');
  offlineStatus.textContent = 'The Nexia launcher is available offline.';
}).catch(() => {
  diagnostics.add('offline-unavailable');
  offlineStatus.textContent = 'Offline access is unavailable. Reopen online to retry.';
});

element('build-label').textContent = `Build ${build}`;
busy = false;
render();
