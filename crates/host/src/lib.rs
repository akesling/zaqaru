//! The host: a wasmtime embedder that supplies the two store imports and
//! nothing else.
//!
//! "Nothing else" is the design, not a stage of it. Every syscall a container
//! makes is handled inside the module by the kernel; what varies is the backend
//! behind the object it touches, and the only backends that reach out here
//! are time, entropy, external I/O edges and instance creation. So this crate
//! stays small on purpose: two imports, a mount table, and a way to start the
//! guest.

pub mod net;
pub mod store;

use store::MountTable;
use wasmtime::error::Context;
use wasmtime::{Result, bail};

/// The module and field names the linked module imports the store under —
/// Isotope's core-wasm binding (spec 11), which featherweight's runtime
/// speaks too.
const HOST_MODULE: &str = "structfs";
const READ_IMPORT: &str = "read";
const WRITE_IMPORT: &str = "write";

/// The export the host reaches back through to place returned bytes in guest
/// memory: the binding's `block_alloc`.
const ALLOC_EXPORT: &str = "block_alloc";

/// The binding's statuses (spec 11, *Status codes*). The host's stores
/// answer errors as messages and nothing more, so every error crosses as
/// "other": the guest reads the message, and the errno it reports is the
/// syscall row's, as it always was.
const STATUS_OK: i32 = 0;
const STATUS_ABSENT: i32 = 1;
const STATUS_INVALID_PATH: i32 = -7;
const STATUS_OTHER: i32 = -9;
const STATUS_INVALID_ARGUMENT: i32 = -10;
/// Rust's shadow stack pointer, the module's one mutable global.
const STACK_POINTER_EXPORT: &str = "__stack_pointer";
const MEMORY_EXPORT: &str = "memory";

/// The one thing the host calls to run a container.
///
/// Everything the run consists of is inside the module: the program's bytes
/// come from the image the module carries, its segments are copied within
/// linear memory, and the only things that cross this boundary are what the
/// mount table exposes. The return value is the exit status, which also
/// arrives through the store at `/iso/shutdown/complete` — here so that a
/// host that mounts nothing can still tell how the run ended.
pub const RUN_EXPORT: &str = "zaqaru_run";
/// The same machine, run to an exact instruction and held there.
pub const STOP_EXPORT: &str = "zaqaru_stop_at";
/// The same machine, run until its board stands at an instant of the
/// board's own and held there.
pub const BOARD_STOP_EXPORT: &str = "zaqaru_stop_at_board";

/// What one call of the run export did. The guest packs the kind into the
/// low byte and, when finished, the exit status into the byte above.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Turn {
    /// The count asked for was reached; call again to go on.
    Running,
    /// Nothing was runnable and the container waited on the host once.
    Idle,
    /// The container has exited with this status.
    Finished(i32),
    /// The container stands on the instruction it was asked to stop at.
    Stopped,
}

impl Turn {
    fn decode(word: i32) -> Result<Self> {
        match word & 0xff {
            0 => Ok(Turn::Running),
            1 => Ok(Turn::Idle),
            2 => Ok(Turn::Finished((word >> 8) & 0xff)),
            3 => Ok(Turn::Stopped),
            other => bail!("the guest answered an unknown turn kind {other}"),
        }
    }
}

pub struct Container {
    store: wasmtime::Store<MountTable>,
    instance: wasmtime::Instance,
    /// The compiled module, kept so that a restore is a fresh instance of
    /// it rather than a second compile.
    module: wasmtime::Module,
}

/// The whole of a stopped container: its linear memory, its one mutable
/// global, and the host's side of the boundary.
///
/// Taken between turns, when nothing is on the guest's stack, so memory is
/// the machine. Restoring one gives a container that continues exactly as
/// the original would have — see [`Container::restore`] — which is what a
/// debugger seeks with and what an acceptance test checks byte for byte.
pub struct Snapshot {
    memory: Vec<u8>,
    stack_pointer: i32,
    mounts: MountTable,
}

impl Snapshot {
    /// The guest's linear memory as it was.
    pub fn memory(&self) -> &[u8] {
        &self.memory
    }
}

