//! SSH journald data source.
//!
//! Owns journalctl semantics: command construction and shell escaping, lossless
//! record normalization, newest-to-oldest cursor paging, realtime batching,
//! cancellation, and streaming export. Exec channel mechanics (open, bounded
//! output collection, timeouts) live in `plugins/ssh/exec.rs`.

use std::collections::{hash_map::Entry, BTreeMap, HashMap};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

use russh::ChannelMsg;

use crate::app_error::AppError;
use crate::plugins::ssh::exec::{self, ExecLimits, ExecOutput};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;
use tokio::sync::Notify;

use super::handler::SshHandler;
use crate::session::RuntimeIdentity;

const MAX_QUERY_LIMIT: usize = 500;
const EXPORT_PAGE_LIMIT: usize = MAX_QUERY_LIMIT;
const STREAM_BATCH_SIZE: usize = 128;
const STREAM_FLUSH_INTERVAL: Duration = Duration::from_millis(100);
const MAX_STREAM_LINE_BYTES: usize = 1024 * 1024;
const MAX_QUERY_OUTPUT_BYTES: usize = 32 * 1024 * 1024;
const MAX_STDERR_BYTES: usize = 64 * 1024;
const QUERY_TIMEOUT: Duration = Duration::from_secs(30);

// ── Operation lifecycle ────────────────────────────────────────────────

struct OperationState {
    cancelled: AtomicBool,
    cancel_notify: Notify,
    done: AtomicBool,
    done_notify: Notify,
}

