use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};

use crate::session::{DisconnectInfo, RuntimeIdentity};
use crate::transport::{
    DataPlaneEvent, DataPlaneHandle, DataPlaneRuntime, DataPlaneSubscriptionEnd, TransportError,
};

/// Owns one live DataPlane actor plus the session-facing receive pump.
///
/// The store keeps this owner instead of separate write channels, cancellation senders and
/// sync/async task variants. All consumers clone `DataPlaneHandle` or create subscriptions.
pub struct SessionDataPlane {
    identity: RuntimeIdentity,
    runtime: Option<DataPlaneRuntime>,
    pending_driver: Option<Box<dyn crate::transport::BlockingByteStream>>,
    handle: DataPlaneHandle,
    event_thread: Option<std::thread::JoinHandle<()>>,
    shutdown_requested: Arc<AtomicBool>,
    activation_tx: mpsc::Sender<()>,
    activated: Arc<AtomicBool>,
}

impl SessionDataPlane {
    /// Create the receive pump in a paused state. The transport subscription is already
    /// installed, so early data/close events queue until `activate()` releases the registration
    /// barrier. Callers can therefore publish SessionStore state before callbacks observe it.
    pub fn attach_paused(
        runtime: DataPlaneRuntime,
        identity: RuntimeIdentity,
        on_data: Box<dyn Fn(RuntimeIdentity, Vec<u8>) + Send + 'static>,
        on_disconnect: Box<dyn Fn(RuntimeIdentity, DisconnectInfo) + Send + 'static>,
    ) -> Result<Self, TransportError> {
        let handle = runtime.handle.clone();
        let subscription =
            handle.subscribe(format!("session:{}:presentation", identity.session_id))?;
        let event_identity = identity.clone();
        let shutdown_requested = Arc::new(AtomicBool::new(false));
        let event_shutdown_requested = shutdown_requested.clone();
        let (activation_tx, activation_rx) = mpsc::channel::<()>();
        let activated = Arc::new(AtomicBool::new(false));
        let event_thread = std::thread::Builder::new()
            .name(format!("session-data-{}", identity.session_id))
            .spawn(move || {
                if activation_rx.recv().is_err() || event_shutdown_requested.load(Ordering::Acquire)
                {
                    return;
                }
                loop {
                    if event_shutdown_requested.load(Ordering::Acquire) {
                        break;
                    }
                    match subscription.recv() {
                        Ok(DataPlaneEvent::Data { payload, .. }) => {
                            on_data(event_identity.clone(), payload.to_vec())
                        }
                        Ok(DataPlaneEvent::Tx { .. } | DataPlaneEvent::Gap { .. }) => {}
                        Ok(DataPlaneEvent::Closed(info)) => {
                            if !event_shutdown_requested.load(Ordering::Acquire) {
                                on_disconnect(event_identity.clone(), info.into());
                            }
                            break;
                        }
                        Err(_) => {
                            if !event_shutdown_requested.load(Ordering::Acquire) {
                                // The subscription carries the real reason it ended. Saying
                                // "transport runtime stopped unexpectedly" is wrong when the
                                // actor is alive but detached this consumer for backlog: the
                                // presentation path deliberately never drops bytes, so an
                                // overflow has to surface as an explicit, explainable close.
                                let reason = match subscription.disconnect_reason() {
                                    Some(DataPlaneSubscriptionEnd::BacklogExceeded {
                                        capacity_messages,
                                        ..
                                    }) => format!(
                                        "presentation backlog exceeded ({capacity_messages} messages); the consumer stopped draining and was detached"
                                    ),
                                    Some(DataPlaneSubscriptionEnd::RuntimeStopped) | None => {
                                        "transport runtime stopped unexpectedly".to_string()
                                    }
                                };
                                on_disconnect(event_identity.clone(), DisconnectInfo::io_error(reason));
                            }
                            break;
                        }
                    }
                }
            })
            .map_err(|error| TransportError::io("session_data_pump", error))?;
        Ok(Self {
            identity,
            runtime: Some(runtime),
            pending_driver: None,
            handle,
            event_thread: Some(event_thread),
            shutdown_requested,
            activation_tx,
            activated,
        })
    }

    /// Convenience path for owners that do not need a registration barrier.
    pub fn attach(
        runtime: DataPlaneRuntime,
        identity: RuntimeIdentity,
        on_data: Box<dyn Fn(RuntimeIdentity, Vec<u8>) + Send + 'static>,
        on_disconnect: Box<dyn Fn(RuntimeIdentity, DisconnectInfo) + Send + 'static>,
    ) -> Result<Self, TransportError> {
        let owner = Self::attach_paused(runtime, identity, on_data, on_disconnect)?;
        owner.activate();
        Ok(owner)
    }

    /// Release the registration barrier. All fallible setup completed in `attach_paused`, so
    /// activation is intentionally idempotent and infallible.
    pub fn activate(&self) {
        if self.activated.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = self.activation_tx.send(());
    }

    pub fn handle(&self) -> &DataPlaneHandle {
        &self.handle
    }

    pub fn identity(&self) -> &RuntimeIdentity {
        &self.identity
    }

