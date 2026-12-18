pub const PLUGIN_ID: &str = "modbus";

pub mod capability;
pub mod client;
pub mod codec;
pub mod config;
pub mod data_model;
pub mod polling;
pub mod response;
pub mod server;
pub mod value;

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, State};

use crate::app_error::AppError;
use crate::kernel::plugin_adapter::{
    ProtocolAdapter, ProtocolConnection, SessionAttach, SessionService,
};
use crate::kernel::plugin_runtime::SessionRuntimeRegistry;
use crate::kernel::session_store::ContainerSessionCreateOptions;
use crate::plugin_application::{ConnectSessionRequest, SessionConnectFuture};
use crate::session::SessionError;
use crate::transport::runtime::DataPlaneRuntime;
use crate::transport::serial::open_serial;
use crate::transport::tcp::connect_tcp;
use crate::AppState;

use client::{ModbusClient, TransactionHistoryBatch, TransactionResult, TransactionStatus};
use codec::ModbusRequest;
use config::{
    validate_fault, ModbusConfig, ModbusEndpointConfig, ModbusMode, ModbusRole, ServerFaultConfig,
    ValidatedModbusConfig,
};
use data_model::DataModelSnapshot;
use polling::{WatchRow, WatchScheduler, WatchValue};
use server::ModbusServer;

/// Carry a stable Modbus error code across `ProtocolAdapter::connect`, whose trait contract can
/// only return `SessionError`; the connector unwraps the embedded `AppError` unchanged.
fn coded_session_error(code: &'static str, detail: impl Into<String>) -> SessionError {
    SessionError::Io(crate::plugin_application::session_io_error(AppError::new(
        code, detail,
    )))
}

struct RuntimeAttach {
    runtime: Arc<ModbusRuntime>,
    runtimes: SessionRuntimeRegistry<ModbusRuntime>,
}

impl SessionAttach for RuntimeAttach {
    fn on_attached(&self, session_id: &str) {
        self.runtimes.attach(session_id, &self.runtime);
    }

    fn on_detached(&self, session_id: &str) {
        self.runtimes.detach(session_id, &self.runtime);
    }
}

pub struct ModbusRuntime {
    pub config: ValidatedModbusConfig,
    pub client: Option<Arc<ModbusClient>>,
    pub server: Option<Arc<ModbusServer>>,
    pub watch: Option<Arc<WatchScheduler>>,
}

impl SessionService for ModbusRuntime {
    fn shutdown(&self) {
        if let Some(watch) = &self.watch {
            watch.stop();
        }
        if let Some(client) = &self.client {
            client.shutdown();
        }
        if let Some(server) = &self.server {
            server.shutdown();
        }
    }
}

pub struct ModbusAdapter {
    runtimes: SessionRuntimeRegistry<ModbusRuntime>,
}

impl ModbusAdapter {
    pub fn new() -> Self {
        Self {
            runtimes: SessionRuntimeRegistry::new(),
        }
    }

    pub fn runtime(&self, session_id: &str) -> Option<Arc<ModbusRuntime>> {
        self.runtimes.get(session_id)
    }
}

