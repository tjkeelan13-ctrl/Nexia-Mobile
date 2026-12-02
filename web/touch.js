export function toViewport(clientX, clientY, rect, width, height) {
  const scale = Math.min(rect.width / width, rect.height / height);
  if (!(scale > 0)) return null;
  const x = (clientX - rect.left - (rect.width - width * scale) / 2) / scale;
  const y = (clientY - rect.top - (rect.height - height * scale) / 2) / scale;
  return { x, y, inside: x >= 0 && x < width && y >= 0 && y < height };
}

export function toGameViewport(clientX, clientY, rect, width, height, rotation) {
  if (rotation !== 'left') return toViewport(clientX, clientY, rect, width, height);
  const point = toViewport(clientX, clientY, rect, height, width);
  if (!point) return null;
  const x = width - point.y;
  return { x: point.inside ? Math.min(width - 1 / 1024, x) : x, y: point.x, inside: point.inside };
}

export function bindGameGestures(viewport, canvas, signal) {
  const document = viewport.ownerDocument;
  const window = document.defaultView;
  const prevent = (event) => event.preventDefault();
  const options = { signal, passive: false };
  // Cancel the native long-press recognizer before the iOS loupe starts.
  // The game reads Pointer Events directly and needs no synthesized clicks.
  canvas.addEventListener('touchstart', prevent, options);
  for (const type of ['selectstart', 'contextmenu', 'dragstart', 'dblclick']) {
    viewport.addEventListener(type, prevent, options);
  }
  viewport.addEventListener('touchmove', (event) => {
    if (event.touches.length > 1) event.preventDefault();
  }, options);
  for (const type of ['gesturestart', 'gesturechange']) {
    window.addEventListener(type, (event) => {
      if (event.target === window || event.target === document || viewport.contains(event.target)) event.preventDefault();
    }, { ...options, capture: true });
  }
  const selection = document.getSelection();
  // A selection left over from the launcher can otherwise paint over the first game frame.
  if (selection?.rangeCount) selection.removeAllRanges();
}

export function bindTouches(canvas, send, rotation, dimensions = () => canvas) {
  const active = new Map();
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  function dispatch(phase, event) {
    const previous = active.get(event.pointerId);
    if (phase !== 'down' && !previous) return;
    const { width, height } = dimensions();
    const point = phase === 'cancel' ? previous : toGameViewport(
      event.clientX, event.clientY, canvas.getBoundingClientRect(), width, height, rotation,
    );
    if (phase === 'down' && (!point?.inside || event.button !== 0)) return;
    if (phase === 'down') canvas.setPointerCapture(event.pointerId);
    if (phase === 'up' || phase === 'cancel') active.delete(event.pointerId);
    else active.set(event.pointerId, point ?? previous);
    const time = Number.isFinite(event.timeStamp) ? event.timeStamp : performance.now();
    send({ id: event.pointerId, phase, x: (point ?? previous).x, y: (point ?? previous).y, timestamp: time / 1000 });
  }
  function cancelAll() {
    for (const [id] of active) dispatch('cancel', { pointerId: id });
  }
  canvas.addEventListener('pointerdown', (event) => dispatch('down', event), options);
  canvas.addEventListener('pointermove', (event) => dispatch('move', event), options);
  canvas.addEventListener('pointerup', (event) => dispatch('up', event), options);
  canvas.addEventListener('pointercancel', (event) => dispatch('cancel', event), options);
  canvas.addEventListener('lostpointercapture', (event) => dispatch('cancel', event), options);
  canvas.ownerDocument.addEventListener('visibilitychange', () => {
    if (canvas.ownerDocument.hidden) cancelAll();
  }, options);
  canvas.ownerDocument.defaultView?.addEventListener('pagehide', cancelAll, options);
  return () => {
    listeners.abort();
    cancelAll();
  };
}
