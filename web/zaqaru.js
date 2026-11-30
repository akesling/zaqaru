// The host side of a zaqaru container, in JavaScript: the two imports the
// module needs, the mount table behind them, a tape to replay from, and
// snapshot and restore. An ES module with no dependencies, so the same code
// runs a container in a browser Worker and under Node for the smoke test.
//
// Every store can also `save()` its state as plain JSON and be rebuilt from
// it, which is how a booted container is written to a file and started from
// later (see `snapshot.js` and `preboot.mjs`).
//
// The wire shapes are Isotope's core-wasm binding (spec 11), as
// `crates/guest/src/wire.rs` states them and `crates/host/src/lib.rs` writes
// them: the imports are `structfs.read` and `structfs.write`; a path is its
// segments joined with `/`, as UTF-8; each call answers a status — 0 ok, 1
// absent, negative an error — and fills an eight-byte ret record with the
// `(pointer, length)` of what it placed. Bytes handed to the guest are
// placed by calling its own `block_alloc`; an empty answer places nothing.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const strict = new TextDecoder("utf-8", { fatal: true });

export const KIND = { RUNNING: 0, IDLE: 1, FINISHED: 2, STOPPED: 3 };

/// The binding's statuses that the host answers (spec 11, *Status codes*).
/// The mounts answer errors as messages and nothing more, so every error
/// crosses as "other".
const STATUS = { OK: 0, ABSENT: 1, INVALID_PATH: -7, OTHER: -9, INVALID_ARGUMENT: -10 };

// Payloads cross in CBOR (StructFS Value v1's `structfs-cbor/1`), as the
// container's manifest declares, and the stores here are raw — the same
// split, and the same translation, as `crates/kernel/src/cbor.rs`: a raw
// answer crosses as CBOR bytes, and a value written is turned into raw
// bytes — bytes and text as themselves, an integer as decimal text, a
// boolean as 1 or 0, null as nothing, and an array or map as JSON text with
// any bytes in it as base64.

/// Raw bytes as a CBOR byte string.
export function cborBytes(data) {
  const length = data.length;
  let header;
  if (length < 24) header = [0x40 | length];
  else if (length < 0x100) header = [0x58, length];
  else if (length < 0x10000) header = [0x59, length >>> 8, length & 0xff];
  else header = [0x5a, length >>> 24, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff];
  const out = new Uint8Array(header.length + length);
  out.set(header);
  out.set(data, header.length);
  return out;
}

/// One CBOR item as the stores' raw bytes, or null for a CBOR null. Throws
/// on anything the profile refuses.
export function cborToRaw(cbor) {
  const reader = new CborReader(cbor);
  const first = cbor[0];
  let raw;
  if (first === 0xf6) {
    reader.at = 1;
    raw = null;
  } else if (first === 0xf4 || first === 0xf5) {
    reader.at = 1;
    raw = bytes(first === 0xf5 ? "1" : "0");
  } else {
    const major = first >> 5;
    if (major === 2 || major === 3) {
      const length = Number(reader.argument());
      raw = reader.take(length);
      if (major === 3) strict.decode(raw);
    } else if (major === 0 || major === 1) {
      raw = bytes(String(reader.integer()));
    } else {
      raw = bytes(reader.json(0));
    }
  }
  if (reader.at !== cbor.length) throw "trailing bytes after the CBOR item";
  return raw;
}

class CborReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.at = 0;
  }
  take(length) {
    if (this.at + length > this.bytes.length) throw "a CBOR item longer than what holds it";
    const taken = this.bytes.subarray(this.at, this.at + length);
    this.at += length;
    return taken;
  }
  /// A head's argument, as a BigInt; the major type is the caller's.
  argument() {
    const low = this.take(1)[0] & 0x1f;
    if (low < 24) return BigInt(low);
    const width = { 24: 1, 25: 2, 26: 4, 27: 8 }[low];
    if (width === undefined) throw low === 31 ? "an indefinite length, which the profile refuses" : "a reserved CBOR argument width";
    let value = 0n;
    for (const byte of this.take(width)) value = (value << 8n) | BigInt(byte);
    return value;
  }
  integer() {
    const major = this.bytes[this.at] >> 5;
    const argument = this.argument();
    if (major === 0) return argument;
    if (argument > 0x7fffffffffffffffn) throw "a negative integer below the profile's range";
    return -1n - argument;
  }
  float() {
    const first = this.take(1)[0];
    if (first === 0xfb) return this.view.getFloat64(this.take(8).byteOffset - this.bytes.byteOffset);
    if (first === 0xfa) return this.view.getFloat32(this.take(4).byteOffset - this.bytes.byteOffset);
    if (first === 0xf9) {
      const bits = this.view.getUint16(this.take(2).byteOffset - this.bytes.byteOffset);
      const sign = bits & 0x8000 ? -1 : 1, exponent = (bits >> 10) & 0x1f, fraction = bits & 0x3ff;
      if (exponent === 0) return sign * fraction * 2 ** -24;
      if (exponent === 31) return fraction ? NaN : sign * Infinity;
      return sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
    }
    throw "a CBOR simple value the profile does not allow";
  }
  /// One item, rendered as JSON text.
  json(depth) {
    if (depth > 64) throw "CBOR nested deeper than the boundary follows";
    const first = this.bytes[this.at];
    if (first === undefined) throw "CBOR that ends early";
    if (first === 0xf4 || first === 0xf5 || first === 0xf6) {
      this.at++;
      return first === 0xf4 ? "false" : first === 0xf5 ? "true" : "null";
    }
    const major = first >> 5;
    if (major === 7) {
      const value = this.float();
      return Number.isFinite(value) ? String(value) : "null";
    }
    if (major === 6) throw "a CBOR tag, which the profile refuses";
    if (major === 0 || major === 1) return String(this.integer());
    const argument = Number(this.argument());
    if (major === 2) return JSON.stringify(toBase64(this.take(argument)));
    if (major === 3) return JSON.stringify(strict.decode(this.take(argument)));
    const parts = [];
    for (let i = 0; i < argument; i++) {
      if (major === 4) {
        parts.push(this.json(depth + 1));
        continue;
      }
      if (this.bytes[this.at] >> 5 !== 3) throw "a map key that is not text";
      const key = strict.decode(this.take(Number(this.argument())));
      parts.push(`${JSON.stringify(key)}:${this.json(depth + 1)}`);
    }
    return major === 4 ? `[${parts.join(",")}]` : `{${parts.join(",")}}`;
  }
}

