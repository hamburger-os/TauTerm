//! Network debugging protocol plugin.
//!
//! TCP peers own independent DataPlane runtimes. The root network session owns a lightweight
//! aggregate DataPlane used by scripts/auto-reply and by the common send path. Peer identity,
//! addressing and Network-specific events remain inside this plugin; SessionStore only owns the
//! generic child DataPlane/SessionIo lifecycle.

pub const PLUGIN_ID: &str = "network";

pub(crate) mod commands;

use crate::app_error::AppError;
use crate::session::RuntimeIdentity;
use std::collections::{HashMap, VecDeque};
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::{Emitter, Manager};

use crate::kernel::data_batcher::{base64_encode, DataBatcher};
use crate::kernel::log_engine::{DataDirection, DataLogEntry};
use crate::kernel::plugin_adapter::{ProtocolAdapter, ProtocolConnection, SessionService};
use crate::kernel::plugin_runtime::SessionRuntimeRegistry;
use crate::kernel::session_store::{SessionState, SessionStore, SubConnection};
use crate::session::{DisconnectInfo, SessionDataPlane, SessionError, SessionIo};
use crate::transport::tcp::{connect_tcp, TcpConnectConfig, TcpDriver, TcpListenerTransport};
use crate::transport::udp::{resolve_udp, UdpTransport};
use crate::transport::{
    BlockingByteStream, DataPlaneHandle, DataPlaneRuntime, ReadStatus, TransportError,
    TransportErrorKind,
};

#[derive(Debug, Clone, Serialize)]
pub struct NetworkPeerInfo {
    pub peer_id: String,
    pub name: String,
    pub addr: String,
    pub local_addr: String,
    pub state: String,
    pub tx_bytes: u64,
    pub rx_bytes: u64,
    pub connected_at: Option<u64>,
}

struct PeerRuntime {
    index: u32,
    name: String,
    addr: String,
    local_addr: String,
    io: Arc<SessionIo>,
    connected_at: Option<u64>,
    connected: bool,
}

struct NetworkCore {
    transport: String,
    role: String,
    send_target: Mutex<Option<String>>,
    peer_handles: Arc<Mutex<HashMap<String, DataPlaneHandle>>>,
    peers: Arc<Mutex<HashMap<String, PeerRuntime>>>,
    next_peer_index: AtomicU32,
    udp_socket: Mutex<Option<Arc<UdpTransport>>>,
    udp_client_target: Mutex<Option<SocketAddr>>,
}

impl NetworkCore {
    fn new(transport: String, role: String) -> Self {
        Self {
            transport,
            role,
            send_target: Mutex::new(None),
            peer_handles: Arc::new(Mutex::new(HashMap::new())),
            peers: Arc::new(Mutex::new(HashMap::new())),
            next_peer_index: AtomicU32::new(0),
            udp_socket: Mutex::new(None),
            udp_client_target: Mutex::new(None),
        }
    }

    fn set_target(&self, target: Option<String>) {
        if let Ok(mut slot) = self.send_target.lock() {
            *slot = target;
        }
    }

    fn current_target(&self) -> Option<String> {
        self.send_target.lock().ok().and_then(|slot| slot.clone())
    }

    fn active_peer_count(&self) -> usize {
        self.peer_handles
            .lock()
            .map(|peers| peers.len())
            .unwrap_or(0)
    }

    fn list_peers(&self) -> Vec<NetworkPeerInfo> {
        let Ok(peers) = self.peers.lock() else {
            return Vec::new();
        };
        let mut peers = peers
            .iter()
            .map(|(peer_id, peer)| {
                (
                    peer.index,
                    NetworkPeerInfo {
                        peer_id: peer_id.clone(),
                        name: peer.name.clone(),
                        addr: peer.addr.clone(),
                        local_addr: peer.local_addr.clone(),
                        state: if peer.connected {
                            "connected".to_string()
                        } else {
                            "disconnected".to_string()
                        },
                        tx_bytes: peer.io.tx_bytes(),
                        rx_bytes: peer.io.rx_bytes(),
                        connected_at: peer.connected_at,
                    },
                )
            })
            .collect::<Vec<_>>();
        peers.sort_by_key(|(index, _)| *index);
        peers.into_iter().map(|(_, peer)| peer).collect()
    }

    fn mark_peer_disconnected(&self, peer_id: &str) {
        if let Ok(mut handles) = self.peer_handles.lock() {
            handles.remove(peer_id);
        }
        if let Ok(mut peers) = self.peers.lock() {
            if let Some(peer) = peers.get_mut(peer_id) {
                peer.connected = false;
            }
        }
        if let Ok(mut target) = self.send_target.lock() {
            if target.as_deref() == Some(peer_id) {
                *target = None;
            }
        }
    }

    fn remove_peer(&self, peer_id: &str) {
        self.mark_peer_disconnected(peer_id);
        if let Ok(mut peers) = self.peers.lock() {
            peers.remove(peer_id);
        }
    }

