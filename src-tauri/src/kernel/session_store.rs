//! 会话存储
//!
//! SessionStore owns user-visible session lifecycle. Physical I/O resources are owned by
//! `SessionDataPlane`; callers interact through `SessionIo` capabilities.

use crate::kernel::file_transfer::FileTransfer;
use crate::kernel::plugin_adapter::{
    ProtocolConnection, SessionAttach, SessionChannelFactory, SessionService,
};
use crate::kernel::script_engine::{ScriptCleanup, ScriptRuntime};
use crate::session::{
    AutomationIo, DisconnectInfo, RuntimeId, RuntimeIdentity, SessionDataPlane, SessionIo,
};
use crate::transfer::scheduler::TransferScheduler;
use serde::Serialize;
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use ts_rs::TS;

pub type TabId = String;

/// 会话状态
#[derive(Debug, Clone, PartialEq)]
pub enum SessionState {
    Disconnected,
    Connecting,
    Connected,
}

/// Deferred child cleanup. The DataPlane owner is moved out while SessionStore is locked and
/// joined only after the caller releases that lock.
///
/// Cleanup is re-entrant: a step that panics leaves its resource owned here so a later retry can
/// try again instead of silently detaching it.
pub struct SubConnectionCleanup {
    channel_id: String,
    data_plane: Option<SessionDataPlane>,
    script: Option<ScriptCleanup>,
}

impl SubConnectionCleanup {
    pub fn join(mut self) {
        if let Err(error) = self.run() {
            log::error!("{error}");
        }
    }

    /// Run (or retry) the blocking child cleanup. A panicking data-plane shutdown keeps the owner
    /// for another attempt; a panicking script worker is consumed by its join and reported.
    fn run(&mut self) -> Result<(), String> {
        let mut errors = Vec::new();
        if let Some(data_plane) = self.data_plane.as_mut() {
            match catch_unwind(AssertUnwindSafe(|| data_plane.shutdown())) {
                Ok(Err(error)) => errors.push(error.to_string()),
                Ok(Ok(())) => {
                    self.data_plane = None;
                    log::debug!("子连接 DataPlane 已清理: {}", self.channel_id);
                }
                Err(payload) => errors.push(format!(
                    "子连接 {} DataPlane 清理 panic: {}",
                    self.channel_id,
                    panic_payload_message(payload)
                )),
            }
        }
        if let Some(script) = self.script.take() {
            let channel_id = self.channel_id.clone();
            if let Err(payload) = catch_unwind(AssertUnwindSafe(move || script.join())) {
                errors.push(format!(
                    "子连接 {channel_id} 脚本清理 panic: {}",
                    panic_payload_message(payload)
                ));
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }

    fn is_complete(&self) -> bool {
        self.data_plane.is_none() && self.script.is_none()
    }
}

fn panic_payload_message(payload: Box<dyn std::any::Any + Send>) -> String {
    if let Some(message) = payload.downcast_ref::<&str>() {
        (*message).to_string()
    } else if let Some(message) = payload.downcast_ref::<String>() {
        message.clone()
    } else {
        "unknown panic payload".to_string()
    }
}

/// Blocking portion of a session cleanup, shared between the async `finish` path and synchronous
/// test/lifecycle paths. Every step is idempotent or retains its resource on panic, so `run` can
/// be called again after a failure until it reports success.
struct BlockingCleanup {
    children: Vec<SubConnectionCleanup>,
    data_plane: Option<SessionDataPlane>,
    script: Option<ScriptCleanup>,
    service: Option<Arc<dyn SessionService>>,
    attachment: Option<Arc<dyn SessionAttach>>,
    teardown_delay: Duration,
    teardown_delay_done: bool,
}

impl BlockingCleanup {
    fn run(&mut self, identity: &RuntimeIdentity) -> Result<(), String> {
        let mut errors = Vec::new();
        for child in self.children.iter_mut() {
            if let Err(error) = child.run() {
                errors.push(error);
            }
        }
        self.children.retain(|child| !child.is_complete());
        // Give protocol services a chance to stop consumers (virtual-port pump/actors) while
        // the DataPlane subscription is still healthy. Otherwise DataPlane shutdown reports
        // `Disconnected`/`Closed` to a bridge that has no shutdown intent yet, and the bridge
        // turns an ordinary disconnect into a Fatal error + `virtual-port-failed` event.
        if let Some(service) = self.service.as_ref() {
            match catch_unwind(AssertUnwindSafe(|| service.prepare_data_plane_shutdown())) {
                Ok(()) => {}
                Err(payload) => errors.push(format!(
                    "会话 {} 数据面前置清理 panic: {}",
                    identity.session_id,
                    panic_payload_message(payload)
                )),
            }
        }
        if let Some(data_plane) = self.data_plane.as_mut() {
            match catch_unwind(AssertUnwindSafe(|| data_plane.shutdown())) {
                Ok(Ok(())) => self.data_plane = None,
                Ok(Err(error)) => errors.push(error.to_string()),
                Err(payload) => errors.push(format!(
                    "会话 {} DataPlane 清理 panic: {}",
                    identity.session_id,
                    panic_payload_message(payload)
                )),
            }
        }
        if let Some(script) = self.script.take() {
            let session_id = identity.session_id.clone();
            if let Err(payload) = catch_unwind(AssertUnwindSafe(move || script.join())) {
                errors.push(format!(
                    "会话 {session_id} 脚本清理 panic: {}",
                    panic_payload_message(payload)
                ));
            }
        }
        if !self.teardown_delay.is_zero() && !self.teardown_delay_done {
            std::thread::sleep(self.teardown_delay);
            self.teardown_delay_done = true;
        }
        if let Some(service) = self.service.as_ref() {
            match catch_unwind(AssertUnwindSafe(|| service.try_shutdown())) {
                Ok(Ok(())) => self.service = None,
                Ok(Err(error)) => errors.push(error),
                Err(payload) => errors.push(format!(
                    "会话 {} 服务关闭 panic: {}",
                    identity.session_id,
                    panic_payload_message(payload)
                )),
            }
        }
        if let Some(attachment) = self.attachment.as_ref() {
            match catch_unwind(AssertUnwindSafe(|| {
                attachment.on_detached(&identity.session_id)
            })) {
                Ok(()) => self.attachment = None,
                Err(payload) => errors.push(format!(
                    "会话 {} detach 清理 panic: {}",
                    identity.session_id,
                    panic_payload_message(payload)
                )),
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }
}

/// How long the exit/disconnect cleanup waits for one detached transfer task before reporting an
/// incomplete cleanup. The task handle is retained for a retry, never silently detached.
const DEFAULT_TRANSFER_JOIN_TIMEOUT: Duration = Duration::from_secs(5);

/// A cleanup that was detached from SessionStore but has not completed yet. Failed cleanup
/// attempts remain owned by the store so the next exit call can retry them before reporting
/// success.
pub struct PendingExitCleanup {
    cleanup: SessionCleanup,
    attempts: u32,
    last_error: Option<String>,
}

impl PendingExitCleanup {
    pub fn new(cleanup: SessionCleanup) -> Self {
        Self {
            cleanup,
            attempts: 0,
            last_error: None,
        }
    }

    pub fn session_id(&self) -> &str {
        &self.cleanup.identity.session_id
    }

    pub fn attempts(&self) -> u32 {
        self.attempts
    }

    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    pub fn into_cleanup(self) -> SessionCleanup {
        self.cleanup
    }

    /// Attempt the pending cleanup again. Success is reported only when every detached resource
    /// has actually finished; otherwise the remaining handles stay in `self` for the next call.
    pub async fn attempt(&mut self) -> Result<(), String> {
        self.attempts = self.attempts.saturating_add(1);
        let result = self.cleanup.finish_retryable().await;
        match &result {
            Ok(()) => self.last_error = None,
            Err(error) => self.last_error = Some(error.clone()),
        }
        result
    }
}

/// A running entry owns its resources in the task. A failed entry hands them back
/// to the next ordered shutdown. Cleanup owners hold only a weak back-reference.
#[derive(Default)]
struct BackgroundCleanups {
    running: HashSet<RuntimeIdentity>,
    failed: Vec<PendingExitCleanup>,
}

/// Runtime resources detached atomically from the SessionStore. Shutdown and joins must run
/// after releasing its lock; protocol-owned resources remain opaque capabilities here.
///
/// `finish`/`finish_retryable` are re-entrant: a failed attempt (a transfer join timeout or a
/// panicking service/data-plane shutdown) keeps the unfinished resources inside this owner so a
/// later call can retry them instead of reporting success early.
#[must_use = "Session cleanup must be awaited or scheduled outside the SessionStore lock"]
pub struct SessionCleanup {
    background: std::sync::Weak<Mutex<BackgroundCleanups>>,
    identity: RuntimeIdentity,
    blocking: Option<Arc<Mutex<BlockingCleanup>>>,
    transfers: Vec<tokio::task::JoinHandle<()>>,
    transfer_join_timeout: Duration,
}

impl SessionCleanup {
    pub fn identity(&self) -> &RuntimeIdentity {
        &self.identity
    }

    /// Run detached teardown synchronously. Only tests drive the cleanup owner this way; production
    /// paths use the retryable async `finish_retryable`/`schedule` contract.
    #[cfg(test)]
    pub(crate) fn join_resources(mut self) {
        if let Some(blocking) = self.blocking.take() {
            let mut guard = blocking
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Err(error) = guard.run(&self.identity) {
                log::error!("{error}");
            }
        }
    }

    /// Attempt the whole cleanup, retaining any unfinished resource for a later retry.
    pub async fn finish_retryable(&mut self) -> Result<(), String> {
        let mut errors = Vec::new();
        if let Some(blocking) = self.blocking.clone() {
            let identity = self.identity.clone();
            let joined = tauri::async_runtime::spawn_blocking(move || {
                let mut guard = blocking
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.run(&identity)
            })
            .await;
            match joined {
                Ok(Ok(())) => self.blocking = None,
                Ok(Err(error)) => errors.push(error),
                // The blocking worker itself was cancelled or panicked. The shared state is still
                // owned here, so a retry keeps working through whatever remains.
                Err(error) => errors.push(format!("等待会话资源清理失败: {error}")),
            }
        }
        let handles = std::mem::take(&mut self.transfers);
        let mut remaining = Vec::new();
        for mut task in handles {
            match tokio::time::timeout(self.transfer_join_timeout, &mut task).await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    log::error!(
                        "传输 task 异常结束 (session: {}): {error}",
                        self.identity.session_id
                    );
                }
                Err(_) => {
                    errors.push(format!(
                        "传输 task join 超时 (session: {}); 清理保持待重试",
                        self.identity.session_id
                    ));
                    // Keep the handle so the task is never silently detached. A retry awaits the
                    // same handle again instead of reporting a cleanup that has not completed.
                    remaining.push(task);
                }
            }
        }
        self.transfers = remaining;
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }

    /// Consume this cleanup and finish it. Prefer `finish_retryable` when the caller must keep
    /// unfinished resources (for example a failed disconnect/exit) for a later retry.
    pub async fn finish(mut self) -> Result<(), String> {
        self.finish_retryable().await
    }

    /// For synchronous lifecycle callbacks; the scheduled task owns all detached resources.
    pub fn schedule(self) {
        let identity = self.identity.clone();
        let background = self.background.clone();
        if let Some(owner) = background.upgrade() {
            owner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .running
                .insert(identity.clone());
        }
        tauri::async_runtime::spawn(async move {
            let mut pending = PendingExitCleanup::new(self);
            while let Err(error) = pending.attempt().await {
                if pending.attempts() >= 3 {
                    log::error!("后台会话清理等待退出重试: {error}");
                    break;
                }
                log::warn!("后台会话清理未完成，将重试: {error}");
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            if let Some(owner) = background.upgrade() {
                let mut state = owner.lock().unwrap_or_else(|e| e.into_inner());
                state.running.remove(&identity);
                if pending.last_error().is_some() {
                    state.failed.push(pending);
                }
            }
        });
    }

    #[cfg(test)]
    pub(crate) fn set_transfer_join_timeout(&mut self, timeout: Duration) {
        self.transfer_join_timeout = timeout;
    }
}

#[allow(unused_imports)]
pub use stats::SessionStats;

// ── Runtime guard summary (D24/D25/D51) ─────────────────────────────
//
// Read-only, in-memory view of unfinished runtime activity used by the disconnect and exit
// preflight surfaces. It is derived on demand from the live SessionStore handles; nothing here is
// persisted, written to the Session Library, or emits a library event.

/// One kind of unfinished activity owned by a root instance.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct RuntimeGuardActivity {
    /// Stable kind token: `"transfer"`, `"script"`, `"journald"`, `"modbus_watch"`,
    /// `"trdp_capture"`, `"iperf_client"`, `"sftp_save"` or `"evidence_capture"`. Clients localize
    /// the label themselves.
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    pub count: usize,
}

/// Root-level activity summary. Children never appear as roots; their running scripts roll up
/// into the owning root's `runningScripts`/activities and their count is `childCount`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct RuntimeGuardRoot {
    pub session_id: String,
    pub runtime_id: RuntimeId,
    pub name: String,
    pub plugin_id: String,
    /// Saved asset link (`None`/null for temporary instances or detached live instances).
    pub saved_session_id: Option<String>,
    /// `"connected"` for a live root (`Connected`/`Connecting`), `"disconnected"` for a closed
    /// handle that still owns unfinished activity.
    pub state: String,
    pub transfer_active: bool,
    pub pending_transfer_count: usize,
    pub running_scripts: usize,
    pub child_count: usize,
    pub activities: Vec<RuntimeGuardActivity>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub draining: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct RuntimeGuardSummary {
    /// Listed roots whose state is `"connected"` (live root sessions).
    pub active_root_count: usize,
    /// Sum of pending transfers, running scripts and other registered plugin activities across
    /// the listed roots. Non-terminal usage holders are deliberately not counted as active work.
    pub active_task_count: usize,
    /// Monotonic revision of guard-visible runtime state (live roots, child channels, active work
    /// and pending cleanup state). Confirmation commands return this revision as the guard token;
    /// any guard-visible change after the summary makes the token stale so new work is never
    /// silently stopped by a confirmation of the previous snapshot. Usage-holder acquire/release
    /// does not change the summary and therefore does not bump this revision.
    #[ts(type = "number")]
    pub guard_revision: u64,
    pub roots: Vec<RuntimeGuardRoot>,
}

/// Opaque lease for one registered long-running activity (journald, Modbus watch, TRDP capture).
/// The lease is released when the task stops or its owning runtime closes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ActivityLease(pub u64);

/// Opaque lease for one non-terminal runtime user that keeps its root alive (for example an
/// open SFTP browser or a running session data log). Usage holders are deliberately separate from
/// work leases and from the activity ledger: closing the last terminal must keep the root for a
/// holder, but an explicit disconnect/exit is not a work-loss confirmation for a view or log.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct UsageHolderLease(pub u64);

struct RegisteredUsageHolder {
    root_session_id: String,
    runtime_id: RuntimeId,
    kind: String,
    label: Option<String>,
}

struct RegisteredActivity {
    root_session_id: String,
    runtime_id: RuntimeId,
    kind: String,
    label: Option<String>,
    cancel: Option<Arc<dyn Fn() + Send + Sync>>,
    done: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
}

impl RegisteredActivity {
    fn is_done(&self) -> bool {
        self.done.as_ref().is_some_and(|done| done())
    }
}

/// A root or cleanup step that failed during the exit shutdown. Cleanup failures are reported in
/// the command result instead of aborting the remaining teardown.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct ShutdownFailure {
    pub session_id: String,
    pub message: String,
}

/// Resources detached under the store lock by [`SessionStore::shutdown_all_sessions`].
///
/// `cleanups` own every detached data plane/script/transfer/service and MUST be completed
/// (`finish().await` or `join_resources()`) only after the store lock has been released.
pub struct ShutdownAllOutcome {
    pub closed_roots: usize,
    pub cleanups: Vec<SessionCleanup>,
    pub failed: Vec<ShutdownFailure>,
}

/// Number of running scripts for one root: the root's own script plus every child channel script
/// that has not finished yet.
fn count_running_scripts(
    root_running: bool,
    child_running: impl IntoIterator<Item = bool>,
) -> usize {
    usize::from(root_running) + child_running.into_iter().filter(|running| *running).count()
}

fn script_is_running(script: Option<&ScriptRuntime>) -> bool {
    script.is_some_and(|script| !script.is_finished())
}

/// Aggregate pending transfer tasks and running scripts into stable activity entries. Entries are
/// ordered transfers first, then scripts, and omitted when their count is zero.
fn build_guard_activities(
    pending_transfers: usize,
    running_scripts: usize,
) -> Vec<RuntimeGuardActivity> {
    let mut activities = Vec::new();
    if pending_transfers > 0 {
        activities.push(RuntimeGuardActivity {
            kind: "transfer".to_string(),
            label: None,
            count: pending_transfers,
        });
    }
    if running_scripts > 0 {
        activities.push(RuntimeGuardActivity {
            kind: "script".to_string(),
            label: None,
            count: running_scripts,
        });
    }
    activities
}

/// Maximum number of live terminal child channels per root instance.
pub(crate) const MAX_ACTIVE_TERMINAL_CHANNELS: usize = 32;

/// Why a requested terminal channel slot could not be allocated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TerminalChannelSlotError {
    /// The explicit Workspace-owned slot is already occupied by a child (including a disconnected
    /// retained channel that has not been removed yet).
    Duplicate(u32),
    /// The slot space cannot represent another channel.
    Exhausted,
}

