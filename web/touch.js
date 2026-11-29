export function toViewport(clientX, clientY, rect, width, height) {
  const scale = Math.min(rect.width / width, rect.height / height);
  if (!(scale > 0)) return null;
  const x = (clientX - rect.left - (rect.width - width * scale) / 2) / scale;
  const y = (clientY - rect.top - (rect.height - height * scale) / 2) / scale;
  return { x, y, inside: x >= 0 && x < width && y >= 0 && y < height };
}

export function bindTouches(canvas, send) {
  const active = new Map();
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  function dispatch(phase, event) {
    const previous = active.get(event.pointerId);
    if (phase !== 'down' && !previous) return;
    const point = phase === 'cancel' ? previous : toViewport(
      event.clientX, event.clientY, canvas.getBoundingClientRect(), canvas.width, canvas.height,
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
  return () => {
    listeners.abort();
    cancelAll();
  };
}
