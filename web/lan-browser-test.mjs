// Two pages, one LAN: drives two debugger tabs in headless Chrome, the first
// hosting a LAN over iroh (`&lan=host`) and the second joining it from the
// first's invite link, and checks that their boards talk.
//
//   node web/lan-browser-test.mjs hubris <hubris.wasm> [--binary chrome]
//   node web/lan-browser-test.mjs doom <server.wasm> <client.wasm> [--seconds 90] [--shots DIR]
//   node web/lan-browser-test.mjs lobby <doom.wasm> [--pages 3] [--quad 2] [--seconds 600] [--shots DIR]
//
// --root DIR serves DIR rather than the repository, as a built site
// (tools/site/build-site.sh) is served; --play opens the lobby's pages in
// play mode.
//
// Modules are paths under web/, as the page loads them (demo/hubris.wasm). `hubris`:
// the first tab's bench pings, and both boards answer it. `doom`: the
// first tab's board serves a netgame and the second's joins it from the
// LAN; both screens must keep drawing frames after the launch, and with
// --shots each tab's screen is saved as a PNG.
//
// Serves the repository on a local port, as web/browser-test.mjs does, and
// talks to Chrome over the DevTools protocol.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, openSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

const root = (() => {
  const at = process.argv.indexOf("--root");
  return at > 0 ? process.argv[at + 1].replace(/\/?$/, "/") : new URL("..", import.meta.url).pathname;
})();
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const [scenario, ...modules] = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const binary = option("binary", process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
const seconds = Number(option("seconds", 90));
const shots = option("shots", null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".css": "text/css", ".json": "application/json" };

const server = createServer(async (request, response) => {
  const path = normalize(decodeURIComponent(new URL(request.url, "http://x").pathname));
  const file = join(root, path.endsWith("/") ? path + "index.html" : path);
  try {
    const body = await readFile(file);
    response.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

let failures = 0;
function check(name, condition, detail = "") {
  console.log(`${condition ? "ok  " : "FAIL"} ${name}${condition ? "" : ` ${detail}`}`);
  if (!condition) failures++;
}

// ---- Chrome, over the DevTools protocol: one browser, a tab per page ----------

const browserLog = `/tmp/zaqaru-lan-browser-${process.pid}.log`;
const debugPort = 9300 + Math.floor(Math.random() * 500);
const browser = spawn(binary, ["--headless=new", "--disable-gpu", "--no-sandbox", `--remote-debugging-port=${debugPort}`, `--user-data-dir=/tmp/zaqaru-lan-browser-${process.pid}`, "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "about:blank"], { stdio: ["ignore", "ignore", openSync(browserLog, "w")] });
let version = null;
for (let attempt = 0; attempt < 50 && !version; attempt++) {
  try {
    version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
  } catch {
    await sleep(200);
  }
}
if (!version) throw "chrome did not open its debugging port";
const socket = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => ((socket.onopen = resolve), (socket.onerror = reject)));
let next = 1;
const waiting = new Map();
const consoleLines = [];
socket.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && waiting.has(message.id)) {
    waiting.get(message.id)(message);
    waiting.delete(message.id);
  }
  if (message.method === "Runtime.exceptionThrown") consoleLines.push(`${message.sessionId?.slice(0, 6)} exception: ${message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text}`);
};
const send = (method, params = {}, sessionId) =>
  new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
async function tab(url) {
  const { result: { targetId } } = await send("Target.createTarget", { url, newWindow: true });
  const { result: { sessionId } } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Runtime.enable", {}, sessionId);
  return {
    evaluate: async (expression) => {
      const reply = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (reply.result?.exceptionDetails) throw reply.result.exceptionDetails.exception?.description ?? "evaluation failed";
      return reply.result?.result?.value;
    },
  };
}
async function until(what, test, limit) {
  const from = Date.now();
  while (Date.now() - from < limit) {
    const value = await test();
    if (value) return value;
    await sleep(500);
  }
  return null;
}

// ---- the two pages -----------------------------------------------------------

const firstModule = modules[0];
const secondModule = modules[1] ?? modules[0];
if (scenario === "lobby") {
  // Pages in a lobby, peer to peer, on the same firmware: each opens the
  // page with a name and nothing else, in a lobby of this run's own. In
  // matches of `--quad` (2), with three pages one always waits; the lobby
  // has to make matches, launch them, and take players back to the lobby
  // and into later matches.
  const pages = Number(option("pages", 3));
  const quad = Number(option("quad", 2));
  const space = `test-${process.pid}-${Date.now()}`;
  const names = ["ann", "bob", "cy", "dee", "eve"];
  const lobbyPage = (name) => `${origin}/web/?module=${encodeURIComponent(firstModule)}&live=80&terminal=80&lobby=${space}&name=${name}&quad=${quad}${args.includes("--play") ? "&play" : ""}`;
  const tabs = [];
  for (let i = 0; i < pages; i++) tabs.push(await tab(lobbyPage(names[i])));
  const panel = (t) => t.evaluate(`document.querySelector("#lobby-panel")?.innerText ?? ""`);
  const everyone = await until("every page seeing every other", async () => {
    const texts = await Promise.all(tabs.map(panel));
    return texts.every((text) => names.slice(0, pages).every((n) => text.includes(n))) ? texts : null;
  }, 180_000);
  check("every page sees everyone in the lobby, with no host", everyone !== null, (await Promise.all(tabs.map(panel))).join("\n---\n") + consoleLines.join("\n"));
  if (!everyone) finish();
  check("each page shows its own key and everyone's", /you are \w+ [0-9a-f]{8}…/.test(everyone[0]) && (everyone[0].match(/[0-9a-f]{8}…/g) ?? []).length >= pages + 1, everyone[0]);
  // Each player says they are ready, as a click on the panel's box would.
  for (const t of tabs) {
    await until("the lobby panel", () => t.evaluate(`!!document.querySelector('#lobby-panel [data-act="ready"]')`), 60_000);
    await t.evaluate(`document.querySelector('#lobby-panel [data-act="ready"]').click()`);
  }
  // Watch the matches go by, as each page's panel tells them.
  const seen = new Set();
  const playing = new Set();
  const from = Date.now();
  while (Date.now() - from < seconds * 1000 && seen.size < 3) {
    for (const [i, t] of tabs.entries()) {
      const text = await panel(t);
      for (const [, id] of text.matchAll(/match ([0-9a-f]{6}-\d+)/g)) seen.add(id);
      const mine = text.match(/— playing in (\S+)/);
      if (mine) playing.add(`${names[i]} ${mine[1]}`);
    }
    await sleep(2000);
  }
  console.log(`matches seen: ${[...seen].join(", ")}; playing: ${[...playing].join(", ")}`);
  check("pages play in a match", playing.size >= quad, [...playing].join(", "));
  check("the lobby makes later matches as players come back", seen.size >= 3, [...seen].join(", "));
  const players = new Set([...playing].map((p) => p.split(" ")[0]));
  check("every page gets to play", players.size === pages, [...players].join(", "));
  if (shots) {
    mkdirSync(shots, { recursive: true });
    for (const [i, t] of tabs.entries()) {
      writeFileSync(join(shots, `lobby-${names[i]}.txt`), await panel(t));
      const data = await t.evaluate(`document.querySelector("#screen canvas")?.toDataURL("image/png") ?? null`);
      if (data) writeFileSync(join(shots, `lobby-${names[i]}.png`), Buffer.from(data.split(",")[1], "base64"));
    }
    console.log(`panels and screens saved in ${shots}`);
  }
  finish();
}

const page = (module, lan) => `${origin}/web/?module=${encodeURIComponent(module)}&live=80&terminal=80&lan=${encodeURIComponent(lan)}`;
const host = await tab(page(firstModule, "host"));
const invite = await until("an invite link", () => host.evaluate(`document.querySelector("#lan-bar a")?.href ?? null`), 60_000);
const said = async (t) => t.evaluate(`[document.querySelector("#lan-bar")?.textContent, document.querySelector("#status")?.textContent].join(" | ")`);
check("the first page hosts a LAN and shows an invite link", invite !== null, `${await said(host)}\n${consoleLines.join("\n")}`);
if (!invite) finish();
const ticket = new URL(invite).searchParams.get("lan");
const guest = await tab(page(secondModule, ticket));
const joined = await until("the second page on the LAN", async () => /joined/.test((await guest.evaluate(`document.querySelector("#lan-bar")?.textContent ?? ""`)) ?? ""), 60_000);
check("the second page joins it from the ticket", joined);
const peers = await until("the host to see it", async () => /1 page joined/.test((await host.evaluate(`document.querySelector("#lan-bar")?.textContent ?? ""`)) ?? ""), 30_000);
check("the first page sees the second join", peers);

if (scenario === "hubris") {
  // Both benches up, then the first's host pings everyone it has heard.
  const prompt = (t) => t.evaluate(`document.querySelector("#term-out")?.textContent.endsWith("$ ") ?? false`);
  check("the first bench greets", await until("a prompt", () => prompt(host), 120_000));
  check("the second bench greets", await until("a prompt", () => prompt(guest), 120_000));
  await sleep(5_000);
  let answered = new Set();
  for (let round = 0; round < 4 && answered.size < 2; round++) {
    await host.evaluate(`(() => { const input = document.querySelector("#term-in"); input.value = "ping"; input.form.requestSubmit(); })()`);
    await sleep(8_000);
    const said = await host.evaluate(`document.querySelector("#term-out").textContent`);
    answered = new Set([...said.matchAll(/echo reply from \[(fe80::[0-9a-f:]+)\]/g)].map((m) => m[1]));
  }
  check("both boards answer the first page's ping", answered.size === 2, `heard ${[...answered].join(", ")}`);
  console.log(`boards: ${[...answered].join(", ")}`);
}

if (scenario === "doom") {
  // Each page's screen panel, sampled once a second: a game that runs
  // draws a different picture each time.
  const shown = async (t) => (await t.evaluate(`(() => { const s = document.querySelector("#screen"); return s && !s.hidden; })()`)) ?? false;
  check("the first page shows its board's screen", await until("a screen", () => shown(host), 120_000));
  check("the second page shows its board's screen", await until("a screen", () => shown(guest), 120_000));
  const picture = (t) => t.evaluate(`(() => { const c = document.querySelector("#screen canvas"); if (!c) return null; const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let h = 0; for (let i = 0; i < d.length; i += 97) h = (h * 31 + d[i]) >>> 0; return h; })()`);
  const seen = [new Set(), new Set()];
  const from = Date.now();
  while (Date.now() - from < seconds * 1000) {
    seen[0].add(await picture(host));
    seen[1].add(await picture(guest));
    await sleep(1000);
  }
  check("the host's screen keeps changing: its game runs", seen[0].size > 5, `${seen[0].size} different pictures`);
  check("the guest's screen keeps changing: its game runs", seen[1].size > 5, `${seen[1].size} different pictures`);
  if (shots) {
    mkdirSync(shots, { recursive: true });
    // The panel's own pixels, wherever it is on the page.
    const canvas = async (t) => Buffer.from((await t.evaluate(`document.querySelector("#screen canvas").toDataURL("image/png")`)).split(",")[1], "base64");
    writeFileSync(join(shots, "host.png"), await canvas(host));
    writeFileSync(join(shots, "guest.png"), await canvas(guest));
    console.log(`screens saved in ${shots}`);
  }
}

finish();

function finish() {
  if (consoleLines.length) console.log(consoleLines.slice(0, 20).join("\n"));
  console.log(failures ? `${failures} failed` : "passed");
  browser.kill();
  server.close();
  process.exit(failures ? 1 : 0);
}
