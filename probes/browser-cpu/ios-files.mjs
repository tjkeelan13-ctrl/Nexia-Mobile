import { MAX_SETTINGS_BYTES, mobileGraphicsSettings } from './infinity-blade-settings.mjs';
import { doubleResult, int64Result, MissingGuestService } from './guest.mjs';
import { floatFromWord, wordFromFloat } from './ios-text.mjs';
import { BLOODLINE_FILE, decodeFiles, encodeFiles, equalBytes, FILE_LIMIT, member, SAVE_LIMIT } from './save-data.mjs';

const BUNDLE = '/Application/Cartoon-Wars.app';
const DOCUMENTS = '/Documents';
const LIBRARY = '/Library';
const APPLICATION_SUPPORT = LIBRARY + '/Application Support';
const LIBRARY_STORAGE_ROOT = '__nexia_library';
const SUPPORT_PREFIX = LIBRARY_STORAGE_ROOT + '/application-support/';
const DEFAULTS_FILE = '__nexia_user_defaults.json';
const INLINE_FILE = 8 * 1024 * 1024;
const STAGED_READ_WINDOW = 64 * 1024;
const ARCHIVE_READ_WINDOW = 2 * 1024 * 1024;
const MAX_STAGED_BYTES = 128 * 1024 * 1024;
const INFINITY_BLADE_STAGED_BYTES = 640 * 1024 * 1024;
const OPEN_APPEND = 0x0008;
const OPEN_CREATE = 0x0200;
const OPEN_TRUNCATE = 0x0400;
const OPEN_EXCLUSIVE = 0x0800;
const fileNameDecoder = new TextDecoder('utf-8', { fatal: true });
export function iosResources(bundle, saveData = null, saves, info = {}) {
  const bundlePath = bundle?.applicationPath ?? BUNDLE;
  const documents = decodeFiles(saveData);
  const bloodline = bundle?.game === 'infinity-blade-1';
  if (bloodline && documents.get(BLOODLINE_FILE)?.length) saves?.onCheckpoint?.('loaded');
  async function commit(files) {
    const current = bloodline && files.get(BLOODLINE_FILE);
    const previous = bloodline && documents.get(BLOODLINE_FILE);
    const unchanged = current?.length && (current === previous || equalBytes(current, previous));
    await saves.commit(encodeFiles(files), { keepPrevious: Boolean(unchanged) });
    if (current?.length && !unchanged) saves.onCheckpoint?.('saved');
  }
  const isRenderConfig = name => bundle?.game === 'infinity-blade-1' &&
    /(?:^|\/)Coalesced_[A-Z]{3}(?:_full)?\.bin$/i.test(name) &&
    bundle.stat?.(name)?.size <= MAX_SETTINGS_BYTES;
  function read(name) {
    const bytes = bundle.read(name, 0);
    if (!isRenderConfig(name)) return bytes;
    return bytes.then(original => mobileGraphicsSettings(original).bytes);
  }
  return {
    game: bundle?.game,
    info,
    bundlePath,
    executablePath: bundle && `${bundlePath}/${bundle.executable}`,
    bundleMember(path) {
      return member(path.startsWith(bundlePath + '/') ? path.slice(bundlePath.length + 1) : path);
    },
    has: (name) => Boolean(name && bundle?.has(name)),
    stat: (name) => name && bundle?.stat?.(name),
    list: (name) => bundle?.list?.(name) ?? [],
    read,
    stream: async (name) => isRenderConfig(name) ? new Blob([await read(name)]).stream() : bundle.stream(name),
    documents,
    commit: saves ? commit : undefined,
  };
}