export function text(bytes) {
  return decoder.decode(bytes);
}

export function bytes(string) {
  return encoder.encode(string);
}

function key(path) {
  return path.map((segment) => text(segment)).join("/");
}

function segmentsOf(path) {
  return path.map((segment) => (typeof segment === "string" ? bytes(segment) : segment));
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function samePath(a, b) {
  return a.length === b.length && a.every((segment, i) => sameBytes(segment, b[i]));
}

/// Bytes as base64 and back, for state saved as JSON.
export function toBase64(data) {
  let binary = "";
  for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode.apply(null, data.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(string) {
  const binary = atob(string);
  const data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
  return data;
}

// ---- stores -----------------------------------------------------------------
//
// A store answers `read(path) -> Uint8Array | null` (null: nothing at that
// path) or throws a string (the store failed), and `write(path, data) ->
// path`. `snapshot()` copies its state, or returns null for state that
// cannot be copied.

/// Keeps every write and hands it back on read: the console, the log.
export class Sink {
  constructor(entries = new Map(), echo = null) {
    this.entries = entries;
    this.echo = echo;
  }
  read(path) {
    const held = this.entries.get(key(path));
    return held ? held.slice() : null;
  }
  write(path, data) {
    const k = key(path);
    const held = this.entries.get(k) ?? new Uint8Array(0);
    const joined = new Uint8Array(held.length + data.length);
    joined.set(held);
    joined.set(data, held.length);
    this.entries.set(k, joined);
    if (this.echo) this.echo(path, data);
    return path;
  }
  place(path, data) {
    this.entries.set(key(segmentsOf(path)), data);
  }
  snapshot() {
    return new Sink(new Map([...this.entries].map(([k, v]) => [k, v.slice()])), this.echo);
  }
  save() {
    return { kind: "sink", entries: [...this.entries].map(([k, v]) => [k, toBase64(v)]) };
  }
  static load(saved, echo = null) {
    return new Sink(new Map(saved.entries.map(([k, v]) => [k, fromBase64(v)])), echo);
  }
}

/// The host's clocks, as nanoseconds in decimal text.
export class Clock {
  constructor(started = performance.now()) {
    this.started = started;
  }
  read(path) {
    const last = text(path[path.length - 1]);
    if (last === "now_unix_ns") return bytes(String(BigInt(Date.now()) * 1000000n));
    if (last === "monotonic") return bytes(String(BigInt(Math.round((performance.now() - this.started) * 1e6))));
    return null;
  }
  write(path) {
    throw `${key(path)} is not writable`;
  }
  snapshot() {
    return new Clock(this.started);
  }
  /// The monotonic reading, so a container started from a file sees its
  /// clock continue from where it was rather than run backwards.
  save() {
    return { kind: "clock", monotonicMs: performance.now() - this.started };
  }
  static load(saved) {
    return new Clock(performance.now() - saved.monotonicMs);
  }
}

/// `/iso/shutdown`: whether the host asked the container to stop.
export class Shutdown {
  constructor(requested = false) {
    this.requested = requested;
    this.complete = null;
  }
  read(path) {
    if (text(path[path.length - 1]) === "requested") return this.requested ? bytes("1") : null;
    return null;
  }
  write(path, data) {
    if (text(path[path.length - 1]) === "complete") this.complete = text(data);
    return path;
  }
  snapshot() {
    const copy = new Shutdown(this.requested);
    copy.complete = this.complete;
    return copy;
  }
  save() {
    return { kind: "shutdown", requested: this.requested, complete: this.complete };
  }
  static load(saved) {
    const shutdown = new Shutdown(saved.requested);
    shutdown.complete = saved.complete;
    return shutdown;
  }
}

/// The runtime half of the isotope Server Protocol: the queue the host's
/// reads of the container's store wait in, and the Responses the kernel
/// writes back. Shared between a container and its snapshots, which is fine:
/// between turns the queue is empty.
export class Server {
  constructor() {
    this.next = 0;
    this.pending = [];
    this.responses = new Map();
  }
  /// Queues a read of `path`, or — with `data`, a string — a write.
  ask(path, data) {
    const id = this.next++;
    this.pending.push({ id, path, data });
    return id;
  }
  answer(id) {
    const held = this.responses.get(id);
    this.responses.delete(id);
    return held;
  }
  read(path) {
    const [, , what, which] = path.map((s) => text(s));
    if (what === "requests" && which === "pending") {
      const batch = this.pending.map(
        ({ id, path, data }) =>
          `{"op":${data === undefined ? '"read"' : '"write"'},"path":${JSON.stringify(path)},"data":${data === undefined ? "null" : JSON.stringify(data)},"respond_to":"/iso/server/responses/${id}"}`,
      );
      this.pending = [];
      return bytes(`[${batch.join(",")}]`);
    }
    if (what === "responses") {
      const held = this.responses.get(Number(which));
      return held ? held.slice() : null;
    }
    return null;
  }
  write(path, data) {
    const [, , what, which] = path.map((s) => text(s));
    if (what !== "responses") throw `${key(path)} is not writable`;
    this.responses.set(Number(which), data.slice());
    return path;
  }
  snapshot() {
    return this;
  }
  save() {
    return { kind: "server" };
  }
}

/// `services/network`, with the page as the only peer: the part of
/// Isotope's network profile (spec 15) the wasmtime host serves from real
/// TCP, served instead to requests made by JavaScript.
///
/// The guest listens by writing `{"port": p}` to `tcp/listen`, which only a
/// published port answers; it reads the readiness lens `tcp/ready` (or
/// `tcp/ready/wait/{ms}`, which here cannot wait and answers what there
/// is) for listeners with a connection pending and connections with bytes
/// or an end to read; it accepts with `tcp/listeners/{id}/accept`, pulls
/// bytes with `tcp/conns/{c}/rx/{max}`, pushes them with `tcp/conns/{c}/tx`,
/// and ends with a null written to `tcp/conns/{c}/shutdown` or
/// `tcp/conns/{c}`. A request from the page is one connection whose whole
/// request is already in; its promise resolves with everything the guest
/// sent when the guest ends the connection. The client's side stays open
/// until then, as a browser's or curl's would: nginx treats a client that
/// half-closes while its request is being proxied as one that went away,
/// and answers nothing. (A test may ask for the half-close with
/// `halfClose`.) A request to a published port the guest has not listened
/// on yet waits, as a client retrying a connection would, and connects the
/// moment the guest listens.
///
/// Shared, not copied, by a snapshot: the edge is the world, and a
/// container restored from a checkpoint replays the world's answers from
/// the recording rather than asking the edge again.
export class Edge {
  constructor(published = []) {
    this.published = new Set(published);
    this.listening = new Set();
    this.listeners = []; // by number: { port, pending: [connection ids] }
    this.connections = [];
    this.waiting = []; // requests to ports not yet listened on
    this.first = 0; // the id of connections[0]: ids continue across a save
  }
  publish(port) {
    this.published.add(port);
  }
  /// Whether the guest has listened on a published port.
  reachable(port) {
    return this.listening.has(port);
  }
  /// Sends `request` to a guest listener on `port`, as one connection that
  /// then half-closes. Resolves with the guest's response when it ends the
  /// connection, or rejects if the port is not reachable.
  request(port, request, { halfClose = false } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.published.has(port)) return reject(`port ${port} is not published`);
      if (this.listening.has(port)) this.connect(port, request, resolve, halfClose);
      else this.waiting.push({ port, request, resolve, halfClose });
    });
  }
  /// Opens a connection to `port` that stays open: a terminal's, or a
  /// browser-side peer's. What the guest writes reaches `onData` as it is
  /// written, and `onClose` is told once, when the guest closes; both run
  /// outside the Wasm import, so a consumer cannot re-enter the guest while
  /// it writes bytes. Answers a handle whose `send(bytes)` delivers more to
  /// the guest and whose `close()` is the page's end of file. A published
  /// port not yet listened on keeps the connection waiting, and what is
  /// sent waits with it.
  open(port, { onData = () => {}, onClose = () => {} } = {}) {
    if (!this.published.has(port)) throw new Error(`port ${port} is not reachable`);
    const connection = { id: null, incoming: new Uint8Array(0), outgoing: [], closed: false, ended: false, interested: true, onData, onClose };
    const start = () => this.arrive(port, connection);
    if (this.listening.has(port)) start();
    else this.waiting.push({ port, start });
    return {
      send: (data) => {
        if (connection.closed || connection.ended) throw new Error("connection is closed");
        if (connection.incoming.length + data.length > 64 * 1024 * 1024) throw new Error("connection input exceeds 64 MiB");
        const joined = new Uint8Array(connection.incoming.length + data.length);
        joined.set(connection.incoming);
        joined.set(data, connection.incoming.length);
        connection.incoming = joined;
      },
      close: () => {
        connection.ended = true;
      },
    };
  }
  connect(port, request, resolve, halfClose) {
    this.arrive(port, { incoming: request.slice(), outgoing: [], resolve, closed: false, ended: halfClose, interested: true });
  }
  /// A connection reaches the listener on `port`, to be accepted.
  arrive(port, connection) {
    connection.id = this.first + this.connections.length;
    this.connections.push(connection);
    this.listeners.find((listener) => listener.port === port).pending.push(connection.id);
  }
  connection(id) {
    return this.connections[Number(id) - this.first];
  }
  /// The readiness lens, as JSON text.
  ready() {
    const listeners = {};
    this.listeners.forEach((listener, id) => {
      if (listener.pending.length) listeners[id] = { pending: listener.pending.length, state: "listening" };
    });
    const conns = {};
    this.connections.forEach((connection, index) => {
      if (connection.closed || !connection.interested) return;
      if (!connection.incoming.length && !connection.ended) return;
      conns[this.first + index] = { readable: connection.incoming.length, room: 1 << 20, state: connection.ended ? "eof" : "open" };
    });
    return bytes(JSON.stringify({ conns, listeners }));
  }
  read(path) {
    const words = path.slice(2).map((s) => text(s));
    const [protocol, what, which, leaf, max] = words;
    if (protocol !== "tcp") return null;
    if (what === "ready") return this.ready();
    if (what === "listeners") {
      const listener = this.listeners[Number(which)];
      if (!listener) throw "no such listener";
      if (leaf === "local") return bytes(`0.0.0.0:${listener.port}`);
      if (leaf === "accept") {
        const id = listener.pending.shift();
        return id === undefined ? null : bytes(JSON.stringify({ path: `services/network/tcp/conns/${id}` }));
      }
      return null;
    }
    if (what === "conns") {
      const connection = this.connection(which);
      if (!connection) throw "a connection that is not open";
      if (leaf === "remote") return bytes(`127.0.0.1:${40000 + Number(which)}`);
      if (leaf === "rx") {
        if (!connection.incoming.length && !connection.ended) return null;
        const taken = Math.min(Number(max) || 0, connection.incoming.length);
        const given = connection.incoming.slice(0, taken);
        connection.incoming = connection.incoming.slice(taken);
        return given;
      }
    }
    return null;
  }
  write(path, data) {
    const [protocol, what, which, leaf] = path.slice(2).map((s) => text(s));
    if (protocol === "tcp" && what === "listen") {
      const port = Number(JSON.parse(text(data)).port);
      if (!this.published.has(port)) throw `port ${port} is not published`;
      if (this.listening.has(port)) throw `port ${port} is already listened on`;
      this.listening.add(port);
      this.listeners.push({ port, pending: [] });
      const arrived = this.waiting.filter((w) => w.port === port);
      this.waiting = this.waiting.filter((w) => w.port !== port);
      for (const waiting of arrived) {
        if (waiting.start) waiting.start();
        else this.connect(port, waiting.request, waiting.resolve, waiting.halfClose);
      }
      return segmentsOf(["services", "network", "tcp", "listeners", String(this.listeners.length - 1)]);
    }
    if (protocol === "tcp" && what === "conns") {
      const connection = this.connection(which);
      if (!connection) {
        // A close of a connection already gone is nothing.
        if (leaf === undefined) return path;
        throw "a connection that is not open";
      }
      if (leaf === "tx") {
        const copy = data.slice();
        if (connection.onData) {
          const receive = connection.onData;
          queueMicrotask(() => receive(copy));
        }
        else connection.outgoing.push(copy);
      } else if (leaf === "interest") {
        connection.interested = text(data) !== "none";
      } else if (leaf === "shutdown" || leaf === undefined) {
        if (!connection.closed) {
          connection.closed = true;
          if (connection.onClose) {
            connection.incoming = new Uint8Array();
            const close = connection.onClose;
            delete connection.onData;
            delete connection.onClose;
            queueMicrotask(close);
            return path;
          }
          const total = connection.outgoing.reduce((n, part) => n + part.length, 0);
          const response = new Uint8Array(total);
          let at = 0;
          for (const part of connection.outgoing) {
            response.set(part, at);
            at += part.length;
          }
          connection.resolve(response);
        }
      } else throw "nothing at that path of a connection";
      return path;
    }
    throw `${key(path)} is not writable`;
  }
  snapshot() {
    // Replay reads come from the tape. Its writes must never reach live
    // browser peers (especially a notebook's still-open WebSocket).
    const replay = new Edge([...this.published]);
    replay.load(this.save());
    replay.write = (path, data) => text(path[3] ?? new Uint8Array()) === "conns"
      ? path : Edge.prototype.write.call(replay, path, data);
    return replay;
  }
  /// What the guest knows of the edge: which ports it listens on — in the
  /// order it listened, which is the listeners' numbering — and how many
  /// connections it has been handed. Open connections are not saved — a
  /// container is written to a file when it is quiet.
  save() {
    return { kind: "edge", published: [...this.published], listening: this.listeners.map((listener) => listener.port), next: this.first + this.connections.length };
  }
  /// Applies a saved edge's guest-visible state to this one.
  load(saved) {
    for (const port of saved.published) this.published.add(port);
    for (const port of saved.listening) {
      this.listening.add(port);
      this.listeners.push({ port, pending: [] });
    }
    this.first = saved.next;
    return this;
  }
}

