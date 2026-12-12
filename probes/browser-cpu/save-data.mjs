export const SAVE_LIMIT = 4 * 1024 * 1024;
export const FILE_LIMIT = 128;
export const BLOODLINE_FILE = 'SwordSave.bin';
const encode = new TextEncoder();
const decode = new TextDecoder('utf-8', { fatal: true });
const MAGIC = encode.encode('NEXIAS1\n');
const HEADER = MAGIC.length + 64 + 32;
export const BACKUP_LIMIT = HEADER + SAVE_LIMIT;
export const isPackageId = (id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);

export function member(path) {
  if (typeof path !== 'string' || path.length > 512 || !path ||
      !path.split('/').every((part) => part && part !== '.' && part !== '..' && !/[\\\0]/.test(part))) return undefined;
  return path;
}

export function decodeFiles(bytes) {
  const files = new Map();
  if (bytes === null || bytes === undefined) return files;
  if (!(bytes instanceof Uint8Array) || bytes.length < 4 || bytes.length > SAVE_LIMIT) {
    throw new Error('Invalid guest save data');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(0, true);
  let cursor = 4;
  if (count > FILE_LIMIT) throw new Error('Invalid guest save data');
  for (let index = 0; index < count; index++) {
    if (cursor + 6 > bytes.length) throw new Error('Invalid guest save data');
    const nameLength = view.getUint16(cursor, true);
    const size = view.getUint32(cursor + 2, true);
    cursor += 6;
    if (cursor + nameLength + size > bytes.length) throw new Error('Invalid guest save data');
    const name = member(decode.decode(bytes.subarray(cursor, cursor + nameLength)));
    cursor += nameLength;
    if (!name || files.has(name)) throw new Error('Invalid guest save data');
    files.set(name, bytes.slice(cursor, cursor + size));
    cursor += size;
  }
  if (cursor !== bytes.length) throw new Error('Invalid guest save data');
  return files;
}

export function encodeFiles(files) {
  const entries = [...files].map(([name, value]) => [encode.encode(name), value]);
  const total = entries.reduce((size, [name, value]) => size + 6 + name.length + value.length, 4);
  if (entries.length > FILE_LIMIT || total > SAVE_LIMIT) throw new RangeError('iOS save capacity');
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, entries.length, true);
  let cursor = 4;
  for (const [name, value] of entries) {
    view.setUint16(cursor, name.length, true);
    view.setUint32(cursor + 2, value.length, true);
    bytes.set(name, cursor + 6);
    bytes.set(value, cursor + 6 + name.length);
    cursor += 6 + name.length + value.length;
  }
  return bytes;
}

export async function snapshot(bytes, savedAt = Date.now()) {
  if (![...decodeFiles(bytes).values()].some((file) => file.length > 0)) throw new Error('Empty guest save');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return { bytes, hash, savedAt };
}

export function equalBytes(left, right) {
  return left instanceof Uint8Array && right instanceof Uint8Array && left.length === right.length &&
    left.every((byte, i) => byte === right[i]);
}

export async function checkedSnapshot(value) {
  if (!value) return null;
  try {
    if (value instanceof Uint8Array) return await snapshot(value, null);
    const savedAt = Number.isFinite(value.savedAt) && Math.abs(value.savedAt) <= 8.64e15 ? value.savedAt : null;
    const result = await snapshot(value.bytes, savedAt);
    return equalBytes(result.hash, value.hash) ? result : null;
  } catch {
    return null;
  }
}

export function encodeBackup(packageId, save) {
  if (!isPackageId(packageId)) throw new Error('Invalid package identifier');
  const bytes = new Uint8Array(HEADER + save.bytes.length);
  bytes.set(MAGIC);
  bytes.set(encode.encode(packageId), MAGIC.length);
  bytes.set(save.hash, MAGIC.length + 64);
  bytes.set(save.bytes, HEADER);
  return bytes;
}

export async function readBackup(file, packageId) {
  const error = new Error('Invalid Nexia save backup');
  if (file.size <= HEADER || file.size > BACKUP_LIMIT) throw error;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!equalBytes(bytes.subarray(0, MAGIC.length), MAGIC)) throw error;
  const savedPackage = decode.decode(bytes.subarray(MAGIC.length, MAGIC.length + 64));
  if (!isPackageId(savedPackage)) throw error;
  if (savedPackage !== packageId) throw new Error('This save backup belongs to a different game file.');
  const save = await snapshot(bytes.slice(HEADER));
  if (!equalBytes(save.hash, bytes.subarray(MAGIC.length + 64, HEADER))) throw error;
  return save;
}
