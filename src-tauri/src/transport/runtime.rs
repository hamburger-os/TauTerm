use std::collections::VecDeque;
use std::io::{Read, Write};
use std::ops::Deref;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, LazyLock, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::transport::error::{TransportError, TransportErrorKind};
use crate::transport::stream::{
    BlockingByteStream, ReadStatus, StreamCloseMetadata, TransportControlRequest,
    TransportControlResponse,
};

const COMMAND_CAPACITY: usize = 256;
const READ_BUFFER_SIZE: usize = 16 * 1024;
const STARTUP_BUFFER_LIMIT: usize = 64 * 1024;
const SUBSCRIPTION_CAPACITY: usize = 256;
const SUBSCRIPTION_CLOSE_TIMEOUT: Duration = Duration::from_millis(500);
const EXCLUSIVE_LEASE_GAP_REASON: &str = "exclusive_lease";

static MONO_EPOCH: LazyLock<Instant> = LazyLock::new(Instant::now);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClockDomain {
    HostMonotonic,
    TargetCycles,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EventTimestamp {
    pub wall_unix_ns: i64,
    pub mono_ns: u64,
    pub clock_domain: ClockDomain,
}

impl EventTimestamp {
    pub fn now_host() -> Self {
        let wall_unix_ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos().min(i64::MAX as u128) as i64)
            .unwrap_or(0);
        let mono_ns = MONO_EPOCH.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        Self {
            wall_unix_ns,
            mono_ns,
            clock_domain: ClockDomain::HostMonotonic,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverflowPolicy {
    /// Presentation path: detach slow consumer on bounded backlog overflow so VT state never corrupts.
    Detach,
    /// Evidence/recording path: keep consumer attached and emit an explicit `Gap` event once space clears.
    EmitGap,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SubscriptionFilter {
    pub rx: bool,
    pub tx: bool,
    pub overflow: OverflowPolicy,
}

impl SubscriptionFilter {
    pub const fn presentation() -> Self {
        Self {
            rx: true,
            tx: false,
            overflow: OverflowPolicy::Detach,
        }
    }

    pub const fn evidence() -> Self {
        Self {
            rx: true,
            tx: true,
            overflow: OverflowPolicy::EmitGap,
        }
    }

    /// Signal-extraction path: RX-only stream that emits explicit `Gap` events on backlog
    /// pressure instead of detaching and killing the live plotter.
    pub const fn signal_rx() -> Self {
        Self {
            rx: true,
            tx: false,
            overflow: OverflowPolicy::EmitGap,
        }
    }

    /// Automation receive path (scripts, auto-reply): RX-only stream that keeps the consumer
    /// attached across backlog pressure and receives explicit `Gap` discontinuities so line
    /// framing can reset instead of stitching across loss.
    pub const fn automation_rx() -> Self {
        Self {
            rx: true,
            tx: false,
            overflow: OverflowPolicy::EmitGap,
        }
    }
}

#[derive(Debug, Clone)]
pub enum DataPlaneEvent {
    Data {
        payload: Arc<[u8]>,
        timestamp: EventTimestamp,
    },
    Tx {
        payload: Arc<[u8]>,
        timestamp: EventTimestamp,
    },
    Gap {
        dropped_events: u64,
        dropped_bytes: u64,
        reason: &'static str,
        timestamp: EventTimestamp,
    },
    Closed(TransportCloseInfo),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DataPlaneSubscriptionEnd {
    BacklogExceeded {
        capacity_messages: usize,
        /// Dropped data already accounted by the runtime but never delivered because the bounded
        /// subscriber queue was still full at close/shutdown. Consumers must account these as a
        /// gap instead of losing them with the detached channel.
        unreported_gap_events: u64,
        unreported_gap_bytes: u64,
    },
    RuntimeStopped,
}

impl DataPlaneSubscriptionEnd {
    /// Dropped data that was never delivered to this subscriber before its channel ended.
    pub fn unreported_gap_counts(&self) -> (u64, u64) {
        match self {
            Self::BacklogExceeded {
                unreported_gap_events,
                unreported_gap_bytes,
                ..
            } => (*unreported_gap_events, *unreported_gap_bytes),
            Self::RuntimeStopped => (0, 0),
        }
    }
}

impl std::fmt::Display for DataPlaneSubscriptionEnd {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BacklogExceeded {
                capacity_messages,
                unreported_gap_events,
                unreported_gap_bytes,
            } => write!(
                formatter,
                "bounded backlog exceeded (capacity_messages={capacity_messages}, unreported_gap_events={unreported_gap_events}, unreported_gap_bytes={unreported_gap_bytes})"
            ),
            Self::RuntimeStopped => formatter.write_str("transport runtime stopped"),
        }
    }
}

#[derive(Debug, Clone)]
pub struct TransportCloseInfo {
    pub kind: TransportErrorKind,
    pub reason: String,
    pub exit_code: Option<u32>,
    pub signal: Option<String>,
}

impl TransportCloseInfo {
    fn from_driver(
        kind: TransportErrorKind,
        reason: impl Into<String>,
        metadata: StreamCloseMetadata,
    ) -> Self {
        Self {
            kind,
            reason: reason.into(),
            exit_code: metadata.exit_code,
            signal: metadata.signal,
        }
    }
}

#[derive(Clone)]
pub struct DataPlaneHandle {
    command_tx: mpsc::SyncSender<RuntimeCommand>,
    tx_bytes: Arc<AtomicU64>,
    rx_bytes: Arc<AtomicU64>,
    connected: Arc<AtomicBool>,
    exclusive_active: Arc<AtomicBool>,
    async_command_order: Arc<tokio::sync::Mutex<()>>,
    terminal_control: bool,
}

pub struct DataPlaneSubscription {
    id: u64,
    command_tx: mpsc::SyncSender<RuntimeCommand>,
    receiver: mpsc::Receiver<DataPlaneEvent>,
    disconnect_reason: Arc<Mutex<Option<DataPlaneSubscriptionEnd>>>,
}

/// Deferred confirmation that the transport actor has installed a subscription.
///
/// `subscribe_confirmed` waits synchronously; worker threads that must not block the WebView or
/// hold a shared lock across the wait can instead receive this confirmation and wait on their own
/// thread before treating the subscription as live.
pub struct SubscriptionConfirmation {
    receiver: mpsc::Receiver<()>,
}

impl SubscriptionConfirmation {
    pub fn wait(self) -> Result<(), TransportError> {
        self.wait_for(Duration::from_secs(5))
    }

    fn wait_for(self, timeout: Duration) -> Result<(), TransportError> {
        self.receiver
            .recv_timeout(timeout)
            .map_err(|error| match error {
                mpsc::RecvTimeoutError::Timeout => TransportError::new(
                    TransportErrorKind::Timeout,
                    "subscribe",
                    "transport runtime did not confirm subscription in time",
                ),
                mpsc::RecvTimeoutError::Disconnected => runtime_closed_before_ack("subscribe"),
            })
    }
}

impl DataPlaneSubscription {
    pub fn disconnect_reason(&self) -> Option<DataPlaneSubscriptionEnd> {
        self.disconnect_reason
            .lock()
            .ok()
            .and_then(|reason| reason.clone())
    }

    /// Close producer admission while keeping already-accepted events readable.
    ///
    /// Asks the transport actor to detach this subscription and waits (bounded by
    /// [`SUBSCRIPTION_CLOSE_TIMEOUT`]) for the actor to confirm. After a `true` return no further
    /// event can be published into this receiver, so a following `try_recv` drain is finite and
    /// complete even while the transport keeps producing data. A `false` return means the actor
    /// did not confirm in time (for example a driver blocked in a read); already-queued events are
    /// still readable and [`Drop`] retries the detach.
    pub fn close_admission(&self) -> bool {
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        let deadline = Instant::now() + SUBSCRIPTION_CLOSE_TIMEOUT;
        let mut command = RuntimeCommand::CloseSubscription {
            id: self.id,
            ack: ack_tx,
        };
        loop {
            match self.command_tx.try_send(command) {
                Ok(()) => break,
                // The actor (and therefore the producer) is gone: admission is already closed.
                Err(mpsc::TrySendError::Disconnected(_)) => return true,
                Err(mpsc::TrySendError::Full(returned)) => {
                    if Instant::now() >= deadline {
                        return false;
                    }
                    std::thread::sleep(Duration::from_millis(1));
                    command = returned;
                }
            }
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        remaining > Duration::ZERO && ack_rx.recv_timeout(remaining).is_ok()
    }
}

struct RuntimeSubscriber {
    id: u64,
    consumer: String,
    capacity_messages: usize,
    filter: SubscriptionFilter,
    pending_gap_events: u64,
    pending_gap_bytes: u64,
    /// Forced discontinuity marker (zero dropped counts, e.g. an exclusive-lease boundary) that
    /// could not be queued because the bounded channel was full. It is retried ahead of later
    /// data while capacity is available; if pressure persists, dropped counts are aggregated in
    /// the pending Gap and the subscription is detached with `BacklogExceeded` rather than
    /// pretending the stream stayed continuous.
    pending_discontinuity: Option<&'static str>,
    sender: mpsc::SyncSender<DataPlaneEvent>,
    disconnect_reason: Arc<Mutex<Option<DataPlaneSubscriptionEnd>>>,
}

impl Deref for DataPlaneSubscription {
    type Target = mpsc::Receiver<DataPlaneEvent>;

    fn deref(&self) -> &Self::Target {
        &self.receiver
    }
}

impl Drop for DataPlaneSubscription {
    fn drop(&mut self) {
        let _ = self
            .command_tx
            .try_send(RuntimeCommand::Unsubscribe { id: self.id });
    }
}

impl DataPlaneHandle {
    /// Confirmed synchronous write for worker/internal callers. Tauri/WebView commands must use the
    /// async counterpart so waiting for the actor/driver never blocks the application main thread.
    pub fn write(&self, data: &[u8]) -> Result<(), TransportError> {
        if self.exclusive_active.load(Ordering::Acquire) {
            return Err(TransportError::busy(
                "write",
                "data plane is exclusively owned",
            ));
        }
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        self.command_tx
            .send(RuntimeCommand::Write {
                data: data.to_vec(),
                ack: CommandAck::Blocking(ack_tx),
            })
            .map_err(|_| runtime_closed("write"))?;
        ack_rx
            .recv()
            .map_err(|_| runtime_closed_before_ack("write"))?
    }

    /// Confirmed write for async Tauri/frontend paths. The ordering lock is held only while the
    /// command is enqueued; the actor acknowledgement is awaited after releasing it, so command
    /// producers remain concurrent while physical writes preserve actor queue order.
    pub async fn write_async(&self, data: Vec<u8>) -> Result<(), TransportError> {
        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();
        {
            let _order = self.async_command_order.lock().await;
            if self.exclusive_active.load(Ordering::Acquire) {
                return Err(TransportError::busy(
                    "write",
                    "data plane is exclusively owned",
                ));
            }
            self.try_send_command(
                RuntimeCommand::Write {
                    data,
                    ack: CommandAck::Async(ack_tx),
                },
                "write",
            )?;
        }
        ack_rx
            .await
            .map_err(|_| runtime_closed_before_ack("write"))?
    }

    fn try_send_command(
        &self,
        command: RuntimeCommand,
        operation: &'static str,
    ) -> Result<(), TransportError> {
        match self.command_tx.try_send(command) {
            Ok(()) => Ok(()),
            Err(mpsc::TrySendError::Full(_)) => Err(TransportError::busy(
                operation,
                "transport command queue is full",
            )),
            Err(mpsc::TrySendError::Disconnected(_)) => Err(runtime_closed(operation)),
        }
    }

    pub fn subscribe(
        &self,
        consumer: impl Into<String>,
    ) -> Result<DataPlaneSubscription, TransportError> {
        self.subscribe_with_filter(
            consumer,
            SUBSCRIPTION_CAPACITY,
            SubscriptionFilter::presentation(),
        )
    }

    /// Subscribe with the presentation filter and wait until the transport actor has installed
    /// the subscriber. User-started consumers (scripts, evidence capture, signal extraction) use
    /// this barrier so bytes published immediately after Start cannot race ahead of registration.
    pub fn subscribe_confirmed(
        &self,
        consumer: impl Into<String>,
    ) -> Result<DataPlaneSubscription, TransportError> {
        let (subscription, confirmation) = self.subscribe_confirmed_deferred(consumer)?;
        confirmation.wait()?;
        Ok(subscription)
    }

    /// Install a subscription without waiting, returning a confirmation the caller can wait on
    /// later (for example on a script worker thread). The subscription may receive events before
    /// the confirmation is awaited, but callers must not report their own started state until the
    /// confirmation resolves.
    pub fn subscribe_confirmed_deferred(
        &self,
        consumer: impl Into<String>,
    ) -> Result<(DataPlaneSubscription, SubscriptionConfirmation), TransportError> {
        let (subscription, confirmation) = self.enqueue_subscription(
            consumer,
            SUBSCRIPTION_CAPACITY,
            SubscriptionFilter::presentation(),
            true,
        )?;
        Ok((
            subscription,
            confirmation.expect("confirmed subscription always returns a confirmation"),
        ))
    }

    /// Subscribe to the automation receive path without waiting. Unlike the presentation path,
    /// backlog pressure becomes explicit `Gap` events instead of detaching the consumer.
    pub fn subscribe_automation(
        &self,
        consumer: impl Into<String>,
    ) -> Result<DataPlaneSubscription, TransportError> {
        self.subscribe_inner(
            consumer,
            SUBSCRIPTION_CAPACITY,
            SubscriptionFilter::automation_rx(),
            false,
        )
    }

    /// Confirmed-deferred variant of [`subscribe_automation`] for worker-owned waits.
    pub fn subscribe_automation_confirmed_deferred(
        &self,
        consumer: impl Into<String>,
    ) -> Result<(DataPlaneSubscription, SubscriptionConfirmation), TransportError> {
        let (subscription, confirmation) = self.enqueue_subscription(
            consumer,
            SUBSCRIPTION_CAPACITY,
            SubscriptionFilter::automation_rx(),
            true,
        )?;
        Ok((
            subscription,
            confirmation.expect("confirmed subscription always returns a confirmation"),
        ))
    }

    pub fn subscribe_with_capacity(
        &self,
        consumer: impl Into<String>,
        capacity_messages: usize,
    ) -> Result<DataPlaneSubscription, TransportError> {
        self.subscribe_with_filter(
            consumer,
            capacity_messages,
            SubscriptionFilter::presentation(),
        )
    }

    pub fn subscribe_with_filter(
        &self,
        consumer: impl Into<String>,
        capacity_messages: usize,
        filter: SubscriptionFilter,
    ) -> Result<DataPlaneSubscription, TransportError> {
        self.subscribe_inner(consumer, capacity_messages, filter, false)
    }

    /// Like `subscribe_with_filter`, but returns only after the transport actor has installed the
    /// subscriber. The actor may currently be finishing an in-flight read, so callers must not
    /// hold a lock that the actor path needs while waiting for this confirmation.
    pub fn subscribe_with_filter_confirmed(
        &self,
        consumer: impl Into<String>,
        capacity_messages: usize,
        filter: SubscriptionFilter,
    ) -> Result<DataPlaneSubscription, TransportError> {
        let (subscription, confirmation) =
            self.enqueue_subscription(consumer, capacity_messages, filter, true)?;
        confirmation
            .expect("confirmed subscription always returns a confirmation")
            .wait()?;
        Ok(subscription)
    }

    /// Enqueue a confirmed subscription and return its confirmation for a caller-owned wait.
    pub fn subscribe_with_filter_confirmed_deferred(
        &self,
        consumer: impl Into<String>,
        capacity_messages: usize,
        filter: SubscriptionFilter,
    ) -> Result<(DataPlaneSubscription, SubscriptionConfirmation), TransportError> {
        let (subscription, confirmation) =
            self.enqueue_subscription(consumer, capacity_messages, filter, true)?;
        Ok((
            subscription,
            confirmation.expect("confirmed subscription always returns a confirmation"),
        ))
    }

    fn subscribe_inner(
        &self,
        consumer: impl Into<String>,
        capacity_messages: usize,
        filter: SubscriptionFilter,
        confirmed: bool,
    ) -> Result<DataPlaneSubscription, TransportError> {
        let (subscription, confirmation) =
            self.enqueue_subscription(consumer, capacity_messages, filter, confirmed)?;
        if let Some(confirmation) = confirmation {
            confirmation.wait()?;
        }
        Ok(subscription)
    }

    fn enqueue_subscription(
        &self,
        consumer: impl Into<String>,
        capacity_messages: usize,
        filter: SubscriptionFilter,
        confirmed: bool,
    ) -> Result<(DataPlaneSubscription, Option<SubscriptionConfirmation>), TransportError> {
        if capacity_messages == 0 {
            return Err(TransportError::new(
                TransportErrorKind::InvalidConfiguration,
                "subscribe",
                "subscription capacity must be greater than zero",
            ));
        }
        let id = next_subscription_id();
        let consumer = consumer.into();
        let disconnect_reason = Arc::new(Mutex::new(None));
        let (event_tx, event_rx) = mpsc::sync_channel(capacity_messages);
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        let confirmation = confirmed.then(|| SubscriptionConfirmation { receiver: ack_rx });
        self.try_send_command(
            RuntimeCommand::Subscribe {
                id,
                consumer,
                capacity_messages,
                filter,
                subscriber: event_tx,
                disconnect_reason: disconnect_reason.clone(),
                ack: confirmed.then_some(ack_tx),
            },
            "subscribe",
        )?;
        let subscription = DataPlaneSubscription {
            id,
            command_tx: self.command_tx.clone(),
            receiver: event_rx,
            disconnect_reason,
        };
        Ok((subscription, confirmation))
    }

    /// Execute a protocol-neutral control-plane operation synchronously on the transport actor.
    pub fn control(
        &self,
        operation: impl Into<String>,
        payload: TransportControlRequest,
    ) -> Result<TransportControlResponse, TransportError> {
        if self.exclusive_active.load(Ordering::Acquire) {
            return Err(TransportError::busy(
                "control",
                "data plane is exclusively owned",
            ));
        }
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        self.command_tx
            .send(RuntimeCommand::Control {
                operation: operation.into(),
                payload,
                ack: ControlAck::Blocking(ack_tx),
            })
            .map_err(|_| runtime_closed("control"))?;
        ack_rx
            .recv()
            .map_err(|_| runtime_closed_before_ack("control"))?
    }

    /// Execute a protocol-neutral control-plane operation asynchronously on the transport actor.
    pub async fn control_async(
        &self,
        operation: impl Into<String>,
        payload: TransportControlRequest,
    ) -> Result<TransportControlResponse, TransportError> {
        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();
        {
            let _order = self.async_command_order.lock().await;
            if self.exclusive_active.load(Ordering::Acquire) {
                return Err(TransportError::busy(
                    "control",
                    "data plane is exclusively owned",
                ));
            }
            self.try_send_command(
                RuntimeCommand::Control {
                    operation: operation.into(),
                    payload,
                    ack: ControlAck::Async(ack_tx),
                },
                "control",
            )?;
        }
        ack_rx
            .await
            .map_err(|_| runtime_closed_before_ack("control"))?
    }

    /// Acquire the physical byte-stream driver for an ownership-sensitive inline protocol.
    ///
    /// The actor remains alive to serialize lifecycle/control commands, but it no longer proxies
    /// protocol I/O while the lease is active. Bytes already read by the actor but not yet delivered
    /// to a shared subscriber are handed to the lease before the physical driver so an inline
    /// protocol cannot lose a C/NAK/ZMODEM handshake at the ownership boundary.
    pub fn acquire_exclusive(
        &self,
        owner_name: impl Into<String>,
    ) -> Result<ExclusiveIo, TransportError> {
        self.exclusive_active
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| {
                TransportError::busy(
                    "acquire_exclusive",
                    "data plane is already exclusively owned",
                )
            })?;

        let owner_id = next_owner_id();
        let (driver_tx, driver_rx) = mpsc::sync_channel(1);
        if self
            .command_tx
            .send(RuntimeCommand::AcquireExclusive {
                owner_id,
                owner_name: owner_name.into(),
                driver_tx,
            })
            .is_err()
        {
            self.exclusive_active.store(false, Ordering::Release);
            return Err(runtime_closed("acquire_exclusive"));
        }

        match driver_rx.recv() {
            Ok(Ok(payload)) => Ok(ExclusiveIo {
                owner_id,
                command_tx: self.command_tx.clone(),
                driver: Some(payload.driver),
                prefetched: payload.prefetched,
                released: false,
                exclusive_active: self.exclusive_active.clone(),
                tx_bytes: self.tx_bytes.clone(),
                rx_bytes: self.rx_bytes.clone(),
            }),
            Ok(Err(error)) => {
                self.exclusive_active.store(false, Ordering::Release);
                Err(error)
            }
            Err(_) => {
                self.exclusive_active.store(false, Ordering::Release);
                Err(runtime_closed_before_ack("acquire_exclusive"))
            }
        }
    }

    pub fn resize_terminal(&self, cols: u32, rows: u32) -> Result<(), TransportError> {
        if !self.terminal_control {
            return Err(TransportError::unsupported(
                "resize_terminal",
                "session has no terminal-control capability",
            ));
        }
        if self.exclusive_active.load(Ordering::Acquire) {
            return Err(TransportError::busy(
                "resize_terminal",
                "data plane is exclusively owned",
            ));
        }
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        self.command_tx
            .send(RuntimeCommand::ResizeTerminal {
                cols,
                rows,
                ack: CommandAck::Blocking(ack_tx),
            })
            .map_err(|_| runtime_closed("resize_terminal"))?;
        ack_rx
            .recv()
            .map_err(|_| runtime_closed_before_ack("resize_terminal"))?
    }

    pub async fn resize_terminal_async(&self, cols: u32, rows: u32) -> Result<(), TransportError> {
        if !self.terminal_control {
            return Err(TransportError::unsupported(
                "resize_terminal",
                "session has no terminal-control capability",
            ));
        }
        let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();
        {
            let _order = self.async_command_order.lock().await;
            if self.exclusive_active.load(Ordering::Acquire) {
                return Err(TransportError::busy(
                    "resize_terminal",
                    "data plane is exclusively owned",
                ));
            }
            self.try_send_command(
                RuntimeCommand::ResizeTerminal {
                    cols,
                    rows,
                    ack: CommandAck::Async(ack_tx),
                },
                "resize_terminal",
            )?;
        }
        ack_rx
            .await
            .map_err(|_| runtime_closed_before_ack("resize_terminal"))?
    }

    pub fn shutdown(&self) -> Result<(), TransportError> {
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        if self
            .command_tx
            .send(RuntimeCommand::Shutdown { ack: ack_tx })
            .is_err()
        {
            return Ok(());
        }
        ack_rx.recv().unwrap_or(Ok(()))
    }

    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::Acquire)
    }

    pub fn is_exclusive(&self) -> bool {
        self.exclusive_active.load(Ordering::Acquire)
    }

    pub fn tx_bytes(&self) -> u64 {
        self.tx_bytes.load(Ordering::Relaxed)
    }

    pub fn rx_bytes(&self) -> u64 {
        self.rx_bytes.load(Ordering::Relaxed)
    }

    pub fn supports_terminal_control(&self) -> bool {
        self.terminal_control
    }
}

fn runtime_closed(operation: &'static str) -> TransportError {
    TransportError::new(
        TransportErrorKind::RemoteClosed,
        operation,
        "transport runtime is closed",
    )
}

fn runtime_closed_before_ack(operation: &'static str) -> TransportError {
    TransportError::new(
        TransportErrorKind::RemoteClosed,
        operation,
        "transport runtime closed before acknowledging command",
    )
}

fn transport_error_to_io(error: TransportError) -> std::io::Error {
    let kind = match error.kind {
        TransportErrorKind::Timeout => std::io::ErrorKind::TimedOut,
        TransportErrorKind::PermissionDenied => std::io::ErrorKind::PermissionDenied,
        TransportErrorKind::DeviceNotFound => std::io::ErrorKind::NotFound,
        TransportErrorKind::RemoteClosed => std::io::ErrorKind::UnexpectedEof,
        TransportErrorKind::ConnectionReset => std::io::ErrorKind::ConnectionReset,
        TransportErrorKind::Busy => std::io::ErrorKind::WouldBlock,
        _ => std::io::ErrorKind::Other,
    };
    std::io::Error::new(kind, error.to_string())
}

type ShutdownFailure = (Box<dyn BlockingByteStream>, TransportError);

pub struct DataPlaneRuntime {
    pub handle: DataPlaneHandle,
    thread: Option<JoinHandle<Option<ShutdownFailure>>>,
}

impl DataPlaneRuntime {
    pub fn spawn(driver: Box<dyn BlockingByteStream>) -> Self {
        let terminal_control = driver.supports_terminal_control();
        let (command_tx, command_rx) = mpsc::sync_channel(COMMAND_CAPACITY);
        let tx_bytes = Arc::new(AtomicU64::new(0));
        let rx_bytes = Arc::new(AtomicU64::new(0));
        let connected = Arc::new(AtomicBool::new(true));
        let exclusive_active = Arc::new(AtomicBool::new(false));
        let handle = DataPlaneHandle {
            command_tx,
            tx_bytes: tx_bytes.clone(),
            rx_bytes: rx_bytes.clone(),
            connected: connected.clone(),
            exclusive_active: exclusive_active.clone(),
            async_command_order: Arc::new(tokio::sync::Mutex::new(())),
            terminal_control,
        };
        let thread = std::thread::spawn(move || {
            run_blocking_runtime(
                driver,
                command_rx,
                tx_bytes,
                rx_bytes,
                connected,
                exclusive_active,
            )
        });
        Self {
            handle,
            thread: Some(thread),
        }
    }

    pub fn join(mut self) {
        let _ = self.handle.shutdown();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }

    pub fn take_thread(&mut self) -> Option<JoinHandle<Option<ShutdownFailure>>> {
        self.thread.take()
    }
}

impl Drop for DataPlaneRuntime {
    fn drop(&mut self) {
        let _ = self.handle.shutdown();
    }
}

struct ExclusiveLeasePayload {
    driver: Box<dyn BlockingByteStream>,
    prefetched: VecDeque<u8>,
}

pub struct ExclusiveIo {
    owner_id: u64,
    command_tx: mpsc::SyncSender<RuntimeCommand>,
    driver: Option<Box<dyn BlockingByteStream>>,
    prefetched: VecDeque<u8>,
    released: bool,
    exclusive_active: Arc<AtomicBool>,
    tx_bytes: Arc<AtomicU64>,
    rx_bytes: Arc<AtomicU64>,
}

impl ExclusiveIo {
    pub fn release(mut self) -> Result<(), TransportError> {
        self.release_inner()
    }

    fn driver_mut(&mut self) -> std::io::Result<&mut Box<dyn BlockingByteStream>> {
        self.driver.as_mut().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "exclusive transport driver already released",
            )
        })
    }

    fn release_inner(&mut self) -> Result<(), TransportError> {
        if self.released {
            return Ok(());
        }
        self.released = true;

        let Some(driver) = self.driver.take() else {
            self.exclusive_active.store(false, Ordering::Release);
            return Ok(());
        };
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        let command = RuntimeCommand::ReturnExclusive {
            owner_id: self.owner_id,
            driver,
            prefetched: std::mem::take(&mut self.prefetched),
            ack: ack_tx,
        };

        if let Err(error) = self.command_tx.send(command) {
            if let RuntimeCommand::ReturnExclusive { mut driver, .. } = error.0 {
                let _ = driver.shutdown();
            }
            self.exclusive_active.store(false, Ordering::Release);
            return Err(runtime_closed("return_exclusive"));
        }

        let result = ack_rx
            .recv()
            .map_err(|_| runtime_closed_before_ack("return_exclusive"))?;
        self.exclusive_active.store(false, Ordering::Release);
        result
    }
}

