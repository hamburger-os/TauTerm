//! Session Library command layer.
//!
//! The SQLite [`SessionLibrary`] is the single durable owner of saved sessions, folders, tags and
//! plugin definitions. This module is the only place that maps its structured errors into the IPC
//! [`AppError`] envelope, publishes `session-library-changed` commits and coordinates the two
//! cross-store steps around a library write:
//!
//! * plugin credential preparation/commit (secrets live only in `CredentialStore`, the library
//!   row keeps a plugin-owned reference); a failed commit rolls the library write back on a best
//!   effort basis and reports the combined failure;
//! * runtime bookkeeping in `SessionStore` (detaching deleted assets, display-name sync, marking a
//!   real successful connection as used). Runtime instances are never connected or disconnected by
//!   an asset edit.
//!
//! Every command emits at most one `session-library-changed` event for its own committed library
//! transaction. Multi-step flows (import) publish a single final event carrying the authoritative
//! snapshot and `resyncRequired: true`; intermediate library commits are never emitted.
//!
//! Wire notes: the frontend `SessionDraft`/`SessionUpdateDraft`/`SessionDraftPatch` DTOs are
//! camelCase; `TabInfo` keeps its existing camelCase fields and adds explicitly snake_case
//! `saved_session_id` and `definition_revision`.

use std::collections::{HashMap, HashSet};
use std::sync::MutexGuard;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

use crate::app_error::AppError;
use crate::kernel::session_library::{
    DefinitionRecord, DuplicateOptions, ExportSessionRecord, Folder, FolderDeletion, LibraryChange,
    LibrarySnapshot, SessionConfigUpdate, SessionDetail, SessionInput, SessionLibrary,
    SessionLibraryError, SessionOptions, SessionPatch, SessionSummary, Tag, TemplateRecord,
};
#[cfg(test)]
use crate::kernel::session_store::InstanceSource;
use crate::kernel::session_store::{SessionState, SessionStore};
use crate::plugin_application::{
    validate_session_asset, ConnectSessionRequest, PreparedSessionConfig, ProjectedSessionAsset,
    SessionConfigHandler, SessionConfigServices, SessionConnectHandler,
};
use crate::security::credential_ref::accounts_in;
use crate::security::credential_ref::CredentialRef;
use crate::session::RuntimeId;
use crate::AppState;
use ts_rs::TS;

/// Subdirectory of the application data directory that owns the SQLite database and its WAL
/// sidecars.
const SESSION_LIBRARY_SUBDIR: &str = "library";
/// Fixed data-directory layout owned by the command layer: the SQLite database lives under
/// `<app data>/library/`. The application identifier keeps dev/e2e/prod roots isolated.
pub(crate) fn library_db_path(app_data_dir: &std::path::Path) -> std::path::PathBuf {
    app_data_dir
        .join(SESSION_LIBRARY_SUBDIR)
        .join(crate::kernel::session_library::SESSION_LIBRARY_DB_FILE_NAME)
}

/// Offload blocking Session Library SQLite, filesystem and keyring work onto Tauri's blocking
/// thread pool so async Tauri commands never starve Tokio worker threads.
async fn run_library_blocking<T, F>(app: AppHandle, work: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce(&AppHandle, &AppState) -> Result<T, AppError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        work(&app, &state)
    })
    .await
    .map_err(|error| AppError::internal(format!("session library worker panicked: {error}")))?
}

/// Serialize credential staging/retirement with the orphan sweep. Staging writes a generation
/// before the SQLite row that references it is committed; a sweep racing that window used to
/// classify the new generation as an orphan and delete it, leaving the committed asset pointing
/// at a missing secret. Holding this lock across stage → commit → retirement (and across one full
/// sweep) closes that window without changing the database's optimistic-concurrency rules.
fn lock_credential_coordination(state: &AppState) -> Result<MutexGuard<'_, ()>, AppError> {
    state.credential_coordination.lock().map_err(|error| {
        AppError::internal(format!("credential coordination lock poisoned: {error}"))
    })
}

// ---------------------------------------------------------------------------
// Error and event plumbing
// ---------------------------------------------------------------------------

/// Map a structured library error into the IPC envelope with its stable `session_library_*` code.
pub(crate) fn library_error(error: SessionLibraryError) -> AppError {
    let code = error.code();
    let mut detail = error.detail().to_string();
    if let Some(path) = error.path() {
        detail = format!("{detail} ({})", path.display());
    }
    AppError::new(code, detail)
}

/// `session-library-changed` payload. Identical to [`LibraryChange`] for ordinary commits plus an
/// optional embedded authoritative snapshot for resync-style commits (import apply).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LibraryChangeEvent {
    sequence: u64,
    kind: String,
    upserted_sessions: Vec<SessionSummary>,
    removed_session_ids: Vec<String>,
    upserted_folders: Vec<Folder>,
    removed_folder_ids: Vec<String>,
    upserted_tags: Vec<Tag>,
    removed_tag_ids: Vec<String>,
    resync_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot: Option<LibrarySnapshot>,
}

impl LibraryChangeEvent {
    fn from_change(change: LibraryChange) -> Self {
        Self {
            sequence: change.sequence,
            kind: change.kind,
            upserted_sessions: change.upserted_sessions,
            removed_session_ids: change.removed_session_ids,
            upserted_folders: change.upserted_folders,
            removed_folder_ids: change.removed_folder_ids,
            upserted_tags: change.upserted_tags,
            removed_tag_ids: change.removed_tag_ids,
            resync_required: change.resync_required,
            snapshot: None,
        }
    }
}

fn emit_library_event(app: &AppHandle, payload: &LibraryChangeEvent) -> Result<(), AppError> {
    app.emit("session-library-changed", payload)
        .map_err(|error| {
            AppError::new(
                "session_event_emit_failed",
                format!("emit session-library-changed failed: {error}"),
            )
        })
}

/// Publish one committed library delta.
pub(crate) fn emit_library_change(app: &AppHandle, change: LibraryChange) -> Result<(), AppError> {
    emit_library_event(app, &LibraryChangeEvent::from_change(change))
}

/// Publish the single final event of a multi-step transaction (import apply) together with the
/// authoritative snapshot; the reducer replaces its catalog state with that snapshot. Intermediate
/// library commits of the same command are never emitted individually.
fn emit_resync(app: &AppHandle, kind: &str) -> Result<(), AppError> {
    let snapshot = app
        .state::<AppState>()
        .session_library
        .snapshot()
        .map_err(library_error)?;
    let event = LibraryChangeEvent {
        sequence: snapshot.sequence,
        kind: kind.to_string(),
        upserted_sessions: Vec::new(),
        removed_session_ids: Vec::new(),
        upserted_folders: Vec::new(),
        removed_folder_ids: Vec::new(),
        upserted_tags: Vec::new(),
        removed_tag_ids: Vec::new(),
        resync_required: true,
        snapshot: Some(snapshot),
    };
    emit_library_event(app, &event)
}

fn log_post_commit_emission_failure(context: &str, error: &AppError) {
    log::warn!(
        "{context}: 会话库写入已提交，但发布变更事件失败；客户端将按序列缺口重新同步: {}",
        error.detail
    );
}

/// Run one post-commit publication step and always return the already-committed result.
///
/// Once the SQLite transaction has committed, a failed `session-library-changed` emission (or
/// resync snapshot read) must never turn the command into an error: the write is authoritative,
/// the caller needs its result (for example reset's `backup_path`), and the client converges from
/// the next snapshot/sequence gap. Failures are logged for diagnostics.
fn publish_after_commit<T>(
    committed: T,
    context: &str,
    publish: impl FnOnce() -> Result<(), AppError>,
) -> T {
    if let Err(error) = publish() {
        log_post_commit_emission_failure(context, &error);
    }
    committed
}

/// Publish a committed ordinary delta; emission failure is logged and never fails the command.
fn emit_committed_change(app: &AppHandle, change: LibraryChange) {
    publish_after_commit((), "会话库变更", || emit_library_change(app, change));
}

/// Update the in-memory display name for every live instance bound to an asset.
/// Frontend workspace views derive renamed asset names directly from `session-library-changed`.
fn sync_linked_instance_names(_app: &AppHandle, state: &AppState, asset_id: &str, new_name: &str) {
    let mut store = match state.session_store.lock() {
        Ok(store) => store,
        Err(error) => {
            log::warn!(
                "会话已提交名称，但无法同步运行实例显示名（session store 锁已中毒）: {error}"
            );
            return;
        }
    };
    let _ = store.rename_instances_for_saved(asset_id, new_name);
}

// ---------------------------------------------------------------------------
// Credential coordination helpers
// ---------------------------------------------------------------------------

fn cleanup_credentials_for_detail(state: &AppState, detail: &SessionDetail) {
    // Explicit asset deletion/reset is a revocation, not ordinary rotation or orphan cleanup:
    // it intentionally removes every generation owned by this asset, including a generation that
    // an in-flight connect pinned. A connect that has not hydrated its secret yet then fails with
    // a missing-credential error. A connect that already copied the secret into connector memory
    // cannot be retroactively revoked: per the existing delete semantics (D08/D29) it may finish
    // as a temporary instance with no saved-asset link, and the deleted reference can never be
    // used for reconnect. Rotation, replacement and the orphan sweep continue to honor captured
    // handles and in-flight pins.
    let Some(handler) = state
        .plugins
        .contribution_by_str::<SessionConfigHandler>(&detail.summary.plugin_id)
    else {
        return;
    };
    let Some(delete) = handler.delete else {
        return;
    };
    if let Err(error) = delete(&state.credential_store, detail) {
        // The asset row is already gone; orphan cleanup is best-effort and must not resurrect it
        // or make the delete command look unsuccessful. The failure stays visible in logs.
        log::warn!(
            "删除已保存会话 {} 的凭据引用失败（资产已删除）: {}",
            detail.summary.id.as_str(),
            error
        );
    }
}