// ---- the tape ---------------------------------------------------------------

/// Parses a tape `zaqaru run --record` wrote: `ZQT1`, a mode byte, a count,
/// then each entry as its path segments and its answer, length-prefixed.
export function parseTape(raw) {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw.length < 5 || text(raw.subarray(0, 4)) !== "ZQT1") throw "not a tape: the file does not begin with ZQT1";
  const bytecode = raw[4] !== 0;
  let at = 5;
  const word = () => {
    const held = view.getUint32(at, true);
    at += 4;
    return held;
  };
  const piece = () => {
    const length = word();
    const held = raw.subarray(at, at + length);
    at += length;
    return held;
  };
  const count = word();
  const entries = [];
  for (let i = 0; i < count; i++) {
    const segments = word();
    const path = [];
    for (let j = 0; j < segments; j++) path.push(piece());
    const kind = raw[at++];
    let answer;
    if (kind === 1) answer = { ok: piece() };
    else if (kind === 0) answer = { ok: null };
    else if (kind === 2) answer = { error: text(piece()) };
    else throw `a tape with an answer of kind ${kind}`;
    entries.push({ path, answer });
  }
  return { bytecode, entries };
}

// ---- the mount table --------------------------------------------------------

/// How much of an exchange's bytes the observation log keeps, as text
/// when they are text.
const PREVIEW = 96;