export function bindIosFiles(guest, objc, resources, setErrno, signal) {
  const bundlePath = resources?.bundlePath ?? BUNDLE;
  const streams = new Map();
  const standardStreams = new Map();
  const descriptors = new Map();
  const directories = new Map();
  const createdDirectories = new Set();
  const directoryBuffers = [];
  const staged = new Map();
  // Share one large window across descriptors. Keeping one for every open
  // archive would retain tens of MiB during a level change.
  let archiveWindow;
  // Unreal can retain readers across a level transition. Stage those package
  // members on disk, with room for the supported game's large archives.
  const stageLimit = resources?.game === 'infinity-blade-1' ? INFINITY_BLADE_STAGED_BYTES : MAX_STAGED_BYTES;
  let stagedBytes = 0;
  let sessionFiles;
  const stageName = 'nexia-assets-' + crypto.randomUUID();
  async function stage(name, size) {
    let entry = staged.get(name);
    if (!entry) {
      if (stagedBytes + size > stageLimit) {
        throw new MissingGuestService('iOS staged file capacity', { allocationBytes: size });
      }
      stagedBytes += size;
      entry = { size, uses: 0, key: crypto.randomUUID() };
      entry.file = (async () => {
        sessionFiles ??= navigator.storage.getDirectory().then(async (root) => ({
          root, cache: await root.getDirectoryHandle(stageName, { create: true }),
        }));
        const { cache } = await sessionFiles;
        const handle = await cache.getFileHandle(entry.key, { create: true });
        const stream = await resources.stream(name);
        await stream.pipeTo(await handle.createWritable(), { signal });
        const file = await handle.getFile();
        if (file.size !== size) throw new Error('Incomplete staged asset');
        return file;
      })();
      staged.set(name, entry);
    }
    entry.uses++;
    try {
      return await entry.file;
    } catch {
      await unstage(name);
      throw new MissingGuestService('iOS staged file read', { allocationBytes: size });
    }
  }
  async function unstage(name) {
    const entry = staged.get(name);
    if (!entry || --entry.uses) return;
    if (archiveWindow?.name === name) archiveWindow = undefined;
    staged.delete(name);
    stagedBytes -= entry.size;
    try { await (await sessionFiles).cache.removeEntry(entry.key); } catch {}
  }
  function readStaged(entry, destination, start, length) {
    const end = start + length;
    const covers = (window) => window && start >= window.start && end <= window.start + window.bytes.length;
    const cached = covers(entry.readWindow) ? entry.readWindow :
      archiveWindow?.file === entry.bytes && covers(archiveWindow) ? archiveWindow : undefined;
    if (cached) {
      const offset = start - cached.start;
      guest.bytes(destination, length).set(cached.bytes.subarray(offset, offset + length));
      return length;
    }
    // Unreal often reads overlapping 128–350 KiB chunks of the same archive.
    // Read ahead so the next chunk can be copied without another WebKit request.
    const large = resources.game === 'infinity-blade-1' && length >= STAGED_READ_WINDOW;
    const capacity = large ? ARCHIVE_READ_WINDOW : STAGED_READ_WINDOW;
    const windowEnd = Math.min(entry.bytes.size, start + Math.max(length, capacity));
    return entry.bytes.slice(start, windowEnd).arrayBuffer().then((buffer) => {
      const bytes = new Uint8Array(buffer);
      if (bytes.length < length) throw new MissingGuestService('iOS staged file read', { allocationBytes: length });
      if (large && length < capacity) archiveWindow = { file: entry.bytes, name: entry.asset, start, bytes };
      else if (length < STAGED_READ_WINDOW) entry.readWindow = { start, bytes };
      guest.bytes(destination, length).set(bytes.subarray(0, length));
      return length;
    }, () => { throw new MissingGuestService('iOS staged file read', { allocationBytes: length }); });
  }
  const documents = resources?.documents ?? new Map();
  const bundleObject = objc.newObject(objc.hostClass('NSBundle'));
  const fileManager = objc.newObject(objc.hostClass('NSFileManager'), { immortal: true });
  const newString = (text) => objc.newObject(objc.hostClass('NSString'), { text });
  const openCapacity = 64;
  let cwd = bundlePath;
  function normalizePath(path) {
    const parts = [];
    for (const part of (path.startsWith('/') ? path : cwd + '/' + path).split('/')) {
      if (part === '..') parts.pop();
      else if (part && part !== '.') parts.push(part);
    }
    return '/' + parts.join('/');
  }
  function fileError(code) {
    setErrno?.(code);
    return -1;
  }
  function storagePrefix(path) {
    if (path === DOCUMENTS) return '';
    if (path.startsWith(DOCUMENTS + '/')) {
      const relative = path.slice(DOCUMENTS.length + 1) + '/';
      return relative.startsWith(LIBRARY_STORAGE_ROOT + '/') ? undefined : relative;
    }
    if (path === APPLICATION_SUPPORT) return SUPPORT_PREFIX;
    if (path.startsWith(APPLICATION_SUPPORT + '/')) return SUPPORT_PREFIX + path.slice(APPLICATION_SUPPORT.length + 1) + '/';
  }
  function storedName(path) {
    const prefix = storagePrefix(path);
    if (!prefix || path === APPLICATION_SUPPORT) return undefined;
    return member(prefix.slice(0, -1));
  }
  function statPath(path) {
    if (['/', '/Application', bundlePath].includes(path)) return { directory: true, size: 0, writable: false };
    if ([DOCUMENTS, LIBRARY, APPLICATION_SUPPORT].includes(path) || createdDirectories.has(path)) {
      return { directory: true, size: 0, writable: true };
    }
    const name = storedName(path);
    if (name) {
      if (documents.has(name)) return { directory: false, size: documents.get(name).length, writable: true };
      if ([...documents.keys()].some((key) => key.startsWith(name + '/'))) {
        return { directory: true, size: 0, writable: true };
      }
    } else if (path.startsWith(bundlePath + '/')) {
      const name = resources?.bundleMember(path);
      const info = resources?.stat?.(name);
      if (info) return { ...info, executable: path === resources.executablePath, writable: false };
      if (resources?.has(name)) return { directory: false, size: 0, writable: false };
    }
  }
  function makeDirectory(path, intermediate) {
    const existing = statPath(path);
    if (existing) return existing.directory ? 17 : 20;
    const missing = [];
    for (let current = path; ; current = current.slice(0, current.lastIndexOf('/')) || '/') {
      const info = statPath(current);
      if (info) {
        if (!info.directory || !info.writable) return info.directory ? 13 : 20;
        break;
      }
      if (missing.length && !intermediate) return 2;
      if (!storedName(current)) return 13;
      missing.push(current);
    }
    if (createdDirectories.size + missing.length > FILE_LIMIT) return 28;
    missing.forEach((directory) => createdDirectories.add(directory));
    return 0;
  }
  function writeStat(address, { size, directory, writable, executable }) {
    if (!address) return fileError(22);
    const bytes = guest.bytes(address, 108);
    bytes.fill(0);
    const stat = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    stat.setUint32(0, 1, true); // guest volume
    stat.setUint16(4, (directory ? 0o40000 : 0o100000) | 0o444 |
      (writable ? 0o200 : 0) | (executable || directory ? 0o111 : 0), true);
    stat.setUint16(6, 1, true);
    stat.setBigInt64(60, BigInt(size), true);
    stat.setBigInt64(68, BigInt(Math.ceil(size / 512)), true);
    stat.setUint32(76, 4096, true);
    return 0;
  }
  function readDirectory(path) {
    if (path === '/') return ['Application', 'Documents', 'Library'].map((name) => ({ name, directory: true }));
    if (path === '/Application') return [{ name: bundlePath.split('/').at(-1), directory: true }];
    if (path === LIBRARY) return [{ name: 'Application Support', directory: true }];
    const prefix = storagePrefix(path);
    if (prefix !== undefined) {
      const children = new Map();
      for (const key of documents.keys()) {
        if (!key.startsWith(prefix) || (path === DOCUMENTS && key.startsWith(LIBRARY_STORAGE_ROOT + '/'))) continue;
        const relative = key.slice(prefix.length);
        const component = relative.split('/')[0];
        if (component) children.set(component, relative.includes('/'));
      }
      for (const directory of createdDirectories) {
        const key = storedName(directory);
        if (key?.startsWith(prefix)) {
          const component = key.slice(prefix.length).split('/')[0];
          if (component) children.set(component, true);
        }
      }
      return [...children].map(([name, directory]) => ({ name, directory }));
    }
    return resources?.list?.(path === bundlePath ? '' : resources.bundleMember(path)) ?? [];
  }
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
  let documentWrites = Promise.resolve();
  function queueDocumentWrite(write) {
    const next = documentWrites.then(write);
    documentWrites = next.catch(() => {});
    return next;
  }
  async function commitDocuments(updated) {
    if (resources?.commit) await resources.commit(updated);
    else encodeFiles(updated);
  }
  function standardStream(name) {
    if (!standardStreams.has(name)) {
      const slot = objc.allocate(4);
      const handle = objc.allocate(4);
      guest.writeWord(slot, handle);
      standardStreams.set(name, { slot, handle });
    }
    return standardStreams.get(name).slot;
  }
  function flushStream(stream) {
    if (stream.failed) return 0xffffffff;
    if (!stream.dirty || !stream.bytes.length) return 0;
    const bytes = stream.bytes.slice();
    const revision = stream.revision;
    return queueDocumentWrite(async () => {
      const updated = new Map(documents).set(stream.name, bytes);
      try {
        await commitDocuments(updated);
      } catch {
        return 0xffffffff;
      }
      documents.set(stream.name, bytes);
      if (stream.revision === revision) stream.dirty = false;
      return 0;
    });
  }
  function writeBytes(stream, source, length) {
    const offset = stream.append ? stream.bytes.length : stream.offset;
    const end = offset + length;
    if (!Number.isSafeInteger(end) || end > SAVE_LIMIT) {
      stream.failed = true;
      return false;
    }
    const value = guest.bytes(source, length);
    if (end > stream.bytes.length) {
      const bytes = new Uint8Array(end);
      bytes.set(stream.bytes);
      stream.bytes = bytes;
    } else if (!stream.dirty) {
      // Keep committed bytes readable if the next write cannot be persisted.
      stream.bytes = stream.bytes.slice();
    }
    stream.bytes.set(value, offset);
    stream.offset = end;
    stream.dirty = true;
    stream.revision++;
    return true;
  }
  function storeDefault(key, value) {
    return queueDocumentWrite(async () => {
      const next = new Map(defaults);
      if (value === undefined) next.delete(key);
      else next.set(key, value);
      const updated = new Map(documents);
      updated.set(DEFAULTS_FILE, new TextEncoder().encode(JSON.stringify([...next])));
      await commitDocuments(updated);
      defaults = next;
      documents.set(DEFAULTS_FILE, updated.get(DEFAULTS_FILE));
    });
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
  const bundleInfo = resources?.info ?? {};
  let bundleDictionary;
  function dictionary(entries) {
    const values = new Map();
    for (const [key, value] of entries) values.set(key, propertyObject(value));
    return objc.newObject(objc.hostClass('NSDictionary'), {
      values, dispose: () => values.forEach((value) => objc.release(value)),
    });
  }
  function propertyObject(value) {
    if (typeof value === 'string') return objc.stringObject(value);
    if (typeof value === 'number' || typeof value === 'boolean') {
      return objc.newObject(objc.hostClass('NSNumber'), { number: Number(value) });
    }
    if (value instanceof Uint8Array) return objc.newObject(objc.hostClass('NSData'), { data: value });
    if (Array.isArray(value)) {
      const items = value.map(propertyObject);
      return objc.newObject(objc.hostClass('NSArray'), { items, dispose: () => items.forEach((item) => objc.release(item)) });
    }
    return value ? dictionary(Object.entries(value)) : 0;
  }
  function infoDictionary() {
    bundleDictionary ??= dictionary(Object.entries(bundleInfo));
    return bundleDictionary;
  }
  function readInfoValue(key) {
    return objc.objects.get(infoDictionary()).values.get(key) ?? 0;
  }

  objc.on('NSUserDefaults', '-persistentDomainForName:', (_receiver, name) => {
    if (!defaults.size || !name || objc.readString(name) !== bundleInfo.CFBundleIdentifier) return 0;
    return objc.autorelease(dictionary(defaults));
  });

  function fileExists(_receiver, value, directoryOut) {
    const info = statPath(normalizePath(objc.readString(value)));
    if (directoryOut) guest.bytes(directoryOut, 1)[0] = Number(Boolean(info?.directory));
    return Number(Boolean(info));
  }

  async function readFile(path) {
    const stored = storedName(path);
    if (stored) return documents.get(stored);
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
  objc.on('NSFileManager', '-stringWithFileSystemRepresentation:length:', (_receiver, address, length) => {
    if (length > 4096) throw new MissingGuestService('iOS filesystem representation capacity');
    const name = length ? fileNameDecoder.decode(guest.bytes(address, length)) : '';
    return objc.autorelease(newString(name));
  });
  objc.on('NSFileManager', '-fileExistsAtPath:', (receiver, value) => fileExists(receiver, value, 0));
  objc.on('NSFileManager', '-fileExistsAtPath:isDirectory:', fileExists);
  objc.on('NSFileManager', '-attributesOfFileSystemForPath:error:', (_receiver, value, error) => {
    if (!statPath(normalizePath(objc.readString(value)))) {
      if (error) guest.writeWord(error, objc.autorelease(objc.newObject(objc.hostClass('NSError'), {
        domain: 'NSPOSIXErrorDomain', code: 2,
      })));
      return 0;
    }
    const used = [...documents.values()].reduce((sum, contents) => sum + contents.length, 0);
    return objc.autorelease(dictionary([
      ['NSFileSystemSize', SAVE_LIMIT],
      ['NSFileSystemFreeSize', Math.max(0, SAVE_LIMIT - used)],
    ]));
  });
  objc.on('NSFileManager', '-contentsOfDirectoryAtPath:error:', (_receiver, value, error) => {
    const path = normalizePath(objc.readString(value));
    const info = statPath(path);
    if (!info?.directory) {
      if (error) guest.writeWord(error, objc.autorelease(objc.newObject(objc.hostClass('NSError'), {
        domain: 'NSPOSIXErrorDomain', code: info ? 20 : 2,
      })));
      return 0;
    }
    const items = readDirectory(path).map(({ name }) => objc.stringObject(name));
    return objc.autorelease(initializeArray(objc.newObject(objc.hostClass('NSArray')), items));
  });
  objc.on('NSFileManager', '-createDirectoryAtPath:withIntermediateDirectories:attributes:error:',
    (_receiver, value, intermediate, stack) => {
      const path = normalizePath(objc.readString(value));
      const result = makeDirectory(path, Boolean(intermediate));
      if (!result || (result === 17 && intermediate)) return 1;
      const error = guest.readWord(stack + 4);
      if (error) guest.writeWord(error, objc.newObject(objc.hostClass('NSError'), {
        domain: 'NSPOSIXErrorDomain', code: result,
      }));
      return 0;
    });
  objc.on('NSFileManager', '-createFileAtPath:contents:attributes:', (_receiver, value, contents) => {
    const path = normalizePath(objc.readString(value));
    const name = storedName(path);
    const data = contents ? objc.objects.get(contents)?.data?.slice() : new Uint8Array();
    if (!name || name === DEFAULTS_FILE || !data || data.length > SAVE_LIMIT) return 0;
    return queueDocumentWrite(async () => {
      const parent = statPath(path.slice(0, path.lastIndexOf('/')));
      if (!parent?.directory || !parent.writable || statPath(path)?.directory) return 0;
      const updated = new Map(documents).set(name, data);
      try {
        if ([...updated.values()].some((value) => value.length)) await commitDocuments(updated);
        else encodeFiles(updated); // Track an empty marker during this session until there is save data.
      } catch {
        return 0;
      }
      documents.set(name, data);
      return 1;
    });
  });
  objc.on('NSFileManager', '-removeItemAtPath:error:', (_receiver, value, error) => {
    const path = objc.readString(value).replace(/\/+$/, '');
    const name = storedName(path);
    function fail(code) {
      if (error) guest.writeWord(error, objc.newObject(objc.hostClass('NSError'), { domain: 'NSCocoaErrorDomain', code }));
      return 0;
    }
    if (!name || name === DEFAULTS_FILE) return fail(4);
    return queueDocumentWrite(async () => {
      const entries = [...documents.keys()].filter((key) => key === name || key.startsWith(name + '/'));
      const folders = [...createdDirectories].filter((key) => key === path || key.startsWith(path + '/'));
      if (!entries.length && !folders.length) return fail(4);
      if (entries.length) {
        const updated = new Map(documents);
        entries.forEach((key) => updated.delete(key));
        if ([...documents.values()].some((value) => value.length)) {
          try { await commitDocuments(updated); } catch { return fail(512); }
        }
        entries.forEach((key) => documents.delete(key));
      }
      folders.forEach((key) => createdDirectories.delete(key));
      return 1;
    });
  });
  objc.on('NSKeyedUnarchiver', '+unarchiveObjectWithFile:', (_receiver, value) => {
    if (!value) return 0;
    const path = objc.readString(value);
    const name = storedName(path);
    const data = name ? documents.get(name) : undefined;
    if (!data?.length && !resources?.has(resources.bundleMember(path))) return 0;
    throw new MissingGuestService('UIKit keyed archive format');
  });
  objc.on('NSKeyedArchiver', '+archiveRootObject:toFile:', (_receiver, _root, value) => {
    const path = value && objc.readString(value);
    // Legacy analytics has no service in the offline environment. Its cache is optional.
    if (path && /^\/Documents\/\.?(?:flurry(?:Cache|Stored|Current|Sent|AdStateCallbacks)[^/]*|initialTimestamp\d+)\.archive$/.test(path)) return 0;
    if (path && /^\/Library\/Application Support\/FlurryFiles\/\.?flurry[^/]*\.archive$/.test(path)) return 0;
    throw new MissingGuestService('UIKit keyed archive format');
  });

  objc.on('NSBundle', '+mainBundle', () => bundleObject);
  objc.on('NSBundle', '-bundlePath', () => objc.stringObject(bundlePath));
  objc.on('NSBundle', '-resourcePath', () => objc.stringObject(bundlePath));
  objc.on('NSBundle', '-infoDictionary', infoDictionary);
  objc.on('NSBundle', '-bundleIdentifier', () => readInfoValue('CFBundleIdentifier'));
  objc.on('NSBundle', '-objectForInfoDictionaryKey:', (_receiver, key) => readInfoValue(objc.readString(key)));
  function fileUrl(receiver, path, directory = false) {
    return objc.newObject(receiver, { path: objc.readString(path), directory });
  }
  objc.on('NSURL', '+fileURLWithPath:', (receiver, path) => fileUrl(receiver, path));
  objc.on('NSURL', '+fileURLWithPath:isDirectory:', (receiver, path, directory) =>
    fileUrl(receiver, path, Boolean(directory)));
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
  objc.on('NSString', '-lastPathComponent', (receiver) => {
    const value = objc.readString(receiver);
    const path = value.replace(/\/+$/, '');
    if (!path) return objc.stringObject(value ? '/' : '');
    return objc.stringObject(path.slice(path.lastIndexOf('/') + 1));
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
  objc.on('NSMutableArray', '-removeObjectAtIndex:', (receiver, index) => {
    const { items } = objc.objects.get(receiver);
    if (index >= items.length) throw new MissingGuestService('UIKit array index');
    const [removed] = items.splice(index, 1);
    objc.release(removed);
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
  objc.on('NSArray', '-copyWithZone:', (receiver) => objc.retain(receiver));
  objc.on('NSMutableArray', '-copyWithZone:', (receiver) =>
    initializeArray(objc.newObject(objc.hostClass('NSArray')), [...objc.objects.get(receiver).items]));
  objc.on('NSArray', '-sortedArrayUsingSelector:', (receiver, selector, _unused, stack) => {
    const items = [...objc.objects.get(receiver).items];
    items.sort((left, right) => guest.callFromHost(objc.message, [left, selector, right], stack) | 0);
    return objc.autorelease(initializeArray(objc.newObject(objc.hostClass('NSArray')), items));
  });
  objc.on('NSArray', '-componentsJoinedByString:', (receiver, separator, _unused, stack) => {
    const selector = objc.cString('description');
    const parts = objc.objects.get(receiver).items.map((item) =>
      objc.readString(guest.callFromHost(objc.message, [item, selector], stack)));
    return newString(parts.join(objc.readString(separator)));
  });

  const calls = {
    _opendir([pointer]) {
      const path = pointer && normalizePath(guest.string(pointer));
      const info = path && statPath(path);
      if (!info?.directory || directories.size >= openCapacity) {
        fileError(!info ? 2 : !info.directory ? 20 : 24);
        return 0;
      }
      const handle = directoryBuffers.pop() ?? objc.allocate(1048);
      directories.set(handle, { entries: [
        { name: '.', directory: true }, { name: '..', directory: true }, ...readDirectory(path),
      ], cursor: 0 });
      return handle;
    },
    _readdir([handle]) {
      const directory = directories.get(handle);
      if (!directory) { fileError(9); return 0; }
      const item = directory.entries[directory.cursor++];
      if (!item) return 0;
      const name = new TextEncoder().encode(item.name);
      if (name.length >= 1024) throw new MissingGuestService('iOS directory name capacity');
      const bytes = guest.bytes(handle, 1048);
      const entry = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      bytes.fill(0);
      entry.setUint32(0, directory.cursor, true);
      entry.setUint32(8, directory.cursor, true);
      entry.setUint16(16, Math.ceil((22 + name.length) / 4) * 4, true);
      entry.setUint16(18, name.length, true);
      entry.setUint8(20, item.directory ? 4 : 8);
      bytes.set(name, 21);
      return handle;
    },
    _closedir([handle]) {
      if (!directories.delete(handle)) return fileError(9);
      directoryBuffers.push(handle);
      return 0;
    },
    _chdir([pointer]) {
      if (!pointer) return fileError(22);
      const path = normalizePath(guest.string(pointer));
      const info = statPath(path);
      if (!info?.directory) return fileError(info ? 20 : 2); // ENOTDIR or ENOENT
      cwd = path;
      return 0;
    },
    _getcwd([pointer, limit]) {
      const bytes = new TextEncoder().encode(cwd + '\0');
      if (!pointer || bytes.length > limit) {
        fileError(pointer ? 34 : 22);
        return 0;
      }
      guest.bytes(pointer, bytes.length).set(bytes);
      return pointer;
    },
    async _open([pointer, flags]) {
      if (!pointer) return fileError(22);
      if ((flags & ~0x01001f0f) !== 0) throw new MissingGuestService('_open');
      const access = flags & 3;
      if (access === 3) return fileError(22);
      const writing = access !== 0;
      const create = Boolean(flags & OPEN_CREATE);
      const truncate = writing && Boolean(flags & OPEN_TRUNCATE);
      const path = normalizePath(guest.string(pointer));
      if (descriptors.size >= openCapacity) return fileError(24); // EMFILE
      const info = statPath(path);
      if (!info && !create) return fileError(2);
      if (info?.directory) return fileError(21);
      if (info && create && (flags & OPEN_EXCLUSIVE)) return fileError(17);
      const name = storedName(path);
      if ((writing || create) && !name) return fileError(30);
      if (!info && !statPath(path.slice(0, path.lastIndexOf('/')))?.directory) return fileError(2);
      if (!info && documents.size >= FILE_LIMIT) return fileError(28);
      const asset = info && !info.writable && info.size > INLINE_FILE ? resources.bundleMember(path) : undefined;
      const bytes = truncate || !info ? new Uint8Array() : asset ? await stage(asset, info.size) : await readFile(path);
      if (!bytes) return fileError(2);
      if (descriptors.size >= openCapacity) {
        if (asset) await unstage(asset);
        return fileError(24);
      }
      let fd = 3;
      while (descriptors.has(fd)) fd++;
      descriptors.set(fd, { bytes, path, name, asset, offset: 0, revision: 0, writing, readable: access !== 1,
        append: Boolean(flags & OPEN_APPEND), dirty: Boolean(truncate || !info) });
      return fd;
    },
    _read([fd, destination, count]) {
      const entry = descriptors.get(fd);
      if (!entry?.readable) return fileError(9); // EBADF
      const size = entry.bytes.byteLength ?? entry.bytes.size;
      const length = Math.min(count, Math.max(0, size - entry.offset));
      if (!length) return 0;
      guest.bytes(destination, length);
      const start = entry.offset;
      entry.offset += length;
      if (entry.asset) return readStaged(entry, destination, start, length);
      guest.bytes(destination, length).set(entry.bytes.subarray(start, start + length));
      return length;
    },
    _write([fd, source, count]) {
      if (fd === 1 || fd === 2) {
        if (count) guest.bytes(source, count);
        return count;
      }
      const entry = descriptors.get(fd);
      if (!entry?.writing) return fileError(9);
      return !count || writeBytes(entry, source, count) ? count : fileError(28);
    },
    _fsync([fd]) {
      const entry = descriptors.get(fd);
      // Unreal syncs each 4 KiB block, even halfway through rewriting a Bloodline.
      // Keep those blocks on this descriptor until _close publishes one complete save.
      if (entry?.name === BLOODLINE_FILE && resources.game === 'infinity-blade-1') {
        return entry.failed ? fileError(28) : 0;
      }
      return entry ? flushStream(entry) : fileError(9);
    },
    _lseek([fd, low, high, origin]) {
      const entry = descriptors.get(fd);
      if (!entry || origin > 2) return int64Result(BigInt(fileError(entry ? 22 : 9)));
      const delta = BigInt.asIntN(64, (BigInt(high) << 32n) | BigInt(low));
      const size = entry.bytes.byteLength ?? entry.bytes.size;
      const target = BigInt([0, entry.offset, size][origin]) + delta;
      if (target < 0n || target > 0x7fffffffn) return int64Result(BigInt(fileError(22)));
      entry.offset = Number(target);
      return int64Result(target);
    },
    _close([fd]) {
      const entry = descriptors.get(fd);
      if (!entry) return fileError(9);
      descriptors.delete(fd);
      return entry.asset ? unstage(entry.asset).then(() => 0) : flushStream(entry);
    },
    _fstat([fd, destination]) {
      const entry = descriptors.get(fd);
      if (!entry) return fileError(9);
      return writeStat(destination, { ...statPath(entry.path), writable: Boolean(entry.name),
        size: entry.bytes.byteLength ?? entry.bytes.size });
    },
    _stat([pointer, destination]) {
      const info = pointer && statPath(normalizePath(guest.string(pointer)));
      return info ? writeStat(destination, info) : fileError(pointer ? 2 : 22);
    },
    _mkdir([pointer]) {
      if (!pointer) return fileError(22);
      const result = makeDirectory(normalizePath(guest.string(pointer)), false);
      return result ? fileError(result) : 0;
    },
    _access([pointer, mode]) {
      if (!pointer || mode & ~7) return fileError(22);
      const path = normalizePath(guest.string(pointer));
      const info = statPath(path);
      if (!info) return fileError(2); // ENOENT
      if ((mode & 2 && !info.writable) || (mode & 1 && !info.directory && !info.executable)) {
        return fileError(13); // EACCES
      }
      return 0;
    },
    _setxattr([pathAddress, nameAddress, data, size]) {
      const path = guest.string(pathAddress);
      const attribute = guest.string(nameAddress, 128);
      // The virtual application container is always local and excluded from iCloud.
      return storagePrefix(path) !== undefined && attribute === 'com.apple.MobileBackup' &&
        size === 1 && guest.bytes(data, 1)[0] === 1 ? 0 : -1;
    },
    _NSSearchPathForDirectoriesInDomains([directory, mask]) {
      const path = directory === 9 ? DOCUMENTS : directory === 14 ? APPLICATION_SUPPORT : undefined;
      const items = path && (mask & 1) ? [objc.stringObject(path)] : [];
      return objc.autorelease(initializeArray(objc.newObject(objc.hostClass('NSArray')), items));
    },
    async _fopen([pathPointer, modePointer]) {
      const path = normalizePath(guest.string(pathPointer));
      const mode = guest.string(modePointer, 8).replace('b', '');
      if (!/^[rwa]\+?$/.test(mode) || streams.size >= openCapacity) return 0;
      const stored = storedName(path);
      const name = stored ?? resources?.bundleMember(path);
      if (!name) return 0;
      const writing = mode[0] !== 'r' || mode.endsWith('+');
      const append = mode[0] === 'a';
      let bytes;
      if (stored) {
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
      streams.set(handle, { name, writing, append, bytes, revision: 0, offset: append ? bytes.length : 0,
        dirty: Boolean(stored && (mode[0] === 'w' || !documents.has(name))), readable: mode[0] === 'r' || mode.endsWith('+') });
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
      return writeBytes(stream, source, size * count) ? count : 0;
    },
    _fflush([handle]) {
      if (!handle) {
        const pending = [...streams.values()].filter((stream) => stream.failed || stream.dirty);
        if (!pending.length) return 0;
        return Promise.all(pending.map(flushStream)).then((results) => results.some(Boolean) ? 0xffffffff : 0);
      }
      if ([...standardStreams.values()].some((stream) => stream.handle === handle)) return 0;
      const stream = streams.get(handle);
      return stream ? flushStream(stream) : fileError(9);
    },
    _fclose([handle]) {
      const stream = streams.get(handle);
      if (!stream) return 0xffffffff;
      streams.delete(handle);
      return flushStream(stream);
    },
  };
  function resolve(name) {
    if (name === '___stdoutp' || name === '___stderrp') return standardStream(name);
    return Object.hasOwn(calls, name) ? guest.hostFunction(name, calls[name]) : undefined;
  }
  resolve.close = async () => {
    await documentWrites;
    if (!sessionFiles) return;
    try {
      await Promise.allSettled([...staged.values()].map(({ file }) => file));
      await (await sessionFiles).root.removeEntry(stageName, { recursive: true });
    } catch {}
  };
  return resolve;
}
