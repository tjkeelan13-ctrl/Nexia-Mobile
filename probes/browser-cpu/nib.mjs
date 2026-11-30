const utf8 = new TextDecoder('utf-8', { fatal: true });
const MAX_ITEMS = 32768;

function requireArchive(condition, reason) {
  if (!condition) throw new Error(reason);
}

export function parseNib(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  requireArchive(bytes.length >= 50 && utf8.decode(bytes.subarray(0, 10)) === 'NIBArchive' &&
    view.getUint32(10, true) === 1, 'Unsupported UIKit NIB archive');
  const tables = Array.from({ length: 4 }, (_, index) => ({
    count: view.getUint32(18 + index * 8, true),
    start: view.getUint32(22 + index * 8, true),
  }));
  requireArchive(tables[0].start === 50 && tables.every(({ count, start }, i) =>
    count <= MAX_ITEMS && start <= bytes.length && (!i || tables[i - 1].start <= start)),
  'Invalid NIB archive tables');

  function readTable(index, record) {
    const { count, start } = tables[index];
    const end = tables[index + 1]?.start ?? bytes.length;
    let cursor = start;
    function take(size) {
      requireArchive(cursor + size <= end, 'Truncated NIB archive record');
      const offset = cursor;
      cursor += size;
      return offset;
    }
    function integer() {
      let total = 0;
      for (let i = 0; i < 5; i++) {
        const byte = view.getUint8(take(1));
        total += (byte & 127) * 128 ** i;
        if (byte & 128) {
          requireArchive(total <= 0xffffffff, 'Oversized NIB archive integer');
          return total;
        }
      }
      throw new Error('Unterminated NIB archive integer');
    }
    const reader = {
      data(length) {
        const offset = take(length);
        return bytes.subarray(offset, offset + length);
      },
      integer,
      take,
    };
    const values = Array.from({ length: count }, () => record(reader));
    requireArchive(cursor === end, 'Invalid NIB archive table length');
    return values;
  }

  const objects = readTable(0, (r) => [r.integer(), r.integer(), r.integer()]);
  const keys = readTable(1, (r) => utf8.decode(r.data(r.integer())));
  const values = readTable(2, (r) => {
    const key = keys[r.integer()];
    requireArchive(key !== undefined, 'Invalid NIB archive key reference');
    const type = view.getUint8(r.take(1));
    let value;
    switch (type) {
      case 0: value = view.getInt8(r.take(1)); break;
      case 1: value = view.getInt16(r.take(2), true); break;
      case 2: value = view.getInt32(r.take(4), true); break;
      case 3: value = view.getBigInt64(r.take(8), true); break;
      case 4: value = false; break;
      case 5: value = true; break;
      case 6: value = view.getFloat32(r.take(4), true); break;
      case 7: value = view.getFloat64(r.take(8), true); break;
      case 8: value = r.data(r.integer()); break;
      case 9: value = null; break;
      case 10: {
        const index = view.getUint32(r.take(4), true);
        requireArchive(index < objects.length, 'Invalid NIB archive object reference');
        value = { index };
        break;
      }
      default: throw new Error('Unsupported NIB archive value type');
    }
    return [key, value];
  });
  const classes = readTable(3, (r) => {
    const size = r.integer();
    const fallbackCount = r.integer();
    requireArchive(size > 1 && fallbackCount <= 64, 'Invalid NIB archive class name');
    r.take(fallbackCount * 4);
    const name = r.data(size);
    requireArchive(name.at(-1) === 0, 'Unterminated NIB archive class name');
    return utf8.decode(name.subarray(0, -1));
  });

  return objects.map(([classIndex, first, count]) => {
    requireArchive(classIndex < classes.length && first + count <= values.length, 'Invalid NIB archive object table');
    return { className: classes[classIndex], values: values.slice(first, first + count) };
  });
}