/// How to set the engine up.
#[derive(Clone, Copy, Default, Debug)]
pub struct Options {
    /// Have wasmtime write a perf map. JIT frames are anonymous machine
    /// code, so a host profiler shows the engine as a single unresolved
    /// address unless wasmtime writes the map that names them. Off by
    /// default: it writes a file per process into /tmp and exists only to
    /// be profiled.
    pub perfmap: bool,
}

impl Container {
    /// Instantiates a linked container module against a mount table.
    pub fn instantiate(module_bytes: &[u8], mounts: MountTable) -> Result<Self> {
        Self::instantiate_with(module_bytes, mounts, Options::default())
    }

    /// The same, with the engine set up as `options` says.
    pub fn instantiate_with(module_bytes: &[u8], mounts: MountTable, options: Options) -> Result<Self> {
        let mut configuration = wasmtime::Config::new();
        if options.perfmap {
            configuration.profiler(wasmtime::ProfilingStrategy::PerfMap);
        }
        let engine = wasmtime::Engine::new(&configuration)
            .context("configuring the wasm engine")?;
        let module = wasmtime::Module::new(&engine, module_bytes)
            .context("wasmtime rejected the container module")?;
        let mut store = wasmtime::Store::new(&engine, mounts);
        let mut linker = wasmtime::Linker::new(&engine);
        define_store_imports(&mut linker)?;
        if !store.data().resolves(&kernel_log_path()) {
            bail!(
                "nothing is mounted at /iso/log, so the kernel would have no \
                 way to report an unimplemented syscall — and the report is \
                 the whole of the loud-error policy"
            );
        }
        let instance = linker
            .instantiate(&mut store, &module)
            .context("instantiating the container module")?;
        Ok(Self { store, instance, module })
    }

    /// The container as it stands: to be called between turns.
    pub fn snapshot(&mut self) -> Result<Snapshot> {
        let memory = self.memory()?;
        let bytes = memory.data(&self.store).to_vec();
        let stack_pointer = self.stack_pointer()?;
        let mounts = self.store.data().snapshot().map_err(|why| wasmtime::Error::msg(why))?;
        Ok(Snapshot {
            memory: bytes,
            stack_pointer,
            mounts,
        })
    }

    /// A container standing where the snapshot was taken: a fresh instance
    /// of the same module, its memory grown to the snapshot's size and
    /// copied back, the host's mounts as they were.
    ///
    /// A fresh instance rather than this one because wasm memory only
    /// grows: an older snapshot written into a memory that has since grown
    /// would show the kernel a larger limit than the run had at that
    /// instant.
    pub fn restore(&self, snapshot: &Snapshot) -> Result<Container> {
        let engine = self.module.engine();
        let mounts = snapshot.mounts.snapshot().map_err(|why| wasmtime::Error::msg(why))?;
        let mut store = wasmtime::Store::new(engine, mounts);
        let mut linker = wasmtime::Linker::new(engine);
        define_store_imports(&mut linker)?;
        let instance = linker
            .instantiate(&mut store, &self.module)
            .context("instantiating the container module for a restore")?;
        let mut restored = Container {
            store,
            instance,
            module: self.module.clone(),
        };
        let memory = restored.memory()?;
        let have = memory.data_size(&restored.store);
        let want = snapshot.memory.len();
        if want < have {
            bail!("the snapshot's memory is smaller than a fresh instance's, which cannot be");
        }
        if want > have {
            let pages = ((want - have) as u64).div_ceil(65536);
            memory
                .grow(&mut restored.store, pages)
                .context("growing memory to the snapshot's size")?;
        }
        memory
            .write(&mut restored.store, 0, &snapshot.memory)
            .context("copying the snapshot's memory")?;
        let live = restored.stack_pointer()?;
        if live != snapshot.stack_pointer {
            bail!(
                "the shadow stack pointer is {live:#x} in a fresh instance and was \
                 {:#x} in the snapshot; the guest left state on its stack",
                snapshot.stack_pointer
            );
        }
        Ok(restored)
    }

    fn memory(&mut self) -> Result<wasmtime::Memory> {
        match self.instance.get_export(&mut self.store, MEMORY_EXPORT) {
            Some(wasmtime::Extern::Memory(memory)) => Ok(memory),
            _ => bail!("the container module does not export its linear memory as `{MEMORY_EXPORT}`"),
        }
    }