function preview(data) {
  if (!data || !data.length) return "";
  const head = data.subarray(0, PREVIEW);
  for (const byte of head) if ((byte < 0x20 && byte !== 0x0a && byte !== 0x0d && byte !== 0x09) || byte > 0x7e) return null;
  return text(head);
}

export class MountTable {
  constructor() {
    this.mounts = [];
    this.tape = null; // { entries, at } when replaying
    this.recording = null; // [] when recording
    this.server = null;
    /// How many syscalls the kernel has stamped on its timeline: the
    /// clock an observed exchange is placed by. See `observe`.
    this.syscalls = 0;
    this.observed = null; // [] when observing
  }
  mount(prefix, store) {
    this.mounts.push({ prefix: segmentsOf(prefix), store });
    this.mounts.sort((a, b) => b.prefix.length - a.prefix.length);
  }
  serve() {
    this.server = new Server();
    this.mount(["iso", "server"], this.server);
    return this.server;
  }
  replay(tape) {
    this.tape = { entries: tape.entries, at: 0 };
  }
  /// Starts keeping every answer given, in one shared array. A snapshot of
  /// a recording table is a *replay* over that same array from the cursor
  /// at the snapshot — so a container restored from a checkpoint of a live
  /// run re-executes against the answers the live run was actually given,
  /// which the array goes on accumulating as the live run continues.
  record() {
    this.recording = [];
    return this.recording;
  }
  /// Starts keeping a log of every exchange across the boundary, for a
  /// debugger's time axis: `{ op, path, syscall, bytes, text, error }`.
  ///
  /// `syscall` is the number of syscalls the kernel had stamped on its
  /// timeline when the exchange happened. The kernel stamps a syscall as
  /// it returns, so an exchange made *during* syscall N carries N and is
  /// placed at that syscall's instant — exact for the clock, entropy,
  /// console and network reads a syscall makes, and one syscall early
  /// for the few the kernel makes between turns (its poll of the
  /// network's events, of the shutdown switch), which land on the next
  /// stamp. The timeline itself, the trace and the server protocol are
  /// left out: the first two are the axis, not traffic on it.
  observe() {
    this.observed = [];
    return this.observed;
  }
  isLogPath(path) {
    return path.length >= 2 && text(path[0]) === "iso" && text(path[1]) === "log";
  }
  isTelemetryPath(path) {
    return path.length >= 2 && text(path[0]) === "services" && text(path[1]) === "telemetry";
  }
  note(op, path, data, error) {
    if (!this.observed || this.isServerPath(path) || this.isLogPath(path) || this.isTelemetryPath(path)) return;
    this.observed.push({ op, path: key(path), syscall: this.syscalls, bytes: data ? data.length : 0, text: data ? preview(data) : null, error: error ?? null });
  }
  resolve(path) {
    return this.mounts.find(({ prefix }) => prefix.length <= path.length && samePath(prefix, path.slice(0, prefix.length)));
  }
  resolves(path) {
    return this.resolve(segmentsOf(path)) !== undefined;
  }
  isServerPath(path) {
    return path.length >= 2 && text(path[0]) === "iso" && text(path[1]) === "server";
  }
  /// `{ ok: Uint8Array | null }` or `{ error: string }`, as the tape holds it.
  read(path) {
    if (!this.isServerPath(path)) {
      if (this.tape) {
        const entry = this.tape.entries[this.tape.at++];
        let answer;
        if (!entry) answer = { error: `the tape ran out at ${key(path)}` };
        else if (!samePath(entry.path, path)) answer = { error: `the tape says ${key(entry.path)} and the run asked ${key(path)}` };
        else answer = entry.answer;
        this.note("read", path, answer.ok ?? null, answer.error);
        return answer;
      }
    }
    const found = this.resolve(path);
    let answer;
    if (!found) answer = { error: `nothing is mounted at ${key(path)}` };
    else {
      try {
        answer = { ok: found.store.read(path) };
      } catch (why) {
        answer = { error: String(why) };
      }
    }
    if (this.recording && !this.isServerPath(path)) this.recording.push({ path, answer });
    this.note("read", path, answer.ok ?? null, answer.error);
    return answer;
  }
  write(path, data) {
    if (path.length === 3 && this.isTelemetryPath(path) && text(path[2]) === "timeline") this.syscalls++;
    // Where a run toward an instant has got to: for whoever waits on it,
    // not the container's own.
    if (path.length === 3 && this.isTelemetryPath(path) && text(path[2]) === "progress") {
      const [board, instructions, retired] = text(data).split(" ").map(Number);
      this.progress?.({ board, instructions, retired });
      return { ok: [] };
    }
    const found = this.resolve(path);
    if (!found) return { error: `nothing is mounted at ${key(path)}` };
    let answer;
    try {
      answer = { ok: found.store.write(path, data) };
    } catch (why) {
      answer = { error: String(why) };
    }
    this.note("write", path, data, answer.error);
    return answer;
  }
  /// What a sink holds, for the host reading back what the container wrote.
  readback(path) {
    const found = this.resolve(segmentsOf(path));
    if (!found) return null;
    return found.store.read(segmentsOf(path));
  }
  snapshot() {
    const copy = new MountTable();
    for (const { prefix, store } of this.mounts) {
      const held = store.snapshot();
      if (!held) throw `the store at ${key(prefix)} holds state a snapshot cannot copy`;
      copy.mounts.push({ prefix, store: held });
    }
    if (this.recording) copy.tape = { entries: this.recording, at: this.recording.length };
    else copy.tape = this.tape ? { entries: this.tape.entries, at: this.tape.at } : null;
    copy.server = this.server;
    // The syscall clock continues; the observation does not — a restored
    // container re-executes exchanges the live one already logged.
    copy.syscalls = this.syscalls;
    return copy;
  }
  /// Every store's state as JSON: what a container written to a file keeps
  /// of the host's side. Sinks named in `drop` are saved empty — the logs of
  /// a boot nobody can seek into.
  save({ drop = [] } = {}) {
    return {
      mounts: this.mounts.map(({ prefix, store }) => {
        const name = key(prefix);
        const saved = store.save();
        if (saved.kind === "sink" && drop.includes(name)) saved.entries = [];
        return { prefix: name, state: saved };
      }),
    };
  }
  /// A table rebuilt from `save()`'s output. The edge is the caller's — the
  /// world is not in the file — and takes the saved guest-visible state.
  static load(saved, { echo = null, edge = null } = {}) {
    const table = new MountTable();
    for (const { prefix, state } of saved.mounts) {
      const path = prefix.split("/");
      let store;
      if (state.kind === "sink") store = Sink.load(state, prefix === "iso/console" ? echo : null);
      else if (state.kind === "clock") store = Clock.load(state);
      else if (state.kind === "shutdown") store = Shutdown.load(state);
      else if (state.kind === "edge") {
        if (!edge) continue;
        store = edge.load(state);
      } else if (state.kind === "server") continue;
      // USB devices are the world's, like the edge: a file does not hold them.
      else if (state.kind === "usb") continue;
      else throw `a saved store of kind ${state.kind}`;
      table.mount(path, store);
    }
    table.serve();
    return table;
  }
}

