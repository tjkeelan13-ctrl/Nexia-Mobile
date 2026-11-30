export function createGameAudio(context, reportFailure, { waitForActivation = false } = {}) {
  const buffers = new WeakMap();
  const music = new Map();
  const voices = new Set();
  const maxVoices = 24;
  let closed = false;
  let waiting = waitForActivation && context.state !== 'running';

  function resume() {
    function activate() {
      if (!waiting || closed || context.state !== 'running') return;
      waiting = false;
      for (const voice of voices) {
        if (!voice.buffer) continue;
        try { startBuffer(voice); } catch { fail(voice); }
      }
    }
    if (context.state === 'suspended' || context.state === 'interrupted') {
      context.resume().then(activate, reportFailure);
    } else activate();
  }
  function decode(sound) {
    if (buffers.has(sound)) return buffers.get(sound);
    let buffer;
    if (sound.mp3) {
      buffer = context.decodeAudioData(sound.mp3.slice().buffer);
    } else {
      const { samples, channels, sampleRate } = sound;
      buffer = context.createBuffer(channels, samples.length / channels, sampleRate);
      for (let channel = 0; channel < channels; channel++) {
        const target = buffer.getChannelData(channel);
        for (let i = 0; i < target.length; i++) target[i] = samples[i * channels + channel] / 32768;
      }
    }
    buffers.set(sound, buffer);
    return buffer;
  }

  function end(voice) {
    if (!voices.delete(voice)) return;
    if (voice.receiver && music.get(voice.receiver) === voice) music.delete(voice.receiver);
    if (voice.source) {
      try { voice.source.stop(); } catch {}
      voice.source.disconnect();
      voice.gain.disconnect();
    }
  }

  function fail(voice) {
    end(voice);
    if (!closed) reportFailure();
  }

  function startBuffer(voice) {
    if (closed || !voices.has(voice)) return;
    const { buffer, loops } = voice;
    // The audio clock is frozen before the first permitted playback, while the game keeps playing.
    const elapsed = voice.requested === undefined ? 0 : (performance.now() - voice.requested) / 1000;
    const position = voice.offset + elapsed;
    const remaining = buffer.duration * (loops + 1) - position;
    if (!buffer.duration || (loops >= 0 && remaining <= 0)) {
      end(voice);
      return;
    }
    const offset = position % buffer.duration;
    const source = context.createBufferSource();
    const gain = context.createGain();
    Object.assign(voice, { source, gain, offset });
    source.buffer = buffer;
    source.loop = loops !== 0;
    gain.gain.value = voice.volume;
    source.connect(gain);
    gain.connect(context.destination);
    source.onended = () => end(voice);
    voice.started = context.currentTime;
    source.start(0, offset);
    if (loops > 0) source.stop(context.currentTime + remaining);
  }

  async function start(sound, voice) {
    voice.buffer = await decode(sound);
    if (!waiting) startBuffer(voice);
  }

  return {
    async prepare(sound) {
      if (closed) return;
      try { await decode(sound); } catch {}
    },
    play(sound, { receiver, loops = 0, volume = 1, offset = 0 } = {}) {
      if (closed) return;
      if (receiver) end(music.get(receiver));
      if (voices.size >= maxVoices) end([...voices].find((voice) => !voice.receiver) ?? voices.values().next().value);
      const voice = { receiver, volume, loops, offset, requested: waiting ? performance.now() : undefined };
      voices.add(voice);
      if (receiver) music.set(receiver, voice);
      start(sound, voice).catch(() => fail(voice));
    },
    stop(receiver) { end(music.get(receiver)); },
    isPlaying(receiver) { return music.has(receiver); },
    currentTime(receiver) {
      const voice = music.get(receiver);
      if (!voice?.source) return voice?.offset;
      const time = voice.offset + context.currentTime - voice.started;
      const duration = voice.source.buffer.duration;
      return voice.source.loop ? time % duration : Math.min(time, duration);
    },
    setVolume(receiver, volume) {
      const voice = music.get(receiver);
      if (voice) {
        voice.volume = volume;
        if (voice.gain) voice.gain.gain.value = volume;
      }
    },
    resume,
    suspend() {
      if (context.state === 'running') context.suspend().catch(reportFailure);
    },
    async close() {
      closed = true;
      for (const voice of voices) end(voice);
      if (context.state !== 'closed') await context.close();
    },
  };
}