    fn udp_send_to(&self, target: &str, data: &[u8]) -> Result<(), String> {
        let socket = self
            .udp_socket
            .lock()
            .map_err(|error| error.to_string())?
            .clone()
            .ok_or_else(|| "UDP socket 不可用".to_string())?;
        let address: SocketAddr = target
            .parse()
            .map_err(|error| format!("无效的目标地址 {target}: {error}"))?;
        socket
            .send_to(data, address)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    fn udp_send(&self, data: &[u8]) -> Result<(), String> {
        let target = self
            .udp_client_target
            .lock()
            .map_err(|error| error.to_string())?
            .ok_or_else(|| "UDP 客户端目标未设置".to_string())?;
        self.udp_send_to(&target.to_string(), data)
    }

    fn send(&self, data: &[u8]) -> Result<(), TransportError> {
        match (self.transport.as_str(), self.role.as_str()) {
            ("udp", "server") => {
                let target = self.current_target().ok_or_else(|| {
                    TransportError::new(
                        TransportErrorKind::InvalidConfiguration,
                        "network_send",
                        "无可用发送目标",
                    )
                })?;
                self.udp_send_to(&target, data).map_err(|reason| {
                    TransportError::new(TransportErrorKind::Io, "network_udp_send", reason)
                })
            }
            ("udp", "client") => self.udp_send(data).map_err(|reason| {
                TransportError::new(TransportErrorKind::Io, "network_udp_send", reason)
            }),
            ("tcp", _) => {
                let target = self.current_target();
                let peers = self
                    .peer_handles
                    .lock()
                    .map_err(|error| {
                        TransportError::new(
                            TransportErrorKind::Io,
                            "network_peer_registry",
                            error.to_string(),
                        )
                    })?
                    .iter()
                    .map(|(id, handle)| (id.clone(), handle.clone()))
                    .collect::<Vec<_>>();

                match target.as_deref() {
                    Some("__all__") => {
                        let mut first_error = None;
                        for (_, handle) in peers {
                            if let Err(error) = handle.write(data) {
                                first_error.get_or_insert(error);
                            }
                        }
                        first_error.map_or(Ok(()), Err)
                    }
                    Some(peer_id) => peers
                        .iter()
                        .find(|(id, _)| id == peer_id)
                        .ok_or_else(|| {
                            TransportError::new(
                                TransportErrorKind::RemoteClosed,
                                "network_send",
                                "目标对端不存在或已断开",
                            )
                        })?
                        .1
                        .write(data),
                    None if peers.len() == 1 => peers[0].1.write(data),
                    None => Err(TransportError::new(
                        TransportErrorKind::InvalidConfiguration,
                        "network_send",
                        "无可用发送目标",
                    )),
                }
            }
            _ => Err(TransportError::new(
                TransportErrorKind::Unsupported,
                "network_send",
                "不支持的传输类型",
            )),
        }
    }
}

struct NetworkMuxDriver {
    aggregate: Arc<AggregateQueue>,
    pending: VecDeque<u8>,
    core: Arc<NetworkCore>,
    running: Arc<AtomicBool>,
}

impl NetworkMuxDriver {
    fn new(
        aggregate: Arc<AggregateQueue>,
        core: Arc<NetworkCore>,
        running: Arc<AtomicBool>,
    ) -> Self {
        Self {
            aggregate,
            pending: VecDeque::new(),
            core,
            running,
        }
    }

    fn drain(&mut self, buf: &mut [u8]) -> usize {
        let n = buf.len().min(self.pending.len());
        for slot in &mut buf[..n] {
            *slot = self.pending.pop_front().expect("pending length checked");
        }
        n
    }
}

impl BlockingByteStream for NetworkMuxDriver {
    fn read(&mut self, buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
        if !self.pending.is_empty() {
            return Ok(ReadStatus::Data(self.drain(buf)));
        }
        if self.aggregate.close_required() {
            return Err(TransportError::new(
                TransportErrorKind::ConnectionReset,
                "network_aggregate_overflow",
                "the bounded network aggregate backlog exceeded its deadline; the session was closed instead of silently dropping TCP bytes",
            ));
        }
        match self.aggregate.pop_timeout(Duration::from_millis(20)) {
            AggregatePop::Data(data) => {
                self.pending.extend(data);
                Ok(ReadStatus::Data(self.drain(buf)))
            }
            AggregatePop::Gap(gap) => Ok(ReadStatus::Gap {
                dropped_events: gap.dropped_events,
                dropped_bytes: gap.dropped_bytes,
                reason: gap.reason,
            }),
            AggregatePop::Timeout => Ok(ReadStatus::Idle),
            AggregatePop::Closed => Ok(ReadStatus::Eof),
        }
    }

    fn write_all(&mut self, data: &[u8]) -> Result<(), TransportError> {
        self.core.send(data)
    }

    fn flush(&mut self) -> Result<(), TransportError> {
        Ok(())
    }

    fn shutdown(&mut self) -> Result<(), TransportError> {
        self.running.store(false, Ordering::SeqCst);
        self.aggregate.close();
        Ok(())
    }
}

const NETWORK_AGGREGATE_QUEUE_CAPACITY: usize = 1024;
const NETWORK_AGGREGATE_PUSH_TIMEOUT: Duration = Duration::from_secs(2);
const NETWORK_AGGREGATE_GAP_REASON: &str = "network_aggregate_backpressure";

struct AggregateGap {
    dropped_events: u64,
    dropped_bytes: u64,
    reason: &'static str,
}

enum AggregatePop {
    Data(Vec<u8>),
    Gap(AggregateGap),
    Timeout,
    Closed,
}

enum AggregateEntry {
    Data(Vec<u8>),
    Gap(AggregateGap),
}

struct AggregateQueueInner {
    entries: VecDeque<AggregateEntry>,
    data_count: usize,
    closed: bool,
    gap_reason: &'static str,
    tcp_corrupted: bool,
}

/// Bounded fan-in from TCP peer actors / UDP receiver threads into the root Network DataPlane.
///
/// TCP is an ordered byte stream: a dropped chunk would corrupt every later consumer, so a TCP
/// producer waits for bounded capacity (the peer's reader thread applies backpressure). If the
/// root actor is stalled past that deadline, the queue records an explicit gap and marks the TCP
/// mirror as corrupted; the driver first delivers all data accepted before the gap, then the gap,
/// then closes the session instead of continuing with hidden missing bytes. Any later TCP data
/// before close is folded into the trailing gap. UDP datagrams are inherently lossy: a full queue
/// inserts a per-session gap at the drop point so it is delivered after older queued data and before
/// later accepted datagrams.
struct AggregateQueue {
    inner: Mutex<AggregateQueueInner>,
    data_ready: Condvar,
    space_ready: Condvar,
    capacity: usize,
    push_timeout: Duration,
}

impl AggregateQueue {
    fn new(capacity: usize, push_timeout: Duration) -> Self {
        Self {
            inner: Mutex::new(AggregateQueueInner {
                entries: VecDeque::new(),
                data_count: 0,
                closed: false,
                gap_reason: NETWORK_AGGREGATE_GAP_REASON,
                tcp_corrupted: false,
            }),
            data_ready: Condvar::new(),
            space_ready: Condvar::new(),
            capacity,
            push_timeout,
        }
    }

