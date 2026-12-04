// Checks `lobby.js` under Node, without boards or a network: pages on an
// in-memory gossip bus. node --test web/lobby.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { LobbyAgent, ROUND_WAIT_MS, clientArgs, serverArgs } from "./lobby.js";

/// Pages in one lobby: each an agent, a bench, a serial line the test writes
/// to as the board's game would, and the links it has made.
function pages(names, size, { ready = false } = {}) {
  let clock = 1;
  const now = () => clock;
  const all = [];
  const bus = (from) => ({
    broadcast: (message) => {
      for (const page of all) if (page.agent.id !== from && !page.gone) page.agent.hear(from, structuredClone(message));
    },
  });
  for (const [i, name] of names.entries()) {
    const id = `${String(i).padStart(2, "0")}-${name}`;
    const page = { name, said: [], serial: `doom: address fe80::${i + 1}\n`, links: [], gone: false };
    page.agent = new LobbyAgent({
      id,
      name,
      space: bus(id),
      link: (to) => (page.links.push(to), () => page.links.splice(page.links.indexOf(to), 1)),
      bench: { tell: (line) => page.said.push(line) },
      serial: () => page.serial,
      size,
      ready,
      now,
    });
    all.push(page);
  }
  const tick = (ms = 2_100) => {
    clock += ms;
    for (const page of all) if (!page.gone) page.agent.tick();
  };
  return { all, tick };
}
const lastArgs = (page) => page.said.filter((l) => l.startsWith("args")).at(-1);

test("nobody plays until they say they are ready, and everyone sees everyone", () => {
  const { all, tick } = pages(["ann", "bob"], 2);
  tick();
  tick();
  assert.equal(lastArgs(all[0]), undefined);
  assert.deepEqual(all[1].agent.view().everyone.map((p) => p.name).sort(), ["ann", "bob"]);
});

test("the longest ready proposes and serves; the rest link to it and join; a death ends a match of two", () => {
  const { all, tick } = pages(["ann", "bob", "cy"], 2);
  const [ann, bob, cy] = all;
  tick();
  ann.agent.setReady(true);
  tick();
  bob.agent.setReady(true);
  tick();
  cy.agent.setReady(true);
  tick();
  // ann, ready longest, proposed ann and bob; bob accepted; ann serves.
  assert.equal(lastArgs(ann), `args ${serverArgs(2)}`);
  assert.equal(lastArgs(bob), undefined, "not until the server is up");
  ann.serial += "doom: waiting\n";
  tick();
  assert.deepEqual(bob.links, [ann.agent.id], "bob's LAN linked to ann's page");
  assert.equal(lastArgs(bob), `args ${clientArgs("fe80::1")}`);
  assert.equal(lastArgs(cy), undefined, "cy waits for the next round");
  ann.serial += "doom: launched\n";
  bob.serial += "doom: waiting\ndoom: launched\n";
  tick();
  assert.equal(cy.agent.view().matches.length, 1, "cy sees the match");
  // bob dies and leaves; ann is the last alive, so the match is over.
  bob.serial += "doom: dead\ndoom: left\n";
  tick();
  assert.equal(lastArgs(bob), "args", "bob's board back to a game of its own");
  assert.deepEqual(bob.links, [], "and off ann's LAN");
  assert.equal(lastArgs(ann), "args", "and ann's");
  tick();
  tick();
  // Still ready, they are in the next round with cy, ready longest now,
  // who proposes and serves it.
  assert.equal(lastArgs(cy), `args ${serverArgs(2)}`);
});

test("a round of two that is not full starts after it has waited", () => {
  const { all, tick } = pages(["ann", "bob", "cy"], 4);
  const [ann, bob] = all;
  tick();
  ann.agent.setReady(true);
  bob.agent.setReady(true);
  tick();
  tick();
  assert.equal(lastArgs(ann), undefined, "two of four: the round waits");
  for (let waited = 0; waited <= ROUND_WAIT_MS; waited += 2_100) tick();
  assert.equal(lastArgs(ann) ?? lastArgs(bob), `args ${serverArgs(2)}`, "and then starts with the two");
});

