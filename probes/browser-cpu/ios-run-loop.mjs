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

export function bindIosRunLoop(guest, objc, { frameClock } = {}) {
  const timers = new Map();
  const threads = [];
  let activeThread = 0;
  let mainThread;
  let mainRunLoop;
  let workerRunLoop;
  const limit = 32;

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
  objc.on('NSThread', '+isMainThread', () => Number(!activeThread));
  objc.on('NSRunLoop', '+mainRunLoop', (receiver) => mainRunLoop ??= objc.newObject(receiver, { immortal: true }));
  function current() {
    const cls = objc.hostClass('NSRunLoop');
    return activeThread ? workerRunLoop ??= objc.newObject(cls) : mainRunLoop ??= objc.newObject(cls, { immortal: true });
  }
  objc.on('NSRunLoop', '+currentRunLoop', current);
  objc.on('NSThread', '+currentThread', (receiver) => activeThread || (mainThread ??= objc.newObject(receiver, { immortal: true })));
  objc.on('NSThread', '+detachNewThreadSelector:toTarget:withObject:', (receiver, selector, target, stack) => {
    if (threads.length >= limit) throw new MissingGuestService('UIKit thread capacity');
    const argument = guest.readWord(stack);
    threads.push({ handle: objc.newObject(receiver), selector: guest.string(selector),
      target: objc.retain(target), argument: objc.retain(argument) });
  });
  function tryLock(receiver) {
    const lock = objc.objects.get(receiver);
    if (lock.depth && (lock.cls.name !== 'NSRecursiveLock' || lock.owner !== activeThread)) return 0;
    lock.owner = activeThread;
    lock.depth = (lock.depth ?? 0) + 1;
    return 1;
  }
  objc.on('NSLock', '-tryLock', tryLock);
  objc.on('NSLock', '-lock', (receiver) => {
    if (!tryLock(receiver)) throw new MissingGuestService('UIKit lock contention');
  });
  objc.on('NSLock', '-unlock', (receiver) => {
    const lock = objc.objects.get(receiver);
    if (!lock.depth || lock.owner !== activeThread) throw new MissingGuestService('UIKit lock ownership');
    lock.depth--;
  });

  async function drainThread() {
    const pending = threads.shift();
    if (!pending) return;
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

  return {
    current,
    async run({ limit: ticks = 96, duration = 3500, drainInput, signal, paused } = {}) {
      const live = Boolean(signal);
      let deadline = live ? Infinity : performance.now() + duration;
      let callbacks = 0;
      while (!signal?.aborted && (live || (callbacks < ticks && (timers.size || threads.length)))) {
        const event = await drainInput?.();
        objc.drainAutoreleased();
        if (event) return { ...event, callbacks };
        if (signal?.aborted) break;
        const background = await drainThread();
        objc.drainAutoreleased();
        if (background) return { ...background, callbacks };
        if (signal?.aborted) break;
        if (!timers.size || paused?.()) {
          if (!live) break;
          await waitForTimer(32, signal);
          continue;
        }
        const [handle, timer] = [...timers].reduce((first, next) => first[1].due <= next[1].due ? first : next);
        if (timer.due > deadline) break;
        const now = performance.now();
        const wait = timer.due - now;
        if (wait > 1) {
          // Pick a timer again after yielding so touches that arrived during the wait run first.
          await waitForTimer(Math.min(wait, live ? 32 : wait), signal);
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
