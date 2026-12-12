import { doubleResult, MissingGuestService } from './guest.mjs';
import { floatFromWord, wordFromFloat } from './ios-text.mjs';
import { bindIosTouches } from './ios-touches.mjs';
import { bindNativeImageViews } from './ios-image-views.mjs';
import { parseNib } from './nib.mjs';
import { parseBundlePlist } from './plist.mjs';

const utf8 = new TextDecoder('utf-8', { fatal: true });

export async function readUIKitStartup(bundle) {
  const info = parseBundlePlist(await bundle.read('Info.plist'));
  const name = info.NSMainNibFile;
  if (name === undefined) return { info, orientation: info.UIInterfaceOrientation };
  if (typeof name !== 'string' || !name || name.includes('/')) throw new Error('Invalid main UIKit NIB name');
  return { info, archive: parseNib(await bundle.read(name + '.nib')), orientation: info.UIInterfaceOrientation };
}

function field(record, key) {
  return record.values.find(([name]) => name === key)?.[1];
}

function coordinates(value, count) {
  if (!(value instanceof Uint8Array) || value.length !== 1 + count * 4 || value[0] !== 6) {
    throw new MissingGuestService('UIKit archived geometry');
  }
  const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
  return Array.from({ length: count }, (_, i) => view.getUint32(1 + i * 4, true));
}

