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

const legacyTextureFunctions = new Map([
  ['texture2D', 'texture'], ['textureCube', 'texture'], ['texture2DProj', 'textureProj'],
  ['texture2DLod', 'textureLod'], ['textureCubeLod', 'textureLod'], ['texture2DProjLod', 'textureProjLod'],
  ['texture2DLodEXT', 'textureLod'], ['textureCubeLodEXT', 'textureLod'], ['texture2DProjLodEXT', 'textureProjLod'],
  ['texture2DGradEXT', 'textureGrad'], ['textureCubeGradEXT', 'textureGrad'], ['texture2DProjGradEXT', 'textureProjGrad'],
]);
const vertexComponentBytes = new Map([
  [0x1400, 1], [0x1401, 1], [0x1402, 2], [0x1403, 2], [0x1406, 4], [0x8d61, 2],
]);
const indexComponentBytes = new Map([[0x1401, 1], [0x1403, 2], [0x1405, 4]]);
const MAX_CLIENT_BUFFER_BYTES = 48 * 1024 * 1024;

// Some WebKit renderers hold a whole frame of work until the MSAA resolve
// or final presentation draw. Only batch after repeated stalls. A fast
// tile-based GPU should normally keep the entire render pass together.
export function createDrawSubmission(gl) {
  let slow = 0;
  let fast = 0;
  let batching = false;
  let draws = 0;
  let submissions = 0;
  let resolveMs = 0;
  return {
    drawn() {
      draws++;
      if (batching && draws % 32 === 0 && submissions < 8) {
        gl.flush();
        submissions++;
      }
    },
    resolved(ms) { resolveMs += ms; },
    presented(presentMs = 0) {
      const sample = { draws, submissions, resolveMs, presentMs };
      const waitMs = resolveMs + presentMs;
      if (!batching) {
        slow = waitMs >= 4 && draws >= 32 ? slow + 1 : 0;
        if (slow === 3) batching = true;
      } else {
        fast = waitMs <= 1 ? fast + 1 : 0;
        if (fast === 60) {
          batching = false;
          slow = fast = 0;
        }
      }
      draws = submissions = resolveMs = 0;
      return sample;
    },
  };
}

