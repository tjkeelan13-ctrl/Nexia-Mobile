import { doubleResult, MissingGuestService } from './guest.mjs';

const floatWord = new DataView(new ArrayBuffer(4));

export function floatFromWord(word) {
  floatWord.setUint32(0, word, true);
  return floatWord.getFloat32(0, true);
}

export function wordFromFloat(value) {
  floatWord.setFloat32(0, value, true);
  return floatWord.getUint32(0, true);
}

const FACES = new Map([
  ['Arial', 'Arial'], ['ArialMT', 'Arial'], ['Arial-BoldMT', 'bold Arial'],
  ['Helvetica', 'Helvetica'], ['Helvetica-Bold', 'bold Helvetica'],
  ['TimesNewRomanPSMT', 'Times New Roman'], ['CourierNewPSMT', 'Courier New'],
]);

export function formatGuestString(guest, format, argument, readObject, readWideString) {
  const token = /%(?:%|(?:([0 -]?)(\d{0,3})(?:\.(\d{1,3}))?)(ll|l|z)?([@scdiuxXof]))/y;
  let text = '';
  for (let start = 0; start < format.length;) {
    const offset = format.indexOf('%', start);
    if (offset < 0) return text + format.slice(start);
    text += format.slice(start, offset);
    token.lastIndex = offset;
    const match = token.exec(format);
    if (!match) throw new MissingGuestService('Guest format conversion');
    start = token.lastIndex;
    if (match[0] === '%%') {
      text += '%';
      continue;
    }
    const [, flag, width, precision, length, spec] = match;
    const value = argument();
    let result;
    switch (spec) {
      case '@': {
        if (!readObject) throw new MissingGuestService('Guest format conversion');
        result = value ? readObject(value) : '(null)';
        break;
      }
      case 's': {
        const read = length === 'l' && readWideString ? readWideString : guest.string;
        result = value ? read(value) : '(null)';
        break;
      }
      case 'c': result = length === 'l' && readWideString && value <= 0x10ffff
        ? String.fromCodePoint(value) : String.fromCharCode(value & 0xffff); break;
      case 'd':
      case 'i':
      case 'u':
      case 'x':
      case 'X':
      case 'o': {
        const signed = spec === 'd' || spec === 'i';
        let number = signed ? value | 0 : value;
        if (length === 'll') {
          const wide = BigInt(value) | (BigInt(argument()) << 32n);
          number = signed ? BigInt.asIntN(64, wide) : wide;
        }
        const radix = spec === 'o' ? 8 : 'xX'.includes(spec) ? 16 : 10;
        result = number.toString(radix);
        if (spec === 'X') result = result.toUpperCase();
        break;
      }
      case 'f': {
        // Darwin armv7 aligns variadic doubles to four-byte words.
        const bytes = new DataView(new ArrayBuffer(8));
        bytes.setUint32(0, value, true);
        bytes.setUint32(4, argument(), true);
        const digits = Number(precision ?? 6);
        if (digits > 100) throw new MissingGuestService('NSString format precision');
        result = bytes.getFloat64(0, true).toFixed(digits);
        break;
      }
    }
    if (precision !== undefined && (spec === 's' || spec === '@')) result = result.slice(0, Number(precision));
    if (flag === ' ' && 'dif'.includes(spec) && !result.startsWith('-')) result = ' ' + result;
    const padding = Math.max(0, Number(width) - result.length);
    if (flag === '-') result += ' '.repeat(padding);
    else if (flag === '0' && result.startsWith('-')) result = '-' + '0'.repeat(padding) + result.slice(1);
    else result = (flag === '0' ? '0' : ' ').repeat(padding) + result;
    text += result;
    if (text.length > 16384) throw new MissingGuestService('NSString format length');
  }
  return text;
}

function formattedString(guest, objc, format, first, stack) {
  let index = 0;
  return formatGuestString(guest, format, () => index++ === 0 ? first : guest.readWord(stack + (index - 2) * 4),
    objc.readString);
}

function stringHash(text) {
  const length = text.length;
  let hash = length;
  const ranges = length <= 96 ? [[0, length]] : [[0, 32], [Math.floor(length / 2) - 16, 32], [length - 32, 32]];
  for (const [start, count] of ranges) {
    for (let i = start; i < start + count; i++) hash = Math.imul(hash, 257) + text.charCodeAt(i);
  }
  return (hash + (hash << (length & 31))) >>> 0;
}