    fn record_gap_locked(inner: &mut AggregateQueueInner, event_count: u64, bytes: u64) {
        if let Some(AggregateEntry::Gap(gap)) = inner.entries.back_mut() {
            gap.dropped_events = gap.dropped_events.saturating_add(event_count);
            gap.dropped_bytes = gap.dropped_bytes.saturating_add(bytes);
            return;
        }
        let reason = inner.gap_reason;
        log::warn!(
            "Network: aggregate queue exceeded capacity; recording an explicit gap (dropped_events={event_count}, dropped_bytes={bytes})"
        );
        inner.entries.push_back(AggregateEntry::Gap(AggregateGap {
            dropped_events: event_count,
            dropped_bytes: bytes,
            reason,
        }));
    }

    fn take_front(inner: &mut AggregateQueueInner) -> Option<AggregatePop> {
        match inner.entries.pop_front()? {
            AggregateEntry::Data(data) => {
                inner.data_count = inner.data_count.saturating_sub(1);
                Some(AggregatePop::Data(data))
            }
            AggregateEntry::Gap(gap) => Some(AggregatePop::Gap(gap)),
        }
    }

    #[cfg(test)]
    fn push_lossless(&self, mut data: Vec<u8>) -> bool {
        let deadline = Instant::now() + self.push_timeout;
        loop {
            match self.offer_tcp(data, deadline) {
                Ok(accepted) => return accepted,
                Err(pending) => data = pending,
            }
        }
    }

    /// Wait at most one actor slice. A full queue returns ownership to the peer
    /// so a write from the root can be acknowledged before the root drains RX.
    fn offer_tcp(&self, payload: Vec<u8>, deadline: Instant) -> Result<bool, Vec<u8>> {
        if payload.is_empty() {
            return Ok(true);
        }
        let capacity = self.capacity;
        let bytes = payload.len() as u64;
        let mut inner = match self.inner.lock() {
            Ok(inner) => inner,
            Err(_) => return Ok(false),
        };
        if inner.data_count >= capacity && !inner.closed && !inner.tcp_corrupted {
            let wait = deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(2));
            let Ok((guard, _)) = self.space_ready.wait_timeout(inner, wait) else {
                return Ok(false);
            };
            inner = guard;
        }
        if inner.closed {
            return Ok(false);
        }
        if inner.tcp_corrupted {
            Self::record_gap_locked(&mut inner, 1, bytes);
            self.data_ready.notify_one();
            return Ok(false);
        }
        if inner.data_count >= capacity {
            if Instant::now() < deadline {
                return Err(payload);
            }
            Self::record_gap_locked(&mut inner, 1, bytes);
            inner.tcp_corrupted = true;
            self.data_ready.notify_one();
            return Ok(false);
        }
        inner.entries.push_back(AggregateEntry::Data(payload));
        inner.data_count += 1;
        self.data_ready.notify_one();
        Ok(true)
    }

    /// Push UDP datagram RX. UDP has no ordered stream to corrupt; a full bounded queue becomes
    /// an explicit per-session gap at the drop point so it is delivered after older queued data
    /// and before any later datagram accepted once space frees.
    fn push_lossy(&self, payload: Vec<u8>) -> bool {
        if payload.is_empty() {
            return true;
        }
        let bytes = payload.len() as u64;
        let mut inner = match self.inner.lock() {
            Ok(inner) => inner,
            Err(_) => return false,
        };
        if inner.closed {
            return false;
        }
        if inner.data_count >= self.capacity {
            Self::record_gap_locked(&mut inner, 1, bytes);
            self.data_ready.notify_one();
            return false;
        }
        inner.entries.push_back(AggregateEntry::Data(payload));
        inner.data_count += 1;
        self.data_ready.notify_one();
        true
    }

    fn pop_timeout(&self, timeout: Duration) -> AggregatePop {
        let mut inner = match self.inner.lock() {
            Ok(inner) => inner,
            Err(_) => return AggregatePop::Closed,
        };
        if let Some(pop) = Self::take_front(&mut inner) {
            if matches!(&pop, AggregatePop::Data(_)) {
                self.space_ready.notify_one();
            }
            return pop;
        }
        if inner.closed {
            return AggregatePop::Closed;
        }
        let (mut guard, _) = match self.data_ready.wait_timeout(inner, timeout) {
            Ok(result) => result,
            Err(_) => return AggregatePop::Closed,
        };
        if let Some(pop) = Self::take_front(&mut guard) {
            if matches!(&pop, AggregatePop::Data(_)) {
                self.space_ready.notify_one();
            }
            return pop;
        }
        if guard.closed {
            AggregatePop::Closed
        } else {
            AggregatePop::Timeout
        }
    }

    /// TCP corruption closes the session only after every entry accepted before the trailing gap
    /// has been delivered to the root actor.
    fn close_required(&self) -> bool {
        self.inner
            .lock()
            .map(|inner| inner.tcp_corrupted && inner.entries.is_empty())
            .unwrap_or(true)
    }

    #[cfg(test)]
    fn tcp_corrupted(&self) -> bool {
        self.inner
            .lock()
            .map(|inner| inner.tcp_corrupted)
            .unwrap_or(true)
    }

    fn close(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.closed = true;
        }
        self.data_ready.notify_all();
        self.space_ready.notify_all();
    }
}

