use super::TARGET_DIGEST_DOMAIN;
use rusqlite::ErrorCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fmt;
use std::path::{Path, PathBuf};
use ts_rs::TS;
use uuid::Uuid;

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

/// Session Library 的结构化错误。命令层负责映射为 `AppError`，本模块不依赖 `AppError`。
///
/// 每个变体的 [`code`](Self::code) 稳定且以 `session_library_` 开头；涉及文件/数据库的错误携带路径，
/// 所有变体都有说明性 `detail`。错误不包含 `params`/`definition` 内容。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionLibraryError {
    /// 数据库、其父目录或旧库文件当前不可访问、被占用或处于只读状态。
    Unavailable {
        path: Option<PathBuf>,
        detail: String,
    },
    /// 当前数据库文件不是 SQLite、已损坏、schema 不完整或完整性检查失败。
    Corrupt { path: PathBuf, detail: String },
    /// 数据库是有效 SQLite，但不属于本模块或 schema 版本不受支持。
    Unsupported { path: PathBuf, detail: String },
    /// 乐观并发冲突（`expected_revision` / `expected_definition_revision`）或重复配置冲突。
    Conflict {
        detail: String,
        expected: Option<u64>,
        actual: Option<u64>,
    },
    /// 操作的会话、文件夹或标签不存在。写操作不会隐式创建它。
    NotFound { detail: String },
    /// 输入无效：空名称、`params` 不是 JSON 对象、序列化失败等。
    Invalid { detail: String },
    /// 同级文件夹名称冲突（大小写不敏感）。
    FolderConflict { detail: String },
    /// 文件夹移动会形成环（移到自身或后代）。
    FolderCycle { detail: String },
    /// 标签名称冲突（大小写不敏感）。
    TagConflict { detail: String },
}

impl SessionLibraryError {
    /// 稳定的语言无关错误码。
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unavailable { .. } => "session_library_unavailable",
            Self::Corrupt { .. } => "session_library_corrupt",
            Self::Unsupported { .. } => "session_library_unsupported",
            Self::Conflict { .. } => "session_library_conflict",
            Self::NotFound { .. } => "session_library_not_found",
            Self::Invalid { .. } => "session_library_invalid",
            Self::FolderConflict { .. } => "session_library_folder_conflict",
            Self::FolderCycle { .. } => "session_library_folder_cycle",
            Self::TagConflict { .. } => "session_library_tag_conflict",
        }
    }

    /// 与错误相关的数据库路径（若适用）。
    pub fn path(&self) -> Option<&Path> {
        match self {
            Self::Unavailable { path, .. } => path.as_deref(),
            Self::Corrupt { path, .. } | Self::Unsupported { path, .. } => Some(path),
            _ => None,
        }
    }

    /// 技术细节，供日志与映射使用；不作为面向用户的完整文案。
    pub fn detail(&self) -> &str {
        match self {
            Self::Unavailable { detail, .. }
            | Self::Corrupt { detail, .. }
            | Self::Unsupported { detail, .. }
            | Self::Conflict { detail, .. }
            | Self::NotFound { detail }
            | Self::Invalid { detail }
            | Self::FolderConflict { detail }
            | Self::FolderCycle { detail }
            | Self::TagConflict { detail } => detail,
        }
    }
}

impl fmt::Display for SessionLibraryError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "[{}] {}", self.code(), self.detail())?;
        if let Some(path) = self.path() {
            write!(formatter, " ({})", path.display())?;
        }
        Ok(())
    }
}

impl std::error::Error for SessionLibraryError {}

pub(super) fn io_unavailable(
    path: &Path,
    context: &str,
    error: std::io::Error,
) -> SessionLibraryError {
    SessionLibraryError::Unavailable {
        path: Some(path.to_path_buf()),
        detail: format!("{context}: {error}"),
    }
}

pub(super) fn datastore_error(
    path: &Path,
    context: &str,
    error: rusqlite::Error,
) -> SessionLibraryError {
    let detail = format!("{context}: {error}");
    match &error {
        rusqlite::Error::SqliteFailure(ffi_error, _) => match ffi_error.code {
            ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase => SessionLibraryError::Corrupt {
                path: path.to_path_buf(),
                detail,
            },
            _ => SessionLibraryError::Unavailable {
                path: Some(path.to_path_buf()),
                detail,
            },
        },
        _ => SessionLibraryError::Unavailable {
            path: Some(path.to_path_buf()),
            detail,
        },
    }
}

