import { createGuest } from './guest.mjs';

const LOAD_BASE = 0x10000000;
const MAX_IMAGE_SIZE = 8 * 1024 * 1024;
const ANDROID_STACK_TOP = 0xfffefff0;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function need(condition, reason) {
  if (!condition) throw new Error(reason);
}

export function parseElf(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (at) => view.getUint32(at, true);
  const u16 = (at) => view.getUint16(at, true);
  need(bytes.length >= 52 && bytes.length <= MAX_IMAGE_SIZE && view.getUint32(0) === 0x7f454c46 &&
    view.getUint16(4) === 0x0101 && view.getUint8(6) === 1 &&
    u16(16) === 3 && u16(18) === 40 && u32(20) === 1, 'Expected a little-endian ARM32 ELF shared library');
  const headers = u32(28);
  const stride = u16(42);
  const count = u16(44);
  need(stride === 32 && count > 0 && count <= 64 && headers + count * stride <= bytes.length,
    'Invalid ELF program header table');
  const segments = [];
  let table;
  for (let at = headers; at < headers + count * stride; at += stride) {
    const type = u32(at);
    if (type !== 1 && type !== 2) continue;
    const start = u32(at + 4);
    const virtual = u32(at + 8);
    const fileLength = u32(at + 16);
    const length = u32(at + 20);
    need(start + fileLength <= bytes.length && fileLength <= length && virtual + length <= MAX_IMAGE_SIZE,
      'Invalid ELF segment bounds');
    if (type === 1 && length) {
      const flags = u32(at + 24);
      segments.push({
        address: LOAD_BASE + virtual, virtual, start, length, fileLength,
        writable: Boolean(flags & 2), executable: Boolean(flags & 1),
        contents: bytes.subarray(start, start + fileLength),
      });
    } else if (type === 2) {
      need(!table && fileLength % 8 === 0 && fileLength <= 4096, 'Invalid ELF dynamic table');
      table = { start, fileLength };
    }
  }
  segments.sort((a, b) => a.address - b.address);
  need(table && segments.length && segments.every((s, i) => !i ||
    segments[i - 1].address + segments[i - 1].length <= s.address), 'Missing or overlapping ELF segments');

  function fileOffset(address, size) {
    const segment = segments.find((s) => address >= s.virtual && address + size <= s.virtual + s.fileLength);
    need(segment, 'ELF dynamic entry points outside file-backed memory');
    return segment.start + address - segment.virtual;
  }

  const dynamic = new Map();
  const needed = [];
  let terminated = false;
  for (let offset = table.start; offset < table.start + table.fileLength; offset += 8) {
    const type = u32(offset);
    if (!type) {
      terminated = true;
      break;
    }
    if (type === 1) needed.push(u32(offset + 4));
    else dynamic.set(type, u32(offset + 4));
  }
  need(terminated && dynamic.get(11) === 16 && dynamic.has(4) && dynamic.has(5) &&
    dynamic.has(6) && dynamic.get(10) > 0, 'Missing ELF dynamic symbols or SysV hash');
  const strings = fileOffset(dynamic.get(5), dynamic.get(10));
  const stringEnd = strings + dynamic.get(10);
  function nameAt(offset) {
    need(strings + offset < stringEnd, 'Invalid ELF symbol name offset');
    const at = strings + offset;
    const end = bytes.indexOf(0, at);
    need(end >= at && end < stringEnd && end - at <= 4096, 'Unterminated ELF symbol name');
    return utf8.decode(bytes.subarray(at, end));
  }
  const symbolCount = u32(fileOffset(dynamic.get(4), 8) + 4);
  need(symbolCount > 0 && symbolCount <= 65536, 'Invalid ELF dynamic symbol count');
  const symbols = fileOffset(dynamic.get(6), symbolCount * 16);
  function symbol(index) {
    need(index < symbolCount, 'Invalid ELF relocation symbol');
    const at = symbols + index * 16;
    const info = view.getUint8(at + 12);
    return { name: nameAt(u32(at)), value: u32(at + 4), type: info & 15, weak: info >> 4 === 2, section: u16(at + 14) };
  }
  function findSymbol(name) {
    for (let i = 1; i < symbolCount; i++) {
      const value = symbol(i);
      if (value.section && value.name === name) return (LOAD_BASE + value.value) >>> 0;
    }
  }
  const relocations = [];
  for (const [addressTag, lengthTag] of [[17, 18], [23, 2]]) {
    const length = dynamic.get(lengthTag) ?? 0;
    if (!length) continue;
    const isPlt = addressTag === 23;
    need(length % 8 === 0 && length / 8 <= 65536 &&
      (isPlt ? dynamic.get(20) === 17 : dynamic.get(19) === 8), 'Unsupported ELF relocation format');
    const offset = fileOffset(dynamic.get(addressTag), length);
    relocations.push({ offset, length });
  }
  need(!dynamic.get(8) && !dynamic.get(35) && !dynamic.get(0x60000010),
    'Unsupported ELF RELA or packed relocations');
  const initAddress = dynamic.get(25) ?? 0;
  const initBytes = dynamic.get(27) ?? 0;
  need(initBytes % 4 === 0 && initBytes <= 4096, 'Invalid ELF initialization table');
  if (initBytes) fileOffset(initAddress, initBytes);
  function executableAddress(address) {
    const pc = (address & 0xfffffffe) >>> 0;
    return segments.some((s) => s.executable && pc >= s.address && pc < s.address + s.fileLength);
  }

  return {
    segments, dependencies: needed.map(nameAt), findSymbol, executableAddress,
    link(guest, resolve) {
      let fixed = 0;
      for (const { offset, length } of relocations) {
        for (let at = offset; at < offset + length; at += 8) {
          const address = LOAD_BASE + u32(at);
          const info = u32(at + 4);
          const operation = info & 255;
          if (operation === 0) continue;
          const segment = segments.find((s) => s.writable && address >= s.address && address + 4 <= s.address + s.length);
          need(segment, 'ELF relocation target is outside writable image memory');
          const addend = guest.readWord(address);
          let value;
          if (operation === 23) {
            need(info >>> 8 === 0, 'Invalid ARM relative relocation symbol');
            value = LOAD_BASE + addend;
          } else if ([2, 21, 22].includes(operation)) {
            const definition = symbol(info >>> 8);
            const target = definition.section
              ? (definition.section === 0xfff1 ? definition.value : LOAD_BASE + definition.value)
              : resolve(definition);
            need(Number.isInteger(target), 'Unresolved ELF data symbol ' + definition.name);
            value = target + (operation === 2 ? addend : 0);
          } else throw new Error('Unsupported ARM ELF relocation ' + operation);
          guest.writeWord(address, value >>> 0);
          fixed++;
        }
      }
      return fixed;
    },
    initializers(guest) {
      const init = dynamic.get(12);
      const pointers = init ? [LOAD_BASE + init] : [];
      for (let offset = 0; offset < initBytes; offset += 4) {
        const entry = guest.readWord(LOAD_BASE + initAddress + offset);
        if (entry && entry !== 0xffffffff) pointers.push(entry);
      }
      need(pointers.every(executableAddress), 'ELF initializer outside executable memory');
      return pointers;
    },
  };
}

export function runLinkedAndroid(wasm, image, bindServices) {
  const guest = createGuest(wasm, image.segments, undefined, ANDROID_STACK_TOP);
  try {
    const services = bindServices(guest);
    const relocations = image.link(guest, services.resolve);
    const initializers = image.initializers(guest);
    for (const [index, entry] of initializers.entries()) {
      const boot = guest.call(entry);
      if (boot.stop !== 'return') {
        return {
          relocations, initializers: initializers.length, completed: index, initializer: entry,
          unresolvedData: services.unresolvedData(), boot,
        };
      }
    }
    const onLoad = image.findSymbol('JNI_OnLoad');
    need(onLoad && image.executableAddress(onLoad), 'ELF engine has no valid JNI_OnLoad');
    return {
      relocations, initializers: initializers.length, completed: initializers.length,
      boot: guest.call(onLoad, [services.vm, 0]),
    };
  } finally {
    guest.close();
  }
}
