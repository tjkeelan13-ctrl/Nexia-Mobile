import { MissingGuestService } from './guest.mjs';
import { createGles1, isFixedFunctionCall } from './gles1.mjs';
import { floatFromWord as float } from './ios-text.mjs';

function failure(service, details) {
  return new MissingGuestService(service, { stop: 'graphics-failure', ...details });
}

function checkError(gl, service) {
  const error = gl.getError();
  if (error !== gl.NO_ERROR) throw failure(service, { graphicsError: error });
}

export function bindEagl(guest, objc, { canvas: output, onFrame, scale = 1 } = {}) {
  let current = 0;
  const contexts = new Map();
  let frames = 0;
  let textures = 0;
  let drawCalls = 0;
  let framebufferStatus;

  function updateViewport(context) {
    const { gl, objects, bindings, viewport, drawableScale } = context;
    const bound = bindings.get(gl.FRAMEBUFFER);
    const factor = bound ? objects.get(bound)?.scale ?? 1 : drawableScale;
    gl.viewport(...viewport.map((value) => value * factor));
  }

  function getContext() {
    const context = contexts.get(current);
    if (!context || context.gl.isContextLost()) throw failure('EAGL context unavailable');
    return context;
  }

  objc.on('EAGLContext', '-initWithAPI:', (receiver, api) => {
    if (![1, 2].includes(api)) throw new MissingGuestService('Unsupported OpenGL ES profile');
    const canvas = output ?? (typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(1, 1) : undefined);
    const gl = canvas?.getContext('webgl', { alpha: false, depth: true, stencil: false, antialias: false });
    if (!gl) throw failure('WebGL context for EAGL');
    contexts.set(receiver, { gl, canvas, api, objects: new Map(), bindings: new Map(), next: 1, drawableScale: 1,
      viewport: [0, 0, canvas.width, canvas.height],
      fixed: createGles1(guest, gl) });
    return receiver;
  });
  objc.on('EAGLContext', '+setCurrentContext:', (_receiver, context) => {
    if (context && !contexts.has(context)) return 0;
    current = context;
    return 1;
  });
  objc.on('EAGLContext', '+currentContext', () => current);
  objc.on('EAGLContext', '-API', (receiver) => contexts.get(receiver)?.api ?? 0);
  objc.on('EAGLContext', '-renderbufferStorage:fromDrawable:', (receiver, target, drawable) => {
    const context = getContext();
    const { gl, canvas, objects, bindings } = context;
    const layer = objc.objects.get(drawable);
    const bounds = objc.objects.get(layer?.view)?.bounds;
    const buffer = objects.get(bindings.get(gl.RENDERBUFFER));
    if (current !== receiver || target !== gl.RENDERBUFFER || !bounds || !buffer) {
      throw failure('EAGL drawable configuration');
    }
    const width = Math.round(float(bounds[2]));
    const height = Math.round(float(bounds[3]));
    if (!(width > 0 && height > 0 && width * height <= 2048 * 2048)) throw failure('EAGL drawable dimensions');
    const guestScale = layer.scale ? float(layer.scale) : 1;
    if (!(guestScale >= 1 && guestScale <= 3)) throw failure('EAGL drawable scale');
    const [maxWidth, maxHeight] = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    const maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const factor = Math.max(1, Math.min(3, Math.floor(scale) || 1,
      Math.floor(Math.min(maxWidth, maxTexture) / width), Math.floor(Math.min(maxHeight, maxTexture) / height),
      Math.floor(Math.sqrt(2048 * 2048 / (width * height)))));
    const rasterWidth = width * factor;
    const rasterHeight = height * factor;
    if (canvas.width !== rasterWidth) canvas.width = rasterWidth;
    if (canvas.height !== rasterHeight) canvas.height = rasterHeight;
    const properties = objc.objects.get(layer.drawableProperties)?.values;
    const value = properties?.get('ColorFormat');
    const color = value ? objc.readString(value) : 'RGBA8';
    if (!['RGBA8', 'RGB565'].includes(color)) throw failure('EAGL drawable format');
    const format = color === 'RGBA8' ? gl.RGBA : gl.RGB;
    const type = color === 'RGBA8' ? gl.UNSIGNED_BYTE : gl.UNSIGNED_SHORT_5_6_5;
    const previous = gl.getParameter(gl.TEXTURE_BINDING_2D);
    buffer.texture ??= gl.createTexture();
    if (!buffer.texture) throw failure('WebGL drawable allocation');
    gl.bindTexture(gl.TEXTURE_2D, buffer.texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, format, rasterWidth, rasterHeight, 0, format, type, null);
    gl.bindTexture(gl.TEXTURE_2D, previous);
    checkError(gl, 'WebGL drawable storage');
    buffer.width = Math.round(width * guestScale);
    buffer.height = Math.round(height * guestScale);
    buffer.pointWidth = width;
    buffer.pointHeight = height;
    buffer.scale = factor;
    buffer.viewportScale = factor / guestScale;
    context.drawableScale = buffer.viewportScale;
    updateViewport(context);
    return 1;
  });
  objc.on('EAGLContext', '-presentRenderbuffer:', (receiver, target) => {
    const { gl, objects, bindings, fixed, canvas } = getContext();
    const rendered = objects.get(bindings.get(gl.RENDERBUFFER));
    if (receiver !== current || target !== gl.RENDERBUFFER || !rendered?.texture) throw failure('EAGL presentation drawable');
    const saved = [gl.DEPTH_TEST, gl.BLEND, gl.SCISSOR_TEST, gl.CULL_FACE].filter((flag) => gl.isEnabled(flag));
    const viewport = gl.getParameter(gl.VIEWPORT);
    const texture = gl.getParameter(gl.TEXTURE_BINDING_2D);
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      saved.forEach((flag) => gl.disable(flag));
      gl.viewport(0, 0, canvas.width, canvas.height);
      fixed.present(rendered.texture);
      checkError(gl, 'WebGL presentation');
      frames++;
      onFrame?.({ width: rendered.pointWidth, height: rendered.pointHeight, scale: rendered.scale });
      return 1;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, objects.get(bindings.get(gl.FRAMEBUFFER))?.object ?? null);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.viewport(...viewport);
      saved.forEach((flag) => gl.enable(flag));
    }
  });

  function nameObject(kind) {
    return ([count, dest]) => {
      if (count > 2048) throw failure('OpenGL object count');
      const context = getContext();
      const { gl, objects } = context;
      if (count) guest.bytes(dest, count * 4);
      for (let i = 0; i < count; i++) {
        const object = gl['create' + kind]();
        if (!object) throw failure('OpenGL allocation ' + kind);
        const id = context.next++;
        objects.set(id, { kind, object });
        guest.writeWord(dest + i * 4, id);
      }
    };
  }

  function bindObject(kind) {
    return ([target, id]) => {
      const context = getContext();
      const { gl, objects, bindings, fixed } = context;
      const value = objects.get(id);
      if (id && value?.kind !== kind) throw failure('OpenGL object ' + kind);
      gl['bind' + kind](target, value?.object ?? null);
      bindings.set(target, id);
      if (kind === 'Texture' && target === gl.TEXTURE_2D) fixed.textureFormat(value?.format);
      if (kind === 'Framebuffer' && target === gl.FRAMEBUFFER) updateViewport(context);
    };
  }

  function deleteObject(kind) {
    return ([count, source]) => {
      if (count > 2048) throw failure('OpenGL object count');
      const { gl, objects, bindings } = getContext();
      if (count) guest.bytes(source, count * 4);
      for (let i = 0; i < count; i++) {
        const id = guest.readWord(source + i * 4);
        const entry = objects.get(id);
        if (entry?.kind !== kind) continue;
        gl['delete' + kind](entry.object);
        if (entry.texture) gl.deleteTexture(entry.texture);
        objects.delete(id);
        for (const [target, bound] of bindings) {
          if (bound === id) bindings.delete(target);
        }
      }
    };
  }

  function uploadTexture([target, level, internal, width], stack) {
    const { gl, bindings, objects, fixed } = getContext();
    const [height, border, format, type, address] = [0, 4, 8, 12, 16].map((offset) => guest.readWord(stack + offset));
    const channels = new Map([[gl.ALPHA, 1], [gl.LUMINANCE, 1], [gl.LUMINANCE_ALPHA, 2], [gl.RGB, 3], [gl.RGBA, 4]]);
    const packed = [gl.UNSIGNED_SHORT_4_4_4_4, gl.UNSIGNED_SHORT_5_5_5_1, gl.UNSIGNED_SHORT_5_6_5].includes(type);
    if ((!packed && type !== gl.UNSIGNED_BYTE) || !channels.has(format) || width > 4096 || height > 4096 ||
        border !== 0) throw failure('OpenGL texture image layout');
    const row = width * (packed ? 2 : channels.get(format));
    const alignment = gl.getParameter(gl.UNPACK_ALIGNMENT);
    const stride = Math.ceil(row / alignment) * alignment;
    const size = height ? (height - 1) * stride + row : 0;
    let pixels = null;
    if (address) {
      const bytes = guest.bytes(address, size);
      pixels = packed ? new Uint16Array(bytes.slice().buffer) : bytes;
    }
    gl.texImage2D(target, level, internal, width, height, border, format, type, pixels);
    checkError(gl, 'WebGL texture upload');
    if (target === gl.TEXTURE_2D && level === 0) {
      const texture = objects.get(bindings.get(target));
      if (texture) texture.format = internal;
      fixed.textureFormat(internal);
    }
    if (pixels) textures++;
  }

  const calls = {
    _glGenTextures: nameObject('Texture'),
    _glBindTexture: bindObject('Texture'),
    _glDeleteTextures: deleteObject('Texture'),
    _glGenFramebuffersOES: nameObject('Framebuffer'),
    _glBindFramebufferOES: bindObject('Framebuffer'),
    _glDeleteFramebuffersOES: deleteObject('Framebuffer'),
    _glGenRenderbuffersOES: nameObject('Renderbuffer'),
    _glBindRenderbufferOES: bindObject('Renderbuffer'),
    _glDeleteRenderbuffersOES: deleteObject('Renderbuffer'),
    _glFramebufferRenderbufferOES([target, attachment, renderbufferTarget, id]) {
      const context = getContext();
      const { gl, objects, bindings } = context;
      const buffer = objects.get(id);
      if (id && buffer?.kind !== 'Renderbuffer') throw failure('OpenGL framebuffer attachment');
      if (buffer?.texture) gl.framebufferTexture2D(target, attachment, gl.TEXTURE_2D, buffer.texture, 0);
      else gl.framebufferRenderbuffer(target, attachment, renderbufferTarget, buffer?.object ?? null);
      checkError(gl, 'WebGL framebuffer attachment');
      const framebuffer = objects.get(bindings.get(gl.FRAMEBUFFER));
      if (framebuffer && attachment === gl.COLOR_ATTACHMENT0) {
        framebuffer.scale = buffer?.viewportScale ?? 1;
        updateViewport(context);
      }
    },
    _glCheckFramebufferStatusOES([target]) {
      const { gl } = getContext();
      framebufferStatus = gl.checkFramebufferStatus(target);
      return framebufferStatus;
    },
    _glGetRenderbufferParameterivOES([target, parameter, dest]) {
      const { gl, objects, bindings } = getContext();
      const buffer = objects.get(bindings.get(gl.RENDERBUFFER));
      let value;
      if (buffer?.texture && parameter === gl.RENDERBUFFER_WIDTH) value = buffer.width;
      else if (buffer?.texture && parameter === gl.RENDERBUFFER_HEIGHT) value = buffer.height;
      else value = gl.getRenderbufferParameter(target, parameter);
      guest.writeWord(dest, value);
    },
    _glGetIntegerv([property, dest]) {
      const { gl, bindings, fixed, viewport } = getContext();
      const targets = new Map([[gl.FRAMEBUFFER_BINDING, gl.FRAMEBUFFER], [gl.RENDERBUFFER_BINDING, gl.RENDERBUFFER],
        [gl.TEXTURE_BINDING_2D, gl.TEXTURE_2D]]);
      const value = targets.has(property) ? bindings.get(targets.get(property)) ?? 0
        : property === gl.VIEWPORT ? viewport : property === gl.TEXTURE_2D ? Number(fixed.textured) : gl.getParameter(property);
      if (Array.isArray(value) || ArrayBuffer.isView(value)) value.forEach((word, i) => guest.writeWord(dest + 4 * i, word));
      else if (typeof value === 'number' || typeof value === 'boolean') guest.writeWord(dest, Number(value));
      else throw failure('OpenGL integer parameter');
    },
    _glTexImage2D: uploadTexture,
    _glTexParameteri: ([target, property, value]) => getContext().gl.texParameteri(target, property, value),
    _glViewport(args) {
      const context = getContext();
      context.viewport = args.map((value) => value | 0);
      updateViewport(context);
    },
    _glClear: ([mask]) => getContext().gl.clear(mask),
    _glClearColor: (rgba) => getContext().gl.clearColor(...rgba.map(float)),
    _glClearDepthf: ([depth]) => getContext().gl.clearDepth(float(depth)),
    _glBlendFunc: ([source, dest]) => getContext().gl.blendFunc(source, dest),
    _glGetError: () => getContext().gl.getError(),
  };
  return {
    resolve(name) {
      if (Object.hasOwn(calls, name)) return guest.hostFunction(name, calls[name]);
      if (isFixedFunctionCall(name)) return guest.hostFunction(name, (args, stack) => {
        const { fixed } = getContext();
        const result = fixed.calls[name](args, stack);
        if (name === '_glDrawArrays' && args[2]) {
          drawCalls++;
        }
        return result;
      });
      return undefined;
    },
    get ready() { return contexts.size > 0; },
    get frames() { return frames; },
    get textures() { return textures; },
    get drawCalls() { return drawCalls; },
    get framebufferStatus() { return framebufferStatus; },
    close() {
      for (const { gl, objects, fixed } of contexts.values()) {
        fixed.close();
        for (const entry of objects.values()) {
          gl['delete' + entry.kind](entry.object);
          if (entry.texture) gl.deleteTexture(entry.texture);
        }
      }
      contexts.clear();
    },
  };
}