/// Retire credential generations that the old row referenced after a same-asset Replace.
///
/// Replace is a content update of a live asset, not deletion: a connected or disconnected retained
/// handle may still need its captured generation for original-target retry (D23/D58), and an
/// in-flight connect may have pinned it. Only unreferenced old generations are removed; the
/// startup/unlock orphan sweep handles anything left behind later.
fn retire_replaced_credentials(state: &AppState, detail: &SessionDetail) {
    for account in accounts_in(&detail.params) {
        let in_use = state
            .session_store
            .lock()
            .map(|store| store.credential_reference_in_use(&account))
            .unwrap_or(true);
        if in_use {
            continue;
        }
        if let Err(error) = state.credential_store.delete_credential(&account) {
            if !matches!(
                error,
                crate::security::credential_store::CredentialStoreError::NotFound(_)
            ) {
                log::warn!(
                    "回收被替换资产 {} 的旧凭据引用 {account} 失败: {error}",
                    detail.summary.id
                );
            }
        }
    }
}

fn value_references_account(value: &Value, account: &str) -> bool {
    match value {
        Value::String(text) => text == account,
        Value::Array(items) => items
            .iter()
            .any(|item| value_references_account(item, account)),
        Value::Object(object) => object
            .values()
            .any(|item| value_references_account(item, account)),
        _ => false,
    }
}

/// Remove host-owned session credential generations left by an interrupted write/crash.
/// Only accounts that parse as typed host references are considered; an account is orphaned when
/// its asset no longer exists, no longer belongs to the reference's plugin, or no longer
/// references the account from persisted params/definition. Unrelated credentials are never
/// touched. Called at startup and again after the fallback vault is unlocked (it may have been
/// unreadable at startup).
pub(crate) fn sweep_orphan_credentials(state: &AppState) {
    let _coordination = match state.credential_coordination.lock() {
        Ok(guard) => guard,
        Err(error) => {
            log::warn!("跳过孤儿凭据清理（凭据协调锁不可用）: {error}");
            return;
        }
    };
    let entries = match state.credential_store.list_credentials() {
        Ok(entries) => entries,
        Err(error) => {
            log::warn!("跳过启动孤儿凭据清理（凭据存储不可枚举）: {error}");
            return;
        }
    };
    let mut removed = 0usize;
    for entry in entries {
        let Some(reference) = CredentialRef::parse(&entry.account) else {
            continue;
        };
        // Sweeping also runs after a fallback-vault unlock while the app is already in use.
        // Captured disconnected handles and in-flight connect pins may legitimately retain an
        // older generation that no persisted row references; never collect those.
        let in_runtime = state
            .session_store
            .lock()
            .map(|store| store.credential_reference_in_use(&entry.account))
            .unwrap_or(true);
        if in_runtime {
            continue;
        }
        let orphan = match state.session_library.get_session(&reference.asset_id) {
            Ok(detail) => {
                detail.summary.plugin_id != reference.plugin_id
                    || (!value_references_account(&detail.params, &entry.account)
                        && !value_references_account(
                            &state
                                .session_library
                                .get_definition(&reference.asset_id)
                                .map(|record| record.definition)
                                .unwrap_or(Value::Null),
                            &entry.account,
                        ))
            }
            Err(SessionLibraryError::NotFound { .. }) => true,
            Err(error) => {
                log::warn!(
                    "跳过凭据 {} 的孤儿判定（会话库不可读）: {error}",
                    entry.account
                );
                continue;
            }
        };
        if !orphan {
            continue;
        }
        match state.credential_store.delete_credential(&entry.account) {
            Ok(()) => removed += 1,
            Err(crate::security::credential_store::CredentialStoreError::NotFound(_)) => {}
            Err(error) => {
                log::warn!("回收孤儿凭据 {} 失败: {error}", entry.account);
            }
        }
    }
    if removed > 0 {
        log::info!("已回收 {removed} 条孤儿凭据记录");
    }
}

/// Fail-closed save validation shared by create, update and import. Unknown plugins and
/// unregistered policies are rejected instead of silently accepting an unusable asset.
fn validate_saved_asset(
    state: &AppState,
    plugin_id: &str,
    params: &Value,
    definition: &Value,
) -> Result<(), AppError> {
    let handler = state
        .plugins
        .contribution_by_str::<SessionConfigHandler>(plugin_id);
    validate_session_asset(plugin_id, handler.as_deref(), params, definition)
        .map_err(|detail| AppError::new("session_config_invalid", detail))
}

fn validate_definition_for_plugin(
    state: &AppState,
    plugin_id: &str,
    definition: &Value,
) -> Result<(), AppError> {
    let Some(handler) = state
        .plugins
        .contribution_by_str::<SessionConfigHandler>(plugin_id)
    else {
        return Err(AppError::new(
            "session_config_invalid",
            format!("plugin '{plugin_id}' does not declare an engineering definition policy"),
        ));
    };
    match handler.validate_definition {
        Some(validate) => {
            validate(definition).map_err(|detail| AppError::new("session_config_invalid", detail))
        }
        None => Err(AppError::new(
            "session_config_invalid",
            format!("plugin '{plugin_id}' does not store an engineering definition"),
        )),
    }
}

fn prepare_draft_params(
    state: &AppState,
    plugin_id: &str,
    asset_id: &str,
    params: &mut Value,
    previous: Option<&SessionDetail>,
) -> Result<PreparedSessionConfig, AppError> {
    let services = SessionConfigServices {
        credential_store: &state.credential_store,
        previous,
    };
    let map_error = |detail: String| AppError::new("session_config_prepare_failed", detail);
    match state
        .plugins
        .contribution_by_str::<SessionConfigHandler>(plugin_id)
    {
        Some(handler) => (handler.prepare)(&services, asset_id, params).map_err(map_error),
        None => Err(AppError::new(
            "session_config_invalid",
            format!("plugin '{plugin_id}' does not declare a session asset policy"),
        )),
    }
}

fn resolve_session_name(
    state: &AppState,
    plugin_id: &str,
    requested: Option<&str>,
    params: &Value,
    endpoint: &str,
) -> Result<String, AppError> {
    if let Some(name) = requested.filter(|value| !value.trim().is_empty()) {
        return Ok(name.to_string());
    }
    if let Some(handler) = state
        .plugins
        .contribution_by_str::<SessionConfigHandler>(plugin_id)
    {
        if let Some(default_name) = handler.default_name {
            return default_name(params, endpoint)
                .map_err(|detail| AppError::new("session_config_invalid", detail));
        }
    }
    Ok(format!("{plugin_id} @ {endpoint}"))
}

fn project_asset_for_policy(
    state: &AppState,
    plugin_id: &str,
    params: &Value,
    definition: &Value,
) -> Result<ProjectedSessionAsset, AppError> {
    <AppState as ImportEnvironment>::project_asset(state, plugin_id, params, definition)
        .map_err(|detail| AppError::new("session_config_invalid", detail))
}

/// Commit a connection-config update and then its plugin credential step.
///
/// `previous` is the detail the update was based on (`update.expected_revision` must match it).
/// New credential material is staged before the database commit and the database remains the
/// authority; a staging failure aborts the write, while a post-commit retirement failure is only a
/// logged cleanup warning. The asset's plugin identity is immutable, so no in-place plugin switch
/// or old-plugin detach happens here.
/// Runtime instances are never connected/disconnected; only display names of instances linked to
/// the asset follow a committed name change.
pub(crate) fn commit_config_update(
    app: &AppHandle,
    state: &AppState,
    update: SessionConfigUpdate,
    previous: &SessionDetail,
    mut prepared: PreparedSessionConfig,
) -> Result<SessionDetail, AppError> {
    let coordination = lock_credential_coordination(state)?;
    let asset_id = update.id.clone();
    let updated_name = update.name.clone();
    if let Err(error) = prepared.stage(&state.credential_store) {
        prepared.abort(&state.credential_store);
        return Err(AppError::new(
            "session_library_credential_commit_failed",
            format!("credential staging failed: {error}"),
        ));
    }
    let commit_result = match state.session_library.update_session_config(update) {
        Ok(commit) => commit,
        Err(error) => {
            prepared.abort(&state.credential_store);
            return Err(library_error(error));
        }
    };
    let new_detail = commit_result.value;
    let update_change = commit_result.change;

    if let Err(error) = prepared.commit(&state.credential_store, &state.session_store) {
        log::warn!("配置已提交，但旧凭据引用回收失败（将由启动清理重试）: {error}");
    }
    // The new generation is now referenced by the committed row (or was rolled back); the
    // post-commit retirement has finished. A waiting sweep may inspect the library again.
    drop(coordination);

    if previous.summary.name != new_detail.summary.name {
        sync_linked_instance_names(app, state, &asset_id, &updated_name);
    }
    emit_committed_change(app, update_change);
    Ok(new_detail)
}