function upgradeGles2Shader(source, fragment) {
  if (/^\s*#\s*version\s+300\s+es\b/.test(source)) return source;
  const replacements = new Map(legacyTextureFunctions);
  replacements.set('attribute', 'in');
  replacements.set('varying', fragment ? 'in' : 'out');
  replacements.set('gl_FragDepthEXT', 'gl_FragDepth');
  const color = 'nexiaFragColor';
  const targets = 'nexiaFragTargets';
  replacements.set('gl_FragColor', color);
  replacements.set('gl_FragData', targets);
  const outputs = new Set();
  const upgraded = source
    .replace(/^\s*#\s*version\s+100[ \t]*\r?\n/m, '\n')
    .replace(/^[ \t]*#\s*extension\s+GL_(?:OES_standard_derivatives|EXT_(?:shader_texture_lod|frag_depth|draw_buffers))\s*:[^\n]*/gm, '')
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|\b[A-Za-z_]\w*\b/g, (token) => {
      const value = replacements.get(token) ?? token;
      if (value === color || value === targets) outputs.add(value);
      return value;
    });
  const prefix = /^(?:(?:[ \t]*#[^\n]*\n)|[\s\n]|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*/.exec(upgraded)[0];
  const declarations = fragment ? [...outputs].map((name) => name === color
    ? `layout(location = 0) out mediump vec4 ${color};\n`
    : `layout(location = 0) out mediump vec4 ${targets}[gl_MaxDrawBuffers];\n`).join('') : '';
  return '#version 300 es\n' + prefix + '\n' + declarations + upgraded.slice(prefix.length);
}

export function bindEagl(guest, objc, { canvas: output, onFrame, scale = 1, multisampling = true } = {}) {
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
    const gl = canvas?.getContext(api === 2 ? 'webgl2' : 'webgl',
      { alpha: false, depth: true, stencil: api === 2, antialias: false });
    if (!gl) throw failure('WebGL context for EAGL');
    contexts.set(receiver, { gl, canvas, api, objects: new Map(), bindings: new Map(), next: 1, drawableScale: 1,
      submission: api === 2 ? createDrawSubmission(gl) : undefined,
      uniforms: new Map(), vertexArray: api === 2 ? gl.createVertexArray() : undefined,
      clientAttributes: new Map(), enabledAttributes: new Set(), clientIndices: null,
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
    const factor = Math.max(1, Math.min(3, scale || 1,
      Math.floor(Math.min(maxWidth, maxTexture) / width), Math.floor(Math.min(maxHeight, maxTexture) / height),
      Math.floor(Math.sqrt(2048 * 2048 / (width * height)))));
    const rasterWidth = Math.round(width * factor);
    const rasterHeight = Math.round(height * factor);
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
    buffer.hostWidth = rasterWidth;
    buffer.hostHeight = rasterHeight;
    buffer.scale = factor;
    buffer.viewportScale = factor / guestScale;
    context.drawableScale = buffer.viewportScale;
    updateViewport(context);
    return 1;
  });
  objc.on('EAGLContext', '-presentRenderbuffer:', (receiver, target) => {
    const context = getContext();
    const { gl, objects, bindings, fixed, canvas, api } = context;
    const rendered = objects.get(bindings.get(gl.RENDERBUFFER));
    if (receiver !== current || target !== gl.RENDERBUFFER || !rendered?.texture) throw failure('EAGL presentation drawable');
    const saved = [gl.DEPTH_TEST, gl.BLEND, gl.SCISSOR_TEST, gl.CULL_FACE, gl.STENCIL_TEST].filter((flag) => gl.isEnabled(flag));
    const viewport = gl.getParameter(gl.VIEWPORT);
    const activeTexture = gl.getParameter(gl.ACTIVE_TEXTURE);
    gl.activeTexture(gl.TEXTURE0);
    const texture = gl.getParameter(gl.TEXTURE_BINDING_2D);
    const activeProgram = api === 2 ? gl.getParameter(gl.CURRENT_PROGRAM) : undefined;
    const arrayBuffer = api === 2 ? gl.getParameter(gl.ARRAY_BUFFER_BINDING) : undefined;
    const vertexArray = api === 2 ? gl.getParameter(gl.VERTEX_ARRAY_BINDING) : undefined;
    const readFramebuffer = api === 2 ? gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) : undefined;
    const mask = gl.getParameter(gl.COLOR_WRITEMASK);
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (api === 2) gl.bindVertexArray(context.vertexArray);
      saved.forEach((flag) => gl.disable(flag));
      gl.colorMask(true, true, true, true);
      gl.viewport(0, 0, canvas.width, canvas.height);
      const start = api === 2 ? performance.now() : 0;
      fixed.present(rendered.texture);
      checkError(gl, 'WebGL presentation');
      frames++;
      const sample = context.submission?.presented(performance.now() - start);
      onFrame?.({ width: rendered.pointWidth, height: rendered.pointHeight, scale: rendered.scale }, sample);
      return 1;
    } finally {
      gl.bindFramebuffer(api === 2 ? gl.DRAW_FRAMEBUFFER : gl.FRAMEBUFFER,
        objects.get(bindings.get(gl.FRAMEBUFFER))?.object ?? null);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.activeTexture(activeTexture);
      if (api === 2) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFramebuffer);
        gl.bindVertexArray(vertexArray);
        gl.bindBuffer(gl.ARRAY_BUFFER, arrayBuffer);
        gl.useProgram(activeProgram);
      }
      gl.colorMask(...mask);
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
      // GL ES 2 uses one guest vertex array. Temporary client uploads and the
      // presentation pass restore both buffer bindings before returning.
      if (kind === 'Buffer' && context.api === 2 && bindings.get(target) === id) return;
      gl['bind' + kind](target, value?.object ?? null);
      bindings.set(target, id);
      if (kind === 'Texture' && target === gl.TEXTURE_2D) fixed.textureFormat(value?.format);
      if (kind === 'Framebuffer') {
        if (context.api === 2 && target === gl.FRAMEBUFFER) {
          bindings.set(gl.READ_FRAMEBUFFER, id);
          bindings.set(gl.DRAW_FRAMEBUFFER, id);
        } else if (target === gl.DRAW_FRAMEBUFFER) bindings.set(gl.FRAMEBUFFER, id);
        if (target === gl.FRAMEBUFFER || target === gl.DRAW_FRAMEBUFFER) updateViewport(context);
      }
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

  function objectFor(kind, id) {
    const entry = getContext().objects.get(id);
    if (entry?.kind !== kind) throw failure('OpenGL object ' + kind);
    return entry;
  }

  function create(kind, ...args) {
    const context = getContext();
    const object = context.gl['create' + kind](...args);
    if (!object) return 0;
    const id = context.next++;
    context.objects.set(id, { kind, object });
    return id;
  }

  function floats(address, count) {
    if (count > 65536) throw failure('OpenGL uniform size');
    const data = guest.bytes(address, count * 4);
    return new Float32Array(data.buffer, data.byteOffset, count);
  }

  function uniform(name, width, matrix = false) {
    return ([id, count, address, pointer]) => {
      if (id === 0xffffffff) return;
      const { gl, uniforms } = getContext();
      if (!uniforms.has(id)) throw failure('OpenGL uniform handle');
      const values = floats(matrix ? pointer : address, count * width);
      if (matrix) gl[name](uniforms.get(id), Boolean(address), values);
      else gl[name](uniforms.get(id), values);
    };
  }

  const noAttributes = [];
  function enabledClientAttributes({ clientAttributes, enabledAttributes }) {
    if (!clientAttributes.size) return noAttributes;
    return [...clientAttributes].filter(([index]) => enabledAttributes.has(index));
  }

  function uploadClientAttributes({ gl }, attributes, lastVertex) {
    if (!attributes.length) return;
    const previous = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
    try {
      for (const [index, attribute] of attributes) {
        const { size, type, normalized, stride, address, width } = attribute;
        const length = lastVertex * (stride || width) + width;
        if (length > MAX_CLIENT_BUFFER_BYTES) throw failure('OpenGL client vertex array size');
        attribute.buffer ??= gl.createBuffer();
        if (!attribute.buffer) throw failure('WebGL client vertex buffer allocation');
        gl.bindBuffer(gl.ARRAY_BUFFER, attribute.buffer);
        gl.bufferData(gl.ARRAY_BUFFER, guest.bytes(address, length), gl.STREAM_DRAW);
        gl.vertexAttribPointer(index, size, type === 0x8d61 ? gl.HALF_FLOAT : type, normalized, stride, 0);
      }
    } finally {
      gl.bindBuffer(gl.ARRAY_BUFFER, previous);
    }
  }

  function lastIndexedVertex(bytes, indexSize) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const restart = 2 ** (8 * indexSize) - 1;
    let maximum = 0;
    for (let offset = 0; offset < view.byteLength; offset += indexSize) {
      const index = indexSize === 1 ? view.getUint8(offset)
        : indexSize === 2 ? view.getUint16(offset, true) : view.getUint32(offset, true);
      if (index !== restart) maximum = Math.max(maximum, index);
    }
    return maximum;
  }

  const calls = {
    _glGenBuffers: nameObject('Buffer'),
    _glBindBuffer: bindObject('Buffer'),
    _glDeleteBuffers: deleteObject('Buffer'),
    _glBufferData([target, size, address, usage]) {
      if (size > 48 * 1024 * 1024) throw failure('OpenGL buffer size');
      getContext().gl.bufferData(target, address ? guest.bytes(address, size) : size, usage);
    },
    _glBufferSubData([target, offset, length, address]) {
      getContext().gl.bufferSubData(target, offset, guest.bytes(address, length));
    },
    _glCreateShader([type]) {
      const id = create('Shader', type);
      if (id) objectFor('Shader', id).type = type;
      return id;
    },
    _glCreateProgram: () => create('Program'),
    _glShaderSource([id, count, pointers, lengths]) {
      if (count > 64) throw failure('OpenGL shader strings');
      let source = '';
      for (let i = 0; i < count; i++) {
        const address = guest.readWord(pointers + 4 * i);
        const length = lengths ? guest.readWord(lengths + 4 * i) | 0 : -1;
        if (length > 131072) throw failure('OpenGL shader source size');
        source += length < 0 ? guest.string(address, 131072)
          : new TextDecoder().decode(guest.bytes(address, length));
        if (source.length > 131072) throw failure('OpenGL shader source size');
      }
      const { api, gl } = getContext();
      const shader = objectFor('Shader', id);
      gl.shaderSource(shader.object, api === 2 ? upgradeGles2Shader(source, shader.type === gl.FRAGMENT_SHADER) : source);
    },
    _glCompileShader([id]) {
      const { gl } = getContext();
      const shader = objectFor('Shader', id).object;
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw failure('WebGL shader compilation');
    },
    _glAttachShader([program, shader]) {
      getContext().gl.attachShader(objectFor('Program', program).object, objectFor('Shader', shader).object);
    },
    _glLinkProgram([id]) {
      const { gl } = getContext();
      const program = objectFor('Program', id).object;
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw failure('WebGL program link');
    },
    _glUseProgram: ([id]) => getContext().gl.useProgram(id ? objectFor('Program', id).object : null),
    _glGetAttribLocation: ([id, name]) => getContext().gl.getAttribLocation(objectFor('Program', id).object, guest.string(name)),
    _glGetUniformLocation([id, pointer]) {
      const context = getContext();
      const program = objectFor('Program', id);
      const name = guest.string(pointer);
      const locations = (program.locations ??= new Map());
      if (locations.has(name)) return locations.get(name);
      const location = context.gl.getUniformLocation(program.object, name);
      if (!location) return -1;
      const handle = context.next++;
      context.uniforms.set(handle, location);
      locations.set(name, handle);
      return handle;
    },
    _glUniform1i([id, value]) {
      if (id === 0xffffffff) return;
      const { gl, uniforms } = getContext();
      if (!uniforms.has(id)) throw failure('OpenGL uniform handle');
      gl.uniform1i(uniforms.get(id), value | 0);
    },
    _glUniform1fv: uniform('uniform1fv', 1),
    _glUniform2fv: uniform('uniform2fv', 2),
    _glUniform3fv: uniform('uniform3fv', 3),
    _glUniform4fv: uniform('uniform4fv', 4),
    _glUniformMatrix3fv: uniform('uniformMatrix3fv', 9, true),
    _glUniformMatrix4fv: uniform('uniformMatrix4fv', 16, true),
    _glVertexAttribPointer([index, size, type, normalized], stack) {
      const context = getContext();
      const { gl, clientAttributes, api, bindings } = context;
      const stride = guest.readWord(stack);
      const address = guest.readWord(stack + 4);
      const buffer = clientAttributes.get(index)?.buffer;
      if (api === 2 ? bindings.get(gl.ARRAY_BUFFER) : gl.getParameter(gl.ARRAY_BUFFER_BINDING)) {
        gl.vertexAttribPointer(index, size, api === 2 && type === 0x8d61 ? gl.HALF_FLOAT : type,
          Boolean(normalized), stride, address);
        clientAttributes.delete(index);
        if (buffer) gl.deleteBuffer(buffer);
        return;
      }
      const component = vertexComponentBytes.get(type);
      context.maxAttributes ??= gl.getParameter(gl.MAX_VERTEX_ATTRIBS);
      if (api !== 2 || index >= context.maxAttributes || size < 1 || size > 4 ||
          !component || stride > 255 || stride % component) throw failure('OpenGL client vertex format');
      clientAttributes.set(index, { size, type, normalized: Boolean(normalized), stride, address, width: size * component, buffer });
    },
    _glEnableVertexAttribArray([index]) {
      const { gl, enabledAttributes } = getContext();
      gl.enableVertexAttribArray(index);
      enabledAttributes.add(index);
    },
    _glDisableVertexAttribArray([index]) {
      const { gl, enabledAttributes } = getContext();
      gl.disableVertexAttribArray(index);
      enabledAttributes.delete(index);
    },
    _glDrawElements([mode, count, type, address]) {
      const context = getContext();
      const { gl, api } = context;
      if (!count) return;
      const attributes = enabledClientAttributes(context);
      const bound = api === 2 ? context.bindings.get(gl.ELEMENT_ARRAY_BUFFER) : gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING);
      if (bound && !attributes.length) gl.drawElements(mode, count, type, address);
      else {
        const indexSize = indexComponentBytes.get(type);
        const length = count * indexSize;
        if (api !== 2 || !indexSize || length > MAX_CLIENT_BUFFER_BYTES) throw failure('OpenGL client index format');
        const indices = bound ? new Uint8Array(length) : guest.bytes(address, length);
        if (bound) {
          if (address % indexSize || address + length > gl.getBufferParameter(gl.ELEMENT_ARRAY_BUFFER, gl.BUFFER_SIZE))
            throw failure('OpenGL client index range');
          gl.getBufferSubData(gl.ELEMENT_ARRAY_BUFFER, address, indices);
        }
        if (attributes.length) uploadClientAttributes(context, attributes, lastIndexedVertex(indices, indexSize));
        try {
          if (!bound) {
            context.clientIndices ??= gl.createBuffer();
            if (!context.clientIndices) throw failure('WebGL client index buffer allocation');
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, context.clientIndices);
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STREAM_DRAW);
          }
          gl.drawElements(mode, count, type, bound ? address : 0);
        } finally {
          if (!bound) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
        }
      }
      // WebGL 2 already checks errors on resolve and presentation. Avoid a
      // synchronous GPU query for every mesh in the same frame.
      if (api !== 2) checkError(gl, 'WebGL draw elements');
      context.submission?.drawn();
      drawCalls++;
    },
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
        framebuffer.width = buffer?.hostWidth;
        framebuffer.height = buffer?.hostHeight;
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
    _glRenderbufferStorageOES([target, internal, width, height]) {
      const { gl, objects, bindings } = getContext();
      gl.renderbufferStorage(target, internal, width, height);
      checkError(gl, 'WebGL renderbuffer storage');
      const buffer = objects.get(bindings.get(gl.RENDERBUFFER));
      if (buffer) Object.assign(buffer, { hostWidth: width, hostHeight: height });
    },
    _glRenderbufferStorageMultisampleAPPLE([target, samples, internal, width], stack) {
      const { gl, objects, bindings } = getContext();
      const height = guest.readWord(stack);
      if (multisampling) {
        if (typeof gl.renderbufferStorageMultisample !== 'function') throw failure('WebGL multisample renderbuffer');
        const available = gl.getInternalformatParameter(target, internal, gl.SAMPLES);
        const count = Math.max(0, ...Array.from(available ?? []).filter((value) => value <= samples));
        if (samples && !count) throw failure('WebGL multisample count');
        gl.renderbufferStorageMultisample(target, count, internal, width, height);
      } else {
        gl.renderbufferStorage(target, internal, width, height);
      }
      checkError(gl, 'WebGL multisample storage');
      const buffer = objects.get(bindings.get(gl.RENDERBUFFER));
      if (buffer) Object.assign(buffer, { hostWidth: width, hostHeight: height });
    },
    _glResolveMultisampleFramebufferAPPLE() {
      const { gl, objects, bindings, submission } = getContext();
      const read = objects.get(bindings.get(gl.READ_FRAMEBUFFER));
      const draw = objects.get(bindings.get(gl.DRAW_FRAMEBUFFER));
      if (!read?.width || !draw?.width || read.width !== draw.width || read.height !== draw.height) {
        throw failure('WebGL multisample resolve dimensions');
      }
      const started = performance.now();
      gl.blitFramebuffer(0, 0, read.width, read.height, 0, 0, draw.width, draw.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      checkError(gl, 'WebGL multisample resolve');
      submission?.resolved(performance.now() - started);
    },
    _glFramebufferTexture2DOES([target, attachment, textureTarget, id], stack) {
      const { gl, objects } = getContext();
      const texture = objects.get(id);
      if (id && texture?.kind !== 'Texture') throw failure('OpenGL framebuffer texture');
      gl.framebufferTexture2D(target, attachment, textureTarget, texture?.object ?? null, guest.readWord(stack));
      checkError(gl, 'WebGL framebuffer texture');
    },
    _glGetIntegerv([property, dest]) {
      const { gl, bindings, fixed, viewport } = getContext();
      if (!multisampling && property === gl.MAX_SAMPLES) {
        guest.writeWord(dest, 0);
        return;
      }
      if (property === 0x8df9) { // GL_NUM_SHADER_BINARY_FORMATS. The bridge compiles shader source.
        guest.writeWord(dest, 0);
        return;
      }
      if (property === 0x84ff) { // GL_MAX_TEXTURE_MAX_ANISOTROPY_EXT
        const extension = gl.getExtension('EXT_texture_filter_anisotropic');
        guest.writeWord(dest, extension ? gl.getParameter(extension.MAX_TEXTURE_MAX_ANISOTROPY_EXT) : 1);
        return;
      }
      const targets = new Map([[gl.FRAMEBUFFER_BINDING, gl.FRAMEBUFFER], [gl.RENDERBUFFER_BINDING, gl.RENDERBUFFER],
        [gl.TEXTURE_BINDING_2D, gl.TEXTURE_2D]]);
      const value = targets.has(property) ? bindings.get(targets.get(property)) ?? 0
        : property === gl.VIEWPORT ? viewport : property === gl.TEXTURE_2D ? Number(fixed.textured) : gl.getParameter(property);
      if (Array.isArray(value) || ArrayBuffer.isView(value)) value.forEach((word, i) => guest.writeWord(dest + 4 * i, word));
      else if (typeof value === 'number' || typeof value === 'boolean') guest.writeWord(dest, Number(value));
      else throw failure('OpenGL integer parameter', { graphicsParameter: property });
    },
    _glGetBooleanv([property, dest]) {
      const value = property === 0x8dfa ? true : getContext().gl.getParameter(property); // GL_SHADER_COMPILER
      if (typeof value === 'boolean' || typeof value === 'number') guest.bytes(dest, 1)[0] = Number(Boolean(value));
      else if (Array.isArray(value) || ArrayBuffer.isView(value)) {
        const result = guest.bytes(dest, value.length);
        value.forEach((entry, index) => { result[index] = Number(Boolean(entry)); });
      } else throw failure('OpenGL boolean parameter', { graphicsParameter: property });
    },
    _glReadPixels([x, y, width, height], stack) {
      const { gl } = getContext();
      const format = guest.readWord(stack);
      const type = guest.readWord(stack + 4);
      if (format !== gl.RGBA || type !== gl.UNSIGNED_BYTE || width > 4096 || height > 4096) {
        throw failure('OpenGL pixel read layout');
      }
      const alignment = gl.getParameter(gl.PACK_ALIGNMENT);
      const stride = Math.ceil(width * 4 / alignment) * alignment;
      const size = height ? (height - 1) * stride + width * 4 : 0;
      gl.readPixels(x | 0, y | 0, width, height, format, type, guest.bytes(guest.readWord(stack + 8), size));
      checkError(gl, 'WebGL pixel read');
    },
    _glDiscardFramebufferEXT([target, count, address]) {
      const { gl } = getContext();
      if (count > 32) throw failure('OpenGL discarded framebuffer attachments');
      if (typeof gl.invalidateFramebuffer !== 'function') return; // Optional tile discard hint.
      const attachments = Array.from({ length: count }, (_, i) => guest.readWord(address + i * 4));
      gl.invalidateFramebuffer(target, attachments);
      checkError(gl, 'WebGL framebuffer discard');
    },
    _glCompressedTexImage2D([target, level, format, width], stack) {
      const { gl } = getContext();
      const [height, border, size, address] = [0, 4, 8, 12].map((offset) => guest.readWord(stack + offset));
      if (format < 0x8c00 || format > 0x8c03 || !width || !height || width > 4096 || height > 4096 || border) {
        throw failure('OpenGL compressed texture layout');
      }
      const half = Boolean(format & 1);
      const expected = Math.ceil(Math.max(width, half ? 16 : 8) * Math.max(height, 8) / (half ? 4 : 2));
      if (size !== expected || !address) throw failure('OpenGL compressed texture size');
      if (gl.getExtension('WEBGL_compressed_texture_pvrtc')) {
        gl.compressedTexImage2D(target, level, format, width, height, border, guest.bytes(address, size));
      } else {
        guest.withPvrtcPixels(address, size, width, height, half, format < 0x8c02, (pixels) => {
          gl.texImage2D(target, level, gl.RGBA, width, height, border, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        });
      }
      checkError(gl, 'WebGL compressed texture upload');
      textures++;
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
    _glActiveTexture: ([unit]) => getContext().gl.activeTexture(unit),
    _glBlendColor: (values) => getContext().gl.blendColor(...values.map(float)),
    _glBlendEquationSeparate: ([rgb, alpha]) => getContext().gl.blendEquationSeparate(rgb, alpha),
    _glBlendFuncSeparate: (values) => getContext().gl.blendFuncSeparate(...values),
    _glColorMask: (values) => getContext().gl.colorMask(...values.map(Boolean)),
    _glClearStencil: ([value]) => getContext().gl.clearStencil(value),
    _glDepthFunc: ([value]) => getContext().gl.depthFunc(value),
    _glDepthMask: ([value]) => getContext().gl.depthMask(Boolean(value)),
    _glDepthRangef: ([low, high]) => getContext().gl.depthRange(float(low), float(high)),
    _glFrontFace: ([direction]) => getContext().gl.frontFace(direction),
    _glPixelStorei: ([property, value]) => getContext().gl.pixelStorei(property, value | 0),
    _glScissor: (values) => getContext().gl.scissor(...values.map((value) => value | 0)),
    _glStencilFunc: ([operation, ref, mask]) => getContext().gl.stencilFunc(operation, ref | 0, mask),
    _glStencilMask: ([mask]) => getContext().gl.stencilMask(mask),
    _glStencilOp: ([fail, depthFail, depthPass]) => getContext().gl.stencilOp(fail, depthFail, depthPass),
    _glFlush: () => getContext().gl.flush(),
    _glFinish: () => getContext().gl.finish(),
    _glBlendFunc: ([source, dest]) => getContext().gl.blendFunc(source, dest),
    _glGetError: () => getContext().gl.getError(),
  };
  return {
    resolve(name) {
      if (Object.hasOwn(calls, name)) return guest.hostFunction(name, calls[name]);
      if (Object.hasOwn(calls, name + 'OES')) return guest.hostFunction(name, calls[name + 'OES']);
      if (isFixedFunctionCall(name)) return guest.hostFunction(name, (args, stack) => {
        const context = getContext();
        const { api, gl, fixed } = context;
        if (api === 2 && name === '_glDrawArrays') {
          if (args[2]) uploadClientAttributes(context, enabledClientAttributes(context), args[1] + args[2] - 1);
          gl.drawArrays(...args.slice(0, 3));
          if (args[2]) {
            context.submission.drawn();
            drawCalls++;
          }
          return;
        }
        if (api === 2 && name === '_glEnable') return gl.enable(args[0]);
        if (api === 2 && name === '_glDisable') return gl.disable(args[0]);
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
      for (const { gl, objects, fixed, vertexArray, clientAttributes, clientIndices } of contexts.values()) {
        fixed.close();
        if (vertexArray) gl.deleteVertexArray(vertexArray);
        if (clientIndices) gl.deleteBuffer(clientIndices);
        for (const { buffer } of clientAttributes.values()) if (buffer) gl.deleteBuffer(buffer);
        for (const entry of objects.values()) {
          gl['delete' + entry.kind](entry.object);
          if (entry.texture) gl.deleteTexture(entry.texture);
        }
      }
      contexts.clear();
    },
  };
}
