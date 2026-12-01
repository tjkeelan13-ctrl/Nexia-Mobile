import { createDiagnostics } from './diagnostics.js';
import { readGameIcon } from './game-icon.js';
import { fingerprint, gameName, inspectPackage } from './package.js';
import { isPlayableIpa } from './ios-runtime.js';
import { runtimeFor, startRuntime } from './runtime.js';
import { openStorage } from './storage.js';
import { bindGameGestures } from './touch.js';

const element = (id) => document.getElementById(id);
const picker = element('import-file');
const packagePicker = element('select-package');
const remove = element('remove-package');
const play = element('play');
const checkEngine = element('check-engine');
const playScreen = element('play-screen');
const gameAlert = element('game-alert');
const deviceDialog = element('device-dialog');
const launcher = document.querySelector('main');
let canvas = element('game');
const build = document.querySelector('meta[name=app-build]').content;
const engineProbe = document.querySelector('meta[name=engine-probe]')?.content === 'enabled';
const profile = document.querySelector('meta[name=game-profile]')?.content;
const fitsProfile = (entry) => !profile || (entry && (entry.game ?? 'cartoon-wars-1') === profile);
const installed = navigator.standalone === true || matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches;
if (installed) {
  playScreen.dataset.installed = '';
  element('install-help').textContent = 'Import your IPA once. Nexia will reopen it automatically.';
} else if (profile) {
  element('install-help').textContent = 'In Safari, choose Add to Home Screen and enable Open as Web App.';
  const newInstall = `home-${profile}.html`;
  if (!['', 'index.html', 'refresh.html', newInstall].includes(location.pathname.split('/').at(-1))) {
    const link = element('new-home-install');
    link.href = './' + newInstall;
    link.hidden = false;
  }
}

const messages = {
  'archive-size': 'Choose an APK or IPA under 64 MB.',
  'invalid-archive': 'The archive could not be read. Try a fresh copy.',
  'missing-zip-directory': 'The archive is incomplete or missing its ZIP directory.',
  'truncated-ios-executable': 'This IPA cuts off inside the iOS executable. A complete copy is required.',
  'unsupported-package': 'This file does not match the supported Cartoon Wars package layouts.',
  'unsupported-engine': 'The file contains an unexpected executable format.',
  'wrong-game-profile': profile ? `Choose a ${gameName(profile)} game file for this page.` : '',
};

let storage;
let active;
let roster = [];
let session;
let gameController;
let releaseGame;
let playable = false;
let offlineReady = false;
let busy = true;
let engineCheckStatus;
let iconPackageId;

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

async function readStoredGames() {
  const last = await storage.activePackage();
  roster = (await storage.listPackages(last?.metadata)).filter(fitsProfile);
  active = fitsProfile(last?.metadata) ? last : undefined;
  if (!active && roster.length) active = await storage.storedPackage(roster.at(-1).id);
}

try {
  storage = await openStorage();
  await readStoredGames();
} catch {
  storage = null;
}

const history = storage ? await storage.loadDiagnostics().catch(() => []) : [];
const diagnostics = createDiagnostics(history, (events) => storage?.storeDiagnostics(events), build);
diagnostics.add('host-opened');
if (!storage) diagnostics.add('storage-unavailable');

async function updatePlayable() {
  playable = Boolean(engineProbe && active?.metadata.kind === 'ipa' && !active.metadata.encrypted &&
    await isPlayableIpa(active.file));
}

async function updateGameIcon() {
  const selected = active;
  const id = selected?.metadata.id;
  if (iconPackageId === id) return;
  iconPackageId = id;
  const preview = element('game-icon');
  const download = element('save-game-icon');
  const defaultIcon = preview.dataset.defaultSrc;
  preview.hidden = !defaultIcon;
  if (defaultIcon) preview.src = defaultIcon;
  else preview.removeAttribute('src');
  download.hidden = true;
  download.removeAttribute('href');
  if (selected?.metadata.kind !== 'ipa') return;
  const icon = await readGameIcon(selected.file).catch(() => undefined);
  if (!icon || iconPackageId !== id) return;
  preview.src = download.href = icon;
  download.download = `${selected.metadata.game ?? 'cartoon-wars-1'}-icon.png`;
  preview.hidden = download.hidden = false;
}