impl OperationState {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            cancel_notify: Notify::new(),
            done: AtomicBool::new(false),
            done_notify: Notify::new(),
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.cancel_notify.notify_waiters();
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    async fn cancelled(&self) {
        loop {
            if self.is_cancelled() {
                return;
            }
            let notified = self.cancel_notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }

    fn mark_done(&self) {
        self.done.store(true, Ordering::Release);
        self.done_notify.notify_waiters();
    }

    async fn wait_done(&self) {
        loop {
            if self.done.load(Ordering::Acquire) {
                return;
            }
            let notified = self.done_notify.notified();
            if self.done.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }
}

struct ActiveOperations {
    label: &'static str,
    inner: Mutex<OperationSlots>,
}

#[derive(Default)]
struct OperationSlots {
    closed: bool,
    operations: HashMap<String, Arc<OperationState>>,
}

impl ActiveOperations {
    fn new(label: &'static str) -> Self {
        Self {
            label,
            inner: Mutex::new(OperationSlots::default()),
        }
    }

    #[cfg(test)]
    fn register(self: &Arc<Self>, session_id: &str) -> Result<OperationGuard, AppError> {
        self.register_with_completion(session_id, None)
    }

    fn register_with_completion(
        self: &Arc<Self>,
        session_id: &str,
        completion: Option<Arc<AtomicBool>>,
    ) -> Result<OperationGuard, AppError> {
        let mut operations = self.inner.lock().unwrap_or_else(|poisoned| {
            log::error!(
                "[{}:{}] operation registry poisoned; recovering",
                self.label,
                session_id
            );
            poisoned.into_inner()
        });
        if operations.closed {
            return Err(AppError::new(
                "journald_connection_error",
                format!("[{}:{}] SSH runtime is closed", self.label, session_id),
            ));
        }
        match operations.operations.entry(session_id.to_string()) {
            Entry::Occupied(_) => Err(AppError::new(
                "journald_already_running",
                format!(
                    "[{}:{}] operation is already running",
                    self.label, session_id
                ),
            )),
            Entry::Vacant(entry) => {
                let state = Arc::new(OperationState::new());
                entry.insert(state.clone());
                Ok(OperationGuard {
                    session_id: session_id.to_string(),
                    registry: self.clone(),
                    state,
                    completion,
                })
            }
        }
    }

    fn cancel(&self, session_id: &str) -> Option<Arc<OperationState>> {
        let operations = self.inner.lock().unwrap_or_else(|poisoned| {
            log::error!(
                "[{}:{}] operation registry poisoned; recovering",
                self.label,
                session_id
            );
            poisoned.into_inner()
        });
        let state = operations.operations.get(session_id).cloned();
        if let Some(state) = &state {
            state.cancel();
        }
        state
    }

    fn cancel_all(&self) {
        let states: Vec<Arc<OperationState>> = {
            let operations = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            operations.operations.values().cloned().collect()
        };
        for state in states {
            state.cancel();
        }
    }

    fn unregister(&self, session_id: &str, expected: &Arc<OperationState>) {
        let mut operations = self.inner.lock().unwrap_or_else(|poisoned| {
            log::error!(
                "[{}:{}] operation registry poisoned; recovering",
                self.label,
                session_id
            );
            poisoned.into_inner()
        });
        if operations
            .operations
            .get(session_id)
            .is_some_and(|current| Arc::ptr_eq(current, expected))
        {
            operations.operations.remove(session_id);
        }
    }

    fn close(&self) {
        let mut slots = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        slots.closed = true;
        for operation in slots.operations.values() {
            operation.cancel();
        }
    }
}

struct OperationGuard {
    session_id: String,
    registry: Arc<ActiveOperations>,
    state: Arc<OperationState>,
    completion: Option<Arc<AtomicBool>>,
}

impl OperationGuard {
    fn state(&self) -> Arc<OperationState> {
        self.state.clone()
    }
}

impl Drop for OperationGuard {
    fn drop(&mut self) {
        self.registry.unregister(&self.session_id, &self.state);
        self.state.mark_done();
        if let Some(completion) = &self.completion {
            completion.store(true, Ordering::Release);
        }
    }
}

/// Background work belongs to one SSH connection; child ids retain independent slots.
pub struct JournaldRuntime {
    streams: Arc<ActiveOperations>,
    exports: Arc<ActiveOperations>,
}

/// Cloneable observation/cancellation handle for SessionStore's activity ledger.
#[derive(Clone)]
pub struct JournaldActivityHandle {
    streams: Arc<ActiveOperations>,
    exports: Arc<ActiveOperations>,
    cancelled: Arc<std::sync::atomic::AtomicBool>,
    completed: Arc<std::sync::atomic::AtomicBool>,
}

impl JournaldActivityHandle {
    pub fn cancel_running(&self) {
        self.cancelled
            .store(true, std::sync::atomic::Ordering::Release);
        self.streams.cancel_all();
        self.exports.cancel_all();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(std::sync::atomic::Ordering::Acquire)
    }

    pub fn completion_flag(&self) -> Arc<std::sync::atomic::AtomicBool> {
        Arc::clone(&self.completed)
    }

    pub fn is_completed(&self) -> bool {
        self.completed.load(std::sync::atomic::Ordering::Acquire)
    }
}

impl JournaldRuntime {
    pub fn new() -> Self {
        Self {
            streams: Arc::new(ActiveOperations::new("journald:stream")),
            exports: Arc::new(ActiveOperations::new("journald:export")),
        }
    }

    pub fn shutdown(&self) {
        self.streams.close();
        self.exports.close();
    }

    pub fn activity_handle(&self) -> JournaldActivityHandle {
        JournaldActivityHandle {
            streams: Arc::clone(&self.streams),
            exports: Arc::clone(&self.exports),
            cancelled: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            completed: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }
}

// ── Domain model ──────────────────────────────────────────────────────

/// Normalized common fields plus the complete original journald object.
/// Journald JSON values are not assumed to be strings: duplicate or binary
/// fields may be arrays/null and are kept losslessly in `fields`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalEntry {
    pub monotonic_timestamp: Option<String>,
    pub realtime_timestamp: Option<String>,
    pub cursor: Option<String>,
    pub identifier: Option<String>,
    pub unit: Option<String>,
    pub message: Option<String>,
    pub priority: Option<String>,
    pub hostname: Option<String>,
    pub boot_id: Option<String>,
    pub fields: BTreeMap<String, Value>,
}

impl JournalEntry {
    fn from_raw(raw: Map<String, Value>) -> Self {
        Self {
            monotonic_timestamp: raw.get("__MONOTONIC_TIMESTAMP").and_then(value_to_text),
            realtime_timestamp: raw.get("__REALTIME_TIMESTAMP").and_then(value_to_text),
            cursor: raw.get("__CURSOR").and_then(value_to_text),
            identifier: raw.get("SYSLOG_IDENTIFIER").and_then(value_to_text),
            unit: raw.get("_SYSTEMD_UNIT").and_then(value_to_text),
            message: raw.get("MESSAGE").and_then(value_to_text),
            priority: raw.get("PRIORITY").and_then(value_to_text),
            hostname: raw.get("_HOSTNAME").and_then(value_to_text),
            boot_id: raw.get("_BOOT_ID").and_then(value_to_text),
            fields: raw.into_iter().collect(),
        }
    }
}

fn value_to_text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(value) => Some(value.clone()),
        Value::Number(value) => Some(value.to_string()),
        Value::Bool(value) => Some(value.to_string()),
        Value::Array(values) => {
            let parts: Vec<String> = values.iter().filter_map(value_to_text).collect();
            (!parts.is_empty()).then(|| parts.join("\n"))
        }
        Value::Object(_) => serde_json::to_string(value).ok(),
    }
}

fn parse_entry(line: &str) -> Result<JournalEntry, serde_json::Error> {
    serde_json::from_str::<Map<String, Value>>(line).map(JournalEntry::from_raw)
}