/// Resolve the logical channel slot of a terminal child. Keep this pure rule beside the atomic
/// admission below so restore materialization and new channels cannot disagree about gaps,
/// explicit slots or the next auto-allocation.
pub(crate) fn allocate_terminal_channel_slot(
    requested_channel_index: Option<u32>,
    next_child_index: u32,
    used_slots: &[u32],
) -> Result<(u32, u32), TerminalChannelSlotError> {
    let next_after_used = used_slots
        .iter()
        .filter_map(|slot| slot.checked_add(1))
        .max()
        .unwrap_or(0);
    match requested_channel_index {
        Some(slot) => {
            if used_slots.contains(&slot) {
                return Err(TerminalChannelSlotError::Duplicate(slot));
            }
            let next = slot
                .checked_add(1)
                .ok_or(TerminalChannelSlotError::Exhausted)?;
            Ok((slot, next_child_index.max(next).max(next_after_used)))
        }
        None => {
            let mut slot = next_child_index.max(next_after_used);
            while used_slots.contains(&slot) {
                slot = slot
                    .checked_add(1)
                    .ok_or(TerminalChannelSlotError::Exhausted)?;
            }
            let next = slot
                .checked_add(1)
                .ok_or(TerminalChannelSlotError::Exhausted)?;
            Ok((slot, next))
        }
    }
}

/// 通用子连接句柄。
///
/// 每个子连接有独立的 DataPlane、SessionIo 和统计信息。协议可以决定它是否作为
/// Workspace 中的独立可见项，但协议地址、peer 元数据等领域信息由插件运行时自行持有。
pub struct SubConnection {
    published: bool,
    pub runtime_id: RuntimeId,
    pub id: TabId,
    pub name: String,
    pub data_plane: Option<SessionDataPlane>,
    pub io: Arc<SessionIo>,
    pub state: SessionState,
    pub connected_at: Option<u64>,
    pub stats_cancel_flag: Option<Arc<AtomicBool>>,
    pub channel_index: u32,
    pub elevated: bool,
    pub retain_terminal: bool,
    pub script: Option<ScriptRuntime>,
    pub visible_in_workspace: bool,
}

pub struct ActiveSessionHandle {
    published: bool,
    pub runtime_id: RuntimeId,
    pub id: TabId,
    pub name: String,
    pub data_plane: Option<SessionDataPlane>,
    pub io: Option<Arc<SessionIo>>,
    /// Protocol-neutral SendBar/script capability. For ordinary streams this is the same SessionIo;
    /// multiplexed container plugins may provide an independent implementation.
    pub automation_io: Option<Arc<dyn AutomationIo>>,
    pub state: SessionState,
    pub plugin_id: String,
    /// Saved Session Library identity this running instance was created from.
    ///
    /// `None` for temporary instances and for instances whose saved asset has been deleted
    /// (`detach_saved_session` turns live instances into temporary ones without closing them).
    pub saved_session_id: Option<String>,
    /// Plugin-owned engineering definition captured for this instance (for example the TRDP
    /// workspace or the Modbus watch/server initial model). It is a runtime snapshot, not the
    /// authoritative Session Library row; temporary instances only ever have this in-memory copy.
    pub definition: serde_json::Value,
    /// Revision of `definition` captured at connect time; `0` when no definition exists.
    pub definition_revision: u64,
    pub endpoint: String,
    pub params: serde_json::Value,
    pub connected_at: Option<u64>,
    pub stats_cancel_flag: Option<Arc<AtomicBool>>,
    pub transfer_enabled: bool,
    pub transfer_protocol: Option<String>,
    pub send_bar_enabled: bool,
    pub script: Option<ScriptRuntime>,
    pub service: Option<Arc<dyn SessionService>>,
    pub file_transfer: Option<Arc<dyn FileTransfer>>,
    pub attachment: Option<Arc<dyn SessionAttach>>,
    pub channel_factory: Option<Arc<dyn SessionChannelFactory>>,
    pub transfer_scheduler: TransferScheduler,
    pub transfer_tasks: Vec<tokio::task::JoinHandle<()>>,
    pub teardown_delay: Duration,
    pub sub_connections: Vec<SubConnection>,
    pub next_child_index: u32,
}

impl SubConnection {
    pub fn new(
        id: TabId,
        name: String,
        data_plane: SessionDataPlane,
        io: Arc<SessionIo>,
        channel_index: u32,
        elevated: bool,
    ) -> Self {
        Self {
            runtime_id: data_plane.identity().runtime_id,
            published: false,
            id,
            name,
            data_plane: Some(data_plane),
            io,
            state: SessionState::Connected,
            connected_at: None,
            stats_cancel_flag: None,
            channel_index,
            elevated,
            retain_terminal: false,
            script: None,
            visible_in_workspace: true,
        }
    }

    /// 创建不直接显示为 Workspace tab 的通用后台子连接。
    pub fn background(
        id: TabId,
        name: String,
        data_plane: SessionDataPlane,
        io: Arc<SessionIo>,
        channel_index: u32,
    ) -> Self {
        let mut child = Self::new(id, name, data_plane, io, channel_index, false);
        child.visible_in_workspace = false;
        child
    }
}

/// Successful atomic admission of a terminal child channel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalSubAdmission {
    pub channel_index: u32,
    pub name: String,
}

/// The caller keeps ownership of the built sub-connection when admission is rejected, so it can
/// drop/shut it down after releasing the SessionStore lock.
pub struct TerminalSubAdmissionError {
    pub code: &'static str,
    pub message: String,
    pub sub: Box<SubConnection>,
    pub param: Option<(&'static str, String)>,
}

impl std::fmt::Debug for TerminalSubAdmissionError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("TerminalSubAdmissionError")
            .field("code", &self.code)
            .field("message", &self.message)
            .field("param", &self.param)
            .finish_non_exhaustive()
    }
}

impl Drop for ActiveSessionHandle {
    fn drop(&mut self) {
        if let Some(attachment) = self.attachment.take() {
            attachment.on_detached(&self.id);
        }
        if let Some(service) = self.service.take() {
            std::thread::spawn(move || service.shutdown());
        }
        self.file_transfer = None;
        self.channel_factory = None;
        self.transfer_scheduler.cancel_for_shutdown();
        if let Some(flag) = &self.stats_cancel_flag {
            flag.store(true, Ordering::SeqCst);
        }
        if let Some(script) = &self.script {
            script.cancel();
        }
        if let Some(data_plane) = &self.data_plane {
            if let Err(error) = data_plane.request_shutdown() {
                log::error!("{error}");
            }
        }
        for sub in &mut self.sub_connections {
            if let Some(flag) = &sub.stats_cancel_flag {
                flag.store(true, Ordering::SeqCst);
            }
            if let Some(data_plane) = &sub.data_plane {
                if let Err(error) = data_plane.request_shutdown() {
                    log::error!("{error}");
                }
            }
            if let Some(script) = &sub.script {
                script.cancel();
            }
        }
    }
}

