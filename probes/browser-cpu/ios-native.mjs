import { doubleResult, int64Result, MissingGuestService } from './guest.mjs';
import { bindIosCxx } from './ios-cxx.mjs';
import { floatFromWord, formatGuestString, wordFromFloat } from './ios-text.mjs';
import { bindIosTree } from './ios-tree.mjs';

const HEAP = 0x72000000;
const CAPACITY = 4 * 1024 * 1024;
const STRING_LIMIT = 16384;
const PAGE_SIZE = 4096;
const MMAP_START = 0x60000000;
const MMAP_END = 0x70000000;
const HOST_PORT = 2;
const TASK_PORT = 3;
const GUEST_HOSTNAME = new TextEncoder().encode('localhost\0');
const MD5_CONSTANTS = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000));
const MD5_SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const floatingWords = new DataView(new ArrayBuffer(8));
const STATIC_MUTEX_TYPES = new Map([[0x32aaaba7, 0], [0x32aaaba1, 1], [0x32aaaba2, 2]]);
// Service numbers match register_native_service in probe.rs.
const NATIVE_SERVICES = new Map([
  ['_memcpy', 0], ['_memmove', 0], ['_memset', 1], ['_bzero', 2],
  ['___toupper', 3], ['___tolower', 4], ['___divsi3', 5], ['___udivsi3', 6],
  ['_pthread_mutex_lock', 7], ['_pthread_mutex_trylock', 7], ['_pthread_mutex_unlock', 8],
  ['_sinf', 9], ['_cosf', 10], ['_atan2f', 11], ['_roundf', 12], ['_floorf', 13],
  ['_strlen', 14], ['_wcslen', 15], ['_strcasecmp', 16], ['_wcsstr', 17], ['_strcmp', 18], ['_strcpy', 19],
  ['_ldexp', 20], ['_powf', 21], ['_acosf', 22], ['_strncpy', 23], ['_memcmp', 24],
]);

function doubleFromWords(low, high) {
  floatingWords.setUint32(0, low, true);
  floatingWords.setUint32(4, high, true);
  return floatingWords.getFloat64(0, true);
}

function roundAwayFromZero(value) {
  return Math.sign(value) * Math.round(Math.abs(value));
}

function scaleBinary(value, exponent) {
  if (!value || !Number.isFinite(value)) return value;
  // Keep the multiplier finite and avoid premature rounding into subnormals.
  while (exponent > 1023) {
    value *= 2 ** 1023;
    if (!Number.isFinite(value)) return value;
    exponent -= 1023;
  }
  while (exponent < -1022) {
    value *= 2 ** -969;
    if (!value) return value;
    exponent += 969;
  }
  return value * 2 ** exponent;
}

