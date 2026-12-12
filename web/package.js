import { parseBundlePlist } from '../probes/browser-cpu/plist.mjs';

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const MIB = 1024 * 1024;
export const MAX_LEGACY_ARCHIVE = 64 * MIB;
const MAX_ARCHIVE = 1024 * MIB;
const MAX_DIRECTORY = 2 * 1024 * 1024;
const MAX_MEMBER = 8 * MIB;
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit++) byte = (byte >>> 1) ^ ((byte & 1) ? 0xedb88320 : 0);
  return byte;
});
// Slicing by four keeps the ZIP integrity check streaming, even for large Unreal packages.
const advanceByte = (value) => (value >>> 8) ^ crcTable[value & 255];
const crc1 = crcTable.map(advanceByte);
const crc2 = crc1.map(advanceByte);
const crc3 = crc2.map(advanceByte);
const ENGINE = 'lib/armeabi/libgameDSO.so';
const titles = [
  { game: 'cartoon-wars-1', app: 'Cartoon-Wars', android: 'com.gamevil.cartoonwars.one.global' },
  { game: 'cartoon-wars-2', app: 'CW2', android: 'com.gamevil.cartoonwars.two.global' },
  { game: 'cartoon-wars-blade', app: 'CW_Blade' },
  { game: 'infinity-blade-1', app: 'SwordGame', bundleId: 'com.chairentertainment.birthright',
    maxArchive: MAX_ARCHIVE, maxExecutable: 32 * MIB },
];
const bundleRoot = ({ app }) => `Payload/${app}.app/`;
const decoder = new TextDecoder('utf-8', { fatal: true });

class PackageError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const requireZip = (condition, code = 'invalid-archive') => {
  if (!condition) throw new PackageError(code);
};

const read = async (file, start, size) => new DataView(
  await file.slice(start, start + size).arrayBuffer(),
);

function nameIn(view, offset, size) {
  return decoder.decode(new Uint8Array(view.buffer, view.byteOffset + offset, size));
}

async function inspectLocalHeaders(file) {
  let offset = 0;
  for (let records = 0; records < 4096 && offset + 30 <= file.size; records++) {
    const head = await read(file, offset, 30);
    if (head.getUint32(0, true) !== LOCAL) break;
    if (head.getUint16(6, true) & 8) break;
    const nameLength = head.getUint16(26, true);
    const start = offset + 30 + nameLength + head.getUint16(28, true);
    if (start > file.size) break;
    const name = nameIn(await read(file, offset + 30, nameLength), 0, nameLength);
    offset = start + head.getUint32(18, true);
    if (offset > file.size && titles.some((title) => name === bundleRoot(title) + title.app)) {
      return 'truncated-ios-executable';
    }
  }
  return 'missing-zip-directory';
}

async function directory(file) {
  const tail = await read(file, Math.max(0, file.size - 65557), 65557);
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) !== END || i + 22 + tail.getUint16(i + 20, true) !== tail.byteLength) continue;
    const count = tail.getUint16(i + 10, true);
    const size = tail.getUint32(i + 12, true);
    const offset = tail.getUint32(i + 16, true);
    requireZip(tail.getUint32(i + 4, true) === 0 && tail.getUint16(i + 8, true) === count);
    requireZip(count < 4096 && size <= MAX_DIRECTORY && offset + size === file.size - tail.byteLength + i);
    const data = await read(file, offset, size);
    const entries = new Map();
    let cursor = 0;
    for (let entry = 0; entry < count; entry++) {
      requireZip(cursor + 46 <= size && data.getUint32(cursor, true) === CENTRAL);
      const nameSize = data.getUint16(cursor + 28, true);
      const next = cursor + 46 + nameSize + data.getUint16(cursor + 30, true) + data.getUint16(cursor + 32, true);
      requireZip(next <= size);
      const name = nameIn(data, cursor + 46, nameSize);
      requireZip(!entries.has(name));
      entries.set(name, {
        offset: data.getUint32(cursor + 42, true),
        size: data.getUint32(cursor + 20, true),
        unpacked: data.getUint32(cursor + 24, true),
        crc: data.getUint32(cursor + 16, true),
        method: data.getUint16(cursor + 10, true),
        flags: data.getUint16(cursor + 8, true),
      });
      cursor = next;
    }
    requireZip(cursor === size);
    return { entries, offset };
  }
  throw new PackageError(await inspectLocalHeaders(file));
}

