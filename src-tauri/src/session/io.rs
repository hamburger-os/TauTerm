use std::sync::{mpsc, Arc};

use crate::kernel::charset::transcode_utf8_to_encoding;
use crate::transport::{
    DataPlaneEvent, DataPlaneHandle, DataPlaneSubscription, ExclusiveIo, SubscriptionConfirmation,
    SubscriptionFilter, TransportControlRequest, TransportControlResponse, TransportError,
};

#[derive(Debug, thiserror::Error)]
pub enum SessionIoError {
    #[error("当前会话没有可写数据面")]
    NoPrimaryDataPlane,
    #[error("当前会话不支持按目标地址发送")]
    TargetedSendUnsupported,
    #[error("当前会话不提供自动化接收流")]
    AutomationReceiveUnsupported,
    // The frontend owns the user-facing "发送失败" context. Keep the transport detail raw here
    // so IPC errors do not render as "发送失败: 发送失败: ...".
    #[error("{0}")]
    Send(String),
}

impl From<TransportError> for SessionIoError {
    fn from(error: TransportError) -> Self {
        Self::Send(error.to_string())
    }
}

/// One automation receive event. The automation layer deliberately carries only bytes/lifecycle;
/// protocol-specific source identities remain owned by the plugin that selects the active target.
pub enum AutomationRxEvent {
    Data(Vec<u8>),
    /// RX continuity was broken: bytes between the previous and the next `Data` event were
    /// dropped, or the stream framing is discontinuous even though no bytes were lost (for
    /// example the exclusive-driver lease boundary of a transfer). Consumers must drop any
    /// partial line/frame state instead of stitching pre-gap bytes onto post-gap bytes.
    Gap {
        dropped_events: u64,
        dropped_bytes: u64,
        reason: &'static str,
    },
    Closed,
}

/// Receive side consumed by the per-session automation engine.
///
/// Ordinary byte streams adapt a canonical DataPlane subscription. Container/multiplexed plugins
/// may provide their own bounded subscription without pretending to own a primary DataPlane.
pub trait AutomationRx: Send {
    fn try_recv(&mut self) -> Result<AutomationRxEvent, mpsc::TryRecvError>;
}

/// Confirmation that a subscription has been installed by its owner.
///
/// Protocols whose subscription is synchronous return an already-ready barrier. Stream-backed
/// sessions can return a pending barrier and let a worker thread wait on it outside Tauri command
/// threads and shared SessionStore locks.
pub struct SubscriptionBarrier {
    confirmation: Option<SubscriptionConfirmation>,
}

impl SubscriptionBarrier {
    pub fn ready() -> Self {
        Self { confirmation: None }
    }

    fn pending(confirmation: SubscriptionConfirmation) -> Self {
        Self {
            confirmation: Some(confirmation),
        }
    }

    pub fn wait(self) -> Result<(), String> {
        match self.confirmation {
            Some(confirmation) => confirmation.wait().map_err(|error| error.to_string()),
            None => Ok(()),
        }
    }
}

/// Minimal protocol-neutral I/O capability used by SendBar automation.
///
/// This is intentionally smaller than SessionIo: no terminal resize, exclusive lease, transport
/// counters or protocol semantics. Plugins with a multiplexed transport can therefore participate
/// in Basic/Command/Auto Reply/Script without being flattened into a fake byte-stream session.
pub trait AutomationIo: Send + Sync {
    fn send(&self, data: &[u8]) -> Result<(), SessionIoError>;
    fn send_text(&self, data: &[u8]) -> Result<Vec<u8>, SessionIoError>;

    fn send_to(&self, _target: &str, _data: &[u8]) -> Result<(), SessionIoError> {
        Err(SessionIoError::TargetedSendUnsupported)
    }

    fn send_to_text(&self, target: &str, data: &[u8]) -> Result<Vec<u8>, SessionIoError> {
        self.send_to(target, data)?;
        Ok(data.to_vec())
    }

    fn subscribe(&self, consumer: &str) -> Result<Box<dyn AutomationRx>, SessionIoError>;

    /// Subscribe and return a barrier that resolves once the subscription is installed.
    ///
    /// Implementations with a synchronous subscription keep the default ready barrier. Callers
    /// must wait for the barrier before reporting that the consumer is running.
    fn subscribe_with_barrier(
        &self,
        consumer: &str,
    ) -> Result<(Box<dyn AutomationRx>, SubscriptionBarrier), SessionIoError> {
        let subscription = self.subscribe(consumer)?;
        Ok((subscription, SubscriptionBarrier::ready()))
    }
}