impl Read for ExclusiveIo {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }

        if !self.prefetched.is_empty() {
            let count = buf.len().min(self.prefetched.len());
            for slot in &mut buf[..count] {
                *slot = self
                    .prefetched
                    .pop_front()
                    .expect("prefetched length checked above");
            }
            // These bytes were already physically read and counted by the actor before handoff.
            return Ok(count);
        }

        let result = self
            .driver_mut()?
            .read(buf)
            .map_err(transport_error_to_io)?;
        match result {
            ReadStatus::Data(n) if n > 0 => {
                let n = n.min(buf.len());
                self.rx_bytes.fetch_add(n as u64, Ordering::Relaxed);
                Ok(n)
            }
            ReadStatus::Data(_) | ReadStatus::Idle => Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "exclusive data-plane read timed out",
            )),
            ReadStatus::Gap { .. } => Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "exclusive data-plane read encountered a transport gap",
            )),
            ReadStatus::Eof => Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "transport closed while exclusive lease was active",
            )),
        }
    }
}

impl Write for ExclusiveIo {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.driver_mut()?
            .write_all(buf)
            .map_err(transport_error_to_io)?;
        self.tx_bytes.fetch_add(buf.len() as u64, Ordering::Relaxed);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.driver_mut()?.flush().map_err(transport_error_to_io)
    }
}

