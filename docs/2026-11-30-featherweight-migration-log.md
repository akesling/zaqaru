# Featherweight migration log

A running record of moving zaqaru onto featherweight 0.5.0 and the Isotope
spec as published, on the `featherweight-migration` branch. The plan is the
five steps at the end of
[`2026-11-30-featherweight-asks.md`](2026-11-30-featherweight-asks.md):

1. The spec 11 core-wasm binding, in the guest and both hosts.
2. The spec 04/09 path names.
3. Payloads in a format that can carry bytes.
4. The network as `services/network` (spec 15).
5. A `WasmBlockDriver`, so `fw` can host a container.

Each stage records what changed, what it cost, and every comment worth
sending upstream or keeping for ourselves. Comments are tagged:

- **[featherweight]** friction with the spec, the runtime or the crates;
  candidates for the asks doc.
- **[zaqaru]** something the migration showed us about our own code.
- **[env]** tooling and environment.

## Setup

**[env] The native test suite only runs on x86-64 Linux, and nothing says
so.** On an arm64 Mac, `cargo test` fails at `zaqaru-kernel`'s build script.
The vDSO (`crates/kernel/vdso/vdso.c`) is x86-64 C and the build calls `cc`.
Getting past that with clang targeting `x86_64-unknown-linux-gnu` and
`rust-lld` takes two flags GNU ld doesn't need:

- `--undefined-version`, because lld rejects a version script naming
  symbols that aren't defined (`clock_gettime` and the other unprefixed
  aliases in `vdso.lds`).
- `-fno-jump-tables`, because clang puts a switch's table in
  `.data.rel.ro`, which `vdso.lds` discards.

Even then, `zaqaru-cpu` uses `MAP_FIXED_NOREPLACE` (Linux only), and the
container tests compile their fixtures with the host's `cc` and expect
x86-64 ELF. In an arm64 Linux container they fail with "it is not x86-64".

What works is an amd64 Linux container (`rust:1.96-trixie` under
emulation, plus `clang`, `lld`, `wasm32-unknown-unknown` and a `wasm-ld`
symlink), the same shape as `tools/microbench/Dockerfile`. A full run of
the four affected crates takes about 2m40s under emulation. Worth a line
in the README, or a `just test-native` that runs in that container.

**Baseline** (`cargo test -p zaqaru-host -p zaqaru-guest -p zaqaru-kernel
-p zaqaru-bake`, at `487595d`): everything passes except two tests in
`crates/kernel/tests/interpreted.rs`:

- `an_ending_process_lets_go_of_its_descriptors`
- `epoll_interest_follows_the_description_not_the_descriptor`

Both fail before running anything. Their C fixtures call `close_range` and
`open` without the headers that declare them, and GCC 14 (Debian trixie)
makes implicit declarations an error. This is a pre-existing problem,
unrelated to the migration. The rest of this log treats these two as
known failures.

**[env] The JS smoke test (`web/test.mjs`) needs more memory than an 8 GB
Docker VM has.** Under emulation it is OOM-killed after "applying diffs
reproduces the image", on `main` and on the branch alike. Natively on the
Mac (Node 26) it passes all 81 checks. So the fixture is built in the
container (`web/fixture.sh`, with the target dir redirected) and the test
is run on the host.

## Stage 1: the core-wasm binding

**What changed.** The guest imports `structfs.read` and `structfs.write`
instead of `env.ll_read` and `env.ll_write`. A path crosses as one UTF-8
string with `/` between segments, instead of a list of `(pointer, length)`
pairs. Every call answers a status plus an eight-byte ret record, instead
of a 16- or 12-byte `result<…>` area. The host places answers through
`block_alloc(len)` instead of `cabi_realloc(0, 0, align, len)`. The
module exports spec 11's `manifest(ret) -> status` and `run() -> i32`
beside its own `zaqaru_*` exports. Both hosts (`crates/host/src/lib.rs`,
`web/zaqaru.js`) and `tools/evolution`'s import check moved with it.

The diff is small: `guest/src/wire.rs` went from 193 lines to 105, and the
host's import code got shorter. One shape for every answer is simpler than
the canonical ABI's tagged unions.

**Tests.** Host, guest and the 10 container tests (record/replay, restore,
step, stop, a published port) pass. `tools/evolution`'s 5 pass. The JS
smoke test passes 81/81, and the page's 90 unit tests pass.