/// Optional capability for datagram/multi-peer sessions. Ordinary streams do not implement it.
pub trait TargetedIo: Send + Sync {
    fn send_to(&self, target: &str, data: &[u8]) -> Result<(), SessionIoError>;
}

/// Session-facing I/O capability composed from the canonical DataPlane plus optional targeted
/// addressing. This type deliberately has no receive callback registry: every consumer owns an
/// independent DataPlane subscription.
#[derive(Clone)]
pub struct SessionIo {
    primary: Option<DataPlaneHandle>,
    targeted: Option<Arc<dyn TargetedIo>>,
    encoding: Arc<str>,
}

impl SessionIo {
    pub fn new(
        primary: Option<DataPlaneHandle>,
        targeted: Option<Arc<dyn TargetedIo>>,
        encoding: impl Into<String>,
    ) -> Self {
        Self {
            primary,
            targeted,
            encoding: Arc::<str>::from(encoding.into()),
        }
    }

    pub fn primary(&self) -> Option<&DataPlaneHandle> {
        self.primary.as_ref()
    }

    pub fn subscribe(
        &self,
        consumer: impl Into<String>,
    ) -> Result<DataPlaneSubscription, SessionIoError> {
        self.primary
            .as_ref()
            .ok_or(SessionIoError::NoPrimaryDataPlane)?
            .subscribe(consumer)
            .map_err(Into::into)
    }

    pub fn subscribe_with_capacity(
        &self,
        consumer: impl Into<String>,
        capacity_messages: usize,
    ) -> Result<DataPlaneSubscription, SessionIoError> {
        self.primary
            .as_ref()
            .ok_or(SessionIoError::NoPrimaryDataPlane)?
            .subscribe_with_capacity(consumer, capacity_messages)
            .map_err(Into::into)
    }

    pub fn subscribe_with_filter(
        &self,
        consumer: impl Into<String>,
        capacity_messages: usize,
        filter: SubscriptionFilter,
    ) -> Result<DataPlaneSubscription, SessionIoError> {
        self.primary
            .as_ref()
            .ok_or(SessionIoError::NoPrimaryDataPlane)?
            .subscribe_with_filter_confirmed(consumer, capacity_messages, filter)
            .map_err(Into::into)
    }

    /// Confirm shared-mode bytes synchronously. This is intended for worker/internal callers that
    /// may block until the transport actor finishes the physical write. Tauri/WebView commands must
    /// use [`SessionIo::send_async`] instead.
    pub fn send(&self, data: &[u8]) -> Result<(), SessionIoError> {
        self.primary
            .as_ref()
            .ok_or(SessionIoError::NoPrimaryDataPlane)?
            .write(data)
            .map_err(Into::into)
    }

    /// Confirm shared-mode bytes asynchronously. The returned future resolves only after the
    /// transport actor has executed the physical write, without blocking the Tauri command thread.
    pub async fn send_async(&self, data: Vec<u8>) -> Result<(), SessionIoError> {
        self.primary
            .as_ref()
            .ok_or(SessionIoError::NoPrimaryDataPlane)?
            .write_async(data)
            .await
            .map_err(Into::into)
    }

    fn encode_text(&self, data: &[u8]) -> Vec<u8> {
        if self.encoding.eq_ignore_ascii_case("utf-8") {
            data.to_vec()
        } else {
            transcode_utf8_to_encoding(data, &self.encoding).unwrap_or_else(|| data.to_vec())
        }
    }

    /// Encode UTF-8 application text using the session encoding and return the exact bytes after a
    /// confirmed synchronous write.
    pub fn send_text(&self, data: &[u8]) -> Result<Vec<u8>, SessionIoError> {
        let out = self.encode_text(data);
        self.send(&out)?;
        Ok(out)
    }

    /// Encode UTF-8 application text and asynchronously await the confirmed physical write. The
    /// exact encoded bytes are returned so frontend TX rendering/logging matches the wire payload.
    pub async fn send_text_async(&self, data: &[u8]) -> Result<Vec<u8>, SessionIoError> {
        let out = self.encode_text(data);
        self.send_async(out.clone()).await?;
        Ok(out)
    }

