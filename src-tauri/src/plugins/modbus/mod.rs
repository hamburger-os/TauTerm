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

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, State};

use crate::app_error::AppError;
use crate::kernel::plugin_adapter::{ProtocolAdapter, ProtocolConnection, SessionService};
use crate::kernel::plugin_runtime::SessionRuntimeRegistry;
use crate::kernel::session_store::ContainerSessionCreateOptions;
use crate::plugin_application::{
    ConnectSessionRequest, ProjectedSessionAsset, SessionConnectFuture,
};
use crate::session::{RuntimeId, SessionError};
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
use polling::{WatchObservation, WatchRow, WatchScheduler, WatchValue};
use server::ModbusServer;

/// Carry a stable Modbus error code across `ProtocolAdapter::connect`, whose trait contract can
/// only return `SessionError`; the connector unwraps the embedded `AppError` unchanged.
fn coded_session_error(code: &'static str, detail: impl Into<String>) -> SessionError {
    SessionError::Io(crate::plugin_application::session_io_error(AppError::new(
        code, detail,
    )))
}

pub struct ModbusRuntime {
    pub config: ValidatedModbusConfig,
    pub client: Option<Arc<ModbusClient>>,
    pub server: Option<Arc<ModbusServer>>,
    pub watch: Option<Arc<WatchScheduler>>,
    watch_generation: Arc<AtomicU64>,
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
            watch_generation: Arc::new(AtomicU64::new(0)),
        });
        Ok(ProtocolConnection {
            data_plane: None,
            service: Some(runtime.clone()),
            file_transfer: None,
            channel_factory: None,
            on_attached: Some(self.runtimes.attach_hook(runtime)),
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
    // Editing reads use the Session Library row as the authority for a saved asset and align the
    // instance handle snapshot/revision to it; temporary/deleted assets keep memory only.
    let definition = crate::commands::session_library::sync_instance_definition(state, session_id)?
        .ok_or_else(|| {
            AppError::new(
                "modbus_session_not_found",
                format!("Modbus session {session_id} is not connected"),
            )
        })?
        .definition;
    parse_modbus_definition(&definition)
        .map_err(|detail| AppError::new("modbus_config_persist_failed", detail))
}

fn persist_modbus_definition(
    app: &AppHandle,
    state: &AppState,
    session_id: &str,
    runtime_id: crate::session::RuntimeId,
    expected_revision: u64,
    definition: &ModbusDefinition,
) -> Result<crate::commands::session_library::SessionDefinitionState, AppError> {
    let value = serde_json::to_value(definition)?;
    crate::commands::session_library::persist_instance_definition(
        app,
        state,
        session_id,
        runtime_id,
        expected_revision,
        value,
    )
}

/// Validate Modbus connection params before a library save (same rules as adapter connect).
fn validate_session_config(params: &Value) -> Result<(), String> {
    if let Some(object) = params.as_object() {
        for legacy in ["watch_rows", "server_model", "server_fault"] {
            if object.contains_key(legacy) {
                return Err(format!(
                    "Modbus engineering state must use the asset definition API, not params.{legacy}"
                ));
            }
        }
    }
    let config: ModbusConfig = serde_json::from_value(params.clone())
        .map_err(|error| format!("Modbus 配置解析失败: {error}"))?;
    let _ = config.validated()?;
    Ok(())
}

fn default_session_name(_params: &Value, _endpoint: &str) -> Result<String, String> {
    Ok("Modbus 调试助手".to_string())
}

fn validate_modbus_definition(definition: &Value) -> Result<(), String> {
    let parsed = parse_modbus_definition(definition)?;
    if let Some(fault) = &parsed.server_fault {
        validate_fault(fault)?;
    }
    Ok(())
}

fn project_modbus_asset(
    params: &Value,
    definition: &Value,
) -> Result<ProjectedSessionAsset, String> {
    validate_session_config(params)?;
    validate_modbus_definition(definition)?;
    Ok(ProjectedSessionAsset {
        params: params.clone(),
        definition: definition.clone(),
    })
}

pub(crate) fn session_config_handler() -> crate::plugin_application::SessionConfigHandler {
    crate::plugin_application::SessionConfigHandler {
        validate: Some(validate_session_config),
        validate_definition: Some(validate_modbus_definition),
        prepare: crate::plugin_application::unchanged_session_config,
        default_name: Some(default_session_name),
        project_asset: Some(project_modbus_asset),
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
        params,
        name,
        session_id,
        definition,
        ..
    } = request;
    validate_session_config(&params)
        .map_err(|detail| AppError::new("modbus_invalid_config", detail))?;
    // Engineering state seeds the runtime through a private constructor copy only; the published
    // handle params and the library row never carry a second definition representation.
    let mut runtime_params = params.clone();
    if let Some(definition) = definition.as_ref().filter(|value| !value.is_null()) {
        let parsed: ModbusDefinition = parse_modbus_definition(definition)
            .map_err(|error| AppError::new("modbus_invalid_config", error))?;
        let object = runtime_params.as_object_mut().ok_or_else(|| {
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
        .connect(&endpoint, &runtime_params)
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
    runtime_id: crate::session::RuntimeId,
    expected_revision: u64,
    rows: Vec<WatchRow>,
) -> Result<crate::commands::session_library::SessionDefinitionState, AppError> {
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
    if let Some(label) = WatchScheduler::duplicate_label(&rows) {
        return Err(AppError::new(
            "modbus_watch_duplicate_label",
            format!(
                "duplicate watch row label '{label}': rows are plotted by label, give each row a distinct name"
            ),
        )
        .param("label", label));
    }
    WatchScheduler::validate_rows(&rows, mode)
        .map_err(|detail| AppError::new("modbus_watch_invalid", detail))?;
    let mut definition = read_modbus_definition(&state, &session_id)?;
    definition.watch_rows = rows.clone();
    let saved = persist_modbus_definition(
        &app,
        &state,
        &session_id,
        runtime_id,
        expected_revision,
        &definition,
    )?;
    watch
        .set_rows(rows)
        .map_err(|detail| AppError::new("modbus_watch_invalid", detail))?;
    Ok(saved)
}

#[tauri::command]
pub fn modbus_watch_start(state: State<'_, AppState>, session_id: String) -> Result<(), AppError> {
    let (watch, generation) = with_modbus(&state, &session_id, |side| {
        let watch = side.watch.as_ref().cloned().ok_or_else(|| {
            AppError::new(
                "modbus_watch_unavailable",
                "the Modbus watch table requires a client-role session",
            )
        })?;
        Ok((watch, Arc::clone(&side.watch_generation)))
    })?;
    if watch.is_running() {
        return Ok(());
    }
    // Each start creates a new lease generation. Older leases can never become "active" again
    // merely because the scheduler restarted after a normal stop.
    let current_generation = generation.fetch_add(1, Ordering::AcqRel) + 1;
    let watch_runtime_id = state
        .session_store
        .lock()
        .ok()
        .and_then(|store| store.runtime_identity(&session_id))
        .map(|id| id.runtime_id)
        .unwrap_or(RuntimeId(0));
    let signal_pipeline = Arc::clone(&state.signal_pipeline);
    let sid_for_sink = session_id.clone();
    watch.start_with_sink(Some(Arc::new(move |observation| match observation {
        WatchObservation::Value { channel, value } => {
            signal_pipeline.push_structured_sample_if_active(
                &sid_for_sink,
                watch_runtime_id,
                &channel,
                value,
            );
        }
        WatchObservation::Failed { channel } => {
            signal_pipeline.push_structured_gap_if_active(
                &sid_for_sink,
                watch_runtime_id,
                &channel,
            );
        }
    })));
    let lease: Result<_, AppError> = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let stop = Arc::clone(&watch);
        let probe = Arc::clone(&watch);
        let generation_probe = Arc::clone(&generation);
        let expected_generation = current_generation;
        store
            .begin_activity(
                &session_id,
                "modbus_watch",
                Some("Modbus Watch".to_string()),
                Some(Arc::new(move || stop.signal_stop())),
                Some(Arc::new(move || {
                    generation_probe.load(Ordering::Acquire) != expected_generation
                        || !probe.activity_active()
                })),
            )
            .map_err(|detail| AppError::new("session_busy", detail))
    };
    if let Err(error) = lease {
        // The runtime may have started draining between admission and lease registration.
        watch.stop();
        return Err(error);
    }
    Ok(())
}

#[tauri::command]
pub async fn modbus_watch_stop(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), AppError> {
    let watch = with_modbus(&state, &session_id, |side| {
        side.watch.clone().ok_or_else(|| {
            AppError::new(
                "modbus_watch_unavailable",
                "the Modbus watch table requires a client-role session",
            )
        })
    })?;
    tauri::async_runtime::spawn_blocking(move || watch.stop())
        .await
        .map_err(|error| AppError::internal(error.to_string()))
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModbusServerSetRequest {
    pub session_id: String,
    pub runtime_id: crate::session::RuntimeId,
    pub expected_revision: u64,
    pub area: Option<ServerArea>,
    pub address: Option<u16>,
    pub value: Option<u16>,
    pub fault: Option<ServerFaultConfig>,
}

#[tauri::command]
pub fn modbus_server_set_value(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ModbusServerSetRequest,
) -> Result<crate::commands::session_library::SessionDefinitionState, AppError> {
    let ModbusServerSetRequest {
        session_id,
        runtime_id,
        expected_revision,
        area,
        address,
        value,
        fault,
    } = request;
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
        // Merge into the authoritative definition's initial model (library row for a saved
        // asset). The live runtime model may also contain protocol writes, which stay scoped to
        // the running instance and must neither become initial points nor overwrite another
        // instance's committed definition.
        let mut definition = read_modbus_definition(&state, &session_id)?;
        let mut snapshot = definition
            .server_model
            .clone()
            .unwrap_or(DataModelSnapshot {
                coils: Vec::new(),
                discrete_inputs: Vec::new(),
                holding_registers: Vec::new(),
                input_registers: Vec::new(),
            });
        set_snapshot_point(&mut snapshot, area, address, value);
        definition.server_model = Some(snapshot);
        let saved = persist_modbus_definition(
            &app,
            &state,
            &session_id,
            runtime_id,
            expected_revision,
            &definition,
        )?;
        apply_server_point(&server, area, address, value);
        return Ok(saved);
    }

    let fault = fault.expect("exclusive area/fault check");
    validate_fault(&fault).map_err(|detail| AppError::new("modbus_invalid_fault", detail))?;
    let mut definition = read_modbus_definition(&state, &session_id)?;
    definition.server_fault = Some(fault.clone());
    let saved = persist_modbus_definition(
        &app,
        &state,
        &session_id,
        runtime_id,
        expected_revision,
        &definition,
    )?;
    server
        .set_fault(fault)
        .map_err(|detail| AppError::new("modbus_server_update_failed", detail))?;
    Ok(saved)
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
    use serde_json::json;

    #[test]
    fn coded_session_errors_keep_their_code_across_the_session_error_boundary() {
        let error = coded_session_error("modbus_connect_failed", "tcp 127.0.0.1:502 refused");
        let mapped =
            crate::plugin_application::session_error_to_app_error(error, "fallback_connect");
        assert_eq!(mapped.code, "modbus_connect_failed");
        assert!(mapped.detail.contains("502 refused"));
    }

    #[test]
    fn server_set_request_requires_expected_revision_for_definition_writes() {
        let request: ModbusServerSetRequest = serde_json::from_value(json!({
            "sessionId": "session-1",
            "runtimeId": "7",
            "expectedRevision": 4,
            "area": "holding_register",
            "address": 5,
            "value": 9,
            "fault": null
        }))
        .expect("a complete server-set request must deserialize");
        assert_eq!(request.session_id, "session-1");
        assert_eq!(request.runtime_id.0, 7);
        assert_eq!(request.expected_revision, 4);
        assert!(request.area.is_some());
        assert!(request.fault.is_none());

        let missing = serde_json::from_value::<ModbusServerSetRequest>(json!({
            "sessionId": "session-1",
            "runtimeId": "7",
            "area": "coil",
            "address": 1,
            "value": 1,
            "fault": null
        }));
        assert!(
            missing.is_err(),
            "a definition write without expectedRevision must be rejected"
        );
    }

    #[test]
    fn definition_round_trip_preserves_watch_rows_and_server_state() {
        let value = json!({
            "watchRows": [{
                "id": "watch-1",
                "enabled": true,
                "name": "Holding 0",
                "unit_id": 1,
                "request": {
                    "kind": "read_registers",
                    "area": "holding_registers",
                    "address": 0,
                    "quantity": 1
                },
                "period_ms": 1000,
                "format": null
            }],
            "serverModel": {
                "coils": [[1, true]],
                "discrete_inputs": [],
                "holding_registers": [],
                "input_registers": []
            },
            "serverFault": { "no_response": true, "delay_ms": 25, "exception_code": 4 }
        });
        let parsed = parse_modbus_definition(&value).expect("parse definition");
        assert_eq!(parsed.watch_rows.len(), 1);
        assert_eq!(parsed.watch_rows[0].id, "watch-1");
        assert_eq!(
            parsed.server_fault.as_ref().map(|fault| fault.delay_ms),
            Some(25)
        );
        assert_eq!(
            parsed
                .server_model
                .as_ref()
                .map(|model| model.coils.clone()),
            Some(vec![(1, true)])
        );
        let serialized = serde_json::to_value(&parsed).expect("serialize definition");
        assert!(
            serialized.get("watchRows").is_some(),
            "wire keys stay camelCase"
        );
        assert!(serialized.get("serverModel").is_some());
        assert!(serialized.get("serverFault").is_some());
        assert!(parse_modbus_definition(&Value::Null).is_ok());
    }
}
