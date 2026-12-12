use std::{cell::Cell, collections::BTreeMap, ops::Range};
use touchhle_arm_interpreter::{ConstVoidPtr, Cpu, CpuState, GuestMem, MutPtr};

mod pvrtc;

const CPSR_THUMB: u32 = 1 << 5;
const CODE: u32 = 0x1000;
struct ProbeMemory([u8; 32]);
impl ProbeMemory {
    fn range(address: u32, size: u32) -> Option<Range<usize>> {
        let start = address.checked_sub(CODE)? as usize;
        let end = start.checked_add(size as usize)?;
        Some(start..end)
    }
}
impl GuestMem for ProbeMemory {
    fn null_segment_size(&self) -> u32 { CODE }
    fn get_bytes_fallible(&self, p: ConstVoidPtr, len: u32) -> Option<&[u8]> {
        self.0.get(Self::range(p.to_bits(), len)?)
    }
    fn get_bytes_fallible_mut(&mut self, p: ConstVoidPtr, len: u32) -> Option<&mut [u8]> {
        self.0.get_mut(Self::range(p.to_bits(), len)?)
    }
    fn bytes_at_mut(&mut self, p: MutPtr<u8>, len: u32) -> &mut [u8] {
        let range = Self::range(p.to_bits(), len).expect("unmapped guest address");
        &mut self.0[range]
    }
}

fn run(code: &[u8], thumb: bool) -> i32 {
    let mut memory = ProbeMemory([0; 32]);
    memory.0[..code.len()].copy_from_slice(code);
    let mut cpu = Cpu::new(1);
    cpu.regs_mut()[15] = CODE;
    if thumb { cpu.set_cpsr(cpu.cpsr() | CPSR_THUMB); }
    let mut ticks = 20;
    match cpu.run_or_step(&mut memory, Some(&mut ticks)) {
        CpuState::Svc(7) => cpu.regs()[0] as i32,
        _ => -1,
    }
}

#[no_mangle]
pub extern "C" fn probe_arm() -> i32 {
    // mov r0, #19; add r0, r0, #23; svc #7
    run(&[19, 0, 160, 227, 23, 0, 128, 226, 7, 0, 0, 239], false)
}
#[no_mangle]
pub extern "C" fn probe_thumb() -> i32 {
    // movs r0, #19; adds r0, #23; svc #7
    run(&[19, 32, 23, 48, 7, 223], true)
}

const DEFAULT_GUEST_BYTES: usize = 24 * 1024 * 1024;
const MAX_GUEST_BYTES: usize = 192 * 1024 * 1024;
const MAX_GUEST_BUDGET: u64 = 65_536;
const HOST_BASE: u32 = 0x7000_0000;
const HOST_FUNCTIONS: u32 = 8192;

#[derive(Clone, Copy)]
enum NativeService {
    Copy,
    Fill,
    Zero,
    Upper,
    Lower,
    DivideSigned,
    DivideUnsigned,
    MutexLock,
    MutexUnlock,
    SinFloat,
    CosFloat,
    Atan2Float,
    RoundFloat,
    FloorFloat,
    StringLength,
    WideLength,
    CompareCaseInsensitive,
    WideSubstring,
    CompareStrings,
    CopyString,
    ScaleDouble,
    PowerFloat,
    AcosFloat,
    CopyBoundedString,
    CompareBytes,
}

struct Region {
    start: u32,
    bytes: Vec<u8>,
    writable: bool,
}

impl Region {
    #[inline]
    fn fixed<const N: usize>(&self, address: u32) -> Option<&[u8; N]> {
        let offset = address.wrapping_sub(self.start) as usize;
        self.bytes.get(offset..)?.get(..N)?.try_into().ok()
    }

    fn range(&self, address: u32, count: u32) -> Option<Range<usize>> {
        let start = address.checked_sub(self.start)? as usize;
        let end = start.checked_add(count as usize)?;
        (end <= self.bytes.len()).then_some(start..end)
    }
}

#[derive(Default)]
struct GuestProbe {
    regions: Vec<Region>,
    code_region: Cell<usize>,
    // Direct-mapped data translations avoid a binary search when a loop alternates
    // between its stack, heap and globals. The bounds are checked on every hit.
    data_regions: [Cell<usize>; 32],
    mapped_bytes: usize,
    memory_limit: usize,
    texture_pixels: Vec<u32>,
    registers: [u32; 16],
    supervisor_call: u32,
    cpu: Option<Box<Cpu>>,
    cpsr: u32,
    frames: Vec<GuestFrame>,
    thread: u32,
    threads: BTreeMap<u32, (GuestFrame, Vec<GuestFrame>)>,
    native_services: Vec<Option<NativeService>>,
    // Only uncontended, single-depth POSIX locks enter this table. Zero means unlocked.
    fast_mutexes: BTreeMap<u32, u32>,
}

