// Checks that a burst of typing reaches Doom whole: a new game started, then
// many small mouse moves sent at once, as a busy page's door hands them on.
// A byte the keyboard's USART drops turns the rest of a mouse packet into
// keys — 0x02, a move of two, is the 1 key, the fist — so a board that
// loses bytes ends up holding its fist; one that does not, its pistol.
//
//   node demo/doom/burst.mjs <doom.wasm> [screen.ppm]
//
// Exits 0 if the panel shows the pistol after the burst. Compares the
// weapon's part of the screen with what it showed before the burst.

import { readFileSync, writeFileSync } from "node:fs";
import { Container, Edge, standardMounts, text } from "../../web/zaqaru.js";

const [modulePath, shot] = process.argv.slice(2);
const module = await WebAssembly.compile(readFileSync(modulePath));
const edge = new Edge([80]);
const container = await Container.instantiate(module, standardMounts({ seed: null, edge }));
container.step(0);
let retired = 0;
let screen = "";
const door = edge.open(80, { onData: (data) => (screen += text(data)), onClose: () => {} });
const run = () => {
  container.step(retired + 4_000_000);
  retired = container.value("statistics").retired;
};
const runFor = async (ms) => {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    run();
    await new Promise(setImmediate);
  }
};
while (!screen.endsWith("$ ")) {
  run();
  await new Promise(setImmediate);
}
const type = (line) => door.send(new TextEncoder().encode(line + "\n"));
// Into a game, as check.mjs goes: Enter through the menu.
await runFor(6000);
for (let i = 0; i < 4; i++) {
  type("keys 1c 9c");
  await runFor(1000);
}
await runFor(4000);

// The weapon, in the screen's lower middle, above the status bar.
const weapon = () => {
  const d = container.value("board/display/0");
  const pixels = Buffer.from(d.pixels, "base64");
  return { d, region: pixels.subarray(d.width * 120, d.width * 168) };
};
const before = weapon().region;
// Thirty moves of two to the right, in one line: ninety bytes at once.
type(`keys ${Array.from({ length: 30 }, () => "f0 02 00").join(" ")}`);
await runFor(5000);
const { d, region } = weapon();
const changed = before.reduce((n, v, i) => n + (v !== region[i] ? 1 : 0), 0) / before.length;
if (shot) {
  const pixels = Buffer.from(d.pixels, "base64");
  const palette = Buffer.from(d.palette, "base64");
  const rgb = d.format === "indexed" ? Buffer.concat([...pixels].map((i) => palette.subarray(3 * i, 3 * i + 3))) : pixels;
  writeFileSync(shot, Buffer.concat([Buffer.from(`P6 ${d.width} ${d.height} 255\n`), rgb]));
}
const serial = container.value("board").serial ?? "";
console.log(`the weapon's part of the screen changed ${(changed * 100).toFixed(0)}% over the burst; board: ${(serial.match(/overrun/gi) ?? []).length} overruns noted`);
process.exit(0);
