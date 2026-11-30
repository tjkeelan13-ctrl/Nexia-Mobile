export function createGameAudio(context, reportFailure, destination = context.destination) {
  const buffers = new WeakMap();
  const music = new Map();
  const voices = new Set();
  const maxVoices = 24;
  let closed = false;

  function resume() {
    if (context.state === 'suspended' || context.state === 'interrupted') {
      context.resume().catch(reportFailure);
    }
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

  async function start(sound, voice, loops) {
    const buffer = await decode(sound);
    if (closed || !voices.has(voice)) return;
    const source = context.createBufferSource();
    const gain = context.createGain();
    Object.assign(voice, { source, gain });
    source.buffer = buffer;
    source.loop = loops !== 0;
    gain.gain.value = voice.volume;
    source.connect(gain);
    gain.connect(destination);
    source.onended = () => end(voice);
    const offset = Math.min(buffer.duration, voice.offset);
    voice.started = context.currentTime;
    source.start(0, offset);
    if (loops > 0) source.stop(context.currentTime + buffer.duration * (loops + 1) - offset);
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
      const voice = { receiver, volume, offset };
      voices.add(voice);
      if (receiver) music.set(receiver, voice);
      start(sound, voice, loops).catch(() => {
        end(voice);
        if (!closed) reportFailure();
      });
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