struct GuestFrame {
    registers: [u32; 16],
    supervisor_call: u32,
    cpu: Option<Box<Cpu>>,
    cpsr: u32,
}

impl GuestProbe {
    fn limit(&self) -> usize {
        if self.memory_limit == 0 { DEFAULT_GUEST_BYTES } else { self.memory_limit }
    }
    fn take_frame(&mut self) -> GuestFrame {
        GuestFrame {
            registers: self.registers,
            supervisor_call: self.supervisor_call,
            cpsr: self.cpsr,
            cpu: self.cpu.take(),
        }
    }

    fn use_frame(&mut self, frame: GuestFrame) {
        self.registers = frame.registers;
        self.supervisor_call = frame.supervisor_call;
        self.cpsr = frame.cpsr;
        self.cpu = frame.cpu;
    }

    #[inline]
    fn mapped_range(&self, cache: &Cell<usize>, address: u32, count: u32) -> Option<(usize, Range<usize>)> {
        let index = cache.get();
        if let Some(range) = self.regions.get(index).and_then(|region| region.range(address, count)) {
            return Some((index, range));
        }
        let index = self.regions.partition_point(|region| region.start <= address).checked_sub(1)?;
        let range = self.regions[index].range(address, count)?;
        cache.set(index);
        Some((index, range))
    }

    #[inline]
    fn data_slot(&self, address: u32) -> &Cell<usize> {
        let page = address >> 12;
        &self.data_regions[((page ^ (page >> 8)) & 31) as usize]
    }

    #[inline]
    fn data_range(&self, address: u32, count: u32) -> Option<(usize, Range<usize>)> {
        self.mapped_range(self.data_slot(address), address, count)
    }

    #[inline]
    fn fixed_read<const N: usize>(&self, slot: &Cell<usize>, address: u32) -> Option<&[u8; N]> {
        if let Some(bytes) = self.regions.get(slot.get()).and_then(|r| r.fixed(address)) {
            return Some(bytes);
        }
        let index = self.regions.partition_point(|region| region.start <= address).checked_sub(1)?;
        let bytes = self.regions[index].fixed(address)?;
        slot.set(index);
        Some(bytes)
    }

    fn copy(&mut self, dest: u32, source: u32, count: u32) -> Option<()> {
        if count == 0 { return Some(()); }
        let (from, source_range) = self.data_range(source, count)?;
        let (to, dest_range) = self.data_range(dest, count)?;
        if !self.regions[to].writable { return None; }

        match to.cmp(&from) {
            std::cmp::Ordering::Equal => self.regions[to].bytes.copy_within(source_range, dest_range.start),
            std::cmp::Ordering::Less => {
                let (left, right) = self.regions.split_at_mut(from);
                left[to].bytes[dest_range].copy_from_slice(&right[0].bytes[source_range]);
            }
            std::cmp::Ordering::Greater => {
                let (left, right) = self.regions.split_at_mut(to);
                right[0].bytes[dest_range].copy_from_slice(&left[from].bytes[source_range]);
            }
        }
        Some(())
    }

    fn fill(&mut self, dest: u32, value: u8, count: u32) -> Option<()> {
        if count != 0 {
            self.get_bytes_fallible_mut(ConstVoidPtr::from_bits(dest), count)?.fill(value);
        }
        Some(())
    }

    // Only accelerate terminated strings in one mapping. The host handles split
    // mappings, invalid addresses and the original per-service capacity errors.
    fn string_bytes(&self, address: u32, limit: usize) -> Option<&[u8]> {
        let (index, range) = self.data_range(address, 1)?;
        let bytes = &self.regions[index].bytes[range.start..];
        let end = bytes.iter().take(limit).position(|&byte| byte == 0)?;
        Some(&bytes[..end])
    }

    fn wide_bytes(&self, address: u32) -> Option<&[u8]> {
        let (index, range) = self.data_range(address, 4)?;
        let bytes = &self.regions[index].bytes[range.start..];
        for (i, word) in bytes.chunks_exact(4).take(16384).enumerate() {
            let point = u32::from_le_bytes(word.try_into().ok()?);
            if point == 0 { return Some(&bytes[..i * 4]); }
            char::from_u32(point)?;
        }
        None
    }