// Legacy UIKit lays out the string inside the guest's rectangle. Canvas supplies
// glyph metrics and coverage for the same requested system font.
export function layoutIosText(ctx, face, text, { width = Infinity, height = Infinity, mode = 2 } = {}) {
  ctx.font = face.font;
  ctx.textBaseline = 'alphabetic';
  const metrics = ctx.measureText('Mg');
  const ascent = metrics.fontBoundingBoxAscent ?? Math.ceil(face.pointSize * 0.8);
  const descent = metrics.fontBoundingBoxDescent ?? Math.ceil(face.pointSize * 0.2);
  const lineHeight = Math.max(1, Math.ceil(ascent + descent));
  const measure = (line) => ctx.measureText(line).width;
  const lines = [];
  const maxLines = Math.max(0, Math.ceil(height / lineHeight));

  function truncate(line) {
    if (measure(line) <= width) return line;
    const ellipsis = '…';
    if (measure(ellipsis) > width) return '';
    const characters = Array.from(line);
    let first = 0;
    let last = characters.length;
    const result = () => characters.slice(0, first).join('') + ellipsis + characters.slice(last).join('');
    while (first < last) {
      const fromEnd = mode === 3 || (mode === 5 && first > characters.length - last);
      if (fromEnd) last--;
      else first++;
      if (measure(result()) > width) {
        if (fromEnd) last++;
        else first--;
        break;
      }
    }
    return result();
  }

  function wrap(line) {
    if (measure(line) <= width || mode === 2) {
      lines.push(line);
      return;
    }
    if (mode >= 3) {
      lines.push(truncate(line));
      return;
    }
    const characters = Array.from(line);
    for (let start = 0; start < characters.length && lines.length < maxLines;) {
      let end = start + 1;
      let lastSpace = -1;
      for (; end <= characters.length; end++) {
        if (measure(characters.slice(start, end).join('')) > width) break;
        if (mode === 0 && /\s/.test(characters[end - 1])) lastSpace = end;
      }
      if (end > characters.length) {
        lines.push(characters.slice(start).join(''));
        break;
      }
      if (lastSpace > start) end = lastSpace;
      else end = Math.max(start + 1, end - 1);
      const segment = characters.slice(start, end).join('');
      lines.push(mode === 0 ? segment.trimEnd() : segment);
      start = end;
      if (mode === 0) while (start < characters.length && /\s/.test(characters[start])) start++;
    }
  }

  if (text && width > 0) {
    for (const paragraph of text.split(/\r\n|\r|\n/)) {
      if (lines.length >= maxLines) break;
      wrap(paragraph);
    }
  }
  return {
    lines,
    ascent,
    lineHeight,
    width: Math.min(width, Math.ceil(lines.reduce((largest, line) => Math.max(largest, measure(line)), 0))),
    height: Math.min(height, lines.length * lineHeight),
  };
}

