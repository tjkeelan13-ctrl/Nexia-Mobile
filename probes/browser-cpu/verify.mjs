import assert from 'node:assert/strict';
import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { verifyBoot } from './verify-boot.mjs';
import { createGuest } from './guest.mjs';
import { runIosBundle } from './ios-bootstrap.mjs';
import { bindIosNative } from './ios-native.mjs';
import { bindAndroidBootstrap, dexHasClass } from './android-bootstrap.mjs';
import { parseElf, runLinkedAndroid } from './elf32.mjs';

const wasm = new URL('./target/wasm32-unknown-unknown/release/nexia_arm_probe.wasm', import.meta.url);
const { instance } = await WebAssembly.instantiate(await readFile(wasm));
assert.equal(instance.exports.probe_arm(), 42);
assert.equal(instance.exports.probe_thumb(), 42);
console.log('ARM and Thumb arithmetic and supervisor-call handling passed in WebAssembly.');

{
  const wasm = instance.exports;
  const start = 0x4000;
  function runLoop(value, budget, steps, aliased = false) {
    wasm.reset_guest();
    const pointer = wasm.reserve_guest_region(start, 12, false);
    // ADDS r4,#3; LSLS r6,r6,#1; CMP.W r6,#-1; BGT loop; SVC #7
    const code = new Uint16Array(wasm.memory.buffer, pointer, 6);
    code.set([aliased ? 0x3603 : 0x3403, 0x0076, 0xf1b6, 0x3fff, 0xdcfa, 0xdf07]);
    wasm.set_guest_register(15, start);
    wasm.set_guest_register(4, 0xfffffffe);
    wasm.set_guest_register(6, value);
    let flags = 0x30;
    let stop = 0;
    for (let n = 0; n < budget && stop === 0; n += steps) {
      stop = wasm.probe_guest(flags, Math.min(steps, budget - n));
      flags = wasm.get_guest_cpsr();
    }
    return [stop, flags, ...Array.from({ length: 16 }, (_, i) => wasm.get_guest_register(i))];
  }
  for (const value of [0, 1, 0x1234, 0x40000000, 0x80000000, 0xc0000001, 0xffffffff]) {
    for (const budget of [1, 5, 8, 9, 25, 101, 132]) {
      assert.deepEqual(runLoop(value, budget, budget), runLoop(value, budget, 1));
    }
  }
  assert.deepEqual(runLoop(7, 100, 100, true), runLoop(7, 100, 1, true));

  wasm.reset_guest();
  let pointer = wasm.reserve_guest_region(start, 2, false);
  new DataView(wasm.memory.buffer).setUint16(pointer, 0x2031, true); // MOVS r0,#49
  wasm.set_guest_register(15, start);
  assert.equal(wasm.probe_guest(0x30, 1), 0);
  assert.equal(wasm.get_guest_register(0), 49);
  new DataView(wasm.memory.buffer).setUint16(pointer, 0xf240, true); // MOVW crossing mappings
  const next = wasm.reserve_guest_region(start + 2, 2, true);
  new DataView(wasm.memory.buffer).setUint16(next, 0x002a, true);
  wasm.set_guest_register(15, start);
  assert.equal(wasm.probe_guest(0x30, 1), 0);
  assert.equal(wasm.get_guest_register(0), 42);
  assert.equal(wasm.release_guest_region(start, 2), 1);
  wasm.set_guest_register(15, start);
  assert.equal(wasm.probe_guest(0x30, 1), 2);
  pointer = wasm.reserve_guest_region(start, 2, true);
  new DataView(wasm.memory.buffer).setUint16(pointer, 0x2013, true);
  wasm.set_guest_register(15, start);
  assert.equal(wasm.probe_guest(0x30, 1), 0);
  assert.equal(wasm.get_guest_register(0), 19);
  wasm.reset_guest();
}

