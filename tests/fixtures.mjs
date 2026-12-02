import { crc32, deflateRawSync } from 'node:zlib';

const enginePath = 'lib/armeabi/libgameDSO.so';
const iosRoot = 'Payload/Cartoon-Wars.app/';

// These bytes are generated for structural tests and contain no game code or assets.
function manifest(id, version) {
  const strings = ['manifest', 'package', id, 'versionName', version];
  const encoded = strings.map((text) => Buffer.from(String.fromCharCode(text.length) + text + '\0', 'utf16le'));
  const pool = Buffer.alloc(28 + 4 * strings.length + encoded.reduce((sum, b) => sum + b.length, 0));
  pool.writeUInt16LE(1, 0);
  pool.writeUInt16LE(28, 2);
  pool.writeUInt32LE(pool.length, 4);
  pool.writeUInt32LE(strings.length, 8);
  const data = 28 + 4 * strings.length;
  pool.writeUInt32LE(data, 20);
  let position = 0;
  for (const [i, bytes] of encoded.entries()) {
    pool.writeUInt32LE(position, 28 + i * 4);
    bytes.copy(pool, data + position);
    position += bytes.length;
  }
  const tag = Buffer.alloc(76);
  tag.writeUInt16LE(0x102, 0);
  tag.writeUInt16LE(16, 2);
  tag.writeUInt32LE(tag.length, 4);
  tag.writeUInt16LE(20, 24);
  tag.writeUInt16LE(20, 26);
  tag.writeUInt16LE(2, 28);
  tag.writeUInt32LE(1, 40);
  tag.writeUInt32LE(2, 44);
  tag.writeUInt32LE(3, 60);
  tag.writeUInt32LE(4, 64);
  const root = Buffer.alloc(8);
  root.writeUInt16LE(3, 0);
  root.writeUInt16LE(8, 2);
  root.writeUInt32LE(root.length + pool.length + tag.length, 4);
  return Buffer.concat([root, pool, tag]);
}

