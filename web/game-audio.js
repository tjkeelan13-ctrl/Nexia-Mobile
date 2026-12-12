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
      return context.resume().then(activate, reportFailure);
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
      voice.panner?.disconnect();
      voice.gain.disconnect();
    }
  }

  function fail(voice) {
    end(voice);
    if (!closed) reportFailure();
  }
  function complete(voice) {
    if (!voices.has(voice)) return;
    end(voice);
    voice.onEnded?.();
  }

  function setAxes(node, property, [x, y, z]) {
    node[property + 'X'].value = x;
    node[property + 'Y'].value = y;
    node[property + 'Z'].value = z;
  }

  function positionVoice(voice) {
    if (!voice.source || !voice.position) return;
    if (!voice.panner) {
      const panner = context.createPanner();
      panner.rolloffFactor = 0; // OpenAL AL_NONE still allows directional panning.
      voice.source.disconnect();
      voice.source.connect(panner);
      panner.connect(voice.gain);
      voice.panner = panner;
    }
    if (voice.panner.positionX) setAxes(voice.panner, 'position', voice.position);
    else voice.panner.setPosition(...voice.position);
  }

  function startBuffer(voice) {
    if (closed || !voices.has(voice)) return;
    const { buffer, loops } = voice;
    // The audio clock is frozen before the first permitted playback, while the game keeps playing.
    const elapsed = voice.requested === undefined ? 0 : (performance.now() - voice.requested) / 1000;
    const position = voice.offset + elapsed * voice.pitch;
    const remaining = buffer.duration * (loops + 1) - position;
    if (!buffer.duration || (loops >= 0 && remaining <= 0)) {
      complete(voice);
      return;
    }
    const offset = position % buffer.duration;
    const source = context.createBufferSource();
    const gain = context.createGain();
    Object.assign(voice, { source, gain, offset });
    source.buffer = buffer;
    source.loop = loops !== 0;
    if (voice.pitch !== 1) source.playbackRate.value = voice.pitch;
    gain.gain.value = voice.volume;
    source.connect(gain);
    gain.connect(context.destination);
    positionVoice(voice);
    source.onended = () => complete(voice);
    voice.started = context.currentTime;
    source.start(0, offset);
    if (loops > 0) source.stop(context.currentTime + remaining / voice.pitch);
  }

  async function start(sound, voice) {
    voice.buffer = await decode(sound);
    if (!waiting) startBuffer(voice);
  }

  return {
    get needsActivation() { return waiting && !closed; },
    async movieTrack(blob) {
      // Only use an already running game context. If suspended, the player
      // must offer a real tap. Bound decoding to the short intro.
      if (closed || context.state !== 'running' || blob.size > 8 * 1024 * 1024) return;
      const buffer = await context.decodeAudioData(await blob.arrayBuffer());
      if (closed || !buffer.duration || buffer.duration > 90 || buffer.numberOfChannels > 2) return;
      let source;
      let started;
      function stop() {
        if (!source) return;
        try { source.stop(); } catch {}
        source.disconnect();
        source = undefined;
      }
      return {
        stop,
        sync(time, duration) {
          if (closed || context.state !== 'running' || !Number.isFinite(duration) ||
              Math.abs(buffer.duration - duration) > 0.5) return false;
          if (source && Math.abs(context.currentTime - started - time) < 0.2) return true;
          stop();
          if (time >= buffer.duration) return true;
          source = context.createBufferSource();
          source.buffer = buffer;
          source.connect(context.destination);
          started = context.currentTime - time;
          source.start(0, time);
          return true;
        },
      };
    },
    async prepare(sound) {
      if (closed) return;
      try { await decode(sound); } catch {}
    },
    play(sound, { receiver, loops = 0, volume = 1, offset = 0, pitch = 1, position, onEnded } = {}) {
      if (closed) return;
      if (receiver) end(music.get(receiver));
      if (voices.size >= maxVoices) end([...voices].find((voice) => !voice.receiver) ?? voices.values().next().value);
      const voice = { receiver, volume, loops, offset, pitch, position, onEnded,
        requested: waiting ? performance.now() : undefined };
      voices.add(voice);
      if (receiver) music.set(receiver, voice);
      start(sound, voice).catch(() => fail(voice));
    },
    stop(receiver) { end(music.get(receiver)); },
    isPlaying(receiver) { return music.has(receiver); },
    currentTime(receiver) {
      const voice = music.get(receiver);
      if (!voice?.source) return voice?.offset;
      const time = voice.offset + (context.currentTime - voice.started) * voice.pitch;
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
    setPitch(receiver, pitch) {
      const voice = music.get(receiver);
      if (!voice) return;
      if (voice.source) {
        voice.offset += (context.currentTime - voice.started) * voice.pitch;
        voice.started = context.currentTime;
        voice.source.playbackRate.value = pitch;
      }
      voice.pitch = pitch;
    },
    setPosition(receiver, position) {
      const voice = music.get(receiver);
      if (!voice) return;
      voice.position = position;
      positionVoice(voice);
    },
    setListener({ position, orientation }) {
      const listener = context.listener;
      if (!listener) return;
      if (position) {
        if (listener.positionX) setAxes(listener, 'position', position);
        else listener.setPosition(...position);
      }
      if (orientation) {
        if (listener.forwardX) {
          setAxes(listener, 'forward', orientation.slice(0, 3));
          setAxes(listener, 'up', orientation.slice(3));
        } else listener.setOrientation(...orientation);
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
