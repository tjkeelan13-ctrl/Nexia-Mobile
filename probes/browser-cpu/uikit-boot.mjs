import { doubleResult, MissingGuestService } from './guest.mjs';
import { bindIosTouches } from './ios-touches.mjs';
import { parseNib } from './nib.mjs';
import { parseBundlePlist } from './plist.mjs';

const utf8 = new TextDecoder('utf-8', { fatal: true });

export async function readUIKitStartup(bundle) {
  const info = parseBundlePlist(await bundle.read('Info.plist'));
  const name = info.NSMainNibFile;
  if (name === undefined) return undefined;
  if (typeof name !== 'string' || !name || name.includes('/')) throw new Error('Invalid main UIKit NIB name');
  return { archive: parseNib(await bundle.read(name + '.nib')), orientation: info.UIInterfaceOrientation };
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

export function createUIKit(guest, objc, startup, presentLink) {
  const { archive } = startup;
  const handles = new Map();
  const application = objc.newObject(objc.hostClass('UIApplication'), { orientation: startup.orientation });
  let initialized = 0;
  const touches = bindIosTouches(guest, objc);
  const device = objc.newObject(objc.hostClass('UIDevice'));
  objc.on('UIDevice', '+currentDevice', () => device);
  objc.on('UIDevice', '-name', () => objc.stringObject('iPhone'));
  objc.on('UIDevice', '-model', () => objc.stringObject('iPhone'));
  objc.on('UIDevice', '-localizedModel', () => objc.stringObject('iPhone'));
  objc.on('UIDevice', '-userInterfaceIdiom', () => 0);
  objc.on('UIDevice', '-systemName', () => objc.stringObject('iOS'));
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
  objc.on('UIView', '-initWithFrame:', (receiver, x, y, stack) => {
    const view = objc.objects.get(receiver);
    const width = guest.readWord(stack);
    const height = guest.readWord(stack + 4);
    view.frame = [x, y, width, height];
    view.bounds = [0, 0, width, height];
    return receiver;
  });
  objc.onStructure('UIView', 'bounds', (receiver) => objc.objects.get(receiver).bounds ?? [0, 0, 0, 0]);
  objc.onStructure('UIView', 'frame', (receiver) => objc.objects.get(receiver).frame ??
    objc.objects.get(receiver).bounds ?? [0, 0, 0, 0]);
  objc.on('UIView', '-addSubview:', (receiver, child) => {
    const view = objc.objects.get(receiver);
    (view.children ??= []).push(child);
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
  objc.on('UIView', '-layoutSubviews', () => {});
  objc.on('UIWindow', '-makeKeyAndVisible', (window) => {
    objc.objects.get(application).keyWindow = window;
  });
  objc.on('UIView', '+layerClass', () => objc.hostClass('CALayer'));
  objc.on('UIView', '-layer', (receiver, _a, _b, stack) => {
    const view = objc.objects.get(receiver);
    if (!view.layer) {
      const cls = guest.callFromHost(objc.message, [view.cls.address, objc.cString('layerClass')], stack);
      view.layer = objc.newObject(cls, { view: receiver });
    }
    return view.layer;
  });
  objc.on('CALayer', '-setOpaque:', (receiver, opaque) => {
    objc.objects.get(receiver).opaque = Boolean(opaque);
  });
  objc.on('CAEAGLLayer', '-setDrawableProperties:', (receiver, properties) => {
    objc.objects.get(receiver).drawableProperties = properties;
  });
  objc.on('UIApplication', '+sharedApplication', () => application);
  objc.on('NSURL', '+URLWithString:', (receiver, value) => {
    if (!value) return 0;
    try {
      const href = new URL(objc.readString(value)).href;
      return objc.newObject(receiver, { href });
    } catch {
      return 0;
    }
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

  async function launch() {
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
    }
    return { ...result, initialized, phase: 'delegate' };
  }
  return {
    launch,
    touch: (event) => touches.deliver(objc.objects.get(application).keyWindow, event),
    async visibility(hidden) {
      const delegate = objc.objects.get(application).delegate;
      const cls = objc.objects.get(delegate)?.cls;
      const callbacks = hidden ? ['applicationWillResignActive:', 'applicationDidEnterBackground:']
        : ['applicationWillEnterForeground:', 'applicationDidBecomeActive:'];
      for (const selector of callbacks) {
        if (!objc.find(cls, selector)) continue;
        const result = await objc.invoke(delegate, selector, application);
        if (result.stop !== 'return') return result;
      }
    },
  };
}
