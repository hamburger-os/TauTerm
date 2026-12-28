//! TRDP session support.
//!
//! Node mode delegates protocol participation to a TCNOpen 3.0.0.0 based helper
//! (`tauterm-trdp-bridge`). TauTerm owns lifecycle, JSON-lines IPC and UI events;
//! TCNOpen remains responsible for PD/MD wire semantics. Monitor mode can parse
//! pcap/pcapng offline without the helper. Live capture uses the helper and the
//! host's libpcap/Npcap installation, so TauTerm does not redistribute Npcap.

pub mod capture;
pub mod xml;

pub const PLUGIN_ID: &str = "trdp";

use crate::app_error::AppError;
use crate::kernel::plugin_adapter::SessionService;
use crate::kernel::plugin_runtime::SessionRuntimeRegistry;
use crate::kernel::session_store::ContainerSessionCreateOptions;
use crate::plugin_application::{
    ConnectSessionRequest, ProjectedSessionAsset, SessionConnectFuture,
};
use crate::AppState;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrdpCaptureInterface {
    pub name: String,
    pub description: String,
}

type PendingRequest = mpsc::Sender<Result<Value, String>>;
type PendingRequests = Arc<Mutex<HashMap<String, PendingRequest>>>;

/// Stable code for an error reported by the native TRDP bridge on a forwarded event.
pub(crate) const TRDP_EVENT_FAILED: &str = "trdp_event_failed";