/// 会话存储
pub struct SessionStore {
    next_runtime_id: u64,
    sessions: HashMap<TabId, ActiveSessionHandle>,
    /// Saved-asset metadata prepared for the next `create_*` call, keyed by runtime SessionId.
    ///
    /// Connectors keep their existing option structs. The command/application layer records the
    /// saved-asset link and captured definition here before invoking a connector; `create_*`
    /// consumes the entry for the resulting runtime instance. Entries are removed by `create_*`
    /// or explicitly with `clear_pending_instance_source` when a connect attempt fails.
    pending_instance_sources: PendingInstanceSource,
    /// Credential generations captured by an in-flight connect resolution. They are protected
    /// from rotation/retirement until the resulting handle owns the same params or the attempt
    /// fails and is cleared; otherwise an edit racing a connect could delete a secret that the
    /// connector has not hydrated yet.
    pending_credential_accounts: HashMap<String, BTreeSet<String>>,
    active_id: Option<TabId>,
    tab_order: Vec<TabId>,
    /// 只限制运行中的根 Session；Saved Session Library 不受这个运行时资源预算约束。
    max_active_root_sessions: usize,
    /// 持久化会话名称映射，会话从 HashMap 移除后仍保留，
    /// 用于在错误消息中显示用户友好的名称而非原始 UUID。
    /// 通过 `removed_order` 队列进行 LRU 淘汰，防止无限增长。
    session_names: HashMap<TabId, String>,
    /// 关闭顺序队列，用于淘汰 `session_names` 中最旧的已删除会话条目
    removed_order: VecDeque<TabId>,
    /// Plugin-registered unfinished work owned by one live runtime generation.
    registered_activities: HashMap<u64, RegisteredActivity>,
    next_activity_id: u64,
    /// Non-terminal users of a live root generation (SFTP browser, session data log, ...).
    /// They keep the root alive when the last terminal closes but are not lossy work that requires
    /// a disconnect confirmation. Explicit close/shutdown still releases them with the root.
    usage_holders: HashMap<u64, RegisteredUsageHolder>,
    next_usage_holder_id: u64,
    /// Roots currently refusing new work while waiting for active work to stop.
    draining_roots: HashSet<TabId>,
    /// Monotonic revision of guard-visible runtime state. Bumped whenever a root, child channel,
    /// active work item, drain state or pending cleanup changes; exposed through
    /// `RuntimeGuardSummary::guard_revision` and checked by disconnect/exit confirmations.
    guard_revision: u64,
    /// Cleanups detached by an earlier exit shutdown that have not completed yet. They stay owned
    /// by the store so a later call can retry them before reporting success.
    pending_exit_cleanups: Vec<PendingExitCleanup>,
    background: Arc<Mutex<BackgroundCleanups>>,
}

const DEFAULT_MAX_ACTIVE_ROOT_SESSIONS: usize = 64;

/// Saved-asset metadata that a newly created runtime instance should capture.
///
/// The SQLite Session Library row owns the durable asset, while an instance owns a snapshot of
/// the definition and a reference to the asset identity. Temporary instances use
/// `saved_session_id: None`.
#[derive(Debug, Clone, PartialEq)]
pub struct InstanceSource {
    pub saved_session_id: Option<String>,
    pub definition: serde_json::Value,
    pub definition_revision: u64,
}

impl Default for InstanceSource {
    fn default() -> Self {
        Self {
            saved_session_id: None,
            definition: serde_json::Value::Null,
            definition_revision: 0,
        }
    }
}

/// Pending instance sources keyed by runtime SessionId.
pub type PendingInstanceSource = HashMap<String, InstanceSource>;

/// 普通会话创建参数。
pub struct SessionCreateOptions {
    pub name: String,
    pub plugin_id: String,
    pub endpoint: String,
    pub params: serde_json::Value,
    pub transfer_enabled: bool,
    pub transfer_protocol: Option<String>,
    pub send_bar_enabled: bool,
    pub id_override: Option<String>,
}

/// 容器会话创建参数。
#[derive(Default)]
pub struct ContainerSessionRuntime {
    pub service: Option<Arc<dyn SessionService>>,
    pub file_transfer: Option<Arc<dyn FileTransfer>>,
    pub channel_factory: Option<Arc<dyn SessionChannelFactory>>,
    pub io: Option<Arc<SessionIo>>,
    pub automation_io: Option<Arc<dyn AutomationIo>>,
    pub attachment: Option<Arc<dyn SessionAttach>>,
    pub teardown_delay: Duration,
}

pub struct ContainerSessionCreateOptions {
    pub name: String,
    pub plugin_id: String,
    pub endpoint: String,
    pub params: serde_json::Value,
    pub transfer_enabled: bool,
    pub transfer_protocol: Option<String>,
    pub send_bar_enabled: bool,
    pub id_override: Option<String>,
}

impl SessionStore {
    /// 保留最近关闭会话名称的数量上限（LRU 淘汰）
    const MAX_REMOVED_SESSION_NAMES: usize = 50;

    pub fn new() -> Self {
        Self {
            next_runtime_id: 1,
            sessions: HashMap::new(),
            pending_instance_sources: HashMap::new(),
            pending_credential_accounts: HashMap::new(),
            active_id: None,
            tab_order: Vec::new(),
            max_active_root_sessions: DEFAULT_MAX_ACTIVE_ROOT_SESSIONS,
            session_names: HashMap::new(),
            removed_order: VecDeque::new(),
            registered_activities: HashMap::new(),
            next_activity_id: 1,
            usage_holders: HashMap::new(),
            next_usage_holder_id: 1,
            draining_roots: HashSet::new(),
            guard_revision: 0,
            pending_exit_cleanups: Vec::new(),
            background: Arc::default(),
        }
    }

    /// Current guard revision. Confirmation commands compare this against the caller's snapshot
    /// revision while holding the store lock.
    pub fn guard_revision(&self) -> u64 {
        self.guard_revision
    }

    fn bump_guard_revision(&mut self) {
        self.guard_revision = self
            .guard_revision
            .checked_add(1)
            .expect("runtime guard revision exhausted");
    }

    /// Exit cleanups detached by an earlier call that are still pending. Taking them transfers
    /// ownership to the caller, which must return unfinished entries with
    /// [`SessionStore::restore_pending_exit_cleanups`].
    pub fn take_pending_exit_cleanups(&mut self) -> Vec<PendingExitCleanup> {
        let mut background = self.background.lock().unwrap_or_else(|e| e.into_inner());
        self.pending_exit_cleanups.append(&mut background.failed);
        std::mem::take(&mut self.pending_exit_cleanups)
    }

    /// Return pending exit cleanups after a retry pass. Entries that completed are omitted; the
    /// remaining entries stay owned by the store for the next call. Any pending transition bumps
    /// the guard revision so confirmations bound to the previous cleanup state become stale.
    pub fn restore_pending_exit_cleanups(&mut self, pending: Vec<PendingExitCleanup>) {
        let changed = !self.pending_exit_cleanups.is_empty() || !pending.is_empty();
        self.pending_exit_cleanups.extend(pending);
        if changed {
            self.bump_guard_revision();
        }
    }

    /// Keep one cleanup that could not finish (for example after a failed disconnect) so the next
    /// exit shutdown retries it instead of forgetting an already-closed root.
    pub fn park_pending_exit_cleanup(&mut self, pending: PendingExitCleanup) {
        self.pending_exit_cleanups.push(pending);
        self.bump_guard_revision();
    }

    /// Number of detached exit cleanups still waiting for completion (tests/diagnostics).
    pub fn pending_exit_cleanup_count(&self) -> usize {
        self.pending_exit_cleanups.len()
            + self
                .background
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .failed
                .len()
    }

    pub fn background_cleanup_failures(&self) -> Vec<ShutdownFailure> {
        let background = self.background.lock().unwrap_or_else(|e| e.into_inner());
        background
            .running
            .iter()
            .map(|id| id.session_id.as_str())
            .chain(background.failed.iter().map(PendingExitCleanup::session_id))
            .map(|id| ShutdownFailure {
                session_id: id.to_owned(),
                message: "background cleanup still pending".into(),
            })
            .collect()
    }

    /// Number of live (`Connected`/`Connecting`) child channels currently attached to a root
    /// generation. Used by the last-terminal close path so a root with another live user is kept.
    pub fn live_child_count(&self, identity: &RuntimeIdentity) -> Result<usize, String> {
        if !self.matches_runtime(identity) {
            return Err("会话运行时已变化".into());
        }
        let handle = self
            .sessions
            .get(&identity.session_id)
            .ok_or_else(|| self.session_not_found(&identity.session_id))?;
        Ok(handle
            .sub_connections
            .iter()
            .filter(|child| child.state != SessionState::Disconnected)
            .count())
    }

    /// D22 admission for closing a root after its last terminal channel closed.
    ///
    /// Returns `Ok(Some((active_work, live_children, usage_holders)))` when the root must stay
    /// open because work is still running, another live child channel still uses it, or a
    /// non-terminal usage holder (SFTP browser, session data log, ...) still needs it. Returns
    /// `Ok(None)` only when it is safe to close. Keeping this decision inside SessionStore means
    /// the last-terminal path and any future close caller share one authoritative definition of
    /// a real user.
    pub fn last_terminal_close_blockers(
        &self,
        identity: &RuntimeIdentity,
    ) -> Result<Option<(usize, usize, usize)>, String> {
        let active_work = self.active_work_count(identity)?;
        let live_children = self.live_child_count(identity)?;
        let usage_holders = self.usage_holder_count(identity)?;
        if active_work == 0 && live_children == 0 && usage_holders == 0 {
            Ok(None)
        } else {
            Ok(Some((active_work, live_children, usage_holders)))
        }
    }

    /// Non-terminal holders attached to the current root generation.
    pub fn usage_holder_count(&self, identity: &RuntimeIdentity) -> Result<usize, String> {
        if !self.matches_runtime(identity) {
            return Err("会话运行时已变化".into());
        }
        let root_id = self
            .root_instance_session_id(&identity.session_id)
            .ok_or_else(|| self.session_not_found(&identity.session_id))?;
        let handle = self
            .sessions
            .get(&root_id)
            .ok_or_else(|| self.session_not_found(&identity.session_id))?;
        Ok(self
            .usage_holders
            .values()
            .filter(|holder| {
                holder.root_session_id == handle.id && holder.runtime_id == handle.runtime_id
            })
            .count())
    }

    /// Configured budget of active (non-`Disconnected`) root sessions.
    pub fn max_active_root_sessions(&self) -> usize {
        self.max_active_root_sessions
    }

    /// Roots that are live (`Connected` or `Connecting`).
    ///
    /// Disconnected handles are retained for D23 original-target retry and do not consume the
    /// active-root budget. Children live inside their root handle and are never counted.
    pub fn active_root_count(&self) -> usize {
        self.sessions
            .values()
            .filter(|handle| handle.state != SessionState::Disconnected)
            .count()
    }

    /// Record saved-asset metadata for the next runtime created with `session_id`.
    ///
    /// The command layer calls this before invoking a plugin connector so connector option structs
    /// can stay unchanged. If a handle already exists for `session_id`, it must be disconnected
    /// (a reconnect); a connected instance is never rebound in place. The pending entry is
    /// consumed by `create_session`/`create_container_session`.
    pub fn prepare_instance_source(
        &mut self,
        session_id: &str,
        source: InstanceSource,
    ) -> Result<(), String> {
        if session_id.trim().is_empty() {
            return Err("session_id 不能为空".into());
        }
        if let Some(handle) = self.sessions.get(session_id) {
            if handle.state != SessionState::Disconnected {
                return Err(format!(
                    "会话 {} 仍处于连接状态，拒绝重新绑定实例来源",
                    session_id
                ));
            }
        }
        self.pending_instance_sources
            .insert(session_id.to_string(), source);
        Ok(())
    }

    /// Drop a prepared source that will not be consumed (for example after a failed connect).
    pub fn clear_pending_instance_source(&mut self, session_id: &str) {
        self.pending_instance_sources.remove(session_id);
        self.pending_credential_accounts.remove(session_id);
    }

