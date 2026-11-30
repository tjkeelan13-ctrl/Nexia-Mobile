import { doubleResult, MissingGuestService } from './guest.mjs';
import { floatFromWord, wordFromFloat } from './ios-text.mjs';
import { decodeFiles, encodeFiles, FILE_LIMIT, member, SAVE_LIMIT } from './save-data.mjs';
import { parseBundlePlist } from './plist.mjs';

const BUNDLE = '/Application/Cartoon-Wars.app';
const DOCUMENTS = '/Documents';
const DEFAULTS_FILE = '__nexia_user_defaults.json';
export function iosResources(bundle, saveData = null, saves) {
  const bundlePath = bundle?.applicationPath ?? BUNDLE;
  return {
    game: bundle?.game,
    bundlePath,
    executablePath: bundle && `${bundlePath}/${bundle.executable}`,
    bundleMember(path) {
      return member(path.startsWith(bundlePath + '/') ? path.slice(bundlePath.length + 1) : path);
    },
    has: (name) => Boolean(name && bundle?.has(name)),
    read: (name) => bundle.read(name, 0),
    documents: decodeFiles(saveData),
    commit: saves ? (files) => saves.commit(encodeFiles(files)) : undefined,
  };
}

export function bindIosFiles(guest, objc, resources) {
  const bundlePath = resources?.bundlePath ?? BUNDLE;
  const streams = new Map();
  const documents = resources?.documents ?? new Map();
  const bundleObject = objc.newObject(objc.hostClass('NSBundle'));
  const fileManager = objc.newObject(objc.hostClass('NSFileManager'), { immortal: true });
  const newString = (text) => objc.newObject(objc.hostClass('NSString'), { text });
  const openCapacity = 64;
  const storedDefaults = documents.get(DEFAULTS_FILE);
  let defaults = new Map();
  if (storedDefaults) {
    try { defaults = new Map(JSON.parse(new TextDecoder().decode(storedDefaults))); } catch {}
  }
  let defaultsObject;
  let languagesObject;
  function preferredLanguages() {
    const choices = globalThis.navigator?.languages?.slice(0, 16);
    languagesObject ??= initializeArray(objc.newObject(objc.hostClass('NSArray'), { immortal: true }),
      (choices?.length ? choices : ['en']).map(objc.stringObject));
    return languagesObject;
  }
  objc.on('NSLocale', '+preferredLanguages', preferredLanguages);
  async function commitDocuments(updated) {
    if (resources?.commit) await resources.commit(updated);
    else encodeFiles(updated);
  }
  async function storeDefault(key, value) {
    const next = new Map(defaults);
    if (value === undefined) next.delete(key);
    else next.set(key, value);
    const updated = new Map(documents);
    updated.set(DEFAULTS_FILE, new TextEncoder().encode(JSON.stringify([...next])));
    await commitDocuments(updated);
    defaults = next;
    documents.set(DEFAULTS_FILE, updated.get(DEFAULTS_FILE));
  }
  const defaultValue = (key) => defaults.get(objc.readString(key));
  objc.on('NSUserDefaults', '+standardUserDefaults', (receiver) => {
    defaultsObject ??= objc.newObject(receiver, { immortal: true });
    return defaultsObject;
  });
  objc.on('NSUserDefaults', '-objectForKey:', (_receiver, key) => {
    const name = objc.readString(key);
    const value = defaults.get(name);
    if (value === undefined && name === 'AppleLanguages') return preferredLanguages();
    if (typeof value === 'string') return objc.stringObject(value);
    if (['number', 'boolean'].includes(typeof value)) return objc.newObject(objc.hostClass('NSNumber'), { number: Number(value) });
    return 0;
  });
  objc.on('NSUserDefaults', '-stringForKey:', (_receiver, key) => {
    const value = defaultValue(key);
    return value === undefined ? 0 : objc.stringObject(String(value));
  });
  objc.on('NSUserDefaults', '-boolForKey:', (_receiver, key) => {
    const value = defaultValue(key);
    return Number(typeof value === 'string' ? /^(?:yes|true|[+-]?[1-9]\d*)$/i.test(value) : Boolean(value));
  });
  objc.on('NSUserDefaults', '-integerForKey:', (_receiver, key) => Number(defaultValue(key)) | 0);
  objc.on('NSUserDefaults', '-doubleForKey:', (_receiver, key) => doubleResult(Number(defaultValue(key)) || 0));
  objc.on('NSUserDefaults', '-floatForKey:', (_receiver, key) => wordFromFloat(Number(defaultValue(key)) || 0));
  objc.on('NSUserDefaults', '-setObject:forKey:', (_receiver, value, key) => {
    const number = objc.objects.get(value)?.number;
    return storeDefault(objc.readString(key), !value ? undefined : number ?? objc.readString(value));
  });
  objc.on('NSUserDefaults', '-setBool:forKey:', (_receiver, value, key) => storeDefault(objc.readString(key), Boolean(value)));
  objc.on('NSUserDefaults', '-setInteger:forKey:', (_receiver, value, key) => storeDefault(objc.readString(key), value | 0));
  objc.on('NSUserDefaults', '-setFloat:forKey:', (_receiver, value, key) =>
    storeDefault(objc.readString(key), floatFromWord(value)));
  objc.on('NSUserDefaults', '-setDouble:forKey:', (_receiver, low, high, stack) => {
    const words = new DataView(new ArrayBuffer(8));
    words.setUint32(0, low, true);
    words.setUint32(4, high, true);
    return storeDefault(objc.readString(guest.readWord(stack)), words.getFloat64(0, true));
  });
  objc.on('NSUserDefaults', '-removeObjectForKey:', (_receiver, key) => storeDefault(objc.readString(key), undefined));
  objc.on('NSUserDefaults', '-synchronize', () => 1); // Every mutation awaits the durable commit.
  let bundleInfo;
  const infoObjects = new Map();
  async function readInfoValue(key) {
    if (!infoObjects.has(key)) {
      bundleInfo ??= resources?.has('Info.plist') ? parseBundlePlist(await resources.read('Info.plist')) : {};
      const value = Object.hasOwn(bundleInfo, key) ? bundleInfo[key] : undefined;
      const handle = typeof value === 'string' ? objc.stringObject(value)
        : ['number', 'boolean'].includes(typeof value) ? objc.newObject(objc.hostClass('NSNumber'),
          { number: Number(value), immortal: true }) : 0;
      infoObjects.set(key, handle);
    }
    return infoObjects.get(key);
  }

  function fileExists(_receiver, value, directoryOut) {
    const path = objc.readString(value).replace(/\/+$/, '');
    let directory = path === DOCUMENTS || path === bundlePath;
    let file = false;
    if (path.startsWith(DOCUMENTS + '/')) {
      const name = member(path.slice(DOCUMENTS.length + 1));
      file = documents.has(name);
      directory = !!name && !file && [...documents.keys()].some((key) => key.startsWith(name + '/'));
    } else if (path.startsWith(bundlePath + '/')) {
      file = Boolean(resources?.has(resources.bundleMember(path)));
    }
    if (directoryOut) guest.bytes(directoryOut, 1)[0] = Number(directory);
    return Number(file || directory);
  }

  async function readFile(path) {
    if (path.startsWith(DOCUMENTS + '/')) return documents.get(member(path.slice(DOCUMENTS.length + 1)));
    const name = resources?.bundleMember(path);
    return resources?.has(name) ? resources.read(name) : undefined;
  }
  objc.on('NSString', '+stringWithContentsOfFile:encoding:error:', async (_receiver, path, encoding, stack) => {
    const error = guest.readWord(stack);
    const bytes = await readFile(objc.readString(path));
    if (bytes) {
      try {
        if (encoding === 4 || (encoding === 1 && !bytes.some((value) => value > 127))) {
          return newString(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        }
      } catch {
        // Cocoa reports an inapplicable encoding for malformed text.
      }
    }
    if (error) guest.writeWord(error, objc.newObject(objc.hostClass('NSError'), {
      domain: 'NSCocoaErrorDomain', code: bytes ? 261 : 260,
    }));
    return 0;
  });

  objc.on('NSFileManager', '+defaultManager', () => fileManager);
  objc.on('NSFileManager', '-fileExistsAtPath:', (receiver, value) => fileExists(receiver, value, 0));
  objc.on('NSFileManager', '-fileExistsAtPath:isDirectory:', fileExists);
  objc.on('NSFileManager', '-removeItemAtPath:error:', async (_receiver, value, error) => {
    const path = objc.readString(value).replace(/\/+$/, '');
    const name = path.startsWith(DOCUMENTS + '/') ? member(path.slice(DOCUMENTS.length + 1)) : undefined;
    const entries = name && name !== DEFAULTS_FILE ? [...documents.keys()].filter((key) => key === name || key.startsWith(name + '/')) : [];
    function fail(code) {
      if (error) guest.writeWord(error, objc.newObject(objc.hostClass('NSError'), { domain: 'NSCocoaErrorDomain', code }));
      return 0;
    }
    if (!entries.length) return fail(4);
    const updated = new Map(documents);
    entries.forEach((key) => updated.delete(key));
    try { await commitDocuments(updated); } catch { return fail(512); }
    entries.forEach((key) => documents.delete(key));
    return 1;
  });
  objc.on('NSKeyedUnarchiver', '+unarchiveObjectWithFile:', (_receiver, value) => {
    if (!value) return 0;
    const path = objc.readString(value);
    const name = path.startsWith(DOCUMENTS + '/') ? member(path.slice(DOCUMENTS.length + 1)) : undefined;
    const data = name ? documents.get(name) : undefined;
    if (!data?.length && !resources?.has(resources.bundleMember(path))) return 0;
    throw new MissingGuestService('UIKit keyed archive format');
  });
  objc.on('NSKeyedArchiver', '+archiveRootObject:toFile:', (_receiver, _root, value) => {
    const path = value && objc.readString(value);
    // Legacy analytics has no service in the offline environment. Its cache is optional.
    if (path && /^\/Documents\/\.?(?:flurry(?:Cache|Stored|Current|Sent|AdStateCallbacks)[^/]*|initialTimestamp\d+)\.archive$/.test(path)) return 0;
    throw new MissingGuestService('UIKit keyed archive format');
  });

  objc.on('NSBundle', '+mainBundle', () => bundleObject);
  objc.on('NSBundle', '-bundlePath', () => objc.stringObject(bundlePath));
  objc.on('NSBundle', '-resourcePath', () => objc.stringObject(bundlePath));
  objc.on('NSBundle', '-bundleIdentifier', () => readInfoValue('CFBundleIdentifier'));
  objc.on('NSBundle', '-objectForInfoDictionaryKey:', (_receiver, key) => readInfoValue(objc.readString(key)));
  function resourcePath(name, extension, directory = 0) {
    if (!name) return 0;
    let folder = directory ? objc.readString(directory).replace(/\/+$/, '') : '';
    if (folder === bundlePath) folder = '';
    else if (folder.startsWith(bundlePath + '/')) folder = folder.slice(bundlePath.length + 1);
    else if (folder.startsWith('/')) return 0;
    const type = extension ? objc.readString(extension) : '';
    const requested = (folder ? folder + '/' : '') + objc.readString(name) + (type ? '.' + type : '');
    return resources?.has(member(requested)) ? newString(bundlePath + '/' + requested) : 0;
  }
  objc.on('NSBundle', '-pathForResource:ofType:', (_receiver, name, extension) => resourcePath(name, extension));
  objc.on('NSBundle', '-pathForResource:ofType:inDirectory:', (_receiver, name, extension, stack) =>
    resourcePath(name, extension, guest.readWord(stack)));
  objc.on('NSBundle', '+pathForResource:ofType:inDirectory:', (_receiver, name, extension, stack) =>
    resourcePath(name, extension, guest.readWord(stack)));
  objc.on('NSString', '-stringByAppendingPathComponent:', (receiver, component) => {
    const parent = objc.readString(receiver);
    const child = objc.readString(component);
    return newString(parent.replace(/\/+$/, '') + '/' + child.replace(/^\/+/, ''));
  });
  function initializeArray(receiver, items = []) {
    items.forEach((item) => objc.retain(item));
    Object.assign(objc.objects.get(receiver), { items, dispose: () => items.forEach((item) => objc.release(item)) });
    return receiver;
  }
  objc.on('NSString', '-componentsSeparatedByString:', (receiver, separator) => {
    const pattern = objc.readString(separator);
    const text = objc.readString(receiver);
    const parts = pattern ? text.split(pattern) : [text];
    if (parts.length > 1024) throw new MissingGuestService('UIKit array capacity');
    return initializeArray(objc.newObject(objc.hostClass('NSArray')), parts.map(objc.stringObject));
  });
  function initializeVariadicArray(receiver, first, second, stack) {
    const items = [];
    let value = first;
    for (let i = 0; value; i++) {
      if (i >= 1024) throw new MissingGuestService('UIKit array capacity');
      items.push(value);
      value = i === 0 ? second : guest.readWord(stack + (i - 1) * 4);
    }
    return initializeArray(receiver, items);
  }
  objc.on('NSArray', '-init', (receiver) => initializeArray(receiver));
  objc.on('NSArray', '-objectEnumerator', (receiver) => {
    const array = objc.objects.get(receiver);
    return initializeArray(objc.newObject(objc.hostClass('NSEnumerator'), { index: 0 }), [...array.items]);
  });
  objc.on('NSEnumerator', '-nextObject', (receiver) => {
    const iterator = objc.objects.get(receiver);
    return iterator.items[iterator.index++] ?? 0;
  });
  objc.on('NSArray', '+array', (receiver) => initializeArray(objc.newObject(receiver)));
  objc.on('NSArray', '-initWithObjects:', initializeVariadicArray);
  objc.on('NSArray', '+arrayWithObjects:', (receiver, first, second, stack) =>
    initializeVariadicArray(objc.newObject(receiver), first, second, stack));
  objc.on('NSMutableArray', '-initWithCapacity:', (receiver) => initializeArray(receiver));
  objc.on('NSMutableArray', '+arrayWithCapacity:', (receiver) => initializeArray(objc.newObject(receiver)));
  objc.on('NSMutableArray', '-addObject:', (receiver, item) => {
    if (!item) throw new MissingGuestService('UIKit array nil object');
    objc.objects.get(receiver).items.push(objc.retain(item));
  });
  objc.on('NSMutableArray', '-removeAllObjects', (receiver) => {
    const items = objc.objects.get(receiver).items;
    items.forEach((item) => objc.release(item));
    items.length = 0;
  });
  objc.on('NSArray', '-count', (receiver) => objc.objects.get(receiver).items.length);
  objc.on('NSArray', '-objectAtIndex:', (receiver, index) => {
    const item = objc.objects.get(receiver).items[index];
    if (!item) throw new MissingGuestService('UIKit array index');
    return item;
  });
  objc.on('NSArray', '-lastObject', (receiver) => objc.objects.get(receiver).items.at(-1) ?? 0);
  objc.on('NSArray', '-componentsJoinedByString:', (receiver, separator, _unused, stack) => {
    const selector = objc.cString('description');
    const parts = objc.objects.get(receiver).items.map((item) =>
      objc.readString(guest.callFromHost(objc.message, [item, selector], stack)));
    return newString(parts.join(objc.readString(separator)));
  });

  const calls = {
    _setxattr([pathAddress, nameAddress, data, size]) {
      const path = guest.string(pathAddress);
      const attribute = guest.string(nameAddress, 128);
      // The virtual application container is always local and excluded from iCloud.
      return (path === DOCUMENTS || path.startsWith(DOCUMENTS + '/')) && attribute === 'com.apple.MobileBackup' &&
        size === 1 && guest.bytes(data, 1)[0] === 1 ? 0 : -1;
    },
    _NSSearchPathForDirectoriesInDomains([directory, mask]) {
      const items = directory === 9 && (mask & 1) ? [objc.stringObject(DOCUMENTS)] : [];
      return objc.newObject(objc.hostClass('NSArray'), { items });
    },
    async _fopen([pathPointer, modePointer]) {
      const path = guest.string(pathPointer);
      const mode = guest.string(modePointer, 8).replace('b', '');
      if (!/^[rwa]\+?$/.test(mode) || streams.size >= openCapacity) return 0;
      const documentsPath = path.startsWith(DOCUMENTS + '/');
      const name = documentsPath ? member(path.slice(DOCUMENTS.length + 1)) : resources?.bundleMember(path);
      if (!name) return 0;
      const writing = mode[0] !== 'r' || mode.endsWith('+');
      const append = mode[0] === 'a';
      let bytes;
      if (documentsPath) {
        bytes = documents.get(name);
        if (!bytes && mode[0] === 'r') return 0;
        if (mode[0] === 'w' || !bytes) {
          if (!documents.has(name) && documents.size >= FILE_LIMIT) return 0;
          bytes = new Uint8Array();
        }
      } else {
        if (writing || !resources?.has(name)) return 0;
        bytes = await resources.read(name);
      }
      const handle = objc.allocate(4);
      streams.set(handle, { name, writing, append, documentsPath, bytes, offset: append ? bytes.length : 0,
        dirty: documentsPath && (mode[0] === 'w' || !documents.has(name)), readable: mode[0] === 'r' || mode.endsWith('+') });
      return handle;
    },
    _fseek([handle, delta, origin]) {
      const stream = streams.get(handle);
      if (!stream || origin > 2) return -1;
      const offset = [0, stream.offset, stream.bytes.length][origin] + (delta | 0);
      if (offset < 0 || offset > 0x7fffffff) return -1;
      stream.offset = offset;
      return 0;
    },
    _ftell: ([handle]) => streams.get(handle)?.offset ?? -1,
    _fread([dest, size, count, handle]) {
      const stream = streams.get(handle);
      if (!stream?.readable || !size || !count) return 0;
      const length = Math.min(size * count, Math.max(0, stream.bytes.length - stream.offset));
      if (length) guest.bytes(dest, length).set(stream.bytes.subarray(stream.offset, stream.offset + length));
      stream.offset += length;
      return Math.floor(length / size);
    },
    _fwrite([source, size, count, handle]) {
      const stream = streams.get(handle);
      if (!stream?.writing || !size || !count) return 0;
      const length = size * count;
      const offset = stream.append ? stream.bytes.length : stream.offset;
      const end = offset + length;
      if (!Number.isSafeInteger(end) || end > SAVE_LIMIT) {
        stream.failed = true;
        return 0;
      }
      const value = guest.bytes(source, length);
      if (end > stream.bytes.length) {
        const bytes = new Uint8Array(end);
        bytes.set(stream.bytes);
        stream.bytes = bytes;
      } else if (!stream.dirty) {
        // A failed durable close must leave the previous save bytes readable.
        stream.bytes = stream.bytes.slice();
      }
      stream.bytes.set(value, offset);
      stream.offset = end;
      stream.dirty = true;
      return count;
    },
    async _fclose([handle]) {
      const stream = streams.get(handle);
      if (!stream) return 0xffffffff;
      streams.delete(handle);
      if (stream.failed) return 0xffffffff;
      if (stream.dirty) {
        if (!stream.bytes.length) return 0;
        const updated = new Map(documents);
        updated.set(stream.name, stream.bytes);
        // Check the same bound during diagnostics, which use a temporary filesystem.
        try {
          await commitDocuments(updated);
        } catch {
          return 0xffffffff;
        }
        documents.set(stream.name, stream.bytes);
      }
      return 0;
    },
  };
  return (name) => Object.hasOwn(calls, name) ? guest.hostFunction(name, calls[name]) : undefined;
}
