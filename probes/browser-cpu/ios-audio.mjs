import { doubleResult, MissingGuestService } from './guest.mjs';
import { decodeWav49 } from './gsm-wave.mjs';
import { bindIosOpenAl } from './ios-openal.mjs';

const MAX_SAMPLES = 2 * 1024 * 1024;
const ADAPTATION = [230, 230, 230, 230, 307, 409, 512, 614, 768, 614, 512, 409, 307, 230, 230, 230];

function waveError(reason) {
  return new MissingGuestService('Audio WAVE ' + reason);
}

export function decodeWave(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 12 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645) {
    throw waveError('header');
  }
  const end = 8 + view.getUint32(4, true);
  if (end > bytes.length) throw waveError('bounds');
  let format;
  let data;
  let frameCount;
  for (let offset = 12; offset + 8 <= end;) {
    const type = view.getUint32(offset);
    const size = view.getUint32(offset + 4, true);
    const from = offset + 8;
    if (from + size > end) throw waveError('chunk bounds');
    if (type === 0x666d7420) format = new DataView(bytes.buffer, bytes.byteOffset + from, size);
    else if (type === 0x64617461) data = new DataView(bytes.buffer, bytes.byteOffset + from, size);
    else if (type === 0x66616374 && size >= 4) frameCount = view.getUint32(from, true);
    offset = from + size + (size % 2);
  }
  if (!format || format.byteLength < 16 || !data) throw waveError('structure');
  const codec = format.getUint16(0, true);
  const channels = format.getUint16(2, true);
  const sampleRate = format.getUint32(4, true);
  const block = format.getUint16(12, true);
  const bits = format.getUint16(14, true);
  if ((channels !== 1 && channels !== 2) || !block || sampleRate < 1000 || sampleRate > 192000) throw waveError('format');

  if (codec === 1) {
    if (![8, 16].includes(bits) || block !== channels * bits / 8 || data.byteLength % block ||
        data.byteLength * 8 / bits > MAX_SAMPLES) throw waveError('PCM format');
    const samples = new Int16Array(data.byteLength * 8 / bits);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = bits === 8 ? (data.getUint8(i) - 128) * 256 : data.getInt16(i * 2, true);
    }
    return { channels, sampleRate, samples };
  }
  if (codec === 49) {
    if (channels !== 1 || bits !== 0 || block !== 65 || format.byteLength < 20 ||
        format.getUint16(18, true) !== 320 || data.byteLength % block) throw waveError('GSM format');
    const decodedFrames = data.byteLength / block * 320;
    const frames = frameCount ?? decodedFrames;
    if (frames > decodedFrames || decodedFrames > MAX_SAMPLES) throw waveError('sample capacity');
    const packets = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return decodeWav49(packets, frames).then((samples) => ({ channels, sampleRate, samples }), () => {
      throw waveError('GSM decoding');
    });
  }
  if (codec !== 2 || bits !== 4 || format.byteLength < 22 || block < 7 * channels) throw waveError('ADPCM format');
  const framesPerBlock = format.getUint16(18, true);
  const coefficientCount = format.getUint16(20, true);
  if (framesPerBlock !== 2 + 2 * (block - 7 * channels) / channels || !coefficientCount ||
      22 + 4 * coefficientCount > format.byteLength) throw waveError('ADPCM coefficients');
  const remaining = data.byteLength % block;
  if (remaining && remaining < 7 * channels) throw waveError('ADPCM final block');
  const partialFrames = remaining ? 2 + 2 * (remaining - 7 * channels) / channels : 0;
  const decodedFrames = Math.floor(data.byteLength / block) * framesPerBlock + partialFrames;
  const frames = frameCount ?? decodedFrames;
  if (frames > decodedFrames || frames * channels > MAX_SAMPLES) throw waveError('sample capacity');
  const samples = new Int16Array(frames * channels);
  let output = 0;
  for (let offset = 0; offset < data.byteLength && output < samples.length; offset += block) {
    const state = Array.from({ length: channels }, (_, channel) => {
      const prediction = data.getUint8(offset + channel);
      if (prediction >= coefficientCount) throw waveError('ADPCM predictor');
      return {
        coeff1: format.getInt16(22 + prediction * 4, true),
        coeff2: format.getInt16(24 + prediction * 4, true),
        delta: data.getInt16(offset + channels + channel * 2, true),
        latest: data.getInt16(offset + channels * 3 + channel * 2, true),
        previous: data.getInt16(offset + channels * 5 + channel * 2, true),
      };
    });
    for (const channel of state) samples[output++] = channel.previous;
    for (const channel of state) samples[output++] = channel.latest;
    for (let i = offset + 7 * channels; i < Math.min(offset + block, data.byteLength) && output < samples.length; i++) {
      const value = data.getUint8(i);
      for (const index of [value >> 4, value & 15]) {
        const channel = state[output % channels];
        const signed = index >= 8 ? index - 16 : index;
        const predicted = Math.trunc((channel.latest * channel.coeff1 + channel.previous * channel.coeff2) / 256);
        const sample = Math.max(-32768, Math.min(32767, predicted + signed * channel.delta));
        channel.previous = channel.latest;
        channel.latest = sample;
        channel.delta = Math.max(16, Math.min(0x7fffffff, Math.floor(channel.delta * ADAPTATION[index] / 256)));
        if (output < samples.length) samples[output++] = sample;
      }
    }
  }
  return { channels, sampleRate, samples };
}