    /// Record the host-owned credential references captured by an in-flight connect attempt.
    /// `clear_pending_instance_source` (or the next `create_*`/connect completion) releases them.
    pub fn pin_pending_credential_accounts(
        &mut self,
        session_id: &str,
        accounts: impl IntoIterator<Item = String>,
    ) -> bool {
        let accounts: BTreeSet<String> = accounts.into_iter().collect();
        if accounts.is_empty() {
            return false;
        }
        self.pending_credential_accounts
            .insert(session_id.to_string(), accounts);
        true
    }

    /// Inspect a prepared source without consuming it (diagnostics and tests).
    pub fn pending_instance_source(&self, session_id: &str) -> Option<&InstanceSource> {
        self.pending_instance_sources.get(session_id)
    }

    fn instance_source_from_handle(handle: &ActiveSessionHandle) -> InstanceSource {
        InstanceSource {
            saved_session_id: handle.saved_session_id.clone(),
            definition: handle.definition.clone(),
            definition_revision: handle.definition_revision,
        }
    }

    fn take_instance_source(
        &mut self,
        session_id: &str,
        previous: Option<InstanceSource>,
    ) -> InstanceSource {
        self.pending_instance_sources
            .remove(session_id)
            .or(previous)
            .unwrap_or_default()
    }

    /// Resolve the root SessionId for a root or child channel.
    fn root_instance_session_id(&self, session_id: &str) -> Option<String> {
        if self.sessions.contains_key(session_id) {
            Some(session_id.to_string())
        } else {
            self.find_parent_of_channel(session_id)
        }
    }

    /// Saved Session Library identity bound to a runtime instance (children inherit their root).
    pub fn instance_saved_session_id(&self, session_id: &str) -> Option<String> {
        let root_id = self.root_instance_session_id(session_id)?;
        self.sessions.get(&root_id)?.saved_session_id.clone()
    }

    /// Plugin id of the runtime instance owning `session_id` (children resolve to their root).
    pub fn instance_plugin_id(&self, session_id: &str) -> Option<String> {
        let root_id = self.root_instance_session_id(session_id)?;
        self.sessions
            .get(&root_id)
            .map(|handle| handle.plugin_id.clone())
    }

    /// Definition snapshot captured at connect time plus its revision (`0` when none).
    pub fn instance_definition(&self, session_id: &str) -> Option<(serde_json::Value, u64)> {
        let root_id = self.root_instance_session_id(session_id)?;
        let handle = self.sessions.get(&root_id)?;
        Some((handle.definition.clone(), handle.definition_revision))
    }

    /// Current runtime generation, saved-asset link and plugin id of the owning root handle.
    ///
    /// Children resolve to their root. The runtime id is issued fresh on every reconnect and is
    /// returned for command-layer definition/credential fencing of the current instance generation.
    pub fn session_generation(
        &self,
        session_id: &str,
    ) -> Option<(RuntimeId, Option<String>, String)> {
        let root_id = self.root_instance_session_id(session_id)?;
        let handle = self.sessions.get(&root_id)?;
        Some((
            handle.runtime_id,
            handle.saved_session_id.clone(),
            handle.plugin_id.clone(),
        ))
    }

    /// Whether any captured runtime configuration still names a credential reference.
    ///
    /// A disconnected instance may retry its original target (D23), so its captured reference is
    /// still in use until that instance is closed or its configuration is replaced. Plugins use
    /// this before reclaiming a replaced secret reference; a poisoned lock is treated as "in use"
    /// so cleanup fails safe rather than deleting a possibly needed secret.
    pub fn credential_reference_in_use(&self, account: &str) -> bool {
        fn contains_reference(value: &serde_json::Value, account: &str) -> bool {
            match value {
                serde_json::Value::String(text) => text == account,
                serde_json::Value::Array(items) => {
                    items.iter().any(|item| contains_reference(item, account))
                }
                serde_json::Value::Object(object) => object
                    .values()
                    .any(|item| contains_reference(item, account)),
                _ => false,
            }
        }
        let in_handle = self
            .sessions
            .values()
            .any(|handle| contains_reference(&handle.params, account));
        in_handle
            || self
                .pending_credential_accounts
                .values()
                .any(|accounts| accounts.contains(account))
    }

    /// Replace the in-memory definition snapshot owned by the instance (children resolve to root).
    pub fn set_instance_definition(
        &mut self,
        session_id: &str,
        definition: serde_json::Value,
        revision: u64,
    ) -> Result<(), String> {
        let root_id = self
            .root_instance_session_id(session_id)
            .ok_or_else(|| self.session_not_found(session_id))?;
        let not_found = self.session_not_found(&root_id);
        let handle = self.sessions.get_mut(&root_id).ok_or(not_found)?;
        handle.definition = definition;
        handle.definition_revision = revision;
        Ok(())
    }

    /// Replace the captured connection parameters of a live instance without reconnecting.
    ///
    /// Workspace-owned configuration editors (for example FTP client profiles) commit to the
    /// Session Library and immediately adopt the saved configuration in the same instance; the
    /// instance keeps its SessionId and RuntimeId. Shared-asset edits do not call this method:
    /// they remain pending until the user explicitly applies the latest configuration (D07).
    pub fn replace_instance_params(
        &mut self,
        session_id: &str,
        params: serde_json::Value,
    ) -> Result<(), String> {
        let root_id = self
            .root_instance_session_id(session_id)
            .ok_or_else(|| self.session_not_found(session_id))?;
        if !params.is_object() {
            return Err("session params must be a JSON object".to_string());
        }
        let not_found = self.session_not_found(&root_id);
        let handle = self.sessions.get_mut(&root_id).ok_or(not_found)?;
        handle.params = params;
        Ok(())
    }

    /// Attach a temporary runtime instance to a newly created saved asset without
    /// reconnecting (Save As from a temporary instance). The instance keeps its
    /// SessionId and RuntimeId; its saved-asset link, captured connection params,
    /// definition snapshot and definition revision are aligned with the new asset.
    /// `params` must be the prepared persisted asset params (a JSON object), so later
    /// normal or preserveCaptured reconnects resolve the new asset's credential
    /// reference instead of temporary connect-time params. An already-bound instance
    /// may only be rebound to the same asset; rebinding it to a different asset is
    /// rejected without changing any captured state.
    pub fn bind_instance_to_saved_asset(
        &mut self,
        session_id: &str,
        asset_id: &str,
        params: serde_json::Value,
        definition: serde_json::Value,
        definition_revision: u64,
    ) -> Result<(), String> {
        let root_id = self
            .root_instance_session_id(session_id)
            .ok_or_else(|| self.session_not_found(session_id))?;
        if !params.is_object() {
            return Err("session params must be a JSON object".to_string());
        }
        let not_found = self.session_not_found(&root_id);
        let handle = self.sessions.get_mut(&root_id).ok_or(not_found)?;
        if let Some(existing) = handle.saved_session_id.as_deref() {
            if existing != asset_id {
                return Err(format!(
                    "session instance {root_id} is already bound to saved session {existing}"
                ));
            }
        }
        handle.saved_session_id = Some(asset_id.to_string());
        handle.params = params;
        handle.definition = definition;
        handle.definition_revision = definition_revision;
        Ok(())
    }

    /// Turn every instance bound to `asset_id` into a temporary instance.
    ///
    /// Live connections, names, captured definitions and Pane placement are preserved; only the
    /// durable saved-asset link is cleared. Returns the affected runtime SessionIds in sorted order.
    pub fn detach_saved_session(&mut self, asset_id: &str) -> Vec<String> {
        let mut detached = Vec::new();
        for (session_id, handle) in &mut self.sessions {
            if handle.saved_session_id.as_deref() == Some(asset_id) {
                handle.saved_session_id = None;
                detached.push(session_id.clone());
            }
        }
        // A source prepared for an in-flight connect must not re-bind a deleted asset either.
        for source in self.pending_instance_sources.values_mut() {
            if source.saved_session_id.as_deref() == Some(asset_id) {
                source.saved_session_id = None;
            }
        }
        detached.sort();
        detached
    }

    /// Rename instances linked to a saved asset without touching their runtime or definition.
    /// Returns the affected runtime SessionIds in sorted order.
    pub fn rename_instances_for_saved(&mut self, asset_id: &str, name: &str) -> Vec<String> {
        let mut renamed = Vec::new();
        for (session_id, handle) in &mut self.sessions {
            if handle.saved_session_id.as_deref() == Some(asset_id) {
                handle.name = name.to_string();
                renamed.push(session_id.clone());
            }
        }
        for session_id in &renamed {
            self.session_names
                .insert(session_id.clone(), name.to_string());
        }
        renamed.sort();
        renamed
    }

    /// 创建新会话（使用协议适配器返回的 `ProtocolConnection`）
    pub fn create_session(
        &mut self,
        options: SessionCreateOptions,
        conn: ProtocolConnection,
        on_data: Box<dyn Fn(RuntimeIdentity, Vec<u8>) + Send + 'static>,
        on_disconnect: Box<dyn Fn(RuntimeIdentity, DisconnectInfo) + Send + 'static>,
        app_handle: tauri::AppHandle,
    ) -> Result<RuntimeIdentity, String> {
        self.create_session_with_stats(
            options,
            conn,
            on_data,
            on_disconnect,
            move |identity, io, connected_at, cancel_flag| {
                Self::start_stats_collector(app_handle, identity, io, connected_at, cancel_flag);
            },
        )
    }

