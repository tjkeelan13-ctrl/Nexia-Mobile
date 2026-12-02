import { MissingGuestService } from './guest.mjs';
import { floatFromWord } from './ios-text.mjs';

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const MODES = [0x1700, 0x1701, 0x1702]; // model-view, projection, texture
const ARRAY_TYPES = new Map([
  [0x1400, [1, 'getInt8', 127]], [0x1401, [1, 'getUint8', 255]],
  [0x1402, [2, 'getInt16', 32767]], [0x1403, [2, 'getUint16', 65535]],
  [0x1406, [4, 'getFloat32', 1]], [0x140c, [4, 'getInt32', 65536]],
]);
const ARRAYS = [
  { id: 0x8074, width: 4, attr: 'position' },
  { id: 0x8076, width: 4, attr: 'color' },
  { id: 0x8078, width: 2, attr: 'texCoord' },
];
const TEXTURE_MODES = [0x2100, 0x1e01, 0x2101, 0x0104, 0x0be2, 0x8570];
const COMBINE_MODES = [0x2100, 0x1e01, 0x0104, 0x8574, 0x8575, 0x84e7, 0x86ae, 0x86af];
const COMBINE_SOURCES = [0x1702, 0x8576, 0x8577, 0x8578];
const COMBINE_OPERANDS = [0x0300, 0x0301, 0x0302, 0x0303];
const PRESENT_POSITION = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
const PRESENT_UV = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
const WHITE = [1, 1, 1, 1];
const ORIGIN = [0, 0, 0, 1];

export function isFixedFunctionCall(name) {
  return ['_glEnable', '_glDisable', '_glEnableClientState', '_glDisableClientState',
    '_glVertexPointer', '_glColorPointer', '_glTexCoordPointer', '_glDrawArrays', '_glColor4f', '_glTexEnvi',
    '_glTexEnvf', '_glMatrixMode', '_glLoadIdentity', '_glOrthof', '_glScalef', '_glTranslatef', '_glRotatef'].includes(name);
}

function multiply(a, b) {
  const result = new Float32Array(16);
  for (let j = 0; j < 16; j += 4) {
    for (let i = 0; i < 4; i++) {
      result[j + i] = a[i] * b[j] + a[i + 4] * b[j + 1] + a[i + 8] * b[j + 2] + a[i + 12] * b[j + 3];
    }
  }
  return result;
}

function ortho(left, right, bottom, top, near, far) {
  if (left === right || bottom === top || near === far) throw new MissingGuestService('OpenGL projection range');
  return [2 / (right - left), 0, 0, 0, 0, 2 / (top - bottom), 0, 0, 0, 0, -2 / (far - near), 0,
    (left + right) / (left - right), (top + bottom) / (bottom - top), (near + far) / (near - far), 1];
}

function rotation(angle, x, y, z) {
  const length = Math.hypot(x, y, z);
  if (!length) return IDENTITY;
  x /= length;
  y /= length;
  z /= length;
  const radians = angle * Math.PI / 180;
  const sine = Math.sin(radians);
  const cosine = Math.cos(radians);
  const t = 1 - cosine;
  return [
    t*x*x+cosine, t*x*y+z*sine, t*x*z-y*sine, 0,
    t*y*x-z*sine, t*y*y+cosine, t*y*z+x*sine, 0,
    t*z*x+y*sine, t*z*y-x*sine, t*z*z+cosine, 0,
    0, 0, 0, 1,
  ];
}

const VERTEX = `
attribute vec4 position;
attribute vec4 color;
attribute vec2 texCoord;
uniform mat4 viewProjection;
uniform mat4 textureMatrix;
varying vec4 vColor;
varying vec2 vUV;
void main() {
  gl_Position = viewProjection * position;
  vColor = color;
  vUV = (textureMatrix * vec4(texCoord, 0., 1.)).xy;
}
`;