/// 写事务内的约束失败意味着输入违反了 schema 不变量（正常路径已提前校验），按无效输入上报。
pub(super) fn write_error(
    path: &Path,
    context: &str,
    error: rusqlite::Error,
) -> SessionLibraryError {
    match &error {
        rusqlite::Error::SqliteFailure(ffi_error, _)
            if ffi_error.code == ErrorCode::ConstraintViolation =>
        {
            SessionLibraryError::Invalid {
                detail: format!("{context}: {error}"),
            }
        }
        _ => datastore_error(path, context, error),
    }
}

pub(super) fn not_found_session(id: &str) -> SessionLibraryError {
    SessionLibraryError::NotFound {
        detail: format!("session not found: {id}"),
    }
}

pub(super) fn not_found_folder(id: &str) -> SessionLibraryError {
    SessionLibraryError::NotFound {
        detail: format!("folder not found: {id}"),
    }
}

pub(super) fn not_found_tag(id: &str) -> SessionLibraryError {
    SessionLibraryError::NotFound {
        detail: format!("tag not found: {id}"),
    }
}

// ---------------------------------------------------------------------------
// 领域模型（serde camelCase 给前端）
// ---------------------------------------------------------------------------

/// 已保存会话的稳定身份（UUID v4 文本）。重命名不会改变它。
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(transparent)]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct SavedSessionId(pub(super) String);

impl SavedSessionId {
    /// 生成新的随机 UUID v4 身份。
    pub fn new_random() -> Self {
        Self(Uuid::new_v4().to_string())
    }

    /// 以文本形式借用身份。
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for SavedSessionId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl AsRef<str> for SavedSessionId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl From<String> for SavedSessionId {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for SavedSessionId {
    fn from(value: &str) -> Self {
        Self(value.to_string())
    }
}

impl From<SavedSessionId> for String {
    fn from(value: SavedSessionId) -> Self {
        value.0
    }
}

/// 目录视图使用的会话摘要。**不包含** `params`/`definition`；摘要查询也不读取它们。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct SessionSummary {
    pub id: SavedSessionId,
    pub name: String,
    pub plugin_id: String,
    pub endpoint: String,
    pub folder_id: Option<String>,
    pub favorite: bool,
    /// 关联标签的稳定 id；名称见 [`LibrarySnapshot::tags`]。
    pub tag_ids: Vec<String>,
    pub transfer_enabled: bool,
    pub transfer_protocol: Option<String>,
    pub send_bar_enabled: bool,
    #[ts(type = "number")]
    pub created_at: u64,
    #[ts(type = "number")]
    pub updated_at: u64,
    /// 仅由 [`SessionLibrary::mark_session_used`] 更新；`None` 表示从未成功使用。
    #[ts(type = "number | null")]
    pub last_used_at: Option<u64>,
    #[ts(type = "number")]
    pub use_count: u64,
    /// 连接配置修订。初值 1；`update_session_config` 成功时 +1。
    #[ts(type = "number")]
    pub revision: u64,
    /// 工程定义修订。初值 1；`update_definition` 成功时 +1；与 `revision` 独立。
    #[ts(type = "number")]
    pub definition_revision: u64,
    /// 从规范化的 `plugin_id + endpoint` 确定性派生的目标摘要；不含 `params`。
    pub target_digest: String,
}

/// 单个会话的完整详情。序列化时摘要字段与 `params` 平铺在同一 JSON 对象中。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct SessionDetail {
    #[serde(flatten)]
    pub summary: SessionSummary,
    /// 插件拥有的持久化参数（仅作为 JSON 保存；秘密应由插件 prepare 阶段剥离）。
    #[ts(type = "Record<string, unknown>")]
    pub params: Value,
}

/// 目录节点。根目录以 `parent_id: null` 表示；同级名称大小写不敏感唯一。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    #[ts(type = "number")]
    pub created_at: u64,
    #[ts(type = "number")]
    pub updated_at: u64,
}

/// 库内标签。名称大小写不敏感唯一；`session_tags` 保存与会话的关联。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct Tag {
    pub id: String,
    pub name: String,
    #[ts(type = "number")]
    pub created_at: u64,
}

