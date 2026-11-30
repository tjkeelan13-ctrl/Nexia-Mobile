import { MissingGuestService } from './guest.mjs';

const word = new DataView(new ArrayBuffer(4));
function float(bits) {
  word.setUint32(0, bits, true);
  return word.getFloat32(0, true);
}

export function bindEagl(guest, objc) {
  let current = 0;
  const contexts = new Map();

  objc.on('EAGLContext', '-initWithAPI:', (receiver, api) => {
    if (![1, 2].includes(api)) throw new MissingGuestService('Unsupported OpenGL ES profile');
    const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(1, 1) : undefined;
    const gl = canvas?.getContext('webgl', { alpha: false, depth: true, stencil: false, antialias: false });
    if (!gl) throw new MissingGuestService('WebGL context for EAGL');
    contexts.set(receiver, { gl, api, objects: new Map(), next: 1 });
    return receiver;
  });
  objc.on('EAGLContext', '+setCurrentContext:', (_receiver, context) => {
    if (context && !contexts.has(context)) return 0;
    current = context;
    return 1;
  });
  objc.on('EAGLContext', '+currentContext', () => current);
  objc.on('EAGLContext', '-API', (receiver) => contexts.get(receiver)?.api ?? 0);

  function getContext() {
    const context = contexts.get(current);
    if (!context || context.gl.isContextLost()) throw new MissingGuestService('Current EAGL context');
    return context;
  }

  function nameObject(kind) {
    return ([count, dest]) => {
      if (count > 2048) throw new MissingGuestService('OpenGL object count');
      const context = getContext();
      const { gl, objects } = context;
      // Verify the entire output buffer before creating any GPU objects.
      if (count) guest.bytes(dest, count * 4);
      for (let i = 0; i < count; i++) {
        const object = gl['create' + kind]();
        if (!object) throw new MissingGuestService('OpenGL allocation ' + kind);
        const id = context.next++;
        objects.set(id, { kind, object });
        guest.writeWord(dest + i * 4, id);
      }
    };
  }

  function bindObject(kind) {
    return ([target, id]) => {
      const { gl, objects } = getContext();
      const value = objects.get(id);
      if (id && value?.kind !== kind) throw new MissingGuestService('OpenGL object ' + kind);
      gl['bind' + kind](target, value?.object ?? null);
    };
  }

  const calls = {
    _glGenTextures: nameObject('Texture'),
    _glBindTexture: bindObject('Texture'),
    _glGenFramebuffersOES: nameObject('Framebuffer'),
    _glBindFramebufferOES: bindObject('Framebuffer'),
    _glGenRenderbuffersOES: nameObject('Renderbuffer'),
    _glBindRenderbufferOES: bindObject('Renderbuffer'),
    _glViewport: ([x, y, width, height]) => getContext().gl.viewport(x | 0, y | 0, width | 0, height | 0),
    _glClear: ([mask]) => getContext().gl.clear(mask),
    _glClearColor: (rgba) => getContext().gl.clearColor(...rgba.map(float)),
    _glClearDepthf: ([depth]) => getContext().gl.clearDepth(float(depth)),
    _glBlendFunc: ([source, dest]) => getContext().gl.blendFunc(source, dest),
    _glGetError: () => getContext().gl.getError(),
  };
  return {
    resolve(name) { return Object.hasOwn(calls, name) ? guest.hostFunction(name, calls[name]) : undefined; },
    get ready() { return contexts.size > 0; },
  };
}
