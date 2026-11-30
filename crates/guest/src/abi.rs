//! The store boundary, in core wasm.
//!
//! The whole host interface is two functions. Everything the kernel cannot
//! answer from its own memory is a path under `/iso` read or written through
//! this pair, and adding a capability later is adding a mount, never adding
//! an import.
//!
//! The shapes here are Isotope's core-wasm binding (spec 11), the one wasm
//! binding featherweight's runtime speaks:
//!
//! ```wat
//! (import "structfs" "read"  (func (param $path i32) (param $path_len i32)
//!                                  (param $ret i32) (result i32)))
//! (import "structfs" "write" (func (param $path i32) (param $path_len i32)
//!                                  (param $data i32) (param $data_len i32)
//!                                  (param $ret i32) (result i32)))
//! ```
//!
//! A path crosses as its segments joined with `/`; the answer is a status
//! and an eight-byte ret record the host fills; and the host places the
//! bytes it hands back by calling the guest's own `block_alloc`.

use kernel::abi::{Store, StoreOutcome};

use crate::wire::{self, Ret};

// The two host imports. Undefined here; the host supplies them.
//
// Named into their module explicitly rather than left undefined for
// `--allow-undefined` to sweep up: a link that turns a *typo* into an import
// is a link that fails at instantiation instead of at build time, and the
// whole point of a typed boundary is that disagreements are link errors.
#[link(wasm_import_module = "structfs")]
unsafe extern "C" {
    #[link_name = "read"]
    fn host_read(path: u32, path_length: u32, ret: u32) -> i32;
    #[link_name = "write"]
    fn host_write(path: u32, path_length: u32, data: u32, data_length: u32, ret: u32) -> i32;
}

/// The real store: the two imports, called through the binding.
///
/// `Clone` because a fork clones it, and there is nothing here to copy: the
/// imports are module-level functions and a child calling them reaches the
/// same host the parent does, which is what a forked process expects of its
/// descriptors.
#[derive(Default, Clone)]
pub struct HostStore {
    failure: Option<Ret>,
}

impl Store for HostStore {
    fn read(&mut self, path: &[&[u8]], into: &mut Vec<u8>) -> StoreOutcome {
        let joined = lower_path(path);
        let mut ret = Ret::default();
        let status = unsafe {
            host_read(
                joined.as_ptr() as usize as u32,
                joined.len() as u32,
                &raw mut ret as usize as u32,
            )
        };
        match status {
            wire::STATUS_OK => {
                self.failure = None;
                into.extend_from_slice(unsafe { ret.as_bytes() });
                StoreOutcome::Present
            }
            wire::STATUS_ABSENT => {
                self.failure = None;
                StoreOutcome::Absent
            }
            // Every other status is an error, including one this guest was
            // built before the binding named: the message is the
            // explanation either way.
            _ => {
                self.failure = Some(ret);
                StoreOutcome::Failed
            }
        }
    }

    fn write(&mut self, path: &[&[u8]], data: &[u8]) -> StoreOutcome {
        let joined = lower_path(path);
        let mut ret = Ret::default();
        let status = unsafe {
            host_write(
                joined.as_ptr() as usize as u32,
                joined.len() as u32,
                data.as_ptr() as usize as u32,
                data.len() as u32,
                &raw mut ret as usize as u32,
            )
        };
        if status != wire::STATUS_OK {
            self.failure = Some(ret);
            return StoreOutcome::Failed;
        }
        self.failure = None;
        StoreOutcome::Present
    }

    fn last_error(&self, into: &mut Vec<u8>) {
        if let Some(message) = self.failure {
            // SAFETY: the host placed it in the transfer arena, which lives
            // until the end of this syscall.
            into.extend_from_slice(unsafe { message.as_bytes() });
        }
    }

    /// Drops whatever the host placed in guest memory for the previous
    /// syscall. Without this a container runs perfectly well until the arena
    /// fills, which for a Python process is about thirty-eight seconds in
    /// and looks like the host refusing a forty-four byte read.
    fn begin_syscall(&mut self) {
        arena::reset();
    }
}

fn lower_path(path: &[&[u8]]) -> Vec<u8> {
    let mut joined = Vec::new();
    wire::join(path, &mut joined);
    joined
}

/// The arena the host places returned bytes in.
///
/// A general allocator would be wrong here, and not only wastefully: the
/// binding passes ownership of each buffer to the guest, so a heap would
/// need a free for every read. Left undone, every `read` would leak its
/// payload permanently into a 32-bit address space — and a process start
/// alone is hundreds of reads.
///
/// So the region is a bump arena with a lifetime of exactly one syscall. The
/// kernel resets it on entry and every caller copies what it wanted out
/// before returning, which is what makes the reset safe: nothing the host
/// placed here outlives the call that provoked it.
mod arena {
    /// Sixteen megabytes: more than any single syscall transfers, and
    /// overrunning it is a loud failure, never a wrap.
    const CAPACITY: usize = 16 * 1024 * 1024;

    static mut BYTES: [u8; CAPACITY] = [0; CAPACITY];
    static mut USED: usize = 0;

    /// Drops everything the previous syscall was given.
    pub fn reset() {
        // SAFETY: one instance, one thread of execution, and the scheduler
        // cannot switch inside kernel code.
        unsafe { USED = 0 };
    }

    pub fn allocate(size: usize, align: usize) -> Option<u32> {
        unsafe {
            let base = (&raw mut BYTES) as *mut u8;
            let start = USED.next_multiple_of(align.max(1));
            let end = start.checked_add(size)?;
            if end > CAPACITY {
                return None;
            }
            USED = end;
            Some(base.add(start) as usize as u32)
        }
    }
}

/// Drops whatever the host placed in guest memory, between turns and on
/// entry to each call from the host: the kernel reads the host outside
/// syscalls too — the clock, at every crossing that moves the board on;
/// the store's requests, when it serves them — and a container whose
/// processes are all parked makes no syscalls to reset at, so without this
/// it fills the arena a clock reading at a time (about 340,000 idle turns:
/// half an hour of a bench left alone) and fails. Nothing placed outlives
/// the read that placed it, which is what makes any of these points safe.
pub(crate) fn between_turns() {
    arena::reset();
}

/// The allocator the host reaches back through when it returns bytes.
///
/// The binding's `block_alloc`: `len` bytes the host may write into during
/// the current call. A bump allocator suffices, the spec says, and this one
/// is exactly as long-lived as it has to be (see [`arena`]).
///
/// # Safety
/// Called by the host with the binding's contract.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn block_alloc(length: i32) -> i32 {
    // Eight-byte aligned: the binding says nothing about alignment, and
    // nothing that crosses needs more.
    match arena::allocate(length as u32 as usize, 8) {
        Some(pointer) => pointer as i32,
        None => panic!(
            "guest: the host returned more than the transfer arena holds \
             ({length} bytes)"
        ),
    }
}
