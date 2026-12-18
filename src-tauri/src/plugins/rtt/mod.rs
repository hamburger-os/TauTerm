pub mod backend;
pub mod commands;
pub mod config;
pub mod error;
pub mod model;
pub mod runtime;
pub mod systemview;
pub mod worker;

pub const PLUGIN_ID: &str = "rtt";

use crate::app_error::AppError;
use crate::kernel::plugin_adapter::{SessionAttach, SessionService};
use crate::kernel::plugin_runtime::SessionRuntimeRegistry;
use crate::kernel::session_store::{ContainerSessionCreateOptions, ContainerSessionRuntime};
use crate::plugin_application::{
    unchanged_session_config, ConnectSessionRequest, SessionConfigHandler, SessionConnectFuture,
};
use crate::session::AutomationIo;
use crate::AppState;
use error::RttError;
use runtime::RttRuntime;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};

pub struct RttPlugin {
    runtimes: SessionRuntimeRegistry<RttRuntime>,
}

impl RttPlugin {
    pub fn new() -> Self {
        Self {
            runtimes: SessionRuntimeRegistry::new(),
        }
    }

    pub fn runtime(&self, session_id: &str) -> Option<Arc<RttRuntime>> {
        self.runtimes.get(session_id)
    }
}

struct RuntimeAttach {
    runtime: Arc<RttRuntime>,
    runtimes: SessionRuntimeRegistry<RttRuntime>,
}

impl SessionAttach for RuntimeAttach {
    fn on_attached(&self, session_id: &str) {
        self.runtimes.attach(session_id, &self.runtime);
    }

    fn on_detached(&self, session_id: &str) {
        self.runtimes.detach(session_id, &self.runtime);
    }
}

fn validate_session_config(params: &Value) -> Result<(), String> {
    config::RttConfig::from_params(params)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn default_session_name(params: &Value, _endpoint: &str) -> Result<String, String> {
    let config = config::RttConfig::from_params(params).map_err(|error| error.to_string())?;
    Ok(match config.backend {
        config::RttBackendKind::ProbeRs => "RTT @ Debug Probe",
        config::RttBackendKind::JlinkExisting => "RTT @ J-Link Existing",
    }
    .to_string())
}

pub(crate) fn session_config_handler() -> SessionConfigHandler {
    SessionConfigHandler {
        validate: Some(validate_session_config),
        prepare: unchanged_session_config,
        default_name: Some(default_session_name),
        extract_definition: None,
        delete: None,
    }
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

async fn connect_session(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ConnectSessionRequest,
) -> Result<String, AppError> {
    let ConnectSessionRequest {
        endpoint,
        params,
        name,
        session_id,
        ..
    } = request;
    let config = config::RttConfig::from_params(&params).map_err(|error| {
        log::error!(
            "RTT connect rejected: session={}, code={}, detail={}",
            session_id.as_deref().unwrap_or("<new>"),
            error.code.as_str(),
            error.message
        );
        rtt_connect_error(error)
    })?;
    let backend = config.backend;
    let plugin = state.plugin::<RttPlugin>(PLUGIN_ID);
    let runtime = Arc::new(RttRuntime::new(config, Arc::clone(&state.embedded_debug)));
    let session_name = name.unwrap_or_else(|| match backend {
        config::RttBackendKind::ProbeRs => "RTT @ Debug Probe".to_string(),
        config::RttBackendKind::JlinkExisting => "RTT @ J-Link Existing".to_string(),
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
                    plugin_id: PLUGIN_ID.into(),
                    endpoint: endpoint.clone(),
                    params: params.clone(),
                    transfer_enabled: false,
                    transfer_protocol: None,
                    send_bar_enabled: true,
                    id_override: session_id,
                },
                ContainerSessionRuntime {
                    service: Some(runtime.clone() as Arc<dyn SessionService>),
                    file_transfer: None,
                    channel_factory: None,
                    io: None,
                    automation_io: Some(runtime.clone() as Arc<dyn AutomationIo>),
                    attachment: Some(Arc::new(RuntimeAttach {
                        runtime: runtime.clone(),
                        runtimes: plugin.runtimes.clone(),
                    })),
                    teardown_delay: std::time::Duration::ZERO,
                },
            )
            .map_err(|error| AppError::new("rtt_open_failed", error))?
    };
    let new_session_id = runtime_identity.session_id.clone();

    let start_runtime = runtime.clone();
    let start_app = app.clone();
    let start_identity = runtime_identity.clone();
    let start_result =
        match tokio::task::spawn_blocking(move || start_runtime.start(start_app, &start_identity))
            .await
        {
            Ok(result) => result,
            Err(error) => {
                cleanup_failed_session(app.clone(), runtime_identity.clone()).await;
                return Err(AppError::new(
                    "rtt_open_failed",
                    format!("RTT worker start task failed: {error}"),
                ));
            }
        };

    if let Err(error) = start_result {
        log::error!(
            "RTT connect failed: session={}, code={}, detail={}",
            new_session_id,
            error.code.as_str(),
            error.message
        );
        cleanup_failed_session(app.clone(), runtime_identity.clone()).await;
        return Err(rtt_connect_error(error));
    }

    let connected_at = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store
            .get_session(&new_session_id)
            .and_then(|handle| handle.connected_at)
    };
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
            "send_bar_enabled": true,
        }),
    )?;
    Ok(new_session_id)
}

