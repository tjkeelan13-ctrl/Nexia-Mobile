import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';

const web = new URL('../web/', import.meta.url);
const dist = new URL('../dist/', import.meta.url);
const assets = ['app.js', 'diagnostics.js', 'index.html', 'manifest.webmanifest', 'package.js',
  'runtime.js', 'storage.js', 'style.css', 'sw.js', 'touch.js'];
const sourceFiles = await readdir(web, { withFileTypes: true });
if (sourceFiles.some((entry) => !entry.isFile() || !assets.includes(entry.name)) ||
    sourceFiles.length !== assets.length) {
  throw new Error('Unexpected web files. Review the publication allowlist.');
}
const source = new Map();
for (const name of assets) source.set(name, await readFile(new URL(name, web), 'utf8'));
const hash = createHash('sha256');
for (const [name, contents] of source) hash.update(name).update(contents);
const build = hash.digest('hex').slice(0, 12);
source.set('index.html', source.get('index.html').replace('content="development"', `content="${build}"`));
source.set('sw.js', source.get('sw.js').replace('__BUILD__', build)
  .replace('__OFFLINE_FILES__', JSON.stringify(assets.filter((name) => name !== 'sw.js'))));

await rm(dist, { recursive: true, force: true });
await mkdir(dist);
await Promise.all([...source].map(([name, text]) => writeFile(new URL(name, dist), text)));
console.log(`Built Nexia Mobile ${build}`);
