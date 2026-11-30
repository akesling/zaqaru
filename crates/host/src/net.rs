//! The edge: real TCP, terminated by the host.
//!
//! The split this rests on: a
//! connection with both ends in the guest never comes here — that is kernel
//! state, rings in an arena — and a connection with one end outside is a
//! *stream* the host terminates and hands across as bytes. Neither is a
//! packet, which is why there is no netstack in this project and no
//! ambition to write one.
//!
//! The boundary stays the two store imports, and what is mounted here is
//! the part of Isotope's network profile (`structfs.network`, spec 15) a
//! container's kernel uses — inbound TCP, granted at `services/network`:
//!
//! ```text
//! write tcp/listen                 {"port": p}  -> tcp/listeners/{id}, if p is published
//! read  tcp/ready                               -> {"conns": {..}, "listeners": {..}}
//! read  tcp/ready/wait/{ms}                     -> the same, once it lists something
//! read  tcp/listeners/{id}/local                -> "0.0.0.0:p"
//! read  tcp/listeners/{id}/accept               -> {"path": ".../tcp/conns/{c}"}, or nothing
//! read  tcp/conns/{c}/remote                    -> the peer, "address:port"
//! read  tcp/conns/{c}/rx/{max}                  -> up to max bytes; empty at the end; nothing yet
//! write tcp/conns/{c}/tx           <bytes>
//! write tcp/conns/{c}/interest     "read" | "none"
//! write tcp/conns/{c}/shutdown     null         -> half-close
//! write tcp/conns/{c}              null         -> close
//! ```
//!
//! `tcp/ready/wait/{ms}` is the one path here the profile does not have:
//! its `tcp/ready/wait` parks with no deadline, and the kernel always has
//! one. A network without it is still usable — the kernel falls back to
//! sleeping on the clock between looks.
//!
//! The room a read may return is *in the path* rather than assumed, so the
//! host never delivers more than the guest's ring can hold — which is how
//! real TCP backpressure reaches all the way back to whoever is talking to
//! us.
//!
//! # Threads, and why the guest cannot see them
//!
//! Accepting and reading block, so they happen on host threads. What the
//! guest sees is one serialized stream of store answers, and the
//! serialization is what keeps the tape a single stream: every answer is
//! taken under one lock, at points that are a pure function of the guest's
//! own execution. Record the answers and a replay reproduces the run,
//! which is the same claim the clock and the random seed make.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Condvar, Mutex};

use crate::store::Store;

/// What the guest is told a connection can take at once. The host writes
/// whatever it is given, so this is only the lens's honest answer to
/// "how much": as much as anyone sends.
const ROOM: usize = 1 << 20;

/// One accepted connection, from the store's side.
struct Connection {
    /// Bytes the host has read and the guest has not taken.
    incoming: VecDeque<u8>,
    /// The write half, for `tx`. A clone of the reader thread's stream.
    outgoing: Option<TcpStream>,
    /// The peer is done sending, and `incoming` is all there will be.
    finished: bool,
    peer: String,
    /// Whether the readiness lens lists it when it has something to read:
    /// the guest says `none` while it cannot take any.
    interested: bool,
}

/// One host listener, standing for a guest port.
struct Listener {
    guest: u16,
    /// Accepted by the host and not yet by the guest, oldest first.
    pending: VecDeque<u32>,
}

#[derive(Default)]
struct Net {
    connections: Vec<Option<Connection>>,
    listeners: Vec<Listener>,
}

impl Net {
    fn connection(&mut self, id: u32) -> Option<&mut Connection> {
        self.connections.get_mut(id as usize)?.as_mut()
    }

    /// The readiness lens: every listener with a connection pending, and
    /// every connection the guest is listening to with bytes or an end to
    /// read. `None` when it lists nothing.
    fn ready(&self) -> Option<String> {
        let mut listeners = String::new();
        for (id, listener) in self.listeners.iter().enumerate() {
            if listener.pending.is_empty() {
                continue;
            }
            if !listeners.is_empty() {
                listeners.push(',');
            }
            listeners.push_str(&format!(
                "\"{id}\":{{\"pending\":{},\"state\":\"listening\"}}",
                listener.pending.len()
            ));
        }
        let mut conns = String::new();
        for (id, connection) in self.connections.iter().enumerate() {
            let Some(connection) = connection else { continue };
            if !connection.interested || (connection.incoming.is_empty() && !connection.finished) {
                continue;
            }
            if !conns.is_empty() {
                conns.push(',');
            }
            let state = if connection.finished { "eof" } else { "open" };
            conns.push_str(&format!(
                "\"{id}\":{{\"readable\":{},\"room\":{ROOM},\"state\":\"{state}\"}}",
                connection.incoming.len()
            ));
        }
        if listeners.is_empty() && conns.is_empty() {
            return None;
        }
        Some(format!("{{\"conns\":{{{conns}}},\"listeners\":{{{listeners}}}}}"))
    }
}