const FRAGMENT = `
precision mediump float;
uniform bool textured;
uniform int environment;
uniform bool alphaOnly;
uniform bool colorOnly;
uniform sampler2D image;
uniform ivec2 combineMode;
uniform ivec3 rgbSource;
uniform ivec3 alphaSource;
uniform ivec3 rgbOperand;
uniform ivec3 alphaOperand;
uniform vec2 combineScale;
varying vec4 vColor;
varying vec2 vUV;
vec4 textureSource(int origin, vec4 texel) {
  if (origin == 0) return texel;
  if (origin == 1) return vec4(0.);
  return vColor;
}
vec3 rgbInput(vec4 value, int operand) {
  if (operand == 1) return vec3(1.) - value.rgb;
  if (operand == 2) return vec3(value.a);
  if (operand == 3) return vec3(1. - value.a);
  return value.rgb;
}
float alphaInput(vec4 value, int operand) {
  return operand == 3 ? 1. - value.a : value.a;
}
vec3 combine(vec3 a, vec3 b, vec3 c, int op) {
  if (op == 1) return a;
  if (op == 2) return a + b;
  if (op == 3) return a + b - 0.5;
  if (op == 4) return a * c + b * (vec3(1.) - c);
  if (op == 5) return a - b;
  if (op == 6 || op == 7) return vec3(4. * dot(a - 0.5, b - 0.5));
  return a * b;
}
vec4 combineTexture(vec4 texel) {
  vec3 a = rgbInput(textureSource(rgbSource.x, texel), rgbOperand.x);
  vec3 b = rgbInput(textureSource(rgbSource.y, texel), rgbOperand.y);
  vec3 c = rgbInput(textureSource(rgbSource.z, texel), rgbOperand.z);
  float x = alphaInput(textureSource(alphaSource.x, texel), alphaOperand.x);
  float y = alphaInput(textureSource(alphaSource.y, texel), alphaOperand.y);
  float z = alphaInput(textureSource(alphaSource.z, texel), alphaOperand.z);
  vec3 rgb = combine(a, b, c, combineMode.x) * combineScale.x;
  float alpha = combineMode.x == 7 ? rgb.r
    : combine(vec3(x), vec3(y), vec3(z), combineMode.y).x * combineScale.y;
  return clamp(vec4(rgb, alpha), 0., 1.);
}
void main() {
  vec4 texel = textured ? texture2D(image, vUV) : vec4(1.);
  vec3 rgb = alphaOnly ? vColor.rgb : texel.rgb;
  float alpha = colorOnly ? vColor.a : texel.a;
  float multipliedAlpha = colorOnly ? vColor.a : vColor.a * texel.a;
  if (!textured) gl_FragColor = vColor;
  else if (environment == 1) gl_FragColor = vec4(rgb, alpha);
  else if (environment == 2) gl_FragColor = vec4(mix(vColor.rgb, texel.rgb, texel.a), vColor.a);
  else if (environment == 3) gl_FragColor = vec4(vColor.rgb + texel.rgb, multipliedAlpha);
  else if (environment == 4) gl_FragColor = vec4(vColor.rgb * (vec3(1.) - texel.rgb), multipliedAlpha);
  else if (environment == 5) gl_FragColor = combineTexture(texel);
  else gl_FragColor = vec4(alphaOnly ? vColor.rgb : vColor.rgb * texel.rgb, multipliedAlpha);
}
`;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) throw new MissingGuestService('WebGL shader allocation');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    throw new MissingGuestService('WebGL shader compilation', { stop: 'graphics-failure' });
  }
  return shader;
}

function makeProgram(gl) {
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  const program = gl.createProgram();
  if (!program) throw new MissingGuestService('WebGL program allocation');
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    throw new MissingGuestService('WebGL shader linking', { stop: 'graphics-failure' });
  }
  const names = ['viewProjection', 'textureMatrix', 'textured', 'environment', 'alphaOnly', 'colorOnly', 'image', 'combineMode',
    'rgbSource', 'alphaSource', 'rgbOperand', 'alphaOperand', 'combineScale'];
  const uniforms = Object.fromEntries(names.map((name) => [name, gl.getUniformLocation(program, name)]));
  const attributes = Object.fromEntries(ARRAYS.map(({ attr }) =>
    [attr, { location: gl.getAttribLocation(program, attr), buffer: gl.createBuffer(), capacity: 0 }]));
  gl.useProgram(program);
  gl.uniform1i(uniforms.image, 0);
  return { program, uniforms, attributes };
}

