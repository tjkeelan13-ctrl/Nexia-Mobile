import assert from 'node:assert/strict';
import { linkedIpaFixture } from '../../tests/fixtures.mjs';
import { readIosExecutable } from '../../web/package.js';
import { bindAndroidBootstrap, dexHasClass } from './android-bootstrap.mjs';
import { runLinkedIos, visitFixups } from './dyld.mjs';
import { parseElf, runLinkedAndroid } from './elf32.mjs';
import { createGuest } from './guest.mjs';
import { bindIosBootstrap } from './ios-bootstrap.mjs';
import { bindIosNative } from './ios-native.mjs';
import { bindIosOpenAl } from './ios-openal.mjs';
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

  const localSlot = 0x112c;
  const localAddress = 0x1140;
  new DataView(image.segments[0].contents.buffer, image.segments[0].contents.byteOffset)
    .setUint32(localSlot - 0x1000, localAddress, true);
  image.dyld.weak = Uint8Array.of(0x40, 97, 0, 0x70, 0xac, 0x02, 0x90, 0);
  const weak = await runLinkedIos(wasm, image, (guest) => ({
    prepare() { assert.equal(guest.readWord(localSlot), localAddress); },
    resolve: () => undefined,
  }));
  assert.equal(weak.bindings, 2);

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

  const mapped = createGuest(wasm, []);
  try {
    const scratch = 0x40000000;
    mapped.map(scratch, 256, true);
    let data = scratch + 128;
    const native = bindIosNative(mapped, (bytes) => {
      const start = data;
      data += bytes;
      return start;
    });
    mapped.writeWord(scratch, 0xffffffff);
    const registers = [];
    registers[13] = scratch;
    const mmap = () => mapped.call(native('_mmap'), [0, 4097, 3, 0x1002], 0x10, registers).value;
    const before = mapped.memoryUsage();
    const address = mmap();
    assert.equal(address % 4096, 0);
    assert.equal(mapped.memoryUsage() - before, 8192);
    assert.equal(mapped.readWord(address + 4096), 0);
    mapped.writeWord(address + 4096, 123);
    assert.equal(mapped.call(native('_munmap'), [address, 4097]).value, 0);
    assert.equal(mapped.memoryUsage(), before);
    assert.throws(() => mapped.readWord(address), /unmapped/);
    assert.equal(mmap(), address);
    assert.equal(mapped.readWord(address + 4096), 0);
    mapped.setMemoryLimit(192 * 1024 * 1024);
    const regions = Array.from({ length: 128 }, mmap);
    assert.equal(new Set(regions).size, regions.length);
    for (const region of regions) assert.equal(mapped.call(native('_munmap'), [region, 4097]).value, 0);
    for (const twoBpp of [true, false]) {
      const address = scratch + 80;
      for (let offset = 0; offset < 32; offset += 8) {
        mapped.writeWord(address + offset, 0);
        mapped.writeWord(address + offset + 4, 0xfc00fc00); // Both PVRTC endpoints are opaque red.
      }
      mapped.withPvrtcPixels(address, 32, 4, 2, twoBpp, false, (pixels) => {
        assert.deepEqual([...pixels], Array.from({ length: 8 }, () => [255, 0, 0, 255]).flat());
      });
    }
    const listener = [];
    const playback = [];
    const audio = bindIosOpenAl(mapped, () => {}, (sound, settings) => playback.push({ sound, settings }), () => {}, {
      setListener: (value) => listener.push(value),
      currentTime: () => 0.000125,
    });
    const alCall = (name, args = []) => mapped.call(audio(name), args);
    const device = alCall('_alcOpenDevice').value;
    const context = alCall('_alcCreateContext', [device]).value;
    assert.equal(alCall('_alcMakeContextCurrent', [context]).value, 1);
    assert.equal(alCall('_alDistanceModel', [0]).stop, 'return');
    const orientation = [1, 0, 0, 0, 1, 0];
    const coordinates = new Float32Array(mapped.bytes(scratch + 192, 24).buffer,
      mapped.bytes(scratch + 192, 24).byteOffset, 6);
    coordinates.set(orientation);
    assert.equal(alCall('_alListenerfv', [0x100f, scratch + 192]).stop, 'return');
    assert.deepEqual(listener, [{ orientation }]);
    assert.equal(alCall('_alGetError').value, 0);
    const queue = scratch + 224;
    const valueOut = scratch + 232;
    const sampleData = scratch + 236;
    alCall('_alGenBuffers', [2, queue]);
    const bufferIds = [mapped.readWord(queue), mapped.readWord(queue + 4)];
    mapped.writeWord(scratch, 8000);
    bufferIds.forEach((id, index) => {
      mapped.writeWord(sampleData, index + 1);
      assert.equal(mapped.call(audio('_alBufferData'), [id, 0x1101, sampleData, 4], 0x10, registers).stop, 'return');
    });
    alCall('_alGenSources', [1, valueOut]);
    const source = mapped.readWord(valueOut);
    const query = (parameter) => {
      assert.equal(alCall('_alGetSourcei', [source, parameter, valueOut]).stop, 'return');
      return mapped.readWord(valueOut);
    };
    alCall('_alSourceQueueBuffers', [source, 2, queue]);
    assert.equal(query(0x1015), 2);
    alCall('_alSourcePlay', [source]);
    assert.equal(query(0x1010), 0x1012);
    assert.equal(playback.at(-1).sound.samples[0], 1);
    alCall('_alSourcePause', [source]);
    playback.at(-1).settings.onEnded();
    assert.equal(query(0x1010), 0x1013);
    alCall('_alSourcePlay', [source]);
    assert.equal(playback.at(-1).settings.offset, 0.000125);
    playback.at(-1).settings.onEnded();
    assert.equal(query(0x1016), 1);
    assert.equal(playback.at(-1).sound.samples[0], 2);
    alCall('_alSourceUnqueueBuffers', [source, 1, valueOut]);
    assert.equal(mapped.readWord(valueOut), bufferIds[0]);
    assert.equal(query(0x1015), 1);
    playback.at(-1).settings.onEnded();
    assert.equal(query(0x1010), 0x1014);
    assert.equal(alCall('_alGetError').value, 0);
    const preloaded = scratch + 4096;
    mapped.map(preloaded, 176 * 4, true);
    alCall('_alGenBuffers', [176, preloaded]);
    assert.equal(alCall('_alGetError').value, 0);
    assert.equal(new Set(Array.from({ length: 176 }, (_, index) => mapped.readWord(preloaded + index * 4))).size, 176);
    alCall('_alDeleteBuffers', [176, preloaded]);
    assert.equal(alCall('_alGetError').value, 0);
    for (const [name, value] of [['AL_FORMAT_STEREO16', 0x1103], ['AL_FORMAT_51CHN16', 0]]) {
      const bytes = new TextEncoder().encode(name + '\0');
      mapped.bytes(scratch + 192, bytes.length).set(bytes);
      assert.equal(alCall('_alGetEnumValue', [scratch + 192]).value, value);
    }
    const guard = scratch + 32;
    assert.equal(mapped.call(native('___cxa_guard_acquire'), [guard]).value, 1);
    assert.equal(mapped.call(native('___cxa_guard_acquire'), [guard]).stop, 'missing-service');
    mapped.call(native('___cxa_guard_abort'), [guard]);
    assert.equal(mapped.call(native('___cxa_guard_acquire'), [guard]).value, 1);
    mapped.call(native('___cxa_guard_release'), [guard]);
    assert.equal(mapped.call(native('___cxa_guard_acquire'), [guard]).value, 0);
    const lock = scratch + 40;
    const condition = scratch + 48;
    const thread = scratch + 56;
    const value = scratch + 60;
    const key = scratch + 64;
    assert.equal(mapped.call(native('_pthread_key_create'), [key]).value, 0);
    assert.equal(mapped.call(native('_pthread_setspecific'), [mapped.readWord(key), 23]).value, 0);
    const start = mapped.hostFunction('fixture-worker', ([argument], stack) => {
      assert.ok(mapped.currentThread > 0);
      assert.equal(mapped.callFromHost(native('_pthread_mutex_lock'), [lock], stack), 0);
      assert.equal(mapped.callFromHost(native('_pthread_getspecific'), [mapped.readWord(key)], stack), 0);
      assert.equal(mapped.callFromHost(native('_pthread_setspecific'), [mapped.readWord(key), argument], stack), 0);
      assert.equal(mapped.callFromHost(native('_pthread_cond_signal'), [condition], stack), 0);
      assert.equal(mapped.callFromHost(native('_pthread_mutex_unlock'), [lock], stack), 0);
      return argument * 2;
    });
    assert.equal(mapped.call(native('_pthread_mutex_init'), [lock, 0]).value, 0);
    assert.equal(mapped.call(native('_pthread_cond_init'), [condition, 0]).value, 0);
    assert.equal(mapped.call(native('_pthread_mutex_lock'), [lock]).value, 0);
    assert.equal(mapped.call(native('_pthread_create'), [thread, 0, start, 42]).value, 0);
    assert.equal((await mapped.callAsync(native('_pthread_cond_wait'), [condition, lock])).value, 0);
    assert.equal(mapped.call(native('_pthread_mutex_unlock'), [lock]).value, 0);
    assert.equal((await mapped.callAsync(native('_pthread_join'), [mapped.readWord(thread), value])).value, 0);
    assert.equal(mapped.readWord(value), 84);
    assert.equal(mapped.call(native('_pthread_getspecific'), [mapped.readWord(key)]).value, 23);
    assert.equal(mapped.hasThreads, false);
  } finally {
    mapped.close();
  }
}