function splitBinaryFraction(value) {
  if (!value || !Number.isFinite(value)) return [value, 0];
  const subnormal = Math.abs(value) < 2 ** -1022;
  floatingWords.setFloat64(0, subnormal ? value * 2 ** 54 : value, true);
  const upper = floatingWords.getUint32(4, true);
  const power = ((upper >>> 20) & 0x7ff) - 1022 - (subnormal ? 54 : 0);
  floatingWords.setUint32(4, (upper & 0x800fffff) | 0x3fe00000, true);
  return [floatingWords.getFloat64(0, true), power];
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
  const unwindContexts = new Map();
  guest.onThreadExit((thread) => unwindContexts.delete(thread));
  let randomSeed = 1;
  const errorAddresses = new Map();
  const timeZoneNames = new Map();
  let terminate = 0;
  let taskPort;
  const signalActions = new Map();
  const validSignal = (number) => number >= 1 && number <= 31 && number !== 9 && number !== 17;
  const mutexAttributes = new Map();
  const mutexes = new Map();
  const threadValues = new Map();
  const threadAttrs = new Map();
  const pthreads = new Map();
  const pthreadIds = new Map();
  const conditions = new Map();
  const pendingTimers = new Set();
  const spinWaiters = new Map();
  const mappings = [];
  const pageLength = (size) => Math.ceil(size / PAGE_SIZE) * PAGE_SIZE;
  function errnoAddress() {
    const thread = guest.currentThread;
    let address = errorAddresses.get(thread);
    if (address === undefined) {
      address = staticAllocate(4);
      guest.writeWord(address, 0);
      errorAddresses.set(thread, address);
    }
    return address;
  }
  function setErrno(code) {
    guest.writeWord(errnoAddress(), code);
  }
  function posixError(code) {
    setErrno(code);
    return -1;
  }
  async function transformZlib([destination, lengthPointer, source, inputLength], compress) {
    if (!lengthPointer || (!source && inputLength)) return -2; // Z_STREAM_ERROR
    const capacity = guest.readWord(lengthPointer);
    if (capacity) guest.bytes(destination, capacity);
    const input = inputLength ? guest.bytes(source, inputLength).slice() : new Uint8Array();
    const Transform = compress ? globalThis.CompressionStream : globalThis.DecompressionStream;
    if (!Transform) throw new MissingGuestService('iOS zlib stream');
    const reader = new Blob([input]).stream().pipeThrough(new Transform('deflate')).getReader();
    let written = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.length > capacity - written) {
          await reader.cancel();
          return -5; // Z_BUF_ERROR
        }
        if (value.length) guest.bytes(destination + written, value.length).set(value);
        written += value.length;
      }
    } catch {
      return compress ? -2 : -3; // Z_STREAM_ERROR or Z_DATA_ERROR
    } finally {
      reader.releaseLock();
    }
    guest.writeWord(lengthPointer, written);
    return 0;
  }
  function sleep(milliseconds) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { pendingTimers.delete(timer); resolve(0); }, milliseconds);
      pendingTimers.add(timer);
    });
  }
  function compareAndSwap([old, value, address]) {
    if (guest.readWord(address) !== old) return 0;
    guest.writeWord(address, value);
    return 1;
  }
  function divide64([aLow, aHigh, bLow, bHigh], signed, remainder = false) {
    const combine = (low, high) => {
      const value = (BigInt(high) << 32n) | BigInt(low);
      return signed ? BigInt.asIntN(64, value) : value;
    };
    const a = combine(aLow, aHigh);
    const b = combine(bLow, bHigh);
    if (!b) throw new MissingGuestService('iOS division by zero');
    return int64Result(remainder ? a % b : a / b);
  }

  function mutex(address) {
    if (!address) return;
    const current = mutexes.get(address);
    if (current) {
      // Reclaim the lock before inspecting its owner or queuing a waiter.
      const owner = guest.takeMutexOwner?.(address);
      if (owner) {
        current.owner = owner - 1;
        current.depth = 1;
      }
      return current;
    }
    const type = STATIC_MUTEX_TYPES.get(guest.readWord(address));
    if (type === undefined) return;
    const lock = { type, depth: 0, waiters: [] };
    mutexes.set(address, lock);
    return lock;
  }

  function lockMutex(address, tryOnly, owner = guest.currentThread) {
    const lock = mutex(address);
    if (!lock) return 22; // EINVAL
    if (lock.depth && lock.owner !== owner) {
      if (tryOnly) return 16;
      return new Promise((resolve) => lock.waiters.push({ owner, resolve }));
    }
    if (lock.depth && lock.type !== 2) {
      if (tryOnly) return 16; // EBUSY
      if (lock.type === 1) return 11; // EDEADLK
      throw new MissingGuestService('iOS mutex wait');
    }
    lock.owner = owner;
    lock.depth++;
    return 0;
  }
  function unlock(address, lock) {
    if (--lock.depth) return;
    if (!lock.waiters.length) {
      guest.registerUnlockedMutex?.(address);
      return;
    }
    const { owner, resolve } = lock.waiters.shift();
    lock.owner = owner;
    lock.depth = 1;
    resolve(0);
  }
  function condition(address) {
    if (!address) return;
    if (!conditions.has(address) && guest.readWord(address) === 0x3cb0b1bb) conditions.set(address, []);
    return conditions.get(address);
  }
  function waitCondition(address, mutexAddress, deadline) {
    const conditionWaiters = condition(address);
    const lock = mutex(mutexAddress);
    const owner = guest.currentThread;
    if (!conditionWaiters || !lock) return 22;
    if (lock.depth !== 1 || lock.owner !== owner) return 1; // EPERM
    let timeout;
    if (deadline) {
      const nanos = guest.readWord(deadline + 4);
      if (nanos >= 1e9) return 22;
      timeout = Math.max(0, guest.readWord(deadline) * 1000 + nanos / 1e6 - Date.now());
    }
    return new Promise((resolve) => {
      let timer;
      function resume(result) {
        const index = conditionWaiters.indexOf(resume);
        if (index < 0) return;
        conditionWaiters.splice(index, 1);
        if (timer !== undefined) {
          clearTimeout(timer);
          pendingTimers.delete(timer);
        }
        Promise.resolve(lockMutex(mutexAddress, false, owner)).then((locked) => resolve(locked || result));
      }
      conditionWaiters.push(resume);
      unlock(mutexAddress, lock);
      if (timeout !== undefined) {
        timer = setTimeout(() => resume(60), Math.min(timeout, 2147483647)); // ETIMEDOUT
        pendingTimers.add(timer);
      }
    });
  }
  function self() {
    const id = guest.currentThread;
    if (pthreadIds.has(id)) return pthreadIds.get(id);
    const handle = staticAllocate(4);
    pthreadIds.set(id, handle);
    pthreads.set(handle, { id, detached: true });
    return handle;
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
    const span = guest.span(address, STRING_LIMIT);
    const terminator = span.indexOf(0);
    if (terminator >= 0) return terminator;
    for (let length = span.length; length < STRING_LIMIT; length++) {
      if (!guest.bytes(address + length, 1)[0]) return length;
    }
    throw new MissingGuestService('iOS string capacity');
  }
  function compareCString(left, right, size, fold = (byte) => byte) {
    if (!size) return 0;
    const first = guest.span(left, size);
    const second = guest.span(right, size);
    for (let i = 0; i < size; i++) {
      const a = fold(i < first.length ? first[i] : guest.bytes(left + i, 1)[0]);
      const b = fold(i < second.length ? second[i] : guest.bytes(right + i, 1)[0]);
      if (a !== b || !a) return a - b;
    }
    return 0;
  }
  const asciiLower = (byte) => byte >= 65 && byte <= 90 ? byte + 32 : byte;
  const asciiUpper = (byte) => byte >= 97 && byte <= 122 ? byte - 32 : byte;
  function wideLength(address) {
    const bytes = guest.span(address, 4 * STRING_LIMIT);
    const span = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const words = Math.floor(bytes.length / 4);
    for (let length = 0; length < words; length++) {
      if (span.getUint32(4 * length, true) === 0) return length;
    }
    for (let length = words; length < STRING_LIMIT; length++) {
      if (guest.readWord(address + 4 * length) === 0) return length;
    }
    throw new MissingGuestService('iOS wide string capacity');
  }
  function wideString(address) {
    const length = wideLength(address);
    let text = '';
    for (let i = 0; i < length; i++) {
      const point = guest.readWord(address + i * 4);
      if (point > 0x10ffff) throw new MissingGuestService('iOS wide string encoding');
      text += String.fromCodePoint(point);
    }
    return text;
  }

  function wideFind(address, value, last) {
    let found = 0;
    const count = wideLength(address);
    for (let i = 0; i <= count; i++) {
      const pointer = address + i * 4;
      if (guest.readWord(pointer) !== value) continue;
      if (!last) return pointer;
      found = pointer;
    }
    return found;
  }
  function parseInteger([source, end, base], bits, signed, width = 1) {
    if (base === 1 || base > 36) {
      setErrno(22);
      return 0n;
    }
    const count = width === 1 ? cLength(source) : wideLength(source);
    const byte = (index) => index >= count ? 0 :
      width === 1 ? guest.bytes(source + index, 1)[0] : guest.readWord(source + index * width);
    function digit(index) {
      const code = byte(index);
      return code >= 48 && code <= 57 ? code - 48 :
        code >= 65 && code <= 90 ? code - 55 : code >= 97 && code <= 122 ? code - 87 : Infinity;
    }
    let at = 0;
    while (byte(at) === 32 || (byte(at) >= 9 && byte(at) <= 13)) at++;
    const negative = byte(at) === 45;
    if (negative || byte(at) === 43) at++;
    if ((base === 0 || base === 16) && byte(at) === 48 && asciiLower(byte(at + 1)) === 120 && digit(at + 2) < 16) {
      base = 16;
      at += 2;
    }
    base ||= byte(at) === 48 ? 8 : 10;
    const first = at;
    const bound = 1n << BigInt(signed ? bits - 1 : bits);
    const limit = signed && negative ? bound : bound - 1n;
    const radix = BigInt(base);
    let value = 0n;
    while (digit(at) < base) {
      if (value <= limit) value = value * radix + BigInt(digit(at));
      at++;
    }
    if (end) guest.writeWord(end, source + (at === first ? 0 : at * width));
    if (value > limit) {
      setErrno(34); // ERANGE
      return signed && negative ? -limit : limit;
    }
    if (!negative) return value;
    return signed ? -value : BigInt.asUintN(bits, -value);
  }
  function parseDouble([source, end], read, width) {
    const text = read(source);
    const numeric = /^[\x09-\x0d ]*([+-]?(?:(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|inf(?:inity)?|nan))/i.exec(text);
    if (end) guest.writeWord(end, source + (numeric?.[0].length ?? 0) * width);
    if (!numeric) return doubleResult(0);
    const value = /^[+-]?inf/i.test(numeric[1]) ? (numeric[1].startsWith('-') ? -Infinity : Infinity) : Number(numeric[1]);
    if (!Number.isFinite(value) && !/^[+-]?(?:inf|nan)/i.test(numeric[1])) setErrno(34);
    return doubleResult(value);
  }
  function formattedBytes(format, argument) {
    return new TextEncoder().encode(formatGuestString(guest, guest.string(format), argument, undefined, wideString));
  }
  function argumentWords(registers, stack) {
    let index = 0;
    return () => index < registers.length ? registers[index++] : guest.readWord(stack + (index++ - registers.length) * 4);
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
    _compress: (args) => transformZlib(args, true),
    _uncompress: (args) => transformZlib(args, false),
    _compressBound: ([length]) => (length + (length >>> 12) + (length >>> 14) + (length >>> 25) + 13) >>> 0,
    _qsort([start, count, width, compare], stack) {
      if (count < 2 || !width) return;
      if (count > 131072) throw new MissingGuestService('iOS qsort element capacity');
      const input = guest.bytes(start, count * width).slice();
      const order = Array.from({ length: count }, (_, index) => index);
      order.sort((left, right) =>
        guest.callFromHost(compare, [start + left * width, start + right * width], stack) | 0);
      const sorted = guest.bytes(start, input.length);
      order.forEach((index, offset) =>
        sorted.set(input.subarray(index * width, (index + 1) * width), offset * width));
    },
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
    _strcpy: ([dest, source]) => copy([dest, source, cLength(source) + 1]),
    _strcat([dest, source]) {
      copy([dest + cLength(dest), source, cLength(source) + 1]);
      return dest;
    },
    _strchr([source, value]) {
      const index = guest.bytes(source, cLength(source) + 1).indexOf(value & 255);
      return index < 0 ? 0 : source + index;
    },
    _strrchr([source, value]) {
      const index = guest.bytes(source, cLength(source) + 1).lastIndexOf(value & 255);
      return index < 0 ? 0 : source + index;
    },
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
    _strncmp: ([left, right, size]) => compareCString(left, right, size),
    _strcasecmp([left, right]) {
      return compareCString(left, right, Math.min(cLength(left), cLength(right)) + 1, asciiLower);
    },
    _strncasecmp: ([left, right, size]) => compareCString(left, right, size, asciiLower),
    ___toupper: ([value]) => asciiUpper(value),
    ___tolower: ([value]) => asciiLower(value),
    _strncpy([dest, source, size]) {
      if (!size) return dest;
      const out = guest.bytes(dest, size);
      let count = 0;
      for (; count < size; count++) {
        const byte = guest.bytes(source + count, 1)[0];
        if (!byte) break;
        out[count] = byte;
      }
      out.fill(0, count);
      return dest;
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
    // Standard output is a local sink. The guest still gets the native count.
    _printf([format, first, second, third], stack) {
      return formattedBytes(format, argumentWords([first, second, third], stack)).length;
    },
    _wprintf([format, first, second, third], stack) {
      const output = formatGuestString(guest, wideString(format),
        argumentWords([first, second, third], stack), undefined, wideString);
      return Array.from(output).length;
    },
    _sprintf([dest, format, first, second], stack) {
      const bytes = formattedBytes(format, argumentWords([first, second], stack));
      return writeCString(dest, bytes, bytes.length + 1);
    },
    _snprintf([dest, available, format, first], stack) {
      return writeCString(dest, formattedBytes(format, argumentWords([first], stack)), available);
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
    _gettimeofday([time, timezone]) {
      if (time) {
        const milliseconds = Date.now();
        const seconds = Math.floor(milliseconds / 1000);
        guest.writeWord(time, seconds);
        guest.writeWord(time + 4, (milliseconds - seconds * 1000) * 1000);
      }
      if (timezone) guest.bytes(timezone, 8).fill(0);
      return 0;
    },
    _localtime_r([time, output]) {
      if (!time || !output) return 0;
      const date = new Date((guest.readWord(time) | 0) * 1000);
      const year = date.getFullYear();
      const month = date.getMonth();
      const day = date.getDate();
      const offset = date.getTimezoneOffset();
      const standard = Math.max(new Date(year, 0, 1).getTimezoneOffset(), new Date(year, 6, 1).getTimezoneOffset());
      const dayOfYear = (Date.UTC(year, month, day) - Date.UTC(year, 0, 1)) / 86400000;
      const name = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(date)
        .find(({ type }) => type === 'timeZoneName').value;
      if (!timeZoneNames.has(name)) {
        const text = new TextEncoder().encode(name + '\0');
        const address = (staticAllocate ?? allocate)(text.length);
        guest.bytes(address, text.length).set(text);
        timeZoneNames.set(name, address);
      }
      [date.getSeconds(), date.getMinutes(), date.getHours(), day, month, year - 1900,
        date.getDay(), dayOfYear, Number(offset < standard), -60 * offset, timeZoneNames.get(name)]
        .forEach((value, index) => guest.writeWord(output + index * 4, value));
      return output;
    },
    _usleep: ([micros]) => sleep(Math.ceil(micros / 1000)),
    _sched_yield: () => sleep(0),
    _OSAtomicAdd32Barrier([increment, address]) {
      const result = (guest.readWord(address) + increment) >>> 0;
      guest.writeWord(address, result);
      return result;
    },
    _OSAtomicCompareAndSwap32Barrier: compareAndSwap,
    _OSAtomicCompareAndSwapPtrBarrier: compareAndSwap,
    _OSMemoryBarrier: () => {}, // Guest operations are serialized by the cooperative scheduler.
    _OSSpinLockLock([address]) {
      if (!guest.readWord(address)) {
        guest.writeWord(address, 0xffffffff);
        return;
      }
      if (!spinWaiters.has(address)) spinWaiters.set(address, []);
      return new Promise((resolve) => spinWaiters.get(address).push(resolve));
    },
    _OSSpinLockUnlock([address]) {
      const queue = spinWaiters.get(address);
      if (!queue?.length) guest.writeWord(address, 0);
      else {
        queue.shift()();
        if (!queue.length) spinWaiters.delete(address);
      }
    },
    ___error: errnoAddress,
    _sysconf([name]) {
      if (name === 29) return PAGE_SIZE; // _SC_PAGESIZE
      throw new MissingGuestService('_sysconf');
    },
    _mmap([, size, protection, flags], stack) {
      if (!size) return posixError(22); // EINVAL
      if (flags !== 0x1002 || ![1, 3].includes(protection) || guest.readWord(stack) !== 0xffffffff ||
          guest.readWord(stack + 4) || guest.readWord(stack + 8)) {
        throw new MissingGuestService('_mmap', { allocationBytes: size });
      }
      const length = pageLength(size);
      let address = MMAP_START;
      let index = 0;
      for (; index < mappings.length; index++) {
        const next = mappings[index];
        if (address + length <= next.address) break;
        address = next.address + next.length;
      }
      const region = address + length <= MMAP_END && guest.tryMap(address, length, protection === 3);
      if (!region) throw new MissingGuestService('iOS mapped memory capacity', {
        allocationBytes: size, mappedBytes: guest.memoryUsage(), mappedLimit: guest.memoryLimit(),
        mappings: mappings.length,
      });
      mappings.splice(index, 0, region);
      return address;
    },
    _munmap([address, size]) {
      if (!size || address % PAGE_SIZE) return posixError(22);
      const index = mappings.findIndex((region) => region.address === address && region.length === pageLength(size));
      if (index < 0) throw new MissingGuestService('_munmap', { allocationBytes: size });
      guest.unmap(mappings[index]);
      mappings.splice(index, 1);
      return 0;
    },
    _pthread_self: self,
    _pthread_equal: ([a, b]) => Number(a === b),
    _pthread_main_np: () => Number(guest.currentThread === 0),
    _pthread_mach_thread_np([thread]) {
      const id = pthreads.get(thread)?.id;
      return id === undefined ? 0 : id === 0 ? 1 : id + 3;
    },
    _mach_thread_self: () => guest.currentThread ? guest.currentThread + 3 : 1,
    _pthread_attr_init([address]) {
      if (!address) return 22;
      guest.bytes(address, 4);
      threadAttrs.set(address, 1); // PTHREAD_CREATE_JOINABLE
      return 0;
    },
    _pthread_attr_setdetachstate([address, state]) {
      if (!threadAttrs.has(address) || ![1, 2].includes(state)) return 22;
      threadAttrs.set(address, state);
      return 0;
    },
    _pthread_attr_destroy: ([address]) => threadAttrs.delete(address) ? 0 : 22,
    _pthread_create([output, attributes, entry, argument]) {
      const state = attributes ? threadAttrs.get(attributes) : 1;
      if (!output || !entry || !state) return 22;
      guest.bytes(output, 4);
      const thread = { detached: state === 2 };
      const id = guest.spawn(entry, [argument], (value) => {
        pthreadIds.delete(id);
        errorAddresses.delete(id);
        for (const values of threadValues.values()) values.delete(id);
        thread.value = value ?? 0;
        if (thread.detached) pthreads.delete(thread.handle);
        thread.joined?.(thread.value);
      });
      if (!id) return 35; // EAGAIN
      const handle = staticAllocate(4);
      Object.assign(thread, { id, handle });
      pthreadIds.set(id, handle);
      pthreads.set(handle, thread);
      guest.writeWord(output, handle);
      return 0;
    },
    _pthread_join([handle, output]) {
      const thread = pthreads.get(handle);
      if (!thread) return 3; // ESRCH
      if (thread.id === guest.currentThread) return 11;
      if (thread.detached || thread.joined) return 22;
      function collect(value) {
        if (output) guest.writeWord(output, value);
        pthreads.delete(handle);
        return 0;
      }
      if (thread.value !== undefined) return collect(thread.value);
      if (output) guest.bytes(output, 4);
      return new Promise((resolve) => { thread.joined = resolve; }).then(collect);
    },
    _pthread_detach([handle]) {
      const thread = pthreads.get(handle);
      if (!thread) return 3;
      if (thread.detached || thread.joined) return 22;
      thread.detached = true;
      if (thread.value !== undefined) pthreads.delete(handle);
      return 0;
    },
    _mach_host_self: () => HOST_PORT,
    _host_page_size([host, output]) {
      if (host !== HOST_PORT || !output) return 4;
      guest.writeWord(output, PAGE_SIZE);
      return 0;
    },
    _host_statistics([host, flavor, output, count]) {
      const words = 15; // HOST_VM_INFO on ARM32
      if (host !== HOST_PORT || flavor !== 2 || !output || !count || guest.readWord(count) < words) {
        return 4; // KERN_INVALID_ARGUMENT
      }
      guest.bytes(output, words * 4).fill(0);
      const active = Math.ceil(guest.memoryUsage() / PAGE_SIZE);
      guest.writeWord(output, Math.floor(guest.memoryLimit() / PAGE_SIZE) - active);
      guest.writeWord(output + 4, active);
      guest.writeWord(count, words);
      return 0;
    },
    _task_info([task, flavor, output, count]) {
      const words = 8; // TASK_BASIC_INFO_32
      if (task !== TASK_PORT || flavor !== 4 || !output || !count || guest.readWord(count) < words) return 4;
      const resident = guest.memoryUsage();
      const arenaPages = mappings.reduce((sum, region) => sum + region.length, 0);
      guest.bytes(output, words * 4).fill(0);
      guest.writeWord(output + 4, MMAP_END - MMAP_START + resident - arenaPages);
      guest.writeWord(output + 8, resident);
      guest.writeWord(count, words);
      return 0;
    },
    _task_threads([task, threads, count]) {
      if (task !== TASK_PORT || !threads || !count) return 4; // KERN_INVALID_ARGUMENT
      // This bridge exposes memory statistics but has no Mach thread accounting service.
      return 46; // KERN_NOT_SUPPORTED
    },
    _pthread_key_create([output]) {
      if (!output) return 22;
      if (threadValues.size === 512) return 35; // EAGAIN
      let key = 0;
      while (threadValues.has(key)) key++;
      guest.writeWord(output, key);
      threadValues.set(key, new Map());
      return 0;
    },
    _pthread_key_delete: ([key]) => threadValues.delete(key) ? 0 : 22,
    _pthread_getspecific: ([key]) => threadValues.get(key)?.get(guest.currentThread) ?? 0,
    _pthread_setspecific([key, value]) {
      if (!threadValues.has(key)) return 22;
      threadValues.get(key).set(guest.currentThread, value);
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
      mutexes.set(address, { type, depth: 0, waiters: [] });
      guest.registerUnlockedMutex?.(address);
      return 0;
    },
    _pthread_mutex_lock: ([address]) => lockMutex(address, false),
    _pthread_mutex_trylock: ([address]) => lockMutex(address, true),
    _pthread_mutex_unlock([address]) {
      const lock = mutex(address);
      if (!lock) return 22;
      if (!lock.depth || lock.owner !== guest.currentThread) return 1; // EPERM
      unlock(address, lock);
      return 0;
    },
    _pthread_cond_init([address, attributes]) {
      if (!address || attributes) return 22;
      guest.bytes(address, 4);
      conditions.set(address, []);
      return 0;
    },
    _pthread_cond_destroy([address]) {
      const waiters = condition(address);
      if (!waiters) return 22;
      if (waiters.length) return 16;
      conditions.delete(address);
      guest.writeWord(address, 0);
      return 0;
    },
    _pthread_cond_signal([address]) {
      const waiters = condition(address);
      if (!waiters) return 22;
      waiters[0]?.(0);
      return 0;
    },
    _pthread_cond_broadcast([address]) {
      const waiters = condition(address);
      if (!waiters) return 22;
      for (const waiter of [...waiters]) waiter(0);
      return 0;
    },
    _pthread_cond_wait: ([address, lock]) => waitCondition(address, lock),
    _pthread_cond_timedwait: ([address, lock, deadline]) => deadline ? waitCondition(address, lock, deadline) : 22,
    _pthread_mutex_destroy([address]) {
      const lock = mutex(address);
      if (!lock) return 22;
      if (lock.depth) return 16;
      guest.writeWord(address, 0);
      mutexes.delete(address);
      return 0;
    },
    _sigaction([number, action, previous]) {
      if (!validSignal(number)) return posixError(22);
      const old = signalActions.get(number);
      const next = action ? guest.bytes(action, 12).slice() : undefined;
      if (previous) guest.bytes(previous, 12).set(old ?? new Uint8Array(12));
      if (next) signalActions.set(number, next);
      return 0;
    },
    _signal([number, handler]) {
      if (!validSignal(number) || handler === 0xffffffff) return posixError(22);
      const old = signalActions.get(number);
      const next = new Uint8Array(12);
      const view = new DataView(next.buffer);
      view.setUint32(0, handler, true);
      view.setUint32(8, 2, true); // SA_RESTART
      signalActions.set(number, next);
      return old ? new DataView(old.buffer).getUint32(0, true) : 0;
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
      setErrno(6); // ENXIO
      return 0;
    },
    _getifaddrs([output]) {
      if (!output) return posixError(14);
      guest.writeWord(output, 0);
      return posixError(6); // The offline guest cannot enumerate the host's interfaces.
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
    _gethostname([output, size]) {
      if (!output) return posixError(14); // EFAULT
      const length = Math.min(size, GUEST_HOSTNAME.length);
      if (length) guest.bytes(output, length).set(GUEST_HOSTNAME.subarray(0, length));
      return length === GUEST_HOSTNAME.length ? 0 : posixError(63); // ENAMETOOLONG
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
    _tanf: ([word]) => wordFromFloat(Math.tan(floatFromWord(word))),
    _acosf: ([word]) => wordFromFloat(Math.acos(floatFromWord(word))),
    _asinf: ([word]) => wordFromFloat(Math.asin(floatFromWord(word))),
    _atanf: ([word]) => wordFromFloat(Math.atan(floatFromWord(word))),
    _atan2f: ([y, x]) => wordFromFloat(Math.atan2(floatFromWord(y), floatFromWord(x))),
    _expf: ([word]) => wordFromFloat(Math.exp(floatFromWord(word))),
    _exp2f: ([word]) => wordFromFloat(2 ** floatFromWord(word)),
    _logf: ([word]) => wordFromFloat(Math.log(floatFromWord(word))),
    _ldexpf: ([word, exponent]) => wordFromFloat(scaleBinary(floatFromWord(word), exponent | 0)),
    _ldexp: ([low, high, exponent]) => doubleResult(scaleBinary(doubleFromWords(low, high), exponent | 0)),
    _frexp([low, high, exponent]) {
      const [fraction, power] = splitBinaryFraction(doubleFromWords(low, high));
      guest.writeWord(exponent, power);
      return doubleResult(fraction);
    },
    _powf: ([base, exponent]) => wordFromFloat(Math.pow(floatFromWord(base), floatFromWord(exponent))),
    _fmodf: ([left, right]) => wordFromFloat(floatFromWord(left) % floatFromWord(right)),
    _fmod: ([leftLow, leftHigh, rightLow, rightHigh]) =>
      doubleResult(doubleFromWords(leftLow, leftHigh) % doubleFromWords(rightLow, rightHigh)),
    _roundf: ([word]) => wordFromFloat(roundAwayFromZero(floatFromWord(word))),
    _ceilf: ([word]) => wordFromFloat(Math.ceil(floatFromWord(word))),
    _floorf: ([word]) => wordFromFloat(Math.floor(floatFromWord(word))),
    _ceil: ([low, high]) => doubleResult(Math.ceil(doubleFromWords(low, high))),
    _floor: ([low, high]) => doubleResult(Math.floor(doubleFromWords(low, high))),
    _lround: ([low, high]) => roundAwayFromZero(doubleFromWords(low, high)),
    ___divsi3: ([a, b]) => Math.trunc((a | 0) / (b | 0)),
    ___modsi3: ([a, b]) => (a | 0) % (b | 0),
    ___divmodsi4([a, b, remainder]) {
      const divisor = b | 0;
      if (!divisor) throw new MissingGuestService('iOS division by zero');
      const dividend = a | 0;
      guest.writeWord(remainder, dividend % divisor);
      return Math.trunc(dividend / divisor);
    },
    ___udivsi3: ([a, b]) => Math.trunc(a / b),
    ___umodsi3: ([a, b]) => a % b,
    ___floatdidf: ([low, high]) => doubleResult((high | 0) * 0x100000000 + low),
    ___floatundidf: ([low, high]) => doubleResult(high * 0x100000000 + low),
    _wcslen: ([address]) => wideLength(address),
    _wcscpy: ([dest, source]) => copy([dest, source, 4 * (wideLength(source) + 1)]),
    _wcscat([dest, source]) {
      copy([dest + 4 * wideLength(dest), source, 4 * (wideLength(source) + 1)]);
      return dest;
    },
    _wcsncpy([dest, source, size]) {
      if (!size) return dest;
      const bytes = guest.bytes(dest, size * 4);
      const out = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
      let i = 0;
      while (i < size) {
        const value = guest.readWord(source + 4 * i);
        if (!value) break;
        out.setUint32(4 * i++, value, true);
      }
      bytes.fill(0, i * 4);
      return dest;
    },
    _wcscmp([left, right]) {
      const count = Math.min(wideLength(left), wideLength(right)) + 1;
      for (let i = 0; i < count; i++) {
        const a = guest.readWord(left + 4 * i) | 0;
        const b = guest.readWord(right + 4 * i) | 0;
        if (a !== b) return Math.sign(a - b);
      }
      return 0;
    },
    _wcschr: ([address, value]) => wideFind(address, value, false),
    _wcsrchr: ([address, value]) => wideFind(address, value, true),
    _wcstod: (args) => parseDouble(args, wideString, 4),
    _strtod: (args) => parseDouble(args, guest.string, 1),
    _wcsstr([haystack, needle]) {
      const source = wideString(haystack);
      const offset = source.indexOf(wideString(needle));
      return offset < 0 ? 0 : haystack + 4 * Array.from(source.slice(0, offset)).length;
    },
    _atoi: ([source]) => Number(parseInteger([source, 0, 10], 32, true)),
    _strtol: (args) => Number(parseInteger(args, 32, true)),
    _strtoul: (args) => Number(parseInteger(args, 32, false)),
    _strtoll: (args) => int64Result(parseInteger(args, 64, true)),
    _strtoull: (args) => int64Result(parseInteger(args, 64, false)),
    _wcstoul: (args) => Number(parseInteger(args, 32, false, 4)),
    _swscanf([source, format, first, second], stack) {
      const input = wideString(source);
      const pattern = wideString(format);
      const argument = argumentWords([first, second], stack);
      const specifier = /%([1-9]\d{0,4})?(ls|s|d|u|%)/y;
      let at = 0;
      let matched = 0;
      for (let i = 0; i < pattern.length;) {
        const literal = pattern[i++];
        if (/\s/.test(literal)) {
          while (at < input.length && /\s/.test(input[at])) at++;
          continue;
        }
        if (literal !== '%') {
          if (input[at++] !== literal) return matched;
          continue;
        }
        specifier.lastIndex = i - 1;
        const token = specifier.exec(pattern);
        if (!token) throw new MissingGuestService('iOS wide scan conversion');
        i = specifier.lastIndex;
        const [, width, type] = token;
        if (type === '%') {
          if (input[at++] !== '%') return matched;
          continue;
        }
        while (at < input.length && /\s/.test(input[at])) at++;
        if (at === input.length) return matched || -1;
        const field = input.slice(at, width ? at + Number(width) : undefined);
        const value = (type.endsWith('s') ? /^\S+/ : /^[+-]?\d+/).exec(field)?.[0];
        if (!value) return matched;
        const dest = argument();
        if (type === 'ls') {
          const chars = Array.from(value, (character) => character.codePointAt(0));
          const bytes = guest.bytes(dest, (chars.length + 1) * 4);
          const out = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
          chars.forEach((point, index) => out.setUint32(index * 4, point, true));
          out.setUint32(chars.length * 4, 0, true);
        } else if (type === 's') {
          const bytes = new TextEncoder().encode(value);
          writeCString(dest, bytes, bytes.length + 1);
        } else {
          guest.writeWord(dest, Number(BigInt.asUintN(32, BigInt(value))));
        }
        at += value.length;
        matched++;
      }
      return matched;
    },
    ___fixdfdi([low, high]) {
      const value = doubleFromWords(low, high);
      if (!Number.isFinite(value) || Math.abs(value) >= 2 ** 63) {
        return int64Result(high >>> 31 ? -(1n << 63n) : (1n << 63n) - 1n);
      }
      return int64Result(BigInt(Math.trunc(value)));
    },
    ___udivdi3: (args) => divide64(args, false),
    ___divdi3: (args) => divide64(args, true),
    ___umoddi3: (args) => divide64(args, false, true),
    ___moddi3: (args) => divide64(args, true, true),
    _srand([seed]) { randomSeed = seed; },
    _rand() {
      // Darwin libc uses the Park–Miller generator with this seed for zero.
      randomSeed = ((randomSeed || 123459876) * 16807) % 2147483647;
      return randomSeed;
    },
    __Unwind_SjLj_Register([context]) {
      const thread = guest.currentThread;
      guest.writeWord(context, unwindContexts.get(thread) ?? 0);
      unwindContexts.set(thread, context);
    },
    __Unwind_SjLj_Unregister([context]) {
      const thread = guest.currentThread;
      if (unwindContexts.get(thread) !== context) throw new MissingGuestService('iOS unwind context order');
      const previous = guest.readWord(context);
      if (previous) unwindContexts.set(thread, previous);
      else unwindContexts.delete(thread);
    },
  };
  const cxx = staticAllocate ? bindIosCxx(guest, allocate, release, staticAllocate) : undefined;
  const tree = bindIosTree(guest);
  function resolve(name) {
    if (name === '_mach_task_self_' && staticAllocate) {
      if (taskPort === undefined) {
        taskPort = staticAllocate(4);
        guest.writeWord(taskPort, TASK_PORT);
      }
      return taskPort;
    }
    const thunk = Object.hasOwn(functions, name) ? guest.hostFunction(name, functions[name]) : cxx?.(name) ?? tree(name);
    const service = NATIVE_SERVICES.get(name);
    if (thunk && service !== undefined) guest.useNativeService(thunk, service);
    return thunk;
  }
  resolve.close = () => pendingTimers.forEach(clearTimeout);
  resolve.setErrno = setErrno;
  return resolve;
}
