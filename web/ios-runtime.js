import { openIosBundle } from './package.js';
import { createGameAudio } from './game-audio.js';
import { createFrameTiming } from './diagnostics.js';

const playableBuilds = {
  'cartoon-wars-1': { id: 'Cartoon-Wars', build: '1.1.4' },
  'cartoon-wars-2': { id: 'CW2', build: '111' },
  'cartoon-wars-blade': { id: 'com.gamevil.cartoonwarsblade', build: '1.0.1' },
  'infinity-blade-1': { id: 'com.chairentertainment.birthright', build: '7982.136' },
};

export function drawableScale(viewport, pixelRatio) {
  const density = Math.min(viewport.width / 480, viewport.height / 320) * pixelRatio;
  return Number.isFinite(density) ? Math.max(1, Math.min(3, Math.ceil(density))) : 1;
}

export async function isPlayableIpa(file) {
  try {
    const { parseBundlePlist } = await import('./engine/plist.mjs');
    const bundle = await openIosBundle(file);
    const info = parseBundlePlist(await bundle.read('Info.plist'));
    const playable = playableBuilds[bundle.game];
    if (info.CFBundleIdentifier !== playable?.id || String(info.CFBundleVersion) !== playable?.build) return false;
    if (bundle.game === 'infinity-blade-1') return bundle.has('Start.png') && bundle.has('CookedIPhone/SwordGame.xxx');
    return info.NSMainNibFile === 'MainWindow' && bundle.has('MainWindow.nib');
  } catch {
    return false;
  }
}

