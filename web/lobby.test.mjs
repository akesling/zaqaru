// Checks `lobby.js` under Node, without boards: node --test web/lobby.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "./lan.js";
import { LobbyAgent, ROUND_WAIT_MS, clientArgs, serverArgs } from "./lobby.js";

/// Pages on one hub: each an agent, a stand-in port and bench, and a serial
/// line the test writes to as the board's game would.
function pages(names, size, { ready = false } = {}) {
  const hub = new Hub();
  let clock = 0;
  const now = () => clock;
  const all = names.map((name, i) => {
    const page = { name, said: [], serial: "", port: {}, bench: { tell: (line) => page.said.push(line) } };
    page.agent = new LobbyAgent({ id: `id-${name}`, name, hub, port: page.port, bench: page.bench, serial: () => page.serial, host: i === 0, size, ready, now });
    page.agent.address = `fe80::${i + 1}`;
    return page;
  });
  const tick = (ms = 2_100) => {
    clock += ms;
    for (const page of all) page.agent.tick();
  };
  return { all, tick };
}
const lastArgs = (page) => page.said.filter((l) => l.startsWith("args")).at(-1);

test("nobody plays until they say they are ready", () => {
  const { all, tick } = pages(["ann", "bob"], 2);
  tick();
  tick();
  assert.equal(lastArgs(all[0]), undefined);
  assert.equal(all[0].agent.lobby.here.length, 2);
});

test("ready players fill a round, which starts when full; a death ends a match of two", () => {
  const { all, tick } = pages(["ann", "bob", "cy"], 2, { ready: true });
  const [ann, bob, cy] = all;
  tick();
  tick();
  // The two ready longest are the round; it is full, so it starts, and
  // ann, first, serves it.
  assert.equal(lastArgs(ann), `args ${serverArgs(2)}`);
  assert.equal(lastArgs(bob), undefined, "not until the server is up");
  ann.serial += "doom: waiting\n";
  tick();
  assert.equal(lastArgs(bob), `args ${clientArgs("fe80::1")}`);
  assert.equal(lastArgs(cy), undefined, "cy waits for the next round");
  ann.serial += "doom: launched\n";
  bob.serial += "doom: waiting\ndoom: launched\n";
  tick();
  assert.equal(ann.agent.lobby.matches[0].launched, true);
  // bob dies and leaves; ann is the last alive, so the match is over.
  bob.serial += "doom: dead\ndoom: left\n";
  tick();
  assert.equal(lastArgs(bob), "args", "bob's board back to a game of its own");
  assert.equal(lastArgs(ann), "args", "and ann's");
  tick();
  // Still ready, they are in the next round with cy, who has waited longest
  // and so serves it.
  assert.equal(lastArgs(cy), `args ${serverArgs(2)}`);
});

test("a round of two that is not full starts after it has waited", () => {
  const { all, tick } = pages(["ann", "bob", "cy"], 4);
  const [ann, bob] = all;
  ann.agent.setReady(true);
  bob.agent.setReady(true);
  tick();
  tick();
  assert.equal(lastArgs(ann), undefined, "two of four: the round waits");
  assert.equal(ann.agent.lobby.round.players.length, 2);
  for (let waited = 0; waited <= ROUND_WAIT_MS; waited += 2_100) tick();
  assert.equal(lastArgs(ann), `args ${serverArgs(2)}`, "and then starts with the two");
});

test("a party plays together when its leader starts it, and not before", () => {
  const { all, tick } = pages(["ann", "bob", "cy", "dee"], 4);
  const [ann, bob, cy, dee] = all;
  bob.agent.startParty();
  cy.agent.joinParty(bob.agent.id);
  dee.agent.setReady(true);
  tick();
  tick();
  assert.equal(lastArgs(bob), undefined, "a party waits for its leader");
  assert.deepEqual(ann.agent.lobby.parties[0].members.map((m) => m.name).sort(), ["bob", "cy"]);
  cy.agent.play();
  tick();
  assert.equal(lastArgs(bob), undefined, "only the leader starts it");
  bob.agent.play();
  tick();
  assert.equal(lastArgs(bob), `args ${serverArgs(2)}`, "its leader serves it");
  bob.serial += "doom: waiting\n";
  tick();
  assert.equal(lastArgs(cy), `args ${clientArgs("fe80::2")}`);
  assert.equal(lastArgs(dee), undefined, "a ready player is not put in a party's match");
  assert.equal(lastArgs(ann), undefined);
});

test("markers are read once, however long the serial line has grown", () => {
  const { all, tick } = pages(["ann", "bob"], 2, { ready: true });
  const [ann] = all;
  tick();
  tick();
  assert.equal(ann.agent.state, "assigned");
  ann.serial = "x".repeat(4000) + "doom: waiting\n";
  tick();
  // The board serves only its latest 4 KiB: the start falls away.
  ann.serial = ann.serial.slice(-4000) + "more\n".repeat(30);
  ann.serial = ann.serial.slice(-4096);
  tick();
  assert.equal(ann.agent.state, "serving", "waiting was read once, and nothing since was taken for it");
});

test("a page not heard from is forgotten, and its match ends", () => {
  const { all, tick } = pages(["ann", "bob"], 2, { ready: true });
  const [ann, bob] = all;
  tick();
  tick();
  ann.serial += "doom: waiting\n";
  tick();
  assert.equal(ann.agent.lobby.matches.length, 1);
  // bob's page goes away: it says nothing more, and hears nothing.
  bob.agent.tick = () => {};
  bob.agent.hub.detach(bob.agent);
  for (let i = 0; i < 9; i++) tick();
  assert.equal(ann.agent.lobby.matches.length, 0);
  assert.deepEqual(ann.agent.lobby.here.map((p) => p.name), ["ann"]);
});