/// Resolve a runtime SessionId (preferred) or a saved asset id to the library asset id.
/// Temporary instances have no asset and return `session_not_saved`.
pub(crate) fn resolve_asset_id_for_session(
    state: &AppState,
    session_or_asset_id: &str,
) -> Result<String, AppError> {
    {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        if let Some(handle) = store.get_session(session_or_asset_id) {
            return handle.saved_session_id.clone().ok_or_else(|| {
                AppError::new(
                    "session_not_saved",
                    "this runtime instance is temporary and has no saved library asset",
                )
            });
        }
    }
    match state.session_library.get_session(session_or_asset_id) {
        Ok(_) => Ok(session_or_asset_id.to_string()),
        Err(SessionLibraryError::NotFound { .. }) => Err(AppError::new(
            "session_not_found",
            format!("session or saved asset not found: {session_or_asset_id}"),
        )),
        Err(error) => Err(library_error(error)),
    }
}

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct SessionDraftRequest {
    #[serde(default)]
    #[ts(optional, type = "string | null")]
    pub(crate) name: Option<String>,
    pub(crate) plugin_id: String,
    pub(crate) endpoint: String,
    #[ts(type = "Record<string, unknown>")]
    pub(crate) params: Value,
    #[serde(default)]
    pub(crate) transfer_enabled: bool,
    #[serde(default)]
    #[ts(optional, type = "string | null")]
    pub(crate) transfer_protocol: Option<String>,
    #[serde(default)]
    pub(crate) send_bar_enabled: bool,
    /// Optional durable definition supplied by a save-as flow. Ordinary frontend drafts omit it;
    /// legacy definition fields inside `params` are rejected by plugin validation.
    #[serde(default)]
    #[ts(optional, type = "unknown")]
    pub(crate) definition: Option<Value>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct SessionUpdateDraftRequest {
    pub(crate) saved_session_id: String,
    #[ts(type = "number")]
    pub(crate) expected_revision: u64,
    #[serde(default)]
    #[ts(optional, type = "string | null")]
    pub(crate) name: Option<String>,
    pub(crate) plugin_id: String,
    pub(crate) endpoint: String,
    #[ts(type = "Record<string, unknown>")]
    pub(crate) params: Value,
    #[serde(default)]
    pub(crate) transfer_enabled: bool,
    #[serde(default)]
    #[ts(optional, type = "string | null")]
    pub(crate) transfer_protocol: Option<String>,
    #[serde(default)]
    pub(crate) send_bar_enabled: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct DeleteSessionResult {
    pub(crate) saved_session_id: String,
    pub(crate) detached_session_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct BatchDeleteResult {
    pub(crate) deleted_ids: Vec<String>,
    pub(crate) detached_session_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct DeleteFolderResult {
    pub(crate) deleted_folder_ids: Vec<String>,
    pub(crate) detached_session_ids: Vec<String>,
    pub(crate) moved_session_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct DeleteTagResult {
    pub(crate) deleted_tag_id: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct TemplateDeleteResult {
    pub(crate) template_id: String,
}

/// `BatchUpdatePatch` wire shape. `folderId` distinguishes "absent" (keep folder) from explicit
/// `null` (move to library root), so it is captured as a double option with a custom deserializer.
#[derive(Debug, Clone, Default, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct BatchUpdatePatchRequest {
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[ts(optional, type = "string | null")]
    pub(crate) folder_id: Option<Option<String>>,
    #[ts(optional)]
    pub(crate) favorite: Option<bool>,
    #[ts(optional)]
    pub(crate) add_tags: Option<Vec<String>>,
    #[ts(optional)]
    pub(crate) remove_tags: Option<Vec<String>>,
    #[ts(optional)]
    pub(crate) transfer_enabled: Option<bool>,
    #[ts(optional)]
    pub(crate) send_bar_enabled: Option<bool>,
}

fn deserialize_double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

impl BatchUpdatePatchRequest {
    fn into_session_patch(self) -> (SessionPatch, bool) {
        let has_fields = self.folder_id.is_some()
            || self.favorite.is_some()
            || self.add_tags.as_ref().is_some_and(|tags| !tags.is_empty())
            || self
                .remove_tags
                .as_ref()
                .is_some_and(|tags| !tags.is_empty())
            || self.transfer_enabled.is_some()
            || self.send_bar_enabled.is_some();
        (
            SessionPatch {
                folder_set: self.folder_id.is_some(),
                folder_id: self.folder_id.flatten(),
                favorite: self.favorite,
                name: None,
                add_tags: self.add_tags.unwrap_or_default(),
                remove_tags: self.remove_tags.unwrap_or_default(),
                transfer_enabled: self.transfer_enabled,
                send_bar_enabled: self.send_bar_enabled,
            },
            has_fields,
        )
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct BatchConnectPlanItem {
    pub(crate) saved_session_id: String,
    pub(crate) name: String,
    #[ts(type = "'executable' | 'already_open' | 'over_capacity' | 'not_found' | 'invalid'")]
    pub(crate) status: &'static str,
    pub(crate) reason: Option<&'static str>,
    pub(crate) existing_session_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct BatchConnectPlan {
    pub(crate) capacity: usize,
    pub(crate) active_roots: usize,
    pub(crate) slots: usize,
    pub(crate) duplicate_target_ids: Vec<String>,
    pub(crate) items: Vec<BatchConnectPlanItem>,
}

#[derive(Debug, Clone, Serialize, PartialEq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct SessionDefinitionState {
    pub(crate) saved_session_id: Option<String>,
    #[ts(type = "unknown")]
    pub(crate) definition: Value,
    #[ts(type = "number")]
    pub(crate) revision: u64,
    pub(crate) persisted: bool,
}

// ---------------------------------------------------------------------------
// Shared helpers for plugin and host definition commands
// ---------------------------------------------------------------------------

/// Read the engineering definition an instance should edit.
///
/// The Session Library row is the single editing authority for a saved asset: the runtime
/// handle's `(definition, revision)` is only a read-only execution/retry snapshot and is aligned
/// to the library row here, so the editor's next CAS write starts from the revision it just read.
/// Temporary instances, assets deleted concurrently and handles whose asset now belongs to a
/// different plugin keep their in-memory snapshot only; stale bindings are detached so the
/// instance can never adopt or write another plugin's definition. Returns `None` when no runtime
/// instance owns `session_id`.
pub(crate) fn sync_instance_definition(
    state: &AppState,
    session_id: &str,
) -> Result<Option<SessionDefinitionState>, AppError> {
    let snapshot = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let Some((instance_definition, instance_revision)) = store.instance_definition(session_id)
        else {
            return Ok(None);
        };
        let Some(plugin_id) = store.instance_plugin_id(session_id) else {
            return Ok(None);
        };
        let Some(asset_id) = store.instance_saved_session_id(session_id) else {
            return Ok(Some(SessionDefinitionState {
                saved_session_id: None,
                definition: instance_definition,
                revision: instance_revision,
                persisted: false,
            }));
        };
        (instance_definition, instance_revision, plugin_id, asset_id)
    };
    let (instance_definition, instance_revision, plugin_id, asset_id) = snapshot;
    let temporary_state = || SessionDefinitionState {
        saved_session_id: None,
        definition: instance_definition.clone(),
        revision: instance_revision,
        persisted: false,
    };
    let detail = match state.session_library.get_session(&asset_id) {
        Ok(detail) => detail,
        Err(SessionLibraryError::NotFound { .. }) => {
            if let Ok(mut store) = state.session_store.lock() {
                store.detach_saved_session(&asset_id);
            }
            return Ok(Some(temporary_state()));
        }
        Err(error) => return Err(library_error(error)),
    };
    if detail.summary.plugin_id != plugin_id {
        if let Ok(mut store) = state.session_store.lock() {
            store.detach_saved_session(&asset_id);
        }
        return Ok(Some(temporary_state()));
    }
    let record = match state.session_library.get_definition(&asset_id) {
        Ok(record) => record,
        Err(SessionLibraryError::NotFound { .. }) => {
            if let Ok(mut store) = state.session_store.lock() {
                store.detach_saved_session(&asset_id);
            }
            return Ok(Some(temporary_state()));
        }
        Err(error) => return Err(library_error(error)),
    };
    // Align handle snapshot under a short lock only if it still points at the same asset.
    if instance_revision != record.revision || instance_definition != record.definition {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        if store.instance_saved_session_id(session_id).as_deref() == Some(asset_id.as_str()) {
            store
                .set_instance_definition(session_id, record.definition.clone(), record.revision)
                .map_err(|detail| AppError::new("session_not_found", detail))?;
        }
    }
    Ok(Some(SessionDefinitionState {
        saved_session_id: Some(asset_id),
        definition: record.definition,
        revision: record.revision,
        persisted: true,
    }))
}

/// Synchronous test helper sharing the same saved-asset alignment rules.
#[cfg(test)]
fn sync_instance_definition_in(
    store: &mut SessionStore,
    library: &SessionLibrary,
    session_id: &str,
) -> Result<Option<SessionDefinitionState>, AppError> {
    let Some((instance_definition, instance_revision)) = store.instance_definition(session_id)
    else {
        return Ok(None);
    };
    let Some(plugin_id) = store.instance_plugin_id(session_id) else {
        return Ok(None);
    };
    let Some(asset_id) = store.instance_saved_session_id(session_id) else {
        return Ok(Some(SessionDefinitionState {
            saved_session_id: None,
            definition: instance_definition,
            revision: instance_revision,
            persisted: false,
        }));
    };
    let temporary_state = || SessionDefinitionState {
        saved_session_id: None,
        definition: instance_definition.clone(),
        revision: instance_revision,
        persisted: false,
    };
    let detail = match library.get_session(&asset_id) {
        Ok(detail) => detail,
        Err(SessionLibraryError::NotFound { .. }) => {
            // Deleted without the detach having reached this store yet: the instance keeps its
            // captured snapshot as a temporary instance and never adopts or recreates a row.
            store.detach_saved_session(&asset_id);
            return Ok(Some(temporary_state()));
        }
        Err(error) => return Err(library_error(error)),
    };
    if detail.summary.plugin_id != plugin_id {
        // Plugin immutability: an asset that now belongs to another plugin must never feed this
        // instance's working copy. Detach stale bindings so the instance continues in memory only.
        store.detach_saved_session(&asset_id);
        return Ok(Some(temporary_state()));
    }
    let record = match library.get_definition(&asset_id) {
        Ok(record) => record,
        Err(SessionLibraryError::NotFound { .. }) => {
            store.detach_saved_session(&asset_id);
            return Ok(Some(temporary_state()));
        }
        Err(error) => return Err(library_error(error)),
    };
    // The handle snapshot may lag behind another instance's commit; align it so the editor's
    // next write is a CAS against the revision it actually read.
    if instance_revision != record.revision || instance_definition != record.definition {
        store
            .set_instance_definition(session_id, record.definition.clone(), record.revision)
            .map_err(|detail| AppError::new("session_not_found", detail))?;
    }
    Ok(Some(SessionDefinitionState {
        saved_session_id: Some(asset_id),
        definition: record.definition,
        revision: record.revision,
        persisted: true,
    }))
}

#[cfg(test)]
#[derive(Debug)]
pub(crate) struct DefinitionWriteOutcome {
    pub(crate) state: SessionDefinitionState,
    pub(crate) change: Option<LibraryChange>,
}

fn is_noop_library_change(change: &LibraryChange) -> bool {
    !change.resync_required
        && change.upserted_sessions.is_empty()
        && change.removed_session_ids.is_empty()
        && change.upserted_folders.is_empty()
        && change.removed_folder_ids.is_empty()
        && change.upserted_tags.is_empty()
        && change.removed_tag_ids.is_empty()
}

/// The single definition write path used by every plugin command (TRDP workspace, Modbus
/// watch/server).
///
/// The caller holds the session-store lock for the whole operation, so a reconnect cannot slip
/// between the checks and the commit. In order, this verifies (1) the exact `(SessionId,
/// RuntimeId)` generation is current, (2) the payload passes the owning plugin's definition
/// validation, (3) a saved instance's asset still exists and still belongs to the same plugin
/// (plugin immutability), and (4) the library row is updated with an explicit
/// `expected_revision` compare-and-swap. Only the committing instance's handle snapshot and
/// revision are aligned; other instances keep their own working copy until they explicitly reload.
/// Temporary instances, and assets deleted concurrently, only update the handle's in-memory
/// snapshot (still guarded by the expected handle revision) and never create or resurrect a row.
#[cfg(test)]
fn write_instance_definition<F>(
    store: &mut SessionStore,
    library: &SessionLibrary,
    session_id: &str,
    runtime_id: RuntimeId,
    expected_revision: u64,
    definition: Value,
    validate: F,
) -> Result<DefinitionWriteOutcome, AppError>
where
    F: FnOnce(&str, &Value) -> Result<(), AppError>,
{
    let identity = crate::session::RuntimeIdentity {
        session_id: session_id.to_string(),
        runtime_id,
    };
    if !store.matches_runtime(&identity) {
        return Err(AppError::new(
            "session_runtime_changed",
            format!(
                "session {session_id} no longer has runtime {}; refusing a stale definition write",
                runtime_id.0
            ),
        ));
    }
    let Some((handle_definition, handle_revision)) = store.instance_definition(session_id) else {
        return Err(AppError::new(
            "session_not_found",
            format!("session instance not found: {session_id}"),
        ));
    };
    let plugin_id = store.instance_plugin_id(session_id).ok_or_else(|| {
        AppError::new(
            "session_not_found",
            format!("session instance not found: {session_id}"),
        )
    })?;
    validate(&plugin_id, &definition)?;

    if let Some(asset_id) = store.instance_saved_session_id(session_id) {
        let owner = match library.get_session(&asset_id) {
            Ok(detail) => Some(detail.summary.plugin_id),
            Err(SessionLibraryError::NotFound { .. }) => {
                // Asset deleted without the detach reaching this store yet: clear the dangling
                // link and continue with the temporary in-memory write below.
                store.detach_saved_session(&asset_id);
                None
            }
            Err(error) => return Err(library_error(error)),
        };
        if let Some(owner) = owner {
            if owner != plugin_id {
                // Plugin immutability: a stale binding from a previous plugin must never write a
                // definition into the asset that now belongs to another plugin.
                return Err(AppError::new(
                    "session_library_invalid",
                    format!(
                        "saved session {asset_id} belongs to plugin '{owner}'; refusing to write a '{plugin_id}' definition"
                    ),
                ));
            }
            match library.update_definition(&asset_id, expected_revision, definition.clone()) {
                Ok(commit) => {
                    let DefinitionRecord {
                        revision,
                        definition: updated,
                    } = commit.value;
                    store
                        .set_instance_definition(session_id, updated.clone(), revision)
                        .map_err(|detail| AppError::new("session_not_found", detail))?;
                    let change = (!is_noop_library_change(&commit.change)).then_some(commit.change);
                    return Ok(DefinitionWriteOutcome {
                        state: SessionDefinitionState {
                            saved_session_id: Some(asset_id.clone()),
                            definition: updated,
                            revision,
                            persisted: true,
                        },
                        change,
                    });
                }
                Err(SessionLibraryError::NotFound { .. }) => {
                    // Deleted between the ownership read and the CAS: never recreate a row.
                    store.detach_saved_session(&asset_id);
                }
                Err(error) => return Err(library_error(error)),
            }
        }
    }

    // Temporary instance (or an asset deleted concurrently): in-memory snapshot only. The
    // expected revision is the handle revision the editor captured; a stale draft conflicts
    // instead of silently overwriting a newer snapshot.
    if expected_revision != handle_revision {
        return Err(AppError::new(
            "session_library_conflict",
            format!(
                "definition revision conflict for instance {session_id}: expected {expected_revision}, actual {handle_revision}"
            ),
        ));
    }
    if definition == handle_definition {
        return Ok(DefinitionWriteOutcome {
            state: SessionDefinitionState {
                saved_session_id: None,
                definition: handle_definition,
                revision: handle_revision,
                persisted: false,
            },
            change: None,
        });
    }
    let next_revision = handle_revision.saturating_add(1);
    store
        .set_instance_definition(session_id, definition.clone(), next_revision)
        .map_err(|detail| AppError::new("session_not_found", detail))?;
    Ok(DefinitionWriteOutcome {
        state: SessionDefinitionState {
            saved_session_id: None,
            definition,
            revision: next_revision,
            persisted: false,
        },
        change: None,
    })
}

/// Persist a plugin-owned definition for a runtime instance (TRDP workspace / Modbus watch+server).
///
/// Never holds the `SessionStore` lock across SQLite I/O: reads runtime generation & binding under
/// a short lock, validates and commits SQLite CAS outside the lock, then aligns the handle under a
/// second short lock guarded by exact `(SessionId, RuntimeId)` identity.
pub(crate) fn persist_instance_definition(
    app: &AppHandle,
    state: &AppState,
    session_id: &str,
    runtime_id: RuntimeId,
    expected_revision: u64,
    definition: Value,
) -> Result<SessionDefinitionState, AppError> {
    let identity = crate::session::RuntimeIdentity {
        session_id: session_id.to_string(),
        runtime_id,
    };
    let (plugin_id, asset_id) = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        if !store.matches_runtime(&identity) {
            return Err(AppError::new(
                "session_runtime_changed",
                format!(
                    "session {session_id} no longer has runtime {}; refusing a stale definition write",
                    runtime_id.0
                ),
            ));
        }
        let plugin_id = store.instance_plugin_id(session_id).ok_or_else(|| {
            AppError::new(
                "session_not_found",
                format!("session instance not found: {session_id}"),
            )
        })?;
        (plugin_id, store.instance_saved_session_id(session_id))
    };

    validate_definition_for_plugin(state, &plugin_id, &definition)?;

    if let Some(asset_id) = asset_id {
        let owner = match state.session_library.get_session(&asset_id) {
            Ok(detail) => Some(detail.summary.plugin_id),
            Err(SessionLibraryError::NotFound { .. }) => {
                if let Ok(mut store) = state.session_store.lock() {
                    store.detach_saved_session(&asset_id);
                }
                None
            }
            Err(error) => return Err(library_error(error)),
        };
        if let Some(owner) = owner {
            if owner != plugin_id {
                return Err(AppError::new(
                    "session_library_invalid",
                    format!(
                        "saved session {asset_id} belongs to plugin '{owner}'; refusing to write a '{plugin_id}' definition"
                    ),
                ));
            }
            match state.session_library.update_definition(
                &asset_id,
                expected_revision,
                definition.clone(),
            ) {
                Ok(commit) => {
                    let DefinitionRecord {
                        revision,
                        definition: updated,
                    } = commit.value;
                    {
                        let mut store = state.session_store.lock().map_err(|error| {
                            AppError::internal(format!("session store lock poisoned: {error}"))
                        })?;
                        if store.matches_runtime(&identity) {
                            let _ = store.set_instance_definition(
                                session_id,
                                updated.clone(),
                                revision,
                            );
                        }
                    }
                    if !is_noop_library_change(&commit.change) {
                        emit_committed_change(app, commit.change);
                    }
                    return Ok(SessionDefinitionState {
                        saved_session_id: Some(asset_id),
                        definition: updated,
                        revision,
                        persisted: true,
                    });
                }
                Err(SessionLibraryError::NotFound { .. }) => {
                    if let Ok(mut store) = state.session_store.lock() {
                        store.detach_saved_session(&asset_id);
                    }
                }
                Err(error) => return Err(library_error(error)),
            }
        }
    }

    // Temporary instance (or an asset deleted concurrently): in-memory CAS under a short lock.
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    if !store.matches_runtime(&identity) {
        return Err(AppError::new(
            "session_runtime_changed",
            format!(
                "session {session_id} no longer has runtime {}; refusing a stale definition write",
                runtime_id.0
            ),
        ));
    }
    let Some((handle_definition, handle_revision)) = store.instance_definition(session_id) else {
        return Err(AppError::new(
            "session_not_found",
            format!("session instance not found: {session_id}"),
        ));
    };
    if expected_revision != handle_revision {
        return Err(AppError::new(
            "session_library_conflict",
            format!(
                "definition revision conflict for instance {session_id}: expected {expected_revision}, actual {handle_revision}"
            ),
        ));
    }
    if definition == handle_definition {
        return Ok(SessionDefinitionState {
            saved_session_id: None,
            definition: handle_definition,
            revision: handle_revision,
            persisted: false,
        });
    }
    let next_revision = handle_revision.saturating_add(1);
    store
        .set_instance_definition(session_id, definition.clone(), next_revision)
        .map_err(|detail| AppError::new("session_not_found", detail))?;
    Ok(SessionDefinitionState {
        saved_session_id: None,
        definition,
        revision: next_revision,
        persisted: false,
    })
}

// ---------------------------------------------------------------------------
// Snapshot / detail commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_library_snapshot(app: AppHandle) -> Result<LibrarySnapshot, AppError> {
    run_library_blocking(app, |_app, state| {
        state.session_library.snapshot().map_err(library_error)
    })
    .await
}

#[tauri::command]
pub async fn session_library_get(
    app: AppHandle,
    saved_session_id: String,
) -> Result<SessionDetail, AppError> {
    run_library_blocking(app, move |_app, state| {
        state
            .session_library
            .get_session(&saved_session_id)
            .map_err(library_error)
    })
    .await
}

// ---------------------------------------------------------------------------
// Session asset commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_library_create(
    app: AppHandle,
    request: SessionDraftRequest,
) -> Result<SessionDetail, AppError> {
    run_library_blocking(app, move |app, state| {
        let asset_id = uuid::Uuid::new_v4().to_string();
        let plugin_id = request.plugin_id;
        let mut params = request.params;
        let initial_definition = request.definition.unwrap_or(Value::Null);

        validate_saved_asset(state, &plugin_id, &params, &initial_definition)?;
        let mut prepared = prepare_draft_params(state, &plugin_id, &asset_id, &mut params, None)?;
        let coordination = lock_credential_coordination(state)?;
        let name = resolve_session_name(
            state,
            &plugin_id,
            request.name.as_deref(),
            &params,
            &request.endpoint,
        )?;

        let input = SessionInput {
            name,
            plugin_id,
            endpoint: request.endpoint,
            params,
            options: SessionOptions {
                transfer_enabled: request.transfer_enabled,
                transfer_protocol: request.transfer_protocol,
                send_bar_enabled: request.send_bar_enabled,
                favorite: false,
                folder_id: None,
                tag_names: Vec::new(),
                definition: (!initial_definition.is_null()).then_some(initial_definition),
            },
        };
        if let Err(error) = prepared.stage(&state.credential_store) {
            prepared.abort(&state.credential_store);
            return Err(AppError::new(
                "session_library_credential_commit_failed",
                format!("credential staging failed: {error}"),
            ));
        }
        let commit = match state
            .session_library
            .create_session_with_id(asset_id.as_str(), input)
        {
            Ok(commit) => commit,
            Err(error) => {
                prepared.abort(&state.credential_store);
                return Err(library_error(error));
            }
        };
        if let Err(error) = prepared.commit(&state.credential_store, &state.session_store) {
            log::warn!("资产已创建，但旧凭据引用回收失败（将由启动清理重试）: {error}");
        }
        drop(coordination);

        emit_committed_change(app, commit.change);
        Ok(commit.value)
    })
    .await
}

#[tauri::command]
pub async fn session_library_update_config(
    app: AppHandle,
    request: SessionUpdateDraftRequest,
) -> Result<SessionDetail, AppError> {
    run_library_blocking(app, move |app, state| {
        let previous = state
            .session_library
            .get_session(&request.saved_session_id)
            .map_err(library_error)?;
        if previous.summary.revision != request.expected_revision {
            return Err(AppError::new(
                "session_library_conflict",
                format!(
                    "session {} config revision conflict: expected {}, actual {}",
                    request.saved_session_id,
                    request.expected_revision,
                    previous.summary.revision
                ),
            ));
        }

        let plugin_id = request.plugin_id;
        if previous.summary.plugin_id != plugin_id {
            return Err(AppError::new(
                "session_library_invalid",
                format!(
                    "plugin of saved session {} cannot be changed in place ({} -> {plugin_id}); create a new asset instead",
                    request.saved_session_id, previous.summary.plugin_id
                ),
            ));
        }
        let mut params = request.params;
        validate_saved_asset(state, &plugin_id, &params, &Value::Null)?;
        let prepared = prepare_draft_params(
            state,
            &plugin_id,
            &request.saved_session_id,
            &mut params,
            Some(&previous),
        )?;
        let name = resolve_session_name(
            state,
            &plugin_id,
            request.name.as_deref(),
            &params,
            &request.endpoint,
        )?;

        let update = SessionConfigUpdate {
            id: request.saved_session_id,
            expected_revision: request.expected_revision,
            name,
            plugin_id,
            endpoint: request.endpoint,
            params,
            transfer_enabled: request.transfer_enabled,
            transfer_protocol: request.transfer_protocol,
            send_bar_enabled: request.send_bar_enabled,
        };
        commit_config_update(app, state, update, &previous, prepared)
    })
    .await
}

#[tauri::command]
pub async fn session_library_rename(
    app: AppHandle,
    saved_session_id: String,
    new_name: String,
) -> Result<SessionSummary, AppError> {
    run_library_blocking(app, move |app, state| {
        let mut last_conflict: Option<SessionLibraryError> = None;
        for _ in 0..4 {
            let current = state
                .session_library
                .get_session(&saved_session_id)
                .map_err(library_error)?;
            let update = SessionConfigUpdate {
                id: saved_session_id.clone(),
                expected_revision: current.summary.revision,
                name: new_name.clone(),
                plugin_id: current.summary.plugin_id.clone(),
                endpoint: current.summary.endpoint.clone(),
                params: current.params.clone(),
                transfer_enabled: current.summary.transfer_enabled,
                transfer_protocol: current.summary.transfer_protocol.clone(),
                send_bar_enabled: current.summary.send_bar_enabled,
            };
            match state.session_library.update_session_config(update) {
                Ok(commit) => {
                    sync_linked_instance_names(app, state, &saved_session_id, &new_name);
                    emit_committed_change(app, commit.change);
                    return Ok(commit.value.summary);
                }
                Err(error @ SessionLibraryError::Conflict { .. }) => last_conflict = Some(error),
                Err(error) => return Err(library_error(error)),
            }
        }
        Err(library_error(last_conflict.unwrap_or_else(|| {
            SessionLibraryError::Conflict {
                detail: format!(
                    "could not rename session {saved_session_id} after concurrent edits"
                ),
                expected: None,
                actual: None,
            }
        })))
    })
    .await
}

#[tauri::command]
pub async fn session_library_delete(
    app: AppHandle,
    saved_session_id: String,
) -> Result<DeleteSessionResult, AppError> {
    run_library_blocking(app, move |app, state| {
        let _coordination = lock_credential_coordination(state)?;
        let commit = state
            .session_library
            .delete_session(&saved_session_id)
            .map_err(library_error)?;
        let Some(detail) = commit.value else {
            return Ok(DeleteSessionResult {
                saved_session_id,
                detached_session_ids: Vec::new(),
            });
        };
        let detached = {
            let mut store = state.session_store.lock().map_err(|error| {
                AppError::internal(format!("session store lock poisoned: {error}"))
            })?;
            store.detach_saved_session(&saved_session_id)
        };
        cleanup_credentials_for_detail(state, &detail);
        emit_committed_change(app, commit.change);
        Ok(DeleteSessionResult {
            saved_session_id,
            detached_session_ids: detached,
        })
    })
    .await
}

#[tauri::command]
pub async fn session_library_batch_delete(
    app: AppHandle,
    ids: Vec<String>,
) -> Result<BatchDeleteResult, AppError> {
    run_library_blocking(app, move |app, state| {
        let _coordination = lock_credential_coordination(state)?;
        let commit = state
            .session_library
            .delete_sessions(&ids)
            .map_err(library_error)?;
        let removed = commit.value;
        if removed.is_empty() {
            return Ok(BatchDeleteResult {
                deleted_ids: Vec::new(),
                detached_session_ids: Vec::new(),
            });
        }
        let mut detached: Vec<String> = Vec::new();
        {
            let mut store = state.session_store.lock().map_err(|error| {
                AppError::internal(format!("session store lock poisoned: {error}"))
            })?;
            for detail in &removed {
                detached.extend(store.detach_saved_session(detail.summary.id.as_str()));
            }
        }
        detached.sort();
        detached.dedup();
        for detail in &removed {
            cleanup_credentials_for_detail(state, detail);
        }
        let deleted_ids: Vec<String> = removed
            .iter()
            .map(|detail| detail.summary.id.as_str().to_string())
            .collect();
        emit_committed_change(app, commit.change);
        Ok(BatchDeleteResult {
            deleted_ids,
            detached_session_ids: detached,
        })
    })
    .await
}

#[tauri::command]
pub async fn session_library_set_favorite(
    app: AppHandle,
    saved_session_id: String,
    favorite: bool,
) -> Result<SessionSummary, AppError> {
    run_library_blocking(app, move |app, state| {
        let commit = state
            .session_library
            .set_favorite(&saved_session_id, favorite)
            .map_err(library_error)?;
        emit_committed_change(app, commit.change);
        Ok(commit.value)
    })
    .await
}

#[tauri::command]
pub async fn session_library_move(
    app: AppHandle,
    saved_session_id: String,
    folder_id: Option<String>,
) -> Result<SessionSummary, AppError> {
    run_library_blocking(app, move |app, state| {
        let commit = state
            .session_library
            .move_session(&saved_session_id, folder_id.as_deref())
            .map_err(library_error)?;
        emit_committed_change(app, commit.change);
        Ok(commit.value)
    })
    .await
}

#[tauri::command]
pub async fn session_library_set_tags(
    app: AppHandle,
    saved_session_id: String,
    tag_names: Vec<String>,
) -> Result<SessionSummary, AppError> {
    run_library_blocking(app, move |app, state| {
        let commit = state
            .session_library
            .set_session_tags(&saved_session_id, &tag_names)
            .map_err(library_error)?;
        emit_committed_change(app, commit.change);
        Ok(commit.value)
    })
    .await
}

#[tauri::command]
pub async fn session_library_duplicate(
    app: AppHandle,
    saved_session_id: String,
    name: Option<String>,
) -> Result<SessionDetail, AppError> {
    run_library_blocking(app, move |app, state| {
        let source = state
            .session_library
            .get_session(&saved_session_id)
            .map_err(library_error)?;
        let source_definition = state
            .session_library
            .get_definition(&saved_session_id)
            .map_err(library_error)?
            .definition;
        let projected = project_asset_for_policy(
            state,
            &source.summary.plugin_id,
            &source.params,
            &source_definition,
        )?;
        validate_saved_asset(
            state,
            &source.summary.plugin_id,
            &projected.params,
            &projected.definition,
        )?;
        let options = DuplicateOptions {
            name: name.filter(|value| !value.trim().is_empty()),
            params_override: Some(projected.params),
            definition_override: Some(projected.definition),
            ..DuplicateOptions::default()
        };
        let commit = state
            .session_library
            .duplicate_session(&saved_session_id, Some(options))
            .map_err(library_error)?;
        emit_committed_change(app, commit.change);
        Ok(commit.value)
    })
    .await
}

#[tauri::command]
pub async fn session_library_batch_update(
    app: AppHandle,
    ids: Vec<String>,
    patch: BatchUpdatePatchRequest,
    expected_revisions: Option<HashMap<String, u64>>,
) -> Result<Vec<SessionSummary>, AppError> {
    run_library_blocking(app, move |app, state| {
        let (session_patch, has_fields) = patch.into_session_patch();
        if ids.is_empty() {
            return Err(AppError::new(
                "session_library_invalid",
                "batch update requires at least one session id",
            ));
        }
        if session_patch.transfer_enabled.is_some() || session_patch.send_bar_enabled.is_some() {
            let Some(expected_map) = expected_revisions.as_ref() else {
                return Err(AppError::new(
                    "session_library_invalid",
                    "a batch update that changes connection options must pin every target's config revision",
                ));
            };
            for id in &ids {
                if !expected_map.contains_key(id) {
                    return Err(AppError::new(
                        "session_library_invalid",
                        format!("batch update changes connection options but has no expected revision for session {id}"),
                    ));
                }
            }
        }
        let expected = expected_revisions.unwrap_or_default();
        let commit = state
            .session_library
            .batch_update_checked(&ids, &session_patch, &expected)
            .map_err(library_error)?;
        if has_fields {
            emit_committed_change(app, commit.change);
        }
        Ok(commit.value)
    })
    .await
}

// ---------------------------------------------------------------------------
// Folder commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_library_create_folder(
    app: AppHandle,
    name: String,
    parent_id: Option<String>,
) -> Result<Folder, AppError> {
    run_library_blocking(app, move |app, state| {
        let commit = state
            .session_library
            .create_folder(&name, parent_id.as_deref())
            .map_err(library_error)?;
        emit_committed_change(app, commit.change);
        Ok(commit.value)
    })
    .await
}

#[tauri::command]
pub async fn session_library_rename_folder(
    app: AppHandle,
    folder_id: String,
    name: String,
) -> Result<Folder, AppError> {
    run_library_blocking(app, move |app, state| {
        let commit = state
            .session_library
            .rename_folder(&folder_id, &name)
            .map_err(library_error)?;
        emit_committed_change(app, commit.change);
        Ok(commit.value)
    })
    .await
}

#[tauri::command]
pub async fn session_library_move_folder(
    app: AppHandle,
    folder_id: String,
    parent_id: Option<String>,
) -> Result<Folder, AppError> {
    run_library_blocking(app, move |app, state| {
        let commit = state
            .session_library
            .move_folder(&folder_id, parent_id.as_deref())
            .map_err(library_error)?;
        emit_committed_change(app, commit.change);
        Ok(commit.value)
    })
    .await
}

#[tauri::command]
pub async fn session_library_delete_folder(
    app: AppHandle,
    folder_id: String,
    recursive: bool,
) -> Result<DeleteFolderResult, AppError> {
    run_library_blocking(app, move |app, state| {
        let _coordination = lock_credential_coordination(state)?;
        let commit = state
            .session_library
            .delete_folder(&folder_id, recursive)
            .map_err(library_error)?;
        let FolderDeletion {
            folder_ids,
            session_ids,
            sessions,
        } = commit.value;
        let mut detached: Vec<String> = Vec::new();
        if !session_ids.is_empty() {
            let mut store = state.session_store.lock().map_err(|error| {
                AppError::internal(format!("session store lock poisoned: {error}"))
            })?;
            for id in &session_ids {
                detached.extend(store.detach_saved_session(id));
            }
        }
        detached.sort();
        detached.dedup();
        for detail in &sessions {
            cleanup_credentials_for_detail(state, detail);
        }
        let moved_session_ids: Vec<String> = if recursive {
            Vec::new()
        } else {
            commit
                .change
                .upserted_sessions
                .iter()
                .map(|summary| summary.id.as_str().to_string())
                .collect()
        };
        emit_committed_change(app, commit.change);
        Ok(DeleteFolderResult {
            deleted_folder_ids: folder_ids,
            detached_session_ids: detached,
            moved_session_ids,
        })
    })
    .await
}

// ---------------------------------------------------------------------------
// Tag commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_library_create_tag(app: AppHandle, name: String) -> Result<Tag, AppError> {
    run_library_blocking(app, move |app, state| {
        let commit = state
            .session_library
            .create_tag(&name)
            .map_err(library_error)?;
        emit_committed_change(app, commit.change);
        Ok(commit.value)
    })
    .await
}

#[tauri::command]
pub async fn session_library_rename_tag(
    app: AppHandle,
    tag_id: String,
    name: String,
) -> Result<Tag, AppError> {
    run_library_blocking(app, move |app, state| {
        let commit = state
            .session_library
            .rename_tag(&tag_id, &name)
            .map_err(library_error)?;
        emit_committed_change(app, commit.change);
        Ok(commit.value)
    })
    .await
}

#[tauri::command]
pub async fn session_library_delete_tag(
    app: AppHandle,
    tag_id: String,
) -> Result<DeleteTagResult, AppError> {
    run_library_blocking(app, move |app, state| {
        let commit = state
            .session_library
            .delete_tag(&tag_id)
            .map_err(library_error)?;
        if commit.value.is_some() {
            emit_committed_change(app, commit.change);
        }
        // Idempotent: a missing tag still reports the requested id so callers can retire it locally.
        Ok(DeleteTagResult {
            deleted_tag_id: tag_id,
        })
    })
    .await
}

#[tauri::command]
pub async fn session_library_mark_used(
    app: AppHandle,
    saved_session_id: String,
) -> Result<SessionSummary, AppError> {
    run_library_blocking(app, move |app, state| {
        let commit = state
            .session_library
            .mark_session_used(&saved_session_id)
            .map_err(library_error)?;
        emit_committed_change(app, commit.change);
        Ok(commit.value)
    })
    .await
}

// ---------------------------------------------------------------------------
// Batch connect planning
// ---------------------------------------------------------------------------

fn build_batch_connect_plan_from_summaries(
    summaries: &HashMap<String, SessionSummary>,
    store: &SessionStore,
    ids: &[String],
    plugin_available: impl Fn(&str) -> bool,
) -> BatchConnectPlan {
    let capacity = store.max_active_root_sessions();
    let active_roots = store.active_root_count();
    let slots = capacity.saturating_sub(active_roots);

    let mut existing_by_asset: HashMap<String, Vec<String>> = HashMap::new();
    for tab_id in store.tab_ids() {
        if let Some(handle) = store.get_session(&tab_id) {
            if handle.state == SessionState::Disconnected {
                continue;
            }
            if let Some(asset_id) = &handle.saved_session_id {
                existing_by_asset
                    .entry(asset_id.clone())
                    .or_default()
                    .push(handle.id.clone());
            }
        }
    }
    for instances in existing_by_asset.values_mut() {
        instances.sort();
    }

    let mut seen_ids: HashSet<&str> = HashSet::new();
    let mut first_by_target: HashMap<String, String> = HashMap::new();
    let mut duplicate_target_ids: Vec<String> = Vec::new();
    let mut items: Vec<BatchConnectPlanItem> = Vec::new();
    let mut slots_left = slots;

    for raw_id in ids {
        let id = raw_id.as_str();
        if !seen_ids.insert(id) {
            continue;
        }
        let Some(summary) = summaries.get(id) else {
            items.push(BatchConnectPlanItem {
                saved_session_id: id.to_string(),
                name: id.to_string(),
                status: "not_found",
                reason: Some("session_not_found"),
                existing_session_ids: Vec::new(),
            });
            continue;
        };
        let is_duplicate = match first_by_target.get(&summary.target_digest) {
            Some(first_id) => first_id != id,
            None => {
                first_by_target.insert(summary.target_digest.clone(), id.to_string());
                false
            }
        };
        if is_duplicate {
            duplicate_target_ids.push(id.to_string());
        }
        let existing = existing_by_asset.get(id).cloned().unwrap_or_default();
        let (status, reason) = if !plugin_available(&summary.plugin_id) {
            ("invalid", Some("connector_unavailable"))
        } else if !existing.is_empty() {
            ("already_open", Some("already_open"))
        } else if slots_left == 0 {
            ("over_capacity", Some("capacity_exceeded"))
        } else {
            slots_left -= 1;
            ("executable", is_duplicate.then_some("duplicate_target"))
        };
        items.push(BatchConnectPlanItem {
            saved_session_id: id.to_string(),
            name: summary.name.clone(),
            status,
            reason,
            existing_session_ids: if status == "already_open" {
                existing
            } else {
                Vec::new()
            },
        });
    }

    BatchConnectPlan {
        capacity,
        active_roots,
        slots,
        duplicate_target_ids,
        items,
    }
}

#[cfg(test)]
fn build_batch_connect_plan(
    library: &SessionLibrary,
    store: &SessionStore,
    ids: &[String],
    plugin_available: impl Fn(&str) -> bool,
) -> Result<BatchConnectPlan, AppError> {
    let mut summaries = HashMap::new();
    for id in ids {
        if summaries.contains_key(id) {
            continue;
        }
        match library.get_session_summary(id) {
            Ok(summary) => {
                summaries.insert(id.clone(), summary);
            }
            Err(SessionLibraryError::NotFound { .. }) => {}
            Err(error) => return Err(library_error(error)),
        }
    }
    Ok(build_batch_connect_plan_from_summaries(
        &summaries,
        store,
        ids,
        plugin_available,
    ))
}

#[tauri::command]
pub async fn session_library_batch_connect_plan(
    app: AppHandle,
    ids: Vec<String>,
) -> Result<BatchConnectPlan, AppError> {
    run_library_blocking(app, move |_app, state| {
        // Read SQLite summaries before locking SessionStore so the runtime lock is never held
        // across disk I/O.
        let mut summaries = HashMap::new();
        for id in &ids {
            if summaries.contains_key(id) {
                continue;
            }
            match state.session_library.get_session_summary(id) {
                Ok(summary) => {
                    summaries.insert(id.clone(), summary);
                }
                Err(SessionLibraryError::NotFound { .. }) => {}
                Err(error) => return Err(library_error(error)),
            }
        }
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        Ok(build_batch_connect_plan_from_summaries(
            &summaries,
            &store,
            &ids,
            |plugin_id| {
                crate::kernel::plugin_adapter::PluginId::parse(plugin_id)
                    .ok()
                    .and_then(|pid| {
                        state
                            .plugins
                            .contribution::<SessionConnectHandler>(&pid)
                            .is_some()
                            .then_some(())
                    })
                    .is_some()
            },
        ))
    })
    .await
}

// ---------------------------------------------------------------------------
// Template commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_library_templates_list(
    app: AppHandle,
) -> Result<Vec<TemplateRecord>, AppError> {
    run_library_blocking(app, |_app, state| {
        state
            .session_library
            .list_templates()
            .map_err(library_error)
    })
    .await
}