/// Rewrite a forwarded bridge event's top-level `error` into the `AppError` envelope.
///
/// The bridge forwards free-form JSON-lines payloads. A string (or any non-envelope value) in
/// `error` must not reach the WebView as raw display text, so only that field is replaced with
/// `{ code: "trdp_event_failed", detail }`; every other bridge field is preserved. An absent or
/// `null` error stays as-is, and a value that is already an envelope with a string `code` is kept.
fn normalize_trdp_event_error(payload: &mut Value) {
    let Some(object) = payload.as_object_mut() else {
        return;
    };
    let Some(current) = object.get("error") else {
        return;
    };
    if current.is_null() {
        return;
    }
    if current
        .as_object()
        .is_some_and(|map| map.get("code").and_then(Value::as_str).is_some())
    {
        return;
    }
    let detail = match current {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    object.insert(
        "error".into(),
        json!(AppError::new(TRDP_EVENT_FAILED, detail)),
    );
}

pub struct TrdpRuntime {
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    start_control: Mutex<()>,
    params: Mutex<Value>,
    pending: PendingRequests,
    next_request_id: AtomicU64,
    alive: Arc<AtomicBool>,
    ready: Arc<AtomicBool>,
    shutting_down: Arc<AtomicBool>,
    closed: AtomicBool,
    lifecycle: Arc<Mutex<()>>,
    connected_announced: Arc<AtomicBool>,
    capture_id: Arc<Mutex<Option<String>>>,
    capture_running: Arc<AtomicBool>,
    capture_gate: Arc<AtomicBool>,
    capture_control: Mutex<()>,
    object_states: Arc<Mutex<HashMap<String, String>>>,
    confirmable_md_sessions: Arc<Mutex<HashSet<String>>>,
}

pub struct TrdpPlugin {
    runtimes: SessionRuntimeRegistry<TrdpRuntime>,
}

impl TrdpPlugin {
    pub fn new() -> Self {
        Self {
            runtimes: SessionRuntimeRegistry::new(),
        }
    }

    pub fn runtime(&self, session_id: &str) -> Option<Arc<TrdpRuntime>> {
        self.runtimes.get(session_id)
    }
}

fn validate_session_config(params: &Value) -> Result<(), String> {
    if params
        .as_object()
        .is_some_and(|object| object.contains_key("trdp_workspace"))
    {
        return Err(
            "TRDP engineering workspace must use the asset definition API, not params.trdp_workspace"
                .to_string(),
        );
    }
    match params.get("mode").and_then(Value::as_str).unwrap_or("node") {
        "node" | "monitor" => Ok(()),
        mode => Err(format!("未知 TRDP 会话模式: {mode}")),
    }
}

fn validate_trdp_definition(definition: &Value) -> Result<(), String> {
    if definition.is_null() {
        return Ok(());
    }
    validate_workspace_value_inner(definition)
        .map_err(|detail| format!("TRDP Workspace 无效: {detail}"))
}

fn project_trdp_asset(params: &Value, definition: &Value) -> Result<ProjectedSessionAsset, String> {
    validate_session_config(params)?;
    validate_trdp_definition(definition)?;
    let source = params
        .as_object()
        .ok_or_else(|| "TRDP session params must be a JSON object".to_string())?;
    let mut projected = serde_json::Map::new();
    for key in [
        "mode",
        "link_a_ip",
        "link_b_enabled",
        "link_b_ip",
        "pd_port",
        "md_udp_port",
        "md_tcp_port",
    ] {
        if let Some(value) = source.get(key) {
            projected.insert(key.to_string(), value.clone());
        }
    }
    Ok(ProjectedSessionAsset {
        params: Value::Object(projected),
        definition: definition.clone(),
    })
}

fn default_session_name(params: &Value, _endpoint: &str) -> Result<String, String> {
    validate_session_config(params)?;
    Ok(
        if params.get("mode").and_then(Value::as_str) == Some("monitor") {
            "TRDP @ Monitor".to_string()
        } else {
            "TRDP @ Node".to_string()
        },
    )
}

pub(crate) fn session_config_handler() -> crate::plugin_application::SessionConfigHandler {
    crate::plugin_application::SessionConfigHandler {
        validate: Some(validate_session_config),
        validate_definition: Some(validate_trdp_definition),
        prepare: crate::plugin_application::unchanged_session_config,
        default_name: Some(default_session_name),
        project_asset: Some(project_trdp_asset),
        delete: None,
    }
}

impl TrdpRuntime {
    const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);

    fn new(params: Value) -> Self {
        Self {
            child: Mutex::new(None),
            stdin: Mutex::new(None),
            start_control: Mutex::new(()),
            params: Mutex::new(params),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_request_id: AtomicU64::new(1),
            alive: Arc::new(AtomicBool::new(false)),
            ready: Arc::new(AtomicBool::new(false)),
            shutting_down: Arc::new(AtomicBool::new(false)),
            closed: AtomicBool::new(false),
            lifecycle: Arc::new(Mutex::new(())),
            connected_announced: Arc::new(AtomicBool::new(false)),
            capture_id: Arc::new(Mutex::new(None)),
            capture_running: Arc::new(AtomicBool::new(false)),
            capture_gate: Arc::new(AtomicBool::new(false)),
            capture_control: Mutex::new(()),
            object_states: Arc::new(Mutex::new(HashMap::new())),
            confirmable_md_sessions: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    fn release_owned_capture(&self) {
        self.capture_running.store(false, Ordering::Release);
        self.capture_gate.store(false, Ordering::Release);
        let capture_id = self
            .capture_id
            .lock()
            .ok()
            .and_then(|mut capture_id| capture_id.take());
        if let Some(capture_id) = capture_id {
            capture::release_capture(&capture_id);
        }
    }

    fn stop_process(&self, permanent: bool) {
        if permanent {
            self.closed.store(true, Ordering::Release);
        }
        self.shutting_down.store(true, Ordering::Release);
        self.ready.store(false, Ordering::Release);

        if self.alive.load(Ordering::Acquire) {
            let _ = self.send_line(&json!({ "command": "shutdown" }));
        }
        if let Ok(mut input) = self.stdin.lock() {
            input.take();
        }

        if let Ok(mut child) = self.child.lock() {
            if let Some(mut process) = child.take() {
                let mut exited = false;
                for _ in 0..25 {
                    match process.try_wait() {
                        Ok(Some(_)) => {
                            exited = true;
                            break;
                        }
                        Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                        Err(_) => break,
                    }
                }
                if !exited {
                    let _ = process.kill();
                    let _ = process.wait();
                }
            }
        }
        self.alive.store(false, Ordering::Release);
        let _capture_guard = self.capture_control.lock().ok();
        self.release_owned_capture();
        if let Ok(mut states) = self.object_states.lock() {
            states.clear();
        }
        if let Ok(mut sessions) = self.confirmable_md_sessions.lock() {
            sessions.clear();
        }
        if let Ok(mut requests) = self.pending.lock() {
            for (_, waiter) in requests.drain() {
                let _ = waiter.send(Err("TRDP bridge stopped".to_string()));
            }
        }
    }

    fn bridge_candidates(resource_dir: Option<PathBuf>) -> Vec<PathBuf> {
        let mut candidates = Vec::new();
        if let Some(path) =
            std::env::var_os("TAUTERM_TRDP_BRIDGE").filter(|value| !value.is_empty())
        {
            candidates.push(PathBuf::from(path));
        }

        let executable = if cfg!(windows) {
            "tauterm-trdp-bridge.exe"
        } else {
            "tauterm-trdp-bridge"
        };
        if let Some(directory) = resource_dir {
            candidates.push(directory.join(executable));
            candidates.push(directory.join("binaries").join(executable));
        }
        if let Ok(current_exe) = std::env::current_exe() {
            if let Some(directory) = current_exe.parent() {
                candidates.push(directory.join(executable));
                candidates.push(directory.join("binaries").join(executable));
            }
        }
        #[cfg(debug_assertions)]
        {
            if let Ok(cwd) = std::env::current_dir() {
                candidates.push(cwd.join("src-tauri").join("binaries").join(executable));
                candidates.push(cwd.join("binaries").join(executable));
            }
        }
        candidates
    }

    fn bridge_candidate_is_usable(path: &PathBuf) -> bool {
        let Ok(metadata) = fs::metadata(path) else {
            return false;
        };
        if !metadata.is_file() {
            return false;
        }

        if metadata.len() <= 64 {
            if let Ok(bytes) = fs::read(path) {
                if bytes.starts_with(b"placeholder")
                    || bytes.starts_with(b"TAUTERM_TRDP_PLACEHOLDER")
                {
                    return false;
                }
            }
        }
        true
    }

    fn send_line(&self, command: &Value) -> Result<(), String> {
        if !self.alive.load(Ordering::Acquire) {
            return Err("TRDP bridge 未运行".to_string());
        }
        let mut input = self.stdin.lock().map_err(|error| error.to_string())?;
        let stdin = input.as_mut().ok_or("TRDP bridge stdin unavailable")?;
        serde_json::to_writer(&mut *stdin, command).map_err(|error| error.to_string())?;
        stdin.write_all(b"\n").map_err(|error| error.to_string())?;
        stdin.flush().map_err(|error| error.to_string())
    }

    fn request(&self, mut command: Value, timeout: Duration) -> Result<Value, String> {
        let object = command
            .as_object_mut()
            .ok_or("TRDP bridge command must be a JSON object")?;
        let request_id = format!("r{}", self.next_request_id.fetch_add(1, Ordering::Relaxed));
        object.insert("request_id".to_string(), Value::String(request_id.clone()));

        let (tx, rx) = mpsc::channel();
        self.pending
            .lock()
            .map_err(|error| error.to_string())?
            .insert(request_id.clone(), tx);

        if let Err(error) = self.send_line(&command) {
            if let Ok(mut pending) = self.pending.lock() {
                pending.remove(&request_id);
            }
            return Err(error);
        }

        match rx.recv_timeout(timeout) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(mut pending) = self.pending.lock() {
                    pending.remove(&request_id);
                }
                Err(format!(
                    "TRDP bridge request {request_id} timed out after {} ms",
                    timeout.as_millis()
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("TRDP bridge response channel closed".to_string())
            }
        }
    }

    fn start(
        &self,
        app: AppHandle,
        identity: &crate::session::RuntimeIdentity,
    ) -> Result<(), AppError> {
        let session_id = identity.session_id.as_str();
        let _start_guard = self
            .start_control
            .lock()
            .map_err(|error| AppError::internal(format!("TRDP start lock poisoned: {error}")))?;
        if self.closed.load(Ordering::Acquire) {
            return Err(AppError::new(
                "trdp_session_unavailable",
                "TRDP session is closed",
            ));
        }
        if self
            .child
            .lock()
            .map_err(|error| {
                AppError::internal(format!("TRDP child process lock poisoned: {error}"))
            })?
            .is_some()
        {
            return if self.ready.load(Ordering::Acquire) {
                Ok(())
            } else {
                Err(AppError::new(
                    "trdp_start_failed",
                    "TRDP bridge is starting or not ready",
                ))
            };
        }

        let params = self
            .params
            .lock()
            .map_err(|error| {
                AppError::internal(format!("TRDP runtime params lock poisoned: {error}"))
            })?
            .clone();
        let resource_dir = app.path().resource_dir().ok();
        let bridge = Self::bridge_candidates(resource_dir)
            .into_iter()
            .find(Self::bridge_candidate_is_usable)
            .ok_or_else(|| {
                AppError::new(
                    "trdp_bridge_unavailable",
                    "TRDP native bridge component is not available; build it with `npm run trdp:build`",
                )
            })?;

        let mut child = crate::kernel::process::hidden_command(&bridge)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| {
                AppError::new(
                    "trdp_start_failed",
                    format!("failed to launch TRDP bridge {}: {error}", bridge.display()),
                )
            })?;
        let stdin = child.stdin.take().ok_or_else(|| {
            AppError::new("trdp_start_failed", "TRDP bridge stdin is unavailable")
        })?;
        let stdout = child.stdout.take().ok_or_else(|| {
            AppError::new("trdp_start_failed", "TRDP bridge stdout is unavailable")
        })?;
        let stderr = child.stderr.take().ok_or_else(|| {
            AppError::new("trdp_start_failed", "TRDP bridge stderr is unavailable")
        })?;

        *self.stdin.lock().map_err(|error| {
            AppError::internal(format!("TRDP bridge stdin lock poisoned: {error}"))
        })? = Some(stdin);
        *self.child.lock().map_err(|error| {
            AppError::internal(format!("TRDP child process lock poisoned: {error}"))
        })? = Some(child);
        if self.closed.load(Ordering::Acquire) {
            self.stop_process(false);
            return Err(AppError::new(
                "trdp_session_unavailable",
                "TRDP session is closed",
            ));
        }
        self.shutting_down.store(false, Ordering::Release);
        self.ready.store(false, Ordering::Release);
        self.alive.store(true, Ordering::Release);

        let event_session_id = session_id.to_string();
        let event_identity = identity.clone();
        let event_app = app.clone();
        let capture_id = Arc::clone(&self.capture_id);
        let capture_running = Arc::clone(&self.capture_running);
        let capture_gate = Arc::clone(&self.capture_gate);
        let pd_ports = vec![params
            .get("pd_port")
            .and_then(Value::as_u64)
            .and_then(|value| u16::try_from(value).ok())
            .unwrap_or(17224)];
        let md_ports = {
            let udp = params
                .get("md_udp_port")
                .and_then(Value::as_u64)
                .and_then(|value| u16::try_from(value).ok())
                .unwrap_or(17225);
            let tcp = params
                .get("md_tcp_port")
                .and_then(Value::as_u64)
                .and_then(|value| u16::try_from(value).ok())
                .unwrap_or(17225);
            if udp == tcp {
                vec![udp]
            } else {
                vec![udp, tcp]
            }
        };
        let pending = Arc::clone(&self.pending);
        let alive = Arc::clone(&self.alive);
        let ready = Arc::clone(&self.ready);
        let shutting_down = Arc::clone(&self.shutting_down);
        let lifecycle = Arc::clone(&self.lifecycle);
        let connected_announced = Arc::clone(&self.connected_announced);
        let object_states = Arc::clone(&self.object_states);
        let confirmable_md_sessions = Arc::clone(&self.confirmable_md_sessions);
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            let mut decoder = capture::TrdpStreamDecoder::new(pd_ports, md_ports);
            let mut decoder_capture_id: Option<String> = None;
            let mut last_progress = Instant::now();
            for line in reader.lines().map_while(Result::ok) {
                if line.trim().is_empty() {
                    continue;
                }
                let mut payload = serde_json::from_str::<Value>(&line)
                    .unwrap_or_else(|_| json!({ "event": "bridge_output", "message": line }));
                let event_name = payload
                    .get("event")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let request_id = payload
                    .get("request_id")
                    .and_then(Value::as_str)
                    .map(str::to_owned);

                if event_name.as_deref() == Some("capture_frame") {
                    let current_capture_id = capture_id.lock().ok().and_then(|value| value.clone());
                    let Some(current_capture_id) = current_capture_id else {
                        continue;
                    };
                    if decoder_capture_id.as_deref() != Some(current_capture_id.as_str()) {
                        decoder.reset();
                        decoder_capture_id = Some(current_capture_id.clone());
                    }
                    let link = payload
                        .get("link")
                        .and_then(Value::as_str)
                        .unwrap_or("capture")
                        .to_string();
                    let link_type = payload
                        .get("link_type")
                        .and_then(Value::as_u64)
                        .and_then(|value| u32::try_from(value).ok())
                        .unwrap_or(1);
                    let timestamp_us = payload
                        .get("timestamp_us")
                        .and_then(Value::as_u64)
                        .unwrap_or_default();
                    let raw_frame_hex = payload
                        .get("raw_frame_hex")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let Some(raw_frame) = capture::decode_raw_frame_hex(raw_frame_hex) else {
                        continue;
                    };
                    let packets = decoder.feed_frame(&raw_frame, link_type, timestamp_us, &link);
                    let stats = capture::append_live_capture(
                        &current_capture_id,
                        link,
                        timestamp_us,
                        link_type,
                        raw_frame,
                        packets.clone(),
                    );
                    for packet in packets {
                        if let Ok(mut value) = serde_json::to_value(packet) {
                            if let Some(object) = value.as_object_mut() {
                                object.insert(
                                    "session_id".into(),
                                    Value::String(event_session_id.clone()),
                                );
                            }
                            let _ = event_app.emit("trdp-event", value);
                        }
                    }
                    if let Some((frame_count, packet_count, dropped_frames)) = stats {
                        if frame_count == 1 || last_progress.elapsed() >= Duration::from_millis(100)
                        {
                            last_progress = Instant::now();
                            let _ = event_app.emit(
                                "trdp-event",
                                json!({
                                        "event": "capture_progress",
                                        "session_id": event_session_id,
                                "runtime_id": event_identity.runtime_id,
                                        "capture_id": current_capture_id,
                                        "frame_count": frame_count,
                                        "packet_count": packet_count,
                                        "dropped_frames": dropped_frames,
                                    }),
                            );
                        }
                    }
                    continue;
                }

                if event_name.as_deref() == Some("packet")
                    && payload.get("kind").and_then(Value::as_str) == Some("md")
                {
                    let session_uuid = payload
                        .get("md_session_id")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    if let Some(session_uuid) = session_uuid {
                        let terminal = payload
                            .get("about_to_die")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let confirmable = payload.get("msg_type").and_then(Value::as_str)
                            == Some("Mq")
                            && payload
                                .get("result_code")
                                .and_then(Value::as_i64)
                                .unwrap_or_default()
                                == 0
                            && payload
                                .get("id")
                                .and_then(Value::as_str)
                                .is_some_and(|id| !id.is_empty())
                            && !terminal;
                        if let Ok(mut sessions) = confirmable_md_sessions.lock() {
                            if terminal {
                                sessions.remove(&session_uuid);
                            } else if confirmable {
                                sessions.insert(session_uuid.clone());
                            }
                        }
                        if confirmable {
                            if let Some(object) = payload.as_object_mut() {
                                object.insert("can_confirm".into(), Value::Bool(true));
                            }
                        }
                    }
                }

                // Native live-capture decoding is deliberately ignored. Raw
                // capture frames are decoded above by the same Rust decoder
                // used for offline pcap/pcapng, keeping one canonical model.
                if event_name.as_deref() == Some("packet")
                    && payload.get("kind").and_then(Value::as_str) == Some("capture")
                {
                    continue;
                }

                if matches!(event_name.as_deref(), Some("ack") | Some("error")) {
                    if let Some(request_id) = request_id {
                        let waiter = pending
                            .lock()
                            .ok()
                            .and_then(|mut requests| requests.remove(&request_id));
                        if let Some(waiter) = waiter {
                            let result = if event_name.as_deref() == Some("error") {
                                Err(payload
                                    .get("error")
                                    .and_then(Value::as_str)
                                    .unwrap_or("TRDP bridge operation failed")
                                    .to_string())
                            } else {
                                if matches!(
                                    payload.get("command").and_then(Value::as_str),
                                    Some("open") | Some("monitor_open")
                                ) {
                                    ready.store(true, Ordering::Release);
                                }
                                Ok(payload)
                            };
                            let _ = waiter.send(result);
                            continue;
                        }
                    }
                }

                if let Some(object) = payload.as_object_mut() {
                    object.insert("session_id".into(), Value::String(event_session_id.clone()));
                    object.insert(
                        "runtime_id".into(),
                        serde_json::to_value(event_identity.runtime_id).unwrap_or(Value::Null),
                    );
                }
                normalize_trdp_event_error(&mut payload);
                let _ = event_app.emit("trdp-event", payload);
            }

            let lifecycle_guard = lifecycle.lock().ok();
            alive.store(false, Ordering::Release);
            capture_running.store(false, Ordering::Release);
            capture_gate.store(false, Ordering::Release);
            let released_capture = capture_id
                .lock()
                .ok()
                .and_then(|mut capture_id| capture_id.take());
            if let Some(released_capture) = released_capture {
                capture::release_capture(&released_capture);
            }
            if let Ok(mut requests) = pending.lock() {
                for (_, waiter) in requests.drain() {
                    let _ = waiter.send(Err("TRDP bridge exited before replying".to_string()));
                }
            }

            if let Ok(mut states) = object_states.lock() {
                states.clear();
            }
            if let Ok(mut sessions) = confirmable_md_sessions.lock() {
                sessions.clear();
            }
            let was_ready = ready.swap(false, Ordering::AcqRel);
            if was_ready && !shutting_down.load(Ordering::Acquire) {
                let state: State<'_, AppState> = event_app.state();
                let cleanup = state
                    .session_store
                    .lock()
                    .ok()
                    .and_then(|mut store| store.mark_disconnected(&event_identity));
                let accepted = cleanup.is_some();
                if let Some(cleanup) = cleanup {
                    cleanup.schedule();
                }
                if accepted && connected_announced.load(Ordering::Acquire) {
                    let _ = event_app.emit(
                        "session-disconnected",
                        json!({
                            "session_id": event_session_id,
                            "runtime_id": event_identity.runtime_id,
                            "reason": "TRDP native runtime exited unexpectedly"
                        }),
                    );
                }
            }
            drop(lifecycle_guard);
        });

        let error_session_id = session_id.to_string();
        std::thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                log::warn!("TRDP bridge [{}]: {}", error_session_id, line);
            }
        });

        let open_command = if params.get("mode").and_then(Value::as_str) == Some("monitor") {
            json!({ "command": "monitor_open" })
        } else {
            json!({
                "command": "open",
                "link_a_ip": params
                    .get("link_a_ip")
                    .cloned()
                    .unwrap_or_else(|| Value::String("0.0.0.0".into())),
                "link_b_enabled": params
                    .get("link_b_enabled")
                    .cloned()
                    .unwrap_or(Value::Bool(false)),
                "link_b_ip": params
                    .get("link_b_ip")
                    .cloned()
                    .unwrap_or_else(|| Value::String("0.0.0.0".into())),
                "pd_port": params
                    .get("pd_port")
                    .cloned()
                    .unwrap_or_else(|| json!(17224)),
                "md_udp_port": params
                    .get("md_udp_port")
                    .cloned()
                    .unwrap_or_else(|| json!(17225)),
                "md_tcp_port": params
                    .get("md_tcp_port")
                    .cloned()
                    .unwrap_or_else(|| json!(17225)),
            })
        };

        match self.request(open_command, Self::REQUEST_TIMEOUT) {
            Ok(_) if self.ready.load(Ordering::Acquire) && self.alive.load(Ordering::Acquire) => {
                Ok(())
            }
            Ok(_) => {
                self.stop_process(false);
                Err(AppError::new(
                    "trdp_start_failed",
                    "TRDP bridge exited during startup",
                ))
            }
            Err(error) => {
                self.stop_process(false);
                Err(AppError::new("trdp_start_failed", error))
            }
        }
    }
}

