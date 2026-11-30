import { MissingGuestService } from './guest.mjs';

const NATIVE_HEAP = 0x71000000;
const HEAP_SIZE = 256 * 1024;
const JNI_1_4 = 0x00010004;

export function dexHasClass(dex) {
  const view = new DataView(dex.buffer, dex.byteOffset, dex.byteLength);
  const word = (at) => view.getUint32(at, true);
  if (dex.length < 112 || view.getUint32(0) !== 0x6465780a || word(32) !== dex.length ||
      word(36) !== 112 || word(40) !== 0x12345678) throw new Error('Invalid DEX header');

  function table(at, stride) {
    const count = word(at);
    const offset = word(at + 4);
    if (offset + count * stride > dex.length) throw new Error('Invalid DEX identifier table');
    return (index) => {
      if (index >= count) throw new Error('Invalid DEX identifier');
      return offset + index * stride;
    };
  }

  const strings = table(56, 4);
  const types = table(64, 4);
  const classes = table(96, 32);
  const count = word(96);
  return (name) => {
    const descriptor = 'L' + name + ';';
    for (let i = 0; i < count; i++) {
      let at = word(strings(word(types(word(classes(i))))));
      let length = 0;
      for (let shift = 0; shift < 35; shift += 7) {
        const byte = dex[at++];
        if (byte === undefined) throw new Error('Truncated DEX descriptor');
        length += (byte & 0x7f) * 2 ** shift;
        if (byte < 0x80) break;
        if (shift === 28) throw new Error('Invalid DEX descriptor length');
      }
      if (length !== descriptor.length || dex[at + length] !== 0) continue;
      let match = true;
      for (let j = 0; j < length; j++) {
        if (descriptor.charCodeAt(j) !== dex[at + j]) { match = false; break; }
      }
      if (match) return true;
    }
    return false;
  };
}

export function bindAndroidBootstrap(guest, hasClass) {
  guest.map(NATIVE_HEAP, HEAP_SIZE, true);
  let next = NATIVE_HEAP;
  const allocations = new Map();
  const reusable = new Map();
  const dataImports = new Map();
  const classes = new Map();
  const destructors = [];

  function allocate(size) {
    const aligned = Math.max(8, Math.ceil(size / 8) * 8);
    let address = reusable.get(aligned)?.pop();
    if (!address) {
      if (next + aligned > NATIVE_HEAP + HEAP_SIZE) throw new MissingGuestService('Android native heap');
      address = next;
      next += aligned;
    }
    allocations.set(address, aligned);
    return address;
  }

  function free(address) {
    if (address === 0) return 0;
    const size = allocations.get(address);
    if (!size) throw new MissingGuestService('Android free of unmanaged allocation');
    allocations.delete(address);
    if (!reusable.has(size)) reusable.set(size, []);
    reusable.get(size).push(address);
    return 0;
  }

  const vm = allocate(4);
  const vmTable = allocate(8 * 4);
  guest.writeWord(vm, vmTable);
  const env = allocate(4);
  const envTable = allocate(233 * 4);
  guest.writeWord(env, envTable);
  const canary = allocate(4);
  guest.writeWord(canary, crypto.getRandomValues(new Uint32Array(1))[0]);

  function findClass([currentEnv, namePointer]) {
    if (currentEnv !== env) throw new MissingGuestService('JNI environment');
    const name = guest.string(namePointer);
    if (!hasClass(name)) throw new MissingGuestService('JNI class ' + name);
    if (!classes.has(name)) classes.set(name, allocate(8));
    return classes.get(name);
  }

  const environment = new Map([
    [4, () => JNI_1_4],
    [6, findClass],
    [21, ([, reference]) => reference], // Stable class handles support global references during bootstrap.
    [22, () => 0],
    [23, () => 0],
  ]);
  for (let i = 4; i < 233; i++) {
    guest.writeWord(envTable + i * 4, guest.hostFunction('JNI slot ' + i, environment.get(i)));
  }
  for (let i = 3; i < 8; i++) {
    const getEnv = ([currentVm, result, version]) => {
      if (currentVm !== vm) throw new MissingGuestService('JNI virtual machine');
      if (![0x10001, 0x10002, JNI_1_4, 0x10006].includes(version)) return -3;
      guest.writeWord(result, env);
      return 0;
    };
    guest.writeWord(vmTable + i * 4, guest.hostFunction('JavaVM slot ' + i, i === 6 ? getEnv : undefined));
  }

  function copy([dest, source, length]) {
    guest.bytes(dest, length).set(guest.bytes(source, length));
    return dest;
  }

  const handlers = {
    __cxa_atexit(args) { destructors.push(args.slice(0, 3)); return 0; },
    malloc([size]) { return allocate(size); },
    calloc([count, size]) {
      const length = count * size;
      const address = allocate(length);
      guest.bytes(address, length).fill(0);
      return address;
    },
    free([address]) { return free(address); },
    memset([address, value, length]) { guest.bytes(address, length).fill(value); return address; },
    memcpy: copy,
    memmove: copy,
    strlen([address]) {
      for (let i = 0; i < 65536; i++) if (!guest.bytes(address + i, 1)[0]) return i;
      throw new MissingGuestService('Android native string limit');
    },
  };
  return {
    vm,
    unresolvedData: () => [...dataImports.keys()],
    resolve({ name, type, weak }) {
      if (name === '__stack_chk_guard') return canary;
      if (weak) return 0;
      if (type === 2) return guest.hostFunction(name, Object.hasOwn(handlers, name) ? handlers[name] : undefined);
      // Leave unresolved data unmapped so reads cannot silently consume fabricated values.
      if (!dataImports.has(name)) dataImports.set(name, 0x72000000 + dataImports.size * 0x1000);
      return dataImports.get(name);
    },
  };
}
