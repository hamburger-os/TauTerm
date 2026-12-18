mod client;
mod config;
mod credentials;
mod server;
#[cfg(test)]
mod tests;
mod tls;
mod transfer;

use std::{
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, State};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use crate::{
    app_error::{AppError, PERMISSION_DENIED},
    kernel::{
        plugin_adapter::{SessionAttach, SessionService},
        plugin_runtime::SessionRuntimeRegistry,
        session_library::{SessionConfigUpdate, SessionDetail},
        session_store::{ContainerSessionCreateOptions, ContainerSessionRuntime},
    },
    plugin_application::{
        capture_session_runtime, publish_session_connected, ConnectSessionRequest,
        PreparedSessionConfig, SessionConfigHandler, SessionConnectFuture,
    },
    session::{RuntimeId, RuntimeIdentity},
    AppState,
};

use self::{
    client::Client,
    config::{ClientConfig, Profiles, Role, ServerConfig},
    credentials::Secrets,
    server::Server,
    tls::ServerIdentity,
};

pub const PLUGIN_ID: &str = "ftp";
const NO_REPLACE_SITE: &str = "TAUTERM-STOR-NOREPLACE";

pub(super) struct FtpPlugin {
    runtimes: SessionRuntimeRegistry<Runtime>,
}

impl FtpPlugin {
    pub fn new() -> Self {
        Self {
            runtimes: SessionRuntimeRegistry::new(),
        }
    }
}

#[derive(Default)]
struct Roles {
    client: Option<Arc<Client>>,
    server: Option<Arc<Server>>,
}

#[derive(Default)]
struct Runtime {
    roles: Mutex<Roles>,
    client_operation: tokio::sync::Mutex<()>,
    server_operation: tokio::sync::Mutex<()>,
    closed: CancellationToken,
}

impl Runtime {
    fn roles(&self) -> MutexGuard<'_, Roles> {
        self.roles.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn operation(&self, role: Role) -> &tokio::sync::Mutex<()> {
        match role {
            Role::Client => &self.client_operation,
            Role::Server => &self.server_operation,
        }
    }

    fn client(&self, id: &str) -> Result<Arc<Client>, AppError> {
        self.roles()
            .client
            .as_ref()
            .filter(|client| client.id == id)
            .cloned()
            .ok_or_else(|| {
                AppError::new(
                    "ftp_client_unavailable",
                    format!("FTP client connection has changed (client_id={id})"),
                )
            })
    }

    fn status(&self) -> Status {
        let roles = self.roles();
        Status {
            client_id: roles.client.as_ref().map(|client| client.id.clone()),
            server: roles.server.as_ref().map(|server| server.status()),
        }
    }
}

impl SessionService for Runtime {
    fn shutdown(&self) {
        self.closed.cancel();
        let client = self.roles().client.take();
        if let Some(client) = client {
            client.stop();
        }
        tauri::async_runtime::block_on(async {
            let _operation = self.server_operation.lock().await;
            let server = self.roles().server.take();
            if let Some(server) = server {
                server.stop_and_wait().await;
            }
        });
    }
}

struct Attachment {
    runtime: Arc<Runtime>,
    registry: SessionRuntimeRegistry<Runtime>,
}

impl SessionAttach for Attachment {
    fn on_attached(&self, id: &str) {
        self.registry.attach(id, &self.runtime);
    }

    fn on_detached(&self, id: &str) {
        self.registry.detach(id, &self.runtime);
    }
}

fn saved_profiles(saved: &SessionDetail) -> Result<Profiles, String> {
    if saved.summary.plugin_id != PLUGIN_ID {
        return Err("This is not an FTP session".into());
    }
    serde_json::from_value(saved.params.clone()).map_err(|error| error.to_string())
}

fn workspace_closed() -> AppError {
    AppError::new(
        "ftp_workspace_closed",
        "FTP workspace is closed or no longer connected",
    )
}

fn ftp_lock_error(context: &str, error: impl std::fmt::Display) -> AppError {
    AppError::internal(format!("{context}: {error}"))
}

