//! A lobby: one iroh-gossip topic that every page joining the same name
//! shares, with no host and no server but the relay.
//!
//! Gossip needs one peer to bootstrap from, and a page that opens alone
//! knows none. So each lobby has a beacon: an endpoint whose secret key is
//! derived from the lobby's name, so every page knows its id beforehand.
//! A page joins the topic with the beacon as bootstrap; if nobody answers
//! within a few seconds, it binds the beacon itself, a second endpoint with
//! that key, and joins through it. The beacon is only a meeting point:
//! once joined, gossip carries messages between members directly.
//!
//! Every 30 s, and soon after it loses the beacon as a neighbour, a member
//! probes the beacon. If nobody answers, it takes the beacon over. Two pages
//! can hold the beacon at once (both find it gone at the same moment, or
//! both open together). The relay hands a key's traffic to one of the
//! clients holding it, so a probe by id reaches one of them, the same one
//! from every page. Each beacon answers a probe with a random nonce, and a
//! holder whose probe reaches a beacon other than its own gives its own up.
//!
//! A message is the sender's endpoint id, an 8-byte nonce (gossip drops a
//! message it has seen, so two identical payloads need different ones),
//! and the payload. Gossip does not authenticate the sender: the id is
//! what the sender claims.

use std::{
    collections::BTreeSet,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use iroh::{
    Endpoint, EndpointAddr, EndpointId, RelayUrl, SecretKey,
    endpoint::Connection,
    protocol::{AcceptError, ProtocolHandler, Router},
};
use iroh_gossip::{Event, Gossip, GossipReceiver, GossipSender, JoinOptions, TopicId};
use n0_future::{StreamExt, task, time};
use wasm_bindgen::prelude::*;

use crate::{bind, js_err, spawn_gossip};

/// The largest payload `broadcast` takes.
const MAX_PAYLOAD: usize = 4096;
/// The sender's id and a nonce, ahead of the payload.
const HEADER: usize = 32 + 8;
/// How long a page waits to join through the beacon before it takes the
/// beacon itself, before a random 0-3 s more so that pages opened together
/// do not all give up at once.
const JOIN_WAIT: Duration = Duration::from_secs(6);
/// How often a member checks the beacon is there.
const CHECK_EVERY: Duration = Duration::from_secs(30);
/// How long a probe of the beacon waits for an answer.
const PROBE_WAIT: Duration = Duration::from_secs(5);
/// Messages a page has not yet taken; past it the newest are dropped.
const INBOX: usize = 1024;
/// The protocol a beacon answers probes on, with its nonce.
const PROBE_ALPN: &[u8] = b"zaqaru/lobby-beacon/1";

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console, js_name = log)]
    fn console_log(s: &str);
}

fn log(name: &str, what: &str) {
    console_log(&format!("lobby {name}: {what}"));
}

fn random_u64() -> u64 {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).expect("randomness");
    u64::from_le_bytes(bytes)
}

/// A beacon this page holds: its endpoint, with gossip and the probe
/// answer, which the router shuts down when the beacon is given up.
struct Beacon {
    router: Router,
    nonce: u64,
}

/// Answers a probe with the beacon's nonce.
#[derive(Debug, Clone)]
struct ProbeAnswer(u64);

impl ProtocolHandler for ProbeAnswer {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        if let Ok(mut stream) = connection.open_uni().await {
            let _ = stream.write_all(&self.0.to_be_bytes()).await;
            let _ = stream.finish();
        }
        // The prober closes once it has read the nonce.
        let _ = time::timeout(PROBE_WAIT, connection.closed()).await;
        Ok(())
    }
}

struct Shared {
    name: String,
    topic: TopicId,
    me: EndpointId,
    endpoint: Endpoint,
    relay: Option<RelayUrl>,
    beacon_secret: SecretKey,
    beacon_id: EndpointId,
    /// None once the lobby is closed, which leaves the topic.
    sender: Mutex<Option<GossipSender>>,
    neighbors: Mutex<BTreeSet<EndpointId>>,
    beacon: Mutex<Option<Beacon>>,
    closed: AtomicBool,
    /// Closed when the lobby is, to stop its tasks.
    stop: async_channel::Sender<()>,
    stopped: async_channel::Receiver<()>,
    /// Asks the maintenance task to check the beacon now.
    kick: async_channel::Sender<()>,
    sent: AtomicU64,
}

