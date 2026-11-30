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
    send({ id: event.pointerId, phase, x: (point ?? previous).x, y: (point ?? previous).y });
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
