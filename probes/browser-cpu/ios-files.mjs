import { decodeFiles, encodeFiles, FILE_LIMIT, member, SAVE_LIMIT } from './save-data.mjs';

const BUNDLE = '/Application/Cartoon-Wars.app';
const DOCUMENTS = '/Documents';
export function iosResources(bundle, saveData = null, saves) {
  const bundlePath = bundle?.applicationPath ?? BUNDLE;
  return {
    bundlePath,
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
  const newString = (text) => objc.newObject(objc.hostClass('NSString'), { text });
  const openCapacity = 64;

  objc.on('NSBundle', '+mainBundle', () => bundleObject);
  objc.on('NSBundle', '-bundlePath', () => objc.stringObject(bundlePath));
  objc.on('NSBundle', '-resourcePath', () => objc.stringObject(bundlePath));
  objc.on('NSBundle', '-pathForResource:ofType:', (_receiver, name, extension) => {
    if (!name) return 0;
    const requested = objc.readString(name) + (extension ? '.' + objc.readString(extension) : '');
    return resources?.has(member(requested)) ? newString(bundlePath + '/' + requested) : 0;
  });
  objc.on('NSString', '-stringByAppendingPathComponent:', (receiver, component) => {
    const parent = objc.readString(receiver);
    const child = objc.readString(component);
    return newString(parent.replace(/\/+$/, '') + '/' + child.replace(/^\/+/, ''));
  });
  objc.on('NSArray', '-count', (receiver) => objc.objects.get(receiver).items.length);
  objc.on('NSArray', '-objectAtIndex:', (receiver, index) => {
    const item = objc.objects.get(receiver).items[index];
    if (!item) throw new MissingGuestService('UIKit array index');
    return item;
  });
  objc.on('NSArray', '-lastObject', (receiver) => objc.objects.get(receiver).items.at(-1) ?? 0);

  const calls = {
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
          if (!resources?.commit) encodeFiles(updated);
          else await resources.commit(updated);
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