// Exercise register-list transfers on one mapping, adjacent mappings, and a faulting tail.
{
  const wasm = instance.exports;
  const code = 0x4000, data = 0x8000;
  function transfer(instruction, values, regions) {
    wasm.reset_guest();
    const program = wasm.reserve_guest_region(code, 4, false);
    new Uint16Array(wasm.memory.buffer, program, instruction.length).set(instruction);
    const spans = [];
    let address = data;
    for (const [words, writable] of regions) {
      const pointer = wasm.reserve_guest_region(address, words.length * 4, writable);
      new Uint32Array(wasm.memory.buffer, pointer, words.length).set(words);
      spans.push([pointer, words.length]);
      address += words.length * 4;
    }
    for (const [reg, value] of values) wasm.set_guest_register(reg, value);
    wasm.set_guest_register(15, code);
    const stop = wasm.probe_guest(0x30, 1);
    const word = i => wasm.get_guest_register(i) >>> 0;
    return { stop, word, flags: wasm.get_guest_cpsr(),
      data: spans.flatMap(([p, n]) => [...new Uint32Array(wasm.memory.buffer, p, n)]) };
  }
  for (const split of [false, true]) {
    const parts = values => split ? [[values.slice(0, 1), true], [values.slice(1), true]] : [[values, true]];
    let t = transfer([0xb50a], [[13, data + 12], [1, 9], [3, 12], [14, 43]], parts([0, 0, 0]));
    assert.deepEqual([t.stop, t.word(13), ...t.data], [0, data, 9, 12, 43]);
    t = transfer([0xbd0a], [[13, data]], parts([11, 7, 0x4541]));
    assert.deepEqual([t.stop, t.word(1), t.word(3), t.word(13), t.word(15), t.flags & 32],
      [0, 11, 7, data + 12, 0x4540, 32]);
    t = transfer([0xe8b0, 0x800a], [[0, data]], parts([31, 78, 0x4540]));
    assert.deepEqual([t.stop, t.word(0), t.word(1), t.word(3), t.word(15), t.flags & 32],
      [0, data + 12, 31, 78, 0x4540, 0]);
    t = transfer([0xc803], [[0, data]], parts([77, 88]));
    assert.deepEqual([t.stop, t.word(0), t.word(1)], [0, 77, 88]);
  }
  let t = transfer([0xb50a], [[13, data + 12], [1, 9], [3, 12], [14, 43]], [[[0], true], [[0, 0], false]]);
  assert.deepEqual([t.stop, t.word(13), t.word(15), ...t.data], [2, data, code + 2, 9, 0, 0]);
  t = transfer([0xe8b0, 0x800a], [[0, data], [3, 71]], [[[8], true]]);
  assert.deepEqual([t.stop, t.word(0), t.word(1), t.word(3), t.word(15)], [2, data, 8, 71, code + 4]);
}