/// Protocol-specific service for listener lifecycle, UDP addressing and TCP peer registry.
pub struct NetworkRuntime {
    running: Arc<AtomicBool>,
    max_clients: usize,
    tcp_client: Mutex<Option<TcpDriver>>,
    tcp_listener: Mutex<Option<TcpListenerTransport>>,
    aggregate: Arc<AggregateQueue>,
    core: Arc<NetworkCore>,
    encoding: String,
    data_mode: String,
    udp_client_local_addr: Mutex<Option<SocketAddr>>,
}

impl NetworkRuntime {
    fn new(
        max_clients: usize,
        aggregate: Arc<AggregateQueue>,
        core: Arc<NetworkCore>,
        encoding: String,
        data_mode: String,
    ) -> Self {
        Self {
            running: Arc::new(AtomicBool::new(true)),
            max_clients,
            tcp_client: Mutex::new(None),
            tcp_listener: Mutex::new(None),
            aggregate,
            core,
            encoding,
            data_mode,
            udp_client_local_addr: Mutex::new(None),
        }
    }

    pub fn start(&self, app: tauri::AppHandle, identity: &RuntimeIdentity) -> Result<(), AppError> {
        let mut spawned = 0usize;

        if let Some(driver) = self
            .tcp_client
            .lock()
            .map_err(|error| {
                AppError::internal(format!("network TCP client lock poisoned: {error}"))
            })?
            .take()
        {
            register_tcp_peer(
                &app,
                identity,
                driver,
                self.encoding.clone(),
                self.data_mode.clone(),
                self.core.clone(),
                self.aggregate.clone(),
            )
            .map_err(|detail| AppError::new("network_start_failed", detail))?;
            spawned += 1;
        }

        if let Some(listener) = self
            .tcp_listener
            .lock()
            .map_err(|error| {
                AppError::internal(format!("network TCP listener lock poisoned: {error}"))
            })?
            .take()
        {
            let app = app.clone();
            let identity = identity.clone();
            let running = self.running.clone();
            let max_clients = self.max_clients;
            let encoding = self.encoding.clone();
            let data_mode = self.data_mode.clone();
            let core = self.core.clone();
            let aggregate = self.aggregate.clone();
            std::thread::spawn(move || {
                while running.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok(Some((driver, _peer))) => {
                            if client_limit_reached(max_clients, core.active_peer_count()) {
                                log::warn!("网络调试: TCP Server 并发达到上限 {max_clients}");
                                continue;
                            }
                            if let Err(error) = register_tcp_peer(
                                &app,
                                &identity,
                                driver,
                                encoding.clone(),
                                data_mode.clone(),
                                core.clone(),
                                aggregate.clone(),
                            ) {
                                log::error!("网络调试: TCP 对端注册失败: {error}");
                            }
                        }
                        Ok(None) => std::thread::sleep(Duration::from_millis(25)),
                        Err(error) => {
                            log::error!("网络调试: TCP accept 失败: {error}");
                            std::thread::sleep(Duration::from_millis(100));
                        }
                    }
                }
            });
            spawned += 1;
        }

        if let Some(socket) = self
            .core
            .udp_socket
            .lock()
            .map_err(|error| {
                AppError::internal(format!("network UDP socket lock poisoned: {error}"))
            })?
            .clone()
        {
            let socket = Arc::new(socket.try_clone().map_err(|error| {
                AppError::new(
                    "network_start_failed",
                    format!("clone UDP socket failed: {error}"),
                )
            })?);
            let app = app.clone();
            let identity = identity.clone();
            let running = self.running.clone();
            let encoding = self.encoding.clone();
            let data_mode = self.data_mode.clone();
            let aggregate = self.aggregate.clone();
            std::thread::spawn(move || {
                let mut buf = vec![0u8; 65_535];
                while running.load(Ordering::SeqCst) {
                    match socket.recv_from(&mut buf) {
                        Ok(Some((n, source))) => {
                            emit_udp_datagram(
                                &app,
                                &identity,
                                &encoding,
                                &data_mode,
                                source,
                                &buf[..n],
                            );
                            aggregate.push_lossy(buf[..n].to_vec());
                        }
                        Ok(None) => {}
                        Err(error) => {
                            log::error!("网络调试: UDP recv 失败: {error}");
                            std::thread::sleep(Duration::from_millis(100));
                        }
                    }
                }
            });
            spawned += 1;
        }

        if spawned == 0 {
            return Err(AppError::new(
                "network_start_failed",
                "the network session did not initialize any transport channel",
            ));
        }
        Ok(())
    }

    pub fn list_peers(&self) -> Vec<NetworkPeerInfo> {
        self.core.list_peers()
    }

    pub fn remove_peer(&self, peer_id: &str) {
        self.core.remove_peer(peer_id);
    }

    pub fn udp_send_to(&self, target: &str, data: &[u8]) -> Result<(), String> {
        self.core.udp_send_to(target, data)
    }

    pub fn udp_send(&self, data: &[u8]) -> Result<(), String> {
        self.core.udp_send(data)
    }

    pub fn udp_client_local_addr(&self) -> Option<SocketAddr> {
        self.udp_client_local_addr
            .lock()
            .ok()
            .and_then(|slot| *slot)
    }

    pub fn set_send_target(&self, target: Option<String>) {
        self.core.set_target(target);
    }
}

impl SessionService for NetworkRuntime {
    fn shutdown(&self) {
        self.running.store(false, Ordering::SeqCst);
        self.aggregate.close();
    }
}

fn client_limit_reached(max_clients: usize, connected_peers: usize) -> bool {
    max_clients > 0 && connected_peers >= max_clients
}

/// Mirror at the socket boundary, before the peer actor fans out to optional UI subscribers.
struct PeerIngress {
    driver: TcpDriver,
    aggregate: Arc<AggregateQueue>,
    published: Arc<AtomicBool>,
    pending: Option<(Vec<u8>, Instant)>,
}

