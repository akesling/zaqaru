// A hub link to another page's hub, over iroh (see tools/lan-iroh).
//
// Each page makes a node with `createNode()` and shows its `ticket()`; a
// page given that ticket dials it, the other accepts, and each attaches the
// link it gets to its own hub:
//
//   const node = await createNode();
//   hub.attach(new IrohLink(await node.dial(ticket)));   // one page
//   hub.attach(new IrohLink(await node.accept()));       // the other
//
// From then on a frame either hub floods or sends toward the other's MACs
// crosses, and both hubs' boards look to each other as if on one switch.
// The wasm is built by tools/lan-iroh/build.sh into web/lan-iroh/.

import init, { LanNode } from "./lan-iroh/lan_iroh.js";

let ready = null;

/// Loads the wasm once. A browser fetches it beside this module; Node has no
/// fetch for file URLs, so it is read from disk there.
function load() {
  ready ??= (async () => {
    const url = new URL("./lan-iroh/lan_iroh_bg.wasm", import.meta.url);
    if (url.protocol === "file:") {
      const { readFile } = await import("node:fs/promises");
      return init({ module_or_path: await readFile(url) });
    }
    return init({ module_or_path: url });
  })();
  return ready;
}

/// A node bound to n0's relays, once it has a home relay to be reached at.
/// A node, on `relay` (a URL) if given, else on n0's public relays.
///
/// The node is the wasm's LanNode, so its methods pass straight through:
/// besides id(), ticket(), dial(ticket), accept() and close(), there is
///
///   const lobby = await node.joinLobby(name);
///
/// which joins the lobby `name`, a gossip topic every page joining the same
/// name shares, with no host (see tools/lan-iroh/src/lobby.rs). It resolves
/// once joined, up to about 10 s for the first page in a lobby. The lobby
/// has broadcast(bytes) (a Uint8Array of at most 4 KiB, to every other
/// member; nothing comes back to the sender), recv() (the next message, as
/// {from: endpoint id, bytes}; rejects once closed), isBeacon(), peers()
/// (the endpoint ids of its current gossip neighbours, a few members, not
/// all), beaconId() and close().
export async function createNode(relay = null) {
  await load();
  return LanNode.create(relay ?? undefined);
}

export class IrohLink {
  constructor(link) {
    this.link = link;
    this.hub = null;
    this.sent = 0;
    this.received = 0;
    this.closed = false;
    this.done = this.#receive();
  }
  /// Hands each frame from the peer to the hub, until the link closes.
  async #receive() {
    while (!this.closed) {
      let frame;
      try {
        frame = await this.link.recv();
      } catch (reason) {
        this.closed = true;
        this.hub?.detach(this);
        return reason;
      }
      this.received++;
      this.hub?.send(this, frame);
    }
  }
  /// A frame from the hub, for the peer's hub.
  deliver(frame) {
    if (this.closed) return;
    try {
      this.link.send(frame);
      this.sent++;
    } catch {
      // A frame that cannot go is lost, as on a wire.
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.hub?.detach(this);
    this.link.close();
  }
}
