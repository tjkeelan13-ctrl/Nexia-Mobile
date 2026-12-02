import { createGuest } from './guest.mjs';

const decoder = new TextDecoder('utf-8', { fatal: true });
const WORD = 4;
const MAX_RELOCATIONS = 65536;

function stream(bytes) {
  let at = 0;
  function read() {
    if (at >= bytes.length) throw new Error('Truncated dyld fixup stream');
    return bytes[at++];
  }
  return {
    get finished() { return at === bytes.length; },
    byte: read,
    leb(signed = false, addressDelta = false) {
      let value = 0n;
      for (let shift = 0n; shift < 70n; shift += 7n) {
        const byte = read();
        value |= BigInt(byte & 0x7f) << shift;
        if (byte < 0x80) {
          if (signed && (byte & 0x40)) value -= 1n << (shift + 7n);
          if (addressDelta && value >= 0x8000000000000000n && value <= 0xffffffffffffffffn) {
            value = BigInt.asIntN(64, value);
          }
          if (value < -0x80000000n || value > 0xffffffffn) throw new Error('Oversized dyld fixup operand');
          return Number(value);
        }
      }
      throw new Error('Oversized dyld fixup operand');
    },
    name() {
      const start = at;
      while (read() !== 0) {
        if (at - start > 4096) throw new Error('Oversized dyld symbol');
      }
      return decoder.decode(bytes.subarray(start, at - 1));
    },
  };
}

export function visitFixups(bytes, regions, mode, visit) {
  if (!bytes?.length) return 0;
  const reader = stream(bytes);
  const rebase = mode === 'rebase';
  let index;
  let offset = 0;
  let type = 1;
  let name;
  let flags = 0;
  let ordinal = 0;
  let addend = 0;
  let count = 0;
  function setSegment(segment) {
    index = segment;
    offset = reader.leb();
  }
  function apply(repeat, skip = 0) {
    if (repeat > MAX_RELOCATIONS - count || type !== 1) throw new Error('Unsupported dyld fixup range or type');
    const segment = regions[index];
    for (let i = 0; i < repeat; i++) {
      if (!segment?.mapped || offset < 0 || offset + WORD > segment.length || (!rebase && !name)) {
        throw new Error('Invalid dyld fixup target');
      }
      visit({ address: segment.address + offset, name, flags, ordinal, addend });
      offset += WORD + skip;
    }
    count += repeat;
  }
  while (!reader.finished) {
    const byte = reader.byte();
    const op = byte & 0xf0;
    const value = byte & 15;
    if (op === 0) {
      if (mode !== 'lazy') return count;
      index = undefined;
      offset = 0;
      type = 1;
      name = undefined;
      flags = ordinal = addend = 0;
      continue;
    }
    if (rebase) {
      switch (op) {
        case 0x10: type = value; break;
        case 0x20: setSegment(value); break;
        case 0x30: offset += reader.leb(); break;
        case 0x40: offset += value * WORD; break;
        case 0x50: apply(value); break;
        case 0x60: apply(reader.leb()); break;
        case 0x70: apply(1, reader.leb()); break;
        case 0x80: apply(reader.leb(), reader.leb()); break;
        default: throw new Error('Unsupported dyld rebase opcode');
      }
    } else {
      switch (op) {
        case 0x10: ordinal = value; break;
        case 0x20: ordinal = reader.leb(); break;
        case 0x30: ordinal = value === 0 ? 0 : value - 16; break;
        case 0x40: flags = value; name = reader.name(); break;
        case 0x50: type = value; break;
        case 0x60: addend = reader.leb(true); break;
        case 0x70: setSegment(value); break;
        case 0x80: offset += reader.leb(false, true); break;
        case 0x90: apply(1); break;
        case 0xa0: apply(1, reader.leb()); break;
        case 0xb0: apply(1, value * WORD); break;
        case 0xc0: apply(reader.leb(), reader.leb()); break;
        default: throw new Error('Unsupported dyld binding opcode');
      }
    }
  }
  // Legacy dyld can also stop at the declared end of a complete opcode stream.
  // Operand reads still reject any value or symbol that runs past that boundary.
  return count;
}

export async function runLinkedIos(wasm, image, bindServices = () => () => undefined, signal) {
  if (!image.dyld) throw new Error('Mach-O image has no compressed dyld fixups');
  const guest = createGuest(wasm, image.segments, signal);
  let binding;
  try {
    binding = bindServices(guest, image);
    const resolve = binding.resolve ?? binding;
    // The executable is mapped at its preferred address, so the validated rebase slide is zero.
    const relocations = visitFixups(image.dyld.rebase, image.regions, 'rebase', () => {});
    let bindings = 0;
    for (const mode of ['bind', 'weak', 'lazy']) {
      bindings += visitFixups(image.dyld[mode], image.regions, mode, (fixup) => {
        if (mode === 'weak') {
          // At the preferred address, a weak definition already pointing into
          // the only loaded image keeps its original code or data address.
          const local = guest.readWord(fixup.address);
          if (image.segments.some((segment) => local >= segment.address && local < segment.address + segment.length)) return;
        }
        const library = image.libraries[fixup.ordinal - 1];
        const address = resolve(fixup.name, library) ??
          ((fixup.flags & 1) ? 0 : guest.hostFunction(fixup.name));
        guest.writeWord(fixup.address, (address + fixup.addend) >>> 0);
      });
    }
    binding.prepare?.();
    const args = image.startsAtMain ? binding.mainArguments?.() ?? [] : [];
    const list = image.initializerList;
    const report = { relocations, bindings, dependencies: image.libraries.length,
      initializers: list?.count ?? 0, completed: 0 };
    for (let index = 0; index < report.initializers; index++) {
      const entry = guest.readWord(list.address + index * WORD);
      const pc = (entry & 0xfffffffe) >>> 0;
      const size = (entry & 1) ? 2 : 4;
      if (!image.segments.some((segment) => segment.executable && pc >= segment.address &&
          pc + size <= segment.address + segment.contents.length)) throw new Error('Invalid Mach-O initializer address');
      const result = await guest.callAsync(entry, args);
      if (result.stop !== 'return') return { ...report, boot: { ...result, phase: 'native-initializer' } };
      report.completed++;
    }
    const boot = await guest.callAsync(image.registers[15], args, image.cpsr | 0x10, image.registers);
    const launch = boot.service === '_UIApplicationMain' ? await binding.launch?.() : undefined;
    return { ...report, boot, ...(launch && { launch }) };
  } finally {
    try {
      await binding?.close?.();
    } finally {
      guest.close();
    }
  }
}
