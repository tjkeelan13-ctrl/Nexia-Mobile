import { wordFromFloat } from './ios-text.mjs';
import { doubleResult, MissingGuestService } from './guest.mjs';

const SELECTORS = new Map([
  ['down', ['touchesBegan:withEvent:', 0]], ['move', ['touchesMoved:withEvent:', 1]],
  ['up', ['touchesEnded:withEvent:', 3]], ['cancel', ['touchesCancelled:withEvent:', 4]],
]);

export function bindIosTouches(guest, objc, pixelsPerPoint = 1) {
  const active = new Map();
  const mutation = objc.allocate(4);
  const objects = objc.objects;

  objc.on('UIView', '-isMultipleTouchEnabled', (receiver) => Number(Boolean(objects.get(receiver).multitouch)));

  objc.on('NSSet', '+setWithObjects:', (receiver, first, second, stack) => {
    const items = new Set();
    for (let i = 0, item = first; item; i++) {
      if (i >= 64) throw new MissingGuestService('UIKit set capacity');
      items.add(item);
      item = i === 0 ? second : guest.readWord(stack + 4 * (i - 1));
    }
    return objc.newObject(receiver, { items: Array.from(items) });
  });
  objc.on('NSSet', '-count', (set) => objects.get(set).items.length);
  objc.on('NSSet', '-allObjects', (set) => {
    const items = objects.get(set).items.map(objc.retain);
    return objc.autorelease(objc.newObject(objc.hostClass('NSArray'), {
      items, dispose: () => items.forEach((item) => objc.release(item)),
    }));
  });
  objc.on('UIEvent', '-allTouches', (event) => objects.get(event).touches);
  objc.on('UIEvent', '-timestamp', (event) => doubleResult(objects.get(event).timestamp ?? 0));
  objc.on('UITouch', '-phase', (touch) => objects.get(touch).phase);
  objc.on('UITouch', '-timestamp', (touch) => doubleResult(objects.get(touch).timestamp ?? 0));
  objc.on('UITouch', '-view', (touch) => objects.get(touch).target);
  objc.on('UITouch', '-tapCount', () => 1);
  objc.onStructure('UITouch', 'locationInView:', (touch) => {
    const point = objects.get(touch);
    const scale = point.pixelsPerPoint ?? 1;
    return [wordFromFloat(point.x / scale), wordFromFloat(point.y / scale)];
  });

  function enumerate(receiver, state, buffer, stack) {
    const object = objects.get(receiver);
    const keys = !object.items && object.values;
    const items = keys ? [...keys.keys()] : object.items;
    const offset = guest.readWord(state);
    const count = Math.min(guest.readWord(stack), Math.max(0, items.length - offset));
    if (!count) return 0;
    guest.bytes(buffer, count * 4);
    for (let i = 0; i < count; i++) {
      const item = items[offset + i];
      const object = !keys ? item : typeof item === 'number'
        ? objc.newObject(objc.hostClass('NSNumber'), { number: item }) : objc.stringObject(item);
      guest.writeWord(buffer + i * 4, object);
    }
    guest.writeWord(state, offset + count);
    guest.writeWord(state + 4, buffer);
    guest.writeWord(state + 8, mutation);
    return count;
  }
  const enumeration = '-countByEnumeratingWithState:objects:count:';
  objc.on('NSSet', enumeration, enumerate);
  objc.on('NSArray', enumeration, enumerate);
  objc.on('NSDictionary', enumeration, enumerate);

  function touchView(root) {
    const visited = new Set();
    const pending = root ? [root] : [];
    while (pending.length) {
      const view = pending.pop();
      if (visited.has(view)) continue;
      visited.add(view);
      const object = objects.get(view);
      if (!object || object.hidden || object.interaction === false) continue;
      if (objc.find(object.cls, 'touchesBegan:withEvent:')) return view;
      pending.push(...(object.children ?? []).filter(Boolean));
    }
    return 0;
  }

  async function deliver(root, { id, phase, x, y, timestamp = performance.now() / 1000 }, overlayTarget) {
    const mapping = SELECTORS.get(phase);
    if (!mapping || !Number.isSafeInteger(id) || ![x, y, timestamp].every(Number.isFinite)) return undefined;
    let touch = active.get(id);
    if (phase === 'down') {
      if (touch || active.size >= 16) return undefined;
      const target = overlayTarget || touchView(root);
      if (!target) return undefined;
      if ([...active.values()].some((contact) => objects.get(contact).target === target)) {
        // A game view can override the getter even if it never calls UIView's setter.
        const enabled = await objc.invoke(target, 'isMultipleTouchEnabled');
        if (enabled.stop !== 'return') return enabled;
        if (!enabled.value) return undefined;
      }
      const scale = typeof pixelsPerPoint === 'function' ? pixelsPerPoint() : pixelsPerPoint;
      touch = objc.newObject(objc.hostClass('UITouch'), {
        target: objc.retain(target), pixelsPerPoint: overlayTarget ? 1 : scale,
        dispose: () => objc.release(target),
      });
      active.set(id, touch);
    }
    if (!touch) return undefined;
    const [selector, code] = mapping;
    const state = objects.get(touch);
    Object.assign(state, { x, y, phase: code, timestamp });
    const setClass = objc.hostClass('NSSet');
    const touches = objc.newObject(setClass, { items: [touch] });
    for (const contact of active.values()) {
      if (contact !== touch) objects.get(contact).phase = 2; // UITouchPhaseStationary
    }
    const all = objc.newObject(setClass, { items: [...active.values()] });
    const event = objc.newObject(objc.hostClass('UIEvent'), { touches: all, timestamp });
    try {
      const target = objects.get(state.target);
      if (!target || !objc.find(target.cls, selector)) return undefined;
      return await objc.invoke(state.target, selector, touches, event);
    } finally {
      if (phase === 'up' || phase === 'cancel') {
        active.delete(id);
        objc.release(touch);
      }
      objc.release(event);
      objc.release(touches);
      objc.release(all);
    }
  }

  return { deliver };
}