impl BlockingByteStream for PeerIngress {
    fn read(&mut self, buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
        if !self.published.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(1));
            return Ok(ReadStatus::Idle);
        }
        if let Some((data, deadline)) = self.pending.take() {
            if let Err(data) = self.aggregate.offer_tcp(data, deadline) {
                self.pending = Some((data, deadline));
                return Ok(ReadStatus::Idle);
            }
        }
        let status = self.driver.read(buf)?;
        if let ReadStatus::Data(n) = status {
            let deadline = Instant::now() + self.aggregate.push_timeout;
            if let Err(data) = self.aggregate.offer_tcp(buf[..n].to_vec(), deadline) {
                self.pending = Some((data, deadline));
            }
        }
        Ok(status)
    }

    fn write_all(&mut self, data: &[u8]) -> Result<(), TransportError> {
        self.driver.write_all(data)
    }

    fn flush(&mut self) -> Result<(), TransportError> {
        self.driver.flush()
    }

    fn shutdown(&mut self) -> Result<(), TransportError> {
        self.driver.shutdown()
    }
}

fn register_tcp_peer(
    app: &tauri::AppHandle,
    parent_identity: &RuntimeIdentity,
    driver: TcpDriver,
    encoding: String,
    data_mode: String,
    core: Arc<NetworkCore>,
    aggregate: Arc<AggregateQueue>,
) -> Result<String, String> {
    let parent_id = parent_identity.session_id.as_str();
    let peer_addr = driver
        .peer_addr()
        .map(|value| value.to_string())
        .unwrap_or_else(|_| "unknown".to_string());
    let local_addr = driver
        .local_addr()
        .map(|value| value.to_string())
        .unwrap_or_else(|_| "unknown".to_string());
    let published = Arc::new(AtomicBool::new(false));
    let runtime = DataPlaneRuntime::spawn(Box::new(PeerIngress {
        driver,
        aggregate,
        published: published.clone(),
        pending: None,
    }));
    let channel_id = uuid::Uuid::new_v4().to_string();
    let child_identity = parent_identity.for_session(channel_id.clone());
    let index = core.next_peer_index.fetch_add(1, Ordering::Relaxed);
    let peer_name = format!("Peer {}", index + 1);
    let io = Arc::new(SessionIo::new(
        Some(runtime.handle.clone()),
        None,
        encoding.clone(),
    ));
    core.peer_handles
        .lock()
        .map_err(|error| error.to_string())?
        .insert(channel_id.clone(), runtime.handle.clone());

    let app_state = app.state::<crate::AppState>();
    let log_tx = app_state
        .log_engine
        .lock()
        .map_err(|error| error.to_string())?
        .sender();
    let app_data = app.clone();
    let batcher = DataBatcher::new(move |batched| {
        let _ = app_data.emit(
            "session-data",
            serde_json::json!({
                "session_id": batched.identity.session_id,
                "runtime_id": batched.identity.runtime_id,
                "data_b64": batched.data_b64,
            }),
        );
    });
    let encoding_log = encoding.clone();
    let data_mode_log = data_mode.clone();
    let on_data: Box<dyn Fn(RuntimeIdentity, Vec<u8>) + Send> = Box::new(move |identity, data| {
        let should_log = crate::kernel::log_engine::session_log_is_active(&identity.session_id);
        let log_payload = if should_log { Some(data.clone()) } else { None };
        batcher.push(identity.clone(), data);
        if let Some(payload) = log_payload {
            crate::kernel::log_engine::try_send_session_log(
                &log_tx,
                DataLogEntry {
                    session_id: identity.session_id,
                    direction: DataDirection::RX,
                    stream: None,
                    data_mode: data_mode_log.clone(),
                    encoding: encoding_log.clone(),
                    payload,
                    timestamp: chrono::Local::now(),
                },
            );
        }
    });

    let app_disconnect = app.clone();
    let parent_for_disconnect = parent_identity.clone();
    let peer_for_disconnect = channel_id.clone();
    let io_for_disconnect = io.clone();
    let core_for_disconnect = core.clone();
    let disconnect_parent = core.role == "client";
    let on_disconnect: Box<dyn Fn(RuntimeIdentity, DisconnectInfo) + Send> =
        Box::new(move |_id, info| {
            core_for_disconnect.mark_peer_disconnected(&peer_for_disconnect);
            let mut parent_was_disconnected = false;
            if let Ok(mut store) = app_disconnect
                .state::<crate::AppState>()
                .session_store
                .lock()
            {
                if !store.mark_sub_disconnected(
                    &parent_for_disconnect,
                    &peer_for_disconnect,
                    info.retain_terminal,
                ) {
                    return;
                }
                if disconnect_parent
                    && store.session_state(&parent_for_disconnect.session_id)
                        == Some(SessionState::Connected)
                {
                    if let Some(cleanup) = store.mark_disconnected(&parent_for_disconnect) {
                        cleanup.schedule();
                        parent_was_disconnected = true;
                    }
                }
            }
            let _ = app_disconnect.emit(
                "netdbg-peer-left",
                serde_json::json!({
                    "session_id": parent_for_disconnect.session_id,
                    "runtime_id": parent_for_disconnect.runtime_id,
                    "peer_id": peer_for_disconnect,
                    "tx_bytes": io_for_disconnect.tx_bytes(),
                    "rx_bytes": io_for_disconnect.rx_bytes(),
                }),
            );
            if parent_was_disconnected {
                let _ = app_disconnect.emit(
                    "session-disconnected",
                    serde_json::json!({
                        "session_id": parent_for_disconnect.session_id,
                    "runtime_id": parent_for_disconnect.runtime_id,
                        "reason": info.reason,
                        "disconnect_info": info,
                    }),
                );
            }
        });
    let data_plane =
        SessionDataPlane::attach_paused(runtime, child_identity.clone(), on_data, on_disconnect)
            .map_err(|error| error.to_string())?;
    let stats_cancel_flag = Arc::new(AtomicBool::new(false));
    let connected_at = Some(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
    );
    SessionStore::spawn_stats_collector(
        app.clone(),
        child_identity.clone(),
        io.clone(),
        connected_at,
        stats_cancel_flag.clone(),
    );

    let mut child = SubConnection::background(
        channel_id.clone(),
        peer_name.clone(),
        data_plane,
        io.clone(),
        index,
    );
    child.connected_at = connected_at;
    child.stats_cancel_flag = Some(stats_cancel_flag.clone());
    if let Err(error) = app_state
        .session_store
        .lock()
        .map_err(|error| error.to_string())?
        .add_sub_connection(parent_id, child)
    {
        stats_cancel_flag.store(true, Ordering::SeqCst);
        if let Ok(mut handles) = core.peer_handles.lock() {
            handles.remove(&channel_id);
        }
        return Err(error);
    }
    core.peers
        .lock()
        .map_err(|error| error.to_string())?
        .insert(
            channel_id.clone(),
            PeerRuntime {
                index,
                name: peer_name.clone(),
                addr: peer_addr.clone(),
                local_addr: local_addr.clone(),
                io,
                connected_at,
                connected: true,
            },
        );
    let _ = app.emit(
        "netdbg-peer-joined",
        serde_json::json!({
            "session_id": parent_id,
            "runtime_id": parent_identity.runtime_id,
            "peer_id": channel_id,
            "peer_name": peer_name,
            "peer_addr": peer_addr,
            "local_addr": local_addr,
        }),
    );
    app_state
        .session_store
        .lock()
        .map_err(|error| error.to_string())?
        .activate_data_plane(&child_identity)?;
    published.store(true, Ordering::Release);
    Ok(channel_id)
}