function render() {
  picker.disabled = busy || !storage;
  element('import-label').setAttribute('aria-disabled', String(picker.disabled));
  remove.hidden = !active || Boolean(session);
  remove.disabled = busy;
  const metadata = active?.metadata;
  element('game-title').textContent = metadata || profile ? gameName(metadata?.game ?? profile) : 'Cartoon Wars';
  void updateGameIcon();
  element('stored-games').hidden = roster.length < 2;
  packagePicker.disabled = busy || Boolean(session);
  packagePicker.replaceChildren(...roster.map((item) => new Option(`${gameName(item.game)} · ${item.kind.toUpperCase()}`, item.id)));
  if (metadata) packagePicker.value = metadata.id;
  const adapter = runtimeFor(metadata?.kind, playable);
  play.hidden = !adapter || Boolean(session);
  play.disabled = busy;
  checkEngine.hidden = !engineProbe || !active || Boolean(adapter) || metadata.encrypted === true;
  checkEngine.disabled = busy;
  element('package-status').textContent = !storage ? 'Local storage is unavailable in this browser.'
    : metadata ? `${metadata.kind.toUpperCase()}${metadata.version ? ' ' + metadata.version : ''} · ${metadata.architecture} · Stored on this device`
      : 'Choose a game file to check compatibility.';
  if (metadata && !adapter) {
    const supportedBuild = {
      'cartoon-wars-1': 'Cartoon Wars 1 iOS 1.1.4',
      'cartoon-wars-2': 'Cartoon Wars 2 iOS build 111',
      'cartoon-wars-blade': 'Cartoon Wars Blade iOS 1.0.1',
    }[metadata.game];
    element('engine-status').textContent = engineCheckStatus ?? (metadata.encrypted ?
      'This IPA contains an encrypted executable. Nexia requires an unencrypted original executable to check iOS startup.' :
      engineProbe && supportedBuild ? `Play requires the original ${supportedBuild} IPA.` :
        'Package recognized. The original game runtime is unavailable in this build.');
  } else if (adapter && !session) {
    element('engine-status').textContent = 'Ready to start the original engine.';
  } else if (!adapter) {
    element('engine-status').textContent = 'The game runtime is unavailable in this build.';
  }
}

function retainInstallation() {
  if (installed) void navigator.storage?.persist?.().catch(() => {});
}

function holdGame(packageId) {
  if (!navigator.locks) return Promise.resolve(() => {});
  return new Promise((resolve, reject) => {
    const finished = navigator.locks.request('nexia-game-' + packageId, { ifAvailable: true }, (lock) => {
      if (!lock) return resolve(null);
      return new Promise((release) => resolve(() => { release(); return finished; }));
    });
    finished.catch(reject);
  });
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
    if (!fitsProfile(metadata)) {
      feedback.textContent = messages['wrong-game-profile'];
      return;
    }
    metadata.id = await fingerprint(file);
    if (active?.metadata.id !== metadata.id) {
      await storage.importPackage(metadata, file);
      active = { metadata, file };
      roster = (await storage.listPackages(active.metadata)).filter(fitsProfile);
      diagnostics.add('package-imported');
      if (metadata.encrypted) diagnostics.add('encrypted-ios-executable');
    }
    await updatePlayable();
    engineCheckStatus = undefined;
    retainInstallation();
    if (!runtimeFor(metadata.kind, playable)) diagnostics.add('engine-unavailable');
  } catch (error) {
    diagnostics.add(messages[error.code] ? error.code : 'package-store-failed');
    feedback.textContent = messages[error.code] ?? 'The game file could not be saved to this device.';
  } finally {
    busy = false;
    render();
  }
  if (installed && playable && !feedback.textContent) void startGame();
});

packagePicker.addEventListener('change', async () => {
  if (busy || !storage) return;
  const id = packagePicker.value;
  busy = true;
  render();
  const feedback = element('import-error');
  feedback.textContent = '';
  try {
    const selected = await storage.selectPackage(id);
    if (!selected) throw new Error('Stored game unavailable');
    active = selected;
    engineCheckStatus = undefined;
    await updatePlayable();
  } catch {
    feedback.textContent = 'The stored game could not be opened.';
  } finally {
    busy = false;
    render();
  }
  if (installed && playable && !feedback.textContent) void startGame();
});

