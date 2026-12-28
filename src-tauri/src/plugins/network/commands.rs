//! Network Debug application-layer connector and IPC commands.

use chrono::Local;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::app_error::{AppError, PERMISSION_DENIED};
use crate::kernel::charset::transcode_utf8_to_encoding;
use crate::kernel::log_engine::{try_send_session_log, DataDirection, DataLogEntry};
use crate::kernel::plugin_adapter::ProtocolAdapter;
use crate::kernel::session_store::{SessionCleanup, SessionCreateOptions, SessionStore};
use crate::plugin_application::{ConnectSessionRequest, SessionConnectFuture};
use crate::session::{DisconnectInfo, RuntimeIdentity, SessionError};
use crate::transport::TransportErrorKind;
use crate::AppState;

pub(crate) fn session_connector(
    app: AppHandle,
    request: ConnectSessionRequest,
) -> SessionConnectFuture {
    Box::pin(async move {
        let state: State<'_, AppState> = app.state();
        connect_session(app.clone(), state, request).await
    })
}

// ── 网络调试会话命令 ────────────────────────────────

/// 获取网络调试会话的对端列表（自定义视图初始化用）
#[derive(serde::Serialize)]
pub struct NetworkPeerSnapshot {
    runtime_id: crate::session::RuntimeId,
    peers: Vec<crate::plugins::network::NetworkPeerInfo>,
}

#[tauri::command]
pub fn list_network_peers(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Option<NetworkPeerSnapshot>, AppError> {
    let store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    let Some(identity) = store
        .runtime_identity(&session_id)
        .filter(|identity| store.runtime_is_connected(identity))
    else {
        return Ok(None);
    };
    let peers = state
        .plugin::<crate::plugins::network::NetworkAdapter>(crate::plugins::network::PLUGIN_ID)
        .list_peers(&session_id);
    Ok(Some(NetworkPeerSnapshot {
        runtime_id: identity.runtime_id,
        peers,
    }))
}

/// 关闭单个对端（网络调试）。
///
/// 与 `close_channel` 不同：关闭对端不级联断开父会话（监听器保持监听）。
#[tauri::command]
pub async fn close_network_peer(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), AppError> {
    // 两段式：锁内信号 + 移除，锁外 join（同 close_channel）。
    // Network 插件自己的 peer 历史在 I/O 自然断开后继续保留；只有显式
    // 关闭/清除命令完成资源回收后才删除元数据。
    let (parent_id, cleanup) = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let parent_id = store.find_parent_of_channel(&session_id).ok_or_else(|| {
            AppError::new(
                "network_peer_not_found",
                format!("network peer {session_id} was not found"),
            )
        })?;
        let (_is_last, cleanup) = store
            .close_sub_connection(&parent_id, &session_id)
            .map_err(|detail| AppError::new("network_peer_close_failed", detail))?;
        (parent_id, cleanup)
    };
    tauri::async_runtime::spawn_blocking(move || cleanup.join())
        .await
        .map_err(|error| {
            AppError::new(
                "network_peer_close_failed",
                format!("waiting for network peer cleanup failed: {error}"),
            )
        })?;
    if let Some(runtime) = state
        .plugin::<crate::plugins::network::NetworkAdapter>(crate::plugins::network::PLUGIN_ID)
        .runtime(&parent_id)
    {
        runtime.remove_peer(&session_id);
    }
    Ok(())
}

/// Attach the endpoint that the localized sentence interpolates. `local` selects the listener
/// endpoint (bind failures); remote resolve/connect failures use the configured remote endpoint.
fn with_network_endpoint(error: AppError, params: &Value, local: bool) -> AppError {
    let (host_key, default_host, port_key) = if local {
        ("local_host", "0.0.0.0", "local_port")
    } else {
        ("remote_host", "127.0.0.1", "remote_port")
    };
    let host = params
        .get(host_key)
        .and_then(Value::as_str)
        .unwrap_or(default_host);
    let port = params.get(port_key).and_then(Value::as_u64).unwrap_or(0);
    error.with_params([("host", host.to_string()), ("port", port.to_string())])
}

