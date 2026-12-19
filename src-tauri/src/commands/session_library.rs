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
use tauri::{AppHandle, Emitter, Manager, State};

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
/// sidecars. Legacy `sessions.json` stays directly under the application data directory (D14).
const SESSION_LIBRARY_SUBDIR: &str = "library";
/// Fixed data-directory layout owned by the command layer: the SQLite database lives under
/// `<app data>/library/`, while the legacy `sessions.json` that D14 resets lives at the root of
/// the application data directory. The application identifier keeps dev/e2e/prod roots isolated.
pub(crate) fn library_paths(
    app_data_dir: &std::path::Path,
) -> (std::path::PathBuf, std::path::PathBuf) {
    (
        app_data_dir
            .join(SESSION_LIBRARY_SUBDIR)
            .join(crate::kernel::session_library::SESSION_LIBRARY_DB_FILE_NAME),
        app_data_dir.join(crate::kernel::session_library::LEGACY_SESSION_LIBRARY_FILE_NAME),
    )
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

/// Publish the legacy display-name event for every live instance now bound to an asset.
fn sync_linked_instance_names(app: &AppHandle, state: &AppState, asset_id: &str, new_name: &str) {
    let mut renamed: Vec<(String, RuntimeId)> = Vec::new();
    {
        let mut store = match state.session_store.lock() {
            Ok(store) => store,
            Err(error) => {
                log::warn!(
                    "会话已提交名称，但无法同步运行实例显示名（session store 锁已中毒）: {error}"
                );
                return;
            }
        };
        let ids = store.rename_instances_for_saved(asset_id, new_name);
        for id in ids {
            if let Some(handle) = store.get_session(&id) {
                renamed.push((id, handle.runtime_id));
            }
        }
    }
    for (session_id, runtime_id) in &renamed {
        let _ = app.emit(
            "session-renamed",
            serde_json::json!({
                "session_id": session_id,
                "runtime_id": runtime_id,
                "saved_session_id": asset_id,
                "name": new_name,
            }),
        );
    }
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

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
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
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    sync_instance_definition_in(&mut store, &state.session_library, session_id)
}

/// Lock-free core of [`sync_instance_definition`], shared with unit tests.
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

/// Committed result of the single definition write path.
///
/// `change` is `None` for temporary instances and identical-value no-ops, which must not emit a
/// library event or advance any revision/sequence.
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
/// IPC-facing wrapper around [`write_instance_definition`]: it locks the session store for the
/// whole generation check + CAS + handle alignment, validates against the plugin contribution and
/// publishes a committed library delta after releasing the lock. See the core helper for the
/// authority, ownership and revision rules.
pub(crate) fn persist_instance_definition(
    app: &AppHandle,
    state: &AppState,
    session_id: &str,
    runtime_id: RuntimeId,
    expected_revision: u64,
    definition: Value,
) -> Result<SessionDefinitionState, AppError> {
    let outcome = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        write_instance_definition(
            &mut store,
            &state.session_library,
            session_id,
            runtime_id,
            expected_revision,
            definition,
            |plugin_id, definition| validate_definition_for_plugin(state, plugin_id, definition),
        )?
    };
    if let Some(change) = outcome.change {
        emit_committed_change(app, change);
    }
    Ok(outcome.state)
}

// ---------------------------------------------------------------------------
// Snapshot / detail commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_library_snapshot(
    state: State<'_, AppState>,
) -> Result<LibrarySnapshot, AppError> {
    state.session_library.snapshot().map_err(library_error)
}

#[tauri::command]
pub async fn session_library_get(
    state: State<'_, AppState>,
    saved_session_id: String,
) -> Result<SessionDetail, AppError> {
    state
        .session_library
        .get_session(&saved_session_id)
        .map_err(library_error)
}

// ---------------------------------------------------------------------------
// Session asset commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_library_create(
    app: AppHandle,
    state: State<'_, AppState>,
    request: SessionDraftRequest,
) -> Result<SessionDetail, AppError> {
    let asset_id = uuid::Uuid::new_v4().to_string();
    let plugin_id = request.plugin_id;
    let mut params = request.params;
    let initial_definition = request.definition.unwrap_or(Value::Null);

    validate_saved_asset(&state, &plugin_id, &params, &initial_definition)?;
    let mut prepared = prepare_draft_params(&state, &plugin_id, &asset_id, &mut params, None)?;
    let coordination = lock_credential_coordination(&state)?;
    let name = resolve_session_name(
        &state,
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

    emit_committed_change(&app, commit.change);
    Ok(commit.value)
}

#[tauri::command]
pub async fn session_library_update_config(
    app: AppHandle,
    state: State<'_, AppState>,
    request: SessionUpdateDraftRequest,
) -> Result<SessionDetail, AppError> {
    let previous = state
        .session_library
        .get_session(&request.saved_session_id)
        .map_err(library_error)?;
    if previous.summary.revision != request.expected_revision {
        return Err(AppError::new(
            "session_library_conflict",
            format!(
                "session {} config revision conflict: expected {}, actual {}",
                request.saved_session_id, request.expected_revision, previous.summary.revision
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
    validate_saved_asset(&state, &plugin_id, &params, &Value::Null)?;
    let prepared = prepare_draft_params(
        &state,
        &plugin_id,
        &request.saved_session_id,
        &mut params,
        Some(&previous),
    )?;
    let name = resolve_session_name(
        &state,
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
    commit_config_update(&app, &state, update, &previous, prepared)
}

#[tauri::command]
pub async fn session_library_rename(
    app: AppHandle,
    state: State<'_, AppState>,
    saved_session_id: String,
    new_name: String,
) -> Result<SessionSummary, AppError> {
    // Rename is display-only: keep the full config and bump the config revision so a draft based
    // on the previous revision detects the change. A concurrent config edit is retried against
    // the fresh row; any non-conflict error is reported unchanged.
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
                sync_linked_instance_names(&app, &state, &saved_session_id, &new_name);
                emit_committed_change(&app, commit.change);
                return Ok(commit.value.summary);
            }
            Err(error @ SessionLibraryError::Conflict { .. }) => last_conflict = Some(error),
            Err(error) => return Err(library_error(error)),
        }
    }
    Err(library_error(last_conflict.unwrap_or_else(|| {
        SessionLibraryError::Conflict {
            detail: format!("could not rename session {saved_session_id} after concurrent edits"),
            expected: None,
            actual: None,
        }
    })))
}

#[tauri::command]
pub async fn session_library_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    saved_session_id: String,
) -> Result<DeleteSessionResult, AppError> {
    let commit = state
        .session_library
        .delete_session(&saved_session_id)
        .map_err(library_error)?;
    let Some(detail) = commit.value else {
        // Idempotent: deleting a missing asset is a no-op and emits nothing.
        return Ok(DeleteSessionResult {
            saved_session_id,
            detached_session_ids: Vec::new(),
        });
    };
    let detached = {
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        store.detach_saved_session(&saved_session_id)
    };
    cleanup_credentials_for_detail(&state, &detail);
    emit_committed_change(&app, commit.change);
    Ok(DeleteSessionResult {
        saved_session_id,
        detached_session_ids: detached,
    })
}

#[tauri::command]
pub async fn session_library_batch_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<BatchDeleteResult, AppError> {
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
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        for detail in &removed {
            detached.extend(store.detach_saved_session(detail.summary.id.as_str()));
        }
    }
    detached.sort();
    detached.dedup();
    for detail in &removed {
        cleanup_credentials_for_detail(&state, detail);
    }
    let deleted_ids: Vec<String> = removed
        .iter()
        .map(|detail| detail.summary.id.as_str().to_string())
        .collect();
    emit_committed_change(&app, commit.change);
    Ok(BatchDeleteResult {
        deleted_ids,
        detached_session_ids: detached,
    })
}

#[tauri::command]
pub async fn session_library_set_favorite(
    app: AppHandle,
    state: State<'_, AppState>,
    saved_session_id: String,
    favorite: bool,
) -> Result<SessionSummary, AppError> {
    let commit = state
        .session_library
        .set_favorite(&saved_session_id, favorite)
        .map_err(library_error)?;
    emit_committed_change(&app, commit.change);
    Ok(commit.value)
}

#[tauri::command]
pub async fn session_library_move(
    app: AppHandle,
    state: State<'_, AppState>,
    saved_session_id: String,
    folder_id: Option<String>,
) -> Result<SessionSummary, AppError> {
    let commit = state
        .session_library
        .move_session(&saved_session_id, folder_id.as_deref())
        .map_err(library_error)?;
    emit_committed_change(&app, commit.change);
    Ok(commit.value)
}

#[tauri::command]
pub async fn session_library_set_tags(
    app: AppHandle,
    state: State<'_, AppState>,
    saved_session_id: String,
    tag_names: Vec<String>,
) -> Result<SessionSummary, AppError> {
    let commit = state
        .session_library
        .set_session_tags(&saved_session_id, &tag_names)
        .map_err(library_error)?;
    emit_committed_change(&app, commit.change);
    Ok(commit.value)
}

#[tauri::command]
pub async fn session_library_duplicate(
    app: AppHandle,
    state: State<'_, AppState>,
    saved_session_id: String,
    name: Option<String>,
) -> Result<SessionDetail, AppError> {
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
        &state,
        &source.summary.plugin_id,
        &source.params,
        &source_definition,
    )?;
    validate_saved_asset(
        &state,
        &source.summary.plugin_id,
        &projected.params,
        &projected.definition,
    )?;
    // D47: only the plugin-declared reusable projection is copied. Credentials and credential
    // references never enter a copy; the new asset requires fresh secrets before it can connect.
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
    emit_committed_change(&app, commit.change);
    Ok(commit.value)
}

#[tauri::command]
pub async fn session_library_batch_update(
    app: AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
    patch: BatchUpdatePatchRequest,
    expected_revisions: Option<HashMap<String, u64>>,
) -> Result<Vec<SessionSummary>, AppError> {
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
        emit_committed_change(&app, commit.change);
    }
    Ok(commit.value)
}

// ---------------------------------------------------------------------------
// Folder commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_library_create_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    parent_id: Option<String>,
) -> Result<Folder, AppError> {
    let commit = state
        .session_library
        .create_folder(&name, parent_id.as_deref())
        .map_err(library_error)?;
    emit_committed_change(&app, commit.change);
    Ok(commit.value)
}

#[tauri::command]
pub async fn session_library_rename_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
    name: String,
) -> Result<Folder, AppError> {
    let commit = state
        .session_library
        .rename_folder(&folder_id, &name)
        .map_err(library_error)?;
    emit_committed_change(&app, commit.change);
    Ok(commit.value)
}

#[tauri::command]
pub async fn session_library_move_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
    parent_id: Option<String>,
) -> Result<Folder, AppError> {
    let commit = state
        .session_library
        .move_folder(&folder_id, parent_id.as_deref())
        .map_err(library_error)?;
    emit_committed_change(&app, commit.change);
    Ok(commit.value)
}

#[tauri::command]
pub async fn session_library_delete_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_id: String,
    recursive: bool,
) -> Result<DeleteFolderResult, AppError> {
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
        let mut store = state
            .session_store
            .lock()
            .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
        for id in &session_ids {
            detached.extend(store.detach_saved_session(id));
        }
    }
    detached.sort();
    detached.dedup();
    for detail in &sessions {
        cleanup_credentials_for_detail(&state, detail);
    }
    // Non-recursive deletion promotes sessions to the parent folder; the library change carries
    // the updated summaries. Recursive deletion removes sessions and lists them in the same event.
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
    emit_committed_change(&app, commit.change);
    Ok(DeleteFolderResult {
        deleted_folder_ids: folder_ids,
        detached_session_ids: detached,
        moved_session_ids,
    })
}

// ---------------------------------------------------------------------------
// Tag commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_library_create_tag(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
) -> Result<Tag, AppError> {
    let commit = state
        .session_library
        .create_tag(&name)
        .map_err(library_error)?;
    emit_committed_change(&app, commit.change);
    Ok(commit.value)
}

#[tauri::command]
pub async fn session_library_rename_tag(
    app: AppHandle,
    state: State<'_, AppState>,
    tag_id: String,
    name: String,
) -> Result<Tag, AppError> {
    let commit = state
        .session_library
        .rename_tag(&tag_id, &name)
        .map_err(library_error)?;
    emit_committed_change(&app, commit.change);
    Ok(commit.value)
}

#[tauri::command]
pub async fn session_library_delete_tag(
    app: AppHandle,
    state: State<'_, AppState>,
    tag_id: String,
) -> Result<DeleteTagResult, AppError> {
    let commit = state
        .session_library
        .delete_tag(&tag_id)
        .map_err(library_error)?;
    if commit.value.is_some() {
        emit_committed_change(&app, commit.change);
    }
    // Idempotent: a missing tag still reports the requested id so callers can retire it locally.
    Ok(DeleteTagResult {
        deleted_tag_id: tag_id,
    })
}

#[tauri::command]
pub async fn session_library_mark_used(
    app: AppHandle,
    state: State<'_, AppState>,
    saved_session_id: String,
) -> Result<SessionSummary, AppError> {
    let commit = state
        .session_library
        .mark_session_used(&saved_session_id)
        .map_err(library_error)?;
    emit_committed_change(&app, commit.change);
    Ok(commit.value)
}

// ---------------------------------------------------------------------------
// Batch connect planning
// ---------------------------------------------------------------------------

fn build_batch_connect_plan(
    library: &SessionLibrary,
    store: &SessionStore,
    ids: &[String],
    plugin_available: impl Fn(&str) -> bool,
) -> Result<BatchConnectPlan, AppError> {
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
        let summary = match library.get_session_summary(id) {
            Ok(summary) => summary,
            Err(SessionLibraryError::NotFound { .. }) => {
                items.push(BatchConnectPlanItem {
                    saved_session_id: id.to_string(),
                    name: id.to_string(),
                    status: "not_found",
                    reason: Some("session_not_found"),
                    existing_session_ids: Vec::new(),
                });
                continue;
            }
            Err(error) => return Err(library_error(error)),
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
            // Reason tokens are diagnostics data, not AppError codes.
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
            name: summary.name,
            status,
            reason,
            existing_session_ids: if status == "already_open" {
                existing
            } else {
                Vec::new()
            },
        });
    }

    Ok(BatchConnectPlan {
        capacity,
        active_roots,
        slots,
        duplicate_target_ids,
        items,
    })
}

#[tauri::command]
pub async fn session_library_batch_connect_plan(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<BatchConnectPlan, AppError> {
    let store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    build_batch_connect_plan(&state.session_library, &store, &ids, |plugin_id| {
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
    })
}

// ---------------------------------------------------------------------------
// Template commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_library_templates_list(
    state: State<'_, AppState>,
) -> Result<Vec<TemplateRecord>, AppError> {
    state
        .session_library
        .list_templates()
        .map_err(library_error)
}

#[tauri::command]
pub async fn session_library_template_get(
    state: State<'_, AppState>,
    template_id: String,
) -> Result<TemplateRecord, AppError> {
    state
        .session_library
        .get_template(&template_id)
        .map_err(library_error)
}

#[tauri::command]
pub async fn session_library_template_save_from_session(
    app: AppHandle,
    state: State<'_, AppState>,
    saved_session_id: String,
    name: String,
) -> Result<TemplateRecord, AppError> {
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
        &state,
        &detail.summary.plugin_id,
        &detail.params,
        &source_definition,
    )?;
    validate_saved_asset(
        &state,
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
    // The library sequence advances even though `LibraryChange` carries no template list; emit so
    // clients keep sequence continuity and refresh templates from the returned record.
    emit_committed_change(&app, commit.change);
    Ok(commit.value)
}

#[tauri::command]
pub async fn session_library_template_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    template_id: String,
) -> Result<TemplateDeleteResult, AppError> {
    let commit = state
        .session_library
        .delete_template(&template_id)
        .map_err(library_error)?;
    if commit.value.is_some() {
        emit_committed_change(&app, commit.change);
    }
    Ok(TemplateDeleteResult { template_id })
}

// ---------------------------------------------------------------------------
// Engineering definition commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn session_definition_get(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<SessionDefinitionState, AppError> {
    // Runtime instance: the library is the editing authority for a saved asset, and reading
    // aligns the handle snapshot/revision to it (temporary/deleted assets stay in memory only).
    if let Some(instance) = sync_instance_definition(&state, &session_id)? {
        return Ok(instance);
    }
    // No runtime handle owns this id: the shared editor's Save As may still read a saved asset's
    // current definition directly. A saved asset's definition is non-secret and readable.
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
}

