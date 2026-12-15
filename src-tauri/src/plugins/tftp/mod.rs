//! TFTP protocol plugin.
//!
//! The session owns one UDP listener and exposes client/server transfers through a
//! side channel. Writable and overwrite access default off; validation and
//! diagnostics remain fail-closed around filesystem and bind errors.

pub const PLUGIN_ID: &str = "tftp";

pub(crate) mod commands;

pub mod client;
pub mod counting_socket;
pub mod server;
pub mod transfer;

use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::app_error::AppError;
use crate::kernel::plugin_adapter::{
    ProtocolAdapter, ProtocolConnection, SessionAttach, SessionService,
};
use crate::kernel::plugin_runtime::SessionRuntimeRegistry;
use crate::session::SessionError;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TftpConfig {
    #[serde(default = "default_listen_ip")]
    pub listen_ip: String,
    #[serde(default = "default_listen_port")]
    pub listen_port: u16,
    pub file_root: String,
    #[serde(default)]
    pub write_enabled: bool,
    #[serde(default)]
    pub overwrite: bool,
    #[serde(default)]
    pub single_port: bool,
}

fn default_listen_ip() -> String {
    "0.0.0.0".into()
}
fn default_listen_port() -> u16 {
    69
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TftpDynamicParams {
    #[serde(default = "default_blksize")]
    pub blksize: u16,
    #[serde(default = "default_timeout_secs")]
    pub timeout_secs: u8,
    #[serde(default = "default_windowsize")]
    pub windowsize: u16,
    #[serde(default = "default_max_retries")]
    pub max_retries: usize,
    #[serde(default = "default_rollover")]
    pub rollover: TftpRollover,
    #[serde(default)]
    pub window_wait: u64,
    #[serde(default = "default_true")]
    pub clean_on_error: bool,
    #[serde(default = "default_repeat_count")]
    pub repeat_count: u8,
}

fn default_blksize() -> u16 {
    512
}
fn default_timeout_secs() -> u8 {
    5
}
fn default_windowsize() -> u16 {
    1
}
fn default_max_retries() -> usize {
    6
}
fn default_rollover() -> TftpRollover {
    TftpRollover::Enforce0
}
fn default_repeat_count() -> u8 {
    1
}

impl Default for TftpDynamicParams {
    fn default() -> Self {
        Self {
            blksize: default_blksize(),
            timeout_secs: default_timeout_secs(),
            windowsize: default_windowsize(),
            max_retries: default_max_retries(),
            rollover: default_rollover(),
            window_wait: 0,
            clean_on_error: true,
            repeat_count: default_repeat_count(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TftpRollover {
    None,
    Enforce0,
    Enforce1,
    DontCare,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TransferDirection {
    Send,
    Receive,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TransferRole {
    Client,
    Server,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TransferStatus {
    Pending,
    Transferring,
    Completed,
    Failed,
    Cancelled,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActiveTransfer {
    pub id: u64,
    pub direction: TransferDirection,
    pub role: TransferRole,
    pub remote_addr: String,
    pub filename: String,
    pub local_path: Option<String>,
    pub bytes_transferred: u64,
    pub total_bytes: u64,
    pub blocks_transferred: u64,
    pub status: TransferStatus,
    pub error: Option<String>,
    pub started_at_ms: u64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingRequest {
    pub id: String,
    pub remote_addr: String,
    pub filename: String,
    pub is_write: bool,
    pub file_size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TftpStatus {
    pub server_running: bool,
    pub listen_addr: Option<String>,
    pub listen_port: Option<u16>,
    pub file_root: String,
    pub dynamic_params: TftpDynamicParams,
}

pub struct TftpRuntime {
    pub socket: Arc<std::net::UdpSocket>,
    pub config: TftpConfig,
    pub dynamic_params: Arc<Mutex<TftpDynamicParams>>,
    pub server_running: Arc<AtomicBool>,
    pub abort_flag: Arc<AtomicBool>,
    pub next_transfer_id: Arc<AtomicU64>,
    pub active_server_transfers: Arc<AtomicU64>,
}

struct RuntimeAttach {
    runtime: Arc<TftpRuntime>,
    runtimes: SessionRuntimeRegistry<TftpRuntime>,
}
impl SessionAttach for RuntimeAttach {
    fn on_attached(&self, session_id: &str) {
        self.runtimes.attach(session_id, &self.runtime);
    }
    fn on_detached(&self, session_id: &str) {
        self.runtimes.detach(session_id, &self.runtime);
    }
}

impl TftpRuntime {
    pub fn new(socket: Arc<std::net::UdpSocket>, config: TftpConfig) -> Self {
        Self {
            socket,
            config,
            dynamic_params: Arc::new(Mutex::new(TftpDynamicParams::default())),
            server_running: Arc::new(AtomicBool::new(false)),
            abort_flag: Arc::new(AtomicBool::new(false)),
            next_transfer_id: Arc::new(AtomicU64::new(1)),
            active_server_transfers: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn get_params(&self) -> TftpDynamicParams {
        self.dynamic_params.lock().unwrap().clone()
    }
}

impl SessionService for TftpRuntime {
    fn shutdown(&self) {
        self.abort_flag
            .store(true, std::sync::atomic::Ordering::SeqCst);
        log::info!("[TFTP] server shutdown requested");
    }
}

pub struct TftpAdapter {
    runtimes: SessionRuntimeRegistry<TftpRuntime>,
}

impl TftpAdapter {
    pub fn new() -> Self {
        Self {
            runtimes: SessionRuntimeRegistry::new(),
        }
    }

    pub fn runtime(&self, session_id: &str) -> Option<Arc<TftpRuntime>> {
        self.runtimes.get(session_id)
    }
}

/// Returns a diagnostic warning for configurations that intentionally expose a
/// writable server to non-loopback interfaces. Writable access defaults off;
/// this warning informs operators without acting as an authorization gate.
pub fn exposure_warning(config: &TftpConfig) -> Option<&'static str> {
    let ip: IpAddr = config.listen_ip.parse().ok()?;
    if !ip.is_loopback() && config.write_enabled && config.overwrite {
        Some(
            "TFTP is listening on a non-loopback interface with remote writes and overwrite enabled. Use only on trusted networks.",
        )
    } else {
        None
    }
}

fn bind_error(listen_addr: SocketAddr, error: std::io::Error) -> SessionError {
    #[cfg(target_os = "linux")]
    if error.kind() == std::io::ErrorKind::PermissionDenied && listen_addr.port() < 1024 {
        return SessionError::Io(std::io::Error::new(
            error.kind(),
            format!(
                "cannot bind privileged TFTP port {} as a normal Linux user: {}. Choose a port >= 1024 or grant only the required bind capability; do not run the whole application as root",
                listen_addr.port(), error
            ),
        ));
    }

    SessionError::Io(std::io::Error::new(
        error.kind(),
        format!("cannot bind TFTP address {}: {}", listen_addr, error),
    ))
}

#[async_trait::async_trait]
impl ProtocolAdapter for TftpAdapter {
    fn plugin_id(&self) -> Option<&'static str> {
        Some(PLUGIN_ID)
    }

    async fn connect(
        &self,
        _endpoint: &str,
        params: &serde_json::Value,
    ) -> Result<ProtocolConnection, SessionError> {
        let mut config: TftpConfig = serde_json::from_value(params.clone()).map_err(|e| {
            // 打印未解析的原始 params：serde 报错（如 "invalid type: map,
            // expected a boolean"）只说明某字段类型不符，不指明是哪个字段/
            // 哪个调用方写成了错误形状（如重连时 tab.params 被动态参数污染）。
            // 输出完整 JSON 到运行日志，便于定位具体污染点。
            log::error!("[TFTP] 连接参数解析失败: {}；原始 params={}", e, params);
            SessionError::ConnectionFailed {
                reason: format!("TFTP configuration parse failed: {}", e),
            }
        })?;

        let root = PathBuf::from(&config.file_root);
        if !root.is_absolute() {
            return Err(SessionError::ConnectionFailed {
                reason: "TFTP file root must be an absolute path".into(),
            });
        }
        let canonical_root = root
            .canonicalize()
            .map_err(|e| SessionError::ConnectionFailed {
                reason: format!("TFTP file root is unavailable or cannot be resolved: {}", e),
            })?;
        if !canonical_root.is_dir() {
            return Err(SessionError::ConnectionFailed {
                reason: "TFTP file root must be an existing directory".into(),
            });
        }
        config.file_root = canonical_root.to_string_lossy().to_string();

        let listen_ip: IpAddr =
            config
                .listen_ip
                .parse()
                .map_err(|e| SessionError::ConnectionFailed {
                    reason: format!("invalid TFTP listen IP '{}': {}", config.listen_ip, e),
                })?;
        let listen_addr = SocketAddr::new(listen_ip, config.listen_port);

        if let Some(warning) = exposure_warning(&config) {
            log::warn!("[TFTP] exposure warning: {}", warning);
        }

        let socket = std::net::UdpSocket::bind(listen_addr)
            .map_err(|error| bind_error(listen_addr, error))?;

        log::info!("TFTP socket bound to {}", listen_addr);
        let runtime = Arc::new(TftpRuntime::new(Arc::new(socket), config));

        Ok(ProtocolConnection {
            data_plane: None,
            service: Some(runtime.clone()),
            file_transfer: None,
            channel_factory: None,
            on_attached: Some(Arc::new(RuntimeAttach {
                runtime,
                runtimes: self.runtimes.clone(),
            })),
            teardown_delay: Duration::from_millis(100),
        })
    }

    fn teardown_delay(&self) -> Duration {
        Duration::from_millis(100)
    }
}

pub fn apply_oack_window_options(
    options: &[tftpd::TransferOption],
    params: &mut TftpDynamicParams,
) {
    if let Some(ws) = options
        .iter()
        .find(|o| o.option == tftpd::OptionType::WindowSize)
        .map(|o| o.value as u16)
    {
        params.windowsize = ws;
    }
    if let Some(ww) = options
        .iter()
        .find(|o| o.option == tftpd::OptionType::WindowWait)
        .map(|o| o.value)
    {
        params.window_wait = ww;
    }
}

pub fn build_oack_options(
    params: &TftpDynamicParams,
    transfer_size: Option<u64>,
) -> Vec<tftpd::TransferOption> {
    let mut opts = vec![
        tftpd::TransferOption {
            option: tftpd::OptionType::BlockSize,
            value: params.blksize as u64,
        },
        tftpd::TransferOption {
            option: tftpd::OptionType::Timeout,
            value: params.timeout_secs as u64,
        },
        tftpd::TransferOption {
            option: tftpd::OptionType::WindowSize,
            value: params.windowsize as u64,
        },
    ];
    if let Some(ts) = transfer_size {
        opts.push(tftpd::TransferOption {
            option: tftpd::OptionType::TransferSize,
            value: ts,
        });
    }
    if params.window_wait > 0 {
        opts.push(tftpd::TransferOption {
            option: tftpd::OptionType::WindowWait,
            value: params.window_wait,
        });
    }
    opts
}

pub fn try_start_server(
    app: &tauri::AppHandle,
    tftp_sc: &Arc<TftpRuntime>,
    session_id: &str,
) -> Result<(), String> {
    if tftp_sc
        .server_running
        .load(std::sync::atomic::Ordering::Relaxed)
    {
        return Err("TFTP server is already running".into());
    }

    tftp_sc
        .abort_flag
        .store(false, std::sync::atomic::Ordering::Relaxed);
    server::spawn_tftp_server(server::TftpServerContext {
        app: app.clone(),
        socket: tftp_sc.socket.clone(),
        config: tftp_sc.config.clone(),
        params: tftp_sc.dynamic_params.clone(),
        abort: tftp_sc.abort_flag.clone(),
        server_running: tftp_sc.server_running.clone(),
        next_transfer_id: tftp_sc.next_transfer_id.clone(),
        active_server_transfers: tftp_sc.active_server_transfers.clone(),
        session_id: session_id.to_string(),
    });

    log::info!("[TFTP] server started (session={})", session_id);
    Ok(())
}

// ── Event error envelopes ─────────────────────────────────
//
// `tftp-transfer-done` and `tftp-server-status` carry the same AppError envelope as command
// rejections. Success events keep omitting `error`.

/// Failure of one TFTP transfer (client GET/PUT or server RRQ/WRQ).
///
/// Reuses `tftp_transfer_failed` (already parameterized by `file`) for failures. A user-initiated
/// server stop surfaces the shared `cancelled` code so it is not reported as a failed transfer.
pub(crate) fn transfer_done_event_error(
    detail: impl Into<String>,
    file: &str,
    cancelled: bool,
) -> AppError {
    if cancelled {
        AppError::new("cancelled", detail)
    } else {
        AppError::new("tftp_transfer_failed", detail).param("file", file)
    }
}

/// The TFTP server stopped because of a runtime error (currently read-timeout setup).
pub(crate) fn server_failed_event_error(detail: impl Into<String>) -> AppError {
    AppError::new("tftp_server_failed", detail)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writable_server_defaults_are_disabled() {
        let config: TftpConfig = serde_json::from_value(serde_json::json!({
            "file_root": "/tmp"
        }))
        .unwrap();
        assert!(!config.write_enabled);
        assert!(!config.overwrite);
        assert!(!config.single_port);
    }

    #[test]
    fn exposure_warning_only_for_writable_non_loopback() {
        let mut config = TftpConfig {
            listen_ip: "0.0.0.0".into(),
            listen_port: 69,
            file_root: "/tmp".into(),
            write_enabled: true,
            overwrite: true,
            single_port: false,
        };
        assert!(exposure_warning(&config).is_some());
        config.listen_ip = "127.0.0.1".into();
        assert!(exposure_warning(&config).is_none());
    }

    #[test]
    fn ipv6_listen_address_is_constructed_without_string_concatenation() {
        let ip: IpAddr = "::1".parse().unwrap();
        let addr = SocketAddr::new(ip, 69);
        assert_eq!(addr.to_string(), "[::1]:69");
    }

    #[test]
    fn transfer_done_errors_are_app_error_envelopes() {
        let failed = transfer_done_event_error("timed out waiting for ACK", "firmware.bin", false);
        assert_eq!(failed.code, "tftp_transfer_failed");
        assert_eq!(
            serde_json::to_value(&failed).unwrap(),
            serde_json::json!({
                "code": "tftp_transfer_failed",
                "params": { "file": "firmware.bin" },
                "detail": "timed out waiting for ACK",
            })
        );
        let cancelled = transfer_done_event_error("transfer aborted", "firmware.bin", true);
        assert_eq!(cancelled.code, "cancelled");
        assert!(cancelled.params.is_empty());
    }

    #[test]
    fn server_failure_event_error_is_an_app_error_envelope() {
        let error = server_failed_event_error("set_read_timeout failed: invalid argument");
        assert_eq!(error.code, "tftp_server_failed");
        assert_eq!(
            serde_json::to_value(&error).unwrap(),
            serde_json::json!({
                "code": "tftp_server_failed",
                "detail": "set_read_timeout failed: invalid argument",
            })
        );
    }
}
