import assert from 'node:assert/strict';
import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { verifyBoot } from './verify-boot.mjs';
import { runIosBundle } from './ios-bootstrap.mjs';
import { bindAndroidBootstrap, dexHasClass } from './android-bootstrap.mjs';
import { parseElf, runLinkedAndroid } from './elf32.mjs';

const wasm = new URL('./target/wasm32-unknown-unknown/release/nexia_arm_probe.wasm', import.meta.url);
const { instance } = await WebAssembly.instantiate(await readFile(wasm));
assert.equal(instance.exports.probe_arm(), 42);
assert.equal(instance.exports.probe_thumb(), 42);
console.log('ARM and Thumb arithmetic and supervisor-call handling passed in WebAssembly.');

const { openIosBundle, readAndroidEngine, readIosExecutable } = await import('../../web/package.js');
const { makeZip } = await import('../../tests/fixtures.mjs');
const { parseExecutable, probeImage } = await import('./mach-o.mjs');

function fixture({ arm = true } = {}) {
  const bytes = Buffer.alloc(208);
  const word = (offset, value) => bytes.writeUInt32LE(value, offset);
  word(0, 0xfeedface);
  word(4, 12);
  word(8, 9);
  word(12, 2);
  word(16, 2);
  word(20, 140);

  const segment = 28;
  word(segment, 1);
  word(segment + 4, 56);
  bytes.write('__TEXT', segment + 8);
  word(segment + 24, 0x1000);
  word(segment + 28, 4096);
  word(segment + 36, bytes.length);
  word(segment + 40, 5);
  word(segment + 44, 5);

  const thread = 84;
  word(thread, 5);
  word(thread + 4, 84);
  word(thread + 8, 1);
  word(thread + 12, 17);
  word(thread + 16, 19);
  word(thread + 76, 0x10b0 + Number(!arm));

  // add r0, #23 and svc #7, encoded in the selected instruction set.
  const instructions = arm ? [23, 0, 128, 226, 7, 0, 0, 239] : [23, 48, 7, 223];
  bytes.set(instructions, 176);
  return bytes;
}

const root = 'Payload/Cartoon-Wars.app/';
const makeIpa = (executable) => makeZip([
  [root + 'Info.plist', Buffer.from('synthetic fixture')],
  [root + 'Cartoon-Wars', executable],
]);

for (const arm of [true, false]) {
  const zip = makeIpa(fixture({ arm }));
  const image = parseExecutable(await readIosExecutable(new Blob([zip])));
  assert.deepEqual(probeImage(instance.exports, image, 32), {
    pc: arm ? 0x10b8 : 0x10b4, r0: 42, stop: 'supervisor-call', supervisorCall: 7,
  });
  assert.throws(() => probeImage(instance.exports, image, 0), /instruction budget/);
}
const vectorCode = fixture({ arm: false });
vectorCode.set(Buffer.from([
  0x81, 0xef, 0x11, 0x0e, // vmov.i8 d0, #0x11
  0x82, 0xef, 0x12, 0x1e, // vmov.i8 d1, #0x22
  0xb0, 0xef, 0x01, 0x02, // vext.8 d0, d0, d1, #2
  0x00, 0xef, 0x11, 0x09, // vmul.i8 d0, d0, d1
  0x51, 0xec, 0x10, 0x0b, // vmov r0, r1, d0
  0x08, 0x46, // mov r0, r1
  0x07, 0xdf, // svc #7
]), 176);
assert.deepEqual(probeImage(instance.exports, parseExecutable(vectorCode), 32), {
  pc: 0x10c8, r0: 0x84844242, stop: 'supervisor-call', supervisorCall: 7,
});
vectorCode.set(Buffer.from([
  0x03, 0x20, // movs r0, #3
  0xa0, 0xee, 0x10, 0x0b, // vdup.32 q0, r0
  0xa0, 0xff, 0x60, 0x28, // vmul.i32 q1, q0, d0[1]
  0x20, 0xef, 0x40, 0x29, // vmla.i32 q1, q0, q0
  0x51, 0xec, 0x13, 0x0b, // vmov r0, r1, d3
  0x07, 0xdf, // svc #7
]), 176);
assert.deepEqual(probeImage(instance.exports, parseExecutable(vectorCode), 32), {
  pc: 0x10c4, r0: 18, stop: 'supervisor-call', supervisorCall: 7,
});
const laneCode = fixture({ arm: false });
laneCode.writeUInt32LE(7, 68); // writable output in the test segment
laneCode.writeUInt32LE(7, 72);
laneCode.writeUInt32LE(0x10fc, 104); // r1 points to the output word
laneCode.set(Buffer.from([
  0x81, 0xef, 0x11, 0x0e, // vmov.i8 d0, #0x11
  0x82, 0xef, 0x12, 0x1e, // vmov.i8 d1, #0x22
  0xb2, 0xff, 0x00, 0x22, // vmovn.i16 d2, q0
  0xb2, 0xff, 0x01, 0x21, // vuzp.8 d2, d1
  0x81, 0xf9, 0x0f, 0x28, // vst1.32 {d2[0]}, [r1]
  0x08, 0x68, // ldr r0, [r1]
  0x07, 0xdf, // svc #7
]), 176);
assert.deepEqual(probeImage(instance.exports, parseExecutable(laneCode), 32), {
  pc: 0x10c8, r0: 0x22221111, stop: 'supervisor-call', supervisorCall: 7,
});
const malformed = fixture();
malformed.writeUInt32LE(1, 32);
assert.throws(() => parseExecutable(malformed), /load command size/);
const encrypted = Buffer.alloc(48);
for (const [offset, value] of [[0, 0xfeedface], [4, 12], [8, 9], [12, 2], [16, 1], [20, 20], [28, 0x21], [32, 20], [44, 1]]) {
  encrypted.writeUInt32LE(value, offset);
}
assert.throws(() => parseExecutable(encrypted), /executable is encrypted/);
const badArchive = makeIpa(fixture());
const member = Buffer.from(root + 'Cartoon-Wars');
const record = badArchive.lastIndexOf(member) - 46;
badArchive.writeUInt32LE((badArchive.readUInt32LE(record + 16) ^ 1) >>> 0, record + 16);
await assert.rejects(() => readIosExecutable(new Blob([badArchive])), { code: 'invalid-archive' });

console.log('Mach-O mapping, ARM and Thumb entry, memory budget and archive validation passed.');
await verifyBoot(instance.exports);
console.log('Engine linking, guest dispatch, UIKit archive and launch, and JNI bootstrap tests passed.');

if (process.argv[2]) {
  assert.equal(process.argv.length, 4);
  const localFile = await openAsBlob(process.argv[3]);
  if (process.argv[2] === '--ipa') {
    const result = await runIosBundle(instance.exports, await openIosBundle(localFile));
    console.log(JSON.stringify(result));
  } else {
    assert.equal(process.argv[2], '--apk');
    const { elf, dex } = await readAndroidEngine(localFile);
    const image = parseElf(elf);
    const hasClass = dexHasClass(dex);
    const result = runLinkedAndroid(instance.exports, image, (guest) => bindAndroidBootstrap(guest, hasClass));
    console.log(JSON.stringify(result));
  }
}