{
  const guest = createGuest(instance.exports, []);
  const resolve = bindIosNative(guest);
  const call = (service, ...args) => {
    const result = guest.call(resolve(service), args);
    assert.equal(result.stop, 'return');
    return result.value;
  };
  const address = 0x2000;
  const region = guest.map(address, 16, true);
  assert.equal(call('_memset', address, 0xffab, 16), address);
  assert.deepEqual([...guest.bytes(address, 16)], Array(16).fill(0xab));
  call('_bzero', address + 2, 2);
  call('_memmove', address + 1, address, 4);
  assert.deepEqual([...guest.bytes(address, 5)], [0xab, 0xab, 0xab, 0, 0]);
  const source = address + 12;
  guest.bytes(source, 4).set([255, 0, 45, 97]);
  assert.equal(call('_strncpy', address, source, 8), address);
  assert.deepEqual([...guest.bytes(address, 8)], [255, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(call('_memcmp', address, source, 2), 0);
  assert.equal(call('_memcmp', address, source, 4), (-45) >>> 0);
  assert.equal(call('_memcmp', source, address + 1, 1), 255);
  assert.equal(call('_strncpy', address, source + 2, 2), address);
  assert.deepEqual([...guest.bytes(address, 2)], [45, 97]);
  assert.equal(call('_strncpy', 0, 0, 0), 0);
  assert.equal(call('_memcmp', 0, 0, 0), 0);
  const extension = guest.map(address + 16, 2, true, [38, 0]);
  assert.equal(call('_strncpy', address, source + 2, 4), address);
  assert.deepEqual([...guest.bytes(address, 4)], [45, 97, 38, 0]);
  guest.unmap(extension);
  assert.equal(guest.call(resolve('_strncpy'), [address + 15, address, 2]).stop, 'memory-fault');
  assert.equal(guest.bytes(address + 15, 1)[0], 97);
  assert.equal(guest.call(resolve('_memcmp'), [address, address + 15, 2]).stop, 'memory-fault');
  assert.equal(call('___toupper', 122), 90);
  assert.equal(call('___tolower', 65), 97);
  assert.equal(call('___toupper', 0xffffffff), 0xffffffff);
  assert.equal(call('___divsi3', -9, 2), 0xfffffffc);
  assert.equal(call('___divsi3', 0x80000000, -1), 0x80000000);
  assert.equal(call('___udivsi3', 9, 2), 4);
  assert.equal(call('___udivsi3', 9, 0), 0);
  const float = new Float32Array(1);
  const bits = new Uint32Array(float.buffer);
  const word = value => { float[0] = value; return bits[0]; };
  for (const value of [-Infinity, -2.5, -0.5, -0, 0, 0.5, 1.5, 8192, Infinity]) {
    const input = word(value);
    assert.equal(call('_roundf', input), word(Math.sign(value) * Math.round(Math.abs(value))));
    assert.equal(call('_floorf', input), word(Math.floor(value)));
    if (Number.isFinite(value)) {
      assert.equal(call('_sinf', input), word(Math.sin(value)));
      assert.equal(call('_cosf', input), word(Math.cos(value)));
    }
    assert.equal(call('_atan2f', input, word(-0)), word(Math.atan2(value, -0)));
  }
  assert.equal(call('_pthread_mutex_init', address, 0), 0);
  assert.equal(call('_pthread_mutex_trylock', address), 0);
  assert.equal(call('_pthread_mutex_trylock', address), 16);
  assert.equal(call('_pthread_mutex_destroy', address), 16);
  assert.equal(call('_pthread_mutex_unlock', address), 0);
  assert.equal(call('_pthread_mutex_unlock', address), 1);
  assert.equal(call('_pthread_mutex_destroy', address), 0);
  assert.equal(call('_pthread_mutex_trylock', address), 22);
  guest.unmap(region);
  assert.equal(guest.call(resolve('_memset'), [address, 1, 2]).stop, 'memory-fault');
  const grow = guest.hostFunction('grow guest memory', ([value]) => {
    instance.exports.memory.grow(1);
    return value + 1;
  });
  assert.equal(guest.call(grow, [41]).value, 42);
  guest.close();
}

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
const oddScalarRegister = fixture({ arm: false });
oddScalarRegister.writeUInt32LE(0x11223344, 100);
oddScalarRegister.writeUInt32LE(0x55667788, 104);
oddScalarRegister.set(Buffer.from([
  0x41, 0xec, 0x13, 0x0b, // vmov d3, r0, r1
  0x13, 0xee, 0x90, 0x2a, // vmov r2, s7
  0x10, 0x46, // mov r0, r2
  0x07, 0xdf, // svc #7
]), 176);
assert.deepEqual(probeImage(instance.exports, parseExecutable(oddScalarRegister), 32), {
  pc: 0x10bc, r0: 0x55667788, stop: 'supervisor-call', supervisorCall: 7,
});
oddScalarRegister.set(Buffer.from([
  0x03, 0xee, 0x90, 0x0a, // vmov s7, r0
  0x51, 0xec, 0x13, 0x0b, // vmov r0, r1, d3
  0x08, 0x46, // mov r0, r1
  0x07, 0xdf, // svc #7
]), 176);
assert.deepEqual(probeImage(instance.exports, parseExecutable(oddScalarRegister), 32), {
  pc: 0x10bc, r0: 0x11223344, stop: 'supervisor-call', supervisorCall: 7,
});
const floatVectorCode = fixture({ arm: false });
floatVectorCode.writeUInt32LE(0x3fc00000, 100); // r0 = 1.5
floatVectorCode.writeUInt32LE(0x40000000, 104); // r1 = 2.0
floatVectorCode.writeUInt32LE(0xc0000000, 108); // r2 = -2.0
floatVectorCode.set(Buffer.from([
  0xa0, 0xee, 0x10, 0x0b, // vdup.32 q0, r0
  0x42, 0xec, 0x12, 0x1b, // vmov d2, r1, r2
  0xe0, 0xff, 0x62, 0x89, // vmul.f32 q12, q0, d2[1]
  0x51, 0xec, 0x39, 0x0b, // vmov r0, r1, d25
  0x07, 0xdf, // svc #7
]), 176);
assert.deepEqual(probeImage(instance.exports, parseExecutable(floatVectorCode), 32), {
  pc: 0x10c2, r0: 0xc0400000, stop: 'supervisor-call', supervisorCall: 7,
});
floatVectorCode.writeUInt32LE(0x80000001, 108); // negative subnormal
assert.deepEqual(probeImage(instance.exports, parseExecutable(floatVectorCode), 32), {
  pc: 0x10c2, r0: 0x80000000, stop: 'supervisor-call', supervisorCall: 7,
});
const floatCompare = fixture({ arm: false });
floatCompare.writeUInt32LE(0x3fc00000, 100);
floatCompare.writeUInt32LE(0x3fc00000, 104);
floatCompare.set(Buffer.from([
  0xa0, 0xee, 0x10, 0x0b, // vdup.32 q0, r0
  0xa2, 0xee, 0x10, 0x1b, // vdup.32 q1, r1
  0x40, 0xff, 0x42, 0x8e, // vcge.f32 q12, q0, q1
  0x51, 0xec, 0x39, 0x0b, // vmov r0, r1, d25
  0x07, 0xdf, // svc #7
]), 176);
const compareResult = (mask) => ({ pc: 0x10c2, r0: mask, stop: 'supervisor-call', supervisorCall: 7 });
assert.deepEqual(probeImage(instance.exports, parseExecutable(floatCompare), 32), compareResult(0xffffffff));
floatCompare[184] = 0x60; // vcgt.f32
assert.deepEqual(probeImage(instance.exports, parseExecutable(floatCompare), 32), compareResult(0));
floatCompare[184] = 0x40; // vcge.f32 with a NaN operand
floatCompare.writeUInt32LE(0x7fc00000, 104);
assert.deepEqual(probeImage(instance.exports, parseExecutable(floatCompare), 32), compareResult(0));
const vectorImmediate = fixture({ arm: false });
vectorImmediate.set(Buffer.from([
  0x80, 0xff, 0x30, 0x24, // vmvn.i32 d2, #0x800000
  0x51, 0xec, 0x12, 0x0b, // vmov r0, r1, d2
  0x07, 0xdf, // svc #7
]), 176);
assert.deepEqual(probeImage(instance.exports, parseExecutable(vectorImmediate), 32), {
  pc: 0x10ba, r0: 0xff7fffff, stop: 'supervisor-call', supervisorCall: 7,
});
vectorImmediate.set(Buffer.from([
  0x80, 0xef, 0x15, 0x00, // vmov.i32 d0, #5
  0x80, 0xef, 0x12, 0x03, // vorr.i32 d0, #0x200
  0x51, 0xec, 0x10, 0x0b, // vmov r0, r1, d0
  0x07, 0xdf, // svc #7
]), 176);
assert.deepEqual(probeImage(instance.exports, parseExecutable(vectorImmediate), 32), {
  pc: 0x10be, r0: 0x205, stop: 'supervisor-call', supervisorCall: 7,
});
vectorImmediate.set(vectorImmediate.subarray(184, 190).slice(), 188);
vectorImmediate.set(Buffer.from([0x80, 0xef, 0x32, 0x03]), 184); // vbic.i32 d0, #0x200
assert.deepEqual(probeImage(instance.exports, parseExecutable(vectorImmediate), 32), {
  pc: 0x10c2, r0: 5, stop: 'supervisor-call', supervisorCall: 7,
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
const permutedLanes = fixture({ arm: false });
[1, 2, 3, 4].forEach((value, register) => permutedLanes.writeUInt32LE(value, 100 + register * 4));
permutedLanes.set(Buffer.from([
  0x41, 0xec, 0x10, 0x0b, // vmov d0, r0, r1
  0x41, 0xec, 0x11, 0x0b, // vmov d1, r0, r1
  0x43, 0xec, 0x12, 0x2b, // vmov d2, r2, r3
  0x43, 0xec, 0x13, 0x2b, // vmov d3, r2, r3
  0xba, 0xff, 0xc2, 0x01, // vzip.32 q0, q1
  0x51, 0xec, 0x12, 0x0b, // vmov r0, r1, d2
  0x08, 0x46, // mov r0, r1
  0x07, 0xdf, // svc #7
]), 176);
assert.deepEqual(probeImage(instance.exports, parseExecutable(permutedLanes), 32), {
  pc: 0x10cc, r0: 3, stop: 'supervisor-call', supervisorCall: 7,
});
permutedLanes[194] = 0x42; // vuzp.32 q0, q1
assert.deepEqual(probeImage(instance.exports, parseExecutable(permutedLanes), 32), {
  pc: 0x10cc, r0: 2, stop: 'supervisor-call', supervisorCall: 7,
});
permutedLanes[194] = 0xc2;
permutedLanes[195] = 0x00; // vtrn.32 q0, q1
assert.deepEqual(probeImage(instance.exports, parseExecutable(permutedLanes), 32), {
  pc: 0x10cc, r0: 4, stop: 'supervisor-call', supervisorCall: 7,
});
const replicatedLoad = fixture({ arm: false });
replicatedLoad.writeUInt32LE(0x10c8, 100); // r0 points to the scalar
replicatedLoad.writeUInt32LE(0x12345678, 200);
replicatedLoad.set(Buffer.from([
  0xe0, 0xf9, 0xbd, 0x0c, // vld1.32 {d16[], d17[]}, [r0:32]!
  0x07, 0xdf, // svc #7
]), 176);
assert.deepEqual(probeImage(instance.exports, parseExecutable(replicatedLoad), 32), {
  pc: 0x10b6, r0: 0x10cc, stop: 'supervisor-call', supervisorCall: 7,
});
replicatedLoad.set(Buffer.from([
  0x51, 0xec, 0x31, 0x0b, // vmov r0, r1, d17
  0x08, 0x46, // mov r0, r1
  0x07, 0xdf, // svc #7
]), 180);
assert.deepEqual(probeImage(instance.exports, parseExecutable(replicatedLoad), 32), {
  pc: 0x10bc, r0: 0x12345678, stop: 'supervisor-call', supervisorCall: 7,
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
