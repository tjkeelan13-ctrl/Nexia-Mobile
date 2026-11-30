import { openIosBundle } from './package.js';
import { createGameAudio } from './game-audio.js';

const playableBuilds = {
  'cartoon-wars-1': { id: 'Cartoon-Wars', build: '1.1.4' },
  'cartoon-wars-2': { id: 'CW2', build: '111' },
  'cartoon-wars-blade': { id: 'com.gamevil.cartoonwarsblade', build: '1.0.1' },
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
    return info.CFBundleIdentifier === playable?.id && String(info.CFBundleVersion) === playable?.build &&
      info.NSMainNibFile === 'MainWindow' && bundle.has('MainWindow.nib');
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
  async start({ canvas, packageFile, saves, presentAlert, presentLink, onStop, onEnd, gameAudio, audioFailed, signal }) {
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
    function updateAudio() {
      if (background || hostPaused) gameAudio?.suspend();
      else gameAudio?.resume();
    }
    function onVisibility() {
      const hidden = document.hidden || pageSuspended;
      if (background !== hidden) {
        background = hidden;
        pendingVisibility = hidden;
      }
      if (hidden) void saves.flush();
      updateAudio();
    }
    const events = { signal: stop.signal };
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
    const timeout = setTimeout(() => {
      rejectFrame(new Error('Game startup timed out'));
      stop.abort();
    }, 30000);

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
        const report = await runIosBundle(wasm.instance.exports, bundle, {
          saves, audio: gameAudio, signal: stop.signal, paused: () => background || hostPaused,
          visibility() {
            const next = pendingVisibility;
            pendingVisibility = undefined;
            return next;
          },
          presentAlert, presentLink,
          input: () => pending.splice(0, 32),
          graphics: {
            canvas,
            scale: drawableScale(canvas.getBoundingClientRect(), window.devicePixelRatio),
            onFrame(size) {
              logicalSize = size;
              if (ready) return;
              ready = true;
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
      rotation: 'left',
      dimensions: () => logicalSize,
      pause(paused) {
        hostPaused = paused;
        updateAudio();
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
