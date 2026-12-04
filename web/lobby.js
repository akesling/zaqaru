// The lobby: everyone who opens the page is in one space with everyone else,
// peer to peer, and plays one-life deathmatches of up to `size` players —
// quads, at four. There is no host and no matchmaker: every page runs the
// same agent, gossiping what it is and what it wants (see lan-iroh.js,
// `joinLobby`), and the matches come of what they say.
//
// A player gets into a match one of two ways:
//
// - Ready: a flag any player can set. Of the ready players not in a match,
//   the one ready longest proposes the next round to those after it, as
//   many as a match takes; it starts when full, or ROUND_WAIT after it has
//   two. A ready player who dies is back in the next round at once.
// - A party: a player starts one and shares its link; those who join play
//   together when its leader starts a match, and are a party again after.
//
// The proposer of a match serves it. Those it named accept if they are free;
// with two or more, it says go, and its page's board boots as the game's
// server. Once that is up, it says where, and the others' pages link their
// boards' LAN to its page, one iroh link each, and boot as its clients. A
// player who dies leaves the match; a match ends when one is left alive.
//
// An agent tells its board through the bench (BenchPort): `args …` puts a
// command line for the game on the board's NOR and resets it. What it hears
// of its board is the game's serial line: `doom: address …` at boot, then
// `doom: waiting`, `doom: launched`, `doom: player N` (which this board's
// player is), `doom: frag K V` (player K killed player V; 0 for no one),
// `doom: dead`, `doom: left` and `doom: disconnected`. Each page says its
// player's number, so every page can put names to the frags; a match's
// server says who won it.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/// How long a peer may go unheard before it is taken to have gone.
const GONE_MS = 15_000;
/// How often an agent says what it is.
const EVERY_MS = 2_000;
/// How long an open round with two or more players waits for more.
export const ROUND_WAIT_MS = 20_000;
/// How long a proposer waits for answers, and a player committed to a
/// proposal for it to go ahead.
const ANSWER_MS = 4_000;
const COMMITTED_MS = 10_000;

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

