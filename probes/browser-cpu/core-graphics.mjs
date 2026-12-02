import { MissingGuestService } from './guest.mjs';
import { decodeCgbi, describePng } from './ios-png.mjs';
import { floatFromWord, layoutIosText, wordFromFloat } from './ios-text.mjs';

const MAX_PIXELS = 2048 * 2048;
const IDENTITY = [1, 0, 0, 1, 0, 0];
const BATTLE_TILES = new Set(['bg_0.png', 'bg_7.png']);

export function bindCoreGraphics(guest, objc, resources) {
  const handles = new Map();
  const namedImages = new Map();
  const contextStack = [];
  const identity = objc.allocate(24);
  const setWords = (address, values) => values.forEach((value, i) => guest.writeWord(address + i * 4, wordFromFloat(value)));
  setWords(identity, IDENTITY);

  function put(data) {
    const handle = objc.allocate(4);
    handles.set(handle, data);
    return handle;
  }

  function get(handle, kind) {
    const value = handles.get(handle);
    if (value?.kind !== kind) throw new MissingGuestService('Core Graphics ' + kind + ' handle');
    return value;
  }

  function bitmap(address, width, height, bits, stride, colors, layout) {
    const alpha = layout & 31;
    const color = alpha === 7 ? 1 : get(colors, 'color space').channels;
    const byteOrder = layout & 0x7000;
    const channels = alpha === 7 ? 1 : color + Number(alpha !== 0);
    if (bits !== 8 || !width || !height || width * height > MAX_PIXELS || stride < width * channels ||
        stride * height > 16 * 1024 * 1024 || alpha > 7 || (byteOrder && (channels !== 4 || ![0x2000, 0x4000].includes(byteOrder)))) {
      throw new MissingGuestService('Core Graphics bitmap layout');
    }
    if (typeof OffscreenCanvas !== 'function') throw new MissingGuestService('Core Graphics bitmap canvas');
    const canvas = new OffscreenCanvas(width, height);
    const opaque = alpha === 0 || alpha === 5 || alpha === 6;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new MissingGuestService('Core Graphics bitmap context');
    const dest = address ? guest.bytes(address, stride * height) : undefined;
    // Quartz's default user space has its origin at the lower-left corner.
    ctx.setTransform(1, 0, 0, -1, 0, height);
    const result = { kind: 'bitmap context', ctx, address, width, height, stride, color, alpha, opaque, channels, byteOrder };
    if (dest?.some((value) => value !== 0)) {
      const pixels = ctx.createImageData(width, height);
      const [r, g, b, a] = offsets(result);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = y * stride + x * channels;
          const j = (y * width + x) * 4;
          const opacity = a < 0 ? 255 : dest[i + a];
          const scale = (alpha === 1 || alpha === 2) && opacity > 0 ? 255 / opacity : 1;
          pixels.data[j] = r < 0 ? 0 : dest[i + r] * scale;
          pixels.data[j + 1] = g < 0 ? 0 : dest[i + g] * scale;
          pixels.data[j + 2] = b < 0 ? 0 : dest[i + b] * scale;
          pixels.data[j + 3] = opacity;
        }
      }
      ctx.putImageData(pixels, 0, 0);
    }
    return put(result);
  }

  function offsets({ color, alpha, byteOrder }) {
    if (alpha === 7) return [-1, -1, -1, 0];
    const first = [2, 4, 6].includes(alpha) ? 1 : 0;
    const a = alpha >= 1 && alpha <= 4 ? (first ? 0 : color) : -1;
    const channels = color === 1 ? [first, first, first, a] : [first, first + 1, first + 2, a];
    return byteOrder === 0x2000 ? channels.map((value) => value < 0 ? -1 : 3 - value) : channels;
  }

  function flush(context) {
    const { ctx, address, width, height, stride, color, alpha, opaque, channels } = context;
    if (!address) return;
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const dest = guest.bytes(address, stride * height);
    const [r, g, b, a] = offsets(context);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const j = y * stride + x * channels;
        const opacity = pixels[i + 3];
        const scale = (opaque || alpha === 1 || alpha === 2) ? opacity / 255 : 1;
        if (r >= 0) dest[j + r] = Math.round(pixels[i] * scale);
        if (color === 3 && g >= 0) {
          dest[j + g] = Math.round(pixels[i + 1] * scale);
          dest[j + b] = Math.round(pixels[i + 2] * scale);
        }
        if (a >= 0) dest[j + a] = opacity;
      }
    }
  }

  function fromRect(x, y, w, stack) {
    return [x, y, w, guest.readWord(stack)].map(floatFromWord);
  }

  function wrapTilePadding(context, left, bottom, width, height) {
    const { ctx, address, stride, channels } = context;
    if (!address) return;
    const transform = ctx.getTransform();
    if (transform.b || transform.c) return;
    const x = [left, left + width].map((value) => value * transform.a + transform.e);
    const y = [bottom, bottom + height].map((value) => value * transform.d + transform.f);
    const first = Math.min(...x);
    const right = Math.max(...x);
    const top = Math.min(...y);
    const end = Math.max(...y);
    if (![first, right, top, end].every(Number.isInteger) || first < 0 || right > context.width ||
        top < 0 || end > context.height || right <= first || context.width - (right - first) < 2) return;

    // The engine tiles these images across the map, but OpenGL filters across
    // the power-of-two backing texture. Supply the next tile's edge where it
    // would otherwise sample transparent padding. Leave the artwork untouched.
    const before = (first + context.width - 1) % context.width;
    const after = right % context.width;
    const pixels = guest.bytes(address, stride * context.height);
    for (let row = top; row < end; row++) {
      const offset = row * stride;
      const start = offset + first * channels;
      const last = offset + (right - 1) * channels;
      pixels.copyWithin(offset + before * channels, last, last + channels);
      pixels.copyWithin(offset + after * channels, start, start + channels);
    }
  }

  async function loadImage(receiver, path, scale = 1) {
    if (!resources || !path || !resources.has(path)) {
      if (receiver) objc.release(receiver);
      return 0;
    }
    if (typeof createImageBitmap !== 'function') throw new MissingGuestService('Core Graphics image decoder');
    const bytes = await resources.read(path);
    const info = describePng(bytes);
    let decoded;
    try {
      const source = info.crushed ? new ImageData(await decodeCgbi(info), info.width, info.height)
        : new Blob([bytes], { type: 'image/png' });
      decoded = await createImageBitmap(source);
    } catch (error) {
      if (error instanceof MissingGuestService) throw error;
      throw new MissingGuestService('Core Graphics PNG decoding');
    }
    const colorSpace = put({ kind: 'color space', channels: [0, 4].includes(info.color) ? 1 : 3 });
    const image = put({ kind: 'image', decoded, colorSpace, alpha: info.hasAlpha ? (info.crushed ? 1 : 3) : 0,
      tiled: BATTLE_TILES.has(path) });
    const object = objc.objects.get(receiver);
    object.image = image;
    object.decodedImage = decoded;
    object.scale = scale;
    object.imageSize = [decoded.width / scale, decoded.height / scale].map(wordFromFloat);
    object.dispose = () => {
      handles.delete(image);
      handles.delete(colorSpace);
      decoded.close();
    };
    return receiver;
  }

  const imageFromPath = (receiver, value) => loadImage(receiver, resources?.bundleMember(objc.readString(value)));
  objc.on('UIImage', '-initWithContentsOfFile:', imageFromPath);
  objc.on('UIImage', '+imageWithContentsOfFile:', (receiver, value) => imageFromPath(objc.newObject(receiver), value));
  objc.on('UIImage', '+imageNamed:', async (receiver, value) => {
    if (!resources || !value) return 0;
    const name = resources.bundleMember(objc.readString(value));
    if (!name) return 0;
    if (namedImages.has(name)) return namedImages.get(name);
    const path = name.includes('.') ? name : name + '.png';
    const alternate = path.replace(/(\.[^./]+)$/, '@2x$1');
    const selected = [path, alternate].find((path) => resources.has(path));
    if (!selected) return 0;
    const image = await loadImage(objc.newObject(receiver), selected, selected.includes('@2x.') ? 2 : 1);
    if (image && namedImages.size < 32) {
      namedImages.set(name, image);
      return image;
    }
    return objc.autorelease(image);
  });
  objc.on('UIImage', '-CGImage', (receiver) => objc.objects.get(receiver).image);
  objc.on('UIImage', '-imageOrientation', () => 0);
  objc.onStructure('UIImage', 'size', (receiver) => objc.objects.get(receiver).imageSize ?? [0, 0]);
  objc.on('UIImage', '-scale', (receiver) => wordFromFloat(objc.objects.get(receiver).scale ?? 1));
  function setViewImage(receiver, image) {
    const state = objc.objects.get(receiver);
    if (state.sourceImage === image) return;
    if (!Object.hasOwn(state, 'sourceImage')) {
      const dispose = state.dispose;
      state.dispose = () => { dispose?.(); objc.release(state.sourceImage); };
    }
    objc.retain(image);
    objc.release(state.sourceImage);
    state.sourceImage = image;
  }
  objc.on('UIImageView', '-initWithImage:', (receiver, image) => {
    const size = objc.objects.get(image)?.imageSize ?? [0, 0];
    const view = objc.objects.get(receiver);
    view.bounds = [0, 0, ...size];
    view.interaction ??= false;
    setViewImage(receiver, image);
    return receiver;
  });
  objc.on('UIImageView', '-setImage:', setViewImage);
  objc.on('UIImageView', '-image', (receiver) => objc.objects.get(receiver).sourceImage ?? 0);

  objc.onStructure('NSString', 'drawInRect:withFont:lineBreakMode:alignment:', (receiver, x, stack) => {
    const context = get(contextStack.at(-1), 'bitmap context');
    const y = guest.readWord(stack);
    const width = guest.readWord(stack + 4);
    const height = guest.readWord(stack + 8);
    const face = objc.objects.get(guest.readWord(stack + 12));
    if (!face?.font) throw new MissingGuestService('UIKit font drawing');
    const alignment = guest.readWord(stack + 20);
    const mode = guest.readWord(stack + 16);
    const rect = [x, y, width, height].map(floatFromWord);
    const [left, top, w, h] = rect;
    const ctx = context.ctx;
    const text = objc.readString(receiver);
    ctx.save();
    const layout = layoutIosText(ctx, face, text, { width: w, height: h, mode });
    ctx.textAlign = ['left', 'center', 'right'][alignment] ?? 'left';
    ctx.beginPath();
    ctx.rect(left, top, w, h);
    ctx.clip();
    const anchor = left + ([0, 0.5, 1][alignment] ?? 0) * w;
    layout.lines.forEach((line, i) => ctx.fillText(line, anchor, top + layout.ascent + i * layout.lineHeight));
    ctx.restore();
    flush(context);
    return [wordFromFloat(layout.width), wordFromFloat(layout.height)];
  });

  const calls = {
    _CGAffineTransformMakeRotation([dest, angle]) {
      const radians = floatFromWord(angle);
      const cos = Math.cos(radians), sin = Math.sin(radians);
      setWords(dest, [cos, sin, -sin, cos, 0, 0]);
    },
    _CGAffineTransformRotate([dest, a, b, c], stack) {
      const [x, y, z, w, tx, ty, angle] = [a, b, c, ...Array.from({ length: 4 }, (_, i) => guest.readWord(stack + i * 4))]
        .map(floatFromWord);
      const cos = Math.cos(angle), sin = Math.sin(angle);
      setWords(dest, [x * cos + z * sin, y * cos + w * sin, z * cos - x * sin, w * cos - y * sin, tx, ty]);
    },
    _CGColorSpaceCreateDeviceGray: () => put({ kind: 'color space', channels: 1 }),
    _CGColorSpaceCreateDeviceRGB: () => put({ kind: 'color space', channels: 3 }),
    _CGColorSpaceRelease: ([address]) => { handles.delete(address); },
    _CGBitmapContextCreate: (args, stack) => bitmap(...args, guest.readWord(stack),
      guest.readWord(stack + 4), guest.readWord(stack + 8)),
    _CGContextRelease: ([address]) => { handles.delete(address); },
    _CGContextClearRect: ([handle, x, y, w], stack) => {
      const context = get(handle, 'bitmap context');
      context.ctx.clearRect(...fromRect(x, y, w, stack));
      flush(context);
    },
    _CGContextSetGrayFillColor: ([handle, gray, alpha]) => {
      const color = Math.round(Math.min(1, Math.max(0, floatFromWord(gray))) * 255);
      get(handle, 'bitmap context').ctx.fillStyle = `rgba(${color},${color},${color},${floatFromWord(alpha)})`;
    },
    _CGContextScaleCTM: ([handle, x, y]) => get(handle, 'bitmap context').ctx.scale(floatFromWord(x), floatFromWord(y)),
    _CGContextTranslateCTM: ([handle, x, y]) => get(handle, 'bitmap context').ctx.translate(floatFromWord(x), floatFromWord(y)),
    _CGContextConcatCTM: ([handle, a, b, c], stack) => get(handle, 'bitmap context').ctx.transform(
      ...[a, b, c, guest.readWord(stack), guest.readWord(stack + 4), guest.readWord(stack + 8)].map(floatFromWord)),
    _CGAffineTransformIsIdentity: (args, stack) =>
      Number([...args, guest.readWord(stack), guest.readWord(stack + 4)].map(floatFromWord)
        .every((value, i) => value === IDENTITY[i])),
    _CGAffineTransformScale: ([result, a, b, c], stack) => {
      const [d, tx, ty, x, y] = [0, 4, 8, 12, 16].map((offset) => floatFromWord(guest.readWord(stack + offset)));
      setWords(result, [floatFromWord(a) * x, floatFromWord(b) * x, floatFromWord(c) * y, d * y, tx, ty]);
    },
    _CGAffineTransformTranslate: ([result, a, b, c], stack) => {
      const [d, tx, ty, x, y] = [0, 4, 8, 12, 16].map((offset) => floatFromWord(guest.readWord(stack + offset)));
      const [m00, m10, m01] = [a, b, c].map(floatFromWord);
      setWords(result, [m00, m10, m01, d, tx + m00 * x + m01 * y, ty + m10 * x + d * y]);
    },
    _UIGraphicsPushContext: ([handle]) => { get(handle, 'bitmap context'); contextStack.push(handle); },
    _UIGraphicsPopContext: () => { contextStack.pop(); },
    _CGImageGetWidth: ([handle]) => get(handle, 'image').decoded.width,
    _CGImageGetHeight: ([handle]) => get(handle, 'image').decoded.height,
    _CGImageGetColorSpace: ([handle]) => get(handle, 'image').colorSpace,
    _CGImageGetAlphaInfo: ([handle]) => get(handle, 'image').alpha,
    _CGContextDrawImage: ([handle, x, y, w], stack) => {
      const context = get(handle, 'bitmap context');
      const [left, bottom, width, height] = fromRect(x, y, w, stack);
      const source = get(guest.readWord(stack + 4), 'image');
      const ctx = context.ctx;
      ctx.save();
      ctx.translate(left, bottom + height);
      ctx.scale(1, -1);
      ctx.drawImage(source.decoded, 0, 0, width, height);
      ctx.restore();
      flush(context);
      if (source.tiled) wrapTilePadding(context, left, bottom, width, height);
    },
  };
  return (name) => {
    if (name === '_CGAffineTransformIdentity') return identity;
    return Object.hasOwn(calls, name) ? guest.hostFunction(name, calls[name]) : undefined;
  };
}