/// The mounts a plain run needs: a console, a log, entropy, a clock, the
/// shutdown switch, the self store and the server. `seed` fixes the entropy.
export function standardMounts({ seed = 0x5a, echo = null, config = {}, edge = null } = {}) {
  const mounts = new MountTable();
  mounts.mount(["iso", "console"], new Sink(new Map(), echo));
  mounts.mount(["iso", "log"], new Sink());
  mounts.mount(["services", "telemetry"], new Sink());
  mounts.mount(["iso", "self"], new Sink());
  const random = new Sink();
  const entropy = new Uint8Array(32);
  if (seed === null) crypto.getRandomValues(entropy);
  else entropy.fill(seed);
  random.place(["iso", "random", "bytes", "32"], entropy);
  if (edge) mounts.mount(["services", "network"], edge);
  mounts.mount(["iso", "random"], random);
  mounts.mount(["iso", "time"], new Clock());
  mounts.mount(["iso", "shutdown"], new Shutdown());
  const settings = new Sink();
  for (const [name, value] of Object.entries(config)) settings.place(["config", name], bytes(String(value)));
  mounts.mount(["config"], settings);
  mounts.serve();
  return mounts;
}

// ---- the container ----------------------------------------------------------

/// Per module, the pages a fresh instance's memory has that are not zero:
/// the image and the guest's data. A sparse snapshot holds only pages that
/// are not zero, so restoring one has to put back to zero any of these the
/// snapshot does not have.
const basePages = new WeakMap();

