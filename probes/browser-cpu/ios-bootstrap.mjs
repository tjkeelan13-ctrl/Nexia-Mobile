import { runLinkedIos } from './dyld.mjs';
import { bindEagl } from './eagl.mjs';
import { MissingGuestService } from './guest.mjs';
import { bindIosNative } from './ios-native.mjs';
import { parseExecutable } from './mach-o.mjs';
import { createObjc } from './objc.mjs';
import { createUIKit, readUIKitStartup } from './uikit-boot.mjs';

export async function runIosBundle(wasm, bundle) {
  const image = parseExecutable(await bundle.read('Cartoon-Wars', 28));
  const startup = await readUIKitStartup(bundle);
  return runLinkedIos(wasm, image, (guest, executable) => bindIosBootstrap(guest, executable, startup));
}

export function bindIosBootstrap(guest, image, startup) {
  const objc = createObjc(guest, image);
  const native = bindIosNative(guest);
  const graphics = bindEagl(guest, objc);
  const canary = objc.allocate(4);
  guest.writeWord(canary, crypto.getRandomValues(new Uint32Array(1))[0]);
  const constants = new Map();
  const constantValues = {
    _kEAGLDrawablePropertyColorFormat: 'ColorFormat', _kEAGLDrawablePropertyRetainedBacking: 'RetainedBacking',
    _kEAGLColorFormatRGBA8: 'RGBA8', _kEAGLColorFormatRGB565: 'RGB565',
  };
  return {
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
      return objc.resolve(name) ?? native(name) ?? graphics.resolve(name);
    },
    launch() {
      if (!startup) return undefined;
      objc.loadClasses();
      try {
        const result = createUIKit(guest, objc, startup)();
        return { ...result, graphics: graphics.ready };
      } catch (error) {
        if (!(error instanceof MissingGuestService)) throw error;
        return { stop: 'missing-service', service: error.message, phase: 'uikit' };
      }
    },
  };
}
