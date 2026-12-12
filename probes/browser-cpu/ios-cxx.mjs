import { MissingGuestService } from './guest.mjs';

const HEADER = 12;
const MAX_STRING = 65536;

export function bindIosCxx(guest, allocate, release, staticAllocate) {
  const empty = staticAllocate(16);
  const streams = new Map();
  const exitHandlers = [];
  const initializing = new Set();
  let streamUsers = 0;

  function cLength(pointer) {
    let length = 0;
    while (length < MAX_STRING) {
      const bytes = guest.span(pointer + length, MAX_STRING - length);
      const end = bytes.indexOf(0);
      if (end >= 0) return length + end;
      length += bytes.length;
    }
    throw new MissingGuestService('Guest C string length');
  }

  function contents(object) {
    const pointer = guest.readWord(object);
    const length = guest.readWord(pointer - HEADER);
    if (length > MAX_STRING) throw new MissingGuestService('Guest C plus plus string length');
    return guest.bytes(pointer, length);
  }

  function destroy(object) {
    const data = guest.readWord(object);
    if (data !== empty + HEADER) release(data - HEADER);
  }

  function create(object, text, capacity = text.length) {
    if (capacity > MAX_STRING) throw new MissingGuestService('Guest C plus plus string capacity');
    let header = empty;
    if (capacity) {
      // Allocating can grow WebAssembly memory and detach views into it.
      const snapshot = text.slice();
      header = allocate(HEADER + capacity + 1);
      guest.writeWord(header, snapshot.length);
      guest.writeWord(header + 4, capacity);
      guest.writeWord(header + 8, 0);
      guest.bytes(header + HEADER, snapshot.length + 1).fill(0);
      guest.bytes(header + HEADER, snapshot.length).set(snapshot);
    }
    guest.writeWord(object, header + HEADER);
    return object;
  }

  function replace(object, text, capacity) {
    const copy = text.slice();
    destroy(object);
    return create(object, copy, capacity);
  }

  function append(object, extra) {
    const original = contents(object);
    const text = new Uint8Array(original.length + extra.length);
    text.set(original);
    text.set(extra, original.length);
    return replace(object, text);
  }

  function compare(lhs, rhs) {
    for (let i = 0; i < Math.min(lhs.length, rhs.length); i++) {
      if (lhs[i] !== rhs[i]) return lhs[i] - rhs[i];
    }
    return lhs.length - rhs.length;
  }

  const constructFromSource = ([dest, source]) => create(dest, contents(source));
  const destroyArgument = ([object]) => { destroy(object); };
  const symbols = {
    __ZNSsC1EPKcRKSaIcE: ([dest, pointer]) => create(dest, guest.bytes(pointer, cLength(pointer))),
    __ZNSsC1ERKSs: constructFromSource,
    __ZNSsD1Ev: destroyArgument,
    __ZNSsD2Ev: destroyArgument,
    __ZNSs6assignEPKcm: ([dest, pointer, count]) => replace(dest, guest.bytes(pointer, count)),
    __ZNSs6assignERKSs: ([dest, source]) => replace(dest, contents(source)),
    __ZNSs6appendEPKcm: ([dest, pointer, count]) => append(dest, guest.bytes(pointer, count)),
    __ZNSs6appendERKSs: ([dest, source]) => append(dest, contents(source)),
    __ZNSs7reserveEm: ([dest, count]) => replace(dest, contents(dest), Math.max(contents(dest).length, count)),
    __ZNKSs7compareERKSs: ([a, b]) => compare(contents(a), contents(b)),
    ___cxa_atexit(args) {
      if (exitHandlers.length >= 1024) return 1;
      exitHandlers.push(args.slice(0, 3));
      return 0;
    },
    ___cxa_guard_acquire([guard]) {
      if (guest.readWord(guard) & 1) return 0;
      if (initializing.has(guard)) throw new MissingGuestService('Guest recursive static initialization');
      initializing.add(guard);
      return 1;
    },
    ___cxa_guard_release([guard]) {
      guest.writeWord(guard, guest.readWord(guard) | 1);
      initializing.delete(guard);
    },
    ___cxa_guard_abort([guard]) { initializing.delete(guard); },
    __ZNSt8ios_base4InitC1Ev: () => { streamUsers++; },
    __ZNSt8ios_base4InitD1Ev: () => { streamUsers = Math.max(0, streamUsers - 1); },
    __ZNSt19basic_ostringstreamIcSt11char_traitsIcESaIcEEC1ESt13_Ios_Openmode: ([object]) => {
      streams.set(object, '');
    },
    __ZNSt19basic_ostringstreamIcSt11char_traitsIcESaIcEED1Ev: ([object]) => { streams.delete(object); },
    __ZNSolsEi([object, value]) {
      const text = streams.get(object);
      if (text === undefined || text.length > MAX_STRING - 11) throw new MissingGuestService('Guest C plus plus stream');
      streams.set(object, text + String(value | 0));
      return object;
    },
    __ZNKSt15basic_stringbufIcSt11char_traitsIcESaIcEE3strEv([result, object]) {
      // In libstdc++'s ostringstream, the embedded stringbuf follows the ARM32 ostream vptr.
      const text = streams.get(object - 4);
      if (text === undefined) throw new MissingGuestService('Guest C plus plus string buffer');
      return create(result, new TextEncoder().encode(text));
    },
    _strlen: ([value]) => cLength(value),
    _strcmp: ([a, b]) => compare(guest.bytes(a, cLength(a)), guest.bytes(b, cLength(b))),
  };
  return (name) => {
    if (name === '__ZNSs4_Rep20_S_empty_rep_storageE') return empty;
    return Object.hasOwn(symbols, name) ? guest.hostFunction(name, symbols[name]) : undefined;
  };
}
