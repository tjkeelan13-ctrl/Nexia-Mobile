import { runLinkedIos } from './dyld.mjs';
import { bindUpgradeCheckpoint, matchesUpgradeCheckpoint } from './cartoon-wars-save.mjs';
import { bindEagl } from './eagl.mjs';
import { MissingGuestService } from './guest.mjs';
import { bindIosAlerts } from './ios-alerts.mjs';
import { bindIosAudio } from './ios-audio.mjs';
import { bindIosBlocks } from './ios-blocks.mjs';
import { bindIosNative } from './ios-native.mjs';
import { bindIosFiles, iosResources } from './ios-files.mjs';
import { bindIosFoundation } from './ios-foundation.mjs';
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
  let skippedSeconds = 0;
  const objc = createObjc(guest, image, { referenceDateOffset: () => skippedSeconds });
  bindIosText(guest, objc);
  const coreGraphics = bindCoreGraphics(guest, objc, resources);
  const files = bindIosFiles(guest, objc, resources);
  // Cartoon Wars 1 uses NSDate's reference interval for animation and simulation deltas.
  const frameClock = resources?.game === 'cartoon-wars-1' ? {
    selector: 'mainLoop',
    skip(seconds) { skippedSeconds += seconds; },
  } : undefined;
  const runLoop = bindIosRunLoop(guest, objc, { frameClock });
  const foundation = bindIosFoundation(guest, objc, runLoop.current);
  // Blade needs a contiguous 4 MiB texture scratch buffer after loading its base assets and sounds.
  const heapCapacity = resources?.game === 'cartoon-wars-blade' ? 8 * 1024 * 1024 : undefined;
  const native = bindIosNative(guest, objc.allocate, heapCapacity);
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
    _kCFBundleVersionKey: 'CFBundleVersion',
    _NSRunLoopCommonModes: 'NSRunLoopCommonModes', _NSDefaultRunLoopMode: 'NSDefaultRunLoopMode',
    _kSecClass: 'class', _kSecClassGenericPassword: 'genp',
    _kSecAttrAccount: 'acct', _kSecAttrService: 'svce', _kSecAttrLabel: 'labl',
    _kSecReturnAttributes: 'r_Attributes', _kSecReturnData: 'r_Data', _kSecValueData: 'v_Data',
    _NSLocalizedDescriptionKey: 'NSLocalizedDescription',
    _NSLocaleCountryCode: 'NSLocaleCountryCode', _NSLocaleLanguageCode: 'NSLocaleLanguageCode',
    _UIApplicationDidBecomeActiveNotification: 'UIApplicationDidBecomeActiveNotification',
    _UIApplicationWillEnterForegroundNotification: 'UIApplicationWillEnterForegroundNotification',
    _UIApplicationWillResignActiveNotification: 'UIApplicationWillResignActiveNotification',
    _UIApplicationWillTerminateNotification: 'UIApplicationWillTerminateNotification',
  };
  const unavailableKeychain = new Set(['_SecItemAdd', '_SecItemCopyMatching', '_SecItemUpdate', '_SecItemDelete']);
  function report(result) {
    return { ...result, graphics: graphics.ready, frames: graphics.frames, textures: graphics.textures,
      drawCalls: graphics.drawCalls, framebufferStatus: graphics.framebufferStatus,
      audioDecoded: audio.decoded, audioRequested: audio.requested,
      objcHeapBytes: objc.heapBytes, objcLiveObjects: objc.objects.size };
  }
  return {
    close: graphics.close,
    prepare: objc.loadClasses,
    mainArguments() {
      const argv = objc.allocate(20);
      const path = resources?.executablePath ?? '';
      guest.writeWord(argv, objc.cString(path));
      guest.writeWord(argv + 12, objc.cString('executable_path=' + path));
      return [1, argv, argv + 8, argv + 12];
    },
    resolve(name) {
      if (name === '___stack_chk_guard') return canary;
      if (name === '_dladdr') return guest.hostFunction(name, ([address, info]) => {
        if (!info) return 0;
        const segment = image.segments.find((entry) => address >= entry.address && address < entry.address + entry.length);
        const method = objc.hostMethod(address);
        const foundationMethod = method?.owner === 'NSFileManager';
        if (!segment && !foundationMethod) return 0;
        const path = foundationMethod ? '/System/Library/Frameworks/Foundation.framework/Foundation' : resources?.executablePath;
        const base = foundationMethod ? address & ~0xffff : image.segments[0].address;
        [path ? objc.cString(path) : 0, base, foundationMethod ? objc.cString(method.name) : 0, foundationMethod ? address : 0]
          .forEach((value, i) => guest.writeWord(info + i * 4, value));
        return 1;
      });
      if (unavailableKeychain.has(name)) return guest.hostFunction(name, () => -25291); // errSecNotAvailable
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
      if (name === '_objc_getProperty') return guest.hostFunction(name, ([receiver, , offset]) =>
        receiver ? guest.readWord(receiver + offset) : 0);
      if (name === '_objc_setProperty') return guest.hostFunction(name, ([receiver, , offset, value], stack) => {
        const previous = guest.readWord(receiver + offset);
        const policy = guest.readWord(stack + 4) & 255;
        if (!policy && previous === value) return;
        const copySelector = policy === 2 ? 'mutableCopyWithZone:' : 'copyWithZone:';
        const next = policy && value ? guest.callFromHost(objc.message, [value, objc.cString(copySelector), 0], stack)
          : objc.retain(value);
        guest.writeWord(receiver + offset, next);
        objc.release(previous);
      });
      return objc.resolve(name) ?? blocks.resolve(name) ?? native(name) ?? files(name) ?? foundation.resolve(name) ?? coreGraphics(name) ?? audio.resolve(name) ??
        graphics.resolve(name);
    },
    async launch() {
      if (!startup) return undefined;
      let phase = 'uikit';
      try {
        const ui = createUIKit(guest, objc, startup, host.presentLink, foundation.notify);
        let result = await ui.launch();
        if (result.stop === 'return' && result.phase === 'delegate') {
          phase = 'run-loop';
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
            const pushRegistration = await ui.drainRemoteRegistration();
            if (pushRegistration) return pushRegistration;
            const connection = await foundation.drain();
            if (connection) return connection;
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
        return report(result);
      } catch (error) {
        if (!(error instanceof MissingGuestService)) throw error;
        return report({ stop: 'missing-service', service: error.message, phase, ...error.details });
      }
    },
  };
}
import { bindCoreGraphics } from './core-graphics.mjs';
