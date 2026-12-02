import { dispatchGuest, doubleResult, int64Result, MissingGuestService } from './guest.mjs';

const HEAP = 0x71000000;
const HEAP_SIZE = 512 * 1024;
const encode = new TextEncoder();
const utf8 = new TextDecoder('utf-8', { fatal: true });

const parents = new Map([
  ['NSObject', null], ['NSAutoreleasePool', 'NSObject'], ['UIApplication', 'NSObject'],
  ['UIView', 'NSObject'], ['UIWindow', 'UIView'], ['UIViewController', 'NSObject'], ['NSCoder', 'NSObject'],
  ['UIControl', 'UIView'], ['UIButton', 'UIControl'], ['UIImageView', 'UIView'], ['UILabel', 'UIView'],
  ['UIActivityIndicatorView', 'UIView'],
  ['UIScreen', 'NSObject'], ['UIScreenMode', 'NSObject'],
  ['UIPasteboard', 'NSObject'],
  ['NSArray', 'NSObject'], ['NSMutableArray', 'NSArray'], ['NSEnumerator', 'NSObject'],
  ['NSString', 'NSObject'], ['NSMutableString', 'NSString'],
  ['UIColor', 'NSObject'], ['CALayer', 'NSObject'], ['CAEAGLLayer', 'CALayer'],
  ['NSDate', 'NSObject'], ['NSDateFormatter', 'NSObject'], ['NSLocale', 'NSObject'], ['NSTimeZone', 'NSObject'],
  ['NSNumber', 'NSObject'], ['NSData', 'NSObject'], ['NSMutableData', 'NSData'], ['NSDictionary', 'NSObject'], ['EAGLContext', 'NSObject'],
  ['NSMutableDictionary', 'NSDictionary'], ['NSTimer', 'NSObject'], ['NSThread', 'NSObject'],
  ['NSRunLoop', 'NSObject'],
  ['NSBundle', 'NSObject'], ['NSFileManager', 'NSObject'], ['NSUserDefaults', 'NSObject'],
  ['NSURL', 'NSObject'], ['UIImage', 'NSObject'], ['UIFont', 'NSObject'],
  ['NSURLRequest', 'NSObject'], ['NSMutableURLRequest', 'NSURLRequest'], ['NSURLConnection', 'NSObject'],
  ['NSNotificationCenter', 'NSObject'], ['NSNotification', 'NSObject'],
  ['NSLock', 'NSObject'], ['NSRecursiveLock', 'NSLock'],
  ['AVAudioPlayer', 'NSObject'], ['AVAudioSession', 'NSObject'], ['MPMoviePlayerController', 'NSObject'],
  ['NSSet', 'NSObject'], ['UIEvent', 'NSObject'], ['UITouch', 'NSObject'],
  ['NSMutableSet', 'NSSet'],
  ['UIAccelerometer', 'NSObject'], ['UIDevice', 'NSObject'], ['UIAlertView', 'NSObject'],
  ['CMMotionManager', 'NSObject'],
  ['NSError', 'NSObject'], ['GKLocalPlayer', 'NSObject'], ['GKScore', 'NSObject'], ['CTTelephonyNetworkInfo', 'NSObject'],
  ['GKAchievement', 'NSObject'], ['GKAchievementDescription', 'NSObject'],
  ['SKPaymentQueue', 'NSObject'], ['SKRequest', 'NSObject'],
  ['SKProductsRequest', 'SKRequest'],
]);

