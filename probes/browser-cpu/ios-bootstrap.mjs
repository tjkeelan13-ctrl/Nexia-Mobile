import { runLinkedIos } from './dyld.mjs';
import { bindUpgradeCheckpoint, matchesUpgradeCheckpoint } from './cartoon-wars-save.mjs';
import { bindEagl } from './eagl.mjs';
import { MissingGuestService } from './guest.mjs';
import { mediumScale } from './infinity-blade-settings.mjs';
import { bindIosAlerts } from './ios-alerts.mjs';
import { bindIosAudio } from './ios-audio.mjs';
import { bindIosBlocks } from './ios-blocks.mjs';
import { bindIosNative } from './ios-native.mjs';
import { bindIosFiles, iosResources } from './ios-files.mjs';
import { bindIosFoundation } from './ios-foundation.mjs';
import { bindIosGameKit } from './ios-gamekit.mjs';
import { bindIosMovies } from './ios-movies.mjs';
import { bindIosRunLoop } from './ios-run-loop.mjs';
import { bindIosStoreKit } from './ios-storekit.mjs';
import { bindIosText } from './ios-text.mjs';
import { parseExecutable } from './mach-o.mjs';
import { createObjc } from './objc.mjs';
import { createUIKit, readUIKitStartup } from './uikit-boot.mjs';

export async function runIosBundle(wasm, bundle, { saves, ...host } = {}) {
  host.onStartup?.('reading-executable');
  const executable = await bundle.read(bundle.executable, 28);
  const image = parseExecutable(executable);
  const autoUpgrade = Boolean(saves && await matchesUpgradeCheckpoint(executable));
  const startup = await readUIKitStartup(bundle);
  const resources = iosResources(bundle, await saves?.load(), saves, startup.info);
  host.onStartup?.('starting-engine');
  return runLinkedIos(wasm, image, (guest, executable) =>
    bindIosBootstrap(guest, executable, startup, resources, host, autoUpgrade), host.signal);
}