/// 新建会话时的显式选项。缺省值由调用方通过 [`SessionOptions::default`] 明确给出，库不猜测协议默认。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionOptions {
    pub transfer_enabled: bool,
    pub transfer_protocol: Option<String>,
    pub send_bar_enabled: bool,
    pub favorite: bool,
    /// 初始所在文件夹；`None` 表示根目录。必须已存在。
    pub folder_id: Option<String>,
    /// 初始标签名称；规范化为 [`canonical_label`] 后忽略空项、大小写不敏感去重，不存在的标签
    /// 以规范显示名自动创建。
    pub tag_names: Vec<String>,
    /// 初始工程定义；`None` 等价于 JSON `null`，`definition_revision` 仍从 1 开始。
    pub definition: Option<Value>,
}

/// 新建保存会话的输入。`params` 必须是 JSON 对象；所有字段都必填（选项用 `SessionOptions` 显式表达）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInput {
    pub name: String,
    pub plugin_id: String,
    pub endpoint: String,
    pub params: Value,
    pub options: SessionOptions,
}

/// 连接配置整体替换的输入。必须命中原有 `id` 且 `expected_revision` 等于当前修订。
///
/// 只替换连接配置字段；`folder_id`、`favorite`、标签、`last_used_at`、`use_count` 与工程定义不受影响。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfigUpdate {
    pub id: String,
    pub expected_revision: u64,
    pub name: String,
    pub plugin_id: String,
    pub endpoint: String,
    pub params: Value,
    pub transfer_enabled: bool,
    pub transfer_protocol: Option<String>,
    pub send_bar_enabled: bool,
}

/// 工程定义及其独立修订号。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefinitionRecord {
    pub revision: u64,
    pub definition: Value,
}

/// 可复用模板记录（D50）。模板只保存可复用配置、选项与工程定义，不保存会话身份、目录、标签、
/// 收藏、使用历史或运行态。`params` 与 `definition` 均由插件声明投影/校验后传入，内核不猜测秘密字段。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct TemplateRecord {
    pub id: String,
    pub name: String,
    pub plugin_id: String,
    pub endpoint: String,
    #[ts(type = "Record<string, unknown>")]
    pub params: Value,
    pub transfer_enabled: bool,
    pub transfer_protocol: Option<String>,
    pub send_bar_enabled: bool,
    #[ts(type = "unknown")]
    pub definition: Value,
    #[ts(type = "number")]
    pub created_at: u64,
    #[ts(type = "number")]
    pub updated_at: u64,
}

/// Plugin-declared reusable projection and display metadata for a template; credentials never
/// enter this payload.
#[derive(Debug, Clone, PartialEq)]
pub struct TemplateSource {
    pub plugin_id: String,
    pub endpoint: String,
    pub params: Value,
    pub definition: Value,
    pub transfer_enabled: bool,
    pub transfer_protocol: Option<String>,
    pub send_bar_enabled: bool,
}

/// 复制保存会话的选项（[`SessionLibrary::duplicate_session`]）。默认值即“无 options 参数”的语义。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DuplicateOptions {
    /// 新资产名称；`None` 使用 `"{源名称} (copy)"`。
    pub name: Option<String>,
    /// 目标文件夹；`to_root` 为真时忽略。两者都未给出时沿用源资产的文件夹。
    pub folder_id: Option<String>,
    /// 为真时把副本放到根目录（优先于 `folder_id`）。
    pub to_root: bool,
    /// 是否沿用源资产的标签关联（默认 `true`）。
    pub inherit_tags: bool,
    /// 是否沿用收藏标记（默认 `false`；D47 不复制使用历史）。
    pub inherit_favorite: bool,
    /// 显式覆盖工程定义；`None` 复制源资产当前定义。副本的 `definition_revision` 恒为 1。
    pub definition_override: Option<Value>,
    /// Plugin-declared reusable params projection supplied by the application layer.
    /// `None` copies source params verbatim for internal/test callers; all production copy flows
    /// must provide this value from the plugin asset policy.
    pub params_override: Option<Value>,
}

impl Default for DuplicateOptions {
    fn default() -> Self {
        Self {
            name: None,
            folder_id: None,
            to_root: false,
            inherit_tags: true,
            inherit_favorite: false,
            definition_override: None,
            params_override: None,
        }
    }
}

