import { MissingGuestService } from './guest.mjs';

const TYPE = 'MPMoviePlayerController';
const FINISHED = 'MPMoviePlayerPlaybackDidFinishNotification';
const FINISH_REASON = 'MPMoviePlayerPlaybackDidFinishReasonUserInfoKey';
const MAX_EMBEDDED_MOVIE = 16 * 1024 * 1024;
const PLAYBACK_STALL_MS = 20000;

function embeddedSource(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function bindIosMovies(objc, resources, canvas, notify, onStartup) {
  const players = new Set();
  const events = [];
  let playbackFailures = 0;
  let closed = false;

  function stopPlayer(player) {
    if (!player.video) return;
    player.stopWatching();
    player.video.onended = player.video.oncanplay = player.video.onerror = player.video.onplaying = null;
    player.video.pause();
    player.video.removeAttribute('src');
    player.video.load();
    player.layer.remove();
    URL.revokeObjectURL(player.source);
    players.delete(player);
    player.video = player.source = player.layer = player.play = player.stopWatching = undefined;
  }

  function finish(receiver, player, reason) {
    if (player.finished) return;
    player.finished = true;
    player.stopWatching?.();
    if (player.layer) player.layer.style.display = 'none';
    if (reason === 1) playbackFailures++;
    if (player.wantsPlayback) onStartup?.(reason === 1 ? 'intro-unavailable' : 'intro-ended');
    events.push({ receiver: objc.retain(receiver), name: FINISHED, reason });
  }

  function appearance(player) {
    if (!player.video) return;
    player.video.controls = player.controlStyle !== 0;
    player.video.loop = player.repeatMode === 1;
    player.video.style.objectFit = ['none', 'contain', 'cover', 'fill'][player.scalingMode] ?? 'contain';
  }

  async function loadPlayer(receiver, player) {
    if (!canvas?.ownerDocument || !canvas.parentElement) throw new MissingGuestService('iOS movie presentation host');
    const path = resources?.bundleMember(objc.objects.get(player.url)?.path ?? '');
    if (!path || !resources.has(path)) throw new MissingGuestService('iOS movie bundle resource');
    const bytes = await resources.read(path);
    if (closed || objc.objects.get(receiver) !== player) throw new MissingGuestService('iOS movie session closed');
    const document = canvas.ownerDocument;
    const layer = document.createElement('div');
    const video = document.createElement('video');
    Object.assign(layer.style, { position: 'absolute', inset: '0', display: 'none', background: 'black', zIndex: '2' });
    Object.assign(video.style, { width: '100%', height: '100%', display: 'block' });
    video.playsInline = true;
    video.preload = 'auto';
    const blob = new Blob([bytes], { type: 'video/mp4' });
    const source = URL.createObjectURL(blob);
    let retrying = false;
    let retried = false;
    let watchdog;
    function stopWatching() {
      clearTimeout(watchdog);
      watchdog = undefined;
    }
    function watchPlayback() {
      stopWatching();
      const position = video.currentTime;
      watchdog = setTimeout(() => {
        watchdog = undefined;
        if (player.video !== video || !player.wantsPlayback || player.finished) return;
        if (video.ended) finish(receiver, player, 0);
        else if (document.hidden || retrying || video.currentTime !== position) watchPlayback();
        else void recover();
      }, PLAYBACK_STALL_MS);
    }
    async function recover() {
      if (player.video !== video || player.finished || retrying) return;
      if (retried || blob.size > MAX_EMBEDDED_MOVIE) {
        finish(receiver, player, 1);
        return;
      }
      // Some WebKit media backends misread byte ranges from large blob URLs.
      retried = retrying = true;
      stopWatching();
      try {
        const url = await embeddedSource(blob);
        if (player.video !== video || player.finished) return;
        video.src = url;
        if (player.wantsPlayback) play();
      } catch {
        if (player.video === video) finish(receiver, player, 1);
      } finally {
        retrying = false;
      }
    }
    function play() {
      if (player.finished) return;
      player.wantsPlayback = true;
      if (watchdog === undefined) watchPlayback();
      const attempted = video.src;
      void video.play().catch((error) => {
        if (player.video !== video || player.finished || !player.wantsPlayback || video.src !== attempted) return;
        if (error.name === 'NotAllowedError') {
          if (video.muted) finish(receiver, player, 1);
          else {
            video.muted = true;
            play();
          }
        } else if (error.name !== 'AbortError') void recover();
      });
    }
    Object.assign(player, { video, layer, source, play, stopWatching, finished: false, ready: false, wantsPlayback: false });
    players.add(player);
    appearance(player);
    video.oncanplay = () => {
      if (player.ready) return;
      player.ready = true;
      events.push({ receiver: objc.retain(receiver), name: 'MPMediaPlaybackIsPreparedToPlayDidChangeNotification' });
      events.push({ receiver: objc.retain(receiver), name: 'MPMoviePlayerLoadStateDidChangeNotification' });
    };
    video.onended = () => finish(receiver, player, 0);
    video.onplaying = () => {
      video.onplaying = null;
      onStartup?.('intro-playing');
    };
    video.onerror = recover;
    layer.append(video);
    canvas.parentElement.append(layer);
    video.src = source;
    return player;
  }

  function prepare(receiver) {
    const player = objc.objects.get(receiver);
    if (player.video) return player;
    player.loading ??= loadPlayer(receiver, player).finally(() => { player.loading = undefined; });
    return player.loading;
  }

  objc.on(TYPE, '-initWithContentURL:', (receiver, url) => {
    const player = objc.objects.get(receiver);
    player.url = objc.retain(url);
    player.controlStyle = 1;
    player.scalingMode = 1;
    player.dispose = () => {
      stopPlayer(player);
      objc.release(player.url);
      objc.release(player.view);
    };
    return receiver;
  });
  objc.on(TYPE, '-view', (receiver) => {
    const player = objc.objects.get(receiver);
    return player.view ??= objc.newObject(objc.hostClass('UIView'));
  });
  objc.on(TYPE, '-setControlStyle:', (receiver, value) => {
    const player = objc.objects.get(receiver);
    player.controlStyle = value;
    appearance(player);
  });
  objc.on(TYPE, '-setScalingMode:', (receiver, value) => {
    const player = objc.objects.get(receiver);
    player.scalingMode = value;
    appearance(player);
  });
  objc.on(TYPE, '-setRepeatMode:', (receiver, value) => {
    const player = objc.objects.get(receiver);
    player.repeatMode = value;
    appearance(player);
  });
  objc.on(TYPE, '-setFullscreen:', (receiver, value) => { objc.objects.get(receiver).fullscreen = Boolean(value); });
  objc.on(TYPE, '-setUseApplicationAudioSession:', (receiver, value) => {
    objc.objects.get(receiver).useApplicationAudioSession = Boolean(value);
  });
  objc.on(TYPE, '-prepareToPlay', async (receiver) => { await prepare(receiver); });
  objc.on(TYPE, '-isPreparedToPlay', (receiver) => Number(Boolean(objc.objects.get(receiver).ready)));
  objc.on(TYPE, '-loadState', (receiver) => objc.objects.get(receiver).ready ? 3 : 0);
  objc.on(TYPE, '-play', async (receiver) => {
    onStartup?.('intro-loading');
    const player = await prepare(receiver);
    player.layer.style.display = 'block';
    player.play();
  });
  objc.on(TYPE, '-pause', (receiver) => {
    const player = objc.objects.get(receiver);
    player.wantsPlayback = false;
    player.stopWatching?.();
    player.video?.pause();
  });
  objc.on(TYPE, '-stop', (receiver) => {
    const player = objc.objects.get(receiver);
    if (!player.video) return;
    stopPlayer(player);
    finish(receiver, player, 2);
  });
  return {
    get playing() { return [...players].some((player) => player.wantsPlayback && !player.finished); },
    get failures() { return playbackFailures; },
    close() {
      closed = true;
      for (const player of players) stopPlayer(player);
      events.splice(0).forEach(({ receiver }) => objc.release(receiver));
    },
    async drain() {
      const event = events.shift();
      if (!event) return;
      const { receiver, name, reason } = event;
      let info = 0;
      try {
        if (reason !== undefined) {
          stopPlayer(objc.objects.get(receiver));
          const value = objc.newObject(objc.hostClass('NSNumber'), { number: reason });
          info = objc.newObject(objc.hostClass('NSDictionary'), {
            values: new Map([[FINISH_REASON, value]]), dispose: () => objc.release(value),
          });
        }
        return await notify(name, receiver, info);
      } finally {
        objc.release(info);
        objc.release(receiver);
      }
    },
  };
}