export function makeZip(files, { compress = true, descriptor = false } = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  let centralSize = 0;
  for (const [name, plain] of files) {
    const filename = Buffer.from(name);
    const data = compress ? deflateRawSync(plain) : plain;
    const local = Buffer.alloc(30);
    const crc = crc32(plain);
    const entry = Buffer.alloc(46);
    const tail = Buffer.alloc(descriptor ? 16 : 0);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(descriptor ? 0x808 : 0x800, 6);
    local.writeUInt16LE(compress ? 8 : 0, 8);
    local.writeUInt16LE(filename.length, 26);
    if (descriptor) {
      tail.writeUInt32LE(0x08074b50, 0);
      tail.writeUInt32LE(crc, 4);
      tail.writeUInt32LE(data.length, 8);
      tail.writeUInt32LE(plain.length, 12);
    } else {
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(plain.length, 22);
    }
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(descriptor ? 0x808 : 0x800, 8);
    entry.writeUInt16LE(compress ? 8 : 0, 10);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(plain.length, 24);
    entry.writeUInt16LE(filename.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, filename, data, tail);
    central.push(entry, filename);
    offset += local.length + filename.length + data.length + tail.length;
    centralSize += entry.length + filename.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

export function apkFixture({ id = 'com.gamevil.cartoonwars.one.global', cpu = 40, version = '1.1.7' } = {}) {
  const elf = Buffer.alloc(52);
  elf.writeUInt32BE(0x7f454c46);
  elf.writeUInt16BE(0x0101, 4);
  elf.writeUInt16LE(3, 16);
  elf.writeUInt16LE(cpu, 18);
  return makeZip([
    ['AndroidManifest.xml', manifest(id, version)],
    ['classes.dex', Buffer.from('synthetic fixture')],
    [enginePath, elf],
  ], { descriptor: true });
}

export function ipaFixture({ truncate = false, architecture = 12, app = 'Cartoon-Wars', encrypted = false, icon } = {}) {
  const exe = Buffer.alloc(4096);
  exe.writeUInt32LE(0xfeedface);
  exe.writeUInt32LE(architecture, 4);
  if (encrypted) {
    exe.writeUInt32LE(1, 16);
    exe.writeUInt32LE(20, 20);
    exe.writeUInt32LE(0x21, 28);
    exe.writeUInt32LE(20, 32);
    exe.writeUInt32LE(1, 44);
  }
  const root = `Payload/${app}.app/`;
  const zip = makeZip([
    [root + 'Info.plist', Buffer.from('synthetic fixture')],
    [root + app, exe],
    ...(icon ? [[root + 'Icon@2x.png', icon]] : []),
  ], { compress: false });
  if (!truncate) return zip;
  const secondHeader = zip.indexOf(Buffer.from('504b0304', 'hex'), 4);
  return zip.subarray(0, secondHeader + 140);
}

function stringPlist(properties) {
  const entries = Object.entries(properties);
  const strings = [...entries.map(([key]) => key), ...entries.map(([, value]) => value)];
  const indices = strings.map((_, index) => index + 1);
  const records = [Buffer.from([0xd0 + entries.length, ...indices])];
  for (const text of strings) {
    const header = text.length < 15 ? [0x50 + text.length] : [0x5f, 0x10, text.length];
    records.push(Buffer.concat([Buffer.from(header), Buffer.from(text, 'ascii')]));
  }
  const offsets = [];
  let at = 8;
  for (const record of records) {
    offsets.push(at);
    at += record.length;
  }
  const trailer = Buffer.alloc(32);
  trailer.set([1, 1], 6);
  trailer.writeUInt32BE(records.length, 12);
  trailer.writeUInt32BE(at, 28);
  return Buffer.concat([Buffer.from('bplist00'), ...records, Buffer.from(offsets), trailer]);
}

export function linkedIpaFixture({ playable = false, infinityBlade = false, padding = 0, bundleId } = {}) {
  const bytes = Buffer.alloc(320);
  const word = (offset, value) => bytes.writeUInt32LE(value, offset);
  word(0, 0xfeedface);
  word(4, 12);
  word(8, 9);
  word(12, 2);
  word(16, 3);
  word(20, infinityBlade ? 128 : 188);
  word(28, 1);
  word(32, 56);
  bytes.write('__TEXT', 36);
  word(52, 0x1000);
  word(56, 4096);
  word(64, bytes.length);
  word(68, 5);
  word(72, 5);
  if (infinityBlade) {
    word(84, 0x80000028); // LC_MAIN with a Thumb entry point
    word(88, 24);
    word(92, 257);
  } else {
    word(84, 5);
    word(88, 84);
    word(92, 1);
    word(96, 17);
    word(160, 0x1100);
  }
  const dyld = infinityBlade ? 108 : 168;
  word(dyld, 0x80000022);
  word(dyld + 4, 48);
  const binding = Buffer.concat([
    Buffer.from([0x40]), Buffer.from('_UIApplicationMain\0'),
    Buffer.from([0x70, 0x88, 0x02, 0x90, 0]),
  ]);
  word(dyld + 16, 272);
  word(dyld + 20, binding.length);
  binding.copy(bytes, 272);
  if (infinityBlade) {
    bytes.writeUInt16LE(0x4b01, 256); // ldr r3, [pc, #4]
    bytes.writeUInt16LE(0x4718, 258); // bx r3
    const root = 'Payload/SwordGame.app/';
    const plist = Buffer.from([
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      '<key>CFBundleIdentifier</key><string>' + (bundleId ?? 'com.chairentertainment.birthright') + '</string>',
      '<key>CFBundleExecutable</key><string>SwordGame</string>',
      '<key>CFBundleShortVersionString</key><string>1.4.3</string>',
      ...(playable ? ['<key>CFBundleVersion</key><string>7982.136</string>'] : []),
      '</dict></plist>',
    ].join('\n'));
    return makeZip([[root + 'Info.plist', plist], [root + 'SwordGame', bytes],
      ...(playable ? ['Start.png', 'CookedIPhone/SwordGame.xxx'].map((name) => [root + name, Buffer.of(1)]) : []),
      ...(padding ? [[root + 'content.bin', Buffer.alloc(padding)]] : [])], { compress: !padding });
  }
  word(256, 0xe59fc000); // ldr ip, [pc]
  word(260, 0xe12fff1c); // bx ip
  const files = [
    [iosRoot + 'Info.plist', stringPlist(playable ? {
      CFBundleIdentifier: 'Cartoon-Wars', CFBundleVersion: '1.1.4', NSMainNibFile: 'MainWindow',
    } : {})],
    [iosRoot + 'Cartoon-Wars', bytes],
  ];
  if (playable) files.push([iosRoot + 'MainWindow.nib', Buffer.from('intentionally invalid')]);
  return makeZip(files);
}