#[derive(Debug, Clone)]
pub struct JournaldQueryFilters {
    pub level: Option<String>,
    /// PCRE expression passed to journalctl. The UI escapes literal search text.
    pub keyword: Option<String>,
    pub unit: Option<String>,
    /// Uses `_TRANSPORT=kernel`, not `-k`, so historical queries are not
    /// implicitly restricted to the current boot.
    pub kernel_only: bool,
    pub since: Option<String>,
    pub until: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct JournaldQueryResponse {
    pub entries: Vec<JournalEntry>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

// ── Error classification ─────────────────────────────────────────────
//
// journald 的错误分类只来自结构化信号：journalctl 退出状态、exec 通道错误、本地导出
// 文件 I/O 的 ErrorKind。这里不解析 stderr 文案（shell 的 "not found" / "not
// permitted" 会随 locale 与 shell 变化）；stderr 只作为 `AppError.detail` 的技术上下文。

/// journalctl 进程退出状态对应的稳定 code。
///
/// POSIX shell 约定：127 = 命令未找到（`journald_not_installed`），126 = 找到但不可执行
/// （`journald_permission_denied`）。其余非零退出（包括 journalctl 自身的普通失败、
/// 无效过滤条件）只能归为 `journald_failed`，具体 stderr 进入 detail。
pub(crate) fn journalctl_exit_error(output: &ExecOutput) -> AppError {
    let Some(status) = output.exit_status else {
        return AppError::new(
            "journald_connection_error",
            output.failure_message("journalctl"),
        );
    };
    let code = match status {
        127 => "journald_not_installed",
        126 => "journald_permission_denied",
        _ => "journald_failed",
    };
    AppError::new(code, output.failure_message("journalctl"))
}

/// exec 通道失败映射：超时与通道/请求失败保留各自语义，其余归为 journald 失败。
fn exec_error(error: exec::ExecError) -> AppError {
    let code = match &error {
        exec::ExecError::Timeout => "journald_timeout",
        exec::ExecError::ChannelOpen(_) | exec::ExecError::Request(_) => {
            "journald_connection_error"
        }
        exec::ExecError::OutputTooLarge => "journald_failed",
    };
    AppError::new(code, error.to_string())
}

/// 本地导出文件 I/O 错误：只有 ErrorKind 决定分类，不读取系统错误文案。
fn export_io_error(context: impl std::fmt::Display, error: &std::io::Error) -> AppError {
    let code = if error.kind() == std::io::ErrorKind::PermissionDenied {
        "journald_permission_denied"
    } else {
        "journald_export_failed"
    };
    AppError::new(code, format!("{context}: {error}"))
}

// ── Command construction and bounded runner ──────────────────────────

fn build_filter_args(filters: &JournaldQueryFilters) -> Vec<String> {
    let mut args = vec![
        "-o".to_string(),
        "json".to_string(),
        "--no-pager".to_string(),
        "--quiet".to_string(),
    ];
    if let Some(level) = filters.level.as_deref().filter(|value| !value.is_empty()) {
        args.push("-p".to_string());
        args.push(shell_escape(level));
    }
    if let Some(unit) = filters.unit.as_deref().filter(|value| !value.is_empty()) {
        args.push("-u".to_string());
        args.push(shell_escape(unit));
    }
    if filters.kernel_only {
        args.push("_TRANSPORT=kernel".to_string());
    }
    if let Some(since) = filters.since.as_deref().filter(|value| !value.is_empty()) {
        args.push("-S".to_string());
        args.push(shell_escape(since));
    }
    if let Some(until) = filters.until.as_deref().filter(|value| !value.is_empty()) {
        args.push("-U".to_string());
        args.push(shell_escape(until));
    }
    if let Some(keyword) = filters.keyword.as_deref().filter(|value| !value.is_empty()) {
        args.push(format!("--grep={}", shell_escape(keyword)));
    }
    args
}

fn build_stream_args(filters: &JournaldQueryFilters) -> Vec<String> {
    let mut args = build_filter_args(filters);
    // TauTerm realtime means entries created after Start; do not inherit
    // journalctl's implicit tail.
    args.push("-n0".to_string());
    args.push("-f".to_string());
    args
}

fn build_history_args(
    filters: &JournaldQueryFilters,
    cursor: Option<&str>,
    limit: usize,
) -> Vec<String> {
    let mut args = build_filter_args(filters);
    // Reverse output makes every next page older. One look-ahead record proves
    // has_more; cursor pages need one additional record for the inclusive cursor.
    let lookahead = if cursor.is_some() { 2 } else { 1 };
    args.push("-r".to_string());
    args.push(format!("-n{}", limit.saturating_add(lookahead)));
    if let Some(cursor) = cursor.filter(|cursor| !cursor.is_empty()) {
        args.push(format!("--cursor={}", shell_escape(cursor)));
    }
    args
}

fn shell_escape(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn build_command(command: &str, args: &[String]) -> String {
    if args.is_empty() {
        command.to_string()
    } else {
        format!("{} {}", command, args.join(" "))
    }
}

async fn run_journalctl(
    session: &Arc<russh::client::Handle<SshHandler>>,
    args: &[String],
) -> Result<ExecOutput, AppError> {
    let command = build_command("journalctl", args);
    log::debug!("[journald] exec: {}", command);
    let limits = ExecLimits {
        max_stdout: MAX_QUERY_OUTPUT_BYTES,
        max_stderr: MAX_STDERR_BYTES,
        timeout: QUERY_TIMEOUT,
    };
    let output = exec::run(session, &command, &limits)
        .await
        .map_err(exec_error)?;
    if output.exit_status != Some(0) {
        return Err(journalctl_exit_error(&output));
    }
    Ok(output)
}

fn parse_output_entries(stdout: &[u8]) -> Vec<JournalEntry> {
    String::from_utf8_lossy(stdout)
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            if line.is_empty() {
                return None;
            }
            match parse_entry(line) {
                Ok(entry) => Some(entry),
                Err(error) => {
                    log::warn!(
                        "[journald] invalid JSON record: {} (raw: {:.160})",
                        error,
                        line
                    );
                    None
                }
            }
        })
        .collect()
}

// ── History paging ───────────────────────────────────────────────────

fn finalize_page(
    mut entries: Vec<JournalEntry>,
    cursor: Option<&str>,
    limit: usize,
) -> JournaldQueryResponse {
    if let Some(cursor) = cursor {
        if let Some(index) = entries
            .iter()
            .position(|entry| entry.cursor.as_deref() == Some(cursor))
        {
            entries.remove(index);
        }
    }
    let has_more = entries.len() > limit;
    entries.truncate(limit);
    let next_cursor = if has_more {
        entries.last().and_then(|entry| entry.cursor.clone())
    } else {
        None
    };
    let has_more = has_more && next_cursor.is_some();
    JournaldQueryResponse {
        entries,
        next_cursor,
        has_more,
    }
}

pub async fn journald_query_page(
    session: &Arc<russh::client::Handle<SshHandler>>,
    filters: &JournaldQueryFilters,
    cursor: Option<&str>,
    limit: usize,
) -> Result<JournaldQueryResponse, AppError> {
    let limit = limit.clamp(1, MAX_QUERY_LIMIT);
    let output = run_journalctl(session, &build_history_args(filters, cursor, limit)).await?;
    Ok(finalize_page(
        parse_output_entries(&output.stdout),
        cursor,
        limit,
    ))
}

/// Query one history page.
///
/// Paging semantics stay in `journald_query_page`; `next_cursor` is present only
/// when look-ahead proved that another older page exists, and `has_more` is
/// derived there. Callers consume the response as-is, never recompute it from
/// page size.
pub async fn journald_query(
    session: &Arc<russh::client::Handle<SshHandler>>,
    filters: &JournaldQueryFilters,
    cursor: Option<&str>,
    limit: usize,
) -> Result<JournaldQueryResponse, AppError> {
    journald_query_page(session, filters, cursor, limit).await
}

// ── Realtime stream ──────────────────────────────────────────────────

fn push_complete_lines(line_buffer: &mut Vec<u8>, batch: &mut Vec<JournalEntry>, session_id: &str) {
    while let Some(newline) = line_buffer.iter().position(|byte| *byte == b'\n') {
        let mut line = line_buffer.drain(..=newline).collect::<Vec<_>>();
        line.pop();
        let line = String::from_utf8_lossy(&line);
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        match parse_entry(line) {
            Ok(entry) => batch.push(entry),
            Err(error) => log::warn!(
                "[journald:{}] invalid stream JSON: {} (raw: {:.160})",
                session_id,
                error,
                line
            ),
        }
    }
}

fn flush_partial_line(line_buffer: &mut Vec<u8>, batch: &mut Vec<JournalEntry>, session_id: &str) {
    if line_buffer.is_empty() {
        return;
    }
    let line = String::from_utf8_lossy(line_buffer);
    let line = line.trim();
    if !line.is_empty() {
        match parse_entry(line) {
            Ok(entry) => batch.push(entry),
            Err(error) => log::warn!(
                "[journald:{}] invalid final stream JSON: {} (raw: {:.160})",
                session_id,
                error,
                line
            ),
        }
    }
    line_buffer.clear();
}

fn emit_stream_batch(app: &AppHandle, identity: &RuntimeIdentity, batch: &mut Vec<JournalEntry>) {
    if batch.is_empty() {
        return;
    }
    let entries = std::mem::take(batch);
    let _ = app.emit(
        "journald:batch",
        serde_json::json!({
            "session_id": identity.session_id,
            "runtime_id": identity.runtime_id,
            "entries": entries,
            "dropped": 0usize,
        }),
    );
}

/// 流式错误事件：`error` 字段与命令拒绝使用同一个 `AppError` 信封（`{code, params?, detail}`）。
fn emit_stream_error(app: &AppHandle, identity: &RuntimeIdentity, error: &AppError) {
    let _ = app.emit(
        "journald:error",
        serde_json::json!({
            "session_id": identity.session_id,
            "runtime_id": identity.runtime_id,
            "error": error,
        }),
    );
}

fn emit_stream_ended(app: &AppHandle, identity: &RuntimeIdentity, reason: &str) {
    let _ = app.emit(
        "journald:stream-ended",
        serde_json::json!({
            "session_id": identity.session_id,
            "runtime_id": identity.runtime_id,
            "reason": reason,
        }),
    );
}

pub async fn start_journald_stream(
    runtime: &JournaldRuntime,
    session: &Arc<russh::client::Handle<SshHandler>>,
    app_handle: AppHandle,
    identity: RuntimeIdentity,
    filters: &JournaldQueryFilters,
    completion: Option<Arc<AtomicBool>>,
) -> Result<(), AppError> {
    let guard = runtime
        .streams
        .register_with_completion(&identity.session_id, completion)?;
    let operation = guard.state();

    let command = build_command("journalctl", &build_stream_args(filters));
    let deadline = tokio::time::Instant::now() + QUERY_TIMEOUT;
    let mut channel = match tokio::time::timeout_at(deadline, exec::open_channel(session))
        .await
        .map_err(|_| exec_error(exec::ExecError::Timeout))?
    {
        Ok(channel) => channel,
        Err(error) => {
            drop(guard);
            return Err(exec_error(error));
        }
    };

    // Stop 可能发生在通道已打开、命令尚未启动的窗口内：此时不能再 exec，
    // 否则远端会多跑一条 `journalctl -f`。
    if operation.is_cancelled() {
        let _ = channel.close().await;
        return Err(AppError::new(
            "journald_cancelled",
            "journald stream was cancelled before the remote command started",
        ));
    }
    if let Err(error) = tokio::time::timeout_at(deadline, exec::start(&mut channel, &command))
        .await
        .map_err(|_| exec_error(exec::ExecError::Timeout))?
    {
        let _ = channel.close().await;
        drop(guard);
        return Err(exec_error(error));
    }
    let sid = identity;
    tokio::spawn(async move {
        let _guard = guard;
        let mut line_buffer = Vec::new();
        let mut batch = Vec::with_capacity(STREAM_BATCH_SIZE);
        let mut stderr = Vec::new();
        let mut exit_status = None;
        let mut flush_tick = tokio::time::interval(STREAM_FLUSH_INTERVAL);
        flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                _ = operation.cancelled() => {
                    let _ = channel.close().await;
                    flush_partial_line(&mut line_buffer, &mut batch, &sid.session_id);
                    emit_stream_batch(&app_handle, &sid, &mut batch);
                    // Explicit Stop awaits this task through OperationState. Do not
                    // emit stream-ended for cancellation: a queued old end event
                    // could otherwise flip a freshly restarted stream back to false.
                    break;
                }
                _ = flush_tick.tick() => {
                    emit_stream_batch(&app_handle, &sid, &mut batch);
                }
                message = channel.wait() => {
                    match message {
                        Some(ChannelMsg::Data { data }) => {
                            line_buffer.extend_from_slice(&data);
                            if line_buffer.len() > MAX_STREAM_LINE_BYTES {
                                emit_stream_error(
                                    &app_handle,
                                    &sid,
                                    &AppError::new(
                                        "journald_failed",
                                        "journalctl stream line exceeded 1 MiB safety limit",
                                    ),
                                );
                                line_buffer.clear();
                            } else {
                                push_complete_lines(&mut line_buffer, &mut batch, &sid.session_id);
                                if batch.len() >= STREAM_BATCH_SIZE {
                                    emit_stream_batch(&app_handle, &sid, &mut batch);
                                }
                            }
                        }
                        Some(ChannelMsg::ExtendedData { data, ext }) => {
                            if ext == 1 && stderr.len() < MAX_STDERR_BYTES {
                                let remaining = MAX_STDERR_BYTES - stderr.len();
                                stderr.extend_from_slice(&data[..data.len().min(remaining)]);
                            }
                        }
                        Some(ChannelMsg::ExitStatus { exit_status: status }) => {
                            exit_status = Some(status);
                        }
                        Some(ChannelMsg::Eof) => {
                            flush_partial_line(&mut line_buffer, &mut batch, &sid.session_id);
                            emit_stream_batch(&app_handle, &sid, &mut batch);
                        }
                        Some(ChannelMsg::Close) | None => {
                            flush_partial_line(&mut line_buffer, &mut batch, &sid.session_id);
                            emit_stream_batch(&app_handle, &sid, &mut batch);
                            if exit_status != Some(0) {
                                let output = ExecOutput {
                                    stdout: Vec::new(),
                                    stderr,
                                    exit_status,
                                };
                                emit_stream_error(
                                    &app_handle,
                                    &sid,
                                    &journalctl_exit_error(&output),
                                );
                                emit_stream_ended(&app_handle, &sid, "error");
                            } else {
                                emit_stream_ended(&app_handle, &sid, "eof");
                            }
                            break;
                        }
                        Some(_) => {}
                    }
                }
            }
        }
    });
    Ok(())
}

