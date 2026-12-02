use std::ops::Range;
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

const MAX_GUEST_BYTES: usize = 24 * 1024 * 1024;
const MAX_GUEST_REGIONS: usize = 32;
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
    registers: [u32; 16],
    supervisor_call: u32,
    cpu: Option<Box<Cpu>>,
    cpsr: u32,
    frames: Vec<GuestFrame>,
}

struct GuestFrame {
    registers: [u32; 16],
    supervisor_call: u32,
    cpu: Option<Box<Cpu>>,
    cpsr: u32,
}

impl GuestMem for GuestProbe {
    fn null_segment_size(&self) -> u32 {
        CODE
    }

    fn get_bytes_fallible(&self, address: ConstVoidPtr, count: u32) -> Option<&[u8]> {
        self.regions.iter().find_map(|region| {
            let range = region.range(address.to_bits(), count)?;
            region.bytes.get(range)
        })
    }

    fn get_bytes_fallible_mut(&mut self, address: ConstVoidPtr, count: u32) -> Option<&mut [u8]> {
        self.regions.iter_mut().filter(|region| region.writable).find_map(|region| {
            let range = region.range(address.to_bits(), count)?;
            region.bytes.get_mut(range)
        })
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
pub extern "C" fn reserve_guest_region(start: u32, length: u32, writable: bool) -> *mut u8 {
    GUEST.with_borrow_mut(|guest| {
        let end = u64::from(start) + u64::from(length);
        let length = length as usize;
        if start < CODE || length == 0 || end > 1 << 32
            || guest.regions.len() == MAX_GUEST_REGIONS
            || length > MAX_GUEST_BYTES - guest.mapped_bytes
            || guest.regions.iter().any(|region| {
                let region_start = u64::from(region.start);
                let region_end = region_start + region.bytes.len() as u64;
                u64::from(start) < region_end && region_start < end
            })
        {
            return std::ptr::null_mut();
        }

        let mut bytes = vec![0; length];
        let pointer = bytes.as_mut_ptr();
        guest.regions.push(Region { start, bytes, writable });
        guest.mapped_bytes += length;
        pointer
    })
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
pub extern "C" fn push_guest_frame() -> bool {
    GUEST.with_borrow_mut(|guest| {
        if guest.frames.len() >= 16 {
            return false;
        }
        let frame = GuestFrame {
            registers: guest.registers,
            supervisor_call: guest.supervisor_call,
            cpsr: guest.cpsr,
            cpu: guest.cpu.take(),
        };
        guest.frames.push(frame);
        true
    })
}

#[no_mangle]
pub extern "C" fn pop_guest_frame() {
    GUEST.with_borrow_mut(|guest| {
        let frame = guest.frames.pop().expect("guest call frame");
        guest.registers = frame.registers;
        guest.supervisor_call = frame.supervisor_call;
        guest.cpsr = frame.cpsr;
        guest.cpu = frame.cpu;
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
        let result = cpu.run_or_step(guest, Some(&mut budget));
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