    fn native_call(&mut self, number: u32, regs: &mut [u32; 16]) -> Option<u32> {
        let service = (*self.native_services.get(number as usize)?)?;
        if regs[15] != HOST_BASE + number * 8 + 4 {
            return None;
        }
        let [a, b, c, ..] = *regs;
        Some(match service {
            NativeService::Copy => { self.copy(a, b, c)?; a }
            NativeService::Fill => { self.fill(a, b as u8, c)?; a }
            NativeService::Zero => { self.fill(a, 0, b)?; 0 }
            NativeService::Upper if (97..=122).contains(&a) => a - 32,
            NativeService::Lower if (65..=90).contains(&a) => a + 32,
            NativeService::Upper | NativeService::Lower => a,
            NativeService::DivideSigned => (a as i32).checked_div(b as i32)? as u32,
            NativeService::DivideUnsigned => a.checked_div(b)?,
            NativeService::MutexLock | NativeService::MutexUnlock => {
                let owner = self.thread + 1;
                let lock = self.fast_mutexes.get_mut(&a)?;
                match service {
                    NativeService::MutexLock if *lock == 0 => *lock = owner,
                    NativeService::MutexUnlock if *lock == owner => *lock = 0,
                    _ => return None,
                }
                0
            }
            NativeService::SinFloat => (f64::from(f32::from_bits(a)).sin() as f32).to_bits(),
            NativeService::CosFloat => (f64::from(f32::from_bits(a)).cos() as f32).to_bits(),
            NativeService::Atan2Float => (f64::from(f32::from_bits(a)).atan2(f64::from(f32::from_bits(b))) as f32).to_bits(),
            NativeService::RoundFloat => f32::from_bits(a).round().to_bits(),
            NativeService::FloorFloat => f32::from_bits(a).floor().to_bits(),
            NativeService::ScaleDouble => {
                // ARM's soft-float ABI returns a double in r0:r1. A power of two
                // only changes the exponent when both values are normal.
                let exponent = ((b >> 20) & 0x7ff) as i32;
                let scaled = exponent.checked_add(c as i32)?;
                if !(1..2047).contains(&exponent) || !(1..2047).contains(&scaled) { return None; }
                regs[1] = (b & 0x800f_ffff) | ((scaled as u32) << 20);
                a
            }
            NativeService::PowerFloat => {
                let base = f64::from(f32::from_bits(a));
                let exponent = f64::from(f32::from_bits(b));
                if !base.is_finite() || !exponent.is_finite() || base < 0.0 { return None; }
                (base.powf(exponent) as f32).to_bits()
            }
            NativeService::AcosFloat => (f64::from(f32::from_bits(a)).acos() as f32).to_bits(),
            NativeService::StringLength => self.string_bytes(a, 65536)?.len() as u32,
            NativeService::WideLength => (self.wide_bytes(a)?.len() / 4) as u32,
            NativeService::CopyString => {
                let size = self.string_bytes(b, 16384)?.len() as u32 + 1;
                self.copy(a, b, size)?;
                a
            }
            NativeService::CopyBoundedString => {
                if c == 0 { return Some(a); }
                // Small fixed-width fields occur throughout the package index.
                // Leave overlap and split mappings to the byte-wise bridge.
                if c > 65536 || a.abs_diff(b) < c { return None; }
                let (index, range) = self.data_range(b, 1)?;
                let source = &self.regions[index].bytes[range.start..];
                let count = source.iter().take(c as usize).position(|&v| v == 0)
                    .map_or(c, |n| n as u32);
                if source.len() < count as usize { return None; }
                // Validate the entire output before writing even the first byte.
                let (dest, _) = self.data_range(a, c)?;
                if !self.regions[dest].writable { return None; }
                self.copy(a, b, count)?;
                self.fill(a.wrapping_add(count), 0, c - count)?;
                a
            }
            NativeService::CompareBytes => {
                if c == 0 { return Some(0); }
                if c > 65536 { return None; }
                let left = self.get_bytes_fallible(ConstVoidPtr::from_bits(a), c)?;
                let right = self.get_bytes_fallible(ConstVoidPtr::from_bits(b), c)?;
                for (&x, &y) in left.iter().zip(right) {
                    if x != y { return Some((x as u32).wrapping_sub(y as u32)); }
                }
                0
            }
            NativeService::CompareCaseInsensitive => {
                let left = self.string_bytes(a, 16384)?;
                let right = self.string_bytes(b, 16384)?;
                for i in 0..=left.len().min(right.len()) {
                    let x = left.get(i).copied().unwrap_or(0).to_ascii_lowercase();
                    let y = right.get(i).copied().unwrap_or(0).to_ascii_lowercase();
                    if x != y { return Some((x as u32).wrapping_sub(y as u32)); }
                }
                0
            }
            NativeService::CompareStrings => {
                let left = self.string_bytes(a, 65536)?;
                let right = self.string_bytes(b, 65536)?;
                for (&x, &y) in left.iter().zip(right) {
                    if x != y { return Some((x as u32).wrapping_sub(y as u32)); }
                }
                // Match the C++ bridge's length difference for a common prefix.
                (left.len() as u32).wrapping_sub(right.len() as u32)
            }
            NativeService::WideSubstring => {
                let text = self.wide_bytes(a)?;
                let key = self.wide_bytes(b)?;
                if key.is_empty() { return Some(a); }
                if key.len() > 256 { return None; }
                // Search only at guest wchar_t boundaries. The result is a byte address.
                (0..text.len()).step_by(4).find(|&i| text[i..].starts_with(key))
                    .map_or(0, |i| a + i as u32)
            }
        })
    }
}

