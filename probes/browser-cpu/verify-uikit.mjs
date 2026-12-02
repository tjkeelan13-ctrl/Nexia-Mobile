import assert from 'node:assert/strict';
import { createGuest } from './guest.mjs';
import { bindIosAlerts } from './ios-alerts.mjs';
import { bindIosBlocks } from './ios-blocks.mjs';
import { bindIosFiles, iosResources } from './ios-files.mjs';
import { bindIosFoundation } from './ios-foundation.mjs';
import { bindIosGameKit } from './ios-gamekit.mjs';
import { bindIosNative } from './ios-native.mjs';
import { bindIosRunLoop } from './ios-run-loop.mjs';
import { bindIosStoreKit } from './ios-storekit.mjs';
import { bindIosText } from './ios-text.mjs';
import { bindIosTouches } from './ios-touches.mjs';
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

async function launchFixture(guest) {
  const cls = 0x2100;
  const meta = 0x2140;
  const data = 0x2200;
  const metaData = 0x2240;
  const methods = 0x2300;
  const ivars = 0x2350;
  const init = 0x2400;
  const launch = 0x2420;
  const objc = createObjc(guest, { classList: { address: 0x2000, count: 1 } });
  const words = [
    [0x2000, cls], [cls, meta], [cls + 4, objc.hostClass('UIView')], [cls + 16, data],
    [meta + 4, objc.hostClass('UIView')], [meta + 16, metaData],
    [metaData + 8, 8], [metaData + 16, objc.cString('FixtureView')],
    [data + 8, 8], [data + 16, objc.cString('FixtureView')], [data + 20, methods], [data + 28, ivars],
    [methods, 12], [methods + 4, 2],
    [methods + 8, objc.cString('initWithCoder:')], [methods + 16, init],
    [methods + 20, objc.cString('applicationDidFinishLaunching:')], [methods + 28, launch],
    [ivars, 20], [ivars + 4, 1], [ivars + 8, 0x2380], [ivars + 12, objc.cString('fixtureFlag')], [0x2380, 4],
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
  let allocations = 0;
  objc.on('FixtureView', '+alloc', (receiver) => {
    allocations++;
    return objc.newObject(receiver);
  });
  const result = await createUIKit(guest, objc, { archive }).launch();
  assert.equal(allocations, 1);
  return { objc, result };
}

async function verifyServices(guest, objc) {
  bindIosText(guest, objc);
  const resolveClass = objc.resolve('_NSClassFromString');
  const view = objc.classNames.get('FixtureView');
  assert.equal(guest.call(resolveClass, [objc.stringObject('FixtureView')]).value, view);
  assert.equal(guest.call(resolveClass, [objc.stringObject('UnknownFixtureClass')]).value, 0);
  assert.equal(guest.call(objc.resolve('_class_getSuperclass'), [view]).value, objc.hostClass('UIView'));
  assert.equal(guest.call(objc.resolve('_class_getInstanceSize'), [view]).value, 8);
  const instance = objc.newObject(view);
  assert.equal(guest.call(objc.resolve('_object_getClass'), [instance]).value, view);
  const ivar = guest.call(objc.resolve('_class_getInstanceVariable'), [view, objc.cString('fixtureFlag')]).value;
  assert.equal(guest.string(guest.call(objc.resolve('_ivar_getName'), [ivar]).value), 'fixtureFlag');
  assert.equal(guest.call(objc.resolve('_ivar_getOffset'), [ivar]).value, 4);
  assert.equal(guest.call(objc.resolve('_class_getIvarLayout'), [view]).value, 0);
  const method = guest.call(objc.resolve('_class_getInstanceMethod'), [view, objc.cString('initWithCoder:')]).value;
  assert.equal(guest.readWord(method + 8), 0x2400);
  const stringClass = objc.hostClass('NSString');
  const string = objc.newObject(stringClass);
  const formatted = await objc.invoke(string, 'initWithFormat:', objc.stringObject('%c'), 65);
  assert.equal(objc.readString(formatted.value), 'A');
  const escaped = await objc.invoke(objc.stringObject('https://example.com/a b%20c'),
    'stringByAddingPercentEscapesUsingEncoding:', 4);
  assert.equal(objc.readString(escaped.value), 'https://example.com/a%20b%20c');
  const compare = (left, right, options) =>
    objc.invoke(objc.stringObject(left), 'compare:options:', objc.stringObject(right), options);
  assert.equal((await compare('Resume', 'resume', 1)).value, 0);
  assert.equal((await compare('a', 'b', 0)).value, 0xffffffff);
  assert.equal((await compare('é', 'e\u0301', 0)).value, 0);
  assert.equal((await compare('é', 'e\u0301', 2)).value, 1);
  assert.equal((await compare('level2', 'level10', 64)).value, 0xffffffff);
  const fixture = objc.newObject(objc.hostClass('NSObject'));
  objc.on('NSObject', '-fixtureValue', () => 10);
  assert.equal((await objc.invoke(fixture, 'fixtureValue')).value, 10);
  objc.on('NSObject', '-fixtureValue', () => 20);
  assert.equal((await objc.invoke(fixture, 'fixtureValue')).value, 20);
  let link;
  createUIKit(guest, objc, { archive: [] }, (href) => { link = href; return true; });
  const app = (await objc.invoke(objc.hostClass('UIApplication'), 'sharedApplication')).value;
  const urlClass = objc.hostClass('NSURL');
  const webUrl = (await objc.invoke(urlClass, 'URLWithString:', escaped.value)).value;
  assert.equal((await objc.invoke(app, 'openURL:', webUrl)).value, 1);
  assert.equal(link, 'https://example.com/a%20b%20c');
  const local = (await objc.invoke(urlClass, 'URLWithString:', objc.stringObject('file:///private'))).value;
  assert.equal((await objc.invoke(app, 'openURL:', local)).value, 0);

  const drainStore = bindIosStoreKit(objc);
  const queueClass = objc.hostClass('SKPaymentQueue');
  assert.equal((await objc.invoke(queueClass, 'canMakePayments')).value, 0);
  const queue = (await objc.invoke(queueClass, 'defaultQueue')).value;
  const storeDelegate = objc.newObject(objc.hostClass('NSObject'));
  const storeFailures = [];
  objc.on('NSObject', '-request:didFailWithError:', (_delegate, request, error) => {
    storeFailures.push([request, error]);
  });
  objc.on('NSObject', '-paymentQueue:restoreCompletedTransactionsFailedWithError:', (_delegate, queue, error) => {
    storeFailures.push([queue, error]);
  });
  const request = objc.newObject(objc.hostClass('SKProductsRequest'));
  await objc.invoke(request, 'setDelegate:', storeDelegate);
  await objc.invoke(request, 'start');
  assert.deepEqual(storeFailures, []);
  await drainStore();
  const [[failedRequest, storeError]] = storeFailures;
  assert.equal(failedRequest, request);
  assert.equal((await objc.invoke(storeError, 'code')).value, 4);
  await objc.invoke(queue, 'addTransactionObserver:', storeDelegate);
  await objc.invoke(queue, 'restoreCompletedTransactions');
  await drainStore();
  assert.deepEqual(storeFailures, [[request, storeError], [queue, storeError]]);

  const native = bindIosNative(guest, objc.allocate);
  const message = 0x25a0;
  const digest = 0x25b0;
  guest.bytes(message, 3).set([97, 98, 99]);
  assert.equal(guest.call(native('_CC_MD5'), [message, 3, digest]).value, digest);
  assert.equal(Buffer.from(guest.bytes(digest, 16)).toString('hex'), '900150983cd24fb0d6963f7d28e17f72');
  const key = 0x25a0;
  const encrypted = 0x25b0;
  const plain = 0x25c0;
  const written = 0x25d0;
  guest.bytes(key, 16).fill(0);
  guest.bytes(plain, 16).fill(0);
  const argumentStack = 0xfffffe00;
  const cryptoRegisters = [];
  cryptoRegisters[13] = argumentStack;
  const cbc = native('_CCCrypt');
  [16, 0, plain, 16, encrypted, 16, written].forEach((word, i) => guest.writeWord(argumentStack + 4 * i, word));
  assert.equal((await guest.callAsync(cbc, [0, 0, 0, key], 0x10, cryptoRegisters)).value, 0);
  assert.equal(guest.readWord(written), 16);
  assert.equal(Buffer.from(guest.bytes(encrypted, 16)).toString('hex'), '66e94bd4ef8a2c3b884cfa59ca342b2e');
  [16, 0, encrypted, 16, plain, 16, written].forEach((word, i) => guest.writeWord(argumentStack + 4 * i, word));
  assert.equal((await guest.callAsync(cbc, [1, 0, 0, key], 0x10, cryptoRegisters)).value, 0);
  assert.deepEqual(guest.bytes(plain, 16), new Uint8Array(16));
  const cxx = 0x2600;
  const left = objc.cString('ab');
  const right = objc.cString('cd');
  guest.call(native('__ZNSsC1EPKcRKSaIcE'), [cxx, left]);
  guest.call(native('__ZNSs6appendEPKcm'), [cxx, right, 2]);
  assert.equal(guest.string(guest.readWord(cxx)), 'abcd');
  guest.call(native('__ZNSsD1Ev'), [cxx]);

  const sentinel = 0x2610;
  const nodes = [0x2640, 0x2660, 0x2680];
  const insert = native('__ZSt29_Rb_tree_insert_and_rebalancebPSt18_Rb_tree_node_baseS0_RS_');
  guest.call(insert, [1, nodes[0], sentinel, sentinel]);
  guest.call(insert, [0, nodes[1], nodes[0], sentinel]);
  guest.call(insert, [0, nodes[2], nodes[1], sentinel]);
  assert.equal(guest.readWord(sentinel + 4), nodes[1]);
  assert.equal(guest.readWord(nodes[1]), 1);
  assert.equal(guest.call(native('__ZSt18_Rb_tree_decrementPSt18_Rb_tree_node_base'), [sentinel]).value, nodes[2]);
  assert.equal(guest.call(native('__ZSt18_Rb_tree_incrementPSt18_Rb_tree_node_base'), [nodes[2]]).value, sentinel);

  let saved;
  const resources = iosResources(undefined, null, { commit: async (value) => { saved = value; } },
    { CFBundleIdentifier: 'example.fixture' });
  const files = bindIosFiles(guest, objc, resources);
  const bundle = guest.call(objc.message, [objc.hostClass('NSBundle'), objc.cString('mainBundle')]).value;
  const bundleId = guest.call(objc.message, [bundle, objc.cString('objectForInfoDictionaryKey:'),
    objc.stringObject('CFBundleIdentifier')]);
  assert.equal(bundleId.stop, 'return');
  assert.equal(objc.readString(bundleId.value), 'example.fixture');
  const defaults = (await objc.invoke(objc.hostClass('NSUserDefaults'), 'standardUserDefaults')).value;
  const preference = objc.stringObject('fixture-setting');
  const languages = (await objc.invoke(defaults, 'objectForKey:', objc.stringObject('AppleLanguages'))).value;
  assert.ok((await objc.invoke(languages, 'count')).value > 0);
  await objc.invoke(defaults, 'setInteger:forKey:', 74, preference);
  assert.equal((await objc.invoke(defaults, 'integerForKey:', preference)).value, 74);
  assert.ok(iosResources(undefined, saved).documents.has('__nexia_user_defaults.json'));
  const path = objc.cString('/Documents/save.dat');
  const open = files('_fopen');
  const writable = (await guest.callAsync(open, [path, objc.cString('wb')])).value;
  guest.bytes(0x2700, 3).set([9, 3, 7]);
  assert.equal(guest.call(files('_fwrite'), [0x2700, 1, 3, writable]).value, 3);
  assert.equal((await guest.callAsync(files('_fclose'), [writable])).value, 0);
  assert.deepEqual([...iosResources(undefined, saved).documents.get('save.dat')], [9, 3, 7]);
  const readable = (await guest.callAsync(open, [path, objc.cString('rb')])).value;
  assert.equal(guest.call(files('_fread'), [0x2710, 1, 4, readable]).value, 3);
  assert.deepEqual([...guest.bytes(0x2710, 3)], [9, 3, 7]);
  await guest.callAsync(files('_fclose'), [readable]);

  const paths = guest.call(files('_NSSearchPathForDirectoriesInDomains'), [14, 1, 1]).value;
  const destination = guest.call(objc.message, [paths, objc.cString('objectAtIndex:'), 0]).value;
  assert.equal(objc.readString(destination), '/Library/Application Support');
  const folder = objc.readString(destination) + '/progress';
  assert.equal(guest.call(files('_mkdir'), [objc.cString(folder), 0o700]).value, 0);
  const folderUrl = guest.call(objc.message, [urlClass, objc.cString('fileURLWithPath:isDirectory:'),
    objc.stringObject(folder), 1]).value;
  assert.equal(objc.objects.get(folderUrl).path, folder);
  assert.equal(objc.objects.get(folderUrl).directory, true);
  const manager = guest.call(objc.message, [objc.hostClass('NSFileManager'), objc.cString('defaultManager')]).value;
  assert.equal(guest.call(objc.message, [manager, objc.cString('fileExistsAtPath:'), objc.stringObject(folder)]).value, 1);
  const marker = objc.stringObject(folder + '/marker');
  assert.equal((await objc.invoke(manager, 'createFileAtPath:contents:attributes:', marker, 0)).value, 1);
  assert.equal((await objc.invoke(manager, 'fileExistsAtPath:', marker)).value, 1);
  const support = objc.cString(folder + '/save.dat');
  const supportFile = (await guest.callAsync(open, [support, objc.cString('wb')])).value;
  assert.equal(guest.call(files('_fwrite'), [0x2700, 1, 3, supportFile]).value, 3);
  assert.equal((await guest.callAsync(files('_fclose'), [supportFile])).value, 0);
  const savedFiles = iosResources(undefined, saved).documents;
  assert.deepEqual([...savedFiles.get('__nexia_library/application-support/progress/save.dat')], [9, 3, 7]);
  assert.equal(savedFiles.get('__nexia_library/application-support/progress/marker').length, 0);
  assert.deepEqual([...savedFiles.get('save.dat')], [9, 3, 7]);
  const archiver = objc.hostClass('NSKeyedArchiver');
  const archive = 'archiveRootObject:toFile:';
  const analytics = objc.stringObject('/Library/Application Support/FlurryFiles/.flurryPropertiesData-fixture.archive');
  assert.equal((await objc.invoke(archiver, archive, 0, analytics)).value, 0);
  assert.equal((await objc.invoke(archiver, archive, 0, objc.stringObject(folder + '/game.archive'))).stop, 'missing-service');

  const loop = bindIosRunLoop(guest, objc);
  const foundation = bindIosFoundation(guest, objc, loop.current);
  const resolve = (name) => foundation.resolve('_' + name);
  const cfLoop = guest.call(resolve('CFRunLoopGetCurrent')).value;
  assert.equal(cfLoop, loop.current());
  const reachability = guest.call(resolve('SCNetworkReachabilityCreateWithName'), [0, objc.cString('example.invalid')]).value;
  let status;
  const callback = guest.hostFunction('fixture-reachability', ([handle, flags]) => { status = [handle, flags]; });
  assert.equal(guest.call(resolve('SCNetworkReachabilitySetCallback'), [reachability, callback, 0]).value, 1);
  assert.equal(guest.call(resolve('SCNetworkReachabilityScheduleWithRunLoop'),
    [reachability, cfLoop, objc.stringObject('NSDefaultRunLoopMode')]).value, 1);
  await foundation.drain();
  assert.deepEqual(status, [reachability, 0]);
  let ticks = 0;
  objc.on('NSObject', '-tick:', () => { ticks++; });
  const target = objc.newObject(objc.hostClass('NSObject'));
  const timerClass = objc.hostClass('NSTimer');
  const selector = objc.cString('scheduledTimerWithTimeInterval:target:selector:userInfo:repeats:');
  [target, objc.cString('tick:'), 0, 0].forEach((word, i) => guest.writeWord(0xffffff00 + i * 4, word));
  const registers = [];
  registers[13] = 0xffffff00;
  assert.equal(guest.call(objc.message, [timerClass, selector, 0, 0], 0x10, registers).stop, 'return');
  assert.deepEqual(await loop.run(), { stop: 'return', callbacks: 1 });
  assert.equal(ticks, 1);

  let dialog;
  let select;
  const alerts = bindIosAlerts(guest, objc, (message, dismiss) => {
    dialog = message;
    select = dismiss;
  });
  let selected;
  objc.on('NSObject', '-alertView:clickedButtonAtIndex:', (_receiver, handle, index) => {
    selected = [handle, index];
  });
  const alert = objc.newObject(objc.hostClass('UIAlertView'));
  const initAlert = objc.cString('initWithTitle:message:delegate:cancelButtonTitle:otherButtonTitles:');
  [target, objc.stringObject('Cancel'), objc.stringObject('Confirm'), 0].forEach((word, index) =>
    guest.writeWord(0xffffff00 + index * 4, word));
  assert.equal(guest.call(objc.message, [alert, initAlert, objc.stringObject('Save'), 0], 0x10, registers).value, alert);
  assert.equal((await objc.invoke(alert, 'show')).stop, 'return');
  assert.deepEqual(dialog, { title: 'Save', message: '', buttons: ['Cancel', 'Confirm'], cancel: 0 });
  select(1);
  await alerts.drain();
  assert.deepEqual(selected, [alert, 1]);

  const rendererView = objc.newObject(objc.hostClass('UIWindow'));
  const touchDispatcher = bindIosTouches(guest, objc);
  // The legacy game view overrides the UIKit getter without calling the setter.
  objc.on('UIWindow', '-isMultipleTouchEnabled', () => 1);
  const received = [];
  for (const selector of ['touchesBegan:withEvent:', 'touchesMoved:withEvent:', 'touchesEnded:withEvent:']) {
    objc.on('UIView', '-' + selector, (receiver, set, event) => {
      const touch = objc.objects.get(set).items[0];
      const state = objc.objects.get(touch);
      const all = objc.objects.get(objc.objects.get(event).touches).items;
      received.push({ receiver, x: state.x, y: state.y, contacts: all.map((contact) => objc.objects.get(contact).phase) });
    });
  }
  const root = objc.newObject(objc.hostClass('NSObject'), { children: [rendererView] });
  await touchDispatcher.deliver(root, { id: 1, phase: 'down', x: 21, y: 50 });
  await touchDispatcher.deliver(root, { id: 2, phase: 'down', x: 75, y: 50 });
  await touchDispatcher.deliver(root, { id: 1, phase: 'move', x: 26, y: 52 });
  await touchDispatcher.deliver(root, { id: 1, phase: 'up', x: 28, y: 53 });
  await touchDispatcher.deliver(root, { id: 2, phase: 'move', x: 80, y: 54 });
  await touchDispatcher.deliver(root, { id: 2, phase: 'up', x: 83, y: 56 });
  assert.deepEqual(received, [
    { receiver: rendererView, x: 21, y: 50, contacts: [0] },
    { receiver: rendererView, x: 75, y: 50, contacts: [2, 0] },
    { receiver: rendererView, x: 26, y: 52, contacts: [1, 2] },
    { receiver: rendererView, x: 28, y: 53, contacts: [3, 2] },
    { receiver: rendererView, x: 80, y: 54, contacts: [1] },
    { receiver: rendererView, x: 83, y: 56, contacts: [3] },
  ]);

  objc.drainAutoreleased();
  const dateClass = objc.hostClass('NSDate');
  const setClass = objc.hostClass('NSSet');
  const makeDate = objc.cString('date');
  const allObjects = objc.cString('allObjects');
  const baseline = objc.objects.size;
  const retained = guest.call(objc.message, [dateClass, makeDate]).value;
  objc.retain(retained);
  objc.drainAutoreleased();
  assert.equal(objc.objects.get(retained).references, 1);
  objc.release(retained);

  const initialHeap = objc.heapBytes;
  for (let index = 0; index < 70000; index++) {
    const date = guest.call(objc.message, [dateClass, makeDate]).value;
    const set = objc.newObject(setClass, { items: [date] });
    const array = guest.call(objc.message, [set, allObjects]).value;
    if (!array) assert.fail('The touch array could not be allocated');
    objc.release(set);
    objc.drainAutoreleased();
  }
  assert.equal(objc.objects.size, baseline);
  assert.ok(objc.heapBytes - initialHeap <= 64, 'Transient UIKit objects should reuse the same heap slots');
}

async function verifyGameKitAndDispatch(guest, objc) {
  const blocks = bindIosBlocks(guest, objc);
  const gameKit = bindIosGameKit(objc, blocks);
  const localPlayer = (await objc.invoke(objc.hostClass('GKLocalPlayer'), 'localPlayer')).value;
  assert.equal((await objc.invoke(localPlayer, 'isAuthenticated')).value, 0);
  const captured = objc.newObject(objc.hostClass('NSObject'));
  const block = objc.allocate(24);
  const descriptor = objc.allocate(16);
  const assign = blocks.resolve('__Block_object_assign');
  const dispose = blocks.resolve('__Block_object_dispose');
  const keepObject = guest.hostFunction('fixture-block-copy', ([dest, original], stack) =>
    guest.callFromHost(assign, [dest + 20, guest.readWord(original + 20), 3], stack));
  const dropObject = guest.hostFunction('fixture-block-dispose', ([address], stack) =>
    guest.callFromHost(dispose, [guest.readWord(address + 20), 3], stack));
  const invocations = [];
  const body = guest.hostFunction('fixture-block-body', ([address, error]) => {
    invocations.push({ address, captured: guest.readWord(address + 20), error });
  });
  [0, 24, keepObject, dropObject].forEach((word, index) => guest.writeWord(descriptor + index * 4, word));
  [blocks.resolve('__NSConcreteStackBlock'), 1 << 25, 0, body, descriptor, captured]
    .forEach((word, index) => guest.writeWord(block + index * 4, word));

  assert.equal((await objc.invoke(localPlayer, 'authenticateWithCompletionHandler:', block)).stop, 'return');
  const dispatch = blocks.resolve('_dispatch_async');
  assert.equal(guest.call(dispatch, [blocks.resolve('__dispatch_main_q'), block]).stop, 'return');
  assert.equal(objc.objects.get(captured).references, 3);
  assert.deepEqual(invocations, []);
  guest.bytes(block, 24).fill(0);
  await gameKit();
  await blocks.drain();
  assert.equal(invocations.length, 2);
  for (const invocation of invocations) {
    assert.notEqual(invocation.address, block);
    assert.equal(invocation.captured, captured);
  }
  const [{ error }] = invocations;
  assert.equal(objc.readString((await objc.invoke(error, 'domain')).value), 'GKErrorDomain');
  assert.equal((await objc.invoke(error, 'code')).value, 6);
  assert.equal(invocations[1].error, 0);
  assert.equal(objc.objects.get(captured).references, 1);

  const score = (await objc.invoke(objc.hostClass('GKScore'), 'alloc')).value;
  await objc.invoke(score, 'initWithCategory:', objc.stringObject('fixture-board'));
  await objc.invoke(score, 'setValue:', 0xfffffffe, 0xffffffff);
  assert.equal(objc.objects.get(score).category, 'fixture-board');
  assert.equal(objc.objects.get(score).score, -2n);
  assert.equal((await objc.invoke(score, 'reportScoreWithCompletionHandler:', 0)).stop, 'return');
}

export async function verifyUIKit(wasm) {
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
    const asyncCallback = guest.hostFunction('fixture-async-callback', async ([arg]) => arg + 1);
    assert.equal((await guest.callAsync(asyncCallback, [41])).value, 42);
    guest.bytes(0x2520, 2).set([0, 0xde]);
    assert.deepEqual(guest.call(0x2521), {
      stop: 'undefined-instruction', pc: 0x2520, mode: 'thumb', instruction: 0xde00, instructionWidth: 16,
      link: 0x70000000,
    });

    const native = bindIosNative(guest);
    const pattern = Uint8Array.from({ length: 16 }, (_, index) => index + 31);
    guest.bytes(0x2528, 16).set(pattern);
    assert.equal(guest.call(native('_memset_pattern16'), [0x2540, 0x2528, 35]).stop, 'return');
    assert.deepEqual([...guest.bytes(0x2540, 35)], [...pattern, ...pattern, ...pattern.slice(0, 3)]);
    assert.equal(guest.call(native('_atanf'), [0x3f800000]).value, 0x3f490fdb);
    guest.call(native('_srand'), [1]);
    assert.equal(guest.call(native('_rand')).value, 16807);
    assert.equal(guest.call(native('_rand')).value, 282475249);

    const { objc, result } = await launchFixture(guest);
    assert.equal(result.stop, 'return');
    assert.equal(result.phase, 'delegate');
    assert.equal(result.initialized, 2);
    assert.equal(result.value, 42);

    await verifyServices(guest, objc);
    await verifyGameKitAndDispatch(guest, objc);
  } finally {
    guest.close();
  }
}
