//! A bridge that carries raw Ethernet frames between pages over iroh.
//!
//! Each page binds a `LanNode`, an iroh endpoint that speaks one protocol,
//! `zaqaru/lan/1`. One page hands its ticket to another, which dials it;
//! the connection between them is a `LinkHandle`, a point-to-point wire
//! that `web/lan-iroh.js` attaches to the page's hub as one more link.
//!
//! In a browser iroh is relay-only: every packet goes over a WebSocket to
//! one of n0's relays and back out to the peer. QUIC still runs end to end
//! over that, so frames are encrypted to the peer and the relay sees only
//! ciphertext.
//!
//! A frame goes as one QUIC datagram when it fits, which is what Ethernet
//! wants: unreliable, unordered, and nothing queued behind a lost packet.
//! A datagram has to fit in one QUIC packet, though, and over a relay that
//! is about 1150 bytes, short of a full 1514-byte frame. A frame too big
//! for a datagram goes instead on a stream each side opens to the other
//! the first time it needs one, as a 2-byte big-endian length and then the
//! frame. The stream is reliable and ordered, which Ethernet does not ask
//! for but does not mind.

use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayUrl,
    endpoint::{Connection, SendStream, presets},
};
use n0_future::task;
use wasm_bindgen::prelude::*;

/// The protocol a node accepts and dials: anything else is refused in the
/// handshake.
const ALPN: &[u8] = b"zaqaru/lan/1";

/// The largest frame a link carries: an Ethernet frame with an 802.1Q tag,
/// without its FCS.
const MAX_FRAME: usize = 1522;

/// How many received frames a link holds for a page that has not taken
/// them. Past it the newest are dropped, as a full port would drop them.
const INBOX: usize = 1024;

#[wasm_bindgen(start)]
fn start() {
    console_error_panic_hook::set_once();
}

fn js_err(err: impl std::fmt::Display) -> JsError {
    JsError::new(&err.to_string())
}

/// The relay this build connects to, compiled in from `ZAQARU_RELAY` at
/// build time (see build.sh): a deployment's own, shared relay. Without
/// it, n0's public relays, which are for development only.
const RELAY: Option<&str> = match option_env!("ZAQARU_RELAY") {
    Some(url) if !url.is_empty() => Some(url),
    _ => None,
};

/// An iroh endpoint for one page's side of the LAN.
#[wasm_bindgen]
pub struct LanNode {
    endpoint: Endpoint,
}

#[wasm_bindgen]
impl LanNode {
    /// Binds an endpoint with n0's address lookup and a relay: `relay` if
    /// given (`https://relay.example.com`), else the one this build was
    /// made for (RELAY), else n0's public relays; and waits until it has a
    /// home relay, so that its ticket names one. Every page on a LAN has to
    /// reach the relay the others are on.
    pub async fn create(relay: Option<String>) -> Result<LanNode, JsError> {
        let mut builder = Endpoint::builder(presets::N0).alpns(vec![ALPN.to_vec()]);
        let relay = relay.filter(|r| !r.trim().is_empty()).or(RELAY.map(str::to_string));
        if let Some(relay) = relay {
            let url = relay.trim().parse::<RelayUrl>().map_err(js_err)?;
            builder = builder.relay_mode(iroh::endpoint::RelayMode::custom([url]));
        }
        let endpoint = builder.bind().await.map_err(js_err)?;
        endpoint.online().await;
        Ok(LanNode { endpoint })
    }

    /// The endpoint's id: its public key, which is all a peer needs to dial
    /// it once address lookup has published where it is.
    pub fn id(&self) -> String {
        self.endpoint.id().to_string()
    }

    /// What a peer dials: the id, and the home relay's URL after an `@`, so
    /// the peer can reach it without waiting on address lookup.
    pub fn ticket(&self) -> String {
        let addr = self.endpoint.addr();
        match addr.relay_urls().next() {
            Some(relay) => format!("{}@{}", addr.id, relay),
            None => addr.id.to_string(),
        }
    }

    /// Dials a peer by its ticket or its bare id.
    pub async fn dial(&self, ticket: String) -> Result<LinkHandle, JsError> {
        let (id, relay) = match ticket.split_once('@') {
            Some((id, relay)) => (id, Some(relay)),
            None => (ticket.as_str(), None),
        };
        let id: EndpointId = id.trim().parse().map_err(js_err)?;
        let mut addr = EndpointAddr::new(id);
        if let Some(relay) = relay {
            addr = addr.with_relay_url(relay.trim().parse::<RelayUrl>().map_err(js_err)?);
        }
        let connection = self.endpoint.connect(addr, ALPN).await.map_err(js_err)?;
        Ok(LinkHandle::new(connection))
    }

    /// The next peer to dial this node. A handshake that fails is skipped,
    /// and the wait goes on to the next.
    pub async fn accept(&self) -> Result<LinkHandle, JsError> {
        loop {
            let Some(incoming) = self.endpoint.accept().await else {
                return Err(JsError::new("the node is closed"));
            };
            if let Ok(connection) = incoming.await {
                return Ok(LinkHandle::new(connection));
            }
        }
    }

