# What zaqaru needs from featherweight

To: the featherweight / Isotope maintainers
From: zaqaru
Against: featherweight 0.5.0 (structfs `358ee13`, and the crates on
crates.io), zaqaru's `featherweight-migration` branch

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

We've done our side of the move. The details, and every comment below,
come from
[`2026-11-30-featherweight-migration-log.md`](2026-11-30-featherweight-migration-log.md).

- **Binding.** The container speaks spec 11's core binding:
  `structfs.read/write`, status codes, `block_alloc`, `manifest(ret)` and
  `run()`.
- **Paths.** It uses spec 04/09's names (`iso/console/{rx,tx,err}`,
  `iso/time/now_unix_ns`, …), with everything else as a grant: `config`,
  `services/telemetry`, `services/usb`, and the network as spec 15's
  `structfs.network` at `services/network`.
- **Payloads.** It declares and speaks `application/cbor`.
- **It runs under the published `fw` 0.5.0, unmodified:**
  - a C program that forks and pipes;
  - a TCP server on a port published with `-p` and granted `$net`;
  - the Django demo (nginx, gunicorn and Django), answering concurrent
    requests;
  - Jupyter, with a Python kernel running a cell over a WebSocket;
  - an emulated STM32 running Hubris, with Humility attached through its
    debug probe and the board's GDB server on its own port. A Doom build
    of the same board runs too, but its display can only be read through
    our debugger's exports, so under `fw` it can't be seen.
- **As a dependency.** `zaqaru-featherweight` is a `WasmBlockDriver` on
  `featherweight-runtime` from crates.io. It runs a container a turn at a
  time and reports its cost in x86 instructions to the run's meter.

What we still can't move is our own hosts (`crates/host`, `web/zaqaru.js`)
and our tape (`crates/host/src/store.rs`), because the debugger needs
things featherweight has no interface for. Those are asks 1–3 and 6
below. Ask 4 now has a concrete failure behind it. A second list,
*Found while migrating*, has smaller asks we didn't know about until we
ran into them.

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
caps each linear memory at 64 MiB. A container's *initial* memory is
already about 81 MiB (a 16 MiB transfer arena, the image, the guest's
data), so under `fw`'s defaults every container fails at instantiation:
"forcing trap when growing memory to 84738048 bytes". `--memory-limit`
works around it, but only for the whole run and only on the command
line.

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

*Since migrating:* we declared CBOR and put a four-rule table at our
boundary that says which paths carry bytes. It's small and contained, so
this is now a nicety, not a blocker.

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
  we would like it to *be* featherweight rather than wrap it. *Since
  migrating:* this matters less than we thought. Our driver on
  `featherweight-runtime` pulls 135 crates and our own host pulls 147,
  because the runtime builds Wasmtime without default features. What we'd
  still value is the synchronous API, for an embedder with no executor.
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

## Found while migrating

Smaller things, most of them one-line fixes. Each cost us a debugging
session, and each is written up with evidence in the migration log.

11. **Refuse a path you don't serve; don't answer it absent.**
    - An `iso/` path the runtime doesn't serve (`iso/net/events`) reads as
      *absent*, and so does a path `structfs-net` has no template for
      (`tcp/ready/wait/100`).
    - Absent means "nothing yet" to a polling reader. Our kernel believed
      it had a quiet network edge in the first case, and in the second it
      spun 454,833 times without ever reading the lens.
    - `not_found` (or `invalid_path`) for paths outside a store's
      templates would make capability probing and polling safe.
12. **A deadline on readiness waits.**
    - `tcp/ready/wait` parks with no bound, and a kernel always has one: a
      timer, a shutdown to notice.
    - The spec's route is watches plus the mailbox. That's refused under
      `Determinism::Simulation`, and it mixes readiness events into the
      queue debugger requests arrive on.
    - `tcp/ready/wait/{ms}`, or a deadline on any parking read, would do.
      Without it we sleep on `iso/time/after/{20}` between looks.
13. **A public core-binding linker.**
    - The `structfs.read/write` import bodies are `pub(super)` in
      `core_wasm/imports.rs`, so a driver that wants the core ABI with its
      own run loop rewrites them, and drifts from upstream's checks
      (transfer cap, `check_host`, `sample_caller`).
    - Something like `core_wasm::add_to_linker(&mut Linker<T>, accessor)`
      would let a driver change only the loop.
14. **`Namespace::write` with a raw record.**
    - `Record::raw(bytes, application/cbor)` is refused with
      `UnsupportedFormat("application/cbor")`, though CBOR is supported:
      the stores beneath take values, so the caller has to decode first.
    - Either decode a raw record with the format it names, or say that
      values are required.
15. **`fw` defaults.**
    - A block's `stdio` defaults to `null`, so a one-block assembly's
      output vanishes silently. Default the public block to `host`, or
      warn.
    - SIGTERM kills `fw` without requesting an assembly shutdown, so a
      container's init never gets its SIGTERM (nginx and gunicorn are cut
      off mid-flight). `assembly.shutdown(timeout)` already does the right
      thing; the first SIGTERM/SIGINT should use it.
16. **Spec 11 clarifications.**
    - Say what alignment `block_alloc` must give.
    - Say where a host gets the ret record it passes to `manifest`. The
      prose has the host fill records through `block_alloc`, but for
      `manifest` the guest fills it and the host supplies the pointer.
17. **Spec 04 and the runtime disagree on `random/bytes` under JSON.**
    The spec says a JSON block gets a codec error. `fw` answered *found*.

## What we've done on our side

Done, on `featherweight-migration`, one commit per step:

1. The guest and both of our hosts speak the spec 11 core-wasm binding.
2. Spec 04/09 path names, with `config` and `services/telemetry` as
   grants.
3. Payloads in CBOR, translated at the boundary so the kernel is
   unchanged.
4. The network on `services/network` (spec 15): `tcp/listen`, the
   `tcp/ready` lens, accept, rx, tx, interest, close.
5. `zaqaru-featherweight`, a `WasmBlockDriver` on `featherweight-runtime`
   from crates.io.

We'd rather contribute items 1–3 than wait for them. If the shape above is
roughly right, we can open a design PR against `isotope/spec` with zaqaru's
implementation as the reference.