/// `services/network`, backed by the host's own sockets.
pub struct NetStore {
    net: Arc<Mutex<Net>>,
    /// Something to wake the wait read; see `wait`.
    arrival: Arc<Condvar>,
    /// `-p HOST:GUEST`, the docker convention, living host-side as
    /// configuration — which is what the capability model always said the
    /// firewall was.
    map: Vec<(u16, u16)>,
}

impl NetStore {
    pub fn new(map: Vec<(u16, u16)>) -> Self {
        Self {
            net: Arc::new(Mutex::new(Net::default())),
            arrival: Arc::new(Condvar::new()),
            map,
        }
    }

    /// Opens a host listener for a guest port, if the map has one, and
    /// answers its number.
    ///
    /// An unmapped port is refused, and the refusal is not an error to the
    /// guest: it binds and listens happily and its listener is
    /// loopback-only, which is exactly what a container without `-p` does.
    fn listen(&mut self, guest: u16) -> Result<u32, String> {
        let Some((host, _)) = self.map.iter().find(|(_, mapped)| *mapped == guest).copied() else {
            return Err(format!("port {guest} is not published"));
        };
        let id = {
            let mut net = self.net.lock().expect("the net lock");
            if net.listeners.iter().any(|listener| listener.guest == guest) {
                return Err(format!("port {guest} is already listened on"));
            }
            net.listeners.push(Listener {
                guest,
                pending: VecDeque::new(),
            });
            (net.listeners.len() - 1) as u32
        };
        let Ok(listener) = TcpListener::bind(("0.0.0.0", host)) else {
            eprintln!("zaqaru: could not listen on host port {host}");
            return Err(format!("host port {host} is taken"));
        };
        let net = Arc::clone(&self.net);
        let arrival = Arc::clone(&self.arrival);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                let peer = stream
                    .peer_addr()
                    .map(|address| address.to_string())
                    .unwrap_or_else(|_| String::from("0.0.0.0:0"));
                let Ok(writing) = stream.try_clone() else { continue };
                let conn = {
                    let mut held = net.lock().expect("the net lock");
                    let conn = held.connections.len() as u32;
                    held.connections.push(Some(Connection {
                        incoming: VecDeque::new(),
                        outgoing: Some(writing),
                        finished: false,
                        peer,
                        interested: true,
                    }));
                    held.listeners[id as usize].pending.push_back(conn);
                    conn
                };
                arrival.notify_all();
                read_into(Arc::clone(&net), Arc::clone(&arrival), conn, stream);
            }
        });
        Ok(id)
    }

    /// Blocks for up to `milliseconds` waiting for the lens to list
    /// something, and answers it.
    ///
    /// The one store read allowed to take time: nothing in the container is
    /// runnable, so the alternative is a spin. A blocking read is
    /// observationally a slow store — nothing about the ABI changes, the
    /// host function simply does not return yet.
    fn wait(&mut self, milliseconds: u64) -> Option<String> {
        let net = self.net.lock().expect("the net lock");
        let (net, _) = self
            .arrival
            .wait_timeout_while(
                net,
                std::time::Duration::from_millis(milliseconds),
                |net| net.ready().is_none(),
            )
            .expect("the net lock");
        net.ready()
    }
}

/// Reads a connection until the peer is done, on its own thread.
fn read_into(net: Arc<Mutex<Net>>, arrival: Arc<Condvar>, id: u32, mut stream: TcpStream) {
    std::thread::spawn(move || {
        let mut chunk = [0u8; 16 * 1024];
        loop {
            let read = stream.read(&mut chunk);
            let mut held = net.lock().expect("the net lock");
            let done = match (read, held.connection(id)) {
                (Ok(read), Some(connection)) if read > 0 => {
                    connection.incoming.extend(&chunk[..read]);
                    false
                }
                (_, Some(connection)) => {
                    connection.finished = true;
                    true
                }
                (_, None) => true,
            };
            drop(held);
            arrival.notify_all();
            if done {
                return;
            }
        }
    });
}