impl SessionService for TrdpRuntime {
    fn shutdown(&self) {
        self.stop_process(true);
    }
}

/// TRDP connection implementation called by the shared kernel connection router.
pub(crate) fn session_connector(
    app: AppHandle,
    request: ConnectSessionRequest,
) -> SessionConnectFuture {
    Box::pin(async move {
        let state: State<'_, AppState> = app.state();
        connect_session(app.clone(), state, request).await
    })
}

async fn connect_session(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ConnectSessionRequest,
) -> Result<String, AppError> {
    let ConnectSessionRequest {
        endpoint,
        params,
        name,
        transfer_enabled,
        transfer_protocol,
        send_bar_enabled,
        session_id,
        ..
    } = request;
    validate_session_config(&params)
        .map_err(|detail| AppError::new("trdp_invalid_config", detail))?;
    let mode = params.get("mode").and_then(Value::as_str).unwrap_or("node");

    let plugin = state.plugin::<TrdpPlugin>(PLUGIN_ID);
    let runtime = Arc::new(TrdpRuntime::new(params.clone()));
    let session_name = name.unwrap_or_else(|| {
        if mode == "monitor" {
            "TRDP @ Monitor".to_string()
        } else {
            "TRDP @ Node".to_string()
        }
    });
    let runtime_identity = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store
            .create_container_session(
                ContainerSessionCreateOptions {
                    name: session_name.clone(),
                    plugin_id: "trdp".into(),
                    endpoint: endpoint.clone(),
                    params: params.clone(),
                    transfer_enabled: transfer_enabled.unwrap_or(false),
                    transfer_protocol,
                    send_bar_enabled: send_bar_enabled.unwrap_or(false),
                    id_override: session_id,
                },
                crate::kernel::session_store::ContainerSessionRuntime {
                    service: Some(runtime.clone()),
                    file_transfer: None,
                    channel_factory: None,
                    io: None,
                    automation_io: None,
                    attachment: Some(plugin.runtimes.attach_hook(runtime.clone())),
                    teardown_delay: std::time::Duration::ZERO,
                },
            )
            .map_err(|error| AppError::new("trdp_session_create_failed", error))?
    };
    let session_id = runtime_identity.session_id.clone();

    if mode == "node" {
        if let Err(error) = runtime.start(app.clone(), &runtime_identity) {
            if let Ok(mut store) = state.session_store.lock() {
                let _ = store
                    .close_if_current(&runtime_identity)
                    .map(|cleanup| cleanup.schedule());
            }
            return Err(error);
        }
    }

    let lifecycle_guard = runtime
        .lifecycle
        .lock()
        .map_err(|error| AppError::internal(format!("TRDP lifecycle lock poisoned: {error}")))?;
    if mode == "node"
        && (!runtime.alive.load(Ordering::Acquire) || !runtime.ready.load(Ordering::Acquire))
    {
        drop(lifecycle_guard);
        if let Ok(mut store) = state.session_store.lock() {
            let _ = store
                .close_if_current(&runtime_identity)
                .map(|cleanup| cleanup.schedule());
        }
        return Err(AppError::new(
            "trdp_start_failed",
            "TRDP native runtime exited during connection startup",
        ));
    }

    let connected_at = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store
            .get_session(&session_id)
            .and_then(|handle| handle.connected_at)
    };
    runtime.connected_announced.store(true, Ordering::Release);
    crate::plugin_application::publish_session_connected(
        &app,
        &runtime_identity,
        json!({
            "endpoint": endpoint,
            "name": session_name,
            "params": params,
            "connected_at": connected_at,
            "transfer_enabled": false,
            "transfer_protocol": Value::Null,
            "send_bar_enabled": false,
        }),
    )?;
    drop(lifecycle_guard);
    Ok(session_id)
}