export function bindIosAudio(guest, objc, resources, output) {
  const sounds = new Map();
  const completions = [];
  let next = 1;
  let decoded = 0;
  let requested = 0;
  let cachedBytes = 0;
  let audioSession;
  const sessionProperties = new Map([
    [0x6f746872, 0], // OtherAudioIsPlaying
    [0x6176696c, 0], // AudioInputAvailable
  ]);
  const categoryNames = new Set(['Ambient', 'SoloAmbient', 'Playback', 'PlayAndRecord', 'Record']);
  const prefix = '_AVAudioSessionCategory';
  const audioCategories = new Set([...categoryNames].map((name) => 'AVAudioSessionCategory' + name));
  const categoryConstants = new Map();
  let sharedSession;
  objc.on('AVAudioSession', '+sharedInstance', (receiver) => sharedSession ??= objc.newObject(receiver, {
    category: 'AVAudioSessionCategorySoloAmbient', options: 0, immortal: true,
  }));
  function setCategory(receiver, category, options, error) {
    const value = category ? objc.readString(category) : '';
    if (!audioCategories.has(value)) {
      if (error) guest.writeWord(error, objc.autorelease(objc.newObject(objc.hostClass('NSError'), {
        domain: 'NSOSStatusErrorDomain', code: -50,
      })));
      return 0;
    }
    Object.assign(objc.objects.get(receiver), { category: value, options });
    return 1;
  }
  objc.on('AVAudioSession', '-setCategory:error:', (receiver, category, error) => setCategory(receiver, category, 0, error));
  objc.on('AVAudioSession', '-setCategory:withOptions:error:', (receiver, category, options, stack) =>
    setCategory(receiver, category, options, guest.readWord(stack)));
  objc.on('AVAudioSession', '-category', (receiver) => objc.stringObject(objc.objects.get(receiver).category));
  objc.on('AVAudioSession', '-categoryOptions', (receiver) => objc.objects.get(receiver).options);
  objc.on('AVAudioSession', '-setDelegate:', (receiver, delegate) => { objc.objects.get(receiver).delegate = delegate; });
  objc.on('AVAudioSession', '-delegate', (receiver) => objc.objects.get(receiver).delegate ?? 0);
  objc.on('AVAudioSession', '-setActive:error:', (receiver, active) => {
    objc.objects.get(receiver).active = Boolean(active);
    return 1;
  });
  async function load(url) {
    const path = objc.objects.get(url)?.path;
    const name = path && resources?.bundleMember(path);
    if (!resources?.has(name)) return undefined;
    const bytes = await resources.read(name);
    if (name.endsWith('.wav')) {
      const sound = await decodeWave(bytes);
      decoded++;
      return sound;
    }
    if (name.endsWith('.mp3') && bytes.length > 3) return { mp3: bytes };
    throw new MissingGuestService('Audio bundle format');
  }

  function play(sound, settings = {}) {
    if (!sound || objc.objects.get(sharedSession)?.active === false) return 0;
    requested++;
    // The startup check has no audio output. A live session supplies a host sink.
    output?.play(sound, settings);
    return 1;
  }

  objc.on('AVAudioPlayer', '-initWithContentsOfURL:error:', async (receiver, url, error) => {
    const sound = await load(url);
    if (!sound) {
      if (error) guest.writeWord(error, 0);
      objc.release(receiver);
      return 0;
    }
    Object.assign(objc.objects.get(receiver), { sound, loops: 0, volume: 1, playing: false, currentTime: 0 });
    if (sound.mp3) void output?.prepare?.(sound);
    return receiver;
  });
  objc.on('AVAudioPlayer', '-prepareToPlay', (receiver) => {
    const { sound } = objc.objects.get(receiver);
    if (!sound) return 0;
    void output?.prepare?.(sound);
    return 1;
  });
  function playPlayer(receiver) {
    const player = objc.objects.get(receiver);
    const playback = (player.playback ?? 0) + 1;
    player.playback = playback;
    player.playing = Boolean(play(player.sound, {
      receiver, loops: player.loops, volume: player.volume, offset: player.currentTime,
      onEnded() {
        if (objc.objects.get(receiver) !== player || player.playback !== playback) return;
        player.playing = false;
        player.currentTime = 0;
        if (player.delegate && completions.length < 64) completions.push({ receiver, player, playback });
      },
    }));
    return Number(player.playing);
  }
  objc.on('AVAudioPlayer', '-play', playPlayer);
  objc.on('AVAudioPlayer', '-setDelegate:', (receiver, delegate) => {
    objc.objects.get(receiver).delegate = delegate;
  });
  objc.on('AVAudioPlayer', '-delegate', (receiver) => objc.objects.get(receiver).delegate ?? 0);
  function stop(receiver) {
    const player = objc.objects.get(receiver);
    player.playback = (player.playback ?? 0) + 1;
    player.currentTime = output?.currentTime?.(receiver) ?? player.currentTime;
    output?.stop(receiver);
    player.playing = false;
  }
  objc.on('AVAudioPlayer', '-stop', stop);
  objc.on('AVAudioPlayer', '-pause', stop);
  objc.on('AVAudioPlayer', '-isPlaying', (receiver) =>
    Number(output?.isPlaying?.(receiver) ?? objc.objects.get(receiver).playing));
  objc.on('AVAudioPlayer', '-setCurrentTime:', (receiver, low, high) => {
    const data = new DataView(new ArrayBuffer(8));
    data.setUint32(0, low, true);
    data.setUint32(4, high, true);
    const time = data.getFloat64(0, true);
    if (!Number.isFinite(time)) return;
    const player = objc.objects.get(receiver);
    player.currentTime = Math.max(0, time);
    if (output?.isPlaying?.(receiver)) playPlayer(receiver);
  });
  objc.on('AVAudioPlayer', '-currentTime', (receiver) =>
    doubleResult(output?.currentTime?.(receiver) ?? objc.objects.get(receiver).currentTime));
  objc.on('AVAudioPlayer', '-setNumberOfLoops:', (receiver, loops) => { objc.objects.get(receiver).loops = loops | 0; });
  objc.on('AVAudioPlayer', '-setVolume:', (receiver, volume) => {
    const value = new DataView(new ArrayBuffer(4));
    value.setUint32(0, volume, true);
    const level = Math.max(0, Math.min(1, value.getFloat32(0, true)));
    if (Number.isFinite(level)) {
      objc.objects.get(receiver).volume = level;
      output?.setVolume?.(receiver, level);
    }
  });

  const services = {
    _AudioSessionInitialize([runLoop, mode, callback, client]) {
      if (audioSession) return 0x696e6974; // AlreadyInitialized
      audioSession = { runLoop, mode, callback, client, listeners: new Map() };
      return 0;
    },
    _AudioSessionGetProperty([property, size, destination]) {
      if (!audioSession) return 0x21696e69; // NotInitialized
      if (!sessionProperties.has(property)) throw new MissingGuestService('_AudioSessionGetProperty');
      if (!size || !destination || guest.readWord(size) < 4) return 0x2173697a; // BadPropertySize
      guest.writeWord(destination, sessionProperties.get(property));
      guest.writeWord(size, 4);
      return 0;
    },
    _AudioSessionAddPropertyListener([property, callback, client]) {
      if (!audioSession) return 0x21696e69;
      if (!callback) return 0x7061726d; // BadParam
      const callbacks = audioSession.listeners.get(property) ?? [];
      if (!callbacks.some((entry) => entry.callback === callback && entry.client === client)) {
        if (callbacks.length >= 32) throw new MissingGuestService('Audio session listener capacity');
        callbacks.push({ callback, client });
        audioSession.listeners.set(property, callbacks);
      }
      return 0;
    },
    async _AudioServicesCreateSystemSoundID([url, id]) {
      if (sounds.size >= 128) throw new MissingGuestService('Audio sound capacity');
      const sound = await load(url);
      if (!sound?.samples) return 0xffffffff;
      if (cachedBytes + sound.samples.byteLength > 8 * 1024 * 1024) throw new MissingGuestService('Audio decoded buffer capacity');
      guest.writeWord(id, next);
      sounds.set(next++, sound);
      cachedBytes += sound.samples.byteLength;
      return 0;
    },
    _AudioServicesPlaySystemSound: ([id]) => { play(sounds.get(id)); },
    _AudioServicesDisposeSystemSoundID([id]) {
      const sound = sounds.get(id);
      if (!sound) return 0xffffffff;
      cachedBytes -= sound.samples.byteLength;
      sounds.delete(id);
      return 0;
    },
  };
  const openAl = bindIosOpenAl(guest, load, play, (receiver) => output?.stop(receiver), output);
  return {
    async drain() {
      const completion = completions.shift();
      if (!completion) return;
      const { receiver, player, playback } = completion;
      if (objc.objects.get(receiver) !== player || player.playback !== playback) return;
      const selector = 'audioPlayerDidFinishPlaying:successfully:';
      if (!objc.find(objc.objects.get(player.delegate)?.cls, selector)) return;
      const result = await objc.invoke(player.delegate, selector, receiver, 1);
      if (result.stop !== 'return') return result;
    },
    resolve(name) {
      if (name.startsWith(prefix) && categoryNames.has(name.slice(prefix.length))) {
        if (!categoryConstants.has(name)) {
          const location = objc.allocate(4);
          guest.writeWord(location, objc.stringObject(name.slice(1)));
          categoryConstants.set(name, location);
        }
        return categoryConstants.get(name);
      }
      return Object.hasOwn(services, name) ? guest.hostFunction(name, services[name]) : openAl(name);
    },
    get decoded() { return decoded; },
    get requested() { return requested; },
  };
}