#[tauri::command]
pub async fn session_library_template_get(
    app: AppHandle,
    template_id: String,
) -> Result<TemplateRecord, AppError> {
    run_library_blocking(app, move |_app, state| {
        state
            .session_library
            .get_template(&template_id)
            .map_err(library_error)
    })
    .await
}

#[tauri::command]
pub async fn session_library_template_save_from_session(
    app: AppHandle,
    saved_session_id: String,
    name: String,
) -> Result<TemplateRecord, AppError> {
    run_library_blocking(app, move |app, state| {
        let detail = state
            .session_library
            .get_session(&saved_session_id)
            .map_err(library_error)?;
        let source_definition = state
            .session_library
            .get_definition(&saved_session_id)
            .map_err(library_error)?
            .definition;
        let projected = project_asset_for_policy(
            state,
            &detail.summary.plugin_id,
            &detail.params,
            &source_definition,
        )?;
        validate_saved_asset(
            state,
            &detail.summary.plugin_id,
            &projected.params,
            &projected.definition,
        )?;
        let commit = state
            .session_library
            .save_template_from_projection(
                &name,
                crate::kernel::session_library::TemplateSource {
                    plugin_id: detail.summary.plugin_id.clone(),
                    endpoint: detail.summary.endpoint.clone(),
                    params: projected.params,
                    definition: projected.definition,
                    transfer_enabled: detail.summary.transfer_enabled,
                    transfer_protocol: detail.summary.transfer_protocol.clone(),
                    send_bar_enabled: detail.summary.send_bar_enabled,
                },
            )
            .map_err(library_error)?;
        emit_committed_change(app, commit.change);
        Ok(commit.value)
    })
    .await
}

