import { MissingGuestService } from './guest.mjs';

const LINEAR_PCM = 0x6c70636d;
const FILE_FORMAT = 0x66666d74;
const CLIENT_FORMAT = 0x63666d74;
const FILE_FRAMES = 0x2366726d;
const INVALID_FORMAT = 0x666d743f;
const INVALID_PROPERTY = 0x70726f70;
const PCM_BITS = 16;
const PCM_FLAGS = 12; // signed integer and packed, little-endian interleaved samples
const MAX_BUFFERS = 128;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const FORMATS = new Map([[0x1100, [1, 8]], [0x1101, [1, 16]], [0x1102, [2, 8]], [0x1103, [2, 16]]]);
const FORMAT_ENUMS = new Map([
  ['AL_FORMAT_MONO8', 0x1100], ['AL_FORMAT_MONO16', 0x1101],
  ['AL_FORMAT_STEREO8', 0x1102], ['AL_FORMAT_STEREO16', 0x1103],
]);
const AL_INVALID_NAME = 0xa001;
const AL_INVALID_ENUM = 0xa002;
const AL_INVALID_VALUE = 0xa003;
const AL_INVALID_OPERATION = 0xa004;
const AL_OUT_OF_MEMORY = 0xa005;

export function bindIosOpenAl(guest, load, play, stop) {
  const files = new Map();
  const buffers = new Map();
  const sources = new Map();
  let next = 1;
  let bytes = 0;
  let error = 0;
  let device = 0;
  let context = 0;
  let current = 0;

  function dataView(address, size) {
    const bytes = guest.bytes(address, size);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  function streamFormat(address, { sampleRate, channels }) {
    dataView(address, 8).setFloat64(0, sampleRate, true);
    const stride = channels * PCM_BITS / 8;
    [LINEAR_PCM, PCM_FLAGS, stride, 1, stride, channels, PCM_BITS, 0].forEach((word, i) =>
      guest.writeWord(address + 8 + 4 * i, word));
  }

  function alError(code) { error ||= code; }
  function generate(table, count, dest, create) {
    if (!current) return alError(AL_INVALID_OPERATION);
    if (count > MAX_BUFFERS || table.size + count > MAX_BUFFERS) return alError(AL_OUT_OF_MEMORY);
    guest.bytes(dest, count * 4);
    for (let i = 0; i < count; i++) {
      const id = next++;
      table.set(id, create());
      guest.writeWord(dest + i * 4, id);
    }
  }
  function remove(table, count, list, release) {
    if (count > MAX_BUFFERS) return alError(AL_INVALID_VALUE);
    const ids = Array.from({ length: count }, (_, i) => guest.readWord(list + i * 4)).filter(Boolean);
    if (ids.some((id) => !table.has(id))) return alError(AL_INVALID_NAME);
    for (const id of new Set(ids)) {
      const object = table.get(id);
      if (release(id, object) !== false) table.delete(id);
    }
  }
  function bufferData([id, format, address, size], stack) {
    const buffer = buffers.get(id);
    if (!buffer) return alError(AL_INVALID_NAME);
    const encoding = FORMATS.get(format);
    if (!encoding) return alError(AL_INVALID_ENUM);
    const [channels, bits] = encoding;
    const sampleRate = guest.readWord(stack);
    if (size % (channels * bits / 8) || sampleRate < 1000 || sampleRate > 192000) return alError(AL_INVALID_VALUE);
    const samplesLength = size * 8 / bits;
    const used = bytes - (buffer.samples?.byteLength ?? 0) + samplesLength * 2;
    if (used > MAX_BUFFER_BYTES) return alError(AL_OUT_OF_MEMORY);
    const data = dataView(address, size);
    const samples = new Int16Array(samplesLength);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = bits === 16 ? data.getInt16(i * 2, true) : (data.getUint8(i) - 128) * 256;
    }
    bytes = used;
    buffers.set(id, { samples, channels, sampleRate });
  }
  const services = {
    _alcOpenDevice: () => (device ||= next++),
    _alcCloseDevice([id]) {
      if (!id || device !== id || context) return 0;
      device = 0;
      return 1;
    },
    _alcCreateContext: ([id]) => id && id === device ? (context ||= next++) : 0,
    _alcMakeContextCurrent([id]) {
      if (id && id !== context) return 0;
      current = id;
      return 1;
    },
    _alcDestroyContext([id]) {
      if (!id || id !== context) return;
      for (const source of sources.keys()) stop(-source);
      sources.clear();
      buffers.clear();
      bytes = 0;
      context = current = error = 0;
    },
    _alcGetProcAddress([id, symbol]) {
      if (id !== device || !symbol) return 0;
      const name = guest.string(symbol, 128);
      if (name === 'alBufferDataStatic' || name === 'alBufferData') return guest.hostFunction('_' + name, bufferData);
      return 0;
    },
    _alGetError() {
      const result = error;
      error = 0;
      return result;
    },
    _alGetEnumValue: ([name]) => name ? FORMAT_ENUMS.get(guest.string(name, 128)) ?? 0 : 0,
    _alDistanceModel([model]) {
      if (!current) return alError(AL_INVALID_OPERATION);
      // The bridge plays non-spatial PCM, matching the game's AL_NONE model.
      if (model !== 0) throw new MissingGuestService('Audio distance model');
    },
    _alGenBuffers: ([count, dest]) => generate(buffers, count, dest, () => ({})),
    _alGenSources: ([count, dest]) => generate(sources, count, dest, () => ({ buffer: 0, loop: false })),
    _alDeleteBuffers: ([count, list]) => remove(buffers, count, list, (id, buffer) => {
      if ([...sources.values()].some((source) => source.buffer === id)) {
        alError(AL_INVALID_OPERATION);
        return false;
      }
      bytes -= buffer.samples?.byteLength ?? 0;
    }),
    _alDeleteSources: ([count, list]) => remove(sources, count, list, (id) => { stop(-id); }),
    _alBufferData: bufferData,
    _alSourcei([id, parameter, value]) {
      const source = sources.get(id);
      if (!source) return alError(AL_INVALID_NAME);
      if (parameter === 0x1007) source.loop = Boolean(value);
      else if (parameter === 0x1009) {
        if (value && !buffers.has(value)) return alError(AL_INVALID_VALUE);
        stop(-id);
        source.buffer = value;
      } else alError(AL_INVALID_ENUM);
    },
    _alSourcePlay([id]) {
      const source = sources.get(id);
      if (!source) return alError(AL_INVALID_NAME);
      const sound = buffers.get(source.buffer);
      if (sound?.samples?.length) play(sound, { receiver: -id, loops: source.loop ? -1 : 0 });
    },
    _alSourceStop([id]) {
      if (!sources.has(id)) return alError(AL_INVALID_NAME);
      stop(-id);
    },
    async _ExtAudioFileOpenURL([url, output]) {
      if (!url || !output) return -50;
      guest.writeWord(output, 0);
      let sound;
      try { sound = await load(url); } catch (failure) {
        if (!(failure instanceof MissingGuestService)) throw failure;
        return INVALID_FORMAT;
      }
      if (!sound?.samples) return sound ? INVALID_FORMAT : -43;
      if (files.size >= 8) return -108;
      const id = next++;
      files.set(id, { sound, position: 0, rate: sound.sampleRate });
      guest.writeWord(output, id);
      return 0;
    },
    _ExtAudioFileGetProperty([id, property, sizeAddress, output]) {
      const file = files.get(id);
      if (!file || !sizeAddress || !output) return -50;
      if (![FILE_FRAMES, FILE_FORMAT, CLIENT_FORMAT].includes(property)) return INVALID_PROPERTY;
      const size = property === FILE_FRAMES ? 8 : 40;
      if (guest.readWord(sizeAddress) < size) return -50;
      guest.writeWord(sizeAddress, size);
      const { sound } = file;
      if (property === FILE_FRAMES) dataView(output, size).setBigInt64(0, BigInt(sound.samples.length / sound.channels), true);
      else streamFormat(output, { sampleRate: property === FILE_FORMAT ? sound.sampleRate : file.rate, channels: sound.channels });
      return 0;
    },
    _ExtAudioFileSetProperty([id, property, size, input]) {
      const file = files.get(id);
      if (!file || !input) return -50;
      if (property !== CLIENT_FORMAT) return INVALID_PROPERTY;
      if (size < 40) return -50;
      const rate = dataView(input, 8).getFloat64(0, true);
      const { channels } = file.sound;
      const stride = channels * PCM_BITS / 8;
      if (!Number.isFinite(rate) || rate < 1000 || rate > 192000 || guest.readWord(input + 8) !== LINEAR_PCM ||
          guest.readWord(input + 12) !== PCM_FLAGS || guest.readWord(input + 16) !== stride ||
          guest.readWord(input + 20) !== 1 || guest.readWord(input + 24) !== stride ||
          guest.readWord(input + 28) !== channels || guest.readWord(input + 32) !== PCM_BITS) return INVALID_FORMAT;
      file.position = Math.floor(file.position * rate / file.rate);
      file.rate = rate;
      return 0;
    },
    _ExtAudioFileRead([id, count, list]) {
      const file = files.get(id);
      if (!file || !count || !list || guest.readWord(list) !== 1) return -50;
      const { samples, channels, sampleRate } = file.sound;
      const inputFrames = samples.length / channels;
      const ratio = sampleRate / file.rate;
      const frames = Math.min(guest.readWord(count), Math.max(0, Math.ceil(inputFrames / ratio) - file.position));
      const size = frames * channels * 2;
      if (guest.readWord(list + 4) !== channels || guest.readWord(list + 8) < size || size > MAX_BUFFER_BYTES) return -50;
      if (size) {
        const output = dataView(guest.readWord(list + 12), size);
        for (let frame = 0; frame < frames; frame++) {
          const position = (file.position + frame) * ratio;
          const lower = Math.floor(position);
          const higher = Math.min(inputFrames - 1, lower + 1);
          for (let channel = 0; channel < channels; channel++) {
            const before = samples[lower * channels + channel];
            const after = samples[higher * channels + channel];
            output.setInt16((frame * channels + channel) * 2, before + (after - before) * (position - lower), true);
          }
        }
      }
      file.position += frames;
      guest.writeWord(count, frames);
      guest.writeWord(list + 8, size);
      return 0;
    },
    _ExtAudioFileDispose: ([id]) => files.delete(id) ? 0 : -50,
  };
  return (name) => Object.hasOwn(services, name) ? guest.hostFunction(name, services[name]) : undefined;
}