async fn cleanup_failed_session(app: AppHandle, identity: crate::session::RuntimeIdentity) {
    let cleanup = {
        let state: State<'_, AppState> = app.state();
        let Ok(mut store) = state.session_store.lock() else {
            return;
        };
        store.close_if_current(&identity).ok()
    };
    if let Some(cleanup) = cleanup {
        let _ = cleanup.finish().await;
    }
}

/// RTT 连接期错误：保留具体的探针/目标/固件/J-Link 类别；仅把编排阶段或泛化的
/// backend 失败归并为模块前缀的 `rtt_open_failed`。
fn rtt_connect_error(error: RttError) -> AppError {
    use error::RttErrorCode;
    let specific = matches!(
        error.code,
        RttErrorCode::ProbeNotFound
            | RttErrorCode::ProbeAmbiguous
            | RttErrorCode::ProbeBusy
            | RttErrorCode::ProbePermissionDenied
            | RttErrorCode::TargetNotFound
            | RttErrorCode::TargetAttachFailed
            | RttErrorCode::UnsupportedWireProtocol
            | RttErrorCode::CoreNotFound
            | RttErrorCode::FirmwareFileUnavailable
            | RttErrorCode::FirmwareArtifactInvalid
            | RttErrorCode::RttNotInitialized
            | RttErrorCode::RttControlBlockNotFound
            | RttErrorCode::RttMultipleControlBlocks
            | RttErrorCode::RttInvalidControlBlock
            | RttErrorCode::JlinkServerUnavailable
            | RttErrorCode::JlinkChannelConfigFailed
            | RttErrorCode::SchedulerBusy
            | RttErrorCode::OperationTimeout
            | RttErrorCode::OperationOutcomeUnknown
            | RttErrorCode::InvalidConfig
    );
    if specific {
        AppError::from(error)
    } else {
        AppError::new("rtt_open_failed", error.message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::rtt::error::RttErrorCode;

    #[test]
    fn connect_errors_preserve_specific_probe_categories() {
        let denied: AppError =
            rtt_connect_error(RttError::new(RttErrorCode::ProbePermissionDenied, "denied"));
        assert_eq!(denied.code, "probe_permission_denied");
        assert_eq!(denied.detail, "denied");

        let attached = rtt_connect_error(RttError::new(
            RttErrorCode::TargetAttachFailed,
            "attach failed",
        ));
        assert_eq!(attached.code, "target_attach_failed");

        let config = rtt_connect_error(RttError::invalid_config("bad address"));
        assert_eq!(config.code, "invalid_config");
    }

    #[test]
    fn generic_connect_orchestration_failures_use_rtt_open_failed() {
        let backend = rtt_connect_error(RttError::backend("worker exited before startup"));
        assert_eq!(backend.code, "rtt_open_failed");
        assert_eq!(backend.detail, "worker exited before startup");

        let closed = rtt_connect_error(RttError::new(
            RttErrorCode::RttSessionUnavailable,
            "runtime released",
        ));
        assert_eq!(closed.code, "rtt_open_failed");
        assert_eq!(closed.detail, "runtime released");
    }
}
