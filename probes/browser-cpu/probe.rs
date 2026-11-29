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
