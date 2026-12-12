// UE3 coalesced INIs contain files, sections and key/value pairs encoded as FStrings.
// Fixed medium profile. Keep the original texture filtering and particles.
// The engine and drawable must agree on the same pixels per UIKit point.
export const mediumScale = 1.5;
const medium = new Map([
  ['MobileContentScaleFactor', String(mediumScale)], ['DetailMode', '1'],
  ['MobileEnableMSAA', '0'], ['bAllowLightShafts', '0'],
  ['MobileModShadows', '0'], ['DynamicShadows', '0'],
]);
const frameSettings = new Map([['MaxSmoothedFrameRate', '30']]);
const sectionsToAdjust = new Map([['SystemSettingsIPhone4S', medium], ['Engine.Engine', frameSettings]]);
const utf16 = new TextDecoder('utf-16le');
const latin = new TextDecoder('latin1');
export const MAX_SETTINGS_BYTES = 2 * 1024 * 1024;

export function mobileGraphicsSettings(bytes) {
  if (bytes.length > MAX_SETTINGS_BYTES) return { bytes };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  const edits = [];
  function integer() {
    const value = view.getInt32(offset, true);
    offset += 4;
    return value;
  }
  function count() {
    const value = integer();
    if (value < 0 || value > (bytes.length - offset) / 4) throw new RangeError();
    return value;
  }
  function field() {
    const length = integer();
    const width = length < 0 ? 2 : 1;
    const start = offset;
    offset += Math.abs(length) * width;
    if (offset > bytes.length || (length && (bytes[offset - 1] || (width === 2 && bytes[offset - 2])))) {
      throw new RangeError();
    }
    return { start, width, length: Math.max(0, Math.abs(length) - 1) };
  }
  function string({ start, width, length }) {
    return (width === 2 ? utf16 : latin).decode(bytes.subarray(start, start + width * length));
  }
  try {
    for (let files = count(); files > 0; files--) {
      const engine = /(?:^|[\\/])[^\\/]*Engine\.ini$/i.test(string(field()));
      for (let sections = count(); sections > 0; sections--) {
        const name = field();
        const options = engine && sectionsToAdjust.get(string(name));
        for (let pairs = count(); pairs > 0; pairs--) {
          const key = field(), value = field();
          if (!options || value.length > 5) continue;
          const setting = options.get(string(key));
          if (setting === undefined || value.length < setting.length) continue;
          const current = string(value);
          if (!/^(?:true|false|[0-9]+(?:\.[0-9]+)?)$/i.test(current)) continue;
          if (options === frameSettings && !(Number(current) > Number(setting))) continue;
          edits.push([value, setting]);
        }
      }
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { bytes };
  }
  if (offset !== bytes.length || !edits.length) return { bytes };
  const result = new Uint8Array(bytes);
  for (const [{ start, width, length }, setting] of edits) {
    // Zero-padded decimal literals preserve both FString lengths and opaque file offsets.
    const literal = setting.padStart(length, '0');
    for (let i = 0; i < length; i++) result[start + i * width] = literal.charCodeAt(i);
  }
  return { bytes: result };
}
