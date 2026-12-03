// The lobby: pages whose boards share a LAN (see lan.js) meet there and
// play one-life deathmatches of up to `size` players — quads, at four. A
// player gets into a match one of two ways:
//
// - Ready: a flag any player can set. Ready players fill the next open
//   round, which starts when it is full, or ROUND_WAIT after it has two.
//   A ready player who dies is back in the next round at once.
// - A party: a player starts one and shares its invite; those who join
//   play together when its leader starts a match, and are a party again
//   after it.
//
// A player who dies leaves the match; a match ends when one player is left
// alive, and everyone in it is back in the lobby.
//
// Each page has an agent: a node on the LAN of its own, speaking to the
// other agents in Ethernet frames of their own type (LOBBY_TYPE), which the
// boards never see. One page's agent is also the matchmaker (`host`). It
// keeps the queue and the matches, and tells each page's agent what its
// board is to be. An agent tells its board through the bench (BenchPort):
// `args …` puts a command line for the game on the board's NOR and resets
// it, so the board boots as the match's server or as one of its clients,
// or with no arguments, as a single-player game while it waits. Those lines
// are store answers, so a page's recording keeps them like the frames.
//
// What an agent hears of its board is the game's serial line, through the
// container's server (`board`): the firmware prints `doom: address …` at
// boot, and then `doom: waiting`, `doom: launched`, `doom: dead`,
// `doom: left` and `doom: disconnected`. The address may also come from the
// board's own frames on the LAN.

import { LOBBY_TYPE } from "./lan.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const BROADCAST = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

/// How long a page may go unheard before the matchmaker forgets it.
const GONE_MS = 15_000;
/// How long an open round with two or more players waits for more.
export const ROUND_WAIT_MS = 20_000;
/// How often an agent says it is here, and the matchmaker what stands.
const EVERY_MS = 2_000;

/// The bench's command lines from the host, as `services/bench` answers
/// them (see crates/kernel/src/paths.rs): `rx` is the next line, or absent.
export class BenchPort {
  constructor({ onLine = null } = {}) {
    this.lines = [];
    this.onLine = onLine;
  }
  tell(line) {
    this.lines.push(encoder.encode(line));
    this.onLine?.();
  }
  read(path) {
    if (decoder.decode(path[path.length - 1]) !== "rx") throw "services/bench has rx";
    return this.lines.shift() ?? null;
  }
  write() {
    throw "services/bench is read";
  }
  /// A restored run's lines come from its tape.
  snapshot() {
    return new BenchPort();
  }
  save() {
    return { kind: "bench" };
  }
}

/// The game's command line for a match's server, and for its clients.
export const serverArgs = (size) => `-server -deathmatch -nodes ${size} -warp 1 7 -onelife`;
export const clientArgs = (server) => `-connect ${server} -onelife`;