/// A board's link-local address, from a frame it sent: an IPv6 packet from
/// fe80::/10, not from one of the hosts beside the boards (02:00:5a:…).
export function boardAddress(frame) {
  if (frame.length < 54 || frame[12] !== 0x86 || frame[13] !== 0xdd) return null;
  if (frame[6] === 0x02 && frame[7] === 0x00 && frame[8] === 0x5a) return null;
  const source = frame.subarray(22, 38);
  if (source[0] !== 0xfe || (source[1] & 0xc0) !== 0x80) return null;
  const words = [];
  for (let i = 0; i < 16; i += 2) words.push(((source[i] << 8) | source[i + 1]).toString(16));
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
  /// `id`: this page's iroh endpoint id; `name`: the player's; `space`:
  /// the lobby's gossip, `{ broadcast(message) }`, whose messages are given
  /// to `hear(from, message)`; `link(endpoint)`: joins this page's LAN to
  /// that page's, answering a function that parts them again; `port`: the
  /// board's LanPort; `bench`: its BenchPort; `serial()`: the board's serial
  /// text so far; `size`: the most players a match.
  constructor({ id, name, space, link = () => () => {}, port = {}, bench, serial, size = 4, ready = false, party = null, onState = null, now = () => Date.now() }) {
    Object.assign(this, { id, name, space, link, bench, serial, size, onState, now, party });
    this.ready = false;
    this.readySince = null;
    this.peers = new Map(); // id -> what it last said, and when
    this.address = null; // the board's link-local address, once heard
    this.state = "idle"; // idle | committed | assigned | serving | playing | dead
    this.match = null; // { id, role, server, players, alive (served), unlink }
    this.proposal = null; // this agent's own, while it waits for answers
    this.commitment = null; // { match, server, at }: a proposal accepted
    this.next = 1;
    this.seen = ""; // the end of the serial text last read
    this.saidAt = -Infinity;
    this.roundSince = null; // since when this agent has had a round of two
    this.roundPlayers = 0; // how many are in it
    this.player = null; // this board's player number in its match
    this.frags = []; // { at, killer, victim } numbers, this match's
    this.roster = new Map(); // this match's players' numbers -> names, as said
    this.result = null; // { match, winner, at }: the last match's end
    this.lastMatch = null;
    const sent = port.onSent;
    port.onSent = (frame) => {
      sent?.(frame);
      if (!this.address) this.address = boardAddress(frame);
    };
    if (ready) this.setReady(true);
  }

  // ---- what the player asks for ----

  /// Into the next open round, or out of the rounds.
  setReady(on) {
    this.ready = !!on;
    this.readySince = this.ready ? (this.readySince ?? this.now()) : null;
    this.say();
  }
  /// A party of this player's own, which others join by its id.
  startParty() {
    this.joinParty(this.id);
  }
  joinParty(party) {
    this.party = party || null;
    if (this.party) this.setReady(false);
    else this.say();
  }
  /// The party's leader starts its match, with whoever of it is free.
  play() {
    if (this.party !== this.id || !this.free()) return;
    const members = [...this.peers].filter(([, p]) => p.party === this.id && this.peerFree(p)).map(([id]) => id);
    if (members.length >= 1) this.propose([this.id, ...members.slice(0, this.size - 1)]);
  }

  // ---- what the lobby says ----

  /// A message from the lobby, from the page `from`.
  hear(from, message) {
    const now = this.now();
    if (from === this.id) return;
    if (message.t === "here") {
      // Its round starts so long after it said so: clocks differ, waits do not.
      this.peers.set(from, { ...message, seen: now, roundAt: message.round ? now + message.round.in : null });
      // Kept for the match, though the player leave it.
      if (this.match && message.match === this.match.id && message.player) this.roster.set(message.player, message.name);
    } else if (message.t === "propose" && message.players.includes(this.id)) {
      const yes = this.free() && !this.commitment && (message.party ? this.party === message.party : this.ready && !this.party);
      if (yes) this.commitment = { match: message.match, server: from, at: now };
      this.space.broadcast({ t: yes ? "accept" : "decline", match: message.match, to: from });
    } else if ((message.t === "accept" || message.t === "decline") && message.to === this.id && this.proposal?.match === message.match) {
      this.proposal.answered.add(from);
      if (message.t === "accept") this.proposal.accepted.push(from);
      if (this.proposal.answered.size === this.proposal.players.length - 1) this.decide();
    } else if (message.t === "go" && this.commitment?.match === message.match) {
      this.commitment = null;
      if (!message.players.includes(this.id)) return this.told();
      this.match = { id: message.match, role: "client", server: from, players: message.players };
      this.state = "assigned";
      this.frags = [];
      this.roster = new Map();
    } else if (message.t === "cancel" && this.commitment?.match === message.match) {
      this.commitment = null;
    } else if (message.t === "serving" && this.match?.id === message.match && this.match.role === "client" && this.state === "assigned") {
      // The server is up: this board onto its LAN, and into its game.
      this.match.unlink = this.link(from);
      this.tell(`args ${clientArgs(message.address)}`);
    } else if ((message.t === "died" || message.t === "left") && this.match?.role === "server" && this.match.id === message.match) {
      this.match.alive.delete(from);
      this.settle();
    } else if (message.t === "end" && (this.match?.id === message.match || this.lastMatch === message.match)) {
      this.result = { match: message.match, winner: message.winner, at: now };
      if (this.match?.role === "client") this.leave();
    }
    this.told();
  }

  // ---- this page's board ----

  tell(line) {
    this.bench.tell(line);
    this.seen = this.serial().slice(-200);
  }

  /// Called every so often by whoever runs the container.
  tick() {
    const now = this.now();
    // The board says its address at boot; until then, its frames may have.
    const text = this.serial();
    const at = this.seen ? text.lastIndexOf(this.seen) : -1;
    const fresh = at >= 0 ? text.slice(at + this.seen.length) : text;
    this.seen = text.slice(-200);
    for (const [, address] of fresh.matchAll(/doom: address (fe80:[0-9a-f:]+)/g)) this.address = address;
    for (const [, marker] of fresh.matchAll(/doom: (waiting|launched|dead|left|disconnected)\b/g)) this.marker(marker);
    for (const [, n] of fresh.matchAll(/doom: player (\d+)/g)) {
      this.player = Number(n);
      this.roster.set(this.player, this.name);
    }
    for (const [, killer, victim] of fresh.matchAll(/doom: frag (\d+) (\d+)/g)) {
      this.frags.push({ at: now, killer: Number(killer), victim: Number(victim) });
    }
    // Peers not heard from are gone; a match whose server went is over.
    for (const [id, peer] of this.peers) {
      if (now - peer.seen < GONE_MS) continue;
      this.peers.delete(id);
      if (this.match?.role === "client" && this.match.server === id) this.leave();
      if (this.match?.role === "server" && this.match.alive.delete(id)) this.settle();
    }
    if (this.commitment && now - this.commitment.at > COMMITTED_MS) this.commitment = null;
    if (this.proposal && now - this.proposal.at > ANSWER_MS) this.decide();
    this.round(now);
    if (now - this.saidAt >= EVERY_MS) this.say();
    this.told();
  }

  marker(marker) {
    if (!this.match) return;
    const match = this.match.id;
    if (marker === "waiting" && this.match.role === "server") {
      this.state = "serving";
      this.space.broadcast({ t: "serving", match, address: this.address });
    } else if (marker === "launched") {
      this.state = "playing";
    } else if (marker === "dead") {
      this.state = "dead";
      if (this.match.role === "server") {
        this.match.alive.delete(this.id);
        this.settle();
      } else this.space.broadcast({ t: "died", match });
    } else if ((marker === "left" || marker === "disconnected") && this.match.role === "client") {
      this.space.broadcast({ t: "left", match });
      this.leave();
    }
  }

  // ---- matches ----

  free() {
    return !!this.address && !this.match && !this.proposal && !this.commitment;
  }
  peerFree(peer) {
    return !!peer.address && !peer.match && peer.state === "idle";
  }

  /// The open round, as this agent sees it: the ready players not in a
  /// match or a party, ready longest first. The first of them proposes it.
  round(now) {
    const before = this.roundSince === null ? 0 : this.roundPlayers;
    this.roundPlayers = 0;
    const queue = this.queue();
    if (!this.ready || this.party || !this.free() || queue[0].id !== this.id || queue.length < 2) {
      this.roundSince = null;
      if (before) this.say(); // the round this agent had is off
      return;
    }
    const players = queue.slice(0, this.size).map(({ id }) => id);
    this.roundSince ??= now;
    this.roundPlayers = players.length;
    if (players.length >= this.size || now - this.roundSince >= ROUND_WAIT_MS) this.propose(players);
    else if (before !== players.length) this.say(); // so the others can count it down too
  }

  /// Who waits for the next round, ready longest first: the ready players
  /// not in a match or a party, this one among them if it is one.
  queue() {
    const queue = [...this.peers].filter(([, p]) => p.ready && !p.party && this.peerFree(p)).map(([id, p]) => ({ id, name: p.name, readySince: p.readySince }));
    if (this.ready && !this.party && this.free()) queue.push({ id: this.id, name: this.name, readySince: this.readySince, me: true });
    return queue.sort((p, q) => p.readySince - q.readySince || (p.id < q.id ? -1 : 1));
  }

  propose(players) {
    const match = `${this.id.slice(0, 6)}-${this.next++}`;
    this.proposal = { match, players, accepted: [this.id], answered: new Set(), at: this.now() };
    this.roundSince = null;
    this.roundPlayers = 0;
    this.space.broadcast({ t: "propose", match, players, party: this.party === this.id ? this.id : null });
  }

  /// The proposal's answers are in, or its time is up: a match of whoever
  /// accepted, if two or more did, served by this page.
  decide() {
    const proposal = this.proposal;
    this.proposal = null;
    if (proposal.accepted.length < 2) {
      this.space.broadcast({ t: "cancel", match: proposal.match });
      return;
    }
    this.space.broadcast({ t: "go", match: proposal.match, players: proposal.accepted });
    this.match = { id: proposal.match, role: "server", server: this.id, players: proposal.accepted, alive: new Set(proposal.accepted) };
    this.state = "assigned";
    this.frags = [];
    this.roster = new Map();
    this.tell(`args ${serverArgs(proposal.accepted.length)}`);
  }

  /// A served match with one player or none left alive is over.
  settle() {
    if (this.match?.role !== "server" || this.match.alive.size > 1) return;
    const winner = [...this.match.alive][0] ?? null;
    this.result = { match: this.match.id, winner, at: this.now() };
    this.space.broadcast({ t: "end", match: this.match.id, winner });
    this.leave();
  }

  /// Back in the lobby: the board to a game of its own while it waits, and
  /// into the next round at once if still ready.
  leave() {
    this.match?.unlink?.();
    this.lastMatch = this.match?.id ?? this.lastMatch;
    this.match = null;
    this.player = null;
    this.state = "idle";
    if (this.ready) this.readySince = this.now();
    this.tell("args");
    this.say();
  }

  say() {
    this.saidAt = this.now();
    this.space.broadcast({
      t: "here",
      name: this.name,
      address: this.address,
      ready: this.ready,
      readySince: this.readySince,
      party: this.party,
      state: this.state,
      match: this.match?.id ?? null,
      player: this.player,
      // The round this agent is to propose, and how long until it does.
      round: this.roundSince === null ? null : { in: Math.max(0, ROUND_WAIT_MS - (this.saidAt - this.roundSince)), players: this.roundPlayers },
    });
  }

  /// How the lobby stands, as this page sees it, for the page to show.
  view() {
    const everyone = [
      { id: this.id, me: true, name: this.name, ready: this.ready, party: this.party, state: this.state, match: this.match?.id ?? null },
      ...[...this.peers].map(([id, p]) => ({ id, name: p.name, ready: p.ready, party: p.party, state: p.state, match: p.match })),
    ];
    const matches = new Map();
    for (const p of everyone) if (p.match) matches.set(p.match, [...(matches.get(p.match) ?? []), p]);
    // This match's players by their numbers in the game, for its frags.
    const nameOf = (id) => (id === this.id ? this.name : this.peers.get(id)?.name ?? id?.slice(0, 8));
    const who = (n) => (n === 0 ? null : this.roster.get(n) ?? `player ${n}`);
    const players = this.match?.players ?? [];
    const out = new Set(this.frags.map((f) => f.victim));
    // The next round: who has a seat in it, who waits for the one after, and
    // how long until it starts unless it fills first. The first in the queue
    // proposes it, so the wait is that agent's: this one's own, or as said.
    const queue = this.queue();
    const first = queue[0];
    const now = this.now();
    const startsAt = queue.length < 2 ? null : first.me ? (this.roundSince === null ? now : this.roundSince) + ROUND_WAIT_MS : this.peers.get(first.id)?.roundAt ?? null;
    const seat = ({ name, me }) => ({ name, me: !!me });
    const round = {
      seats: queue.slice(0, this.size).map(seat),
      waiting: queue.slice(this.size).map(seat),
      size: this.size,
      wait: ROUND_WAIT_MS,
      startsIn: startsAt === null ? null : Math.max(0, startsAt - now),
      starting: !!this.proposal || !!this.commitment,
    };
    return {
      id: this.id,
      name: this.name,
      state: this.state,
      ready: this.ready,
      party: this.party,
      match: this.match && {
        id: this.match.id,
        role: this.match.role,
        players: players.length,
        alive: Math.max(0, players.length - out.size),
        frags: this.frags.slice(-6).map((f) => ({ at: f.at, killer: f.killer === f.victim ? null : who(f.killer), victim: who(f.victim), self: f.killer === f.victim, you: f.victim === this.player })),
        you: this.player,
      },
      result: this.result && { match: this.result.match, winner: this.result.winner && nameOf(this.result.winner), you: this.result.winner === this.id, at: this.result.at },
      size: this.size,
      round,
      everyone,
      matches: [...matches].map(([id, players]) => ({ id, players })),
    };
  }

  told() {
    this.onState?.(this.view());
  }
}
