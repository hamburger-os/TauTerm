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
    kernel::{
        plugin_adapter::{SessionAttach, SessionService},
        plugin_runtime::SessionRuntimeRegistry,
        session_store::{
            ContainerSessionCreateOptions, ContainerSessionRuntime, SavedSession, SessionStore,
        },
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

    fn client(&self, id: &str) -> Result<Arc<Client>, String> {
        self.roles()
            .client
            .as_ref()
            .filter(|client| client.id == id)
            .cloned()
            .ok_or_else(|| "FTP client connection has changed".into())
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

fn saved_profiles(saved: &SavedSession) -> Result<Profiles, String> {
    if saved.plugin_id != PLUGIN_ID {
        return Err("This is not an FTP session".into());
    }
    serde_json::from_value(saved.params.clone()).map_err(|error| error.to_string())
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
        prepare: |_, id, params| {
            let (server, password) = server_input(params)?;
            let mut secrets = Secrets::default();
            secrets.configure_server(&server, password.as_deref().map(String::as_str))?;
            *params = serde_json::to_value(Profiles {
                client: None,
                server: Some(server),
            })
            .map_err(|error| error.to_string())?;
            let id = id.to_owned();
            Ok(PreparedSessionConfig::with_commit(move |store| {
                secrets.save(store, &id)
            }))
        },
        default_name: Some(|params, _| {
            let root = params["server"]["root"].as_str().unwrap_or_default();
            let directory = std::path::Path::new(root)
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(root);
            Ok(format!("FTP @ {directory}"))
        }),
        sanitize_saved: Some(|saved| {
            let params =
                serde_json::to_value(saved_profiles(saved)?).map_err(|error| error.to_string())?;
            let changed = saved.params != params;
            saved.params = params;
            Ok(changed)
        }),
        delete: Some(|store, saved| {
            if saved_profiles(saved)?.uses_credentials() || store.status().native_available {
                credentials::delete(store, &saved.id)?;
            }
            Ok(())
        }),
    }
}

#[tauri::command]
pub(crate) async fn ftp_save_client(
    app: AppHandle,
    session_id: String,
    config: Value,
    password: Option<String>,
) -> Result<Profiles, String> {
    let password = password
        .filter(|value| !value.is_empty())
        .map(Zeroizing::new);
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(password) = &password {
            credentials::validate_password(password)?;
        }
        let state = app.state::<AppState>();
        let store = &state.credential_store;
        let id = session_id.as_str();
        SessionStore::update_saved_config(&app, id, |saved| {
            let mut profiles = saved_profiles(saved)?;
            let mut secrets = if profiles.uses_credentials() {
                Secrets::load(store, &session_id)?
            } else {
                Secrets::default()
            };
            let password = password.as_ref().map(|value| value.as_str());
            let config: ClientConfig =
                serde_json::from_value(config).map_err(|error| error.to_string())?;
            config.validate()?;
            let changed = secrets.configure_client(&config, password)?;
            profiles.client = Some(config);
            saved.params = serde_json::to_value(&profiles).map_err(|error| error.to_string())?;
            Ok((profiles, move || {
                if changed {
                    secrets.save(store, id)?;
                }
                Ok(())
            }))
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn ftp_save_server_config(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    name: String,
    mut params: Value,
) -> Result<Profiles, String> {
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
            return Err("Stop the FTP server before changing its configuration".into());
        }
        Some(guard)
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        let (server, password) = server_input(&mut params)?;
        let state = app.state::<AppState>();
        let store = &state.credential_store;
        let session_store = &state.session_store;
        let id = session_id.as_str();
        SessionStore::update_saved_config(&app, id, |saved| {
            let mut profiles = saved_profiles(saved)?;
            let mut secrets = if profiles.uses_credentials() {
                Secrets::load(store, id)?
            } else {
                Secrets::default()
            };
            let changed =
                secrets.configure_server(&server, password.as_deref().map(String::as_str))?;
            profiles.server = Some(server);
            saved.name.clone_from(&name);
            saved.params = serde_json::to_value(&profiles).map_err(|error| error.to_string())?;
            Ok((profiles, move || {
                if changed {
                    secrets.save(store, id)?;
                }
                if let Ok(mut runtime_store) = session_store.lock() {
                    if runtime_store.get_session(id).is_some() {
                        runtime_store.rename_session(id, &name)?;
                    }
                }
                Ok(())
            }))
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(super) fn session_connector(
    app: AppHandle,
    request: ConnectSessionRequest,
) -> SessionConnectFuture {
    Box::pin(async move {
        let id = request
            .session_id
            .ok_or("Create the FTP session before opening its workspace")?;
        let (name, profiles) = tauri::async_runtime::spawn_blocking({
            let app = app.clone();
            let id = id.clone();
            move || {
                SessionStore::read_saved_config(&app, &id, |saved| {
                    Ok((saved.name.clone(), saved_profiles(saved)?))
                })
            }
        })
        .await
        .map_err(|error| error.to_string())??;
        let state = app.state::<AppState>();
        let params = serde_json::to_value(profiles).map_err(|error| error.to_string())?;
        let runtime = Arc::new(Runtime::default());
        let registry = state.plugin::<FtpPlugin>(PLUGIN_ID).runtimes.clone();
        let identity = state
            .session_store
            .lock()
            .map_err(|error| error.to_string())?
            .create_container_session(
                ContainerSessionCreateOptions {
                    id_override: Some(id),
                    name: name.clone(),
                    plugin_id: PLUGIN_ID.into(),
                    endpoint: String::new(),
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
            )?;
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

fn runtime(state: &AppState, identity: &RuntimeIdentity) -> Result<Arc<Runtime>, String> {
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
) -> Result<StartProfile, String> {
    tauri::async_runtime::spawn_blocking(move || {
        SessionStore::read_saved_config(&app, &session_id, |saved| {
            let profiles = saved_profiles(saved)?;
            let state = app.state::<AppState>();
            match role {
                Role::Client => {
                    let config = profiles.client.ok_or("Configure the FTP client first")?;
                    config.validate()?;
                    let password = if config.anonymous {
                        Zeroizing::default()
                    } else {
                        Secrets::load(&state.credential_store, &session_id)?
                            .client_password(&config)?
                    };
                    Ok(StartProfile::Client(config, password))
                }
                Role::Server => {
                    let config = profiles.server.ok_or("Configure the FTP server first")?;
                    config.validate()?;
                    let (verifier, certificate) =
                        Secrets::load(&state.credential_store, &session_id)?
                            .server_material(&config)?;
                    Ok(StartProfile::Server(config, verifier, certificate))
                }
            }
        })
    })
    .await
    .map_err(|error| error.to_string())?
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
) -> Result<(), String> {
    let identity = RuntimeIdentity {
        session_id,
        runtime_id,
    };
    let runtime = runtime(&state, &identity)?;
    let _operation = runtime.operation(role).lock().await;
    if runtime.closed.is_cancelled() {
        return Err("FTP workspace closed".into());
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
                return Err("FTP workspace closed".into());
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
) -> Result<(), String> {
    match profile {
        StartProfile::Client(config, password) => {
            let client = tokio::select! {
                biased;
                _ = runtime.closed.cancelled() => return Err("FTP workspace closed".into()),
                client = Client::connect(config, password, Arc::downgrade(runtime)) => client?,
            };
            install_client(state, identity, runtime, Some(Arc::new(client)))
        }
        StartProfile::Server(config, verifier, certificate) => {
            let server = Arc::new(Server::start(config, verifier, certificate).await?);
            let installed = {
                let store = state
                    .session_store
                    .lock()
                    .map_err(|error| error.to_string())?;
                if store.runtime_is_connected(identity) {
                    runtime.roles().server = Some(server.clone());
                    true
                } else {
                    false
                }
            };
            if !installed {
                server.stop_and_wait().await;
                return Err("FTP workspace closed".into());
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
) -> Result<(), String> {
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| error.to_string())?;
    if !store.runtime_is_connected(identity) {
        return Err("FTP workspace closed".into());
    }
    let handle = store
        .get_session_mut(&identity.session_id)
        .ok_or("FTP workspace closed")?;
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
) -> Result<client::Listing, String> {
    runtime(
        &state,
        &RuntimeIdentity {
            session_id,
            runtime_id,
        },
    )?
    .client(&client_id)?
    .list(remote_path)
    .await
}

#[tauri::command]
pub(crate) async fn ftp_mutate(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: RuntimeId,
    client_id: String,
    action: client::Mutation,
) -> Result<(), String> {
    runtime(
        &state,
        &RuntimeIdentity {
            session_id,
            runtime_id,
        },
    )?
    .client(&client_id)?
    .mutate(action)
    .await
}

#[tauri::command]
pub(crate) fn ftp_status(
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: RuntimeId,
) -> Result<Status, String> {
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
) -> Result<(), String> {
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
        .ok_or("There is no FTPS certificate to export")?;
    let path = std::path::Path::new(&path);
    if !path.is_absolute() {
        return Err("Select an absolute certificate export path".into());
    }
    use tokio::io::AsyncWriteExt;
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .await
        .map_err(|error| error.to_string())?;
    file.write_all(certificate.as_bytes())
        .await
        .map_err(|error| error.to_string())
}