/// One page's membership of a lobby.
#[wasm_bindgen]
pub struct Lobby {
    shared: Arc<Shared>,
    inbox: async_channel::Receiver<(EndpointId, Vec<u8>)>,
}

impl Lobby {
    pub(crate) async fn join(
        endpoint: Endpoint,
        gossip: Gossip,
        relay: Option<RelayUrl>,
        name: String,
    ) -> Result<Lobby, JsError> {
        let topic = TopicId::from_bytes(*blake3::hash(format!("zaqaru-lobby/{name}").as_bytes()).as_bytes());
        let beacon_secret = SecretKey::from_bytes(blake3::hash(format!("zaqaru-lobby-beacon/{name}").as_bytes()).as_bytes());
        let beacon_id = beacon_secret.public();

        let subscription = gossip
            .subscribe_with_opts(topic, JoinOptions::with_bootstrap([beacon_id]).with_subscription_capacity(INBOX))
            .await
            .map_err(js_err)?;
        let (sender, mut receiver) = subscription.split();
        let (stop, stopped) = async_channel::bounded(1);
        let (kick, kicked) = async_channel::bounded(1);
        let shared = Arc::new(Shared {
            name,
            topic,
            me: endpoint.id(),
            endpoint,
            relay,
            beacon_secret,
            beacon_id,
            sender: Mutex::new(Some(sender)),
            neighbors: Mutex::new(BTreeSet::new()),
            beacon: Mutex::new(None),
            closed: AtomicBool::new(false),
            stop,
            stopped,
            kick,
            sent: AtomicU64::new(random_u64()),
        });

        let wait = JOIN_WAIT + Duration::from_millis(random_u64() % 3000);
        let joined = matches!(time::timeout(wait, receiver.joined()).await, Ok(Ok(())));
        if !joined {
            // Nobody answered for the beacon. It may only have come up since
            // the bootstrap was tried, so ask once more before taking it.
            match shared.probe().await {
                Some(_) => {
                    log(&shared.name, "the beacon came up while joining; joining through it");
                    shared.join_beacon().await;
                }
                None => {
                    log(&shared.name, "no beacon answers: this page takes it");
                    shared.become_beacon().await?;
                }
            }
            let _ = time::timeout(JOIN_WAIT, receiver.joined()).await;
        }
        shared.neighbors.lock().unwrap().extend(receiver.neighbors());

        let (deliver, inbox) = async_channel::bounded(INBOX);
        task::spawn(read_events(shared.clone(), receiver, deliver));
        task::spawn(maintain(shared.clone(), kicked));
        Ok(Lobby { shared, inbox })
    }
}

#[wasm_bindgen]
impl Lobby {
    /// Sends `bytes`, at most 4 KiB, to every other member.
    pub async fn broadcast(&self, bytes: &[u8]) -> Result<(), JsError> {
        if bytes.len() > MAX_PAYLOAD {
            return Err(JsError::new(&format!("a {}-byte message is over {MAX_PAYLOAD}", bytes.len())));
        }
        let sender = self.shared.sender.lock().unwrap().clone();
        let Some(sender) = sender else {
            return Err(JsError::new("the lobby is closed"));
        };
        let mut message = Vec::with_capacity(HEADER + bytes.len());
        message.extend_from_slice(self.shared.me.as_bytes());
        message.extend_from_slice(&self.shared.sent.fetch_add(1, Ordering::Relaxed).to_be_bytes());
        message.extend_from_slice(bytes);
        sender.broadcast(message.into()).await.map_err(js_err)
    }