test("a party plays together when its leader starts it, and not before", () => {
  const { all, tick } = pages(["ann", "bob", "cy", "dee"], 4);
  const [ann, bob, cy, dee] = all;
  tick();
  bob.agent.startParty();
  cy.agent.joinParty(bob.agent.id);
  dee.agent.setReady(true);
  tick();
  tick();
  assert.equal(lastArgs(bob), undefined, "a party waits for its leader");
  cy.agent.play();
  tick();
  assert.equal(lastArgs(cy), undefined, "only the leader starts it");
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
  assert.equal(lastArgs(ann), `args ${serverArgs(2)}`);
  ann.serial = "x".repeat(4000) + "doom: waiting\n";
  tick();
  ann.serial = (ann.serial + "more\n".repeat(30)).slice(-4096);
  tick();
  assert.equal(ann.agent.state, "serving", "waiting was read once, and nothing since was taken for it");
});

test("a server whose page goes ends its match for the rest", () => {
  const { all, tick } = pages(["ann", "bob"], 2, { ready: true });
  const [ann, bob] = all;
  tick();
  tick();
  ann.serial += "doom: waiting\n";
  tick();
  assert.equal(bob.agent.match?.server, ann.agent.id);
  ann.gone = true;
  for (let i = 0; i < 9; i++) tick();
  assert.equal(bob.agent.match, null, "bob is back in the lobby");
  assert.deepEqual(bob.links, []);
  assert.deepEqual(bob.agent.view().everyone.map((p) => p.name), ["bob"]);
});

test("a match's frags are told by name, and its winner by everyone", () => {
  const { all, tick } = pages(["ann", "bob", "cy"], 3, { ready: true });
  const [ann, bob, cy] = all;
  tick();
  tick();
  ann.serial += "doom: waiting\n";
  tick();
  for (const [i, page] of all.entries()) page.serial += `doom: launched\ndoom: player ${i + 1}\n`;
  tick();
  // bob kills cy; ann's board, like every board in the game, says so.
  for (const page of all) page.serial += "doom: frag 2 3\n";
  cy.serial += "doom: dead\ndoom: left\n";
  tick();
  const view = ann.agent.view();
  assert.deepEqual(view.match.frags.map((f) => [f.killer, f.victim]), [["bob", "cy"]]);
  assert.equal(view.match.alive, 2);
  // ann falls into the nukage: no one's frag; bob is the last alive.
  for (const page of all) page.serial += "doom: frag 0 1\n";
  ann.serial += "doom: dead\n";
  tick();
  for (const page of [ann, bob, cy]) {
    const result = page.agent.view().result;
    assert.equal(result?.winner, "bob", `${page.name} hears that bob won`);
  }
  assert.equal(bob.agent.view().result.you, true);
});

test("the round forming is in every page's view: its seats, and when it starts", () => {
  const { all, tick } = pages(["ann", "bob", "cy"], 4);
  const [ann, bob, cy] = all;
  tick();
  assert.deepEqual(ann.agent.view().round.seats, [], "no one is ready");
  assert.equal(ann.agent.view().round.startsIn, null);
  ann.agent.setReady(true);
  tick();
  assert.deepEqual(cy.agent.view().round.seats, [{ name: "ann", me: false }]);
  assert.equal(cy.agent.view().round.startsIn, null, "one player is no round");
  bob.agent.setReady(true);
  tick();
  // ann, ready longest, proposes it; the others count down with her.
  const mine = ann.agent.view().round;
  assert.deepEqual(mine.seats, [{ name: "ann", me: true }, { name: "bob", me: false }]);
  assert.equal(mine.startsIn, ROUND_WAIT_MS);
  for (const page of [bob, cy]) assert.equal(page.agent.view().round.startsIn, ROUND_WAIT_MS, `${page.name} was told when`);
  tick(4_200);
  for (const page of all) assert.equal(page.agent.view().round.startsIn, ROUND_WAIT_MS - 4_200, `${page.name} counts down`);
  // bob leaves it: the round is off, for everyone.
  bob.agent.setReady(false);
  tick();
  for (const page of all) assert.equal(page.agent.view().round.startsIn, null, `${page.name} sees it off`);
});

test("more ready players than a match seats wait for the round after", () => {
  const { all, tick } = pages(["ann", "bob", "cy"], 2);
  const [ann, bob, cy] = all;
  tick();
  // In one go, so no round of two starts before cy is ready too.
  for (const page of all) page.agent.setReady(true);
  const round = cy.agent.view().round;
  assert.equal(round.seats.length, 2);
  assert.deepEqual(round.waiting, [{ name: "cy", me: true }]);
});