function macOf(id) {
  let h = 0x811c9dc5;
  for (const b of encoder.encode(id)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return new Uint8Array([0x02, 0x4c, 0x42, h >>> 16 & 0xff, h >>> 8 & 0xff, h & 0xff]);
}

/// A board's link-local address, from a frame it sent: an IPv6 packet from
/// fe80::/10, not from one of the hosts beside the boards (02:00:5a:…).
export function boardAddress(frame) {
  if (frame.length < 54 || frame[12] !== 0x86 || frame[13] !== 0xdd) return null;
  if (frame[6] === 0x02 && frame[7] === 0x00 && frame[8] === 0x5a) return null;
  const source = frame.subarray(22, 38);
  if (source[0] !== 0xfe || (source[1] & 0xc0) !== 0x80) return null;
  const words = [];
  for (let i = 0; i < 16; i += 2) words.push(((source[i] << 8) | source[i + 1]).toString(16));
  // The longest run of zero words, as one `::`.
  let best = [-1, 0];
  for (let i = 0; i < 8; ) {
    if (words[i] !== "0") { i++; continue; }
    let j = i;
    while (j < 8 && words[j] === "0") j++;
    if (j - i > best[1]) best = [i, j - i];
    i = j;
  }
  if (best[1] < 2) return words.join(":");
  return `${words.slice(0, best[0]).join(":")}::${words.slice(best[0] + best[1]).join(":")}`;
}

export class LobbyAgent {
  /// `id`: this page's name on the LAN (its iroh endpoint id); `name`: the
  /// player's; `hub`: the page's hub; `port`: its board's LanPort; `bench`:
  /// its BenchPort; `serial()`: the board's serial text so far; `host`:
  /// whether this page keeps the queue; `size`: players a match.
  constructor({ id, name, hub, port, bench, serial, host = false, size = 4, ready = false, party = null, onState = null, now = () => Date.now() }) {
    Object.assign(this, { id, name, port, bench, serial, size, onState, now, ready, party });
    this.mac = macOf(id);
    this.hub = null;
    hub.attach(this);
    this.address = null; // the board's link-local address, once heard
    this.state = "waiting"; // waiting | assigned | serving | playing | dead | out
    this.match = null; // { id, role, server }
    this.seen = ""; // the end of the serial text last read, to find where new text begins
    this.saidAt = -Infinity;
    this.matchmaker = host ? new Matchmaker(this) : null;
    this.lobby = null; // the matchmaker's last word on how things stand
    const sent = port.onSent;
    port.onSent = (frame) => {
      sent?.(frame);
      if (!this.address) this.address = boardAddress(frame);
    };
  }

  // ---- the LAN ----

  /// A frame from the hub: a lobby message for this agent or for everyone.
  deliver(frame) {
    if (frame.length < 15 || frame[12] !== LOBBY_TYPE >> 8 || frame[13] !== (LOBBY_TYPE & 0xff)) return;
    let message;
    try {
      message = JSON.parse(decoder.decode(frame.subarray(14)));
    } catch {
      return;
    }
    if (message.to && message.to !== this.id) return;
    this.matchmaker?.hear(message);
    this.hear(message);
  }
  send(message) {
    const body = encoder.encode(JSON.stringify(message));
    const frame = new Uint8Array(14 + body.length);
    frame.set(BROADCAST, 0);
    frame.set(this.mac, 6);
    frame[12] = LOBBY_TYPE >> 8;
    frame[13] = LOBBY_TYPE & 0xff;
    frame.set(body, 14);
    // The matchmaker is beside this agent, not across the hub; and what
    // it says may be for this agent too.
    this.matchmaker?.hear(message);
    if (this.matchmaker && (!message.to || message.to === this.id)) this.hear(message);
    this.hub?.send(this, frame);
  }

  // ---- what the matchmaker says ----

  hear(message) {
    if (message.t === "assign" && message.to === this.id) {
      this.match = { id: message.match, role: message.role, server: message.server ?? null };
      this.state = "assigned";
      this.bench.tell(`args ${message.args}`);
      this.seen = this.tail(this.serial());
    } else if (message.t === "end" && this.match?.id === message.match) {
      this.leave();
    } else if (message.t === "lobby") {
      this.lobby = message;
    }
    this.told();
  }

  /// Back to the queue: the board to a game of its own while it waits.
  leave() {
    this.match = null;
    this.state = "waiting";
    this.bench.tell("args");
    this.seen = this.tail(this.serial());
    this.say();
  }

  // ---- what the board says ----

  /// Called every so often by whoever runs the container.
  tick() {
    const now = this.now();
    // The board serves only the latest of its serial line, so what is new
    // is what follows the end of what was read last.
    const text = this.serial();
    const at = this.seen ? text.lastIndexOf(this.seen) : -1;
    const fresh = at >= 0 ? text.slice(at + this.seen.length) : this.seen ? text : text;
    this.seen = this.tail(text);
    // The board says its address once it has booted; before that, its own
    // frames may have.
    for (const [, address] of fresh.matchAll(/doom: address (fe80:[0-9a-f:]+)/g)) this.address = address;
    for (const [, marker] of fresh.matchAll(/doom: (waiting|launched|dead|left|disconnected)\b/g)) this.marker(marker);
    if (now - this.saidAt >= EVERY_MS) this.say();
    this.matchmaker?.tick(now);
  }

  tail(text) {
    return text.slice(-200);
  }

  marker(marker) {
    if (!this.match) return;
    const match = this.match.id;
    if (marker === "waiting" && this.match.role === "server") {
      this.state = "serving";
      this.send({ t: "serving", id: this.id, match });
    } else if (marker === "launched") {
      this.state = "playing";
      this.send({ t: "launched", id: this.id, match });
    } else if (marker === "dead") {
      this.state = "dead";
      this.send({ t: "died", id: this.id, match });
    } else if (marker === "left" || marker === "disconnected") {
      // A client out of its match: back to the queue at once.
      this.send({ t: "left", id: this.id, match });
      this.leave();
    }
    this.told();
  }

  say() {
    this.saidAt = this.now();
    this.send({ t: "here", id: this.id, name: this.name, address: this.address, state: this.state, match: this.match?.id ?? null, ready: this.ready, party: this.party });
  }

  // ---- what the player asks for ----

  /// Into the next open round, or out of the rounds.
  setReady(on) {
    this.ready = !!on;
    this.say();
    this.told();
  }
  /// A party of this player's own, which others join by its id.
  startParty() {
    this.party = this.id;
    this.ready = false;
    this.say();
    this.told();
  }
  joinParty(party) {
    this.party = party || null;
    if (this.party) this.ready = false;
    this.say();
    this.told();
  }
  /// The party's leader starts its match, with whoever of it is here.
  play() {
    if (this.party !== this.id) return;
    this.send({ t: "start", party: this.party });
  }

  told() {
    this.onState?.({ id: this.id, name: this.name, state: this.state, match: this.match, address: this.address, lobby: this.lobby, host: !!this.matchmaker, ready: this.ready, party: this.party });
  }
}

/// The rounds and the matches, kept by one page's agent.
export class Matchmaker {
  constructor(agent) {
    this.agent = agent;
    this.size = agent.size;
    this.pages = new Map(); // id -> { name, address, heard, match, ready, readySince, party }
    this.round = { players: [], since: null }; // the open round filling up
    this.matches = new Map(); // id -> { server, players, alive, launched, clientsTold, party }
    this.next = 1;
    this.toldAt = -Infinity;
  }

  hear(message) {
    const now = this.agent.now();
    if (message.t === "here") {
      const page = this.pages.get(message.id) ?? { match: null, readySince: null };
      if (message.ready && !page.ready) page.readySince = now;
      Object.assign(page, { name: message.name, address: message.address, heard: now, ready: !!message.ready, party: message.party ?? null });
      this.pages.set(message.id, page);
    } else if (message.t === "start") {
      // A party's leader starts its match: whoever of it is free.
      const members = [...this.pages].filter(([id, p]) => p.party === message.party && this.free(id)).map(([id]) => id);
      members.sort((a, b) => (a === message.party ? -1 : b === message.party ? 1 : 0));
      if (members.length >= 2) this.launch(members.slice(0, this.size), message.party);
    } else if (message.t === "serving") {
      // The server is up: its clients may come.
      const match = this.matches.get(message.match);
      if (!match || match.clientsTold) return;
      match.clientsTold = true;
      const server = this.pages.get(match.server)?.address;
      for (const id of match.players) {
        if (id === match.server) continue;
        this.agent.send({ t: "assign", to: id, match: message.match, role: "client", server, args: clientArgs(server) });
      }
    } else if (message.t === "launched") {
      const match = this.matches.get(message.match);
      if (match) match.launched = true;
    } else if (message.t === "died" || message.t === "left") {
      const match = this.matches.get(message.match);
      if (!match) return;
      match.alive.delete(message.id);
      if (message.t === "left") this.release(message.id);
      this.settle(message.match);
    }
  }

  /// A page that may be put in a match: heard, its board's address known,
  /// and in none.
  free(id) {
    const page = this.pages.get(id);
    return !!page?.address && !page.match;
  }

  /// A page out of its match, back in the lobby: into the next round if it
  /// is still ready, after those who were waiting.
  release(id) {
    const page = this.pages.get(id);
    if (!page) return;
    page.match = null;
    if (page.ready) page.readySince = this.agent.now();
  }

  /// A match with one player or none left alive is over.
  settle(id) {
    const match = this.matches.get(id);
    if (!match || match.alive.size > 1) return;
    this.agent.send({ t: "end", match: id, winner: [...match.alive][0] ?? null });
    for (const player of match.players) this.release(player);
    this.matches.delete(id);
  }

  /// A match of `players`, the first its server.
  launch(players, party = null) {
    const id = `m${this.next++}`;
    const match = { server: players[0], players, alive: new Set(players), launched: false, clientsTold: false, party };
    this.matches.set(id, match);
    for (const player of players) this.pages.get(player).match = id;
    this.round.players = this.round.players.filter((p) => !players.includes(p));
    this.agent.send({ t: "assign", to: match.server, match: id, role: "server", args: serverArgs(players.length) });
  }

  tick(now) {
    // Pages not heard from are gone; a match whose server went ends.
    for (const [id, page] of this.pages) {
      if (now - page.heard < GONE_MS) continue;
      this.pages.delete(id);
      for (const [matchId, match] of this.matches) {
        match.alive.delete(id);
        if (match.server === id) match.alive.clear();
        this.settle(matchId);
      }
    }
    // The open round: ready players not in a party, longest ready first.
    const open = (id) => this.free(id) && this.pages.get(id).ready && !this.pages.get(id).party;
    this.round.players = this.round.players.filter(open);
    const waiting = [...this.pages].filter(([id]) => open(id) && !this.round.players.includes(id)).sort(([, a], [, b]) => a.readySince - b.readySince);
    for (const [id] of waiting) {
      if (this.round.players.length >= this.size) break;
      this.round.players.push(id);
    }
    if (this.round.players.length < 2) this.round.since = null;
    else this.round.since ??= now;
    if (this.round.players.length >= this.size || (this.round.players.length >= 2 && now - this.round.since >= ROUND_WAIT_MS)) {
      this.launch([...this.round.players]);
      this.round = { players: [], since: null };
    }
    if (now - this.toldAt >= EVERY_MS) {
      this.toldAt = now;
      const name = (id) => this.pages.get(id)?.name ?? id.slice(0, 8);
      const parties = new Map();
      for (const [id, page] of this.pages) if (page.party) parties.set(page.party, [...(parties.get(page.party) ?? []), { id, name: page.name, free: this.free(id) }]);
      this.agent.send({
        t: "lobby",
        size: this.size,
        here: [...this.pages].map(([id, p]) => ({ id, name: p.name, ready: p.ready, party: p.party, playing: !!p.match })),
        round: { players: this.round.players.map((id) => ({ id, name: name(id) })), startsIn: this.round.since === null ? null : Math.max(0, ROUND_WAIT_MS - (now - this.round.since)) },
        parties: [...parties].map(([leader, members]) => ({ leader, name: name(leader), members })),
        matches: [...this.matches].map(([id, m]) => ({
          id,
          launched: m.launched,
          party: m.party,
          players: m.players.map((p) => ({ id: p, name: name(p), alive: m.alive.has(p), server: p === m.server })),
        })),
      });
    }
  }
}