export function bindIosText(guest, objc) {
  const utf32Strings = new Map();
  function store(receiver, text) {
    objc.objects.get(receiver).text = text;
    return receiver;
  }
  function stringFromC(receiver, pointer, encoding) {
    if (![1, 4].includes(encoding)) throw new MissingGuestService('NSString C string encoding');
    if (!pointer) return 0;
    const text = guest.string(pointer);
    return encoding === 1 && /[^\x00-\x7f]/.test(text) ? 0 : store(receiver, text);
  }
  objc.on('NSString', '-initWithFormat:', (receiver, format, first, stack) =>
    store(receiver, formattedString(guest, objc, objc.readString(format), first, stack)));
  objc.on('NSString', '+stringWithFormat:', (receiver, format, first, stack) =>
    store(objc.newObject(receiver), formattedString(guest, objc, objc.readString(format), first, stack)));
  objc.on('NSString', '-initWithUTF8String:', (receiver, value) => store(receiver, guest.string(value)));
  objc.on('NSString', '+stringWithUTF8String:', (receiver, value) => store(objc.newObject(receiver), guest.string(value)));
  objc.on('NSString', '-initWithCString:encoding:', stringFromC);
  objc.on('NSString', '+stringWithCString:encoding:', (receiver, value, encoding) =>
    stringFromC(objc.newObject(receiver), value, encoding));
  objc.on('NSString', '-initWithString:', (receiver, value) => store(receiver, objc.readString(value)));
  objc.on('NSString', '+stringWithString:', (receiver, value) => store(objc.newObject(receiver), objc.readString(value)));
  objc.on('NSString', '-stringByAppendingString:', (receiver, value) =>
    store(objc.newObject(objc.hostClass('NSString')), objc.readString(receiver) + objc.readString(value)));
  objc.on('NSString', '-stringByReplacingOccurrencesOfString:withString:', (receiver, search, replacement) => {
    const pattern = objc.readString(search);
    const text = objc.readString(receiver);
    return store(objc.newObject(objc.hostClass('NSString')), pattern ? text.replaceAll(pattern, () => objc.readString(replacement)) : text);
  });
  objc.on('NSString', '-UTF8String', (receiver) => objc.cString(objc.readString(receiver)));
  objc.on('NSString', '-cStringUsingEncoding:', (receiver, encoding) => {
    const text = objc.readString(receiver);
    if (encoding === 0x8c000100 || encoding === 0x9c000100) {
      if (!utf32Strings.has(text)) {
        const address = objc.allocate((text.length + 1) * 4);
        let offset = 0;
        for (const symbol of text) {
          guest.writeWord(address + offset, symbol.codePointAt(0));
          offset += 4;
        }
        guest.writeWord(address + offset, 0);
        utf32Strings.set(text, address);
      }
      return utf32Strings.get(text);
    }
    return encoding === 4 || (encoding === 1 && /^[\x00-\x7f]*$/.test(text)) ? objc.cString(text) : 0;
  });
  objc.on('NSString', '-getCString:maxLength:encoding:', (receiver, destination, limit, stack) => {
    const encoding = guest.readWord(stack);
    const text = objc.readString(receiver);
    if (!destination || !limit || (encoding !== 4 && (encoding !== 1 || /[^\x00-\x7f]/.test(text)))) return 0;
    const bytes = new TextEncoder().encode(text);
    if (bytes.length >= limit) return 0;
    const output = guest.bytes(destination, bytes.length + 1);
    output.set(bytes);
    output[bytes.length] = 0;
    return 1;
  });
  objc.on('NSString', '-fileSystemRepresentation', (receiver) => objc.cString(objc.readString(receiver)));
  objc.on('NSString', '-length', (receiver) => objc.readString(receiver).length);
  objc.on('NSString', '-hasPrefix:', (receiver, prefix) => Number(objc.readString(receiver).startsWith(objc.readString(prefix))));
  objc.on('NSString', '-hasSuffix:', (receiver, suffix) => Number(objc.readString(receiver).endsWith(objc.readString(suffix))));
  objc.on('NSString', '-description', (receiver) => receiver);
  objc.on('NSString', '-lengthOfBytesUsingEncoding:', (receiver, encoding) => {
    const text = objc.readString(receiver);
    if (encoding === 1) return /^[\x00-\x7f]*$/.test(text) ? text.length : 0;
    if (encoding === 4) return new TextEncoder().encode(text).length;
    if ([10, 0x90000100, 0x94000100].includes(encoding)) return text.length * 2;
    return 0;
  });
  objc.on('NSString', '-lowercaseString', (receiver) => objc.stringObject(objc.readString(receiver).toLowerCase()));
  objc.on('NSString', '-uppercaseString', (receiver) => objc.stringObject(objc.readString(receiver).toUpperCase()));
  function substring(receiver, start, length) {
    const text = objc.readString(receiver);
    const end = length === undefined ? text.length : start + length;
    if (start > end || end > text.length) throw new MissingGuestService('NSString substring range');
    return objc.stringObject(text.slice(start, end));
  }
  objc.on('NSString', '-substringWithRange:', substring);
  objc.on('NSString', '-substringFromIndex:', (receiver, start) => substring(receiver, start));
  objc.on('NSString', '-substringToIndex:', (receiver, end) => substring(receiver, 0, end));
  objc.on('NSString', '-hash', (receiver) => stringHash(objc.readString(receiver)));
  const integerValue = (receiver) => Math.max(-2147483648, Math.min(2147483647, parseInt(objc.readString(receiver), 10) || 0));
  objc.on('NSString', '-intValue', integerValue);
  objc.on('NSString', '-integerValue', integerValue);
  objc.on('NSString', '-floatValue', (receiver) => wordFromFloat(parseFloat(objc.readString(receiver)) || 0));
  objc.on('NSString', '-doubleValue', (receiver) => doubleResult(parseFloat(objc.readString(receiver)) || 0));
  objc.onStructure('NSString', 'rangeOfString:', (receiver, search) => {
    const term = objc.readString(search);
    const index = term ? objc.readString(receiver).indexOf(term) : -1;
    return index < 0 ? [0x7fffffff, 0] : [index, term.length];
  });
  objc.on('NSString', '-copyWithZone:', (receiver) => objc.retain(receiver));
  objc.on('NSString', '+string', (receiver) => store(objc.newObject(receiver), ''));
  objc.on('NSMutableString', '+stringWithCapacity:', (receiver) => store(objc.newObject(receiver), ''));
  objc.on('NSMutableString', '-initWithCapacity:', (receiver) => store(receiver, ''));
  objc.on('NSMutableString', '-setString:', (receiver, value) => { store(receiver, objc.readString(value)); });
  objc.on('NSMutableString', '-appendString:', (receiver, value) => { store(receiver, objc.readString(receiver) + objc.readString(value)); });
  objc.on('NSMutableString', '-appendFormat:', (receiver, format, first, stack) => {
    store(receiver, objc.readString(receiver) + formattedString(guest, objc, objc.readString(format), first, stack));
  });
  objc.on('NSMutableString', '-copyWithZone:', (receiver) =>
    store(objc.newObject(objc.hostClass('NSString')), objc.readString(receiver)));
  objc.on('NSString', '-characterAtIndex:', (receiver, index) => {
    const string = objc.readString(receiver);
    if (index >= string.length) throw new MissingGuestService('NSString character index');
    return string.charCodeAt(index);
  });
  objc.on('NSString', '-isEqualToString:', (receiver, other) =>
    Number(Boolean(other) && objc.readString(receiver) === objc.readString(other)));
  function compareStrings(receiver, other, options) {
    const caseInsensitive = 1, literal = 2, numeric = 64;
    if (options & ~(caseInsensitive | literal | numeric)) throw new MissingGuestService('NSString comparison options');
    let left = objc.readString(receiver);
    let right = objc.readString(other);
    if (options & numeric) {
      return Math.sign(new Intl.Collator('en', { numeric: true, sensitivity: options & caseInsensitive ? 'accent' : 'variant' })
        .compare(left, right));
    }
    if (options & caseInsensitive) {
      left = left.toLowerCase();
      right = right.toLowerCase();
    }
    if (!(options & literal)) {
      left = left.normalize('NFC');
      right = right.normalize('NFC');
    }
    return left < right ? -1 : Number(left > right);
  }
  objc.on('NSString', '-compare:', (receiver, other) => compareStrings(receiver, other, 0));
  objc.on('NSString', '-caseInsensitiveCompare:', (receiver, other) => compareStrings(receiver, other, 1));
  objc.on('NSString', '-compare:options:', compareStrings);
  objc.on('NSString', '-stringByAddingPercentEscapesUsingEncoding:', (receiver, encoding) => {
    const original = objc.readString(receiver);
    if ((encoding === 1 && /[^\x00-\x7f]/.test(original)) || ![1, 4].includes(encoding)) return 0;
    try {
      const escaped = encodeURI(original).replace(/%25([\da-fA-F]{2})/g, '%$1');
      return store(objc.newObject(objc.hostClass('NSString')), escaped);
    } catch {
      return 0;
    }
  });

  function font(receiver, name, pointSize) {
    const face = FACES.get(name);
    if (!face || !Number.isFinite(pointSize) || pointSize <= 0 || pointSize > 256) return 0;
    const weight = face.startsWith('bold ') ? 'bold ' : '';
    const family = weight ? face.slice(5) : face;
    return objc.newObject(receiver, { font: weight + pointSize + 'px "' + family + '"', pointSize });
  }

  objc.on('UIFont', '+fontWithName:size:', (receiver, name, size) =>
    font(receiver, objc.readString(name), floatFromWord(size)));
  objc.on('UIFont', '+systemFontOfSize:', (receiver, size) => font(receiver, 'Helvetica', floatFromWord(size)));
  objc.on('UIFont', '+boldSystemFontOfSize:', (receiver, size) =>
    font(receiver, 'Helvetica-Bold', floatFromWord(size)));
  objc.on('UIFont', '-pointSize', (receiver) => wordFromFloat(objc.objects.get(receiver).pointSize));

  let measuringContext;
  objc.onStructure('NSString', 'sizeWithFont:', (receiver, fontHandle) => {
    const face = objc.objects.get(fontHandle);
    if (!face?.font) throw new MissingGuestService('UIKit font metrics');
    measuringContext ??= typeof OffscreenCanvas === 'function'
      ? new OffscreenCanvas(1, 1).getContext('2d') : null;
    if (!measuringContext) throw new MissingGuestService('UIKit font metrics');
    const { width, height } = layoutIosText(measuringContext, face, objc.readString(receiver));
    return [wordFromFloat(width), wordFromFloat(height)];
  });
}