fn validate_workspace_object(value: &Value, index: usize) -> Result<(), String> {
    const ALLOWED_KEYS: &[&str] = &[
        "id",
        "kind",
        "name",
        "com_id",
        "link",
        "destination",
        "source",
        "cycle_us",
        "timeout_mode",
        "timeout_us",
        "timeout_behavior",
        "payload_hex",
        "transport",
        "etb_topo_count",
        "op_trn_topo_count",
        "red_id",
        "num_replies",
        "reply_timeout_us",
        "response_mode",
        "confirm_timeout_us",
        "reply_com_id",
        "reply_ip",
        "source_uri",
        "dest_uri",
    ];
    const U32_FIELDS: &[&str] = &[
        "com_id",
        "cycle_us",
        "timeout_us",
        "etb_topo_count",
        "op_trn_topo_count",
        "red_id",
        "num_replies",
        "reply_timeout_us",
        "confirm_timeout_us",
        "reply_com_id",
    ];

    let object = value
        .as_object()
        .ok_or_else(|| format!("TRDP Workspace objects[{index}] 必须是 object"))?;
    for key in object.keys() {
        if !ALLOWED_KEYS.contains(&key.as_str()) {
            return Err(format!(
                "TRDP Workspace objects[{index}] 包含不支持字段 {key}"
            ));
        }
    }

    let id = object
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("TRDP Workspace objects[{index}] 缺少 id"))?;
    if id.trim().is_empty() {
        return Err(format!("TRDP Workspace objects[{index}].id 不能为空"));
    }

    let kind = object
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("TRDP Workspace objects[{index}] 缺少 kind"))?;
    if !matches!(
        kind,
        "pd_publisher"
            | "pd_subscriber"
            | "pd_request"
            | "md_request"
            | "md_listener"
            | "md_notify"
    ) {
        return Err(format!("TRDP Workspace objects[{index}] kind 无效: {kind}"));
    }

    for field in U32_FIELDS {
        if let Some(raw) = object.get(*field) {
            let Some(number) = raw.as_u64() else {
                return Err(format!(
                    "TRDP Workspace objects[{index}].{field} 必须是无符号整数"
                ));
            };
            if number > u64::from(u32::MAX) {
                return Err(format!(
                    "TRDP Workspace objects[{index}].{field} 超出 u32 范围"
                ));
            }
        }
    }
    if object.get("com_id").and_then(Value::as_u64).unwrap_or(0) == 0 {
        return Err(format!(
            "TRDP Workspace objects[{index}].com_id 必须为非零整数"
        ));
    }

    let validate_enum = |field: &str, accepted: &[&str]| -> Result<(), String> {
        if let Some(raw) = object.get(field) {
            let value = raw
                .as_str()
                .ok_or_else(|| format!("TRDP Workspace objects[{index}].{field} 必须是字符串"))?;
            if !accepted.contains(&value) {
                return Err(format!(
                    "TRDP Workspace objects[{index}].{field} 无效: {value}"
                ));
            }
        }
        Ok(())
    };
    validate_enum("link", &["a", "b", "both"])?;
    validate_enum("timeout_mode", &["auto", "custom", "disabled"])?;
    validate_enum("timeout_behavior", &["keep", "zero"])?;
    validate_enum("transport", &["udp", "tcp"])?;
    validate_enum("response_mode", &["reply", "query"])?;

    if let Some(payload) = object.get("payload_hex").and_then(Value::as_str) {
        if payload.len() > 131_072
            || !payload.len().is_multiple_of(2)
            || !payload.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(format!(
                "TRDP Workspace objects[{index}].payload_hex 不是有效的受支持 HEX payload"
            ));
        }
    }

    for field in ["source", "destination", "reply_ip"] {
        if let Some(text) = object.get(field).and_then(Value::as_str) {
            if text.parse::<std::net::Ipv4Addr>().is_err() {
                return Err(format!(
                    "TRDP Workspace objects[{index}].{field} 不是有效 IPv4 地址"
                ));
            }
        }
    }
    Ok(())
}