/// Classify a network connect failure by its structured cause (never by message text). Transport
/// operation/kind come from `TransportError`; the remaining fallback maps shared session errors.
fn network_connect_error(error: SessionError, params: &Value) -> AppError {
    if let SessionError::Transport(transport) = &error {
        let detail = error.to_string();
        let bind = matches!(transport.operation, "tcp_bind" | "udp_bind");
        if transport.kind == TransportErrorKind::PermissionDenied {
            return AppError::new(PERMISSION_DENIED, detail);
        }
        let code = if bind {
            "network_bind_failed"
        } else if transport.kind == TransportErrorKind::Resolve
            || matches!(transport.operation, "tcp_resolve" | "udp_resolve")
        {
            "network_resolve_failed"
        } else if transport.kind == TransportErrorKind::Timeout {
            "network_connect_timeout"
        } else {
            "network_connect_failed"
        };
        return with_network_endpoint(AppError::new(code, detail), params, bind);
    }
    if let SessionError::InvalidParameter(detail) = &error {
        return AppError::new("network_invalid_config", detail.clone());
    }
    if let SessionError::Io(io) = &error {
        if io.kind() == std::io::ErrorKind::PermissionDenied {
            return AppError::new(PERMISSION_DENIED, error.to_string());
        }
    }
    crate::plugin_application::session_error_to_app_error(error, "network_connect_failed")
}

fn rollback_startup_session(
    state: &State<'_, AppState>,
    identity: &crate::session::RuntimeIdentity,
    cause: &str,
) {
    let session_id = identity.session_id.as_str();
    match state.session_store.lock() {
        Ok(mut store) => {
            if let Err(cleanup_error) = store
                .close_if_current(identity)
                .map(|cleanup| cleanup.schedule())
            {
                log::warn!(
                    "网络调试启动失败后的会话清理也失败 (session={}): {}；原始错误: {}",
                    session_id,
                    cleanup_error,
                    cause
                );
            }
        }
        Err(error) => {
            log::warn!(
                "网络调试启动失败后无法锁定 SessionStore 清理会话 {}: {}；原始错误: {}",
                session_id,
                error,
                cause
            );
        }
    }
}

/// Commit the end of the root network session when its aggregate DataPlane reports a close.
///
/// Only the current connected generation can commit; a duplicate or stale callback returns
/// `None`, so it cannot emit a second `session-disconnected` event or build a second cleanup
/// owner. The caller schedules the returned cleanup outside the SessionStore lock and publishes
/// the accompanying `session-disconnected` payload with the real disconnect reason/info. Normal
/// user-initiated shutdown suppresses this callback inside `SessionDataPlane::request_shutdown`,
/// so it remains event-free.
fn commit_root_disconnect(
    session_store: &std::sync::Mutex<SessionStore>,
    identity: &RuntimeIdentity,
    info: &DisconnectInfo,
) -> Option<(SessionCleanup, Value)> {
    let cleanup = session_store
        .lock()
        .ok()
        .and_then(|mut store| store.mark_disconnected(identity))?;
    Some((
        cleanup,
        serde_json::json!({
            "session_id": identity.session_id,
            "runtime_id": identity.runtime_id,
            "reason": &info.reason,
            "disconnect_info": info,
        }),
    ))
}

