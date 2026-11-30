//! A zaqaru container as a featherweight Block, driven a turn at a time.
//!
//! A container module speaks Isotope's core-wasm binding, so featherweight's
//! own core loader runs it as it is: it calls `run`, and the container runs
//! to completion inside that one call. This driver runs the same module the
//! way zaqaru's own hosts do — through `zaqaru_run`, a bounded number of
//! instructions at a time — so that between turns, when nothing is on the
//! guest's stack and linear memory is the whole machine, the host has a
//! place to stand:
//!
//! - a cancelled run stops at the next turn's end rather than at an epoch
//!   trap in the middle of a syscall;
//! - the run's cost is reported in the unit it is measured in — x86
//!   instructions retired — beside the runtime's own wasm measurements;
//! - and a container's memory is not held to the core binding's 64 MiB
//!   default, which no container fits: the module's *initial* memory is
//!   larger than that.
//!
//! Register a prepared module under an artifact name and use the name in an
//! assembly:
//!
//! ```ignore
//! let engine = zaqaru_featherweight::Engine::new()?;
//! config.register_artifact("zaqaru:web", engine.prepare(&bytes)?);
//! // {"blocks": {"web": {"artifact": "zaqaru:web", "stdio": "host"}}, ...}
//! ```
//!
//! Everything the container asks of the world goes to the Block's
//! namespace, encoded in the serialization its manifest declares; the
//! driver adds nothing to what the container can reach.

use std::sync::{Arc, Mutex};

use featherweight_runtime::adapter::{self, wasmtime};
use featherweight_runtime::{DriverContext, ErrorKind, ExecutionMeter, Namespace, Result, RuntimeError, WasmBlockDriver};
use structfs_core_store::{Codec, Format, Path, Reader, Record, Writer};
use structfs_serde_store::MultiCodec;

/// The ceiling on a container's linear memory. A container's memory holds
/// its image, its transfer arena and every process's address space, so it
/// is a machine's memory rather than a component's, and sized like one.
pub const MEMORY_LIMIT: usize = 4 << 30;

/// Instructions retired per turn. Long enough that a turn's fixed costs
/// vanish; short enough that a cancelled run stops promptly.
const TURN: i64 = 20_000_000;

/// What a call of `zaqaru_run` answers, in its low byte.
const RUNNING: i32 = 0;
const IDLE: i32 = 1;
const FINISHED: i32 = 2;

fn wasm(operation: &'static str) -> impl Fn(wasmtime::Error) -> RuntimeError {
    move |error| RuntimeError::wasm(operation, format!("{error:#}"))
}

/// One engine and its epoch ticker, shared by every container it prepares.
/// Create it inside a Tokio runtime: the ticker is a task.
pub struct Engine {
    engine: wasmtime::Engine,
    _ticker: adapter::EpochTicker,
}

impl Engine {
    pub fn new() -> Result<Arc<Self>> {
        let mut config = wasmtime::Config::new();
        adapter::configure_engine(&mut config);
        let engine = wasmtime::Engine::new(&config).map_err(|error| RuntimeError::EngineConfig(error.to_string()))?;
        let ticker = adapter::start_ticker(&engine, adapter::DEFAULT_EPOCH_INTERVAL)?;
        Ok(Arc::new(Self { engine, _ticker: ticker }))
    }