const WORKSPACE_TOP_LEVEL_KEYS: &[&str] =
    &["format", "name", "xml", "objects", "redundancy_groups"];

fn validate_workspace_value(value: &Value) -> Result<(), AppError> {
    validate_workspace_value_inner(value)
        .map_err(|detail| AppError::new("trdp_workspace_invalid", detail))
}

fn validate_workspace_value_inner(value: &Value) -> Result<(), String> {
    let object = value
        .as_object()
        .ok_or("TRDP Workspace 顶层必须是 JSON object")?;
    for key in object.keys() {
        if !WORKSPACE_TOP_LEVEL_KEYS.contains(&key.as_str()) {
            return Err(format!("TRDP Workspace 包含不支持字段 {key}"));
        }
    }
    if object.get("format").and_then(Value::as_str) != Some("tauterm-trdp-workspace/v2") {
        return Err(
            "不支持的 TRDP Workspace format，当前仅接受 tauterm-trdp-workspace/v2".to_string(),
        );
    }

    let objects = object
        .get("objects")
        .and_then(Value::as_array)
        .ok_or("TRDP Workspace objects 必须是数组")?;
    let mut object_ids = HashSet::new();
    let mut referenced_redundancy_groups = HashSet::new();
    for (index, item) in objects.iter().enumerate() {
        validate_workspace_object(item, index)?;
        let item_object = item
            .as_object()
            .ok_or_else(|| format!("TRDP Workspace objects[{index}] 必须是 object"))?;
        let id = item_object
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("TRDP Workspace objects[{index}] 缺少 id"))?;
        if !object_ids.insert(id.to_string()) {
            return Err(format!("TRDP Workspace object id 重复: {id}"));
        }
        if let Some(red_id) = item_object
            .get("red_id")
            .and_then(Value::as_u64)
            .filter(|value| *value > 0)
        {
            referenced_redundancy_groups.insert(red_id as u32);
        }
    }

    let mut redundancy_group_ids = HashSet::new();
    if let Some(groups) = object.get("redundancy_groups") {
        let groups = groups
            .as_object()
            .ok_or("TRDP Workspace redundancy_groups 必须是 object")?;
        for (red_id, state) in groups {
            let parsed = red_id
                .parse::<u32>()
                .map_err(|_| format!("TRDP redundancy group id 无效: {red_id}"))?;
            if parsed == 0 {
                return Err("TRDP redundancy group id 不能为 0".to_string());
            }
            if !matches!(state.as_str(), Some("leader") | Some("follower")) {
                return Err(format!(
                    "TRDP redundancy group {red_id} 状态必须为 leader 或 follower"
                ));
            }
            redundancy_group_ids.insert(parsed);
        }
    }
    for red_id in referenced_redundancy_groups {
        if !redundancy_group_ids.contains(&red_id) {
            return Err(format!(
                "TRDP object 引用了未定义的 redundancy group {red_id}"
            ));
        }
    }

    if let Some(xml) = object.get("xml") {
        let xml = xml.as_str().ok_or("TRDP Workspace xml 必须是路径字符串")?;
        if xml.trim().is_empty() {
            return Err("TRDP Workspace xml 不能为空路径".to_string());
        }
    }
    Ok(())
}

fn import_workspace(path: &str) -> Result<Value, AppError> {
    let text = fs::read_to_string(path).map_err(|error| {
        AppError::new(
            "trdp_workspace_io_failed",
            format!("failed to read TRDP workspace: {error}"),
        )
    })?;
    let mut value: Value = serde_json::from_str(&text).map_err(|error| {
        AppError::new(
            "trdp_workspace_invalid",
            format!("invalid TRDP workspace JSON: {error}"),
        )
    })?;
    validate_workspace_value(&value)?;

    if let Some(xml) = value.get("xml").and_then(Value::as_str).map(str::to_owned) {
        let workspace_path = std::path::Path::new(path);
        let xml_path = if std::path::Path::new(&xml).is_absolute() {
            PathBuf::from(&xml)
        } else {
            workspace_path
                .parent()
                .unwrap_or_else(|| std::path::Path::new("."))
                .join(&xml)
        };
        if !xml_path.is_file() {
            return Err(AppError::new(
                "trdp_workspace_invalid",
                format!(
                    "TRDP workspace references a missing XML file: {}",
                    xml_path.display()
                ),
            ));
        }
        if let Some(object) = value.as_object_mut() {
            object.insert(
                "xml_path".to_string(),
                Value::String(xml_path.to_string_lossy().into_owned()),
            );
        }
    }

    Ok(value)
}

fn trdp_invalid_command(detail: impl Into<String>) -> AppError {
    AppError::new("trdp_invalid_command", detail)
}

fn trdp_session_unavailable(detail: impl Into<String>) -> AppError {
    AppError::new("trdp_session_unavailable", detail)
}

/// Parsed `workspace_store` payload. Every definition write must carry the current runtime
/// generation and the revision the editor loaded its draft from so the host can run the CAS.
#[derive(Debug)]
struct WorkspaceStoreRequest {
    workspace: Value,
    runtime_id: crate::session::RuntimeId,
    expected_revision: u64,
}

fn parse_workspace_store_command(command: &Value) -> Result<WorkspaceStoreRequest, AppError> {
    let workspace = command
        .get("workspace")
        .cloned()
        .ok_or_else(|| trdp_invalid_command("workspace_store requires workspace"))?;
    let runtime_id: crate::session::RuntimeId = command
        .get("runtimeId")
        .cloned()
        .ok_or_else(|| {
            AppError::new(
                "session_runtime_changed",
                "workspace_store requires the current runtimeId",
            )
        })
        .and_then(|value| {
            serde_json::from_value(value).map_err(|error| {
                AppError::new(
                    "session_runtime_changed",
                    format!("invalid runtimeId for workspace_store: {error}"),
                )
            })
        })?;
    let expected_revision = command
        .get("expectedRevision")
        .and_then(Value::as_u64)
        .ok_or_else(|| {
            trdp_invalid_command("workspace_store requires expectedRevision as a revision number")
        })?;
    Ok(WorkspaceStoreRequest {
        workspace,
        runtime_id,
        expected_revision,
    })
}