    /// The guest's shadow stack pointer, which is at its base whenever no
    /// export is executing; read to check that this is still so.
    fn stack_pointer(&mut self) -> Result<i32> {
        match self.instance.get_export(&mut self.store, STACK_POINTER_EXPORT) {
            Some(wasmtime::Extern::Global(global)) => match global.get(&mut self.store) {
                wasmtime::Val::I32(value) => Ok(value),
                other => bail!("the stack pointer global is not an i32: {other:?}"),
            },
            _ => bail!("the container module does not export `{STACK_POINTER_EXPORT}`"),
        }
    }

    /// Calls any export by name and type.
    pub fn call<Parameters, Results>(
        &mut self,
        name: &str,
        parameters: Parameters,
    ) -> Result<Results>
    where
        Parameters: wasmtime::WasmParams,
        Results: wasmtime::WasmResults,
    {
        let function = self
            .instance
            .get_typed_func::<Parameters, Results>(&mut self.store, name)
            .with_context(|| format!("the module has no usable export `{name}`"))?;
        function
            .call(&mut self.store, parameters)
            .with_context(|| format!("calling `{name}`"))
    }

    /// Runs the container to completion, and reports the exit status.
    pub fn boot(&mut self) -> Result<i32> {
        loop {
            if let Turn::Finished(status) = self.step(-1)? {
                return Ok(status);
            }
        }
    }

    /// Runs the container until it has retired `until` instructions in
    /// total, finished, or idled once. The first call boots it. A negative
    /// `until` runs to completion.
    ///
    /// Between calls nothing is on the guest's stack: linear memory is the
    /// whole machine.
    pub fn step(&mut self, until: i64) -> Result<Turn> {
        Turn::decode(self.call::<i64, i32>(RUN_EXPORT, until)?)
    }

    /// Runs the container until it has retired exactly `target`
    /// instructions and holds it there, for reading through [`Self::ask`].
    /// The first call boots. A container stopped this way is not for
    /// continuing; a debugger restores a checkpoint instead.
    pub fn stop_at(&mut self, target: i64) -> Result<Turn> {
        Turn::decode(self.call::<i64, i32>(STOP_EXPORT, target)?)
    }

    /// Runs the container until its board stands just after its
    /// `instructions`th instruction, or, with `time` (picoseconds), at the
    /// first instruction boundary at or after that instant of its
    /// simulated time — not past `bound` of the container's instructions
    /// (negative: no bound) — and holds it there, for reading.
    pub fn stop_at_board(&mut self, instructions: Option<u64>, time: Option<u64>, bound: i64) -> Result<Turn> {
        let (kind, target) = match (instructions, time) {
            (Some(n), _) => (0, n as i64),
            (None, Some(t)) => (1, t as i64),
            (None, None) => bail!("stand the board where: at an instruction count or a time"),
        };
        Turn::decode(self.call::<(i32, i64, i64), i32>(BOARD_STOP_EXPORT, (kind, target, bound))?)
    }

    /// Reads a path of the container's own store — the isotope Server
    /// Protocol from the outside — and answers the Response as the kernel
    /// wrote it, JSON of the shape `{"result":"ok","value":...}` or
    /// `{"result":"error","error":{...}}`.
    ///
    /// The kernel serves at the instant the machine is stopped at: the
    /// Request is queued, the container is asked to run to the count it has
    /// already reached, which runs nothing and serves, and the Response is
    /// collected. Needs the mount table to have called
    /// [`MountTable::serve`].
    pub fn ask(&mut self, path: &str) -> Result<String> {
        let Some(id) = self.mounts().ask(path) else {
            bail!("nothing is mounted at /iso/server, so the container's store cannot be asked");
        };
        self.step(0)?;
        match self.mounts().answer(id) {
            Some(bytes) => Ok(String::from_utf8_lossy(&bytes).into_owned()),
            None => bail!("the container did not answer the read of `{path}`"),
        }
    }

    /// The mount table. A host that cannot see what the guest wrote cannot
    /// diagnose anything, so this is the diagnostic face of the boundary as
    /// well as the way a test reads back a run.
    pub fn mounts(&mut self) -> &mut MountTable {
        self.store.data_mut()
    }
}

