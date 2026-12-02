use std::{collections::{BTreeMap, BTreeSet}, ops::Range};
use touchhle_arm_interpreter::{ConstVoidPtr, Cpu, CpuState, GuestMem, MutPtr};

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

struct Region {
    start: u32,
    bytes: Vec<u8>,
    writable: bool,
}

impl Region {
    fn range(&self, address: u32, count: u32) -> Option<Range<usize>> {
        let start = address.checked_sub(self.start)? as usize;
        let end = start.checked_add(count as usize)?;
        (end <= self.bytes.len()).then_some(start..end)
    }
}

#[derive(Default)]
struct GuestProbe {
    regions: Vec<Region>,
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
    copy_services: BTreeSet<u32>,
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

    fn copy(&mut self, dest: u32, source: u32, count: u32) -> Option<()> {
        if count == 0 { return Some(()); }
        let index = |address| self.regions.partition_point(|region| region.start <= address).checked_sub(1);
        let from = index(source)?;
        let to = index(dest)?;
        let source_range = self.regions[from].range(source, count)?;
        let dest_range = self.regions[to].range(dest, count)?;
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
}

impl GuestMem for GuestProbe {
    fn null_segment_size(&self) -> u32 {
        CODE
    }

    fn get_bytes_fallible(&self, address: ConstVoidPtr, count: u32) -> Option<&[u8]> {
        let address = address.to_bits();
        let index = self.regions.partition_point(|region| region.start <= address);
        let region = self.regions.get(index.checked_sub(1)?)?;
        region.bytes.get(region.range(address, count)?)
    }

    fn get_bytes_fallible_mut(&mut self, address: ConstVoidPtr, count: u32) -> Option<&mut [u8]> {
        let address = address.to_bits();
        let index = self.regions.partition_point(|region| region.start <= address);
        let region = self.regions.get_mut(index.checked_sub(1)?)?;
        if !region.writable { return None; }
        let range = region.range(address, count)?;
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
        if texture2ddecoder::decode_pvrtc(data, padded_width, padded_height, &mut pixels, two_bpp).is_err() {
            return std::ptr::null();
        }
        for y in 0..height {
            for x in 0..width {
                let [b, g, r, a] = pixels[y * padded_width + x].to_le_bytes();
                pixels[y * width + x] = u32::from_le_bytes([r, g, b, if rgb { 255 } else { a }]);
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
pub extern "C" fn register_guest_copy(thunk: u32) {
    GUEST.with_borrow_mut(|guest| { guest.copy_services.insert(thunk); });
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
            // Only consume a copy call at the registered ARM bridge trampoline.
            // A guest SVC elsewhere must still go through the regular checks.
            let thunk = 0x7000_0000 + number * 8;
            let regs = cpu.regs();
            if cpu.cpsr() & CPSR_THUMB != 0 || regs[15] != thunk + 4 ||
                !guest.copy_services.contains(&thunk) || guest.copy(regs[0], regs[1], regs[2]).is_none()
            {
                break result;
            }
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
