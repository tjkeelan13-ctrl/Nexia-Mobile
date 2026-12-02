import { MissingGuestService } from './guest.mjs';

const HAS_COPY_DISPOSE = 1 << 25;
const IS_GLOBAL = 1 << 28;
const NEEDS_FREE = 1 << 24;
const CAPTURE_OBJECT = 3;
const BLOCK_LENGTH = 20;
const MAX_BLOCK_LENGTH = 4096;

export function bindIosBlocks(guest, objc) {
  const stackClass = objc.hostClass('NSStackBlock');
  const globalClass = objc.hostClass('NSGlobalBlock');
  const heapClass = objc.hostClass('NSMallocBlock');
  const mainQueue = objc.allocate(4);
  const queued = [];
  const live = new Map();
  const spare = new Map();

  function copy(block, stack) {
    if (!block) return 0;
    const previous = live.get(block);
    if (previous) {
      previous.references++;
      return block;
    }
    const cls = guest.readWord(block);
    const flags = guest.readWord(block + 4);
    if (cls === globalClass && flags & IS_GLOBAL) return block;
    if (cls !== stackClass || live.size >= 64) throw new MissingGuestService('iOS block copy');

    const descriptor = guest.readWord(block + 16);
    const size = guest.readWord(descriptor + 4);
    if (size < BLOCK_LENGTH || size > MAX_BLOCK_LENGTH) throw new MissingGuestService('iOS block descriptor size');
    if (!spare.has(size)) spare.set(size, []);
    const slots = spare.get(size);
    const address = slots.pop() ?? objc.allocate(size);
    const hasHelpers = Boolean(flags & HAS_COPY_DISPOSE);
    try {
      guest.bytes(address, size).set(guest.bytes(block, size));
      guest.writeWord(address, heapClass);
      guest.writeWord(address + 4, flags | NEEDS_FREE);
      if (hasHelpers) guest.callFromHost(guest.readWord(descriptor + 8), [address, block], stack);
    } catch (error) {
      slots.push(address);
      throw error;
    }
    live.set(address, { slots, references: 1, dispose: hasHelpers ? guest.readWord(descriptor + 12) : 0 });
    return address;
  }

  function release(block) {
    const entry = live.get(block);
    if (!entry || --entry.references) return;
    live.delete(block);
    return entry;
  }

  function releaseSync(block, stack) {
    const entry = release(block);
    if (!entry) return;
    try {
      if (entry.dispose) guest.callFromHost(entry.dispose, [block], stack);
    } finally {
      entry.slots.push(block);
    }
  }
  for (const cls of ['NSStackBlock', 'NSGlobalBlock', 'NSMallocBlock']) {
    objc.on(cls, '-copyWithZone:', (receiver, _zone, _unused, stack) => copy(receiver, stack));
    objc.on(cls, '-copy', (receiver, _a, _b, stack) => copy(receiver, stack));
    objc.on(cls, '-retain', (receiver) => {
      const entry = live.get(receiver);
      if (entry) entry.references++;
      return receiver;
    });
    objc.on(cls, '-release', (receiver, _a, _b, stack) => releaseSync(receiver, stack));
  }

  async function invoke(block, ...args) {
    const result = await guest.callAsync(guest.readWord(block + 12), [block, ...args]);
    const entry = release(block);
    if (!entry) return result;
    try {
      if (!entry.dispose || result.stop === 'cancelled') return result;
      const disposed = await guest.callAsync(entry.dispose, [block]);
      return result.stop === 'return' && disposed.stop !== 'return' ? disposed : result;
    } finally {
      entry.slots.push(block);
    }
  }

  return {
    copy,
    invoke,
    async drain() {
      const block = queued.shift();
      if (!block) return;
      const result = await invoke(block);
      if (result.stop !== 'return') return result;
    },
    resolve(name) {
      if (name === '__NSConcreteGlobalBlock') return globalClass;
      if (name === '__NSConcreteStackBlock') return stackClass;
      if (name === '__dispatch_main_q') return mainQueue;
      if (name === '_dispatch_async') return guest.hostFunction(name, ([queue, block], stack) => {
        if (queue !== mainQueue || !block || queued.length >= 64) throw new MissingGuestService('iOS main dispatch queue');
        queued.push(copy(block, stack));
      });
      if (name === '__Block_copy') return guest.hostFunction(name, ([block], stack) => copy(block, stack));
      if (name === '__Block_release') return guest.hostFunction(name, ([block], stack) => releaseSync(block, stack));
      if (name === '__Block_object_assign') return guest.hostFunction(name, ([dest, source, flags]) => {
        if (flags !== CAPTURE_OBJECT) throw new MissingGuestService('iOS block capture type');
        guest.writeWord(dest, objc.retain(source));
      });
      if (name === '__Block_object_dispose') return guest.hostFunction(name, ([source, flags]) => {
        if (flags !== CAPTURE_OBJECT) throw new MissingGuestService('iOS block capture type');
        objc.release(source);
      });
    },
  };
}