#[async_trait::async_trait]
impl ProtocolAdapter for ModbusAdapter {
    fn plugin_id(&self) -> Option<&'static str> {
        Some(PLUGIN_ID)
    }

    async fn connect(
        &self,
        _endpoint: &str,
        params: &Value,
    ) -> Result<ProtocolConnection, SessionError> {
        let wire_config: ModbusConfig =
            serde_json::from_value(params.clone()).map_err(|error| {
                coded_session_error(
                    "modbus_invalid_config",
                    format!("failed to parse Modbus configuration: {error}"),
                )
            })?;
        let config = wire_config
            .validated()
            .map_err(|detail| coded_session_error("modbus_invalid_config", detail))?;
        let initial_watch_rows = parse_watch_rows(params, config.mode())
            .map_err(|detail| coded_session_error("modbus_watch_invalid", detail))?;
        let initial_server_model = parse_server_model(params)
            .map_err(|detail| coded_session_error("modbus_invalid_config", detail))?;

        let (client, server, watch) = match config.role() {
            ModbusRole::Client => {
                let runtime = match &config.endpoint {
                    ModbusEndpointConfig::Serial {
                        port, transport, ..
                    } => {
                        let driver = open_serial(port, transport).map_err(|error| {
                            coded_session_error(
                                "modbus_connect_failed",
                                format!("open serial port {port} failed: {error}"),
                            )
                        })?;
                        DataPlaneRuntime::spawn(Box::new(driver))
                    }
                    ModbusEndpointConfig::Tcp {
                        host,
                        port,
                        transport,
                    } => {
                        let driver = connect_tcp(host, *port, transport).map_err(|error| {
                            coded_session_error(
                                "modbus_connect_failed",
                                format!("connect to {host}:{port} failed: {error}"),
                            )
                        })?;
                        DataPlaneRuntime::spawn(Box::new(driver))
                    }
                };
                let client = Arc::new(
                    ModbusClient::new(config.clone(), runtime)
                        .map_err(|detail| coded_session_error("modbus_invalid_config", detail))?,
                );
                let watch = Arc::new(WatchScheduler::new(client.clone()));
                watch
                    .set_rows(initial_watch_rows)
                    .map_err(|detail| coded_session_error("modbus_watch_invalid", detail))?;
                (Some(client), None, Some(watch))
            }
            ModbusRole::Server => {
                let server =
                    Arc::new(ModbusServer::new(config.clone()).map_err(|detail| {
                        coded_session_error("modbus_server_start_failed", detail)
                    })?);
                if let Some(snapshot) = initial_server_model {
                    apply_server_snapshot(&server, snapshot);
                }
                server
                    .start()
                    .map_err(|detail| coded_session_error("modbus_server_start_failed", detail))?;
                (None, Some(server), None)
            }
        };

        let runtime = Arc::new(ModbusRuntime {
            config,
            client,
            server,
            watch,
        });
        Ok(ProtocolConnection {
            data_plane: None,
            service: Some(runtime.clone()),
            file_transfer: None,
            channel_factory: None,
            on_attached: Some(Arc::new(RuntimeAttach {
                runtime,
                runtimes: self.runtimes.clone(),
            })),
            teardown_delay: std::time::Duration::ZERO,
        })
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

fn parse_watch_rows(params: &Value, mode: ModbusMode) -> Result<Vec<WatchRow>, String> {
    let Some(value) = params.get("watch_rows") else {
        return Ok(Vec::new());
    };
    let rows: Vec<WatchRow> = serde_json::from_value(value.clone())
        .map_err(|error| format!("watch_rows 无效: {error}"))?;
    WatchScheduler::validate_rows(&rows, mode)?;
    Ok(rows)
}

fn parse_server_model(params: &Value) -> Result<Option<DataModelSnapshot>, String> {
    params
        .get("server_model")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| format!("server_model 无效: {error}"))
}

/// Durable Modbus engineering definition (D44) stored in the Session Library. The wrapper keys
/// are camelCase (`watchRows`, `serverModel`, `serverFault`); row and snapshot members keep the
/// existing Modbus DTO wire shape. `params` never carries watch/server model state.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ModbusDefinition {
    watch_rows: Vec<WatchRow>,
    server_model: Option<DataModelSnapshot>,
    server_fault: Option<ServerFaultConfig>,
}

fn parse_modbus_definition(value: &Value) -> Result<ModbusDefinition, String> {
    if value.is_null() {
        return Ok(ModbusDefinition::default());
    }
    serde_json::from_value(value.clone())
        .map_err(|error| format!("Modbus definition 无效: {error}"))
}

fn read_modbus_definition(
    state: &AppState,
    session_id: &str,
) -> Result<ModbusDefinition, AppError> {
    let definition = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let (definition, _) = store.instance_definition(session_id).ok_or_else(|| {
            AppError::new(
                "modbus_session_not_found",
                format!("Modbus session {session_id} is not connected"),
            )
        })?;
        definition
    };
    parse_modbus_definition(&definition)
        .map_err(|detail| AppError::new("modbus_config_persist_failed", detail))
}