impl Drop for ExclusiveIo {
    fn drop(&mut self) {
        let _ = self.release_inner();
    }
}

enum CommandAck {
    Blocking(mpsc::SyncSender<Result<(), TransportError>>),
    Async(tokio::sync::oneshot::Sender<Result<(), TransportError>>),
}

impl CommandAck {
    fn send(self, result: Result<(), TransportError>) {
        match self {
            Self::Blocking(sender) => {
                let _ = sender.send(result);
            }
            Self::Async(sender) => {
                let _ = sender.send(result);
            }
        }
    }
}

enum ControlAck {
    Blocking(mpsc::SyncSender<Result<TransportControlResponse, TransportError>>),
    Async(tokio::sync::oneshot::Sender<Result<TransportControlResponse, TransportError>>),
}

impl ControlAck {
    fn send(self, result: Result<TransportControlResponse, TransportError>) {
        match self {
            Self::Blocking(sender) => {
                let _ = sender.send(result);
            }
            Self::Async(sender) => {
                let _ = sender.send(result);
            }
        }
    }
}

enum RuntimeCommand {
    Write {
        data: Vec<u8>,
        ack: CommandAck,
    },
    Subscribe {
        id: u64,
        consumer: String,
        capacity_messages: usize,
        filter: SubscriptionFilter,
        subscriber: mpsc::SyncSender<DataPlaneEvent>,
        disconnect_reason: Arc<Mutex<Option<DataPlaneSubscriptionEnd>>>,
        /// Present when the caller must not return until the actor has installed the subscriber.
        ack: Option<mpsc::SyncSender<()>>,
    },
    Unsubscribe {
        id: u64,
    },
    /// Detach a subscription and confirm only after the actor can no longer publish into it.
    CloseSubscription {
        id: u64,
        ack: mpsc::SyncSender<()>,
    },
    AcquireExclusive {
        owner_id: u64,
        owner_name: String,
        driver_tx: mpsc::SyncSender<Result<ExclusiveLeasePayload, TransportError>>,
    },
    ReturnExclusive {
        owner_id: u64,
        driver: Box<dyn BlockingByteStream>,
        prefetched: VecDeque<u8>,
        ack: mpsc::SyncSender<Result<(), TransportError>>,
    },
    ResizeTerminal {
        cols: u32,
        rows: u32,
        ack: CommandAck,
    },
    Control {
        operation: String,
        payload: TransportControlRequest,
        ack: ControlAck,
    },
    Shutdown {
        ack: mpsc::SyncSender<Result<(), TransportError>>,
    },
}

struct ExclusiveState {
    owner_id: u64,
    owner_name: String,
}

struct RuntimeLoopState {
    subscribers: Vec<RuntimeSubscriber>,
    startup_buffer: VecDeque<Vec<u8>>,
    startup_buffer_bytes: usize,
    startup_dropped_events: u64,
    startup_dropped_bytes: u64,
    startup_gap_events: u64,
    startup_gap_bytes: u64,
    /// Bytes physically read while an exclusive acquisition was already requested but before the
    /// actor could process the AcquireExclusive command. They must follow the driver ownership.
    handoff_buffer: VecDeque<u8>,
    exclusive: Option<ExclusiveState>,
    shutdown_pending: bool,
    tx_bytes: Arc<AtomicU64>,
    rx_bytes: Arc<AtomicU64>,
    exclusive_active: Arc<AtomicBool>,
}

enum CommandOutcome {
    Continue,
    Shutdown(Result<(), TransportError>),
    Close(TransportCloseInfo),
}

/// Fail-safe guard for externally visible runtime state. Normal runtime exit still clears these
/// flags explicitly; this Drop path additionally covers unwinding from a buggy driver.
struct RuntimeStateGuard {
    connected: Arc<AtomicBool>,
    exclusive_active: Arc<AtomicBool>,
}

impl Drop for RuntimeStateGuard {
    fn drop(&mut self) {
        self.exclusive_active.store(false, Ordering::Release);
        self.connected.store(false, Ordering::Release);
    }
}

fn apply_command_outcome(
    outcome: CommandOutcome,
    subscribers: &mut Vec<RuntimeSubscriber>,
    closing: &mut bool,
    driver_shutdown: &mut Option<Result<(), TransportError>>,
) {
    match outcome {
        CommandOutcome::Continue => {}
        CommandOutcome::Shutdown(result) => {
            *closing = true;
            *driver_shutdown = Some(result);
        }
        CommandOutcome::Close(info) => {
            broadcast_close(subscribers, info);
            *closing = true;
        }
    }
}

fn set_subscription_end(
    slot: &Arc<Mutex<Option<DataPlaneSubscriptionEnd>>>,
    reason: DataPlaneSubscriptionEnd,
) {
    if let Ok(mut current) = slot.lock() {
        if current.is_none() {
            *current = Some(reason);
        }
    }
}

fn deliver_to_subscriber(
    subscriber: &mut RuntimeSubscriber,
    event: DataPlaneEvent,
    payload_bytes: u64,
    timestamp: EventTimestamp,
) -> bool {
    // A transport Gap already aggregates many dropped events. If it cannot be queued, its full
    // counts must be carried into the pending gap instead of being counted as one ordinary event.
    // A zero-count Gap is a forced discontinuity marker (for example an exclusive-lease
    // boundary): it has nothing to aggregate and is retried before later data while capacity is
    // available. Under sustained pressure its loss is covered by the pending overflow gap and,
    // at close, by BacklogExceeded detach accounting instead of silent continuity.
    let forced_discontinuity = match &event {
        DataPlaneEvent::Gap {
            dropped_events: 0,
            dropped_bytes: 0,
            reason,
            ..
        } => Some(*reason),
        _ => None,
    };
    let (incoming_gap_events, incoming_gap_bytes) = match &event {
        DataPlaneEvent::Gap {
            dropped_events,
            dropped_bytes,
            ..
        } => (*dropped_events, *dropped_bytes),
        DataPlaneEvent::Data { .. } | DataPlaneEvent::Tx { .. } | DataPlaneEvent::Closed(_) => {
            (1, payload_bytes)
        }
    };

    // Discontinuities deferred while the bounded channel was full must be visible before this
    // event. If they still cannot be queued, account this event as dropped and keep them pending
    // so no later bytes can slip past an unseen Gap.
    if subscriber.pending_gap_events > 0 {
        let gap = DataPlaneEvent::Gap {
            dropped_events: subscriber.pending_gap_events,
            dropped_bytes: subscriber.pending_gap_bytes,
            reason: "subscriber_backlog_overflow",
            timestamp,
        };
        match subscriber.sender.try_send(gap) {
            Ok(()) => {
                subscriber.pending_gap_events = 0;
                subscriber.pending_gap_bytes = 0;
            }
            Err(mpsc::TrySendError::Full(_)) => {
                subscriber.pending_gap_events = subscriber
                    .pending_gap_events
                    .saturating_add(incoming_gap_events);
                subscriber.pending_gap_bytes = subscriber
                    .pending_gap_bytes
                    .saturating_add(incoming_gap_bytes);
                if forced_discontinuity.is_some() {
                    subscriber.pending_discontinuity = forced_discontinuity;
                }
                return true;
            }
            Err(mpsc::TrySendError::Disconnected(_)) => return false,
        }
    }
    if let Some(reason) = subscriber.pending_discontinuity {
        let marker = DataPlaneEvent::Gap {
            dropped_events: 0,
            dropped_bytes: 0,
            reason,
            timestamp,
        };
        match subscriber.sender.try_send(marker) {
            Ok(()) => subscriber.pending_discontinuity = None,
            Err(mpsc::TrySendError::Full(_)) => {
                // This event cannot be queued ahead of the pending marker either. Keep both the
                // marker and the event's drop count pending instead of losing the discontinuity.
                subscriber.pending_gap_events = subscriber
                    .pending_gap_events
                    .saturating_add(incoming_gap_events);
                subscriber.pending_gap_bytes = subscriber
                    .pending_gap_bytes
                    .saturating_add(incoming_gap_bytes);
                if forced_discontinuity.is_some() {
                    subscriber.pending_discontinuity = forced_discontinuity;
                }
                return true;
            }
            Err(mpsc::TrySendError::Disconnected(_)) => return false,
        }
    }

    match subscriber.sender.try_send(event) {
        Ok(()) => true,
        Err(mpsc::TrySendError::Full(_)) => match subscriber.filter.overflow {
            OverflowPolicy::Detach => {
                set_subscription_end(
                    &subscriber.disconnect_reason,
                    DataPlaneSubscriptionEnd::BacklogExceeded {
                        capacity_messages: subscriber.capacity_messages,
                        unreported_gap_events: subscriber.pending_gap_events,
                        unreported_gap_bytes: subscriber.pending_gap_bytes,
                    },
                );
                log::warn!(
                    "DataPlane subscriber {} ({}) exceeded bounded backlog (capacity_messages={}); detaching consumer",
                    subscriber.id,
                    subscriber.consumer,
                    subscriber.capacity_messages
                );
                false
            }
            OverflowPolicy::EmitGap => {
                if let Some(reason) = forced_discontinuity {
                    subscriber.pending_discontinuity = Some(reason);
                } else {
                    subscriber.pending_gap_events = subscriber
                        .pending_gap_events
                        .saturating_add(incoming_gap_events);
                    subscriber.pending_gap_bytes = subscriber
                        .pending_gap_bytes
                        .saturating_add(incoming_gap_bytes);
                }
                true
            }
        },
        Err(mpsc::TrySendError::Disconnected(_)) => false,
    }
}

