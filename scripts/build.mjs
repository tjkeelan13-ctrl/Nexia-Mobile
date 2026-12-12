import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';

const web = new URL('../web/', import.meta.url);
const dist = new URL('../dist/', import.meta.url);
const probe = new URL('../probes/browser-cpu/', import.meta.url);
const games = [
  ['cartoon-wars-1', 'Cartoon Wars 1'],
  ['cartoon-wars-2', 'Cartoon Wars 2'],
  ['cartoon-wars-blade', 'Cartoon Wars Blade'],
];
const iconSizes = [180, 512];
const assets = ['app.js', 'diagnostics.js', 'game-audio.js', 'game-icon.js', 'index.html', 'ios-runtime.js', 'manifest.webmanifest', 'package.js',
  'icon-180.png', 'icon-192.png', 'icon-512.png',
  ...games.flatMap(([game]) => iconSizes.map((size) => `${game}-${size}.png`)),
  'runtime.js', 'storage.js', 'style.css', 'sw.js', 'touch.js'];
const engine = ['android-bootstrap.mjs', 'boot-worker.mjs', 'cartoon-wars-save.mjs', 'core-graphics.mjs', 'dyld.mjs', 'eagl.mjs', 'elf32.mjs', 'gles1.mjs',
  'gsm-wave.mjs', 'guest.mjs', 'infinity-blade-settings.mjs', 'ios-alerts.mjs', 'ios-audio.mjs', 'ios-blocks.mjs', 'ios-bootstrap.mjs', 'ios-cxx.mjs',
  'ios-files.mjs', 'ios-foundation.mjs', 'ios-gamekit.mjs', 'ios-image-views.mjs', 'ios-movies.mjs', 'ios-native.mjs', 'ios-openal.mjs', 'ios-png.mjs',
  'ios-run-loop.mjs', 'ios-storekit.mjs', 'ios-text.mjs',
  'ios-touches.mjs', 'ios-tree.mjs', 'mach-o.mjs', 'nib.mjs', 'objc.mjs',
  'plist.mjs', 'uikit-boot.mjs'];
const sourceFiles = await readdir(web, { withFileTypes: true });
if (sourceFiles.some((entry) => !entry.isFile() || !assets.includes(entry.name)) ||
    sourceFiles.length !== assets.length) {
  throw new Error('Unexpected web files. Review the publication allowlist.');
}
const source = new Map();
for (const name of assets) source.set(name, await readFile(new URL(name, web), name.endsWith('.png') ? undefined : 'utf8'));
const iconAndSaveModules = ['guest.mjs', 'ios-png.mjs', 'plist.mjs', 'save-data.mjs'];
for (const name of iconAndSaveModules) source.set('engine/' + name, await readFile(new URL(name, probe), 'utf8'));
const hashes = new URL('../node_modules/@noble/hashes/', import.meta.url);
const hashLicense = await readFile(new URL('LICENSE', hashes), 'utf8');
for (const name of ['sha2', '_md', '_u64', 'utils']) {
  const module = await readFile(new URL(`${name}.js`, hashes), 'utf8');
  source.set(`engine/${name.replace(/^_/, '')}.mjs`, `/*\n${hashLicense}\n*/\n` +
    module.replace(/from "\.\/_?(\w+)\.js"/g, 'from "./$1.mjs"'));
}
source.set('package.js', source.get('package.js')
  .replace('@noble/hashes/sha2.js', './engine/sha2.mjs')
  .replace('@noble/hashes/utils.js', './engine/utils.mjs')
  .replace('../probes/browser-cpu/plist.mjs', './engine/plist.mjs'));