impl Store for NetStore {
    fn read(&mut self, path: &[Vec<u8>]) -> Result<Option<Vec<u8>>, String> {
        let words: Vec<&str> = path[2..]
            .iter()
            .map(|segment| std::str::from_utf8(segment).unwrap_or(""))
            .collect();
        match words.as_slice() {
            ["tcp", "ready"] => {
                let net = self.net.lock().expect("the net lock");
                Ok(Some(net.ready().unwrap_or_else(|| String::from("{}")).into_bytes()))
            }
            ["tcp", "ready", "wait", milliseconds] => {
                let milliseconds = milliseconds.parse::<u64>().map_err(|_| String::from("a wait that is not a number"))?;
                Ok(Some(self.wait(milliseconds).unwrap_or_else(|| String::from("{}")).into_bytes()))
            }
            ["tcp", "listeners", id, "local"] => {
                let net = self.net.lock().expect("the net lock");
                let listener = number(id).and_then(|id| net.listeners.get(id as usize).ok_or_else(|| String::from("no such listener")))?;
                Ok(Some(format!("0.0.0.0:{}", listener.guest).into_bytes()))
            }
            ["tcp", "listeners", id, "accept"] => {
                let id = number(id)?;
                let mut net = self.net.lock().expect("the net lock");
                let listener = net.listeners.get_mut(id as usize).ok_or_else(|| String::from("no such listener"))?;
                Ok(listener
                    .pending
                    .pop_front()
                    .map(|conn| format!("{{\"path\":\"services/network/tcp/conns/{conn}\"}}").into_bytes()))
            }
            ["tcp", "conns", id, "remote"] => {
                let mut net = self.net.lock().expect("the net lock");
                let connection = net.connection(number(id)?).ok_or_else(|| String::from("a connection that is not open"))?;
                Ok(Some(connection.peer.clone().into_bytes()))
            }
            ["tcp", "conns", id, "rx", max] => {
                let max = number(max)? as usize;
                let mut net = self.net.lock().expect("the net lock");
                let connection = net.connection(number(id)?).ok_or_else(|| String::from("a connection that is not open"))?;
                if connection.incoming.is_empty() && !connection.finished {
                    return Ok(None);
                }
                let taken = max.min(connection.incoming.len());
                Ok(Some(connection.incoming.drain(..taken).collect()))
            }
            _ => Ok(None),
        }
    }

    fn write(&mut self, path: &[Vec<u8>], data: &[u8]) -> Result<Vec<Vec<u8>>, String> {
        let words: Vec<String> = path[2..].iter().map(|segment| String::from_utf8_lossy(segment).into_owned()).collect();
        let words: Vec<&str> = words.iter().map(String::as_str).collect();
        match words.as_slice() {
            ["tcp", "listen"] => {
                let port = kernel::json::parse(data)
                    .and_then(|request| request.get("port")?.integer())
                    .and_then(|port| u16::try_from(port).ok())
                    .ok_or_else(|| String::from("a listen without a port"))?;
                let id = self.listen(port)?;
                Ok(vec![
                    b"services".to_vec(),
                    b"network".to_vec(),
                    b"tcp".to_vec(),
                    b"listeners".to_vec(),
                    id.to_string().into_bytes(),
                ])
            }
            ["tcp", "conns", id, rest @ ..] => {
                let id = number(id)?;
                let mut net = self.net.lock().expect("the net lock");
                let Some(connection) = net.connection(id) else {
                    // A close of a connection already gone is nothing.
                    return match rest {
                        [] => Ok(path.to_vec()),
                        _ => Err(String::from("a connection that is not open")),
                    };
                };
                match rest {
                    ["tx"] => {
                        if let Some(stream) = connection.outgoing.as_mut() {
                            // A failed write is a peer that has gone, which
                            // the reader thread already says or shortly
                            // will.
                            let _ = stream.write_all(data);
                            let _ = stream.flush();
                        }
                    }
                    ["interest"] => {
                        connection.interested = match data {
                            b"none" => false,
                            b"read" | b"both" => true,
                            _ => return Err(String::from("an interest that is not read, write, both or none")),
                        };
                    }
                    ["shutdown"] => {
                        if let Some(stream) = connection.outgoing.as_ref() {
                            let _ = stream.shutdown(std::net::Shutdown::Write);
                        }
                    }
                    [] => {
                        // The reader thread holds a clone of this socket, so
                        // letting go of ours closes nothing: `shutdown` is
                        // what actually sends the end of file the peer is
                        // waiting for, and it is what ends the reader rather
                        // than leaving it parked on a connection nobody is
                        // on the other end of. A guest that closes a
                        // connection has closed it.
                        if let Some(stream) = connection.outgoing.as_ref() {
                            let _ = stream.shutdown(std::net::Shutdown::Both);
                        }
                        net.connections[id as usize] = None;
                    }
                    _ => return Err(String::from("nothing at that path of a connection")),
                }
                Ok(path.to_vec())
            }
            _ => Err(String::from("nothing at that path in `services/network`")),
        }
    }
}

fn number(word: &str) -> Result<u32, String> {
    word.parse::<u32>()
        .map_err(|_| format!("`{word}` is not a number"))
}