enum GapFlushOutcome {
    Flushed,
    Full,
    Disconnected,
}

/// Try to hand an already-accounted dropped-data gap to a subscriber without blocking the actor.
/// A queued but unreported gap stays pending when the bounded channel is full; callers that are
/// ending the subscription must carry those counts into `BacklogExceeded`.
fn try_flush_pending_gap(
    subscriber: &mut RuntimeSubscriber,
    timestamp: EventTimestamp,
) -> GapFlushOutcome {
    if subscriber.pending_gap_events > 0 {
        let event = DataPlaneEvent::Gap {
            dropped_events: subscriber.pending_gap_events,
            dropped_bytes: subscriber.pending_gap_bytes,
            reason: "subscriber_backlog_overflow",
            timestamp,
        };
        match subscriber.sender.try_send(event) {
            Ok(()) => {
                subscriber.pending_gap_events = 0;
                subscriber.pending_gap_bytes = 0;
            }
            Err(mpsc::TrySendError::Full(_)) => return GapFlushOutcome::Full,
            Err(mpsc::TrySendError::Disconnected(_)) => return GapFlushOutcome::Disconnected,
        }
    }
    if let Some(reason) = subscriber.pending_discontinuity.take() {
        let event = DataPlaneEvent::Gap {
            dropped_events: 0,
            dropped_bytes: 0,
            reason,
            timestamp,
        };
        match subscriber.sender.try_send(event) {
            Ok(()) => {}
            Err(mpsc::TrySendError::Full(_)) => {
                subscriber.pending_discontinuity = Some(reason);
                return GapFlushOutcome::Full;
            }
            Err(mpsc::TrySendError::Disconnected(_)) => return GapFlushOutcome::Disconnected,
        }
    }
    GapFlushOutcome::Flushed
}

fn detach_subscriber_with_backlog_reason(subscriber: &RuntimeSubscriber, phase: &str) {
    set_subscription_end(
        &subscriber.disconnect_reason,
        DataPlaneSubscriptionEnd::BacklogExceeded {
            capacity_messages: subscriber.capacity_messages,
            unreported_gap_events: subscriber.pending_gap_events,
            unreported_gap_bytes: subscriber.pending_gap_bytes,
        },
    );
    log::warn!(
        "DataPlane subscriber {} ({}) backlog was full {} (capacity_messages={}, unreported_gap_events={}, unreported_gap_bytes={}); detaching consumer",
        subscriber.id,
        subscriber.consumer,
        phase,
        subscriber.capacity_messages,
        subscriber.pending_gap_events,
        subscriber.pending_gap_bytes
    );
}

fn publish_shared_data(state: &mut RuntimeLoopState, data: Vec<u8>) {
    if data.is_empty() {
        return;
    }
    let timestamp = EventTimestamp::now_host();
    if !state.subscribers.iter().any(|s| s.filter.rx) {
        state.startup_buffer_bytes += data.len();
        state.startup_buffer.push_back(data);
        while state.startup_buffer_bytes > STARTUP_BUFFER_LIMIT {
            if let Some(dropped) = state.startup_buffer.pop_front() {
                state.startup_buffer_bytes =
                    state.startup_buffer_bytes.saturating_sub(dropped.len());
                state.startup_dropped_events = state.startup_dropped_events.saturating_add(1);
                state.startup_dropped_bytes = state
                    .startup_dropped_bytes
                    .saturating_add(dropped.len() as u64);
            } else {
                break;
            }
        }
    } else {
        let payload: Arc<[u8]> = Arc::from(data);
        let payload_len = payload.len() as u64;
        state.subscribers.retain_mut(|subscriber| {
            if !subscriber.filter.rx {
                return true;
            }
            deliver_to_subscriber(
                subscriber,
                DataPlaneEvent::Data {
                    payload: Arc::clone(&payload),
                    timestamp,
                },
                payload_len,
                timestamp,
            )
        });
    }
}

fn publish_gap_data(
    state: &mut RuntimeLoopState,
    dropped_events: u64,
    dropped_bytes: u64,
    reason: &'static str,
    timestamp: EventTimestamp,
) {
    if dropped_events == 0 && dropped_bytes == 0 {
        return;
    }
    if !state
        .subscribers
        .iter()
        .any(|subscriber| subscriber.filter.rx)
    {
        state.startup_gap_events = state.startup_gap_events.saturating_add(dropped_events);
        state.startup_gap_bytes = state.startup_gap_bytes.saturating_add(dropped_bytes);
        return;
    }
    state.subscribers.retain_mut(|subscriber| {
        if !subscriber.filter.rx {
            return true;
        }
        deliver_to_subscriber(
            subscriber,
            DataPlaneEvent::Gap {
                dropped_events,
                dropped_bytes,
                reason,
                timestamp,
            },
            dropped_bytes,
            timestamp,
        )
    });
}

/// Publish a forced discontinuity marker to continuity-preserving RX subscribers.
///
/// Unlike [`publish_gap_data`], zero counts are meaningful here: the reason alone tells the
/// consumer that the stream is discontinuous even though the shared actor can neither observe nor
/// attribute the bytes moved by another owner (for example an exclusive transfer lease). Only
/// `EmitGap` subscribers opt into continuity accounting; detach-policy presentation subscribers
/// ignore `Gap` and keep their existing byte-stream contract. Boundaries are published
/// conservatively even if a lease ends up moving no bytes: resetting framing at an ownership
/// transition is safer than treating an unattributable gap as contiguous data.
fn publish_discontinuity(state: &mut RuntimeLoopState, reason: &'static str) {
    if !state.subscribers.iter().any(|subscriber| {
        subscriber.filter.rx && subscriber.filter.overflow == OverflowPolicy::EmitGap
    }) {
        return;
    }
    let timestamp = EventTimestamp::now_host();
    state.subscribers.retain_mut(|subscriber| {
        if !subscriber.filter.rx || subscriber.filter.overflow != OverflowPolicy::EmitGap {
            return true;
        }
        deliver_to_subscriber(
            subscriber,
            DataPlaneEvent::Gap {
                dropped_events: 0,
                dropped_bytes: 0,
                reason,
                timestamp,
            },
            0,
            timestamp,
        )
    });
}

fn publish_tx_data(state: &mut RuntimeLoopState, data: &[u8]) {
    if data.is_empty() || !state.subscribers.iter().any(|s| s.filter.tx) {
        return;
    }
    let timestamp = EventTimestamp::now_host();
    let payload: Arc<[u8]> = Arc::from(data);
    let payload_len = payload.len() as u64;
    state.subscribers.retain_mut(|subscriber| {
        if !subscriber.filter.tx {
            return true;
        }
        deliver_to_subscriber(
            subscriber,
            DataPlaneEvent::Tx {
                payload: Arc::clone(&payload),
                timestamp,
            },
            payload_len,
            timestamp,
        )
    });
}

fn publish_handoff_buffer(state: &mut RuntimeLoopState) {
    if state.handoff_buffer.is_empty() {
        return;
    }
    let data: Vec<u8> = state.handoff_buffer.drain(..).collect();
    publish_shared_data(state, data);
}

fn take_unconsumed_bytes(state: &mut RuntimeLoopState) -> VecDeque<u8> {
    let mut prefetched = VecDeque::new();
    while let Some(chunk) = state.startup_buffer.pop_front() {
        prefetched.extend(chunk);
    }
    state.startup_buffer_bytes = 0;
    prefetched.append(&mut state.handoff_buffer);
    prefetched
}

fn restore_unconsumed_bytes(state: &mut RuntimeLoopState, mut prefetched: VecDeque<u8>) {
    prefetched.append(&mut state.handoff_buffer);
    state.handoff_buffer = prefetched;
}

fn run_blocking_runtime(
    driver: Box<dyn BlockingByteStream>,
    commands: mpsc::Receiver<RuntimeCommand>,
    tx_bytes: Arc<AtomicU64>,
    rx_bytes: Arc<AtomicU64>,
    connected: Arc<AtomicBool>,
    exclusive_active: Arc<AtomicBool>,
) -> Option<ShutdownFailure> {
    let mut driver = Some(driver);
    let mut state = RuntimeLoopState {
        subscribers: Vec::new(),
        startup_buffer: VecDeque::new(),
        startup_buffer_bytes: 0,
        startup_dropped_events: 0,
        startup_dropped_bytes: 0,
        startup_gap_events: 0,
        startup_gap_bytes: 0,
        handoff_buffer: VecDeque::new(),
        exclusive: None,
        shutdown_pending: false,
        tx_bytes,
        rx_bytes,
        exclusive_active: exclusive_active.clone(),
    };
    // Declare after state so panic unwinding clears externally visible state before subscriber
    // senders are dropped and the Session receive pump observes channel closure.
    let _state_guard = RuntimeStateGuard {
        connected: connected.clone(),
        exclusive_active: exclusive_active.clone(),
    };
    let mut read_buf = [0u8; READ_BUFFER_SIZE];
    let mut closing = false;
    let mut driver_shutdown = None;

    while !closing {
        // A physical driver lease means the actor owns no byte stream at all. It stays alive only
        // for lifecycle/subscription commands until the lease returns the same driver object.
        if state.exclusive.is_some() {
            match commands.recv() {
                Ok(command) => {
                    let outcome = handle_command(command, &mut driver, &mut state);
                    apply_command_outcome(
                        outcome,
                        &mut state.subscribers,
                        &mut closing,
                        &mut driver_shutdown,
                    );
                }
                Err(_) => closing = true,
            }
            continue;
        }

        // DataPlaneHandle marks the transition before enqueueing AcquireExclusive. Once observed,
        // the actor must stop starting new driver reads and wait for queued commands so the lease
        // boundary is deterministic even when a read was already in flight.
        if state.exclusive_active.load(Ordering::Acquire) {
            match commands.recv() {
                Ok(command) => {
                    let outcome = handle_command(command, &mut driver, &mut state);
                    apply_command_outcome(
                        outcome,
                        &mut state.subscribers,
                        &mut closing,
                        &mut driver_shutdown,
                    );
                }
                Err(_) => closing = true,
            }
            continue;
        }

        publish_handoff_buffer(&mut state);

        loop {
            match commands.try_recv() {
                Ok(command) => {
                    let outcome = handle_command(command, &mut driver, &mut state);
                    apply_command_outcome(
                        outcome,
                        &mut state.subscribers,
                        &mut closing,
                        &mut driver_shutdown,
                    );
                    if closing || state.exclusive.is_some() {
                        break;
                    }
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    closing = true;
                    break;
                }
            }
        }
        if closing {
            break;
        }
        if state.exclusive.is_some() || state.exclusive_active.load(Ordering::Acquire) {
            continue;
        }

        let Some(active_driver) = driver.as_mut() else {
            broadcast_close(
                &mut state.subscribers,
                TransportCloseInfo::from_driver(
                    TransportErrorKind::Io,
                    "transport actor lost its driver without an active exclusive lease",
                    StreamCloseMetadata::default(),
                ),
            );
            break;
        };

        match active_driver.read(&mut read_buf) {
            Ok(ReadStatus::Data(n)) if n > 0 => {
                let n = n.min(read_buf.len());
                state.rx_bytes.fetch_add(n as u64, Ordering::Relaxed);
                let data = read_buf[..n].to_vec();
                if state.exclusive_active.load(Ordering::Acquire) {
                    state.handoff_buffer.extend(data);
                } else {
                    publish_shared_data(&mut state, data);
                }
            }
            Ok(ReadStatus::Data(_)) | Ok(ReadStatus::Idle) => {}
            Ok(ReadStatus::Gap {
                dropped_events,
                dropped_bytes,
                reason,
            }) => {
                publish_gap_data(
                    &mut state,
                    dropped_events,
                    dropped_bytes,
                    reason,
                    EventTimestamp::now_host(),
                );
            }
            Ok(ReadStatus::Eof) => {
                broadcast_close(
                    &mut state.subscribers,
                    TransportCloseInfo::from_driver(
                        TransportErrorKind::RemoteClosed,
                        "remote endpoint closed the stream",
                        active_driver.close_metadata(),
                    ),
                );
                break;
            }
            Err(error) => {
                broadcast_close(
                    &mut state.subscribers,
                    TransportCloseInfo::from_driver(
                        error.kind,
                        error.to_string(),
                        active_driver.close_metadata(),
                    ),
                );
                break;
            }
        }
    }

    let close_timestamp = EventTimestamp::now_host();
    for subscriber in &mut state.subscribers {
        match try_flush_pending_gap(subscriber, close_timestamp) {
            GapFlushOutcome::Flushed => set_subscription_end(
                &subscriber.disconnect_reason,
                DataPlaneSubscriptionEnd::RuntimeStopped,
            ),
            GapFlushOutcome::Full => {
                detach_subscriber_with_backlog_reason(subscriber, "while stopping the runtime");
            }
            GapFlushOutcome::Disconnected => {}
        }
    }
    exclusive_active.store(false, Ordering::Release);
    connected.store(false, Ordering::Release);
    let mut driver = driver?;
    // A failed driver remains owned by the joiner for a later cleanup attempt.
    driver_shutdown
        .unwrap_or_else(|| driver.shutdown())
        .err()
        .map(|error| (driver, error))
}