export function bindIosBootstrap(guest, image, startup, resources, host = {}, autoUpgrade = false) {
  const infinityBlade = resources?.game === 'infinity-blade-1';
  // The first castle map overlaps the previous scene while Unreal loads it.
  if (infinityBlade) {
    guest.setMemoryLimit(192 * 1024 * 1024);
    guest.useBrowserTaskScheduling();
  }
  let skippedSeconds = 0;
  const objc = createObjc(guest, image, {
    referenceDateOffset: () => skippedSeconds, nativeAutoreleasePools: infinityBlade,
  });
  bindIosText(guest, objc);
  const coreGraphics = bindCoreGraphics(guest, objc, resources);
  // Blade needs a contiguous 4 MiB texture scratch buffer after loading its base assets and sounds.
  const heapCapacity = resources?.game === 'cartoon-wars-blade' ? 8 * 1024 * 1024 : undefined;
  const native = bindIosNative(guest, objc.allocate, heapCapacity);
  const files = bindIosFiles(guest, objc, resources, native.setErrno, host.signal);
  // Cartoon Wars 1 uses NSDate's reference interval for animation and simulation deltas.
  const frameClock = resources?.game === 'cartoon-wars-1' ? {
    selector: 'mainLoop',
    skip(seconds) { skippedSeconds += seconds; },
  } : undefined;
  const runLoop = bindIosRunLoop(guest, objc, { frameClock, concurrent: infinityBlade });
  const foundation = bindIosFoundation(guest, objc, runLoop.current);
  const movies = bindIosMovies(objc, resources, host.graphics?.canvas, foundation.notify, host.onStartup, host.audio);
  const graphics = bindEagl(guest, objc, infinityBlade
    ? { ...host.graphics, scale: mediumScale, multisampling: false } : host.graphics);
  const audio = bindIosAudio(guest, objc, resources, host.audio);
  const alerts = bindIosAlerts(guest, objc, host.presentAlert);
  const blocks = bindIosBlocks(guest, objc);
  const drainGameKit = bindIosGameKit(objc, blocks);
  const drainStoreKit = bindIosStoreKit(objc);
  const upgradeCheckpoint = autoUpgrade ? bindUpgradeCheckpoint(guest) : undefined;
  const canary = objc.allocate(4);
  guest.writeWord(canary, crypto.getRandomValues(new Uint32Array(1))[0]);
  const constants = new Map();
  let invalidBackgroundTask;
  const constantValues = {
    _kEAGLDrawablePropertyColorFormat: 'ColorFormat', _kEAGLDrawablePropertyRetainedBacking: 'RetainedBacking',
    _kEAGLColorFormatRGBA8: 'RGBA8', _kEAGLColorFormatRGB565: 'RGB565',
    _kCFBundleVersionKey: 'CFBundleVersion', _kCFBundleIdentifierKey: 'CFBundleIdentifier',
    _NSRunLoopCommonModes: 'NSRunLoopCommonModes', _NSDefaultRunLoopMode: 'NSDefaultRunLoopMode',
    _kCFRunLoopDefaultMode: 'NSDefaultRunLoopMode',
    _kSecClass: 'class', _kSecClassGenericPassword: 'genp',
    _kSecAttrAccount: 'acct', _kSecAttrService: 'svce', _kSecAttrLabel: 'labl',
    _kSecAttrAccessGroup: 'agrp', _kSecAttrDescription: 'desc', _kSecAttrGeneric: 'gena',
    _kSecMatchLimit: 'm_Limit', _kSecMatchLimitOne: 'm_LimitOne',
    _kSecReturnAttributes: 'r_Attributes', _kSecReturnData: 'r_Data', _kSecValueData: 'v_Data',
    _NSLocalizedDescriptionKey: 'NSLocalizedDescription',
    _NSFileSystemSize: 'NSFileSystemSize', _NSFileSystemFreeSize: 'NSFileSystemFreeSize',
    _NSLocaleCountryCode: 'NSLocaleCountryCode', _NSLocaleLanguageCode: 'NSLocaleLanguageCode',
    _NSLocaleVariantCode: 'NSLocaleVariantCode',
    _UIApplicationDidBecomeActiveNotification: 'UIApplicationDidBecomeActiveNotification',
    _UIApplicationWillEnterForegroundNotification: 'UIApplicationWillEnterForegroundNotification',
    _UIApplicationWillResignActiveNotification: 'UIApplicationWillResignActiveNotification',
    _UIApplicationWillTerminateNotification: 'UIApplicationWillTerminateNotification',
    _UIDeviceOrientationDidChangeNotification: 'UIDeviceOrientationDidChangeNotification',
    _UIApplicationLaunchOptionsLocalNotificationKey: 'UIApplicationLaunchOptionsLocalNotificationKey',
    _UIApplicationLaunchOptionsRemoteNotificationKey: 'UIApplicationLaunchOptionsRemoteNotificationKey',
    _GKPlayerAuthenticationDidChangeNotificationName: 'GKPlayerAuthenticationDidChangeNotificationName',
  };
  const unavailableKeychain = new Set(['_SecItemAdd', '_SecItemCopyMatching', '_SecItemUpdate', '_SecItemDelete']);
  let mainClasses;
  let ui;
  function setProperty(receiver, offset, value, copy, stack) {
    const previous = guest.readWord(receiver + offset);
    if (!copy && previous === value) return;
    const next = copy && value
      ? guest.callFromHost(objc.message, [value, objc.cString(copy), 0], stack)
      : objc.retain(value);
    guest.writeWord(receiver + offset, next);
    objc.release(previous);
  }
  function report(result) {
    return { ...result, graphics: graphics.ready, frames: graphics.frames, textures: graphics.textures,
      drawCalls: graphics.drawCalls, framebufferStatus: graphics.framebufferStatus,
      audioDecoded: audio.decoded, audioRequested: audio.requested,
      ...(movies.failures ? { videoFailures: movies.failures } : {}),
      objcHeapBytes: objc.heapBytes, objcLiveObjects: objc.objects.size };
  }
  return {
    async close() { ui?.close(); native.close(); blocks.close(); movies.close(); graphics.close(); await files.close(); },
    prepare: objc.loadClasses,
    mainArguments() {
      const argv = objc.allocate(20);
      const path = resources?.executablePath ?? '';
      guest.writeWord(argv, objc.cString(path));
      guest.writeWord(argv + 12, objc.cString('executable_path=' + path));
      return [1, argv, argv + 8, argv + 12];
    },
    resolve(name) {
      if (name === '_UIApplicationMain') return guest.hostFunction(name, ([, , principal, delegate]) => {
        mainClasses = {
          principal: principal ? objc.readString(principal) : undefined,
          delegate: delegate ? objc.readString(delegate) : undefined,
        };
        throw new MissingGuestService(name);
      });
      if (name === '___stack_chk_guard') return canary;
      if (name === '_UIBackgroundTaskInvalid') {
        if (!invalidBackgroundTask) {
          invalidBackgroundTask = objc.allocate(4);
          guest.writeWord(invalidBackgroundTask, 0xffffffff);
        }
        return invalidBackgroundTask;
      }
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
        const policy = guest.readWord(stack + 4) & 255;
        setProperty(receiver, offset, value, policy === 2 ? 'mutableCopyWithZone:' : policy ? 'copyWithZone:' : undefined, stack);
      });
      if (/^_objc_setProperty_(?:atomic|nonatomic)(?:_copy)?$/.test(name)) {
        const copy = name.endsWith('_copy') ? 'copyWithZone:' : undefined;
        return guest.hostFunction(name, ([receiver, , value, offset], stack) => setProperty(receiver, offset, value, copy, stack));
      }
      return objc.resolve(name) ?? blocks.resolve(name) ?? native(name) ?? files(name) ?? foundation.resolve(name) ?? coreGraphics(name) ?? audio.resolve(name) ??
        graphics.resolve(name);
    },
    async launch() {
      if (!startup) return undefined;
      let phase = 'uikit';
      try {
        ui = createUIKit(guest, objc, startup, host.presentLink, foundation.notify, {
          // A 2x screen can host a 1.5x drawable. Input stays in logical points.
          modeSize: infinityBlade ? [288, 512] : undefined,
          screenScale: infinityBlade ? 2 : 1,
          orientedScreen: infinityBlade, imageCanvas: infinityBlade ? host.graphics?.canvas : undefined,
          setIdleTimerDisabled: host.setIdleTimerDisabled,
        });
        let result = await ui.launch(mainClasses, !host.paused?.());
        if (result.stop === 'return' && result.phase === 'delegate') {
          phase = 'run-loop';
          if (!movies.playing) host.onStartup?.('loading-assets');
          result = { ...await runLoop.run({ ...host.timing, signal: host.signal, paused: host.paused, async drainInput() {
            const nativeThread = guest.drainThreads();
            if (nativeThread) return nativeThread;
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
            const movie = await movies.drain(graphics.frames > 0);
            if (movie) return movie;
            const sound = await audio.drain();
            if (sound) return sound;
            const dispatch = await blocks.drain();
            if (dispatch) return dispatch;
            const choice = await alerts.drain();
            if (choice) return choice;
            ui.drawImageViews();
            // The startup button can be drawn before Unreal has presented its first frame.
            if (infinityBlade && host.autoStartSplash && graphics.frames && !host.paused?.() && !movies.playing && !alerts.open) {
              const started = await ui.startFromSplash();
              if (started) return started;
            }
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