    /// Compiles a container module and reads its manifest, once. Compiling
    /// is synchronous and a container is megabytes of code: call this from
    /// a blocking context.
    pub fn prepare(self: &Arc<Self>, bytes: &[u8]) -> Result<Arc<Container>> {
        let module = wasmtime::Module::new(&self.engine, bytes).map_err(wasm("compile"))?;
        // The manifest is the module's own bytes: an instance with no
        // namespace behind its imports is enough to read it.
        let mut store = wasmtime::Store::new(&self.engine, State::detached());
        store.limiter(|state| &mut state.limits);
        store.set_fuel(adapter::MANIFEST_FUEL).map_err(wasm("fuel"))?;
        store.set_epoch_deadline(u64::MAX / 2);
        let instance = linker(&self.engine)?.instantiate(&mut store, &module).map_err(wasm("instantiate"))?;
        let alloc = instance
            .get_typed_func::<i32, i32>(&mut store, "block_alloc")
            .map_err(wasm("block_alloc"))?;
        let manifest = instance.get_typed_func::<i32, i32>(&mut store, "manifest").map_err(wasm("manifest"))?;
        let ret = alloc.call(&mut store, 8).map_err(wasm("block_alloc"))?;
        let status = manifest.call(&mut store, ret).map_err(wasm("manifest"))?;
        if status != 0 {
            return Err(RuntimeError::wasm("manifest", format!("status {status}")));
        }
        let memory = memory_of(&instance, &mut store)?;
        let (pointer, length) = (read_u32(&store, &memory, ret as u32)?, read_u32(&store, &memory, ret as u32 + 4)?);
        let manifest = read_bytes(&store, &memory, pointer, length)?;
        Ok(Arc::new(Container {
            engine: Arc::clone(self),
            module,
            manifest,
        }))
    }
}

/// A compiled container and its manifest. Every run gets a fresh store.
pub struct Container {
    engine: Arc<Engine>,
    module: wasmtime::Module,
    manifest: Vec<u8>,
}

impl WasmBlockDriver for Container {
    fn manifest(&self) -> Result<Vec<u8>> {
        Ok(self.manifest.clone())
    }

    fn execute(
        self: Arc<Self>,
        context: DriverContext,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<i32>> + Send>> {
        Box::pin(async move {
            // The guest's store calls are synchronous, so the run owns a
            // blocking worker — through `featherweight_runtime::blocking`,
            // which carries the Block's identity there, as spec 13 asks of
            // an adapter. Joined even after cancellation: the namespace is
            // the run's until it returns.
            let task = featherweight_runtime::blocking(move || self.run(context));
            task.await.map_err(|error| RuntimeError::task_failed("zaqaru container", error))?
        })
    }
}

impl Container {
    fn run(&self, context: DriverContext) -> Result<i32> {
        let DriverContext {
            namespace,
            format,
            metering,
            cancel,
            usage,
            ..
        } = context;
        let mut store = wasmtime::Store::new(&self.engine.engine, State::attached(namespace, format));
        store.limiter(|state| &mut state.limits);
        usage.configure_wasm(metering.fuel, Some(MEMORY_LIMIT));
        let interrupt = cancel.clone();
        adapter::arm_store(&mut store, metering.fuel, false, move || match interrupt.is_cancelled() {
            true => Err(String::from("guest interrupted: immediate shutdown")),
            false => Ok(()),
        })?;
        let instance = linker(&self.engine.engine)?
            .instantiate(&mut store, &self.module)
            .map_err(wasm("instantiate"))?;
        let turn = instance
            .get_typed_func::<i64, i32>(&mut store, "zaqaru_run")
            .map_err(wasm("zaqaru_run"))?;
        let memory = memory_of(&instance, &mut store)?;
        let mut until = 0i64;
        let mut turns = 0u64;
        loop {
            if cancel.is_cancelled() {
                return Err(RuntimeError::wasm("run", "cancelled between turns"));
            }
            until = until.saturating_add(TURN);
            let word = turn.call(&mut store, until).map_err(wasm("zaqaru_run"))?;
            turns += 1;
            sample(&usage, &store, &memory, metering.fuel, turns);
            match word & 0xff {
                RUNNING => {}
                // The container waited on the host once and found nothing:
                // it asks for no more instructions than it already had.
                IDLE => until -= TURN,
                FINISHED => return Ok((word >> 8) & 0xff),
                // Stopped: only an experimental build answers it, and only
                // when it has nothing left to run.
                _ => return Ok(0),
            }
        }
    }
}

/// What a run has cost so far, in the runtime's units and in the
/// container's own.
fn sample(usage: &ExecutionMeter, store: &wasmtime::Store<State>, memory: &wasmtime::Memory, fuel: Option<u64>, turns: u64) {
    let initial = fuel.unwrap_or(u64::MAX);
    usage.sample_wasm(initial.saturating_sub(store.get_fuel().unwrap_or(initial)), memory.data_size(store));
    let _ = usage.counter("turns", "turns", turns);
    let retired = store.data().retired.lock().map(|held| *held).unwrap_or(None);
    if let Some(retired) = retired {
        let _ = usage.counter("retired", "x86 instructions", retired);
    }
}

/// The host's side of one run: the Block's namespace and the codec its
/// records are encoded with.
struct State {
    namespace: Option<Mutex<Namespace>>,
    codec: MultiCodec,
    format: Format,
    limits: wasmtime::StoreLimits,
    /// Instructions retired, from the last statistics the container wrote.
    retired: Mutex<Option<u64>>,
}

impl State {
    fn attached(namespace: Namespace, format: Format) -> Self {
        Self {
            namespace: Some(Mutex::new(namespace)),
            ..Self::detached_in(format)
        }
    }