fn server_input(params: &mut Value) -> Result<(ServerConfig, Option<Zeroizing<String>>), String> {
    let password = params
        .as_object_mut()
        .and_then(|params| params.remove("password"))
        .and_then(|value| match value {
            Value::String(value) if !value.is_empty() => Some(Zeroizing::new(value)),
            _ => None,
        });
    if let Some(password) = &password {
        credentials::validate_password(password)?;
    }
    let config: ServerConfig =
        serde_json::from_value(params.get("server").cloned().unwrap_or_default())
            .map_err(|error| error.to_string())?;
    config.validate()?;
    if !config.root.is_dir() {
        return Err("Select an existing FTP shared directory".into());
    }
    Ok((config, password))
}

pub(super) fn config_handler() -> SessionConfigHandler {
    SessionConfigHandler {
        validate: None,
        prepare: |services, id, params| {
            // The shared editor sends the full saved draft. Keep an already-saved client profile
            // when only the server form is being edited, otherwise a server-only save would erase
            // the other role from the asset. A blank password keeps the existing credential
            // scope when the stored secret still matches the username.
            let client = params
                .get("client")
                .filter(|value| !value.is_null())
                .cloned()
                .map(serde_json::from_value::<ClientConfig>)
                .transpose()
                .map_err(|error| error.to_string())?;
            let (server, password) = server_input(params)?;
            let mut secrets = Secrets::load(services.credential_store, id)?;
            secrets.configure_server(&server, password.as_deref().map(String::as_str))?;
            *params = serde_json::to_value(Profiles {
                client,
                server: Some(server),
            })
            .map_err(|error| error.to_string())?;
            let id = id.to_owned();
            Ok(PreparedSessionConfig::with_commit(
                move |store, _session_store| secrets.save(store, &id),
            ))
        },
        default_name: Some(|params, _| {
            let root = params["server"]["root"].as_str().unwrap_or_default();
            let directory = std::path::Path::new(root)
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(root);
            Ok(format!("FTP @ {directory}"))
        }),
        extract_definition: None,
        delete: Some(|store, saved| {
            if saved_profiles(saved)?.uses_credentials() || store.status().native_available {
                credentials::delete(store, saved.summary.id.as_str())?;
            }
            Ok(())
        }),
    }
}

#[derive(Serialize)]
pub(crate) struct SavedFtpClientProfiles {
    #[serde(flatten)]
    profiles: Profiles,
    revision: u64,
}

#[tauri::command]
pub(crate) async fn ftp_save_client(
    app: AppHandle,
    session_id: String,
    saved_session_id: Option<String>,
    config: Value,
    password: Option<String>,
) -> Result<SavedFtpClientProfiles, AppError> {
    let password = password
        .filter(|value| !value.is_empty())
        .map(Zeroizing::new);
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(password) = &password {
            credentials::validate_password(password)
                .map_err(|error| AppError::new("ftp_save_failed", error))?;
        }
        let state = app.state::<AppState>();
        let store = &state.credential_store;
        // The FTP workspace is addressed by its runtime SessionId; credentials and the library
        // row are owned by the saved asset the instance is bound to. Offline-opened workbenches
        // have a frontend view id with no runtime handle, so the view supplies the stable saved
        // asset id explicitly and the command adopts params only when a runtime handle exists.
        let asset_id = match saved_session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            Some(asset_id) => {
                state
                    .session_library
                    .get_session(asset_id)
                    .map_err(crate::commands::session_library::library_error)?;
                asset_id.to_string()
            }
            None => {
                crate::commands::session_library::resolve_asset_id_for_session(&state, &session_id)?
            }
        };
        let detail = state
            .session_library
            .get_session(&asset_id)
            .map_err(crate::commands::session_library::library_error)?;
        let mut profiles =
            saved_profiles(&detail).map_err(|error| AppError::new("ftp_save_failed", error))?;
        let mut secrets = if profiles.uses_credentials() {
            Secrets::load(store, &asset_id)
                .map_err(|error| AppError::new("ftp_save_failed", error))?
        } else {
            Secrets::default()
        };
        let password = password.as_ref().map(|value| value.as_str());
        let config: ClientConfig = serde_json::from_value(config)
            .map_err(|error| AppError::new("ftp_save_failed", error.to_string()))?;
        config
            .validate()
            .map_err(|error| AppError::new("ftp_save_failed", error))?;
        let changed = secrets
            .configure_client(&config, password)
            .map_err(|error| AppError::new("ftp_save_failed", error))?;
        profiles.client = Some(config);
        let params = serde_json::to_value(&profiles)
            .map_err(|error| AppError::new("ftp_save_failed", error.to_string()))?;
        let update = ftp_config_update(&detail, params, detail.summary.name.clone());
        let asset_for_commit = asset_id.clone();
        let committed_params = serde_json::to_value(&profiles)
            .map_err(|error| AppError::new("ftp_save_failed", error.to_string()))?;
        let runtime_session_id = session_id;
        let updated = crate::commands::session_library::commit_config_update(
            &app,
            &state,
            update,
            &detail,
            move |credential_store, session_store| {
                if changed {
                    secrets.save(credential_store, &asset_for_commit)?;
                }
                // FTP client profiles are edited inside the always-available workspace. Saving the
                // form commits the asset and adopts the new profile in this same instance (keeping
                // SessionId/RuntimeId); the next start reads the captured params. Shared-asset
                // edits still wait for an explicit apply-and-reconnect.
                let mut store = session_store
                    .lock()
                    .map_err(|error| format!("session store lock poisoned: {error}"))?;
                if store.get_session(&runtime_session_id).is_some() {
                    store.replace_instance_params(&runtime_session_id, committed_params)?;
                }
                Ok(())
            },
        )?;
        let profiles =
            saved_profiles(&updated).map_err(|error| AppError::new("ftp_save_failed", error))?;
        Ok(SavedFtpClientProfiles {
            profiles,
            revision: updated.summary.revision,
        })
    })
    .await
    .map_err(|error| ftp_lock_error("FTP save client task failed", error))?
}

