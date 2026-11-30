import { readAndroidEngine, readIosExecutable } from '../package.js';
import { bindAndroidBootstrap, dexHasClass } from './android-bootstrap.mjs';
import { runLinkedIos } from './dyld.mjs';
import { parseElf, runLinkedAndroid } from './elf32.mjs';
import { bindIosBootstrap } from './ios-bootstrap.mjs';
import { parseExecutable } from './mach-o.mjs';

self.onmessage = async ({ data: { kind, file } }) => {
  try {
    const response = await fetch(new URL('./runtime.wasm', import.meta.url));
    if (!response.ok) throw new Error('Engine CPU module unavailable');
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
    if (kind === 'ipa') {
      const image = parseExecutable(await readIosExecutable(file));
      const result = runLinkedIos(instance.exports, image, bindIosBootstrap);
      self.postMessage(result.boot.service === '_UIApplicationMain' ? 'engine-ios-uikit' : 'engine-ios-stopped');
    } else if (kind === 'apk') {
      const { elf, dex } = await readAndroidEngine(file);
      const image = parseElf(elf);
      const hasClass = dexHasClass(dex);
      const result = runLinkedAndroid(instance.exports, image, (guest) => bindAndroidBootstrap(guest, hasClass));
      const ready = result.completed === result.initializers && result.boot.stop === 'return' &&
        [0x10001, 0x10002, 0x10004, 0x10006].includes(result.boot.value);
      self.postMessage(ready ? 'engine-android-jni-ready' : 'engine-android-stopped');
    } else {
      self.postMessage('engine-probe-error');
    }
  } catch {
    self.postMessage('engine-probe-error');
  }
};