/// Bind an existing temporary runtime instance to a newly created saved asset
/// (Save As from a temporary instance). No reconnect occurs: the instance keeps
/// its SessionId, RuntimeId, captured connection params and live I/O. Its saved
/// link and definition snapshot are aligned to the newly created library row so
/// later plugin definition saves become durable and instance-target rules see
/// the asset.
#[tauri::command]
pub async fn session_library_bind_instance(
    state: State<'_, AppState>,
    session_id: String,
    saved_session_id: String,
) -> Result<SessionDefinitionState, AppError> {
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
    let plugin_id = store
        .instance_plugin_id(&session_id)
        .ok_or_else(|| AppError::new("session_not_found", store.session_not_found(&session_id)))?;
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
fn resolve_connect_request_with(
    library: &SessionLibrary,
    store: &mut SessionStore,
    mut request: ConnectSessionRequest,
) -> Result<ResolvedConnect, AppError> {
    let requested_session_id = validate_runtime_session_id(request.session_id.take())?;
    let requested_saved = request.saved_session_id.clone();
    let captured = requested_session_id
        .as_deref()
        .and_then(|session_id| captured_handle(store, session_id));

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

/// Command-layer entry used by `commands::connect_session`.
pub(crate) fn resolve_connect_request(
    state: &AppState,
    request: ConnectSessionRequest,
) -> Result<(ConnectSessionRequest, Option<String>), AppError> {
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    let resolved = resolve_connect_request_with(&state.session_library, &mut store, request)?;
    // Pin the resolved generations while the same SessionStore lock that validated the saved
    // configuration is still held. A concurrent config rotation retires the old generation only
    // after checking both captured handles and these pins, so it cannot delete the credential in
    // the gap between resolution and the plugin's hydration step.
    if let Some(session_id) = resolved.request.session_id.as_deref() {
        let accounts = crate::security::credential_ref::accounts_in(&resolved.request.params);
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

// ---------------------------------------------------------------------------
// Versioned exchange (export / import preview / import apply)
// ---------------------------------------------------------------------------

const EXCHANGE_FORMAT: &str = "tauterm-session-library-exchange";
const EXCHANGE_FORMAT_VERSION: u32 = 1;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut encoded = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(encoded, "{byte:02x}");
    }
    encoded
}

/// Export scope argument shape from `ExportScope` in the frontend contract.
#[derive(Debug, Clone, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) enum ExportScopeRequest {
    Sessions {
        #[serde(default)]
        ids: Vec<String>,
    },
    Folder {
        #[serde(rename = "folderId")]
        folder_id: String,
    },
    All,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExchangeFolder {
    id: String,
    #[serde(default)]
    parent_id: Option<String>,
    name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExchangeTag {
    id: String,
    name: String,
}

/// One exported session. Never contains credentials, local credential references, usage history,
/// runtime state, logs, or secret-bearing fields: every asset passes the plugin-declared reusable
/// projection before it reaches this DTO.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExchangeSession {
    id: String,
    name: String,
    plugin_id: String,
    endpoint: String,
    params: Value,
    #[serde(default)]
    transfer_enabled: bool,
    #[serde(default)]
    transfer_protocol: Option<String>,
    #[serde(default)]
    send_bar_enabled: bool,
    #[serde(default)]
    favorite: bool,
    #[serde(default)]
    folder_id: Option<String>,
    #[serde(default)]
    tag_ids: Vec<String>,
    #[serde(default)]
    definition: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExchangeFile {
    format: String,
    format_version: u32,
    #[serde(default)]
    exported_at: u64,
    #[serde(default)]
    folders: Vec<ExchangeFolder>,
    #[serde(default)]
    tags: Vec<ExchangeTag>,
    #[serde(default)]
    sessions: Vec<ExchangeSession>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct ExportResult {
    pub(crate) path: String,
    pub(crate) format_version: u32,
    pub(crate) session_count: usize,
    pub(crate) folder_count: usize,
    pub(crate) tag_count: usize,
    pub(crate) warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct ImportPreviewSession {
    pub(crate) index: usize,
    pub(crate) name: String,
    pub(crate) plugin_id: String,
    pub(crate) endpoint: String,
    pub(crate) conflicts: bool,
    pub(crate) existing_id: Option<String>,
    /// Local config revision at preview time. A `replace` decision pins this value and the
    /// kernel rejects the whole import if the target changed after the preview.
    #[ts(type = "number | null")]
    pub(crate) existing_revision: Option<u64>,
    /// Local definition revision at preview time. A `replace` decision must pin this value too;
    /// the kernel rejects the whole import if the definition changed after the preview.
    #[ts(type = "number | null")]
    pub(crate) existing_definition_revision: Option<u64>,
    /// Plugin of the existing local asset. `replace` is only allowed when it equals `plugin_id`:
    /// replace updates portable content in place and never changes an asset's plugin.
    pub(crate) existing_plugin_id: Option<String>,
    pub(crate) differences: Vec<String>,
    pub(crate) valid: bool,
    pub(crate) reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct ImportPreview {
    pub(crate) format_version: u32,
    pub(crate) digest: String,
    pub(crate) folder_count: usize,
    pub(crate) tag_count: usize,
    pub(crate) sessions: Vec<ImportPreviewSession>,
    pub(crate) missing_plugins: Vec<String>,
    pub(crate) warnings: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct ImportApplyDecision {
    pub(crate) index: usize,
    #[ts(type = "'create' | 'replace' | 'skip'")]
    pub(crate) action: String,
    /// Required for `replace`: the target asset's config revision shown by the preview.
    #[serde(default)]
    #[ts(optional, type = "number | null")]
    pub(crate) expected_revision: Option<u64>,
    /// Required for `replace`: the target asset's definition revision shown by the preview.
    #[serde(default)]
    #[ts(optional, type = "number | null")]
    pub(crate) expected_definition_revision: Option<u64>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct ImportApplyResult {
    pub(crate) created: Vec<String>,
    pub(crate) replaced: Vec<String>,
    pub(crate) skipped: Vec<String>,
    pub(crate) changed_session_ids: Vec<String>,
    pub(crate) warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub(crate) struct LibraryResetResult {
    pub(crate) backup_path: String,
    pub(crate) removed_session_count: usize,
    pub(crate) removed_folder_count: usize,
    pub(crate) removed_tag_count: usize,
    pub(crate) removed_template_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct E2eLibrarySeedResult {
    pub(crate) count: usize,
    pub(crate) sequence: u64,
}

fn connector_available(state: &AppState, plugin_id: &str) -> bool {
    crate::kernel::plugin_adapter::PluginId::parse(plugin_id)
        .ok()
        .and_then(|pid| state.plugins.contribution::<SessionConnectHandler>(&pid))
        .is_some()
}

/// Host services the exchange flow needs. Implemented by `AppState` in production and by an
/// isolated test double in unit tests so preview/apply semantics are covered without a Tauri app.
trait ImportEnvironment {
    fn session_library(&self) -> &SessionLibrary;
    fn connector_available(&self, plugin_id: &str) -> bool;
    fn project_asset(
        &self,
        plugin_id: &str,
        params: &Value,
        definition: &Value,
    ) -> Result<ProjectedSessionAsset, String>;
    fn validate_asset(
        &self,
        plugin_id: &str,
        params: &Value,
        definition: &Value,
    ) -> Result<(), String>;
    fn cleanup_credentials(&self, detail: &SessionDetail);

    /// Retire credentials after a same-asset Replace. Defaults to deletion cleanup for test
    /// environments; the real AppState keeps generations still held by captured handles/pins.
    fn retire_replaced_credentials(&self, detail: &SessionDetail) {
        self.cleanup_credentials(detail);
    }
}

impl ImportEnvironment for AppState {
    fn session_library(&self) -> &SessionLibrary {
        &self.session_library
    }

    fn connector_available(&self, plugin_id: &str) -> bool {
        connector_available(self, plugin_id)
    }

    fn project_asset(
        &self,
        plugin_id: &str,
        params: &Value,
        definition: &Value,
    ) -> Result<ProjectedSessionAsset, String> {
        let handler = self
            .plugins
            .contribution_by_str::<SessionConfigHandler>(plugin_id)
            .ok_or_else(|| format!("plugin '{plugin_id}' has no session asset policy"))?;
        let project = handler.project_asset.ok_or_else(|| {
            format!("plugin '{plugin_id}' does not declare a reusable asset projection")
        })?;
        project(params, definition)
    }

    fn validate_asset(
        &self,
        plugin_id: &str,
        params: &Value,
        definition: &Value,
    ) -> Result<(), String> {
        let handler = self
            .plugins
            .contribution_by_str::<SessionConfigHandler>(plugin_id);
        validate_session_asset(plugin_id, handler.as_deref(), params, definition)
    }

    fn cleanup_credentials(&self, detail: &SessionDetail) {
        cleanup_credentials_for_detail(self, detail);
    }

    fn retire_replaced_credentials(&self, detail: &SessionDetail) {
        retire_replaced_credentials(self, detail);
    }
}

fn folder_depth(folder_id: &str, folders: &HashMap<&str, &Folder>) -> usize {
    let mut depth = 0;
    let mut cursor = folder_id;
    while let Some(folder) = folders.get(cursor) {
        depth += 1;
        match folder.parent_id.as_deref() {
            Some(parent) if depth < 1024 => cursor = parent,
            _ => break,
        }
    }
    depth
}

/// Write `bytes` to `target` through a uniquely named temporary file in the same directory and
/// then rename it over the destination. Readers never observe a partially written export; on any
/// failure the temporary file is removed (best effort) and the previous destination is untouched.
fn write_export_atomically(target: &std::path::Path, bytes: &[u8]) -> Result<(), AppError> {
    let parent = target
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| std::path::Path::new("."));
    std::fs::create_dir_all(parent).map_err(|error| {
        AppError::new(
            "session_library_export_failed",
            format!("create export directory failed: {error}"),
        )
    })?;
    let file_name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .ok_or_else(|| {
            AppError::new(
                "session_library_export_failed",
                format!(
                    "write export file failed: invalid export path {}",
                    target.display()
                ),
            )
        })?;
    let temporary = parent.join(format!(
        ".{file_name}.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let outcome = (|| -> std::io::Result<()> {
        use std::io::Write as _;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, target)
    })();
    if let Err(error) = outcome {
        let _ = std::fs::remove_file(&temporary);
        return Err(AppError::new(
            "session_library_export_failed",
            format!("write export file failed: {error}"),
        ));
    }
    Ok(())
}

fn export_library_inner(
    env: &dyn ImportEnvironment,
    path: &str,
    scope: ExportScopeRequest,
) -> Result<ExportResult, AppError> {
    let library = env.session_library();
    // One read transaction provides folders, tags, all summaries, details and definitions; no
    // concurrent commit can mix rows from different library states into one export file.
    let export = library.export_snapshot().map_err(library_error)?;
    let snapshot = &export.snapshot;
    let rows_by_id: HashMap<&str, &ExportSessionRecord> = export
        .sessions
        .iter()
        .map(|record| (record.detail.summary.id.as_str(), record))
        .collect();
    let folder_by_id: HashMap<&str, &Folder> = snapshot
        .folders
        .iter()
        .map(|folder| (folder.id.as_str(), folder))
        .collect();
    let tag_ids: HashSet<&str> = snapshot.tags.iter().map(|tag| tag.id.as_str()).collect();
    let mut warnings: Vec<String> = Vec::new();

    // (selected session ids in output order, exported folder ids parent-first, exported tag ids)
    let (session_ids, folder_ids, exported_tag_ids): (Vec<String>, Vec<String>, Vec<String>) =
        match &scope {
            ExportScopeRequest::All => (
                snapshot
                    .sessions
                    .iter()
                    .map(|summary| summary.id.as_str().to_string())
                    .collect(),
                snapshot
                    .folders
                    .iter()
                    .map(|folder| folder.id.clone())
                    .collect(),
                snapshot.tags.iter().map(|tag| tag.id.clone()).collect(),
            ),
            ExportScopeRequest::Sessions { ids } => {
                let mut seen: HashSet<String> = HashSet::new();
                let mut selected: Vec<String> = Vec::new();
                let mut folder_set: HashSet<String> = HashSet::new();
                let mut tag_set: HashSet<String> = HashSet::new();
                for id in ids {
                    if !seen.insert(id.clone()) {
                        continue;
                    }
                    let summary = &rows_by_id
                        .get(id.as_str())
                        .ok_or_else(|| {
                            AppError::new(
                                "session_library_not_found",
                                format!("session not found: {id}"),
                            )
                        })?
                        .detail
                        .summary;
                    let mut cursor = summary.folder_id.clone();
                    while let Some(folder_id) = cursor {
                        if !folder_set.insert(folder_id.clone()) {
                            break;
                        }
                        let Some(folder) = folder_by_id.get(folder_id.as_str()) else {
                            break;
                        };
                        cursor = folder.parent_id.clone();
                    }
                    for tag_id in &summary.tag_ids {
                        if tag_ids.contains(tag_id.as_str()) {
                            tag_set.insert(tag_id.clone());
                        }
                    }
                    selected.push(id.clone());
                }
                let mut folders: Vec<String> = folder_set.into_iter().collect();
                folders.sort_by_key(|folder_id| folder_depth(folder_id, &folder_by_id));
                let tags = snapshot
                    .tags
                    .iter()
                    .filter(|tag| tag_set.contains(&tag.id))
                    .map(|tag| tag.id.clone())
                    .collect();
                (selected, folders, tags)
            }
            ExportScopeRequest::Folder { folder_id } => {
                if !folder_by_id.contains_key(folder_id.as_str()) {
                    return Err(AppError::new(
                        "session_library_not_found",
                        format!("folder not found: {folder_id}"),
                    ));
                }
                // Breadth-first subtree order keeps every parent before its children.
                let mut subtree: Vec<String> = Vec::new();
                let mut frontier: Vec<String> = vec![folder_id.clone()];
                while !frontier.is_empty() {
                    let mut next: Vec<String> = Vec::new();
                    for current in frontier {
                        if subtree.contains(&current) {
                            continue;
                        }
                        subtree.push(current.clone());
                        for folder in &snapshot.folders {
                            if folder.parent_id.as_deref() == Some(current.as_str()) {
                                next.push(folder.id.clone());
                            }
                        }
                    }
                    frontier = next;
                }
                let subtree_set: HashSet<&str> = subtree.iter().map(String::as_str).collect();
                let mut selected: Vec<String> = Vec::new();
                let mut tag_set: HashSet<String> = HashSet::new();
                for summary in &snapshot.sessions {
                    if summary
                        .folder_id
                        .as_deref()
                        .is_some_and(|folder| subtree_set.contains(folder))
                    {
                        selected.push(summary.id.as_str().to_string());
                        for tag_id in &summary.tag_ids {
                            if tag_ids.contains(tag_id.as_str()) {
                                tag_set.insert(tag_id.clone());
                            }
                        }
                    }
                }
                let tags = snapshot
                    .tags
                    .iter()
                    .filter(|tag| tag_set.contains(&tag.id))
                    .map(|tag| tag.id.clone())
                    .collect();
                (selected, subtree, tags)
            }
        };

    let folder_scope_root: Option<&str> = match &scope {
        ExportScopeRequest::Folder { folder_id } => Some(folder_id.as_str()),
        _ => None,
    };
    let exported_folder_set: HashSet<&str> = folder_ids.iter().map(String::as_str).collect();
    let mut folders: Vec<ExchangeFolder> = Vec::with_capacity(folder_ids.len());
    for folder_id in &folder_ids {
        let Some(folder) = folder_by_id.get(folder_id.as_str()) else {
            continue;
        };
        let parent_id = if folder_scope_root == Some(folder_id.as_str()) {
            None
        } else {
            folder
                .parent_id
                .clone()
                .filter(|parent| exported_folder_set.contains(parent.as_str()))
        };
        folders.push(ExchangeFolder {
            id: folder.id.clone(),
            parent_id,
            name: folder.name.clone(),
        });
    }
    let exported_tag_set: HashSet<&str> = exported_tag_ids.iter().map(String::as_str).collect();
    let tags: Vec<ExchangeTag> = snapshot
        .tags
        .iter()
        .filter(|tag| exported_tag_set.contains(tag.id.as_str()))
        .map(|tag| ExchangeTag {
            id: tag.id.clone(),
            name: tag.name.clone(),
        })
        .collect();

    let mut sessions: Vec<ExchangeSession> = Vec::with_capacity(session_ids.len());
    for session_id in &session_ids {
        let record = rows_by_id.get(session_id.as_str()).ok_or_else(|| {
            AppError::new(
                "session_library_not_found",
                format!("session not found: {session_id}"),
            )
        })?;
        let detail = &record.detail;
        let definition_record = &record.definition;
        let projected = env
            .project_asset(
                &detail.summary.plugin_id,
                &detail.params,
                &definition_record.definition,
            )
            .map_err(|error| {
                AppError::new(
                    "session_library_export_failed",
                    format!(
                        "session \"{}\" cannot be exported by plugin '{}': {error}",
                        detail.summary.name, detail.summary.plugin_id
                    ),
                )
            })?;
        let sanitized_params = projected.params;
        if sanitized_params != detail.params {
            warnings.push(format!(
                "session \"{}\": secret or credential parameter fields were omitted from the export",
                detail.summary.name
            ));
        }
        let sanitized_definition = projected.definition;
        if sanitized_definition != definition_record.definition {
            warnings.push(format!(
                "session \"{}\": secret or credential definition fields were omitted from the export",
                detail.summary.name
            ));
        }
        let session_tag_ids: Vec<String> = detail
            .summary
            .tag_ids
            .iter()
            .filter(|tag_id| exported_tag_set.contains(tag_id.as_str()))
            .cloned()
            .collect();
        let folder_id = detail
            .summary
            .folder_id
            .clone()
            .filter(|folder| exported_folder_set.contains(folder.as_str()));
        sessions.push(ExchangeSession {
            id: detail.summary.id.as_str().to_string(),
            name: detail.summary.name.clone(),
            plugin_id: detail.summary.plugin_id.clone(),
            endpoint: detail.summary.endpoint.clone(),
            params: sanitized_params,
            transfer_enabled: detail.summary.transfer_enabled,
            transfer_protocol: detail.summary.transfer_protocol.clone(),
            send_bar_enabled: detail.summary.send_bar_enabled,
            favorite: detail.summary.favorite,
            folder_id,
            tag_ids: session_tag_ids,
            definition: sanitized_definition,
        });
    }

    let file = ExchangeFile {
        format: EXCHANGE_FORMAT.to_string(),
        format_version: EXCHANGE_FORMAT_VERSION,
        exported_at: now_ms(),
        folders,
        tags,
        sessions,
    };
    let bytes = serde_json::to_vec_pretty(&file).map_err(|error| {
        AppError::new(
            "session_library_export_failed",
            format!("serialize export failed: {error}"),
        )
    })?;
    let target = std::path::Path::new(path);
    write_export_atomically(target, &bytes)?;
    Ok(ExportResult {
        path: path.to_string(),
        format_version: EXCHANGE_FORMAT_VERSION,
        session_count: file.sessions.len(),
        folder_count: file.folders.len(),
        tag_count: file.tags.len(),
        warnings,
    })
}

fn import_invalid(detail: impl Into<String>) -> AppError {
    AppError::new("session_library_import_invalid", detail)
}

/// Stable parent-before-child order for archive folders; rejects cycles and duplicate ids.
fn ordered_archive_folders(archive: &ExchangeFile) -> Result<Vec<usize>, AppError> {
    let mut seen: HashSet<&str> = HashSet::new();
    for folder in &archive.folders {
        if folder.id.trim().is_empty() {
            return Err(import_invalid("a folder entry has an empty id"));
        }
        if folder.name.trim().is_empty() {
            return Err(import_invalid(format!(
                "folder {} has an empty name",
                folder.id
            )));
        }
        if !seen.insert(folder.id.as_str()) {
            return Err(import_invalid(format!(
                "duplicate folder id in import file: {}",
                folder.id
            )));
        }
    }
    let mut emitted: HashSet<&str> = HashSet::new();
    let mut order: Vec<usize> = Vec::new();
    let mut remaining: Vec<usize> = (0..archive.folders.len()).collect();
    loop {
        let mut next_remaining: Vec<usize> = Vec::new();
        let mut progressed = false;
        for &index in &remaining {
            let folder = &archive.folders[index];
            let parent_ready = match folder.parent_id.as_deref() {
                None => true,
                Some(parent) if !seen.contains(parent) => true,
                Some(parent) => emitted.contains(parent),
            };
            if parent_ready {
                order.push(index);
                emitted.insert(folder.id.as_str());
                progressed = true;
            } else {
                next_remaining.push(index);
            }
        }
        remaining = next_remaining;
        if remaining.is_empty() {
            break;
        }
        if !progressed {
            return Err(import_invalid(
                "folder tree contains a cycle or a missing parent chain",
            ));
        }
    }
    Ok(order)
}

fn validate_archive(archive: &ExchangeFile) -> Result<(), AppError> {
    if archive.format != EXCHANGE_FORMAT {
        return Err(import_invalid(format!(
            "unsupported import format: {}",
            archive.format
        )));
    }
    if archive.format_version != EXCHANGE_FORMAT_VERSION {
        return Err(import_invalid(format!(
            "unsupported import formatVersion: {}",
            archive.format_version
        )));
    }
    let _ = ordered_archive_folders(archive)?;
    let mut tag_ids: HashSet<&str> = HashSet::new();
    for tag in &archive.tags {
        if tag.id.trim().is_empty() || tag.name.trim().is_empty() {
            return Err(import_invalid("a tag entry has an empty id or name"));
        }
        if !tag_ids.insert(tag.id.as_str()) {
            return Err(import_invalid(format!(
                "duplicate tag id in import file: {}",
                tag.id
            )));
        }
    }
    let mut session_ids: HashSet<&str> = HashSet::new();
    for session in &archive.sessions {
        if session.id.trim().is_empty() {
            return Err(import_invalid("a session entry has an empty id"));
        }
        if !session_ids.insert(session.id.as_str()) {
            return Err(import_invalid(format!(
                "duplicate session id in import file: {}",
                session.id
            )));
        }
    }
    Ok(())
}

/// Ask the plugin for its declared reusable projection of an imported asset and validate the
/// resulting params/definition. The host never copies raw archive fields itself.
fn normalize_import_session_payload(
    env: &dyn ImportEnvironment,
    session: &ExchangeSession,
) -> Result<(Value, Value), String> {
    let projected = env.project_asset(&session.plugin_id, &session.params, &session.definition)?;
    env.validate_asset(&session.plugin_id, &projected.params, &projected.definition)?;
    Ok((projected.params, projected.definition))
}

fn build_import_preview(
    env: &dyn ImportEnvironment,
    archive: &ExchangeFile,
    digest: String,
) -> Result<ImportPreview, AppError> {
    let archive_folder_ids: HashSet<&str> = archive.folders.iter().map(|f| f.id.as_str()).collect();
    let mut warnings: Vec<String> = Vec::new();
    for folder in &archive.folders {
        if let Some(parent) = folder.parent_id.as_deref() {
            if !archive_folder_ids.contains(parent) {
                warnings.push(format!(
                    "folder \"{}\": missing parent folder was moved to the library root",
                    folder.name
                ));
            }
        }
    }
    let mut missing_plugins: Vec<String> = Vec::new();
    let mut sessions: Vec<ImportPreviewSession> = Vec::with_capacity(archive.sessions.len());
    for (index, session) in archive.sessions.iter().enumerate() {
        let mut differences: Vec<String> = Vec::new();
        let existing = match env.session_library().get_session(&session.id) {
            Ok(detail) => Some(detail),
            Err(SessionLibraryError::NotFound { .. }) => None,
            Err(error) => return Err(library_error(error)),
        };
        let existing_revision = existing.as_ref().map(|detail| detail.summary.revision);
        let existing_definition_revision = existing
            .as_ref()
            .map(|detail| detail.summary.definition_revision);
        let existing_plugin_id = existing
            .as_ref()
            .map(|detail| detail.summary.plugin_id.clone());
        let mut valid = true;
        let mut reason: Option<String> = None;
        let plugin_ok = env.connector_available(&session.plugin_id);
        let normalized = normalize_import_session_payload(env, session);
        if !plugin_ok {
            valid = false;
            reason = Some("missing_plugin".to_string());
            if !missing_plugins.contains(&session.plugin_id) {
                missing_plugins.push(session.plugin_id.clone());
            }
        }
        if normalized.is_err() && plugin_ok {
            valid = false;
            reason = Some("invalid_config".to_string());
        }
        if let Ok((params, definition)) = &normalized {
            if *params != session.params || *definition != session.definition {
                warnings.push(format!(
                    "session \"{}\": sensitive or definition-owned fields were normalized on import",
                    session.name
                ));
            }
            if session.name.trim().is_empty()
                || session.plugin_id.trim().is_empty()
                || session.endpoint.trim().is_empty()
            {
                valid = false;
                reason.get_or_insert_with(|| "invalid_config".to_string());
            } else if plugin_ok
                && env
                    .validate_asset(&session.plugin_id, params, definition)
                    .is_err()
            {
                valid = false;
                reason.get_or_insert_with(|| "invalid_config".to_string());
            }
            if let Some(folder_id) = session.folder_id.as_deref() {
                if !archive_folder_ids.contains(folder_id) {
                    warnings.push(format!(
                        "session \"{}\": unknown folder reference was cleared",
                        session.name
                    ));
                }
            }
            if let Some(existing) = &existing {
                let existing_definition = env
                    .session_library()
                    .get_definition(&session.id)
                    .map(|record| record.definition)
                    .unwrap_or(Value::Null);
                if existing.summary.name != session.name {
                    differences.push("name".to_string());
                }
                if existing.summary.plugin_id != session.plugin_id {
                    differences.push("pluginId".to_string());
                }
                if existing.summary.endpoint != session.endpoint {
                    differences.push("endpoint".to_string());
                }
                if existing.params != *params {
                    differences.push("params".to_string());
                }
                if existing_definition != *definition {
                    differences.push("definition".to_string());
                }
                if existing.summary.transfer_enabled != session.transfer_enabled {
                    differences.push("transferEnabled".to_string());
                }
                if existing.summary.transfer_protocol != session.transfer_protocol {
                    differences.push("transferProtocol".to_string());
                }
                if existing.summary.send_bar_enabled != session.send_bar_enabled {
                    differences.push("sendBarEnabled".to_string());
                }
                // `favorite`, `folderId` and `tagIds` are local-only state: replace preserves
                // them, so they are deliberately not reported as replaceable differences.
            }
        }
        sessions.push(ImportPreviewSession {
            index,
            name: session.name.clone(),
            plugin_id: session.plugin_id.clone(),
            endpoint: session.endpoint.clone(),
            conflicts: existing.is_some(),
            existing_id: existing.map(|detail| detail.summary.id.as_str().to_string()),
            existing_revision,
            existing_definition_revision,
            existing_plugin_id,
            differences,
            valid,
            reason,
        });
    }
    Ok(ImportPreview {
        format_version: archive.format_version,
        digest,
        folder_count: archive.folders.len(),
        tag_count: archive.tags.len(),
        sessions,
        missing_plugins,
        warnings,
    })
}

fn load_import(
    env: &dyn ImportEnvironment,
    path: &str,
) -> Result<(ExchangeFile, ImportPreview), AppError> {
    let bytes = std::fs::read(path)
        .map_err(|error| import_invalid(format!("cannot read import file: {error}")))?;
    let digest = sha256_hex(&bytes);
    let archive: ExchangeFile = serde_json::from_slice(&bytes)
        .map_err(|error| import_invalid(format!("invalid import file: {error}")))?;
    validate_archive(&archive)?;
    let preview = build_import_preview(env, &archive, digest)?;
    Ok((archive, preview))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ImportPlanDecision {
    Create,
    Replace {
        target_id: String,
        expected_revision: u64,
        expected_definition_revision: u64,
    },
    Skip,
}

fn plan_import_actions(
    preview: &ImportPreview,
    decisions: &[ImportApplyDecision],
) -> Result<Vec<ImportPlanDecision>, AppError> {
    let mut chosen: HashMap<usize, ImportApplyDecision> = HashMap::new();
    for decision in decisions {
        if decision.index >= preview.sessions.len() {
            return Err(import_invalid(format!(
                "decision index {} is out of range",
                decision.index
            )));
        }
        match decision.action.as_str() {
            "create" | "replace" | "skip" => {}
            other => {
                return Err(import_invalid(format!(
                    "unknown import action \"{other}\" for index {}",
                    decision.index
                )))
            }
        }
        if chosen.insert(decision.index, decision.clone()).is_some() {
            return Err(import_invalid(format!(
                "duplicate decision for session index {}",
                decision.index
            )));
        }
    }
    let mut plan: Vec<ImportPlanDecision> = Vec::with_capacity(preview.sessions.len());
    for (index, session) in preview.sessions.iter().enumerate() {
        let Some(decision) = chosen.get(&index) else {
            plan.push(ImportPlanDecision::Skip);
            continue;
        };
        match decision.action.as_str() {
            "skip" => plan.push(ImportPlanDecision::Skip),
            "create" => {
                if !session.valid {
                    return Err(import_invalid(format!(
                        "session at index {index} cannot be imported: {}",
                        session.reason.as_deref().unwrap_or("invalid_session")
                    )));
                }
                plan.push(ImportPlanDecision::Create);
            }
            "replace" => {
                if !session.valid {
                    return Err(import_invalid(format!(
                        "session at index {index} cannot be imported: {}",
                        session.reason.as_deref().unwrap_or("invalid_session")
                    )));
                }
                let Some(target_id) = session.existing_id.clone() else {
                    return Err(import_invalid(format!(
                        "session at index {index} has no existing local asset with id {}; replace is not possible",
                        session.existing_id.as_deref().unwrap_or("<missing>")
                    )));
                };
                let Some(expected_revision) = decision.expected_revision else {
                    return Err(import_invalid(format!(
                        "replace decision for index {index} must pin the previewed local revision"
                    )));
                };
                let Some(expected_definition_revision) = decision.expected_definition_revision
                else {
                    return Err(import_invalid(format!(
                        "replace decision for index {index} must pin the previewed local definition revision"
                    )));
                };
                if session.existing_plugin_id.as_deref() != Some(session.plugin_id.as_str()) {
                    return Err(import_invalid(format!(
                        "replace decision for index {index} cannot change plugin: local asset uses '{}' but archive session uses '{}'",
                        session.existing_plugin_id.as_deref().unwrap_or("<missing>"),
                        session.plugin_id
                    )));
                }
                plan.push(ImportPlanDecision::Replace {
                    target_id,
                    expected_revision,
                    expected_definition_revision,
                });
            }
            _ => unreachable!("action strings validated above"),
        }
    }
    Ok(plan)
}

fn build_import_plan(
    env: &dyn ImportEnvironment,
    archive: &ExchangeFile,
    planned: &[ImportPlanDecision],
) -> Result<crate::kernel::session_library::ImportApplyPlan, AppError> {
    use crate::kernel::session_library::{
        ImportApplyPlan, ImportFolderSpec, ImportSessionDecision, ImportSessionSpec, ImportTagSpec,
    };

    let archive_folders: HashMap<&str, &ExchangeFolder> = archive
        .folders
        .iter()
        .map(|folder| (folder.id.as_str(), folder))
        .collect();
    let archive_tags: HashMap<&str, &ExchangeTag> = archive
        .tags
        .iter()
        .map(|tag| (tag.id.as_str(), tag))
        .collect();

    // Only folders/tags reachable from a `Create` session are created. Replace keeps the local
    // asset's folder/favorite/tags, and skipped/invalid entries produce no side effects, not even
    // unused folders or tags.
    let mut needed_folders: HashSet<&str> = HashSet::new();
    let mut needed_tags: HashSet<&str> = HashSet::new();
    for (session, decision) in archive.sessions.iter().zip(planned.iter()) {
        if !matches!(decision, ImportPlanDecision::Create) {
            continue;
        }
        let mut cursor = session.folder_id.as_deref();
        while let Some(folder_id) = cursor {
            if needed_folders.contains(folder_id) {
                break;
            }
            let Some(folder) = archive_folders.get(folder_id) else {
                break;
            };
            needed_folders.insert(folder_id);
            cursor = folder.parent_id.as_deref();
        }
        for tag_id in &session.tag_ids {
            if archive_tags.contains_key(tag_id.as_str()) {
                needed_tags.insert(tag_id.as_str());
            }
        }
    }

    let mut folders = Vec::new();
    for index in ordered_archive_folders(archive)? {
        let folder = &archive.folders[index];
        if !needed_folders.contains(folder.id.as_str()) {
            continue;
        }
        let parent_archive_id = folder
            .parent_id
            .as_deref()
            .filter(|parent| needed_folders.contains(parent))
            .map(str::to_string);
        folders.push(ImportFolderSpec {
            archive_id: folder.id.clone(),
            parent_archive_id,
            name: folder.name.clone(),
        });
    }
    let tags: Vec<ImportTagSpec> = archive
        .tags
        .iter()
        .filter(|tag| needed_tags.contains(tag.id.as_str()))
        .map(|tag| ImportTagSpec {
            archive_id: tag.id.clone(),
            name: tag.name.clone(),
        })
        .collect();

    let mut sessions = Vec::with_capacity(archive.sessions.len());
    for (session, decision) in archive.sessions.iter().zip(planned.iter()) {
        // Replace preserves local placement and tags, so archive folder/tag references only
        // travel with Create sessions.
        let (folder_archive_id, tag_archive_ids) = if matches!(decision, ImportPlanDecision::Create)
        {
            (
                session
                    .folder_id
                    .as_deref()
                    .filter(|folder_id| needed_folders.contains(folder_id))
                    .map(str::to_string),
                session
                    .tag_ids
                    .iter()
                    .filter(|tag_id| needed_tags.contains(tag_id.as_str()))
                    .cloned()
                    .collect(),
            )
        } else {
            (None, Vec::new())
        };
        let kernel_decision = match decision {
            ImportPlanDecision::Skip => ImportSessionDecision::Skip,
            ImportPlanDecision::Create => ImportSessionDecision::Create,
            ImportPlanDecision::Replace {
                target_id,
                expected_revision,
                expected_definition_revision,
            } => ImportSessionDecision::Replace {
                target_id: target_id.clone(),
                expected_revision: *expected_revision,
                expected_definition_revision: *expected_definition_revision,
            },
        };
        let (params, definition) = if matches!(kernel_decision, ImportSessionDecision::Skip) {
            (Value::Null, Value::Null)
        } else {
            normalize_import_session_payload(env, session).map_err(import_invalid)?
        };
        sessions.push(ImportSessionSpec {
            archive_id: session.id.clone(),
            decision: kernel_decision,
            name: session.name.clone(),
            plugin_id: session.plugin_id.clone(),
            endpoint: session.endpoint.clone(),
            params,
            transfer_enabled: session.transfer_enabled,
            transfer_protocol: session.transfer_protocol.clone(),
            send_bar_enabled: session.send_bar_enabled,
            favorite: session.favorite,
            definition,
            folder_archive_id,
            tag_archive_ids,
        });
    }
    Ok(ImportApplyPlan {
        folders,
        tags,
        sessions,
    })
}

fn execute_import(
    env: &dyn ImportEnvironment,
    archive: &ExchangeFile,
    planned: &[ImportPlanDecision],
    warnings: &[String],
) -> Result<ImportApplyResult, AppError> {
    let plan = build_import_plan(env, archive, planned)?;
    let commit = env
        .session_library()
        .apply_import(&plan)
        .map_err(library_error)?;
    for detail in &commit.value.replaced_details {
        env.retire_replaced_credentials(detail);
    }
    let outcome = commit.value;
    Ok(ImportApplyResult {
        created: outcome.created,
        replaced: outcome.replaced,
        skipped: outcome.skipped,
        changed_session_ids: outcome.changed_session_ids,
        warnings: warnings.to_vec(),
    })
}

#[tauri::command]
pub async fn session_library_export(
    state: State<'_, AppState>,
    path: String,
    scope: ExportScopeRequest,
) -> Result<ExportResult, AppError> {
    export_library_inner(&*state, &path, scope)
}

#[tauri::command]
pub async fn session_library_import_preview(
    state: State<'_, AppState>,
    path: String,
) -> Result<ImportPreview, AppError> {
    let (_archive, preview) = load_import(&*state, &path)?;
    Ok(preview)
}

#[tauri::command]
pub async fn session_library_import_apply(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    expected_digest: String,
    decisions: Vec<ImportApplyDecision>,
) -> Result<ImportApplyResult, AppError> {
    let (archive, preview) = load_import(&*state, &path)?;
    if preview.digest != expected_digest.trim().to_ascii_lowercase() {
        return Err(AppError::new(
            "session_library_import_changed",
            "the import file changed after preview; preview again before applying",
        ));
    }
    let planned = plan_import_actions(&preview, &decisions)?;
    // Import Replace does not stage new credentials, but it retires the replaced rows' old
    // generations after commit. Serialize the whole apply + retirement with the orphan sweep for
    // the same reason ordinary rotation is serialized: a sweep that checked runtime before a
    // connect pinned an old generation must not delete it after the import commit.
    let coordination = lock_credential_coordination(&state)?;
    let result = execute_import(&*state, &archive, &planned, &preview.warnings)?;
    drop(coordination);
    if !result.changed_session_ids.is_empty() {
        // The import is one kernel transaction; publish one authoritative snapshot for the
        // created/replaced rows and any folders/tags that became reachable from them. The rows
        // are already committed: an emission failure is logged and the result is still returned.
        return Ok(publish_after_commit(result, "会话库导入", || {
            emit_resync(&app, "library_imported")
        }));
    }
    Ok(result)
}

/// Explicit, user-confirmed reset of the Session Library. A consistent SQLite backup is created
/// first; only after it succeeds are library rows cleared atomically. Live instances are detached
/// as temporary ones, their old credentials are retired, and one authoritative resync is emitted.
#[tauri::command]
pub async fn session_library_reset(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<LibraryResetResult, AppError> {
    let commit = state
        .session_library
        .reset_library()
        .map_err(library_error)?;
    let outcome = commit.value;
    if let Ok(mut store) = state.session_store.lock() {
        for detail in &outcome.removed_sessions {
            store.detach_saved_session(detail.summary.id.as_str());
        }
    } else {
        log::warn!(
            "会话库已重置，但会话运行态存储锁不可用，无法解除实例绑定（实例将保持为临时绑定）"
        );
    }
    for detail in &outcome.removed_sessions {
        cleanup_credentials_for_detail(&state, detail);
    }
    let result = LibraryResetResult {
        backup_path: outcome.backup_path.to_string_lossy().into_owned(),
        removed_session_count: outcome.removed_sessions.len(),
        removed_folder_count: outcome.removed_folder_ids.len(),
        removed_tag_count: outcome.removed_tag_ids.len(),
        removed_template_count: outcome.removed_template_ids.len(),
    };
    // The reset transaction and its backup path are committed; a failed resync emission is
    // logged and must not hide the returned backup path.
    Ok(publish_after_commit(result, "会话库重置", || {
        emit_resync(&app, "library_reset")
    }))
}

/// Test-only deterministic benchmark seed. Available exclusively in the isolated E2E build
/// (debug build running under the `com.tauterm.e2e` identifier) against an empty library.
#[tauri::command]
pub fn session_library_e2e_seed(
    app: AppHandle,
    state: State<'_, AppState>,
    count: usize,
) -> Result<E2eLibrarySeedResult, AppError> {
    if app.config().identifier != "com.tauterm.e2e" {
        return Err(AppError::new(
            "session_library_unavailable",
            "benchmark seeding is available only in the isolated com.tauterm.e2e harness",
        ));
    }
    #[cfg(debug_assertions)]
    {
        let commit = state
            .session_library
            .seed_e2e_benchmark_library(count)
            .map_err(library_error)?;
        let result = E2eLibrarySeedResult {
            count: commit.value,
            sequence: commit.change.sequence,
        };
        Ok(publish_after_commit(
            result,
            "会话库基准种子",
            || emit_resync(&app, "library_e2e_seed"),
        ))
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = count;
        Err(AppError::new(
            "session_library_unavailable",
            "benchmark seeding is not compiled into release builds",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kernel::session_library::LEGACY_SESSION_LIBRARY_FILE_NAME;
    use std::path::Path;

    fn open_library(dir: &Path) -> SessionLibrary {
        let db = dir
            .join(SESSION_LIBRARY_SUBDIR)
            .join(crate::kernel::session_library::SESSION_LIBRARY_DB_FILE_NAME);
        let legacy = dir.join(LEGACY_SESSION_LIBRARY_FILE_NAME);
        let (library, _init) = SessionLibrary::open(db, legacy).expect("open test library");
        library
    }

    struct TestEnv {
        library: SessionLibrary,
        missing_plugins: Vec<String>,
        invalid_plugins: Vec<String>,
        cleaned: std::cell::RefCell<Vec<String>>,
    }

    impl TestEnv {
        fn new(library: SessionLibrary) -> Self {
            Self {
                library,
                missing_plugins: Vec::new(),
                invalid_plugins: Vec::new(),
                cleaned: std::cell::RefCell::new(Vec::new()),
            }
        }
    }

    impl ImportEnvironment for TestEnv {
        fn session_library(&self) -> &SessionLibrary {
            &self.library
        }

        fn connector_available(&self, plugin_id: &str) -> bool {
            !self
                .missing_plugins
                .iter()
                .any(|missing| missing == plugin_id)
        }

        fn project_asset(
            &self,
            plugin_id: &str,
            params: &Value,
            definition: &Value,
        ) -> Result<ProjectedSessionAsset, String> {
            if !params.is_object() {
                return Err("params must be a JSON object".into());
            }
            let mut params = params.clone();
            let mut definition = definition.clone();
            // Isolated test double for the production plugin policies: SSH publishes only its
            // connection identity, TRDP moves engineering state into the definition object.
            if plugin_id == "ssh" {
                let object = params.as_object_mut().unwrap();
                object.remove("password");
                object.remove("token");
                object.remove("credential_account");
                if let Some(nested) = object.get_mut("nested").and_then(Value::as_object_mut) {
                    nested.remove("private_key");
                    nested.remove("token");
                }
                if let Some(workspace) = definition
                    .get_mut("workspace")
                    .and_then(Value::as_object_mut)
                {
                    workspace.remove("apiKey");
                }
            } else if plugin_id == "trdp" {
                let object = params.as_object_mut().unwrap();
                object.remove("password");
                if object.contains_key("trdp_workspace") {
                    return Err(
                        "TRDP engineering workspace must use the definition API, not params.trdp_workspace"
                            .into(),
                    );
                }
            }
            Ok(ProjectedSessionAsset { params, definition })
        }

        fn validate_asset(
            &self,
            plugin_id: &str,
            params: &Value,
            _definition: &Value,
        ) -> Result<(), String> {
            if self
                .invalid_plugins
                .iter()
                .any(|invalid| invalid == plugin_id)
            {
                return Err("test validation failure".into());
            }
            if !params.is_object() {
                return Err("params must be a JSON object".into());
            }
            Ok(())
        }

        fn cleanup_credentials(&self, detail: &SessionDetail) {
            self.cleaned
                .borrow_mut()
                .push(detail.summary.id.as_str().to_string());
        }
    }

    fn create_via_library(
        library: &SessionLibrary,
        name: &str,
        plugin: &str,
        endpoint: &str,
    ) -> SessionDetail {
        let id = uuid::Uuid::new_v4().to_string();
        library
            .create_session_with_id(
                id,
                SessionInput {
                    name: name.into(),
                    plugin_id: plugin.into(),
                    endpoint: endpoint.into(),
                    params: serde_json::json!({ "encoding": "utf-8" }),
                    options: SessionOptions::default(),
                },
            )
            .expect("create")
            .value
    }

    fn connect_req(plugin: &str, endpoint: &str, params: Value) -> ConnectSessionRequest {
        ConnectSessionRequest {
            endpoint: endpoint.into(),
            params,
            name: None,
            plugin_id: plugin.into(),
            transfer_enabled: None,
            transfer_protocol: None,
            send_bar_enabled: None,
            session_id: None,
            initial_elevated: false,
            initial_channel_index: None,
            saved_session_id: None,
            preserve_captured: false,
            definition: None,
            definition_revision: None,
        }
    }

    fn bind_instance(
        store: &mut SessionStore,
        session_id: &str,
        asset_id: Option<&str>,
        definition: Value,
        revision: u64,
    ) {
        store
            .prepare_instance_source(
                session_id,
                InstanceSource {
                    saved_session_id: asset_id.map(str::to_string),
                    definition,
                    definition_revision: revision,
                },
            )
            .unwrap();
        let uuid = uuid::Uuid::parse_str(session_id).unwrap().to_string();
        store
            .create_container_session(
                crate::kernel::session_store::ContainerSessionCreateOptions {
                    name: "instance".into(),
                    plugin_id: "ssh".into(),
                    endpoint: "127.0.0.1:22".into(),
                    params: serde_json::json!({ "host": "127.0.0.1" }),
                    transfer_enabled: false,
                    transfer_protocol: None,
                    send_bar_enabled: false,
                    id_override: Some(uuid),
                },
                crate::kernel::session_store::ContainerSessionRuntime::default(),
            )
            .unwrap();
    }

    #[test]
    fn batch_patch_distinguishes_missing_folder_from_explicit_null() {
        let keep: BatchUpdatePatchRequest =
            serde_json::from_value(serde_json::json!({ "favorite": true })).unwrap();
        let (patch, has_fields) = keep.into_session_patch();
        assert!(!patch.folder_set);
        assert!(has_fields);
        assert_eq!(patch.favorite, Some(true));

        let root: BatchUpdatePatchRequest =
            serde_json::from_value(serde_json::json!({ "folderId": null })).unwrap();
        let (patch, _) = root.into_session_patch();
        assert!(patch.folder_set);
        assert_eq!(patch.folder_id, None);

        let moved: BatchUpdatePatchRequest =
            serde_json::from_value(serde_json::json!({ "folderId": "folder-a" })).unwrap();
        let (patch, _) = moved.into_session_patch();
        assert!(patch.folder_set);
        assert_eq!(patch.folder_id.as_deref(), Some("folder-a"));

        let empty: BatchUpdatePatchRequest = serde_json::from_value(serde_json::json!({})).unwrap();
        let (_, has_fields) = empty.into_session_patch();
        assert!(!has_fields);
    }

    #[test]
    fn batch_update_patch_conversion_preserves_tag_names_and_flags() {
        let request: BatchUpdatePatchRequest = serde_json::from_value(serde_json::json!({
            "folderId": "f1",
            "favorite": false,
            "addTags": ["lab", "critical"],
            "removeTags": ["old"],
            "transferEnabled": true,
            "sendBarEnabled": false
        }))
        .unwrap();
        let (patch, has_fields) = request.into_session_patch();
        assert!(has_fields);
        assert!(patch.folder_set);
        assert_eq!(patch.folder_id.as_deref(), Some("f1"));
        assert_eq!(patch.favorite, Some(false));
        assert_eq!(
            patch.add_tags,
            vec!["lab".to_string(), "critical".to_string()]
        );
        assert_eq!(patch.remove_tags, vec!["old".to_string()]);
        assert_eq!(patch.transfer_enabled, Some(true));
        assert_eq!(patch.send_bar_enabled, Some(false));
        assert!(patch.name.is_none());
    }

    #[test]
    fn batch_connect_plan_orders_capacity_duplicates_and_existing_instances() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let a = create_via_library(&library, "ssh a", "ssh", "10.0.0.1:22");
        let b = create_via_library(&library, "ssh b", "ssh", "10.0.0.2:22");
        let dup = create_via_library(&library, "ssh a dup", "ssh", "10.0.0.1:22");
        let mut store = SessionStore::new();
        let open_id = uuid::Uuid::new_v4().to_string();
        bind_instance(
            &mut store,
            &open_id,
            Some(b.summary.id.as_str()),
            Value::Null,
            0,
        );
        let stale_id = uuid::Uuid::new_v4().to_string();

        let ids = vec![
            a.summary.id.as_str().to_string(),
            b.summary.id.as_str().to_string(),
            dup.summary.id.as_str().to_string(),
            stale_id.clone(),
            a.summary.id.as_str().to_string(),
        ];
        let plan = build_batch_connect_plan(&library, &store, &ids, |plugin| plugin == "ssh")
            .expect("plan");
        assert_eq!(plan.capacity, 64);
        assert_eq!(plan.active_roots, 1);
        assert_eq!(plan.slots, 63);
        assert_eq!(
            plan.duplicate_target_ids,
            vec![dup.summary.id.as_str().to_string()]
        );
        assert_eq!(plan.items.len(), 4, "duplicate input ids are collapsed");
        assert_eq!(plan.items[0].status, "executable");
        assert_eq!(plan.items[0].reason, None);
        assert_eq!(plan.items[1].status, "already_open");
        assert_eq!(plan.items[1].existing_session_ids, vec![open_id.clone()]);
        assert_eq!(plan.items[2].status, "executable");
        assert_eq!(plan.items[2].reason, Some("duplicate_target"));
        assert_eq!(plan.items[3].status, "not_found");
        assert_eq!(plan.items[3].reason, Some("session_not_found"));
        for id in store.tab_ids() {
            if let Some(identity) = store.runtime_identity(&id) {
                let _ = store
                    .close_if_current(&identity)
                    .map(|c| c.join_resources());
            }
        }
    }

    #[test]
    fn batch_connect_plan_reports_over_capacity_and_invalid_plugins() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let a = create_via_library(&library, "a", "ssh", "10.0.0.1:22");
        let b = create_via_library(&library, "b", "ssh", "10.0.0.2:22");
        let store = SessionStore::new();

        let plan = build_batch_connect_plan(
            &library,
            &store,
            &[
                a.summary.id.as_str().to_string(),
                b.summary.id.as_str().to_string(),
            ],
            |_| true,
        )
        .unwrap();
        assert_eq!(plan.slots, 64);
        assert!(plan.items.iter().all(|item| item.status == "executable"));

        let invalid = build_batch_connect_plan(
            &library,
            &store,
            &[a.summary.id.as_str().to_string()],
            |_| false,
        )
        .unwrap();
        assert_eq!(invalid.items[0].status, "invalid");
        assert_eq!(invalid.items[0].reason, Some("connector_unavailable"));
    }

    #[test]
    fn resolved_saved_connect_forces_latest_library_configuration_and_definition() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let asset = create_via_library(&library, "saved", "ssh", "10.0.0.9:22");
        let asset_id = asset.summary.id.as_str().to_string();
        library
            .update_definition(
                &asset_id,
                1,
                serde_json::json!({ "format": "tauterm-trdp-workspace/v2", "objects": [] }),
            )
            .unwrap();
        let mut store = SessionStore::new();
        let mut request = connect_req("telnet", "stale:23", serde_json::json!({ "stale": true }));
        request.saved_session_id = Some(asset_id.clone());
        let runtime_session = uuid::Uuid::new_v4().to_string();
        request.session_id = Some(runtime_session.clone());
        let resolved = resolve_connect_request_with(&library, &mut store, request).unwrap();
        assert_eq!(
            resolved.saved_session_id.as_deref(),
            Some(asset_id.as_str())
        );
        assert_eq!(resolved.request.plugin_id, "ssh");
        assert_eq!(resolved.request.endpoint, "10.0.0.9:22");
        assert_eq!(resolved.request.name.as_deref(), Some("saved"));
        assert_eq!(
            resolved.request.params,
            serde_json::json!({ "encoding": "utf-8" })
        );
        assert_eq!(
            resolved.request.session_id.as_deref(),
            Some(runtime_session.as_str())
        );
        assert_eq!(resolved.request.definition_revision, Some(2));
        assert_eq!(
            resolved.request.definition.as_ref().unwrap()["format"],
            "tauterm-trdp-workspace/v2"
        );
    }

    #[test]
    fn resolved_temporary_connect_keeps_request_params_and_generates_a_uuid() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let mut store = SessionStore::new();
        let mut request = connect_req(
            "modbus",
            "tcp://127.0.0.1:502",
            serde_json::json!({ "mode": "tcp" }),
        );
        request.definition = Some(serde_json::json!({ "watchRows": [] }));
        request.definition_revision = Some(0);
        let resolved = resolve_connect_request_with(&library, &mut store, request).unwrap();
        assert_eq!(resolved.saved_session_id, None);
        assert!(uuid::Uuid::parse_str(resolved.request.session_id.as_deref().unwrap()).is_ok());
        assert_eq!(resolved.request.saved_session_id, None);
        assert_eq!(resolved.request.params["mode"], "tcp");
        assert_eq!(resolved.request.definition_revision, Some(0));
    }

    #[test]
    fn resolved_missing_saved_asset_is_rejected_and_never_falls_back_to_request_params() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let mut store = SessionStore::new();
        let mut request = connect_req(
            "ssh",
            "attacker:22",
            serde_json::json!({ "host": "attacker" }),
        );
        request.saved_session_id = Some("missing-asset".into());
        let error = resolve_connect_request_with(&library, &mut store, request).unwrap_err();
        assert_eq!(error.code, "session_library_not_found");
    }

    #[test]
    fn preserved_reconnect_uses_captured_handle_and_ignores_client_config() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let asset = create_via_library(&library, "saved", "ssh", "10.0.0.1:22");
        let asset_id = asset.summary.id.as_str().to_string();
        library.set_favorite(&asset_id, true).unwrap();
        // Change the latest library config; a preserved retry must still use the captured target.
        let latest = library.get_session(&asset_id).unwrap();
        library
            .update_session_config(SessionConfigUpdate {
                id: asset_id.clone(),
                expected_revision: latest.summary.revision,
                name: "renamed in library".into(),
                plugin_id: "ssh".into(),
                endpoint: "10.0.0.2:22".into(),
                params: serde_json::json!({ "host": "10.0.0.2" }),
                transfer_enabled: false,
                transfer_protocol: None,
                send_bar_enabled: false,
            })
            .unwrap();
        let mut store = SessionStore::new();
        let session_id = uuid::Uuid::new_v4().to_string();
        bind_instance(
            &mut store,
            &session_id,
            Some(&asset_id),
            serde_json::json!({ "format": "tauterm-trdp-workspace/v2", "objects": [] }),
            3,
        );
        let identity = store.runtime_identity(&session_id).unwrap();
        store.close_if_current(&identity).unwrap().join_resources();

        let mut request = connect_req("telnet", "wrong:1", serde_json::json!({ "host": "wrong" }));
        request.session_id = Some(session_id.clone());
        request.saved_session_id = Some(asset_id.clone());
        request.preserve_captured = true;
        let resolved = resolve_connect_request_with(&library, &mut store, request).unwrap();
        assert_eq!(resolved.request.plugin_id, "ssh");
        assert_eq!(resolved.request.endpoint, "127.0.0.1:22");
        assert_eq!(resolved.request.name.as_deref(), Some("instance"));
        assert_eq!(
            resolved.request.params,
            serde_json::json!({ "host": "127.0.0.1" })
        );
        assert_eq!(resolved.request.definition_revision, Some(3));
        assert_eq!(
            resolved.request.session_id.as_deref(),
            Some(session_id.as_str())
        );
        assert_eq!(
            resolved.saved_session_id.as_deref(),
            Some(asset_id.as_str())
        );
    }

    #[test]
    fn preserved_reconnect_rejects_deleted_asset_and_missing_or_mismatched_links() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let asset = create_via_library(&library, "saved", "ssh", "10.0.0.1:22");
        let asset_id = asset.summary.id.as_str().to_string();
        let mut store = SessionStore::new();
        let session_id = uuid::Uuid::new_v4().to_string();
        bind_instance(&mut store, &session_id, Some(&asset_id), Value::Null, 0);
        let identity = store.runtime_identity(&session_id).unwrap();
        store.close_if_current(&identity).unwrap().join_resources();
        library.delete_session(&asset_id).unwrap();

        let mut request = connect_req("ssh", "x", serde_json::json!({}));
        request.session_id = Some(session_id.clone());
        request.saved_session_id = Some(asset_id.clone());
        request.preserve_captured = true;
        let error = resolve_connect_request_with(&library, &mut store, request).unwrap_err();
        assert_eq!(error.code, "session_library_not_found");

        // Handle link cleared (detached): preserve with a stale saved id is still refused.
        store.detach_saved_session(&asset_id);
        let mut request = connect_req("ssh", "x", serde_json::json!({}));
        request.session_id = Some(session_id.clone());
        request.saved_session_id = Some(asset_id.clone());
        request.preserve_captured = true;
        assert_eq!(
            resolve_connect_request_with(&library, &mut store, request)
                .unwrap_err()
                .code,
            "session_library_not_found"
        );

        // A preserved temporary instance requires `savedSessionId: null`.
        let mut request = connect_req("ssh", "x", serde_json::json!({}));
        request.session_id = Some(session_id.clone());
        request.saved_session_id = None;
        request.preserve_captured = true;
        let resolved = resolve_connect_request_with(&library, &mut store, request).unwrap();
        assert_eq!(resolved.saved_session_id, None);
        assert_eq!(resolved.request.plugin_id, "ssh");

        // Unknown runtime SessionId is refused instead of falling back to the latest config.
        let mut request = connect_req("ssh", "x", serde_json::json!({}));
        request.session_id = Some(uuid::Uuid::new_v4().to_string());
        request.preserve_captured = true;
        assert_eq!(
            resolve_connect_request_with(&library, &mut store, request)
                .unwrap_err()
                .code,
            "session_runtime_changed"
        );
    }

    #[test]
    fn a_connected_handle_cannot_be_rebound_or_overwritten() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let mut store = SessionStore::new();
        let session_id = uuid::Uuid::new_v4().to_string();
        bind_instance(&mut store, &session_id, None, Value::Null, 0);

        let mut request = connect_req("ssh", "x", serde_json::json!({}));
        request.session_id = Some(session_id.clone());
        assert_eq!(
            resolve_connect_request_with(&library, &mut store, request)
                .unwrap_err()
                .code,
            "session_already_connected"
        );
        let mut request = connect_req("ssh", "x", serde_json::json!({}));
        request.session_id = Some(session_id.clone());
        request.preserve_captured = true;
        assert_eq!(
            resolve_connect_request_with(&library, &mut store, request)
                .unwrap_err()
                .code,
            "session_already_connected"
        );
    }

    fn bind_plugin_instance(
        store: &mut SessionStore,
        session_id: &str,
        plugin_id: &str,
        asset_id: Option<&str>,
        definition: Value,
        revision: u64,
    ) -> crate::session::RuntimeId {
        store
            .prepare_instance_source(
                session_id,
                InstanceSource {
                    saved_session_id: asset_id.map(str::to_string),
                    definition,
                    definition_revision: revision,
                },
            )
            .unwrap();
        let uuid = uuid::Uuid::parse_str(session_id).unwrap().to_string();
        store
            .create_container_session(
                crate::kernel::session_store::ContainerSessionCreateOptions {
                    name: "instance".into(),
                    plugin_id: plugin_id.into(),
                    endpoint: "127.0.0.1:502".into(),
                    params: serde_json::json!({ "mode": "tcp_client" }),
                    transfer_enabled: false,
                    transfer_protocol: None,
                    send_bar_enabled: false,
                    id_override: Some(uuid),
                },
                crate::kernel::session_store::ContainerSessionRuntime::default(),
            )
            .unwrap();
        store.runtime_identity(session_id).unwrap().runtime_id
    }

    fn write_definition(
        store: &mut SessionStore,
        library: &SessionLibrary,
        session_id: &str,
        runtime_id: crate::session::RuntimeId,
        expected_revision: u64,
        definition: Value,
    ) -> Result<DefinitionWriteOutcome, AppError> {
        write_instance_definition(
            store,
            library,
            session_id,
            runtime_id,
            expected_revision,
            definition,
            |_plugin_id, _definition| Ok(()),
        )
    }

    fn seed_definition(
        library: &SessionLibrary,
        asset_id: &str,
        expected_revision: u64,
        definition: Value,
    ) -> DefinitionRecord {
        library
            .update_definition(asset_id, expected_revision, definition)
            .unwrap()
            .value
    }

    #[test]
    fn saved_definition_write_is_cas_checked_and_only_aligns_the_committing_instance() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let asset_id = create_via_library(&library, "TRDP A", "trdp", "224.0.0.1")
            .summary
            .id
            .as_str()
            .to_owned();
        let original = serde_json::json!({
            "format": "tauterm-trdp-workspace/v2",
            "objects": [{ "id": "a" }]
        });
        let seeded = seed_definition(&library, &asset_id, 1, original.clone());
        assert_eq!(seeded.revision, 2);

        let mut store = SessionStore::new();
        let session_a = uuid::Uuid::new_v4().to_string();
        let session_b = uuid::Uuid::new_v4().to_string();
        let runtime_a = bind_plugin_instance(
            &mut store,
            &session_a,
            "trdp",
            Some(asset_id.as_str()),
            original.clone(),
            2,
        );
        let runtime_b = bind_plugin_instance(
            &mut store,
            &session_b,
            "trdp",
            Some(asset_id.as_str()),
            original.clone(),
            2,
        );
        let sequence_before = library.snapshot().unwrap().sequence;

        // Both instances read the library row; the read is not a write and keeps the sequence.
        let read_a = sync_instance_definition_in(&mut store, &library, &session_a)
            .unwrap()
            .expect("instance A must resolve");
        assert_eq!(read_a.revision, 2);
        assert_eq!(read_a.definition, original);
        assert_eq!(library.snapshot().unwrap().sequence, sequence_before);

        // Instance A commits a new definition with the revision it read.
        let updated = serde_json::json!({
            "format": "tauterm-trdp-workspace/v2",
            "objects": [{ "id": "a" }, { "id": "b" }]
        });
        let committed = write_definition(
            &mut store,
            &library,
            &session_a,
            runtime_a,
            2,
            updated.clone(),
        )
        .expect("CAS write at the current revision must succeed");
        assert_eq!(committed.state.revision, 3);
        assert_eq!(committed.state.definition, updated);
        assert_eq!(
            committed.state.saved_session_id.as_deref(),
            Some(asset_id.as_str())
        );
        assert!(committed.state.persisted);
        let change = committed
            .change
            .expect("a real definition change must be published");
        assert_eq!(change.kind, "session_definition_updated");
        assert_eq!(change.sequence, sequence_before + 1);
        assert_eq!(change.upserted_sessions[0].definition_revision, 3);
        assert_eq!(library.get_definition(&asset_id).unwrap().revision, 3);
        assert_eq!(
            library.get_definition(&asset_id).unwrap().definition,
            updated
        );
        assert_eq!(library.snapshot().unwrap().sequence, sequence_before + 1);
        assert_eq!(
            store.instance_definition(&session_a),
            Some((updated.clone(), 3)),
            "only the committing handle is aligned"
        );
        assert_eq!(
            store.instance_definition(&session_b),
            Some((original.clone(), 2)),
            "another live instance keeps its own working copy"
        );

        // Instance B writes from its stale baseline: rejected, nothing overwritten or aligned.
        let stale = write_definition(
            &mut store,
            &library,
            &session_b,
            runtime_b,
            2,
            serde_json::json!({ "stale": true }),
        )
        .expect_err("a stale expected revision must conflict");
        assert_eq!(stale.code, "session_library_conflict");
        assert!(
            stale
                .detail
                .contains("definition revision is 3, expected 2"),
            "unexpected conflict detail: {}",
            stale.detail
        );
        assert_eq!(library.get_definition(&asset_id).unwrap().revision, 3);
        assert_eq!(
            library.get_definition(&asset_id).unwrap().definition,
            updated
        );
        assert_eq!(library.snapshot().unwrap().sequence, sequence_before + 1);
        assert_eq!(
            store.instance_definition(&session_b),
            Some((original.clone(), 2))
        );

        // Reload reads the authoritative row and aligns B's snapshot/revision to it.
        let reloaded = sync_instance_definition_in(&mut store, &library, &session_b)
            .unwrap()
            .expect("instance B must resolve");
        assert_eq!(reloaded.revision, 3);
        assert_eq!(reloaded.definition, updated);
        assert!(reloaded.persisted);
        assert_eq!(
            store.instance_definition(&session_b),
            Some((updated.clone(), 3))
        );
        assert_eq!(library.snapshot().unwrap().sequence, sequence_before + 1);

        // After the reload B can write again from the fresh baseline.
        let followed = write_definition(
            &mut store,
            &library,
            &session_b,
            runtime_b,
            3,
            serde_json::json!({ "after": "reload" }),
        )
        .expect("write after reload must succeed");
        assert_eq!(followed.state.revision, 4);
        assert_eq!(library.get_definition(&asset_id).unwrap().revision, 4);
    }

    #[test]
    fn identical_definition_write_is_a_sequence_preserving_noop() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let asset_id = create_via_library(&library, "Modbus A", "modbus", "127.0.0.1:502")
            .summary
            .id
            .as_str()
            .to_owned();
        let definition = serde_json::json!({ "watchRows": [{ "id": "w1" }] });
        seed_definition(&library, &asset_id, 1, definition.clone());
        let mut store = SessionStore::new();
        let session_id = uuid::Uuid::new_v4().to_string();
        let runtime_id = bind_plugin_instance(
            &mut store,
            &session_id,
            "modbus",
            Some(asset_id.as_str()),
            definition.clone(),
            2,
        );
        let sequence_before = library.snapshot().unwrap().sequence;

        let noop = write_definition(
            &mut store,
            &library,
            &session_id,
            runtime_id,
            2,
            definition.clone(),
        )
        .expect("re-writing the captured value is not an error");
        assert_eq!(noop.state.revision, 2);
        assert!(noop.state.persisted);
        assert!(
            noop.change.is_none(),
            "an identical value must not publish a library change event"
        );
        assert_eq!(library.get_definition(&asset_id).unwrap().revision, 2);
        assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
        assert_eq!(
            store.instance_definition(&session_id),
            Some((definition, 2))
        );
    }

    #[test]
    fn temporary_definition_write_uses_handle_revision_and_only_changes_memory() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let mut store = SessionStore::new();
        let session_id = uuid::Uuid::new_v4().to_string();
        let runtime_id =
            bind_plugin_instance(&mut store, &session_id, "modbus", None, Value::Null, 0);
        let sequence_before = library.snapshot().unwrap().sequence;

        let first = write_definition(
            &mut store,
            &library,
            &session_id,
            runtime_id,
            0,
            serde_json::json!({ "edited": 1 }),
        )
        .expect("temporary instance write");
        assert_eq!(first.state.revision, 1);
        assert_eq!(first.state.saved_session_id, None);
        assert!(!first.state.persisted);
        assert!(first.change.is_none());
        assert_eq!(
            store.instance_definition(&session_id),
            Some((serde_json::json!({ "edited": 1 }), 1))
        );

        // A stale baseline conflicts instead of overwriting the newer memory snapshot.
        let stale = write_definition(
            &mut store,
            &library,
            &session_id,
            runtime_id,
            0,
            serde_json::json!({ "stale": true }),
        )
        .expect_err("stale temporary revision must conflict");
        assert_eq!(stale.code, "session_library_conflict");
        assert_eq!(
            store.instance_definition(&session_id),
            Some((serde_json::json!({ "edited": 1 }), 1))
        );

        // Same value is a no-op; a real change advances the memory revision.
        let noop = write_definition(
            &mut store,
            &library,
            &session_id,
            runtime_id,
            1,
            serde_json::json!({ "edited": 1 }),
        )
        .unwrap();
        assert_eq!(noop.state.revision, 1);
        assert!(noop.change.is_none());
        let second = write_definition(
            &mut store,
            &library,
            &session_id,
            runtime_id,
            1,
            serde_json::json!({ "edited": 2 }),
        )
        .unwrap();
        assert_eq!(second.state.revision, 2);

        // Reads of a temporary instance return its in-memory snapshot.
        let read = sync_instance_definition_in(&mut store, &library, &session_id)
            .unwrap()
            .unwrap();
        assert_eq!(read.revision, 2);
        assert_eq!(read.definition, serde_json::json!({ "edited": 2 }));
        assert!(!read.persisted);

        // The library was never touched.
        assert_eq!(library.snapshot().unwrap().sessions.len(), 0);
        assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
    }

    #[test]
    fn definition_write_requires_the_current_runtime_generation() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let asset_id = create_via_library(&library, "TRDP A", "trdp", "224.0.0.1")
            .summary
            .id
            .as_str()
            .to_owned();
        let original = serde_json::json!({ "objects": [] });
        seed_definition(&library, &asset_id, 1, original.clone());
        let mut store = SessionStore::new();
        let session_id = uuid::Uuid::new_v4().to_string();
        let runtime_id = bind_plugin_instance(
            &mut store,
            &session_id,
            "trdp",
            Some(asset_id.as_str()),
            original.clone(),
            2,
        );
        let sequence_before = library.snapshot().unwrap().sequence;

        let stale_runtime = crate::session::RuntimeId(runtime_id.0 + 1);
        let error = write_definition(
            &mut store,
            &library,
            &session_id,
            stale_runtime,
            2,
            serde_json::json!({ "objects": [{ "id": "stale" }] }),
        )
        .expect_err("a previous runtime generation must not write definitions");
        assert_eq!(error.code, "session_runtime_changed");
        assert_eq!(
            library.get_definition(&asset_id).unwrap().definition,
            original
        );
        assert_eq!(library.get_definition(&asset_id).unwrap().revision, 2);
        assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
        assert_eq!(store.instance_definition(&session_id), Some((original, 2)));
    }

    #[test]
    fn definition_write_and_read_require_the_asset_to_belong_to_the_same_plugin() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let asset_id = create_via_library(&library, "SSH asset", "ssh", "10.0.0.1:22")
            .summary
            .id
            .as_str()
            .to_owned();
        let foreign = serde_json::json!({ "objects": [{ "id": "ssh-owned" }] });
        seed_definition(&library, &asset_id, 1, foreign.clone());
        let sequence_before = library.snapshot().unwrap().sequence;
        let mut store = SessionStore::new();
        let session_id = uuid::Uuid::new_v4().to_string();
        // A stale modbus binding left on an asset that now belongs to ssh.
        let runtime_id = bind_plugin_instance(
            &mut store,
            &session_id,
            "modbus",
            Some(asset_id.as_str()),
            foreign.clone(),
            2,
        );

        let error = write_definition(
            &mut store,
            &library,
            &session_id,
            runtime_id,
            2,
            serde_json::json!({ "watchRows": [] }),
        )
        .expect_err("a foreign plugin must never write into the asset");
        assert_eq!(error.code, "session_library_invalid");
        assert!(error.detail.contains("belongs to plugin 'ssh'"));
        assert_eq!(
            library.get_definition(&asset_id).unwrap().definition,
            foreign
        );
        assert_eq!(library.get_definition(&asset_id).unwrap().revision, 2);
        assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
        assert_eq!(
            store.instance_definition(&session_id),
            Some((foreign.clone(), 2))
        );

        // A read of that stale binding must not adopt the other plugin's definition either: the
        // instance is detached and continues with its in-memory snapshot only.
        let read = sync_instance_definition_in(&mut store, &library, &session_id)
            .unwrap()
            .expect("the instance still exists as a temporary one");
        assert_eq!(read.saved_session_id, None);
        assert_eq!(read.revision, 2);
        assert_eq!(read.definition, foreign);
        assert!(!read.persisted);
        assert_eq!(store.instance_saved_session_id(&session_id), None);
        assert_eq!(
            library.get_definition(&asset_id).unwrap().definition,
            foreign
        );
        assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
    }

    #[test]
    fn deleted_asset_definition_writes_stay_in_memory_and_never_resurrect_the_row() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let asset_id = create_via_library(&library, "Modbus A", "modbus", "127.0.0.1:502")
            .summary
            .id
            .as_str()
            .to_owned();
        let original = serde_json::json!({ "watchRows": [{ "id": "w1" }] });
        seed_definition(&library, &asset_id, 1, original.clone());
        let mut store = SessionStore::new();
        let session_id = uuid::Uuid::new_v4().to_string();
        let runtime_id = bind_plugin_instance(
            &mut store,
            &session_id,
            "modbus",
            Some(asset_id.as_str()),
            original.clone(),
            2,
        );
        library.delete_session(&asset_id).unwrap();
        assert_eq!(library.snapshot().unwrap().sessions.len(), 0);
        let sequence_after_delete = library.snapshot().unwrap().sequence;

        // The store still holds the old link (the delete detach has not reached it yet). A late
        // write must clear the link and update memory only, never recreate the deleted row.
        let written = write_definition(
            &mut store,
            &library,
            &session_id,
            runtime_id,
            2,
            serde_json::json!({ "watchRows": [{ "id": "w2" }] }),
        )
        .expect("a deleted asset keeps the instance editable in memory");
        assert_eq!(written.state.saved_session_id, None);
        assert_eq!(written.state.revision, 3);
        assert!(!written.state.persisted);
        assert!(written.change.is_none());
        assert_eq!(store.instance_saved_session_id(&session_id), None);
        assert_eq!(
            store.instance_definition(&session_id),
            Some((serde_json::json!({ "watchRows": [{ "id": "w2" }] }), 3))
        );
        let snapshot = library.snapshot().unwrap();
        assert!(
            snapshot.sessions.is_empty(),
            "a late write must not resurrect the asset"
        );
        assert_eq!(snapshot.sequence, sequence_after_delete);

        // Reads after the deletion use the in-memory snapshot without touching the library.
        let read = sync_instance_definition_in(&mut store, &library, &session_id)
            .unwrap()
            .unwrap();
        assert_eq!(read.saved_session_id, None);
        assert_eq!(read.revision, 3);
        assert!(!read.persisted);
        assert_eq!(library.snapshot().unwrap().sequence, sequence_after_delete);
    }

    #[test]
    fn definition_read_prefers_the_library_and_aligns_a_stale_handle() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let asset_id = create_via_library(&library, "Modbus A", "modbus", "127.0.0.1:502")
            .summary
            .id
            .as_str()
            .to_owned();
        let original = serde_json::json!({ "watchRows": [] });
        seed_definition(&library, &asset_id, 1, original.clone());
        let mut store = SessionStore::new();
        let session_id = uuid::Uuid::new_v4().to_string();
        bind_plugin_instance(
            &mut store,
            &session_id,
            "modbus",
            Some(asset_id.as_str()),
            original.clone(),
            2,
        );
        // Another instance commits while this handle still holds the old snapshot.
        let newer = serde_json::json!({ "watchRows": [{ "id": "from-other" }] });
        seed_definition(&library, &asset_id, 2, newer.clone());
        let sequence_before = library.snapshot().unwrap().sequence;
        assert_eq!(store.instance_definition(&session_id), Some((original, 2)));

        let read = sync_instance_definition_in(&mut store, &library, &session_id)
            .unwrap()
            .expect("saved instance must resolve");
        assert_eq!(read.saved_session_id.as_deref(), Some(asset_id.as_str()));
        assert_eq!(read.revision, 3);
        assert_eq!(read.definition, newer);
        assert!(read.persisted);
        assert_eq!(
            store.instance_definition(&session_id),
            Some((newer.clone(), 3)),
            "the handle snapshot/revision must be aligned to the library row"
        );
        assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
        assert_eq!(library.get_definition(&asset_id).unwrap().revision, 3);

        // Reading again is stable and still does not advance anything.
        let again = sync_instance_definition_in(&mut store, &library, &session_id)
            .unwrap()
            .unwrap();
        assert_eq!(again, read);
        assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
    }

    #[test]
    fn definition_write_validates_with_the_owning_plugin_before_touching_state() {
        let temp = tempfile::tempdir().unwrap();
        let library = open_library(temp.path());
        let asset_id = create_via_library(&library, "TRDP A", "trdp", "224.0.0.1")
            .summary
            .id
            .as_str()
            .to_owned();
        let original = serde_json::json!({ "objects": [] });
        seed_definition(&library, &asset_id, 1, original.clone());
        let mut store = SessionStore::new();
        let session_id = uuid::Uuid::new_v4().to_string();
        let runtime_id = bind_plugin_instance(
            &mut store,
            &session_id,
            "trdp",
            Some(asset_id.as_str()),
            original.clone(),
            2,
        );
        let sequence_before = library.snapshot().unwrap().sequence;

        let error = write_instance_definition(
            &mut store,
            &library,
            &session_id,
            runtime_id,
            2,
            serde_json::json!({ "invalid": true }),
            |plugin_id, _definition| {
                Err(AppError::new(
                    "trdp_workspace_invalid",
                    format!("{plugin_id} rejected the payload"),
                ))
            },
        )
        .expect_err("plugin validation failures must abort the write");
        assert_eq!(error.code, "trdp_workspace_invalid");
        assert_eq!(
            library.get_definition(&asset_id).unwrap().definition,
            original
        );
        assert_eq!(library.get_definition(&asset_id).unwrap().revision, 2);
        assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
        assert_eq!(store.instance_definition(&session_id), Some((original, 2)));
    }

    fn export_session(
        library: &SessionLibrary,
        id: &str,
        name: &str,
        plugin: &str,
        endpoint: &str,
        params: Value,
        options: SessionOptions,
    ) {
        library
            .create_session_with_id(
                id,
                SessionInput {
                    name: name.into(),
                    plugin_id: plugin.into(),
                    endpoint: endpoint.into(),
                    params,
                    options,
                },
            )
            .expect("seed export session");
    }

    #[test]
    fn exchange_export_is_versioned_scoped_and_excludes_secrets_and_history() {
        let temp = tempfile::tempdir().unwrap();
        let env = TestEnv::new(open_library(temp.path()));
        let library = env.session_library();
        let work = library.create_folder("Work", None).unwrap().value;
        let prod = library.create_folder("Prod", Some(&work.id)).unwrap().value;
        let other = library.create_folder("Other", None).unwrap().value;
        let tag = library.create_tag("lab").unwrap().value;
        let a_id = uuid::Uuid::new_v4().to_string();
        let b_id = uuid::Uuid::new_v4().to_string();
        let c_id = uuid::Uuid::new_v4().to_string();
        export_session(
            library,
            &a_id,
            "A",
            "ssh",
            "10.0.0.1:22",
            serde_json::json!({
                "host": "10.0.0.1",
                "username": "engineer",
                "password": "super-secret",
                "token": "tok-value",
                "credential_account": "credential-account-ref",
                "nested": { "private_key": "keydata", "keep": 1 }
            }),
            SessionOptions {
                favorite: true,
                folder_id: Some(work.id.clone()),
                tag_names: vec!["lab".into()],
                definition: Some(serde_json::json!({
                    "workspace": { "apiKey": "abc", "safe": 1 }
                })),
                ..SessionOptions::default()
            },
        );
        library.mark_session_used(&a_id).unwrap();
        export_session(
            library,
            &b_id,
            "B",
            "ssh",
            "10.0.0.2:22",
            serde_json::json!({ "host": "10.0.0.2" }),
            SessionOptions {
                folder_id: Some(prod.id.clone()),
                ..SessionOptions::default()
            },
        );
        export_session(
            library,
            &c_id,
            "C",
            "ssh",
            "10.0.0.3:22",
            serde_json::json!({ "host": "10.0.0.3" }),
            SessionOptions {
                folder_id: Some(other.id.clone()),
                ..SessionOptions::default()
            },
        );

        // Whole library.
        let all_path = temp.path().join("out").join("all.json");
        let all = export_library_inner(&env, &all_path.to_string_lossy(), ExportScopeRequest::All)
            .unwrap();
        assert_eq!(all.format_version, 1);
        assert_eq!(all.session_count, 3);
        assert_eq!(all.folder_count, 3);
        assert_eq!(all.tag_count, 1);
        assert_eq!(all.warnings.len(), 2);
        let raw = std::fs::read_to_string(&all_path).unwrap();
        for leaked in [
            "super-secret",
            "tok-value",
            "credential-account-ref",
            "keydata",
            "\"abc\"",
        ] {
            assert!(!raw.contains(leaked), "export leaked {leaked}");
        }
        assert!(!raw.contains("lastUsedAt"));
        assert!(!raw.contains("useCount"));
        let parsed: ExchangeFile = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed.format, EXCHANGE_FORMAT);
        assert_eq!(parsed.format_version, EXCHANGE_FORMAT_VERSION);
        let a = parsed.sessions.iter().find(|s| s.id == a_id).unwrap();
        assert!(a.params.get("password").is_none());
        assert!(a.params.get("token").is_none());
        assert!(a.params.get("credential_account").is_none());
        assert!(a.params["nested"].get("private_key").is_none());
        assert_eq!(a.params["nested"]["keep"], 1);
        assert_eq!(
            a.definition,
            serde_json::json!({ "workspace": { "safe": 1 } })
        );
        assert!(a.favorite);
        assert_eq!(a.folder_id.as_deref(), Some(work.id.as_str()));
        assert_eq!(a.tag_ids, vec![tag.id.clone()]);

        // Folder scope: subtree only, root parent cleared, only referenced tags/sessions.
        let work_path = temp.path().join("work.json");
        let work_export = export_library_inner(
            &env,
            &work_path.to_string_lossy(),
            ExportScopeRequest::Folder {
                folder_id: work.id.clone(),
            },
        )
        .unwrap();
        assert_eq!(work_export.session_count, 2);
        assert_eq!(work_export.folder_count, 2);
        assert_eq!(work_export.tag_count, 1);
        let work_file: ExchangeFile =
            serde_json::from_slice(&std::fs::read(&work_path).unwrap()).unwrap();
        assert_eq!(
            work_file
                .sessions
                .iter()
                .map(|s| s.id.as_str())
                .collect::<HashSet<_>>(),
            HashSet::from([a_id.as_str(), b_id.as_str()])
        );
        let exported_work = work_file.folders.iter().find(|f| f.id == work.id).unwrap();
        assert_eq!(exported_work.parent_id, None);
        let exported_prod = work_file.folders.iter().find(|f| f.id == prod.id).unwrap();
        assert_eq!(exported_prod.parent_id.as_deref(), Some(work.id.as_str()));

        // Selected-session scope: the session's folder chain is included so placement survives
        // re-import; unreferenced folders/tags are not.
        let c_path = temp.path().join("c.json");
        let c_export = export_library_inner(
            &env,
            &c_path.to_string_lossy(),
            ExportScopeRequest::Sessions {
                ids: vec![c_id.clone()],
            },
        )
        .unwrap();
        assert_eq!(c_export.session_count, 1);
        assert_eq!(c_export.folder_count, 1);
        assert_eq!(c_export.tag_count, 0);

        let missing = export_library_inner(
            &env,
            &temp.path().join("missing.json").to_string_lossy(),
            ExportScopeRequest::Sessions {
                ids: vec!["missing-asset".into()],
            },
        )
        .unwrap_err();
        assert_eq!(missing.code, "session_library_not_found");
        let missing_folder = export_library_inner(
            &env,
            &temp.path().join("missing-folder.json").to_string_lossy(),
            ExportScopeRequest::Folder {
                folder_id: "missing-folder".into(),
            },
        )
        .unwrap_err();
        assert_eq!(missing_folder.code, "session_library_not_found");
    }

    fn exchange_session(
        id: &str,
        name: &str,
        plugin: &str,
        endpoint: &str,
        params: Value,
    ) -> ExchangeSession {
        ExchangeSession {
            id: id.into(),
            name: name.into(),
            plugin_id: plugin.into(),
            endpoint: endpoint.into(),
            params,
            transfer_enabled: false,
            transfer_protocol: None,
            send_bar_enabled: false,
            favorite: false,
            folder_id: None,
            tag_ids: Vec::new(),
            definition: Value::Null,
        }
    }

    #[test]
    fn import_plan_clears_unknown_folder_references_and_keeps_the_valid_subtree() {
        let temp = tempfile::tempdir().unwrap();
        let env = TestEnv::new(open_library(temp.path()));
        let archive = ExchangeFile {
            format: EXCHANGE_FORMAT.into(),
            format_version: EXCHANGE_FORMAT_VERSION,
            exported_at: 0,
            folders: vec![ExchangeFolder {
                id: "folder-1".into(),
                parent_id: Some("missing-parent".into()),
                name: "Recovered".into(),
            }],
            tags: Vec::new(),
            sessions: vec![
                ExchangeSession {
                    folder_id: Some("missing-folder".into()),
                    ..exchange_session(
                        "unknown-folder",
                        "Unknown folder",
                        "serial",
                        "COM1",
                        serde_json::json!({ "baud": 9600 }),
                    )
                },
                ExchangeSession {
                    folder_id: Some("folder-1".into()),
                    ..exchange_session(
                        "known-folder",
                        "Known folder",
                        "serial",
                        "COM2",
                        serde_json::json!({ "baud": 9600 }),
                    )
                },
            ],
        };
        let path = temp.path().join("folders.json");
        std::fs::write(&path, serde_json::to_vec(&archive).unwrap()).unwrap();
        let (_, preview) = load_import(&env, &path.to_string_lossy()).unwrap();
        assert!(preview.sessions.iter().all(|session| session.valid));
        let plan = build_import_plan(
            &env,
            &archive,
            &[ImportPlanDecision::Create, ImportPlanDecision::Create],
        )
        .unwrap();
        assert_eq!(plan.folders.len(), 1);
        assert_eq!(plan.folders[0].archive_id, "folder-1");
        assert_eq!(plan.folders[0].parent_archive_id, None);
        assert_eq!(plan.sessions[0].folder_archive_id, None);
        assert_eq!(
            plan.sessions[1].folder_archive_id.as_deref(),
            Some("folder-1")
        );
    }

    #[test]
    fn exchange_import_creates_independent_ids_replaces_explicitly_and_skips_cleanly() {
        let source_temp = tempfile::tempdir().unwrap();
        let env = TestEnv::new(open_library(source_temp.path()));
        let source = env.session_library();
        let work = source.create_folder("Work", None).unwrap().value;
        let prod = source.create_folder("Prod", Some(&work.id)).unwrap().value;
        source.create_tag("lab").unwrap();
        let a_id = uuid::Uuid::new_v4().to_string();
        let b_id = uuid::Uuid::new_v4().to_string();
        export_session(
            source,
            &a_id,
            "A",
            "ssh",
            "10.0.0.1:22",
            serde_json::json!({
                "host": "10.0.0.1",
                "password": "should-not-import",
                "credential_account": "ssh-session:a:old",
                "nested": { "token": "t", "keep": 1 }
            }),
            SessionOptions {
                favorite: true,
                folder_id: Some(work.id.clone()),
                tag_names: vec!["lab".into()],
                definition: Some(serde_json::json!({ "workspace": { "safe": 1 } })),
                ..SessionOptions::default()
            },
        );
        export_session(
            source,
            &b_id,
            "B",
            "ssh",
            "10.0.0.2:22",
            serde_json::json!({ "host": "10.0.0.2" }),
            SessionOptions {
                folder_id: Some(prod.id.clone()),
                ..SessionOptions::default()
            },
        );
        let export_path = source_temp.path().join("exchange.json");
        export_library_inner(
            &env,
            &export_path.to_string_lossy(),
            ExportScopeRequest::All,
        )
        .unwrap();
        let export_path = export_path.to_string_lossy().to_string();

        // Empty target: default create mints new local ids and reconstructs folder/tag topology.
        let target_temp = tempfile::tempdir().unwrap();
        let env = TestEnv::new(open_library(target_temp.path()));
        let (archive, preview) = load_import(&env, &export_path).unwrap();
        assert_eq!(preview.digest.len(), 64);
        assert_eq!(preview.folder_count, 2);
        assert_eq!(preview.tag_count, 1);
        assert_eq!(preview.sessions.len(), 2);
        assert!(preview.sessions.iter().all(|s| s.valid
            && !s.conflicts
            && s.existing_id.is_none()
            && s.differences.is_empty()));
        let index_a = preview.sessions.iter().position(|s| s.name == "A").unwrap();
        let index_b = preview.sessions.iter().position(|s| s.name == "B").unwrap();
        let decide = |index: usize, action: &str| ImportApplyDecision {
            index,
            action: action.into(),
            expected_revision: preview.sessions[index].existing_revision,
            expected_definition_revision: preview.sessions[index].existing_definition_revision,
        };
        let decisions = vec![decide(index_a, "create"), decide(index_b, "create")];
        let plan = plan_import_actions(&preview, &decisions).unwrap();
        let result = execute_import(&env, &archive, &plan, &preview.warnings).unwrap();
        assert_eq!(result.created.len(), 2);
        assert!(result.replaced.is_empty());
        assert!(result.skipped.is_empty());
        assert!(!result.created.contains(&a_id));
        assert!(!result.created.contains(&b_id));
        let snapshot = env.session_library().snapshot().unwrap();
        assert_eq!(snapshot.sessions.len(), 2);
        assert_eq!(snapshot.folders.len(), 2);
        assert_eq!(snapshot.tags.len(), 1);
        let created_id_for = |env: &TestEnv, ids: &[String], name: &str| {
            ids.iter()
                .find(|id| {
                    env.session_library()
                        .get_session(id)
                        .map(|detail| detail.summary.name == name)
                        .unwrap_or(false)
                })
                .cloned()
                .unwrap()
        };
        let created_a_id = created_id_for(&env, &result.created, "A");
        let created_b_id = created_id_for(&env, &result.created, "B");
        let imported_a = env.session_library().get_session(&created_a_id).unwrap();
        assert_eq!(imported_a.summary.name, "A");
        assert_eq!(imported_a.summary.endpoint, "10.0.0.1:22");
        assert!(imported_a.summary.favorite);
        assert!(imported_a.params.get("password").is_none());
        assert!(imported_a.params.get("credential_account").is_none());
        assert_eq!(imported_a.params["nested"]["keep"], 1);
        assert!(imported_a.params["nested"].get("token").is_none());
        assert_eq!(imported_a.summary.tag_ids.len(), 1);
        let imported_work_id = imported_a.summary.folder_id.clone().unwrap();
        let imported_work = snapshot
            .folders
            .iter()
            .find(|f| f.id == imported_work_id)
            .unwrap();
        assert_eq!(imported_work.name, "Work");
        assert!(imported_work.parent_id.is_none());
        let imported_b = env.session_library().get_session(&created_b_id).unwrap();
        let imported_prod = snapshot
            .folders
            .iter()
            .find(|f| Some(&f.id) == imported_b.summary.folder_id.as_ref())
            .unwrap();
        assert_eq!(imported_prod.name, "Prod");
        assert_eq!(
            imported_prod.parent_id.as_deref(),
            Some(imported_work_id.as_str())
        );
        let def_a = env.session_library().get_definition(&created_a_id).unwrap();
        assert_eq!(
            def_a.definition,
            serde_json::json!({ "workspace": { "safe": 1 } })
        );
        assert!(env.cleaned.borrow().is_empty());

        // Target with the same-id asset and a same-name local folder: preview flags the conflict
        // and portable differences; replace keeps the id, replaces only portable content, keeps
        // the asset's local folder/favorite/tags, and reclaims the replaced asset's old credentials.
        let replace_temp = tempfile::tempdir().unwrap();
        let replace_library = open_library(replace_temp.path());
        let local_work = replace_library.create_folder("Work", None).unwrap().value;
        replace_library
            .create_session_with_id(
                &a_id,
                SessionInput {
                    name: "Old A".into(),
                    plugin_id: "ssh".into(),
                    endpoint: "old:22".into(),
                    params: serde_json::json!({ "host": "old" }),
                    options: SessionOptions {
                        folder_id: Some(local_work.id.clone()),
                        tag_names: vec!["local-only".into()],
                        ..SessionOptions::default()
                    },
                },
            )
            .unwrap();
        let env = TestEnv::new(replace_library);
        let (archive, preview) = load_import(&env, &export_path).unwrap();
        let index_a = preview.sessions.iter().position(|s| s.name == "A").unwrap();
        let index_b = preview.sessions.iter().position(|s| s.name == "B").unwrap();
        let decide = |index: usize, action: &str| ImportApplyDecision {
            index,
            action: action.into(),
            expected_revision: preview.sessions[index].existing_revision,
            expected_definition_revision: preview.sessions[index].existing_definition_revision,
        };
        let preview_a = &preview.sessions[index_a];
        assert!(preview_a.conflicts);
        assert_eq!(preview_a.existing_id.as_deref(), Some(a_id.as_str()));
        assert_eq!(preview_a.existing_plugin_id.as_deref(), Some("ssh"));
        assert_eq!(preview_a.existing_revision, Some(1));
        assert_eq!(preview_a.existing_definition_revision, Some(1));
        for field in ["name", "endpoint", "params", "definition"] {
            assert!(
                preview_a.differences.contains(&field.to_string()),
                "missing difference {field}"
            );
        }
        for preserved in ["favorite", "folderId", "tagIds"] {
            assert!(
                !preview_a.differences.contains(&preserved.to_string()),
                "local-only field {preserved} must not be reported as replaceable"
            );
        }
        assert!(!preview.sessions[index_b].conflicts);
        assert_eq!(preview.sessions[index_b].existing_plugin_id, None);
        assert_eq!(preview.sessions[index_b].existing_definition_revision, None);
        let bad_plan = plan_import_actions(
            &preview,
            &[decide(index_a, "replace"), decide(index_b, "replace")],
        );
        assert_eq!(bad_plan.unwrap_err().code, "session_library_import_invalid");
        let plan = plan_import_actions(
            &preview,
            &[decide(index_a, "replace"), decide(index_b, "create")],
        )
        .unwrap();
        let result = execute_import(&env, &archive, &plan, &preview.warnings).unwrap();
        assert_eq!(result.replaced, vec![a_id.clone()]);
        assert_eq!(result.created.len(), 1);
        assert!(!result.created.contains(&b_id));
        assert_eq!(result.changed_session_ids.len(), 2);
        let replaced = env.session_library().get_session(&a_id).unwrap();
        assert_eq!(replaced.summary.name, "A");
        assert_eq!(replaced.summary.endpoint, "10.0.0.1:22");
        // The archive's `favorite: true` and `lab` tag are local-only concerns and are ignored.
        assert!(!replaced.summary.favorite);
        assert_eq!(
            replaced.summary.folder_id.as_deref(),
            Some(local_work.id.as_str())
        );
        assert_eq!(replaced.summary.tag_ids.len(), 1);
        assert_eq!(replaced.summary.revision, 2);
        assert_eq!(
            replaced.summary.definition_revision, 2,
            "definition changed from null to the archive definition"
        );
        assert!(replaced.params.get("password").is_none());
        assert!(replaced.params.get("credential_account").is_none());
        let snapshot = env.session_library().snapshot().unwrap();
        assert_eq!(
            snapshot.folders.len(),
            2,
            "Work is reused, only Prod is new"
        );
        assert_eq!(
            snapshot.tags.len(),
            1,
            "the archive tag reachable only from a replaced session must not be created"
        );
        assert_eq!(snapshot.tags[0].name, "local-only");
        assert_eq!(replaced.summary.tag_ids, vec![snapshot.tags[0].id.clone()]);
        let new_prod = snapshot.folders.iter().find(|f| f.name == "Prod").unwrap();
        assert_eq!(new_prod.parent_id.as_deref(), Some(local_work.id.as_str()));
        assert_eq!(env.cleaned.borrow().as_slice(), std::slice::from_ref(&a_id));

        // Skip-only apply performs no library mutation at all.
        let skip_temp = tempfile::tempdir().unwrap();
        let env = TestEnv::new(open_library(skip_temp.path()));
        let (archive, preview) = load_import(&env, &export_path).unwrap();
        let plan = plan_import_actions(
            &preview,
            &[decide(index_a, "skip"), decide(index_b, "skip")],
        )
        .unwrap();
        let result = execute_import(&env, &archive, &plan, &preview.warnings).unwrap();
        assert!(result.changed_session_ids.is_empty());
        let expected_skipped: Vec<String> = archive.sessions.iter().map(|s| s.id.clone()).collect();
        assert_eq!(result.skipped, expected_skipped);
        assert!(result.created.is_empty());
        assert!(result.replaced.is_empty());
        assert!(result.changed_session_ids.is_empty());
        let snapshot = env.session_library().snapshot().unwrap();
        assert_eq!(snapshot.sequence, 0);
        assert!(snapshot.sessions.is_empty());
        assert!(snapshot.folders.is_empty());
        assert!(snapshot.tags.is_empty());

        // Missing decision defaults to skip (conservative).
        let env = TestEnv::new(open_library(skip_temp.path()));
        let (archive, preview) = load_import(&env, &export_path).unwrap();
        let plan = plan_import_actions(&preview, &[]).unwrap();
        assert!(plan
            .iter()
            .all(|action| *action == ImportPlanDecision::Skip));
        let result = execute_import(&env, &archive, &plan, &preview.warnings).unwrap();
        assert!(result.changed_session_ids.is_empty());
        assert_eq!(result.skipped.len(), 2);
    }

    #[test]
    fn exchange_import_validates_plugins_sessions_decisions_and_extracts_definitions() {
        let temp = tempfile::tempdir().unwrap();
        let mut env = TestEnv::new(open_library(temp.path()));
        env.missing_plugins.push("ghost".into());
        let archive = ExchangeFile {
            format: EXCHANGE_FORMAT.into(),
            format_version: EXCHANGE_FORMAT_VERSION,
            exported_at: 0,
            folders: vec![ExchangeFolder {
                id: "folder-1".into(),
                parent_id: None,
                name: "Work".into(),
            }],
            tags: vec![ExchangeTag {
                id: "tag-1".into(),
                name: "lab".into(),
            }],
            sessions: vec![
                exchange_session(
                    "ghost-asset",
                    "Ghost",
                    "ghost",
                    "ghost://x",
                    serde_json::json!({ "a": 1 }),
                ),
                ExchangeSession {
                    folder_id: Some("folder-1".into()),
                    tag_ids: vec!["tag-1".into()],
                    params: serde_json::json!({
                        "mode": "node",
                        "password": "plaintext-must-not-be-stored"
                    }),
                    definition: serde_json::json!({
                        "format": "tauterm-trdp-workspace/v2",
                        "objects": []
                    }),
                    ..exchange_session("trdp-asset", "TRDP", "trdp", "trdp://node", Value::Null)
                },
            ],
        };
        let path = temp.path().join("manual.json");
        std::fs::write(&path, serde_json::to_vec(&archive).unwrap()).unwrap();
        let path = path.to_string_lossy().to_string();
        let (loaded, preview) = load_import(&env, &path).unwrap();
        assert_eq!(preview.missing_plugins, vec!["ghost".to_string()]);
        assert!(!preview.sessions[0].valid);
        assert_eq!(
            preview.sessions[0].reason.as_deref(),
            Some("missing_plugin")
        );
        assert!(preview.sessions[1].valid);
        assert_eq!(preview.sessions[1].reason, None);
        assert!(preview.warnings.iter().any(|w| w.contains("normalized")));
        assert_eq!(preview.format_version, EXCHANGE_FORMAT_VERSION);

        // Invalid / duplicate / out-of-range decisions are rejected before any write.
        for decisions in [
            vec![ImportApplyDecision {
                index: 1,
                action: "merge".into(),
                expected_revision: None,
                expected_definition_revision: None,
            }],
            vec![
                ImportApplyDecision {
                    index: 1,
                    action: "create".into(),
                    expected_revision: None,
                    expected_definition_revision: None,
                },
                ImportApplyDecision {
                    index: 1,
                    action: "skip".into(),
                    expected_revision: None,
                    expected_definition_revision: None,
                },
            ],
            vec![ImportApplyDecision {
                index: 9,
                action: "create".into(),
                expected_revision: None,
                expected_definition_revision: None,
            }],
        ] {
            let error = plan_import_actions(&preview, &decisions).unwrap_err();
            assert_eq!(error.code, "session_library_import_invalid");
        }
        let error = plan_import_actions(
            &preview,
            &[ImportApplyDecision {
                index: 0,
                action: "create".into(),
                expected_revision: None,
                expected_definition_revision: None,
            }],
        )
        .unwrap_err();
        assert_eq!(error.code, "session_library_import_invalid");
        let error = plan_import_actions(
            &preview,
            &[ImportApplyDecision {
                index: 1,
                action: "replace".into(),
                expected_revision: None,
                expected_definition_revision: None,
            }],
        )
        .unwrap_err();
        assert_eq!(error.code, "session_library_import_invalid");

        // Skip the unavailable plugin, create the valid one. The test double's declared
        // projection removes the password while the modern definition travels separately.
        let plan = plan_import_actions(
            &preview,
            &[
                ImportApplyDecision {
                    index: 0,
                    action: "skip".into(),
                    expected_revision: None,
                    expected_definition_revision: None,
                },
                ImportApplyDecision {
                    index: 1,
                    action: "create".into(),
                    expected_revision: None,
                    expected_definition_revision: None,
                },
            ],
        )
        .unwrap();
        let result = execute_import(&env, &loaded, &plan, &preview.warnings).unwrap();
        assert_eq!(result.created.len(), 1);
        assert_eq!(result.skipped, vec!["ghost-asset".to_string()]);
        assert_eq!(result.created.len(), 1);
        let created = env
            .session_library()
            .get_session(&result.created[0])
            .unwrap();
        assert!(created.params.get("password").is_none());
        assert!(created.params.get("trdp_workspace").is_none());
        assert_eq!(created.params["mode"], "node");
        let definition = env
            .session_library()
            .get_definition(&result.created[0])
            .unwrap();
        assert_eq!(definition.definition["format"], "tauterm-trdp-workspace/v2");
        let imported_folder = env
            .session_library()
            .snapshot()
            .unwrap()
            .folders
            .into_iter()
            .find(|folder| Some(&folder.id) == created.summary.folder_id.as_ref())
            .expect("imported folder mapping");
        assert_eq!(imported_folder.name, "Work");

        // A revised file yields a different digest (stale preview detection compares the digest).
        let mut changed = archive.clone();
        changed.sessions[1].name = "TRDP revised".into();
        let revised_path = temp.path().join("manual-revised.json");
        std::fs::write(&revised_path, serde_json::to_vec(&changed).unwrap()).unwrap();
        let (_, revised_preview) = load_import(&env, &revised_path.to_string_lossy()).unwrap();
        assert_ne!(preview.digest, revised_preview.digest);

        // Missing plugin vs invalid config are distinguished; format/version/cycles are rejected.
        env.missing_plugins.push("trdp".into());
        let (_, missing_preview) = load_import(&env, &path).unwrap();
        assert!(!missing_preview.sessions[1].valid);
        assert_eq!(
            missing_preview.sessions[1].reason.as_deref(),
            Some("missing_plugin")
        );
        env.missing_plugins.clear();
        env.invalid_plugins.push("trdp".into());
        let (_, invalid_preview) = load_import(&env, &path).unwrap();
        assert!(!invalid_preview.sessions[1].valid);
        assert_eq!(
            invalid_preview.sessions[1].reason.as_deref(),
            Some("invalid_config")
        );

        let mut bad_format = archive.clone();
        bad_format.format = "other-format".into();
        assert_eq!(
            validate_archive(&bad_format).unwrap_err().code,
            "session_library_import_invalid"
        );
        let mut bad_version = archive.clone();
        bad_version.format_version = 2;
        assert_eq!(
            validate_archive(&bad_version).unwrap_err().code,
            "session_library_import_invalid"
        );
        let mut cycle = archive.clone();
        cycle.folders = vec![
            ExchangeFolder {
                id: "f1".into(),
                parent_id: Some("f2".into()),
                name: "One".into(),
            },
            ExchangeFolder {
                id: "f2".into(),
                parent_id: Some("f1".into()),
                name: "Two".into(),
            },
        ];
        assert_eq!(
            validate_archive(&cycle).unwrap_err().code,
            "session_library_import_invalid"
        );
        let mut duplicate = archive.clone();
        duplicate.sessions.push(duplicate.sessions[0].clone());
        assert_eq!(
            validate_archive(&duplicate).unwrap_err().code,
            "session_library_import_invalid"
        );
    }

    #[test]
    fn exchange_import_replace_requires_same_plugin_and_both_pinned_revisions() {
        let temp = tempfile::tempdir().unwrap();
        let env = TestEnv::new(open_library(temp.path()));
        let library = env.session_library();
        let cross_id = uuid::Uuid::new_v4().to_string();
        let same_id = uuid::Uuid::new_v4().to_string();
        library
            .create_session_with_id(
                &cross_id,
                SessionInput {
                    name: "Local cross".into(),
                    plugin_id: "ssh".into(),
                    endpoint: "10.0.0.1:22".into(),
                    params: serde_json::json!({ "host": "local" }),
                    options: SessionOptions::default(),
                },
            )
            .unwrap();
        library
            .create_session_with_id(
                &same_id,
                SessionInput {
                    name: "Local same".into(),
                    plugin_id: "ssh".into(),
                    endpoint: "10.0.0.2:22".into(),
                    params: serde_json::json!({ "host": "local" }),
                    options: SessionOptions {
                        definition: Some(serde_json::json!({"format": "probe", "rows": []})),
                        ..SessionOptions::default()
                    },
                },
            )
            .unwrap();
        let mut cross = exchange_session(
            &cross_id,
            "Cross plugin",
            "trdp",
            "trdp://node",
            serde_json::json!({ "mode": "node" }),
        );
        cross.definition =
            serde_json::json!({"format": "tauterm-trdp-workspace/v2", "objects": []});
        let mut same = exchange_session(
            &same_id,
            "Portable replacement",
            "ssh",
            "10.0.0.9:22",
            serde_json::json!({ "host": "10.0.0.9" }),
        );
        same.definition = serde_json::json!({"format": "probe", "rows": [1]});
        same.favorite = true;
        same.folder_id = Some("archive-folder".into());
        same.tag_ids = vec!["archive-tag".into()];
        let archive = ExchangeFile {
            format: EXCHANGE_FORMAT.into(),
            format_version: EXCHANGE_FORMAT_VERSION,
            exported_at: 0,
            folders: vec![ExchangeFolder {
                id: "archive-folder".into(),
                parent_id: None,
                name: "Archive folder".into(),
            }],
            tags: vec![ExchangeTag {
                id: "archive-tag".into(),
                name: "archive-only".into(),
            }],
            sessions: vec![cross, same],
        };
        let preview = build_import_preview(&env, &archive, "digest".into()).unwrap();
        let cross = &preview.sessions[0];
        assert!(cross.valid);
        assert!(cross.conflicts);
        assert_eq!(cross.existing_id.as_deref(), Some(cross_id.as_str()));
        assert_eq!(cross.existing_plugin_id.as_deref(), Some("ssh"));
        assert_eq!(cross.existing_revision, Some(1));
        assert_eq!(cross.existing_definition_revision, Some(1));
        assert!(cross.differences.contains(&"pluginId".to_string()));
        let same = &preview.sessions[1];
        assert!(same.valid);
        assert!(same.conflicts);
        assert_eq!(same.existing_id.as_deref(), Some(same_id.as_str()));
        assert_eq!(same.existing_plugin_id.as_deref(), Some("ssh"));
        assert_eq!(same.existing_revision, Some(1));
        assert_eq!(same.existing_definition_revision, Some(1));

        let decision =
            |index: usize,
             action: &str,
             expected_revision: Option<u64>,
             expected_definition_revision: Option<u64>| ImportApplyDecision {
                index,
                action: action.into(),
                expected_revision,
                expected_definition_revision,
            };
        // Cross-plugin replace is refused in planning, even with both revisions pinned.
        let error =
            plan_import_actions(&preview, &[decision(0, "replace", Some(1), Some(1))]).unwrap_err();
        assert_eq!(error.code, "session_library_import_invalid");
        assert!(
            error.detail.contains("cannot change plugin"),
            "{}",
            error.detail
        );
        // Both revisions must be pinned; omitting either rejects the decision.
        let error =
            plan_import_actions(&preview, &[decision(1, "replace", None, Some(1))]).unwrap_err();
        assert_eq!(error.code, "session_library_import_invalid");
        assert!(
            error.detail.contains("pin the previewed local revision"),
            "{}",
            error.detail
        );
        let error =
            plan_import_actions(&preview, &[decision(1, "replace", Some(1), None)]).unwrap_err();
        assert_eq!(error.code, "session_library_import_invalid");
        assert!(
            error.detail.contains("definition revision"),
            "{}",
            error.detail
        );
        // A cross-plugin archive session can still be created as a new independent asset, while
        // the same-plugin conflict is planned as a replace carrying both pinned revisions.
        let planned = plan_import_actions(
            &preview,
            &[
                decision(0, "create", None, None),
                decision(1, "replace", Some(1), Some(1)),
            ],
        )
        .unwrap();
        assert_eq!(planned[0], ImportPlanDecision::Create);
        assert_eq!(
            planned[1],
            ImportPlanDecision::Replace {
                target_id: same_id.clone(),
                expected_revision: 1,
                expected_definition_revision: 1,
            }
        );
        let plan = build_import_plan(&env, &archive, &planned).unwrap();
        // Archive folder/tag ids are reachable only from the Replace decision and must not be
        // planned for creation or attached to the replace spec.
        assert!(
            plan.folders.is_empty(),
            "replace-only folders must not be created"
        );
        assert!(
            plan.tags.is_empty(),
            "replace-only tags must not be created"
        );
        let replace_spec = plan
            .sessions
            .iter()
            .find(|session| session.archive_id == same_id)
            .unwrap();
        assert_eq!(replace_spec.folder_archive_id, None);
        assert!(replace_spec.tag_archive_ids.is_empty());
        assert!(matches!(
            &replace_spec.decision,
            crate::kernel::session_library::ImportSessionDecision::Replace {
                target_id,
                expected_revision: 1,
                expected_definition_revision: 1,
            } if target_id == &same_id
        ));
    }

    #[test]
    fn export_writes_atomically_and_cleans_up_temporary_files() {
        let temp = tempfile::tempdir().unwrap();
        let env = TestEnv::new(open_library(temp.path()));
        let library = env.session_library();
        let asset_id = uuid::Uuid::new_v4().to_string();
        export_session(
            library,
            &asset_id,
            "Atomic export",
            "serial",
            "COM1",
            serde_json::json!({ "baud": 9600 }),
            SessionOptions::default(),
        );
        let out_dir = temp.path().join("exports");
        let target = out_dir.join("library.json");
        let path = target.to_string_lossy().to_string();
        let result = export_library_inner(&env, &path, ExportScopeRequest::All).unwrap();
        assert_eq!(result.session_count, 1);
        let first = std::fs::read_to_string(&target).unwrap();
        assert!(first.contains("Atomic export"));
        assert_eq!(
            std::fs::read_dir(&out_dir)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect::<Vec<_>>(),
            vec!["library.json".to_string()],
            "the temporary export file must be renamed into place"
        );

        // Exporting over an existing destination replaces it without leaving temp files behind.
        let detail = library.get_session(&asset_id).unwrap();
        library
            .update_session_config(SessionConfigUpdate {
                id: asset_id.clone(),
                expected_revision: detail.summary.revision,
                name: "Atomically replaced".into(),
                plugin_id: detail.summary.plugin_id.clone(),
                endpoint: detail.summary.endpoint.clone(),
                params: detail.params.clone(),
                transfer_enabled: false,
                transfer_protocol: None,
                send_bar_enabled: false,
            })
            .unwrap();
        export_library_inner(&env, &path, ExportScopeRequest::All).unwrap();
        let second = std::fs::read_to_string(&target).unwrap();
        assert_ne!(first, second);
        assert!(second.contains("Atomically replaced"));
        let mut names: Vec<String> = std::fs::read_dir(&out_dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, vec!["library.json".to_string()]);

        // A failed rename (destination is a directory) leaves the destination and its contents
        // intact and removes the temporary file.
        let blocked = out_dir.join("blocked.json");
        std::fs::create_dir(&blocked).unwrap();
        std::fs::write(blocked.join("keep.txt"), b"keep").unwrap();
        let error = export_library_inner(&env, &blocked.to_string_lossy(), ExportScopeRequest::All)
            .unwrap_err();
        assert_eq!(error.code, "session_library_export_failed");
        assert!(blocked.is_dir());
        assert_eq!(std::fs::read(blocked.join("keep.txt")).unwrap(), b"keep");
        let mut names: Vec<String> = std::fs::read_dir(&out_dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(
            names,
            vec!["blocked.json".to_string(), "library.json".to_string()],
            "failed export must remove its same-directory temporary file"
        );

        // An unusable parent path fails before touching anything.
        let blocked_parent = out_dir.join("not-a-directory");
        std::fs::write(&blocked_parent, b"file contents").unwrap();
        let error = export_library_inner(
            &env,
            &blocked_parent.join("out.json").to_string_lossy(),
            ExportScopeRequest::All,
        )
        .unwrap_err();
        assert_eq!(error.code, "session_library_export_failed");
        assert_eq!(std::fs::read(&blocked_parent).unwrap(), b"file contents");
    }

    #[test]
    fn post_commit_emission_failure_keeps_the_committed_result() {
        let result = LibraryResetResult {
            backup_path: "backups/sessions-before-reset.sqlite3".into(),
            removed_session_count: 2,
            removed_folder_count: 1,
            removed_tag_count: 1,
            removed_template_count: 1,
        };
        let mut calls = 0usize;
        let returned = publish_after_commit(result.clone(), "test", || {
            calls += 1;
            Err(AppError::new(
                "session_event_emit_failed",
                "simulated emission failure",
            ))
        });
        assert_eq!(calls, 1);
        assert_eq!(
            returned.backup_path, result.backup_path,
            "the committed result (including reset's backup path) must survive emission failure"
        );
        assert_eq!(returned.removed_session_count, 2);
        assert_eq!(returned.removed_folder_count, 1);
        assert_eq!(returned.removed_tag_count, 1);
        assert_eq!(returned.removed_template_count, 1);
    }
}
