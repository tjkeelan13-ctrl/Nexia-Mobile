import { MissingGuestService } from './guest.mjs';

const NATIVE_HEAP = 0x71000000;
const HEAP_SIZE = 256 * 1024;
const JNI_1_4 = 0x00010004;
const wideClasses = ['alnum', 'alpha', 'blank', 'cntrl', 'digit', 'graph', 'lower', 'print', 'punct', 'space', 'upper', 'xdigit'];
const wideMasks = [7, 3, 128, 32, 4, 23, 2, 151, 16, 8, 1, 68];

function cLocaleClasses() {
  const table = new Uint8Array(257);
  for (let code = 0; code <= 127; code++) {
    const char = String.fromCharCode(code);
    let flags = 0;
    if (/[A-Z]/.test(char)) flags |= 1;
    if (/[a-z]/.test(char)) flags |= 2;
    if (/[0-9]/.test(char)) flags |= 4;
    if (/[\t-\r ]/.test(char)) flags |= 8;
    if (code > 32 && code < 127 && !(flags & 7)) flags |= 16;
    if (code < 32 || code === 127) flags |= 32;
    if (/[A-Fa-f]/.test(char)) flags |= 64;
    if (char === ' ') flags |= 128;
    table[code + 1] = flags;
  }
  return table;
}

function bindArmKernelHelpers(guest) {
  const page = 0xffff0000;
  guest.map(page, 4096, false);
  // Linux ARM calls this fixed user-mode entry for a 32-bit compare/exchange.
  // This runtime executes one guest thread, so no concurrent guest writer can run between these instructions.
  const code = [
    0xe5923000, // ldr r3, [r2]
    0xe1530000, // cmp r3, r0
    0x05821000, // streq r1, [r2]
    0x03a00000, // moveq r0, #0
    0x13a00001, // movne r0, #1
    0xe2703000, // rsbs r3, r0, #0 (carry set on success)
    0xe12fff1e, // bx lr
  ];
  code.forEach((word, index) => guest.writeWord(page + 0xfc0 + index * 4, word));
}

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
  bindArmKernelHelpers(guest);
  guest.map(NATIVE_HEAP, HEAP_SIZE, true);
  let next = NATIVE_HEAP;
  const allocations = new Map();
  const reusable = new Map();
  const dataImports = new Map();
  const classes = new Map();
  const destructors = [];
  const threadValues = new Map();
  const mutexDepth = new Map();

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
  const ctypeData = cLocaleClasses();
  const ctype = allocate(ctypeData.length);
  guest.bytes(ctype, ctypeData.length).set(ctypeData);
  const ctypePointer = allocate(4);
  guest.writeWord(ctypePointer, ctype);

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
    if (length) guest.bytes(dest, length).set(guest.bytes(source, length));
    return dest;
  }

  function compareStrings([left, right, limit = 65536]) {
    for (let i = 0; i < Math.min(limit, 65536); i++) {
      const a = guest.bytes(left + i, 1)[0];
      const b = guest.bytes(right + i, 1)[0];
      if (a !== b || !a) return a - b;
    }
    if (limit <= 65536) return 0;
    throw new MissingGuestService('Android native string limit');
  }

  const handlers = {
    __cxa_atexit(args) { destructors.push(args.slice(0, 3)); return 0; },
    pthread_once([control, initializer], stack) {
      const state = guest.readWord(control);
      if (state === 2) return 0;
      if (state !== 0) throw new MissingGuestService('Android pthread_once during initialization');
      guest.writeWord(control, 1);
      try {
        guest.callFromHost(initializer, [], stack);
        guest.writeWord(control, 2);
      } catch (error) {
        guest.writeWord(control, 0);
        throw error;
      }
      return 0;
    },
    pthread_key_create([address]) {
      for (let key = 1; key <= 128; key++) {
        if (threadValues.has(key)) continue;
        guest.writeWord(address, key);
        threadValues.set(key, 0);
        return 0;
      }
      return 11; // EAGAIN
    },
    pthread_key_delete: ([key]) => threadValues.delete(key) ? 0 : 22,
    pthread_getspecific: ([key]) => threadValues.get(key) ?? 0,
    pthread_setspecific([key, value]) {
      if (!threadValues.has(key)) return 22; // EINVAL
      threadValues.set(key, value);
      return 0;
    },
    pthread_mutex_init([address, attributes]) {
      const type = attributes ? guest.readWord(attributes) : 0;
      if (type > 2) throw new MissingGuestService('Android mutex attributes');
      guest.writeWord(address, type << 14);
      mutexDepth.delete(address);
      return 0;
    },
    pthread_mutex_lock([address]) {
      const type = (guest.readWord(address) >>> 14) & 3;
      const depth = mutexDepth.get(address) ?? 0;
      if (depth && type !== 1) {
        if (type === 2) return 35; // EDEADLK
        throw new MissingGuestService('Android concurrent mutex use');
      }
      mutexDepth.set(address, depth + 1);
      return 0;
    },
    pthread_mutex_unlock([address]) {
      const depth = mutexDepth.get(address);
      if (!depth) return 1; // EPERM
      if (depth === 1) mutexDepth.delete(address);
      else mutexDepth.set(address, depth - 1);
      return 0;
    },
    pthread_mutex_destroy: ([address]) => mutexDepth.has(address) ? 16 : 0,
    malloc([size]) { return allocate(size); },
    calloc([count, size]) {
      const length = count * size;
      const address = allocate(length);
      guest.bytes(address, length).fill(0);
      return address;
    },
    free([address]) { return free(address); },
    memset([address, value, length]) { if (length) guest.bytes(address, length).fill(value); return address; },
    memcpy: copy,
    memmove: copy,
    btowc: ([char]) => char < 128 ? char : 0xffffffff,
    wctob: ([char]) => char < 128 ? char : 0xffffffff,
    wctype: ([name]) => wideClasses.indexOf(guest.string(name)) + 1,
    iswctype([char, tag]) {
      if (char >= 128) return 0;
      const flags = ctypeData[char + 1];
      return Number(tag === 3 && char === 9 || Boolean(flags & wideMasks[tag - 1]));
    },
    strcmp: ([left, right]) => compareStrings([left, right, 0xffffffff]),
    strcoll: ([left, right]) => compareStrings([left, right, 0xffffffff]),
    strncmp: compareStrings,
    memcmp([left, right, length]) {
      if (!length) return 0;
      const a = guest.bytes(left, length);
      const b = guest.bytes(right, length);
      for (let i = 0; i < length; i++) if (a[i] !== b[i]) return a[i] - b[i];
      return 0;
    },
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
      if (name === '_ctype_') return ctypePointer;
      if (weak) return 0;
      if (type === 2) return guest.hostFunction(name, Object.hasOwn(handlers, name) ? handlers[name] : undefined);
      // Leave unresolved data unmapped so reads cannot silently consume fabricated values.
      if (!dataImports.has(name)) dataImports.set(name, 0x72000000 + dataImports.size * 0x1000);
      return dataImports.get(name);
    },
  };
}
