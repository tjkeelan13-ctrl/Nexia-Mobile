import { bindTouches } from './touch.js';
import { iosRuntime } from './ios-runtime.js';

export function runtimeFor(kind, playable = false) {
  return kind === 'ipa' && playable ? iosRuntime : null;
}

export async function startRuntime(adapter, { canvas, file, game, save, diagnostics, presentAlert, presentLink,
  onStartup, onStop, onSaveFailed, gameAudio, signal }) {
  let session;
  let unbind;
  let lastTiming;
  try {
    session = await adapter.start({
      canvas,
      packageFile: file,
      game,
      presentAlert,
      presentLink,
      onStartup,
      onStop,
      onEnd: (engine) => diagnostics.add('engine-session-ended', engine),
      onFrameTiming(sample) {
        lastTiming = sample;
        diagnostics.add('game-frame-timing', sample);
      },
      gameAudio,
      signal,
      audioFailed: () => diagnostics.add('audio-failed'),
      saves: {
        load: () => save.load(),
        flush: () => save.flush(),
        onCheckpoint: (action) => diagnostics.add('checkpoint-' + action),
        async commit(bytes, options) {
          try {
            await save.commit(bytes, options);
          } catch (error) {
            diagnostics.add('save-failed');
            onSaveFailed?.();
            throw error;
          }
        },
      },
    });
    unbind = bindTouches(canvas, (event) => session.touch(event), session.rotation, session.dimensions);
    diagnostics.add('engine-started');
    return {
      get frameTiming() { return lastTiming; },
      pause: (paused) => session.pause?.(paused),
      flush: () => save.flush(),
      async close() {
        unbind();
        await session.close();
      },
    };
  } catch (error) {
    if (!signal?.aborted) diagnostics.add('engine-failed');
    await session?.close();
    throw error;
  }
}
