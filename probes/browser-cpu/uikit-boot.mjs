import { MissingGuestService } from './guest.mjs';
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

export function createUIKit(guest, objc, startup) {
  const { archive } = startup;
  const handles = new Map();
  const application = objc.newObject(objc.hostClass('UIApplication'), { orientation: startup.orientation });
  let initialized = 0;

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
    } else {
      const custom = name === 'UIClassSwapper';
      if (custom) name = valueText(field(record, 'UIClassName'));
      const cls = objc.classNames.get(name);
      if (!cls && custom) throw new MissingGuestService('UIKit NIB class ' + name);
      handle = objc.newObject(cls ?? objc.hostClass(name), { record });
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

  function initialize(ref) {
    const record = archive[ref.index];
    const handle = object(ref);
    if (!handle) return { stop: 'return' };
    const { cls } = objc.objects.get(handle);
    if (record.className === 'UIProxyObject' || !cls) return { stop: 'return' };
    const withCoder = (record.className === 'UIClassSwapper' &&
      valueText(field(record, 'UIOriginalClassName')) !== 'UICustomObject') || record.className === 'UIWindow';
    if (withCoder) {
      const coder = objc.newObject(objc.hostClass('NSCoder'), { record });
      const result = objc.invoke(handle, 'initWithCoder:', coder);
      objc.release(coder);
      return result;
    }
    return objc.invoke(handle, 'init');
  }

  function launch() {
    const root = archive[0];
    const sequence = arrayItems(field(root, 'UINibObjectsKey'));
    for (const ref of sequence) object(ref);
    for (const ref of sequence) {
      const result = initialize(ref);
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
      const result = objc.invoke(source, 'set' + label[0].toUpperCase() + label.slice(1) + ':', destination);
      if (result.stop !== 'return') return { ...result, initialized, phase: 'outlets' };
    }
    for (const ref of sequence) {
      if (archive[ref.index].className === 'UIProxyObject') continue;
      const result = objc.invoke(object(ref), 'awakeFromNib');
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
    const result = objc.find(cls, modern) ? objc.invoke(delegate, modern, application, 0)
      : objc.invoke(delegate, legacy, application);
    return { ...result, initialized, phase: 'delegate' };
  }
  return launch;
}