    /// Closes every link and leaves the relay.
    pub async fn close(&self) {
        self.endpoint.close().await;
    }
}

/// One wire to one peer: frames sent go to the peer, and the peer's frames
/// wait to be received.
#[wasm_bindgen]
pub struct LinkHandle {
    connection: Connection,
    /// Frames bound for the stream, in order, for the task that writes it.
    outbox: async_channel::Sender<Vec<u8>>,
    inbox: async_channel::Receiver<Vec<u8>>,
}

#[wasm_bindgen]
impl LinkHandle {
    fn new(connection: Connection) -> LinkHandle {
        let (deliver, inbox) = async_channel::bounded(INBOX);
        let (outbox, pending) = async_channel::unbounded();
        task::spawn(read_datagrams(connection.clone(), deliver.clone()));
        task::spawn(read_streams(connection.clone(), deliver));
        task::spawn(write_stream(connection.clone(), pending));
        LinkHandle { connection, outbox, inbox }
    }

    /// The peer's endpoint id.
    #[wasm_bindgen(js_name = remoteId)]
    pub fn remote_id(&self) -> String {
        self.connection.remote_id().to_string()
    }

    /// The largest frame that goes as a datagram, or 0 if the peer takes
    /// none. Bigger ones go on the stream.
    #[wasm_bindgen(js_name = maxDatagram)]
    pub fn max_datagram(&self) -> usize {
        self.connection.max_datagram_size().unwrap_or(0)
    }

    /// Sends a frame. It does not wait: a datagram is queued in QUIC, and a
    /// frame for the stream is queued for the task that writes it.
    pub fn send(&self, frame: &[u8]) -> Result<(), JsError> {
        if frame.len() > MAX_FRAME {
            return Err(JsError::new(&format!("a {}-byte frame is over {MAX_FRAME}", frame.len())));
        }
        if frame.len() <= self.max_datagram() {
            match self.connection.send_datagram(frame.to_vec().into()) {
                Ok(()) => return Ok(()),
                // The path's limit can shrink under us; the stream takes it.
                Err(iroh::endpoint::SendDatagramError::TooLarge) => {}
                Err(err) => return Err(js_err(err)),
            }
        }
        self.outbox.try_send(frame.to_vec()).map_err(js_err)
    }

    /// The next frame from the peer. Rejects once the link is closed and
    /// every frame that arrived before has been taken.
    pub fn recv(&self) -> js_sys::Promise {
        let inbox = self.inbox.clone();
        let connection = self.connection.clone();
        wasm_bindgen_futures::future_to_promise(async move {
            match inbox.recv().await {
                Ok(frame) => Ok(js_sys::Uint8Array::from(frame.as_slice()).into()),
                Err(_) => {
                    let reason = connection
                        .close_reason()
                        .map_or("the link is closed".to_string(), |r| r.to_string());
                    Err(JsError::new(&reason).into())
                }
            }
        })
    }

    /// Closes the link; the peer's `recv` rejects once it has drained.
    pub fn close(&self) {
        self.connection.close(0u32.into(), b"closed");
        self.inbox.close();
        self.outbox.close();
    }
}

/// Hands each datagram the peer sends to the inbox, until the connection
/// closes.
async fn read_datagrams(connection: Connection, deliver: async_channel::Sender<Vec<u8>>) {
    while let Ok(datagram) = connection.read_datagram().await {
        // A full inbox drops the frame; Ethernet's upper layers retry.
        if deliver.try_send(datagram.to_vec()).is_err() && deliver.is_closed() {
            break;
        }
    }
    deliver.close();
}

/// Reads each stream the peer opens as a run of length-prefixed frames.
async fn read_streams(connection: Connection, deliver: async_channel::Sender<Vec<u8>>) {
    while let Ok(mut stream) = connection.accept_uni().await {
        let deliver = deliver.clone();
        task::spawn(async move {
            let mut length = [0u8; 2];
            while stream.read_exact(&mut length).await.is_ok() {
                let length = u16::from_be_bytes(length) as usize;
                if length > MAX_FRAME {
                    break;
                }
                let mut frame = vec![0; length];
                if stream.read_exact(&mut frame).await.is_err() {
                    break;
                }
                // Unlike a datagram, a stream frame waits for room: it has
                // already been paid for in retransmissions.
                if deliver.send(frame).await.is_err() {
                    break;
                }
            }
        });
    }
}

/// Writes the frames queued for the stream, opening it on the first one.
async fn write_stream(connection: Connection, pending: async_channel::Receiver<Vec<u8>>) {
    let mut stream: Option<SendStream> = None;
    while let Ok(frame) = pending.recv().await {
        if stream.is_none() {
            match connection.open_uni().await {
                Ok(opened) => stream = Some(opened),
                Err(_) => return,
            }
        }
        let mut message = Vec::with_capacity(2 + frame.len());
        message.extend_from_slice(&(frame.len() as u16).to_be_bytes());
        message.extend_from_slice(&frame);
        if stream.as_mut().unwrap().write_all(&message).await.is_err() {
            return;
        }
    }
}
