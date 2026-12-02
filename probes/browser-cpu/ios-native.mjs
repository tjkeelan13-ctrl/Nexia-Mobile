import { doubleResult, int64Result, MissingGuestService } from './guest.mjs';
import { bindIosCxx } from './ios-cxx.mjs';
import { floatFromWord, formatGuestString, wordFromFloat } from './ios-text.mjs';
import { bindIosTree } from './ios-tree.mjs';

const HEAP = 0x72000000;
const CAPACITY = 4 * 1024 * 1024;
const MD5_CONSTANTS = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000));
const MD5_SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const floatingWords = new DataView(new ArrayBuffer(8));
const STATIC_MUTEX_TYPES = new Map([[0x32aaaba7, 0], [0x32aaaba1, 1], [0x32aaaba2, 2]]);

function doubleFromWords(low, high) {
  floatingWords.setUint32(0, low, true);
  floatingWords.setUint32(4, high, true);
  return floatingWords.getFloat64(0, true);
}

function md5(input) {
  const bytes = new Uint8Array(Math.ceil((input.length + 9) / 64) * 64);
  bytes.set(input);
  bytes[input.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setBigUint64(bytes.length - 8, BigInt(input.length) * 8n, true);
  const digest = new Int32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
  for (let offset = 0; offset < bytes.length; offset += 64) {
    let [a, b, c, d] = digest;
    for (let i = 0; i < 64; i++) {
      const round = i >> 4;
      const mix = round === 0 ? (b & c) | (~b & d) : round === 1 ? (b & d) | (c & ~d)
        : round === 2 ? b ^ c ^ d : c ^ (b | ~d);
      const index = round === 0 ? i : round === 1 ? (5 * i + 1) % 16 : round === 2 ? (3 * i + 5) % 16 : (7 * i) % 16;
      const sum = a + mix + MD5_CONSTANTS[i] + view.getInt32(offset + index * 4, true);
      const shift = MD5_SHIFTS[round * 4 + i % 4];
      [a, b, c, d] = [d, (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0, b, c];
    }
    digest[0] += a;
    digest[1] += b;
    digest[2] += c;
    digest[3] += d;
  }
  return digest;
}

export function bindIosNative(guest, staticAllocate, heapCapacity = CAPACITY) {
  let initialized = false;
  const freeChunks = [{ address: HEAP, size: heapCapacity }];
  const live = new Map();
  let unwindContext = 0;
  let randomSeed = 1;
  let errno;
  let terminate = 0;
  let mainThread;
  const signalActions = new Map();
  const mutexAttributes = new Map();
  const mutexes = new Map();
  const threadValues = new Map();

  function mutex(address) {
    if (!address) return;
    const current = mutexes.get(address);
    if (current) return current;
    const type = STATIC_MUTEX_TYPES.get(guest.readWord(address));
    if (type === undefined) return;
    const lock = { type, depth: 0 };
    mutexes.set(address, lock);
    return lock;
  }

  function lockMutex(address, tryOnly) {
    const lock = mutex(address);
    if (!lock) return 22; // EINVAL
    if (lock.depth && lock.type !== 2) {
      if (tryOnly) return 16; // EBUSY
      if (lock.type === 1) return 11; // EDEADLK
      throw new MissingGuestService('iOS mutex wait');
    }
    lock.depth++;
    return 0;
  }

  function allocate(request) {
    if (!Number.isSafeInteger(request) || request > heapCapacity) {
      throw new MissingGuestService('iOS guest heap capacity', { allocationBytes: request });
    }
    if (!initialized) {
      guest.map(HEAP, heapCapacity, true);
      initialized = true;
    }
    const size = Math.max(8, Math.ceil(request / 8) * 8);
    const index = freeChunks.findIndex((chunk) => chunk.size >= size);
    if (index < 0) throw new MissingGuestService('iOS guest heap capacity', { allocationBytes: size });
    const chunk = freeChunks[index];
    const address = chunk.address;
    chunk.address += size;
    chunk.size -= size;
    if (!chunk.size) freeChunks.splice(index, 1);
    live.set(address, size);
    return address;
  }

  function release(address) {
    if (!address) return;
    const size = live.get(address);
    if (!size) throw new MissingGuestService('iOS deallocation of unknown pointer');
    live.delete(address);
    const nextIndex = freeChunks.findIndex((chunk) => chunk.address > address);
    const index = nextIndex < 0 ? freeChunks.length : nextIndex;
    const previous = freeChunks[index - 1];
    const next = freeChunks[index];
    if (previous && previous.address + previous.size === address) {
      previous.size += size;
      if (next && previous.address + previous.size === next.address) {
        previous.size += next.size;
        freeChunks.splice(index, 1);
      }
    } else if (next && address + size === next.address) {
      next.address = address;
      next.size += size;
    } else {
      freeChunks.splice(index, 0, { address, size });
    }
  }

  const allocateArgument = ([size]) => allocate(size);
  const releaseArgument = ([address]) => release(address);
  function copy([dest, source, size]) {
    if (size) guest.bytes(dest, size).set(guest.bytes(source, size));
    return dest;
  }
  function checkCopy(size, capacity) {
    if (size > capacity) throw new MissingGuestService('iOS checked copy bounds');
  }
  function cLength(address) {
    for (let length = 0; length < 16384; length++) {
      if (!guest.bytes(address + length, 1)[0]) return length;
    }
    throw new MissingGuestService('iOS string capacity');
  }
  function formattedBytes(format, argument) {
    return new TextEncoder().encode(formatGuestString(guest, guest.string(format), argument));
  }
  function writeCString(dest, bytes, available) {
    if (!available) return bytes.length;
    const count = Math.min(bytes.length, available - 1);
    const output = guest.bytes(dest, count + 1);
    output.set(bytes.subarray(0, count));
    output[count] = 0;
    return bytes.length;
  }
  async function digest(algorithm, [source, size, dest]) {
    if (size > CAPACITY) throw new MissingGuestService('iOS checksum capacity');
    const bytes = size ? guest.bytes(source, size).slice() : new Uint8Array();
    const hash = new Uint8Array(await crypto.subtle.digest(algorithm, bytes));
    guest.bytes(dest, hash.length).set(hash);
    return dest;
  }
  const functions = {
    __Znwm: allocateArgument, __Znam: allocateArgument, _malloc: allocateArgument,
    __ZdlPv: releaseArgument, __ZdaPv: releaseArgument, _free: releaseArgument,
    _calloc([count, size]) {
      const length = count * size;
      const address = allocate(length);
      guest.bytes(address, length).fill(0);
      return address;
    },
    _realloc([address, size]) {
      if (!address) return allocate(size);
      if (!size) {
        release(address);
        return 0;
      }
      const oldSize = live.get(address);
      if (!oldSize) throw new MissingGuestService('iOS reallocation of unknown pointer');
      if (size <= oldSize) return address;
      const next = allocate(size);
      copy([next, address, oldSize]);
      release(address);
      return next;
    },
    _memcpy: copy,
    _memmove: copy,
    ___memcpy_chk([dest, source, size, capacity]) {
      checkCopy(size, capacity);
      return copy([dest, source, size]);
    },
    ___strcpy_chk([dest, source, capacity]) {
      const size = cLength(source) + 1;
      checkCopy(size, capacity);
      return copy([dest, source, size]);
    },
    ___strcat_chk([dest, source, capacity]) {
      const offset = cLength(dest);
      const size = cLength(source) + 1;
      checkCopy(offset + size, capacity);
      copy([dest + offset, source, size]);
      return dest;
    },
    _memcmp([left, right, size]) {
      if (!size) return 0;
      const a = guest.bytes(left, size);
      const b = guest.bytes(right, size);
      for (let i = 0; i < size; i++) if (a[i] !== b[i]) return a[i] - b[i];
      return 0;
    },
    _strncmp([left, right, size]) {
      for (let i = 0; i < size; i++) {
        const a = guest.bytes(left + i, 1)[0];
        const b = guest.bytes(right + i, 1)[0];
        if (a !== b || !a) return a - b;
      }
      return 0;
    },
    _memset([address, value, size]) {
      if (size) guest.bytes(address, size).fill(value);
      return address;
    },
    _memset_pattern16([address, source, size]) {
      if (!size) return;
      const dest = guest.bytes(address, size);
      dest.set(guest.bytes(source, 16).subarray(0, size));
      for (let done = 16; done < size; done *= 2) dest.copyWithin(done, 0, Math.min(done, size - done));
    },
    _bzero([address, size]) { if (size) guest.bytes(address, size).fill(0); },
    _sprintf([dest, format, first, second], stack) {
      let index = 0;
      const registers = [first, second];
      const argument = () => index < registers.length ? registers[index++] : guest.readWord(stack + (index++ - 2) * 4);
      const bytes = formattedBytes(format, argument);
      return writeCString(dest, bytes, bytes.length + 1);
    },
    ___sprintf_chk([dest, _flag, capacity, format], stack) {
      let offset = stack;
      const bytes = formattedBytes(format, () => guest.readWord((offset += 4) - 4));
      checkCopy(bytes.length + 1, capacity);
      return writeCString(dest, bytes, capacity);
    },
    ___vsnprintf_chk([dest, available, _flag, capacity], stack) {
      checkCopy(available, capacity);
      const format = guest.readWord(stack);
      let offset = guest.readWord(stack + 4);
      return writeCString(dest, formattedBytes(format, () => guest.readWord((offset += 4) - 4)), available);
    },
    _time([address]) {
      const seconds = Math.floor(Date.now() / 1000);
      if (address) guest.writeWord(address, seconds);
      return seconds;
    },
    ___error: () => errno ??= allocate(4),
    _sysconf([name]) {
      if (name === 29) return 4096; // _SC_PAGESIZE for the ARMv7 guest
      throw new MissingGuestService('_sysconf');
    },
    _mmap([, size]) {
      throw new MissingGuestService('_mmap', { allocationBytes: size });
    },
    _pthread_self: () => mainThread ??= staticAllocate(4),
    _pthread_equal: ([a, b]) => Number(a === b),
    _pthread_main_np: () => 1,
    _pthread_mach_thread_np: ([thread]) => thread && thread === mainThread ? 1 : 0,
    _mach_thread_self: () => 1,
    _pthread_key_create([output]) {
      if (!output) return 22;
      if (threadValues.size === 512) return 35; // EAGAIN
      let key = 0;
      while (threadValues.has(key)) key++;
      guest.writeWord(output, key);
      threadValues.set(key, 0);
      return 0;
    },
    _pthread_key_delete: ([key]) => threadValues.delete(key) ? 0 : 22,
    _pthread_getspecific: ([key]) => threadValues.get(key) ?? 0,
    _pthread_setspecific([key, value]) {
      if (!threadValues.has(key)) return 22;
      threadValues.set(key, value);
      return 0;
    },
    _mach_absolute_time: () => int64Result(BigInt(Math.floor(performance.now() * 1e6))),
    _mach_timebase_info([info]) {
      if (!info) return 4; // KERN_INVALID_ARGUMENT
      guest.writeWord(info, 1);
      guest.writeWord(info + 4, 1);
      return 0;
    },
    _pthread_mutexattr_init([address]) {
      if (!address) return 22;
      guest.bytes(address, 4);
      mutexAttributes.set(address, 0);
      return 0;
    },
    _pthread_mutexattr_settype([address, type]) {
      if (type > 2 || !mutexAttributes.has(address)) return 22;
      mutexAttributes.set(address, type);
      return 0;
    },
    _pthread_mutexattr_destroy: ([address]) => mutexAttributes.delete(address) ? 0 : 22,
    _pthread_mutex_init([address, attributes]) {
      const type = attributes ? mutexAttributes.get(attributes) : 0;
      if (!address || type === undefined) return 22;
      guest.bytes(address, 4);
      mutexes.set(address, { type, depth: 0 });
      return 0;
    },
    _pthread_mutex_lock: ([address]) => lockMutex(address, false),
    _pthread_mutex_trylock: ([address]) => lockMutex(address, true),
    _pthread_mutex_unlock([address]) {
      const lock = mutex(address);
      if (!lock) return 22;
      if (!lock.depth) return 1; // EPERM
      lock.depth--;
      return 0;
    },
    _pthread_mutex_destroy([address]) {
      const lock = mutex(address);
      if (!lock) return 22;
      if (lock.depth) return 16;
      guest.writeWord(address, 0);
      mutexes.delete(address);
      return 0;
    },
    _sigaction([number, action, previous]) {
      if (number < 1 || number > 31 || number === 9 || number === 17) {
        errno ??= allocate(4);
        guest.writeWord(errno, 22); // EINVAL
        return -1;
      }
      const old = signalActions.get(number);
      const next = action ? guest.bytes(action, 12).slice() : undefined;
      if (previous) guest.bytes(previous, 12).set(old ?? new Uint8Array(12));
      if (next) signalActions.set(number, next);
      return 0;
    },
    __ZSt13set_terminatePFvvE([handler]) {
      const previous = terminate;
      terminate = handler;
      return previous;
    },
    __ZSt9terminatev(_args, stack) {
      if (terminate) guest.callFromHost(terminate, [], stack);
      throw new MissingGuestService('iOS guest C++ termination');
    },
    _if_nametoindex([name]) {
      // Legacy apps can query the isolated interface, which is always offline.
      if (name && guest.string(name, 64) === 'en0') return 1;
      errno ??= allocate(4);
      guest.writeWord(errno, 6); // ENXIO
      return 0;
    },
    _getifaddrs([output]) {
      if (!output) return -1;
      guest.writeWord(output, 0);
      return 0;
    },
    _freeifaddrs([list]) {
      if (list) throw new MissingGuestService('iOS network interface list');
    },
    _sysctl([query, count, output, size], stack) {
      const interfaceQuery = [4, 17, 0, 18, 3, 1]; // CTL_NET, PF_ROUTE, AF_LINK, NET_RT_IFLIST, en0
      if (!query || count !== interfaceQuery.length || !size || guest.readWord(stack) ||
          !interfaceQuery.every((value, i) => guest.readWord(query + i * 4) === value)) return -1;
      const headerSize = 112; // legacy ARMv7 if_msghdr
      const length = headerSize + 20;
      const capacity = output ? guest.readWord(size) : 0;
      guest.writeWord(size, length);
      if (!output) return 0;
      if (capacity < length) return -1;
      const bytes = guest.bytes(output, length);
      bytes.fill(0);
      const record = new DataView(bytes.buffer, bytes.byteOffset, length);
      record.setUint16(0, length, true);
      record.setUint8(2, 5); // RTM_VERSION
      record.setUint8(3, 14); // RTM_IFINFO
      record.setUint32(4, 16, true); // RTA_IFP
      record.setUint16(12, 1, true);
      // sockaddr_dl carries a local placeholder address without inspecting the host.
      bytes.set([17, 18, 1, 0, 6, 3, 6, 0, 101, 110, 48, 2, 0, 0, 0, 0, 0], headerSize);
      return 0;
    },
    _CC_MD5([source, size, dest]) {
      if (size > CAPACITY) throw new MissingGuestService('iOS checksum capacity');
      const bytes = size ? guest.bytes(source, size) : new Uint8Array();
      md5(bytes).forEach((word, i) => guest.writeWord(dest + i * 4, word));
      return dest;
    },
    _CC_SHA1: (args) => digest('SHA-1', args),
    _CC_SHA256: (args) => digest('SHA-256', args),
    async _CCCrypt([operation, algorithm, options, keyAddress], stack) {
      const [keyLength, ivAddress, inputAddress, inputLength, outputAddress, capacity, writtenAddress] =
        Array.from({ length: 7 }, (_, index) => guest.readWord(stack + index * 4));
      if (![16, 24, 32].includes(keyLength) || operation > 1 || !writtenAddress) return -4300;
      if (algorithm !== 0 || options > 1) return -4305;
      const padded = options === 1;
      const blockSize = 16;
      if ((operation === 1 || !padded) && inputLength % blockSize) return -4303;
      if (inputLength > CAPACITY || !keyAddress || (inputLength && !inputAddress)) return -4300;
      const subtle = globalThis.crypto?.subtle;
      if (!subtle) return -4305;
      const key = await subtle.importKey('raw', guest.bytes(keyAddress, keyLength).slice(), 'AES-CBC', false, ['encrypt', 'decrypt']);
      const iv = ivAddress ? guest.bytes(ivAddress, blockSize).slice() : new Uint8Array(blockSize);
      let input = inputLength ? guest.bytes(inputAddress, inputLength).slice() : new Uint8Array();
      const params = { name: 'AES-CBC', iv };
      if (operation === 1 && !padded) {
        // Web Crypto always removes padding. Append a valid padding block to raw CBC ciphertext.
        const tail = inputLength ? input.subarray(inputLength - blockSize) : iv;
        const padding = new Uint8Array(blockSize).fill(blockSize);
        const encrypted = await subtle.encrypt({ name: 'AES-CBC', iv: tail }, key, padding);
        const extended = new Uint8Array(inputLength + blockSize);
        extended.set(input);
        extended.set(new Uint8Array(encrypted, 0, blockSize), inputLength);
        input = extended;
      }
      let output;
      try {
        const result = await subtle[operation === 0 ? 'encrypt' : 'decrypt'](params, key, input);
        output = new Uint8Array(result, 0, operation === 0 && !padded ? inputLength : result.byteLength);
      } catch (error) {
        if (error.name !== 'OperationError') throw error;
        return -4304;
      }
      if (output.length > capacity) return -4301;
      if (output.length && !outputAddress) return -4300;
      if (output.length) guest.bytes(outputAddress, output.length).set(output);
      guest.writeWord(writtenAddress, output.length);
      return 0;
    },
    _sysctlbyname([name, output, size, write]) {
      const key = guest.string(name, 128);
      const value = key === 'hw.machine' ? 'iPhone4,1' : key === 'hw.model' ? 'N94AP' : undefined;
      if (write || !size || !value) return -1;
      const bytes = new TextEncoder().encode(value + '\0');
      if (output && guest.readWord(size) < bytes.length) return -1;
      if (output) guest.bytes(output, bytes.length).set(bytes);
      guest.writeWord(size, bytes.length);
      return 0;
    },
    _cosf: ([word]) => wordFromFloat(Math.cos(floatFromWord(word))),
    _sinf: ([word]) => wordFromFloat(Math.sin(floatFromWord(word))),
    _atanf: ([word]) => wordFromFloat(Math.atan(floatFromWord(word))),
    _powf: ([base, exponent]) => wordFromFloat(Math.pow(floatFromWord(base), floatFromWord(exponent))),
    _ceilf: ([word]) => wordFromFloat(Math.ceil(floatFromWord(word))),
    _floorf: ([word]) => wordFromFloat(Math.floor(floatFromWord(word))),
    _ceil: ([low, high]) => doubleResult(Math.ceil(doubleFromWords(low, high))),
    _floor: ([low, high]) => doubleResult(Math.floor(doubleFromWords(low, high))),
    _lround([low, high]) {
      const value = doubleFromWords(low, high);
      return Math.sign(value) * Math.round(Math.abs(value));
    },
    ___divsi3: ([a, b]) => Math.trunc((a | 0) / (b | 0)),
    ___modsi3: ([a, b]) => (a | 0) % (b | 0),
    ___floatdidf: ([low, high]) => doubleResult((high | 0) * 0x100000000 + low),
    ___floatundidf: ([low, high]) => doubleResult(high * 0x100000000 + low),
    _wcslen([address]) {
      for (let length = 0; length < 16384; length++) {
        if (guest.readWord(address + 4 * length) === 0) return length;
      }
      throw new MissingGuestService('iOS wide string capacity');
    },
    ___fixdfdi([low, high]) {
      const value = doubleFromWords(low, high);
      if (!Number.isFinite(value) || Math.abs(value) >= 2 ** 63) {
        return int64Result(high >>> 31 ? -(1n << 63n) : (1n << 63n) - 1n);
      }
      return int64Result(BigInt(Math.trunc(value)));
    },
    ___udivdi3([aLow, aHigh, bLow, bHigh]) {
      const a = (BigInt(aHigh) << 32n) | BigInt(aLow);
      const b = (BigInt(bHigh) << 32n) | BigInt(bLow);
      if (!b) throw new MissingGuestService('iOS division by zero');
      return int64Result(a / b);
    },
    _srand([seed]) { randomSeed = seed; },
    _rand() {
      // Darwin libc uses the Park–Miller generator with this seed for zero.
      randomSeed = ((randomSeed || 123459876) * 16807) % 2147483647;
      return randomSeed;
    },
    __Unwind_SjLj_Register([context]) {
      guest.writeWord(context, unwindContext);
      unwindContext = context;
    },
    __Unwind_SjLj_Unregister([context]) {
      if (unwindContext !== context) throw new MissingGuestService('iOS unwind context order');
      unwindContext = guest.readWord(context);
    },
  };
  const cxx = staticAllocate ? bindIosCxx(guest, allocate, release, staticAllocate) : undefined;
  const tree = bindIosTree(guest);
  return (name) => Object.hasOwn(functions, name) ? guest.hostFunction(name, functions[name]) : cxx?.(name) ?? tree(name);
}