function nonZeroPages(memory) {
  const words = new Uint32Array(memory.buffer, memory.byteOffset, memory.byteLength >>> 2);
  const pages = new Set();
  for (let page = 0; page * 1024 < words.length; page++) {
    const end = Math.min((page + 1) * 1024, words.length);
    for (let i = page * 1024; i < end; i++) {
      if (words[i] !== 0) {
        pages.add(page);
        break;
      }
    }
  }
  return pages;
}

export class Container {
  constructor(module, instance, mounts) {
    this.module = module;
    this.instance = instance;
    this.mounts = mounts;
  }

  /// Compiles (if given bytes) and instantiates a container module against
  /// a mount table.
  static async instantiate(moduleOrBytes, mounts) {
    const module = moduleOrBytes instanceof WebAssembly.Module ? moduleOrBytes : await WebAssembly.compile(moduleOrBytes);
    if (!mounts.resolves(["iso", "log", "error"])) throw "nothing is mounted at /iso/log, so the kernel could not report an unimplemented syscall";
    const container = new Container(module, null, mounts);
    container.instance = await WebAssembly.instantiate(module, { structfs: container.imports() });
    return container;
  }

  get memory() {
    return this.instance.exports.memory;
  }

  /// A view of memory, fetched per use: the buffer detaches when the guest
  /// grows its memory.
  view() {
    return new DataView(this.memory.buffer);
  }

