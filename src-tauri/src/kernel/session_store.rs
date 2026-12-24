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
use tauri::Emitter;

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
                Ok(()) => {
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
                Ok(()) => self.data_plane = None,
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
            match catch_unwind(AssertUnwindSafe(|| service.shutdown())) {
                Ok(()) => self.service = None,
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

/// Runtime resources detached atomically from the SessionStore. Shutdown and joins must run
/// after releasing its lock; protocol-owned resources remain opaque capabilities here.
///
/// `finish`/`finish_retryable` are re-entrant: a failed attempt (a transfer join timeout or a
/// panicking service/data-plane shutdown) keeps the unfinished resources inside this owner so a
/// later call can retry them instead of reporting success early.
#[must_use = "Session cleanup must be awaited or scheduled outside the SessionStore lock"]
pub struct SessionCleanup {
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
    pub fn schedule(mut self) {
        tauri::async_runtime::spawn(async move {
            // Background lifecycle callbacks have no caller to retry them. Try a few times so a
            // transient transfer join timeout is not detached on the first miss; a permanently
            // stuck resource is still reported as an error instead of being ignored.
            for attempt in 1..=3 {
                match self.finish_retryable().await {
                    Ok(()) => return,
                    Err(error) if attempt == 3 => log::error!("{error}"),
                    Err(error) => {
                        log::warn!("后台会话清理未完成（第 {attempt} 次），将重试: {error}");
                        tokio::time::sleep(Duration::from_millis(500)).await;
                    }
                }
            }
        });
    }

    #[cfg(test)]
    pub(crate) fn set_transfer_join_timeout(&mut self, timeout: Duration) {
        self.transfer_join_timeout = timeout;
    }
}

/// I/O 统计快照
#[derive(Debug, Clone, Serialize)]
pub struct SessionStats {
    pub runtime_id: RuntimeId,
    pub tab_id: String,
    pub tx_bytes: u64,
    pub rx_bytes: u64,
    pub connected_at: Option<u64>,
}

// ── Runtime guard summary (D24/D25/D51) ─────────────────────────────
//
// Read-only, in-memory view of unfinished runtime activity used by the disconnect and exit
// preflight surfaces. It is derived on demand from the live SessionStore handles; nothing here is
// persisted, written to the Session Library, or emits a library event.

/// One kind of unfinished activity owned by a root instance.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeGuardActivity {
    /// Stable kind token: `"transfer"`, `"script"`, `"journald"`, `"modbus_watch"`,
    /// `"trdp_capture"`, `"iperf_client"` or `"sftp_save"`. Clients localize the label
    /// themselves.
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub count: usize,
}

/// Root-level activity summary. Children never appear as roots; their running scripts roll up
/// into the owning root's `runningScripts`/activities and their count is `childCount`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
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

#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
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
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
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
            data_plane.request_shutdown();
        }
        for sub in &mut self.sub_connections {
            if let Some(flag) = &sub.stats_cancel_flag {
                flag.store(true, Ordering::SeqCst);
            }
            if let Some(data_plane) = &sub.data_plane {
                data_plane.request_shutdown();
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
        std::mem::take(&mut self.pending_exit_cleanups)
    }

    /// Return pending exit cleanups after a retry pass. Entries that completed are omitted; the
    /// remaining entries stay owned by the store for the next call. Any pending transition bumps
    /// the guard revision so confirmations bound to the previous cleanup state become stale.
    pub fn restore_pending_exit_cleanups(&mut self, pending: Vec<PendingExitCleanup>) {
        let changed = !self.pending_exit_cleanups.is_empty() || !pending.is_empty();
        self.pending_exit_cleanups = pending;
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
        std::thread::spawn(move || {
            let mut last_tx = 0;
            let mut last_rx = 0;
            loop {
                std::thread::sleep(Duration::from_secs(1));
                if cancel_flag.load(Ordering::SeqCst) {
                    break;
                }
                let tx = io.tx_bytes();
                let rx = io.rx_bytes();
                if tx != last_tx || rx != last_rx {
                    last_tx = tx;
                    last_rx = rx;
                    let _ = app_handle.emit(
                        "session-stats",
                        SessionStats {
                            tab_id: identity.session_id.clone(),
                            runtime_id: identity.runtime_id,
                            tx_bytes: tx,
                            rx_bytes: rx,
                            connected_at,
                        },
                    );
                }
            }
        });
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

#[cfg(test)]
mod persistence_tests {
    use super::*;

    fn try_create_test_container(
        store: &mut SessionStore,
        id: &str,
        name: &str,
        params: serde_json::Value,
    ) -> Result<RuntimeIdentity, String> {
        store.create_container_session(
            ContainerSessionCreateOptions {
                name: name.into(),
                plugin_id: "dummy".into(),
                endpoint: "local".into(),
                params,
                transfer_enabled: false,
                transfer_protocol: None,
                send_bar_enabled: false,
                id_override: Some(id.into()),
            },
            ContainerSessionRuntime::default(),
        )
    }

    fn create_test_container_with(
        store: &mut SessionStore,
        id: &str,
        name: &str,
        params: serde_json::Value,
    ) -> RuntimeIdentity {
        try_create_test_container(store, id, name, params).unwrap()
    }

    fn create_test_container(store: &mut SessionStore, id: &str) -> RuntimeIdentity {
        create_test_container_with(store, id, "test", serde_json::json!({}))
    }

    struct TestStream(std::sync::mpsc::Receiver<Vec<u8>>);

    impl crate::transport::BlockingByteStream for TestStream {
        fn read(
            &mut self,
            buf: &mut [u8],
        ) -> Result<crate::transport::ReadStatus, crate::transport::TransportError> {
            match self.0.recv_timeout(Duration::from_millis(1)) {
                Ok(bytes) => {
                    buf[..bytes.len()].copy_from_slice(&bytes);
                    Ok(crate::transport::ReadStatus::Data(bytes.len()))
                }
                Err(_) => Ok(crate::transport::ReadStatus::Idle),
            }
        }
        fn write_all(&mut self, _: &[u8]) -> Result<(), crate::transport::TransportError> {
            Ok(())
        }
        fn flush(&mut self) -> Result<(), crate::transport::TransportError> {
            Ok(())
        }
        fn shutdown(&mut self) -> Result<(), crate::transport::TransportError> {
            Ok(())
        }
    }

    fn test_child(
        identity: &RuntimeIdentity,
    ) -> (
        SubConnection,
        std::sync::mpsc::Sender<Vec<u8>>,
        std::sync::mpsc::Receiver<RuntimeIdentity>,
    ) {
        let (input, rx) = std::sync::mpsc::channel();
        let runtime = crate::transport::DataPlaneRuntime::spawn(Box::new(TestStream(rx)));
        let io = Arc::new(SessionIo::new(Some(runtime.handle.clone()), None, "utf-8"));
        let (delivered, delivery) = std::sync::mpsc::channel();
        let plane = SessionDataPlane::attach_paused(
            runtime,
            identity.clone(),
            Box::new(move |identity, _| {
                let _ = delivered.send(identity);
            }),
            Box::new(|_, _| {}),
        )
        .unwrap();
        (
            SubConnection::new(
                identity.session_id.clone(),
                "child".into(),
                plane,
                io,
                0,
                false,
            ),
            input,
            delivery,
        )
    }

    fn try_create_test_stream_with_connection(
        store: &mut SessionStore,
        id: &str,
        params: serde_json::Value,
        conn: ProtocolConnection,
    ) -> Result<RuntimeIdentity, String> {
        store.create_session_with_stats(
            SessionCreateOptions {
                name: "test".into(),
                plugin_id: "dummy".into(),
                endpoint: "local".into(),
                params,
                transfer_enabled: false,
                transfer_protocol: None,
                send_bar_enabled: false,
                id_override: Some(id.into()),
            },
            conn,
            Box::new(|_, _| {}),
            Box::new(|_, _| {}),
            |_, _, _, _| {},
        )
    }

    fn create_test_stream_with(
        store: &mut SessionStore,
        id: &str,
        params: serde_json::Value,
    ) -> (
        Result<RuntimeIdentity, String>,
        std::sync::mpsc::Sender<Vec<u8>>,
    ) {
        let (input, rx) = std::sync::mpsc::channel();
        let runtime = crate::transport::DataPlaneRuntime::spawn(Box::new(TestStream(rx)));
        let conn = ProtocolConnection {
            data_plane: Some(runtime),
            service: None,
            file_transfer: None,
            channel_factory: None,
            on_attached: None,
            teardown_delay: Duration::ZERO,
        };
        let result = try_create_test_stream_with_connection(store, id, params, conn);
        (result, input)
    }

    fn close_all_test_sessions(store: &mut SessionStore) {
        let ids: Vec<String> = store.sessions.keys().cloned().collect();
        for id in ids {
            if let Some(identity) = store.runtime_identity(&id) {
                if store.session_state(&id) != Some(SessionState::Disconnected) {
                    if let Ok(cleanup) = store.close_if_current(&identity) {
                        cleanup.join_resources();
                    }
                }
            }
        }
        store.sessions.clear();
    }

    #[test]
    fn stale_runtime_cannot_close_replace_or_register_children_of_a_new_connection() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        let old = create_test_container(&mut store, &id);
        store.close_if_current(&old).unwrap().join_resources();
        let current = create_test_container(&mut store, &id);
        assert!(current.runtime_id.0 > old.runtime_id.0);
        assert!(store.close_if_current(&old).is_err());
        assert!(store.mark_disconnected(&old).is_none());
        assert!(store.activate_data_plane(&old).is_err());
        let (child, _, _) = test_child(&old.for_session("old-child".into()));
        assert!(store.add_sub_connection(&id, child).is_err());
        assert!(store.runtime_is_connected(&current));
        assert!(store.sessions[&id].sub_connections.is_empty());
        let child_id = "io-child".to_string();
        let (child, _, _) = test_child(&current.for_session(child_id.clone()));
        store.add_sub_connection(&id, child).unwrap();
        assert!(store
            .connected_runtime_owner(&old.for_session(child_id.clone()))
            .is_none());
        assert_eq!(
            store
                .connected_runtime_owner(&current.for_session(child_id.clone()))
                .map(|owner| &owner.plugin_id),
            store.get_session(&id).map(|owner| &owner.plugin_id),
        );
        assert!(store
            .io_for_runtime(&old.for_session(child_id.clone()))
            .is_err());
        assert!(store
            .io_for_runtime(&current.for_session(child_id.clone()))
            .is_ok());
        store.close_if_current(&current).unwrap().join_resources();
        assert!(store
            .io_for_runtime(&current.for_session(child_id))
            .is_err());
        store.sessions.clear();
    }

    #[test]
    fn child_data_waits_for_both_parent_and_child_publication_in_either_order() {
        for parent_first in [false, true] {
            let mut store = SessionStore::new();
            let parent = create_test_container(&mut store, &uuid::Uuid::new_v4().to_string());
            let identity = parent.for_session("child".into());
            let (child, input, delivery) = test_child(&identity);
            store.add_sub_connection(&parent.session_id, child).unwrap();
            input.send(vec![42]).unwrap();
            let (first, second) = if parent_first {
                (&parent, &identity)
            } else {
                (&identity, &parent)
            };
            store.activate_data_plane(first).unwrap();
            assert!(delivery.recv_timeout(Duration::from_millis(30)).is_err());
            store.activate_data_plane(second).unwrap();
            assert_eq!(
                delivery.recv_timeout(Duration::from_secs(2)).unwrap(),
                identity
            );
            store.close_if_current(&parent).unwrap().join_resources();
            store.sessions.clear();
        }
    }

    #[test]
    fn credential_reference_in_use_tracks_captured_instance_configuration() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        let identity = create_test_container(&mut store, &id);
        store.get_session_mut(&id).unwrap().params = serde_json::json!({
            "auth": { "credential_account": "ssh-session:asset:old" },
            "list": ["unrelated"]
        });
        assert!(store.credential_reference_in_use("ssh-session:asset:old"));
        assert!(!store.credential_reference_in_use("ssh-session:asset:new"));
        assert!(!store.credential_reference_in_use("ssh-session:asset:other"));

        // A disconnected instance keeps its captured configuration for an original-target retry,
        // so the old reference remains in use until the handle is actually released.
        store.close_if_current(&identity).unwrap().join_resources();
        assert!(store.credential_reference_in_use("ssh-session:asset:old"));
        store.sessions.clear();
        assert!(!store.credential_reference_in_use("ssh-session:asset:old"));

        // A connect that resolved the same generation before its handle exists pins it too.
        let pending_id = uuid::Uuid::new_v4().to_string();
        assert!(store.pin_pending_credential_accounts(
            &pending_id,
            ["ssh-session:asset:pending".to_string()],
        ));
        assert!(store.credential_reference_in_use("ssh-session:asset:pending"));
        store.clear_pending_instance_source(&pending_id);
        assert!(!store.credential_reference_in_use("ssh-session:asset:pending"));
    }

    #[test]
    fn creating_an_unrelated_session_keeps_disconnected_handles_and_captured_source() {
        let mut store = SessionStore::new();
        assert_eq!(store.max_active_root_sessions(), 64);
        assert_eq!(store.active_root_count(), 0);
        let id_a = uuid::Uuid::new_v4().to_string();
        let id_b = uuid::Uuid::new_v4().to_string();
        let id_c = uuid::Uuid::new_v4().to_string();
        let asset = "asset-a";
        let definition = serde_json::json!({ "workspace": { "safe": 1 } });
        let params_a = serde_json::json!({ "host": "a.example", "encoding": "utf-8" });

        store
            .prepare_instance_source(&id_a, source(Some(asset), definition.clone(), 7))
            .unwrap();
        let old_a = create_test_container_with(&mut store, &id_a, "A", params_a.clone());
        assert_eq!(store.active_root_count(), 1);
        store.close_if_current(&old_a).unwrap().join_resources();
        assert_eq!(store.session_state(&id_a), Some(SessionState::Disconnected));
        assert_eq!(store.active_root_count(), 0);

        // Another disconnected handle C exists before B is created.
        let old_c = create_test_container_with(
            &mut store,
            &id_c,
            "C",
            serde_json::json!({ "host": "c.example" }),
        );
        store.close_if_current(&old_c).unwrap().join_resources();

        let b = create_test_container(&mut store, &id_b);
        assert_eq!(store.active_root_count(), 1);
        assert_eq!(store.get_session(&id_b).unwrap().runtime_id, b.runtime_id);
        assert_eq!(store.tab_ids(), vec![id_b.clone()]);

        // Creating B neither purged A/C nor changed A's captured retry snapshot.
        let handle_a = store
            .get_session(&id_a)
            .expect("A remains after creating B");
        assert_eq!(handle_a.state, SessionState::Disconnected);
        assert_eq!(handle_a.runtime_id, old_a.runtime_id);
        assert_eq!(handle_a.saved_session_id.as_deref(), Some(asset));
        assert_eq!(handle_a.definition, definition);
        assert_eq!(handle_a.definition_revision, 7);
        assert_eq!(handle_a.params, params_a);
        assert_eq!(
            store.instance_saved_session_id(&id_a).as_deref(),
            Some(asset)
        );
        assert_eq!(
            store.instance_definition(&id_a),
            Some((definition.clone(), 7))
        );
        assert_eq!(
            store.session_generation(&id_a),
            Some((
                old_a.runtime_id,
                Some(asset.to_string()),
                "dummy".to_string()
            ))
        );
        let handle_c = store
            .get_session(&id_c)
            .expect("C remains after creating B");
        assert_eq!(handle_c.state, SessionState::Disconnected);
        assert_eq!(handle_c.runtime_id, old_c.runtime_id);

        // The reconnect resolver reads the preserved snapshot from the retained handle and
        // prepares it for the new runtime generation.
        let preserved_source = InstanceSource {
            saved_session_id: store.instance_saved_session_id(&id_a),
            definition: store.instance_definition(&id_a).unwrap().0,
            definition_revision: store.instance_definition(&id_a).unwrap().1,
        };
        assert_eq!(preserved_source, source(Some(asset), definition.clone(), 7));
        store
            .prepare_instance_source(&id_a, preserved_source)
            .unwrap();
        let new_a = create_test_container_with(
            &mut store,
            &id_a,
            "A",
            serde_json::json!({ "host": "retry.example", "encoding": "utf-8" }),
        );
        assert!(new_a.runtime_id.0 > old_a.runtime_id.0);
        assert!(store.pending_instance_source(&id_a).is_none());
        assert_eq!(store.session_state(&id_a), Some(SessionState::Connected));
        assert_eq!(
            store.instance_saved_session_id(&id_a).as_deref(),
            Some(asset)
        );
        assert_eq!(
            store.instance_definition(&id_a),
            Some((definition.clone(), 7))
        );
        assert_eq!(
            store.get_session(&id_a).unwrap().params["host"],
            "retry.example"
        );
        assert_eq!(store.active_root_count(), 2);
        assert_eq!(
            store.sessions.len(),
            3,
            "A, B and the still-disconnected C all remain"
        );

        // Children resolve to the owning root's current generation.
        let child_id = "generation-child".to_string();
        let (child, _child_input, _delivery) = test_child(&new_a.for_session(child_id.clone()));
        store.add_sub_connection(&id_a, child).unwrap();
        assert_eq!(
            store.session_generation(&child_id),
            Some((
                new_a.runtime_id,
                Some(asset.to_string()),
                "dummy".to_string()
            ))
        );
        assert_eq!(store.session_generation("missing-session"), None);

        close_all_test_sessions(&mut store);
    }

    #[test]
    fn creating_a_stream_session_keeps_disconnected_snapshots_and_reconnects_with_captured_source()
    {
        let mut store = SessionStore::new();
        let id_a = uuid::Uuid::new_v4().to_string();
        let id_b = uuid::Uuid::new_v4().to_string();
        let id_c = uuid::Uuid::new_v4().to_string();
        let asset = "stream-asset-a";
        let definition = serde_json::json!({ "layout": ["x"] });
        let params_a = serde_json::json!({ "encoding": "utf-8", "host": "stream-a.example" });

        store
            .prepare_instance_source(&id_a, source(Some(asset), definition.clone(), 11))
            .unwrap();
        let (created_a, _input_a) = create_test_stream_with(&mut store, &id_a, params_a.clone());
        let old_a = created_a.unwrap();
        store.close_if_current(&old_a).unwrap().join_resources();
        assert_eq!(store.session_state(&id_a), Some(SessionState::Disconnected));
        assert_eq!(store.active_root_count(), 0);

        let old_c = create_test_container(&mut store, &id_c);
        store.close_if_current(&old_c).unwrap().join_resources();

        let (created_b, _input_b) = create_test_stream_with(
            &mut store,
            &id_b,
            serde_json::json!({ "encoding": "utf-8" }),
        );
        let b = created_b.unwrap();
        assert_eq!(store.active_root_count(), 1);
        assert_eq!(store.session_state(&id_a), Some(SessionState::Disconnected));
        assert_eq!(store.session_state(&id_c), Some(SessionState::Disconnected));
        assert_eq!(
            store.instance_saved_session_id(&id_a).as_deref(),
            Some(asset)
        );
        assert_eq!(
            store.instance_definition(&id_a),
            Some((definition.clone(), 11))
        );
        assert_eq!(store.get_session(&id_a).unwrap().params, params_a);

        // No new pending source: the retry uses the captured binding from the preserved handle.
        let (retried_a, _input_retried_a) = create_test_stream_with(
            &mut store,
            &id_a,
            serde_json::json!({ "encoding": "utf-8", "host": "retry.example" }),
        );
        let new_a = retried_a.unwrap();
        assert!(new_a.runtime_id.0 > old_a.runtime_id.0);
        assert_eq!(store.session_state(&id_a), Some(SessionState::Connected));
        assert_eq!(
            store.instance_saved_session_id(&id_a).as_deref(),
            Some(asset)
        );
        assert_eq!(store.instance_definition(&id_a), Some((definition, 11)));
        assert_eq!(
            store.get_session(&id_a).unwrap().params["host"],
            "retry.example"
        );
        assert!(store.pending_instance_source(&id_a).is_none());
        assert_eq!(store.session_state(&id_c), Some(SessionState::Disconnected));
        assert_eq!(store.active_root_count(), 2);

        assert_eq!(
            store.session_generation(&id_a),
            Some((
                new_a.runtime_id,
                Some(asset.to_string()),
                "dummy".to_string()
            ))
        );
        assert_eq!(
            store.session_generation(&id_b),
            Some((b.runtime_id, None, "dummy".to_string()))
        );
        close_all_test_sessions(&mut store);
    }

    #[test]
    fn failed_replacement_attempts_keep_disconnected_handle_and_pending_source_intact() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        let asset = "asset-retry";
        let definition = serde_json::json!({ "workspace": { "safe": 1 } });
        let params = serde_json::json!({ "host": "original.example", "encoding": "utf-8" });
        store
            .prepare_instance_source(&id, source(Some(asset), definition.clone(), 3))
            .unwrap();
        let (created, _input) = create_test_stream_with(&mut store, &id, params.clone());
        let old = created.unwrap();

        // A connected handle is never overwritten.
        let connected_error =
            try_create_test_container(&mut store, &id, "replacement", serde_json::json!({}))
                .unwrap_err();
        assert!(connected_error.contains("拒绝覆盖"), "{connected_error}");
        assert_eq!(store.get_session(&id).unwrap().runtime_id, old.runtime_id);
        assert_eq!(store.session_state(&id), Some(SessionState::Connected));

        store.close_if_current(&old).unwrap().join_resources();
        assert_eq!(store.session_state(&id), Some(SessionState::Disconnected));

        let pending_definition = serde_json::json!({ "workspace": { "pending": true } });
        store
            .prepare_instance_source(&id, source(Some(asset), pending_definition.clone(), 9))
            .unwrap();
        let before_order = store.tab_ids();
        let before_names = store.session_names.clone();
        let before_pending = store.pending_instance_source(&id).cloned();

        // Invalid id (container creation validator).
        let invalid_error =
            try_create_test_container(&mut store, "not-a-uuid", "invalid", serde_json::json!({}))
                .unwrap_err();
        assert!(
            invalid_error.contains("无效的 session_id 格式"),
            "{invalid_error}"
        );

        // A stream creation without a DataPlane fails after capacity/overwrite checks.
        let missing_plane_error = try_create_test_stream_with_connection(
            &mut store,
            &id,
            serde_json::json!({ "encoding": "utf-8" }),
            ProtocolConnection {
                data_plane: None,
                service: None,
                file_transfer: None,
                channel_factory: None,
                on_attached: None,
                teardown_delay: Duration::ZERO,
            },
        )
        .unwrap_err();
        assert!(
            missing_plane_error.contains("requires a DataPlane"),
            "{missing_plane_error}"
        );

        let handle = store
            .get_session(&id)
            .expect("disconnected handle survives failed attempts");
        assert_eq!(handle.state, SessionState::Disconnected);
        assert_eq!(handle.runtime_id, old.runtime_id);
        assert_eq!(handle.saved_session_id.as_deref(), Some(asset));
        assert_eq!(handle.definition, definition);
        assert_eq!(handle.definition_revision, 3);
        assert_eq!(handle.params, params);
        assert_eq!(store.tab_ids(), before_order);
        assert_eq!(store.session_names, before_names);
        assert_eq!(store.pending_instance_source(&id).cloned(), before_pending);
        assert_eq!(store.active_root_count(), 0);

        // The preserved pending source is still consumed by a later successful replacement.
        let replacement = create_test_container_with(
            &mut store,
            &id,
            "replaced",
            serde_json::json!({ "host": "new.example" }),
        );
        assert!(replacement.runtime_id.0 > old.runtime_id.0);
        assert_eq!(
            store.instance_definition(&id),
            Some((pending_definition, 9))
        );
        assert!(store.pending_instance_source(&id).is_none());
        close_all_test_sessions(&mut store);
    }

    #[test]
    fn active_root_budget_counts_only_live_roots_and_rejects_replacement_at_capacity() {
        let mut store = SessionStore::new();
        let max = store.max_active_root_sessions();
        assert_eq!(max, 64);
        let id_a = uuid::Uuid::new_v4().to_string();
        let asset = "asset-capacity";
        let definition = serde_json::json!({ "rows": [1] });
        let params = serde_json::json!({ "host": "a.example" });
        store
            .prepare_instance_source(&id_a, source(Some(asset), definition.clone(), 5))
            .unwrap();
        let old_a = create_test_container_with(&mut store, &id_a, "A", params.clone());
        store.close_if_current(&old_a).unwrap().join_resources();
        assert_eq!(store.active_root_count(), 0);
        assert_eq!(store.sessions.len(), 1);

        let mut live = Vec::new();
        for _ in 0..max {
            let id = uuid::Uuid::new_v4().to_string();
            live.push((id.clone(), create_test_container(&mut store, &id)));
        }
        assert_eq!(store.active_root_count(), max);
        assert_eq!(
            store.sessions.len(),
            max + 1,
            "the disconnected snapshot is retained and does not consume the budget"
        );

        // Disconnecting one live root opens exactly one budget slot; the snapshot remains.
        let (freed_id, freed_identity) = live.pop().unwrap();
        store
            .close_if_current(&freed_identity)
            .unwrap()
            .join_resources();
        assert_eq!(store.active_root_count(), max - 1);
        assert_eq!(store.sessions.len(), max + 1);

        // Refill the slot with a fresh session.
        let extra_id = uuid::Uuid::new_v4().to_string();
        let extra = create_test_container(&mut store, &extra_id);
        assert_eq!(store.active_root_count(), max);
        assert_eq!(store.sessions.len(), max + 2);
        assert_eq!(store.session_state(&id_a), Some(SessionState::Disconnected));
        assert_eq!(
            store.session_state(&freed_id),
            Some(SessionState::Disconnected)
        );

        // Reconnecting A would add another active root, so it is rejected at capacity while
        // its snapshot, pending source, tab order and cached names remain intact.
        let pending_definition = serde_json::json!({ "rows": [2, 3] });
        store
            .prepare_instance_source(&id_a, source(Some(asset), pending_definition.clone(), 6))
            .unwrap();
        let pending_before = store.pending_instance_source(&id_a).cloned();
        let order_before = store.tab_ids();
        let names_before = store.session_names.clone();
        let error = try_create_test_container(&mut store, &id_a, "A retry", serde_json::json!({}))
            .unwrap_err();
        assert!(error.contains(&max.to_string()), "{error}");
        let handle_a = store.get_session(&id_a).unwrap();
        assert_eq!(handle_a.state, SessionState::Disconnected);
        assert_eq!(handle_a.runtime_id, old_a.runtime_id);
        assert_eq!(handle_a.saved_session_id.as_deref(), Some(asset));
        assert_eq!(handle_a.definition, definition);
        assert_eq!(handle_a.definition_revision, 5);
        assert_eq!(handle_a.params, params);
        assert_eq!(
            store.pending_instance_source(&id_a).cloned(),
            pending_before
        );
        assert_eq!(store.tab_ids(), order_before);
        assert_eq!(store.session_names, names_before);
        assert_eq!(store.active_root_count(), max);
        assert_eq!(store.sessions.len(), max + 2);

        // Creating a brand-new session at capacity is also rejected without consuming its
        // pending source or touching existing handles.
        let new_id = uuid::Uuid::new_v4().to_string();
        store
            .prepare_instance_source(&new_id, source(None, serde_json::json!({ "new": true }), 1))
            .unwrap();
        let new_error =
            try_create_test_container(&mut store, &new_id, "new", serde_json::json!({}))
                .unwrap_err();
        assert!(new_error.contains(&max.to_string()), "{new_error}");
        assert!(store.get_session(&new_id).is_none());
        assert!(store.pending_instance_source(&new_id).is_some());
        assert_eq!(store.sessions.len(), max + 2);

        // Release one slot; retrying A now succeeds using the pending source and snapshot.
        store.close_if_current(&extra).unwrap().join_resources();
        assert_eq!(store.active_root_count(), max - 1);
        let new_a = create_test_container_with(
            &mut store,
            &id_a,
            "A",
            serde_json::json!({ "host": "retry" }),
        );
        assert!(new_a.runtime_id.0 > old_a.runtime_id.0);
        assert_eq!(store.active_root_count(), max);
        assert_eq!(
            store.instance_definition(&id_a),
            Some((pending_definition, 6))
        );
        assert!(store.pending_instance_source(&id_a).is_none());
        assert_eq!(
            store
                .pending_instance_source(&new_id)
                .map(|pending| pending.definition.clone()),
            Some(serde_json::json!({ "new": true }))
        );

        close_all_test_sessions(&mut store);
    }

    #[test]
    fn replace_instance_params_adopts_workspace_config_without_changing_runtime_identity() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        let identity = create_test_container(&mut store, &id);
        store
            .replace_instance_params(
                &id,
                serde_json::json!({ "server": {}, "client": { "host": "127.0.0.1" } }),
            )
            .unwrap();
        let handle = store.get_session(&id).unwrap();
        assert_eq!(handle.runtime_id, identity.runtime_id);
        assert_eq!(handle.params["client"]["host"], "127.0.0.1");
        assert_eq!(handle.state, SessionState::Connected);
        assert!(store
            .replace_instance_params("missing", serde_json::json!({}))
            .is_err());
        assert!(store
            .replace_instance_params(&id, serde_json::json!("not-object"))
            .is_err());
        store.close_if_current(&identity).unwrap().join_resources();
        store.sessions.clear();
    }

    #[test]
    fn closing_a_slow_service_releases_the_store_before_shutdown() {
        use std::sync::{mpsc, Mutex};
        struct SlowService {
            started: mpsc::Sender<()>,
            release: Mutex<mpsc::Receiver<()>>,
        }
        impl SessionService for SlowService {
            fn shutdown(&self) {
                self.started.send(()).expect("started");
                self.release
                    .lock()
                    .expect("release lock")
                    .recv_timeout(Duration::from_secs(2))
                    .expect("release cleanup");
            }
        }
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let mut store = SessionStore::new();
        let id = store
            .create_container_session(
                ContainerSessionCreateOptions {
                    name: "slow".into(),
                    plugin_id: "dummy".into(),
                    endpoint: "local".into(),
                    params: serde_json::json!({}),
                    transfer_enabled: false,
                    transfer_protocol: None,
                    send_bar_enabled: false,
                    id_override: None,
                },
                ContainerSessionRuntime {
                    service: Some(Arc::new(SlowService {
                        started: started_tx,
                        release: Mutex::new(release_rx),
                    })),
                    file_transfer: None,
                    channel_factory: None,
                    io: None,
                    automation_io: None,
                    attachment: None,
                    teardown_delay: Duration::ZERO,
                },
            )
            .expect("session");
        let store = Arc::new(Mutex::new(store));
        let cleanup = store
            .lock()
            .expect("store")
            .close_if_current(&id)
            .expect("detach resources");
        assert!(
            started_rx.try_recv().is_err(),
            "close_session must not call plugin shutdown under the lock"
        );
        let worker = std::thread::spawn(move || cleanup.join_resources());
        started_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("shutdown started");
        {
            let mut unlocked = store
                .try_lock()
                .expect("sibling Session operations remain available");
            assert_eq!(
                unlocked.session_state(&id.session_id),
                Some(SessionState::Disconnected)
            );
            unlocked.sessions.clear();
        }
        release_tx.send(()).expect("finish service");
        worker.join().expect("cleanup worker");
    }
    fn source(saved: Option<&str>, definition: serde_json::Value, revision: u64) -> InstanceSource {
        InstanceSource {
            saved_session_id: saved.map(str::to_string),
            definition,
            definition_revision: revision,
        }
    }

    #[test]
    fn binding_a_temporary_instance_attaches_the_saved_asset_without_rebinding() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        let temp_params = serde_json::json!({
            "host": "temp.example",
            "auth": { "credential_account": "temp-credential" }
        });
        let identity = create_test_container_with(&mut store, &id, "test", temp_params);
        assert_eq!(store.instance_saved_session_id(&id), None);
        let persisted_params = serde_json::json!({
            "host": "saved.example",
            "auth": { "credential_account": "ssh-session:asset-new:credential" }
        });
        let definition = serde_json::json!({ "watch_rows": [1, 2] });
        store
            .bind_instance_to_saved_asset(
                &id,
                "asset-new",
                persisted_params.clone(),
                definition.clone(),
                4,
            )
            .unwrap();
        assert_eq!(
            store.get_session(&id).unwrap().params,
            persisted_params,
            "Save As adopts the asset's persisted params (including credential references)"
        );
        assert!(store.credential_reference_in_use("ssh-session:asset-new:credential"));
        assert!(!store.credential_reference_in_use("temp-credential"));
        assert_eq!(
            store.instance_saved_session_id(&id).as_deref(),
            Some("asset-new")
        );
        assert_eq!(
            store.instance_definition(&id),
            Some((definition.clone(), 4))
        );
        assert_eq!(store.instance_plugin_id(&id).as_deref(), Some("dummy"));
        assert_eq!(store.runtime_identity(&id), Some(identity.clone()));

        // Non-object params are rejected exactly like replace_instance_params, without
        // changing the existing binding, definition or params.
        let error = store
            .bind_instance_to_saved_asset(
                &id,
                "asset-new",
                serde_json::json!("not-object"),
                serde_json::json!({}),
                9,
            )
            .unwrap_err();
        assert!(error.contains("JSON object"), "{error}");
        assert_eq!(store.get_session(&id).unwrap().params, persisted_params);
        assert_eq!(
            store.instance_definition(&id),
            Some((definition.clone(), 4))
        );

        // A bound instance cannot silently jump to a different asset.
        let error = store
            .bind_instance_to_saved_asset(
                &id,
                "asset-other",
                serde_json::json!({ "host": "other" }),
                serde_json::json!({}),
                1,
            )
            .unwrap_err();
        assert!(error.contains("asset-new"), "{error}");
        assert_eq!(
            store.instance_saved_session_id(&id).as_deref(),
            Some("asset-new")
        );
        assert_eq!(store.instance_definition(&id), Some((definition, 4)));
        assert_eq!(store.get_session(&id).unwrap().params, persisted_params);
        assert_eq!(store.runtime_identity(&id), Some(identity.clone()));
        store.close_if_current(&identity).unwrap().join_resources();
        store.sessions.clear();
    }

    #[test]
    fn pending_source_binds_saved_asset_and_definition_for_multiple_instances() {
        let mut store = SessionStore::new();
        let first = uuid::Uuid::new_v4().to_string();
        let second = uuid::Uuid::new_v4().to_string();
        let asset = "saved-asset-a";
        let definition =
            serde_json::json!({ "format": "tauterm-trdp-workspace/v2", "objects": [] });

        store
            .prepare_instance_source(&first, source(Some(asset), definition.clone(), 3))
            .unwrap();
        assert!(store.pending_instance_source(&first).is_some());
        create_test_container(&mut store, &first);
        assert!(store.pending_instance_source(&first).is_none());

        store
            .prepare_instance_source(
                &second,
                source(Some(asset), serde_json::json!({ "copy": 2 }), 4),
            )
            .unwrap();
        create_test_container(&mut store, &second);

        // The same saved asset can back multiple independent runtime instances.
        assert_eq!(store.sessions.len(), 2);
        assert_eq!(
            store.instance_saved_session_id(&first).as_deref(),
            Some(asset)
        );
        assert_eq!(
            store.instance_saved_session_id(&second).as_deref(),
            Some(asset)
        );
        assert_eq!(store.instance_definition(&first), Some((definition, 3)));
        assert_eq!(
            store.instance_definition(&second),
            Some((serde_json::json!({ "copy": 2 }), 4))
        );

        store
            .set_instance_definition(&first, serde_json::json!({ "edited": true }), 5)
            .unwrap();
        assert_eq!(
            store.instance_definition(&first),
            Some((serde_json::json!({ "edited": true }), 5))
        );
        assert_eq!(
            store.instance_definition(&second),
            Some((serde_json::json!({ "copy": 2 }), 4))
        );

        store
            .close_if_current(&store.runtime_identity(&first).unwrap())
            .unwrap()
            .join_resources();
        store
            .close_if_current(&store.runtime_identity(&second).unwrap())
            .unwrap()
            .join_resources();
        store.sessions.clear();
    }

    #[test]
    fn instance_source_is_rejected_while_connected_and_replaced_after_disconnect() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        let old = create_test_container(&mut store, &id);

        let error = store
            .prepare_instance_source(&id, source(Some("asset-a"), serde_json::Value::Null, 0))
            .expect_err("a connected instance cannot be rebound in place");
        assert!(error.contains(&id));
        assert!(store.pending_instance_source(&id).is_none());

        store.close_if_current(&old).unwrap().join_resources();
        store
            .prepare_instance_source(
                &id,
                source(Some("asset-b"), serde_json::json!({ "v": 2 }), 7),
            )
            .unwrap();
        // The pending entry is only recorded until the connector replaces the disconnected handle.
        assert!(store.instance_saved_session_id(&id).is_none());
        assert!(store.pending_instance_source(&id).is_some());

        let current = create_test_container(&mut store, &id);
        assert!(current.runtime_id.0 > old.runtime_id.0);
        assert_eq!(
            store.instance_saved_session_id(&id).as_deref(),
            Some("asset-b")
        );
        assert_eq!(
            store.instance_definition(&id),
            Some((serde_json::json!({ "v": 2 }), 7))
        );
        assert!(store.pending_instance_source(&id).is_none());
        store.close_if_current(&current).unwrap().join_resources();
        store.sessions.clear();
    }

    #[test]
    fn reconnect_without_a_new_pending_source_preserves_the_previous_binding() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        store
            .prepare_instance_source(
                &id,
                source(Some("asset-a"), serde_json::json!({ "v": 1 }), 2),
            )
            .unwrap();
        let old = create_test_container(&mut store, &id);
        store.close_if_current(&old).unwrap().join_resources();

        // No prepare_instance_source call: the disconnected handle keeps its saved binding.
        let current = create_test_container(&mut store, &id);
        assert!(current.runtime_id.0 > old.runtime_id.0);
        assert_eq!(
            store.instance_saved_session_id(&id).as_deref(),
            Some("asset-a")
        );
        assert_eq!(
            store.instance_definition(&id),
            Some((serde_json::json!({ "v": 1 }), 2))
        );
        store.close_if_current(&current).unwrap().join_resources();
        store.sessions.clear();
    }

    #[test]
    fn clear_pending_source_drops_an_unconsumed_binding() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        store
            .prepare_instance_source(&id, source(Some("asset-a"), serde_json::Value::Null, 0))
            .unwrap();
        store.clear_pending_instance_source(&id);
        assert!(store.pending_instance_source(&id).is_none());
        create_test_container(&mut store, &id);
        assert!(store.instance_saved_session_id(&id).is_none());
        store.sessions.clear();
    }

    #[test]
    fn detach_saved_session_keeps_live_instances_and_clears_only_matching_bindings() {
        let mut store = SessionStore::new();
        let first = uuid::Uuid::new_v4().to_string();
        let second = uuid::Uuid::new_v4().to_string();
        let other = uuid::Uuid::new_v4().to_string();
        for (id, asset) in [
            (&first, Some("asset-a")),
            (&second, Some("asset-a")),
            (&other, Some("asset-b")),
        ] {
            store
                .prepare_instance_source(id, source(asset, serde_json::json!({}), 1))
                .unwrap();
            create_test_container(&mut store, id);
        }

        let mut expected = vec![first.clone(), second.clone()];
        expected.sort();
        let detached = store.detach_saved_session("asset-a");
        assert_eq!(detached, expected);
        assert_eq!(store.instance_saved_session_id(&first), None);
        assert_eq!(store.instance_saved_session_id(&second), None);
        assert_eq!(
            store.instance_saved_session_id(&other).as_deref(),
            Some("asset-b")
        );
        for id in [&first, &second, &other] {
            let handle = store.get_session(id).expect("instance survives detachment");
            assert_eq!(handle.state, SessionState::Connected);
            assert_eq!(handle.name, "test");
        }
        assert!(store.detach_saved_session("asset-a").is_empty());
        for id in [&first, &second, &other] {
            if let Some(identity) = store.runtime_identity(id) {
                let _ = store
                    .close_if_current(&identity)
                    .map(|cleanup| cleanup.join_resources());
            }
        }
        store.sessions.clear();
    }

    #[test]
    fn rename_instances_for_saved_updates_only_bound_instances_without_reconnecting() {
        let mut store = SessionStore::new();
        let first = uuid::Uuid::new_v4().to_string();
        let second = uuid::Uuid::new_v4().to_string();
        let other = uuid::Uuid::new_v4().to_string();
        for (id, asset) in [
            (&first, "asset-a"),
            (&second, "asset-a"),
            (&other, "asset-b"),
        ] {
            store
                .prepare_instance_source(id, source(Some(asset), serde_json::Value::Null, 0))
                .unwrap();
            create_test_container(&mut store, id);
        }
        let old_runtime = store.runtime_identity(&first).unwrap();

        let mut expected = vec![first.clone(), second.clone()];
        expected.sort();
        assert_eq!(
            store.rename_instances_for_saved("asset-a", "Renamed A"),
            expected
        );
        assert_eq!(store.get_session(&first).unwrap().name, "Renamed A");
        assert_eq!(store.get_session(&second).unwrap().name, "Renamed A");
        assert_eq!(store.get_session(&other).unwrap().name, "test");
        // Rename is display-only: the runtime identity is unchanged.
        assert_eq!(store.runtime_identity(&first).unwrap(), old_runtime);

        for id in [&first, &second, &other] {
            if let Some(identity) = store.runtime_identity(id) {
                let _ = store
                    .close_if_current(&identity)
                    .map(|cleanup| cleanup.join_resources());
            }
        }
        store.sessions.clear();
    }

    fn open_guard_test_library(
        dir: &std::path::Path,
    ) -> crate::kernel::session_library::SessionLibrary {
        let (library, _init) = crate::kernel::session_library::SessionLibrary::open(
            dir.join("library").join("sessions.sqlite3"),
            dir.join("sessions.json"),
        )
        .expect("open test library");
        library
    }

    fn seed_guard_test_asset(
        library: &crate::kernel::session_library::SessionLibrary,
        asset_id: &str,
    ) {
        library
            .create_session_with_id(
                asset_id,
                crate::kernel::session_library::SessionInput {
                    name: "Saved guard asset".into(),
                    plugin_id: "dummy".into(),
                    endpoint: "loopback".into(),
                    params: serde_json::json!({ "encoding": "utf-8" }),
                    options: crate::kernel::session_library::SessionOptions::default(),
                },
            )
            .expect("seed saved asset");
    }

    #[test]
    fn guard_activity_helpers_cover_running_scripts_and_activity_order() {
        assert_eq!(count_running_scripts(false, Vec::<bool>::new()), 0);
        assert_eq!(count_running_scripts(true, [false, true, true]), 3);
        assert_eq!(count_running_scripts(false, [true]), 1);
        assert_eq!(count_running_scripts(false, [false, false]), 0);

        assert!(build_guard_activities(0, 0).is_empty());
        assert_eq!(
            build_guard_activities(2, 3),
            vec![
                RuntimeGuardActivity {
                    kind: "transfer".into(),
                    label: None,
                    count: 2,
                },
                RuntimeGuardActivity {
                    kind: "script".into(),
                    label: None,
                    count: 3,
                },
            ]
        );
        assert_eq!(
            build_guard_activities(0, 2),
            vec![RuntimeGuardActivity {
                kind: "script".into(),
                label: None,
                count: 2,
            }]
        );
        assert_eq!(
            serde_json::to_value(build_guard_activities(2, 3)).unwrap(),
            serde_json::json!([
                { "kind": "transfer", "count": 2 },
                { "kind": "script", "count": 3 }
            ]),
            "activity entries are camelCase with no null label"
        );
    }

    #[test]
    fn runtime_guard_summary_reports_root_level_activity_and_wire_shape() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_guard_test_library(temp.path());
        let asset_id = uuid::Uuid::new_v4().to_string();
        seed_guard_test_asset(&library, &asset_id);

        // Dedicated runtime for pending transfer task handles; the pending futures stay alive
        // until the runtime is shut down at the end of the test.
        let transfer_runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("transfer test runtime");
        let mut store = SessionStore::new();
        let root_a = uuid::Uuid::new_v4().to_string();
        let root_b = uuid::Uuid::new_v4().to_string();
        let root_c = uuid::Uuid::new_v4().to_string();
        let root_d = uuid::Uuid::new_v4().to_string();

        // A: connected, one child, scheduler-reserved inline transfer, one finished task handle.
        let a = create_test_container(&mut store, &root_a);
        let child_identity = a.for_session("guard-child-a".into());
        let (child, _child_input, _child_delivery) = test_child(&child_identity);
        store.add_sub_connection(&root_a, child).unwrap();
        let cancel_flag = store
            .reserve_inline_transfer(&root_a, "guard-transfer-a")
            .unwrap();
        let finished_task = transfer_runtime.spawn(async {});
        transfer_runtime.block_on(async {
            tokio::time::sleep(Duration::from_millis(20)).await;
        });
        store
            .get_session_mut(&root_a)
            .unwrap()
            .transfer_tasks
            .push(finished_task);

        // B: connected + bound to a saved asset (temporary definition snapshot from the command
        // layer is carried on the handle; the guard never writes it back).
        store
            .prepare_instance_source(
                &root_b,
                InstanceSource {
                    saved_session_id: Some(asset_id.clone()),
                    definition: serde_json::json!({ "workspace": { "safe": 1 } }),
                    definition_revision: 3,
                },
            )
            .unwrap();
        let b = create_test_container(&mut store, &root_b);

        // D: connected; two unfinished spawned transfer tasks without scheduler reservations.
        // pendingTransferCount takes max(scheduler active, unfinished tasks) = 2.
        let d = create_test_container(&mut store, &root_d);
        let pending_one = transfer_runtime.spawn(async { std::future::pending::<()>().await });
        let pending_two = transfer_runtime.spawn(async { std::future::pending::<()>().await });
        store
            .get_session_mut(&root_d)
            .unwrap()
            .transfer_tasks
            .extend([pending_one, pending_two]);

        // C: created before D and closed only after all creations. Its closed handle is retained
        // (creating a new root no longer purges disconnected handles); without unfinished work it
        // would be omitted. A transfer task left attached to this already-closed handle keeps it
        // in the `disconnected` guard projection; exit shutdown intentionally skips
        // already-disconnected roots.
        let c = create_test_container(&mut store, &root_c);
        store.close_if_current(&c).unwrap().join_resources();
        let lingering_task = transfer_runtime.spawn(async { std::future::pending::<()>().await });
        store
            .get_session_mut(&root_c)
            .unwrap()
            .transfer_tasks
            .push(lingering_task);

        let summary = store.runtime_guard_summary();
        assert_eq!(summary.active_root_count, 3, "A, B and D are live roots");
        assert_eq!(
            summary.active_task_count, 4,
            "A=1 transfer, C=1 lingering transfer, D=2 transfers"
        );
        let ids: Vec<&str> = summary
            .roots
            .iter()
            .map(|root| root.session_id.as_str())
            .collect();
        // Visible tab order first (A, B, D), then remaining handles sorted by id (C).
        assert_eq!(
            ids,
            vec![
                root_a.as_str(),
                root_b.as_str(),
                root_d.as_str(),
                root_c.as_str()
            ]
        );
        assert!(
            !ids.contains(&"guard-child-a"),
            "children are never registered as roots"
        );

        let guard_a = &summary.roots[0];
        assert_eq!(guard_a.runtime_id, a.runtime_id);
        assert_eq!(guard_a.name, "test");
        assert_eq!(guard_a.plugin_id, "dummy");
        assert_eq!(guard_a.saved_session_id, None);
        assert_eq!(guard_a.state, "connected");
        assert!(guard_a.transfer_active);
        assert_eq!(guard_a.pending_transfer_count, 1);
        assert_eq!(guard_a.running_scripts, 0);
        assert_eq!(guard_a.child_count, 1);
        assert_eq!(
            guard_a.activities,
            vec![RuntimeGuardActivity {
                kind: "transfer".into(),
                label: None,
                count: 1,
            }]
        );

        let guard_b = &summary.roots[1];
        assert_eq!(guard_b.runtime_id, b.runtime_id);
        assert_eq!(guard_b.saved_session_id.as_deref(), Some(asset_id.as_str()));
        assert_eq!(guard_b.state, "connected");
        assert!(!guard_b.transfer_active);
        assert_eq!(guard_b.pending_transfer_count, 0);
        assert_eq!(guard_b.running_scripts, 0);
        assert_eq!(guard_b.child_count, 0);
        assert!(guard_b.activities.is_empty());

        let guard_d = &summary.roots[2];
        assert_eq!(guard_d.runtime_id, d.runtime_id);
        assert!(guard_d.transfer_active);
        assert_eq!(guard_d.pending_transfer_count, 2);
        assert_eq!(
            guard_d.activities,
            vec![RuntimeGuardActivity {
                kind: "transfer".into(),
                label: None,
                count: 2,
            }]
        );

        let guard_c = &summary.roots[3];
        assert_eq!(guard_c.runtime_id, c.runtime_id);
        assert_eq!(guard_c.state, "disconnected");
        assert!(guard_c.transfer_active);
        assert_eq!(guard_c.pending_transfer_count, 1);
        assert_eq!(
            guard_c.activities,
            vec![RuntimeGuardActivity {
                kind: "transfer".into(),
                label: None,
                count: 1,
            }]
        );

        let wire = serde_json::to_value(&summary).unwrap();
        assert_eq!(wire["activeRootCount"], 3);
        assert_eq!(wire["activeTaskCount"], 4);
        let roots = wire["roots"].as_array().unwrap();
        assert_eq!(roots.len(), 4);
        let mut keys: Vec<&str> = roots[0]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "activities",
                "childCount",
                "name",
                "pendingTransferCount",
                "pluginId",
                "runningScripts",
                "runtimeId",
                "savedSessionId",
                "sessionId",
                "state",
                "transferActive",
            ]
        );
        assert_eq!(
            roots[0]["runtimeId"],
            serde_json::json!(a.runtime_id.0.to_string())
        );
        assert!(roots[0]["savedSessionId"].is_null());
        assert_eq!(roots[1]["savedSessionId"], asset_id);
        assert_eq!(roots[3]["state"], "disconnected");
        assert_eq!(
            roots[0]["activities"],
            serde_json::json!([{ "kind": "transfer", "count": 1 }])
        );

        // The guard is read-only: the saved asset is untouched and still present.
        assert_eq!(
            library.get_session(&asset_id).unwrap().summary.name,
            "Saved guard asset"
        );
        assert!(!cancel_flag.load(Ordering::SeqCst));

        // Cleanup: drop pending task handles, stop the helper runtime, then close the roots.
        store
            .get_session_mut(&root_d)
            .unwrap()
            .transfer_tasks
            .clear();
        store
            .get_session_mut(&root_c)
            .unwrap()
            .transfer_tasks
            .clear();
        transfer_runtime.shutdown_background();
        for id in [&root_a, &root_b, &root_d] {
            if let Some(identity) = store.runtime_identity(id) {
                if store
                    .get_session(id)
                    .is_some_and(|handle| handle.state != SessionState::Disconnected)
                {
                    let _ = store
                        .close_if_current(&identity)
                        .map(|cleanup| cleanup.join_resources());
                }
            }
        }
        store.sessions.clear();
    }

    #[test]
    fn shutdown_all_sessions_closes_connected_roots_children_and_preserves_library_assets() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_guard_test_library(temp.path());
        let asset_id = uuid::Uuid::new_v4().to_string();
        seed_guard_test_asset(&library, &asset_id);

        let mut store = SessionStore::new();
        let root_a = uuid::Uuid::new_v4().to_string();
        let root_b = uuid::Uuid::new_v4().to_string();
        let root_closed = uuid::Uuid::new_v4().to_string();

        store
            .prepare_instance_source(
                &root_a,
                InstanceSource {
                    saved_session_id: Some(asset_id.clone()),
                    definition: serde_json::json!({ "workspace": { "safe": 1 } }),
                    definition_revision: 4,
                },
            )
            .unwrap();
        let a = create_test_container(&mut store, &root_a);
        let b = create_test_container(&mut store, &root_b);
        let closed = create_test_container(&mut store, &root_closed);

        let child_identity = a.for_session("shutdown-child-a".into());
        let (child, _child_input, _child_delivery) = test_child(&child_identity);
        store.add_sub_connection(&root_a, child).unwrap();
        let cancel_flag = store
            .reserve_inline_transfer(&root_a, "shutdown-transfer-a")
            .unwrap();

        // A root that was already disconnected before exit shutdown stays untouched.
        store.close_if_current(&closed).unwrap().join_resources();
        assert_eq!(
            store.session_state(&root_closed),
            Some(SessionState::Disconnected)
        );

        let outcome = store.shutdown_all_sessions();
        assert_eq!(outcome.closed_roots, 2);
        assert!(outcome.failed.is_empty());
        assert_eq!(outcome.cleanups.len(), 2);
        let cleanup_ids: Vec<String> = outcome
            .cleanups
            .iter()
            .map(|cleanup| cleanup.identity().session_id.clone())
            .collect();
        assert_eq!(cleanup_ids, vec![root_a.clone(), root_b.clone()]);
        assert!(
            cancel_flag.load(Ordering::SeqCst),
            "pending transfer is cancelled"
        );

        // Under the lock only: handles are closed/detached, resources are owned by cleanups.
        assert!(store.tab_ids().is_empty());
        assert_eq!(store.active_id(), None);
        assert_eq!(
            store.session_state(&root_a),
            Some(SessionState::Disconnected)
        );
        assert_eq!(
            store.session_state(&root_b),
            Some(SessionState::Disconnected)
        );
        assert_eq!(
            store.session_state(&root_closed),
            Some(SessionState::Disconnected)
        );
        assert!(store
            .get_session(&root_a)
            .unwrap()
            .sub_connections
            .is_empty());
        // Closing runtime instances never clears the saved-asset link or modifies the library.
        assert_eq!(
            store.instance_saved_session_id(&root_a).as_deref(),
            Some(asset_id.as_str())
        );
        let asset = library
            .get_session(&asset_id)
            .expect("asset survives shutdown");
        assert_eq!(asset.summary.name, "Saved guard asset");
        assert_eq!(library.snapshot().unwrap().sessions.len(), 1);

        // Teardown runs outside the store lock (the lock is not held by the test at this point).
        for cleanup in outcome.cleanups {
            cleanup.join_resources();
        }

        // Idempotent: a repeated shutdown closes nothing and reports no failures.
        let again = store.shutdown_all_sessions();
        assert_eq!(again.closed_roots, 0);
        assert!(again.cleanups.is_empty());
        assert!(again.failed.is_empty());
        assert_eq!(library.snapshot().unwrap().sessions.len(), 1);
        assert_eq!(b.runtime_id, store.get_session(&root_b).unwrap().runtime_id);
        store.sessions.clear();
    }

    #[test]
    fn registered_activity_leases_join_the_guard_and_draining_rejects_new_work() {
        let mut store = SessionStore::new();
        let id = "11111111-1111-4111-8111-111111111111";
        let identity = create_test_container(&mut store, id);
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done_probe = Arc::clone(&done);
        let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancel_flag = Arc::clone(&cancelled);
        let lease = store
            .begin_activity(
                id,
                "modbus_watch",
                Some("Holdings".into()),
                Some(Arc::new(move || {
                    cancel_flag.store(true, Ordering::Release);
                    done_probe.store(true, Ordering::Release);
                })),
                Some(Arc::new(move || {
                    // The external flag is shared with the cancellation closure above through
                    // `cancelled`; a done probe only completes once the task has stopped.
                    cancelled.load(Ordering::Acquire)
                })),
            )
            .unwrap();
        let summary = store.runtime_guard_summary();
        assert_eq!(summary.active_task_count, 1);
        let root = &summary.roots[0];
        assert_eq!(root.pending_transfer_count, 0);
        assert_eq!(root.activities.len(), 1);
        assert_eq!(root.activities[0].kind, "modbus_watch");
        assert_eq!(root.activities[0].label.as_deref(), Some("Holdings"));
        assert!(!root.draining);

        let callbacks = store.mark_draining(&identity).unwrap();
        assert_eq!(callbacks.len(), 1);
        // Callbacks execute outside the store lock in production; here the store is not locked.
        callbacks[0]();
        assert_eq!(store.active_work_count(&identity).unwrap(), 0);
        assert!(store.draining_root_for(id).is_some());
        assert!(store
            .begin_activity(id, "journald", None, None, None)
            .is_err());
        assert!(store.reserve_inline_transfer(id, "after-drain").is_err());
        assert!(store.draining_root_for(id).is_some());
        let summary = store.runtime_guard_summary();
        assert!(summary.roots[0].draining);
        assert_eq!(summary.active_task_count, 0);

        store.end_activity(lease);
        drop(store.close_session(id).unwrap());
        assert!(store.draining_root_for(id).is_none());
    }

    #[test]
    fn guard_revision_tracks_work_and_children_and_closed_roots_reject_new_work() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        let identity = create_test_container(&mut store, &id);
        let r0 = store.guard_revision();

        let (child, _input, _delivery) = test_child(&identity.for_session("child-rev".into()));
        store.add_sub_connection(&id, child).unwrap();
        let r1 = store.guard_revision();
        assert!(r1 > r0, "a new child channel/user bumps the guard revision");
        assert_eq!(store.live_child_count(&identity).unwrap(), 1);

        let child_cleanup = store.close_sub_connection(&id, "child-rev").unwrap().1;
        let r2 = store.guard_revision();
        assert!(r2 > r1, "closing a child channel bumps the guard revision");
        assert_eq!(store.live_child_count(&identity).unwrap(), 0);
        child_cleanup.join();

        let lease = store
            .begin_activity(&id, "journald", Some("stream".into()), None, None)
            .unwrap();
        let r3 = store.guard_revision();
        assert!(r3 > r2, "registering work bumps the guard revision");
        assert_eq!(store.runtime_guard_summary().guard_revision, r3);

        store.end_activity(lease);
        let r4 = store.guard_revision();
        assert!(r4 > r3, "releasing work bumps the guard revision");

        let cleanup = store.close_if_current(&identity).unwrap();
        let r5 = store.guard_revision();
        assert!(r5 > r4, "closing a root bumps the guard revision");
        assert_eq!(store.runtime_guard_summary().guard_revision, r5);
        assert_eq!(store.live_root_identities().len(), 0);

        // A closed handle keeps its identity for D23 retry, but it must not accept new work that
        // could be silently stopped or orphaned after the close decision was made.
        assert!(store.reserve_inline_transfer(&id, "late-transfer").is_err());
        assert!(store
            .begin_activity(&id, "journald", None, None, None)
            .is_err());
        assert_eq!(
            store.guard_revision(),
            r5,
            "rejected work does not bump the revision"
        );
        cleanup.join_resources();
    }

    #[test]
    fn last_terminal_close_is_blocked_by_active_work_or_another_live_child() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        let identity = create_test_container(&mut store, &id);
        assert_eq!(
            store.last_terminal_close_blockers(&identity).unwrap(),
            None,
            "a root with no live child and no active work may close normally"
        );

        // Another live child channel is a real user: the last-terminal path must keep the root.
        let (child, _input, _delivery) = test_child(&identity.for_session("last-child".into()));
        store.add_sub_connection(&id, child).unwrap();
        assert_eq!(
            store.last_terminal_close_blockers(&identity).unwrap(),
            Some((0, 1, 0)),
            "a live child channel blocks the root close"
        );
        let child_cleanup = store.close_sub_connection(&id, "last-child").unwrap().1;
        child_cleanup.join();
        assert_eq!(
            store.last_terminal_close_blockers(&identity).unwrap(),
            None,
            "the last child gone with no work means normal close"
        );

        // Active work (transfers, scripts, registered plugin activity) is also a real user (D22).
        let lease = store
            .begin_activity(&id, "modbus_watch", Some("Holdings".into()), None, None)
            .unwrap();
        assert_eq!(
            store.last_terminal_close_blockers(&identity).unwrap(),
            Some((1, 0, 0)),
            "active work blocks the root close"
        );
        let transfer_cleanup = {
            store
                .reserve_inline_transfer(&id, "last-terminal-transfer")
                .unwrap();
            assert_eq!(
                store.last_terminal_close_blockers(&identity).unwrap(),
                Some((2, 0, 0))
            );
            store.transfer_done(&identity, Some("last-terminal-transfer"));
            store.end_activity(lease);
            store.last_terminal_close_blockers(&identity).unwrap()
        };
        assert_eq!(
            transfer_cleanup, None,
            "once work stops the root becomes closable again"
        );
        // The root stayed connected throughout the blocked checks; only the caller's explicit
        // close commits it.
        assert_eq!(store.session_state(&id), Some(SessionState::Connected));
        drop(store.close_if_current(&identity).unwrap());
    }

    #[test]
    fn usage_holders_keep_the_root_alive_without_counting_as_lossy_work() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        let identity = create_test_container(&mut store, &id);
        let before = store.guard_revision();
        let holder = store
            .acquire_usage_holder(&identity, "sftp_browser", Some("SFTP".into()))
            .unwrap();
        assert_eq!(
            store.guard_revision(),
            before,
            "non-terminal holders are not in the guard summary and must not invalidate a work confirmation"
        );
        assert_eq!(
            store.last_terminal_close_blockers(&identity).unwrap(),
            Some((0, 0, 1)),
            "a usage holder keeps the root alive after the last terminal closes"
        );
        assert_eq!(store.active_work_count(&identity).unwrap(), 0);
        assert_eq!(
            store.runtime_guard_summary().active_task_count,
            0,
            "holders must not be presented as lossy work requiring confirmation"
        );

        assert!(store.release_usage_holder(holder));
        assert!(!store.release_usage_holder(holder));
        assert_eq!(store.guard_revision(), before);
        assert_eq!(store.last_terminal_close_blockers(&identity).unwrap(), None);

        let log = store
            .acquire_usage_holder(&identity, "session_log", None)
            .unwrap();
        assert_eq!(store.release_usage_holders_of_kind(&id, "session_log"), 1);
        assert!(!store.release_usage_holder(log));
        assert_eq!(store.usage_holder_count(&identity).unwrap(), 0);

        // Closing a logged child removes its id before the log stop command can resolve the root.
        // A labelled release must still find and drop that holder.
        let removed_child_log = store
            .acquire_usage_holder(&identity, "session_log", Some("removed-child".into()))
            .unwrap();
        assert_eq!(
            store.release_usage_holders_of_kind_label(
                "removed-child",
                "session_log",
                Some("removed-child"),
            ),
            1
        );
        assert!(!store.release_usage_holder(removed_child_log));
        assert_eq!(store.usage_holder_count(&identity).unwrap(), 0);

        // A container reconnect replaces the old generation without going through close_session.
        // Old holders are dropped with that generation; a stale release is a true no-op.
        let stale = store
            .acquire_usage_holder(&identity, "sftp_browser", None)
            .unwrap();
        store.sessions.get_mut(&id).unwrap().state = SessionState::Disconnected;
        let reconnected = create_test_container(&mut store, &id);
        assert_ne!(reconnected.runtime_id, identity.runtime_id);
        assert_eq!(store.usage_holder_count(&reconnected).unwrap(), 0);
        let after_reconnect = store.guard_revision();
        assert!(!store.release_usage_holder(stale));
        assert_eq!(store.guard_revision(), after_reconnect);

        // Explicit close drops holders with the root generation.
        let _held = store
            .acquire_usage_holder(&reconnected, "session_log", None)
            .unwrap();
        let cleanup = store.close_if_current(&reconnected).unwrap();
        cleanup.join_resources();
        assert_eq!(store.usage_holder_count(&reconnected).unwrap(), 0);
        assert_eq!(
            store.last_terminal_close_blockers(&reconnected).unwrap(),
            None
        );
    }

    #[test]
    fn terminal_admission_is_atomic_and_draining_rejects_late_channels() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        let identity = create_test_container(&mut store, &id);
        let before = store.guard_revision();
        let (child, _input, _delivery) = test_child(&identity.for_session("channel-a".into()));
        let admission = store
            .admit_terminal_sub_connection(&identity, child, None)
            .unwrap();
        assert_eq!(admission.channel_index, 0);
        assert_eq!(admission.name, "Channel 1");
        assert!(store.guard_revision() > before);
        assert_eq!(store.live_child_count(&identity).unwrap(), 1);

        let (duplicate, _input, _delivery) = test_child(&identity.for_session("channel-b".into()));
        let rejected = store
            .admit_terminal_sub_connection(&identity, duplicate, Some(0))
            .unwrap_err();
        assert_eq!(rejected.code, "session_channel_open_failed");
        assert!(rejected.message.contains("already in use"));
        assert_eq!(
            rejected.param,
            Some(("channel_index", "0".to_string())),
            "the final admission keeps the localized error parameters"
        );
        drop(rejected.sub);

        // A confirmed drain rejects the final commit even when the caller passed the earlier
        // preflight. This is the production race the atomic admission exists to close.
        let work = store
            .begin_activity(&id, "iperf_client", None, None, None)
            .unwrap();
        store.mark_draining(&identity).unwrap();
        let (late, _input, _delivery) = test_child(&identity.for_session("late".into()));
        let rejected = store
            .admit_terminal_sub_connection(&identity, late, None)
            .unwrap_err();
        assert_eq!(rejected.code, "session_busy");
        drop(rejected.sub);
        assert!(store
            .acquire_usage_holder(&identity, "session_log", None)
            .is_err());
        assert_eq!(store.live_child_count(&identity).unwrap(), 1);
        store.end_activity(work);
        drop(store.close_if_current(&identity).unwrap());
    }

    #[test]
    fn generation_fenced_activity_admission_rejects_stale_runtime() {
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        let identity = create_test_container(&mut store, &id);
        let stale = crate::session::RuntimeIdentity {
            session_id: id.clone(),
            runtime_id: RuntimeId(identity.runtime_id.0 + 100),
        };
        assert!(store
            .begin_activity_for(&stale, "iperf_client", None, None, None)
            .is_err());
        assert!(store
            .acquire_usage_holder(&stale, "sftp_browser", None)
            .is_err());
        assert!(store
            .begin_activity_for(&identity, "iperf_client", None, None, None)
            .is_ok());
    }

    #[test]
    fn panicking_service_shutdown_is_retryable_not_reported_successful() {
        struct FlakyService {
            calls: Arc<std::sync::atomic::AtomicUsize>,
        }
        impl SessionService for FlakyService {
            fn shutdown(&self) {
                let call = self.calls.fetch_add(1, Ordering::SeqCst);
                if call == 0 {
                    panic!("intentional first service shutdown panic");
                }
            }
        }

        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut store = SessionStore::new();
        let id = uuid::Uuid::new_v4().to_string();
        let (_input, rx) = std::sync::mpsc::channel();
        let runtime = crate::transport::DataPlaneRuntime::spawn(Box::new(TestStream(rx)));
        let conn = ProtocolConnection {
            data_plane: Some(runtime),
            service: Some(Arc::new(FlakyService {
                calls: calls.clone(),
            })),
            file_transfer: None,
            channel_factory: None,
            on_attached: None,
            teardown_delay: Duration::ZERO,
        };
        let identity =
            try_create_test_stream_with_connection(&mut store, &id, serde_json::json!({}), conn)
                .unwrap();
        let mut cleanup = store.close_if_current(&identity).unwrap();
        cleanup.set_transfer_join_timeout(Duration::from_millis(10));

        let first = tauri::async_runtime::block_on(cleanup.finish_retryable());
        let error = first.expect_err("a panicking service shutdown is a cleanup failure, not Ok");
        assert!(error.contains("服务关闭 panic"), "{error}");
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let second = tauri::async_runtime::block_on(cleanup.finish_retryable());
        assert!(
            second.is_ok(),
            "retry completes the pending cleanup: {second:?}"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2, "the service was retried");

        let third = tauri::async_runtime::block_on(cleanup.finish_retryable());
        assert!(third.is_ok(), "a completed cleanup is idempotent");
        assert_eq!(
            calls.load(Ordering::SeqCst),
            2,
            "no extra shutdown after completion"
        );
    }
}
