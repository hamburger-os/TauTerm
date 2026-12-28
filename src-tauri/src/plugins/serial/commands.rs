//! Serial application-layer Session connector.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};
use ts_rs::TS;

use crate::app_error::AppError;
use crate::kernel::plugin_adapter::ProtocolAdapter;
use crate::kernel::session_store::SessionCreateOptions;
use crate::plugin_application::{
    create_on_data_callback, ConnectSessionRequest, SessionConnectFuture,
};
use crate::session::{DisconnectInfo, RuntimeId, RuntimeIdentity};
use crate::transport::serial::SerialModemStatus;
use crate::transport::TransportErrorKind;
use crate::AppState;

/// Serial control-plane command payload executed on the live `SerialDriver` via `DataPlane::control`.
#[derive(Debug, Clone, Deserialize, TS)]
#[serde(tag = "op", rename_all = "snake_case")]
#[ts(export, export_to = "../../src/core/generated/")]
pub enum SerialControlRequest {
    SetDtr {
        asserted: bool,
    },
    SetRts {
        asserted: bool,
    },
    SetBreak {
        active: bool,
    },
    PulseBreak {
        #[serde(rename = "durationMs")]
        #[ts(type = "number")]
        duration_ms: u64,
    },
    ReadModemStatus,
}

/// Serial control-plane response returned by `serial_control`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct SerialControlResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub dtr: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rts: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub break_active: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub modem_status: Option<SerialModemStatus>,
}

/// Evidence payload for a BREAK pulse boundary. The assertion record uses
/// `break_active = true` at pulse start; the separate release record carries what `break_status`
/// actually reports when the window ends (false, or true when an explicit BREAK hold outlived
/// the pulse).
fn break_pulse_evidence_payload(duration_ms: u64, break_active: bool) -> Option<Value> {
    serde_json::to_value(SerialControlResponse {
        dtr: None,
        rts: None,
        break_active: Some(break_active),
        duration_ms: Some(duration_ms),
        modem_status: None,
    })
    .ok()
}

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