  readBytes(pointer, length) {
    return new Uint8Array(this.memory.buffer, pointer, length).slice();
  }

  /// A path, as the guest joined it; null for one the binding cannot
  /// carry, which the guest is told about with status -7.
  readPath(pointer, length) {
    let joined;
    try {
      joined = strict.decode(this.readBytes(pointer, length));
    } catch {
      return null;
    }
    const segments = joined.split("/");
    if (segments.some((segment) => segment === "")) return null;
    return segments.map(bytes);
  }

  /// Places bytes in guest memory through the guest's own allocator, and
  /// answers where; zero for nothing, without calling it.
  place(data) {
    if (!data.length) return 0;
    const pointer = this.instance.exports.block_alloc(data.length);
    new Uint8Array(this.memory.buffer, pointer, data.length).set(data);
    return pointer;
  }

  /// Fills a ret record and answers the status.
  answer(ret, status, data) {
    const placed = this.place(data);
    const view = this.view();
    view.setUint32(ret, placed, true);
    view.setUint32(ret + 4, data.length, true);
    return status;
  }

  imports() {
    return {
      read: (path, pathLength, ret) => {
        const segments = this.readPath(path, pathLength);
        if (segments === null) return this.answer(ret, STATUS.INVALID_PATH, bytes("a path is UTF-8 with no empty segment"));
        const answer = this.mounts.read(segments);
        if (answer.error !== undefined) return this.answer(ret, STATUS.OTHER, bytes(answer.error));
        if (answer.ok === null) return this.answer(ret, STATUS.ABSENT, new Uint8Array());
        return this.answer(ret, STATUS.OK, cborBytes(answer.ok));
      },
      write: (path, pathLength, data, dataLength, ret) => {
        const segments = this.readPath(path, pathLength);
        if (segments === null) return this.answer(ret, STATUS.INVALID_PATH, bytes("a path is UTF-8 with no empty segment"));
        let payload;
        try {
          payload = cborToRaw(this.readBytes(data, dataLength)) ?? new Uint8Array();
        } catch (why) {
          return this.answer(ret, STATUS.INVALID_ARGUMENT, bytes(`the payload is not the CBOR the manifest declares: ${why}`));
        }
        const answer = this.mounts.write(segments, payload);
        if (answer.error !== undefined) return this.answer(ret, STATUS.OTHER, bytes(answer.error));
        // The result path, which the guest does not read; answered anyway
        // so the record is what the binding says it is.
        const result = Array.isArray(answer.ok) ? answer.ok.map((segment) => (typeof segment === "string" ? segment : text(segment))).join("/") : "";
        return this.answer(ret, STATUS.OK, bytes(result));
      },
    };
  }

  /// A turn's answer. An idle one says how long the container can be left
  /// before anything in it waits on time — `wait`, in milliseconds, or
  /// `Infinity` when nothing does — so a host can sleep for that rather than
  /// guess.
  decode(word) {
    const kind = word & 0xff;
    const wait = kind === KIND.IDLE ? (word >>> 8) & 0xffffff : null;
    return {
      kind,
      status: kind === KIND.FINISHED ? (word >> 8) & 0xff : null,
      wait: wait === null ? null : wait === 0xffffff ? Infinity : wait / 1000,
    };
  }

  /// Runs until the container has retired `until` instructions in total,
  /// finished, or idled once; negative runs to completion. The first call
  /// boots.
  step(until) {
    return this.decode(this.instance.exports.zaqaru_run(BigInt(until)));
  }

  /// Runs to exactly `target` retired instructions and holds the machine
  /// there, for reading; not for continuing.
  stopAt(target) {
    return this.decode(this.instance.exports.zaqaru_stop_at(BigInt(target)));
  }

  /// Runs until the board stands at an instant of its own and holds it
  /// there, for reading: `{ instructions }`, just after the board's
  /// instruction of that count, or `{ time }`, the first instruction
  /// boundary at or after that many picoseconds of its simulated time. The
  /// container's count of instructions doesn't name such an instant — an
  /// idle container retires none while its board runs on — so this runs
  /// turns, idle ones too, to the one the board arrives in. Not past
  /// `bound` of the container's instructions, if given: whoever asks reads
  /// where the board got to. Not for continuing.
  ///
  /// `progress({ board, instructions, retired })`, if given, is told where
  /// it has got to as it goes: the board's time and instructions, the
  /// container's.
  stopAtBoard({ instructions, time }, bound = -1, progress = null) {
    const [kind, target] = instructions !== undefined ? [0, instructions] : [1, time];
    this.mounts.progress = progress;
    try {
      return this.decode(this.instance.exports.zaqaru_stop_at_board(kind, BigInt(target), BigInt(bound)));
    } finally {
      this.mounts.progress = null;
    }
  }

  /// Runs to completion; answers the exit status.
  boot() {
    for (;;) {
      const turn = this.step(-1);
      if (turn.kind === KIND.FINISHED) return turn.status;
    }
  }

  /// Reads a path of the container's own store — or writes `data` to it,
  /// for the few paths that take a write; answers the Response text.
  ask(path, data) {
    if (!this.mounts.server) throw "nothing is mounted at /iso/server";
    const id = this.mounts.server.ask(path, data);
    this.step(0);
    const answer = this.mounts.server.answer(id);
    if (!answer) throw `the container did not answer the ${data === undefined ? "read" : "write"} of ${path}`;
    return text(answer);
  }

