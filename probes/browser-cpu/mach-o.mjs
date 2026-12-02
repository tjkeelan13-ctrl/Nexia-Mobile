const ARM = 12;
const MACH32 = 0xfeedface;
const FAT32 = 0xcafebabe;
const MAX_EXECUTABLE = 32 * 1024 * 1024;
const ARM_VARIANTS = [9, 11, 6, 0];
const utf8 = new TextDecoder('utf-8', { fatal: true });

function requireImage(condition, message) {
  if (!condition) throw new Error(message);
}

function armSlice(view) {
  if (view.getUint32(0, true) === MACH32) return view;
  requireImage(view.getUint32(0) === FAT32, 'Unsupported Mach-O envelope');
  const count = view.getUint32(4);
  const tableEnd = 8 + count * 20;
  requireImage(count > 0 && count <= 16 && tableEnd <= view.byteLength, 'Invalid Mach-O slice table');
  let selected;
  for (let i = 0; i < count; i++) {
    const record = 8 + i * 20;
    const offset = view.getUint32(record + 8);
    const size = view.getUint32(record + 12);
    requireImage(offset >= tableEnd && offset + size <= view.byteLength, 'Truncated Mach-O slice');
    if (view.getUint32(record) !== ARM) continue;
    const priority = ARM_VARIANTS.indexOf(view.getUint32(record + 4) & 0xffffff);
    if (priority >= 0 && (!selected || priority < selected.priority)) selected = { offset, size, priority };
  }
  requireImage(selected, 'No supported ARM32 Mach-O slice');
  return new DataView(view.buffer, view.byteOffset + selected.offset, selected.size);
}

