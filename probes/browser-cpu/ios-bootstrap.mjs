import { MissingGuestService } from './guest.mjs';

const OBJC_HEAP = 0x71000000;
const OBJC_HEAP_SIZE = 64 * 1024;

export function bindIosBootstrap(guest) {
  let next = OBJC_HEAP;
  guest.map(OBJC_HEAP, OBJC_HEAP_SIZE, true);
  const classes = new Map();
  const objects = new Map();
  const symbols = new Map();

  function allocate(words) {
    const address = next;
    next += words * 4;
    if (next > OBJC_HEAP + OBJC_HEAP_SIZE) throw new MissingGuestService('Objective-C bootstrap memory');
    return address;
  }

  function classRef(symbol) {
    if (symbols.has(symbol)) return symbols.get(symbol);
    const address = allocate(5);
    classes.set(address, symbol.slice(symbol.indexOf('$_') + 2));
    symbols.set(symbol, address);
    return address;
  }

  function send([receiver, selector]) {
    if (!receiver) return 0;
    const method = guest.string(selector);
    const object = objects.get(receiver);
    const className = classes.get(receiver) ?? object?.className;
    if (className !== 'NSAutoreleasePool') {
      throw new MissingGuestService('Objective-C ' + (className ?? 'guest object') + '.' + method);
    }
    if (classes.has(receiver) && method === 'alloc') {
      const handle = allocate(2);
      guest.writeWord(handle, receiver);
      objects.set(handle, { className, references: 1 });
      return handle;
    }
    if (object && method === 'init') return receiver;
    if (object && method === 'retain') {
      object.references++;
      return receiver;
    }
    if (object && (method === 'release' || method === 'drain')) {
      if (method === 'drain' || --object.references === 0) objects.delete(receiver);
      return 0;
    }
    throw new MissingGuestService('Objective-C ' + className + '.' + method);
  }

  const canary = allocate(1);
  guest.writeWord(canary, crypto.getRandomValues(new Uint32Array(1))[0]);
  return (name) => {
    if (name.startsWith('_OBJC_CLASS_$_') || name.startsWith('_OBJC_METACLASS_$_')) return classRef(name);
    switch (name) {
      case '___stack_chk_guard': return canary;
      case '_objc_msgSend': return guest.hostFunction(name, send);
      case '___stack_chk_fail': return guest.hostFunction(name, () => {
        throw new MissingGuestService('Guest stack check failed');
      });
      default: return undefined;
    }
  };
}