impl GuestMem for GuestProbe {
    fn null_segment_size(&self) -> u32 {
        CODE
    }

    #[inline]
    fn get_code_fallible(&self, address: ConstVoidPtr, count: u32) -> Option<&[u8]> {
        let (index, range) = self.mapped_range(&self.code_region, address.to_bits(), count)?;
        self.regions[index].bytes.get(range)
    }

    #[inline]
    fn code_word(&self, address: u32) -> Option<&[u8; 4]> {
        self.fixed_read(&self.code_region, address)
    }

    #[inline]
    fn data_bytes<const N: usize>(&self, address: u32) -> Option<&[u8; N]> {
        self.fixed_read(self.data_slot(address), address)
    }

    #[inline]
    fn data_bytes_mut<const N: usize>(&mut self, address: u32) -> Option<&mut [u8; N]> {
        let (index, range) = self.data_range(address, N as u32)?;
        let region = &mut self.regions[index];
        if !region.writable { return None; }
        region.bytes.get_mut(range)?.try_into().ok()
    }

    #[inline]
    fn get_bytes_fallible(&self, address: ConstVoidPtr, count: u32) -> Option<&[u8]> {
        let (index, range) = self.data_range(address.to_bits(), count)?;
        self.regions[index].bytes.get(range)
    }

    #[inline]
    fn get_bytes_fallible_mut(&mut self, address: ConstVoidPtr, count: u32) -> Option<&mut [u8]> {
        let (index, range) = self.data_range(address.to_bits(), count)?;
        let region = &mut self.regions[index];
        if !region.writable { return None; }
        region.bytes.get_mut(range)
    }

    fn bytes_at_mut(&mut self, address: MutPtr<u8>, count: u32) -> &mut [u8] {
        self.get_bytes_fallible_mut(address.cast_void().cast_const(), count)
            .expect("guest write must be in a mapped writable region")
    }
}

thread_local! {
    static GUEST: std::cell::RefCell<GuestProbe> = Default::default();
}

#[no_mangle]
pub extern "C" fn reset_guest() {
    GUEST.with_borrow_mut(|guest| *guest = GuestProbe::default());
}

#[no_mangle]
pub extern "C" fn guest_memory_limit() -> usize {
    GUEST.with_borrow(GuestProbe::limit)
}

#[no_mangle]
pub extern "C" fn set_guest_memory_limit(length: usize) -> bool {
    GUEST.with_borrow_mut(|guest| {
        if length < guest.mapped_bytes || !(DEFAULT_GUEST_BYTES..=MAX_GUEST_BYTES).contains(&length) {
            return false;
        }
        guest.memory_limit = length;
        true
    })
}