export function parseExecutable(bytes) {
  requireImage(bytes.byteLength >= 28 && bytes.byteLength <= MAX_EXECUTABLE, 'Invalid executable length');
  const view = armSlice(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const word = (at) => view.getUint32(at, true);
  requireImage(view.byteLength >= 28 && word(0) === MACH32 && word(4) === ARM &&
    ARM_VARIANTS.includes(word(8) & 0xffffff) && word(12) === 2, 'Expected an ARM32 Mach-O executable');
  const count = word(16);
  const commandEnd = 28 + word(20);
  requireImage(count <= 256 && commandEnd <= view.byteLength, 'Invalid Mach-O load-command table');

  const segments = [];
  const regions = [];
  const libraries = [];
  let classList;
  let categoryList;
  let initializerList;
  let dyld;
  let mainOffset;
  let headerSegment;
  let registers;
  let cpsr;
  let offset = 28;
  for (let i = 0; i < count; i++) {
    requireImage(offset + 8 <= commandEnd, 'Truncated Mach-O load command');
    const cmd = word(offset);
    const size = word(offset + 4);
    requireImage(size >= 8 && size % 4 === 0 && offset + size <= commandEnd, 'Invalid Mach-O load command size');
    if (cmd === 1) {
      requireImage(size >= 56 && 56 + word(offset + 48) * 68 === size, 'Invalid Mach-O segment');
      const address = word(offset + 24);
      const length = word(offset + 28);
      const fileOffset = word(offset + 32);
      const fileLength = word(offset + 36);
      const permissions = word(offset + 44);
      const maxPermissions = word(offset + 40);
      requireImage(fileLength <= length && fileOffset + fileLength <= view.byteLength &&
        address + length <= 0x100000000 && (permissions & ~maxPermissions) === 0 &&
        permissions <= 7, 'Mach-O segment lies outside its bounds');
      regions.push({ address, length, mapped: Boolean(permissions && length) });
      if (permissions && length) {
        requireImage(address >= 0x1000, 'Mach-O segment overlaps the null page');
        const segment = {
          address, length, writable: Boolean(permissions & 2), executable: Boolean(permissions & 4),
          contents: new Uint8Array(view.buffer, view.byteOffset + fileOffset, fileLength),
        };
        segments.push(segment);
        if (fileOffset === 0 && segment.executable && fileLength >= commandEnd) headerSegment = segment;
        for (let section = offset + 56; section < offset + size; section += 68) {
          const name = new Uint8Array(view.buffer, view.byteOffset + section, 16);
          const sectionName = utf8.decode(name.subarray(0, name.indexOf(0) < 0 ? 16 : name.indexOf(0)));
          const constructors = (word(section + 56) & 255) === 9; // S_MOD_INIT_FUNC_POINTERS
          if (!constructors && !['__objc_classlist', '__objc_catlist'].includes(sectionName)) continue;
          const from = word(section + 32);
          const bytes = word(section + 36);
          const existing = constructors ? initializerList : sectionName === '__objc_catlist' ? categoryList : classList;
          requireImage(!existing && bytes % 4 === 0 && bytes <= (constructors ? 256 : 16384) && from >= address &&
            from + bytes <= address + fileLength, 'Invalid Mach-O runtime section');
          const list = { address: from, count: bytes / 4 };
          if (constructors) initializerList = list;
          else if (sectionName === '__objc_catlist') categoryList = list;
          else classList = list;
        }
      }
    } else if (cmd === 5) {
      requireImage(size === 84 && word(offset + 8) === 1 && word(offset + 12) === 17 && !registers,
        'Invalid ARM thread state');
      registers = Array.from({ length: 16 }, (_, r) => word(offset + 16 + 4 * r));
      cpsr = word(offset + 80);
    } else if (cmd === 0x80000028) {
      requireImage(size === 24 && mainOffset === undefined && word(offset + 12) === 0 &&
        word(offset + 16) === 0 && word(offset + 20) === 0, 'Unsupported Mach-O main entry');
      mainOffset = word(offset + 8);
    } else if (cmd === 0x21) {
      requireImage(size === 20 && word(offset + 16) === 0, 'The Mach-O executable is encrypted');
    } else if ([0xc, 0x80000018, 0x8000001f, 0x20].includes(cmd)) {
      requireImage(size >= 24, 'Truncated Mach-O library load command');
      const start = word(offset + 8);
      requireImage(start >= 24 && start < size, 'Invalid Mach-O library name');
      const name = new Uint8Array(view.buffer, view.byteOffset + offset + start, size - start);
      const end = name.indexOf(0);
      requireImage(end > 0, 'Unterminated Mach-O library name');
      libraries.push(utf8.decode(name.subarray(0, end)));
    } else if (cmd === 0x22 || cmd === 0x80000022) {
      requireImage(size === 48 && !dyld, 'Invalid Mach-O dyld command');
      dyld = {};
      for (const [i, key] of ['rebase', 'bind', 'weak', 'lazy'].entries()) {
        const from = word(offset + 8 + i * 8);
        const length = word(offset + 12 + i * 8);
        requireImage(from + length <= view.byteLength, 'Truncated Mach-O dyld data');
        dyld[key] = new Uint8Array(view.buffer, view.byteOffset + from, length);
      }
    }
    offset += size;
  }
  requireImage(offset === commandEnd, 'Invalid Mach-O load-command table length');
  const startsAtMain = mainOffset !== undefined;
  if (startsAtMain) {
    requireImage(!registers && headerSegment && mainOffset >= commandEnd &&
      mainOffset < headerSegment.contents.length, 'Invalid Mach-O main entry');
    registers = Array(16).fill(0);
    registers[15] = headerSegment.address + mainOffset;
    cpsr = 0;
  }
  requireImage(registers, 'Missing ARM entry');
  segments.sort((a, b) => a.address - b.address);
  requireImage(segments.every((segment, i) => i === 0 ||
    segments[i - 1].address + segments[i - 1].length <= segment.address), 'Overlapping Mach-O segments');
  const entry = (registers[15] & 0xfffffffe) >>> 0;
  requireImage(segments.some((s) => s.executable && entry >= s.address &&
    entry + ((cpsr & 32) || (registers[15] & 1) ? 2 : 4) <= s.address + s.contents.length),
  'ARM entry is outside its executable segment');
  if (registers[15] & 1) cpsr |= 32;
  registers[15] = entry;
  return { segments, registers, cpsr, startsAtMain, libraries, regions, dyld, classList, categoryList, initializerList };
}

const STOP = ['budget', 'supervisor-call', 'memory-fault', 'undefined-instruction', 'breakpoint'];
const STACK_START = 0xfff80000;
const STACK_SIZE = 512 * 1024;
const DEFAULT_STACK = 0xfffffff0;

export function probeImage(wasm, image, budget) {
  requireImage(Number.isInteger(budget) && budget > 0 && budget <= 65536, 'Invalid CPU instruction budget');
  wasm.reset_guest();
  try {
    for (const segment of image.segments) {
      const dest = wasm.reserve_guest_region(segment.address, segment.length, Number(segment.writable));
      requireImage(dest, 'Guest region exceeds the probe memory limit or overlaps a previous region');
      new Uint8Array(wasm.memory.buffer, dest, segment.contents.length).set(segment.contents);
    }
    requireImage(wasm.reserve_guest_region(STACK_START, STACK_SIZE, 1), 'Guest image overlaps the probe stack');
    image.registers.forEach((value, index) => {
      wasm.set_guest_register(index, index === 13 && value === 0 ? DEFAULT_STACK : value);
    });
    const stop = STOP[wasm.probe_guest(image.cpsr, budget)];
    requireImage(stop, 'Unknown guest halt status');
    return {
      stop, pc: wasm.get_guest_register(15) >>> 0, r0: wasm.get_guest_register(0) >>> 0,
      supervisorCall: stop === 'supervisor-call' ? wasm.get_supervisor_call() >>> 0 : null,
    };
  } finally {
    wasm.reset_guest();
  }
}