fn ftp_config_update(detail: &SessionDetail, params: Value, name: String) -> SessionConfigUpdate {
    SessionConfigUpdate {
        id: detail.summary.id.as_str().to_string(),
        expected_revision: detail.summary.revision,
        name,
        plugin_id: detail.summary.plugin_id.clone(),
        endpoint: detail.summary.endpoint.clone(),
        params,
        transfer_enabled: detail.summary.transfer_enabled,
        transfer_protocol: detail.summary.transfer_protocol.clone(),
        send_bar_enabled: detail.summary.send_bar_enabled,
    }
}

#[tauri::command]
pub(crate) async fn ftp_save_server_config(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    saved_session_id: Option<String>,
    name: String,
    mut params: Value,
) -> Result<Profiles, AppError> {
    // Resolve the runtime SessionId to its saved asset before taking the role lock; the same
    // helper accepts an offline saved asset id when no runtime handle exists. An offline view
    // may also pass its stable saved asset id explicitly.
    let asset_id = match saved_session_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        Some(asset_id) => {
            state
                .session_library
                .get_session(asset_id)
                .map_err(crate::commands::session_library::library_error)?;
            asset_id.to_string()
        }
        None => {
            crate::commands::session_library::resolve_asset_id_for_session(&state, &session_id)?
        }
    };
    let runtime = state
        .plugin::<FtpPlugin>(PLUGIN_ID)
        .runtimes
        .get(&session_id);
    let _operation = if let Some(runtime) = &runtime {
        let guard = runtime.operation(Role::Server).lock().await;
        if runtime
            .roles()
            .server
            .as_ref()
            .is_some_and(|server| server.is_listening())
        {
            return Err(AppError::new(
                "ftp_server_running",
                "Stop the FTP server before changing its configuration",
            ));
        }
        Some(guard)
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        let (server, password) =
            server_input(&mut params).map_err(|error| AppError::new("ftp_save_failed", error))?;
        let state = app.state::<AppState>();
        let store = &state.credential_store;
        let detail = state
            .session_library
            .get_session(&asset_id)
            .map_err(crate::commands::session_library::library_error)?;
        let mut profiles =
            saved_profiles(&detail).map_err(|error| AppError::new("ftp_save_failed", error))?;
        let mut secrets = if profiles.uses_credentials() {
            Secrets::load(store, &asset_id)
                .map_err(|error| AppError::new("ftp_save_failed", error))?
        } else {
            Secrets::default()
        };
        let changed = secrets
            .configure_server(&server, password.as_deref().map(String::as_str))
            .map_err(|error| AppError::new("ftp_save_failed", error))?;
        profiles.server = Some(server);
        let params = serde_json::to_value(&profiles)
            .map_err(|error| AppError::new("ftp_save_failed", error.to_string()))?;
        let update = ftp_config_update(&detail, params, name);
        let asset_for_commit = asset_id.clone();
        let updated = crate::commands::session_library::commit_config_update(
            &app,
            &state,
            update,
            &detail,
            move |credential_store, _session_store| {
                if changed {
                    secrets.save(credential_store, &asset_for_commit)?;
                }
                Ok(())
            },
        )?;
        saved_profiles(&updated).map_err(|error| AppError::new("ftp_save_failed", error))
    })
    .await
    .map_err(|error| ftp_lock_error("FTP save server task failed", error))?
}