if (process.env.NEXIA_ENGINE_WASM_FILE) {
  const runtime = await readFile(process.env.NEXIA_ENGINE_WASM_FILE);
  if (!WebAssembly.validate(runtime)) throw new Error('Invalid WebAssembly CPU module');
  for (const name of engine) {
    if (!source.has('engine/' + name)) source.set('engine/' + name, await readFile(new URL(name, probe), 'utf8'));
  }
  const textureNotice = await readFile(new URL('texture-decoder-license.txt', probe), 'utf8');
  source.set('engine/eagl.mjs', `/*\n${textureNotice}*/\n` + source.get('engine/eagl.mjs'));
  const codec = new URL('../node_modules/@audio/decode-gsm/', import.meta.url);
  const decoder = await readFile(new URL('decode-gsm.js', codec), 'utf8');
  const notice = await readFile(new URL('LICENSE', codec), 'utf8');
  source.set('engine/decode-gsm.mjs', `/*\n${notice}\n*/\n` + decoder.replace('./src/gsm.wasm.js', './gsm-wasm.mjs'));
  source.set('engine/gsm-wasm.mjs', await readFile(new URL('src/gsm.wasm.js', codec), 'utf8'));
  source.set('engine/gsm-wave.mjs', source.get('engine/gsm-wave.mjs').replace('@audio/decode-gsm', './decode-gsm.mjs'));
  source.set('engine/runtime.wasm', runtime);
  source.set('index.html', source.get('index.html').replace('name="engine-probe" content="disabled"',
    'name="engine-probe" content="enabled"'));
}
const site = 'https://tjkeelan13-ctrl.github.io/Nexia-Mobile/';
const launcher = source.get('index.html')
  .replace('./app.js', './__RELEASE_ASSETS__/app.js')
  .replace('./style.css', './__RELEASE_ASSETS__/style.css');
source.set('index.html', launcher);
source.set('refresh.html', launcher);
const manifest = JSON.parse(source.get('manifest.webmanifest'));
// Keep old Home Screen identities as entry points to the same launcher.
for (const [game, title] of games) {
  const home = `home-${game}`;
  const install = `install-${game}`;
  const icons = iconSizes.map((size) => ({
    src: `./${game}-${size}.png`, sizes: `${size}x${size}`, type: 'image/png',
  }));
  const touchIcon = icons.find(({ sizes }) => sizes === '180x180').src;
  const shareIcon = icons.find(({ sizes }) => sizes === '512x512').src;
  const config = (start) => JSON.stringify({
    ...manifest, id: `./${start}.html`, start_url: `./${start}.html`, name: title, short_name: title, icons,
  });
  source.set(`${game}.webmanifest`, config(game));
  source.set(`${install}.webmanifest`, config(game));
  source.set(`${home}.webmanifest`, config(home));
  const html = launcher
    .replace('<title>Nexia Mobile</title>', `<title>${title}</title>`)
    .replaceAll('./icon-180.png', touchIcon)
    .replace('id="game-icon" width="56" height="56" alt="" hidden',
      `id="game-icon" width="56" height="56" alt="" src="${touchIcon}" data-default-src="${touchIcon}"`)
    .replace('  <link rel="manifest"', [
      `  <meta property="og:title" content="${title}">`,
      `  <meta name="apple-mobile-web-app-title" content="${title}">`,
      `  <meta property="og:image" content="${new URL(shareIcon, site).href}">`,
      '  <meta property="og:image:type" content="image/png">',
      '  <meta property="og:image:width" content="512">',
      '  <meta property="og:image:height" content="512">',
      '  <link rel="manifest"',
    ].join('\n'));
  // iOS stores the icon at installation. Give the corrected installation its own identity.
  for (const [page, manifestName] of [[game, install], [install, install], [home, home]]) {
    source.set(`${page}.html`, html.replace('./manifest.webmanifest', `./${manifestName}.webmanifest`));
  }
}
const hash = createHash('sha256');
for (const [name, contents] of source) hash.update(name).update(contents);
const build = hash.digest('hex').slice(0, 12);
// Match each page with its own release assets even when an older worker is active.
const releaseAssets = `release-${build}`;
for (const [name, contents] of [...source]) {
  if (name !== 'sw.js' && /\.(?:m?js|wasm|css)$/.test(name)) source.set(`${releaseAssets}/${name}`, contents);
}
for (const [name, html] of source) {
  if (name.endsWith('.html')) source.set(name,
    html.replace('content="development"', `content="${build}"`).replaceAll('__RELEASE_ASSETS__', releaseAssets));
}
source.set('sw.js', source.get('sw.js').replace('__BUILD__', build)
  .replace('__OFFLINE_FILES__', JSON.stringify([...source.keys()].filter((name) => name !== 'sw.js'))));

await rm(dist, { recursive: true, force: true });
await mkdir(dist);
await mkdir(new URL('engine/', dist));
await mkdir(new URL(`${releaseAssets}/engine/`, dist), { recursive: true });
await Promise.all([...source].map(([name, text]) => writeFile(new URL(name, dist), text)));
console.log(`Built Nexia Mobile ${build}`);
