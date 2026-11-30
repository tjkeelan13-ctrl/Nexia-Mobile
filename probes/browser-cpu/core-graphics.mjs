import { MissingGuestService } from './guest.mjs';
import { decodeCgbi, describePng } from './ios-png.mjs';
import { floatFromWord, layoutIosText, wordFromFloat } from './ios-text.mjs';

const MAX_PIXELS = 2048 * 2048;
const IDENTITY = [1, 0, 0, 1, 0, 0];

export function bindCoreGraphics(guest, objc, resources) {
  const handles = new Map();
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

  async function loadImage(receiver, path) {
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
    const image = put({ kind: 'image', decoded, colorSpace, alpha: info.hasAlpha ? (info.crushed ? 1 : 3) : 0 });
    const object = objc.objects.get(receiver);
    object.image = image;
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
  objc.on('UIImage', '-CGImage', (receiver) => objc.objects.get(receiver).image);
  objc.on('UIImage', '-imageOrientation', () => 0);
  objc.onStructure('UIImage', 'size', (receiver) => {
    const image = get(objc.objects.get(receiver).image, 'image').decoded;
    return [wordFromFloat(image.width), wordFromFloat(image.height)];
  });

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
    _UIGraphicsPushContext: ([handle]) => { get(handle, 'bitmap context'); contextStack.push(handle); },
    _UIGraphicsPopContext: () => { contextStack.pop(); },
    _CGImageGetWidth: ([handle]) => get(handle, 'image').decoded.width,
    _CGImageGetHeight: ([handle]) => get(handle, 'image').decoded.height,
    _CGImageGetColorSpace: ([handle]) => get(handle, 'image').colorSpace,
    _CGImageGetAlphaInfo: ([handle]) => get(handle, 'image').alpha,
    _CGContextDrawImage: ([handle, x, y, w], stack) => {
      const context = get(handle, 'bitmap context');
      const [left, bottom, width, height] = fromRect(x, y, w, stack);
      const source = get(guest.readWord(stack + 4), 'image').decoded;
      const ctx = context.ctx;
      ctx.save();
      ctx.translate(left, bottom + height);
      ctx.scale(1, -1);
      ctx.drawImage(source, 0, 0, width, height);
      ctx.restore();
      flush(context);
    },
  };
  return (name) => {
    if (name === '_CGAffineTransformIdentity') return identity;
    return Object.hasOwn(calls, name) ? guest.hostFunction(name, calls[name]) : undefined;
  };
}
