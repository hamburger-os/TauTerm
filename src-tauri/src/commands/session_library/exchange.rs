use super::*;

// ---------------------------------------------------------------------------
// Versioned exchange (export / import preview / import apply)
// ---------------------------------------------------------------------------

pub(super) const EXCHANGE_FORMAT: &str = "tauterm-session-library-exchange";
pub(super) const EXCHANGE_FORMAT_VERSION: u32 = 1;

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
pub(super) struct ExchangeFolder {
    pub(super) id: String,
    #[serde(default)]
    pub(super) parent_id: Option<String>,
    pub(super) name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExchangeTag {
    pub(super) id: String,
    pub(super) name: String,
}

/// One exported session. Never contains credentials, local credential references, usage history,
/// runtime state, logs, or secret-bearing fields: every asset passes the plugin-declared reusable
/// projection before it reaches this DTO.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExchangeSession {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) plugin_id: String,
    pub(super) endpoint: String,
    pub(super) params: Value,
    #[serde(default)]
    pub(super) transfer_enabled: bool,
    #[serde(default)]
    pub(super) transfer_protocol: Option<String>,
    #[serde(default)]
    pub(super) send_bar_enabled: bool,
    #[serde(default)]
    pub(super) favorite: bool,
    #[serde(default)]
    pub(super) folder_id: Option<String>,
    #[serde(default)]
    pub(super) tag_ids: Vec<String>,
    #[serde(default)]
    pub(super) definition: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExchangeFile {
    pub(super) format: String,
    pub(super) format_version: u32,
    #[serde(default)]
    pub(super) exported_at: u64,
    #[serde(default)]
    pub(super) folders: Vec<ExchangeFolder>,
    #[serde(default)]
    pub(super) tags: Vec<ExchangeTag>,
    #[serde(default)]
    pub(super) sessions: Vec<ExchangeSession>,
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
pub(super) trait ImportEnvironment {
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

/// Write `bytes` atomically to `target` using the shared persistence primitive.
fn write_export_atomically(target: &std::path::Path, bytes: &[u8]) -> Result<(), AppError> {
    crate::kernel::persistence::atomic_write(target, bytes).map_err(|error| {
        AppError::new(
            "session_library_export_failed",
            format!("write export file failed: {error}"),
        )
    })
}

pub(super) fn export_library_inner(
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

pub(super) fn validate_archive(archive: &ExchangeFile) -> Result<(), AppError> {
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

pub(super) fn build_import_preview(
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

pub(super) fn load_import(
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
pub(super) enum ImportPlanDecision {
    Create,
    Replace {
        target_id: String,
        expected_revision: u64,
        expected_definition_revision: u64,
    },
    Skip,
}

pub(super) fn plan_import_actions(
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

pub(super) fn build_import_plan(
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

pub(super) fn execute_import(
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
    app: AppHandle,
    scope: ExportScopeRequest,
) -> Result<Option<ExportResult>, AppError> {
    run_library_blocking(app, move |app, state| {
        use tauri_plugin_dialog::DialogExt as _;
        let Some(selected) = app
            .dialog()
            .file()
            .set_file_name("tauterm-sessions.tauterm-library.json")
            .add_filter("TauTerm Session Library", &["json"])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = selected.into_path().map_err(|error| {
            AppError::new(
                "session_library_export_failed",
                format!("selected export destination is not a local path: {error}"),
            )
        })?;
        export_library_inner(state, &path.to_string_lossy(), scope).map(Some)
    })
    .await
}

#[tauri::command]
pub async fn session_library_import_preview(
    app: AppHandle,
) -> Result<Option<ImportPreview>, AppError> {
    run_library_blocking(app, |app, state| {
        use tauri_plugin_dialog::DialogExt as _;
        let Some(selected) = app
            .dialog()
            .file()
            .add_filter("TauTerm Session Library", &["json"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = selected.into_path().map_err(|error| {
            AppError::new(
                "session_library_import_invalid",
                format!("selected import source is not a local path: {error}"),
            )
        })?;
        let (_archive, preview) = load_import(state, &path.to_string_lossy())?;
        let mut staged = state
            .staged_import_path
            .lock()
            .map_err(|error| AppError::internal(format!("staged import lock poisoned: {error}")))?;
        *staged = Some((preview.digest.clone(), path));
        Ok(Some(preview))
    })
    .await
}

#[tauri::command]
pub async fn session_library_import_repreview(
    app: AppHandle,
    expected_digest: String,
) -> Result<ImportPreview, AppError> {
    run_library_blocking(app, move |_app, state| {
        let normalized_expected = expected_digest.trim().to_ascii_lowercase();
        let path = {
            let staged = state.staged_import_path.lock().map_err(|error| {
                AppError::internal(format!("staged import lock poisoned: {error}"))
            })?;
            match staged.as_ref() {
                Some((digest, path)) if *digest == normalized_expected => path.clone(),
                _ => {
                    return Err(AppError::new(
                        "session_library_import_changed",
                        "no staged import file matches the preview digest; pick the file again",
                    ))
                }
            }
        };
        let (_archive, preview) = load_import(state, &path.to_string_lossy())?;
        let mut staged = state
            .staged_import_path
            .lock()
            .map_err(|error| AppError::internal(format!("staged import lock poisoned: {error}")))?;
        *staged = Some((preview.digest.clone(), path));
        Ok(preview)
    })
    .await
}

#[tauri::command]
pub async fn session_library_import_apply(
    app: AppHandle,
    expected_digest: String,
    decisions: Vec<ImportApplyDecision>,
) -> Result<ImportApplyResult, AppError> {
    run_library_blocking(app, move |app, state| {
        let normalized_expected = expected_digest.trim().to_ascii_lowercase();
        let path = {
            let staged = state.staged_import_path.lock().map_err(|error| {
                AppError::internal(format!("staged import lock poisoned: {error}"))
            })?;
            match staged.as_ref() {
                Some((digest, path)) if *digest == normalized_expected => path.clone(),
                _ => return Err(AppError::new(
                    "session_library_import_changed",
                    "the staged import file is no longer current; preview again before applying",
                )),
            }
        };
        let (archive, preview) = load_import(state, &path.to_string_lossy())?;
        if preview.digest != normalized_expected {
            return Err(AppError::new(
                "session_library_import_changed",
                "the import file changed after preview; preview again before applying",
            ));
        }
        let planned = plan_import_actions(&preview, &decisions)?;
        let coordination = lock_credential_coordination(state)?;
        let result = execute_import(state, &archive, &planned, &preview.warnings)?;
        drop(coordination);
        if let Ok(mut staged) = state.staged_import_path.lock() {
            *staged = None;
        }
        if !result.changed_session_ids.is_empty() {
            return Ok(publish_after_commit(result, "会话库导入", || {
                emit_resync(app, "library_imported")
            }));
        }
        Ok(result)
    })
    .await
}

/// Explicit, user-confirmed reset of the Session Library. A consistent SQLite backup is created
/// first; only after it succeeds are library rows cleared atomically. Live instances are detached
/// as temporary ones, their old credentials are retired, and one authoritative resync is emitted.
#[tauri::command]
pub async fn session_library_reset(app: AppHandle) -> Result<LibraryResetResult, AppError> {
    run_library_blocking(app, |app, state| {
        let _coordination = lock_credential_coordination(state)?;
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
            cleanup_credentials_for_detail(state, detail);
        }
        let result = LibraryResetResult {
            backup_path: outcome.backup_path.to_string_lossy().into_owned(),
            removed_session_count: outcome.removed_sessions.len(),
            removed_folder_count: outcome.removed_folder_ids.len(),
            removed_tag_count: outcome.removed_tag_ids.len(),
            removed_template_count: outcome.removed_template_ids.len(),
        };
        Ok(publish_after_commit(result, "会话库重置", || {
            emit_resync(app, "library_reset")
        }))
    })
    .await
}

/// Test-only deterministic benchmark seed. Available exclusively in the isolated E2E build
/// (debug build running under the `com.tauterm.e2e` identifier) against an empty library.
#[tauri::command]
pub async fn session_library_e2e_seed(
    app: AppHandle,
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
        run_library_blocking(app, move |app, state| {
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
                || emit_resync(app, "library_e2e_seed"),
            ))
        })
        .await
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = (&app, count);
        Err(AppError::new(
            "session_library_unavailable",
            "benchmark seeding is not compiled into release builds",
        ))
    }
}