remove.addEventListener('click', async () => {
  if (busy || !storage || !active) return;
  busy = true;
  render();
  const feedback = element('import-error');
  feedback.textContent = '';
  try {
    await storage.removePackage(active.metadata.id);
    await readStoredGames();
    await updatePlayable();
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
  if (code === 'engine-android-jni-ready') {
    engineCheckStatus = `Original engine completed ${result.engine.completed} native initializers and returned from JNI startup. Gameplay is still in development.`;
  }
  diagnostics.add(code, result?.engine);
  render();
});

function presentAlert({ title, message, buttons, cancel }, select) {
  element('game-alert-title').textContent = title;
  element('game-alert-message').textContent = message;
  const actions = element('game-alert-actions');
  actions.replaceChildren();
  function selectButton(index) {
    if (!gameAlert.open) return;
    gameAlert.close();
    select(index);
  }
  gameAlert.oncancel = (event) => {
    event.preventDefault();
    if (cancel >= 0) selectButton(cancel);
  };
  buttons.forEach((text, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.addEventListener('click', () => selectButton(index));
    actions.append(button);
  });
  gameAlert.showModal();
}

function presentLink(href) {
  if (gameAlert.open) return false;
  presentAlert({ title: 'Original game link', message: new URL(href).hostname,
    buttons: ['Cancel', 'Open link'], cancel: 0 }, (choice) => {
    if (choice === 1) window.open(href, '_blank', 'noopener,noreferrer');
  });
  return true;
}

async function leaveGame() {
  gameController?.abort();
  const running = session;
  session = undefined;
  if (gameAlert.open) gameAlert.close();
  try {
    await running?.close();
  } finally {
    await releaseGame?.();
    releaseGame = undefined;
    gameController = undefined;
  }
  playScreen.hidden = true;
  element('play-options').hidden = true;
  element('game-loading').hidden = true;
  launcher.hidden = false;
  render();
}

async function startGame() {
  const adapter = runtimeFor(active?.metadata.kind, playable);
  if (!adapter || busy || gameController) return;
  if (installed) {
    try { void screen.orientation?.lock?.('landscape').catch(() => {}); } catch {}
  }
  const controller = new AbortController();
  gameController = controller;
  busy = true;
  render();
  launcher.hidden = true;
  playScreen.hidden = false;
  element('game-loading').hidden = false;
  element('save-warning').hidden = true;
  const fresh = canvas.cloneNode(false);
  canvas.replaceWith(fresh);
  canvas = fresh;
  bindGameGestures(playScreen.querySelector('.game-viewport'), canvas, controller.signal);
  let failure;
  let gameAudio;
  const audioFailed = () => diagnostics.add('audio-failed');
  const stopped = 'The original engine stopped. Export diagnostics to report the failure.';
  const status = element('engine-status');
  try {
    // Use the launch tap before acquiring the asynchronous Web Lock.
    gameAudio = adapter.openAudio(audioFailed);
    releaseGame = await holdGame(active.metadata.id);
    if (!releaseGame) {
      failure = 'This game is open in another window.';
      await leaveGame();
      return;
    }
    const launching = startRuntime(adapter, {
      canvas, file: active.file, save: storage.saveSlot(active.metadata.id), diagnostics,
      gameAudio,
      signal: controller.signal,
      presentAlert,
      presentLink,
      onSaveFailed() { element('save-warning').hidden = false; },
      onStop(engine) {
        failure = stopped;
        diagnostics.add('engine-failed', engine);
        if (session) void leaveGame().then(() => {
          status.textContent = stopped;
        });
      },
    });
    gameAudio = undefined;
    session = await launching;
    if (failure || controller.signal.aborted) {
      await leaveGame();
      return;
    }
    element('play-options').hidden = false;
    status.textContent = 'Original engine running.';
  } catch {
    if (!controller.signal.aborted) failure ??= stopped;
    await leaveGame();
  } finally {
    await gameAudio?.close().catch(audioFailed);
    element('game-loading').hidden = true;
    busy = false;
    render();
    if (failure && !session) status.textContent = failure;
  }
}
play.addEventListener('click', startGame);

function exportDiagnostics(status) {
  const data = diagnostics.export({
    build, target: gameName(active?.metadata.game ?? profile), kind: active?.metadata.kind, version: active?.metadata.version, offlineReady,
  });
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'nexia-mobile-diagnostics.json';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  status.textContent = 'Diagnostics exported.';
}
element('export-diagnostics').addEventListener('click', () => exportDiagnostics(element('report-status')));

const backupLink = element('backup-export');
const backupPicker = element('backup-file');
const restoreBackup = element('restore-backup');
const restorePrevious = element('restore-previous');
const backupStatus = element('backup-status');
let selectedBackup;
let resumeAfterTools = false;

function clearBackupLink() {
  if (backupLink.hasAttribute('href')) URL.revokeObjectURL(backupLink.href);
  backupLink.removeAttribute('href');
  backupLink.hidden = true;
}

async function showSaves() {
  const id = active?.metadata.id;
  clearBackupLink();
  restorePrevious.hidden = true;
  element('device-save-actions').hidden = !id;
  const status = element('save-status');
  status.textContent = id ? 'Checking saves…' : 'Import your game file to manage its saves.';
  if (!id) return;
  try {
    await session?.flush();
    const state = await storage.saveSlot(id).inspect();
    if (!deviceDialog.open || active?.metadata.id !== id) return;
    if (state.current) {
      const { encodeBackup } = await import('./engine/save-data.mjs');
      if (!deviceDialog.open) return;
      backupLink.href = URL.createObjectURL(new Blob([encodeBackup(id, state.current)], { type: 'application/octet-stream' }));
      const name = active.metadata.game === 'cartoon-wars-1' ? 'cartoon-wars' : active.metadata.game;
      backupLink.download = `${name ?? 'cartoon-wars'}.nexiasave`;
      backupLink.hidden = false;
      restorePrevious.hidden = !state.previous;
    }
    if (state.damaged) status.textContent = 'The local save is damaged. Restore a save backup to continue.';
    else if (state.recovered) status.textContent = 'The previous valid save was recovered.';
    else if (state.current?.savedAt) {
      const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(state.current.savedAt);
      status.textContent = `Last saved ${time}`;
    } else status.textContent = state.current ? 'Progress is saved on this device.' : 'No progress has been saved yet.';
  } catch {
    status.textContent = 'The saved progress could not be read.';
  }
}

function openDevice() {
  if (deviceDialog.open || gameAlert.open || busy) return;
  backupStatus.textContent = '';
  element('open-setup').hidden = !session;
  session?.pause(true);
  deviceDialog.showModal();
  void showSaves();
}

for (const id of ['open-device', 'play-options']) element(id).addEventListener('click', openDevice);
element('device-diagnostics').addEventListener('click', () => exportDiagnostics(backupStatus));
element('close-device').addEventListener('click', () => deviceDialog.close());
element('open-setup').addEventListener('click', async () => {
  resumeAfterTools = false;
  await leaveGame();
  deviceDialog.close();
});
deviceDialog.addEventListener('close', () => {
  clearBackupLink();
  backupPicker.value = '';
  selectedBackup = undefined;
  restoreBackup.hidden = true;
  session?.pause(false);
  if (resumeAfterTools) {
    resumeAfterTools = false;
    void startGame();
  }
});

backupPicker.addEventListener('change', async () => {
  const file = backupPicker.files[0];
  backupPicker.value = '';
  selectedBackup = undefined;
  restoreBackup.hidden = true;
  if (!file || !active || busy) return;
  backupPicker.disabled = true;
  try {
    const { readBackup } = await import('./engine/save-data.mjs');
    await readBackup(file, active.metadata.id);
    if (!deviceDialog.open) return;
    selectedBackup = file;
    restoreBackup.hidden = false;
    backupStatus.textContent = 'Restore this backup to replace the current save. The current save will be kept as the previous save.';
  } catch (error) {
    backupStatus.textContent = error.message === 'This save backup belongs to a different game file.'
      ? error.message : 'This file is not a valid Nexia Mobile save backup.';
  } finally {
    backupPicker.disabled = false;
  }
});

async function applyRecovery(file) {
  if (!active || busy) return;
  busy = true;
  const id = active.metadata.id;
  const controls = [restoreBackup, restorePrevious, backupPicker, element('close-device'), element('open-setup')];
  controls.forEach((control) => { control.disabled = true; });
  let unlock;
  try {
    if (session) {
      resumeAfterTools = true;
      await leaveGame();
      element('open-setup').hidden = true;
    }
    unlock = await holdGame(id);
    if (!unlock) {
      backupStatus.textContent = 'Close other windows running the game first.';
      return;
    }
    const slot = storage.saveSlot(id);
    if (file) await slot.restoreBackup(file);
    else await slot.restorePrevious();
    resumeAfterTools ||= installed && playable;
    selectedBackup = undefined;
    restoreBackup.hidden = true;
    diagnostics.add('save-restored');
    backupStatus.textContent = 'Save restored.';
    await showSaves();
  } catch {
    backupStatus.textContent = 'The save could not be restored.';
    diagnostics.add('save-failed');
  } finally {
    await unlock?.();
    controls.forEach((control) => { control.disabled = false; });
    busy = false;
    render();
  }
}

deviceDialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
restoreBackup.addEventListener('click', () => { if (selectedBackup) void applyRecovery(selectedBackup); });
restorePrevious.addEventListener('click', () => void applyRecovery());

const offlineStatus = element('offline-status');
async function prepareOffline() {
  if (!('serviceWorker' in navigator)) throw new Error('Service workers unavailable');
  const registration = await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
  if (registration.active) {
    if (location.pathname.endsWith('/refresh.html')) void registration.update().catch(() => {});
    return;
  }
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
await updatePlayable();
busy = false;
render();
if (installed && playable) {
  retainInstallation();
  void startGame();
} else {
  launcher.hidden = false;
}