    pub fn send_to(&self, target: &str, data: &[u8]) -> Result<(), SessionIoError> {
        self.targeted
            .as_ref()
            .ok_or(SessionIoError::TargetedSendUnsupported)?
            .send_to(target, data)
    }

    pub fn send_to_text(&self, target: &str, data: &[u8]) -> Result<Vec<u8>, SessionIoError> {
        let out = self.encode_text(data);
        self.send_to(target, &out)?;
        Ok(out)
    }

    pub fn resize_terminal(&self, cols: u32, rows: u32) -> Result<(), SessionIoError> {
        self.primary
            .as_ref()
            .ok_or(SessionIoError::NoPrimaryDataPlane)?
            .resize_terminal(cols, rows)
            .map_err(Into::into)
    }

    pub async fn resize_terminal_async(&self, cols: u32, rows: u32) -> Result<(), SessionIoError> {
        self.primary
            .as_ref()
            .ok_or(SessionIoError::NoPrimaryDataPlane)?
            .resize_terminal_async(cols, rows)
            .await
            .map_err(Into::into)
    }

    /// Execute a protocol-neutral control-plane operation asynchronously on the transport actor.
    pub async fn control_async(
        &self,
        operation: impl Into<String>,
        payload: TransportControlRequest,
    ) -> Result<TransportControlResponse, TransportError> {
        self.primary
            .as_ref()
            .ok_or_else(|| {
                TransportError::unsupported("control", "session has no primary data plane")
            })?
            .control_async(operation, payload)
            .await
    }

    pub fn acquire_exclusive(
        &self,
        owner_name: impl Into<String>,
    ) -> Result<ExclusiveIo, SessionIoError> {
        self.primary
            .as_ref()
            .ok_or(SessionIoError::NoPrimaryDataPlane)?
            .acquire_exclusive(owner_name)
            .map_err(Into::into)
    }

    pub fn tx_bytes(&self) -> u64 {
        self.primary.as_ref().map_or(0, DataPlaneHandle::tx_bytes)
    }

    pub fn rx_bytes(&self) -> u64 {
        self.primary.as_ref().map_or(0, DataPlaneHandle::rx_bytes)
    }

    pub fn is_connected(&self) -> bool {
        self.primary
            .as_ref()
            .is_some_and(DataPlaneHandle::is_connected)
    }

    /// 该 Session 的数据面是否拥有终端几何能力（只有 PTY 类驱动支持）。
    ///
    /// 串口/网络等原始字节流没有终端尺寸可通知，调用方应据此跳过 `resize_terminal`
    /// 而不是把"不支持"当成错误上报。
    pub fn supports_terminal_control(&self) -> bool {
        self.primary
            .as_ref()
            .is_some_and(DataPlaneHandle::supports_terminal_control)
    }

    pub fn is_exclusive(&self) -> bool {
        self.primary
            .as_ref()
            .is_some_and(DataPlaneHandle::is_exclusive)
    }
}

struct DataPlaneAutomationRx {
    subscription: DataPlaneSubscription,
}

impl AutomationRx for DataPlaneAutomationRx {
    fn try_recv(&mut self) -> Result<AutomationRxEvent, mpsc::TryRecvError> {
        loop {
            match self.subscription.try_recv()? {
                DataPlaneEvent::Data { payload, .. } => {
                    return Ok(AutomationRxEvent::Data(payload.to_vec()));
                }
                DataPlaneEvent::Gap {
                    dropped_events,
                    dropped_bytes,
                    reason,
                    ..
                } => {
                    return Ok(AutomationRxEvent::Gap {
                        dropped_events,
                        dropped_bytes,
                        reason,
                    });
                }
                DataPlaneEvent::Tx { .. } => continue,
                DataPlaneEvent::Closed(_) => return Ok(AutomationRxEvent::Closed),
            }
        }
    }
}

impl AutomationIo for SessionIo {
    fn send(&self, data: &[u8]) -> Result<(), SessionIoError> {
        SessionIo::send(self, data)
    }

    fn send_text(&self, data: &[u8]) -> Result<Vec<u8>, SessionIoError> {
        SessionIo::send_text(self, data)
    }

    fn send_to(&self, target: &str, data: &[u8]) -> Result<(), SessionIoError> {
        SessionIo::send_to(self, target, data)
    }

