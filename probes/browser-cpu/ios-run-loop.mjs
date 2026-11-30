import { MissingGuestService } from './guest.mjs';

export function bindIosRunLoop(guest, objc) {
  const timers = new Map();
  const limit = 32;

  function schedule(receiver, low, high, stack) {
    if (timers.size >= limit) throw new MissingGuestService('UIKit timer capacity');
    const data = new DataView(new ArrayBuffer(8));
    data.setUint32(0, low, true);
    data.setUint32(4, high, true);
    const interval = data.getFloat64(0, true) * 1000;
    if (!Number.isFinite(interval) || interval > 2147483647) throw new MissingGuestService('UIKit timer interval');
    const target = guest.readWord(stack);
    const selector = guest.readWord(stack + 4);
    const userInfo = guest.readWord(stack + 8);
    const repeats = Boolean(guest.readWord(stack + 12));
    const period = Math.max(1, interval);
    const handle = objc.newObject(receiver, { userInfo });
    objc.retain(target);
    objc.retain(userInfo);
    objc.retain(handle);
    timers.set(handle, { target, selector, period, repeats, due: performance.now() + period });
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

  return {
    async run({ limit: ticks = 96, duration = 3500, drainInput } = {}) {
      let deadline = performance.now() + duration;
      let callbacks = 0;
      while (callbacks < ticks && timers.size) {
        const [handle, timer] = [...timers].reduce((first, next) => first[1].due <= next[1].due ? first : next);
        if (timer.due > deadline) break;
        const wait = timer.due - performance.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        if (!timers.has(handle)) continue;
        const missed = Math.max(0, Math.floor((performance.now() - timer.due) / timer.period));
        timer.due += (missed + 1) * timer.period;
        const result = await objc.invoke(timer.target, guest.string(timer.selector), handle);
        if (!timer.repeats) invalidate(handle);
        callbacks++;
        if (result.stop !== 'return') return { ...result, callbacks };
        if (callbacks === 1) deadline = performance.now() + duration;
        const event = await drainInput?.();
        if (event) return { ...event, callbacks };
      }
      return { stop: 'return', callbacks };
    },
  };
}
