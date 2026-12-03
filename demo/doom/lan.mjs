// Plays a Doom netgame between boards on a LAN, under Node: the first
// board's firmware is a netgame's server (app-doom-server*.toml in the
// Hubris fork's doom-net branch), the others clients that find it on the
// LAN (-autojoin), each container's board Ethernet on one hub (web/lan.js),
// or with --iroh on hubs of their own joined over iroh.
//
//   node demo/doom/lan.mjs <server.wasm> <client.wasm> [boards] [seconds] [--iroh]
//
// Prints what each board's game printed on its serial line, and how many
// frames each panel was shown, a second at a time. Exits 0 if every board
// drew frames after the game launched: the netgame ran on all of them.

import { readFileSync } from "node:fs";
import { Container, Edge, KIND, standardMounts } from "../../web/zaqaru.js";
import { Hub, LanPort, uidFor } from "../../web/lan.js";

const iroh = process.argv.includes("--iroh");
const [serverPath, clientPath, asked, long] = process.argv.slice(2).filter((a) => a !== "--iroh");
if (!clientPath) {
  console.error("usage: node demo/doom/lan.mjs <server.wasm> <client.wasm> [boards] [seconds] [--iroh]");
  process.exit(2);
}
const count = Number(asked ?? 2);
const seconds = Number(long ?? 120);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const [server, client] = await Promise.all([serverPath, clientPath].map((p) => WebAssembly.compile(readFileSync(p))));
const hubs = Array.from({ length: iroh ? count : 1 }, () => new Hub());
if (iroh) {
  const { createNode, IrohLink } = await import("../../web/lan-iroh.js");
  const nodes = await Promise.all(hubs.map(() => createNode()));
  for (let seat = 1; seat < count; seat++) {
    const [dialled, accepted] = await Promise.all([nodes[seat].dial(nodes[0].ticket()), nodes[0].accept()]);
    hubs[seat].attach(new IrohLink(dialled));
    hubs[0].attach(new IrohLink(accepted));
  }
  console.error(`lan: ${count} hubs joined over iroh`);
}
const boards = [];
for (let seat = 0; seat < count; seat++) {
  const port = new LanPort(uidFor(seat), hubs[iroh ? seat : 0]);
  const mounts = standardMounts({ seed: null, edge: new Edge([80]), lan: port });
  const container = await Container.instantiate(seat === 0 ? server : client, mounts);
  container.step(0);
  boards.push({ seat, port, container, retired: 0, serial: "", frames: 0, launched: null });
}

const began = performance.now();
let last = 0;
while (performance.now() - began < seconds * 1000) {
  let wait = 20;
  for (const board of boards) {
    const turn = board.container.step(board.retired + 4_000_000);
    board.retired = board.container.value("statistics").retired;
    if (turn.kind === KIND.FINISHED) throw `board ${board.seat}'s container exited ${turn.status}`;
    wait = turn.kind === KIND.IDLE ? Math.min(wait, Math.max(turn.wait, 1)) : 0;
  }
  await (wait > 0 ? sleep(wait) : new Promise(setImmediate));
  const at = (performance.now() - began) / 1000;
  if (at - last < 1) continue;
  last = at;
  const line = [];
  for (const board of boards) {
    const state = board.container.value("board");
    const said = state.serial ?? "";
    // What is new on the serial line since the last look.
    const fresh = said.startsWith(board.serial) ? said.slice(board.serial.length) : said.slice(-200);
    board.serial = said;
    for (const text of fresh.split("\n").map((l) => l.trim()).filter(Boolean)) console.log(`[${at.toFixed(0).padStart(3)} s] board ${board.seat}: ${text}`);
    const frames = state.display?.frames ?? 0;
    if (board.launched === null && /launch|Starting|deathmatch|Player \d/i.test(said)) board.launched = frames;
    board.frames = frames;
    line.push(`b${board.seat} ${state.simulated_ms.toFixed(0)} ms ${frames} fr`);
  }
  console.error(`[${at.toFixed(0).padStart(3)} s] ${line.join(" · ")} · lan ${boards.map((b) => `${b.port.sent}/${b.port.received}`).join(" ")}`);
}

const played = boards.every((b) => b.launched !== null && b.frames > b.launched + 35);
console.error(`lan: ${played ? "every board played on after the launch" : "not every board played"}: ${boards.map((b) => `board ${b.seat} launched at frame ${b.launched}, now ${b.frames}`).join("; ")}`);
process.exit(played ? 0 : 1);