fn handle_command(
    command: RuntimeCommand,
    driver: &mut Option<Box<dyn BlockingByteStream>>,
    state: &mut RuntimeLoopState,
) -> CommandOutcome {
    match command {
        RuntimeCommand::Write { data, ack } => {
            if let Some(active) = state.exclusive.as_ref() {
                ack.send(Err(TransportError::busy(
                    "write",
                    format!("data plane is exclusively owned by {}", active.owner_name),
                )));
                return CommandOutcome::Continue;
            }

            let Some(active_driver) = driver.as_mut() else {
                ack.send(Err(TransportError::new(
                    TransportErrorKind::Io,
                    "write",
                    "transport actor has no active driver",
                )));
                return CommandOutcome::Continue;
            };
            let result = active_driver
                .write_all(&data)
                .and_then(|_| active_driver.flush());
            if result.is_ok() {
                state
                    .tx_bytes
                    .fetch_add(data.len() as u64, Ordering::Relaxed);
                publish_tx_data(state, &data);
            }
            let close_info = result.as_ref().err().map(|error| {
                TransportCloseInfo::from_driver(
                    error.kind,
                    error.to_string(),
                    active_driver.close_metadata(),
                )
            });
            ack.send(result);
            close_info.map_or(CommandOutcome::Continue, CommandOutcome::Close)
        }
        RuntimeCommand::Subscribe {
            id,
            consumer,
            capacity_messages,
            filter,
            subscriber,
            disconnect_reason,
            ack,
        } => {
            let timestamp = EventTimestamp::now_host();
            let mut runtime_subscriber = RuntimeSubscriber {
                id,
                consumer,
                capacity_messages,
                filter,
                pending_gap_events: 0,
                pending_gap_bytes: 0,
                pending_discontinuity: None,
                sender: subscriber,
                disconnect_reason,
            };
            let mut alive = true;
            if filter.rx {
                let dropped_events = std::mem::take(&mut state.startup_dropped_events);
                let dropped_bytes = std::mem::take(&mut state.startup_dropped_bytes);
                if filter.overflow == OverflowPolicy::EmitGap && dropped_events > 0 {
                    alive = deliver_to_subscriber(
                        &mut runtime_subscriber,
                        DataPlaneEvent::Gap {
                            dropped_events,
                            dropped_bytes,
                            reason: "startup_buffer_evicted",
                            timestamp,
                        },
                        dropped_bytes,
                        timestamp,
                    );
                }
                if alive && filter.overflow == OverflowPolicy::EmitGap {
                    let gap_events = std::mem::take(&mut state.startup_gap_events);
                    let gap_bytes = std::mem::take(&mut state.startup_gap_bytes);
                    if gap_events > 0 || gap_bytes > 0 {
                        alive = deliver_to_subscriber(
                            &mut runtime_subscriber,
                            DataPlaneEvent::Gap {
                                dropped_events: gap_events,
                                dropped_bytes: gap_bytes,
                                reason: "startup_input_gap",
                                timestamp,
                            },
                            gap_bytes,
                            timestamp,
                        );
                    }
                }
                if alive && !state.startup_buffer.is_empty() {
                    let mut data = Vec::with_capacity(state.startup_buffer_bytes);
                    while let Some(chunk) = state.startup_buffer.pop_front() {
                        data.extend_from_slice(&chunk);
                    }
                    state.startup_buffer_bytes = 0;
                    let payload: Arc<[u8]> = Arc::from(data);
                    let payload_len = payload.len() as u64;
                    alive = deliver_to_subscriber(
                        &mut runtime_subscriber,
                        DataPlaneEvent::Data { payload, timestamp },
                        payload_len,
                        timestamp,
                    );
                }
            }
            if alive {
                state.subscribers.push(runtime_subscriber);
            }
            if let Some(ack) = ack {
                if ack.send(()).is_err() {
                    state.subscribers.retain(|subscriber| subscriber.id != id);
                }
            }
            CommandOutcome::Continue
        }
        RuntimeCommand::Unsubscribe { id } => {
            state.subscribers.retain(|subscriber| subscriber.id != id);
            CommandOutcome::Continue
        }
        RuntimeCommand::CloseSubscription { id, ack } => {
            state.subscribers.retain(|subscriber| subscriber.id != id);
            // Confirm only after the subscriber is gone: every event published for it is already in
            // the receiver, and no later event can be sent, so the caller's drain is bounded.
            let _ = ack.send(());
            CommandOutcome::Continue
        }
        RuntimeCommand::AcquireExclusive {
            owner_id,
            owner_name,
            driver_tx,
        } => {
            if let Some(active) = state.exclusive.as_ref() {
                let _ = driver_tx.send(Err(TransportError::busy(
                    "acquire_exclusive",
                    format!("data plane is already owned by {}", active.owner_name),
                )));
                return CommandOutcome::Continue;
            }

            let Some(mut leased_driver) = driver.take() else {
                let _ = driver_tx.send(Err(TransportError::new(
                    TransportErrorKind::Io,
                    "acquire_exclusive",
                    "transport actor has no driver to lease",
                )));
                state.exclusive_active.store(false, Ordering::Release);
                return CommandOutcome::Continue;
            };
            if let Err(error) = leased_driver.prepare_exclusive() {
                *driver = Some(leased_driver);
                state.exclusive_active.store(false, Ordering::Release);
                let _ = driver_tx.send(Err(error));
                return CommandOutcome::Continue;
            }

            let prefetched = take_unconsumed_bytes(state);
            state.exclusive = Some(ExclusiveState {
                owner_id,
                owner_name,
            });
            let payload = ExclusiveLeasePayload {
                driver: leased_driver,
                prefetched,
            };
            if let Err(error) = driver_tx.send(Ok(payload)) {
                if let Ok(returned) = error.0 {
                    *driver = Some(returned.driver);
                    restore_unconsumed_bytes(state, returned.prefetched);
                }
                state.exclusive = None;
                state.exclusive_active.store(false, Ordering::Release);
            } else {
                // The shared actor stops reading/writing while the lease owns the driver, so any
                // bytes the lease moves are invisible to evidence/signal/automation subscribers.
                // Mark the ownership boundary so those consumers reset framing instead of
                // treating pre-lease and post-lease bytes as one contiguous stream.
                publish_discontinuity(state, EXCLUSIVE_LEASE_GAP_REASON);
            }
            CommandOutcome::Continue
        }
        RuntimeCommand::ReturnExclusive {
            owner_id,
            driver: mut returned_driver,
            prefetched,
            ack,
        } => {
            let owner_matches = state
                .exclusive
                .as_ref()
                .is_some_and(|lease| lease.owner_id == owner_id);
            if !owner_matches {
                let _ = returned_driver.shutdown();
                let _ = ack.send(Err(TransportError::busy(
                    "return_exclusive",
                    "exclusive driver owner mismatch",
                )));
                return CommandOutcome::Continue;
            }
            if driver.is_some() {
                let _ = returned_driver.shutdown();
                let _ = ack.send(Err(TransportError::new(
                    TransportErrorKind::Io,
                    "return_exclusive",
                    "transport actor already owns a driver",
                )));
                return CommandOutcome::Continue;
            }

            *driver = Some(returned_driver);
            restore_unconsumed_bytes(state, prefetched);
            state.exclusive = None;
            state.exclusive_active.store(false, Ordering::Release);
            publish_discontinuity(state, EXCLUSIVE_LEASE_GAP_REASON);

            if state.shutdown_pending {
                let result = driver
                    .as_mut()
                    .expect("returned driver just installed")
                    .shutdown();
                let _ = ack.send(result.clone());
                CommandOutcome::Shutdown(result)
            } else {
                let _ = ack.send(Ok(()));
                CommandOutcome::Continue
            }
        }
        RuntimeCommand::ResizeTerminal { cols, rows, ack } => {
            if let Some(active) = state.exclusive.as_ref() {
                ack.send(Err(TransportError::busy(
                    "resize_terminal",
                    format!("data plane is exclusively owned by {}", active.owner_name),
                )));
                return CommandOutcome::Continue;
            }
            let Some(active_driver) = driver.as_mut() else {
                ack.send(Err(TransportError::new(
                    TransportErrorKind::Io,
                    "resize_terminal",
                    "transport actor has no active driver",
                )));
                return CommandOutcome::Continue;
            };
            let result = active_driver.resize_terminal(cols, rows);
            // Non-fatal resize failures (e.g. transient SSH window-change error or unsupported
            // geometry) must be reported to the caller without killing the live session.
            let close_info = result.as_ref().err().and_then(|error| {
                matches!(
                    error.kind,
                    TransportErrorKind::RemoteClosed
                        | TransportErrorKind::ConnectionReset
                        | TransportErrorKind::DeviceNotFound
                )
                .then(|| {
                    TransportCloseInfo::from_driver(
                        error.kind,
                        error.to_string(),
                        active_driver.close_metadata(),
                    )
                })
            });
            ack.send(result);
            close_info.map_or(CommandOutcome::Continue, CommandOutcome::Close)
        }
        RuntimeCommand::Control {
            operation,
            payload,
            ack,
        } => {
            if let Some(active) = state.exclusive.as_ref() {
                ack.send(Err(TransportError::busy(
                    "control",
                    format!("data plane is exclusively owned by {}", active.owner_name),
                )));
                return CommandOutcome::Continue;
            }
            let Some(active_driver) = driver.as_mut() else {
                ack.send(Err(TransportError::new(
                    TransportErrorKind::Io,
                    "control",
                    "transport actor has no active driver",
                )));
                return CommandOutcome::Continue;
            };
            let result = active_driver.control(&operation, payload);
            ack.send(result);
            CommandOutcome::Continue
        }
        RuntimeCommand::Shutdown { ack } => {
            if state.exclusive.is_some() {
                state.shutdown_pending = true;
                let _ = ack.send(Ok(()));
                return CommandOutcome::Continue;
            }

            let result = driver
                .as_mut()
                .map_or(Ok(()), |active_driver| active_driver.shutdown());
            let _ = ack.send(result.clone());
            CommandOutcome::Shutdown(result)
        }
    }
}

fn broadcast_close(subscribers: &mut Vec<RuntimeSubscriber>, info: TransportCloseInfo) {
    let timestamp = EventTimestamp::now_host();
    subscribers.retain_mut(|subscriber| {
        match try_flush_pending_gap(subscriber, timestamp) {
            GapFlushOutcome::Flushed => {}
            GapFlushOutcome::Full => {
                detach_subscriber_with_backlog_reason(subscriber, "while closing");
                return false;
            }
            GapFlushOutcome::Disconnected => return false,
        }
        match subscriber
            .sender
            .try_send(DataPlaneEvent::Closed(info.clone()))
        {
            Ok(()) => true,
            Err(mpsc::TrySendError::Full(_)) => {
                detach_subscriber_with_backlog_reason(subscriber, "while closing");
                false
            }
            Err(mpsc::TrySendError::Disconnected(_)) => false,
        }
    });
}

fn next_owner_id() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