/// 批量编辑的补丁（D40：只写勾选字段）。所有未给出的字段保持原值。
///
/// - `folder_set == false` 时目录不变；为 `true` 时 `folder_id: None` 表示移到根目录。
/// - `favorite` 不改连接配置修订；`transfer_enabled` / `send_bar_enabled` / `name` 是配置字段，
///   只要给出（`Some`）就使受影响资产的 `revision` +1。
/// - `add_tags` / `remove_tags` 是标签**名称**，按 [`canonical_label`] 规范化后大小写不敏感匹配、
///   自动创建（add）或仅解除关联（remove）；同名同时出现时 remove 优先。标签与收藏不改变配置修订。
/// - `add_tags`/`remove_tags` 旧标签不会自动删除。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionPatch {
    pub folder_set: bool,
    pub folder_id: Option<String>,
    pub favorite: Option<bool>,
    /// 批量重命名；给出即视为连接配置变更并 `revision` +1。
    pub name: Option<String>,
    pub add_tags: Vec<String>,
    pub remove_tags: Vec<String>,
    pub transfer_enabled: Option<bool>,
    pub send_bar_enabled: Option<bool>,
}

/// 文件夹删除事务的结果。`session_ids`/`sessions` 只包含真正被删除的会话（仅递归删除）；
/// 非递归删除时子文件夹与会话被上移，不会出现在这里。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderDeletion {
    /// 被删除的文件夹 id。递归删除时包含整棵子树（目标在前，随后按层序）；非递归时只有目标。
    pub folder_ids: Vec<String>,
    /// 被删除会话的 id（仅递归删除）；供命令层清理凭据与运行态引用。
    pub session_ids: Vec<String>,
    /// 被删除会话的完整详情（含 `params`，供清理凭据引用；不会发给前端展示）。
    pub sessions: Vec<SessionDetail>,
}

/// 数据库初始化结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryInit {
    pub status: LibraryInitStatus,
    pub db_path: PathBuf,
}

/// 初次创建空库或打开已有当前库。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LibraryInitStatus {
    /// 当前库不存在：已创建空库。
    FirstRun,
    /// 当前库已存在并通过校验。
    Opened,
}

/// 目录读取所需的权威快照：全局序列 + 文件夹 + 标签 + 会话摘要。**不含** `params`/`definition`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct LibrarySnapshot {
    #[ts(type = "number")]
    pub sequence: u64,
    pub folders: Vec<Folder>,
    pub tags: Vec<Tag>,
    pub sessions: Vec<SessionSummary>,
}

/// 一次已提交写事务的增量。`sequence` 是提交后的全局序列。
///
/// 客户端用 `sequence` 对快照/增量定序：发现缺口或乱序时重新取 [`SessionLibrary::snapshot`]。
/// 内核构造的 `LibraryChange` 中 `resync_required` 恒为 `false`；命令层导入 apply 不逐条广播
/// 中间事务，而是在提交后发送 `resync_required = true` 并附带权威完整快照的事件（见
/// `commands/session_library.rs` 的 `emit_resync`）。客户端仍应处理序列缺口与解码失败。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/core/generated/")]
pub struct LibraryChange {
    #[ts(type = "number")]
    pub sequence: u64,
    /// 稳定的事件种类，例如 `session_created`、`session_updated`、`sessions_deleted`、
    /// `folder_deleted`、`tags_updated`。仅作诊断/日志，状态以列表字段为准。
    pub kind: String,
    pub upserted_sessions: Vec<SessionSummary>,
    pub removed_session_ids: Vec<String>,
    pub upserted_folders: Vec<Folder>,
    pub removed_folder_ids: Vec<String>,
    pub upserted_tags: Vec<Tag>,
    pub removed_tag_ids: Vec<String>,
    pub resync_required: bool,
}

/// 写方法返回值：业务结果 + 对应的一条 [`LibraryChange`]。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryCommit<T> {
    pub value: T,
    pub change: LibraryChange,
}

/// One validated exchange folder, in parent-before-child order. `archive_id` is the identifier
/// from the exchange file; the kernel maps it to an existing local folder (same id or sibling
/// name) or creates a new one atomically.
#[derive(Debug, Clone, PartialEq)]
pub struct ImportFolderSpec {
    pub archive_id: String,
    pub parent_archive_id: Option<String>,
    pub name: String,
}

