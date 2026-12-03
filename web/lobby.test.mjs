// Checks `lobby.js` under Node, without boards: node --test web/lobby.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "./lan.js";
import { LobbyAgent, clientArgs, serverArgs } from "./lobby.js";

/// Pages on one hub: each an agent, a stand-in port and bench, and a serial
/// line the test writes to as the board's game would.
function pages(names, size) {
  const hub = new Hub();
  let clock = 0;
  const now = () => clock;
  const all = names.map((name, i) => {
    const page = { name, said: [], serial: "", port: {}, bench: { tell: (line) => page.said.push(line) } };
    page.agent = new LobbyAgent({ id: `id-${name}`, name, hub, port: page.port, bench: page.bench, serial: () => page.serial, host: i === 0, size, now });
    page.agent.address = `fe80::${i + 1}`;
    return page;
  });
  const tick = (ms = 2_100) => {
    clock += ms;
    for (const page of all) page.agent.tick();
  };
  return { all, tick };
}

test("a queue quads off, a death goes back to it, and a match ends with one left", () => {
  const { all, tick } = pages(["ann", "bob", "cy"], 2);
  const [ann, bob, cy] = all;
  tick();
  tick();
  // The two longest waiting are a match; ann serves it, as the first.
  assert.deepEqual(ann.said.at(-1), `args ${serverArgs(2)}`);
  assert.equal(bob.said.filter((l) => l.startsWith("args")).length, 0, "not until the server is up");
  ann.serial += "doom: waiting\n";
  tick();
  assert.deepEqual(bob.said.at(-1), `args ${clientArgs("fe80::1")}`);
  assert.equal(cy.said.filter((l) => l.startsWith("args")).length, 0, "cy waits for the next match");
  ann.serial += "doom: launched\n";
  bob.serial += "doom: waiting\ndoom: launched\n";
  tick();
  assert.equal(ann.agent.lobby.matches[0].launched, true);
  // bob dies, leaves, and is back in the queue; ann is the last alive, so
  // the match is over and she returns too.
  bob.serial += "doom: dead\ndoom: left\n";
  tick();
  assert.equal(bob.said.at(-1), "args", "bob's board back to a game of its own");
  assert.equal(ann.said.at(-1), "args", "the match is over: ann's too");
  tick();
  // And the queue quads off again, cy first: she has waited longest.
  assert.equal(cy.said.at(-1), `args ${serverArgs(2)}`, "cy serves the next match");
  assert.equal(ann.agent.lobby.matches.length, 1);
});

test("markers are read once, however long the serial line has grown", () => {
  const { all, tick } = pages(["ann", "bob"], 2);
  const [ann] = all;
  tick();
  tick();
  assert.equal(ann.agent.state, "assigned");
  ann.serial = "x".repeat(4000) + "doom: waiting\n";
  tick();
  const served = ann.agent.lobby.matches.length;
  // The board serves only its latest 4 KiB: the start falls away.
  ann.serial = ann.serial.slice(-4000) + "more\n".repeat(30);
  ann.serial = ann.serial.slice(-4096);
  tick();
  assert.equal(served, 1);
  assert.equal(ann.agent.state, "serving", "waiting was read once, and nothing since was taken for it");
});

test("a page not heard from is forgotten, and its match ends", () => {
  const { all, tick } = pages(["ann", "bob"], 2);
  const [ann, bob] = all;
  tick();
  ann.serial += "doom: waiting\n";
  tick();
  assert.equal(ann.agent.lobby.matches.length, 1);
  // bob's page goes away: no more ticks from it.
  bob.agent.tick = () => {};
  for (let i = 0; i < 9; i++) tick();
  assert.equal(ann.agent.lobby.matches.length, 0);
  assert.deepEqual(ann.agent.lobby.queue.map((q) => q.name), ["ann"]);
});