fn next_subscription_id() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use std::thread::ThreadId;

    #[test]
    fn subscription_confirmation_distinguishes_stalled_and_closed_actor() {
        let (ack, receiver) = mpsc::sync_channel(1);
        let err = SubscriptionConfirmation { receiver }
            .wait_for(Duration::ZERO)
            .unwrap_err();
        assert_eq!(err.kind, TransportErrorKind::Timeout);
        assert!(ack.send(()).is_err());

        let (ack, receiver) = mpsc::sync_channel(1);
        drop(ack);
        let err = SubscriptionConfirmation { receiver }.wait().unwrap_err();
        assert_eq!(err.kind, TransportErrorKind::RemoteClosed);
    }

    struct MockStream {
        reads: VecDeque<ReadStatus>,
        writes: Arc<Mutex<Vec<Vec<u8>>>>,
    }

    impl BlockingByteStream for MockStream {
        fn read(&mut self, buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            std::thread::sleep(Duration::from_millis(1));
            match self.reads.pop_front().unwrap_or(ReadStatus::Idle) {
                ReadStatus::Data(n) => {
                    for (index, byte) in buf.iter_mut().take(n).enumerate() {
                        *byte = index as u8;
                    }
                    Ok(ReadStatus::Data(n))
                }
                other => Ok(other),
            }
        }

        fn write_all(&mut self, data: &[u8]) -> Result<(), TransportError> {
            self.writes.lock().unwrap().push(data.to_vec());
            Ok(())
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    struct GatedStream {
        read_gate: mpsc::Receiver<()>,
        writes: Arc<Mutex<Vec<Vec<u8>>>>,
        fail_write: bool,
    }

    impl BlockingByteStream for GatedStream {
        fn read(&mut self, _buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            let _ = self.read_gate.recv_timeout(Duration::from_millis(250));
            Ok(ReadStatus::Idle)
        }

        fn write_all(&mut self, data: &[u8]) -> Result<(), TransportError> {
            if self.fail_write {
                Err(TransportError::new(
                    TransportErrorKind::Io,
                    "test_write",
                    "injected write failure",
                ))
            } else {
                self.writes.lock().unwrap().push(data.to_vec());
                Ok(())
            }
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    struct HandoffStream {
        read_started: Option<mpsc::Sender<()>>,
        read_release: mpsc::Receiver<()>,
        delivered: bool,
    }

    impl BlockingByteStream for HandoffStream {
        fn read(&mut self, buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            if self.delivered {
                std::thread::sleep(Duration::from_millis(1));
                return Ok(ReadStatus::Idle);
            }
            if let Some(started) = self.read_started.take() {
                let _ = started.send(());
            }
            let _ = self.read_release.recv_timeout(Duration::from_secs(1));
            buf[0] = 0x43; // 'C' / WANTCRC
            buf[1] = 0x15; // NAK
            self.delivered = true;
            Ok(ReadStatus::Data(2))
        }

        fn write_all(&mut self, _data: &[u8]) -> Result<(), TransportError> {
            Ok(())
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    struct SubscribeBarrierStream {
        read_started: Option<mpsc::Sender<()>>,
        release_first_read: mpsc::Receiver<()>,
        reads: VecDeque<Vec<u8>>,
    }

    impl BlockingByteStream for SubscribeBarrierStream {
        fn read(&mut self, buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            if let Some(started) = self.read_started.take() {
                let _ = started.send(());
                let _ = self.release_first_read.recv_timeout(Duration::from_secs(1));
                return Ok(ReadStatus::Idle);
            }
            if let Some(chunk) = self.reads.pop_front() {
                let n = chunk.len().min(buf.len());
                buf[..n].copy_from_slice(&chunk[..n]);
                return Ok(ReadStatus::Data(n));
            }
            std::thread::sleep(Duration::from_millis(1));
            Ok(ReadStatus::Idle)
        }

        fn write_all(&mut self, _data: &[u8]) -> Result<(), TransportError> {
            Ok(())
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    struct ChannelStream {
        chunks: mpsc::Receiver<Vec<u8>>,
    }

    impl BlockingByteStream for ChannelStream {
        fn read(&mut self, buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            match self.chunks.recv_timeout(Duration::from_millis(2)) {
                Ok(bytes) => {
                    let n = bytes.len().min(buf.len());
                    buf[..n].copy_from_slice(&bytes[..n]);
                    Ok(ReadStatus::Data(n))
                }
                Err(mpsc::RecvTimeoutError::Timeout) => Ok(ReadStatus::Idle),
                Err(mpsc::RecvTimeoutError::Disconnected) => Ok(ReadStatus::Eof),
            }
        }

        fn write_all(&mut self, _data: &[u8]) -> Result<(), TransportError> {
            Ok(())
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    struct CountingStream {
        reads: Arc<AtomicU64>,
        writes: Arc<Mutex<Vec<Vec<u8>>>>,
    }

    impl BlockingByteStream for CountingStream {
        fn read(&mut self, _buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(1));
            Ok(ReadStatus::Idle)
        }

        fn write_all(&mut self, data: &[u8]) -> Result<(), TransportError> {
            self.writes.lock().unwrap().push(data.to_vec());
            Ok(())
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    struct ThreadRecordingStream {
        write_threads: Arc<Mutex<Vec<ThreadId>>>,
    }

    impl BlockingByteStream for ThreadRecordingStream {
        fn read(&mut self, _buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            std::thread::sleep(Duration::from_millis(1));
            Ok(ReadStatus::Idle)
        }

        fn write_all(&mut self, _data: &[u8]) -> Result<(), TransportError> {
            self.write_threads
                .lock()
                .unwrap()
                .push(std::thread::current().id());
            Ok(())
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    struct FailOnceStream {
        failed: bool,
        writes: Arc<Mutex<Vec<Vec<u8>>>>,
    }

    impl BlockingByteStream for FailOnceStream {
        fn read(&mut self, _buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            std::thread::sleep(Duration::from_millis(1));
            Ok(ReadStatus::Idle)
        }

        fn write_all(&mut self, data: &[u8]) -> Result<(), TransportError> {
            if !self.failed {
                self.failed = true;
                return Err(TransportError::new(
                    TransportErrorKind::Io,
                    "test_exclusive_write",
                    "injected exclusive write failure",
                ));
            }
            self.writes.lock().unwrap().push(data.to_vec());
            Ok(())
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    fn acquire_while_read_is_in_flight() -> (DataPlaneRuntime, DataPlaneSubscription, ExclusiveIo) {
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let runtime = DataPlaneRuntime::spawn(Box::new(HandoffStream {
            read_started: Some(started_tx),
            read_release: release_rx,
            delivered: false,
        }));
        started_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("actor should enter the physical read");
        let subscription = runtime.handle.subscribe("test").unwrap();

        let handle = runtime.handle.clone();
        let (lease_tx, lease_rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = lease_tx.send(handle.acquire_exclusive("handoff-test"));
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        while !runtime.handle.exclusive_active.load(Ordering::Acquire) {
            assert!(
                std::time::Instant::now() < deadline,
                "exclusive request not observed"
            );
            std::thread::yield_now();
        }
        release_tx.send(()).unwrap();
        let lease = lease_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("exclusive acquisition should finish")
            .expect("exclusive acquisition should succeed");
        (runtime, subscription, lease)
    }

    #[test]
    fn slow_subscriber_is_detached_instead_of_blocking_or_growing_unbounded() {
        let (subscriber_tx, subscriber_rx) = mpsc::sync_channel(1);
        let mut state = RuntimeLoopState {
            subscribers: vec![RuntimeSubscriber {
                id: 42,
                consumer: "slow-test".into(),
                capacity_messages: 1,
                filter: SubscriptionFilter::presentation(),
                pending_gap_events: 0,
                pending_gap_bytes: 0,
                pending_discontinuity: None,
                sender: subscriber_tx,
                disconnect_reason: Arc::new(Mutex::new(None)),
            }],
            startup_buffer: VecDeque::new(),
            startup_buffer_bytes: 0,
            startup_dropped_events: 0,
            startup_dropped_bytes: 0,
            startup_gap_events: 0,
            startup_gap_bytes: 0,
            handoff_buffer: VecDeque::new(),
            exclusive: None,
            shutdown_pending: false,
            tx_bytes: Arc::new(AtomicU64::new(0)),
            rx_bytes: Arc::new(AtomicU64::new(0)),
            exclusive_active: Arc::new(AtomicBool::new(false)),
        };

        publish_shared_data(&mut state, vec![1]);
        assert_eq!(state.subscribers.len(), 1);
        let reason = state.subscribers[0].disconnect_reason.clone();
        publish_shared_data(&mut state, vec![2]);
        assert!(state.subscribers.is_empty());
        assert_eq!(
            reason.lock().unwrap().clone(),
            Some(DataPlaneSubscriptionEnd::BacklogExceeded {
                capacity_messages: 1,
                unreported_gap_events: 0,
                unreported_gap_bytes: 0,
            })
        );
        match subscriber_rx.try_recv().unwrap() {
            DataPlaneEvent::Data { payload, .. } => assert_eq!(payload.as_ref(), &[1]),
            other => panic!("unexpected event: {other:?}"),
        }
    }

    fn state_with_subscriber(
        filter: SubscriptionFilter,
        capacity_messages: usize,
    ) -> (
        RuntimeLoopState,
        mpsc::Receiver<DataPlaneEvent>,
        Arc<Mutex<Option<DataPlaneSubscriptionEnd>>>,
    ) {
        let (subscriber_tx, subscriber_rx) = mpsc::sync_channel(capacity_messages);
        let reason = Arc::new(Mutex::new(None));
        (
            RuntimeLoopState {
                subscribers: vec![RuntimeSubscriber {
                    id: 77,
                    consumer: "test-subscriber".into(),
                    capacity_messages,
                    filter,
                    pending_gap_events: 0,
                    pending_gap_bytes: 0,
                    pending_discontinuity: None,
                    sender: subscriber_tx,
                    disconnect_reason: reason.clone(),
                }],
                startup_buffer: VecDeque::new(),
                startup_buffer_bytes: 0,
                startup_dropped_events: 0,
                startup_dropped_bytes: 0,
                startup_gap_events: 0,
                startup_gap_bytes: 0,
                handoff_buffer: VecDeque::new(),
                exclusive: None,
                shutdown_pending: false,
                tx_bytes: Arc::new(AtomicU64::new(0)),
                rx_bytes: Arc::new(AtomicU64::new(0)),
                exclusive_active: Arc::new(AtomicBool::new(false)),
            },
            subscriber_rx,
            reason,
        )
    }

    fn close_state_with_capacity(
        capacity_messages: usize,
    ) -> (
        RuntimeLoopState,
        mpsc::Receiver<DataPlaneEvent>,
        Arc<Mutex<Option<DataPlaneSubscriptionEnd>>>,
    ) {
        state_with_subscriber(SubscriptionFilter::evidence(), capacity_messages)
    }

    #[test]
    fn close_flushes_pending_gap_before_the_closed_event() {
        let (mut state, subscriber_rx, reason) = close_state_with_capacity(3);
        publish_shared_data(&mut state, vec![1]);
        publish_shared_data(&mut state, vec![2]);
        publish_shared_data(&mut state, vec![3]);
        publish_shared_data(&mut state, vec![4]);
        assert_eq!(state.subscribers[0].pending_gap_events, 1);
        // Drain two queued data events so the remaining data, the pending gap and Closed fit.
        for _ in 0..2 {
            assert!(matches!(
                subscriber_rx.try_recv().unwrap(),
                DataPlaneEvent::Data { .. }
            ));
        }
        broadcast_close(
            &mut state.subscribers,
            TransportCloseInfo::from_driver(
                TransportErrorKind::RemoteClosed,
                "remote closed",
                StreamCloseMetadata::default(),
            ),
        );
        let mut kinds = Vec::new();
        while let Ok(event) = subscriber_rx.try_recv() {
            kinds.push(match event {
                DataPlaneEvent::Data { .. } => "data",
                DataPlaneEvent::Tx { .. } => "tx",
                DataPlaneEvent::Gap {
                    dropped_events,
                    dropped_bytes,
                    ..
                } => {
                    assert_eq!((dropped_events, dropped_bytes), (1, 1));
                    "gap"
                }
                DataPlaneEvent::Closed(_) => "closed",
            });
        }
        assert_eq!(kinds, vec!["data", "gap", "closed"]);
        assert!(reason.lock().unwrap().is_none());
    }

    #[test]
    fn close_reports_unreported_gap_counts_when_the_queue_is_still_full() {
        let (mut state, subscriber_rx, reason) = close_state_with_capacity(2);
        publish_shared_data(&mut state, vec![1]);
        publish_shared_data(&mut state, vec![2]);
        publish_shared_data(&mut state, vec![3]);
        broadcast_close(
            &mut state.subscribers,
            TransportCloseInfo::from_driver(
                TransportErrorKind::RemoteClosed,
                "remote closed",
                StreamCloseMetadata::default(),
            ),
        );
        assert!(state.subscribers.is_empty());
        assert_eq!(
            reason.lock().unwrap().clone(),
            Some(DataPlaneSubscriptionEnd::BacklogExceeded {
                capacity_messages: 2,
                unreported_gap_events: 1,
                unreported_gap_bytes: 1,
            })
        );
        let events: Vec<_> = subscriber_rx.try_iter().collect();
        assert_eq!(events.len(), 2);
        assert!(events
            .iter()
            .all(|event| matches!(event, DataPlaneEvent::Data { .. })));
    }

    #[test]
    fn rejected_transport_gap_keeps_its_aggregate_dropped_event_count() {
        let (mut state, subscriber_rx, reason) = close_state_with_capacity(1);
        publish_shared_data(&mut state, vec![1]);
        publish_gap_data(
            &mut state,
            3,
            96,
            "network_aggregate_overflow",
            EventTimestamp::now_host(),
        );
        assert_eq!(state.subscribers[0].pending_gap_events, 3);
        assert_eq!(state.subscribers[0].pending_gap_bytes, 96);
        broadcast_close(
            &mut state.subscribers,
            TransportCloseInfo::from_driver(
                TransportErrorKind::RemoteClosed,
                "remote closed",
                StreamCloseMetadata::default(),
            ),
        );
        assert_eq!(
            reason.lock().unwrap().clone(),
            Some(DataPlaneSubscriptionEnd::BacklogExceeded {
                capacity_messages: 1,
                unreported_gap_events: 3,
                unreported_gap_bytes: 96,
            })
        );
        let events: Vec<_> = subscriber_rx.try_iter().collect();
        assert_eq!(events.len(), 1);
        assert!(matches!(events[0], DataPlaneEvent::Data { .. }));
    }

    #[test]
    fn automation_subscription_reports_backlog_gap_instead_of_detaching() {
        let (mut state, subscriber_rx, reason) =
            state_with_subscriber(SubscriptionFilter::automation_rx(), 2);
        publish_shared_data(&mut state, vec![1]);
        publish_shared_data(&mut state, vec![2]);
        publish_shared_data(&mut state, vec![3]);
        assert_eq!(
            state.subscribers.len(),
            1,
            "automation RX keeps the consumer attached across backlog pressure"
        );
        assert_eq!(state.subscribers[0].pending_gap_events, 1);
        assert!(reason.lock().unwrap().is_none());

        assert!(matches!(
            subscriber_rx.try_recv().unwrap(),
            DataPlaneEvent::Data { payload, .. } if payload.as_ref() == [1]
        ));
        assert!(matches!(
            subscriber_rx.try_recv().unwrap(),
            DataPlaneEvent::Data { payload, .. } if payload.as_ref() == [2]
        ));

        // Freeing space lets the pending overflow gap flush ahead of the next accepted event.
        publish_shared_data(&mut state, vec![4]);
        assert!(matches!(
            subscriber_rx.try_recv().unwrap(),
            DataPlaneEvent::Gap {
                dropped_events: 1,
                dropped_bytes: 1,
                reason: "subscriber_backlog_overflow",
                ..
            }
        ));
        assert!(matches!(
            subscriber_rx.try_recv().unwrap(),
            DataPlaneEvent::Data { payload, .. } if payload.as_ref() == [4]
        ));
        assert_eq!(state.subscribers.len(), 1);
    }

    #[test]
    fn subscribe_automation_keeps_the_consumer_attached_and_reports_backlog_gap() {
        let (input_tx, input_rx) = mpsc::channel();
        let runtime = DataPlaneRuntime::spawn(Box::new(ChannelStream { chunks: input_rx }));
        let subscription = runtime.handle.subscribe_automation("script:test").unwrap();
        for index in 0..300u16 {
            input_tx.send(index.to_le_bytes().to_vec()).unwrap();
        }
        // Let the actor publish well past the bounded subscriber capacity while the script worker
        // is not draining.
        std::thread::sleep(Duration::from_millis(150));
        assert!(
            subscription.disconnect_reason().is_none(),
            "automation RX must not be detached by backlog pressure"
        );

        let mut saw_gap = false;
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && !saw_gap {
            match subscription.recv_timeout(Duration::from_millis(100)) {
                Ok(DataPlaneEvent::Gap { .. }) => saw_gap = true,
                Ok(_) => {}
                Err(_) => {
                    // One more accepted event flushes the pending backlog gap before itself.
                    let _ = input_tx.send(vec![0xEE]);
                }
            }
        }
        assert!(saw_gap, "automation RX must report backlog pressure as Gap");
        drop(subscription);
        runtime.join();
    }

    #[test]
    fn forced_discontinuity_is_delayed_not_lost_when_the_bounded_channel_is_full() {
        let (mut state, subscriber_rx, _reason) =
            state_with_subscriber(SubscriptionFilter::automation_rx(), 2);
        publish_shared_data(&mut state, vec![1]);
        publish_shared_data(&mut state, vec![2]);
        publish_discontinuity(&mut state, "exclusive_lease");
        assert_eq!(
            state.subscribers[0].pending_discontinuity,
            Some("exclusive_lease"),
            "a full channel must defer the boundary marker, not drop it"
        );
        assert_eq!(state.subscribers[0].pending_gap_events, 0);
        assert!(matches!(
            subscriber_rx.try_recv().unwrap(),
            DataPlaneEvent::Data { payload, .. } if payload.as_ref() == [1]
        ));
        assert!(matches!(
            subscriber_rx.try_recv().unwrap(),
            DataPlaneEvent::Data { payload, .. } if payload.as_ref() == [2]
        ));

        // The first event accepted after the boundary must follow the deferred marker.
        publish_shared_data(&mut state, vec![3]);
        assert!(matches!(
            subscriber_rx.try_recv().unwrap(),
            DataPlaneEvent::Gap {
                dropped_events: 0,
                dropped_bytes: 0,
                reason: "exclusive_lease",
                ..
            }
        ));
        assert!(matches!(
            subscriber_rx.try_recv().unwrap(),
            DataPlaneEvent::Data { payload, .. } if payload.as_ref() == [3]
        ));
        assert_eq!(state.subscribers[0].pending_discontinuity, None);
    }

    #[test]
    fn pending_overflow_gap_and_boundary_marker_flush_in_order() {
        let (mut state, subscriber_rx, _reason) =
            state_with_subscriber(SubscriptionFilter::automation_rx(), 1);
        publish_shared_data(&mut state, vec![1]);
        publish_discontinuity(&mut state, "exclusive_lease");
        // The marker cannot be queued; this event is dropped and accounted as pending gap while
        // the boundary stays pending for the next flush attempt.
        publish_shared_data(&mut state, vec![2]);
        assert_eq!(state.subscribers[0].pending_gap_events, 1);
        assert_eq!(
            state.subscribers[0].pending_discontinuity,
            Some("exclusive_lease")
        );
        assert!(matches!(
            subscriber_rx.try_recv().unwrap(),
            DataPlaneEvent::Data { payload, .. } if payload.as_ref() == [1]
        ));

        let timestamp = EventTimestamp::now_host();
        assert!(matches!(
            try_flush_pending_gap(&mut state.subscribers[0], timestamp),
            GapFlushOutcome::Full
        ));
        assert_eq!(state.subscribers[0].pending_gap_events, 0);
        assert_eq!(
            state.subscribers[0].pending_discontinuity,
            Some("exclusive_lease"),
            "the boundary marker must survive a full-queue flush attempt"
        );
        assert!(matches!(
            subscriber_rx.try_recv().unwrap(),
            DataPlaneEvent::Gap {
                dropped_events: 1,
                dropped_bytes: 1,
                reason: "subscriber_backlog_overflow",
                ..
            }
        ));
        assert!(matches!(
            try_flush_pending_gap(&mut state.subscribers[0], timestamp),
            GapFlushOutcome::Flushed
        ));
        assert_eq!(state.subscribers[0].pending_discontinuity, None);
        assert!(matches!(
            subscriber_rx.try_recv().unwrap(),
            DataPlaneEvent::Gap {
                dropped_events: 0,
                dropped_bytes: 0,
                reason: "exclusive_lease",
                ..
            }
        ));

        publish_shared_data(&mut state, vec![3]);
        assert!(matches!(
            subscriber_rx.try_recv().unwrap(),
            DataPlaneEvent::Data { payload, .. } if payload.as_ref() == [3]
        ));
    }

    #[test]
    fn startup_gap_is_delivered_to_the_first_evidence_subscriber() {
        let mut state = close_state_with_capacity(4).0;
        state.subscribers.clear();
        publish_gap_data(
            &mut state,
            3,
            96,
            "network_aggregate_overflow",
            EventTimestamp::now_host(),
        );
        assert_eq!(state.startup_gap_events, 3);
        assert_eq!(state.startup_gap_bytes, 96);
        let (tx, rx) = mpsc::sync_channel(4);
        let disconnect_reason = Arc::new(Mutex::new(None));
        let filter = SubscriptionFilter::evidence();
        let outcome = handle_command(
            RuntimeCommand::Subscribe {
                id: 1,
                consumer: "evidence-after-gap".into(),
                capacity_messages: 4,
                filter,
                subscriber: tx,
                disconnect_reason,
                ack: None,
            },
            &mut None,
            &mut state,
        );
        assert!(matches!(outcome, CommandOutcome::Continue));
        match rx.recv_timeout(Duration::from_millis(50)).unwrap() {
            DataPlaneEvent::Gap {
                dropped_events,
                dropped_bytes,
                reason,
                ..
            } => {
                assert_eq!((dropped_events, dropped_bytes), (3, 96));
                assert_eq!(reason, "startup_input_gap");
            }
            other => panic!("unexpected startup event: {other:?}"),
        }
    }

    #[test]
    fn exclusive_handoff_preserves_bytes_read_during_acquisition() {
        let (runtime, subscription, mut lease) = acquire_while_read_is_in_flight();
        let mut buf = [0u8; 2];
        assert_eq!(lease.read(&mut buf).unwrap(), 2);
        assert_eq!(buf, [0x43, 0x15]);
        assert!(subscription
            .recv_timeout(Duration::from_millis(50))
            .is_err());
        drop(lease);
        runtime.join();
    }

    #[test]
    fn unread_handoff_bytes_return_to_shared_subscriber() {
        let (runtime, subscription, mut lease) = acquire_while_read_is_in_flight();
        let mut first = [0u8; 1];
        assert_eq!(lease.read(&mut first).unwrap(), 1);
        assert_eq!(first, [0x43]);
        drop(lease);

        match subscription.recv_timeout(Duration::from_secs(1)).unwrap() {
            DataPlaneEvent::Data { payload, .. } => assert_eq!(payload.as_ref(), &[0x15]),
            other => panic!("unexpected event: {other:?}"),
        }
        runtime.join();
    }

    #[test]
    fn exclusive_lease_boundaries_are_visible_to_continuity_subscribers_in_order() {
        let (input_tx, input_rx) = mpsc::channel();
        let runtime = DataPlaneRuntime::spawn(Box::new(ChannelStream { chunks: input_rx }));
        let subscription = runtime
            .handle
            .subscribe_with_filter("evidence", 16, SubscriptionFilter::evidence())
            .unwrap();

        input_tx.send(b"before".to_vec()).unwrap();
        match subscription.recv_timeout(Duration::from_secs(1)).unwrap() {
            DataPlaneEvent::Data { payload, .. } => assert_eq!(payload.as_ref(), b"before"),
            other => panic!("unexpected pre-lease event: {other:?}"),
        }

        let mut lease = runtime.handle.acquire_exclusive("evidence-test").unwrap();
        match subscription.recv_timeout(Duration::from_secs(1)).unwrap() {
            DataPlaneEvent::Gap {
                dropped_events: 0,
                dropped_bytes: 0,
                reason: "exclusive_lease",
                ..
            } => {}
            other => panic!("expected acquire boundary gap, got {other:?}"),
        }

        // While the lease owns the driver, bytes it reads are invisible to the shared actor.
        input_tx.send(b"leased".to_vec()).unwrap();
        let mut leased = [0u8; 6];
        assert_eq!(lease.read(&mut leased).unwrap(), 6);
        assert_eq!(&leased, b"leased");
        lease.release().unwrap();

        match subscription.recv_timeout(Duration::from_secs(1)).unwrap() {
            DataPlaneEvent::Gap {
                dropped_events: 0,
                dropped_bytes: 0,
                reason: "exclusive_lease",
                ..
            } => {}
            other => panic!("expected release boundary gap, got {other:?}"),
        }

        input_tx.send(b"after".to_vec()).unwrap();
        match subscription.recv_timeout(Duration::from_secs(1)).unwrap() {
            DataPlaneEvent::Data { payload, .. } => assert_eq!(payload.as_ref(), b"after"),
            other => panic!("unexpected post-lease event: {other:?}"),
        }
        runtime.join();
    }

    #[test]
    fn exclusive_lease_blocks_normal_writes_and_restores_shared_mode() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(MockStream {
            reads: VecDeque::new(),
            writes: writes.clone(),
        }));
        let mut lease = runtime.handle.acquire_exclusive("test").unwrap();
        assert_eq!(
            runtime.handle.write(b"blocked").unwrap_err().kind,
            TransportErrorKind::Busy
        );
        lease.write_all(b"owned").unwrap();
        lease.flush().unwrap();
        lease.release().unwrap();
        runtime.handle.write(b"shared").unwrap();
        assert_eq!(
            writes.lock().unwrap().as_slice(),
            &[b"owned".to_vec(), b"shared".to_vec()]
        );
        runtime.join();
    }

    #[test]
    fn exclusive_read_times_out_while_transport_is_idle() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(MockStream {
            reads: VecDeque::new(),
            writes,
        }));
        let mut lease = runtime.handle.acquire_exclusive("test-timeout").unwrap();
        let mut buf = [0u8; 8];
        let error = lease.read(&mut buf).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
        drop(lease);
        runtime.join();
    }

    #[test]
    fn exclusive_mode_stops_background_driver_reads() {
        let reads = Arc::new(AtomicU64::new(0));
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(CountingStream {
            reads: reads.clone(),
            writes,
        }));
        let mut lease = runtime
            .handle
            .acquire_exclusive("physical-driver-lease")
            .unwrap();
        let after_acquire = reads.load(Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(reads.load(Ordering::SeqCst), after_acquire);

        let mut buf = [0u8; 1];
        let error = lease.read(&mut buf).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
        assert_eq!(reads.load(Ordering::SeqCst), after_acquire + 1);
        drop(lease);
        runtime.join();
    }

    #[test]
    fn exclusive_driver_runs_on_owner_thread_and_returns_to_actor_thread() {
        let write_threads = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(ThreadRecordingStream {
            write_threads: write_threads.clone(),
        }));

        runtime.handle.write(b"shared-before").unwrap();
        let actor_thread = write_threads.lock().unwrap()[0];
        let owner_thread = std::thread::current().id();
        assert_ne!(actor_thread, owner_thread);

        let mut lease = runtime.handle.acquire_exclusive("owner-thread").unwrap();
        lease.write_all(b"exclusive").unwrap();
        lease.flush().unwrap();
        lease.release().unwrap();
        runtime.handle.write(b"shared-after").unwrap();

        let threads = write_threads.lock().unwrap().clone();
        assert_eq!(threads.len(), 3);
        assert_eq!(threads[0], actor_thread);
        assert_eq!(threads[1], owner_thread);
        assert_eq!(threads[2], actor_thread);
        runtime.join();
    }

    #[test]
    fn exclusive_io_error_does_not_close_shared_runtime() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(FailOnceStream {
            failed: false,
            writes: writes.clone(),
        }));

        let mut lease = runtime
            .handle
            .acquire_exclusive("recover-after-error")
            .unwrap();
        assert!(lease.write_all(b"fail-once").is_err());
        lease.release().unwrap();

        assert!(runtime.handle.is_connected());
        runtime.handle.write(b"shared-recovers").unwrap();
        assert_eq!(
            writes.lock().unwrap().as_slice(),
            &[b"shared-recovers".to_vec()]
        );
        runtime.join();
    }

    #[test]
    fn shutdown_waits_for_exclusive_driver_return_without_deadlocking_request() {
        let runtime = DataPlaneRuntime::spawn(Box::new(MockStream {
            reads: VecDeque::new(),
            writes: Arc::new(Mutex::new(Vec::new())),
        }));
        let lease = runtime.handle.acquire_exclusive("shutdown-test").unwrap();
        let handle = runtime.handle.clone();
        let (done_tx, done_rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = done_tx.send(handle.shutdown());
        });
        done_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("shutdown request must be acknowledged while driver is leased")
            .unwrap();
        drop(lease);
        runtime.join();
    }

    #[test]
    fn synchronous_write_waits_for_driver_ack_on_worker_paths() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let (gate_tx, gate_rx) = mpsc::channel();
        let runtime = DataPlaneRuntime::spawn(Box::new(GatedStream {
            read_gate: gate_rx,
            writes: writes.clone(),
            fail_write: false,
        }));
        std::thread::sleep(Duration::from_millis(10));

        let handle = runtime.handle.clone();
        let (result_tx, result_rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = result_tx.send(handle.write(b"confirmed"));
        });
        assert!(result_rx.recv_timeout(Duration::from_millis(50)).is_err());
        gate_tx.send(()).unwrap();
        result_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("confirmed write should complete after actor services it")
            .unwrap();
        assert_eq!(writes.lock().unwrap().as_slice(), &[b"confirmed".to_vec()]);
        runtime.join();
    }

    #[test]
    fn async_write_awaits_ack_without_requiring_an_ambient_driver_runtime() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(MockStream {
            reads: VecDeque::new(),
            writes: writes.clone(),
        }));
        let handle = runtime.handle.clone();
        let async_runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        async_runtime.block_on(async {
            handle.write_async(vec![1, 2, 3]).await.unwrap();
            handle.write_async(vec![4, 5]).await.unwrap();
        });
        assert_eq!(
            writes.lock().unwrap().as_slice(),
            &[vec![1, 2, 3], vec![4, 5]]
        );
        runtime.join();
    }

    #[test]
    fn confirmed_write_failure_is_published_as_close_event() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let (gate_tx, gate_rx) = mpsc::channel();
        let runtime = DataPlaneRuntime::spawn(Box::new(GatedStream {
            read_gate: gate_rx,
            writes,
            fail_write: true,
        }));
        let subscription = runtime.handle.subscribe("test").unwrap();
        let handle = runtime.handle.clone();
        let writer = std::thread::spawn(move || handle.write(b"fail"));
        gate_tx.send(()).unwrap();
        let error = writer.join().unwrap().unwrap_err();
        assert_eq!(error.kind, TransportErrorKind::Io);

        match subscription.recv_timeout(Duration::from_secs(1)).unwrap() {
            DataPlaneEvent::Closed(info) => {
                assert_eq!(info.kind, TransportErrorKind::Io);
                assert!(info.reason.contains("injected write failure"));
            }
            other => panic!("unexpected event: {other:?}"),
        }
        runtime.join();
    }

    #[test]
    fn queued_commands_are_not_consumed_by_disconnect_probe() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(MockStream {
            reads: VecDeque::new(),
            writes: writes.clone(),
        }));
        for value in 0u8..32 {
            runtime.handle.write(&[value]).unwrap();
        }
        assert_eq!(writes.lock().unwrap().len(), 32);
        runtime.join();
    }

    #[test]
    fn data_received_before_first_subscription_is_delivered_once() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(MockStream {
            reads: VecDeque::from([ReadStatus::Data(3), ReadStatus::Idle]),
            writes,
        }));
        std::thread::sleep(Duration::from_millis(10));
        let subscription = runtime.handle.subscribe("test").unwrap();
        match subscription.recv_timeout(Duration::from_secs(1)).unwrap() {
            DataPlaneEvent::Data { payload, .. } => assert_eq!(payload.as_ref(), &[0, 1, 2]),
            other => panic!("unexpected event: {other:?}"),
        }
        drop(subscription);
        runtime.join();
    }

    #[test]
    fn confirmed_subscribe_waits_for_actor_registration_and_receives_following_data() {
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let runtime = DataPlaneRuntime::spawn(Box::new(SubscribeBarrierStream {
            read_started: Some(started_tx),
            release_first_read: release_rx,
            reads: VecDeque::from([b"AFTER-START".to_vec()]),
        }));
        started_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("actor should enter the in-flight read");
        let handle = runtime.handle.clone();
        let (subscription_tx, subscription_rx) = mpsc::channel();
        let subscriber = std::thread::spawn(move || {
            let result = handle.subscribe_with_filter_confirmed(
                "confirmed-subscribe-test",
                8,
                SubscriptionFilter::presentation(),
            );
            let _ = subscription_tx.send(result);
        });
        assert!(
            subscription_rx
                .recv_timeout(Duration::from_millis(100))
                .is_err(),
            "confirmed subscribe must wait while the actor is finishing a read"
        );
        release_tx.send(()).unwrap();
        let subscription = subscription_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("confirmed subscribe should finish after the read")
            .expect("subscription should be installed");
        subscriber.join().unwrap();
        match subscription.recv_timeout(Duration::from_secs(1)).unwrap() {
            DataPlaneEvent::Data { payload, .. } => assert_eq!(payload.as_ref(), b"AFTER-START"),
            other => panic!("unexpected event: {other:?}"),
        }
        drop(subscription);
        runtime.join();
    }

    #[test]
    fn deferred_confirmed_subscribe_enqueues_without_waiting_for_the_actor() {
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let runtime = DataPlaneRuntime::spawn(Box::new(SubscribeBarrierStream {
            read_started: Some(started_tx),
            release_first_read: release_rx,
            reads: VecDeque::from([b"AFTER-START".to_vec()]),
        }));
        started_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("actor should enter the in-flight read");
        let started = Instant::now();
        let (subscription, confirmation) = runtime
            .handle
            .subscribe_confirmed_deferred("deferred-subscribe-test")
            .expect("deferred subscription should enqueue");
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "deferred subscribe must return without waiting for the actor's in-flight read"
        );
        release_tx.send(()).unwrap();
        confirmation
            .wait()
            .expect("confirmation should resolve after the actor installs the subscriber");
        match subscription.recv_timeout(Duration::from_secs(1)).unwrap() {
            DataPlaneEvent::Data { payload, .. } => assert_eq!(payload.as_ref(), b"AFTER-START"),
            other => panic!("unexpected event: {other:?}"),
        }
        drop(subscription);
        runtime.join();
    }

    #[test]
    fn dropped_subscription_unregisters_without_waiting_for_data() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(MockStream {
            reads: VecDeque::new(),
            writes,
        }));
        let subscription = runtime.handle.subscribe("test").unwrap();
        drop(subscription);
        runtime.handle.write(b"wake").unwrap();
        runtime.join();
    }

    #[test]
    fn evidence_subscription_receives_tx_and_monotonic_timestamps() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(MockStream {
            reads: VecDeque::from([ReadStatus::Data(2)]),
            writes,
        }));
        let sub = runtime
            .handle
            .subscribe_with_filter("evidence", 16, SubscriptionFilter::evidence())
            .unwrap();
        runtime.handle.write(b"hi").unwrap();
        let mut saw_rx = false;
        let mut saw_tx = false;
        for _ in 0..4 {
            match sub.recv_timeout(Duration::from_millis(500)) {
                Ok(DataPlaneEvent::Data { payload, timestamp }) => {
                    assert_eq!(payload.as_ref(), &[0, 1]);
                    assert!(timestamp.wall_unix_ns > 0);
                    assert_eq!(timestamp.clock_domain, ClockDomain::HostMonotonic);
                    saw_rx = true;
                }
                Ok(DataPlaneEvent::Tx { payload, timestamp }) => {
                    assert_eq!(payload.as_ref(), b"hi");
                    assert!(timestamp.wall_unix_ns > 0);
                    saw_tx = true;
                }
                Ok(_) => {}
                Err(_) => break,
            }
            if saw_rx && saw_tx {
                break;
            }
        }
        assert!(saw_rx && saw_tx, "expected both RX and TX events");
        runtime.join();
    }

    #[test]
    fn non_fatal_resize_error_does_not_close_live_runtime() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(MockStream {
            reads: VecDeque::new(),
            writes: writes.clone(),
        }));
        // Default MockStream returns Unsupported for resize_terminal.
        let err = runtime.handle.resize_terminal(80, 24).unwrap_err();
        assert_eq!(err.kind, TransportErrorKind::Unsupported);
        // Session must remain alive and accept subsequent writes.
        runtime.handle.write(b"still-alive").unwrap();
        assert_eq!(
            writes.lock().unwrap().as_slice(),
            &[b"still-alive".to_vec()]
        );
        runtime.join();
    }

    #[test]
    fn control_request_defaults_to_unsupported_without_closing() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(MockStream {
            reads: VecDeque::new(),
            writes: writes.clone(),
        }));
        let err = runtime
            .handle
            .control("set_dtr", serde_json::json!({ "asserted": true }))
            .unwrap_err();
        assert_eq!(err.kind, TransportErrorKind::Unsupported);
        runtime.handle.write(b"ok").unwrap();
        assert_eq!(writes.lock().unwrap().as_slice(), &[b"ok".to_vec()]);
        runtime.join();
    }

    #[test]
    fn tx_only_subscriber_preserves_startup_rx_for_first_rx_subscriber() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let runtime = DataPlaneRuntime::spawn(Box::new(MockStream {
            reads: VecDeque::from([ReadStatus::Data(4)]),
            writes,
        }));
        let _tx_only = runtime
            .handle
            .subscribe_with_filter(
                "tx-only",
                8,
                SubscriptionFilter {
                    rx: false,
                    tx: true,
                    overflow: OverflowPolicy::EmitGap,
                },
            )
            .unwrap();
        std::thread::sleep(Duration::from_millis(15));
        let rx_sub = runtime.handle.subscribe("presentation").unwrap();
        match rx_sub.recv_timeout(Duration::from_secs(1)).unwrap() {
            DataPlaneEvent::Data { payload, .. } => assert_eq!(payload.as_ref(), &[0, 1, 2, 3]),
            other => panic!("expected startup RX payload, got {other:?}"),
        }
        runtime.join();
    }
}