    /// The next message from another member, as `{from, bytes}`. Rejects
    /// once the lobby is closed.
    pub fn recv(&self) -> js_sys::Promise {
        let inbox = self.inbox.clone();
        wasm_bindgen_futures::future_to_promise(async move {
            match inbox.recv().await {
                Ok((from, bytes)) => {
                    let message = js_sys::Object::new();
                    js_sys::Reflect::set(&message, &"from".into(), &from.to_string().into())?;
                    js_sys::Reflect::set(&message, &"bytes".into(), &js_sys::Uint8Array::from(bytes.as_slice()))?;
                    Ok(message.into())
                }
                Err(_) => Err(JsError::new("the lobby is closed").into()),
            }
        })
    }

    /// Whether this page holds the lobby's beacon.
    #[wasm_bindgen(js_name = isBeacon)]
    pub fn is_beacon(&self) -> bool {
        self.shared.beacon.lock().unwrap().is_some()
    }

    /// The members this node is a gossip neighbour of: a few of them, not
    /// every member. The beacon, when a neighbour, is among them.
    pub fn peers(&self) -> Vec<String> {
        self.shared.neighbors.lock().unwrap().iter().map(|id| id.to_string()).collect()
    }

    /// The beacon's endpoint id.
    #[wasm_bindgen(js_name = beaconId)]
    pub fn beacon_id(&self) -> String {
        self.shared.beacon_id.to_string()
    }

    /// Leaves the lobby, and gives up the beacon if this page holds it.
    pub async fn close(&self) {
        if self.shared.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.shared.stop.close();
        self.inbox.close();
        // Dropping the sender, and the reader task its receiver, leaves the topic.
        self.shared.sender.lock().unwrap().take();
        self.shared.drop_beacon().await;
    }
}

impl Shared {
    /// Probes the beacon at `addr`: its nonce if it answers in time.
    async fn probe_at(&self, addr: EndpointAddr) -> Option<u64> {
        let attempt = async {
            let connection = self.endpoint.connect(addr, PROBE_ALPN).await.ok()?;
            let mut nonce = [0u8; 8];
            let read = match connection.accept_uni().await {
                Ok(mut stream) => stream.read_exact(&mut nonce).await.is_ok(),
                Err(_) => false,
            };
            connection.close(0u32.into(), b"probed");
            read.then(|| u64::from_be_bytes(nonce))
        };
        time::timeout(PROBE_WAIT, attempt).await.ok().flatten()
    }

    /// Probes whichever beacon the relay hands the beacon's id to.
    async fn probe(&self) -> Option<u64> {
        self.probe_at(EndpointAddr::new(self.beacon_id)).await
    }

    async fn join_beacon(&self) {
        let sender = self.sender.lock().unwrap().clone();
        if let Some(sender) = sender {
            let _ = sender.join_peers(vec![self.beacon_id]).await;
        }
    }

    /// Binds the beacon in this page, then joins through it.
    async fn become_beacon(&self) -> Result<(), JsError> {
        let endpoint = bind(self.relay.clone(), Some(self.beacon_secret.clone())).await?;
        let gossip = spawn_gossip(&endpoint);
        let nonce = random_u64();
        let router = Router::builder(endpoint)
            .accept(iroh_gossip::ALPN, gossip.clone())
            .accept(PROBE_ALPN, ProbeAnswer(nonce))
            .spawn();
        let subscription = gossip.subscribe(self.topic, vec![]).await.map_err(js_err)?;
        // The beacon is a member that reads nothing: drain its events until
        // its gossip shuts down with its router.
        task::spawn(async move {
            let mut subscription = subscription;
            while let Some(Ok(_)) = subscription.next().await {}
        });
        if self.closed.load(Ordering::SeqCst) {
            let _ = router.shutdown().await;
            return Ok(());
        }
        let old = self.beacon.lock().unwrap().replace(Beacon { router, nonce });
        if let Some(old) = old {
            let _ = old.router.shutdown().await;
        }
        log(&self.name, &format!("holds the beacon {} (nonce {nonce:016x})", self.beacon_id.fmt_short()));
        // A probe with the full address teaches the main endpoint where the
        // beacon is, so gossip's dial by id finds it at once.
        let addr = self.beacon.lock().unwrap().as_ref().map(|b| b.router.endpoint().addr());
        if let Some(addr) = addr {
            let _ = self.probe_at(addr).await;
        }
        self.join_beacon().await;
        Ok(())
    }

