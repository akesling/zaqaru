// Checks that boards on a LAN see each other: several Hubris benches under
// Node, each container's board Ethernet granted a port on one hub (see
// web/lan.js), so that every board's frames reach the others as they
// would through a switch. Then the first bench's host pings all nodes, and
// each board on the LAN answers it.
//
//   node demo/hubris/lan.mjs <hubris.wasm> [boards] [--iroh]       boards: 2 by default
//
// With --iroh, each bench has a hub of its own, as each page does, and the
// hubs are joined over iroh (see web/lan-iroh.js): bench 0's node accepts a
// link from each of the others, which dial its ticket through n0's relays.
// The boards cannot tell the difference.
//
// Exits 0 when the host heard an echo reply from every board, each from
// an address of its own — which is each board having made its own MAC of
// the UID its port gave it.

import { readFileSync } from "node:fs";
import { Container, Edge, KIND, standardMounts, text } from "../../web/zaqaru.js";
import { Hub, LanPort, uidFor } from "../../web/lan.js";

const iroh = process.argv.includes("--iroh");
const [modulePath, asked] = process.argv.slice(2).filter((a) => a !== "--iroh");
if (!modulePath) {
  console.error("usage: node demo/hubris/lan.mjs <hubris.wasm> [boards]");
  process.exit(2);
}
const count = Number(asked ?? 2);
const PORT = 80;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const module = await WebAssembly.compile(readFileSync(modulePath));
const hubs = Array.from({ length: iroh ? count : 1 }, () => new Hub());
if (iroh) {
  const { createNode, IrohLink } = await import("../../web/lan-iroh.js");
  const nodes = await Promise.all(hubs.map(() => createNode()));
  const ticket = nodes[0].ticket();
  for (let seat = 1; seat < count; seat++) {
    const [dialled, accepted] = await Promise.all([nodes[seat].dial(ticket), nodes[0].accept()]);
    hubs[seat].attach(new IrohLink(dialled));
    hubs[0].attach(new IrohLink(accepted));
  }
  console.error(`lan: ${count} hubs joined over iroh, through ${ticket.split("@")[1] ?? "discovery"}`);
}
const benches = [];
for (let seat = 0; seat < count; seat++) {
  const edge = new Edge([PORT]);
  const port = new LanPort(uidFor(seat), hubs[iroh ? seat : 0]);
  const mounts = standardMounts({ seed: null, edge, lan: port });
  const container = await Container.instantiate(module, mounts);
  container.step(0);
  benches.push({ seat, edge, port, container, retired: 0, screen: "" });
}

// Runs every bench a slice at a time, round the table, until `done()` or
// `limit` ms pass; idle benches wait as long as the slowest asks.
async function runUntil(done, limit) {
  const from = performance.now();
  while (!done() && performance.now() - from < limit) {
    let wait = 50;
    for (const bench of benches) {
      const turn = bench.container.step(bench.retired + 4_000_000);
      bench.retired = bench.container.value("statistics").retired;
      if (turn.kind === KIND.FINISHED) throw `bench ${bench.seat} exited ${turn.status}`;
      wait = turn.kind === KIND.IDLE ? Math.min(wait, Math.max(turn.wait, 1)) : 0;
    }
    await (wait > 0 ? sleep(Math.min(wait, 20)) : new Promise(setImmediate));
  }
  return done();
}

const first = benches[0];
const session = first.edge.open(PORT, { onData: (data) => (first.screen += text(data)), onClose: () => {} });
if (!(await runUntil(() => first.screen.endsWith("$ "), 120_000))) {
  console.error(`lan: no prompt on bench 0: ${JSON.stringify(first.screen)}`);
  process.exit(1);
}
console.error(`lan: ${count} boards up; bench 0 greeted`);

// Let every board's stack come up and say something on the LAN.
await runUntil(() => false, 3_000);

// Pinging all nodes, a few times: a board answering for the first time
// asks for the host's MAC first, and drops the reply it was sending.
const answered = new Set();
for (let round = 1; round <= 4 && answered.size < count; round++) {
  const mark = first.screen.length;
  session.send(new TextEncoder().encode("ping\n"));
  await runUntil(() => first.screen.length > mark && first.screen.endsWith("\n$ "), 30_000);
  const said = first.screen.slice(mark);
  for (const [, from] of said.matchAll(/echo reply from \[(fe80::[0-9a-f:]+)\]/g)) answered.add(from);
  console.log(`ping ${round}:\n${said.trim()}`);
}

for (const bench of benches) {
  console.error(`lan: bench ${bench.seat}: ${bench.port.sent} frames sent, ${bench.port.received} received, ${bench.port.dropped} dropped`);
}
console.error(`lan: the hubs carried ${hubs.reduce((n, h) => n + h.frames, 0)} frames; ${answered.size} of ${count} boards answered: ${[...answered].join(", ")}`);
process.exit(answered.size === count ? 0 : 1);
