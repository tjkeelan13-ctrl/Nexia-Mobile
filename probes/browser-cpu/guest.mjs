const STOPS = ['budget', 'supervisor-call', 'memory-fault', 'undefined-instruction', 'breakpoint'];
const THUMB = 32;
const STACK_BASE = 0xfff80000;
const STACK_SIZE = 512 * 1024;
const STACK_TOP = 0xfffffff0;
const HOST_BASE = 0x70000000;
const HOST_SIZE = 64 * 1024;
const THUNK_SIZE = 8;
const tailCall = Symbol('guest method');
const registerResult = Symbol('guest result registers');

export class MissingGuestService extends Error {
  constructor(service) {
    super(service);
  }
}

export function dispatchGuest(address, args = []) {
  return { [tailCall]: address, args };
}

export function doubleResult(value) {
  const words = new DataView(new ArrayBuffer(8));
  words.setFloat64(0, value, true);
  return { [registerResult]: [words.getUint32(0, true), words.getUint32(4, true)] };
}

export function createGuest(wasm, segments) {
  const maps = [];
  const services = [];
  const names = new Map();
  wasm.reset_guest();

  function map(address, length, writable, contents = []) {
    const offset = wasm.reserve_guest_region(address, length, Number(writable)) >>> 0;
    if (!offset) throw new Error('Guest mapping overlaps or exceeds the mapped-memory budget');
    const region = { address, length, offset };
    maps.push(region);
    new Uint8Array(wasm.memory.buffer, offset, contents.length).set(contents);
    return region;
  }

  function bytes(address, length) {
    const map = maps.find((r) => address >= r.address && address + length <= r.address + r.length);
    if (!map || !Number.isInteger(address) || !Number.isInteger(length) || length < 0) {
      throw new Error('Host service accessed unmapped guest memory');
    }
    return new Uint8Array(wasm.memory.buffer, map.offset + address - map.address, length);
  }

  const view = (address, length) => {
    const span = bytes(address, length);
    return new DataView(span.buffer, span.byteOffset, span.byteLength);
  };
  const readWord = (address) => view(address, 4).getUint32(0, true);
  const writeWord = (address, word) => view(address, 4).setUint32(0, word, true);

  for (const segment of segments) map(segment.address, segment.length, segment.writable, segment.contents);
  map(STACK_BASE, STACK_SIZE, true);
  map(HOST_BASE, HOST_SIZE, false);

  function hostFunction(name, handler) {
    if (names.has(name)) return names.get(name);
    const id = services.length;
    const slot = HOST_BASE + id * THUNK_SIZE;
    if (slot + THUNK_SIZE > HOST_BASE + HOST_SIZE) throw new Error('Guest host-function table is full');
    writeWord(slot, 0xef000000 | id);
    writeWord(slot + 4, 0xe12fff1e); // bx lr
    services.push({ name, handler });
    names.set(name, slot);
    return slot;
  }

  const returnAddress = hostFunction('guest-return');

  function string(address, limit = 4096) {
    for (let i = 0; i < limit; i++) {
      if (bytes(address + i, 1)[0] === 0) return new TextDecoder().decode(bytes(address, i));
    }
    throw new Error('Guest string is not terminated');
  }

  function call(entry, args = [], status = 0x10, initialRegisters = []) {
    if (args.length > 4) throw new Error('This entry probe accepts up to four register arguments');
    for (let i = 0; i < 16; i++) wasm.set_guest_register(i, initialRegisters[i] ?? 0);
    args.forEach((value, i) => wasm.set_guest_register(i, value));
    wasm.set_guest_register(13, initialRegisters[13] || STACK_TOP);
    wasm.set_guest_register(14, returnAddress);
    wasm.set_guest_register(15, (entry & 0xfffffffe) >>> 0);
    let cpsr = status | ((entry & 1) ? THUMB : 0);
    const register = (index) => wasm.get_guest_register(index) >>> 0;
    for (let slice = 0; slice < 256; slice++) {
      const stop = STOPS[wasm.probe_guest(cpsr, 16384)];
      const pc = register(15);
      if (stop === 'budget') {
        cpsr = wasm.get_guest_cpsr();
        continue;
      }
      if (stop !== 'supervisor-call') return { stop, pc, link: register(14) };
      const id = wasm.get_supervisor_call() >>> 0;
      const svc = services[id];
      if (!svc || HOST_BASE + id * THUNK_SIZE + 4 !== pc) return { stop: 'guest-supervisor-call', pc, id };
      if (id === 0) return { stop: 'return', pc, value: register(0) };
      if (!svc.handler) return { stop: 'missing-service', service: svc.name, pc };
      try {
        const value = svc.handler([register(0), register(1), register(2), register(3)], register(13));
        cpsr = wasm.get_guest_cpsr();
        if (value?.[tailCall]) {
          const address = value[tailCall];
          value.args.forEach((argument, index) => wasm.set_guest_register(index, argument));
          wasm.set_guest_register(15, (address & 0xfffffffe) >>> 0);
          cpsr = (cpsr & ~THUMB) | ((address & 1) ? THUMB : 0);
        } else if (value?.[registerResult]) {
          value[registerResult].forEach((word, i) => wasm.set_guest_register(i, word));
        } else {
          wasm.set_guest_register(0, value ?? 0);
        }
      } catch (error) {
        if (!(error instanceof MissingGuestService)) throw error;
        return { stop: 'missing-service', service: error.message, pc };
      }
    }
    return { stop: 'execution-budget', pc: register(15) };
  }

  function callFromHost(entry, args, stack) {
    if (!wasm.push_guest_frame()) throw new MissingGuestService('Guest callback depth');
    try {
      const registers = [];
      registers[13] = stack;
      const result = call(entry, args, 0x10, registers);
      if (result.stop !== 'return') throw new MissingGuestService(result.service ?? 'Guest callback ' + result.stop);
      return result.value;
    } finally {
      wasm.pop_guest_frame();
    }
  }

  return { map, bytes, string, readWord, writeWord, hostFunction, call, callFromHost, close: () => wasm.reset_guest() };
}