    async fn drop_beacon(&self) {
        let beacon = self.beacon.lock().unwrap().take();
        if let Some(beacon) = beacon {
            let _ = beacon.router.shutdown().await;
            log(&self.name, "gave up the beacon");
        }
    }

    /// Checks the beacon: takes it if nobody holds it, joins through it if
    /// not already its neighbour, and gives ours up if another holds it too.
    async fn check(&self) {
        let ours = self.beacon.lock().unwrap().as_ref().map(|b| b.nonce);
        match (self.probe().await, ours) {
            (Some(theirs), Some(ours)) if theirs == ours => {}
            (Some(theirs), Some(ours)) => {
                // The relay sends the beacon's traffic to the other: ours is
                // out of reach, so it goes.
                log(&self.name, &format!("race: another page holds the beacon too (nonce {theirs:016x}, ours {ours:016x}); giving ours up"));
                self.drop_beacon().await;
                self.join_beacon().await;
            }
            (Some(_), None) => {
                if !self.neighbors.lock().unwrap().contains(&self.beacon_id) {
                    self.join_beacon().await;
                }
            }
            (None, None) => {
                log(&self.name, "the beacon does not answer: this page takes it");
                if let Err(err) = self.become_beacon().await {
                    log(&self.name, &format!("could not take the beacon: {err:?}"));
                }
            }
            (None, Some(_)) => log(&self.name, "our own beacon does not answer a probe"),
        }
    }
}

/// Hands each message from another member to the inbox, and keeps track of
/// neighbours, until the lobby closes.
async fn read_events(
    shared: Arc<Shared>,
    mut receiver: GossipReceiver,
    deliver: async_channel::Sender<(EndpointId, Vec<u8>)>,
) {
    loop {
        let event = n0_future::future::or(async { Some(receiver.next().await) }, async {
            let _ = shared.stopped.recv().await;
            None
        })
        .await;
        let Some(Some(Ok(event))) = event else { break };
        match event {
            Event::Received(message) => {
                let content = &message.content;
                if content.len() < HEADER {
                    continue;
                }
                let Ok(from) = EndpointId::from_bytes(content[..32].try_into().unwrap()) else {
                    continue;
                };
                if from == shared.me {
                    continue;
                }
                // A full inbox drops the message.
                let _ = deliver.try_send((from, content[HEADER..].to_vec()));
            }
            Event::NeighborUp(id) => {
                shared.neighbors.lock().unwrap().insert(id);
            }
            Event::NeighborDown(id) => {
                shared.neighbors.lock().unwrap().remove(&id);
                if id == shared.beacon_id {
                    let _ = shared.kick.try_send(());
                }
            }
            Event::Lagged => log(&shared.name, "missed events: the page read too slowly"),
            _ => {}
        }
    }
    deliver.close();
}

/// Checks the beacon every CHECK_EVERY, and a few seconds after losing it
/// as a neighbour, until the lobby closes.
async fn maintain(shared: Arc<Shared>, kicked: async_channel::Receiver<()>) {
    // A beacon taken at the same moment as another's shows up soon after.
    let mut next = if shared.beacon.lock().unwrap().is_some() { Duration::from_secs(3) } else { CHECK_EVERY };
    loop {
        let woke = n0_future::future::or(
            async {
                n0_future::future::or(
                    async {
                        time::sleep(next).await;
                        true
                    },
                    async {
                        // A kick, after a random 1-5 s so that the members who
                        // lost the beacon together do not all probe at once.
                        if kicked.recv().await.is_err() {
                            return false;
                        }
                        time::sleep(Duration::from_millis(1000 + random_u64() % 4000)).await;
                        true
                    },
                )
                .await
            },
            async {
                let _ = shared.stopped.recv().await;
                false
            },
        )
        .await;
        if !woke || shared.closed.load(Ordering::SeqCst) {
            break;
        }
        let was_beacon = shared.beacon.lock().unwrap().is_some();
        shared.check().await;
        let is_beacon = shared.beacon.lock().unwrap().is_some();
        next = if is_beacon && !was_beacon { Duration::from_secs(3) } else { CHECK_EVERY };
    }
}