fn persist_modbus_definition(
    app: &AppHandle,
    state: &AppState,
    session_id: &str,
    definition: &ModbusDefinition,
) -> Result<(), AppError> {
    let value = serde_json::to_value(definition)?;
    crate::commands::session_library::persist_instance_definition(app, state, session_id, value)?;
    Ok(())
}

/// Validate Modbus connection params before a library save (same rules as adapter connect).
fn validate_session_config(params: &Value) -> Result<(), String> {
    let config: ModbusConfig = serde_json::from_value(params.clone())
        .map_err(|error| format!("Modbus 配置解析失败: {error}"))?;
    let config = config.validated()?;
    let _ = parse_watch_rows(params, config.mode())?;
    let _ = parse_server_model(params)?;
    Ok(())
}

fn default_session_name(_params: &Value, _endpoint: &str) -> Result<String, String> {
    Ok("Modbus 调试助手".to_string())
}

/// Move legacy initial watch/server state out of connection params into the durable engineering
/// definition shape (`watchRows`, `serverModel`, `serverFault`). Connection params never keep a
/// second copy of this state once saved.
fn extract_modbus_definition(params: &mut Value) -> Result<Option<Value>, String> {
    let Some(object) = params.as_object_mut() else {
        return Ok(None);
    };
    let watch_rows = object.remove("watch_rows");
    let server_model = object.remove("server_model");
    let server_fault = object.remove("server_fault");
    if watch_rows.is_none() && server_model.is_none() && server_fault.is_none() {
        return Ok(None);
    }
    let mut definition = ModbusDefinition::default();
    if let Some(rows) = watch_rows.filter(|value| !value.is_null()) {
        definition.watch_rows =
            serde_json::from_value(rows).map_err(|error| format!("watch_rows 无效: {error}"))?;
    }
    if let Some(model) = server_model.filter(|value| !value.is_null()) {
        definition.server_model = Some(
            serde_json::from_value(model).map_err(|error| format!("server_model 无效: {error}"))?,
        );
    }
    if let Some(fault) = server_fault.filter(|value| !value.is_null()) {
        let parsed: ServerFaultConfig =
            serde_json::from_value(fault).map_err(|error| format!("server_fault 无效: {error}"))?;
        validate_fault(&parsed)?;
        definition.server_fault = Some(parsed);
    }
    serde_json::to_value(&definition)
        .map(Some)
        .map_err(|error| error.to_string())
}

pub(crate) fn session_config_handler() -> crate::plugin_application::SessionConfigHandler {
    crate::plugin_application::SessionConfigHandler {
        validate: Some(validate_session_config),
        prepare: crate::plugin_application::unchanged_session_config,
        default_name: Some(default_session_name),
        extract_definition: Some(extract_modbus_definition),
        delete: None,
    }
}

fn apply_server_snapshot(server: &ModbusServer, snapshot: DataModelSnapshot) {
    for (address, value) in snapshot.coils {
        server.model.set_coil(address, value);
    }
    for (address, value) in snapshot.discrete_inputs {
        server.model.set_discrete_input(address, value);
    }
    for (address, value) in snapshot.holding_registers {
        server.model.set_holding_register(address, value);
    }
    for (address, value) in snapshot.input_registers {
        server.model.set_input_register(address, value);
    }
}