export function createObjc(guest, image, { referenceDateOffset = () => 0, nativeAutoreleasePools = true } = {}) {
  guest.map(HEAP, HEAP_SIZE, true);
  let next = HEAP;
  const objects = new Map();
  const reusable = new Map();
  const autoreleased = new Map();
  const autoreleasePools = new Map();
  const classes = new Map();
  const classNames = new Map();
  const selectors = new Map();
  const selectorNames = new Map();
  const stringObjects = new Map();
  const handlers = new Map();
  const structures = new Map();
  const dispatchCache = new Map();
  const initializedClasses = new Set();
  const categoryMethods = new Map();
  const hostImplementations = new Map();
  const hostImplementationOwners = new Map();
  const booleanConstants = new Map();
  const hostMethodRecords = new Map();
  const locks = new Map();

  function allocate(bytes) {
    const address = next;
    const length = Math.max(8, Math.ceil(bytes / 8) * 8);
    if (next + length > HEAP + HEAP_SIZE) {
      throw new MissingGuestService('Objective-C object heap', { allocationBytes: length });
    }
    next += length;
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

  function selectorName(address) {
    let name = selectorNames.get(address);
    if (name === undefined) {
      name = guest.string(address);
      selectorNames.set(address, name);
    }
    return name;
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
    const { classList, categoryList } = image;
    const instanceClasses = [];
    for (let i = 0; i < (classList?.count ?? 0); i++) {
      const cls = classAt(guest.readWord(classList.address + 4 * i));
      classNames.set(cls.name, cls.address);
      instanceClasses.push(cls);
    }
    instanceClasses.forEach((cls) => reconcileLayout(cls, new Set()));
    for (let i = 0; i < (categoryList?.count ?? 0); i++) {
      const category = guest.readWord(categoryList.address + 4 * i);
      const cls = classAt(guest.readWord(category + 4));
      if (!cls) continue;
      const metaclass = cls.host ? cls.address : guest.readWord(cls.address);
      for (const [key, offset] of [[cls.address + '-', 8], [metaclass + '+', 12]]) {
        const list = guest.readWord(category + offset);
        if (!list) continue;
        if (!categoryMethods.has(key)) categoryMethods.set(key, []);
        categoryMethods.get(key).unshift(list);
      }
    }
    dispatchCache.clear();
  }

  function lookupClass(name) {
    return classNames.get(name) ?? (parents.has(name) ? hostClass(name) : 0);
  }

  function superclass(cls) {
    if (!cls) return undefined;
    const address = cls.host
      ? (parents.get(cls.name) ? hostClass(parents.get(cls.name)) : 0)
      : guest.readWord(cls.address + 4);
    return classAt(address);
  }

  function reconcileLayout(cls, visiting) {
    if (!cls || cls.host || cls.layoutReady) return;
    if (visiting.has(cls.address) || visiting.size >= 64) {
      throw new MissingGuestService('Objective-C superclass layout');
    }
    visiting.add(cls.address);
    const parent = superclass(cls);
    reconcileLayout(parent, visiting);
    visiting.delete(cls.address);
    cls.layoutReady = true;
    // Framework instances use bridge-owned storage. The executable's own superclasses
    // determine the layout of their subclasses' native instance variables.
    const start = guest.readWord(cls.data + 4);
    if (!parent || parent.host || parent.size <= start) return;
    const list = guest.readWord(cls.data + 28);
    const offsets = [];
    let alignment = 1;
    if (list) {
      const stride = guest.readWord(list) & 0xffff;
      const count = guest.readWord(list + 4);
      if (stride !== 20 || count > 4096) throw new MissingGuestService('Objective-C ivar layout');
      for (let index = 0; index < count; index++) {
        const entry = list + 8 + index * stride;
        const offset = guest.readWord(entry);
        const power = guest.readWord(entry + 12);
        if (power !== 0xffffffff && power > 16) throw new MissingGuestService('Objective-C ivar alignment');
        alignment = Math.max(alignment, power === 0xffffffff ? 4 : 2 ** power);
        if (offset) offsets.push(offset);
      }
    }
    const displacement = Math.ceil((parent.size - start) / alignment) * alignment;
    if (cls.size + displacement > 65536) throw new MissingGuestService('Objective-C instance size');
    // ARM field accesses load these offset variables directly.
    offsets.forEach((offset) => guest.writeWord(offset, guest.readWord(offset) + displacement));
    cls.size += displacement;
  }

  function listRecord(list, name, stride, nameOffset) {
    if (!list) return 0;
    const entrySize = guest.readWord(list) & 0xffff;
    const count = guest.readWord(list + 4);
    if (entrySize !== stride || count > 4096) throw new MissingGuestService('Objective-C metadata table format');
    for (let i = 0; i < count; i++) {
      const entry = list + 8 + i * stride;
      if (guest.string(guest.readWord(entry + nameOffset)) === name) return entry;
    }
    return 0;
  }

  function methodRecord(cls, name, isClass) {
    for (const list of categoryMethods.get(cls.address + (isClass ? '+' : '-')) ?? []) {
      const entry = listRecord(list, name, 12, 0);
      if (entry) return entry;
    }
    return cls.host ? 0 : listRecord(guest.readWord(cls.data + 20), name, 12, 0);
  }

  function inheritedRecord(cls, name, offset, stride) {
    for (let depth = 0; cls && depth < 64; depth++, cls = superclass(cls)) {
      const entry = offset === 20 ? methodRecord(cls, name, false)
        : cls.host ? 0 : listRecord(guest.readWord(cls.data + offset), name, stride, 4);
      if (entry) return entry;
    }
    return 0;
  }

  function find(cls, name, isClass = false) {
    if (!cls) return;
    const cacheKey = cls.address + (isClass ? '+' : '-') + name;
    const cached = dispatchCache.get(cacheKey);
    if (cached) return cached;
    if (isClass && cls && !cls.host) cls = classAt(guest.readWord(cls.address));
    const visited = new Set();
    while (cls) {
      if (visited.has(cls.address) || visited.size >= 64) throw new Error('Invalid Objective-C superclass chain');
      visited.add(cls.address);
      const entry = methodRecord(cls, name, isClass);
      const address = entry ? guest.readWord(entry + 8) : 0;
      const fn = handlers.get(cls.name + (isClass ? '+' : '-') + name);
      if (address || fn) {
        const result = address ? { address } : { fn, owner: cls.name, name };
        dispatchCache.set(cacheKey, result);
        return result;
      }
      cls = superclass(cls);
    }
  }

  function newObject(clsAddress, data = {}) {
    const cls = classAt(clsAddress);
    const bytes = Math.max(8, Math.ceil(cls.size / 8) * 8);
    const handle = reusable.get(bytes)?.pop() ?? allocate(bytes);
    guest.bytes(handle, bytes).fill(0);
    guest.writeWord(handle, clsAddress);
    objects.set(handle, { cls, bytes, references: 1, ...data });
    return handle;
  }

  function stringObject(text) {
    if (!stringObjects.has(text)) stringObjects.set(text, newObject(hostClass('NSString'), { text, immortal: true }));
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
    if (object && !object.immortal) object.references++;
    return receiver;
  }

  function dispose(receiver) {
    const object = objects.get(receiver);
    if (!object || object.immortal) return;
    objects.delete(receiver);
    object.dispose?.();
    if (!reusable.has(object.bytes)) reusable.set(object.bytes, []);
    reusable.get(object.bytes).push(receiver);
  }

  function release(receiver, dispatch = false) {
    const object = objects.get(receiver);
    if (object && !object.immortal && --object.references === 0) {
      const implementation = dispatch ? find(object.cls, 'dealloc') : undefined;
      if (implementation?.address) return dispatchGuest(implementation.address, [receiver, cString('dealloc')]);
      dispose(receiver);
    }
    return 0;
  }

  function autorelease(receiver) {
    const object = objects.get(receiver);
    if (object && !object.immortal) {
      const thread = nativeAutoreleasePools ? guest.currentThread : 0;
      const pool = autoreleasePools.get(thread)?.at(-1);
      if (!pool && !autoreleased.has(thread)) autoreleased.set(thread, []);
      (pool?.pending ?? autoreleased.get(thread)).push([receiver, object]);
    }
    return receiver;
  }

  function releasePending(pending) {
    for (const [receiver, object] of pending) {
      if (objects.get(receiver) === object) release(receiver);
    }
  }
  function drainAutoreleased(thread = 0) {
    const pending = autoreleased.get(thread);
    if (!pending) return;
    autoreleased.delete(thread);
    releasePending(pending);
  }
  if (nativeAutoreleasePools) guest.onThreadExit((thread) => {
    const pools = autoreleasePools.get(thread)?.splice(0).reverse() ?? [];
    autoreleasePools.delete(thread);
    for (const pool of pools) {
      releasePending(pool.pending);
      release(pool.receiver);
    }
    drainAutoreleased(thread);
  });

  function initializeClass(cls, stack) {
    if (!cls || cls.host || initializedClasses.has(cls.address)) return;
    initializedClasses.add(cls.address);
    try {
      initializeClass(superclass(cls), stack);
      const implementation = find(cls, 'initialize', true);
      if (implementation?.address) {
        guest.callFromHost(implementation.address, [cls.address, cString('initialize')], stack);
      } else {
        implementation?.fn(cls.address, 0, 0, stack);
      }
    } catch (error) {
      initializedClasses.delete(cls.address);
      throw error;
    }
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
    const method = selectorName(selector);
    const isClass = classes.has(receiver);
    const dynamicClass = isClass ? classAt(receiver) : (objects.get(receiver)?.cls ?? classAt(guest.readWord(receiver)));
    initializeClass(dynamicClass, stack);
    const cls = start ?? dynamicClass;
    const implementation = find(cls, method, isClass);
    if (implementation?.address) return dispatchGuest(implementation.address, [receiver, selector, a, b]);
    if (implementation?.fn) return implementation.fn(receiver, a, b, stack);
    throw new MissingGuestService('Objective-C ' + (cls?.name ?? 'receiver') + '.' + method);
  }

  function sendStructure([result, receiver, selector, argument], stack) {
    if (!receiver) return;
    const name = selectorName(selector);
    const object = objects.get(receiver);
    const cls = object?.cls ?? classAt(guest.readWord(receiver));
    initializeClass(cls, stack);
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
    return guest.callAsync(message, [receiver, cString(selector), ...args]);
  }

  function on(name, method, fn) {
    handlers.set(name + method, fn);
    dispatchCache.clear();
  }

  function instanceClass(receiver) {
    return objects.get(receiver)?.cls ?? classAt(guest.readWord(receiver));
  }

  function methodAddress(implementation) {
    if (!implementation) return 0;
    if (implementation.address) return implementation.address;
    const { fn } = implementation;
    if (!hostImplementations.has(fn)) {
      const address = guest.hostFunction('objc-imp-' + hostImplementations.size,
        ([receiver, , first, second], stack) => fn(receiver, first, second, stack));
      hostImplementations.set(fn, address);
      hostImplementationOwners.set(address, implementation);
    }
    return hostImplementations.get(fn);
  }

  function runtimeMethod(value, selector, isClass) {
    if (!value || !selector) return 0;
    const cls = classAt(value);
    const name = selectorName(selector);
    const record = !isClass && inheritedRecord(cls, name, 20, 12);
    if (record) return record;
    const implementation = methodAddress(find(cls, name, isClass));
    if (!implementation) return 0;
    const key = value + (isClass ? '+' : '-') + name;
    if (!hostMethodRecords.has(key)) hostMethodRecords.set(key, allocate(12));
    const method = hostMethodRecords.get(key);
    guest.writeWord(method, selector);
    guest.writeWord(method + 8, implementation);
    return method;
  }

  on('NSObject', '+alloc', (receiver) => newObject(receiver));
  on('NSObject', '+new', (receiver, _a, _b, stack) => {
    const object = guest.callFromHost(message, [receiver, cString('alloc')], stack);
    return guest.callFromHost(message, [object, cString('init')], stack);
  });
  on('NSObject', '+class', (receiver) => receiver);
  on('NSObject', '+self', (receiver) => receiver);
  on('NSObject', '-init', (receiver) => receiver);
  on('NSObject', '-self', (receiver) => receiver);
  on('NSObject', '-class', (receiver) => guest.readWord(receiver));
  on('NSObject', '-copy', (receiver, _a, _b, stack) =>
    guest.callFromHost(message, [receiver, cString('copyWithZone:'), 0], stack));
  on('NSObject', '-mutableCopy', (receiver, _a, _b, stack) =>
    guest.callFromHost(message, [receiver, cString('mutableCopyWithZone:'), 0], stack));
  on('NSObject', '+methodForSelector:', (receiver, selector) =>
    methodAddress(find(classAt(receiver), selectorName(selector), true)));
  on('NSObject', '-methodForSelector:', (receiver, selector) =>
    methodAddress(find(instanceClass(receiver), selectorName(selector))));
  on('NSObject', '+instanceMethodForSelector:', (receiver, selector) =>
    methodAddress(find(classAt(receiver), selectorName(selector))));
  on('NSObject', '+respondsToSelector:', (receiver, selector) =>
    Number(Boolean(find(classAt(receiver), selectorName(selector), true))));
  on('NSObject', '-respondsToSelector:', (receiver, selector) =>
    Number(Boolean(find(instanceClass(receiver), selectorName(selector)))));
  on('NSObject', '-isMemberOfClass:', (receiver, address) => Number(instanceClass(receiver).address === address));
  on('NSObject', '-isKindOfClass:', (receiver, address) => {
    let cls = instanceClass(receiver);
    for (let depth = 0; cls && depth < 64; depth++, cls = superclass(cls)) {
      if (cls.address === address) return 1;
    }
    return 0;
  });
  on('NSObject', '-retain', retain);
  on('NSObject', '-release', (receiver) => release(receiver, true));
  on('NSObject', '-dealloc', dispose);
  on('NSObject', '-autorelease', nativeAutoreleasePools ? autorelease : (receiver) => receiver);
  on('NSObject', '-awakeFromNib', () => 0);
  on('NSAutoreleasePool', '-init', (receiver) => {
    if (!nativeAutoreleasePools) return receiver;
    const thread = guest.currentThread;
    if (!autoreleasePools.has(thread)) autoreleasePools.set(thread, []);
    const pools = autoreleasePools.get(thread);
    const pool = { receiver, pending: [] };
    pools.push(pool);
    objects.get(receiver).dispose = () => {
      const index = pools.indexOf(pool);
      if (index === -1) return;
      const nested = pools.splice(index).reverse();
      if (!pools.length) autoreleasePools.delete(thread);
      for (const entry of nested) {
        releasePending(entry.pending);
        if (entry !== pool) release(entry.receiver);
      }
    };
    return receiver;
  });
  on('NSAutoreleasePool', '-drain', (receiver) => release(receiver));
  on('NSThread', '+isMainThread', () => 1); // All guest callbacks run on the emulated UIKit thread.
  on('CTTelephonyNetworkInfo', '-subscriberCellularProvider', () => 0);
  let currentLocale;
  on('NSLocale', '+currentLocale', (receiver) => {
    currentLocale ??= newObject(receiver, {
      locale: new Intl.Locale(globalThis.navigator?.language ?? 'en-US'), immortal: true,
    });
    return currentLocale;
  });
  on('NSLocale', '-localeIdentifier', (receiver) => stringObject(objects.get(receiver).locale.baseName.replaceAll('-', '_')));
  on('NSLocale', '-objectForKey:', (receiver, key) => {
    const locale = objects.get(receiver).locale;
    const property = readString(key);
    if (property === 'NSLocaleLanguageCode') return stringObject(locale.language);
    if (property === 'NSLocaleCountryCode') return stringObject(locale.region ?? locale.maximize().region);
    if (property === 'NSLocaleVariantCode') {
      const variant = locale.baseName.split('-').slice(1).filter((part) => part.length >= 4 && part !== locale.script);
      return variant.length ? stringObject(variant.join('_')) : 0;
    }
    return 0;
  });
  const date = (receiver, unixSeconds) => autorelease(newObject(receiver, { unixSeconds }));
  on('NSDate', '+date', (receiver) => date(receiver, Date.now() / 1000));
  on('NSDate', '+distantPast', (receiver) => date(receiver, -62135596800));
  on('NSDate', '+distantFuture', (receiver) => date(receiver, 64092211200));
  on('NSDate', '-timeIntervalSince1970', (receiver) => doubleResult(objects.get(receiver).unixSeconds));
  on('NSDate', '-timeIntervalSinceReferenceDate', (receiver) =>
    doubleResult(objects.get(receiver).unixSeconds - 978307200 - referenceDateOffset()));
  on('NSDate', '-timeIntervalSinceDate:', (receiver, other) =>
    doubleResult(objects.get(receiver).unixSeconds - objects.get(other).unixSeconds));
  on('NSDate', '-timeIntervalSinceNow', (receiver) =>
    doubleResult(objects.get(receiver).unixSeconds - Date.now() / 1000));
  on('NSDate', '-compare:', (receiver, other) =>
    Math.sign(objects.get(receiver).unixSeconds - objects.get(other).unixSeconds));
  let systemTimeZone;
  for (const selector of ['localTimeZone', 'systemTimeZone', 'defaultTimeZone']) {
    on('NSTimeZone', '+' + selector, (receiver) => systemTimeZone ??= newObject(receiver, { immortal: true }));
  }
  on('NSTimeZone', '-name', () => stringObject(Intl.DateTimeFormat().resolvedOptions().timeZone));
  on('NSTimeZone', '-secondsFromGMT', () => new Date().getTimezoneOffset() * -60);
  on('NSTimeZone', '-secondsFromGMTForDate:', (_receiver, date) =>
    new Date((objects.get(date)?.unixSeconds ?? Date.now() / 1000) * 1000).getTimezoneOffset() * -60);
  on('NSTimeZone', '-abbreviation', () => {
    const parts = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(new Date());
    return stringObject(parts.find(({ type }) => type === 'timeZoneName')?.value ?? 'GMT');
  });
  on('NSDateFormatter', '-setDateFormat:', (receiver, value) => {
    objects.get(receiver).dateFormat = readString(value);
  });
  on('NSDateFormatter', '-stringFromDate:', (receiver, value) => {
    const date = new Date(objects.get(value).unixSeconds * 1000);
    const { dateFormat } = objects.get(receiver);
    if (dateFormat === 'yyyy') return stringObject(String(date.getFullYear()).padStart(4, '0'));
    if (dateFormat === 'zzz') {
      const parts = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(date);
      return stringObject(parts.find(({ type }) => type === 'timeZoneName')?.value ?? 'GMT');
    }
    if (dateFormat === 'EEE, dd MMM yyyy HH:mm:ss GMT') return stringObject(date.toUTCString());
    throw new MissingGuestService('UIKit date format');
  });
  function initializeError(receiver, domain, code, stack) {
    const userInfo = retain(guest.readWord(stack));
    Object.assign(objects.get(receiver), {
      domain: readString(domain), code: code | 0, userInfo, dispose: () => release(userInfo),
    });
    return receiver;
  }
  on('NSError', '-initWithDomain:code:userInfo:', initializeError);
  on('NSError', '+errorWithDomain:code:userInfo:', (receiver, domain, code, stack) =>
    initializeError(newObject(receiver), domain, code, stack));
  on('NSError', '-localizedDescription', (receiver) => {
    const error = objects.get(receiver);
    const description = objects.get(error.userInfo)?.values?.get('NSLocalizedDescription');
    return description ?? stringObject(error.description ?? `${error.domain} (${error.code})`);
  });
  on('NSError', '-userInfo', (receiver) => objects.get(receiver).userInfo ?? 0);
  on('NSError', '-domain', (receiver) => stringObject(objects.get(receiver).domain));
  on('NSError', '-code', (receiver) => objects.get(receiver).code);
  on('NSNumber', '+numberWithBool:', (receiver, value) => newObject(receiver, { number: Number(Boolean(value)) }));
  on('NSNumber', '+numberWithInt:', (receiver, value) => newObject(receiver, { number: value | 0 }));
  on('NSNumber', '+numberWithUnsignedInt:', (receiver, value) => newObject(receiver, { number: value }));
  function initializeNumber(receiver, value) {
    objects.get(receiver).number = value;
    return receiver;
  }
  on('NSNumber', '-initWithInt:', (receiver, value) => initializeNumber(receiver, value | 0));
  on('NSNumber', '-initWithUnsignedInt:', initializeNumber);
  on('NSNumber', '-initWithBool:', (receiver, value) => initializeNumber(receiver, Number(Boolean(value))));
  on('NSNumber', '-boolValue', (receiver) => Number(Boolean(objects.get(receiver).number)));
  const numberAsInt = (receiver) => objects.get(receiver).number | 0;
  on('NSNumber', '-intValue', numberAsInt);
  on('NSNumber', '-integerValue', numberAsInt);
  on('NSNumber', '-unsignedLongLongValue', (receiver) => {
    const value = objects.get(receiver).number;
    return int64Result(Number.isFinite(value) ? BigInt(Math.trunc(value)) : 0n);
  });
  const describeNumber = (receiver) => stringObject(String(objects.get(receiver).number));
  on('NSNumber', '-stringValue', describeNumber);
  on('NSNumber', '-description', describeNumber);
  on('NSNumber', '-copyWithZone:', retain);
  on('NSNumber', '-doubleValue', (receiver) => doubleResult(objects.get(receiver).number));
  const keyFor = (key) => objects.get(key)?.number ?? readString(key);
  const valuesFor = (receiver) => objects.get(receiver).values;
  function initializeDictionaryCopy(receiver, source, copyItems, stack) {
    const entries = source ? objects.get(source)?.values : [];
    if (!entries) throw new MissingGuestService('NSDictionary copy source');
    const values = new Map();
    try {
      for (const [key, item] of entries) {
        const value = copyItems ? guest.callFromHost(message, [item, cString('copyWithZone:'), 0], stack) : retain(item);
        if (!value) throw new MissingGuestService('NSDictionary item copy');
        values.set(key, value);
      }
    } catch (error) {
      values.forEach((value) => release(value));
      throw error;
    }
    Object.assign(objects.get(receiver), { values, dispose: () => values.forEach((value) => release(value)) });
    return receiver;
  }
  function copyDictionary(receiver, type) {
    return initializeDictionaryCopy(newObject(hostClass(type)), receiver, false);
  }
  on('NSDictionary', '-copyWithZone:', (receiver) => retain(receiver));
  on('NSMutableDictionary', '-copyWithZone:', (receiver) => copyDictionary(receiver, 'NSDictionary'));
  on('NSDictionary', '-mutableCopyWithZone:', (receiver) => copyDictionary(receiver, 'NSMutableDictionary'));
  on('NSDictionary', '+dictionaryWithDictionary:', (receiver, source) =>
    autorelease(copyDictionary(source, classAt(receiver).name)));
  on('NSDictionary', '-initWithDictionary:', (receiver, source) => initializeDictionaryCopy(receiver, source, false));
  on('NSDictionary', '-initWithDictionary:copyItems:', initializeDictionaryCopy);
  on('NSDictionary', '-initWithObjects:forKeys:', (receiver, objectsHandle, keysHandle) => {
    const entries = objects.get(objectsHandle)?.items ?? [];
    const keys = objects.get(keysHandle)?.items ?? [];
    if (entries.length !== keys.length) throw new MissingGuestService('NSDictionary key count');
    const values = new Map();
    keys.forEach((key, index) => {
      const id = keyFor(key);
      release(values.get(id));
      values.set(id, retain(entries[index]));
    });
    Object.assign(objects.get(receiver), { values, dispose: () => values.forEach((value) => release(value)) });
    return receiver;
  });
  function emptyDictionary(receiver) {
    const values = new Map();
    Object.assign(objects.get(receiver), { values, dispose: () => values.forEach((value) => release(value)) });
    return receiver;
  }
  on('NSDictionary', '-init', emptyDictionary);
  on('NSDictionary', '+dictionary', (receiver) => emptyDictionary(newObject(receiver)));
  on('NSMutableDictionary', '-initWithCapacity:', emptyDictionary);
  on('NSMutableDictionary', '+dictionaryWithCapacity:', (receiver) => emptyDictionary(newObject(receiver)));
  on('NSDictionary', '-count', (receiver) => valuesFor(receiver).size);
  const dictionaryKeys = (receiver) => [...valuesFor(receiver).keys()].map((key) => typeof key === 'number' ?
    newObject(hostClass('NSNumber'), { number: key }) : stringObject(key));
  on('NSDictionary', '-allKeys', (receiver) => {
    const items = dictionaryKeys(receiver);
    return newObject(hostClass('NSArray'), { items, dispose: () => items.forEach((item) => release(item)) });
  });
  on('NSDictionary', '-keyEnumerator', (receiver) => {
    const items = dictionaryKeys(receiver);
    return autorelease(newObject(hostClass('NSEnumerator'), {
      items, index: 0, dispose: () => items.forEach((item) => release(item)),
    }));
  });
  on('NSDictionary', '-allValues', (receiver) => {
    const items = [...valuesFor(receiver).values()].map(retain);
    return newObject(hostClass('NSArray'), { items, dispose: () => items.forEach((item) => release(item)) });
  });
  function initializeDictionary(receiver, firstValue, firstKey, stack) {
    const values = new Map();
    let value = firstValue;
    let key = firstKey;
    let offset = 0;
    while (value) {
      if (!key || offset >= 128 * 8) throw new MissingGuestService('NSDictionary variadic arguments');
      const id = keyFor(key);
      retain(value);
      release(values.get(id));
      values.set(id, value);
      value = guest.readWord(stack + offset);
      offset += 4;
      if (value) {
        key = guest.readWord(stack + offset);
        offset += 4;
      }
    }
    Object.assign(objects.get(receiver), { values, dispose: () => values.forEach((value) => release(value)) });
    return receiver;
  }
  on('NSDictionary', '-initWithObjectsAndKeys:', initializeDictionary);
  on('NSDictionary', '+dictionaryWithObjectsAndKeys:', (receiver, firstValue, firstKey, stack) =>
    initializeDictionary(newObject(receiver), firstValue, firstKey, stack));
  on('NSDictionary', '-objectForKey:', (receiver, key) => valuesFor(receiver).get(keyFor(key)) ?? 0);
  function setDictionaryEntry(target, key, value) {
    const previous = target.get(key);
    if (previous === value) return;
    retain(value);
    target.set(key, value);
    release(previous);
  }
  function setDictionaryValue(receiver, value, key) {
    if (!key || !value) throw new MissingGuestService('NSDictionary nil key or value');
    setDictionaryEntry(valuesFor(receiver), keyFor(key), value);
  }
  function removeDictionaryValue(receiver, key) {
    const target = valuesFor(receiver);
    const id = keyFor(key);
    const previous = target.get(id);
    target.delete(id);
    release(previous);
  }
  on('NSMutableDictionary', '-setObject:forKey:', setDictionaryValue);
  on('NSMutableDictionary', '-removeObjectForKey:', removeDictionaryValue);
  on('NSMutableDictionary', '-setValue:forKey:', (receiver, value, key) => {
    if (value) setDictionaryValue(receiver, value, key);
    else removeDictionaryValue(receiver, key);
  });
  on('NSMutableDictionary', '-setValuesForKeysWithDictionary:', (receiver, source) => {
    const target = valuesFor(receiver);
    const entries = source ? objects.get(source)?.values : [];
    if (!entries) throw new MissingGuestService('NSDictionary merge source');
    for (const [key, value] of entries) setDictionaryEntry(target, key, value);
  });
  on('NSMutableDictionary', '-removeAllObjects', (receiver) => {
    const target = valuesFor(receiver);
    target.forEach((value) => release(value));
    target.clear();
  });

  return {
    allocate, loadClasses, classAt, hostClass, classNames, newObject, objects, cString, stringObject, readString,
    on, find, invoke, retain, release, autorelease, drainAutoreleased, message,
    get heapBytes() { return next - HEAP; },
    hostMethod: (address) => hostImplementationOwners.get(address),
    onStructure(name, selector, fn) { structures.set(name + '-' + selector, fn); },
    resolve(name) {
      if (name.startsWith('_OBJC_CLASS_$_') || name.startsWith('_OBJC_METACLASS_$_')) {
        return hostClass(name.slice(name.indexOf('$_') + 2));
      }
      if (name === '___CFConstantStringClassReference') return hostClass('NSString');
      if (name === '_kCFBooleanTrue' || name === '_kCFBooleanFalse') {
        if (!booleanConstants.has(name)) {
          const address = allocate(4);
          guest.writeWord(address, newObject(hostClass('NSNumber'), { number: Number(name.endsWith('True')), immortal: true }));
          booleanConstants.set(name, address);
        }
        return booleanConstants.get(name);
      }
      if (name === '_CFUUIDCreate') return guest.hostFunction(name, () =>
        newObject(hostClass('NSObject'), { uuid: crypto.randomUUID().toUpperCase() }));
      if (name === '_CFUUIDCreateString') return guest.hostFunction(name, ([, value]) =>
        stringObject(objects.get(value).uuid));
      if (name === '_CFRelease') return guest.hostFunction(name, ([value]) => release(value));
      if (name === '_CFRetain') return guest.hostFunction(name, ([value]) => retain(value));
      if (name === '_objc_msgSend') return message;
      if (name === '_objc_msgSend_stret') return guest.hostFunction(name, sendStructure);
      if (name === '_NSClassFromString') return guest.hostFunction(name, ([value]) =>
        value ? lookupClass(readString(value)) : 0);
      if (name === '_objc_getClass' || name === '_objc_lookUpClass') return guest.hostFunction(name, ([value]) =>
        value ? lookupClass(guest.string(value)) : 0);
      if (name === '_class_getInstanceSize') return guest.hostFunction(name, ([value]) => classAt(value)?.size ?? 0);
      if (name === '_class_getSuperclass') return guest.hostFunction(name, ([value]) => superclass(classAt(value))?.address ?? 0);
      if (name === '_class_getInstanceMethod' || name === '_class_getClassMethod') {
        return guest.hostFunction(name, ([value, selector]) => runtimeMethod(value, selector, name === '_class_getClassMethod'));
      }
      if (name === '_method_getImplementation') return guest.hostFunction(name, ([method]) => method ? guest.readWord(method + 8) : 0);
      if (name === '_class_getInstanceVariable') return guest.hostFunction(name, ([value, ivar]) =>
        value && ivar ? inheritedRecord(classAt(value), guest.string(ivar), 28, 20) : 0);
      if (name === '_ivar_getName') return guest.hostFunction(name, ([record]) => record ? guest.readWord(record + 4) : 0);
      if (name === '_ivar_getOffset') return guest.hostFunction(name, ([record]) => record ? guest.readWord(guest.readWord(record)) : 0);
      if (name === '_class_getIvarLayout') return guest.hostFunction(name, ([value]) => {
        const cls = classAt(value);
        return cls && !cls.host ? guest.readWord(cls.data + 12) : 0;
      });
      if (name === '_object_getClass') return guest.hostFunction(name, ([value]) =>
        value ? (classes.get(value)?.host ? value : guest.readWord(value)) : 0);
      if (name === '_objc_msgSendSuper2' || name === '_objc_msgSendSuper') {
        return guest.hostFunction(name, (args, stack) => send(args, stack, name.endsWith('2') ? 2 : 1));
      }
      if (name === '_objc_retain') return guest.hostFunction(name, ([receiver]) => retain(receiver));
      if (name === '_objc_release') return guest.hostFunction(name, ([receiver]) => release(receiver, true));
      if (name === '_objc_sync_enter') return guest.hostFunction(name, ([receiver]) => {
        if (receiver) locks.set(receiver, (locks.get(receiver) ?? 0) + 1);
        return 0;
      });
      if (name === '_objc_sync_exit') return guest.hostFunction(name, ([receiver]) => {
        if (!receiver) return 0;
        const depth = locks.get(receiver);
        if (!depth) return -1;
        if (depth === 1) locks.delete(receiver);
        else locks.set(receiver, depth - 1);
        return 0;
      });
      if (name === '_objc_copyStruct') return guest.hostFunction(name, ([dest, source, size]) => {
        if (size) guest.bytes(dest, size).set(guest.bytes(source, size));
      });
      if (name === '_NSLog') return guest.hostFunction(name, () => 0);
      return undefined;
    },
  };
}
