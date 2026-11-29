import { bindTouches } from './touch.js';

// Register a verified compatibility backend here after it boots a supported package.
const adapters = new Map();

export function runtimeFor(kind) {
  return adapters.get(kind) ?? null;
}

export async function startRuntime(adapter, { canvas, file, save, diagnostics }) {
  let session;
  let unbind;
  try {
    session = await adapter.start({
      canvas,
      packageFile: file,
      saves: {
        load: () => save.load(),
        async commit(bytes) {
          try {
            await save.commit(bytes);
          } catch (error) {
            diagnostics.add('save-failed');
            throw error;
          }
        },
      },
    });
    unbind = bindTouches(canvas, (event) => session.touch(event));
    diagnostics.add('engine-started');
    return async () => {
      unbind();
      await session.close();
    };
  } catch (error) {
    diagnostics.add('engine-failed');
    await session?.close();
    throw error;
  }
}