pub(super) fn session_connector(
    app: AppHandle,
    request: ConnectSessionRequest,
) -> SessionConnectFuture {
    Box::pin(async move {
        // The command layer resolves the saved asset (or a temporary draft) into `params`; the
        // connector must not read the Session Library again by an id that may also be a runtime
        // SessionId. A missing name is allowed for temporary instances.
        let ConnectSessionRequest {
            endpoint,
            params,
            name,
            session_id,
            ..
        } = request;
        let state = app.state::<AppState>();
        let name = name
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "FTP".to_string());
        // Validate the captured profiles here so a broken request fails before a runtime handle
        // exists. Unknown top-level fields (for example a future credential reference) are kept
        // in `params` and are not lost by serializing `Profiles` back.
        let _: Profiles = serde_json::from_value(params.clone())
            .map_err(|error| AppError::new("ftp_connect_failed", error.to_string()))?;
        let runtime = Arc::new(Runtime::default());
        let registry = state.plugin::<FtpPlugin>(PLUGIN_ID).runtimes.clone();
        let identity = state
            .session_store
            .lock()
            .map_err(|error| ftp_lock_error("session store lock poisoned", error))?
            .create_container_session(
                ContainerSessionCreateOptions {
                    id_override: session_id,
                    name: name.clone(),
                    plugin_id: PLUGIN_ID.into(),
                    endpoint,
                    params: params.clone(),
                    transfer_enabled: false,
                    transfer_protocol: None,
                    send_bar_enabled: false,
                },
                ContainerSessionRuntime {
                    service: Some(runtime.clone()),
                    file_transfer: None,
                    channel_factory: None,
                    io: None,
                    automation_io: None,
                    attachment: Some(Arc::new(Attachment { runtime, registry })),
                    teardown_delay: Duration::ZERO,
                },
            )
            .map_err(|error| AppError::new("ftp_session_create_failed", error))?;
        if let Err(error) = publish_session_connected(
            &app,
            &identity,
            serde_json::json!({
                "endpoint": "", "name": name, "params": params, "send_bar_enabled": false, "transfer_enabled": false,
            }),
        ) {
            let cleanup = state
                .session_store
                .lock()
                .ok()
                .and_then(|mut store| store.close_if_current(&identity).ok());
            if let Some(cleanup) = cleanup {
                cleanup.schedule();
            }
            return Err(error);
        }
        Ok(identity.session_id)
    })
}

fn runtime(state: &AppState, identity: &RuntimeIdentity) -> Result<Arc<Runtime>, AppError> {
    capture_session_runtime(state, identity, || {
        state
            .plugin::<FtpPlugin>(PLUGIN_ID)
            .runtimes
            .get(&identity.session_id)
    })
}

enum StartProfile {
    Client(ClientConfig, Zeroizing<String>),
    Server(ServerConfig, String, Option<ServerIdentity>),
}