#[no_mangle]
pub extern "C" fn reserve_guest_region(start: u32, length: u32, writable: bool) -> *mut u8 {
    GUEST.with_borrow_mut(|guest| {
        let end = u64::from(start) + u64::from(length);
        let length = length as usize;
        let regions = if guest.limit() > DEFAULT_GUEST_BYTES { guest.limit() / 4096 } else { 32 };
        if start < CODE || length == 0 || end > 1 << 32
            || guest.regions.len() >= regions
            || length > guest.limit() - guest.mapped_bytes
        {
            return std::ptr::null_mut();
        }
        let index = guest.regions.partition_point(|region| region.start < start);
        if index.checked_sub(1).and_then(|previous| guest.regions.get(previous)).is_some_and(|region| {
            u64::from(region.start) + region.bytes.len() as u64 > u64::from(start)
        }) || guest.regions.get(index).is_some_and(|region| u64::from(region.start) < end)
        {
            return std::ptr::null_mut();
        }

        let mut bytes = vec![0; length];
        let pointer = bytes.as_mut_ptr();
        guest.regions.insert(index, Region { start, bytes, writable });
        guest.mapped_bytes += length;
        pointer
    })
}

#[no_mangle]
pub extern "C" fn release_guest_region(start: u32, length: u32) -> bool {
    GUEST.with_borrow_mut(|guest| {
        let Ok(index) = guest.regions.binary_search_by_key(&start, |region| region.start) else {
            return false;
        };
        if guest.regions[index].bytes.len() != length as usize { return false; }
        guest.regions.remove(index);
        guest.mapped_bytes -= length as usize;
        true
    })
}

#[no_mangle]
pub extern "C" fn decode_guest_pvrtc(address: u32, length: u32, width: usize, height: usize, two_bpp: bool, rgb: bool) -> *const u32 {
    GUEST.with_borrow_mut(|guest| {
        let padded_width = width.max(if two_bpp { 16 } else { 8 });
        let padded_height = height.max(8);
        let expected = padded_width.saturating_mul(padded_height) / if two_bpp { 4 } else { 2 };
        if !width.is_power_of_two() || !height.is_power_of_two() || width > 2048 || height > 2048 || length as usize != expected {
            return std::ptr::null();
        }
        let Some(data) = guest.get_bytes_fallible(ConstVoidPtr::from_bits(address), length) else {
            return std::ptr::null();
        };
        let mut pixels = vec![0; padded_width * padded_height];
        if two_bpp {
            pvrtc::decode::<8>(data, padded_width, padded_height, rgb, &mut pixels);
        } else {
            pvrtc::decode::<4>(data, padded_width, padded_height, rgb, &mut pixels);
        }
        if width != padded_width {
            for y in 1..height {
                let offset = y * padded_width;
                pixels.copy_within(offset..offset + width, y * width);
            }
        }
        guest.texture_pixels = pixels;
        guest.texture_pixels.as_ptr()
    })
}

#[no_mangle]
pub extern "C" fn release_guest_texture() {
    GUEST.with_borrow_mut(|guest| guest.texture_pixels = Vec::new());
}

#[no_mangle]
pub extern "C" fn switch_guest_thread(thread: u32) {
    GUEST.with_borrow_mut(|guest| {
        if guest.thread == thread { return; }
        let frame = guest.take_frame();
        let frames = std::mem::take(&mut guest.frames);
        guest.threads.insert(guest.thread, (frame, frames));
        guest.thread = thread;
        if let Some((frame, frames)) = guest.threads.remove(&thread) {
            guest.use_frame(frame);
            guest.frames = frames;
        } else {
            guest.registers = [0; 16];
            guest.cpsr = 0;
            guest.supervisor_call = 0;
        }
    });
}

#[no_mangle]
pub extern "C" fn forget_guest_thread(thread: u32) {
    GUEST.with_borrow_mut(|guest| { guest.threads.remove(&thread); });
}

#[no_mangle]
pub extern "C" fn set_guest_register(index: usize, value: u32) {
    GUEST.with_borrow_mut(|guest| guest.registers[index] = value);
}

#[no_mangle]
pub extern "C" fn get_guest_register(index: usize) -> u32 {
    GUEST.with_borrow(|guest| guest.registers[index])
}

#[no_mangle]
pub extern "C" fn guest_register_file() -> *mut u32 {
    // Host calls run between CPU slices. Thread switches copy the active registers into this array.
    GUEST.with_borrow_mut(|guest| guest.registers.as_mut_ptr())
}

#[no_mangle]
pub extern "C" fn get_supervisor_call() -> u32 {
    GUEST.with_borrow(|guest| guest.supervisor_call)
}

#[no_mangle]
pub extern "C" fn get_guest_cpsr() -> u32 {
    GUEST.with_borrow(|guest| guest.cpsr)
}

