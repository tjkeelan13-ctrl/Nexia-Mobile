import { MissingGuestService } from './guest.mjs';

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

function formattedString(guest, objc, format, first, stack) {
  let index = 0;
  const argument = () => index++ === 0 ? first : guest.readWord(stack + (index - 2) * 4);
  const token = /%(?:%|(?:([0 -]?)(\d{0,3})(?:\.(\d{1,3}))?)([@scdiuxXf]))/y;
  let text = '';
  for (let start = 0; start < format.length;) {
    const offset = format.indexOf('%', start);
    if (offset < 0) return text + format.slice(start);
    text += format.slice(start, offset);
    token.lastIndex = offset;
    const match = token.exec(format);
    if (!match) throw new MissingGuestService('NSString format conversion');
    start = token.lastIndex;
    if (match[0] === '%%') {
      text += '%';
      continue;
    }
    const [, flag, width, precision, spec] = match;
    const value = argument();
    let result;
    switch (spec) {
      case '@': result = value ? objc.readString(value) : '(null)'; break;
      case 's': result = value ? guest.string(value) : '(null)'; break;
      case 'c': result = String.fromCharCode(value & 0xffff); break;
      case 'd':
      case 'i': result = String(value | 0); break;
      case 'u': result = String(value); break;
      case 'x': result = value.toString(16); break;
      case 'X': result = value.toString(16).toUpperCase(); break;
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

export function bindIosText(guest, objc) {
  function store(receiver, text) {
    objc.objects.get(receiver).text = text;
    return receiver;
  }
  objc.on('NSString', '-initWithFormat:', (receiver, format, first, stack) =>
    store(receiver, formattedString(guest, objc, objc.readString(format), first, stack)));
  objc.on('NSString', '+stringWithFormat:', (receiver, format, first, stack) =>
    store(objc.newObject(receiver), formattedString(guest, objc, objc.readString(format), first, stack)));
  objc.on('NSString', '-initWithUTF8String:', (receiver, value) => store(receiver, guest.string(value)));
  objc.on('NSString', '+stringWithUTF8String:', (receiver, value) => store(objc.newObject(receiver), guest.string(value)));
  objc.on('NSString', '-UTF8String', (receiver) => objc.cString(objc.readString(receiver)));
  objc.on('NSString', '-length', (receiver) => objc.readString(receiver).length);
  objc.on('NSString', '-characterAtIndex:', (receiver, index) => {
    const string = objc.readString(receiver);
    if (index >= string.length) throw new MissingGuestService('NSString character index');
    return string.charCodeAt(index);
  });
  objc.on('NSString', '-isEqualToString:', (receiver, other) =>
    Number(Boolean(other) && objc.readString(receiver) === objc.readString(other)));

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
    measuringContext.font = face.font;
    const metrics = measuringContext.measureText(objc.readString(receiver));
    const height = metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent;
    return [wordFromFloat(Math.ceil(metrics.width)), wordFromFloat(Math.ceil(height || face.pointSize))];
  });
}