async fn start_profile(
    app: AppHandle,
    session_id: String,
    role: Role,
) -> Result<StartProfile, AppError> {
    tauri::async_runtime::spawn_blocking(move || -> Result<StartProfile, AppError> {
        let state = app.state::<AppState>();
        // Use the captured runtime params, not the current Session Library row: retrying the
        // original target must keep the target it was connected with even if the saved asset was
        // edited/deleted in the meantime. Credential references are not migrated yet: keep the
        // historic `ftp-session:<saved asset id>` lookup while a saved-asset link is still present
        // (after deletion the binding is cleared, so the old secret cannot be reused).
        let (params, saved_session_id) = {
            let store = state
                .session_store
                .lock()
                .map_err(|error| ftp_lock_error("session store lock poisoned", error))?;
            let handle = store
                .get_session(&session_id)
                .ok_or_else(workspace_closed)?;
            (handle.params.clone(), handle.saved_session_id.clone())
        };
        let profiles: Profiles = serde_json::from_value(params)
            .map_err(|error| AppError::new("ftp_profile_invalid", error.to_string()))?;
        let credential_key = saved_session_id.as_deref().unwrap_or(session_id.as_str());
        match role {
            Role::Client => {
                let config = profiles.client.ok_or_else(|| {
                    AppError::new("ftp_not_configured", "Configure the FTP client first")
                })?;
                config
                    .validate()
                    .map_err(|error| AppError::new("ftp_invalid_config", error))?;
                let password = if config.anonymous {
                    Zeroizing::default()
                } else {
                    Secrets::load(&state.credential_store, credential_key)
                        .and_then(|secrets| secrets.client_password(&config))
                        .map_err(|error| AppError::new("ftp_credentials_unavailable", error))?
                };
                Ok(StartProfile::Client(config, password))
            }
            Role::Server => {
                let config = profiles.server.ok_or_else(|| {
                    AppError::new("ftp_not_configured", "Configure the FTP server first")
                })?;
                config
                    .validate()
                    .map_err(|error| AppError::new("ftp_invalid_config", error))?;
                let (verifier, certificate) =
                    Secrets::load(&state.credential_store, credential_key)
                        .and_then(|secrets| secrets.server_material(&config))
                        .map_err(|error| AppError::new("ftp_credentials_unavailable", error))?;
                Ok(StartProfile::Server(config, verifier, certificate))
            }
        }
    })
    .await
    .map_err(|error| ftp_lock_error("FTP profile load task failed", error))?
}

#[derive(Serialize)]
pub(crate) struct Status {
    client_id: Option<String>,
    server: Option<server::Status>,
}

#[tauri::command]
pub(crate) async fn ftp_set_running(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: RuntimeId,
    role: Role,
    running: bool,
) -> Result<(), AppError> {
    let identity = RuntimeIdentity {
        session_id,
        runtime_id,
    };
    let runtime = runtime(&state, &identity)?;
    let _operation = runtime.operation(role).lock().await;
    if runtime.closed.is_cancelled() {
        return Err(workspace_closed());
    }
    if running {
        let already_running = {
            let roles = runtime.roles();
            match role {
                Role::Client => roles.client.is_some(),
                Role::Server => roles
                    .server
                    .as_ref()
                    .is_some_and(|server| server.is_listening()),
            }
        };
        if !already_running {
            let profile = start_profile(app, identity.session_id.clone(), role).await?;
            if runtime.closed.is_cancelled() {
                return Err(workspace_closed());
            }
            start_role(&state, &identity, &runtime, profile).await?;
        }
    } else {
        match role {
            Role::Client => install_client(&state, &identity, &runtime, None)?,
            Role::Server => {
                let server = runtime.roles().server.clone();
                if let Some(server) = server {
                    server.stop_and_wait().await;
                }
            }
        }
    }
    Ok(())
}

async fn start_role(
    state: &AppState,
    identity: &RuntimeIdentity,
    runtime: &Arc<Runtime>,
    profile: StartProfile,
) -> Result<(), AppError> {
    match profile {
        StartProfile::Client(config, password) => {
            let client = tokio::select! {
                biased;
                _ = runtime.closed.cancelled() => return Err(workspace_closed()),
                client = Client::connect(config, password, Arc::downgrade(runtime)) => {
                    client.map_err(|error| AppError::new("ftp_connect_failed", error))?
                }
            };
            install_client(state, identity, runtime, Some(Arc::new(client)))
        }
        StartProfile::Server(config, verifier, certificate) => {
            let server = Arc::new(
                Server::start(config, verifier, certificate)
                    .await
                    .map_err(|error| AppError::new("ftp_server_start_failed", error))?,
            );
            let installed = {
                let store = state
                    .session_store
                    .lock()
                    .map_err(|error| ftp_lock_error("session store lock poisoned", error))?;
                if store.runtime_is_connected(identity) {
                    runtime.roles().server = Some(server.clone());
                    true
                } else {
                    false
                }
            };
            if !installed {
                server.stop_and_wait().await;
                return Err(workspace_closed());
            }
            Ok(())
        }
    }
}