#[tauri::command]
pub async fn session_library_template_delete(
    app: AppHandle,
    template_id: String,
) -> Result<TemplateDeleteResult, AppError> {
    run_library_blocking(app, move |app, state| {
        let commit = state
            .session_library
            .delete_template(&template_id)
            .map_err(library_error)?;
        if commit.value.is_some() {
            emit_committed_change(app, commit.change);
        }
        Ok(TemplateDeleteResult { template_id })
    })
    .await
}

// ---------------------------------------------------------------------------
// Engineering definition commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_definition_get(
    app: AppHandle,
    session_id: String,
) -> Result<SessionDefinitionState, AppError> {
    run_library_blocking(app, move |_app, state| {
        if let Some(instance) = sync_instance_definition(state, &session_id)? {
            return Ok(instance);
        }
        match state.session_library.get_session(&session_id) {
            Ok(_) => match state.session_library.get_definition(&session_id) {
                Ok(DefinitionRecord {
                    revision,
                    definition,
                }) => Ok(SessionDefinitionState {
                    saved_session_id: Some(session_id),
                    definition,
                    revision,
                    persisted: true,
                }),
                Err(SessionLibraryError::NotFound { .. }) => Err(AppError::new(
                    "session_not_found",
                    format!("saved session definition not found: {session_id}"),
                )),
                Err(error) => Err(library_error(error)),
            },
            Err(SessionLibraryError::NotFound { .. }) => Err(AppError::new(
                "session_not_found",
                format!("session instance or saved asset not found: {session_id}"),
            )),
            Err(error) => Err(library_error(error)),
        }
    })
    .await
}