**[featherweight] `run()` is a poor fit for a Block that already has a
turn loop.** It's three lines: `zaqaru_run(-1)` and unpack the status. But
it means every host that wants more than run-to-completion still has to
know the private `zaqaru_*` exports. This is ask 1 in the asks doc,
confirmed.

**[featherweight] Spec 11 says nothing about alignment for `block_alloc`.**
Nothing that crosses today needs more than byte alignment, so this is
harmless, but the binding should say so. We align to 8.

**[featherweight] The ret record for `manifest` is the guest's to fill,
but the binding's prose says "the host fills it by calling `block_alloc`".**
For `manifest` the bytes are static, and the guest just points the record
at them. We read that as allowed ("`manifest` fills the ret record"), but
the spec has the host fill the record in one place and the guest in
another. A JS host calling `manifest` also needs somewhere to put the
eight-byte record. Ours asks `block_alloc(8)` for it, which works only
because our arena is reset each turn. The binding should say where a host
gets the record from.

**[featherweight] Typed errors stop at our host.** The binding carries the
error taxonomy (`-1` not found, `-2` not wired, …), but our mount table
answers errors as plain strings, and the tape records them that way. So
every error crosses as `-9` (other) for now, and the kernel still picks
errnos from the syscall row. Carrying kinds through means a typed error
in `MountTable`, in the tape format, and in the JS mounts. That belongs
with stage 3, when the payloads change anyway. Note that featherweight's
own transcripts keep error kinds (`protocol::ErrorKind`).

**[featherweight] Path validation is the host's job, and we do only part
of it.** Spec 11 says the host validates the path grammar (UAX#31
identifiers or numerics) and answers `-7` for a malformed path. We check
for UTF-8 and empty segments only, which is what a prefix-routed mount
table needs. The full grammar lives in `structfs-path-validation`. Taking
that as a dependency for one check in a host that is "two imports and a
mount table" is a judgment call, so we've deferred it. Every path the
kernel sends is an ASCII constant, a number, or (for the server protocol)
a value that never crosses this boundary.

**[zaqaru] A guest path outside `/iso`.** `guest/src/boot.rs` writes
`zaqaru/progress` during a run toward an instant, and `web/zaqaru.js`
intercepts it before the mount table. Under featherweight that path is
unwired and would be refused. Stage 2 has to move it under a grant.

**[featherweight] The stage 1 module under the published `fw` (0.5.0, from
crates.io).** Run as a one-block assembly:
`{"assembly":"zaqaru","blocks":{"container":"module.wasm"},"public":"container"}`.