export function createGles1(guest, gl) {
  let mode = MODES[0];
  const transforms = new Map(MODES.map((kind) => [kind, new Float32Array(IDENTITY)]));
  const enabled = new Set();
  const pointers = new Map();
  let textured = false;
  let environment = 0;
  let format = gl.RGBA;
  const combineMode = [0, 0];
  const combineScale = [1, 1];
  const rgbSource = [0, 3, 1];
  const alphaSource = [0, 3, 1];
  const rgbOperand = [0, 0, 2];
  const alphaOperand = [2, 2, 2];
  let currentColor = WHITE;
  let pipeline;
  let combined;
  let combinerVersion = 0;
  const uploaded = {};
  function setTransform(matrix) {
    transforms.set(mode, matrix);
    if (mode !== MODES[2]) combined = undefined;
  }
  const apply = (matrix) => setTransform(multiply(transforms.get(mode), matrix));

  function sendArray(attr, values, width, constant) {
    const state = pipeline.attributes[attr];
    const { location, buffer } = state;
    if (!values) {
      if (state.active !== false) gl.disableVertexAttribArray(location);
      if (state.constant !== constant) gl.vertexAttrib4f(location, ...constant);
      state.active = false;
      state.constant = constant;
      return;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    if (state.capacity < values.byteLength) {
      state.capacity = Math.max(64, values.byteLength);
      gl.bufferData(gl.ARRAY_BUFFER, state.capacity, gl.STREAM_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, values);
    if (state.width !== width) gl.vertexAttribPointer(location, width, gl.FLOAT, false, 0, 0);
    if (!state.active) gl.enableVertexAttribArray(location);
    state.width = width;
    state.active = true;
  }

  function useProgram(projection, texture, sample, combine, pixelFormat) {
    pipeline ??= makeProgram(gl);
    const { uniforms } = pipeline;
    if (uploaded.projection !== projection) gl.uniformMatrix4fv(uniforms.viewProjection, false, projection);
    if (uploaded.texture !== texture) gl.uniformMatrix4fv(uniforms.textureMatrix, false, texture);
    if (uploaded.sample !== sample) gl.uniform1i(uniforms.textured, Number(sample));
    if (uploaded.combine !== combine) gl.uniform1i(uniforms.environment, combine);
    if (uploaded.pixelFormat !== pixelFormat) {
      gl.uniform1i(uniforms.alphaOnly, Number(pixelFormat === gl.ALPHA));
      gl.uniform1i(uniforms.colorOnly, Number(pixelFormat === gl.RGB || pixelFormat === gl.LUMINANCE));
    }
    Object.assign(uploaded, { projection, texture, sample, combine, pixelFormat });
    if (combine === 5 && uploaded.combinerVersion !== combinerVersion) {
      gl.uniform2iv(uniforms.combineMode, combineMode);
      gl.uniform2fv(uniforms.combineScale, combineScale);
      gl.uniform3iv(uniforms.rgbSource, rgbSource);
      gl.uniform3iv(uniforms.alphaSource, alphaSource);
      gl.uniform3iv(uniforms.rgbOperand, rgbOperand);
      gl.uniform3iv(uniforms.alphaOperand, alphaOperand);
      uploaded.combinerVersion = combinerVersion;
    }
  }

  function loadArray(kind, first, count) {
    const pointer = pointers.get(kind);
    if (!pointer) throw new MissingGuestService('OpenGL client array pointer');
    const { address, size, type, stride } = pointer;
    const [step, getter, norm] = ARRAY_TYPES.get(type);
    const bytes = guest.bytes(address + first * stride, (count - 1) * stride + size * step);
    if (type === gl.FLOAT && stride === size * 4 && bytes.byteOffset % 4 === 0) {
      return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const values = new Float32Array(count * size);
    const normalizer = kind === 0x8076 || type === 0x140c ? norm : 1;
    for (let j = 0; j < count; j++) {
      for (let i = 0; i < size; i++) values[j * size + i] = view[getter](j * stride + i * step, true) / normalizer;
    }
    return values;
  }

  function clientPointer(kind, [size, type, stride, address]) {
    const data = ARRAY_TYPES.get(type);
    if (!data || size < 2 || size > (kind === 0x8078 ? 2 : 4) || stride > 65535 ||
        (stride !== 0 && stride < size * data[0]) || (kind === 0x8076 && size !== 4)) {
      throw new MissingGuestService('OpenGL client array format');
    }
    pointers.set(kind, { size, type, address, stride: stride || size * data[0] });
  }

  function drawArrays([primitive, first, count]) {
    if (!count) return;
    if (first > 0x7fffffff || count > 65536 || !enabled.has(0x8074)) {
      throw new MissingGuestService('OpenGL vertex array bounds');
    }
    combined ??= multiply(transforms.get(MODES[1]), transforms.get(MODES[0]));
    useProgram(combined, transforms.get(MODES[2]), textured, environment, format);
    for (const { id, width, attr } of ARRAYS) {
      if (enabled.has(id)) sendArray(attr, loadArray(id, first, count), pointers.get(id).size);
      else sendArray(attr, undefined, width, id === 0x8076 ? currentColor : ORIGIN);
    }
    gl.drawArrays(primitive, 0, count);
  }

  function textureEnv(target, property, value) {
    if (target !== 0x2300) throw new MissingGuestService('OpenGL texture environment target');
    function enumIndex(values) {
      const index = values.indexOf(value);
      if (index < 0) throw new MissingGuestService('OpenGL texture environment value');
      return index;
    }
    if (property === 0x2200) environment = enumIndex(TEXTURE_MODES);
    else if (property === 0x8571) combineMode[0] = enumIndex(COMBINE_MODES);
    else if (property === 0x8572) combineMode[1] = enumIndex(COMBINE_MODES.slice(0, 6));
    else if ([0x8573, 0x0d1c].includes(property) && [1, 2, 4].includes(value)) {
      combineScale[property === 0x8573 ? 0 : 1] = value;
    } else if (property >= 0x8580 && property <= 0x8582) rgbSource[property - 0x8580] = enumIndex(COMBINE_SOURCES);
    else if (property >= 0x8588 && property <= 0x858a) alphaSource[property - 0x8588] = enumIndex(COMBINE_SOURCES);
    else if (property >= 0x8590 && property <= 0x8592) rgbOperand[property - 0x8590] = enumIndex(COMBINE_OPERANDS);
    else if (property >= 0x8598 && property <= 0x859a) {
      alphaOperand[property - 0x8598] = enumIndex(COMBINE_OPERANDS);
    } else throw new MissingGuestService('OpenGL texture environment parameter');
    combinerVersion++;
  }

  return {
    get textured() { return textured; },
    textureFormat(value) { format = value ?? gl.RGBA; },
    close() {
      if (!pipeline) return;
      for (const { buffer } of Object.values(pipeline.attributes)) gl.deleteBuffer(buffer);
      gl.deleteProgram(pipeline.program);
    },
    present(texture) {
      if (pipeline) gl.useProgram(pipeline.program);
      useProgram(IDENTITY, IDENTITY, true, 1, gl.RGBA);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      sendArray('position', PRESENT_POSITION, 2);
      sendArray('texCoord', PRESENT_UV, 2);
      sendArray('color', undefined, 4, WHITE);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    calls: {
      _glEnable([capability]) {
        if (capability === 0x0de1) textured = true;
        else gl.enable(capability);
      },
      _glDisable([capability]) {
        if (capability === 0x0de1) textured = false;
        else gl.disable(capability);
      },
      _glEnableClientState([kind]) {
        if (!ARRAYS.some((array) => array.id === kind)) throw new MissingGuestService('OpenGL client array type');
        enabled.add(kind);
      },
      _glDisableClientState: ([kind]) => { enabled.delete(kind); },
      _glVertexPointer: (args) => clientPointer(0x8074, args),
      _glColorPointer: (args) => clientPointer(0x8076, args),
      _glTexCoordPointer: (args) => clientPointer(0x8078, args),
      _glDrawArrays: drawArrays,
      _glColor4f: (rgba) => { currentColor = rgba.map(floatFromWord); },
      _glTexEnvi: ([target, property, value]) => textureEnv(target, property, value),
      _glTexEnvf: ([target, property, value]) => textureEnv(target, property, floatFromWord(value)),
      _glMatrixMode([value]) {
        if (!transforms.has(value)) throw new MissingGuestService('OpenGL matrix mode');
        mode = value;
      },
      _glLoadIdentity: () => setTransform(IDENTITY),
      _glOrthof: (args, stack) => apply(ortho(...[...args, guest.readWord(stack), guest.readWord(stack + 4)].map(floatFromWord))),
      _glScalef([x, y, z]) {
        apply([floatFromWord(x), 0, 0, 0, 0, floatFromWord(y), 0, 0, 0, 0, floatFromWord(z), 0, 0, 0, 0, 1]);
      },
      _glTranslatef([x, y, z]) {
        apply([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, floatFromWord(x), floatFromWord(y), floatFromWord(z), 1]);
      },
      _glRotatef: (args) => apply(rotation(...args.map(floatFromWord))),
    },
  };
}
