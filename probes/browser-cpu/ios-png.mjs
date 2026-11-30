import { MissingGuestService } from './guest.mjs';

const MAX_PIXELS = 2048 * 2048;

export function describePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 33 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) {
    throw new MissingGuestService('Core Graphics PNG signature');
  }
  let crushed = false;
  let header;
  let transparent = false;
  let ended = false;
  const chunks = [];
  for (let offset = 8, count = 0; offset + 12 <= bytes.length && count < 4096; count++) {
    const size = view.getUint32(offset);
    const tag = view.getUint32(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end + 4 > bytes.length) throw new MissingGuestService('Core Graphics PNG chunk bounds');
    if (tag === 0x43674249 && offset === 8) crushed = true; // CgBI
    else if (tag === 0x49484452 && !header && size === 13) { // IHDR
      const width = view.getUint32(start);
      const height = view.getUint32(start + 4);
      if (!width || !height || width * height > MAX_PIXELS) throw new MissingGuestService('Core Graphics PNG dimensions');
      header = { width, height, depth: bytes[start + 8], color: bytes[start + 9], interlace: bytes[start + 12] };
    } else if (tag === 0x744e5253) transparent = true; // tRNS
    else if (tag === 0x49444154) chunks.push(bytes.subarray(start, end)); // IDAT
    else if (tag === 0x49454e44 && !size) { // IEND
      ended = true;
      break;
    }
    offset = end + 4;
  }
  if (!header || !ended || !chunks.length) throw new MissingGuestService('Core Graphics PNG structure');
  return { ...header, crushed, hasAlpha: transparent || header.color === 4 || header.color === 6, chunks };
}

function paeth(left, up, diagonal) {
  const approx = left + up - diagonal;
  const a = Math.abs(approx - left);
  const b = Math.abs(approx - up);
  const c = Math.abs(approx - diagonal);
  if (a <= b && a <= c) return left;
  return b <= c ? up : diagonal;
}

export async function decodeCgbi({ width, height, chunks, depth, color, interlace }) {
  if (depth !== 8 || color !== 6 || interlace !== 0) throw new MissingGuestService('Core Graphics CgBI pixel format');
  const stride = width * 4;
  const bytes = new Uint8Array((stride + 1) * height);
  const reader = new Blob(chunks).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > bytes.length) throw new MissingGuestService('Core Graphics CgBI decompressed size');
      bytes.set(value, offset);
      offset += value.length;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof MissingGuestService) throw error;
    throw new MissingGuestService('Core Graphics CgBI decompression');
  }
  if (offset !== bytes.length) throw new MissingGuestService('Core Graphics CgBI decompressed size');
  const rows = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const input = y * (stride + 1);
    const output = y * stride;
    const type = bytes[input];
    if (type > 4) throw new MissingGuestService('Core Graphics CgBI PNG filter');
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? rows[output + x - 4] : 0;
      const up = y ? rows[output + x - stride] : 0;
      const diagonal = y && x >= 4 ? rows[output + x - stride - 4] : 0;
      let predict = 0;
      if (type === 1) predict = left;
      else if (type === 2) predict = up;
      else if (type === 3) predict = (left + up) >>> 1;
      else if (type === 4) predict = paeth(left, up, diagonal);
      rows[output + x] = bytes[input + 1 + x] + predict;
    }
  }
  const rgba = new Uint8ClampedArray(rows.length);
  for (let i = 0; i < rows.length; i += 4) {
    const alpha = rows[i + 3];
    const scale = alpha ? 255 / alpha : 0;
    rgba[i] = Math.round(rows[i + 2] * scale);
    rgba[i + 1] = Math.round(rows[i + 1] * scale);
    rgba[i + 2] = Math.round(rows[i] * scale);
    rgba[i + 3] = alpha;
  }
  return rgba;
}