    fn send_to_text(&self, target: &str, data: &[u8]) -> Result<Vec<u8>, SessionIoError> {
        SessionIo::send_to_text(self, target, data)
    }

    fn subscribe(&self, consumer: &str) -> Result<Box<dyn AutomationRx>, SessionIoError> {
        let primary = self
            .primary
            .as_ref()
            .ok_or(SessionIoError::NoPrimaryDataPlane)?;
        Ok(Box::new(DataPlaneAutomationRx {
            subscription: primary
                .subscribe_automation(consumer)
                .map_err(SessionIoError::from)?,
        }))
    }

    fn subscribe_with_barrier(
        &self,
        consumer: &str,
    ) -> Result<(Box<dyn AutomationRx>, SubscriptionBarrier), SessionIoError> {
        let primary = self
            .primary
            .as_ref()
            .ok_or(SessionIoError::NoPrimaryDataPlane)?;
        let (subscription, confirmation) = primary
            .subscribe_automation_confirmed_deferred(consumer)
            .map_err(SessionIoError::from)?;
        Ok((
            Box::new(DataPlaneAutomationRx { subscription }),
            SubscriptionBarrier::pending(confirmation),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::{
        BlockingByteStream, DataPlaneRuntime, ReadStatus, TransportError, TransportErrorKind,
    };
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    struct GatedScriptedStream {
        ready: Arc<AtomicBool>,
        reads: VecDeque<ReadStatus>,
    }

    impl BlockingByteStream for GatedScriptedStream {
        fn read(&mut self, buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            if !self.ready.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(1));
                return Ok(ReadStatus::Idle);
            }
            match self.reads.pop_front().unwrap_or(ReadStatus::Idle) {
                ReadStatus::Data(n) => {
                    for (index, byte) in buf.iter_mut().take(n).enumerate() {
                        *byte = index as u8 + 1;
                    }
                    Ok(ReadStatus::Data(n))
                }
                other => Ok(other),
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

    fn recv_automation_event(rx: &mut dyn AutomationRx) -> AutomationRxEvent {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            match rx.try_recv() {
                Ok(event) => return event,
                Err(mpsc::TryRecvError::Empty) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("automation RX ended before the expected event: {error}"),
            }
        }
    }

    #[test]
    fn automation_rx_forwards_gap_discontinuity_before_later_data() {
        let ready = Arc::new(AtomicBool::new(false));
        let runtime = DataPlaneRuntime::spawn(Box::new(GatedScriptedStream {
            ready: ready.clone(),
            reads: VecDeque::from([
                ReadStatus::Gap {
                    dropped_events: 2,
                    dropped_bytes: 5,
                    reason: "network_aggregate_backpressure",
                },
                ReadStatus::Data(3),
            ]),
        }));
        let io = SessionIo::new(Some(runtime.handle.clone()), None, "utf-8");
        let (mut rx, barrier) = io
            .subscribe_with_barrier("script:test")
            .expect("automation subscription");
        barrier.wait().expect("subscription installed");
        // Only start the scripted reads after the subscription is live, so the gap travels as a
        // live Gap event with its original reason instead of a startup-buffer summary.
        ready.store(true, Ordering::Release);

        match recv_automation_event(rx.as_mut()) {
            AutomationRxEvent::Gap {
                dropped_events,
                dropped_bytes,
                reason,
            } => {
                assert_eq!((dropped_events, dropped_bytes), (2, 5));
                assert_eq!(reason, "network_aggregate_backpressure");
            }
            AutomationRxEvent::Data(_) | AutomationRxEvent::Closed => {
                panic!("gap must surface before later automation data")
            }
        }
        match recv_automation_event(rx.as_mut()) {
            AutomationRxEvent::Data(payload) => assert_eq!(payload, vec![1, 2, 3]),
            AutomationRxEvent::Gap { .. } | AutomationRxEvent::Closed => {
                panic!("expected post-gap data event")
            }
        }
        drop(rx);
        runtime.join();
    }

    #[test]
    fn transport_send_error_does_not_duplicate_frontend_context() {
        let error: SessionIoError = TransportError::new(
            TransportErrorKind::RemoteClosed,
            "write",
            "transport runtime is closed",
        )
        .into();

        assert_eq!(error.to_string(), "write: transport runtime is closed");
        assert!(!error.to_string().starts_with("发送失败:"));
    }
}