    fn detached() -> Self {
        Self::detached_in(Format::OCTET_STREAM)
    }

    fn detached_in(format: Format) -> Self {
        Self {
            namespace: None,
            codec: MultiCodec::standard(),
            format,
            limits: adapter::store_limits(MEMORY_LIMIT, true).build(),
            retired: Mutex::new(None),
        }
    }

    fn read(&self, path: &Path) -> std::result::Result<Option<Vec<u8>>, structfs_core_store::Error> {
        let Some(namespace) = &self.namespace else {
            return Ok(None);
        };
        let found = namespace.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).read(path)?;
        found
            .map(|record| record.into_bytes(&self.codec, &self.format).map(|bytes| bytes.to_vec()))
            .transpose()
    }

    fn write(&self, path: &Path, data: &[u8]) -> std::result::Result<Path, structfs_core_store::Error> {
        if path.to_string() == "services/telemetry/statistics" {
            self.note_statistics(data);
        }
        let Some(namespace) = &self.namespace else {
            return Ok(path.clone());
        };
        // Stores take values: the payload is decoded here, in the
        // serialization the manifest declared, as the core binding does.
        // A raw record passed through is refused by the stores beneath as
        // an unsupported format.
        let value = self.codec.decode(&data.to_vec().into(), &self.format)?;
        namespace
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .write(path, Record::parsed(value))
    }

    /// The container's own account of its cost — `retired N` among the
    /// lines it writes at the end — kept for the run's meter whether or not
    /// anything is granted at `services/telemetry` to hear it. The payload
    /// is CBOR text: a one-byte head for a short line, more for a long one.
    fn note_statistics(&self, data: &[u8]) {
        let text = String::from_utf8_lossy(data);
        let retired = text
            .lines()
            .find_map(|line| line.split("retired ").nth(1)?.split_whitespace().next()?.parse().ok());
        if let (Some(retired), Ok(mut held)) = (retired, self.retired.lock()) {
            *held = Some(retired);
        }
    }
}

/// The binding's two imports, over a run's [`State`] (Isotope spec 11).
fn linker(engine: &wasmtime::Engine) -> Result<wasmtime::Linker<State>> {
    let mut linker = wasmtime::Linker::new(engine);
    linker
        .func_wrap(
            "structfs",
            "read",
            |mut caller: wasmtime::Caller<'_, State>, path: u32, length: u32, ret: u32| -> wasmtime::Result<i32> {
                let memory = caller_memory(&mut caller)?;
                let path = match parse_path(&caller, &memory, path, length)? {
                    Ok(path) => path,
                    Err(message) => return answer(&mut caller, &memory, ret, ErrorKind::InvalidPath.status(), message.as_bytes()),
                };
                match caller.data().read(&path) {
                    Ok(Some(bytes)) => answer(&mut caller, &memory, ret, 0, &bytes),
                    Ok(None) => answer(&mut caller, &memory, ret, 1, &[]),
                    Err(error) => answer(&mut caller, &memory, ret, ErrorKind::of(&error).status(), error.to_string().as_bytes()),
                }
            },
        )
        .map_err(wasm("linker"))?;
    linker
        .func_wrap(
            "structfs",
            "write",
            |mut caller: wasmtime::Caller<'_, State>,
             path: u32,
             length: u32,
             data: u32,
             data_length: u32,
             ret: u32|
             -> wasmtime::Result<i32> {
                let memory = caller_memory(&mut caller)?;
                let path = match parse_path(&caller, &memory, path, length)? {
                    Ok(path) => path,
                    Err(message) => return answer(&mut caller, &memory, ret, ErrorKind::InvalidPath.status(), message.as_bytes()),
                };
                let data = read_bytes(&caller, &memory, data, data_length).map_err(|error| wasmtime::Error::msg(error.to_string()))?;
                match caller.data().write(&path, &data) {
                    Ok(written) => answer(&mut caller, &memory, ret, 0, written.to_string().as_bytes()),
                    Err(error) => answer(&mut caller, &memory, ret, ErrorKind::of(&error).status(), error.to_string().as_bytes()),
                }
            },
        )
        .map_err(wasm("linker"))?;
    Ok(linker)
}