  /// Writes `data` to a path of the container's store; answers the value
  /// on `ok`, or throws.
  put(path, data) {
    const response = JSON.parse(this.ask(path, data));
    if (response.result !== "ok") throw `${path}: ${response.error?.type}: ${response.error?.message}`;
    return response.value;
  }

  /// The container's answer to a read, parsed: the value on `ok`, or a
  /// thrown error.
  value(path) {
    const response = JSON.parse(this.ask(path));
    if (response.result !== "ok") throw `${path}: ${response.error?.type}: ${response.error?.message}`;
    return response.value;
  }

  readback(path) {
    return this.mounts.readback(path);
  }

  /// The Block's manifest, as the module declares it.
  manifest() {
    // The ret record goes in the transfer arena, which the next turn
    // resets.
    const ret = this.instance.exports.block_alloc(8);
    const status = this.instance.exports.manifest(ret);
    if (status !== STATUS.OK) throw `the module's manifest answered status ${status}`;
    const view = this.view();
    return text(this.readBytes(view.getUint32(ret, true), view.getUint32(ret + 4, true)));
  }

  /// The pages of the guest block written since the last call, as a bitmap
  /// (bit `page % 32` of word `page / 32`), copied out; null from a module
  /// that keeps no such log.
  written() {
    const exported = this.instance.exports.zaqaru_written;
    if (!exported) return null;
    const pointer = exported();
    const count = new DataView(this.memory.buffer).getUint32(pointer, true);
    return new Uint32Array(this.memory.buffer, pointer + 4, count).slice();
  }

  /// The memory only the guest writes and the memory the kernel never
  /// writes again, as runs of whole pages, `[start, end)`: `{ guest, frozen }`.
  pageLayout() {
    const layout = this.value("layout");
    const page = (address) => Number(BigInt(address)) / 4096;
    const runs = (ranges) =>
      ranges.map(({ start, end }) => [Math.ceil(page(start)), Math.floor(page(end))]).filter(([start, end]) => start < end);
    const guest = [layout.guest_block, ...(layout.program_region ? [layout.program_region] : [])];
    return { guest: runs(guest), frozen: runs(layout.frozen ?? []) };
  }

  get stackPointer() {
    return this.instance.exports.__stack_pointer.value;
  }

  /// The whole container, between turns: memory, the one global, the host's
  /// side of the boundary.
  snapshot() {
    return {
      memory: new Uint8Array(this.memory.buffer).slice(),
      stackPointer: this.stackPointer,
      mounts: this.mounts.snapshot(),
    };
  }

  /// A container standing where the snapshot was taken: a fresh instance of
  /// the same module, grown to the snapshot's size, memory copied back.
  ///
  /// The snapshot is either dense — `memory`, as [`snapshot`] makes — or
  /// sparse — `pages`, a map from 4 KiB page index to bytes, and `length` —
  /// as a checkpoint store keeps. A fresh memory is zero, so sparse pages
  /// are written straight in.
  async restore(snapshot) {
    return Container.fromSnapshot(this.module, snapshot);
  }

  /// A container standing where a snapshot was taken, from a module. The
  /// snapshot's mount table is copied, so the snapshot stays good for the
  /// next restore: a restored container moves its own table's tape cursor.
  static fromSnapshot(module, snapshot) {
    return Container.build(module, snapshot, snapshot.mounts.snapshot());
  }

  /// A container continuing from a file (`snapshot.js`), against a mount
  /// table built for it — `MountTable.load` of the file's saved state, with
  /// this run's edge, recording if this run records. Not copied: a copy of
  /// a recording table is a replay over its recording, which is right for
  /// a checkpoint and wrong for a run that is only beginning.
  static continueFrom(module, file, mounts) {
    return Container.build(module, file, mounts);
  }

  /// Sparse pages mean one of two things. A checkpoint's map holds every
  /// page that is not zero, so a page absent from it is zero — including
  /// one the fresh module has data in. A file's map (`relative`) holds the
  /// pages that differ from a fresh instance, so a page absent from it is
  /// the fresh instance's.
  static async build(module, snapshot, mounts) {
    const container = new Container(module, null, mounts);
    container.instance = await WebAssembly.instantiate(module, { structfs: container.imports() });
    const fresh = new Uint8Array(container.memory.buffer);
    if (!basePages.has(module)) basePages.set(module, nonZeroPages(fresh));
    const have = container.memory.buffer.byteLength;
    const want = snapshot.memory ? snapshot.memory.length : snapshot.length;
    if (want < have) throw "the snapshot's memory is smaller than a fresh instance's";
    if (want > have) container.memory.grow(Math.ceil((want - have) / 65536));
    const target = new Uint8Array(container.memory.buffer);
    if (snapshot.memory) target.set(snapshot.memory);
    else {
      if (!snapshot.relative) for (const page of basePages.get(module)) if (!snapshot.pages.has(page)) target.fill(0, page * 4096, (page + 1) * 4096);
      for (const [page, bytes] of snapshot.pages) target.set(bytes.subarray(0, Math.min(bytes.length, want - page * 4096)), page * 4096);
    }
    if (container.stackPointer !== snapshot.stackPointer) throw "the guest left state on its stack";
    return container;
  }
}
