// A LAN for boards: each container's board has its Ethernet granted at
// `services/ethernet` (see crates/kernel/src/paths.rs), and a hub joins
// them, so that every board on it sees the others as it would on a switch.
//
// A `LanPort` is the store a container mounts there. It answers `uid`,
// the 12 bytes the board's chip takes as its UID so that each board makes
// a MAC of its own; takes each frame written to `tx` to the hub; and
// answers `rx` with the next frame the hub delivered, or absent. What a
// port answers is a store answer like any other, so a recorded run keeps
// every frame its board was given and replays without the LAN.
//
// A `Hub` is a learning switch: it notes which link each source MAC came
// in on, sends a frame for a MAC it knows to that link alone, and floods
// the rest — multicast, broadcast, a MAC not yet seen — to every link but
// the one it came in on. A link is anything with `deliver(frame)`: a port,
// or a tunnel to another page's hub (see `lan-iroh.js`).

const decoder = new TextDecoder();
const text = (segment) => decoder.decode(segment);

/// The EtherType of the lobby's messages between pages (see lobby.js): the
/// IEEE's local experimental one, which no board answers. A port does not
/// hand them to its board.
export const LOBBY_TYPE = 0x88b5;

/// How many frames a port holds for a board that has not taken them: past
/// it the oldest are dropped, as a switch's buffer drops them.
const INBOX = 512;

/// A board's UID for a seat on a LAN: the same 12 bytes for the same seat
/// on every run, which keeps a recorded run's MAC the one it had.
export function uidFor(seat, lan = "zaqaru") {
  const uid = new Uint8Array(12);
  const name = new TextEncoder().encode(lan);
  for (let i = 0; i < name.length; i++) uid[i % 8] ^= name[i];
  new DataView(uid.buffer).setUint32(8, seat >>> 0);
  return uid;
}

/// A board's UID made of any name, such as a page's iroh endpoint id: 12
/// bytes of hash, so that boards whose pages have different names make
/// different MACs.
export function uidOf(name) {
  const uid = new Uint8Array(12);
  let h = 0x811c9dc5;
  const bytes = new TextEncoder().encode(name);
  for (let i = 0; i < 12; i++) {
    for (const b of bytes) h = Math.imul(h ^ b, 0x01000193) >>> 0;
    h = Math.imul(h ^ i, 0x01000193) >>> 0;
    uid[i] = h & 0xff;
  }
  return uid;
}

export class LanPort {
  /// `onFrame` is told when a frame arrives, for whoever runs the
  /// container to wake it: an idle board takes its frames when next run.
  constructor(uid, hub = null, { onFrame = null } = {}) {
    this.uid = uid;
    this.onFrame = onFrame;
    /// Told each frame the board sends, for whoever wants to watch it.
    this.onSent = null;
    this.inbox = [];
    this.hub = null;
    this.sent = 0;
    this.received = 0;
    this.dropped = 0;
    if (hub) hub.attach(this);
  }
  read(path) {
    switch (text(path[path.length - 1])) {
      case "uid":
        return this.uid.slice();
      case "rx":
        return this.inbox.shift() ?? null;
      default:
        throw `services/ethernet has uid, tx and rx`;
    }
  }
  write(path, data) {
    if (text(path[path.length - 1]) !== "tx") throw `services/ethernet takes frames at tx`;
    this.sent++;
    const frame = data.slice();
    this.onSent?.(frame);
    this.hub?.send(this, frame);
    return path;
  }
  /// A frame from the hub, for the board to take.
  deliver(frame) {
    if (frame[12] === LOBBY_TYPE >> 8 && frame[13] === (LOBBY_TYPE & 0xff)) return;
    this.received++;
    this.inbox.push(frame);
    this.onFrame?.();
    if (this.inbox.length > INBOX) {
      this.inbox.shift();
      this.dropped++;
    }
  }
  /// A replay's frames come from its tape, and what it sends goes nowhere:
  /// a restored run must not talk to the live LAN.
  snapshot() {
    return new LanPort(this.uid);
  }
  save() {
    return { kind: "lan" };
  }
}

const macOf = (frame, at) => Array.from(frame.subarray(at, at + 6), (b) => b.toString(16).padStart(2, "0")).join(":");

export class Hub {
  constructor() {
    this.links = new Set();
    this.learned = new Map(); // MAC -> link
    this.frames = 0;
  }
  attach(link) {
    this.links.add(link);
    link.hub = this;
    return link;
  }
  detach(link) {
    this.links.delete(link);
    for (const [mac, at] of this.learned) if (at === link) this.learned.delete(mac);
  }
  /// A frame `from` a link, to whichever links should have it.
  send(from, frame) {
    if (frame.length < 14) return;
    this.frames++;
    const source = macOf(frame, 6);
    if (!(frame[6] & 1)) this.learned.set(source, from);
    const to = frame[0] & 1 ? null : this.learned.get(macOf(frame, 0));
    if (to) {
      if (to !== from) to.deliver(frame);
      return;
    }
    for (const link of this.links) if (link !== from) link.deliver(frame);
  }
}
