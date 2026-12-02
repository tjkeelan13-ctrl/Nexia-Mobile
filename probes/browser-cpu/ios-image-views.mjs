import { floatFromWord } from './ios-text.mjs';

export function bindNativeImageViews(objc, canvas, width, height) {
  let surface;
  let context;
  let presented = [];

  function draw(root) {
    if (!canvas?.parentElement) return;
    const document = canvas.ownerDocument;
    const Matrix = document.defaultView.DOMMatrix;
    const layers = [];
    const visited = new Set();

    function visit(handle, inherited, acceptsTouches) {
      const view = objc.objects.get(handle);
      if (!view || view.hidden || visited.has(handle)) return;
      visited.add(handle);
      const bounds = view.bounds?.map(floatFromWord) ?? [0, 0, 0, 0];
      const [left, top, w, h] = bounds;
      const [x, y] = view.center?.map(floatFromWord) ?? [w / 2, h / 2];
      const matrix = handle === root ? inherited : inherited.translate(x, y)
        .multiply(view.transform ? new Matrix(view.transform.map(floatFromWord)) : new Matrix())
        .translate(-left - w / 2, -top - h / 2);
      const image = objc.objects.get(view.sourceImage)?.decodedImage;
      const interactive = acceptsTouches && view.interaction !== false;
      if (image && w > 0 && h > 0) {
        layers.push({ handle, image, bounds, matrix, interactive: interactive &&
          Boolean(objc.find(view.cls, 'touchesEnded:withEvent:') || objc.find(view.cls, 'touchesBegan:withEvent:')) });
      }
      for (const child of view.children ?? []) visit(child, matrix, interactive);
    }
    visit(root, new Matrix(), true);
    if (layers.length === presented.length && layers.every((layer, index) => {
      const current = presented[index];
      return layer.handle === current.handle && layer.image === current.image &&
        layer.interactive === current.interactive && ['a', 'b', 'c', 'd', 'e', 'f'].every((key) =>
          layer.matrix[key] === current.matrix[key]) &&
        layer.bounds.every((value, component) => value === current.bounds[component]);
    })) return;
    presented = layers;
    if (!surface && layers.length) {
      surface = document.createElement('canvas');
      surface.width = width;
      surface.height = height;
      surface.setAttribute('aria-hidden', 'true');
      Object.assign(surface.style, {
        position: 'absolute', inset: '0', width: '100%', height: '100%', pointerEvents: 'none', zIndex: '1',
      });
      context = surface.getContext('2d');
      canvas.after(surface);
    }
    if (!surface) return;
    surface.hidden = !layers.length;
    if (!context || !layers.length) return;
    context.resetTransform();
    context.clearRect(0, 0, width, height);
    for (const { image, bounds, matrix } of layers) {
      context.setTransform(matrix);
      context.drawImage(image, ...bounds);
    }
  }
  return {
    draw,
    actionPoint(className) {
      const action = presented.findLast(({ handle, interactive }) => interactive &&
        objc.objects.get(handle)?.cls?.name === className);
      if (!action) return;
      const [left, top, width, height] = action.bounds;
      const { x, y } = action.matrix.transformPoint({ x: left + width / 2, y: top + height / 2 });
      return { x, y, target: action.handle };
    },
    hit(x, y) {
      for (let index = presented.length - 1; index >= 0; index--) {
        const { handle, bounds: [left, top, width, height], interactive, matrix } = presented[index];
        if (!interactive) continue;
        const point = matrix.inverse().transformPoint({ x, y });
        if (point.x >= left && point.x < left + width && point.y >= top && point.y < top + height) return handle;
      }
    },
    close() { surface?.remove(); },
  };
}