fn emit_udp_datagram(
    app: &tauri::AppHandle,
    identity: &RuntimeIdentity,
    encoding: &str,
    data_mode: &str,
    source: SocketAddr,
    datagram: &[u8],
) {
    let _ = app.emit(
        "session-data",
        serde_json::json!({
            "session_id": identity.session_id,
            "runtime_id": identity.runtime_id,
            "data_b64": base64_encode(datagram),
            "source_addr": source.to_string(),
        }),
    );
    if crate::kernel::log_engine::session_log_is_active(&identity.session_id) {
        if let Ok(engine) = app.state::<crate::AppState>().log_engine.lock() {
            let log_tx = engine.sender();
            drop(engine);
            crate::kernel::log_engine::try_send_session_log(
                &log_tx,
                DataLogEntry {
                    session_id: identity.session_id.clone(),
                    direction: DataDirection::RX,
                    stream: None,
                    data_mode: data_mode.to_string(),
                    encoding: encoding.to_string(),
                    payload: datagram.to_vec(),
                    timestamp: chrono::Local::now(),
                },
            );
        }
    }
}

pub struct NetworkAdapter {
    runtimes: SessionRuntimeRegistry<NetworkRuntime>,
}

impl NetworkAdapter {
    pub fn new() -> Self {
        Self {
            runtimes: SessionRuntimeRegistry::new(),
        }
    }

    pub fn runtime(&self, session_id: &str) -> Option<Arc<NetworkRuntime>> {
        self.runtimes.get(session_id)
    }

    pub fn list_peers(&self, session_id: &str) -> Vec<NetworkPeerInfo> {
        self.runtime(session_id)
            .map(|runtime| runtime.list_peers())
            .unwrap_or_default()
    }
}