async fn connect_session(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ConnectSessionRequest,
) -> Result<String, AppError> {
    let ConnectSessionRequest {
        endpoint,
        mut params,
        name,
        session_id,
        definition,
        ..
    } = request;
    // The engineering definition captured from the Session Library (or from a reconnecting
    // instance) seeds the runtime's initial watch table / server model / fault. Legacy `params`
    // fields are only a fallback for temporary requests without a definition.
    if let Some(definition) = definition.as_ref().filter(|value| !value.is_null()) {
        let parsed: ModbusDefinition =
            serde_json::from_value(definition.clone()).map_err(|error| {
                AppError::new(
                    "modbus_invalid_config",
                    format!("Modbus definition 无效: {error}"),
                )
            })?;
        let object = params.as_object_mut().ok_or_else(|| {
            AppError::new("modbus_invalid_config", "Modbus 会话参数必须是 JSON object")
        })?;
        if let Some(model) = &parsed.server_model {
            object.insert("server_model".to_string(), serde_json::to_value(model)?);
        } else {
            object.remove("server_model");
        }
        if parsed.watch_rows.is_empty() {
            object.remove("watch_rows");
        } else {
            object.insert(
                "watch_rows".to_string(),
                serde_json::to_value(&parsed.watch_rows)?,
            );
        }
        if let Some(fault) = &parsed.server_fault {
            object.insert("server_fault".to_string(), serde_json::to_value(fault)?);
        } else {
            object.remove("server_fault");
        }
    }
    let conn = state
        .plugin::<ModbusAdapter>(PLUGIN_ID)
        .connect(&endpoint, &params)
        .await
        .map_err(|error| {
            crate::plugin_application::session_error_to_app_error(error, "modbus_connect_failed")
        })?;
    let session_name = name
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "Modbus 调试助手".to_string());

    let runtime_identity = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store
            .create_container_session(
                ContainerSessionCreateOptions {
                    name: session_name.clone(),
                    plugin_id: "modbus".into(),
                    endpoint: endpoint.clone(),
                    params: params.clone(),
                    transfer_enabled: false,
                    transfer_protocol: None,
                    send_bar_enabled: false,
                    id_override: session_id,
                },
                crate::kernel::session_store::ContainerSessionRuntime {
                    service: conn.service,
                    file_transfer: conn.file_transfer,
                    channel_factory: conn.channel_factory,
                    io: None,
                    automation_io: None,
                    attachment: conn.on_attached,
                    teardown_delay: conn.teardown_delay,
                },
            )
            .map_err(|error| AppError::new("modbus_session_create_failed", error))?
    };
    let session_id = runtime_identity.session_id.clone();

    crate::plugin_application::publish_session_connected(
        &app,
        &runtime_identity,
        serde_json::json!({
            "content_type": "custom",
            "endpoint": endpoint,
            "name": session_name,
            "params": params,
            "send_bar_enabled": false,
            "transfer_enabled": false
        }),
    )?;
    Ok(session_id)
}

fn with_modbus<T>(
    state: &State<'_, AppState>,
    session_id: &str,
    function: impl FnOnce(&ModbusRuntime) -> Result<T, AppError>,
) -> Result<T, AppError> {
    let modbus = state
        .plugin::<ModbusAdapter>(PLUGIN_ID)
        .runtime(session_id)
        .ok_or_else(|| {
            AppError::new(
                "modbus_session_not_found",
                format!("Modbus session {session_id} is not connected"),
            )
        })?;
    function(&modbus)
}

fn default_wait_response() -> bool {
    true
}