async function entryData(file, zip, name) {
  const entry = zip.entries.get(name);
  requireZip(entry && entry.offset + 30 <= zip.offset);
  const header = await read(file, entry.offset, 30);
  requireZip(header.getUint32(0, true) === LOCAL && entry.flags === header.getUint16(6, true) &&
    !(entry.flags & 1) && entry.method === header.getUint16(8, true));
  const nameSize = header.getUint16(26, true);
  const start = entry.offset + 30 + nameSize + header.getUint16(28, true);
  requireZip(start + entry.size <= zip.offset);
  requireZip(nameIn(await read(file, entry.offset + 30, nameSize), 0, nameSize) === name);
  requireZip(entry.method === 8 || (entry.method === 0 && entry.size === entry.unpacked));
  return { entry, data: file.slice(start, start + entry.size) };
}

function decompress(entry, data) {
  const stream = data.stream();
  return entry.method === 8 ? stream.pipeThrough(new DecompressionStream('deflate-raw')) : stream;
}

async function entryPrefix(file, zip, name, size) {
  const { entry, data } = await entryData(file, zip, name);
  requireZip(entry.unpacked >= size);
  if (entry.method === 0) return read(data, 0, size);
  const reader = decompress(entry, data).getReader();
  const bytes = new Uint8Array(size);
  let offset = 0;
  try {
    while (offset < size) {
      const { done, value } = await reader.read();
      requireZip(!done);
      const part = value.subarray(0, size - offset);
      bytes.set(part, offset);
      offset += part.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new DataView(bytes.buffer);
}

function androidManifest(view) {
  const uint16 = (offset) => view.getUint16(offset, true);
  const uint32 = (offset) => view.getUint32(offset, true);
  const strings = [];
  requireZip(view.byteLength >= 8 && uint16(0) === 3);
  const end = uint32(4);
  requireZip(end === view.byteLength);
  for (let offset = uint16(2); offset + 8 <= end;) {
    const type = uint16(offset);
    const headerSize = uint16(offset + 2);
    const size = uint32(offset + 4);
    requireZip(headerSize >= 8 && size >= headerSize && offset + size <= end);
    if (type === 1) {
      requireZip(headerSize >= 28);
      const count = uint32(offset + 8);
      const stringData = uint32(offset + 20);
      const utf8 = Boolean(uint32(offset + 16) & 256);
      requireZip(stringData >= headerSize + 4 * count && stringData <= size);
      for (let i = 0; i < count; i++) {
        let at = offset + stringData + uint32(offset + headerSize + i * 4);
        const limit = offset + size;
        const length = () => {
          requireZip(at + (utf8 ? 1 : 2) <= limit);
          const first = utf8 ? view.getUint8(at++) : uint16(at);
          if (!utf8) at += 2;
          const mask = utf8 ? 128 : 32768;
          if (!(first & mask)) return first;
          requireZip(at + (utf8 ? 1 : 2) <= limit);
          if (utf8) return ((first & 127) << 8) | view.getUint8(at++);
          const value = ((first & 32767) * 65536) + uint16(at);
          at += 2;
          return value;
        };
        const utf16Length = length();
        const bytes = utf8 ? length() : utf16Length * 2;
        requireZip(at + bytes <= limit);
        const encoding = utf8 ? 'utf-8' : 'utf-16le';
        strings.push(new TextDecoder(encoding).decode(new Uint8Array(view.buffer, at, bytes)));
      }
    }
    if (type === 0x102) {
      const tag = offset + headerSize;
      requireZip(tag + 20 <= offset + size && strings[uint32(tag + 4)] === 'manifest');
      const stride = uint16(tag + 10);
      const count = uint16(tag + 12);
      const attributes = tag + uint16(tag + 8);
      requireZip(stride >= 20 && attributes >= tag + 20 && attributes + stride * count <= offset + size);
      const values = {};
      for (let i = 0; i < count; i++) {
        const attribute = attributes + stride * i;
        const name = strings[uint32(attribute + 4)];
        if (name === 'package' || name === 'versionName') {
          const index = uint32(attribute + 8);
          values[name] = strings[index === 0xffffffff ? uint32(attribute + 16) : index];
        }
      }
      return values;
    }
    offset += size;
  }
  throw new PackageError('invalid-archive');
}

async function iosEngine(file, zip, name, maxExecutable = MAX_MEMBER) {
  const executableSize = zip.entries.get(name).unpacked;
  requireZip(executableSize <= maxExecutable, 'unsupported-engine');
  const header = await entryPrefix(file, zip, name, 8);
  let slice = { offset: 0, size: executableSize };
  if (header.getUint32(0, true) !== 0xfeedface) {
    requireZip(header.getUint32(0) === 0xcafebabe, 'unsupported-engine');
    const count = header.getUint32(4);
    requireZip(count > 0 && count <= 16, 'unsupported-engine');
    const tableEnd = 8 + count * 20;
    const table = await entryPrefix(file, zip, name, tableEnd);
    slice = undefined;
    for (let i = 0; i < count; i++) {
      const record = 8 + i * 20;
      const offset = table.getUint32(record + 8);
      const size = table.getUint32(record + 12);
      requireZip(offset >= tableEnd && size >= 28 && offset + size <= executableSize);
      const priority = [9, 11, 6, 0].indexOf(table.getUint32(record + 4) & 0xffffff);
      if (table.getUint32(record) === 12 && priority >= 0 && (!slice || priority < slice.priority)) {
        slice = { offset, size, priority };
      }
    }
  }
  requireZip(slice?.size >= 28, 'unsupported-engine');
  const mach = await entryPrefix(file, zip, name, slice.offset + 28);
  requireZip(mach.getUint32(slice.offset, true) === 0xfeedface && mach.getUint32(slice.offset + 4, true) === 12, 'unsupported-engine');
  const commands = mach.getUint32(slice.offset + 16, true);
  const size = mach.getUint32(slice.offset + 20, true);
  requireZip(commands <= 256 && size <= 64 * 1024 && 28 + size <= slice.size, 'unsupported-engine');
  const end = slice.offset + 28 + size;
  const table = size ? await entryPrefix(file, zip, name, end) : mach;
  let offset = slice.offset + 28;
  let encrypted = false;
  for (let i = 0; i < commands; i++) {
    requireZip(offset + 8 <= end, 'unsupported-engine');
    const command = table.getUint32(offset, true);
    const length = table.getUint32(offset + 4, true);
    requireZip(length >= 8 && length % 4 === 0 && offset + length <= end, 'unsupported-engine');
    if (command === 0x21) {
      requireZip(length === 20, 'unsupported-engine');
      encrypted ||= table.getUint32(offset + 16, true) !== 0;
    }
    offset += length;
  }
  requireZip(offset === end, 'unsupported-engine');
  return encrypted;
}

async function iosTitle(file, zip) {
  const profiles = titles.filter((title) => zip.entries.has(bundleRoot(title) + 'Info.plist') &&
    zip.entries.has(bundleRoot(title) + title.app));
  if (profiles.length !== 1) return undefined;
  const title = profiles[0];
  requireZip(file.size <= (title.maxArchive ?? MAX_LEGACY_ARCHIVE), 'archive-size');
  if (!title.bundleId) return title;
  const bytes = await checkedMember(file, zip, bundleRoot(title) + 'Info.plist', 1, 256 * 1024);
  const info = parseBundlePlist(bytes);
  if (info.CFBundleIdentifier !== title.bundleId || info.CFBundleExecutable !== title.app) return undefined;
  const version = info.CFBundleShortVersionString;
  return { ...title, version: typeof version === 'string' && /^\d+(\.\d+){1,3}$/.test(version) ? version : null };
}

export function gameName(game) {
  if (game === 'infinity-blade-1') return 'Infinity Blade I';
  if (game === 'cartoon-wars-blade') return 'Cartoon Wars Blade';
  return game === 'cartoon-wars-2' ? 'Cartoon Wars 2' : 'Cartoon Wars 1';
}

export async function inspectPackage(file) {
  try {
    requireZip(file.size >= 30 && file.size <= MAX_ARCHIVE, 'archive-size');
    const zip = await directory(file);
    if (zip.entries.has('AndroidManifest.xml') && zip.entries.has('classes.dex') && zip.entries.has(ENGINE)) {
      requireZip(file.size <= MAX_LEGACY_ARCHIVE, 'archive-size');
      const size = zip.entries.get('AndroidManifest.xml').unpacked;
      requireZip(size <= 256 * 1024);
      const manifest = androidManifest(await entryPrefix(file, zip, 'AndroidManifest.xml', size));
      const title = titles.find(({ android }) => android && android === manifest.package);
      requireZip(title, 'unsupported-package');
      const elf = await entryPrefix(file, zip, ENGINE, 20);
      requireZip(elf.getUint32(0) === 0x7f454c46 && elf.getUint16(4) === 0x0101 &&
        elf.getUint16(16, true) === 3 && elf.getUint16(18, true) === 40, 'unsupported-engine');
      return { kind: 'apk', game: title.game, architecture: 'ARM32',
        version: /^\d+(\.\d+){1,3}$/.test(manifest.versionName) ? manifest.versionName : null };
    }
    const title = await iosTitle(file, zip);
    if (title) {
      const encrypted = await iosEngine(file, zip, bundleRoot(title) + title.app, title.maxExecutable);
      return { kind: 'ipa', game: title.game, architecture: 'ARM32', version: title.version ?? null,
        ...(encrypted ? { encrypted } : {}) };
    }
    throw new PackageError('unsupported-package');
  } catch (error) {
    if (error instanceof PackageError) throw error;
    throw new PackageError('invalid-archive');
  }
}

export async function fingerprint(file, destination) {
  const [{ sha256 }, { bytesToHex }] = await Promise.all([
    import('@noble/hashes/sha2.js'), import('@noble/hashes/utils.js'),
  ]);
  const hash = sha256.create();
  for (let start = 0; start < file.size; start += MIB) {
    const bytes = new Uint8Array(await file.slice(start, start + MIB).arrayBuffer());
    // Overlap the write with SHA-256, keeping at most one chunk in flight.
    const pending = destination?.write(bytes);
    hash.update(bytes);
    if (pending) await pending;
  }
  return bytesToHex(hash.digest());
}

async function checkedMember(file, zip, name, minimum = 1, maximum = MAX_MEMBER) {
  const entry = zip.entries.get(name);
  requireZip(entry, 'unsupported-package');
  requireZip(entry.unpacked >= minimum && entry.unpacked <= maximum, 'unsupported-engine');
  const contents = new Uint8Array((await entryPrefix(file, zip, name, entry.unpacked)).buffer);
  const crc = updateCrc(0xffffffff, contents);
  requireZip((~crc >>> 0) === entry.crc);
  return contents;
}

function updateCrc(crc, contents) {
  const view = new DataView(contents.buffer, contents.byteOffset, contents.byteLength);
  let i = 0;
  for (; i + 4 <= contents.length; i += 4) {
    const word = crc ^ view.getUint32(i, true);
    crc = crc3[word & 255] ^ crc2[(word >>> 8) & 255] ^ crc1[(word >>> 16) & 255] ^ crcTable[word >>> 24];
  }
  for (; i < contents.length; i++) crc = advanceByte(crc ^ contents[i]);
  return crc;
}

async function streamMember(file, zip, path) {
  const { entry, data } = await entryData(file, zip, path);
  requireZip(entry.unpacked <= 128 * MIB, 'unsupported-engine');
  let size = 0;
  let crc = 0xffffffff;
  return decompress(entry, data).pipeThrough(new TransformStream({
    transform(chunk, controller) {
      size += chunk.length;
      requireZip(size <= entry.unpacked);
      crc = updateCrc(crc, chunk);
      controller.enqueue(chunk);
    },
    flush() { requireZip(size === entry.unpacked && (~crc >>> 0) === entry.crc); },
  }));
}

export async function openIosBundle(file) {
  requireZip(file.size >= 30 && file.size <= MAX_ARCHIVE, 'archive-size');
  const zip = await directory(file);
  const title = await iosTitle(file, zip);
  requireZip(title, 'unsupported-package');
  const root = bundleRoot(title);
  function memberPath(name) {
    requireZip(typeof name === 'string' && name.split('/').every((part) =>
      part && part !== '.' && part !== '..' && !part.includes('\\')), 'unsupported-package');
    return root + name;
  }
  return {
    game: title.game,
    applicationPath: `/Application/${title.app}.app`,
    executable: title.app,
    has: (name) => zip.entries.has(root + name),
    stat(name) {
      const path = root + name;
      const entry = zip.entries.get(path);
      if (entry && !path.endsWith('/')) return { size: entry.unpacked, directory: false };
      const prefix = path.endsWith('/') ? path : path + '/';
      if (entry || [...zip.entries.keys()].some((name) => name.startsWith(prefix))) return { size: 0, directory: true };
    },
    list(name) {
      const prefix = root + (name ? name + '/' : '');
      const children = new Map();
      for (const path of zip.entries.keys()) {
        if (!path.startsWith(prefix)) continue;
        const relative = path.slice(prefix.length);
        const separator = relative.indexOf('/');
        const child = separator < 0 ? relative : relative.slice(0, separator);
        if (child) children.set(child, separator >= 0);
      }
      return [...children].map(([name, directory]) => ({ name, directory }));
    },
    read(name, minimum = 1) {
      return checkedMember(file, zip, memberPath(name), minimum, name === title.app ? title.maxExecutable : undefined);
    },
    stream: (name) => streamMember(file, zip, memberPath(name)),
  };
}

export async function readIosExecutable(file) {
  const bundle = await openIosBundle(file);
  return bundle.read(bundle.executable, 28);
}

export async function readAndroidEngine(file) {
  requireZip(file.size >= 30 && file.size <= MAX_LEGACY_ARCHIVE, 'archive-size');
  const zip = await directory(file);
  const metadata = zip.entries.get('AndroidManifest.xml');
  requireZip(metadata && metadata.unpacked <= 256 * 1024, 'unsupported-package');
  const manifest = androidManifest(await entryPrefix(file, zip, 'AndroidManifest.xml', metadata.unpacked));
  requireZip(titles.some(({ android }) => android && android === manifest.package), 'unsupported-package');
  const elf = await checkedMember(file, zip, ENGINE, 52);
  const dex = await checkedMember(file, zip, 'classes.dex', 112);
  return { elf, dex };
}
