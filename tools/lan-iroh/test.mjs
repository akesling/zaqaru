// Two iroh nodes in one Node process, joined through n0's public relays:
// frames of both sizes cross each way, two hubs joined by the link pass a
// broadcast, and pings give the round trip.
//
//   node tools/lan-iroh/test.mjs [pings]
//
// Needs web/lan-iroh/ built by build.sh, and the network.

import { createNode, IrohLink } from "../../web/lan-iroh.js";
import { Hub } from "../../web/lan.js";

const PINGS = Number(process.argv[2] ?? 20);

/// Rejects if `promise` takes longer than `ms`, naming what it waited for.
function within(ms, what, promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms: ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/// A frame of `size` bytes to `dst` from `src`, its payload a count from
/// `seed`, so that a frame that arrives can be checked byte for byte.
function frame(size, seed, dst = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff], src = [2, 0, 0, 0, 0, seed & 0xff]) {
  const f = new Uint8Array(size);
  f.set(dst, 0);
  f.set(src, 6);
  f[12] = 0x88;
  f[13] = 0xb5; // a local experimental EtherType
  for (let i = 14; i < size; i++) f[i] = (seed + i) & 0xff;
  return f;
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

let failed = false;
function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed = true;
}

const t0 = performance.now();
const [a, b] = await within(30000, "binding both nodes to a relay", Promise.all([createNode(), createNode()]));
console.log(`bound in ${(performance.now() - t0).toFixed(0)} ms`);
console.log(`a: ${a.ticket()}`);
console.log(`b: ${b.ticket()}`);

const t1 = performance.now();
const [atA, atB] = await within(30000, "b dialling a", Promise.all([a.accept(), b.dial(a.ticket())]));
console.log(`connected in ${(performance.now() - t1).toFixed(0)} ms`);
check(atA.remoteId() === b.id() && atB.remoteId() === a.id(), "each side sees the other's id");
console.log(`max datagram: a ${atA.maxDatagram()}, b ${atB.maxDatagram()} bytes`);

// Each size each way, checked byte for byte.
for (const size of [60, 1514]) {
  for (const [name, from, to] of [["a -> b", atA, atB], ["b -> a", atB, atA]]) {
    const sent = frame(size, size + name.length);
    from.send(sent);
    const got = await within(10000, `${size} bytes ${name}`, to.recv());
    const how = size <= from.maxDatagram() ? "datagram" : "stream";
    check(same(got, sent), `${size}-byte frame ${name} (${how})`);
  }
}

// Pings: b sends, a echoes, b times the round trip.
async function ping(size) {
  const rtts = [];
  for (let i = 0; i < PINGS; i++) {
    const sent = frame(size, i);
    const start = performance.now();
    atB.send(sent);
    const echo = await within(10000, `ping ${i} at a`, atA.recv());
    atA.send(echo);
    const back = await within(10000, `ping ${i} back at b`, atB.recv());
    rtts.push(performance.now() - start);
    if (!same(back, sent)) {
      check(false, `ping ${i} of ${size} bytes came back changed`);
      break;
    }
  }
  rtts.sort((x, y) => x - y);
  const at = (q) => rtts[Math.min(rtts.length - 1, Math.floor(q * rtts.length))].toFixed(1);
  const mean = (rtts.reduce((s, x) => s + x, 0) / rtts.length).toFixed(1);
  console.log(`rtt ${size} bytes over ${rtts.length} pings: min ${at(0)} median ${at(0.5)} p90 ${at(0.9)} max ${at(1)} mean ${mean} ms`);
}
await ping(60);
await ping(1514);

// Two hubs joined by the link: a broadcast from a port on one reaches a
// port on the other, and nothing echoes back to where it came from.
const hubA = new Hub();
const hubB = new Hub();
const inbox = (name) => ({ name, frames: [], deliver(f) { this.frames.push(f); } });
const portA = hubA.attach(inbox("port on a"));
const portB = hubB.attach(inbox("port on b"));
const linkA = hubA.attach(new IrohLink(atA));
const linkB = hubB.attach(new IrohLink(atB));
const hello = frame(342, 7);
hubA.send(portA, hello);
const deadline = performance.now() + 10000;
while (portB.frames.length === 0 && performance.now() < deadline) await new Promise((r) => setTimeout(r, 5));
check(portB.frames.length === 1 && same(portB.frames[0], hello), "a broadcast crosses from hub a to hub b");
check(portA.frames.length === 0, "and does not come back to its sender");

linkA.close();
linkB.close();
await within(5000, "closing a", a.close());
await within(5000, "closing b", b.close());
console.log(failed ? "FAILED" : "passed");
process.exit(failed ? 1 : 0);