fn default_quiet_period_ms() -> u64 {
    50
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ModbusOperation {
    Request {
        unit_id: u8,
        request: ModbusRequest,
    },
    RawAdu {
        data: Vec<u8>,
        #[serde(default = "default_wait_response")]
        wait_response: bool,
        #[serde(default = "default_quiet_period_ms")]
        quiet_period_ms: u64,
    },
}

#[tauri::command]
pub fn modbus_execute(
    state: State<'_, AppState>,
    session_id: String,
    operation: ModbusOperation,
) -> Result<TransactionResult, AppError> {
    with_modbus(&state, &session_id, |side| {
        let client = side.client.as_ref().ok_or_else(|| {
            AppError::new(
                "modbus_client_unavailable",
                "Modbus server sessions cannot start a client transaction",
            )
        })?;
        Ok(match operation {
            ModbusOperation::Request { unit_id, request } => client.execute(unit_id, request),
            ModbusOperation::RawAdu {
                data,
                wait_response,
                quiet_period_ms,
            } => client.execute_raw_adu(data, wait_response, quiet_period_ms),
        })
    })
}

#[derive(Serialize)]
pub struct ModbusStatus {
    pub role: ModbusRole,
    pub mode: ModbusMode,
    pub running: bool,
    pub default_unit_id: u8,
    pub transactions: TransactionHistoryBatch,
    pub watch_rows: Vec<WatchRow>,
    pub watch_running: bool,
    pub watch_enabled: usize,
    pub watch_total: usize,
    pub last_status: Option<TransactionStatus>,
    pub last_unit_id: Option<u8>,
    pub last_latency_ms: Option<u128>,
    pub server_fault: Option<ServerFaultConfig>,
}

#[tauri::command]
pub fn modbus_status(
    state: State<'_, AppState>,
    session_id: String,
    after_sequence: Option<u64>,
    transaction_limit: Option<usize>,
    include_watch_rows: Option<bool>,
) -> Result<ModbusStatus, AppError> {
    with_modbus(&state, &session_id, |side| {
        let watch = side.watch.as_ref();
        let (watch_enabled, watch_total) = watch.map_or((0, 0), |watch| watch.counts());
        let rows = if include_watch_rows.unwrap_or(true) {
            watch.map_or_else(Vec::new, |watch| watch.rows())
        } else {
            Vec::new()
        };
        let cursor = after_sequence.unwrap_or(0);
        let limit = transaction_limit.unwrap_or(if after_sequence.is_some() { 250 } else { 1 });
        let transactions = if let Some(client) = &side.client {
            client.history_since(cursor, limit)
        } else {
            side.server
                .as_ref()
                .ok_or_else(|| {
                    AppError::internal("Modbus runtime has neither a client nor a server")
                })?
                .history_since(cursor, limit)
        };
        let last = if let Some(client) = &side.client {
            client.last_result()
        } else {
            side.server.as_ref().and_then(|server| server.last_result())
        };
        Ok(ModbusStatus {
            role: side.config.role(),
            mode: side.config.mode(),
            running: side.client.is_some()
                || side
                    .server
                    .as_ref()
                    .is_some_and(|server| server.is_running()),
            default_unit_id: side.config.unit_id,
            transactions,
            watch_rows: rows,
            watch_running: watch.is_some_and(|watch| watch.is_running()),
            watch_enabled,
            watch_total,
            last_status: last.as_ref().map(|result| result.status),
            last_unit_id: last.as_ref().map(|result| result.unit_id),
            last_latency_ms: last.as_ref().map(|result| result.latency_ms),
            server_fault: side.server.as_ref().map(|server| server.fault()),
        })
    })
}

#[tauri::command]
pub fn modbus_watch_set(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    rows: Vec<WatchRow>,
) -> Result<(), AppError> {
    let (mode, watch) = with_modbus(&state, &session_id, |side| {
        let watch = side
            .watch
            .as_ref()
            .ok_or_else(|| {
                AppError::new(
                    "modbus_watch_unavailable",
                    "the Modbus watch table requires a client-role session",
                )
            })?
            .clone();
        Ok((side.config.mode(), watch))
    })?;
    WatchScheduler::validate_rows(&rows, mode)
        .map_err(|detail| AppError::new("modbus_watch_invalid", detail))?;
    let mut definition = read_modbus_definition(&state, &session_id)?;
    definition.watch_rows = rows.clone();
    persist_modbus_definition(&app, &state, &session_id, &definition)?;
    watch
        .set_rows(rows)
        .map_err(|detail| AppError::new("modbus_watch_invalid", detail))
}

#[tauri::command]
pub fn modbus_watch_start(state: State<'_, AppState>, session_id: String) -> Result<(), AppError> {
    with_modbus(&state, &session_id, |side| {
        side.watch
            .as_ref()
            .ok_or_else(|| {
                AppError::new(
                    "modbus_watch_unavailable",
                    "the Modbus watch table requires a client-role session",
                )
            })?
            .start();
        Ok(())
    })
}

#[tauri::command]
pub fn modbus_watch_stop(state: State<'_, AppState>, session_id: String) -> Result<(), AppError> {
    with_modbus(&state, &session_id, |side| {
        side.watch
            .as_ref()
            .ok_or_else(|| {
                AppError::new(
                    "modbus_watch_unavailable",
                    "the Modbus watch table requires a client-role session",
                )
            })?
            .stop();
        Ok(())
    })
}

#[tauri::command]
pub fn modbus_watch_values(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Vec<WatchValue>, AppError> {
    with_modbus(&state, &session_id, |side| {
        Ok(side
            .watch
            .as_ref()
            .ok_or_else(|| {
                AppError::new(
                    "modbus_watch_unavailable",
                    "the Modbus watch table requires a client-role session",
                )
            })?
            .values())
    })
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServerArea {
    Coil,
    DiscreteInput,
    HoldingRegister,
    InputRegister,
}

fn set_snapshot_point(
    snapshot: &mut DataModelSnapshot,
    area: ServerArea,
    address: u16,
    value: u16,
) {
    fn set<T: Copy>(points: &mut Vec<(u16, T)>, address: u16, value: T) {
        match points.binary_search_by_key(&address, |(current, _)| *current) {
            Ok(index) => points[index].1 = value,
            Err(index) => points.insert(index, (address, value)),
        }
    }

    match area {
        ServerArea::Coil => set(&mut snapshot.coils, address, value != 0),
        ServerArea::DiscreteInput => set(&mut snapshot.discrete_inputs, address, value != 0),
        ServerArea::HoldingRegister => set(&mut snapshot.holding_registers, address, value),
        ServerArea::InputRegister => set(&mut snapshot.input_registers, address, value),
    }
}

fn apply_server_point(server: &ModbusServer, area: ServerArea, address: u16, value: u16) {
    match area {
        ServerArea::Coil => server.model.set_coil(address, value != 0),
        ServerArea::DiscreteInput => server.model.set_discrete_input(address, value != 0),
        ServerArea::HoldingRegister => server.model.set_holding_register(address, value),
        ServerArea::InputRegister => server.model.set_input_register(address, value),
    }
}

#[tauri::command]
pub fn modbus_server_set_value(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    area: Option<ServerArea>,
    address: Option<u16>,
    value: Option<u16>,
    fault: Option<ServerFaultConfig>,
) -> Result<(), AppError> {
    if area.is_some() == fault.is_some() {
        return Err(AppError::new(
            "modbus_invalid_arguments",
            "provide exactly one of area or fault",
        ));
    }

    let server = with_modbus(&state, &session_id, |side| {
        side.server
            .as_ref()
            .ok_or_else(|| {
                AppError::new(
                    "modbus_server_unavailable",
                    "the server data model requires a server-role session",
                )
            })
            .cloned()
    })?;

    if let Some(area) = area {
        let address = address.ok_or_else(|| {
            AppError::new(
                "modbus_invalid_arguments",
                "address is required when area is set",
            )
        })?;
        let value = value.ok_or_else(|| {
            AppError::new(
                "modbus_invalid_arguments",
                "value is required when area is set",
            )
        })?;
        let mut snapshot = server.model.snapshot();
        set_snapshot_point(&mut snapshot, area, address, value);
        let mut definition = read_modbus_definition(&state, &session_id)?;
        definition.server_model = Some(snapshot);
        persist_modbus_definition(&app, &state, &session_id, &definition)?;
        apply_server_point(&server, area, address, value);
        return Ok(());
    }

    let fault = fault.expect("exclusive area/fault check");
    validate_fault(&fault).map_err(|detail| AppError::new("modbus_invalid_fault", detail))?;
    let mut definition = read_modbus_definition(&state, &session_id)?;
    definition.server_fault = Some(fault.clone());
    persist_modbus_definition(&app, &state, &session_id, &definition)?;
    server
        .set_fault(fault)
        .map_err(|detail| AppError::new("modbus_server_update_failed", detail))
}

#[tauri::command]
pub fn modbus_server_snapshot(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<DataModelSnapshot, AppError> {
    with_modbus(&state, &session_id, |side| {
        Ok(side
            .server
            .as_ref()
            .ok_or_else(|| {
                AppError::new(
                    "modbus_server_unavailable",
                    "the server data model requires a server-role session",
                )
            })?
            .model
            .snapshot())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coded_session_errors_keep_their_code_across_the_session_error_boundary() {
        let error = coded_session_error("modbus_connect_failed", "tcp 127.0.0.1:502 refused");
        let mapped =
            crate::plugin_application::session_error_to_app_error(error, "fallback_connect");
        assert_eq!(mapped.code, "modbus_connect_failed");
        assert!(mapped.detail.contains("502 refused"));
    }
}
