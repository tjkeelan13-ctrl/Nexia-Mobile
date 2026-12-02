import assert from 'node:assert/strict';
import { linkedIpaFixture } from '../../tests/fixtures.mjs';
import { readIosExecutable } from '../../web/package.js';
import { bindAndroidBootstrap, dexHasClass } from './android-bootstrap.mjs';
import { runLinkedIos, visitFixups } from './dyld.mjs';
import { parseElf, runLinkedAndroid } from './elf32.mjs';
import { createGuest } from './guest.mjs';
import { bindIosBootstrap } from './ios-bootstrap.mjs';
import { parseExecutable } from './mach-o.mjs';
import { verifyUIKit } from './verify-uikit.mjs';

function elfFixture() {
  const bytes = Buffer.alloc(1024);
  const word = (o, v) => bytes.writeUInt32LE(v, o);
  const half = (o, v) => bytes.writeUInt16LE(v, o);
  bytes.set([0x7f, 69, 76, 70, 1, 1, 1]);
  half(16, 3); half(18, 40); word(20, 1);
  word(28, 52); half(42, 32); half(44, 3);
  const headers = [
    [1, 0, 0, 512, 512, 5],
    [1, 512, 512, 512, 512, 6],
    [2, 512, 512, 88, 88, 6],
  ];
  for (const [i, [type, file, virtual, fileSize, size, flags]] of headers.entries()) {
    const at = 52 + i * 32;
    [type, file, virtual, virtual, fileSize, size, flags, 4].forEach((v, j) => word(at + j * 4, v));
  }
  const dynamic = [[4, 660], [5, 688], [6, 624], [10, 12], [11, 16],
    [17, 720], [18, 8], [19, 8], [25, 736], [27, 4], [0, 0]];
  for (const [i, [key, value]] of dynamic.entries()) {
    word(512 + i * 8, key);
    word(516 + i * 8, value);
  }
  word(640, 1); word(644, 256); bytes[652] = 0x12; half(654, 1);
  word(664, 2);
  bytes.write('\0JNI_OnLoad\0', 688);
  word(720, 736); word(724, 23); word(736, 272); // R_ARM_RELATIVE initializer
  word(256, 0xe3000004); // movw r0, #4
  word(260, 0xe3400001); // movt r0, #1
  word(264, 0xe12fff1e); // bx lr
  word(272, 0xe12fff1e); // bx lr
  return bytes;
}

export async function verifyBoot(wasm) {
  await verifyUIKit(wasm);
  const image = parseExecutable(await readIosExecutable(new Blob([linkedIpaFixture()])));
  const ios = await runLinkedIos(wasm, image, bindIosBootstrap);
  assert.equal(ios.bindings, 1);
  assert.equal(ios.boot.service, '_UIApplicationMain');
  const mainImage = parseExecutable(await readIosExecutable(new Blob([linkedIpaFixture({ infinityBlade: true })])));
  assert.equal(mainImage.startsAtMain, true);
  assert.equal(mainImage.cpsr & 32, 32);
  const main = await runLinkedIos(wasm, mainImage, bindIosBootstrap);
  assert.equal(main.boot.service, '_UIApplicationMain');

  const addresses = [];
  const backwards = Uint8Array.from([0x40, 97, 0, 0x70, 4, 0x90, 0x80,
    0xf8, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1, 0x90, 0]);
  assert.equal(visitFixups(backwards, [{ mapped: true, address: 0x1000, length: 16 }], 'bind',
    (fixup) => addresses.push(fixup.address)), 2);
  assert.deepEqual(addresses, [0x1004, 0x1000]);
  const regions = [{ mapped: true, address: 0x1000, length: 16 }];
  assert.equal(visitFixups(backwards.subarray(0, -1), regions, 'bind', () => {}), 2);
  assert.equal(visitFixups(Uint8Array.of(0x20, 0, 0x51), regions, 'rebase', () => {}), 1);
  assert.throws(() => visitFixups(Uint8Array.of(0x70, 0x80), regions, 'bind', () => {}), /Truncated dyld/);

  const elf = elfFixture();
  const android = runLinkedAndroid(wasm, parseElf(elf), (guest) => bindAndroidBootstrap(guest, () => false));
  assert.equal(android.relocations, 1);
  assert.equal(android.completed, 1);
  assert.equal(android.boot.stop, 'return');
  assert.equal(android.boot.value, 0x10004);
  assert.throws(() => parseElf(elf.subarray(0, 800)), /segment bounds/);

  const dex = Buffer.alloc(168);
  dex.write('dex\n035\0');
  for (const [index, value] of [[32, dex.length], [36, 112], [40, 0x12345678],
    [56, 1], [60, 112], [64, 1], [68, 116], [96, 1], [100, 120], [112, 152]]) {
    dex.writeUInt32LE(value, index);
  }
  const descriptor = 'Lexample/Foo;';
  dex[152] = descriptor.length;
  dex.write(descriptor, 153);
  const hasClass = dexHasClass(dex);
  assert.equal(hasClass('example/Foo'), true);
  assert.equal(hasClass('example/Missing'), false);

  const guest = createGuest(wasm, [], undefined, 0xfffefff0);
  try {
    const scratch = 0x30000000;
    guest.map(scratch, 128, true);
    guest.bytes(scratch + 16, 12).set(new TextEncoder().encode('example/Foo\0'));
    const { vm, resolve } = bindAndroidBootstrap(guest, hasClass);
    guest.writeWord(scratch + 32, 4);
    assert.equal(guest.call(0xffff0fc0, [4, 9, scratch + 32]).value, 0);
    assert.equal(guest.call(0xffff0fc0, [4, 12, scratch + 32]).value, 1);
    assert.equal(guest.readWord(scratch + 32), 9);
    const native = (name) => resolve({ name, type: 2, weak: false });
    const onceControl = scratch + 36;
    let calls = 0;
    const initialize = guest.hostFunction('fixture-pthread-once', () => { calls++; });
    assert.equal(guest.call(native('pthread_once'), [onceControl, initialize]).value, 0);
    assert.equal(guest.call(native('pthread_once'), [onceControl, initialize]).value, 0);
    assert.equal(calls, 1);
    const keyOut = scratch + 40;
    assert.equal(guest.call(native('pthread_key_create'), [keyOut, 0]).value, 0);
    const key = guest.readWord(keyOut);
    assert.equal(guest.call(native('pthread_setspecific'), [key, 42]).value, 0);
    assert.equal(guest.call(native('pthread_getspecific'), [key]).value, 42);
    assert.equal(guest.call(native('pthread_key_delete'), [key]).value, 0);
    assert.equal(guest.call(native('pthread_getspecific'), [key]).value, 0);
    const mutex = scratch + 44;
    assert.equal(guest.call(native('pthread_mutex_lock'), [mutex]).value, 0);
    assert.equal(guest.call(native('pthread_mutex_destroy'), [mutex]).value, 16);
    assert.equal(guest.call(native('pthread_mutex_unlock'), [mutex]).value, 0);
    const ctype = guest.readWord(resolve({ name: '_ctype_', type: 1, weak: false }));
    assert.equal(guest.bytes(ctype + 1 + 65, 1)[0], 0x41);
    const getEnv = guest.readWord(guest.readWord(vm) + 6 * 4);
    assert.equal(guest.call(getEnv, [vm, scratch, 0x10004]).value, 0);
    const env = guest.readWord(scratch);
    const findClass = guest.readWord(guest.readWord(env) + 6 * 4);
    assert.ok(guest.call(findClass, [env, scratch + 16]).value);
  } finally {
    guest.close();
  }
}
