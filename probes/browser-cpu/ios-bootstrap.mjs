import { runLinkedIos } from './dyld.mjs';
import { bindUpgradeCheckpoint, matchesUpgradeCheckpoint } from './cartoon-wars-save.mjs';
import { bindEagl } from './eagl.mjs';
import { MissingGuestService } from './guest.mjs';
import { bindIosAlerts } from './ios-alerts.mjs';
import { bindIosAudio } from './ios-audio.mjs';
import { bindIosBlocks } from './ios-blocks.mjs';
import { bindIosNative } from './ios-native.mjs';
import { bindIosFiles, iosResources } from './ios-files.mjs';
import { bindIosGameKit } from './ios-gamekit.mjs';
import { bindIosRunLoop } from './ios-run-loop.mjs';
import { bindIosStoreKit } from './ios-storekit.mjs';
import { bindIosText } from './ios-text.mjs';
import { parseExecutable } from './mach-o.mjs';
import { createObjc } from './objc.mjs';
import { createUIKit, readUIKitStartup } from './uikit-boot.mjs';

export async function runIosBundle(wasm, bundle, { saves, ...host } = {}) {
  const executable = await bundle.read(bundle.executable, 28);
  const image = parseExecutable(executable);
  const autoUpgrade = Boolean(saves && await matchesUpgradeCheckpoint(executable));
  const startup = await readUIKitStartup(bundle);
  const resources = iosResources(bundle, await saves?.load(), saves);
  return runLinkedIos(wasm, image, (guest, executable) =>
    bindIosBootstrap(guest, executable, startup, resources, host, autoUpgrade), host.signal);
}

export function bindIosBootstrap(guest, image, startup, resources, host = {}, autoUpgrade = false) {
  const objc = createObjc(guest, image);
  bindIosText(guest, objc);
  const coreGraphics = bindCoreGraphics(guest, objc, resources);
  const files = bindIosFiles(guest, objc, resources);
  const runLoop = bindIosRunLoop(guest, objc);
  const native = bindIosNative(guest, objc.allocate);
  const graphics = bindEagl(guest, objc, host.graphics);
  const audio = bindIosAudio(guest, objc, resources, host.audio);
  const alerts = bindIosAlerts(guest, objc, host.presentAlert);
  const blocks = bindIosBlocks(guest, objc);
  const drainGameKit = bindIosGameKit(objc, blocks);
  const drainStoreKit = bindIosStoreKit(objc);
  const upgradeCheckpoint = autoUpgrade ? bindUpgradeCheckpoint(guest) : undefined;
  const canary = objc.allocate(4);
  guest.writeWord(canary, crypto.getRandomValues(new Uint32Array(1))[0]);
  const constants = new Map();
  const constantValues = {
    _kEAGLDrawablePropertyColorFormat: 'ColorFormat', _kEAGLDrawablePropertyRetainedBacking: 'RetainedBacking',
    _kEAGLColorFormatRGBA8: 'RGBA8', _kEAGLColorFormatRGB565: 'RGB565',
  };
  return {
    close: graphics.close,
    resolve(name) {
      if (name === '___stack_chk_guard') return canary;
      if (Object.hasOwn(constantValues, name)) {
        if (!constants.has(name)) {
          const address = objc.allocate(4);
          guest.writeWord(address, objc.stringObject(constantValues[name]));
          constants.set(name, address);
        }
        return constants.get(name);
      }
      if (name === '___stack_chk_fail') return guest.hostFunction(name, () => {
        throw new MissingGuestService('Guest stack check failed');
      });
      if (name === '_objc_setProperty') return guest.hostFunction(name, ([receiver, , offset, value], stack) => {
        if (guest.readWord(stack + 4)) throw new MissingGuestService('Objective-C copied property');
        const previous = guest.readWord(receiver + offset);
        if (previous !== value) {
          objc.retain(value);
          guest.writeWord(receiver + offset, value);
          objc.release(previous);
        }
      });
      return objc.resolve(name) ?? blocks.resolve(name) ?? native(name) ?? files(name) ?? coreGraphics(name) ?? audio.resolve(name) ??
        graphics.resolve(name);
    },
    async launch() {
      if (!startup) return undefined;
      objc.loadClasses();
      try {
        const ui = createUIKit(guest, objc, startup, host.presentLink);
        let result = await ui.launch();
        if (result.stop === 'return' && result.phase === 'delegate') {
          result = { ...await runLoop.run({ ...host.timing, signal: host.signal, paused: host.paused, async drainInput() {
            const upgrade = await upgradeCheckpoint?.();
            if (upgrade) return upgrade;
            const visibility = host.visibility?.();
            if (visibility !== undefined) {
              const lifecycle = await ui.visibility(visibility);
              if (lifecycle) return lifecycle;
            }
            const store = await drainStoreKit();
            if (store) return store;
            const gameKit = await drainGameKit();
            if (gameKit) return gameKit;
            const dispatch = await blocks.drain();
            if (dispatch) return dispatch;
            const choice = await alerts.drain();
            if (choice) return choice;
            for (const event of (host.input?.() ?? []).slice(0, 32)) {
              if (alerts.open && event.phase !== 'cancel' && event.phase !== 'up') continue;
              const delivered = await ui.touch(event);
              if (delivered && delivered.stop !== 'return') return delivered;
            }
          } }), phase: 'run-loop', initialized: result.initialized };
        }
        return { ...result, graphics: graphics.ready, frames: graphics.frames, textures: graphics.textures,
          drawCalls: graphics.drawCalls,
          framebufferStatus: graphics.framebufferStatus, audioDecoded: audio.decoded, audioRequested: audio.requested };
      } catch (error) {
        if (!(error instanceof MissingGuestService)) throw error;
        return { stop: 'missing-service', service: error.message, phase: 'uikit', ...error.details };
      }
    },
  };
}
import { bindCoreGraphics } from './core-graphics.mjs';