#[tauri::command]
pub async fn session_library_bind_instance(
    app: AppHandle,
    session_id: String,
    saved_session_id: String,
) -> Result<SessionDefinitionState, AppError> {
    run_library_blocking(app, move |_app, state| {
        let detail = state
            .session_library
            .get_session(&saved_session_id)
            .map_err(library_error)?;
        let DefinitionRecord {
            revision,
            definition,
        } = state
            .session_library
            .get_definition(&saved_session_id)
            .map_err(library_error)?;
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let plugin_id = store.instance_plugin_id(&session_id).ok_or_else(|| {
            AppError::new("session_not_found", store.session_not_found(&session_id))
        })?;
        if plugin_id != detail.summary.plugin_id {
            return Err(AppError::new(
                "session_library_invalid",
                format!(
                    "cannot bind instance {session_id} ({plugin_id}) to saved session {} ({})",
                    detail.summary.id.as_str(),
                    detail.summary.plugin_id
                ),
            ));
        }
        store
            .bind_instance_to_saved_asset(
                &session_id,
                &saved_session_id,
                detail.params.clone(),
                definition.clone(),
                revision,
            )
            .map_err(|detail| AppError::new("session_library_conflict", detail))?;
        Ok(SessionDefinitionState {
            saved_session_id: Some(saved_session_id),
            definition,
            revision,
            persisted: true,
        })
    })
    .await
}

