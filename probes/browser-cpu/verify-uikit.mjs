import assert from 'node:assert/strict';
import { createGuest } from './guest.mjs';
import { bindIosNative } from './ios-native.mjs';
import { parseNib } from './nib.mjs';
import { createObjc } from './objc.mjs';
import { parseBundlePlist } from './plist.mjs';
import { createUIKit } from './uikit-boot.mjs';

function archiveFixture() {
  const header = Buffer.alloc(50);
  header.write('NIBArchive');
  header.writeUInt32LE(1, 10);
  header.writeUInt32LE(9, 14);
  [50, 53, 55, 58].forEach((offset, i) => {
    header.writeUInt32LE(1, 18 + i * 8);
    header.writeUInt32LE(offset, 22 + i * 8);
  });
  return Buffer.concat([header, Buffer.from([0x80, 0x80, 0x81, 0x81, 120, 0x80, 0, 42, 0x89, 0x80]),
    Buffer.from('NSObject\0')]);
}

function launchFixture(guest) {
  const cls = 0x2100;
  const data = 0x2200;
  const methods = 0x2300;
  const init = 0x2400;
  const launch = 0x2420;
  const objc = createObjc(guest, { classList: { address: 0x2000, count: 1 } });
  const words = [
    [0x2000, cls], [cls + 4, objc.hostClass('UIView')], [cls + 16, data],
    [data + 8, 8], [data + 16, objc.cString('FixtureView')], [data + 20, methods],
    [methods, 12], [methods + 4, 2],
    [methods + 8, objc.cString('initWithCoder:')], [methods + 16, init],
    [methods + 20, objc.cString('applicationDidFinishLaunching:')], [methods + 28, launch],
    [init, 0xe3a0102a], [init + 4, 0xe5801004], [init + 8, 0xe12fff1e],
    [launch, 0xe5900004], [launch + 4, 0xe12fff1e],
  ];
  words.forEach(([address, word]) => guest.writeWord(address, word));
  objc.loadClasses();

  const record = (className, fields) => ({ className, values: Object.entries(fields) });
  const ref = (index) => ({ index });
  const string = (value) => record('NSString', { 'NS.bytes': Buffer.from(value) });
  const archive = [
    record('NSObject', { UINibObjectsKey: ref(1), UINibConnectionsKey: ref(2) }),
    { className: 'NSArray', values: [['UINibEncoderEmptyKey', ref(3)], ['UINibEncoderEmptyKey', ref(4)]] },
    record('NSArray', { UINibEncoderEmptyKey: ref(5) }),
    record('UIProxyObject', { UIProxiedObjectIdentifier: ref(6) }),
    record('UIClassSwapper', { UIClassName: ref(7), UIOriginalClassName: ref(8) }),
    record('UIRuntimeOutletConnection', { UISource: ref(3), UIDestination: ref(4), UILabel: ref(9) }),
    string('IBFilesOwner'), string('FixtureView'), string('UIView'), string('delegate'),
  ];
  return createUIKit(guest, objc, { archive })();
}

export function verifyUIKit(wasm) {
  const archive = archiveFixture();
  assert.deepEqual(parseNib(archive), [{ className: 'NSObject', values: [['x', 42]] }]);
  assert.throws(() => parseNib(archive.subarray(0, -1)), /Truncated NIB/);
  const plist = Buffer.alloc(42);
  plist.write('bplist00');
  plist.set([0xd0, 8], 8);
  plist.set([1, 1], 16);
  plist.writeUInt32BE(1, 22);
  plist.writeUInt32BE(9, 38);
  assert.deepEqual(parseBundlePlist(plist), Object.create(null));
  assert.throws(() => parseBundlePlist(plist.subarray(0, -1)), /Invalid binary property list/);

  const guest = createGuest(wasm, [{ address: 0x2000, length: 0x1000, writable: true, contents: [] }]);
  try {
    const callbackBody = 0x2500;
    guest.writeWord(callbackBody, 0xe2800001); // add r0, r0, #1
    guest.writeWord(callbackBody + 4, 0xe12fff1e);
    const callback = guest.hostFunction('fixture-callback', ([arg], stack) =>
      guest.callFromHost(callbackBody, [arg], stack) + 1);
    assert.equal(guest.call(callback, [40]).value, 42);

    const native = bindIosNative(guest);
    guest.call(native('_srand'), [1]);
    assert.equal(guest.call(native('_rand')).value, 16807);
    assert.equal(guest.call(native('_rand')).value, 282475249);

    const result = launchFixture(guest);
    assert.equal(result.stop, 'return');
    assert.equal(result.phase, 'delegate');
    assert.equal(result.initialized, 2);
    assert.equal(result.value, 42);
  } finally {
    guest.close();
  }
}
