import { openIosBundle } from './package.js';

const SIZE = 180;
const IOS_ICONS = ['Icon@3x.png', 'Icon-60@3x.png', 'Icon-72@2x.png', 'Icon-60@2x.png',
  'Icon@2x.png', 'Icon-72.png', 'Icon.png'];

export async function readGameIcon(file) {
  const [{ describePng, decodeCgbi }, bundle] = await Promise.all([
    import('./engine/ios-png.mjs'), openIosBundle(file),
  ]);
  for (const name of IOS_ICONS) {
    if (!bundle.has(name)) continue;
    try {
      const bytes = await bundle.read(name);
      const info = describePng(bytes);
      if (info.width !== info.height || info.width > 512) continue;
      const source = info.crushed ? new ImageData(await decodeCgbi(info), info.width, info.height)
        : new Blob([bytes], { type: 'image/png' });
      const image = await createImageBitmap(source);
      try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = SIZE;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(image, 0, 0, SIZE, SIZE);
        return canvas.toDataURL('image/png');
      } finally {
        image.close();
      }
    } catch {
      // Try the next bundled icon size if this resource is unreadable.
    }
  }
  return undefined;
}