    /// Request resource shutdown without joining the receive callback thread. The request is
    /// idempotent so cleanup paths cannot repeatedly enqueue shutdown while the actor is already
    /// exiting.
    pub fn request_shutdown(&self) -> Result<(), TransportError> {
        if self.shutdown_requested.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        // Wake a pump that may still be waiting for publication. It sees shutdown intent and
        // exits without emitting a synthetic disconnect.
        self.activate();
        self.handle.shutdown()
    }

    fn join_runtime_actor(&mut self) -> Result<(), TransportError> {
        if let Some(mut runtime) = self.runtime.take() {
            if let Some(thread) = runtime.take_thread() {
                if thread.thread().id() != std::thread::current().id() {
                    if let Ok(Some((driver, error))) = thread.join() {
                        self.pending_driver = Some(driver);
                        return Err(error);
                    }
                }
            }
        }
        Ok(())
    }

    /// Deterministic cleanup for callers that are outside the SessionStore lock.
    pub fn shutdown(&mut self) -> Result<(), TransportError> {
        if let Some(driver) = self.pending_driver.as_mut() {
            driver.shutdown()?;
            self.pending_driver = None;
            return Ok(());
        }
        let result = self.request_shutdown();
        let joined = self.join_runtime_actor();
        if let Some(thread) = self.event_thread.take() {
            if thread.thread().id() != std::thread::current().id() {
                let _ = thread.join();
            }
        }
        result.and(joined)
    }
}

impl Drop for SessionDataPlane {
    fn drop(&mut self) {
        // SessionDataPlane is commonly dropped while SessionStore is locked. Never wait for the
        // event/callback thread here because that callback may need the same lock. The transport
        // actor itself does not call SessionStore, so waiting for that owner thread is safe and
        // ensures the physical driver has actually left its runtime before resources are discarded.
        if let Err(error) = self.request_shutdown() {
            log::error!("{error}");
        }
        if let Err(error) = self.join_runtime_actor() {
            log::error!("{error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::{BlockingByteStream, ReadStatus};
    use std::sync::mpsc;
    use std::time::Duration;

    struct PanicAfterGate {
        panic_now: std::sync::Arc<AtomicBool>,
        fail_shutdown: bool,
    }

    impl BlockingByteStream for PanicAfterGate {
        fn read(&mut self, _buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            if self.panic_now.load(Ordering::Acquire) {
                panic!("intentional transport actor panic");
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
            if self.fail_shutdown {
                return Err(TransportError::busy("shutdown", "driver refused shutdown"));
            }
            Ok(())
        }
    }

    #[test]
    fn explicit_shutdown_surfaces_driver_error_after_joining() {
        let runtime = DataPlaneRuntime::spawn(Box::new(PanicAfterGate {
            panic_now: Arc::new(AtomicBool::new(false)),
            fail_shutdown: true,
        }));
        let mut owner = SessionDataPlane::attach_paused(
            runtime,
            RuntimeIdentity {
                session_id: "failed-shutdown".into(),
                runtime_id: crate::session::RuntimeId(1),
            },
            Box::new(|_, _| {}),
            Box::new(|_, _| {}),
        )
        .unwrap();
        assert_eq!(owner.shutdown().unwrap_err().operation, "shutdown");
        assert!(owner.runtime.is_none() && owner.event_thread.is_none());
        assert_eq!(owner.shutdown().unwrap_err().operation, "shutdown");
    }

    #[test]
    fn paused_attachment_defers_disconnect_until_activation() {
        let panic_now = std::sync::Arc::new(AtomicBool::new(false));
        let runtime = DataPlaneRuntime::spawn(Box::new(PanicAfterGate {
            panic_now: panic_now.clone(),
            fail_shutdown: false,
        }));
        let (disconnect_tx, disconnect_rx) = mpsc::channel();
        let mut owner = SessionDataPlane::attach_paused(
            runtime,
            RuntimeIdentity {
                session_id: "paused-session".into(),
                runtime_id: crate::session::RuntimeId(1),
            },
            Box::new(|_, _| {}),
            Box::new(move |_, info| {
                let _ = disconnect_tx.send(info);
            }),
        )
        .unwrap();

        panic_now.store(true, Ordering::Release);
        std::thread::sleep(Duration::from_millis(25));
        assert!(disconnect_rx.try_recv().is_err());

        owner.activate();
        let info = disconnect_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("queued disconnect should surface after activation");
        assert_eq!(info.reason, "transport runtime stopped unexpectedly");
        owner.shutdown().unwrap();
    }

    #[test]
    fn unexpected_transport_actor_exit_surfaces_disconnect_and_clears_connected_state() {
        let panic_now = std::sync::Arc::new(AtomicBool::new(false));
        let runtime = DataPlaneRuntime::spawn(Box::new(PanicAfterGate {
            panic_now: panic_now.clone(),
            fail_shutdown: false,
        }));
        let (disconnect_tx, disconnect_rx) = mpsc::channel();
        let mut owner = SessionDataPlane::attach(
            runtime,
            RuntimeIdentity {
                session_id: "test-session".into(),
                runtime_id: crate::session::RuntimeId(1),
            },
            Box::new(|_, _| {}),
            Box::new(move |_, info| {
                let _ = disconnect_tx.send(info);
            }),
        )
        .unwrap();

        panic_now.store(true, Ordering::Release);
        let info = disconnect_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("unexpected actor exit should become a disconnect");
        assert_eq!(info.reason, "transport runtime stopped unexpectedly");
        assert!(!owner.handle().is_connected());

        owner.shutdown().unwrap();
    }
}