/// 网络调试会话连接（根会话 + NetworkRuntime）。
///
/// 根 Session 先以 paused DataPlane 注册，NetworkRuntime 完成监听/peer 启动并发布
/// `session-connected` 后再 activate。任何启动阶段错误都会回滚已创建的 Session 资源，
/// 避免返回连接失败时留下不可见的活动 runtime。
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
    let conn = state
        .plugin::<crate::plugins::network::NetworkAdapter>(crate::plugins::network::PLUGIN_ID)
        .connect(&endpoint, &params)
        .await
        .map_err(|error| network_connect_error(error, &params))?;

    let runtime_identity = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store
            .create_session(
                SessionCreateOptions {
                    name: name.unwrap_or_else(|| "网络调试".to_string()),
                    plugin_id: "network".into(),
                    endpoint: endpoint.clone(),
                    params: params.clone(),
                    transfer_enabled: transfer_enabled.unwrap_or(false),
                    transfer_protocol,
                    send_bar_enabled: send_bar_enabled.unwrap_or(true),
                    id_override: session_id,
                },
                conn,
                Box::new(|_, _| {}),
                {
                    let app_disconnect = app.clone();
                    Box::new(move |identity, info| {
                        let state = app_disconnect.state::<AppState>();
                        let Some((cleanup, payload)) =
                            commit_root_disconnect(&state.session_store, &identity, &info)
                        else {
                            return;
                        };
                        cleanup.schedule();
                        let _ = app_disconnect.emit("session-disconnected", payload);
                    })
                },
                app.clone(),
            )
            .map_err(|error| AppError::new("network_session_create_failed", error))?
    };
    let sid = runtime_identity.session_id.clone();

    // attach 后从 Network 插件 typed registry 获取 runtime，再启动监听/接收线程。
    let network_runtime =
        match crate::plugin_application::capture_session_runtime(&state, &runtime_identity, || {
            state
                .plugin::<crate::plugins::network::NetworkAdapter>(
                    crate::plugins::network::PLUGIN_ID,
                )
                .runtime(&sid)
        }) {
            Ok(runtime) => runtime,
            Err(error) => {
                rollback_startup_session(&state, &runtime_identity, &error.to_string());
                return Err(error);
            }
        };
    if let Err(error) = network_runtime.start(app.clone(), &runtime_identity) {
        let cause = error.to_string();
        rollback_startup_session(&state, &runtime_identity, &cause);
        return Err(error);
    }

    // 与其它协议一致：emit session-connected（网络调试容器会话本身是根标签页）。
    // 前端据此把 tab 状态从 connecting 置为 connected 并回填配置。
    let (actual_name, connected_at) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let handle = store.get_session(&sid).ok_or_else(|| {
            AppError::new(
                "network_session_create_failed",
                format!("network session {sid} was not found after creation"),
            )
        })?;
        (handle.name.clone(), handle.connected_at)
    };
    // UDP Client 本地绑定地址（前端展示本机 ip:port 用；其它角色为 null）
    let udp_local_addr = network_runtime
        .udp_client_local_addr()
        .map(|address| address.to_string());

    crate::plugin_application::publish_session_connected(
        &app,
        &runtime_identity,
        serde_json::json!({
            "endpoint": endpoint,
            "name": actual_name,
            "params": params,
            "connected_at": connected_at,
            "transfer_enabled": false,
            "transfer_protocol": Value::Null,
            "send_bar_enabled": send_bar_enabled.unwrap_or(true),
            "local_addr": udp_local_addr,
        }),
    )?;
    Ok(sid)
}

/// UDP 发送公共实现：解析侧通道 + 文本转码 + 发送 + TX 日志。
/// `target` 为 `Some` 时按目标地址 `send_to`（server 手动/广播/组播），
/// 为 `None` 时按固定远端 `send_to`（client，不 connect）。
/// 返回实际写入的字节（文本路径为按会话编码转码后的字节），供前端 TX 显示。
fn udp_send_impl(
    state: &State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    data: Vec<u8>,
    target: Option<&str>,
    transcode: bool,
) -> Result<Vec<u8>, AppError> {
    // 锁内：取侧通道 Arc + 会话编码/数据模式（转码 + TX 日志用），随后立即释放锁
    let (encoding, data_mode, net) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        if !store.runtime_is_connected(&crate::session::RuntimeIdentity {
            session_id: session_id.clone(),
            runtime_id,
        }) {
            return Err(AppError::new(
                "network_session_unavailable",
                "the network session runtime has changed or disconnected",
            ));
        }
        let net = state
            .plugin::<crate::plugins::network::NetworkAdapter>(crate::plugins::network::PLUGIN_ID)
            .runtime(&session_id)
            .ok_or_else(|| {
                AppError::new(
                    "network_session_unavailable",
                    format!("session {session_id} is not a network-debug session"),
                )
            })?;
        let handle = store.get_session(&session_id);
        let encoding = handle
            .and_then(|h| h.params.get("encoding"))
            .and_then(|v| v.as_str())
            .unwrap_or("utf-8")
            .to_string();
        let data_mode = handle
            .and_then(|h| h.params.get("data_mode"))
            .and_then(|v| v.as_str())
            .unwrap_or("dual")
            .to_string();
        (encoding, data_mode, net)
    };
    // 文本路径：UTF-8 → 会话编码转码（与 write_data 的 SessionIo::send_text 一致）；
    // 字节路径（HEX 发送）原样透传
    let out = if transcode {
        if encoding.eq_ignore_ascii_case("utf-8") {
            data
        } else {
            transcode_utf8_to_encoding(&data, &encoding).unwrap_or(data)
        }
    } else {
        data
    };
    match target {
        Some(addr) => net
            .udp_send_to(addr, &out)
            .map_err(|detail| AppError::new("network_udp_send_failed", detail))?,
        None => net
            .udp_send(&out)
            .map_err(|detail| AppError::new("network_udp_send_failed", detail))?,
    }
    // TX 证据抓包（若该会话正在抓包，按 runtime_id 精确写入 TX 帧）
    state.evidence_capture.record_external_bytes_if_active(
        &session_id,
        runtime_id,
        true,
        out.clone(),
        None,
        target.map(str::to_string),
    );
    // TX 数据日志（非阻塞，best-effort：失败不影响主流程），
    // 记录实际写入设备的字节（转码后），与 send_data 命令的 TX 记账保持同一模式
    if let Ok(log_engine) = state.log_engine.lock() {
        try_send_session_log(
            &log_engine.sender(),
            DataLogEntry {
                session_id,
                direction: DataDirection::TX,
                stream: None,
                data_mode,
                encoding,
                payload: out.clone(),
                timestamp: Local::now(),
            },
        );
    }
    Ok(out)
}