/// Where the kernel sends its own complaints. Stated here as well as in
/// `kernel::paths` because the host has to guarantee it is reachable, and a
/// guarantee that reads a different constant is not one.
fn kernel_log_path() -> Vec<Vec<u8>> {
    vec![b"iso".to_vec(), b"log".to_vec(), b"error".to_vec()]
}

fn define_store_imports(linker: &mut wasmtime::Linker<MountTable>) -> Result<()> {
    linker.func_wrap(
        HOST_MODULE,
        READ_IMPORT,
        |mut caller: wasmtime::Caller<'_, MountTable>, path: u32, path_length: u32, ret: u32| -> Result<i32> {
            let memory = memory_of(&mut caller)?;
            let segments = match read_path(&caller, &memory, path, path_length)? {
                Ok(segments) => segments,
                Err(message) => return answer(&mut caller, &memory, ret, STATUS_INVALID_PATH, message.as_bytes()),
            };
            match caller.data_mut().read(&segments) {
                // The stores here are raw, and a raw answer crosses as CBOR
                // bytes: the guest's side turns any value back into raw
                // bytes, so bytes are the one shape that loses nothing.
                Ok(Some(bytes)) => {
                    let mut encoded = Vec::with_capacity(bytes.len() + 9);
                    kernel::cbor::bytes(&bytes, &mut encoded);
                    answer(&mut caller, &memory, ret, STATUS_OK, &encoded)
                }
                Ok(None) => answer(&mut caller, &memory, ret, STATUS_ABSENT, &[]),
                Err(message) => answer(&mut caller, &memory, ret, STATUS_OTHER, message.as_bytes()),
            }
        },
    )?;

    linker.func_wrap(
        HOST_MODULE,
        WRITE_IMPORT,
        |mut caller: wasmtime::Caller<'_, MountTable>,
         path: u32,
         path_length: u32,
         data: u32,
         data_length: u32,
         ret: u32|
         -> Result<i32> {
            let memory = memory_of(&mut caller)?;
            let segments = match read_path(&caller, &memory, path, path_length)? {
                Ok(segments) => segments,
                Err(message) => return answer(&mut caller, &memory, ret, STATUS_INVALID_PATH, message.as_bytes()),
            };
            let encoded = read_bytes(&caller, &memory, data, data_length)?;
            // What the guest wrote, as the raw bytes the stores here keep.
            let mut payload = Vec::with_capacity(encoded.len());
            if let Err(why) = kernel::cbor::to_raw(&encoded, &mut payload) {
                let message = format!("the payload is not the CBOR the manifest declares: {why}");
                return answer(&mut caller, &memory, ret, STATUS_INVALID_ARGUMENT, message.as_bytes());
            }
            match caller.data_mut().write(&segments, &payload) {
                Ok(result_path) => {
                    let joined = join(&result_path);
                    answer(&mut caller, &memory, ret, STATUS_OK, &joined)
                }
                Err(message) => answer(&mut caller, &memory, ret, STATUS_OTHER, message.as_bytes()),
            }
        },
    )?;
    Ok(())
}

/// Fills the ret record with `bytes`, placed through `block_alloc`, and
/// answers the status. An empty payload has no buffer: the record is
/// zeroed and the guest's allocator is not called, as the binding says.
fn answer(
    caller: &mut wasmtime::Caller<'_, MountTable>,
    memory: &wasmtime::Memory,
    ret: u32,
    status: i32,
    bytes: &[u8],
) -> Result<i32> {
    let placed = place(caller, memory, bytes)?;
    write_u32(caller, memory, ret, 0, placed)?;
    write_u32(caller, memory, ret, 4, bytes.len() as u32)?;
    Ok(status)
}

/// A result path as the binding answers it: its segments joined with `/`.
fn join(path: &[Vec<u8>]) -> Vec<u8> {
    let mut joined = Vec::new();
    for (index, segment) in path.iter().enumerate() {
        if index > 0 {
            joined.push(b'/');
        }
        joined.extend_from_slice(segment);
    }
    joined
}

