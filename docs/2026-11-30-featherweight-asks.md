# What zaqaru needs from featherweight

To: the featherweight / Isotope maintainers
From: zaqaru
Against: featherweight 0.5.0 (structfs `358ee13`), zaqaru `487595d`

## Who we are

zaqaru runs Linux x86-64 containers (and a Cortex-M0+ board beside them)
inside a single wasm module. Every syscall is handled by a kernel inside the
module; the only way out is a StructFS store under `/iso`, reached through two
host imports. The design follows Isotope closely: the container is a Block,
its kernel is a StructFS client, and its own state (processes, registers,
memory maps, the board) is served back out through the Server Protocol at
`iso/server/requests/pending`.

On top of that, zaqaru has a time-travel debugger. The container runs in
*turns* bounded by retired instructions. Between turns nothing is on the
guest's stack, so linear memory is the whole machine. That gives us exact
checkpoints, restore, seek-to-instruction, and inspection of a stopped
machine without disturbing it.

## Where we are today

zaqaru follows the Isotope design, but no published featherweight crate can
run it. Concretely:

- **Binding.** Our imports are `env.ll_read` / `env.ll_write`, using the
  canonical-ABI lowering of `component/wit/world.wit`, with a `cabi_realloc`
  export. That matches neither spec 11's core binding (`structfs.read/write`,
  status codes, `block_alloc`) nor a real component. We plan to move to
  spec 11. That part is mechanical and needs nothing from you.
- **Paths.** We use `iso/net`, `iso/config` and nonstandard log levels, which
  spec 13 rules out. We plan to move to `services/network` (spec 15), a
  `config` grant, and the spec 04/09 console and time paths.
- **Host.** We run our own wasmtime host
  (`crates/host/src/lib.rs`), our own browser host (`web/zaqaru.js`), and our
  own record/replay (`Tape`, `crates/host/src/store.rs:468`). This is the
  part we can't move. The reason is below.

Once we've done our side, we would like to delete those hosts and run
containers as ordinary Blocks under `fw`, in assemblies, with the debugger
working exactly as it does now. The items below are what stands in the way,
most important first.

Most of them are already *described* in spec 12. What's missing is an
interface for them. Items 1–3 are one design: turns are the quiescent
points, checkpoints are taken there, and debugger requests are served there.
zaqaru has a working implementation of all three, which we'd be glad to
offer as a reference or upstream.

---

## Required: without these, moving to featherweight loses capability

### 1. Turn-based execution in the core binding

**Today.** `CoreWasmBlock` calls `run()` once and the block runs to
completion. A block that wants to be paused, budgeted or inspected between
steps has no way to say so.

**Ask.** An optional export beside `run`:

```wat
(func (export "turn") (param $budget i64) (result i32))
;; result: 0 running (budget spent), 1 idle, 2 finished, 3 stopped
```

- The manifest declares the budget's unit, e.g.
  `"turn": {"unit": "x86-instructions"}`. The runtime can then enforce it as a
  real limit, rather than only reporting it as a driver counter. The comment
  on `DriverCounter` already notes that x86 instructions are not wasm fuel.
- **Idle carries a wake set.** An idle turn leaves, at a well-known path,
  the paths it is waiting on and an optional deadline. The runtime calls
  `turn` again once one of them would answer.

  This replaces the block parking inside a host call. It also fixes a gap:
  `Determinism::Simulation` refuses `iso/timers` and `iso/watches` today
  because their events arrive from tasks the scheduler doesn't govern. If
  the runtime owns the wake, they don't have to be refused.
- A turn boundary is, by definition, a quiescent point in spec 12's sense.

**zaqaru's version:** `zaqaru_run(until: i64) -> i32`
(`crates/guest/src/boot.rs:72`), `Turn` (`crates/host/src/lib.rs:49`), and
the stop-at variants at `boot.rs:158` and `boot.rs:234`.

### 2. Checkpoint and restore

**Today.** Spec 12 defines a checkpoint as "a memory image plus a transcript
cursor, taken at a quiescent point". Spec 13 says "This release defines no
resumable-execution or checkpoint interface."