export function createUIKit(guest, objc, startup, presentLink, notify,
  { imageCanvas, modeSize = [320, 480], screenScale = 1, orientedScreen = false, pixelsPerPoint = 1, setIdleTimerDisabled } = {}) {
  const { archive } = startup;
  const handles = new Map();
  let application = objc.newObject(objc.hostClass('UIApplication'), { orientation: startup.orientation });
  let initialized = 0;
  let remoteRegistrationPending = false;
  let splashStarted = false;
  const touches = bindIosTouches(guest, objc, pixelsPerPoint);
  const screen = objc.newObject(objc.hostClass('UIScreen'), { immortal: true });
  const screenMode = objc.newObject(objc.hostClass('UIScreenMode'), { immortal: true });
  const screenSize = [...modeSize];
  if (startup.orientation?.startsWith('UIInterfaceOrientationLandscape')) screenSize.reverse();
  const imageViews = bindNativeImageViews(objc, imageCanvas, ...screenSize);
  let presentedScreen = false;
  const screenBounds = () => [0, 0, ...(presentedScreen && orientedScreen ? screenSize : modeSize).map(wordFromFloat)];
  objc.on('UIScreen', '+mainScreen', () => screen);
  objc.onStructure('UIScreen', 'bounds', screenBounds);
  objc.onStructure('UIScreen', 'applicationFrame', screenBounds);
  objc.on('UIScreen', '-scale', () => wordFromFloat(screenScale));
  objc.on('UIScreen', '-currentMode', () => screenMode);
  objc.onStructure('UIScreenMode', 'size', () => modeSize.map(wordFromFloat));
  const pasteboards = new Map();
  objc.on('UIPasteboard', '+pasteboardWithName:create:', (receiver, name, create) => {
    if (!name) return 0;
    const key = objc.readString(name);
    if (!pasteboards.has(key) && create && pasteboards.size < 16) {
      // Each emulated app owns its named pasteboards. They never access the iPhone clipboard.
      pasteboards.set(key, objc.newObject(receiver, { contents: new Map(), immortal: true }));
    }
    return pasteboards.get(key) ?? 0;
  });
  objc.on('UIPasteboard', '-setPersistent:', (receiver, persistent) => {
    objc.objects.get(receiver).persistent = Boolean(persistent);
  });
  function pasteboardValue(receiver, type) {
    return objc.objects.get(receiver).contents.get(objc.readString(type)) ?? 0;
  }
  function setPasteboardValue(receiver, value, type) {
    const contents = objc.objects.get(receiver).contents;
    const name = objc.readString(type);
    objc.retain(value);
    objc.release(contents.get(name));
    if (value) contents.set(name, value);
    else contents.delete(name);
  }
  for (const type of ['Data', 'Value']) {
    objc.on('UIPasteboard', '-' + type.toLowerCase() + 'ForPasteboardType:', pasteboardValue);
    objc.on('UIPasteboard', '-set' + type + ':forPasteboardType:', setPasteboardValue);
  }
  const device = objc.newObject(objc.hostClass('UIDevice'));
  objc.on('UIDevice', '+currentDevice', () => device);
  objc.on('UIDevice', '-name', () => objc.stringObject('iPhone'));
  objc.on('UIDevice', '-model', () => objc.stringObject('iPhone'));
  objc.on('UIDevice', '-localizedModel', () => objc.stringObject('iPhone'));
  objc.on('UIDevice', '-userInterfaceIdiom', () => 0);
  objc.on('UIDevice', '-systemName', () => objc.stringObject('iOS'));
  objc.on('UIDevice', '-isBatteryMonitoringEnabled', (receiver) =>
    Number(Boolean(objc.objects.get(receiver).batteryMonitoring)));
  objc.on('UIDevice', '-setBatteryMonitoringEnabled:', (receiver, enabled) => {
    objc.objects.get(receiver).batteryMonitoring = Boolean(enabled);
  });
  objc.on('UIDevice', '-batteryState', () => 0); // UIDeviceBatteryStateUnknown
  objc.on('UIDevice', '-batteryLevel', () => wordFromFloat(-1));
  objc.on('UIDevice', '-beginGeneratingDeviceOrientationNotifications', (receiver) => {
    const state = objc.objects.get(receiver);
    state.orientationUsers = (state.orientationUsers ?? 0) + 1;
  });
  objc.on('UIDevice', '-endGeneratingDeviceOrientationNotifications', (receiver) => {
    const state = objc.objects.get(receiver);
    state.orientationUsers = Math.max(0, (state.orientationUsers ?? 0) - 1);
  });
  objc.on('UIDevice', '-isGeneratingDeviceOrientationNotifications', (receiver) =>
    Number(Boolean(objc.objects.get(receiver).orientationUsers)));
  objc.on('UIDevice', '-orientation', () => startup.orientation === 'UIInterfaceOrientationLandscapeRight' ? 3
    : startup.orientation === 'UIInterfaceOrientationLandscapeLeft' ? 4 : 1);
  let virtualIdentifier;
  objc.on('UIDevice', '-uniqueIdentifier', () => {
    virtualIdentifier ??= Array.from(crypto.getRandomValues(new Uint8Array(20)),
      (value) => value.toString(16).padStart(2, '0')).join('');
    return objc.stringObject(virtualIdentifier);
  });
  objc.on('UIDevice', '-systemVersion', () => {
    const version = globalThis.navigator?.userAgent.match(/(?:iPhone )?OS (\d+(?:_\d+)+) like Mac OS X/)?.[1];
    return objc.stringObject(version?.replaceAll('_', '.') ?? '27.0.1');
  });
  const accelerometer = objc.newObject(objc.hostClass('UIAccelerometer'), { updateInterval: 0.1 });
  objc.on('UIAccelerometer', '+sharedAccelerometer', () => accelerometer);
  objc.on('UIAccelerometer', '-setDelegate:', (receiver, delegate) => {
    objc.objects.get(receiver).delegate = delegate;
  });
  objc.on('UIAccelerometer', '-setUpdateInterval:', (receiver, low, high) => {
    const words = new DataView(new ArrayBuffer(8));
    words.setUint32(0, low, true);
    words.setUint32(4, high, true);
    const interval = words.getFloat64(0, true);
    if (Number.isFinite(interval) && interval > 0) objc.objects.get(receiver).updateInterval = interval;
  });
  objc.on('UIAccelerometer', '-updateInterval', (receiver) => doubleResult(objc.objects.get(receiver).updateInterval));
  // The guest gets its original touch-only fallback when the browser has no motion stream.
  objc.on('CMMotionManager', '-isDeviceMotionAvailable', () => 0);
  objc.on('CMMotionManager', '-isGyroAvailable', () => 0);

  function valueText(value) {
    const source = archive[value?.index];
    const bytes = source && field(source, 'NS.bytes');
    if (source?.className !== 'NSString' || !(bytes instanceof Uint8Array)) throw new Error('Invalid NIB text object');
    return utf8.decode(bytes);
  }

  function arrayItems(value) {
    const array = archive[value?.index];
    if (!['NSArray', 'NSMutableArray'].includes(array?.className)) throw new Error('Invalid NIB object array');
    return array.values.filter(([key]) => key === 'UINibEncoderEmptyKey').map(([, item]) => item);
  }

  function object(ref) {
    if (ref === null || ref === undefined) return 0;
    const { index } = ref;
    if (handles.has(index)) return handles.get(index);
    const record = archive[index];
    if (!record) throw new Error('Invalid NIB object');
    let name = record.className;
    let handle;
    if (name === 'UIProxyObject') {
      const id = valueText(field(record, 'UIProxiedObjectIdentifier'));
      if (id === 'IBFilesOwner') handle = application;
      else if (id === 'IBFirstResponder') handle = 0;
      else throw new MissingGuestService('UIKit nib proxy ' + id);
    } else if (name === 'NSString') {
      handle = objc.stringObject(valueText(ref));
    } else if (name === 'UIClassSwapper') {
      throw new MissingGuestService('UIKit archived instance allocation');
    } else {
      handle = objc.newObject(objc.classNames.get(name) ?? objc.hostClass(name), { record });
    }
    handles.set(index, handle);
    return handle;
  }

  objc.on('NSCoder', '-decodeObjectForKey:', (receiver, key) =>
    object(field(objc.objects.get(receiver).record, objc.readString(key))));
  objc.on('NSCoder', '-containsValueForKey:', (receiver, key) =>
    Number(field(objc.objects.get(receiver).record, objc.readString(key)) !== undefined));
  objc.on('UIView', '-initWithCoder:', (receiver, coder) => {
    const view = objc.objects.get(receiver);
    const record = objc.objects.get(coder).record;
    const children = field(record, 'UISubviews');
    view.children = children ? arrayItems(children).map(object) : [];
    const bounds = field(record, 'UIBounds');
    const center = field(record, 'UICenter');
    view.bounds = bounds ? coordinates(bounds, 4) : [0, 0, 0, 0];
    view.center = center ? coordinates(center, 2) : [0, 0];
    return receiver;
  });
  function setFrame(receiver, x, y, stack) {
    const view = objc.objects.get(receiver);
    const width = guest.readWord(stack);
    const height = guest.readWord(stack + 4);
    view.frame = [x, y, width, height];
    view.bounds = [0, 0, width, height];
    view.center = [floatFromWord(x) + floatFromWord(width) / 2,
      floatFromWord(y) + floatFromWord(height) / 2].map(wordFromFloat);
  }
  objc.on('UIView', '-setFrame:', setFrame);
  objc.on('UIView', '-initWithFrame:', (receiver, x, y, stack) => {
    setFrame(receiver, x, y, stack);
    return receiver;
  });
  objc.onStructure('UIView', 'bounds', (receiver) => objc.objects.get(receiver).bounds ?? [0, 0, 0, 0]);
  objc.onStructure('UIView', 'frame', (receiver) => objc.objects.get(receiver).frame ??
    objc.objects.get(receiver).bounds ?? [0, 0, 0, 0]);
  objc.onStructure('UIView', 'center', (receiver) => {
    const view = objc.objects.get(receiver);
    const [, , width, height] = view.bounds ?? [0, 0, 0, 0];
    return view.center ?? [wordFromFloat(floatFromWord(width) / 2), wordFromFloat(floatFromWord(height) / 2)];
  });
  objc.on('UIView', '-setCenter:', (receiver, x, y) => {
    const view = objc.objects.get(receiver);
    const [, , width, height] = view.bounds ?? [0, 0, 0, 0];
    view.center = [x, y];
    view.frame = [wordFromFloat(floatFromWord(x) - floatFromWord(width) / 2),
      wordFromFloat(floatFromWord(y) - floatFromWord(height) / 2), width, height];
  });
  const identityTransform = [1, 0, 0, 1, 0, 0].map(wordFromFloat);
  objc.onStructure('UIView', 'transform', (receiver) => objc.objects.get(receiver).transform ?? identityTransform);
  objc.on('UIView', '-setTransform:', (receiver, a, b, stack) => {
    objc.objects.get(receiver).transform = [a, b, ...Array.from({ length: 4 }, (_, i) => guest.readWord(stack + i * 4))];
  });
  function detachView(child) {
    const view = objc.objects.get(child);
    const parent = objc.objects.get(view?.superview);
    if (!parent) return;
    const index = parent.children?.indexOf(child) ?? -1;
    if (index !== -1) parent.children.splice(index, 1);
    view.superview = 0;
    objc.release(child);
  }
  objc.on('UIView', '-addSubview:', (receiver, child) => {
    const view = objc.objects.get(receiver);
    const subview = objc.objects.get(child);
    if (!subview || child === receiver) return;
    objc.retain(child);
    detachView(child);
    subview.superview = receiver;
    if (!view.ownsSubviews) {
      const dispose = view.dispose;
      view.dispose = () => {
        dispose?.();
        for (const handle of view.children) {
          const child = objc.objects.get(handle);
          if (child?.superview !== receiver) continue;
          child.superview = 0;
          objc.release(handle);
        }
      };
      view.ownsSubviews = true;
    }
    (view.children ??= []).push(child);
  });
  objc.on('UIView', '-removeFromSuperview', detachView);
  objc.on('UIView', '-superview', (receiver) => objc.objects.get(receiver).superview ?? 0);
  objc.on('UIView', '-bringSubviewToFront:', (receiver, child) => {
    const children = objc.objects.get(receiver).children;
    const previous = children?.indexOf(child) ?? -1;
    if (previous >= 0) {
      children.splice(previous, 1);
      children.push(child);
    }
  });
  objc.on('UIView', '-setMultipleTouchEnabled:', (receiver, enabled) => {
    objc.objects.get(receiver).multitouch = Boolean(enabled);
  });
  objc.on('UIView', '-setUserInteractionEnabled:', (receiver, enabled) => {
    objc.objects.get(receiver).interaction = Boolean(enabled);
  });
  objc.on('UIView', '-setOpaque:', (receiver, enabled) => {
    objc.objects.get(receiver).opaque = Boolean(enabled);
  });
  objc.on('UIView', '-setClearsContextBeforeDrawing:', (receiver, enabled) => {
    objc.objects.get(receiver).clearsContextBeforeDrawing = Boolean(enabled);
  });
  objc.on('UIView', '-clearsContextBeforeDrawing', (receiver) =>
    Number(objc.objects.get(receiver).clearsContextBeforeDrawing ?? true));
  objc.on('UIView', '-setAutoresizingMask:', (receiver, mask) => { objc.objects.get(receiver).autoresizingMask = mask; });
  objc.on('UIView', '-autoresizingMask', (receiver) => objc.objects.get(receiver).autoresizingMask ?? 0);
  objc.on('UIView', '-setContentMode:', (receiver, mode) => { objc.objects.get(receiver).contentMode = mode; });
  objc.on('UIView', '-contentMode', (receiver) => objc.objects.get(receiver).contentMode ?? 0);
  objc.on('UIView', '-setContentScaleFactor:', (receiver, factor) => {
    const view = objc.objects.get(receiver);
    view.contentScale = factor;
    if (view.layer) objc.objects.get(view.layer).scale = factor;
  });
  objc.on('UIView', '-contentScaleFactor', (receiver) => objc.objects.get(receiver).contentScale ?? wordFromFloat(1));
  objc.on('UIView', '-setHidden:', (receiver, hidden) => { objc.objects.get(receiver).hidden = Boolean(hidden); });
  objc.on('UIView', '-isHidden', (receiver) => Number(Boolean(objc.objects.get(receiver).hidden)));
  for (const [name, rgba] of [['blackColor', [0, 0, 0, 1]], ['whiteColor', [1, 1, 1, 1]], ['clearColor', [0, 0, 0, 0]]]) {
    let color;
    objc.on('UIColor', '+' + name, (receiver) => color ??= objc.newObject(receiver, { rgba, immortal: true }));
  }
  objc.on('UIView', '-setBackgroundColor:', (receiver, color) => {
    const view = objc.objects.get(receiver);
    if (!Object.hasOwn(view, 'backgroundColor')) {
      const dispose = view.dispose;
      view.dispose = () => { dispose?.(); objc.release(view.backgroundColor); };
    }
    objc.retain(color);
    objc.release(view.backgroundColor);
    view.backgroundColor = color;
  });
  objc.on('UIView', '-backgroundColor', (receiver) => objc.objects.get(receiver).backgroundColor ?? 0);
  objc.on('UIActivityIndicatorView', '-initWithActivityIndicatorStyle:', (receiver, style) => {
    const side = wordFromFloat(style === 0 ? 37 : 20);
    Object.assign(objc.objects.get(receiver), { style, bounds: [0, 0, side, side], hidden: true });
    return receiver;
  });
  objc.on('UIActivityIndicatorView', '-setHidesWhenStopped:', (receiver, hidden) => {
    const state = objc.objects.get(receiver);
    state.hidesWhenStopped = Boolean(hidden);
    state.hidden = !state.animating && state.hidesWhenStopped;
  });
  objc.on('UIActivityIndicatorView', '-startAnimating', (receiver) => {
    Object.assign(objc.objects.get(receiver), { animating: true, hidden: false });
  });
  objc.on('UIActivityIndicatorView', '-stopAnimating', (receiver) => {
    const state = objc.objects.get(receiver);
    state.animating = false;
    if (state.hidesWhenStopped !== false) state.hidden = true;
  });
  objc.on('UIActivityIndicatorView', '-isAnimating', (receiver) => Number(Boolean(objc.objects.get(receiver).animating)));
  objc.on('UIButton', '-setImage:forState:', (receiver, image, state) => {
    const button = objc.objects.get(receiver);
    if (!button.images) {
      button.images = new Map();
      button.dispose = () => button.images.forEach((image) => objc.release(image));
    }
    objc.retain(image);
    objc.release(button.images.get(state));
    if (image) button.images.set(state, image);
    else button.images.delete(state);
  });
  objc.on('UIControl', '-addTarget:action:forControlEvents:', (receiver, target, action, stack) => {
    const control = objc.objects.get(receiver);
    (control.actions ??= []).push({ target, action, events: guest.readWord(stack) });
  });
  objc.on('UIView', '-layoutSubviews', () => {});
  objc.on('UIViewController', '-setView:', (receiver, handle) => {
    const controller = objc.objects.get(receiver);
    if (controller.view !== handle) {
      objc.retain(handle);
      objc.release(controller.view);
      controller.view = handle;
      controller.dispose = () => objc.release(controller.view);
    }
  });
  objc.on('UIViewController', '-loadView', (receiver) => {
    const controller = objc.objects.get(receiver);
    const keyWindow = objc.objects.get(application).keyWindow;
    const bounds = objc.objects.get(keyWindow)?.bounds ?? [0, 0, ...modeSize.map(wordFromFloat)];
    controller.view = objc.newObject(objc.hostClass('UIView'), { bounds, children: [] });
    controller.dispose = () => objc.release(controller.view);
  });
  objc.on('UIViewController', '-viewDidLoad', () => {});
  objc.on('UIViewController', '-setEdgesForExtendedLayout:', (receiver, edges) => {
    objc.objects.get(receiver).extendedEdges = edges & 15;
  });
  objc.on('UIViewController', '-edgesForExtendedLayout', (receiver) => objc.objects.get(receiver).extendedEdges ?? 15);
  objc.on('UIViewController', '-isViewLoaded', (receiver) => Number(Boolean(objc.objects.get(receiver).view)));
  objc.on('UIViewController', '-view', (receiver, _a, _b, stack) => {
    const controller = objc.objects.get(receiver);
    if (!controller.view) {
      guest.callFromHost(objc.message, [receiver, objc.cString('loadView')], stack);
      guest.callFromHost(objc.message, [receiver, objc.cString('viewDidLoad')], stack);
    }
    return controller.view ?? 0;
  });
  objc.on('UIWindow', '-makeKeyAndVisible', (window) => {
    objc.objects.get(application).keyWindow = window;
  });
  objc.on('UIWindow', '-setScreen:', (window, display) => { objc.objects.get(window).screen = display || screen; });
  objc.on('UIWindow', '-screen', (window) => objc.objects.get(window).screen ?? screen);
  objc.on('UIWindow', '-rootViewController', (window) => objc.objects.get(window).rootController ?? 0);
  objc.on('UIWindow', '-setRootViewController:', (window, controller, _unused, stack) => {
    const state = objc.objects.get(window);
    if (state.rootController === controller) return;
    const view = controller ? guest.callFromHost(objc.message, [controller, objc.cString('view')], stack) : 0;
    if (!Object.hasOwn(state, 'rootController')) {
      const dispose = state.dispose;
      state.dispose = () => { dispose?.(); objc.release(state.rootController); };
    }
    const children = (state.children ?? []).filter((child) => child !== state.rootView);
    if (view && !children.includes(view)) children.push(view);
    objc.retain(controller);
    objc.release(state.rootController);
    Object.assign(state, { rootController: controller, rootView: view, children });
  });
  objc.on('UIView', '+layerClass', () => objc.hostClass('CALayer'));
  objc.on('UIView', '-layer', (receiver, _a, _b, stack) => {
    const view = objc.objects.get(receiver);
    if (!view.layer) {
      const cls = guest.callFromHost(objc.message, [view.cls.address, objc.cString('layerClass')], stack);
      view.layer = objc.newObject(cls, { view: receiver, scale: view.contentScale });
    }
    return view.layer;
  });
  objc.on('CALayer', '-setOpaque:', (receiver, opaque) => {
    objc.objects.get(receiver).opaque = Boolean(opaque);
  });
  objc.on('CALayer', '-setContentsScale:', (receiver, scale) => { objc.objects.get(receiver).scale = scale; });
  objc.on('CALayer', '-contentsScale', (receiver) => objc.objects.get(receiver).scale ?? wordFromFloat(1));
  objc.on('CAEAGLLayer', '-setDrawableProperties:', (receiver, properties) => {
    objc.objects.get(receiver).drawableProperties = properties;
  });
  objc.on('UIApplication', '+sharedApplication', () => application);
  objc.on('UIApplication', '-keyWindow', (receiver) => objc.objects.get(receiver).keyWindow ?? 0);
  objc.on('UIApplication', '-registerForRemoteNotificationTypes:', (_receiver, types) => {
    remoteRegistrationPending = Boolean(types);
  });
  objc.on('UIApplication', '-unregisterForRemoteNotifications', () => { remoteRegistrationPending = false; });
  objc.on('UIApplication', '-enabledRemoteNotificationTypes', () => 0);
  objc.on('UIApplication', '-setApplicationIconBadgeNumber:', (receiver, number) => {
    objc.objects.get(receiver).badge = Math.max(0, number | 0);
  });
  objc.on('UIApplication', '-applicationIconBadgeNumber', (receiver) => objc.objects.get(receiver).badge ?? 0);
  function initializeUrl(receiver, value) {
    try {
      if (value) {
        objc.objects.get(receiver).href = new URL(objc.readString(value)).href;
        return receiver;
      }
    } catch {
      // NSURL can fail initialization for malformed input.
    }
    objc.release(receiver);
    return 0;
  }
  objc.on('NSURL', '-initWithString:', initializeUrl);
  objc.on('NSURL', '+URLWithString:', (receiver, value) => initializeUrl(objc.newObject(receiver), value));
  objc.on('NSURL', '-path', (receiver) => {
    const { path, href } = objc.objects.get(receiver);
    if (path !== undefined) return objc.stringObject(path);
    if (!href) return 0;
    const pathname = new URL(href).pathname;
    try { return objc.stringObject(decodeURIComponent(pathname)); } catch { return objc.stringObject(pathname); }
  });
  objc.on('NSURL', '-absoluteString', (receiver) => {
    const { path, href, directory } = objc.objects.get(receiver);
    if (href) return objc.stringObject(href);
    if (!path) return 0;
    const suffix = directory && !path.endsWith('/') ? '/' : '';
    return objc.stringObject('file://' + encodeURI(path) + suffix);
  });
  objc.on('NSURL', '-isFileURL', (receiver) => {
    const { path, href } = objc.objects.get(receiver);
    return Number(path !== undefined || href?.startsWith('file:') === true);
  });
  objc.on('UIApplication', '-openURL:', (_receiver, url) => {
    const href = objc.objects.get(url)?.href;
    return Number(Boolean(href && /^https?:\/\//i.test(href) && presentLink?.(href)));
  });
  objc.on('UIApplication', '-setStatusBarHidden:', (receiver, hidden) => {
    objc.objects.get(receiver).statusBarHidden = Boolean(hidden);
  });
  objc.on('UIApplication', '-setStatusBarHidden:withAnimation:', (receiver, hidden) => {
    objc.objects.get(receiver).statusBarHidden = Boolean(hidden);
  });
  objc.on('UIApplication', '-setStatusBarOrientation:animated:', (receiver, orientation) => {
    objc.objects.get(receiver).orientation = orientation;
  });
  objc.on('UIApplication', '-setIdleTimerDisabled:', (receiver, disabled) => {
    const state = objc.objects.get(receiver);
    const value = Boolean(disabled);
    if (Boolean(state.idleTimerDisabled) === value) return;
    state.idleTimerDisabled = value;
    setIdleTimerDisabled?.(value);
  });
  objc.on('UIApplication', '-isIdleTimerDisabled', (receiver) =>
    Number(Boolean(objc.objects.get(receiver).idleTimerDisabled)));
  objc.on('UIApplication', '-setDelegate:', (receiver, delegate) => {
    objc.objects.get(receiver).delegate = delegate;
  });
  objc.on('UIApplication', '-delegate', (receiver) => objc.objects.get(receiver).delegate ?? 0);

  async function initialize(ref) {
    const record = archive[ref.index];
    const handle = object(ref);
    if (!handle) return { stop: 'return' };
    const { cls } = objc.objects.get(handle);
    if (record.className === 'UIProxyObject' || !cls) return { stop: 'return' };
    const withCoder = (record.className === 'UIClassSwapper' &&
      valueText(field(record, 'UIOriginalClassName')) !== 'UICustomObject') || record.className === 'UIWindow';
    if (withCoder) {
      const coder = objc.newObject(objc.hostClass('NSCoder'), { record });
      try {
        return await objc.invoke(handle, 'initWithCoder:', coder);
      } finally {
        objc.release(coder);
      }
    }
    return objc.invoke(handle, 'init');
  }

  async function loadNib() {
    const root = archive[0];
    const sequence = arrayItems(field(root, 'UINibObjectsKey'));
    for (const ref of sequence) {
      const record = archive[ref.index];
      if (handles.has(ref.index)) continue;
      if (record.className !== 'UIClassSwapper') {
        object(ref);
        continue;
      }
      const className = valueText(field(record, 'UIClassName'));
      const cls = objc.classNames.get(className);
      if (!cls) throw new MissingGuestService('UIKit NIB class ' + className);
      const allocated = await objc.invoke(cls, 'alloc');
      if (allocated.stop !== 'return') return { ...allocated, initialized, className, phase: 'nib-allocation' };
      const instance = objc.objects.get(allocated.value);
      if (!instance) throw new MissingGuestService('UIKit archived instance allocation');
      instance.record = record;
      handles.set(ref.index, allocated.value);
    }
    for (const ref of sequence) {
      const result = await initialize(ref);
      if (result.stop !== 'return') {
        return { ...result, phase: 'nib-initialization', initialized,
          className: objc.objects.get(object(ref))?.cls.name };
      }
      initialized++;
    }
    for (const ref of arrayItems(field(root, 'UINibConnectionsKey'))) {
      const record = archive[ref.index];
      if (record.className !== 'UIRuntimeOutletConnection') {
        return { stop: 'missing-service', service: 'UIKit connection ' + record.className, initialized, phase: 'outlets' };
      }
      const source = object(field(record, 'UISource'));
      const destination = object(field(record, 'UIDestination'));
      const label = valueText(field(record, 'UILabel'));
      const result = await objc.invoke(source, 'set' + label[0].toUpperCase() + label.slice(1) + ':', destination);
      if (result.stop !== 'return') return { ...result, initialized, phase: 'outlets' };
    }
    for (const ref of sequence) {
      if (archive[ref.index].className === 'UIProxyObject') continue;
      const result = await objc.invoke(object(ref), 'awakeFromNib');
      if (result.stop !== 'return') return { ...result, initialized, phase: 'awake-from-nib' };
    }
  }

  async function dispatchLifecycle(callbacks) {
    const delegate = objc.objects.get(application).delegate;
    const cls = objc.objects.get(delegate)?.cls;
    for (const selector of callbacks) {
      if (objc.find(cls, selector)) {
        const result = await objc.invoke(delegate, selector, application);
        if (result.stop !== 'return') return result;
      }
      const name = selector.slice('application'.length, -1);
      const notification = await notify?.('UIApplication' + name + 'Notification', application);
      if (notification) return notification;
    }
  }

  async function launch({ principal, delegate: delegateName } = {}, active = true) {
    async function construct(name) {
      const cls = objc.classNames.get(name);
      if (!cls) throw new MissingGuestService('UIKit application class ' + name);
      const allocated = await objc.invoke(cls, 'alloc');
      if (allocated.stop !== 'return') return allocated;
      return objc.invoke(allocated.value, 'init');
    }
    if (principal && principal !== 'UIApplication') {
      const initializedApp = await construct(principal);
      if (initializedApp.stop !== 'return') return { ...initializedApp, phase: 'uikit' };
      objc.release(application);
      application = initializedApp.value;
      const state = objc.objects.get(application);
      if (!state) throw new MissingGuestService('UIKit application allocation');
      state.orientation = startup.orientation;
    }
    if (delegateName) {
      const initializedDelegate = await construct(delegateName);
      if (initializedDelegate.stop !== 'return') return { ...initializedDelegate, phase: 'delegate' };
      objc.objects.get(application).delegate = initializedDelegate.value;
    }
    if (archive) {
      const failure = await loadNib();
      if (failure) return failure;
    }
    const delegate = objc.objects.get(application).delegate;
    if (!delegate) throw new MissingGuestService('UIKit launch delegate');
    const cls = objc.objects.get(delegate).cls;
    const modern = 'application:didFinishLaunchingWithOptions:';
    const legacy = 'applicationDidFinishLaunching:';
    if (!objc.find(cls, modern) && !objc.find(cls, legacy)) {
      return { stop: 'missing-service', service: 'UIKit application run loop', initialized, phase: 'run-loop' };
    }
    const result = await (objc.find(cls, modern) ? objc.invoke(delegate, modern, application, 0)
      : objc.invoke(delegate, legacy, application));
    if (result.stop === 'return') {
      presentedScreen = true;
      const keyWindow = objc.objects.get(application).keyWindow;
      const pending = keyWindow ? [keyWindow] : [];
      const visited = new Set();
      while (pending.length) {
        const view = pending.pop();
        if (visited.has(view)) continue;
        visited.add(view);
        const laidOut = await objc.invoke(view, 'layoutSubviews');
        if (laidOut.stop !== 'return') return { ...laidOut, initialized, phase: 'layout' };
        const children = objc.objects.get(view)?.children ?? [];
        pending.push(...children.filter(Boolean));
      }
      if (active) {
        const lifecycle = await dispatchLifecycle(['applicationDidBecomeActive:']);
        if (lifecycle) return { ...lifecycle, initialized, phase: 'delegate' };
      }
    }
    return { ...result, initialized, phase: 'delegate' };
  }
  return {
    launch,
    close: imageViews.close,
    drawImageViews: () => imageViews.draw(objc.objects.get(application).keyWindow),
    async startFromSplash() {
      if (splashStarted) return;
      const action = imageViews.actionPoint('StartButtonView');
      if (!action) return;
      splashStarted = true;
      const root = objc.objects.get(application).keyWindow;
      // Use the original UIKit button's touch handlers so it can run its own startup command.
      const event = { id: -1, x: action.x, y: action.y };
      const pressed = await touches.deliver(root, { ...event, phase: 'down' }, action.target);
      if (pressed && pressed.stop !== 'return') return pressed;
      const released = await touches.deliver(root, { ...event, phase: 'up' }, action.target);
      if (released && released.stop !== 'return') return released;
    },
    async drainRemoteRegistration() {
      if (!remoteRegistrationPending) return;
      remoteRegistrationPending = false;
      const delegate = objc.objects.get(application).delegate;
      const selector = 'application:didFailToRegisterForRemoteNotificationsWithError:';
      if (!objc.find(objc.objects.get(delegate)?.cls, selector)) return;
      const error = objc.newObject(objc.hostClass('NSError'), { domain: 'NSCocoaErrorDomain', code: 3000 });
      try {
        const result = await objc.invoke(delegate, selector, application, error);
        if (result.stop !== 'return') return result;
      } finally {
        objc.release(error);
      }
    },
    touch: (event) => touches.deliver(objc.objects.get(application).keyWindow, event, imageViews.hit(event.x, event.y)),
    visibility: (hidden) => dispatchLifecycle(hidden ? ['applicationWillResignActive:', 'applicationDidEnterBackground:']
      : ['applicationWillEnterForeground:', 'applicationDidBecomeActive:']),
  };
}
