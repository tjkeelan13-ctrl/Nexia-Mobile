const ascii = new TextDecoder('utf-8', { fatal: true });
const utf16 = new TextDecoder('utf-16be', { fatal: true });
const MAX_OBJECTS = 16384;

export function parseBundlePlist(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  function check(ok) {
    if (!ok) throw new Error('Invalid binary property list');
  }
  function uint(offset, size, limit) {
    check(size > 0 && size <= 8 && offset >= 0 && offset + size <= limit);
    let result = 0;
    for (let i = 0; i < size; i++) result = result * 256 + bytes[offset + i];
    check(Number.isSafeInteger(result));
    return result;
  }
  const trailer = bytes.length - 32;
  check(trailer >= 8 && ascii.decode(bytes.subarray(0, 8)) === 'bplist00');
  const offsetSize = bytes[trailer + 6];
  const referenceSize = bytes[trailer + 7];
  const count = uint(trailer + 8, 8, bytes.length);
  const root = uint(trailer + 16, 8, bytes.length);
  const offsetTable = uint(trailer + 24, 8, bytes.length);
  check(count > 0 && count <= MAX_OBJECTS && offsetSize > 0 && offsetSize <= 8 &&
    referenceSize > 0 && referenceSize <= 8 && offsetTable >= 8 && offsetTable + count * offsetSize <= trailer);

  const readObjects = new Map();
  const pending = new Set();

  function object(index) {
    check(index < count && pending.size < 64 && !pending.has(index));
    if (readObjects.has(index)) return readObjects.get(index);
    pending.add(index);
    const offset = uint(offsetTable + offsetSize * index, offsetSize, trailer);
    check(offset >= 8 && offset < offsetTable);
    const tag = bytes[offset] >> 4;
    let size = bytes[offset] & 15;
    let cursor = offset + 1;
    if ([4, 5, 6, 10, 13].includes(tag) && size === 15) {
      check(cursor < offsetTable && (bytes[cursor] >> 4) === 1);
      const length = 2 ** (bytes[cursor++] & 15);
      size = uint(cursor, length, offsetTable);
      cursor += length;
    }
    let value;
    switch (tag) {
      case 0:
        check([0, 8, 9].includes(size));
        value = size === 0 ? null : size === 9;
        break;
      case 1: value = uint(cursor, 2 ** size, offsetTable); break;
      case 4:
      case 5:
      case 6: {
        const length = size * (tag === 6 ? 2 : 1);
        check(cursor + length <= offsetTable);
        const data = bytes.subarray(cursor, cursor + length);
        value = tag === 4 ? data : (tag === 5 ? ascii : utf16).decode(data);
        break;
      }
      case 10:
      case 13: {
        const width = referenceSize * size;
        check(size <= count && cursor + width * (tag === 13 ? 2 : 1) <= offsetTable);
        const ref = (at) => object(uint(at, referenceSize, offsetTable));
        if (tag === 10) {
          value = Array.from({ length: size }, (_, i) => ref(cursor + referenceSize * i));
        } else {
          value = Object.create(null);
          for (let i = 0; i < size; i++) {
            const indexOffset = cursor + referenceSize * i;
            const key = ref(indexOffset);
            check(typeof key === 'string' && !Object.hasOwn(value, key));
            value[key] = ref(indexOffset + width);
          }
        }
        break;
      }
      default: throw new Error('Unsupported bundle property type');
    }
    pending.delete(index);
    readObjects.set(index, value);
    return value;
  }
  const bundle = object(root);
  check(bundle && typeof bundle === 'object' && !Array.isArray(bundle) && !ArrayBuffer.isView(bundle));
  return bundle;
}
