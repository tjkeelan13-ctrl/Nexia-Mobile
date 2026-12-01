const STOPS = ['budget', 'supervisor-call', 'memory-fault', 'undefined-instruction', 'breakpoint'];
const THUMB = 32;
const STACK_SIZE = 512 * 1024;
const STACK_TOP = 0xfffffff0;
const HOST_BASE = 0x70000000;
const HOST_SIZE = 64 * 1024;
const THUNK_SIZE = 8;
const tailCall = Symbol('guest method');
const registerResult = Symbol('guest result registers');

export class MissingGuestService extends Error {
  constructor(service, details = {}) {
    super(service);
    this.details = details;
  }
}

class GuestMemoryError extends Error {
  constructor(address, length) {
    super('Host service accessed unmapped guest memory');
    this.address = address;
    this.length = length;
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

export function int64Result(value) {
  return { [registerResult]: [Number(value & 0xffffffffn), Number((value >> 32n) & 0xffffffffn)] };
}

export function createGuest(wasm, segments, signal, stackTop = STACK_TOP) {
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
      throw new GuestMemoryError(address, length);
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
  map(stackTop + 16 - STACK_SIZE, STACK_SIZE, true);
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

  function faultInstruction() {
    const pc = wasm.get_guest_fault_pc() >>> 0;
    const thumb = Boolean(wasm.get_guest_fault_thumb());
    const details = { pc, mode: thumb ? 'thumb' : 'arm' };
    try {
      const first = thumb ? view(pc, 2).getUint16(0, true) : readWord(pc);
      const wide = thumb && (first & 0xf800) >= 0xe800;
      const instruction = wide ? first * 65536 + view(pc + 2, 2).getUint16(0, true) : first;
      const instructionWidth = thumb && !wide ? 16 : 32;
      return { ...details, instruction, instructionWidth };
    } catch {
      return details;
    }
  }

  function* execute(entry, args = [], status = 0x10, initialRegisters = [], cooperative = false) {
    if (args.length > 4) throw new Error('This entry probe accepts up to four register arguments');
    for (let i = 0; i < 16; i++) wasm.set_guest_register(i, initialRegisters[i] ?? 0);
    args.forEach((value, i) => wasm.set_guest_register(i, value));
    wasm.set_guest_register(13, initialRegisters[13] || stackTop);
    wasm.set_guest_register(14, returnAddress);
    wasm.set_guest_register(15, (entry & 0xfffffffe) >>> 0);
    let cpsr = status | ((entry & 1) ? THUMB : 0);
    const register = (index) => wasm.get_guest_register(index) >>> 0;
    let instructionSlices = 0;
    let hostCalls = 0;
    let lastService;
    // Original asset loaders can make over a million byte-sized reads from a timer callback.
    // Only asynchronous callbacks can yield reliably during that much host work.
    const hostLimit = cooperative ? 2 * 1024 * 1024 : 512 * 1024;
    while (instructionSlices < 1024 && hostCalls < hostLimit) {
      if (signal?.aborted) return { stop: 'cancelled' };
      const stop = STOPS[wasm.probe_guest(cpsr, 16384)];
      const pc = register(15);
      if (stop === 'budget') {
        cpsr = wasm.get_guest_cpsr();
        if (++instructionSlices % 32 === 0 && cooperative) yield new Promise((resolve) => setTimeout(resolve, 0));
        continue;
      }
      if (stop !== 'supervisor-call') return { stop, link: register(14), ...faultInstruction() };
      if (++hostCalls % 4096 === 0 && cooperative) yield new Promise((resolve) => setTimeout(resolve, 0));
      const id = wasm.get_supervisor_call() >>> 0;
      const svc = services[id];
      if (!svc || HOST_BASE + id * THUNK_SIZE + 4 !== pc) return { stop: 'guest-supervisor-call', pc, id };
      if (id === 0) return { stop: 'return', pc, value: register(0) };
      if (!svc.handler) return { stop: 'missing-service', service: svc.name, pc, link: register(14) };
      lastService = svc.name;
      try {
        let value = svc.handler([register(0), register(1), register(2), register(3)], register(13));
        if (typeof value?.then === 'function') value = yield value;
        if (signal?.aborted) return { stop: 'cancelled' };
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
        if (error instanceof GuestMemoryError) {
          return { stop: 'memory-fault', service: svc.name, pc, link: register(14),
            faultAddress: error.address, faultLength: error.length };
        }
        if (!(error instanceof MissingGuestService)) throw error;
        return { stop: 'missing-service', service: error.message, pc, link: register(14), bridge: svc.name, ...error.details };
      }
    }
    return { stop: 'execution-budget', pc: register(15), link: register(14), hostCalls, instructionSlices,
      ...(hostCalls === hostLimit ? { service: lastService } : {}) };
  }

  function call(...args) {
    const result = execute(...args).next();
    if (!result.done) {
      result.value.catch(() => {});
      throw new MissingGuestService('Asynchronous service in a synchronous guest callback');
    }
    return result.value;
  }

  async function callAsync(entry, args, status, initialRegisters) {
    const execution = execute(entry, args, status, initialRegisters, true);
    let result = execution.next();
    while (!result.done) {
      let value;
      try {
        value = await result.value;
      } catch (error) {
        result = execution.throw(error);
        continue;
      }
      result = execution.next(value);
    }
    return result.value;
  }

  function callFromHost(entry, args, stack) {
    if (!wasm.push_guest_frame()) throw new MissingGuestService('Guest callback depth');
    try {
      const registers = [];
      registers[13] = stack;
      const result = call(entry, args, 0x10, registers);
      if (result.stop !== 'return') throw new MissingGuestService(result.service ?? 'Guest callback ' + result.stop, result);
      return result.value;
    } finally {
      wasm.pop_guest_frame();
    }
  }

  return { map, bytes, string, readWord, writeWord, hostFunction, call, callAsync, callFromHost,
    close: () => wasm.reset_guest() };
}
