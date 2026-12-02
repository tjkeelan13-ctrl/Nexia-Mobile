import { MissingGuestService } from './guest.mjs';

const ASCII = 0x0600;
const UTF8 = 0x08000100;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function bindIosFoundation(guest, objc, currentRunLoop) {
  let uncaughtExceptionHandler = 0;
  function initializeSet(receiver) {
    const items = [];
    Object.assign(objc.objects.get(receiver), { items, dispose: () => items.forEach((item) => objc.release(item)) });
    return receiver;
  }
  function setIndex(receiver, value) {
    const object = objc.objects.get(value);
    return objc.objects.get(receiver).items.findIndex((member) => {
      if (member === value) return true;
      const other = objc.objects.get(member);
      return (object?.text !== undefined && object.text === other?.text) ||
        (object?.number !== undefined && object.number === other?.number);
    });
  }
  objc.on('NSSet', '-init', initializeSet);
  objc.on('NSSet', '+set', (receiver) => initializeSet(objc.newObject(receiver)));
  objc.on('NSMutableSet', '-initWithCapacity:', initializeSet);
  objc.on('NSMutableSet', '+setWithCapacity:', (receiver) => initializeSet(objc.newObject(receiver)));
  objc.on('NSSet', '-containsObject:', (receiver, value) => Number(setIndex(receiver, value) !== -1));
  objc.on('NSMutableSet', '-addObject:', (receiver, value) => {
    const { items } = objc.objects.get(receiver);
    if (!value || items.length >= 1024) throw new MissingGuestService('UIKit mutable set capacity');
    if (setIndex(receiver, value) === -1) items.push(objc.retain(value));
  });
  objc.on('NSMutableSet', '-removeObject:', (receiver, value) => {
    const index = setIndex(receiver, value);
    if (index !== -1) objc.release(objc.objects.get(receiver).items.splice(index, 1)[0]);
  });
  objc.on('NSMutableSet', '-removeAllObjects', (receiver) => {
    const { items } = objc.objects.get(receiver);
    items.splice(0).forEach((item) => objc.release(item));
  });
  const pendingConnections = new Set();
  const pendingReachability = new Set();
  function reachability() {
    const target = objc.newObject(objc.hostClass('NSObject'), { offlineReachability: new Set() });
    objc.objects.get(target).dispose = () => pendingReachability.delete(target);
    return target;
  }
  let notificationCenter;
  let observers = [];
  objc.on('NSNotificationCenter', '+defaultCenter', (receiver) =>
    notificationCenter ??= objc.newObject(receiver, { immortal: true }));
  objc.on('NSNotificationCenter', '-addObserver:selector:name:object:', (_receiver, observer, selector, stack) => {
    if (observers.length >= 256) throw new MissingGuestService('UIKit notification observer capacity');
    const name = guest.readWord(stack);
    observers.push({ observer, selector: guest.string(selector), name: name ? objc.readString(name) : undefined,
      sender: guest.readWord(stack + 4) });
  });
  objc.on('NSNotificationCenter', '-removeObserver:', (_receiver, observer) => {
    observers = observers.filter((entry) => entry.observer !== observer);
  });
  objc.on('NSNotification', '-name', (receiver) => objc.stringObject(objc.objects.get(receiver).name));
  objc.on('NSNotification', '-object', (receiver) => objc.objects.get(receiver).sender);
  objc.on('NSNotification', '-userInfo', (receiver) => objc.objects.get(receiver).userInfo);
  const observersFor = (name, sender) => observers.filter((entry) =>
    (!entry.name || entry.name === name) && (!entry.sender || entry.sender === sender));
  function post(name, sender, userInfo, stack) {
    const targets = observersFor(name, sender);
    if (!targets.length) return;
    const notification = objc.newObject(objc.hostClass('NSNotification'), { name, sender, userInfo });
    try {
      for (const { observer, selector } of targets) {
        if (objc.objects.has(observer)) guest.callFromHost(objc.message, [observer, objc.cString(selector), notification], stack);
      }
    } finally {
      objc.release(notification);
    }
  }
  objc.on('NSNotificationCenter', '-postNotificationName:object:', (_receiver, name, sender, stack) =>
    post(objc.readString(name), sender, 0, stack));
  objc.on('NSNotificationCenter', '-postNotificationName:object:userInfo:', (_receiver, name, sender, stack) =>
    post(objc.readString(name), sender, guest.readWord(stack), stack));
  async function notify(name, sender, userInfo = 0) {
    const targets = observersFor(name, sender);
    if (!targets.length) return;
    const notification = objc.newObject(objc.hostClass('NSNotification'), { name, sender, userInfo });
    try {
      for (const { observer, selector } of targets) {
        if (!objc.objects.has(observer)) continue;
        const result = await objc.invoke(observer, selector, notification);
        if (result.stop !== 'return') return result;
      }
    } finally {
      objc.release(notification);
    }
  }
  const offlineError = () => objc.newObject(objc.hostClass('NSError'), { domain: 'NSURLErrorDomain', code: -1009 });
  function requestWithUrl(receiver, url) {
    const request = objc.objects.get(receiver);
    request.url = objc.retain(url);
    request.dispose = () => { objc.release(request.url); objc.release(request.body); };
    return receiver;
  }
  objc.on('NSURLRequest', '-init', (receiver) => requestWithUrl(receiver, 0));
  objc.on('NSURLRequest', '-initWithURL:', requestWithUrl);
  objc.on('NSURLRequest', '+requestWithURL:', (receiver, url) => url ? requestWithUrl(objc.newObject(receiver), url) : 0);
  function requestWithPolicy(receiver, url, policy, stack) {
    if (!url) { objc.release(receiver); return 0; }
    const request = objc.objects.get(requestWithUrl(receiver, url));
    request.policy = policy;
    request.timeout = buffer(stack, 8).getFloat64(0, true);
    return receiver;
  }
  objc.on('NSURLRequest', '-initWithURL:cachePolicy:timeoutInterval:', requestWithPolicy);
  objc.on('NSURLRequest', '+requestWithURL:cachePolicy:timeoutInterval:', (receiver, url, policy, stack) =>
    requestWithPolicy(objc.newObject(receiver), url, policy, stack));
  objc.on('NSURLRequest', '-URL', (receiver) => objc.objects.get(receiver).url ?? 0);
  for (const [selector, key] of [['setURL:', 'url'], ['setHTTPBody:', 'body']]) {
    objc.on('NSMutableURLRequest', '-' + selector, (receiver, value) => {
      const request = objc.objects.get(receiver);
      objc.retain(value);
      objc.release(request[key]);
      request[key] = value;
    });
  }
  objc.on('NSMutableURLRequest', '-setHTTPMethod:', (receiver, value) => {
    objc.objects.get(receiver).method = objc.readString(value);
  });
  objc.on('NSMutableURLRequest', '-setCachePolicy:', (receiver, policy) => { objc.objects.get(receiver).policy = policy; });
  objc.on('NSMutableURLRequest', '-setHTTPShouldHandleCookies:', (receiver, value) => {
    objc.objects.get(receiver).cookies = Boolean(value);
  });
  objc.on('NSMutableURLRequest', '-setValue:forHTTPHeaderField:', (receiver, value, field) => {
    const request = objc.objects.get(receiver);
    const key = objc.readString(field).toLowerCase();
    request.headers ??= new Map();
    if (value) request.headers.set(key, objc.readString(value));
    else request.headers.delete(key);
  });
  objc.on('NSMutableURLRequest', '-setAllHTTPHeaderFields:', (receiver, fields) => {
    const entries = objc.objects.get(fields)?.values ?? [];
    objc.objects.get(receiver).headers = new Map([...entries].map(([key, value]) =>
      [String(key).toLowerCase(), objc.readString(value)]));
  });
  objc.on('NSURLConnection', '+sendSynchronousRequest:returningResponse:error:', (_receiver, _request, response, stack) => {
    if (response) guest.writeWord(response, 0);
    const error = guest.readWord(stack);
    if (error) guest.writeWord(error, offlineError());
    return 0;
  });
  function startConnection(connection) {
    if (pendingConnections.has(connection)) return;
    objc.objects.get(connection).schedule ??= { loop: currentRunLoop(), mode: 'NSDefaultRunLoopMode' };
    pendingConnections.add(objc.retain(connection));
  }
  function cancelConnection(connection) {
    if (pendingConnections.delete(connection)) objc.release(connection);
  }
  function initializeConnection(connection, request, delegate) {
    if (!request) { objc.release(connection); return 0; }
    objc.retain(request);
    objc.retain(delegate);
    Object.assign(objc.objects.get(connection), { delegate, dispose() { objc.release(request); objc.release(delegate); } });
    return connection;
  }
  objc.on('NSURLConnection', '-initWithRequest:delegate:startImmediately:', (receiver, request, delegate, stack) => {
    const connection = initializeConnection(receiver, request, delegate);
    if (connection && guest.readWord(stack) & 255) startConnection(connection);
    return connection;
  });
  objc.on('NSURLConnection', '-initWithRequest:delegate:', (receiver, request, delegate) => {
    const connection = initializeConnection(receiver, request, delegate);
    if (connection) startConnection(connection);
    return connection;
  });
  objc.on('NSURLConnection', '+connectionWithRequest:delegate:', (receiver, request, delegate) => {
    const connection = initializeConnection(objc.newObject(receiver), request, delegate);
    if (connection) startConnection(connection);
    return connection;
  });
  objc.on('NSURLConnection', '-start', startConnection);
  objc.on('NSURLConnection', '-cancel', cancelConnection);
  objc.on('NSURLConnection', '-scheduleInRunLoop:forMode:', (receiver, loop, mode) => {
    objc.objects.get(receiver).schedule = { loop, mode: objc.readString(mode) };
  });
  function drainRunLoop(loop, mode, stack) {
    const name = objc.readString(mode);
    const connection = [...pendingConnections].find((handle) => {
      const schedule = objc.objects.get(handle).schedule;
      return schedule?.loop === loop && (schedule.mode === name || schedule.mode === 'NSRunLoopCommonModes');
    });
    if (!connection) return 0;
    pendingConnections.delete(connection);
    const receiver = objc.objects.get(connection).delegate;
    const selector = 'connection:didFailWithError:';
    const error = offlineError();
    try {
      if (receiver && objc.find(objc.objects.get(receiver)?.cls, selector)) {
        guest.callFromHost(objc.message, [receiver, objc.cString(selector), connection, error], stack);
      }
    } finally {
      objc.release(error);
      objc.release(connection);
    }
    return 1;
  }
  objc.on('NSRunLoop', '-runMode:beforeDate:', (receiver, mode, _date, stack) => drainRunLoop(receiver, mode, stack));
  function initializeData(receiver, address, length) {
    if (length > 1024 * 1024) throw new MissingGuestService('UIKit data capacity');
    objc.objects.get(receiver).data = length ? guest.bytes(address, length).slice() : new Uint8Array();
    return receiver;
  }
  function dataBytes(receiver) {
    const object = objc.objects.get(receiver);
    return object.pointer ? guest.bytes(object.pointer, object.data.length) : object.data;
  }
  objc.on('NSData', '+dataWithBytes:length:', (receiver, address, length) =>
    initializeData(objc.newObject(receiver), address, length));
  objc.on('NSData', '-init', (receiver) => initializeData(receiver, 0, 0));
  objc.on('NSData', '+data', (receiver) => initializeData(objc.newObject(receiver), 0, 0));
  objc.on('NSMutableData', '-initWithCapacity:', (receiver) => initializeData(receiver, 0, 0));
  objc.on('NSMutableData', '+dataWithCapacity:', (receiver) => initializeData(objc.newObject(receiver), 0, 0));
  function resizeData(receiver, size) {
    if (size > 1024 * 1024) throw new MissingGuestService('UIKit mutable data capacity');
    const object = objc.objects.get(receiver);
    const resized = new Uint8Array(size);
    resized.set(dataBytes(receiver).subarray(0, size));
    object.data = resized;
    object.pointer = 0;
    return resized;
  }
  objc.on('NSMutableData', '-setLength:', (receiver, size) => { resizeData(receiver, size); });
  function appendData(receiver, bytes) {
    const offset = objc.objects.get(receiver).data.length;
    resizeData(receiver, offset + bytes.length).set(bytes, offset);
  }
  objc.on('NSMutableData', '-appendData:', (receiver, value) => appendData(receiver, dataBytes(value)));
  objc.on('NSMutableData', '-appendBytes:length:', (receiver, address, length) => {
    if (length) appendData(receiver, guest.bytes(address, length));
  });
  objc.on('NSData', '-initWithBytes:length:', initializeData);
  objc.on('NSData', '-length', (receiver) => objc.objects.get(receiver).data.length);
  objc.on('NSData', '-description', (receiver) => {
    const data = dataBytes(receiver);
    if (data.length > 4096) throw new MissingGuestService('UIKit data description capacity');
    const hex = Array.from(data, (value) => value.toString(16).padStart(2, '0')).join('');
    return objc.stringObject('<' + (hex.match(/.{1,8}/g) ?? []).join(' ') + '>');
  });
  function dataPointer(receiver) {
    const object = objc.objects.get(receiver);
    if (!object.data.length) return 0;
    if (!object.pointer) {
      object.pointer = objc.allocate(object.data.length);
      guest.bytes(object.pointer, object.data.length).set(object.data);
    }
    return object.pointer;
  }
  objc.on('NSData', '-bytes', dataPointer);
  objc.on('NSMutableData', '-mutableBytes', dataPointer);
  objc.on('NSData', '-copyWithZone:', (receiver) => objc.retain(receiver));
  objc.on('NSData', '-getBytes:length:', (receiver, address, length) => {
    const data = dataBytes(receiver);
    const copied = Math.min(length, data.length);
    if (copied) guest.bytes(address, copied).set(data.subarray(0, copied));
  });
  objc.on('NSString', '-dataUsingEncoding:', (receiver, encoding) => {
    const text = objc.readString(receiver);
    if (![1, 4].includes(encoding)) throw new MissingGuestService('NSString data encoding');
    if (encoding === 1 && /[^\x00-\x7f]/.test(text)) return 0;
    return objc.newObject(objc.hostClass('NSData'), { data: encoder.encode(text) });
  });
  objc.on('NSString', '-initWithBytes:length:encoding:', (receiver, address, length, stack) => {
    const encoding = guest.readWord(stack);
    const text = decodeString(address, length, encoding === 1 ? ASCII : encoding === 4 ? UTF8 : encoding);
    if (text === undefined) {
      objc.release(receiver);
      return 0;
    }
    objc.objects.get(receiver).text = text;
    return receiver;
  });
  const items = (object) => objc.objects.get(object).items;
  const values = (object) => objc.objects.get(object).values;
  const keyFor = (key) => objc.objects.get(key)?.number ?? objc.readString(key);
  function writeWords(address, words) {
    if (address) words.forEach((value, i) => guest.writeWord(address + 4 * i, value));
  }
  function buffer(address, words) {
    const bytes = guest.bytes(address, words);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  function ownedString(text, encoding) {
    if (![ASCII, UTF8].includes(encoding)) throw new MissingGuestService('NSString C string encoding');
    return encoding === ASCII && /[^\x00-\x7f]/.test(text) ? 0
      : objc.newObject(objc.hostClass('NSString'), { text });
  }
  function decodeString(address, length, encoding) {
    if (length > 1024 * 1024) throw new MissingGuestService('NSString byte capacity');
    if (![ASCII, UTF8].includes(encoding)) throw new MissingGuestService('NSString byte encoding');
    const bytes = length ? guest.bytes(address, length) : new Uint8Array();
    if (encoding === ASCII && bytes.some((value) => value > 127)) return undefined;
    try {
      return decoder.decode(bytes);
    } catch {
      return undefined;
    }
  }
  function stringFromBytes([, address, length, encoding]) {
    const text = decodeString(address, length, encoding);
    return text === undefined ? 0 : ownedString(text, encoding);
  }
  const services = {
    _CFRunLoopGetCurrent: currentRunLoop,
    _CFBitVectorCreate([, address, length]) {
      if (length > 8 * 1024 * 1024 || (length && !address)) return 0;
      const bits = length ? guest.bytes(address, Math.ceil(length / 8)).slice() : new Uint8Array();
      return objc.newObject(objc.hostClass('NSObject'), { bits, length });
    },
    _CFBitVectorCreateMutableCopy([, capacity, value]) {
      const vector = objc.objects.get(value);
      if (!vector?.bits || capacity > 8 * 1024 * 1024 || (capacity && capacity < vector.length)) return 0;
      return objc.newObject(objc.hostClass('NSObject'), { bits: vector.bits.slice(), length: vector.length, mutable: true });
    },
    _CFBitVectorGetBitAtIndex([value, index]) {
      const vector = objc.objects.get(value);
      if (!vector?.bits || index >= vector.length) throw new MissingGuestService('UIKit bit vector index');
      return (vector.bits[index >> 3] >> (7 - (index & 7))) & 1;
    },
    _CFBitVectorSetBitAtIndex([value, index, bit]) {
      const vector = objc.objects.get(value);
      if (!vector?.mutable || index >= vector.length) throw new MissingGuestService('UIKit bit vector index');
      const mask = 1 << (7 - (index & 7));
      if (bit) vector.bits[index >> 3] |= mask;
      else vector.bits[index >> 3] &= ~mask;
    },
    _CFDataCreate: ([, address, length]) => initializeData(objc.newObject(objc.hostClass('NSData')), address, length),
    _CFDataCreateWithBytesNoCopy: ([, address, length]) =>
      initializeData(objc.newObject(objc.hostClass('NSData')), address, length),
    _CFDataCreateMutable: () => initializeData(objc.newObject(objc.hostClass('NSMutableData')), 0, 0),
    _CFDataGetMutableBytePtr: ([value]) => dataPointer(value),
    _CFDataSetLength: ([value, length]) => { resizeData(value, length); },
    _NSSetUncaughtExceptionHandler([handler]) { uncaughtExceptionHandler = handler; },
    _NSGetUncaughtExceptionHandler: () => uncaughtExceptionHandler,
    _CFURLCreateStringByAddingPercentEscapes([, value, leaveUnescaped, alwaysEscaped], stack) {
      const encoding = guest.readWord(stack);
      if (!value || ![ASCII, UTF8].includes(encoding)) return 0;
      const text = objc.readString(value);
      const leave = leaveUnescaped ? objc.readString(leaveUnescaped) : '';
      const force = alwaysEscaped ? objc.readString(alwaysEscaped) : '';
      if (encoding === ASCII && /[^\x00-\x7f]/.test(text)) return 0;
      let escaped = '';
      for (const character of text) {
        if (force.includes(character)) {
          escaped += Array.from(encoder.encode(character), (value) => '%' + value.toString(16).padStart(2, '0').toUpperCase()).join('');
        } else {
          escaped += leave.includes(character) ? character : encodeURI(character);
        }
      }
      return ownedString(escaped, encoding);
    },
    _CFStreamCreatePairWithSocketToHost([, , , reader], stack) {
      const writer = guest.readWord(stack);
      if (reader) guest.writeWord(reader, 0);
      if (writer) guest.writeWord(writer, 0);
    },
    _SCNetworkReachabilityCreateWithAddress: ([, address]) => address ? reachability() : 0,
    _SCNetworkReachabilityCreateWithName: ([, name]) => name && guest.string(name, 1024) ? reachability() : 0,
    _SCNetworkReachabilityGetFlags([target, flags]) {
      if (!target || !flags) return 0;
      guest.writeWord(flags, 0);
      return 1;
    },
    _SCNetworkReachabilitySetCallback([target, callback, context]) {
      const state = objc.objects.get(target);
      if (!state?.offlineReachability || (context && guest.readWord(context) !== 0)) return 0;
      state.reachabilityCallback = callback;
      state.reachabilityContext = context ? guest.readWord(context + 4) : 0;
      if (callback && state.offlineReachability.size) pendingReachability.add(target);
      return 1;
    },
    _SCNetworkReachabilityScheduleWithRunLoop([target, loop, mode]) {
      const state = objc.objects.get(target);
      if (!state?.offlineReachability || !loop || !mode) return 0;
      state.offlineReachability.add(loop + ':' + objc.readString(mode));
      if (state.reachabilityCallback) pendingReachability.add(target);
      return 1;
    },
    _SCNetworkReachabilityUnscheduleFromRunLoop([target, loop, mode]) {
      const state = objc.objects.get(target);
      if (!state?.offlineReachability || !mode) return 0;
      if (!state.offlineReachability.delete(loop + ':' + objc.readString(mode))) return 0;
      if (!state.offlineReachability.size) pendingReachability.delete(target);
      return 1;
    },
    _CFArrayGetCount: ([array]) => items(array).length,
    _CFArrayGetValues([array, start, length, output]) {
      const entries = items(array);
      if (start + length > entries.length) throw new MissingGuestService('UIKit array range');
      writeWords(output, entries.slice(start, start + length));
    },
    _CFDictionaryGetCount: ([dictionary]) => values(dictionary).size,
    _CFDictionaryGetValue: ([dictionary, key]) => values(dictionary).get(keyFor(key)) ?? 0,
    _CFDictionaryGetKeysAndValues([dictionary, keys, output]) {
      const entries = values(dictionary);
      if (keys) {
        writeWords(keys, [...entries.keys()].map((key) => typeof key === 'number'
          ? objc.newObject(objc.hostClass('NSNumber'), { number: key }) : objc.stringObject(key)));
      }
      writeWords(output, [...entries.values()]);
    },
    _CFStringGetLength: ([value]) => objc.readString(value).length,
    _CFStringCreateWithBytes: stringFromBytes,
    _CFStringCreateWithBytesNoCopy: stringFromBytes,
    _CFStringCreateWithCString: ([, address, encoding]) => ownedString(guest.string(address), encoding),
    _CFStringGetCStringPtr: ([value, encoding]) => {
      const text = objc.readString(value);
      return encoding === UTF8 || (encoding === ASCII && /^[\x00-\x7f]*$/.test(text)) ? objc.cString(text) : 0;
    },
    _CFStringGetMaximumSizeForEncoding: ([length, encoding]) => {
      if (![ASCII, UTF8].includes(encoding) || length > 0x2aaaaaaa) return -1;
      return length * (encoding === UTF8 ? 3 : 1);
    },
    _CFStringGetBytes([value, start, length, encoding], stack) {
      const text = objc.readString(value);
      if (start + length > text.length || ![ASCII, UTF8].includes(encoding)) {
        throw new MissingGuestService('NSString bytes range or encoding');
      }
      const lossByte = guest.readWord(stack) & 255;
      const output = guest.readWord(stack + 8);
      const limit = output ? guest.readWord(stack + 12) : Infinity;
      const used = guest.readWord(stack + 16);
      let characters = 0;
      let written = 0;
      for (const character of text.slice(start, start + length)) {
        const nonAscii = character.charCodeAt(0) > 127 && encoding === ASCII;
        if (nonAscii && !lossByte) break;
        const bytes = nonAscii ? [lossByte] : encoder.encode(character);
        if (written + bytes.length > limit) break;
        if (output) guest.bytes(output + written, bytes.length).set(bytes);
        written += bytes.length;
        characters += character.length;
      }
      if (used) guest.writeWord(used, written);
      return characters;
    },
    _CFNumberGetValue([value, type, destination]) {
      const number = objc.objects.get(value)?.number;
      if (!Number.isFinite(number)) return 0;
      if ([1, 7].includes(type)) buffer(destination, 1).setInt8(0, number);
      else if ([2, 8].includes(type)) buffer(destination, 2).setInt16(0, number, true);
      else if ([3, 9, 10, 14, 15].includes(type)) buffer(destination, 4).setInt32(0, number, true);
      else if ([4, 11].includes(type)) buffer(destination, 8).setBigInt64(0, BigInt(Math.trunc(number)), true);
      else if ([5, 12, 16].includes(type)) buffer(destination, 4).setFloat32(0, number, true);
      else if ([6, 13].includes(type)) buffer(destination, 8).setFloat64(0, number, true);
      else return 0;
      return 1;
    },
  };
  return {
    notify,
    resolve: (name) => Object.hasOwn(services, name) ? guest.hostFunction(name, services[name]) : undefined,
    async drain() {
      for (const target of [...pendingReachability]) {
        if (!pendingReachability.delete(target)) continue;
        const state = objc.objects.get(target);
        if (!state?.reachabilityCallback) continue;
        const result = await guest.callAsync(state.reachabilityCallback, [target, 0, state.reachabilityContext]);
        if (result.stop !== 'return') return result;
      }
      for (const connection of [...pendingConnections]) {
        if (!pendingConnections.delete(connection)) continue;
        const receiver = objc.objects.get(connection).delegate;
        const selector = 'connection:didFailWithError:';
        const error = offlineError();
        try {
          if (receiver && objc.find(objc.objects.get(receiver)?.cls, selector)) {
            const result = await objc.invoke(receiver, selector, connection, error);
            if (result.stop !== 'return') return result;
          }
        } finally {
          objc.release(error);
          objc.release(connection);
        }
      }
    },
  };
}