/// Plugin-scoped command gateway. File-only operations are handled in Rust and
/// return structured results directly. Active protocol operations are forwarded
/// to the TCNOpen helper. Keeping this as one Tauri command avoids expanding the
/// global command registry for every TRDP operation.
#[tauri::command]
pub fn trdp_command(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    command: Value,
) -> Result<Value, AppError> {
    match command.get("command").and_then(Value::as_str) {
        Some("xml_import") => {
            let path = command
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| trdp_invalid_command("xml_import requires path"))?;
            let imported = xml::trdp_import_xml(path.to_string())
                .map_err(|detail| AppError::new("trdp_invalid_xml", detail))?;
            return Ok(serde_json::to_value(imported)?);
        }
        Some("workspace_import") => {
            let path = command
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| trdp_invalid_command("workspace_import requires path"))?;
            return import_workspace(path);
        }
        Some("workspace_get") => {
            // The Session Library row is the editing authority for a saved asset; the shared read
            // helper aligns the instance handle snapshot/revision to it. Temporary instances and
            // assets deleted concurrently keep (only) the in-memory snapshot.
            let definition =
                crate::commands::session_library::sync_instance_definition(&state, &session_id)?
                    .unwrap_or(crate::commands::session_library::SessionDefinitionState {
                        saved_session_id: None,
                        definition: Value::Null,
                        revision: 0,
                        persisted: false,
                    });
            return serde_json::to_value(definition).map_err(Into::into);
        }
        Some("workspace_store") => {
            let WorkspaceStoreRequest {
                workspace,
                runtime_id,
                expected_revision,
            } = parse_workspace_store_command(&command)?;
            validate_workspace_value(&workspace)?;
            // Persist through the single host definition write path (explicit expected-revision
            // CAS against the library row; in-memory only for temporary/deleted assets). Only the
            // committing instance's snapshot is aligned and a deleted asset is never recreated.
            let saved = crate::commands::session_library::persist_instance_definition(
                &app,
                &state,
                &session_id,
                runtime_id,
                expected_revision,
                workspace,
            )?;
            return serde_json::to_value(saved).map_err(Into::into);
        }
        Some("dataset_decode") => {
            let path = command
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| trdp_invalid_command("dataset_decode requires path"))?;
            let dataset_id = command
                .get("dataset_id")
                .and_then(Value::as_u64)
                .ok_or_else(|| trdp_invalid_command("dataset_decode requires dataset_id"))?;
            let dataset_id = u32::try_from(dataset_id)
                .map_err(|_| trdp_invalid_command("dataset_decode dataset_id exceeds u32"))?;
            let payload_hex = command
                .get("payload_hex")
                .and_then(Value::as_str)
                .ok_or_else(|| trdp_invalid_command("dataset_decode requires payload_hex"))?;
            return xml::trdp_decode_dataset(path.to_string(), dataset_id, payload_hex.to_string())
                .map_err(|detail| AppError::new("trdp_dataset_decode_failed", detail));
        }
        Some("dataset_encode") => {
            let path = command
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| trdp_invalid_command("dataset_encode requires path"))?;
            let dataset_id = command
                .get("dataset_id")
                .and_then(Value::as_u64)
                .ok_or_else(|| trdp_invalid_command("dataset_encode requires dataset_id"))?;
            let dataset_id = u32::try_from(dataset_id)
                .map_err(|_| trdp_invalid_command("dataset_encode dataset_id exceeds u32"))?;
            let values = command
                .get("values")
                .cloned()
                .ok_or_else(|| trdp_invalid_command("dataset_encode requires values"))?;
            return xml::trdp_encode_dataset(path.to_string(), dataset_id, values)
                .map_err(|detail| AppError::new("trdp_dataset_encode_failed", detail));
        }
        _ => {}
    }

    let (trdp, operation_identity) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let identity = store
            .runtime_identity(&session_id)
            .ok_or_else(|| trdp_session_unavailable("TRDP runtime is unavailable"))?;
        let runtime = state
            .plugin::<TrdpPlugin>(PLUGIN_ID)
            .runtime(&session_id)
            .ok_or_else(|| trdp_session_unavailable("session is not a TRDP session"))?;
        (runtime, identity)
    };
    let operation = command
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    if operation == "runtime_state" {
        let states = trdp
            .object_states
            .lock()
            .map_err(|error| {
                AppError::internal(format!("TRDP object states lock poisoned: {error}"))
            })?
            .clone();
        let capture_id = trdp
            .capture_id
            .lock()
            .map_err(|error| AppError::internal(format!("TRDP capture id lock poisoned: {error}")))?
            .clone();
        let capture_running = trdp.capture_running.load(Ordering::Acquire);
        return Ok(json!({
            "objects": states,
            "capture": {
                "id": capture_id,
                "running": capture_running,
            }
        }));
    }

    if operation == "capture_release" {
        let _control = trdp.capture_control.lock().map_err(|error| {
            AppError::internal(format!("TRDP capture control lock poisoned: {error}"))
        })?;
        if trdp.capture_running.load(Ordering::Acquire) {
            return Err(AppError::new(
                "trdp_capture_running",
                "TRDP live capture is still running; stop it first",
            ));
        }
        let had_capture = trdp
            .capture_id
            .lock()
            .map_err(|error| AppError::internal(format!("TRDP capture id lock poisoned: {error}")))?
            .is_some();
        trdp.release_owned_capture();
        return Ok(json!({ "released": had_capture }));
    }

    {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        if !store.runtime_is_connected(&operation_identity) {
            return Err(trdp_session_unavailable(
                "TRDP runtime operation requires a connected session",
            ));
        }
    }

    if trdp
        .child
        .lock()
        .map_err(|error| AppError::internal(format!("TRDP child process lock poisoned: {error}")))?
        .is_none()
    {
        trdp.start(app.clone(), &operation_identity)?;
    }
    if operation == "capture_start" {
        let _control = trdp.capture_control.lock().map_err(|error| {
            AppError::internal(format!("TRDP capture control lock poisoned: {error}"))
        })?;
        if trdp.capture_running.load(Ordering::Acquire) {
            return Err(AppError::new(
                "trdp_capture_already_running",
                "TRDP live capture is already running",
            ));
        }
        let previous_capture = trdp
            .capture_id
            .lock()
            .map_err(|error| AppError::internal(format!("TRDP capture id lock poisoned: {error}")))?
            .clone();
        let expected_cycles = command
            .get("expected_cycles")
            .cloned()
            .map(serde_json::from_value::<HashMap<u32, u64>>)
            .transpose()
            .map_err(|error| {
                trdp_invalid_command(format!("capture_start expected_cycles is invalid: {error}"))
            })?
            .unwrap_or_default();
        let new_capture = capture::create_live_capture(expected_cycles);
        *trdp.capture_id.lock().map_err(|error| {
            AppError::internal(format!("TRDP capture id lock poisoned: {error}"))
        })? = Some(new_capture.clone());
        trdp.capture_running.store(true, Ordering::Release);
        trdp.capture_gate.store(true, Ordering::Release);
        let stop_runtime = trdp.clone();
        let probe = trdp.clone();
        let lease = {
            let registered = state
                .session_store
                .lock()
                .map_err(|error| {
                    AppError::internal(format!("session store lock poisoned: {error}"))
                })
                .and_then(|mut store| {
                    store
                        .begin_activity(
                            &session_id,
                            "trdp_capture",
                            Some("TRDP live capture".to_string()),
                            Some(Arc::new(move || {
                                if let Ok(_control) = stop_runtime.capture_control.lock() {
                                    if stop_runtime
                                        .request(
                                            json!({ "command": "capture_stop" }),
                                            TrdpRuntime::REQUEST_TIMEOUT,
                                        )
                                        .is_ok()
                                    {
                                        stop_runtime
                                            .capture_running
                                            .store(false, Ordering::Release);
                                        stop_runtime.capture_gate.store(false, Ordering::Release);
                                    }
                                }
                            })),
                            Some(Arc::new(move || {
                                !probe.capture_gate.load(Ordering::Acquire)
                            })),
                        )
                        .map_err(|detail| AppError::new("session_busy", detail))
                });
            match registered {
                Ok(lease) => lease,
                Err(error) => {
                    trdp.capture_running.store(false, Ordering::Release);
                    trdp.capture_gate.store(false, Ordering::Release);
                    capture::release_capture(&new_capture);
                    match trdp.capture_id.lock() {
                        Ok(mut capture_id) => *capture_id = previous_capture,
                        Err(lock_error) => {
                            log::error!(
                                "TRDP capture id lock poisoned while rolling back capture_start: {lock_error}"
                            );
                        }
                    }
                    return Err(error);
                }
            }
        };

        match trdp.request(command, TrdpRuntime::REQUEST_TIMEOUT) {
            Ok(_) => {
                if let Some(previous_capture) = previous_capture {
                    capture::release_capture(&previous_capture);
                }
                return Ok(json!({ "capture_id": new_capture }));
            }
            Err(error) => {
                if let Ok(mut store) = state.session_store.lock() {
                    store.end_activity(lease);
                }
                trdp.capture_running.store(false, Ordering::Release);
                trdp.capture_gate.store(false, Ordering::Release);
                capture::release_capture(&new_capture);
                *trdp.capture_id.lock().map_err(|lock_error| {
                    AppError::internal(format!("TRDP capture id lock poisoned: {lock_error}"))
                })? = previous_capture;
                return Err(AppError::new(
                    "trdp_request_failed",
                    format!("capture_start: {error}"),
                ));
            }
        }
    }

    if operation == "capture_stop" {
        let _control = trdp.capture_control.lock().map_err(|error| {
            AppError::internal(format!("TRDP capture control lock poisoned: {error}"))
        })?;
        let result = trdp.request(command, TrdpRuntime::REQUEST_TIMEOUT);
        if result.is_ok() {
            trdp.capture_running.store(false, Ordering::Release);
            trdp.capture_gate.store(false, Ordering::Release);
        }
        return result.map_err(|detail| {
            AppError::new("trdp_request_failed", format!("capture_stop: {detail}"))
        });
    }

    if matches!(operation.as_str(), "md_confirm" | "md_abort") {
        let md_session_id = command
            .get("md_session_id")
            .and_then(Value::as_str)
            .ok_or_else(|| trdp_invalid_command(format!("{operation} requires md_session_id")))?
            .to_string();
        if operation == "md_confirm" {
            let owned = trdp
                .confirmable_md_sessions
                .lock()
                .map_err(|error| {
                    AppError::internal(format!(
                        "TRDP confirmable MD sessions lock poisoned: {error}"
                    ))
                })?
                .contains(&md_session_id);
            if !owned {
                return Err(AppError::new(
                    "trdp_md_session_unavailable",
                    "the current TRDP Node runtime does not own a confirmable MD ReplyQuery transaction",
                ));
            }
        }
        let result = trdp.request(command, TrdpRuntime::REQUEST_TIMEOUT);
        if result.is_ok() {
            if let Ok(mut sessions) = trdp.confirmable_md_sessions.lock() {
                sessions.remove(&md_session_id);
            }
        }
        return result.map_err(|detail| {
            AppError::new("trdp_request_failed", format!("{operation}: {detail}"))
        });
    }

    let tracked_object = command
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            command
                .get("object")
                .and_then(Value::as_object)
                .and_then(|object| object.get("id"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    let tracked_kind = command
        .get("kind")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            command
                .get("object")
                .and_then(Value::as_object)
                .and_then(|object| object.get("kind"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    let persistent_object = matches!(
        tracked_kind.as_deref(),
        Some("pd_publisher") | Some("pd_subscriber") | Some("md_listener")
    );

    if let Some(id) = tracked_object.as_deref() {
        let pending_state = match operation.as_str() {
            "object_start" => Some(if persistent_object {
                "starting"
            } else {
                "sending"
            }),
            "object_stop" => Some("stopping"),
            _ => None,
        };
        if let Some(next) = pending_state {
            trdp.object_states
                .lock()
                .map_err(|error| {
                    AppError::internal(format!("TRDP object states lock poisoned: {error}"))
                })?
                .insert(id.to_string(), next.to_string());
            let _ = app.emit(
                "trdp-event",
                json!({
                    "event": "object_state",
                    "session_id": session_id,
                    "runtime_id": operation_identity.runtime_id,
                    "id": id,
                    "state": next,
                }),
            );
        }
    }

    let result = trdp.request(command, TrdpRuntime::REQUEST_TIMEOUT);
    if let Some(id) = tracked_object {
        let next_state = {
            let mut states = trdp.object_states.lock().map_err(|error| {
                AppError::internal(format!("TRDP object states lock poisoned: {error}"))
            })?;
            match (operation.as_str(), result.is_ok(), persistent_object) {
                ("object_start", true, true) => {
                    states.insert(id.clone(), "running".to_string());
                    Some("running")
                }
                ("object_start", true, false) | ("object_stop", true, _) => {
                    states.remove(&id);
                    Some("stopped")
                }
                ("object_start" | "object_stop", false, _) => {
                    states.insert(id.clone(), "error".to_string());
                    Some("error")
                }
                _ => None,
            }
        };
        if let Some(next_state) = next_state {
            let _ = app.emit(
                "trdp-event",
                json!({
                    "event": "object_state",
                    "session_id": session_id,
                    "runtime_id": operation_identity.runtime_id,
                    "id": id,
                    "state": next_state,
                }),
            );
        }
    }
    result.map_err(|detail| AppError::new("trdp_request_failed", format!("{operation}: {detail}")))
}

#[tauri::command]
pub fn trdp_capture_interfaces(app: AppHandle) -> Result<Vec<TrdpCaptureInterface>, AppError> {
    let resource_dir = app.path().resource_dir().ok();
    let bridge = TrdpRuntime::bridge_candidates(resource_dir)
        .into_iter()
        .find(TrdpRuntime::bridge_candidate_is_usable)
        .ok_or_else(|| {
            AppError::new(
                "trdp_bridge_unavailable",
                "TRDP native bridge component is not available; build it with `npm run trdp:build`",
            )
        })?;

    let mut child = crate::kernel::process::hidden_command(&bridge)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| {
            AppError::new(
                "trdp_start_failed",
                format!("failed to launch TRDP bridge {}: {error}", bridge.display()),
            )
        })?;

    {
        let mut input = child.stdin.take().ok_or_else(|| {
            AppError::new("trdp_start_failed", "TRDP bridge stdin is unavailable")
        })?;
        input
            .write_all(b"{\"command\":\"capture_list\"}\n{\"command\":\"shutdown\"}\n")
            .map_err(|error| {
                AppError::new(
                    "trdp_capture_interfaces_failed",
                    format!("write capture_list request failed: {error}"),
                )
            })?;
        input.flush().map_err(|error| {
            AppError::new(
                "trdp_capture_interfaces_failed",
                format!("flush capture_list request failed: {error}"),
            )
        })?;
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::new("trdp_start_failed", "TRDP bridge stdout is unavailable"))?;
    let reader = BufReader::new(stdout);
    let mut interfaces: Option<Vec<TrdpCaptureInterface>> = None;
    let mut bridge_error: Option<String> = None;

    for line in reader.lines().map_while(Result::ok) {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        match value.get("event").and_then(Value::as_str) {
            Some("capture_interfaces") => {
                interfaces = Some(
                    serde_json::from_value(
                        value
                            .get("interfaces")
                            .cloned()
                            .unwrap_or_else(|| json!([])),
                    )
                    .map_err(|error| {
                        AppError::new(
                            "trdp_capture_interfaces_failed",
                            format!("invalid capture_interfaces payload: {error}"),
                        )
                    })?,
                );
            }
            Some("error") => {
                bridge_error = value
                    .get("error")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
            }
            _ => {}
        }
    }
    let _ = child.wait();

    if let Some(error) = bridge_error {
        return Err(AppError::new("trdp_capture_interfaces_failed", error));
    }
    interfaces.ok_or_else(|| {
        AppError::new(
            "trdp_capture_interfaces_failed",
            "TRDP bridge did not return a capture interface list",
        )
    })
}

#[tauri::command]
pub async fn trdp_open_capture(
    app: tauri::AppHandle,
    pd_ports: Option<Vec<u16>>,
    md_ports: Option<Vec<u16>>,
    expected_cycles: Option<HashMap<u32, u64>>,
) -> Result<Option<capture::TrdpCaptureResult>, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt as _;
        let Some(selected) = app
            .dialog()
            .file()
            .add_filter("Packet Capture", &["pcap", "pcapng"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        capture::trdp_open_capture(capture_path(selected)?, pd_ports, md_ports, expected_cycles)
            .map(Some)
            .map_err(|detail| AppError::new("trdp_capture_open_failed", detail))
    })
    .await
    .map_err(|error| AppError::internal(error.to_string()))?
}

fn capture_path(selected: tauri_plugin_dialog::FilePath) -> Result<String, AppError> {
    selected
        .into_path()
        .ok()
        .and_then(|path| path.into_os_string().into_string().ok())
        .ok_or_else(|| AppError::internal("invalid local capture path"))
}

#[tauri::command]
pub fn trdp_capture_packets(
    capture_id: String,
    offset: usize,
    limit: usize,
) -> Result<Vec<capture::TrdpPacket>, AppError> {
    capture::capture_packets(&capture_id, offset, limit)
        .map_err(|detail| AppError::new("trdp_capture_query_failed", detail))
}

#[tauri::command]
pub fn trdp_capture_summary(capture_id: String) -> Result<capture::TrdpCaptureSummary, AppError> {
    capture::capture_summary(&capture_id)
        .map_err(|detail| AppError::new("trdp_capture_query_failed", detail))
}

#[tauri::command]
pub async fn trdp_save_capture(app: tauri::AppHandle, capture_id: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt as _;
        let Some(selected) = app
            .dialog()
            .file()
            .add_filter("PCAPNG", &["pcapng"])
            .blocking_save_file()
        else {
            return Ok(());
        };
        capture::trdp_save_capture(capture_path(selected)?, capture_id)
            .map_err(|detail| AppError::new("trdp_capture_save_failed", detail))
    })
    .await
    .map_err(|error| AppError::internal(error.to_string()))?
}

