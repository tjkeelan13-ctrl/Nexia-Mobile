import { MissingGuestService } from './guest.mjs';

const HAS_COPY_DISPOSE = 1 << 25;
const IS_GLOBAL = 1 << 28;
const NEEDS_FREE = 1 << 24;
const CAPTURE_OBJECT = 3;
const BLOCK_LENGTH = 20;
const MAX_BLOCK_LENGTH = 4096;
const MAX_DISPATCH_OBJECTS = 64;
const MAX_DISPATCH_JOBS = 64;

export function bindIosBlocks(guest, objc) {
  const stackClass = objc.hostClass('NSStackBlock');
  const globalClass = objc.hostClass('NSGlobalBlock');
  const heapClass = objc.hostClass('NSMallocBlock');
  const mainQueue = objc.allocate(4);
  const queues = new Map([[mainQueue, { pending: [] }]]);
  const workerQueues = new Map();
  const semaphores = new Map();
  const live = new Map();
  const spare = new Map();
  let pendingJobs = 0;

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

  const cleanup = guest.hostFunction('dispatch-block-cleanup', ([block], stack) => releaseSync(block, stack));
  const currentQueue = () => guest.currentThread === 0 ? mainQueue : workerQueues.get(guest.currentThread) ?? 0;
  function startWorker(handle, queue) {
    if (queue.worker || !queue.pending.length) return true;
    const job = queue.pending[0];
    const worker = guest.spawn(guest.readWord(job.block + 12), [job.block], (_value, result) => {
      workerQueues.delete(worker);
      queue.worker = 0;
      pendingJobs--;
      if (result.stop !== 'return') return;
      job.complete?.();
      startWorker(handle, queue);
      if (queue.released && !queue.worker && !queue.pending.length) queues.delete(handle);
    }, cleanup);
    if (!worker) return false;
    queue.pending.shift();
    queue.worker = worker;
    workerQueues.set(worker, handle);
    return true;
  }

  function enqueue(handle, block, stack, complete) {
    const queue = queues.get(handle);
    if (!queue || queue.released || !block || pendingJobs >= MAX_DISPATCH_JOBS) {
      throw new MissingGuestService('iOS dispatch queue submission');
    }
    const job = { block: copy(block, stack), complete };
    queue.pending.push(job);
    pendingJobs++;
    if (handle !== mainQueue && !startWorker(handle, queue)) {
      queue.pending.pop();
      pendingJobs--;
      releaseSync(job.block, stack);
      throw new MissingGuestService('iOS dispatch worker capacity');
    }
  }

  const dispatch = {
    _dispatch_queue_create([, attributes]) {
      if (attributes || queues.size >= MAX_DISPATCH_OBJECTS) throw new MissingGuestService('_dispatch_queue_create');
      const handle = objc.allocate(4);
      queues.set(handle, { pending: [] });
      return handle;
    },
    _dispatch_get_current_queue: currentQueue,
    _dispatch_async: ([queue, block], stack) => enqueue(queue, block, stack),
    _dispatch_sync([queue, block], stack) {
      if (queue === currentQueue()) throw new MissingGuestService('iOS synchronous dispatch on current queue');
      const { promise, resolve } = Promise.withResolvers();
      enqueue(queue, block, stack, resolve);
      return promise;
    },
    _dispatch_once([predicate, block], stack) {
      if (!predicate || !block) throw new MissingGuestService('_dispatch_once');
      const state = guest.readWord(predicate);
      if (state === 0xffffffff) return;
      if (state) throw new MissingGuestService('iOS recursive dispatch once');
      guest.writeWord(predicate, 1);
      try {
        guest.callFromHost(guest.readWord(block + 12), [block], stack);
        guest.writeWord(predicate, 0xffffffff);
      } catch (error) {
        guest.writeWord(predicate, 0);
        throw error;
      }
    },
    _dispatch_release([handle]) {
      if (handle === mainQueue) return;
      const queue = queues.get(handle);
      if (queue && !queue.released) {
        queue.released = true;
        if (!queue.pending.length && !queue.worker) queues.delete(handle);
        return;
      }
      const semaphore = semaphores.get(handle);
      if (!semaphore || semaphore.waiters.length) throw new MissingGuestService('_dispatch_release');
      semaphores.delete(handle);
    },
    _dispatch_semaphore_create([initial]) {
      if ((initial | 0) < 0 || semaphores.size >= MAX_DISPATCH_OBJECTS) return 0;
      const handle = objc.allocate(4);
      semaphores.set(handle, { count: initial, waiters: [] });
      return handle;
    },
    _dispatch_semaphore_signal([handle]) {
      const semaphore = semaphores.get(handle);
      if (!semaphore) throw new MissingGuestService('_dispatch_semaphore_signal');
      const waiter = semaphore.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.complete(0);
        return 1;
      }
      semaphore.count++;
      return 0;
    },
    _dispatch_semaphore_wait([handle, , low, high]) {
      const semaphore = semaphores.get(handle);
      if (!semaphore) throw new MissingGuestService('_dispatch_semaphore_wait');
      if (semaphore.count) {
        semaphore.count--;
        return 0;
      }
      const forever = low === 0xffffffff && high === 0xffffffff;
      const deadline = Number((BigInt(high) << 32n) | BigInt(low)) / 1e6;
      const delay = deadline - performance.now();
      if (!forever && delay <= 0) return 1;
      if (!forever && delay > 2147483647) throw new MissingGuestService('iOS dispatch semaphore deadline');
      return new Promise((complete) => {
        const waiter = { complete };
        if (!forever) waiter.timer = setTimeout(() => {
          semaphore.waiters.splice(semaphore.waiters.indexOf(waiter), 1);
          complete(1);
        }, delay);
        semaphore.waiters.push(waiter);
      });
    },
  };

  return {
    copy,
    invoke,
    close() {
      for (const semaphore of semaphores.values()) {
        semaphore.waiters.forEach(({ timer, complete }) => {
          clearTimeout(timer);
          complete(1);
        });
      }
    },
    async drain() {
      const job = queues.get(mainQueue).pending.shift();
      if (!job) return;
      const result = await invoke(job.block);
      pendingJobs--;
      if (result.stop !== 'return') return result;
      job.complete?.();
    },
    resolve(name) {
      if (name === '__NSConcreteGlobalBlock') return globalClass;
      if (name === '__NSConcreteStackBlock') return stackClass;
      if (name === '__dispatch_main_q') return mainQueue;
      if (Object.hasOwn(dispatch, name)) return guest.hostFunction(name, dispatch[name]);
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