export const iosRuntime = {
  openAudio(audioFailed) {
    try {
      const audio = createGameAudio(new AudioContext(), audioFailed, { waitForActivation: true });
      audio.resume();
      return audio;
    } catch {
      audioFailed();
    }
  },
  async start({ canvas, packageFile, game, saves, presentAlert, presentLink, onStartup, onStop, onEnd, onFrameTiming, gameAudio, audioFailed, signal }) {
    canvas.removeAttribute('data-native-landscape');
    const stop = new AbortController();
    const closeFromHost = () => stop.abort();
    signal?.addEventListener('abort', closeFromHost, { once: true });
    if (signal?.aborted) stop.abort();

    const document = canvas.ownerDocument;
    const window = document.defaultView;
    const pending = [];
    let pageSuspended = false;
    let hostPaused = false;
    let background = false;
    let pendingVisibility;
    let logicalSize;
    let idleTimerDisabled = false;
    let starting = game === 'infinity-blade-1';
    let introActive = false;
    function finishStartup() {
      if (!starting || !ready || introActive) return;
      starting = false;
      onStartup?.('first-frame');
      void updateWakeLock();
    }
    const timing = starting ? createFrameTiming() : undefined;
    function suspendFrameTiming() {
      const sample = timing?.suspend();
      if (sample) onFrameTiming?.({ game, ...sample, renderWidth: canvas.width, renderHeight: canvas.height });
    }
    let wakeLock;
    let requestedWakeLock = false;
    const shouldKeepScreenAwake = () => (starting || idleTimerDisabled) && !background && !hostPaused && !stop.signal.aborted;
    async function updateWakeLock() {
      if (!shouldKeepScreenAwake()) {
        const held = wakeLock;
        wakeLock = undefined;
        await held?.release().catch(() => {});
        return;
      }
      if (requestedWakeLock || (wakeLock && !wakeLock.released) || !window.navigator.wakeLock) return;
      requestedWakeLock = true;
      try {
        const granted = await window.navigator.wakeLock.request('screen');
        if (shouldKeepScreenAwake()) wakeLock = granted;
        else await granted.release();
      } catch {
        // Browser or power settings can deny a screen wake lock.
      } finally {
        requestedWakeLock = false;
      }
    }
    function updateAudio() {
      if (background || hostPaused) gameAudio?.suspend();
      else gameAudio?.resume();
    }
    function onVisibility() {
      const hidden = document.hidden || pageSuspended;
      if (background !== hidden) {
        background = hidden;
        pendingVisibility = hidden;
        if (hidden) suspendFrameTiming();
      }
      if (hidden) void saves.flush();
      updateAudio();
      void updateWakeLock();
    }
    const events = { signal: stop.signal };
    stop.signal.addEventListener('abort', updateWakeLock, { once: true });
    document.addEventListener('visibilitychange', onVisibility, events);
    window.addEventListener('pagehide', () => {
      pageSuspended = true;
      onVisibility();
    }, events);
    window.addEventListener('pageshow', () => {
      pageSuspended = false;
      onVisibility();
    }, events);
    canvas.addEventListener('pointerdown', () => gameAudio?.resume(), { signal: stop.signal });
    canvas.addEventListener('pointerup', () => gameAudio?.resume(), { signal: stop.signal });
    if (document.hidden) onVisibility();
    else void updateWakeLock();

    let ready = false;
    let resolveFrame;
    let rejectFrame;
    const firstFrame = new Promise((resolve, reject) => {
      resolveFrame = resolve;
      rejectFrame = reject;
    });
    const onAbort = () => rejectFrame(new Error('Game closed'));
    stop.signal.addEventListener('abort', onAbort, { once: true });
    if (stop.signal.aborted) onAbort();
    function abortStartup() {
      if (starting) onStartup?.('startup-timeout');
      rejectFrame(new Error('Game startup timed out'));
      stop.abort();
    }
    let timeout = setTimeout(abortStartup, 30000);

    const execution = (async () => {
      try {
        const [{ runIosBundle }, bundle, wasm] = await Promise.all([
          import('./engine/ios-bootstrap.mjs'),
          openIosBundle(packageFile),
          fetch(new URL('./engine/runtime.wasm', import.meta.url)).then((response) => {
            if (!response.ok) throw new Error('Engine module unavailable');
            return response.arrayBuffer();
          }).then((bytes) => WebAssembly.instantiate(bytes)),
        ]);
        if (stop.signal.aborted) return;
        const infinityBlade = bundle.game === 'infinity-blade-1';
        if (infinityBlade) {
          // The original intro and Unreal package loading precede the first interactive frame.
          clearTimeout(timeout);
          timeout = setTimeout(abortStartup, 420000);
        }
        const report = await runIosBundle(wasm.instance.exports, bundle, {
          saves, audio: gameAudio, signal: stop.signal, paused: () => background || hostPaused,
          autoStartSplash: infinityBlade,
          onStartup: infinityBlade ? (stage) => {
            if (!starting) return;
            if (stage === 'intro-loading' || stage === 'intro-playing') introActive = true;
            if (stage === 'intro-ended' || stage === 'intro-skipped' || stage === 'intro-unavailable') introActive = false;
            onStartup?.(stage);
            finishStartup();
          } : undefined,
          visibility() {
            const next = pendingVisibility;
            pendingVisibility = undefined;
            return next;
          },
          setIdleTimerDisabled(disabled) {
            idleTimerDisabled = disabled;
            void updateWakeLock();
          },
          presentAlert, presentLink,
          input: () => pending.splice(0, 32),
          graphics: {
            canvas,
            scale: infinityBlade ? 2 : drawableScale(canvas.getBoundingClientRect(), window.devicePixelRatio),
            onFrame(size) {
              if (timing && !introActive && !background && !hostPaused) timing.present(performance.now());
              logicalSize = size;
              if (ready) return;
              canvas.toggleAttribute('data-native-landscape', size.width > size.height);
              ready = true;
              finishStartup();
              resolveFrame();
            },
          },
        });
        if (!stop.signal.aborted) {
          onStop(report.launch ?? { phase: 'entry', ...report.boot });
          rejectFrame(new Error('Original game stopped during startup'));
        } else if (ready && report.launch) {
          onEnd(report.launch);
        }
      } catch {
        if (!stop.signal.aborted) {
          onStop({ phase: 'run-loop', stop: 'host-error' });
          rejectFrame(new Error('Original game stopped'));
        }
      } finally {
        suspendFrameTiming();
        stop.abort();
        signal?.removeEventListener('abort', closeFromHost);
        await gameAudio?.close().catch(audioFailed);
      }
    })();

    try {
      await firstFrame;
    } catch (error) {
      stop.abort();
      await execution;
      throw error;
    } finally {
      clearTimeout(timeout);
      stop.signal.removeEventListener('abort', onAbort);
    }

    return {
      rotation: logicalSize.width > logicalSize.height ? undefined : 'left',
      dimensions: () => logicalSize,
      pause(paused) {
        if (paused) suspendFrameTiming();
        hostPaused = paused;
        updateAudio();
        void updateWakeLock();
      },
      touch(event) {
        if (stop.signal.aborted) return;
        const last = pending.at(-1);
        if (event.phase === 'move' && last?.phase === 'move' && last.id === event.id) pending[pending.length - 1] = event;
        else if (event.phase !== 'move' || pending.length < 64) pending.push(event);
      },
      async close() {
        stop.abort();
        await execution;
        await saves.flush();
      },
    };
  },
};