fn memory_of(caller: &mut wasmtime::Caller<'_, MountTable>) -> Result<wasmtime::Memory> {
    match caller.get_export(MEMORY_EXPORT) {
        Some(wasmtime::Extern::Memory(memory)) => Ok(memory),
        _ => bail!("the container module does not export its linear memory as `{MEMORY_EXPORT}`"),
    }
}

/// A path, read out of guest memory: UTF-8 segments joined with `/`.
///
/// The outer error is the guest naming memory it does not have, which
/// traps; the inner one is a path the binding cannot carry, which the
/// guest is told about with status `-7`. The host validates only what the
/// split needs — UTF-8, and no empty segment — because a mount resolves
/// by prefix and a doubled or trailing `/` would quietly name a different
/// path than the guest meant.
fn read_path(
    caller: &wasmtime::Caller<'_, MountTable>,
    memory: &wasmtime::Memory,
    pointer: u32,
    length: u32,
) -> Result<std::result::Result<Vec<Vec<u8>>, String>> {
    let bytes = read_bytes(caller, memory, pointer, length)?;
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Ok(Err(String::from("a path is UTF-8")));
    };
    if text.split('/').any(str::is_empty) {
        return Ok(Err(format!("`{text}` has an empty segment")));
    }
    Ok(Ok(text.split('/').map(|segment| segment.as_bytes().to_vec()).collect()))
}

fn read_bytes(
    caller: &wasmtime::Caller<'_, MountTable>,
    memory: &wasmtime::Memory,
    pointer: u32,
    length: u32,
) -> Result<Vec<u8>> {
    // The length is guest-controlled, so the range is checked against the
    // guest's own memory before anything is allocated on the host's behalf.
    // Allocating first and discovering the overrun afterwards lets a guest
    // name four gigabytes and have the host reserve it.
    let size = memory.data_size(caller);
    let end = (pointer as u64) + (length as u64);
    if end > size as u64 {
        bail!(
            "the guest asked for {length} bytes at {pointer:#x}, past the end \
             of its {size}-byte memory"
        );
    }
    let mut bytes = vec![0u8; length as usize];
    memory
        .read(caller, pointer as usize, &mut bytes)
        .with_context(|| format!("reading {length} bytes at {pointer:#x} of guest memory"))?;
    Ok(bytes)
}

/// Writes one word of a return area, at an offset from the guest's pointer.
///
/// The offset is applied with `checked_add` because the pointer is the
/// guest's: `result + 12` on a pointer near the top of the address space
/// wraps, and the write then lands on low guest memory reporting success.
/// The payload reads are bounds-checked; the return area was not.
fn write_u32(
    caller: &mut wasmtime::Caller<'_, MountTable>,
    memory: &wasmtime::Memory,
    address: u32,
    offset: u32,
    value: u32,
) -> Result<()> {
    let at = address
        .checked_add(offset)
        .ok_or_else(|| wasmtime::Error::msg("the return area wraps the address space"))?;
    let size = memory.data_size(&caller);
    if (at as u64) + 4 > size as u64 {
        bail!("the return area at {at:#x} is past the end of the guest's memory");
    }
    memory
        .write(caller, at as usize, &value.to_le_bytes())
        .with_context(|| format!("writing the return area at {at:#x}"))?;
    Ok(())
}

/// Puts bytes in guest memory through the guest's own allocator, which is
/// the only way anything travels host-to-guest — so nothing is ever freed
/// across the boundary. Answers zero for nothing, without calling it.
fn place(
    caller: &mut wasmtime::Caller<'_, MountTable>,
    memory: &wasmtime::Memory,
    bytes: &[u8],
) -> Result<u32> {
    if bytes.is_empty() {
        return Ok(0);
    }
    let alloc = match caller.get_export(ALLOC_EXPORT) {
        Some(wasmtime::Extern::Func(function)) => function
            .typed::<i32, i32>(&caller)
            .context("`block_alloc` has the wrong type")?,
        _ => bail!(
            "the container module does not export `{ALLOC_EXPORT}`, so the \
             host has no way to return bytes to it"
        ),
    };
    let address = alloc
        .call(&mut *caller, bytes.len() as i32)
        .context("the guest's `block_alloc` failed")? as u32;
    memory
        .write(caller, address as usize, bytes)
        .context("writing returned bytes into guest memory")?;
    Ok(address)
}
