import { MissingGuestService } from './guest.mjs';
import { bindIosCxx } from './ios-cxx.mjs';
import { floatFromWord, wordFromFloat } from './ios-text.mjs';
import { bindIosTree } from './ios-tree.mjs';

const HEAP = 0x72000000;
const CAPACITY = 4 * 1024 * 1024;

export function bindIosNative(guest, staticAllocate) {
  let initialized = false;
  const freeChunks = [{ address: HEAP, size: CAPACITY }];
  const live = new Map();
  let unwindContext = 0;
  let randomSeed = 1;

  function allocate(request) {
    if (!Number.isSafeInteger(request) || request > CAPACITY) {
      throw new MissingGuestService('iOS guest heap capacity');
    }
    if (!initialized) {
      guest.map(HEAP, CAPACITY, true);
      initialized = true;
    }
    const size = Math.max(8, Math.ceil(request / 8) * 8);
    const index = freeChunks.findIndex((chunk) => chunk.size >= size);
    if (index < 0) throw new MissingGuestService('iOS guest heap capacity');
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
    _time([address]) {
      const seconds = Math.floor(Date.now() / 1000);
      if (address) guest.writeWord(address, seconds);
      return seconds;
    },
    _cosf: ([word]) => wordFromFloat(Math.cos(floatFromWord(word))),
    _sinf: ([word]) => wordFromFloat(Math.sin(floatFromWord(word))),
    _atanf: ([word]) => wordFromFloat(Math.atan(floatFromWord(word))),
    ___divsi3: ([a, b]) => Math.trunc((a | 0) / (b | 0)),
    ___modsi3: ([a, b]) => (a | 0) % (b | 0),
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