/// One validated exchange tag reachable from a selected session.
#[derive(Debug, Clone, PartialEq)]
pub struct ImportTagSpec {
    pub archive_id: String,
    pub name: String,
}

/// What the user chose for one exchange session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImportSessionDecision {
    Create,
    /// Replace only the portable content of an existing local asset. The target must have the
    /// same plugin; its local folder, favorite flag, tags and usage history are preserved. Both
    /// the config revision and the definition revision must still match the preview values.
    Replace {
        target_id: String,
        expected_revision: u64,
        expected_definition_revision: u64,
    },
    Skip,
}

/// One normalized exchange session. Plugin-owned validation/sanitization happened before this
/// point; the kernel transaction still pins local revisions and validates all names/uploads.
/// `folder_archive_id` and `tag_archive_ids` only apply to `Create`; `Replace` ignores them
/// together with `favorite` so local placement, favorite and tags stay untouched.
#[derive(Debug, Clone, PartialEq)]
pub struct ImportSessionSpec {
    pub archive_id: String,
    pub decision: ImportSessionDecision,
    pub name: String,
    pub plugin_id: String,
    pub endpoint: String,
    pub params: Value,
    pub transfer_enabled: bool,
    pub transfer_protocol: Option<String>,
    pub send_bar_enabled: bool,
    pub favorite: bool,
    pub definition: Value,
    pub folder_archive_id: Option<String>,
    pub tag_archive_ids: Vec<String>,
}

/// Complete, already-validated import plan (folders parent-first, tags, then sessions).
#[derive(Debug, Clone, PartialEq)]
pub struct ImportApplyPlan {
    pub folders: Vec<ImportFolderSpec>,
    pub tags: Vec<ImportTagSpec>,
    pub sessions: Vec<ImportSessionSpec>,
}

/// Result of one atomic import transaction. `replaced_details` holds the previous rows (with
/// params) so the application layer can retire credentials only after the commit succeeded.
#[derive(Debug, Clone, PartialEq)]
pub struct ImportApplyOutcome {
    pub created: Vec<String>,
    pub replaced: Vec<String>,
    pub skipped: Vec<String>,
    pub changed_session_ids: Vec<String>,
    pub replaced_details: Vec<SessionDetail>,
}

/// One session's full detail and engineering definition from the same export read transaction.
#[derive(Debug, Clone, PartialEq)]
pub struct ExportSessionRecord {
    pub detail: SessionDetail,
    pub definition: DefinitionRecord,
}

/// Transactionally consistent full read for export: catalog snapshot plus every session's full
/// detail and definition, all read under one SQLite read transaction so a concurrent commit can
/// never mix rows from two revisions of the library.
#[derive(Debug, Clone, PartialEq)]
pub struct LibraryExportSnapshot {
    pub snapshot: LibrarySnapshot,
    pub sessions: Vec<ExportSessionRecord>,
}

/// Result of an explicit, user-confirmed library reset.
#[derive(Debug, Clone, PartialEq)]
pub struct LibraryResetOutcome {
    pub backup_path: PathBuf,
    pub removed_sessions: Vec<SessionDetail>,
    pub removed_folder_ids: Vec<String>,
    pub removed_tag_ids: Vec<String>,
    pub removed_template_ids: Vec<String>,
}

/// 由 `plugin_id` + `endpoint` 派生的确定性目标摘要（SHA-256 小写十六进制，64 字符）。
///
/// 两端先去首尾空白，再以域分隔、长度前缀的规范编码输入；`params` 不参与摘要。因此仅修改参数不会
/// 改变摘要，而修改端点或插件会。
pub fn target_digest(plugin_id: &str, endpoint: &str) -> String {
    let plugin_id = plugin_id.trim();
    let endpoint = endpoint.trim();
    let mut hasher = Sha256::new();
    hasher.update(TARGET_DIGEST_DOMAIN);
    hasher.update((plugin_id.len() as u64).to_le_bytes());
    hasher.update(plugin_id.as_bytes());
    hasher.update((endpoint.len() as u64).to_le_bytes());
    hasher.update(endpoint.as_bytes());
    let digest = hasher.finalize();
    let mut encoded = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        // 写入 String 不会失败。
        let _ = write!(encoded, "{byte:02x}");
    }
    encoded
}
