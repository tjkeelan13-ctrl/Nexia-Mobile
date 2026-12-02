const STOPS = ['budget', 'supervisor-call', 'memory-fault', 'undefined-instruction', 'breakpoint'];
const THUMB = 32;
const STACK_SIZE = 512 * 1024;
const STACK_TOP = 0xfffffff0;
const HOST_BASE = 0x70000000;
const HOST_SIZE = 64 * 1024;
const THUNK_SIZE = 8;
const THREAD_BASE = 0x50000000;
const MAX_THREADS = 8;
const GUEST_SLICE_MS = 8;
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
  const threads = new Map();
  const slots = new Set();
  let nextThread = 1;
  let currentThread = 0;
  let threadFailure;
  let wake;
  let browserTaskScheduling = false;
  let browserTasks;
  const threadExitCallbacks = [];
  wasm.reset_guest();

  function tryMap(address, length, writable, contents = []) {
    const offset = wasm.reserve_guest_region(address, length, Number(writable)) >>> 0;
    if (!offset) return;
    const region = { address, length, offset };
    maps.push(region);
    new Uint8Array(wasm.memory.buffer, offset, contents.length).set(contents);
    return region;
  }

  function map(...args) {
    const region = tryMap(...args);
    if (!region) throw new Error('Guest mapping overlaps or exceeds the mapped-memory budget');
    return region;
  }

  function unmap(region) {
    const index = maps.indexOf(region);
    if (index < 0 || !wasm.release_guest_region(region.address, region.length)) {
      throw new Error('Unknown guest region');
    }
    maps.splice(index, 1);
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

  function span(address, limit) {
    const map = maps.find((region) => address >= region.address && address < region.address + region.length);
    if (!map || !Number.isInteger(address)) throw new GuestMemoryError(address, 1);
    const offset = address - map.address;
    return new Uint8Array(wasm.memory.buffer, map.offset + offset, Math.min(limit, map.length - offset));
  }

  function string(address, limit = 4096) {
    const data = span(address, limit);
    const end = data.indexOf(0);
    if (end >= 0) return new TextDecoder().decode(data.subarray(0, end));
    if (data.length < limit) throw new GuestMemoryError(address + data.length, 1);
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

  function yieldToBrowser() {
    if (!browserTaskScheduling) return new Promise((resolve) => setTimeout(resolve, 0));
    if (!browserTasks) {
      const channel = new MessageChannel();
      const pending = [];
      channel.port1.onmessage = () => pending.shift()?.();
      browserTasks = { channel, pending };
    }
    return new Promise((resolve) => {
      browserTasks.pending.push(resolve);
      browserTasks.channel.port2.postMessage(null);
    });
  }

  function* execute(entry, args = [], status = 0x10, initialRegisters = [], cooperative = false, background = false) {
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
    let yieldAt = browserTaskScheduling && cooperative ? performance.now() + GUEST_SLICE_MS : 0;
    const shouldYield = (count, interval, checkInterval) => cooperative && (browserTaskScheduling
      ? count % checkInterval === 0 && performance.now() >= yieldAt : count % interval === 0);
    // Original asset loaders can make over a million byte-sized reads from a timer callback.
    // Only asynchronous callbacks can yield reliably during that much host work.
    const hostLimit = cooperative ? 2 * 1024 * 1024 : 512 * 1024;
    while (background || (instructionSlices < 1024 && hostCalls < hostLimit)) {
      if (signal?.aborted) return { stop: 'cancelled' };
      const stop = STOPS[wasm.probe_guest(cpsr, 16384)];
      const pc = register(15);
      if (stop === 'budget') {
        cpsr = wasm.get_guest_cpsr();
        if (shouldYield(++instructionSlices, background ? 4 : 32, 1)) {
          yield yieldToBrowser();
          if (browserTaskScheduling) yieldAt = performance.now() + GUEST_SLICE_MS;
        }
        continue;
      }
      if (stop !== 'supervisor-call') return { stop, link: register(14), ...faultInstruction() };
      if (shouldYield(++hostCalls, 4096, 256)) {
        yield yieldToBrowser();
        if (browserTaskScheduling) yieldAt = performance.now() + GUEST_SLICE_MS;
      }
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

  function selectThread(id) {
    if (id === currentThread) return;
    wasm.switch_guest_thread(id);
    currentThread = id;
  }

  function advance(task) {
    selectThread(task.id);
    task.ready = false;
    const result = task.failed ? task.execution.throw(task.input) : task.execution.next(task.input);
    if (result.done) {
      task.result = result.value;
      return;
    }
    function resume(value, failed) {
      task.input = value;
      task.failed = failed;
      task.ready = true;
      wake?.();
    }
    Promise.resolve(result.value).then((value) => resume(value, false), (error) => resume(error, true));
  }

  function spawn(entry, args, exited, cleanupEntry) {
    if (slots.size >= MAX_THREADS) return 0;
    let slot = 0;
    while (slots.has(slot)) slot++;
    const region = tryMap(THREAD_BASE + (STACK_SIZE + 4096) * slot + 4096, STACK_SIZE, true);
    if (!region) return 0;
    const registers = [];
    registers[13] = region.address + region.length - 16;
    const id = nextThread++;
    slots.add(slot);
    function* run() {
      const result = yield* execute(entry, args, 0x10, registers, true, true);
      if (!cleanupEntry || result.stop !== 'return') return result;
      const cleanup = yield* execute(cleanupEntry, args, 0x10, registers, true, true);
      return cleanup.stop === 'return' ? result : cleanup;
    }
    threads.set(id, { id, slot, region, exited, execution: run(), ready: true });
    wake?.();
    return id;
  }

  function drainThreads() {
    try {
      for (const task of threads.values()) {
        if (!task.ready) continue;
        advance(task);
        if (!task.result) continue;
        threads.delete(task.id);
        slots.delete(task.slot);
        selectThread(0);
        wasm.forget_guest_thread(task.id);
        unmap(task.region);
        for (const callback of threadExitCallbacks) callback(task.id);
        task.exited?.(task.result.value, task.result);
        if (task.result.stop !== 'return' && task.result.stop !== 'cancelled') {
          threadFailure = { ...task.result, guestThread: task.id };
          break;
        }
      }
      return threadFailure;
    } finally {
      selectThread(0);
    }
  }

  const hasReadyThreads = () => [...threads.values()].some((thread) => thread.ready);
  function waitForWork(delay) {
    if (signal?.aborted || hasReadyThreads()) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        wake = undefined;
        resolve();
      };
      const timer = delay === undefined ? undefined : setTimeout(finish, delay);
      wake = finish;
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  async function callAsync(entry, args, status, initialRegisters) {
    const task = { id: 0, execution: execute(entry, args, status, initialRegisters, true), ready: true };
    while (!signal?.aborted) {
      if (task.ready) advance(task);
      if (task.result) return task.result;
      const failure = drainThreads();
      if (failure) return failure;
      if (!task.ready) await waitForWork();
    }
    return { stop: 'cancelled' };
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

  return { map, tryMap, unmap, bytes, span, string, readWord, writeWord, hostFunction, call, callAsync, callFromHost,
    useNativeService: (thunk, service) => wasm.register_native_service?.(thunk, service),
    useBrowserTaskScheduling() { browserTaskScheduling = typeof MessageChannel === 'function'; },
    waitForWork,
    spawn, drainThreads, onThreadExit(callback) { threadExitCallbacks.push(callback); },
    get hasThreads() { return threads.size > 0; }, get currentThread() { return currentThread; },
    withPvrtcPixels(address, length, width, height, twoBpp, rgb, usePixels) {
      bytes(address, length);
      const offset = wasm.decode_guest_pvrtc(address, length, width, height, twoBpp, rgb) >>> 0;
      if (!offset) throw new MissingGuestService('OpenGL PVRTC decode');
      try {
        usePixels(new Uint8Array(wasm.memory.buffer, offset, width * height * 4));
      } finally {
        wasm.release_guest_texture();
      }
    },
    memoryUsage: () => maps.reduce((sum, { length }) => sum + length, 0),
    memoryLimit: () => wasm.guest_memory_limit(),
    setMemoryLimit(length) {
      if (!wasm.set_guest_memory_limit(length)) throw new Error('Invalid guest memory limit');
    },
    close() {
      if (browserTasks) {
        browserTasks.channel.port1.close();
        browserTasks.channel.port2.close();
        browserTasks.pending.splice(0).forEach((resolve) => resolve());
      }
      threads.clear();
      maps.length = 0;
      wasm.reset_guest();
    } };
}