pub async fn stop_journald_stream_confirm(runtime: &JournaldRuntime, session_id: &str) {
    if let Some(operation) = runtime.streams.cancel(session_id) {
        operation.wait_done().await;
    }
}

// ── Streaming export ─────────────────────────────────────────────────

enum ExportOutcome {
    Complete { total: usize },
    Cancelled,
    Error(AppError),
}

struct TempExportFile {
    path: String,
    keep: bool,
}

impl Drop for TempExportFile {
    fn drop(&mut self) {
        if !self.keep {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

async fn run_journald_export_task(
    session: &Arc<russh::client::Handle<SshHandler>>,
    app_handle: &AppHandle,
    identity: &RuntimeIdentity,
    filters: &JournaldQueryFilters,
    target_path: &str,
    operation: &OperationState,
) -> ExportOutcome {
    let temporary_path = format!("{}.{}.tmp", target_path, uuid::Uuid::new_v4());
    let file = match tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary_path)
        .await
    {
        Ok(file) => file,
        Err(error) => {
            return ExportOutcome::Error(export_io_error("create export file failed", &error));
        }
    };
    let mut temp_guard = TempExportFile {
        path: temporary_path.clone(),
        keep: false,
    };
    let mut file = file;
    if let Err(error) = file.write_all(b"[\n").await {
        return ExportOutcome::Error(export_io_error("write export file failed", &error));
    }

    let mut cursor: Option<String> = None;
    let mut total = 0usize;
    let mut first = true;
    let mut last_progress = std::time::Instant::now()
        .checked_sub(Duration::from_secs(1))
        .unwrap_or_else(std::time::Instant::now);

    loop {
        if operation.is_cancelled() {
            return ExportOutcome::Cancelled;
        }
        let page = match journald_query_page(session, filters, cursor.as_deref(), EXPORT_PAGE_LIMIT)
            .await
        {
            Ok(page) => page,
            Err(error) => {
                return ExportOutcome::Error(AppError::new(
                    error.code,
                    format!("query failed: {}", error.detail),
                ));
            }
        };

        for entry in &page.entries {
            if operation.is_cancelled() {
                return ExportOutcome::Cancelled;
            }
            if !first {
                if let Err(error) = file.write_all(b",\n").await {
                    return ExportOutcome::Error(export_io_error(
                        "write export file failed",
                        &error,
                    ));
                }
            }
            first = false;
            let json = match serde_json::to_vec(entry) {
                Ok(json) => json,
                Err(error) => {
                    return ExportOutcome::Error(AppError::internal(format!(
                        "serialize log entry failed: {error}"
                    )));
                }
            };
            if let Err(error) = file.write_all(&json).await {
                return ExportOutcome::Error(export_io_error("write export file failed", &error));
            }
        }

        total += page.entries.len();
        let final_page = !page.has_more || page.next_cursor.is_none();
        let now = std::time::Instant::now();
        if final_page || now.duration_since(last_progress) >= Duration::from_millis(200) {
            let _ = app_handle.emit(
                "journald:export-progress",
                serde_json::json!({ "session_id": identity.session_id, "runtime_id": identity.runtime_id, "loaded": total }),
            );
            last_progress = now;
        }
        if final_page {
            break;
        }
        cursor = page.next_cursor;
    }

    if let Err(error) = file.write_all(b"\n]\n").await {
        return ExportOutcome::Error(export_io_error("write export file failed", &error));
    }
    if let Err(error) = file.flush().await {
        return ExportOutcome::Error(export_io_error("flush export file failed", &error));
    }
    drop(file);

    if operation.is_cancelled() {
        return ExportOutcome::Cancelled;
    }
    if let Err(error) = tokio::fs::rename(&temporary_path, target_path).await {
        return ExportOutcome::Error(export_io_error("save export file failed", &error));
    }
    temp_guard.keep = true;
    ExportOutcome::Complete { total }
}

pub async fn start_journald_export(
    runtime: &JournaldRuntime,
    session: &Arc<russh::client::Handle<SshHandler>>,
    app_handle: AppHandle,
    identity: RuntimeIdentity,
    filters: &JournaldQueryFilters,
    completion: Option<Arc<AtomicBool>>,
) -> Result<(), AppError> {
    let guard = runtime
        .exports
        .register_with_completion(&identity.session_id, completion)?;
    let operation = guard.state();
    let session = session.clone();
    let filters = filters.clone();
    let sid = identity;
    let dialog_app = app_handle.clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt as _;
        dialog_app
            .dialog()
            .file()
            .set_file_name(format!(
                "journald_export_{}.json",
                chrono::Local::now().format("%Y%m%d_%H%M%S")
            ))
            .add_filter("JSON", &["json"])
            .blocking_save_file()
    })
    .await
    .map_err(|error| AppError::internal(error.to_string()))?;
    let Some(selected) = selected.filter(|_| !operation.is_cancelled()) else {
        drop(guard);
        emit_export_cancelled(&app_handle, &sid);
        return Ok(());
    };
    let target_path = selected
        .into_path()
        .ok()
        .and_then(|path| path.into_os_string().into_string().ok())
        .ok_or_else(|| AppError::internal("invalid local export path"))?;