// ---------------------------------------------------------------------------
// Connection request resolution (saved / latest / preserved / temporary)
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct CapturedHandle {
    state: SessionState,
    saved_session_id: Option<String>,
    plugin_id: String,
    endpoint: String,
    name: String,
    params: Value,
    transfer_enabled: bool,
    transfer_protocol: Option<String>,
    send_bar_enabled: bool,
    definition: Value,
    definition_revision: u64,
}

fn captured_handle(store: &SessionStore, session_id: &str) -> Option<CapturedHandle> {
    store.get_session(session_id).map(|handle| CapturedHandle {
        state: handle.state.clone(),
        saved_session_id: handle.saved_session_id.clone(),
        plugin_id: handle.plugin_id.clone(),
        endpoint: handle.endpoint.clone(),
        name: handle.name.clone(),
        params: handle.params.clone(),
        transfer_enabled: handle.transfer_enabled,
        transfer_protocol: handle.transfer_protocol.clone(),
        send_bar_enabled: handle.send_bar_enabled,
        definition: handle.definition.clone(),
        definition_revision: handle.definition_revision,
    })
}

#[derive(Debug)]
struct ResolvedConnect {
    request: ConnectSessionRequest,
    saved_session_id: Option<String>,
}

fn validate_runtime_session_id(raw: Option<String>) -> Result<Option<String>, AppError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.trim().is_empty() {
        return Ok(None);
    }
    if uuid::Uuid::parse_str(&raw).is_err() {
        return Err(AppError::new(
            "session_invalid_id",
            format!("runtime session id must be a UUID: {raw}"),
        ));
    }
    Ok(Some(raw))
}