#[tauri::command]
pub fn trdp_release_capture(capture_id: String) {
    capture::release_capture(&capture_id);
}

#[tauri::command]
pub fn trdp_import_xml(path: String) -> Result<xml::TrdpXmlImport, AppError> {
    xml::trdp_import_xml(path).map_err(|detail| AppError::new("trdp_invalid_xml", detail))
}

#[tauri::command]
pub fn trdp_decode_dataset(
    path: String,
    dataset_id: u32,
    payload_hex: String,
) -> Result<Value, AppError> {
    xml::trdp_decode_dataset(path, dataset_id, payload_hex)
        .map_err(|detail| AppError::new("trdp_dataset_decode_failed", detail))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn workspace_v2_rejects_unknown_fields() {
        let value = json!({
            "format": "tauterm-trdp-workspace/v2",
            "objects": [{
                "kind": "pd_publisher",
                "com_id": 1001,
                "destination": "239.1.1.1",
                "legacy_flag": true
            }]
        });
        let error = validate_workspace_value(&value).expect_err("unknown field must fail");
        assert_eq!(error.code, "trdp_workspace_invalid");
        assert!(error.detail.contains("legacy_flag"));
    }

    #[test]
    fn workspace_store_requires_current_runtime_and_expected_revision() {
        let mut command = json!({
            "command": "workspace_store",
            "workspace": { "format": "tauterm-trdp-workspace/v2", "objects": [] },
            "runtimeId": "7",
            "expectedRevision": 4
        });
        let request = parse_workspace_store_command(&command).expect("valid store request");
        assert_eq!(request.runtime_id.0, 7);
        assert_eq!(request.expected_revision, 4);
        assert_eq!(request.workspace["format"], "tauterm-trdp-workspace/v2");

        // A missing or non-numeric expected revision is an invalid command and never falls back
        // to the handle revision.
        command.as_object_mut().unwrap().remove("expectedRevision");
        assert_eq!(
            parse_workspace_store_command(&command).unwrap_err().code,
            "trdp_invalid_command"
        );
        command
            .as_object_mut()
            .unwrap()
            .insert("expectedRevision".into(), json!("4"));
        assert_eq!(
            parse_workspace_store_command(&command).unwrap_err().code,
            "trdp_invalid_command"
        );

        // The runtime generation is mandatory and must parse as a positive RuntimeId.
        command
            .as_object_mut()
            .unwrap()
            .insert("expectedRevision".into(), json!(4));
        command.as_object_mut().unwrap().remove("runtimeId");
        assert_eq!(
            parse_workspace_store_command(&command).unwrap_err().code,
            "session_runtime_changed"
        );
        command
            .as_object_mut()
            .unwrap()
            .insert("runtimeId".into(), json!("not-a-runtime"));
        assert_eq!(
            parse_workspace_store_command(&command).unwrap_err().code,
            "session_runtime_changed"
        );
    }

    #[test]
    fn workspace_v2_rejects_duplicate_ids_and_missing_redundancy_groups() {
        let duplicate_ids = json!({
            "format": "tauterm-trdp-workspace/v2",
            "objects": [
                {"id":"same","kind":"pd_subscriber","com_id":1},
                {"id":"same","kind":"pd_subscriber","com_id":2}
            ]
        });
        let error = validate_workspace_value(&duplicate_ids).expect_err("duplicate ids must fail");
        assert_eq!(error.code, "trdp_workspace_invalid");
        assert!(error.detail.contains("重复"));

        let missing_group = json!({
            "format": "tauterm-trdp-workspace/v2",
            "objects": [
                {"id":"publisher-1","kind":"pd_publisher","com_id":1,"red_id":7}
            ]
        });
        let error = validate_workspace_value(&missing_group)
            .expect_err("missing redundancy group must fail");
        assert_eq!(error.code, "trdp_workspace_invalid");
        assert!(error.detail.contains("redundancy group 7"));
    }

    #[test]
    fn workspace_import_is_v2_only_and_resolves_relative_xml() {
        let directory = tempfile::tempdir().expect("tempdir");
        let xml_path = directory.path().join("node.xml");
        fs::write(&xml_path, "<device />").expect("xml");

        let workspace_path = directory.path().join("workspace.json");
        let mut file = fs::File::create(&workspace_path).expect("workspace file");
        write!(
            file,
            "{}",
            json!({
                "format": "tauterm-trdp-workspace/v2",
                "xml": "node.xml",
                "objects": [{
                    "id": "subscriber-1",
                    "kind": "pd_subscriber",
                    "com_id": 1001,
                    "destination": "239.1.1.1",
                    "timeout_mode": "auto"
                }],
                "redundancy_groups": {
                    "7": "leader"
                }
            })
        )
        .expect("workspace");

        let imported = import_workspace(&workspace_path.to_string_lossy()).expect("import v2");
        let expected_xml = xml_path.to_string_lossy().into_owned();
        assert_eq!(
            imported.get("xml_path").and_then(Value::as_str),
            Some(expected_xml.as_str())
        );

        fs::write(
            &workspace_path,
            r#"{"format":"tauterm-trdp-workspace/v1","objects":[]}"#,
        )
        .expect("legacy workspace");
        let error = import_workspace(&workspace_path.to_string_lossy())
            .expect_err("legacy workspace must be rejected");
        assert_eq!(error.code, "trdp_workspace_invalid");

        let missing = directory.path().join("missing.json");
        let error = import_workspace(&missing.to_string_lossy())
            .expect_err("missing workspace must be rejected");
        assert_eq!(error.code, "trdp_workspace_io_failed");
    }

    #[test]
    fn forwarded_bridge_error_strings_become_app_error_envelopes_without_dropping_fields() {
        let mut payload = json!({
            "event": "error",
            "session_id": "session-1",
            "command": "open",
            "request_id": 9,
            "error": "native bridge failed to open the interface",
        });
        normalize_trdp_event_error(&mut payload);
        assert_eq!(
            payload,
            json!({
                "event": "error",
                "session_id": "session-1",
                "command": "open",
                "request_id": 9,
                "error": {
                    "code": "trdp_event_failed",
                    "detail": "native bridge failed to open the interface",
                },
            })
        );
    }

    #[test]
    fn forwarded_bridge_unknown_error_values_become_envelopes_with_json_detail() {
        let mut numeric = json!({ "event": "error", "error": 42 });
        normalize_trdp_event_error(&mut numeric);
        assert_eq!(numeric["error"]["code"], TRDP_EVENT_FAILED);
        assert_eq!(numeric["error"]["detail"], "42");

        let mut object_without_code = json!({ "event": "error", "error": { "message": "bad" } });
        normalize_trdp_event_error(&mut object_without_code);
        assert_eq!(object_without_code["error"]["code"], TRDP_EVENT_FAILED);
        assert_eq!(
            object_without_code["error"]["detail"],
            "{\"message\":\"bad\"}"
        );
    }

    #[test]
    fn forwarded_bridge_keeps_existing_envelopes_nulls_and_absent_errors() {
        let envelope = json!({
            "code": "trdp_request_failed",
            "params": { "operation": "open" },
            "detail": "already normalized",
        });
        let mut already = json!({ "event": "error", "error": envelope });
        normalize_trdp_event_error(&mut already);
        assert_eq!(already["error"], envelope);

        let mut null_error = json!({ "event": "object_state", "error": null, "state": "error" });
        normalize_trdp_event_error(&mut null_error);
        assert_eq!(
            null_error,
            json!({ "event": "object_state", "error": null, "state": "error" })
        );

        let mut absent = json!({ "event": "packet", "com_id": 7 });
        normalize_trdp_event_error(&mut absent);
        assert!(absent.get("error").is_none());
    }
}