**Ask.** On the owned embedding (and from an adapter's `DriverContext`):

- `checkpoint()` at a turn boundary, returning: the artifact hash, linear
  memory, mutable globals (for Rust guests, `__stack_pointer`), the
  transcript cursor, and the state of resumable mounts.
- `restore(&checkpoint)`, returning a **fresh** instance. It must be fresh
  because memory only grows: restoring an older, smaller image into a grown
  memory would show the guest a limit it never had at that instant.
- **Optional, for incremental checkpoints:** an export that returns a bitmap
  of the memory pages written since the last call. Then a checkpoint
  compares only those pages.

**zaqaru's version:** `Snapshot` and `Container::restore`
(`crates/host/src/lib.rs:90`, `:147`, `:167`), `zaqaru_written`
(`crates/guest/src/boot.rs:399`).

### 3. Debugger requests that stay off the transcript

**Today.** Spec 12 ("The Server Protocol Split") requires it: a Request the
runtime marks as observational must stay off the transcript, or a replay
couldn't be inspected without diverging. The runtime has no API to make
such a request.

**Ask.** Something like `instance.inspect(path) -> Response`. It queues a
Request marked observational, runs a zero-budget turn so the block serves
its queue without executing anything, and returns the Response. Neither the
Request nor the Response goes on the transcript.

**zaqaru's version:** `Container::ask` (`crates/host/src/lib.rs:296`), the
`Server` mount (`crates/host/src/store.rs:341`), and the kernel's `serve`
(`crates/kernel/src/server.rs:72`).

### 4. Memory limits declared per artifact

**Today.** `DEFAULT_MEMORY_LIMIT` (`featherweight/runtime/src/adapter.rs:76`)
caps each linear memory at 64 MiB. zaqaru's transfer arena alone is 16 MiB,
and it runs CPython.

**Ask.** The manifest declares the memory a block needs, and that is
admitted against the instance's budget. Then an assembly can run a container
next to small blocks without raising the cap for all of them.

---

## High value

### 5. Raw bytes without a codec

Console, entropy and network payloads are bytes. A block that declares
`application/json` can't carry them at all (spec 04, `random/bytes`), so a
container has to encode every write and decode every read into CBOR,
FlexBuffers or tagged Value JSON.

**Ask:** any one of these.

- Allow the manifest to declare a serialization format per subtree, e.g.
  bytes for `iso/console` and `services/network`, JSON elsewhere.
- Or define a bytes format the binding understands.
- Failing both, a small guest codec crate with no allocator and no serde.
  `featherweight-guest` pulls in `serde_json`, and in our case every byte of
  module is something a browser downloads.

### 6. Richer transcript entries

zaqaru's tape records two things `TranscriptEntry` doesn't:

- **The block's own clock.** We stamp each entry with retired instructions.
  With an optional block-supplied stamp, seek can target "instruction N"
  rather than "operation N". That is what a debugger's timeline is drawn in.
- **A replay-compatibility key.** A run recorded with our bytecode
  accelerator does not replay under the plain interpreter, because quanta
  end at different points. Our tape says which engine made it
  (`crates/host/src/store.rs:216`). A generic, block-declared key would let
  the runtime refuse a mismatched replay up front instead of diverging at
  some later entry.

With these, zaqaru deletes its tape and gets featherweight's seek, including
the network handoff, for free.

### 7. Lean hosts, in Rust and in JS

- **Rust:** a crate with just the core binding, `Namespace` and the `iso`
  surface. Synchronous, without assemblies, tokio, YAML, crossterm or uuid.
  Our host is deliberately "two imports, a mount table, nothing else", and
  we would like it to *be* featherweight rather than wrap it.
- **JS:** `featherweight/host/browser` published as an ES module (its
  `package.json` is `"private": true` today), with the same turn and
  checkpoint API as Rust. Our debugger runs in the browser.

---

## Nice to have

8. **A published conformance kit.** Fixture guests plus expected
   transcripts, runnable against any host. While we migrate in stages, it
   would let us show our hosts conform.
9. **Namecode at the server-protocol boundary.** We serve
   `processes/{pid}/files/{path}`, and filenames such as
   `ld-linux-x86-64.so.2` aren't UAX#31 identifiers. `namecode` already
   encodes them. The ask is that the runtime, the browser host and `fw`
   encode and decode it transparently, and that spec 11 says so.
10. **A capability profile for USB devices** in the style of spec 14, so the
    `services/usb` grant we serve isn't ours alone.

## What we'll do on our side regardless

1. Move the guest and both of our hosts to the spec 11 core binding.
2. Rename to the spec 04/09 paths (console, `time/now_unix_ns`,
   `time/monotonic`), and move `iso/config` to a `config` grant.
3. Declare a format that can carry bytes, and encode payloads in it.
4. Port the network from `iso/net` to `services/network` (spec 15).
5. Write a `WasmBlockDriver` adapter so `fw` can host containers in plain
   run mode, while our own host keeps the debugger until items 1–3 exist.

We'd rather contribute items 1–3 than wait for them. If the shape above is
roughly right, we can open a design PR against `isotope/spec` with zaqaru's
implementation as the reference.
