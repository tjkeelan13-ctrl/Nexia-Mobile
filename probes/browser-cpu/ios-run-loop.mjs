import { MissingGuestService } from './guest.mjs';

function waitForTimer(delay, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

export function bindIosRunLoop(guest, objc, { frameClock, concurrent = false } = {}) {
  const timers = new Map();
  const threads = [];
  const mainRequests = [];
  let activeThread = 0;
  let mainThread;
  let mainRunLoop;
  let workerRunLoop;
  const backgroundThreads = new Map();
  const backgroundLoops = new Map();
  const limit = 32;
  const thread = () => concurrent ? backgroundThreads.get(guest.currentThread) ?? 0 : activeThread;

  function schedule(receiver, low, high, stack) {
    if (timers.size >= limit) throw new MissingGuestService('UIKit timer capacity');
    const data = new DataView(new ArrayBuffer(8));
    data.setUint32(0, low, true);
    data.setUint32(4, high, true);
    const interval = data.getFloat64(0, true) * 1000;
    if (!Number.isFinite(interval) || interval > 2147483647) throw new MissingGuestService('UIKit timer interval');
    const target = guest.readWord(stack);
    const selector = guest.string(guest.readWord(stack + 4));
    const userInfo = guest.readWord(stack + 8);
    const repeats = Boolean(guest.readWord(stack + 12));
    const period = Math.max(1, interval);
    const handle = objc.newObject(receiver, { userInfo });
    objc.retain(target);
    objc.retain(userInfo);
    objc.retain(handle);
    const now = performance.now();
    timers.set(handle, { target, selector, period, repeats, due: now + period, lastFired: now });
    return handle;
  }

  function invalidate(handle) {
    const timer = timers.get(handle);
    if (!timer) return;
    timers.delete(handle);
    objc.release(timer.target);
    objc.release(objc.objects.get(handle)?.userInfo);
    objc.release(handle);
  }

  objc.on('NSTimer', '+scheduledTimerWithTimeInterval:target:selector:userInfo:repeats:', schedule);
  objc.on('NSTimer', '-invalidate', invalidate);
  objc.on('NSTimer', '-isValid', (handle) => Number(timers.has(handle)));
  objc.on('NSTimer', '-userInfo', (handle) => objc.objects.get(handle).userInfo);
  objc.on('NSThread', '+isMainThread', () => Number(concurrent ? guest.currentThread === 0 : !activeThread));
  objc.on('NSRunLoop', '+mainRunLoop', (receiver) => mainRunLoop ??= objc.newObject(receiver, { immortal: true }));
  function current() {
    const cls = objc.hostClass('NSRunLoop');
    if (concurrent && guest.currentThread) {
      const id = guest.currentThread;
      if (!backgroundLoops.has(id)) backgroundLoops.set(id, objc.newObject(cls));
      return backgroundLoops.get(id);
    }
    return activeThread ? workerRunLoop ??= objc.newObject(cls) : mainRunLoop ??= objc.newObject(cls, { immortal: true });
  }
  objc.on('NSRunLoop', '+currentRunLoop', current);
  objc.on('NSThread', '+currentThread', (receiver) => {
    if (concurrent && guest.currentThread && !backgroundThreads.has(guest.currentThread)) {
      backgroundThreads.set(guest.currentThread, objc.newObject(receiver));
    }
    return thread() || (mainThread ??= objc.newObject(receiver, { immortal: true }));
  });
  objc.on('NSThread', '+detachNewThreadSelector:toTarget:withObject:', (receiver, selector, target, stack) => {
    if (threads.length >= limit) throw new MissingGuestService('UIKit thread capacity');
    const argument = guest.readWord(stack);
    threads.push({ handle: objc.newObject(receiver), selector: guest.string(selector),
      target: objc.retain(target), argument: objc.retain(argument) });
  });
  objc.on('NSObject', '-performSelectorOnMainThread:withObject:waitUntilDone:', (receiver, selector, argument, stack) => {
    const wait = Boolean(guest.readWord(stack));
    if (wait && (concurrent ? guest.currentThread === 0 : !activeThread)) {
      guest.callFromHost(objc.message, [receiver, selector, argument], stack);
      return;
    }
    if (mainRequests.length >= 128) throw new MissingGuestService('UIKit main thread request capacity');
    const request = { receiver: objc.retain(receiver), selector: guest.string(selector), argument: objc.retain(argument) };
    mainRequests.push(request);
    if (wait) return new Promise((resolve) => { request.complete = resolve; });
  });
  function tryLock(receiver) {
    const lock = objc.objects.get(receiver);
    const owner = concurrent ? guest.currentThread : activeThread;
    if (lock.depth && (lock.cls.name !== 'NSRecursiveLock' || lock.owner !== owner)) return 0;
    lock.owner = owner;
    lock.depth = (lock.depth ?? 0) + 1;
    return 1;
  }
  objc.on('NSLock', '-tryLock', tryLock);
  objc.on('NSLock', '-lock', (receiver) => {
    if (!tryLock(receiver)) throw new MissingGuestService('UIKit lock contention');
  });
  objc.on('NSLock', '-unlock', (receiver) => {
    const lock = objc.objects.get(receiver);
    if (!lock.depth || lock.owner !== (concurrent ? guest.currentThread : activeThread)) {
      throw new MissingGuestService('UIKit lock ownership');
    }
    lock.depth--;
  });

  async function drainThread() {
    const pending = threads.shift();
    if (!pending) return;
    if (concurrent) {
      const id = guest.spawn(objc.message, [pending.target, objc.cString(pending.selector), pending.argument], () => {
        objc.release(backgroundLoops.get(id));
        backgroundLoops.delete(id);
        backgroundThreads.delete(id);
        objc.release(pending.handle);
        objc.release(pending.target);
        objc.release(pending.argument);
      });
      if (!id) {
        objc.release(pending.handle);
        objc.release(pending.target);
        objc.release(pending.argument);
        throw new MissingGuestService('UIKit thread capacity');
      }
      backgroundThreads.set(id, pending.handle);
      return;
    }
    activeThread = pending.handle;
    try {
      const result = await objc.invoke(pending.target, pending.selector, pending.argument);
      if (result.stop !== 'return') return result;
    } finally {
      activeThread = 0;
      objc.release(workerRunLoop);
      workerRunLoop = 0;
      objc.release(pending.handle);
      objc.release(pending.target);
      objc.release(pending.argument);
    }
  }
  async function drainMain() {
    const request = mainRequests.shift();
    if (!request) return;
    try {
      const result = await objc.invoke(request.receiver, request.selector, request.argument);
      if (result.stop !== 'return') return result;
    } finally {
      objc.release(request.receiver);
      objc.release(request.argument);
      request.complete?.();
    }
  }

  return {
    current,
    async run({ limit: ticks = 96, duration = 3500, drainInput, signal, paused } = {}) {
      const live = Boolean(signal);
      let deadline = live ? Infinity : performance.now() + duration;
      let callbacks = 0;
      while (!signal?.aborted && (live || (callbacks < ticks &&
          (timers.size || threads.length || mainRequests.length ||
            (concurrent && guest.hasThreads && performance.now() < deadline))))) {
        const event = await drainInput?.();
        objc.drainAutoreleased();
        if (event) return { ...event, callbacks };
        const main = await drainMain();
        if (main) return { ...main, callbacks };
        if (signal?.aborted) break;
        const background = await drainThread();
        objc.drainAutoreleased();
        if (background) return { ...background, callbacks };
        if (signal?.aborted) break;
        const backgroundWork = concurrent && guest.hasThreads;
        const isPaused = paused?.();
        if (!timers.size || isPaused) {
          if (!live && !backgroundWork) break;
          if (backgroundWork && !isPaused) await guest.waitForWork(32);
          else await waitForTimer(backgroundWork ? 4 : 32, signal);
          continue;
        }
        const [handle, timer] = [...timers].reduce((first, next) => first[1].due <= next[1].due ? first : next);
        if (timer.due > deadline) break;
        const now = performance.now();
        const wait = timer.due - now;
        if (wait > 1) {
          // Pick a timer again after yielding so touches that arrived during the wait run first.
          const delay = Math.min(wait, live ? 32 : wait);
          if (backgroundWork) await guest.waitForWork(delay);
          else await waitForTimer(delay, signal);
          continue;
        }
        const missed = Math.max(0, Math.floor(-wait / timer.period));
        timer.due += (missed + 1) * timer.period;
        if (live && missed && timer.repeats && timer.selector === frameClock?.selector) {
          // Resume simulation by one original interval when WebKit could not deliver earlier frames.
          frameClock.skip(Math.max(0, now - timer.lastFired - timer.period) / 1000);
        }
        timer.lastFired = now;
        const result = await objc.invoke(timer.target, timer.selector, handle);
        objc.drainAutoreleased();
        if (!timer.repeats) invalidate(handle);
        callbacks++;
        if (result.stop !== 'return') return { ...result, callbacks };
        if (!live && callbacks === 1) deadline = performance.now() + duration;
        if (live && performance.now() >= timer.due) {
          // A slow guest callback can leave the next tick overdue. Give WebKit a turn to dispatch input and paint.
          await waitForTimer(0, signal);
        }
      }
      return { stop: 'return', callbacks };
    },
  };
}