    tokio::spawn(async move {
        let outcome = run_journald_export_task(
            &session,
            &app_handle,
            &sid,
            &filters,
            &target_path,
            &operation,
        )
        .await;

        // Terminal events are completion signals for the UI. Release the
        // operation registry first so an immediate next export cannot observe
        // the previous task as still running.
        drop(guard);

        match outcome {
            ExportOutcome::Complete { total } => {
                let _ = app_handle.emit(
                    "journald:export-complete",
                    serde_json::json!({
                        "session_id": sid.session_id,
                        "runtime_id": sid.runtime_id,
                        "file_path": target_path,
                        "total": total,
                    }),
                );
            }
            ExportOutcome::Cancelled => emit_export_cancelled(&app_handle, &sid),
            ExportOutcome::Error(error) => {
                emit_export_error(&app_handle, &sid, error, &target_path)
            }
        }
    });
    Ok(())
}

fn emit_export_error(
    app: &AppHandle,
    identity: &RuntimeIdentity,
    error: AppError,
    target_path: &str,
) {
    // 导出任务的所有失败都带上目标文件路径，供本地化句子插值；已带 path 的错误不覆盖。
    let error = if error.params.contains_key("path") {
        error
    } else {
        error.param("path", target_path.to_string())
    };
    log::error!("[journald:export:{}] {}", identity.session_id, error);
    let _ = app.emit(
        "journald:export-error",
        serde_json::json!({
            "session_id": identity.session_id,
            "runtime_id": identity.runtime_id,
            "error": error,
        }),
    );
}