fn install_client(
    state: &AppState,
    identity: &RuntimeIdentity,
    runtime: &Runtime,
    client: Option<Arc<Client>>,
) -> Result<(), AppError> {
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| ftp_lock_error("session store lock poisoned", error))?;
    if !store.runtime_is_connected(identity) {
        return Err(workspace_closed());
    }
    let handle = store
        .get_session_mut(&identity.session_id)
        .ok_or_else(workspace_closed)?;
    let mut roles = runtime.roles();
    if let Some(previous) = roles.client.take() {
        handle.transfer_scheduler.cancel_for_shutdown();
        previous.stop();
    }
    handle.file_transfer = client
        .as_ref()
        .map(|client| client.clone() as Arc<dyn crate::kernel::file_transfer::FileTransfer>);
    roles.client = client;
    Ok(())
}

#[tauri::command]
pub(crate) async fn ftp_list(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: RuntimeId,
    client_id: String,
    remote_path: Option<String>,
) -> Result<client::Listing, AppError> {
    let runtime = runtime(
        &state,
        &RuntimeIdentity {
            session_id,
            runtime_id,
        },
    )?;
    runtime
        .client(&client_id)?
        .list(remote_path)
        .await
        .map_err(|error| AppError::new("ftp_list_failed", error))
}

#[tauri::command]
pub(crate) async fn ftp_mutate(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: RuntimeId,
    client_id: String,
    action: client::Mutation,
) -> Result<(), AppError> {
    let runtime = runtime(
        &state,
        &RuntimeIdentity {
            session_id,
            runtime_id,
        },
    )?;
    let client = runtime.client(&client_id)?;
    let (code, path) = match &action {
        client::Mutation::Mkdir { path } => ("ftp_mkdir_failed", Some(path.clone())),
        client::Mutation::Delete { path, .. } => ("ftp_delete_failed", Some(path.clone())),
    };
    client.mutate(action).await.map_err(|error| {
        let error = AppError::new(code, error);
        match path {
            Some(path) => error.param("path", path),
            None => error,
        }
    })
}

#[tauri::command]
pub(crate) fn ftp_status(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: RuntimeId,
) -> Result<Status, AppError> {
    Ok(runtime(
        &state,
        &RuntimeIdentity {
            session_id,
            runtime_id,
        },
    )?
    .status())
}

#[tauri::command]
pub(crate) async fn ftp_export_certificate(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: RuntimeId,
    path: String,
) -> Result<(), AppError> {
    let runtime = runtime(
        &state,
        &RuntimeIdentity {
            session_id,
            runtime_id,
        },
    )?;
    let certificate = runtime
        .roles()
        .server
        .as_ref()
        .and_then(|server| server.certificate.clone())
        .ok_or_else(|| {
            AppError::new(
                "ftp_certificate_unavailable",
                "There is no FTPS certificate to export",
            )
        })?;
    let path_ref = std::path::Path::new(&path);
    if !path_ref.is_absolute() {
        return Err(AppError::new(
            "ftp_export_path_invalid",
            format!("certificate export path is not absolute: {path}"),
        )
        .param("path", path));
    }
    use tokio::io::AsyncWriteExt;
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path_ref)
        .await
        .map_err(|error| ftp_export_error("open certificate export file failed", &error, &path))?;
    file.write_all(certificate.as_bytes())
        .await
        .map_err(|error| ftp_export_error("write certificate export file failed", &error, &path))
}

fn ftp_export_error(context: &str, error: &std::io::Error, path: &str) -> AppError {
    let code = if error.kind() == std::io::ErrorKind::PermissionDenied {
        PERMISSION_DENIED
    } else {
        "ftp_export_failed"
    };
    AppError::new(code, format!("{context}: {error}")).param("path", path.to_string())
}