fn parse_path(
    caller: &wasmtime::Caller<'_, State>,
    memory: &wasmtime::Memory,
    pointer: u32,
    length: u32,
) -> wasmtime::Result<std::result::Result<Path, String>> {
    let bytes = read_bytes(caller, memory, pointer, length).map_err(|error| wasmtime::Error::msg(error.to_string()))?;
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Ok(Err(String::from("a path is UTF-8")));
    };
    Ok(Path::parse(text).map_err(|error| error.to_string()))
}

/// Fills the ret record with `bytes`, placed through the guest's
/// `block_alloc`, and answers the status. Nothing is placed for nothing.
fn answer(
    caller: &mut wasmtime::Caller<'_, State>,
    memory: &wasmtime::Memory,
    ret: u32,
    status: i32,
    bytes: &[u8],
) -> wasmtime::Result<i32> {
    let mut placed = 0u32;
    if !bytes.is_empty() {
        let alloc = caller
            .get_export("block_alloc")
            .and_then(wasmtime::Extern::into_func)
            .ok_or_else(|| wasmtime::Error::msg("the container does not export block_alloc"))?
            .typed::<i32, i32>(&*caller)?;
        placed = alloc.call(&mut *caller, bytes.len() as i32)? as u32;
        memory.write(&mut *caller, placed as usize, bytes)?;
    }
    let mut record = [0u8; 8];
    record[..4].copy_from_slice(&placed.to_le_bytes());
    record[4..].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
    memory.write(&mut *caller, ret as usize, &record)?;
    Ok(status)
}

fn caller_memory(caller: &mut wasmtime::Caller<'_, State>) -> wasmtime::Result<wasmtime::Memory> {
    caller
        .get_export("memory")
        .and_then(wasmtime::Extern::into_memory)
        .ok_or_else(|| wasmtime::Error::msg("the container does not export its memory"))
}

fn memory_of(instance: &wasmtime::Instance, store: &mut wasmtime::Store<State>) -> Result<wasmtime::Memory> {
    instance
        .get_memory(&mut *store, "memory")
        .ok_or_else(|| RuntimeError::wasm("memory", "the container does not export its memory"))
}

/// Bytes of guest memory, the range checked before anything is copied: the
/// guest names both ends.
fn read_bytes(store: impl wasmtime::AsContext, memory: &wasmtime::Memory, pointer: u32, length: u32) -> Result<Vec<u8>> {
    let end = u64::from(pointer) + u64::from(length);
    if end > memory.data_size(&store) as u64 {
        return Err(RuntimeError::wasm("memory", format!("{length} bytes at {pointer:#x} are past the guest's memory")));
    }
    Ok(memory.data(&store)[pointer as usize..end as usize].to_vec())
}

fn read_u32(store: impl wasmtime::AsContext, memory: &wasmtime::Memory, at: u32) -> Result<u32> {
    let bytes = read_bytes(store, memory, at, 4)?;
    Ok(u32::from_le_bytes(bytes.try_into().expect("four bytes")))
}