    fn create_session_with_stats<F>(
        &mut self,
        options: SessionCreateOptions,
        mut conn: ProtocolConnection,
        on_data: Box<dyn Fn(RuntimeIdentity, Vec<u8>) + Send + 'static>,
        on_disconnect: Box<dyn Fn(RuntimeIdentity, DisconnectInfo) + Send + 'static>,
        start_stats: F,
    ) -> Result<RuntimeIdentity, String>
    where
        F: FnOnce(RuntimeIdentity, Arc<SessionIo>, Option<u64>, Arc<AtomicBool>),
    {
        let SessionCreateOptions {
            name,
            plugin_id,
            endpoint,
            params,
            transfer_enabled,
            transfer_protocol,
            send_bar_enabled,
            id_override,
        } = options;
        let id = if let Some(raw) = id_override.as_ref() {
            if uuid::Uuid::parse_str(raw).is_err() {
                return Err(format!("无效的 session_id 格式: {}", raw));
            }
            raw.clone()
        } else {
            uuid::Uuid::new_v4().to_string()
        };
        match self.sessions.get(&id).map(|handle| handle.state.clone()) {
            Some(SessionState::Disconnected) => {}
            Some(_) => {
                return Err(format!("会话 {} 已存在且未断开，拒绝覆盖活动运行时", id));
            }
            None => {}
        }
        if self.active_root_count() >= self.max_active_root_sessions {
            return Err(format!(
                "已达到最大活动根会话数限制 ({})",
                self.max_active_root_sessions
            ));
        }
        // Capture the binding of a disconnected handle that may be replaced at the final commit.
        // The handle itself stays in `self.sessions` until every fallible step has succeeded, so
        // a failed attempt keeps the D23 retry snapshot intact. If the command layer did not
        // prepare a new source, reconnecting keeps the previous binding.
        let previous_source = self
            .sessions
            .get(&id)
            .filter(|handle| handle.state == SessionState::Disconnected)
            .map(Self::instance_source_from_handle);
        let tab_name = if name.is_empty() {
            format!("{} @ {}", plugin_id, endpoint)
        } else {
            name
        };
        let connected_at = Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        );
        let runtime = conn.data_plane.take().ok_or_else(|| {
            "create_session requires a DataPlane; use create_container_session for headless protocols".to_string()
        })?;
        let encoding = params
            .get("encoding")
            .and_then(|v| v.as_str())
            .unwrap_or("utf-8");
        let io = Arc::new(SessionIo::new(Some(runtime.handle.clone()), None, encoding));
        let identity = self.allocate_runtime_identity(id.clone())?;
        let data_plane =
            SessionDataPlane::attach_paused(runtime, identity.clone(), on_data, on_disconnect)
                .map_err(|e| e.to_string())?;
        let stats_cancel_flag = Arc::new(AtomicBool::new(false));
        start_stats(
            identity.clone(),
            io.clone(),
            connected_at,
            stats_cancel_flag.clone(),
        );
        if let Some(attach) = conn.on_attached.as_ref() {
            attach.on_attached(&id);
        }
        // No fallible work remains: consume the prepared source and replace any disconnected
        // handle with the same id atomically at final commit.
        let source = self.take_instance_source(&id, previous_source);
        let handle = ActiveSessionHandle {
            published: false,
            runtime_id: identity.runtime_id,
            id: id.clone(),
            name: tab_name.clone(),
            data_plane: Some(data_plane),
            io: Some(io.clone()),
            automation_io: Some(io as Arc<dyn AutomationIo>),
            state: SessionState::Connected,
            plugin_id,
            saved_session_id: source.saved_session_id,
            definition: source.definition,
            definition_revision: source.definition_revision,
            endpoint,
            params,
            connected_at,
            stats_cancel_flag: Some(stats_cancel_flag),
            transfer_enabled,
            transfer_protocol,
            send_bar_enabled,
            script: None,
            service: conn.service,
            file_transfer: conn.file_transfer,
            attachment: conn.on_attached,
            channel_factory: conn.channel_factory,
            transfer_scheduler: TransferScheduler::default(),
            transfer_tasks: Vec::new(),
            teardown_delay: conn.teardown_delay,
            sub_connections: Vec::new(),
            next_child_index: 0,
        };
        debug_assert!(self
            .sessions
            .get(&id)
            .is_none_or(|handle| handle.state == SessionState::Disconnected));
        self.draining_roots.remove(&id);
        self.usage_holders
            .retain(|_, holder| holder.root_session_id != id);
        self.sessions.insert(id.clone(), handle);
        self.tab_order.retain(|tid| tid != &id);
        self.tab_order.push(id.clone());
        self.session_names.insert(id.clone(), tab_name);
        self.active_id = Some(id.clone());
        self.bump_guard_revision();
        Ok(identity)
    }

    /// 创建终端父容器（无 I/O loop）。
    ///
    /// 仅持有可选协议 service、文件传输 capability、channel factory 和元数据，不创建 I/O 线程。
    /// 实际终端通过 `add_sub_connection` 添加。
    pub fn create_container_session(
        &mut self,
        options: ContainerSessionCreateOptions,
        runtime: ContainerSessionRuntime,
    ) -> Result<RuntimeIdentity, String> {
        let ContainerSessionRuntime {
            service,
            file_transfer,
            channel_factory,
            io,
            automation_io,
            attachment,
            teardown_delay,
        } = runtime;
        let ContainerSessionCreateOptions {
            name,
            plugin_id,
            endpoint,
            params,
            transfer_enabled,
            transfer_protocol,
            send_bar_enabled,
            id_override,
        } = options;
        let id = if let Some(raw) = id_override.as_ref() {
            if uuid::Uuid::parse_str(raw).is_err() {
                return Err(format!("无效的 session_id 格式: {}", raw));
            }
            raw.clone()
        } else {
            uuid::Uuid::new_v4().to_string()
        };
        match self.sessions.get(&id).map(|handle| handle.state.clone()) {
            Some(SessionState::Disconnected) => {}
            Some(_) => {
                return Err(format!("会话 {} 已存在且未断开，拒绝覆盖活动运行时", id));
            }
            None => {}
        }
        if self.active_root_count() >= self.max_active_root_sessions {
            return Err(format!(
                "已达到最大活动根会话数限制 ({})",
                self.max_active_root_sessions
            ));
        }
        // Keep any disconnected handle in place until final commit: it is the captured snapshot
        // used to retry the original target if this creation attempt fails.
        let preserved_next_child_index = self
            .sessions
            .get(&id)
            .filter(|handle| handle.state == SessionState::Disconnected)
            .map(|handle| handle.next_child_index)
            .unwrap_or(0);
        let previous_source = self
            .sessions
            .get(&id)
            .filter(|handle| handle.state == SessionState::Disconnected)
            .map(Self::instance_source_from_handle);
        let connected_at = Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        );
        let session_name = if name.is_empty() {
            format!("{} @ {}", plugin_id, endpoint)
        } else {
            name
        };
        let identity = self.allocate_runtime_identity(id.clone())?;
        if let Some(attach) = attachment.as_ref() {
            attach.on_attached(&id);
        }
        // No fallible work remains: consume the prepared source and replace any disconnected
        // handle with the same id only now, at final commit.
        let source = self.take_instance_source(&id, previous_source);
        let handle = ActiveSessionHandle {
            published: false,
            runtime_id: identity.runtime_id,
            id: id.clone(),
            name: session_name.clone(),
            data_plane: None,
            io,
            automation_io,
            state: SessionState::Connected,
            plugin_id,
            saved_session_id: source.saved_session_id,
            definition: source.definition,
            definition_revision: source.definition_revision,
            endpoint,
            params,
            connected_at,
            stats_cancel_flag: None,
            transfer_enabled,
            transfer_protocol,
            send_bar_enabled,
            script: None,
            service,
            file_transfer,
            attachment: attachment.clone(),
            channel_factory,
            transfer_scheduler: TransferScheduler::default(),
            transfer_tasks: Vec::new(),
            teardown_delay,
            sub_connections: Vec::new(),
            next_child_index: preserved_next_child_index,
        };
        debug_assert!(self
            .sessions
            .get(&id)
            .is_none_or(|handle| handle.state == SessionState::Disconnected));
        self.draining_roots.remove(&id);
        // A container reconnect replaces the old generation without going through close_session.
        // Drop holders owned by the former generation so a stale release cannot touch the new one
        // (and cannot act as a guard-visible change).
        self.usage_holders
            .retain(|_, holder| holder.root_session_id != id);
        self.sessions.insert(id.clone(), handle);
        self.tab_order.retain(|tid| tid != &id);
        self.tab_order.push(id.clone());
        self.session_names.insert(id.clone(), session_name);
        self.active_id = Some(id.clone());
        self.bump_guard_revision();
        Ok(identity)
    }

    pub fn close_session(&mut self, session_id: &str) -> Result<SessionCleanup, String> {
        self.draining_roots.remove(session_id);
        self.registered_activities
            .retain(|_, activity| activity.root_session_id != session_id);
        self.usage_holders
            .retain(|_, holder| holder.root_session_id != session_id);
        let mut handle = self
            .sessions
            .remove(session_id)
            .ok_or_else(|| self.session_not_found(session_id))?;
        let mut children = Vec::new();
        for mut sub in std::mem::take(&mut handle.sub_connections) {
            if let Some(flag) = &sub.stats_cancel_flag {
                flag.store(true, Ordering::SeqCst);
            }
            children.push(SubConnectionCleanup {
                channel_id: sub.id,
                data_plane: sub.data_plane.take(),
                script: sub.script.take().map(ScriptRuntime::into_cleanup),
            });
        }
        self.session_names
            .insert(session_id.to_string(), handle.name.clone());
        self.removed_order.retain(|id| id != session_id);
        self.removed_order.push_back(session_id.to_string());
        while self.removed_order.len() > Self::MAX_REMOVED_SESSION_NAMES {
            if let Some(old_id) = self.removed_order.pop_front() {
                self.session_names.remove(&old_id);
            }
        }
        handle.transfer_scheduler.cancel_for_shutdown();
        if let Some(flag) = &handle.stats_cancel_flag {
            flag.store(true, Ordering::SeqCst);
        }
        let cleanup = SessionCleanup {
            background: Arc::downgrade(&self.background),
            identity: RuntimeIdentity {
                session_id: session_id.to_string(),
                runtime_id: handle.runtime_id,
            },
            blocking: Some(Arc::new(Mutex::new(BlockingCleanup {
                children,
                data_plane: handle.data_plane.take(),
                script: handle.script.take().map(ScriptRuntime::into_cleanup),
                service: handle.service.take(),
                attachment: handle.attachment.take(),
                teardown_delay: handle.teardown_delay,
                teardown_delay_done: false,
            }))),
            transfers: std::mem::take(&mut handle.transfer_tasks),
            transfer_join_timeout: DEFAULT_TRANSFER_JOIN_TIMEOUT,
        };
        self.tab_order.retain(|id| id != session_id);
        if self.active_id.as_deref() == Some(session_id) {
            self.active_id = self.tab_order.first().cloned();
        }
        handle.file_transfer = None;
        handle.channel_factory = None;
        handle.io = None;
        handle.automation_io = None;
        handle.state = SessionState::Disconnected;
        self.sessions.insert(session_id.to_string(), handle);
        self.bump_guard_revision();
        Ok(cleanup)
    }

    /// Evict a disconnected handle once its workspace view/tab is closed so its captured params,
    /// definition snapshot and retired credential references are not pinned for the process lifetime.
    /// Live (`Connected`/`Connecting`) handles are never evicted here; callers must disconnect first.
    /// A disconnected handle still owning unfinished transfers/scripts/registered activities stays
    /// in place so it remains visible in the guard summary and no accepted guard snapshot can go
    /// stale without a revision change.
    pub fn remove_disconnected_session(&mut self, session_id: &str) -> bool {
        let Some(handle) = self.sessions.get(session_id) else {
            return false;
        };
        if handle.state != SessionState::Disconnected {
            return false;
        }
        let has_unfinished_work = Self::pending_transfer_count(handle) > 0
            || Self::running_script_count(handle) > 0
            || self.registered_activities.values().any(|activity| {
                activity.root_session_id == handle.id
                    && activity.runtime_id == handle.runtime_id
                    && !activity.is_done()
            });
        if has_unfinished_work {
            return false;
        }
        self.sessions.remove(session_id);
        self.tab_order.retain(|id| id != session_id);
        self.session_names.remove(session_id);
        self.removed_order.retain(|id| id != session_id);
        if self.active_id.as_deref() == Some(session_id) {
            self.active_id = self.tab_order.first().cloned();
        }
        true
    }

    /// 格式化"会话不存在"错误消息，优先使用已保存的会话名称
    pub(crate) fn session_not_found(&self, session_id: &str) -> String {
        let display_name = self
            .session_names
            .get(session_id)
            .map(|n| n.as_str())
            .unwrap_or(session_id);
        format!("会话 {} 不存在", display_name)
    }

    /// 切换到指定会话（支持子连接 ID）
    pub fn switch_active(&mut self, session_id: &str) -> Result<(), String> {
        if let Some(h) = self.sessions.get(session_id) {
            if h.state == SessionState::Disconnected {
                return Err(self.session_not_found(session_id));
            }
            self.active_id = Some(session_id.to_string());
            return Ok(());
        }
        for handle in self.sessions.values() {
            if handle.sub_connections.iter().any(|s| s.id == session_id) {
                self.active_id = Some(session_id.to_string());
                return Ok(());
            }
        }
        Err(self.session_not_found(session_id))
    }

    /// 重命名会话
    pub fn rename_session(&mut self, session_id: &str, new_name: &str) -> Result<(), String> {
        let not_found = self.session_not_found(session_id);
        let handle = self.sessions.get_mut(session_id).ok_or(not_found)?;
        handle.name = new_name.to_string();
        self.session_names
            .insert(session_id.to_string(), new_name.to_string());
        Ok(())
    }

    /// 标签页重排序
    pub fn reorder_tabs(&mut self, new_order: Vec<TabId>) -> Result<(), String> {
        for id in &new_order {
            if !self.sessions.contains_key(id) {
                return Err(self.session_not_found(id));
            }
        }
        self.tab_order = new_order;
        Ok(())
    }

    /// 向指定会话写入数据（支持通用子连接路由）
    pub fn write(&self, session_id: &str, data: &[u8]) -> Result<(), String> {
        self.get_io_for(session_id)
            .ok_or_else(|| format!("会话 {} 不可直接写入", session_id))?
            .send(data)
            .map_err(|e| e.to_string())
    }

    /// Admit a prebuilt background child (for example a discovered TCP peer) without terminal
    /// slot allocation. It re-checks draining, the parent generation and the child runtime under
    /// the store lock. Terminal channels must instead use
    /// [`admit_terminal_sub_connection`](Self::admit_terminal_sub_connection), which also enforces
    /// the terminal limit and Workspace-owned slots.
    pub fn add_sub_connection(
        &mut self,
        parent_id: &str,
        sub: SubConnection,
    ) -> Result<(), String> {
        self.ensure_work_admitted(parent_id)?;
        let not_found = self.session_not_found(parent_id);
        let handle = self
            .sessions
            .get_mut(parent_id)
            .ok_or_else(|| not_found.clone())?;
        if handle.state != SessionState::Connected || handle.runtime_id != sub.runtime_id {
            return Err(not_found);
        }
        handle.sub_connections.push(sub);
        self.bump_guard_revision();
        Ok(())
    }

    /// Atomically admit a terminal child channel for an exact parent runtime generation.
    ///
    /// This is the production commit point for both SSH channel-0 and `open_channel`: while the
    /// store lock is held it re-checks the runtime generation, draining state, active-channel
    /// limit and logical slot space, allocates the slot, appends the child and bumps the guard
    /// revision. Nothing may push into `sub_connections` around this method.
    ///
    /// The drain check and the append are in the same critical section, so a confirmed
    /// disconnect/exit cannot have a child appear after its guard snapshot was taken.
    pub fn admit_terminal_sub_connection(
        &mut self,
        parent_identity: &RuntimeIdentity,
        mut sub: SubConnection,
        requested_channel_index: Option<u32>,
    ) -> Result<TerminalSubAdmission, TerminalSubAdmissionError> {
        let reject =
            |code: &'static str,
             message: String,
             sub: SubConnection,
             param: Option<(&'static str, String)>| TerminalSubAdmissionError {
                code,
                message,
                sub: Box::new(sub),
                param,
            };
        if !self.matches_runtime(parent_identity) {
            return Err(reject(
                "session_not_connected",
                "parent session is disconnected or its runtime changed; cannot create a child channel"
                    .to_string(),
                sub,
                None,
            ));
        }
        let parent_id = parent_identity.session_id.as_str();
        let Some(handle) = self.sessions.get(parent_id) else {
            return Err(reject(
                "session_not_found",
                format!("parent session {parent_id} does not exist"),
                sub,
                None,
            ));
        };
        if handle.state != SessionState::Connected
            || handle.runtime_id != parent_identity.runtime_id
            || sub.runtime_id != parent_identity.runtime_id
        {
            return Err(reject(
                "session_not_connected",
                "parent session is disconnected or its runtime changed; cannot create a child channel"
                    .to_string(),
                sub,
                None,
            ));
        }
        if self.draining_roots.contains(parent_id) {
            return Err(reject(
                "session_busy",
                "session runtime is draining; new channels are not admitted".to_string(),
                sub,
                None,
            ));
        }
        let active_children = handle
            .sub_connections
            .iter()
            .filter(|child| child.state != SessionState::Disconnected)
            .count();
        if active_children >= MAX_ACTIVE_TERMINAL_CHANNELS {
            return Err(reject(
                "session_channel_limit_reached",
                format!(
                    "parent session already has the maximum of {MAX_ACTIVE_TERMINAL_CHANNELS} active terminal channels"
                ),
                sub,
                Some((
                    "max_channels",
                    MAX_ACTIVE_TERMINAL_CHANNELS.to_string(),
                )),
            ));
        }
        let used_slots: Vec<u32> = handle
            .sub_connections
            .iter()
            .map(|child| child.channel_index)
            .collect();
        let (actual_index, next_child_index) = match allocate_terminal_channel_slot(
            requested_channel_index,
            handle.next_child_index,
            &used_slots,
        ) {
            Ok(resolved) => resolved,
            Err(TerminalChannelSlotError::Duplicate(slot)) => {
                return Err(reject(
                    "session_channel_open_failed",
                    format!("terminal channel slot {slot} is already in use"),
                    sub,
                    Some(("channel_index", slot.to_string())),
                ));
            }
            Err(TerminalChannelSlotError::Exhausted) => {
                return Err(reject(
                    "session_channel_open_failed",
                    "terminal channel slot space is exhausted".to_string(),
                    sub,
                    None,
                ));
            }
        };
        let prefix = handle
            .channel_factory
            .as_ref()
            .map(|factory| factory.child_name_prefix())
            .unwrap_or("Channel");
        let actual_name = format!("{} {}", prefix, actual_index.saturating_add(1));
        let handle = self
            .sessions
            .get_mut(parent_id)
            .expect("validated parent handle must remain present under the same lock");
        sub.channel_index = actual_index;
        sub.name = actual_name.clone();
        handle.next_child_index = next_child_index;
        handle.sub_connections.push(sub);
        self.bump_guard_revision();
        Ok(TerminalSubAdmission {
            channel_index: actual_index,
            name: actual_name,
        })
    }

    /// 查找子连接所属的父会话与下标。
    fn find_sub_connection_index(&self, channel_id: &str) -> Option<(TabId, usize)> {
        for (pid, handle) in &self.sessions {
            for (index, sub) in handle.sub_connections.iter().enumerate() {
                if sub.id == channel_id {
                    return Some((pid.clone(), index));
                }
            }
        }
        None
    }

    /// 获取通信句柄（支持通用子连接路由）。
    pub fn get_io_for(&self, session_id: &str) -> Option<Arc<SessionIo>> {
        if let Some(handle) = self.sessions.get(session_id) {
            return handle.io.clone();
        }
        self.sessions.values().find_map(|handle| {
            handle
                .sub_connections
                .iter()
                .find(|sub| sub.id == session_id)
                .map(|sub| sub.io.clone())
        })
    }

    /// Capture I/O only for the connected instance named by the caller.
    pub fn io_for_runtime(&self, identity: &RuntimeIdentity) -> Result<Arc<SessionIo>, String> {
        if !self.runtime_is_connected(identity) {
            return Err("会话运行时已变化或断开".into());
        }
        self.get_io_for(&identity.session_id)
            .ok_or_else(|| "当前会话没有 I/O 能力".into())
    }

    /// Activate a previously registered root or child DataPlane.
    ///
    /// Registration-sensitive connectors publish SessionStore state and their connected event
    /// before releasing this barrier, so data/disconnect callbacks cannot race ahead of them.
    pub fn activate_data_plane(&mut self, identity: &RuntimeIdentity) -> Result<(), String> {
        if !self.matches_runtime(identity) {
            return Err("会话运行时已变化，拒绝激活旧连接".into());
        }
        if let Some(root) = self.sessions.get_mut(&identity.session_id) {
            root.published = true;
            if let Some(owner) = &root.data_plane {
                owner.activate();
            }
            for child in &root.sub_connections {
                if child.published {
                    if let Some(owner) = &child.data_plane {
                        owner.activate();
                    }
                }
            }
            return Ok(());
        }
        let (parent_id, index) = self
            .find_sub_connection_index(&identity.session_id)
            .ok_or("子会话不存在")?;
        let root = self.sessions.get_mut(&parent_id).ok_or("父会话不存在")?;
        let child = &mut root.sub_connections[index];
        child.published = true;
        if root.published {
            if let Some(owner) = &child.data_plane {
                owner.activate();
            }
        }
        Ok(())
    }

    /// 关闭单个子连接（两段式）。
    ///
    /// **阶段 1（本方法，持 store 锁）**：向脚本引擎 / 统计采集器 / I/O loop
    /// 发送全部关闭信号，并从 `sub_connections` 移除，返回待 join 的句柄。
    /// **阶段 2（调用方，锁外）**：调用 [`SubConnectionCleanup::join`]。
    pub fn close_sub_connection(
        &mut self,
        parent_id: &str,
        channel_id: &str,
    ) -> Result<(bool, SubConnectionCleanup), String> {
        let not_found = self.session_not_found(parent_id);
        let handle = self.sessions.get_mut(parent_id).ok_or(not_found)?;
        let idx = handle
            .sub_connections
            .iter()
            .position(|s| s.id == channel_id)
            .ok_or_else(|| format!("子连接 {} 在会话 {} 中不存在", channel_id, parent_id))?;
        let mut sub = handle.sub_connections.remove(idx);
        let script = sub.script.take().map(ScriptRuntime::into_cleanup);
        if let Some(flag) = &sub.stats_cancel_flag {
            flag.store(true, Ordering::SeqCst);
        }
        let data_plane = sub.data_plane.take();
        let is_last = handle
            .sub_connections
            .iter()
            .all(|child| child.state == SessionState::Disconnected);
        self.bump_guard_revision();
        Ok((
            is_last,
            SubConnectionCleanup {
                channel_id: channel_id.to_string(),
                data_plane,
                script,
            },
        ))
    }

    /// 解析 session_id，返回实际的顶层会话 ID。
    pub fn resolve_parent_id(&self, session_id: &str) -> Option<String> {
        if self.sessions.contains_key(session_id) {
            return Some(session_id.to_string());
        }
        self.find_parent_of_channel(session_id)
    }

    /// 查找子连接所属的父会话 ID
    pub fn find_parent_of_channel(&self, channel_id: &str) -> Option<String> {
        for (pid, handle) in &self.sessions {
            if handle.sub_connections.iter().any(|s| s.id == channel_id) {
                return Some(pid.clone());
            }
        }
        None
    }

    /// 获取所有活跃会话的 ID 列表（含子连接）
    pub fn all_session_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.sessions.keys().cloned().collect();
        for handle in self.sessions.values() {
            for sub in &handle.sub_connections {
                ids.push(sub.id.clone());
            }
        }
        ids
    }

    /// 启动脚本引擎（每次运行创建独立 VM）。
    ///
    /// 脚本只依赖 AutomationIo。普通流式 Session 由 SessionIo 适配；RTT 等容器
    /// Session 可以提供自己的多路复用自动化能力，而不需要伪造根 DataPlane。
    pub fn start_script(
        &mut self,
        session_id: &str,
        run_id: String,
        code: String,
        app_handle: tauri::AppHandle,
    ) -> Result<(), String> {
        self.ensure_work_admitted(session_id)?;
        let not_found = self.session_not_found(session_id);
        let (script, automation) = if let Some(handle) = self.sessions.get_mut(session_id) {
            let automation = handle
                .automation_io
                .clone()
                .ok_or("当前会话不提供自动化 I/O 能力")?;
            (&mut handle.script, automation)
        } else {
            let (parent_id, sub_idx) = self
                .find_sub_connection_index(session_id)
                .ok_or(not_found)?;
            let handle = self.sessions.get_mut(&parent_id).ok_or("父会话不存在")?;
            let sub = &mut handle.sub_connections[sub_idx];
            let automation: Arc<dyn AutomationIo> = sub.io.clone();
            (&mut sub.script, automation)
        };
        if script.as_ref().is_some_and(|run| !run.is_finished()) {
            return Err("当前会话已有脚本正在运行".into());
        }
        *script = Some(ScriptRuntime::start(
            automation, app_handle, session_id, run_id, code,
        )?);
        self.bump_guard_revision();
        Ok(())
    }

    pub fn cancel_script(&mut self, session_id: &str, run_id: &str) -> Result<(), String> {
        let not_found = self.session_not_found(session_id);
        let script = if let Some(handle) = self.sessions.get_mut(session_id) {
            &mut handle.script
        } else {
            let (parent_id, sub_idx) = self
                .find_sub_connection_index(session_id)
                .ok_or(not_found)?;
            let handle = self.sessions.get_mut(&parent_id).ok_or("父会话不存在")?;
            &mut handle.sub_connections[sub_idx].script
        };
        if let Some(runtime) = script {
            runtime.cancel_run(run_id);
        }
        Ok(())
    }

    /// 获取活跃会话 ID
    pub fn active_id(&self) -> Option<&str> {
        self.active_id.as_deref()
    }

    /// 获取所有标签页 ID
    pub fn tab_ids(&self) -> Vec<TabId> {
        self.tab_order.clone()
    }

    /// Deterministic root ordering for guard/shutdown views: visible tab order first, then any
    /// remaining handles in sorted id order. Only root keys of `sessions` are considered; children
    /// live inside their root's `sub_connections` and are never returned as roots.
    fn ordered_root_ids(&self) -> Vec<String> {
        let mut ids = self.tab_order.clone();
        let mut seen: std::collections::HashSet<String> = ids.iter().cloned().collect();
        let mut extras: Vec<String> = self
            .sessions
            .keys()
            .filter(|id| !seen.contains(*id))
            .cloned()
            .collect();
        extras.sort();
        for id in extras {
            if seen.insert(id.clone()) {
                ids.push(id);
            }
        }
        ids
    }

    /// Current identities of live (`Connected`/`Connecting`) root sessions in deterministic order.
    pub fn live_root_identities(&self) -> Vec<RuntimeIdentity> {
        self.ordered_root_ids()
            .into_iter()
            .filter_map(|session_id| {
                let handle = self.sessions.get(&session_id)?;
                (handle.state != SessionState::Disconnected).then_some(RuntimeIdentity {
                    session_id,
                    runtime_id: handle.runtime_id,
                })
            })
            .collect()
    }

    /// Pending transfer work for one root: the scheduler's reserved active tasks and the
    /// unfinished spawned transfer tasks, whichever is larger (a single transfer can be present in
    /// both while its spawned task is starting or finishing).
    fn pending_transfer_count(handle: &ActiveSessionHandle) -> usize {
        let scheduled = handle.transfer_scheduler.active_count();
        let unfinished_tasks = handle
            .transfer_tasks
            .iter()
            .filter(|task| !task.is_finished())
            .count();
        scheduled.max(unfinished_tasks)
    }

    /// Running scripts owned by a root: its own script plus every child channel's script that has
    /// not finished yet.
    fn running_script_count(handle: &ActiveSessionHandle) -> usize {
        count_running_scripts(
            script_is_running(handle.script.as_ref()),
            handle
                .sub_connections
                .iter()
                .map(|child| script_is_running(child.script.as_ref())),
        )
    }

    /// Read-only snapshot of unfinished runtime activity grouped by root instance (D24/D25/D51).
    ///
    /// A root is listed when it is live (`Connected`/`Connecting`) or when a closed handle still
    /// owns unfinished work (for example a lingering transfer task). Closed handles without any
    /// unfinished work are omitted. Children are never listed as roots: their count is
    /// `child_count` and their running scripts roll up into `running_scripts`/`activities`.
    ///
    /// This method only reads in-memory runtime state. It never writes the Session Library, never
    /// emits events, and does not prune finished tasks or handles.
    pub fn runtime_guard_summary(&self) -> RuntimeGuardSummary {
        let mut roots: Vec<RuntimeGuardRoot> = Vec::new();
        for session_id in self.ordered_root_ids() {
            let Some(handle) = self.sessions.get(&session_id) else {
                continue;
            };
            let pending_transfer_count = Self::pending_transfer_count(handle);
            let running_scripts = Self::running_script_count(handle);
            let registered = self
                .registered_activities
                .values()
                .filter(|activity| {
                    activity.root_session_id == session_id
                        && activity.runtime_id == handle.runtime_id
                        && !activity.is_done()
                })
                .count();
            let live = handle.state != SessionState::Disconnected;
            if !live && pending_transfer_count == 0 && running_scripts == 0 && registered == 0 {
                continue;
            }
            let mut activities = build_guard_activities(pending_transfer_count, running_scripts);
            let mut grouped: std::collections::BTreeMap<(String, Option<String>), usize> =
                std::collections::BTreeMap::new();
            for activity in self.registered_activities.values().filter(|activity| {
                activity.root_session_id == session_id
                    && activity.runtime_id == handle.runtime_id
                    && !activity.is_done()
            }) {
                *grouped
                    .entry((activity.kind.clone(), activity.label.clone()))
                    .or_insert(0) += 1;
            }
            for ((kind, label), count) in grouped {
                activities.push(RuntimeGuardActivity { kind, label, count });
            }
            roots.push(RuntimeGuardRoot {
                session_id: handle.id.clone(),
                runtime_id: handle.runtime_id,
                name: handle.name.clone(),
                plugin_id: handle.plugin_id.clone(),
                saved_session_id: handle.saved_session_id.clone(),
                state: if live {
                    "connected".to_string()
                } else {
                    "disconnected".to_string()
                },
                transfer_active: pending_transfer_count > 0,
                pending_transfer_count,
                running_scripts,
                // All attached child channels owned by this root (including disconnected retained
                // terminals, which are discarded when the root closes).
                child_count: handle.sub_connections.len(),
                activities,
                draining: self.draining_roots.contains(&session_id),
            });
        }
        let active_root_count = roots
            .iter()
            .filter(|root| root.state == "connected")
            .count();
        let active_task_count = roots
            .iter()
            .map(|root| {
                root.pending_transfer_count
                    + root.running_scripts
                    + root
                        .activities
                        .iter()
                        .filter(|activity| activity.kind != "transfer" && activity.kind != "script")
                        .map(|activity| activity.count)
                        .sum::<usize>()
            })
            .sum();
        RuntimeGuardSummary {
            active_root_count,
            active_task_count,
            guard_revision: self.guard_revision,
            roots,
        }
    }

    /// Register a long-running activity owned by the live runtime generation that owns
    /// `session_id` (a root or one of its children). Refuses closed or draining runtimes, so no
    /// new work can start after an orderly close has begun. `cancel` is invoked (outside the store
    /// lock) when an authoritative drain requests work to stop.
    pub fn begin_activity(
        &mut self,
        session_id: &str,
        kind: &str,
        label: Option<String>,
        cancel: Option<Arc<dyn Fn() + Send + Sync>>,
        done: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    ) -> Result<ActivityLease, String> {
        let identity = self
            .runtime_identity(session_id)
            .ok_or_else(|| self.session_not_found(session_id))?;
        self.begin_activity_for(&identity, kind, label, cancel, done)
    }

    /// Generation-fenced work admission. The caller presents the exact root/child runtime that
    /// owns the work; a reconnect between an earlier validation and this registration is rejected
    /// instead of attaching old work to the new generation.
    pub fn begin_activity_for(
        &mut self,
        identity: &RuntimeIdentity,
        kind: &str,
        label: Option<String>,
        cancel: Option<Arc<dyn Fn() + Send + Sync>>,
        done: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    ) -> Result<ActivityLease, String> {
        if kind.trim().is_empty() || kind == "transfer" || kind == "script" {
            return Err("activity kind must be a non-empty plugin-owned kind".into());
        }
        if !self.matches_runtime(identity) {
            return Err("会话运行时已变化，拒绝注册旧连接的旧工作".into());
        }
        let root_id = self
            .root_instance_session_id(&identity.session_id)
            .ok_or_else(|| self.session_not_found(&identity.session_id))?;
        let handle = self
            .sessions
            .get(&root_id)
            .ok_or_else(|| self.session_not_found(&identity.session_id))?;
        if handle.runtime_id != identity.runtime_id {
            return Err("会话运行时已变化，拒绝注册旧连接的旧工作".into());
        }
        if handle.state == SessionState::Disconnected {
            return Err("session runtime is closed; new work is not admitted".into());
        }
        if self.draining_roots.contains(&root_id) {
            return Err("session runtime is draining; new work is not admitted".into());
        }
        self.registered_activities
            .retain(|_, activity| !activity.is_done());
        let id = self.next_activity_id;
        self.next_activity_id = self
            .next_activity_id
            .checked_add(1)
            .ok_or("activity lease id exhausted")?;
        self.registered_activities.insert(
            id,
            RegisteredActivity {
                root_session_id: root_id,
                runtime_id: handle.runtime_id,
                kind: kind.to_string(),
                label,
                cancel,
                done,
            },
        );
        self.bump_guard_revision();
        Ok(ActivityLease(id))
    }

    /// Register a non-terminal user of the live root generation (for example an open SFTP browser
    /// or session data log). The root is kept alive after its last terminal closes while a holder
    /// is registered; an explicit disconnect/exit always closes the root and invalidates holders.
    /// Holder acquire/release is intentionally outside the guard summary and never bumps
    /// `guardRevision`, so a view opening or closing cannot stale a confirmation for unrelated
    /// lossy work.
    pub fn acquire_usage_holder(
        &mut self,
        identity: &RuntimeIdentity,
        kind: &str,
        label: Option<String>,
    ) -> Result<UsageHolderLease, String> {
        if kind.trim().is_empty() || kind == "terminal" || kind == "transfer" || kind == "script" {
            return Err("usage holder kind must be a non-terminal resource kind".into());
        }
        if !self.matches_runtime(identity) {
            return Err("会话运行时已变化，拒绝登记旧连接的使用者".into());
        }
        let root_id = self
            .root_instance_session_id(&identity.session_id)
            .ok_or_else(|| self.session_not_found(&identity.session_id))?;
        let handle = self
            .sessions
            .get(&root_id)
            .ok_or_else(|| self.session_not_found(&identity.session_id))?;
        if handle.runtime_id != identity.runtime_id {
            return Err("会话运行时已变化，拒绝登记旧连接的使用者".into());
        }
        if handle.state == SessionState::Disconnected {
            return Err("session runtime is closed; new usage holders are not admitted".into());
        }
        if self.draining_roots.contains(&root_id) {
            return Err("session runtime is draining; new usage holders are not admitted".into());
        }
        // A reconnect replaces the handle and clears holders; retaining entries for a former
        // generation would let a stale lease keep the next generation alive.
        self.usage_holders.retain(|_, holder| {
            !(holder.root_session_id == root_id && holder.runtime_id != handle.runtime_id)
        });
        let id = self.next_usage_holder_id;
        self.next_usage_holder_id = self
            .next_usage_holder_id
            .checked_add(1)
            .ok_or("usage holder id exhausted")?;
        self.usage_holders.insert(
            id,
            RegisteredUsageHolder {
                root_session_id: root_id,
                runtime_id: handle.runtime_id,
                kind: kind.to_string(),
                label,
            },
        );
        Ok(UsageHolderLease(id))
    }

    /// Release one usage holder; stale or duplicate releases are no-ops.
    pub fn release_usage_holder(&mut self, lease: UsageHolderLease) -> bool {
        self.usage_holders.remove(&lease.0).is_some()
    }

    /// Release every holder of `kind` for the current root generation (backend-owned resources
    /// use this when their stop command is not tied to a frontend-held lease).
    pub fn release_usage_holders_of_kind(&mut self, session_id: &str, kind: &str) -> usize {
        self.release_usage_holders_of_kind_label(session_id, kind, None)
    }

    /// Release holders of `kind` for one root, optionally narrowed to a label (for example the
    /// logged child SessionId when a root has several independent session data logs). If the
    /// session id no longer resolves (the logged child channel was just removed), a labelled
    /// release falls back to matching that label across roots; those labels are unique runtime
    /// SessionIds. An unlabelled release never falls back to a global delete.
    pub fn release_usage_holders_of_kind_label(
        &mut self,
        session_id: &str,
        kind: &str,
        label: Option<&str>,
    ) -> usize {
        let root_id = self.root_instance_session_id(session_id);
        if root_id.is_none() && label.is_none() {
            return 0;
        }
        let before = self.usage_holders.len();
        self.usage_holders.retain(|_, holder| {
            let root_matches = match root_id.as_deref() {
                Some(root) => holder.root_session_id == root,
                None => label.is_some(),
            };
            !(root_matches
                && holder.kind == kind
                && label.is_none_or(|label| holder.label.as_deref() == Some(label)))
        });
        before - self.usage_holders.len()
    }

    fn ensure_work_admitted(&self, session_id: &str) -> Result<(), String> {
        if let Some(root) = self.root_instance_session_id(session_id) {
            if self.draining_roots.contains(&root) {
                return Err("session runtime is draining; new work is not admitted".into());
            }
            if self
                .sessions
                .get(&root)
                .is_some_and(|handle| handle.state == SessionState::Disconnected)
            {
                return Err("session runtime is closed; new work is not admitted".into());
            }
        }
        Ok(())
    }

    /// Release one activity lease; idempotent.
    pub fn end_activity(&mut self, lease: ActivityLease) {
        if self.registered_activities.remove(&lease.0).is_some() {
            self.bump_guard_revision();
        }
    }

    /// Root id whose drain currently rejects new work, if any.
    pub fn draining_root_for(&self, session_id: &str) -> Option<String> {
        let root = self.root_instance_session_id(session_id)?;
        self.draining_roots.contains(&root).then_some(root)
    }

    /// Unfinished work owned by the current generation: scheduled/spawned transfers, running
    /// root/child scripts, and registered plugin activities.
    pub fn active_work_count(&self, identity: &RuntimeIdentity) -> Result<usize, String> {
        if !self.matches_runtime(identity) {
            return Err("会话运行时已变化".into());
        }
        let Some(handle) = self.sessions.get(&identity.session_id) else {
            return Ok(0);
        };
        let registered = self
            .registered_activities
            .values()
            .filter(|activity| {
                activity.root_session_id == handle.id
                    && activity.runtime_id == handle.runtime_id
                    && !activity.is_done()
            })
            .count();
        Ok(Self::pending_transfer_count(handle) + Self::running_script_count(handle) + registered)
    }

    /// Enter the draining state for a live root generation, cancel its intrinsic tasks (transfers
    /// and scripts) and return plugin cancel callbacks to be invoked after the lock is released.
    /// Repeated calls while still draining are idempotent.
    pub fn mark_draining(
        &mut self,
        identity: &RuntimeIdentity,
    ) -> Result<Vec<Arc<dyn Fn() + Send + Sync>>, String> {
        if !self.matches_runtime(identity) {
            return Err("会话运行时已变化".into());
        }
        let Some(handle) = self.sessions.get_mut(&identity.session_id) else {
            return Err(self.session_not_found(&identity.session_id));
        };
        if handle.state == SessionState::Disconnected {
            return Err("session runtime is already closed".into());
        }
        if handle.runtime_id != identity.runtime_id {
            return Err("会话运行时已变化".into());
        }
        self.draining_roots.insert(identity.session_id.clone());
        handle.transfer_scheduler.cancel_for_shutdown();
        if let Some(script) = &handle.script {
            script.cancel();
        }
        for child in &mut handle.sub_connections {
            if let Some(script) = &child.script {
                script.cancel();
            }
        }
        let callbacks: Vec<Arc<dyn Fn() + Send + Sync>> = self
            .registered_activities
            .values()
            .filter(|activity| {
                activity.root_session_id == identity.session_id
                    && activity.runtime_id == identity.runtime_id
                    && !activity.is_done()
            })
            .filter_map(|activity| activity.cancel.clone())
            .collect();
        self.bump_guard_revision();
        Ok(callbacks)
    }

    /// Close every live root (and its children) while holding the store lock and detach their
    /// cleanup resources. The caller must complete each returned cleanup only after releasing the
    /// lock. Already-closed handles are left untouched, so a repeated call is a no-op.
    ///
    /// This is the backend primitive behind `shutdown_all_sessions_for_exit` (D25/D51). It never
    /// touches the Session Library: assets, folders, tags and definitions stay exactly as they are;
    /// only runtime instances are disconnected and turned into closed handles (their saved-asset
    /// link remains recorded for a later reconnect if the process were to keep running).
    pub fn shutdown_all_sessions(&mut self) -> ShutdownAllOutcome {
        let mut closed_roots = 0usize;
        let mut cleanups: Vec<SessionCleanup> = Vec::new();
        let mut failed: Vec<ShutdownFailure> = Vec::new();
        for session_id in self.ordered_root_ids() {
            let should_close = self
                .sessions
                .get(&session_id)
                .is_some_and(|handle| handle.state != SessionState::Disconnected);
            if !should_close {
                continue;
            }
            let Some(identity) = self.runtime_identity(&session_id) else {
                failed.push(ShutdownFailure {
                    session_id,
                    message: "session runtime identity is unavailable".to_string(),
                });
                continue;
            };
            match self.close_if_current(&identity) {
                Ok(cleanup) => {
                    // Match the interactive disconnect path: the closed root's channel counter is
                    // reset before its resources are torn down outside the lock.
                    self.reset_child_counter(&session_id);
                    closed_roots += 1;
                    cleanups.push(cleanup);
                }
                Err(message) => failed.push(ShutdownFailure {
                    session_id,
                    message,
                }),
            }
        }
        ShutdownAllOutcome {
            closed_roots,
            cleanups,
            failed,
        }
    }

    /// 获取会话句柄引用
    pub fn get_session(&self, session_id: &str) -> Option<&ActiveSessionHandle> {
        self.sessions.get(session_id)
    }

    /// 获取会话句柄可变引用
    pub fn get_session_mut(&mut self, session_id: &str) -> Option<&mut ActiveSessionHandle> {
        self.sessions.get_mut(session_id)
    }

    pub fn reset_child_counter(&mut self, parent_id: &str) {
        if let Some(handle) = self.sessions.get_mut(parent_id) {
            handle.next_child_index = 0;
        }
    }

    /// 为 Inline 传输预留当前 Session 的唯一活动槽。
    pub fn reserve_inline_transfer(
        &mut self,
        session_id: &str,
        transfer_id: &str,
    ) -> Result<std::sync::Arc<std::sync::atomic::AtomicBool>, String> {
        self.ensure_work_admitted(session_id)?;
        let not_found = self.session_not_found(session_id);
        let handle = self.sessions.get_mut(session_id).ok_or(not_found)?;
        let cancel = handle.transfer_scheduler.reserve_inline(transfer_id)?;
        self.bump_guard_revision();
        Ok(cancel)
    }

    /// 为 Auxiliary 传输预留活动槽，并返回协议循环使用的取消标志。
    pub fn transfer_start(
        &mut self,
        session_id: &str,
        transfer_id: &str,
    ) -> Result<Arc<AtomicBool>, String> {
        self.ensure_work_admitted(session_id)?;
        let not_found = self.session_not_found(session_id);
        let handle = self.sessions.get_mut(session_id).ok_or(not_found)?;
        let cancel = handle.transfer_scheduler.reserve_auxiliary(transfer_id)?;
        self.bump_guard_revision();
        Ok(cancel)
    }

    /// 精确取消当前 Session 的活动传输，调度器内部区分 Inline / Auxiliary。
    pub fn cancel_scheduled_transfer(
        &mut self,
        session_id: &str,
        transfer_id: Option<&str>,
    ) -> Result<(), String> {
        let not_found = self.session_not_found(session_id);
        let handle = self.sessions.get_mut(session_id).ok_or(not_found)?;
        handle.transfer_scheduler.cancel(transfer_id)
    }

    /// 清理当前传输占用。Auxiliary PanicGuard 与 Inline 归还端口共用此入口。
    pub fn transfer_done(&mut self, identity: &RuntimeIdentity, transfer_id: Option<&str>) {
        if !self.matches_runtime(identity) {
            return;
        }
        let session_id = identity.session_id.as_str();
        if let Some(handle) = self.sessions.get_mut(session_id) {
            if handle.transfer_scheduler.finish(transfer_id) {
                self.bump_guard_revision();
            }
        }
    }

    /// 注册传输 task 的 JoinHandle，供 close_session 等待完成。
    pub fn register_transfer_task(
        &mut self,
        identity: &RuntimeIdentity,
        handle: tokio::task::JoinHandle<()>,
    ) -> Result<(), String> {
        if !self.runtime_is_connected(identity) {
            return Err("传输所属连接已关闭或变化".into());
        }
        let session_id = identity.session_id.as_str();
        let not_found = self.session_not_found(session_id);
        let h = self.sessions.get_mut(session_id).ok_or(not_found)?;
        h.transfer_tasks.retain(|h| !h.is_finished());
        h.transfer_tasks.push(handle);
        self.bump_guard_revision();
        Ok(())
    }

    /// 获取会话状态
    pub fn session_state(&self, session_id: &str) -> Option<SessionState> {
        self.sessions.get(session_id).map(|h| h.state.clone())
    }

    /// Commit only to the originating connection and reuse the canonical cleanup owner.
    pub fn mark_disconnected(&mut self, identity: &RuntimeIdentity) -> Option<SessionCleanup> {
        let handle = self.sessions.get(&identity.session_id)?;
        if handle.runtime_id != identity.runtime_id || handle.state != SessionState::Connected {
            return None;
        }
        self.close_session(&identity.session_id).ok()
    }

    pub fn mark_sub_disconnected(
        &mut self,
        parent: &RuntimeIdentity,
        channel_id: &str,
        retain_terminal: bool,
    ) -> bool {
        let Some(handle) = self.sessions.get_mut(&parent.session_id) else {
            return false;
        };
        if handle.runtime_id != parent.runtime_id || handle.state != SessionState::Connected {
            return false;
        }
        let Some(sub) = handle
            .sub_connections
            .iter_mut()
            .find(|sub| sub.id == channel_id)
        else {
            return false;
        };
        if sub.state != SessionState::Connected {
            return false;
        }
        sub.state = SessionState::Disconnected;
        sub.retain_terminal = retain_terminal;
        if let Some(script) = &sub.script {
            script.cancel();
        }
        if let Some(flag) = &sub.stats_cancel_flag {
            flag.store(true, Ordering::Release);
        }
        self.bump_guard_revision();
        true
    }

    fn allocate_runtime_identity(&mut self, session_id: String) -> Result<RuntimeIdentity, String> {
        let id = self.next_runtime_id;
        self.next_runtime_id = id
            .checked_add(1)
            .ok_or("Session runtime identity exhausted")?;
        Ok(RuntimeIdentity {
            session_id,
            runtime_id: RuntimeId(id),
        })
    }

    pub fn runtime_identity(&self, session_id: &str) -> Option<RuntimeIdentity> {
        if let Some(root) = self.sessions.get(session_id) {
            return Some(RuntimeIdentity {
                session_id: root.id.clone(),
                runtime_id: root.runtime_id,
            });
        }
        let (parent_id, index) = self.find_sub_connection_index(session_id)?;
        let child = self.sessions.get(&parent_id)?.sub_connections.get(index)?;
        Some(RuntimeIdentity {
            session_id: child.id.clone(),
            runtime_id: child.runtime_id,
        })
    }

    pub fn matches_runtime(&self, identity: &RuntimeIdentity) -> bool {
        self.runtime_identity(&identity.session_id).as_ref() == Some(identity)
    }

    pub fn runtime_is_connected(&self, identity: &RuntimeIdentity) -> bool {
        self.connected_runtime_owner(identity).is_some()
    }

    /// Resolve the root Session for a current, connected root or child runtime.
    pub(crate) fn connected_runtime_owner(
        &self,
        identity: &RuntimeIdentity,
    ) -> Option<&ActiveSessionHandle> {
        let root = if let Some(root) = self.sessions.get(&identity.session_id) {
            root
        } else {
            let (parent_id, index) = self.find_sub_connection_index(&identity.session_id)?;
            let root = self.sessions.get(&parent_id)?;
            if root.sub_connections[index].state != SessionState::Connected {
                return None;
            }
            root
        };
        (root.runtime_id == identity.runtime_id && root.state == SessionState::Connected)
            .then_some(root)
    }

    pub fn close_if_current(
        &mut self,
        identity: &RuntimeIdentity,
    ) -> Result<SessionCleanup, String> {
        if !self.matches_runtime(identity) {
            return Err("会话运行时已变化，拒绝关闭旧连接".into());
        }
        self.close_session(&identity.session_id)
    }

    /// 启动 I/O 统计采集器（使用 std::thread + AtomicBool 取消，无需 tokio runtime）。
    fn start_stats_collector(
        app_handle: tauri::AppHandle,
        identity: RuntimeIdentity,
        io: Arc<SessionIo>,
        connected_at: Option<u64>,
        cancel_flag: Arc<AtomicBool>,
    ) {
        Self::spawn_stats_collector(app_handle, identity, io, connected_at, cancel_flag);
    }

    pub fn spawn_stats_collector(
        app_handle: tauri::AppHandle,
        identity: RuntimeIdentity,
        io: Arc<SessionIo>,
        connected_at: Option<u64>,
        cancel_flag: Arc<AtomicBool>,
    ) {
        stats::register_stats_collector(app_handle, identity, io, connected_at, cancel_flag);
    }
}

impl Drop for SessionStore {
    fn drop(&mut self) {
        for pending in self.pending_exit_cleanups.drain(..) {
            pending.cleanup.schedule();
        }
        let ids: Vec<String> = self.sessions.keys().cloned().collect();
        for id in ids {
            let _ = self.close_session(&id).map(SessionCleanup::schedule);
        }
    }
}

mod stats;

#[cfg(test)]
#[path = "session_store/tests.rs"]
mod persistence_tests;