/// Resolve an incoming connect request into the single authoritative connection parameters.
///
/// * `preserveCaptured`: reuse the disconnected runtime instance's captured config/definition.
///   The runtime SessionId must already exist; a missing instance, a connected/connecting handle
///   or a saved-link mismatch is rejected instead of silently switching to the latest target
///   (D23/D46). If the linked asset was deleted, reconnect is refused with
///   `session_library_not_found` and the deleted asset's private credentials are never reused.
/// * otherwise, with `savedSessionId`: load the asset and force its current config, options and
///   definition/revision over the request (latest configuration for a new instance or an explicit
///   "apply latest and reconnect"). Runtime SessionId is the caller's UUID or a fresh UUID.
/// * otherwise: temporary instance from the request's own params/definition; runtime SessionId is
///   the caller's UUID or a fresh UUID. A savedSessionId is never inferred from request fields.
fn resolve_connect_request_from_captured(
    library: &SessionLibrary,
    captured: Option<CapturedHandle>,
    requested_session_id: Option<String>,
    mut request: ConnectSessionRequest,
) -> Result<ResolvedConnect, AppError> {
    let requested_saved = request.saved_session_id.clone();

    if request.preserve_captured {
        let Some(session_id) = requested_session_id.clone() else {
            return Err(AppError::new(
                "session_runtime_changed",
                "preserveCaptured requires the runtime session id of the instance being reconnected",
            ));
        };
        let Some(handle) = captured else {
            return Err(AppError::new(
                "session_runtime_changed",
                format!(
                    "runtime instance {session_id} no longer exists; refusing to substitute the latest configuration for a preserved retry"
                ),
            ));
        };
        match (&requested_saved, &handle.saved_session_id) {
            (Some(requested_asset), Some(handle_asset)) if requested_asset == handle_asset => {}
            (None, None) => {}
            (Some(requested_asset), None) => {
                // The handle is temporary (or detached after delete). If the requested asset was
                // deleted, report that explicitly; if it still exists, the links disagree.
                return match library.get_session(requested_asset) {
                    Ok(_) => Err(AppError::new(
                        "session_saved_link_mismatch",
                        format!(
                            "preserved instance {session_id} is not bound to saved asset {requested_asset}"
                        ),
                    )),
                    Err(SessionLibraryError::NotFound { .. }) => Err(AppError::new(
                        "session_library_not_found",
                        format!("saved session {requested_asset} no longer exists"),
                    )),
                    Err(error) => Err(library_error(error)),
                };
            }
            (None, Some(handle_asset)) => {
                return Err(AppError::new(
                    "session_saved_link_mismatch",
                    format!(
                        "preserved instance {session_id} is bound to saved asset {handle_asset}; pass its savedSessionId"
                    ),
                ));
            }
            (Some(requested_asset), Some(handle_asset)) => {
                return Err(AppError::new(
                    "session_saved_link_mismatch",
                    format!(
                        "preserved instance {session_id} is bound to saved asset {handle_asset}, not {requested_asset}"
                    ),
                ));
            }
        }
        if handle.state != SessionState::Disconnected {
            return Err(AppError::new(
                "session_already_connected",
                format!("runtime instance {session_id} is still connected or connecting"),
            ));
        }
        if let Some(asset_id) = handle.saved_session_id.as_deref() {
            match library.get_session(asset_id) {
                Ok(_) => {}
                Err(SessionLibraryError::NotFound { .. }) => {
                    return Err(AppError::new(
                        "session_library_not_found",
                        format!(
                            "saved session {asset_id} no longer exists; refusing to retry with deleted credentials"
                        ),
                    ));
                }
                Err(error) => return Err(library_error(error)),
            }
        }
        // Use only the instance's captured snapshot; ignore client-supplied connection fields.
        request.plugin_id = handle.plugin_id;
        request.endpoint = handle.endpoint;
        request.params = handle.params;
        request.name = Some(handle.name);
        request.transfer_enabled = Some(handle.transfer_enabled);
        request.transfer_protocol = handle.transfer_protocol;
        request.send_bar_enabled = Some(handle.send_bar_enabled);
        request.definition = Some(handle.definition);
        request.definition_revision = Some(handle.definition_revision);
        request.saved_session_id = handle.saved_session_id.clone();
        request.session_id = Some(session_id);
        let saved_session_id = request.saved_session_id.clone();
        return Ok(ResolvedConnect {
            request,
            saved_session_id,
        });
    }

    // Not preserving captured state: a new connection must never overwrite a live instance.
    if let Some(handle) = captured.as_ref() {
        if handle.state != SessionState::Disconnected {
            return Err(AppError::new(
                "session_already_connected",
                format!(
                    "runtime session {requested_session_id:?} is still connected or connecting"
                ),
            ));
        }
    }
    let runtime_session_id =
        requested_session_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    request.session_id = Some(runtime_session_id.clone());

    if let Some(asset_id) = requested_saved {
        let detail = library
            .get_session(&asset_id)
            .map_err(|error| match error {
                SessionLibraryError::NotFound { .. } => AppError::new(
                    "session_library_not_found",
                    format!("saved session {asset_id} does not exist"),
                ),
                other => library_error(other),
            })?;
        let definition = library.get_definition(&asset_id).map_err(library_error)?;
        // Latest saved configuration always wins for a new instance (D23).
        request.plugin_id = detail.summary.plugin_id.clone();
        request.endpoint = detail.summary.endpoint.clone();
        request.params = detail.params.clone();
        request.name = Some(detail.summary.name.clone());
        request.transfer_enabled = Some(detail.summary.transfer_enabled);
        request.transfer_protocol = detail.summary.transfer_protocol.clone();
        request.send_bar_enabled = Some(detail.summary.send_bar_enabled);
        request.definition = Some(definition.definition);
        request.definition_revision = Some(definition.revision);
        request.saved_session_id = Some(asset_id.clone());
        return Ok(ResolvedConnect {
            request,
            saved_session_id: Some(asset_id),
        });
    }

    // Temporary instance: only the caller's own params/definition are used.
    let definition = request.definition.take().unwrap_or(Value::Null);
    let definition_revision = request.definition_revision.take().unwrap_or(0);
    request.saved_session_id = None;
    request.definition = Some(definition);
    request.definition_revision = Some(definition_revision);
    Ok(ResolvedConnect {
        request,
        saved_session_id: None,
    })
}

/// Test-facing wrapper preserving the synchronous two-argument helper signature.
#[cfg(test)]
fn resolve_connect_request_with(
    library: &SessionLibrary,
    store: &mut SessionStore,
    mut request: ConnectSessionRequest,
) -> Result<ResolvedConnect, AppError> {
    let requested_session_id = validate_runtime_session_id(request.session_id.take())?;
    let captured = requested_session_id
        .as_deref()
        .and_then(|session_id| captured_handle(store, session_id));
    resolve_connect_request_from_captured(library, captured, requested_session_id, request)
}

/// Command-layer entry used by `commands::connect_session`.
/// Never holds `SessionStore` across SQLite reads: captures runtime state under a short lock,
/// resolves against SQLite outside the lock, then pins pending credential accounts under a short lock.
pub(crate) fn resolve_connect_request(
    state: &AppState,
    mut request: ConnectSessionRequest,
) -> Result<(ConnectSessionRequest, Option<String>), AppError> {
    let requested_session_id = validate_runtime_session_id(request.session_id.take())?;
    let captured = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        requested_session_id
            .as_deref()
            .and_then(|session_id| captured_handle(&store, session_id))
    };
    let resolved = resolve_connect_request_from_captured(
        &state.session_library,
        captured,
        requested_session_id,
        request,
    )?;
    if let Some(session_id) = resolved.request.session_id.as_deref() {
        let accounts = crate::security::credential_ref::accounts_in(&resolved.request.params);
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store.pin_pending_credential_accounts(session_id, accounts);
    }
    Ok((resolved.request, resolved.saved_session_id))
}

/// After a successful connector call, record real usage for a connected root instance bound to a
/// live saved asset (D18). Failures are logged and never turn a live connection into an error.
pub(crate) fn mark_connected_session_used(
    app: &AppHandle,
    state: &AppState,
    runtime_session_id: &str,
) -> Result<(), AppError> {
    let asset_id = {
        let store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        let Some(handle) = store.get_session(runtime_session_id) else {
            return Ok(());
        };
        if handle.state != SessionState::Connected {
            return Ok(());
        }
        let Some(asset_id) = handle.saved_session_id.clone() else {
            return Ok(());
        };
        // A root instance is the only runtime whose `tab_ids` membership triggers usage.
        if !store.tab_ids().iter().any(|id| id == runtime_session_id) {
            return Ok(());
        }
        asset_id
    };
    match state.session_library.mark_session_used(&asset_id) {
        Ok(commit) => {
            emit_committed_change(app, commit.change);
        }
        Err(error) => {
            // The asset may have been deleted between connect preparation and success. The
            // connection itself stays valid as a temporary instance; no row is recreated.
            log::warn!(
                "连接成功但更新保存会话 {} 最近使用失败: {}",
                asset_id,
                error
            );
        }
    }
    Ok(())
}

pub(crate) mod exchange;
use exchange::ImportEnvironment;

#[cfg(test)]
mod tests;
