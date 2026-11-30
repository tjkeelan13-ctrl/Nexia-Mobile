import { dispatchGuest, doubleResult, MissingGuestService } from './guest.mjs';

const HEAP = 0x71000000;
const HEAP_SIZE = 512 * 1024;
const encode = new TextEncoder();
const utf8 = new TextDecoder('utf-8', { fatal: true });

const parents = new Map([
  ['NSObject', null], ['NSAutoreleasePool', 'NSObject'], ['UIApplication', 'NSObject'],
  ['UIView', 'NSObject'], ['UIWindow', 'UIView'], ['NSCoder', 'NSObject'],
  ['NSArray', 'NSObject'], ['NSMutableArray', 'NSArray'], ['NSString', 'NSObject'],
  ['UIColor', 'NSObject'], ['CALayer', 'NSObject'], ['CAEAGLLayer', 'CALayer'],
  ['NSDate', 'NSObject'], ['NSNumber', 'NSObject'], ['NSDictionary', 'NSObject'], ['EAGLContext', 'NSObject'],
]);

export function createObjc(guest, image) {
  guest.map(HEAP, HEAP_SIZE, true);
  let next = HEAP;
  const objects = new Map();
  const classes = new Map();
  const classNames = new Map();
  const selectors = new Map();
  const stringObjects = new Map();
  const handlers = new Map();
  const structures = new Map();

  function allocate(bytes) {
    const address = next;
    next += Math.max(8, Math.ceil(bytes / 8) * 8);
    if (next > HEAP + HEAP_SIZE) throw new MissingGuestService('Objective-C object heap');
    return address;
  }

  function cString(text) {
    if (!selectors.has(text)) {
      const data = encode.encode(text);
      const address = allocate(data.length + 1);
      guest.bytes(address, data.length).set(data);
      selectors.set(text, address);
    }
    return selectors.get(text);
  }

  function hostClass(name) {
    if (!classNames.has(name)) {
      const address = allocate(20);
      classes.set(address, { address, name, size: 8, host: true });
      classNames.set(name, address);
    }
    return classNames.get(name);
  }

  function classAt(address) {
    if (!address) return undefined;
    if (classes.has(address)) return classes.get(address);
    const data = (guest.readWord(address + 16) & ~3) >>> 0;
    if (!data) throw new MissingGuestService('Objective-C class metadata');
    const name = guest.string(guest.readWord(data + 16));
    const size = guest.readWord(data + 8);
    if (size > 65536) throw new Error('Invalid Objective-C instance size');
    const cls = { address, name, size, data, host: false };
    classes.set(address, cls);
    return cls;
  }

  function loadClasses() {
    if (!image.classList) return;
    const { address, count } = image.classList;
    for (let i = 0; i < count; i++) {
      const cls = classAt(guest.readWord(address + 4 * i));
      classNames.set(cls.name, cls.address);
    }
  }

  function superclass(cls) {
    if (!cls) return undefined;
    const address = cls.host
      ? (parents.get(cls.name) ? hostClass(parents.get(cls.name)) : 0)
      : guest.readWord(cls.address + 4);
    return classAt(address);
  }

  function method(cls, name) {
    if (cls.host) return 0;
    const methods = guest.readWord(cls.data + 20);
    if (!methods) return 0;
    const stride = guest.readWord(methods) & 0xffff;
    const count = guest.readWord(methods + 4);
    if (stride !== 12 || count > 4096) throw new MissingGuestService('Objective-C method table format');
    for (let i = 0; i < count; i++) {
      const offset = methods + 8 + i * stride;
      if (guest.string(guest.readWord(offset)) === name) return guest.readWord(offset + 8);
    }
    return 0;
  }

  function find(cls, name, isClass = false) {
    if (isClass && cls && !cls.host) cls = classAt(guest.readWord(cls.address));
    const visited = new Set();
    while (cls) {
      if (visited.has(cls.address) || visited.size >= 64) throw new Error('Invalid Objective-C superclass chain');
      visited.add(cls.address);
      const address = method(cls, name);
      if (address) return { address };
      const fn = handlers.get(cls.name + (isClass ? '+' : '-') + name);
      if (fn) return { fn };
      cls = superclass(cls);
    }
  }

  function newObject(clsAddress, data = {}) {
    const cls = classAt(clsAddress);
    const handle = allocate(Math.max(cls.size, 4));
    guest.writeWord(handle, clsAddress);
    objects.set(handle, { cls, references: 1, ...data });
    return handle;
  }

  function stringObject(text) {
    if (!stringObjects.has(text)) stringObjects.set(text, newObject(hostClass('NSString'), { text }));
    return stringObjects.get(text);
  }

  function readString(handle) {
    if (objects.get(handle)?.text !== undefined) return objects.get(handle).text;
    const length = guest.readWord(handle + 12);
    if (length > 16384) throw new MissingGuestService('NSString representation');
    return utf8.decode(guest.bytes(guest.readWord(handle + 8), length));
  }

  function retain(receiver) {
    const object = objects.get(receiver);
    if (object) object.references++;
    return receiver;
  }

  function release(receiver) {
    const object = objects.get(receiver);
    if (object && --object.references === 0) objects.delete(receiver);
    return 0;
  }

  function send(args, stack, superMode) {
    let [receiver, selector, a, b] = args;
    let start;
    if (superMode) {
      const current = classAt(guest.readWord(receiver + 4));
      start = superMode === 2 ? superclass(current) : current;
      receiver = guest.readWord(receiver);
    }
    if (!receiver) return 0;
    const method = guest.string(selector);
    const isClass = classes.has(receiver);
    const cls = start ?? (isClass ? classAt(receiver) : (objects.get(receiver)?.cls ?? classAt(guest.readWord(receiver))));
    const implementation = find(cls, method, isClass);
    if (implementation?.address) return dispatchGuest(implementation.address, [receiver, selector, a, b]);
    if (implementation?.fn) return implementation.fn(receiver, a, b, stack);
    throw new MissingGuestService('Objective-C ' + (cls?.name ?? 'receiver') + '.' + method);
  }

  function sendStructure([result, receiver, selector, argument], stack) {
    if (!receiver) return;
    const name = guest.string(selector);
    const object = objects.get(receiver);
    const cls = object?.cls ?? classAt(guest.readWord(receiver));
    const implementation = find(cls, name);
    if (implementation?.address) return dispatchGuest(implementation.address, [result, receiver, selector, argument]);
    let candidate = cls;
    for (let depth = 0; candidate && depth < 64; depth++) {
      const fn = structures.get(candidate.name + '-' + name);
      if (fn) {
        fn(receiver, argument, stack).forEach((word, i) => guest.writeWord(result + i * 4, word));
        return;
      }
      candidate = superclass(candidate);
    }
    throw new MissingGuestService('Objective-C structure ' + cls?.name + '.' + name);
  }

  const message = guest.hostFunction('_objc_msgSend', send);
  function invoke(receiver, selector, ...args) {
    return guest.call(message, [receiver, cString(selector), ...args]);
  }

  function on(name, method, fn) {
    handlers.set(name + method, fn);
  }

  on('NSObject', '+alloc', (receiver) => newObject(receiver));
  on('NSObject', '+new', (receiver, _a, _b, stack) => {
    const object = guest.callFromHost(message, [receiver, cString('alloc')], stack);
    return guest.callFromHost(message, [object, cString('init')], stack);
  });
  on('NSObject', '+class', (receiver) => receiver);
  on('NSObject', '-init', (receiver) => receiver);
  on('NSObject', '-class', (receiver) => guest.readWord(receiver));
  on('NSObject', '-retain', retain);
  on('NSObject', '-release', release);
  on('NSObject', '-autorelease', (receiver) => receiver);
  on('NSObject', '-awakeFromNib', () => 0);
  on('NSAutoreleasePool', '-drain', release);
  on('NSDate', '+date', (receiver) => newObject(receiver, { unixSeconds: Date.now() / 1000 }));
  on('NSDate', '-timeIntervalSince1970', (receiver) => doubleResult(objects.get(receiver).unixSeconds));
  on('NSDate', '-timeIntervalSinceReferenceDate', (receiver) =>
    doubleResult(objects.get(receiver).unixSeconds - 978307200));
  on('NSNumber', '+numberWithBool:', (receiver, value) => newObject(receiver, { number: Number(Boolean(value)) }));
  on('NSNumber', '-boolValue', (receiver) => Number(Boolean(objects.get(receiver).number)));
  on('NSDictionary', '+dictionaryWithObjectsAndKeys:', (receiver, firstValue, firstKey, stack) => {
    const values = new Map();
    let value = firstValue;
    let key = firstKey;
    let offset = 0;
    while (value) {
      if (!key || offset >= 128 * 8) throw new MissingGuestService('NSDictionary variadic arguments');
      values.set(readString(key), value);
      value = guest.readWord(stack + offset);
      offset += 4;
      if (value) {
        key = guest.readWord(stack + offset);
        offset += 4;
      }
    }
    return newObject(receiver, { values });
  });
  on('NSDictionary', '-objectForKey:', (receiver, key) => objects.get(receiver).values.get(readString(key)) ?? 0);

  return {
    allocate, loadClasses, classAt, hostClass, classNames, newObject, objects, cString, stringObject, readString,
    on, find, invoke, retain, release, message,
    onStructure(name, selector, fn) { structures.set(name + '-' + selector, fn); },
    resolve(name) {
      if (name.startsWith('_OBJC_CLASS_$_') || name.startsWith('_OBJC_METACLASS_$_')) {
        return hostClass(name.slice(name.indexOf('$_') + 2));
      }
      if (name === '___CFConstantStringClassReference') return hostClass('NSString');
      if (name === '_objc_msgSend') return message;
      if (name === '_objc_msgSend_stret') return guest.hostFunction(name, sendStructure);
      if (name === '_objc_msgSendSuper2' || name === '_objc_msgSendSuper') {
        return guest.hostFunction(name, (args, stack) => send(args, stack, name.endsWith('2') ? 2 : 1));
      }
      if (name === '_objc_retain') return guest.hostFunction(name, ([receiver]) => retain(receiver));
      if (name === '_objc_release') return guest.hostFunction(name, ([receiver]) => release(receiver));
      if (name === '_NSLog') return guest.hostFunction(name, () => 0);
      return undefined;
    },
  };
}