#[no_mangle]
pub extern "C" fn get_guest_fault_pc() -> u32 {
    GUEST.with_borrow(|guest| guest.cpu.as_ref().map_or(0, |cpu| cpu.fault_instruction().0))
}

#[no_mangle]
pub extern "C" fn get_guest_fault_thumb() -> bool {
    GUEST.with_borrow(|guest| guest.cpu.as_ref().is_some_and(|cpu| cpu.fault_instruction().1))
}

#[no_mangle]
pub extern "C" fn register_native_service(thunk: u32, service: u32) {
    let Some(offset) = thunk.checked_sub(HOST_BASE) else { return; };
    let number = (offset / 8) as usize;
    if offset % 8 != 0 || number == 0 || number >= HOST_FUNCTIONS as usize { return; }
    let service = match service {
        0 => NativeService::Copy,
        1 => NativeService::Fill,
        2 => NativeService::Zero,
        3 => NativeService::Upper,
        4 => NativeService::Lower,
        5 => NativeService::DivideSigned,
        6 => NativeService::DivideUnsigned,
        7 => NativeService::MutexLock,
        8 => NativeService::MutexUnlock,
        9 => NativeService::SinFloat,
        10 => NativeService::CosFloat,
        11 => NativeService::Atan2Float,
        12 => NativeService::RoundFloat,
        13 => NativeService::FloorFloat,
        14 => NativeService::StringLength,
        15 => NativeService::WideLength,
        16 => NativeService::CompareCaseInsensitive,
        17 => NativeService::WideSubstring,
        18 => NativeService::CompareStrings,
        19 => NativeService::CopyString,
        20 => NativeService::ScaleDouble,
        21 => NativeService::PowerFloat,
        22 => NativeService::AcosFloat,
        23 => NativeService::CopyBoundedString,
        24 => NativeService::CompareBytes,
        _ => return,
    };
    GUEST.with_borrow_mut(|guest| {
        if guest.native_services.len() <= number {
            guest.native_services.resize(number + 1, None);
        }
        guest.native_services[number] = Some(service);
    });
}

#[no_mangle]
pub extern "C" fn register_unlocked_mutex(address: u32) {
    GUEST.with_borrow_mut(|guest| { guest.fast_mutexes.insert(address, 0); });
}

#[no_mangle]
pub extern "C" fn take_mutex_owner(address: u32) -> u32 {
    GUEST.with_borrow_mut(|guest| guest.fast_mutexes.remove(&address).unwrap_or(0))
}

#[no_mangle]
pub extern "C" fn push_guest_frame() -> bool {
    GUEST.with_borrow_mut(|guest| {
        if guest.frames.len() >= 16 {
            return false;
        }
        let frame = guest.take_frame();
        guest.frames.push(frame);
        true
    })
}

#[no_mangle]
pub extern "C" fn pop_guest_frame() {
    GUEST.with_borrow_mut(|guest| {
        let frame = guest.frames.pop().expect("guest call frame");
        guest.use_frame(frame);
    });
}

#[no_mangle]
pub extern "C" fn probe_guest(cpsr: u32, budget: u32) -> u32 {
    use touchhle_arm_interpreter::CpuError;

    GUEST.with_borrow_mut(|guest| {
        let mut cpu = guest.cpu.take().unwrap_or_else(|| Cpu::new(1));
        cpu.regs_mut().copy_from_slice(&guest.registers);
        cpu.set_cpsr(cpsr);
        let mut budget = u64::from(budget).min(MAX_GUEST_BUDGET);
        let result = loop {
            let result = cpu.run_or_step(guest, Some(&mut budget));
            let CpuState::Svc(number) = result else { break result; };
            // Only consume native calls at their registered ARM bridge trampolines.
            // A guest SVC elsewhere must still go through the regular checks.
            if cpu.cpsr() & CPSR_THUMB != 0 { break result; }
            let Some(value) = guest.native_call(number, cpu.regs_mut()) else { break result; };
            cpu.regs_mut()[0] = value;
            if budget == 0 { break CpuState::Normal; }
        };
        guest.registers.copy_from_slice(cpu.regs());
        guest.cpsr = cpu.cpsr();
        guest.cpu = Some(cpu);

        match result {
            CpuState::Normal => 0,
            CpuState::Svc(number) => {
                guest.supervisor_call = number;
                1
            }
            CpuState::Error(CpuError::MemoryError) => 2,
            CpuState::Error(CpuError::UndefinedInstruction) => 3,
            CpuState::Error(CpuError::Breakpoint) => 4,
        }
    })
}
