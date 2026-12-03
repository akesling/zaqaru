// The lobby under Node, with real boards: several Doom benches, each a page
// with its own agent (web/lobby.js) on one hub (or, with --iroh, on hubs of
// their own joined over iroh), the first page also the matchmaker. Every
// board runs the same firmware, the Hubris fork's doom-net app-doom.toml:
// the lobby makes each one a match's server or client at run time.
//
//   node demo/doom/lobby.mjs <doom.wasm> [pages] [size] [seconds] [--iroh]
//
// Prints what the lobby does — matches made, launched, players dying and
// going back to the queue — and exits 0 when a match launched, a player
// went back to the queue from it, and a later match was made with them.

import { readFileSync } from "node:fs";
import { Container, Edge, KIND, standardMounts } from "../../web/zaqaru.js";
import { Hub, LanPort, uidOf } from "../../web/lan.js";
import { BenchPort, LobbyAgent } from "../../web/lobby.js";

const [modulePath, asked, sized, long] = process.argv.slice(2);
if (!modulePath) {
  console.error("usage: node demo/doom/lobby.mjs <doom.wasm> [pages] [size] [seconds]");
  process.exit(2);
}
const count = Number(asked ?? 3);
const size = Number(sized ?? 2);
const seconds = Number(long ?? 240);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The lobby's gossip, and its links, in memory: every page hears every
// other's broadcasts; a page linking to another puts a link on each one's
// hub that hands frames across.
const module = await WebAssembly.compile(readFileSync(modulePath));
const names = ["ann", "bob", "cy", "dee", "eve", "fay", "gus", "hal"];
const events = [];
const began = performance.now();
const pages = [];
const byId = new Map();
const pair = (a, b) => {
  const one = { deliver: (frame) => b.hub.send(two, frame), close: () => (a.hub.detach(one), b.hub.detach(two)) };
  const two = { deliver: (frame) => a.hub.send(one, frame) };
  a.hub.attach(one);
  b.hub.attach(two);
  return one;
};
for (let i = 0; i < count; i++) {
  const id = `${String(i).padStart(2, "0")}${names[i] ?? `p${i}`}-page`;
  const hub = new Hub();
  const port = new LanPort(uidOf(id), hub);
  const bench = new BenchPort();
  const mounts = standardMounts({ seed: null, edge: new Edge([80]), lan: port, bench });
  const container = await Container.instantiate(module, mounts);
  container.step(0);
  const page = { id, name: names[i] ?? `p${i}`, hub, container, retired: 0, last: null };
  page.agent = new LobbyAgent({
    id,
    name: page.name,
    space: { broadcast: (message) => { for (const other of pages) if (other !== page) other.agent.hear(id, structuredClone(message)); } },
    link: (to) => {
      const link = pair(page, byId.get(to));
      return () => link.close();
    },
    port,
    bench,
    size,
    // Everyone ready: the open rounds are what this exercises.
    ready: true,
    serial: () => container.value("board").serial ?? "",
    onState: (state) => {
      const now = `${state.state}${state.match ? ` ${state.match.id} ${state.match.role}` : ""}`;
      if (now !== page.last) {
        page.last = now;
        events.push({ at: performance.now(), page: page.name, ...state });
        console.log(`[${((performance.now() - began) / 1000).toFixed(0).padStart(3)} s] ${page.name}: ${now}`);
      }
    },
  });
  pages.push(page);
  byId.set(id, page);
}

let ticked = 0;
let lobby = null;
while (performance.now() - began < seconds * 1000) {
  let wait = 20;
  for (const page of pages) {
    const turn = page.container.step(page.retired + 4_000_000);
    page.retired = page.container.value("statistics").retired;
    if (turn.kind === KIND.FINISHED) throw `${page.name}'s container exited ${turn.status}`;
    wait = turn.kind === KIND.IDLE ? Math.min(wait, Math.max(turn.wait, 1)) : 0;
    // Each page's agent as soon as its board has had its turn: in one
    // thread, a turn of several boards' catching up can take seconds, and
    // an agent unheard for long is taken for a page that has gone.
    page.agent.tick();
  }
  await (wait > 0 ? sleep(wait) : new Promise(setImmediate));
  if (performance.now() - ticked >= 500) {
    ticked = performance.now();
    const now = JSON.stringify(pages[0].agent.view().matches.map((m) => [m.id, m.players.map((p) => `${p.name}${p.state === "dead" ? "†" : ""}`)]));
    if (now !== lobby) {
      lobby = now;
      console.log(`[${((performance.now() - began) / 1000).toFixed(0).padStart(3)} s] lobby: ${JSON.parse(now).map(([id, players]) => `${id} ${players.join(" ")}`).join(" | ") || "no matches"}`);
    }
  }
}

const matches = new Set(events.filter((e) => e.match).map((e) => e.match.id));
const launched = events.filter((e) => e.state === "playing").map((e) => e.match?.id);
const died = events.filter((e) => e.state === "dead");
const back = events.filter((e, i) => e.state === "idle" && events.slice(0, i).some((d) => d.page === e.page && d.match));
const again = events.some((e) => e.match && back.some((b) => b.page === e.page && b.at < e.at));
console.error(`lobby: ${matches.size} matches made, ${new Set(launched).size} launched, ${died.length} deaths, ${back.length} returns to the queue, ${again ? "a returned player was matched again" : "nobody matched twice"}`);
process.exit(new Set(launched).size >= 1 && back.length >= 1 && again ? 0 : 1);
