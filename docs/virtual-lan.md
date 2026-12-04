# A LAN for boards, over iroh

Boards in different containers, in different pages, on different machines,
see each other as if on one Ethernet switch. The firmware doesn't know:
Hubris's network stack sends frames out of the H7's emulated MAC and gets
frames back from boards it has never been told exist.

## The layers

- **The board's identity.** At boot the kernel reads `services/ethernet/uid`
  and gives the emulated chip that UID. Hubris makes its MAC from the UID,
  so each board on the LAN has its own MAC and link-local address.
- **The kernel's bridge** (`crates/kernel/src/board.rs`). It joins three ports:
  - the board's Ethernet;
  - the small host that has always sat beside it (`crates/armv6m/src/net.rs`);
  - the LAN.

  Each frame either of the first two sends is written to
  `services/ethernet/tx`. Each frame read from `services/ethernet/rx` reaches
  both. All of it is store answers, so a recorded run keeps every frame its
  board was given, and replays without the LAN.
- **The page's switch** (`web/lan.js`). A `LanPort` is the store mounted at
  `services/ethernet`, and a `Hub` is a learning switch joining ports.
- **iroh between pages** (`tools/lan-iroh`, `web/lan-iroh.js`). iroh 1.6 is
  compiled to wasm. Each link carries a hub's frames to another page's hub:
  as a datagram when the frame fits (1162 bytes over a relay), and on a
  stream when it doesn't. In a browser every link goes through a relay.

## Running it

Build the bridge once: `tools/lan-iroh/build.sh`. It needs Homebrew's LLVM
for ring's C.

The relay every page connects to is compiled in:

```sh
ZAQARU_RELAY=https://relay.example.com tools/lan-iroh/build.sh
```

That should be a deployment's own shared relay. A build without it uses
n0's public relays, which are for development and hobby use only. A page's
`&relay=URL` overrides the compiled-in relay, and invite links carry it
along.

Under Node:

```sh
node demo/hubris/lan.mjs hubris.wasm 4 --iroh        # four benches; every board answers a ping
node demo/doom/lan.mjs server.wasm client.wasm 2      # a Doom netgame between two boards
```

In a browser, serve the repository and open the module with `&lan=host`.
The page shows an invite link; open it in another tab or on another
machine. `web/lan-browser-test.mjs` does exactly that in headless Chrome:

```sh
node web/lan-browser-test.mjs hubris demo/hubris.wasm
node web/lan-browser-test.mjs doom demo/doom-server2.wasm demo/doom-client.wasm --shots shots/
```

## Doom

The firmware is the Hubris fork's `doom-net` branch:
- Chocolate Doom's client/server netcode over `task-net`, as UDP on IPv6
  link-local, port 2342.
- `app-doom-server.toml` (4 players) and `app-doom-server2.toml` (2 players)
  serve a deathmatch on E1M7.
- `app-doom-client.toml` finds the server with `-autojoin`, a query to
  `ff02::1`.
- To make room, the kernel and the small tasks moved to ITCM. Doom's zone is
  559 KiB, more than the 539 KiB it had without networking.

The game is lockstep, so a match runs at its slowest board's pace.
Chocolate's server accepts players only before launch, so a player who
leaves can't rejoin that match.

## Deploying the lobby as a static site

`tools/site/build-site.sh` builds everything a static host needs into
`site/`:

- the page, in play mode;
- the iroh bridge, with the relay compiled in;
- the Doom module.

```sh
ZAQARU_RELAY=https://relay.example.com tools/site/build-site.sh ../hubris-doom-net site/
npx wrangler pages deploy site --project-name <name>    # or any static host
```

Players open `/`, which starts Doom on its own (`web/?demo=doom`). Its bar's
"multiplayer: join the LAN" takes them to the lobby (`web/play.html`), where
they name themselves, or they open an invite link someone sent them; the
lobby's bar has the way back to Doom alone.

- **The module.** It is 54 MB, and Cloudflare Pages takes files of at most
  25 MiB, so by default the script splits it into 24 MiB parts. The page
  fetches them through `doom.parts.json` and joins them.
- **R2 instead.** With `ZAQARU_MODULE_URL=https://<bucket>/doom.wasm`, the
  page loads the module from there, and the script leaves `doom.wasm` next to
  the site to upload. The bucket must be public, with a CORS rule allowing
  `GET` from the site's origin.
- **Headers.** The site needs no special headers: no SharedArrayBuffer, so no
  COOP/COEP. `_headers` only sets caching.
- **The relay.** Every page connects to the relay compiled in, through a
  WebSocket.
- **The build needs:** docker, Hubris's toolchain, and the `zaqaru-doom-bench`
  image that `demo/doom/build.sh` makes. The script reuses that image's
  Humility, door program and WAD.

`node web/lan-browser-test.mjs lobby demo/doom.parts.json --root site --play`
plays a built site's lobby in three headless Chrome tabs.

## Releases

`tools/site/release.sh ../hubris-doom-net <tag>` builds the site and
publishes it as a GitHub release of the fork. The release has three assets:

- the site, as a tarball;
- the whole module, for a bucket;
- their checksums.

Its notes name the exact zaqaru and Hubris commits. The script refuses to
run on changes that aren't committed and pushed. A release's site has no
relay compiled in: whoever deploys it names theirs in `web/site.json`, which
the page reads at load, along with where the module is.