fn emit_export_cancelled(app: &AppHandle, identity: &RuntimeIdentity) {
    let _ = app.emit(
        "journald:export-cancelled",
        serde_json::json!({ "session_id": identity.session_id, "runtime_id": identity.runtime_id }),
    );
}

pub fn stop_journald_export(runtime: &JournaldRuntime, session_id: &str) {
    runtime.exports.cancel(session_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delayed_old_runtime_shutdown_cannot_cancel_new_runtime_operations() {
        let old = JournaldRuntime::new();
        let current = JournaldRuntime::new();
        let old_guard = old.streams.register("same-child").unwrap();
        let current_guard = current.streams.register("same-child").unwrap();
        let other_child = current.streams.register("other-child").unwrap();
        old.shutdown();
        assert!(old_guard.state().is_cancelled());
        assert!(!current_guard.state().is_cancelled());
        assert!(!other_child.state().is_cancelled());
        assert!(old.streams.register("late-child").is_err());
        assert!(old.exports.register("late-child").is_err());
        drop(old_guard);
        assert!(current.streams.register("same-child").is_err());
        current.shutdown();
        assert!(current_guard.state().is_cancelled());
        assert!(other_child.state().is_cancelled());
    }

    #[test]
    fn an_obsolete_operation_guard_cannot_unregister_a_replacement() {
        let operations = Arc::new(ActiveOperations::new("test"));
        let old = operations.register("child").unwrap();
        operations.unregister("child", &old.state());
        let replacement = operations.register("child").unwrap();
        drop(old);
        assert!(operations.register("child").is_err());
        assert!(!replacement.state().is_cancelled());
    }

    fn filters() -> JournaldQueryFilters {
        JournaldQueryFilters {
            level: None,
            keyword: None,
            unit: None,
            kernel_only: false,
            since: None,
            until: None,
        }
    }

    fn entry(cursor: &str, timestamp: &str) -> JournalEntry {
        JournalEntry {
            monotonic_timestamp: None,
            realtime_timestamp: Some(timestamp.to_string()),
            cursor: Some(cursor.to_string()),
            identifier: None,
            unit: None,
            message: Some(cursor.to_string()),
            priority: Some("6".to_string()),
            hostname: None,
            boot_id: None,
            fields: BTreeMap::new(),
        }
    }

    #[test]
    fn history_is_reverse_and_uses_inclusive_cursor() {
        let args = build_history_args(&filters(), Some("cursor-100"), 100);
        assert!(args.iter().any(|arg| arg == "-r"));
        assert!(args.iter().any(|arg| arg == "-n102"));
        assert!(args.iter().any(|arg| arg.starts_with("--cursor=")));
        assert!(!args.iter().any(|arg| arg.starts_with("--after-cursor=")));
    }

    #[test]
    fn realtime_has_no_implicit_tail() {
        let args = build_stream_args(&filters());
        assert!(args.iter().any(|arg| arg == "-n0"));
        assert!(args.iter().any(|arg| arg == "-f"));
    }

    #[test]
    fn kernel_filter_does_not_imply_current_boot() {
        let mut filter = filters();
        filter.kernel_only = true;
        let args = build_filter_args(&filter);
        assert!(args.iter().any(|arg| arg == "_TRANSPORT=kernel"));
        assert!(!args.iter().any(|arg| arg == "-k"));
    }

    #[test]
    fn exact_has_more_uses_lookahead_and_cursor() {
        let page = finalize_page(
            vec![entry("c5", "5"), entry("c4", "4"), entry("c3", "3")],
            None,
            2,
        );
        assert_eq!(page.entries.len(), 2);
        assert!(page.has_more);
        assert_eq!(page.next_cursor.as_deref(), Some("c4"));

        let next = finalize_page(
            vec![
                entry("c4", "4"),
                entry("c3", "3"),
                entry("c2", "2"),
                entry("c1", "1"),
            ],
            Some("c4"),
            2,
        );
        assert_eq!(
            next.entries
                .iter()
                .map(|entry| entry.cursor.as_deref())
                .collect::<Vec<_>>(),
            vec![Some("c3"), Some("c2")]
        );
        assert!(next.has_more);
        assert_eq!(next.next_cursor.as_deref(), Some("c2"));
    }

    #[test]
    fn raw_non_string_fields_are_preserved() {
        let raw = r#"{"MESSAGE":["a","b"],"PRIORITY":6,"BINARY":[1,2,3],"__CURSOR":"c"}"#;
        let parsed = parse_entry(raw).expect("entry should parse");
        assert_eq!(parsed.message.as_deref(), Some("a\nb"));
        assert_eq!(parsed.priority.as_deref(), Some("6"));
        assert_eq!(parsed.cursor.as_deref(), Some("c"));
        assert!(matches!(parsed.fields.get("BINARY"), Some(Value::Array(_))));
    }

    fn output(exit_status: Option<u32>, stderr: &str) -> ExecOutput {
        ExecOutput {
            stdout: Vec::new(),
            stderr: stderr.as_bytes().to_vec(),
            exit_status,
        }
    }

    #[test]
    fn journalctl_exit_status_classifies_without_reading_stderr_text() {
        // 状态码是唯一分类依据；stderr 文案刻意与状态码相反，仍必须按状态码归类。
        let interrupted = journalctl_exit_error(&output(None, ""));
        assert_eq!(interrupted.code, "journald_connection_error");
        assert!(!interrupted.detail.contains("4294967295"));
        let missing = journalctl_exit_error(&output(Some(127), "Permission denied"));
        assert_eq!(missing.code, "journald_not_installed");
        assert!(missing.detail.contains("127"));
        assert!(missing.detail.contains("Permission denied"));

        let not_executable = journalctl_exit_error(&output(Some(126), "command not found"));
        assert_eq!(not_executable.code, "journald_permission_denied");

        let generic = journalctl_exit_error(&output(Some(1), "journalctl: not found"));
        assert_eq!(generic.code, "journald_failed");
        assert!(generic.detail.contains("journalctl: not found"));
    }

    #[test]
    fn exec_failure_kinds_map_to_timeout_and_connection_codes() {
        let timeout = exec_error(exec::ExecError::Timeout);
        assert_eq!(timeout.code, "journald_timeout");

        let channel = exec_error(exec::ExecError::ChannelOpen("reset".into()));
        assert_eq!(channel.code, "journald_connection_error");
        let request = exec_error(exec::ExecError::Request("denied".into()));
        assert_eq!(request.code, "journald_connection_error");

        let oversized = exec_error(exec::ExecError::OutputTooLarge);
        assert_eq!(oversized.code, "journald_failed");
    }

    #[test]
    fn export_file_io_is_classified_by_error_kind() {
        let denied = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        assert_eq!(
            export_io_error("create export file failed", &denied).code,
            "journald_permission_denied"
        );
        let full = std::io::Error::other("disk full");
        let failed = export_io_error("write export file failed", &full);
        assert_eq!(failed.code, "journald_export_failed");
        assert!(failed.detail.contains("disk full"));
    }

    #[test]
    fn operation_registry_conflicts_have_stable_codes() {
        let runtime = JournaldRuntime::new();
        let _first = runtime.streams.register("child").unwrap();
        let conflict = match runtime.streams.register("child") {
            Err(error) => error,
            Ok(_) => panic!("second registration must fail"),
        };
        assert_eq!(conflict.code, "journald_already_running");
        runtime.shutdown();
        let closed = match runtime.streams.register("other") {
            Err(error) => error,
            Ok(_) => panic!("closed runtime must reject registration"),
        };
        assert_eq!(closed.code, "journald_connection_error");
    }

    #[test]
    fn journald_errors_use_the_app_error_envelope() {
        let error = journalctl_exit_error(&output(Some(127), "journalctl: not found"));
        assert_eq!(
            serde_json::to_value(&error).unwrap(),
            serde_json::json!({
                "code": "journald_not_installed",
                "detail": "journalctl exited with status 127: journalctl: not found",
            })
        );
    }
}
