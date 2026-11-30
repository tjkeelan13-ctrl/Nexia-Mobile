import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';

const web = new URL('../web/', import.meta.url);
const dist = new URL('../dist/', import.meta.url);
const probe = new URL('../probes/browser-cpu/', import.meta.url);
const assets = ['app.js', 'diagnostics.js', 'game-audio.js', 'index.html', 'ios-runtime.js', 'manifest.webmanifest', 'package.js',
  'icon-180.png', 'icon-192.png', 'icon-512.png',
  'runtime.js', 'storage.js', 'style.css', 'sw.js', 'touch.js'];
const engine = ['android-bootstrap.mjs', 'boot-worker.mjs', 'cartoon-wars-save.mjs', 'core-graphics.mjs', 'dyld.mjs', 'eagl.mjs', 'elf32.mjs', 'gles1.mjs',
  'guest.mjs', 'ios-alerts.mjs', 'ios-audio.mjs', 'ios-bootstrap.mjs', 'ios-cxx.mjs', 'ios-files.mjs', 'ios-native.mjs', 'ios-png.mjs',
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
source.set('engine/save-data.mjs', await readFile(new URL('save-data.mjs', probe), 'utf8'));
if (process.env.NEXIA_ENGINE_WASM_FILE) {
  const runtime = await readFile(process.env.NEXIA_ENGINE_WASM_FILE);
  if (!WebAssembly.validate(runtime)) throw new Error('Invalid WebAssembly CPU module');
  for (const name of engine) source.set('engine/' + name, await readFile(new URL(name, probe), 'utf8'));
  source.set('engine/runtime.wasm', runtime);
  source.set('index.html', source.get('index.html').replace('name="engine-probe" content="disabled"',
    'name="engine-probe" content="enabled"'));
}
const hash = createHash('sha256');
for (const [name, contents] of source) hash.update(name).update(contents);
const build = hash.digest('hex').slice(0, 12);
source.set('index.html', source.get('index.html').replace('content="development"', `content="${build}"`));
source.set('sw.js', source.get('sw.js').replace('__BUILD__', build)
  .replace('__OFFLINE_FILES__', JSON.stringify([...source.keys()].filter((name) => name !== 'sw.js'))));

await rm(dist, { recursive: true, force: true });
await mkdir(dist);
await mkdir(new URL('engine/', dist));
await Promise.all([...source].map(([name, text]) => writeFile(new URL(name, dist), text)));
console.log(`Built Nexia Mobile ${build}`);