impl Default for NetworkAdapter {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait::async_trait]
impl ProtocolAdapter for NetworkAdapter {
    fn plugin_id(&self) -> Option<&'static str> {
        Some(PLUGIN_ID)
    }

    async fn connect(
        &self,
        endpoint: &str,
        params: &Value,
    ) -> Result<ProtocolConnection, SessionError> {
        let transport = params
            .get("transport")
            .and_then(Value::as_str)
            .unwrap_or("tcp")
            .to_string();
        let role = params
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("client")
            .to_string();
        let max_clients = params
            .get("max_clients")
            .and_then(Value::as_u64)
            .unwrap_or(16) as usize;
        let encoding = params
            .get("encoding")
            .and_then(Value::as_str)
            .unwrap_or("utf-8")
            .to_string();
        let data_mode = params
            .get("data_mode")
            .and_then(Value::as_str)
            .unwrap_or("dual")
            .to_string();

        let aggregate = Arc::new(AggregateQueue::new(
            NETWORK_AGGREGATE_QUEUE_CAPACITY,
            NETWORK_AGGREGATE_PUSH_TIMEOUT,
        ));
        let core = Arc::new(NetworkCore::new(transport.clone(), role.clone()));
        let side = Arc::new(NetworkRuntime::new(
            max_clients,
            aggregate.clone(),
            core.clone(),
            encoding,
            data_mode,
        ));

        match (transport.as_str(), role.as_str()) {
            ("tcp", "client") => {
                let host = params
                    .get("remote_host")
                    .and_then(Value::as_str)
                    .unwrap_or("127.0.0.1");
                let port = params
                    .get("remote_port")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u16;
                let config = TcpConnectConfig {
                    connect_timeout_ms: params
                        .get("connect_timeout_ms")
                        .and_then(Value::as_u64)
                        .unwrap_or(5_000),
                    read_timeout_ms: 20,
                    nodelay: params
                        .get("nodelay")
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                };
                let driver = connect_tcp(host, port, &config)?;
                *side
                    .tcp_client
                    .lock()
                    .map_err(|error| SessionError::Other(error.to_string()))? = Some(driver);
            }
            ("tcp", "server") => {
                let host = params
                    .get("local_host")
                    .and_then(Value::as_str)
                    .unwrap_or("0.0.0.0");
                let port = params
                    .get("local_port")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u16;
                let config = TcpConnectConfig {
                    connect_timeout_ms: 5_000,
                    read_timeout_ms: 20,
                    nodelay: params
                        .get("nodelay")
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                };
                *side
                    .tcp_listener
                    .lock()
                    .map_err(|error| SessionError::Other(error.to_string()))? =
                    Some(TcpListenerTransport::bind(host, port, config)?);
            }
            ("udp", role @ ("client" | "server")) => {
                let host = params
                    .get("local_host")
                    .and_then(Value::as_str)
                    .unwrap_or("0.0.0.0");
                let port = params
                    .get("local_port")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u16;
                let socket = Arc::new(UdpTransport::bind(host, port)?);
                socket.set_read_timeout(Duration::from_millis(200))?;

                if role == "client" {
                    let remote_host = params
                        .get("remote_host")
                        .and_then(Value::as_str)
                        .unwrap_or("127.0.0.1");
                    let remote_port = params
                        .get("remote_port")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as u16;
                    let remote = resolve_udp(remote_host, remote_port)?;
                    *core
                        .udp_client_target
                        .lock()
                        .map_err(|error| SessionError::Other(error.to_string()))? = Some(remote);
                    *side
                        .udp_client_local_addr
                        .lock()
                        .map_err(|error| SessionError::Other(error.to_string()))? =
                        Some(socket.local_addr()?);
                } else {
                    if params
                        .get("broadcast")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                    {
                        socket.set_broadcast(true)?;
                    }
                    if let Some(group) = params
                        .get("multicast_group")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                    {
                        let group: Ipv4Addr = group.parse().map_err(|error| {
                            SessionError::InvalidParameter(format!(
                                "无效的组播组地址 {group}: {error}"
                            ))
                        })?;
                        if !group.is_multicast() {
                            return Err(SessionError::InvalidParameter(format!(
                                "组播组地址 {group} 不在 IPv4 组播范围"
                            )));
                        }
                        let interface: Ipv4Addr = params
                            .get("multicast_interface")
                            .and_then(Value::as_str)
                            .unwrap_or("0.0.0.0")
                            .parse()
                            .map_err(|error| {
                                SessionError::InvalidParameter(format!("无效的组播接口: {error}"))
                            })?;
                        socket.join_multicast_v4(group, interface)?;
                        socket.set_multicast_ttl_v4(
                            params.get("ttl").and_then(Value::as_u64).unwrap_or(64) as u32,
                        )?;
                        socket.set_multicast_loop_v4(
                            params
                                .get("self_receive")
                                .and_then(Value::as_bool)
                                .unwrap_or(true),
                        )?;
                    }
                }
                *core
                    .udp_socket
                    .lock()
                    .map_err(|error| SessionError::Other(error.to_string()))? = Some(socket);
            }
            (transport, role) => {
                return Err(SessionError::InvalidParameter(format!(
                    "不支持的传输/角色组合: {transport}/{role}"
                )));
            }
        }

        let runtime = DataPlaneRuntime::spawn(Box::new(NetworkMuxDriver::new(
            aggregate,
            core.clone(),
            side.running.clone(),
        )));
        log::info!("网络调试会话已初始化: transport={transport} role={role} endpoint={endpoint}");
        Ok(ProtocolConnection {
            data_plane: Some(runtime),
            service: Some(side.clone()),
            file_transfer: None,
            channel_factory: None,
            on_attached: Some(self.runtimes.attach_hook(side)),
            teardown_delay: Duration::ZERO,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_limit_zero_means_unlimited() {
        assert!(!client_limit_reached(0, 10_000));
        assert!(!client_limit_reached(3, 2));
        assert!(client_limit_reached(3, 3));
    }

    #[test]
    fn peer_ingress_mirrors_without_a_display_subscriber() {
        use std::io::Write;
        use std::net::{TcpListener, TcpStream};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut sender = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (stream, _) = listener.accept().unwrap();
        let aggregate = Arc::new(AggregateQueue::new(4, Duration::from_millis(20)));
        let published = Arc::new(AtomicBool::new(false));
        let mut peer = PeerIngress {
            published: published.clone(),
            pending: None,
            driver: TcpDriver::from_stream(stream, &TcpConnectConfig::default()).unwrap(),
            aggregate: aggregate.clone(),
        };
        sender.write_all(b"ab").unwrap();
        sender.shutdown(std::net::Shutdown::Write).unwrap();
        let mut buf = [0; 1];
        assert_eq!(peer.read(&mut buf).unwrap(), ReadStatus::Idle);
        assert!(matches!(
            aggregate.pop_timeout(Duration::ZERO),
            AggregatePop::Timeout
        ));
        published.store(true, Ordering::Release);
        for byte in b"ab" {
            assert_eq!(peer.read(&mut buf).unwrap(), ReadStatus::Data(1));
            assert_eq!(buf[0], *byte);
            assert!(matches!(
                aggregate.pop_timeout(Duration::ZERO),
                AggregatePop::Data(data) if data == buf
            ));
        }
        assert_eq!(peer.read(&mut buf).unwrap(), ReadStatus::Eof);
        assert!(matches!(
            aggregate.pop_timeout(Duration::ZERO),
            AggregatePop::Timeout
        ));
    }

    #[test]
    fn peer_can_ack_a_reply_while_its_root_queue_is_full() {
        use std::io::{Read, Write};
        use std::net::{TcpListener, TcpStream};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let (stream, _) = listener.accept().unwrap();
        let aggregate = Arc::new(AggregateQueue::new(1, Duration::from_secs(2)));
        let mut peer = PeerIngress {
            driver: TcpDriver::from_stream(stream, &TcpConnectConfig::default()).unwrap(),
            aggregate: aggregate.clone(),
            published: Arc::new(AtomicBool::new(true)),
            pending: None,
        };
        assert!(aggregate.push_lossless(vec![1]));
        client.write_all(&[2]).unwrap();
        client.shutdown(std::net::Shutdown::Write).unwrap();
        let mut buf = [0; 1];
        assert_eq!(peer.read(&mut buf).unwrap(), ReadStatus::Data(1));
        assert_eq!(peer.read(&mut buf).unwrap(), ReadStatus::Idle);
        peer.write_all(b"r").unwrap();
        client.read_exact(&mut buf).unwrap();
        assert_eq!(buf, *b"r");
        assert!(
            matches!(aggregate.pop_timeout(Duration::ZERO), AggregatePop::Data(data) if data == [1])
        );
        assert_eq!(peer.read(&mut buf).unwrap(), ReadStatus::Eof);
        assert!(
            matches!(aggregate.pop_timeout(Duration::ZERO), AggregatePop::Data(data) if data == [2])
        );
        assert!(!aggregate.tcp_corrupted());
    }

    #[test]
    fn aggregate_driver_reports_idle_and_data() {
        let aggregate = Arc::new(AggregateQueue::new(8, Duration::from_millis(20)));
        let core = Arc::new(NetworkCore::new("tcp".into(), "client".into()));
        let running = Arc::new(AtomicBool::new(true));
        let mut driver = NetworkMuxDriver::new(aggregate.clone(), core, running);
        let mut buf = [0u8; 8];
        assert!(matches!(driver.read(&mut buf).unwrap(), ReadStatus::Idle));
        assert!(aggregate.push_lossy(vec![1, 2, 3]));
        assert!(matches!(
            driver.read(&mut buf).unwrap(),
            ReadStatus::Data(3)
        ));
        assert_eq!(&buf[..3], &[1, 2, 3]);
    }

    #[test]
    fn udp_overflow_becomes_an_explicit_gap_and_the_driver_keeps_running() {
        let aggregate = Arc::new(AggregateQueue::new(1, Duration::from_millis(20)));
        let core = Arc::new(NetworkCore::new("udp".into(), "server".into()));
        let running = Arc::new(AtomicBool::new(true));
        let mut driver = NetworkMuxDriver::new(aggregate.clone(), core, running);
        let mut buf = [0u8; 8];
        assert!(aggregate.push_lossy(vec![1]));
        assert!(!aggregate.push_lossy(vec![2, 3]));
        assert!(matches!(
            driver.read(&mut buf).unwrap(),
            ReadStatus::Data(1)
        ));
        assert_eq!(&buf[..1], &[1]);
        assert!(matches!(
            driver.read(&mut buf).unwrap(),
            ReadStatus::Gap {
                dropped_events: 1,
                dropped_bytes: 2,
                reason: NETWORK_AGGREGATE_GAP_REASON,
            }
        ));
        assert!(aggregate.push_lossy(vec![4]));
        assert!(matches!(
            driver.read(&mut buf).unwrap(),
            ReadStatus::Data(1)
        ));
        assert_eq!(&buf[..1], &[4]);
        assert!(!aggregate.tcp_corrupted());
    }

    #[test]
    fn tcp_overflow_waits_for_space_then_reports_gap_and_closes_instead_of_losing_bytes_silently() {
        let aggregate = Arc::new(AggregateQueue::new(1, Duration::from_millis(20)));
        assert!(aggregate.push_lossless(vec![1]));
        let started = Instant::now();
        assert!(!aggregate.push_lossless(vec![2, 3]));
        assert!(
            started.elapsed() >= Duration::from_millis(15),
            "TCP must apply bounded backpressure before giving up"
        );
        assert!(aggregate.tcp_corrupted());

        let core = Arc::new(NetworkCore::new("tcp".into(), "client".into()));
        let running = Arc::new(AtomicBool::new(true));
        let mut driver = NetworkMuxDriver::new(aggregate, core, running);
        let mut buf = [0u8; 8];
        assert!(matches!(
            driver.read(&mut buf).unwrap(),
            ReadStatus::Data(1)
        ));
        assert_eq!(&buf[..1], &[1]);
        assert!(matches!(
            driver.read(&mut buf).unwrap(),
            ReadStatus::Gap {
                dropped_events: 1,
                dropped_bytes: 2,
                ..
            }
        ));
        let error = driver.read(&mut buf).unwrap_err();
        assert_eq!(error.kind, TransportErrorKind::ConnectionReset);
        assert!(error.message.contains("aggregate backlog"));
    }

    #[test]
    fn tcp_push_resumes_when_the_root_consumer_drains_space() {
        let aggregate = Arc::new(AggregateQueue::new(1, Duration::from_millis(500)));
        assert!(aggregate.push_lossless(vec![1]));
        let push_aggregate = aggregate.clone();
        let push = std::thread::spawn(move || push_aggregate.push_lossless(vec![2]));
        assert!(matches!(
            aggregate.pop_timeout(Duration::from_millis(200)),
            AggregatePop::Data(data) if data == vec![1]
        ));
        assert!(push.join().expect("push thread"));
        assert!(!aggregate.tcp_corrupted());
        assert!(matches!(
            aggregate.pop_timeout(Duration::from_millis(200)),
            AggregatePop::Data(data) if data == vec![2]
        ));
    }

    #[test]
    fn udp_transport_round_trip() {
        let a = UdpTransport::bind("127.0.0.1", 0).unwrap();
        let b = UdpTransport::bind("127.0.0.1", 0).unwrap();
        b.set_read_timeout(Duration::from_millis(100)).unwrap();
        a.send_to(b"ping", b.local_addr().unwrap()).unwrap();
        let mut buf = [0u8; 16];
        let (n, _) = b.recv_from(&mut buf).unwrap().expect("datagram");
        assert_eq!(&buf[..n], b"ping");
    }
}