- **Memory.** With the default 64 MiB cap it fails at instantiation:
  "forcing trap when growing memory to 84738048 bytes". The module's
  *initial* memory is about 81 MiB (a 16 MiB transfer arena, the image,
  the guest's data). `--memory-limit 1G` gets past it. This is ask 4, and
  it bites before a single instruction runs: no zaqaru container can start
  under `fw` defaults.
- **Exports.** The core loader accepted the extra `zaqaru_*` exports
  without complaint, as hoped.
- **Paths.** With the limit raised, the container ran and exited 0 but
  printed nothing: stage 1 still wrote `iso/console/stdout`, which `fw`
  doesn't serve. That's expected; stage 2 fixes it.

## Stage 2: Isotope's path names

**What changed.**

| was | now |
|---|---|
| `iso/console/stdin` (read whole, at an offset) | `iso/console/rx/{max}` (a queue) |
| `iso/console/{stdout,stderr}` | `iso/console/{tx,err}` |
| `iso/time/realtime_ns` | `iso/time/now_unix_ns` |
| `iso/time/monotonic_ns` | `iso/time/monotonic` |
| `iso/config/{trace,bytecode}` | `config/{trace,bytecode}`, a grant |
| `iso/log/{statistics,timeline}` | `services/telemetry/{statistics,timeline}`, a grant |
| `zaqaru/progress` | `services/telemetry/progress` |

`iso/log/{error,debug}`, `iso/random/bytes/32`, `iso/shutdown/*`,
`iso/self/interface` and `iso/server/requests/pending` already had the
spec's names. `iso/net` stays until stage 4.

The kernel names live in one place (`crates/kernel/src/paths.rs`), so the
kernel change was small. The cost was in the hosts, the tests, the page
(`web/worker.js` reads the console and the timeline back by path) and the
docs. Eleven files outside the kernel carried a path literal.

**Tests.** All pass, apart from the two known GCC 14 failures. A new
kernel test checks that a short read takes only what the buffer holds and
leaves the rest of the queue for the next read. JS smoke test 81/81, page
unit tests 90/90, `tools/evolution` 5/5.

**[zaqaru] stdin was never wired.** No host, Rust or JS, mounted anything
at `iso/console/stdin`. Every container has always read end-of-input.
The old path read the *whole* input at an offset, a file pretending to be
a stream. The new one takes from a queue, which is how a real terminal
and featherweight's console behave. An absent answer from `rx` means
"nothing yet", and the kernel has no way to wait on the console, so it
still answers end-of-input. That's correct for every host we have, and
wrong for an interactive `fw` console. Waiting needs the kernel to watch
`iso/console/ready` like it watches the edge, which is real work.

**[zaqaru] The timeline is no longer echoed.** `zaqaru run --trace` used
to echo each timeline line to stderr, because the timeline lived under the
`iso/log` mount, which is teed for diagnostics. Telemetry is a quiet sink
now. Nobody read those lines, but it is a visible change.

**[featherweight] Spec 13's "suggested names" are just enough.** `config`
and `services/telemetry` both come from its list of suggested names, so
choosing them took no deliberation. What's missing is any schema for
them. Is telemetry a write-only append log? Records or text? We picked a
write-only append sink of text, which is what our host had already.

**[featherweight] The stage 2 module under `fw`, with `--memory-limit
1G`.** It now exits 126, zaqaru's "stopped on something unimplemented",
with no output and nothing written to the console or the log. The
transcript (`fw --record`) shows why, and it's all encoding:

- Every read comes back JSON-encoded, because our manifest declares
  `application/json`.
  - Time arrives as a JSON integer, which our decimal parser happens to
    accept.
  - `iso/server/requests/pending` is `[]`, which our JSON parser accepts.
  - `iso/shutdown/requested` is `false`. zaqaru treats *any* present
    answer as "stop", so the container thinks it was asked to shut down
    on its first slice.
  - `iso/random/bytes/32` is answered "found" with a `bytes` value. Spec
    04 says a JSON block should get a codec error here, so either the spec
    or the runtime is out of date. Either way, what crosses isn't 32 raw
    bytes.
- Unwired grants (`config/*`, `services/usb/*`) are refused with
  `permission_denied` and a clear message ("path is not wired into this
  namespace"). That's exactly what our kernel already expects of a
  missing mount.
- `iso/net/events` reads as **absent**, not refused. An `iso/` path the
  runtime doesn't serve is indistinguishable from one with nothing in it
  yet. For a guest probing capabilities that's a trap: zaqaru concluded it
  had a network edge that was merely quiet. The runtime should refuse an
  unknown `iso/` path (`not_found` or `invalid_path`) rather than answer
  absent.

So stage 3 is the one that makes `fw` work, not just a nicety.

## Stage 3: payloads in CBOR

**What changed.** The manifest declares `application/cbor`, in Value v1's
`structfs-cbor/1` profile. The kernel didn't change at all. Its stores
still speak raw bytes, and the translation lives at the boundary, in one
module (`crates/kernel/src/cbor.rs`) that both sides use:

- **Guest writes** are encoded by what their path carries
  (`crates/guest/src/abi.rs`, `encode`):
  - bytes for the console, `iso/net` and `services/usb`;
  - the JSON document the kernel built, transcoded into the CBOR value it
    spells, for `iso/self/interface` and Server Protocol responses;
  - an integer for `iso/shutdown/complete`;
  - text (or bytes, if it isn't UTF-8) for everything else.
- **Answers** are normalized into the kernel's raw convention, whatever
  shape they arrive in (`cbor::to_raw`):
  - bytes and text as their bytes;
  - an integer as decimal text;
  - a boolean as `1`/`0`;
  - null as absent;
  - an array or map as JSON text.

  So the kernel reads `fw`'s typed answers and our own hosts' raw ones the
  same way.
- **zaqaru's own hosts** keep their raw stores. At the import, they decode
  each write with the same `to_raw` and answer each read as a CBOR byte
  string (the Rust host depends on `zaqaru-kernel` for it, and the JS host
  has a port in `web/zaqaru.js` held to the same vectors by
  `web/cbor.test.mjs`).
  - Tapes and saved snapshots don't change: they hold raw answers, as
    before.

**[zaqaru] The exit status was never written.** `docs/architecture.md`,
`crates/host/src/lib.rs` and a comment in `syscall.rs` all said the status
"also arrives through the store at `/iso/shutdown/complete`". Nothing
wrote it; `paths::SHUTDOWN_COMPLETE` had no users. Every place a run can
end now goes through one `finish`, which writes it. Under `fw` this is
what decides the exit code.

**Tests.** The Rust suite passes (only the two known GCC 14 failures),
including the 10 container tests, which exercise the transcoded interface
and Server Protocol answers end to end. The CBOR module has 9 tests,
including the profile's own example documents. JS smoke test 81/81; page
unit tests 94/94 with the 4 new CBOR ones.

**[featherweight] It runs.** The fixture container (a static C program
that forks, pipes, and opens a missing file) under the published `fw`
0.5.0:

```
$ fw --memory-limit 1G run b.json
child said 13999993000000 and exited 4; 2 args
open of a missing file: failed
```

A program that returns 3 makes `fw` exit 3, the same as `zaqaru run`.
With `"config": {"container": {"trace": 1}}` in the assembly, the `config`
grant turns the syscall trace on, and each line arrives in `fw`'s log as
`[debug] container: [1] brk(…) = 84803584`. Unwired grants
(`services/telemetry/*`, `services/usb/*`) are refused with
`permission_denied`, and the kernel carries on, as it does when our own
hosts mount nothing there.

**[featherweight] `stdio` defaults to `null`, silently.** The first run
"succeeded" with no output at all. The block wrote its stdout correctly
(the transcript has the bytes), but an assembly's block gets
`stdio: null` unless it says `"stdio": "host"`. For `fw run` of a
one-block assembly whose public block writes to `iso/console/tx`, a
warning or a `host` default for the public block would have saved a
detour through `--record`.

**[featherweight] `fw --record --record-effects` is excellent for
this.** One transcript line per boundary operation, with the decoded
answer and the outcome, found both problems above in minutes. It's the
same idea as zaqaru's tape, with typed outcomes ours lacks.

**[featherweight / zaqaru] Logs are messages there and a stream here.**
The kernel writes newline-terminated lines to `iso/log/*`, because our
hosts concatenate writes into one stream. `fw` treats each write as a
message and adds its own line break, so the trace comes out double-spaced.
The fix is ours: strip the newline for `iso/log`, and have our hosts add
it back when they keep a stream. It's cosmetic, so not done yet.

**[featherweight] Reads of an unwired `iso/net` are answered absent, not
refused.** As in stage 2: the kernel polls `iso/net/events` every slice,
`fw` answers "nothing yet" each time, and the kernel believes it has a
quiet network edge. Stage 4 moves the network to `services/network`,
which is refused properly when it isn't granted.

**[featherweight] Ask 5 (raw bytes), revisited.** The per-path shape table
in `encode` is the cost of one format per Block. It is small (four rules)
and it lives at the boundary, so it hasn't spread into the kernel. A
per-subtree format declaration would make it unnecessary, but now that
it exists, this is a minor ask, not a blocker.

**[zaqaru] Floats differ by host.** A float inside a Server Protocol
answer is rendered by Rust's `Display` on one host and JS's `String` on
the other (`1e21` vs `1000000000000000000000`). Nothing the kernel serves
contains a float today.

## Stage 4: the network as `services/network`

**What changed.** The edge used zaqaru's own protocol at `iso/net`:

- `listen <port>`;
- an `events` stream of lines (`open c port peer`, `data c`, `eof c`);
- `wait/{ms}`;
- `conn/{c}/rx/{room}`, `conn/{c}/tx`;
- `conn/{c}/ctl` with `shutdown` or `close`.

It is now the inbound-TCP part of spec 15's `structfs.network`, granted
at `services/network`:

- `tcp/listen` with `{"port": p}`;
- the readiness lens `tcp/ready`;
- `tcp/listeners/{id}/local` and `/accept`, which answers a Reference
  `{"path": ".../tcp/conns/{c}"}`;
- `tcp/conns/{c}/remote`, `/rx/{max}`, `/tx` and `/interest`;
- a null written to `tcp/conns/{c}/shutdown` to half-close, or to
  `tcp/conns/{c}` to close.

The kernel's edge pump (`crates/kernel/src/socket.rs`) was rewritten to
match, with a small JSON reader (`crates/kernel/src/json.rs`) for the
lens. Both hosts' edge stores (`crates/host/src/net.rs`, `Edge` in
`web/zaqaru.js`) serve the same subset, from real TCP and from the page
respectively. The page-facing `Edge` API (`open`, `request`, `reachable`,
save/load) didn't change, so `web/virtual-*.mjs` and the worker didn't
either.

**Tests.** Rust suite passes, including both real-TCP container tests (a
published port, and a half-close reaching the host). JS smoke test 81/81,
including its edge server. Page unit tests 94/94.
`web/test-virtual-network.mjs` (which drove the old paths directly and
isn't in `just test`) is ported and passes 9/9.

**[featherweight] It serves TCP.** The fixture's C server (listen on
8080, answer one connection with `pong`, exit), baked and run as a Block
granted `$net`:

```
{"assembly":"z","imports":{"net":"structfs.network"},
 "blocks":{"server":{"artifact":"server.wasm","stdio":"host"}},
 "public":"server","wiring":["server:/services/network -> $net"]}

$ fw --memory-limit 1G -p 18080:8080 run net.json
listening on 8080
read 5: ping
```

A Python client on the host connected to 18080, sent `ping`, got `pong`,
and `fw` exited 0. Every operation in the session log is one we expected:
listen, the lens, `local`, `accept`, `remote`, `rx`, `tx`, `interest`,
close.

**[featherweight] An unknown path under a profile is answered absent,
not refused.** `tcp/ready/wait/{ms}` (our extension, below) isn't in
spec 15, and `structfs-net` answers it **absent** rather than
`not_found`. The kernel took absent as "nothing ready yet", never read
the lens, and spun: 454,833 wait reads in the first run, and the
connection never accepted. It's the same shape as `iso/net` in stage 2. A
store that answers absent for a path it doesn't serve makes "nothing yet"
and "no such thing" indistinguishable, and every consuming or polling
read becomes a potential busy loop. The kernel now treats any answer
other than *present* to the timed wait as "unsupported". Our hosts always
answer it present, with `{}` when there's nothing. But the robust fix is
upstream: answer `not_found` for paths outside a profile's templates.

**[featherweight] There is no readiness wait with a deadline.**
`tcp/ready/wait` parks until something is listed, with no bound. The
kernel always has a bound: a timer to fire, a shutdown to notice, a board
to step. The spec's answer is to arm a watch on `tcp/ready/wait` and one
on `iso/time/after/{ms}`, then park on the mailbox (`iso/server/requests`).
But watches are refused under `Determinism::Simulation`, and the mailbox
is where the kernel's debugger requests arrive, so it would have to tell
events from requests in the same queue. What we did instead:

- zaqaru's hosts serve `tcp/ready/wait/{ms}`;
- against a network without it, the kernel sleeps on
  `iso/time/after/{min(ms, 20)}` and then looks at `tcp/ready`, so a
  wakeup can be up to 20 ms late.

Under `fw` that's 9 sleeps and 11 lens reads for the whole ping/pong run,
which is fine. A real deadline on readiness (`tcp/ready/wait/{ms}`, or a
`deadline` on the read) would remove both the extension and the latency.
This belongs in the asks doc.

**[featherweight] The lens is level-triggered, so the kernel has to say
`interest`.** A connection is listed as long as it has something to read,
*including* its end of file. Once the kernel has read EOF, or while the
guest's ring is full, or while a connection waits for a guest listener,
the kernel writes `interest: "none"` so the lens stops listing it, and
`"read"` again when it can take more. Without that, a wait returns at once
forever. The spec says this ("a Block that cannot act on one … writes its
`interest`"), and it works, but it's easy to miss: a level-triggered lens
plus EOF is a busy loop by default.

**[featherweight] `tx` is all-or-nothing, so the kernel peeks.**
`structfs-net` takes a whole chunk or refuses it, with room bounded at
64 KiB per direction. The old host took everything. The kernel now peeks
at its ring, offers the bytes, and takes them out only once they're
accepted, so a full send buffer leaves them where the guest's own
backpressure can see them. **Known gap:** a guest that closes a
connection with more queued than the network has room for loses the
excess. The old host never refused, so this couldn't happen before.
Draining before the close needs the kernel to defer the close until the
ring empties, which it can't do without a deadline-bounded wait (see
above).

**[featherweight] Learning the listener's number without the write's
answer.** `tcp/listen` answers its number (`tcp/listeners/{id}`) in the
write's result path, but zaqaru's tape records reads, not write answers.
So the kernel ignores it, and learns each listener's number from the lens
the first time it has a connection pending, reading
`tcp/listeners/{id}/local` once for its port. featherweight's transcripts
*do* record write answers (`["wrote", "…"]`), which is one more reason to
move to them (ask 6).

**[zaqaru] Local demo state doesn't survive the branch.** Saved
snapshots (`web/preboot.mjs`) and tapes hold the old paths, and a replay
diverges at the first renamed read, loudly, as designed. Nothing like
that is committed; the demos rebuild them. But anyone with a locally
built demo has to rebuild it.

## Stage 5: a `WasmBlockDriver`

**What changed in the plan.** Stage 5 was meant to make a container
runnable by `fw` at all. Stages 1–4 already did that: the core loader
runs a container through spec 11's `run()`. So this stage became the
other half of the original question, featherweight *from crates.io* as a
dependency. A new crate, `crates/featherweight` (`zaqaru-featherweight`),
depends on `featherweight-runtime = "0.5.0"`, `structfs-core-store` and
`structfs-serde-store` from crates.io and nothing from the local checkout.

It's a `WasmBlockDriver` that runs a container the way zaqaru's own hosts
do, through `zaqaru_run` and 20M instructions at a time, rather than one
`run()` call. Between turns:

- a cancelled run stops cleanly, rather than at an epoch trap mid-syscall;
- the run's cost goes into the runtime's `ExecutionMeter` in its own
  unit (`retired`, `"x86 instructions"`, and `turns`), read from the
  statistics line the container writes;
- and memory is capped at 4 GiB rather than the core binding's 64 MiB, so
  no `--memory-limit` is needed.

**Tests.** `crates/featherweight/tests/block.rs` bakes a static C program
that forks, pipes, opens a missing file and exits 7, registers it with
`RuntimeConfig::register_artifact`, and runs it as the public Block of an
assembly through `Runtime::instantiate_async`. Checked:

- stdout through a `ScriptedStdio`;
- the exit code 7;
- the `Stopped` state;
- the `retired` and `turns` counters;
- a peak linear memory above 64 MiB.

It passes in 2.2 s.

**[featherweight] The adapter story holds up.** A driver is about 350
lines. `adapter::configure_engine`, `start_ticker`, `store_limits` and
`arm_store` did what the README says. `featherweight_runtime::blocking` is
one line, and `register_artifact` plus an `"artifact": "zaqaru:program"`
in the assembly is all the wiring there is. The re-exported Wasmtime
meant one engine release in the tree: `cargo tree` shows a single
`wasmtime v48.0.1` shared by `featherweight-runtime` and `zaqaru-host`.

**[featherweight] The core binding's imports aren't public, so every
driver rewrites them.** The `structfs.read`/`write` bodies (path parsing,
status mapping, `block_alloc` delivery, transfer limits) live in
`core_wasm/imports.rs` as `pub(super)`. A driver that wants the core
binding's ABI with its own run loop has to rewrite them. We did, in about
100 lines, and we will drift from upstream's checks (the 64 MiB transfer
cap, the import-time `check_host`, `sample_caller`). A public
`core_wasm::add_to_linker(&mut Linker<T>, |&mut T| -> (&mut Namespace,
&Codec, &Format))` would let a driver take the binding and change only
the loop. That's a small, high-leverage ask.

**[featherweight] `Namespace::write` takes a raw record and then refuses
it.** Passing `Record::raw(bytes, application/cbor)` to the namespace
fails with `UnsupportedFormat(Format("application/cbor"))` on every
write: the console, the log, the shutdown. But CBOR *is* supported:
`MultiCodec::standard()` has it. The stores beneath the namespace take
values, and the core binding decodes before it writes ("Stores receive
Values; the boundary carries bytes", `core_wasm/imports.rs`). The fix in
the driver is one `codec.decode`. But the error names the wrong problem,
and since `Record::Raw` exists so bytes can be forwarded without parsing,
a namespace that can't forward them should decode them or say why not.

**[featherweight] Ask 7 (lean host) is weaker than we thought.**
`zaqaru-featherweight` pulls 135 crates, and `zaqaru-host` pulls 147.
`featherweight-runtime` builds Wasmtime without default features, while
our host takes Wasmtime's defaults. What featherweight adds is tokio,
chrono, rand, tracing, crossterm, serde_norway and the structfs crates.
That's real but not heavy, and most of the weight was always Wasmtime.
The ask stands for the *JS* host (unpublished), and as a synchronous API
for an embedder that has no executor. The dependency weight alone is not
a reason to keep `crates/host`.

**[zaqaru] What the driver can't do yet.** It runs turns, but the runtime
offers no way to ask it for a checkpoint, a restore or an inspection
between them (asks 1–3). zaqaru's debugger still needs `crates/host` and
`web/zaqaru.js`. The driver is where those would go once the runtime has
an interface to reach them through.

## A real workload: the Django demo under `fw`

The `hello-django` image (nginx in front of gunicorn and Django, the
repo's own demo), baked from `docker save` into a 76 MB module and run as
one Block granted `$net`, with nothing changed for featherweight:

```
$ fw --memory-limit 2G -p 18081:80 run dj.json
$ curl -D - http://127.0.0.1:18081/
HTTP/1.1 200 OK
Server: nginx/1.26.3
...
<h1>Hello, world!</h1>
```

The first 200 arrived 30 s after start, under x86 emulation in Docker on
an arm64 Mac. Eight concurrent requests then all returned 200. nginx's
access log and gunicorn's log came through `fw`'s console. Every
connection was keepalive through nginx, accepted from the lens and
closed by the client, so the stage 4 edge handles a real proxy's traffic,
not just one ping.

**[featherweight] SIGTERM ends `fw` without asking the Block to stop.**
`fw`'s signal thread (`exit_on_signals` in `featherweight/src/main.rs`)
flushes the console, restores the terminal and dies of the signal. It
never requests an assembly shutdown, so `iso/shutdown/requested` never
reads true and the container's init never gets its SIGTERM. gunicorn and
nginx are cut off mid-flight, with no "Handling signal: term" and no
graceful exit. `zaqaru run` turns Ctrl-C into the container's own SIGTERM,
which is what `docker stop` does and what an init script is written for.
`fw` has the machinery (`assembly.shutdown(timeout)` requests a graceful
exit and then escalates). The ask is that the first SIGTERM/SIGINT use
it, and only a second one, or the deadline, kill.

**[env] A harness bug worth not repeating.** The script's bare `wait`
(after eight backgrounded curls) also waited on the backgrounded `fw`, so
the run sat for minutes until SIGTERM was sent by hand. It was not a hang
in either project.

## The other demos: Hubris, Doom and Jupyter

The stages above were checked against the test suites, a C program, a TCP
server and Django. The repo's other three demos had not been run on the
branch, so they were run after the fact.

None of the three images depends on code the branch changed. The board
benches carry `zaqaru-m0`, which is `crates/armv6m`, and the branch doesn't
touch it. The Jupyter image is stock Python. So the images already built
from `main` (`zaqaru-hubris-bench`, `zaqaru-doom-bench`, `zaqaru-jupyter`)
were `docker save`d and baked with the branch's `zaqaru`. Everything a
module does with the store comes from the guest and kernel linked in at
bake time.

| Demo | Check | Result |
|---|---|---|
| Hubris | `demo/hubris/check.mjs` (Node) | pass. Port 80 greets; `humility tasks` lists 24 tasks through the kernel's probe, 2.7 billion instructions, 16 s |
| Hubris | `demo/hubris/replay.mjs` (Node) | pass. From each of 3 checkpoints, about 1,850 board reads, all identical to the live run; 12 of 12 seeks land on exactly the instant asked for |
| Hubris | `demo/hubris/idle.mjs` (Node) | pass. 300,000 idle turns |
| Hubris | under `fw`, `-p 80 -p 3333` | pass. Greets in 3 s; `humility tasks` in 58 s; the board's GDB server answers `?` and `monitor advance 10ms` |
| Doom | `demo/doom/check.mjs` (Node, 30 s) | pass. A new game from the menu; 978 frames shown, the board at 93% of real time |
| Doom | under `fw`, `-p 80` | runs. Greets in 2 s; keys are typed through the door; the board's summary reads 17.2 s simulated after 40 s with no faults. The panel cannot be seen (below) |
| Jupyter | `web/preboot.mjs` then `web/check-jupyter.mjs` (Node) | pass. Booted to listening and snapshotted in 156 s (16 billion instructions). From the snapshot: kernel_info, `1 + 1` = 2, file save and read, session shutdown |
| Jupyter | under `fw`, `-p 8888` | pass. A cold boot answers `/api` after 276 s; then the same sequence as the Node check, over a real WebSocket |

`fw` times are under amd64 emulation in Docker on the Mac, and the Node
times are native. They are not comparable with each other.

The Hubris replay is the strongest check here. It restores a checkpoint
and replays the tape. Every read answer on the tape now crosses the
CBOR translation of stage 3, so a byte of drift anywhere in that path
would show up as a board that differs.

**[zaqaru] Two renames that stage 2 missed, found by reading the demo
checks.**

- `web/virtual-runtime.mjs` (`inspect()`) and `web/check-jupyter.mjs` (its
  failure path) still read stderr at `iso/console/stderr`. The
  `iso/console/err` leaf answers absent there, so the virtual demos'
  stderr pane would have shown nothing, and a failing Jupyter check would
  have printed nothing. Neither path is exercised by a passing test,
  which is how they survived.
- `web/filters.js` `pathGroup` stops at three segments. That was enough
  for `iso/net/conn`, but it cuts every `services/network/tcp/...` path
  down to `services/network/tcp`. So the debugger's path filter lumped
  connections, listeners and the readiness lens together. Stage 4 changed
  the function's comment to name `services/network/tcp/conns` but left
  the code alone. `web/filters.test.mjs` didn't catch it, because its data
  was still `iso/net/conn/7/data`. Moving the test data to the new paths
  made the test fail, and raising the cap to four fixed it.

The lesson is that a rename has to move the test data too. Data that
still uses old names keeps testing the old shape. All three are fixed on
the branch, along with a comment in `demo/hello-django/replay.sh`.

**[featherweight] A board's display has nowhere to go under `fw`.** Doom
draws to the emulated LTDC panel. The page and `check.mjs` read it with
`container.value("board")`, which is one of the debugger's own exports,
not the store. Under `fw` the game runs and takes keys, but its picture
cannot be seen. The door's `board` summary has no display line to count
frames from. This is the same gap as asks 1–3, from the other side: an
observation channel the Block offers, which isn't a path in its
namespace. Adding a framebuffer path to the store would work around it
for Doom. It wouldn't help the debugger in general.

**[zaqaru] A psutil traceback when the kernel shuts down, seen only under
`fw`.** When the Jupyter session is deleted, ipykernel's
`_progressively_terminate_all_children` calls `psutil.Process()`, which
raises `NoSuchProcess (pid=3)`. That means zaqaru's `/proc` is missing
something psutil reads for its own process. The traceback is visible
under `fw` because `fw` shows the guest's stderr, while the Node check
discards it unless the check fails. It doesn't change the outcome: the
session is deleted with a 204. It comes from `/proc`, which the branch
doesn't touch, so it probably predates the migration. That hasn't been
checked against `main`.

## Where this leaves things

All five stages are on `featherweight-migration`, one commit each. The
Rust suite, the JS smoke test, the page's unit tests and the virtual
network test pass, apart from the two GCC 14 fixture failures that predate
the branch.

A zaqaru container now:

- speaks spec 11's core-wasm binding;
- uses spec 04/09 paths, and grants for everything outside `iso/`;
- declares and speaks CBOR;
- reaches the network through spec 15;
- runs, unmodified, under the published `fw` 0.5.0: a C program, a TCP
  server on a published port, the Django demo, Jupyter (a notebook
  kernel driven over a WebSocket), and the Hubris bench (its terminal
  and the board's GDB server). Doom runs but can't be seen;
- and runs as a Block inside an embedder through `featherweight-runtime`
  from crates.io, a turn at a time, via `zaqaru-featherweight`.

What hasn't moved, and why:

- **`crates/host` and `web/zaqaru.js` stay.** They hold the debugger's
  step, stop, snapshot, restore and inspect, which featherweight has no
  interface for (asks 1–3).
- **zaqaru's tape stays.** featherweight's transcripts don't carry a
  block-supplied clock or an engine key (ask 6), and the debugger seeks by
  retired instructions.
- **Interactive stdin** answers end-of-input when `rx` says "nothing
  yet". The kernel can't wait on the console.

Default settings that still trip up `fw`:

- the 64 MiB memory cap (a container needs `--memory-limit`);
- `stdio: null` on an unspecified block;
- SIGTERM killing rather than stopping.

Two featherweight behaviours made zaqaru spin:

- unknown paths answered absent rather than refused;
- no deadline on readiness waits.

The asks doc has been updated with what this log found.
