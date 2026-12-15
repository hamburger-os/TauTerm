//! Serial application-layer Session connector.

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::app_error::AppError;
use crate::kernel::plugin_adapter::ProtocolAdapter;
use crate::kernel::session_store::SessionCreateOptions;
use crate::plugin_application::{
    create_on_data_callback, ConnectSessionRequest, SessionConnectFuture,
};
use crate::session::{DisconnectInfo, RuntimeIdentity};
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

/// 串口会话连接（新架构：SerialAdapter → Channel → SessionStore）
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
    let adapter =
        state.plugin::<crate::plugins::serial::SerialAdapter>(crate::plugins::serial::PLUGIN_ID);
    let conn = adapter
        .connect(&endpoint, &params)
        .await
        .map_err(|error| AppError::new("serial_connect_failed", error.to_string()))?;

    let session_name = name.unwrap_or_default();
    let data_mode = params
        .get("data_mode")
        .and_then(Value::as_str)
        .unwrap_or("text")
        .to_string();
    let encoding = params
        .get("encoding")
        .and_then(Value::as_str)
        .unwrap_or("utf-8")
        .to_string();
    let log_tx = state
        .log_engine
        .lock()
        .map_err(|error| AppError::internal(format!("log engine lock poisoned: {error}")))?
        .sender();
    let on_data = create_on_data_callback(&app, log_tx, data_mode.clone(), encoding);

    let app_disconnect = app.clone();
    let on_disconnect: Box<dyn Fn(RuntimeIdentity, DisconnectInfo) + Send> =
        Box::new(move |identity, info| {
            let cleanup = app_disconnect
                .state::<AppState>()
                .session_store
                .lock()
                .ok()
                .and_then(|mut store| store.mark_disconnected(&identity));
            let Some(cleanup) = cleanup else {
                return;
            };
            cleanup.schedule();
            let _ = app_disconnect.emit(
                "session-disconnected",
                serde_json::json!({
                    "session_id": identity.session_id,
                    "runtime_id": identity.runtime_id,
                    "reason": &info.reason,
                    "disconnect_info": &info,
                }),
            );
        });

    let transfer_enabled = transfer_enabled.unwrap_or(true);
    let transfer_protocol = transfer_protocol.unwrap_or_else(|| "ymodem".into());
    let send_bar_enabled = send_bar_enabled.unwrap_or(true);
    let runtime_identity = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store
            .create_session(
                SessionCreateOptions {
                    name: session_name.clone(),
                    plugin_id: crate::plugins::serial::PLUGIN_ID.into(),
                    endpoint: endpoint.clone(),
                    params: params.clone(),
                    transfer_enabled,
                    transfer_protocol: Some(transfer_protocol.clone()),
                    send_bar_enabled,
                    id_override: session_id,
                },
                conn,
                on_data,
                on_disconnect,
                app.clone(),
            )
            .map_err(|error| AppError::new("serial_session_create_failed", error))?
    };
    let sid = runtime_identity.session_id.clone();

    let serial_runtime =
        crate::plugin_application::capture_session_runtime(&state, &runtime_identity, || {
            adapter.runtime(&sid)
        })?;
    let virtual_endpoints = serial_runtime
        .initialize_virtual_ports(&app, &sid, &params)
        .unwrap_or_else(|error| {
            log::warn!("Serial 虚拟串口 capability 初始化失败 (session={sid}): {error}");
            let _ = app.emit(
                "virtual-port-failed",
                serde_json::json!({
                            "session_id": sid,
                "runtime_id": runtime_identity.runtime_id,
                            "kind": "create_failed",
                            "reason": error,
                        }),
            );
            Vec::new()
        });

    let (actual_name, actual_params, connected_at) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store
            .get_session(&sid)
            .map(|handle| {
                (
                    handle.name.clone(),
                    handle.params.clone(),
                    handle.connected_at,
                )
            })
            .unwrap_or((session_name, params.clone(), None))
    };

    log::info!(
        "会话已连接: {} @ {} (data_mode={})",
        actual_name,
        endpoint,
        data_mode
    );
    crate::plugin_application::publish_session_connected(
        &app,
        &runtime_identity,
        serde_json::json!({
            "endpoint": endpoint,
            "name": actual_name,
            "params": actual_params,
            "connected_at": connected_at,
            "transfer_enabled": transfer_enabled,
            "transfer_protocol": transfer_protocol,
            "send_bar_enabled": send_bar_enabled,
            "virtual_endpoints": virtual_endpoints,
        }),
    )?;
    Ok(sid)
}
