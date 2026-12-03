// Three nodes in one Node process join one lobby through n0's public
// relays: one of them ends up holding the beacon, and a message each
// broadcasts reaches the other two. Then the beacon's page leaves, and a
// fourth node joining afterwards still finds the two that stayed.
//
//   node tools/lan-iroh/lobby-test.mjs
//
// Needs web/lan-iroh/ built by build.sh, and the network.

import { createNode } from "../../web/lan-iroh.js";

const NAME = `test-${Math.random().toString(36).slice(2, 10)}`;
const short = (id) => id.slice(0, 8);
const ms = (t) => `${t.toFixed(0)} ms`;

function within(ms, what, promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms: ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

let failed = false;
function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed = true;
}

/// Waits until `test()` holds, polling, for up to `ms`.
async function until(ms, test) {
  const deadline = performance.now() + ms;
  while (!test() && performance.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  return test();
}

/// Reads every lobby's messages into `got`, keyed by text, with the time each came.
function listen(member) {
  member.got = new Map();
  (async () => {
    for (;;) {
      let m;
      try {
        m = await member.lobby.recv();
      } catch {
        return;
      }
      member.got.set(new TextDecoder().decode(m.bytes), { from: m.from, at: performance.now() });
    }
  })();
}

async function join(name, node) {
  const t = performance.now();
  const lobby = await within(30000, `${name} joining`, node.joinLobby(NAME));
  const member = { name, node, lobby, id: node.id(), joinMs: performance.now() - t };
  listen(member);
  return member;
}

/// Each of `senders` broadcasts; each of `members` other than the sender
/// has to hear it, from the sender's id. Returns the latencies.
async function exchange(round, senders, members) {
  const latencies = [];
  for (const s of senders) {
    const text = `${round} from ${s.name}`;
    const sent = performance.now();
    await s.lobby.broadcast(new TextEncoder().encode(text));
    for (const m of members) {
      if (m === s) continue;
      const ok = await until(15000, () => m.got.has(text));
      const got = m.got.get(text);
      check(ok && got.from === s.id, `${m.name} hears ${s.name} (${round})`);
      if (ok) latencies.push(got.at - sent);
    }
    check(!s.got.has(text), `${s.name} does not hear itself (${round})`);
  }
  return latencies;
}

/// Waits until one member holds the beacon and every member is a neighbour
/// of it, then a little more for gossip's broadcast tree.
async function settle(members) {
  const ok = await until(40000, () =>
    members.filter((m) => m.lobby.isBeacon()).length === 1 &&
    members.every((m) => m.lobby.peers().includes(m.lobby.beaconId())));
  await new Promise((r) => setTimeout(r, 1000));
  return ok;
}

function summary(what, xs) {
  if (xs.length === 0) return console.log(`${what}: none`);
  xs = [...xs].sort((a, b) => a - b);
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  console.log(`${what}: n ${xs.length} min ${ms(xs[0])} median ${ms(xs[Math.floor(xs.length / 2)])} max ${ms(xs.at(-1))} mean ${ms(mean)}`);
}

console.log(`lobby ${NAME}`);
const t0 = performance.now();
const nodes = await within(30000, "binding nodes", Promise.all([createNode(), createNode(), createNode()]));
console.log(`3 nodes bound in ${ms(performance.now() - t0)}`);

// All three at once: the hardest case for the beacon, since none finds one.
const members = await Promise.all(nodes.map((n, i) => join(`n${i + 1}`, n)));
for (const m of members) console.log(`${m.name} ${short(m.id)} joined in ${ms(m.joinMs)}, beacon ${m.lobby.isBeacon()}, peers ${m.lobby.peers().map(short).join(" ")}`);
const oneBeacon = await until(40000, () => members.filter((m) => m.lobby.isBeacon()).length === 1);
check(oneBeacon, `exactly one beacon (${members.filter((m) => m.lobby.isBeacon()).map((m) => m.name).join(", ") || "none"}) after ${ms(performance.now() - t0)}`);
// A page that gave its beacon up rejoins through the other; gossip does not
// keep what it sends while it has no neighbour, so let the swarm settle.
const settled = await settle(members);
check(settled, `every member is the beacon's neighbour, ${ms(performance.now() - t0)} after binding`);
const latencies = await exchange("round 1", members, members);

// The beacon's page leaves; a fourth joins.
const beacon = members.find((m) => m.lobby.isBeacon()) ?? members[0];
const stay = members.filter((m) => m !== beacon);
await beacon.lobby.close();
await beacon.node.close();
console.log(`${beacon.name} (the beacon) left`);
let rejected = false;
await beacon.lobby.recv().catch(() => (rejected = true));
check(rejected, "recv rejects on a closed lobby");

const fourth = await join("n4", await createNode());
console.log(`n4 ${short(fourth.id)} joined in ${ms(fourth.joinMs)}, beacon ${fourth.lobby.isBeacon()}, peers ${fourth.lobby.peers().map(short).join(" ")}`);
const all = [...stay, fourth];
for (const m of stay) console.log(`${m.name} beacon ${m.lobby.isBeacon()}`);
console.log(`n4 ${fourth.lobby.isBeacon() ? "took" : "did not take"} the beacon; it is held by ${all.filter((m) => m.lobby.isBeacon()).map((m) => m.name).join(", ") || "none"}`);
const t4 = performance.now();
check(await settle(all), `every member is the new beacon's neighbour, ${ms(performance.now() - t4)} after n4 joined`);
const latencies4 = await exchange("round 2", all, all);
check(all.filter((m) => m.lobby.isBeacon()).length === 1, `exactly one beacon after (${all.filter((m) => m.lobby.isBeacon()).map((m) => m.name).join(", ") || "none"})`);

summary("join latency, first three (concurrent)", members.map((m) => m.joinMs));
summary("join latency, n4", [fourth.joinMs]);
summary("message latency, round 1", latencies);
summary("message latency, round 2", latencies4);

for (const m of all) {
  await m.lobby.close();
  await within(5000, `closing ${m.name}`, m.node.close());
}
console.log(failed ? "FAILED" : "passed");
process.exit(failed ? 1 : 0);