/// Execute an RS-232 control-line operation (DTR / RTS / BREAK / modem status) on a connected
/// Serial session via the transport actor's `control_async` hook without exposing the raw port.
#[tauri::command]
pub async fn serial_control(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: RuntimeId,
    request: SerialControlRequest,
) -> Result<SerialControlResponse, AppError> {
    let identity = RuntimeIdentity {
        session_id: session_id.clone(),
        runtime_id,
    };
    let io = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        if !store.runtime_is_connected(&identity) {
            return Err(AppError::new(
                "session_not_connected",
                "serial session is not connected or runtime has changed",
            ));
        }
        let is_serial = store
            .get_session(&session_id)
            .is_some_and(|handle| handle.plugin_id == crate::plugins::serial::PLUGIN_ID);
        if !is_serial {
            return Err(AppError::new(
                "serial_control_unsupported",
                "serial control operations require a Serial session",
            ));
        }
        store
            .io_for_runtime(&identity)
            .map_err(|error| AppError::new("session_io_unavailable", error))?
    };

    let map_control_err = |error: crate::transport::TransportError| {
        let code = match error.kind {
            TransportErrorKind::Busy => "serial_control_busy",
            TransportErrorKind::InvalidConfiguration => "serial_control_invalid",
            TransportErrorKind::Unsupported => "serial_control_unsupported",
            TransportErrorKind::RemoteClosed
            | TransportErrorKind::ConnectionReset
            | TransportErrorKind::DeviceNotFound => "session_not_connected",
            _ => "serial_control_failed",
        };
        AppError::new(code, error.to_string())
    };

    // Start the timed pulse on the DataPlane actor (which owns the line state and auto-clears at
    // the deadline), then wait off the actor so RX/TX/shutdown stay responsive and the command
    // still resolves only after the pulse window has elapsed.
    if let SerialControlRequest::PulseBreak { duration_ms } = request {
        if !(10..=2000).contains(&duration_ms) {
            return Err(AppError::new(
                "serial_control_invalid",
                "BREAK pulse duration must be between 10 and 2000 ms",
            ));
        }
        io.control_async(
            "pulse_break",
            serde_json::json!({ "durationMs": duration_ms }),
        )
        .await
        .map_err(&map_control_err)?;
        // Record the assertion at the moment the actor confirmed it, before the pulse window.
        // The status query after the sleep is the release boundary, not the assertion time.
        if let Some(event_payload) = break_pulse_evidence_payload(duration_ms, true) {
            state.evidence_capture.record_control_if_active(
                &session_id,
                runtime_id,
                "pulse_break",
                event_payload,
            );
        }
        tokio::time::sleep(std::time::Duration::from_millis(duration_ms + 25)).await;
        let break_active = match io
            .control_async("break_status", serde_json::json!({}))
            .await
        {
            Ok(raw) => raw
                .get("breakActive")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            // An exclusive owner clears transient line state before taking the driver. A shutdown
            // closes the port, so a lost status query cannot leave a BREAK held on an open line.
            Err(error) if error.kind == TransportErrorKind::Busy => false,
            Err(error) => return Err(map_control_err(error)),
        };
        let response = SerialControlResponse {
            dtr: None,
            rts: None,
            break_active: Some(break_active),
            duration_ms: Some(duration_ms),
            modem_status: None,
        };
        if let Some(event_payload) = break_pulse_evidence_payload(duration_ms, break_active) {
            state.evidence_capture.record_control_if_active(
                &session_id,
                runtime_id,
                "pulse_break_release",
                event_payload,
            );
        }
        return Ok(response);
    }

    let (op, payload) = match request {
        SerialControlRequest::SetDtr { asserted } => {
            ("set_dtr", serde_json::json!({ "asserted": asserted }))
        }
        SerialControlRequest::SetRts { asserted } => {
            ("set_rts", serde_json::json!({ "asserted": asserted }))
        }
        SerialControlRequest::SetBreak { active } => {
            ("set_break", serde_json::json!({ "active": active }))
        }
        SerialControlRequest::PulseBreak { .. } => unreachable!(),
        SerialControlRequest::ReadModemStatus => ("read_modem_status", serde_json::json!({})),
    };

    let raw = io
        .control_async(op, payload)
        .await
        .map_err(map_control_err)?;

    if op == "read_modem_status" {
        let modem_status: SerialModemStatus = serde_json::from_value(raw).map_err(|error| {
            AppError::internal(format!("invalid serial modem status response: {error}"))
        })?;
        return Ok(SerialControlResponse {
            dtr: None,
            rts: None,
            break_active: None,
            duration_ms: None,
            modem_status: Some(modem_status),
        });
    }

    let parsed: SerialControlResponse = serde_json::from_value(raw)
        .map_err(|error| AppError::internal(format!("invalid serial control response: {error}")))?;
    if op != "read_modem_status" {
        if let Ok(event_payload) = serde_json::to_value(&parsed) {
            state.evidence_capture.record_control_if_active(
                &session_id,
                runtime_id,
                op,
                event_payload,
            );
        }
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn break_pulse_evidence_separates_assertion_from_observed_release() {
        assert_eq!(
            break_pulse_evidence_payload(250, true).unwrap(),
            serde_json::json!({ "breakActive": true, "durationMs": 250 }),
            "the assertion record is stamped at pulse start with the requested duration"
        );
        assert_eq!(
            break_pulse_evidence_payload(250, false).unwrap(),
            serde_json::json!({ "breakActive": false, "durationMs": 250 }),
            "the release record carries the state observed after the pulse window"
        );
        assert_eq!(
            break_pulse_evidence_payload(250, true).unwrap()["breakActive"],
            serde_json::json!(true),
            "a still-active line (explicit hold) must not be reported as released"
        );
    }
}