/// UDP 手动目标发送（指定任意目标地址，含广播地址）
#[tauri::command]
pub fn network_udp_send_to(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    target_addr: String,
    data: Vec<u8>,
    transcode: bool,
) -> Result<Vec<u8>, AppError> {
    udp_send_impl(
        &state,
        session_id,
        runtime_id,
        data,
        Some(&target_addr),
        transcode,
    )
}

/// UDP 固定远端发送（client：不 connect，按记录的固定远端 `send_to`）
#[tauri::command]
pub fn network_udp_send(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    data: Vec<u8>,
    transcode: bool,
) -> Result<Vec<u8>, AppError> {
    udp_send_impl(&state, session_id, runtime_id, data, None, transcode)
}

/// 同步网络调试会话的「当前发送目标」到后端脚本引擎。
///
/// 前端 TargetBar 变化时调用：UDP server 传手动地址字符串；TCP server 传
/// 对端 id 或 `__all__`（全部客户端）；其余场景传 null（引擎走会话自然对端）。
#[tauri::command]
pub fn set_network_send_target(
    state: State<'_, AppState>,
    session_id: String,
    target: Option<String>,
) -> Result<(), AppError> {
    let net = state
        .plugin::<crate::plugins::network::NetworkAdapter>(crate::plugins::network::PLUGIN_ID)
        .runtime(&session_id)
        .ok_or_else(|| {
            AppError::new(
                "network_session_unavailable",
                format!("session {session_id} is not a network-debug session"),
            )
        })?;
    net.set_send_target(target);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kernel::plugin_adapter::{SessionAttach, SessionService};
    use crate::kernel::session_store::{
        ContainerSessionCreateOptions, ContainerSessionRuntime, SessionCleanup, SessionState,
        SubConnection,
    };
    use crate::plugins::network::{
        AggregatePop, AggregateQueue, NetworkCore, NetworkMuxDriver, NetworkRuntime,
    };
    use crate::session::{SessionDataPlane, SessionIo};
    use crate::transport::{BlockingByteStream, DataPlaneRuntime, ReadStatus, TransportError};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc};
    use std::time::{Duration, Instant};

    fn transport_error(kind: TransportErrorKind, operation: &'static str) -> SessionError {
        SessionError::Transport(TransportError::new(
            kind,
            operation,
            "simulated transport failure",
        ))
    }

    #[test]
    fn bind_failures_map_to_network_bind_failed_with_local_endpoint_params() {
        let params = serde_json::json!({
            "transport": "tcp",
            "role": "server",
            "local_host": "127.0.0.1",
            "local_port": 9000,
        });
        let error =
            network_connect_error(transport_error(TransportErrorKind::Io, "tcp_bind"), &params);
        assert_eq!(error.code, "network_bind_failed");
        assert_eq!(
            error.params.get("host").map(String::as_str),
            Some("127.0.0.1")
        );
        assert_eq!(error.params.get("port").map(String::as_str), Some("9000"));
    }

    #[test]
    fn connect_and_resolve_failures_use_remote_endpoint_params() {
        let params = serde_json::json!({
            "transport": "tcp",
            "role": "client",
            "remote_host": "example.invalid",
            "remote_port": 502,
        });
        let connect = network_connect_error(
            transport_error(TransportErrorKind::Io, "tcp_connect"),
            &params,
        );
        assert_eq!(connect.code, "network_connect_failed");
        assert_eq!(
            connect.params.get("host").map(String::as_str),
            Some("example.invalid")
        );
        assert_eq!(connect.params.get("port").map(String::as_str), Some("502"));

        let resolve = network_connect_error(
            transport_error(TransportErrorKind::Resolve, "tcp_resolve"),
            &params,
        );
        assert_eq!(resolve.code, "network_resolve_failed");
    }

    #[test]
    fn permission_and_invalid_configuration_keep_shared_or_config_codes() {
        let params = serde_json::json!({});
        let denied = network_connect_error(
            transport_error(TransportErrorKind::PermissionDenied, "udp_bind"),
            &params,
        );
        assert_eq!(denied.code, PERMISSION_DENIED);

        let invalid = network_connect_error(
            SessionError::InvalidParameter("unsupported transport/role".into()),
            &params,
        );
        assert_eq!(invalid.code, "network_invalid_config");
    }

    struct ShutdownProbeStream {
        shutdown_called: Arc<AtomicBool>,
    }

    impl BlockingByteStream for ShutdownProbeStream {
        fn read(&mut self, _buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            std::thread::sleep(Duration::from_millis(2));
            Ok(ReadStatus::Idle)
        }

        fn write_all(&mut self, _data: &[u8]) -> Result<(), TransportError> {
            Ok(())
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            self.shutdown_called.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    struct RecordingService {
        events: Arc<std::sync::Mutex<Vec<&'static str>>>,
    }

    impl SessionService for RecordingService {
        fn prepare_data_plane_shutdown(&self) {
            self.events.lock().unwrap().push("prepare");
        }

        fn shutdown(&self) {
            self.events.lock().unwrap().push("shutdown");
        }
    }

    struct RecordingAttach {
        events: Arc<std::sync::Mutex<Vec<String>>>,
    }

    impl SessionAttach for RecordingAttach {
        fn on_attached(&self, session_id: &str) {
            self.events
                .lock()
                .unwrap()
                .push(format!("attached:{session_id}"));
        }

        fn on_detached(&self, session_id: &str) {
            self.events
                .lock()
                .unwrap()
                .push(format!("detached:{session_id}"));
        }
    }

    type RootDisconnectEvent = (SessionCleanup, Value, DisconnectInfo);

    struct NetworkRootHarness {
        store: Arc<std::sync::Mutex<SessionStore>>,
        identity: RuntimeIdentity,
        aggregate: Arc<AggregateQueue>,
        core: Arc<NetworkCore>,
        network_runtime: Arc<NetworkRuntime>,
        root_plane: SessionDataPlane,
        root_handle: crate::transport::DataPlaneHandle,
        disconnect_events: mpsc::Receiver<RootDisconnectEvent>,
        child_shutdown: Arc<AtomicBool>,
        service_events: Arc<std::sync::Mutex<Vec<&'static str>>>,
        attach_events: Arc<std::sync::Mutex<Vec<String>>>,
    }

    /// Build the production network root pieces without a Tauri `AppHandle`: a container root
    /// session owns the real `NetworkRuntime` service and attachment, one child DataPlane stands
    /// in for a TCP peer, and the real aggregate/mux driver feeds the root receive pump whose
    /// `on_disconnect` uses the production [`commit_root_disconnect`] function.
    fn build_network_root() -> NetworkRootHarness {
        let store = Arc::new(std::sync::Mutex::new(SessionStore::new()));
        let service_events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let attach_events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let aggregate = Arc::new(AggregateQueue::new(1, Duration::from_millis(20)));
        let core = Arc::new(NetworkCore::new("tcp".into(), "client".into()));
        let network_runtime = Arc::new(NetworkRuntime::new(
            16,
            aggregate.clone(),
            core.clone(),
            "utf-8".into(),
            "dual".into(),
        ));
        let session_id = uuid::Uuid::new_v4().to_string();
        let identity = {
            let mut guard = store.lock().unwrap();
            guard
                .create_container_session(
                    ContainerSessionCreateOptions {
                        name: "network".into(),
                        plugin_id: "network".into(),
                        endpoint: "tcp://127.0.0.1:1".into(),
                        params: serde_json::json!({ "transport": "tcp", "role": "client" }),
                        transfer_enabled: false,
                        transfer_protocol: None,
                        send_bar_enabled: true,
                        id_override: Some(session_id.clone()),
                    },
                    ContainerSessionRuntime {
                        service: Some(Arc::new(RecordingService {
                            events: service_events.clone(),
                        })),
                        attachment: Some(Arc::new(RecordingAttach {
                            events: attach_events.clone(),
                        })),
                        ..Default::default()
                    },
                )
                .unwrap()
        };

        // One TCP peer child: its DataPlane must be shut down by the root cleanup.
        let child_shutdown = Arc::new(AtomicBool::new(false));
        let child_identity = identity.for_session(uuid::Uuid::new_v4().to_string());
        let child_runtime = DataPlaneRuntime::spawn(Box::new(ShutdownProbeStream {
            shutdown_called: child_shutdown.clone(),
        }));
        let child_io = Arc::new(SessionIo::new(
            Some(child_runtime.handle.clone()),
            None,
            "utf-8",
        ));
        let child_plane = SessionDataPlane::attach_paused(
            child_runtime,
            child_identity.clone(),
            Box::new(|_, _| {}),
            Box::new(|_, _| {}),
        )
        .unwrap();
        {
            let mut guard = store.lock().unwrap();
            guard
                .add_sub_connection(
                    &identity.session_id,
                    SubConnection::background(
                        child_identity.session_id.clone(),
                        "Peer 1".into(),
                        child_plane,
                        child_io,
                        0,
                    ),
                )
                .unwrap();
        }

        let store_for_disconnect = store.clone();
        let (event_tx, disconnect_events) = mpsc::channel();
        let root_runtime = DataPlaneRuntime::spawn(Box::new(NetworkMuxDriver::new(
            aggregate.clone(),
            core.clone(),
            network_runtime.running.clone(),
        )));
        let root_handle = root_runtime.handle.clone();
        let root_plane = SessionDataPlane::attach_paused(
            root_runtime,
            identity.clone(),
            Box::new(|_, _| {}),
            Box::new(move |identity, info| {
                if let Some((cleanup, payload)) =
                    commit_root_disconnect(&store_for_disconnect, &identity, &info)
                {
                    let _ = event_tx.send((cleanup, payload, info));
                }
            }),
        )
        .unwrap();

        NetworkRootHarness {
            store,
            identity,
            aggregate,
            core,
            network_runtime,
            root_plane,
            root_handle,
            disconnect_events,
            child_shutdown,
            service_events,
            attach_events,
        }
    }

    /// A TCP peer driver whose write blocks until the test releases it. Used to stall the root
    /// aggregate actor (which waits for the peer write acknowledgement) long enough for the
    /// bounded aggregate deadline to expire.
    struct BlockingWriteStream {
        write_started: mpsc::Sender<()>,
        write_release: mpsc::Receiver<()>,
    }

    impl BlockingByteStream for BlockingWriteStream {
        fn read(&mut self, _buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
            std::thread::sleep(Duration::from_millis(2));
            Ok(ReadStatus::Idle)
        }

        fn write_all(&mut self, _data: &[u8]) -> Result<(), TransportError> {
            let _ = self.write_started.send(());
            let _ = self.write_release.recv_timeout(Duration::from_secs(2));
            Ok(())
        }

        fn flush(&mut self) -> Result<(), TransportError> {
            Ok(())
        }

        fn shutdown(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    #[test]
    fn aggregate_overflow_commits_root_disconnect_and_cleans_up_network_resources() {
        let NetworkRootHarness {
            store,
            identity,
            aggregate,
            core,
            network_runtime,
            mut root_plane,
            root_handle,
            disconnect_events,
            child_shutdown,
            service_events,
            attach_events,
        } = build_network_root();

        // Stall the root actor inside a write to one peer, exactly like a slow TCP peer would:
        // the actor cannot drain the aggregate while it waits for the peer's write ack.
        let (write_started_tx, write_started_rx) = mpsc::channel();
        let (write_release_tx, write_release_rx) = mpsc::channel();
        let peer_runtime = DataPlaneRuntime::spawn(Box::new(BlockingWriteStream {
            write_started: write_started_tx,
            write_release: write_release_rx,
        }));
        core.peer_handles
            .lock()
            .unwrap()
            .insert("peer-1".into(), peer_runtime.handle.clone());
        root_plane.activate();
        let writer = std::thread::spawn(move || root_handle.write(b"stalled-root-write"));
        write_started_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("root actor must block on the slow peer write");

        assert!(aggregate.push_lossless(vec![1]));
        let started = Instant::now();
        assert!(!aggregate.push_lossless(vec![2, 3]));
        assert!(
            started.elapsed() >= Duration::from_millis(15),
            "the aggregate overflow is detected only after bounded backpressure"
        );
        write_release_tx.send(()).unwrap();

        let (cleanup, payload, info) = disconnect_events
            .recv_timeout(Duration::from_secs(2))
            .expect("aggregate overflow must surface as a root disconnect");
        writer
            .join()
            .expect("writer thread")
            .expect("blocked write should complete before the root closes");

        // UI state: the emitted event carries the root identity and the real transport reason.
        assert_eq!(
            payload["session_id"],
            serde_json::json!(identity.session_id)
        );
        assert_eq!(
            payload["runtime_id"],
            serde_json::to_value(identity.runtime_id).unwrap()
        );
        assert_eq!(payload["reason"], serde_json::json!(&info.reason));
        assert_eq!(payload["disconnect_info"]["kind"], "io_error");
        assert!(
            info.reason.contains("network_aggregate_overflow"),
            "unexpected reason: {}",
            info.reason
        );
        assert_eq!(cleanup.identity().session_id, identity.session_id);

        // SessionStore state flips immediately, before the scheduled cleanup runs.
        assert_eq!(
            store.lock().unwrap().session_state(&identity.session_id),
            Some(SessionState::Disconnected)
        );
        assert!(!child_shutdown.load(Ordering::SeqCst));
        assert!(service_events.lock().unwrap().is_empty());
        assert_eq!(
            attach_events.lock().unwrap().len(),
            1,
            "the service/attachment cleanup must not have run yet"
        );

        cleanup.join_resources();

        // Cleanup stops the listener/service and shuts down every peer DataPlane, and detaches
        // the plugin runtime registry entry.
        assert!(!network_runtime.running.load(Ordering::SeqCst));
        assert!(matches!(
            aggregate.pop_timeout(Duration::from_millis(1)),
            AggregatePop::Closed
        ));
        assert!(child_shutdown.load(Ordering::SeqCst));
        assert_eq!(*service_events.lock().unwrap(), vec!["prepare", "shutdown"]);
        assert_eq!(
            *attach_events.lock().unwrap(),
            vec![
                format!("attached:{}", identity.session_id),
                format!("detached:{}", identity.session_id),
            ]
        );

        // A duplicate/late close callback for the same generation cannot emit a second event.
        assert!(commit_root_disconnect(&store, &identity, &info).is_none());

        root_plane.shutdown().unwrap();
        peer_runtime.join();
    }

    #[test]
    fn user_initiated_shutdown_suppresses_the_synthetic_root_disconnect() {
        let NetworkRootHarness {
            store,
            identity,
            network_runtime,
            mut root_plane,
            disconnect_events,
            child_shutdown,
            ..
        } = build_network_root();

        // This is the request made by SessionDataPlane cleanup on the normal disconnect/exit path.
        root_plane.activate();
        root_plane.shutdown().unwrap();
        assert!(
            disconnect_events
                .recv_timeout(Duration::from_millis(150))
                .is_err(),
            "an explicit shutdown must not emit a synthetic session-disconnected event"
        );
        assert_eq!(
            store.lock().unwrap().session_state(&identity.session_id),
            Some(SessionState::Connected)
        );

        // The explicit close path still owns cleanup and resource teardown.
        store
            .lock()
            .unwrap()
            .close_if_current(&identity)
            .unwrap()
            .join_resources();
        assert_eq!(
            store.lock().unwrap().session_state(&identity.session_id),
            Some(SessionState::Disconnected)
        );
        assert!(!network_runtime.running.load(Ordering::SeqCst));
        assert!(child_shutdown.load(Ordering::SeqCst));
    }
}
