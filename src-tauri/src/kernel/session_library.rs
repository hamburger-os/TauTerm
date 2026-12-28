//! 保存会话库（Session Library）——SQLite 唯一正式存储。
//!
//! 本模块拥有已保存会话、文件夹、标签及其修订，不拥有运行实例、凭据、布局或日志。
//! 调用方决定数据库位置；模块不读取应用目录常量，也不解释协议参数语义。
//!
//! # 存储契约
//!
//! - 数据库使用 `application_id = [`LIBRARY_APPLICATION_ID`]`、`user_version = [`LIBRARY_SCHEMA_VERSION`]`、
//!   `foreign_keys = ON`、`busy_timeout = [`SESSION_LIBRARY_BUSY_TIMEOUT_MS`]` 与 WAL；每个写操作都在
//!   `BEGIN IMMEDIATE` 事务中完成，失败自动回滚。
//! - `sessions.params_json` 与 `sessions.definition_json` 仅作为 JSON 文本保存。摘要查询（快照、列表）
//!   只选择摘要列，不读取这两列。
//! - `meta.sequence` 为全局提交序列。每次成功改变库状态的写调用恰好自增一次；没有目标可改的空操作
//!   （删除不存在的会话/标签、空 id 列表删除）不改序列，并返回带当前序列的空 [`LibraryChange`]。
//! - 所有写方法返回 [`LibraryCommit`]：`value` 是调用方需要的结果，`change` 是可用于前端定序的增量。
//!   一次批量/递归事务只产生一条变化。
//! - 当前库损坏、非 SQLite、不属于本模块或 schema 不匹配时 fail-closed 返回明确错误并保持文件字节不变。
//!
//! # 并发与修订
//!
//! `SessionLibrary` 内部以互斥锁串行化全部连接访问，可安全地跨线程共享。连接配置、工程定义分别按
//! `revision` / `definition_revision` 做乐观并发检查，冲突时返回 [`SessionLibraryError::Conflict`]
//! 且不覆盖已有数据。收藏、目录、标签与最近使用不改变连接配置修订。
//!
//! 本模块不构造 `AppError`；命令层按 [`SessionLibraryError::code`] 映射并本地化。

use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

/// SQLite `application_id` 魔数（ASCII `TTLB`，TauTerm Library）。
pub const LIBRARY_APPLICATION_ID: u32 = 0x5454_4C42;
/// 当前数据库 schema 版本，写入 `PRAGMA user_version`。
pub const LIBRARY_SCHEMA_VERSION: u32 = 1;
/// 调用方可使用的正式库文件名；模块本身不硬编码应用数据目录。
pub const SESSION_LIBRARY_DB_FILE_NAME: &str = "sessions.sqlite3";
/// 连接上的 SQLite `busy_timeout`。
pub const SESSION_LIBRARY_BUSY_TIMEOUT_MS: u64 = 5_000;

const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";
const TARGET_DIGEST_DOMAIN: &[u8] = b"tauterm.session-target.v1";

const SCHEMA_SQL: &str = r#"
CREATE TABLE meta (
    key TEXT PRIMARY KEY NOT NULL,
    value INTEGER NOT NULL
);
INSERT INTO meta (key, value) VALUES ('sequence', 0);

CREATE TABLE folders (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL CHECK (length(trim(name)) > 0),
    name_key TEXT NOT NULL,
    parent_id TEXT REFERENCES folders(id) ON DELETE RESTRICT,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
);
CREATE UNIQUE INDEX folders_root_name_unique ON folders(name_key) WHERE parent_id IS NULL;
CREATE UNIQUE INDEX folders_sibling_name_unique ON folders(parent_id, name_key) WHERE parent_id IS NOT NULL;

CREATE TABLE sessions (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL CHECK (length(trim(name)) > 0),
    plugin_id TEXT NOT NULL CHECK (length(plugin_id) > 0),
    endpoint TEXT NOT NULL CHECK (length(endpoint) > 0),
    params_json TEXT NOT NULL,
    folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
    favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
    transfer_enabled INTEGER NOT NULL DEFAULT 0 CHECK (transfer_enabled IN (0, 1)),
    transfer_protocol TEXT,
    send_bar_enabled INTEGER NOT NULL DEFAULT 0 CHECK (send_bar_enabled IN (0, 1)),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    last_used_at INTEGER CHECK (last_used_at IS NULL OR last_used_at >= 0),
    use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    definition_revision INTEGER NOT NULL DEFAULT 1 CHECK (definition_revision >= 1),
    definition_json TEXT NOT NULL,
    target_digest TEXT NOT NULL
);
CREATE INDEX sessions_folder_id_idx ON sessions(folder_id);
CREATE INDEX sessions_created_at_idx ON sessions(created_at, id);

CREATE TABLE tags (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL CHECK (length(trim(name)) > 0),
    name_key TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL CHECK (created_at >= 0)
);

CREATE TABLE session_tags (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (session_id, tag_id)
);
CREATE INDEX session_tags_tag_id_idx ON session_tags(tag_id);

CREATE TABLE templates (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL CHECK (length(trim(name)) > 0),
    plugin_id TEXT NOT NULL CHECK (length(plugin_id) > 0),
    endpoint TEXT NOT NULL,
    params_json TEXT NOT NULL,
    transfer_enabled INTEGER NOT NULL DEFAULT 0 CHECK (transfer_enabled IN (0, 1)),
    transfer_protocol TEXT,
    send_bar_enabled INTEGER NOT NULL DEFAULT 0 CHECK (send_bar_enabled IN (0, 1)),
    definition_json TEXT NOT NULL,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
);
"#;

/// 摘要查询只读取这些列；`params_json` 与 `definition_json` 永远不在其中。
const SUMMARY_COLUMNS: &str = "s.id, s.name, s.plugin_id, s.endpoint, s.folder_id, s.favorite, \
s.transfer_enabled, s.transfer_protocol, s.send_bar_enabled, s.created_at, s.updated_at, \
s.last_used_at, s.use_count, s.revision, s.definition_revision, s.target_digest";

mod model;
pub use model::*;

// ---------------------------------------------------------------------------
// SessionLibrary 本体与初始化
// ---------------------------------------------------------------------------

struct OpenLibrary {
    connection: Connection,
    db_path: PathBuf,
}

/// 线程安全的保存会话库句柄。
///
/// 先 [`new`](Self::new) 再 [`configure`](Self::configure)，或用 [`open`](Self::open) 一步构造。
/// 全部访问在内部互斥锁下串行化；未配置时调用读写方法返回 `session_library_unavailable`。
pub struct SessionLibrary {
    inner: Mutex<Option<OpenLibrary>>,
}

impl Default for SessionLibrary {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Debug for SessionLibrary {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SessionLibrary")
            .field("configured", &self.is_configured())
            .finish()
    }
}

impl SessionLibrary {
    /// 创建未配置的句柄；之后必须调用 [`configure`](Self::configure)。
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }

    /// 一步构造已配置的库。
    pub fn open(db_path: impl Into<PathBuf>) -> Result<(Self, LibraryInit), SessionLibraryError> {
        let library = Self::new();
        let init = library.configure(db_path)?;
        Ok((library, init))
    }

    /// 绑定数据库路径，执行初始化/校验并打开连接。
    ///
    /// 应用数据目录由调用方决定。同一路径的重复调用是幂等的（返回 `Opened`）；
    /// 已成功配置为其它路径时返回 `session_library_conflict`。失败的调用不会留下半初始化状态。
    pub fn configure(
        &self,
        db_path: impl Into<PathBuf>,
    ) -> Result<LibraryInit, SessionLibraryError> {
        let db_path = db_path.into();
        let mut guard = self.lock_inner()?;
        if let Some(open) = guard.as_ref() {
            if open.db_path == db_path {
                return Ok(LibraryInit {
                    status: LibraryInitStatus::Opened,
                    db_path: open.db_path.clone(),
                });
            }
            return Err(SessionLibraryError::Conflict {
                detail: format!(
                    "session library is already configured for {}",
                    open.db_path.display()
                ),
                expected: None,
                actual: None,
            });
        }
        let (open, init) = open_library(&db_path)?;
        *guard = Some(open);
        Ok(init)
    }

    /// 当前绑定的数据库路径；尚未配置时为 `None`。
    pub fn db_path(&self) -> Option<PathBuf> {
        self.lock_inner()
            .ok()
            .and_then(|guard| guard.as_ref().map(|open| open.db_path.clone()))
    }

    /// 是否已成功配置。
    pub fn is_configured(&self) -> bool {
        self.lock_inner()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }

    fn lock_inner(&self) -> Result<MutexGuard<'_, Option<OpenLibrary>>, SessionLibraryError> {
        self.inner
            .lock()
            .map_err(|_| SessionLibraryError::Unavailable {
                path: None,
                detail: "session library mutex is poisoned after an internal panic".to_string(),
            })
    }

    fn with_connection<T>(
        &self,
        operation: impl FnOnce(&mut OpenLibrary) -> Result<T, SessionLibraryError>,
    ) -> Result<T, SessionLibraryError> {
        let mut guard = self.lock_inner()?;
        let open = guard
            .as_mut()
            .ok_or_else(|| SessionLibraryError::Unavailable {
                path: None,
                detail: "session library is not configured; call configure() first".to_string(),
            })?;
        operation(open)
    }

    fn read<T>(
        &self,
        operation: impl FnOnce(&Connection, &Path) -> Result<T, SessionLibraryError>,
    ) -> Result<T, SessionLibraryError> {
        self.with_connection(|open| {
            let path = open.db_path.clone();
            let transaction = open.connection.transaction().map_err(|error| {
                datastore_error(&path, "cannot start a session library read", error)
            })?;
            let value = operation(&transaction, &path)?;
            transaction.commit().map_err(|error| {
                datastore_error(&path, "cannot finish a session library read", error)
            })?;
            Ok(value)
        })
    }

    fn write<T>(
        &self,
        operation: impl FnOnce(&mut Transaction<'_>, &Path) -> Result<T, SessionLibraryError>,
    ) -> Result<T, SessionLibraryError> {
        self.with_connection(|open| {
            let path = open.db_path.clone();
            let mut transaction = open
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|error| {
                    datastore_error(
                        &path,
                        "cannot start a session library write transaction",
                        error,
                    )
                })?;
            let value = operation(&mut transaction, &path)?;
            transaction.commit().map_err(|error| {
                datastore_error(
                    &path,
                    "cannot commit a session library write transaction",
                    error,
                )
            })?;
            Ok(value)
        })
    }
}

fn open_library(db_path: &Path) -> Result<(OpenLibrary, LibraryInit), SessionLibraryError> {
    let db_exists = match std::fs::metadata(db_path) {
        Ok(metadata) => {
            if metadata.is_dir() {
                return Err(SessionLibraryError::Unavailable {
                    path: Some(db_path.to_path_buf()),
                    detail: "session library path is a directory".to_string(),
                });
            }
            true
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => {
            return Err(io_unavailable(
                db_path,
                "cannot inspect session library",
                error,
            ))
        }
    };

    if db_exists {
        let connection = validate_existing_database(db_path)?;
        finalize_connection(&connection, db_path)?;
        let open = OpenLibrary {
            connection,
            db_path: db_path.to_path_buf(),
        };
        let init = LibraryInit {
            status: LibraryInitStatus::Opened,
            db_path: db_path.to_path_buf(),
        };
        return Ok((open, init));
    }

    let connection = create_fresh_database(db_path)?;
    let open = OpenLibrary {
        connection,
        db_path: db_path.to_path_buf(),
    };
    let init = LibraryInit {
        status: LibraryInitStatus::FirstRun,
        db_path: db_path.to_path_buf(),
    };
    Ok((open, init))
}

/// 校验已有数据库且不改写其字节。失败时连接被丢弃，文件保持原样。
fn validate_existing_database(db_path: &Path) -> Result<Connection, SessionLibraryError> {
    let metadata = std::fs::metadata(db_path)
        .map_err(|error| io_unavailable(db_path, "cannot inspect session library", error))?;
    if metadata.len() == 0 {
        return Err(SessionLibraryError::Corrupt {
            path: db_path.to_path_buf(),
            detail: "session library file is empty (expected a SQLite database)".to_string(),
        });
    }
    {
        use std::io::Read as _;
        let mut file = std::fs::File::open(db_path).map_err(|error| {
            io_unavailable(db_path, "cannot open session library for inspection", error)
        })?;
        let mut magic = [0u8; 16];
        file.read_exact(&mut magic).map_err(|error| {
            io_unavailable(db_path, "cannot read session library header", error)
        })?;
        if &magic != SQLITE_HEADER_MAGIC {
            return Err(SessionLibraryError::Corrupt {
                path: db_path.to_path_buf(),
                detail: "session library file is not a SQLite database".to_string(),
            });
        }
    }

    let mut connection = Connection::open(db_path)
        .map_err(|error| datastore_error(db_path, "cannot open session library", error))?;
    connection
        .busy_timeout(Duration::from_millis(SESSION_LIBRARY_BUSY_TIMEOUT_MS))
        .map_err(|error| {
            datastore_error(
                db_path,
                "cannot configure session library busy timeout",
                error,
            )
        })?;
    connection
        .execute_batch("PRAGMA foreign_keys = ON;")
        .map_err(|error| {
            datastore_error(db_path, "cannot enable session library foreign keys", error)
        })?;

    {
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| {
                datastore_error(db_path, "session library is busy or unavailable", error)
            })?;
        let application_id: u32 = transaction
            .query_row("PRAGMA application_id", [], |row| row.get(0))
            .map_err(|error| {
                datastore_error(db_path, "cannot read session library application_id", error)
            })?;
        if application_id != LIBRARY_APPLICATION_ID {
            return Err(SessionLibraryError::Unsupported {
                path: db_path.to_path_buf(),
                detail: format!(
                    "application_id {application_id:#010x} is not the TauTerm session library id \
                     {LIBRARY_APPLICATION_ID:#010x}"
                ),
            });
        }
        let user_version: u32 = transaction
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|error| {
                datastore_error(db_path, "cannot read session library schema version", error)
            })?;
        if user_version != LIBRARY_SCHEMA_VERSION {
            return Err(SessionLibraryError::Unsupported {
                path: db_path.to_path_buf(),
                detail: format!(
                    "session library schema version {user_version} does not match supported \
                     version {LIBRARY_SCHEMA_VERSION}"
                ),
            });
        }
        validate_schema(&transaction, db_path)?;
        transaction.commit().map_err(|error| {
            datastore_error(db_path, "cannot finish session library validation", error)
        })?;
    }

    Ok(connection)
}

fn normalize_schema_sql(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Normalize a SQL fragment (default value, check expression, partial-index predicate or type
/// name) for comparison: collapse whitespace and lowercase unquoted text. Quoted identifiers and
/// string literals keep their exact bytes; SQL keywords, function names and identifiers are
/// case-insensitive in SQLite.
fn normalize_sql_fragment(sql: &str) -> String {
    let collapsed = normalize_schema_sql(sql);
    let mut normalized = String::with_capacity(collapsed.len());
    let mut quote: Option<char> = None;
    let mut chars = collapsed.chars().peekable();
    while let Some(character) = chars.next() {
        match quote {
            Some(closing) => {
                normalized.push(character);
                if character == closing {
                    if closing != ']' && chars.peek() == Some(&closing) {
                        normalized.push(chars.next().expect("peeked quote character"));
                    } else {
                        quote = None;
                    }
                }
            }
            None => {
                if character == '\'' || character == '"' || character == '`' {
                    quote = Some(character);
                    normalized.push(character);
                } else if character == '[' {
                    quote = Some(']');
                    normalized.push(character);
                } else {
                    normalized.push(character.to_ascii_lowercase());
                }
            }
        }
    }
    normalized
}

/// If `bytes[index]` opens a SQL quote (`'`, `"`, `` ` `` or `[`), return the index just past its
/// closing delimiter; otherwise `None`. Doubled quote characters escape themselves.
fn skip_sql_quoted(bytes: &[u8], index: usize) -> Option<usize> {
    let opening = *bytes.get(index)?;
    let closing = match opening {
        b'\'' => b'\'',
        b'"' => b'"',
        b'`' => b'`',
        b'[' => b']',
        _ => return None,
    };
    let mut cursor = index + 1;
    while cursor < bytes.len() {
        if bytes[cursor] == closing {
            if closing != b']' && cursor + 1 < bytes.len() && bytes[cursor + 1] == closing {
                cursor += 2;
                continue;
            }
            return Some(cursor + 1);
        }
        cursor += 1;
    }
    Some(bytes.len())
}

fn is_sql_identifier_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$'
}

fn is_sql_keyword_at(bytes: &[u8], index: usize, keyword: &[u8]) -> bool {
    let Some(candidate) = bytes.get(index..index + keyword.len()) else {
        return false;
    };
    if !candidate.eq_ignore_ascii_case(keyword) {
        return false;
    }
    let before_ok = index == 0 || !is_sql_identifier_byte(bytes[index - 1]);
    let after = index + keyword.len();
    let after_ok = after >= bytes.len() || !is_sql_identifier_byte(bytes[after]);
    before_ok && after_ok
}

/// Extract every `CHECK (...)` constraint expression from a `CREATE TABLE` statement, keeping
/// only whitespace/case-normalized content so a semantically identical rebuild passes.
fn extract_check_constraints(sql: &str) -> Vec<String> {
    let bytes = sql.as_bytes();
    let mut checks = Vec::new();
    let mut cursor = 0;
    while cursor < bytes.len() {
        if let Some(after_quote) = skip_sql_quoted(bytes, cursor) {
            cursor = after_quote;
            continue;
        }
        if is_sql_keyword_at(bytes, cursor, b"CHECK") {
            let mut open = cursor + b"CHECK".len();
            while open < bytes.len() && bytes[open].is_ascii_whitespace() {
                open += 1;
            }
            if open < bytes.len() && bytes[open] == b'(' {
                let mut depth = 0usize;
                let mut end = open;
                while end < bytes.len() {
                    if let Some(after_quote) = skip_sql_quoted(bytes, end) {
                        end = after_quote;
                        continue;
                    }
                    match bytes[end] {
                        b'(' => depth += 1,
                        b')' => {
                            depth -= 1;
                            end += 1;
                            if depth == 0 {
                                break;
                            }
                            continue;
                        }
                        _ => {}
                    }
                    end += 1;
                }
                if depth == 0 {
                    // Normalize the keyword/parenthesis spacing too: `CHECK (...)` and
                    // `check(...)` are the same constraint.
                    checks.push(format!("check{}", normalize_sql_fragment(&sql[open..end])));
                    cursor = end;
                    continue;
                }
            }
        }
        cursor += 1;
    }
    checks
}

/// Extract the partial-index `WHERE` predicate (normalized), if the statement has one.
fn extract_index_where(sql: &str) -> Option<String> {
    let bytes = sql.as_bytes();
    let mut depth = 0i32;
    let mut cursor = 0;
    while cursor < bytes.len() {
        if let Some(after_quote) = skip_sql_quoted(bytes, cursor) {
            cursor = after_quote;
            continue;
        }
        match bytes[cursor] {
            b'(' => depth += 1,
            b')' => depth -= 1,
            _ => {
                if depth == 0 && is_sql_keyword_at(bytes, cursor, b"WHERE") {
                    let predicate = normalize_sql_fragment(&sql[cursor + b"WHERE".len()..]);
                    return (!predicate.is_empty()).then_some(predicate);
                }
            }
        }
        cursor += 1;
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ColumnFingerprint {
    name: String,
    declared_type: String,
    not_null: bool,
    default_value: Option<String>,
    primary_key: u32,
    hidden: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TableFingerprint {
    name: String,
    columns: Vec<ColumnFingerprint>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct IndexColumnFingerprint {
    name: Option<String>,
    descending: bool,
    collation: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct IndexFingerprint {
    name: String,
    table: String,
    unique: bool,
    origin: String,
    partial: bool,
    columns: Vec<IndexColumnFingerprint>,
    predicate: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ForeignKeyFingerprint {
    table: String,
    id: i64,
    seq: i64,
    referenced_table: String,
    from: String,
    to: Option<String>,
    on_update: String,
    on_delete: String,
    match_kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SchemaFingerprint {
    tables: Vec<TableFingerprint>,
    indexes: Vec<IndexFingerprint>,
    foreign_keys: Vec<ForeignKeyFingerprint>,
    checks: Vec<(String, String)>,
    other_objects: Vec<(String, String)>,
}

/// Build a structural fingerprint of the actual SQLite schema from PRAGMAs: tables, ordered columns
/// (declared type, NOT NULL, default, primary-key ordinal, hidden flag), indexes (unique/origin/
/// partial/ordered key columns/collation/partial predicate), foreign keys and their actions.
/// CHECK constraints and partial-index predicates have no PRAGMA surface, so only those
/// expressions are read from DDL and compared structurally; formatting and keyword case are
/// ignored.
fn schema_fingerprint(
    conn: &Connection,
    path: &Path,
) -> Result<SchemaFingerprint, SessionLibraryError> {
    let mut table_statement = conn
        .prepare(
            "SELECT name, sql FROM sqlite_schema \
             WHERE type = 'table' AND lower(substr(name, 1, 7)) <> 'sqlite_' ORDER BY name",
        )
        .map_err(|error| datastore_error(path, "cannot list session library tables", error))?;
    let table_rows = table_statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(|error| datastore_error(path, "cannot list session library tables", error))?;
    let tables: Vec<(String, Option<String>)> =
        collect_rows(table_rows, path, "cannot read session library tables")?;

    let mut table_fingerprints = Vec::with_capacity(tables.len());
    let mut index_fingerprints = Vec::new();
    let mut foreign_keys = Vec::new();
    let mut checks = Vec::new();
    for (table_name, table_sql) in &tables {
        let mut column_statement = conn
            .prepare(
                "SELECT cid, name, type, \"notnull\", dflt_value, pk, hidden \
                 FROM pragma_table_xinfo(?1) ORDER BY cid",
            )
            .map_err(|error| datastore_error(path, "cannot read table columns", error))?;
        let column_rows = column_statement
            .query_map([table_name.as_str()], |row| {
                Ok(ColumnFingerprint {
                    name: row.get(1)?,
                    declared_type: normalize_sql_fragment(&row.get::<_, String>(2)?),
                    not_null: row.get::<_, i64>(3)? != 0,
                    default_value: row
                        .get::<_, Option<String>>(4)?
                        .map(|value| normalize_sql_fragment(&value)),
                    primary_key: row.get::<_, i64>(5)? as u32,
                    hidden: row.get::<_, i64>(6)?,
                })
            })
            .map_err(|error| datastore_error(path, "cannot read table columns", error))?;
        let columns: Vec<ColumnFingerprint> =
            collect_rows(column_rows, path, "cannot read table columns")?;
        if let Some(sql) = table_sql {
            for expression in extract_check_constraints(sql) {
                checks.push((table_name.clone(), expression));
            }
        }
        table_fingerprints.push(TableFingerprint {
            name: table_name.clone(),
            columns,
        });

        let mut index_statement = conn
            .prepare(
                "SELECT seq, name, \"unique\", origin, partial \
                 FROM pragma_index_list(?1) ORDER BY name",
            )
            .map_err(|error| datastore_error(path, "cannot list table indexes", error))?;
        let index_rows = index_statement
            .query_map([table_name.as_str()], |row| {
                Ok((
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)? != 0,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)? != 0,
                ))
            })
            .map_err(|error| datastore_error(path, "cannot list table indexes", error))?;
        let indexes: Vec<(String, bool, String, bool)> =
            collect_rows(index_rows, path, "cannot list table indexes")?;
        for (index_name, unique, origin, partial) in indexes {
            let mut index_column_statement = conn
                .prepare(
                    "SELECT seqno, cid, name, \"desc\", coll, key \
                     FROM pragma_index_xinfo(?1) ORDER BY seqno",
                )
                .map_err(|error| datastore_error(path, "cannot read index columns", error))?;
            let index_column_rows = index_column_statement
                .query_map([index_name.as_str()], |row| {
                    Ok((
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, i64>(3)? != 0,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, i64>(5)? != 0,
                    ))
                })
                .map_err(|error| datastore_error(path, "cannot read index columns", error))?;
            let key_columns: Vec<(Option<String>, bool, Option<String>, bool)> =
                collect_rows(index_column_rows, path, "cannot read index columns")?;
            let columns = key_columns
                .into_iter()
                .filter(|(_, _, _, key)| *key)
                .map(|(name, descending, collation, _)| IndexColumnFingerprint {
                    name,
                    descending,
                    collation: collation.unwrap_or_default().trim().to_ascii_lowercase(),
                })
                .collect();
            let definition: Option<String> = conn
                .query_row(
                    "SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = ?1 AND tbl_name = ?2",
                    params![index_name.as_str(), table_name.as_str()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| datastore_error(path, "cannot read index definition", error))?
                .flatten();
            let predicate = definition.as_deref().and_then(extract_index_where);
            index_fingerprints.push(IndexFingerprint {
                name: index_name,
                table: table_name.clone(),
                unique,
                origin: origin.trim().to_ascii_lowercase(),
                partial,
                columns,
                predicate,
            });
        }

        let mut foreign_key_statement = conn
            .prepare(
                "SELECT id, seq, \"table\", \"from\", \"to\", on_update, on_delete, \"match\" \
                 FROM pragma_foreign_key_list(?1) ORDER BY id, seq",
            )
            .map_err(|error| datastore_error(path, "cannot read foreign keys", error))?;
        let foreign_key_rows = foreign_key_statement
            .query_map([table_name.as_str()], |row| {
                Ok(ForeignKeyFingerprint {
                    table: table_name.clone(),
                    id: row.get(0)?,
                    seq: row.get(1)?,
                    referenced_table: row.get(2)?,
                    from: row.get(3)?,
                    to: row.get(4)?,
                    on_update: row.get::<_, String>(5)?.trim().to_ascii_uppercase(),
                    on_delete: row.get::<_, String>(6)?.trim().to_ascii_uppercase(),
                    match_kind: row.get::<_, String>(7)?.trim().to_ascii_uppercase(),
                })
            })
            .map_err(|error| datastore_error(path, "cannot read foreign keys", error))?;
        foreign_keys.extend(collect_rows(
            foreign_key_rows,
            path,
            "cannot read foreign keys",
        )?);
    }
    let mut other_statement = conn
        .prepare(
            "SELECT type, name FROM sqlite_schema \
             WHERE type NOT IN ('table', 'index') AND lower(substr(name, 1, 7)) <> 'sqlite_' \
             ORDER BY type, name",
        )
        .map_err(|error| datastore_error(path, "cannot list schema objects", error))?;
    let other_rows = other_statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| datastore_error(path, "cannot list schema objects", error))?;
    let other_objects = collect_rows(other_rows, path, "cannot list schema objects")?;
    Ok(SchemaFingerprint {
        tables: table_fingerprints,
        indexes: index_fingerprints,
        foreign_keys,
        checks,
        other_objects,
    })
}

fn expected_schema_fingerprint(schema_sql: &str) -> Result<SchemaFingerprint, SessionLibraryError> {
    let memory = Connection::open_in_memory().map_err(|error| {
        datastore_error(
            Path::new("<memory>"),
            "cannot create expected schema",
            error,
        )
    })?;
    memory.execute_batch(schema_sql).map_err(|error| {
        datastore_error(Path::new("<memory>"), "cannot build expected schema", error)
    })?;
    schema_fingerprint(&memory, Path::new("<memory>"))
}

fn describe_schema_difference(actual: &SchemaFingerprint, expected: &SchemaFingerprint) -> String {
    let mut differences = Vec::new();
    for table in &expected.tables {
        match actual
            .tables
            .iter()
            .find(|candidate| candidate.name == table.name)
        {
            None => differences.push(format!("missing table {}", table.name)),
            Some(found) if found != table => {
                differences.push(format!("table {} differs", table.name))
            }
            Some(_) => {}
        }
    }
    for table in &actual.tables {
        if !expected
            .tables
            .iter()
            .any(|candidate| candidate.name == table.name)
        {
            differences.push(format!("unexpected table {}", table.name));
        }
    }
    for index in &expected.indexes {
        match actual
            .indexes
            .iter()
            .find(|candidate| candidate.name == index.name && candidate.table == index.table)
        {
            None => differences.push(format!("missing index {} on {}", index.name, index.table)),
            Some(found) if found != index => {
                differences.push(format!("index {} on {} differs", index.name, index.table))
            }
            Some(_) => {}
        }
    }
    for index in &actual.indexes {
        if !expected
            .indexes
            .iter()
            .any(|candidate| candidate.name == index.name && candidate.table == index.table)
        {
            differences.push(format!(
                "unexpected index {} on {}",
                index.name, index.table
            ));
        }
    }
    let foreign_keys_differ = |table: &str| {
        let expected_keys: Vec<&ForeignKeyFingerprint> = expected
            .foreign_keys
            .iter()
            .filter(|key| key.table == table)
            .collect();
        let actual_keys: Vec<&ForeignKeyFingerprint> = actual
            .foreign_keys
            .iter()
            .filter(|key| key.table == table)
            .collect();
        expected_keys != actual_keys
    };
    for table in &expected.tables {
        if foreign_keys_differ(&table.name) {
            differences.push(format!("foreign keys differ on table {}", table.name));
        }
    }
    for table in &expected.tables {
        let expected_checks: Vec<&String> = expected
            .checks
            .iter()
            .filter(|(name, _)| name == &table.name)
            .map(|(_, expression)| expression)
            .collect();
        let actual_checks: Vec<&String> = actual
            .checks
            .iter()
            .filter(|(name, _)| name == &table.name)
            .map(|(_, expression)| expression)
            .collect();
        if expected_checks != actual_checks {
            differences.push(format!("check constraints differ on table {}", table.name));
        }
    }
    if actual.other_objects != expected.other_objects {
        differences.push(format!(
            "unexpected schema objects {:?}",
            actual.other_objects
        ));
    }
    if differences.is_empty() {
        differences.push("structural fingerprint mismatch".to_string());
    }
    differences.join("; ")
}

fn validate_schema(conn: &Connection, path: &Path) -> Result<(), SessionLibraryError> {
    // Structural fingerprint from PRAGMAs (plus CHECK/partial-index expressions) instead of raw
    // DDL text: a restored database missing tables/columns, NOT NULL/default/PK constraints,
    // unique or partial indexes, foreign keys/actions, CHECK constraints or carrying unexpected
    // objects is rejected, while formatting-equivalent DDL is accepted.
    let actual = schema_fingerprint(conn, path)?;
    let expected = expected_schema_fingerprint(SCHEMA_SQL)?;
    if actual != expected {
        return Err(SessionLibraryError::Corrupt {
            path: path.to_path_buf(),
            detail: format!(
                "session library schema differs from version {LIBRARY_SCHEMA_VERSION}: {}",
                describe_schema_difference(&actual, &expected)
            ),
        });
    }
    // `meta` 必须已有 sequence 行；否则视为不完整 schema。
    read_sequence(conn, path)?;
    {
        let mut statement = conn
            .prepare("PRAGMA foreign_key_check")
            .map_err(|error| datastore_error(path, "cannot run foreign_key_check", error))?;
        let mut rows = statement
            .query([])
            .map_err(|error| datastore_error(path, "cannot run foreign_key_check", error))?;
        if rows
            .next()
            .map_err(|error| datastore_error(path, "cannot read foreign_key_check", error))?
            .is_some()
        {
            return Err(SessionLibraryError::Corrupt {
                path: path.to_path_buf(),
                detail: "session library violates a foreign key constraint".to_string(),
            });
        }
    }
    let result: String = conn
        .query_row("PRAGMA quick_check", [], |row| row.get(0))
        .map_err(|error| datastore_error(path, "session library integrity check failed", error))?;
    if !result.eq_ignore_ascii_case("ok") {
        return Err(SessionLibraryError::Corrupt {
            path: path.to_path_buf(),
            detail: format!("SQLite quick_check reported: {result}"),
        });
    }
    Ok(())
}

fn create_fresh_database(db_path: &Path) -> Result<Connection, SessionLibraryError> {
    let result = create_fresh_database_inner(db_path);
    if result.is_err() {
        // 失败时不留下半初始化的新库。
        remove_fresh_database_files(db_path);
    }
    result
}

/// 删除本次新建但尚未提交成功的数据库文件及其 SQLite 边车文件（尽力而为）。
fn remove_fresh_database_files(db_path: &Path) {
    let _ = std::fs::remove_file(db_path);
    for suffix in ["-wal", "-shm", "-journal"] {
        let _ = std::fs::remove_file(sqlite_sidecar_path(db_path, suffix));
    }
}

fn create_fresh_database_inner(db_path: &Path) -> Result<Connection, SessionLibraryError> {
    if let Some(parent) = db_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|error| {
                io_unavailable(
                    db_path,
                    "cannot create the session library directory",
                    error,
                )
            })?;
        }
    }
    let mut connection = Connection::open(db_path)
        .map_err(|error| datastore_error(db_path, "cannot create session library", error))?;
    connection
        .busy_timeout(Duration::from_millis(SESSION_LIBRARY_BUSY_TIMEOUT_MS))
        .map_err(|error| {
            datastore_error(
                db_path,
                "cannot configure session library busy timeout",
                error,
            )
        })?;
    connection
        .execute_batch("PRAGMA foreign_keys = ON;")
        .map_err(|error| {
            datastore_error(db_path, "cannot enable session library foreign keys", error)
        })?;
    {
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| {
                datastore_error(
                    db_path,
                    "cannot start session library initialization",
                    error,
                )
            })?;
        transaction.execute_batch(SCHEMA_SQL).map_err(|error| {
            datastore_error(db_path, "cannot create session library schema", error)
        })?;
        // application_id / user_version 在回滚日志模式下与 schema 同事务提交，随后再切 WAL；
        // 这样即使初始化后立刻崩溃，WAL 尚未 checkpoint 时主库头也已是可识别的值。
        transaction
            .execute_batch(&format!(
                "PRAGMA application_id = {LIBRARY_APPLICATION_ID}; PRAGMA user_version = {LIBRARY_SCHEMA_VERSION};"
            ))
            .map_err(|error| {
                datastore_error(db_path, "cannot stamp session library identity", error)
            })?;
        transaction.commit().map_err(|error| {
            datastore_error(
                db_path,
                "cannot commit session library initialization",
                error,
            )
        })?;
    }
    finalize_connection(&connection, db_path)?;
    Ok(connection)
}

fn finalize_connection(connection: &Connection, db_path: &Path) -> Result<(), SessionLibraryError> {
    let mode: String = connection
        .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
        .map_err(|error| {
            datastore_error(db_path, "cannot enable WAL for session library", error)
        })?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(SessionLibraryError::Unavailable {
            path: Some(db_path.to_path_buf()),
            detail: format!(
                "SQLite refused WAL journal mode for the session library (reported '{mode}')"
            ),
        });
    }
    connection
        .execute_batch("PRAGMA synchronous = NORMAL;")
        .map_err(|error| {
            datastore_error(
                db_path,
                "cannot configure session library synchronous mode",
                error,
            )
        })?;
    Ok(())
}

fn sqlite_sidecar_path(db_path: &Path, suffix: &str) -> PathBuf {
    let mut raw = db_path.as_os_str().to_os_string();
    raw.push(suffix);
    PathBuf::from(raw)
}

// ---------------------------------------------------------------------------
// 只读 API
// ---------------------------------------------------------------------------

impl SessionLibrary {
    /// 读取权威快照：当前序列、全部文件夹、全部标签、全部会话摘要（不含 `params`/`definition`）。
    pub fn snapshot(&self) -> Result<LibrarySnapshot, SessionLibraryError> {
        self.read(read_snapshot)
    }

    /// 读取单个会话摘要（不含 `params`）。
    pub fn get_session_summary(&self, id: &str) -> Result<SessionSummary, SessionLibraryError> {
        self.read(|conn, path| load_summary(conn, path, id))
    }

    /// 按需读取单个会话详情（摘要 + `params`）。
    pub fn get_session(&self, id: &str) -> Result<SessionDetail, SessionLibraryError> {
        self.read(|conn, path| load_detail(conn, path, id))
    }

    /// 按需读取工程定义及其独立修订号。未设置过时 `definition` 为 JSON `null`、修订为 1。
    pub fn get_definition(&self, id: &str) -> Result<DefinitionRecord, SessionLibraryError> {
        self.read(|conn, path| load_definition(conn, path, id))
    }

    /// Read the catalog, every session detail and every engineering definition in one consistent
    /// read transaction for export. No per-session read can observe a newer commit than the
    /// catalog it is exported with.
    pub fn export_snapshot(&self) -> Result<LibraryExportSnapshot, SessionLibraryError> {
        self.read(|conn, path| {
            let snapshot = read_snapshot(conn, path)?;
            let mut sessions = Vec::with_capacity(snapshot.sessions.len());
            for summary in &snapshot.sessions {
                let detail = load_detail(conn, path, summary.id.as_str())?;
                let definition = load_definition(conn, path, summary.id.as_str())?;
                sessions.push(ExportSessionRecord { detail, definition });
            }
            Ok(LibraryExportSnapshot { snapshot, sessions })
        })
    }
}

fn read_snapshot(conn: &Connection, path: &Path) -> Result<LibrarySnapshot, SessionLibraryError> {
    let sequence = read_sequence(conn, path)?;
    let folders = load_folders(conn, path)?;
    let tags = load_tags(conn, path)?;
    let mut sessions = load_summaries(conn, path)?;
    let tag_map = load_session_tag_map(conn, path)?;
    for summary in &mut sessions {
        if let Some(tag_ids) = tag_map.get(summary.id.as_str()) {
            summary.tag_ids = tag_ids.clone();
        }
    }
    Ok(LibrarySnapshot {
        sequence,
        folders,
        tags,
        sessions,
    })
}

fn read_sequence(conn: &Connection, path: &Path) -> Result<u64, SessionLibraryError> {
    let value: Option<i64> = conn
        .query_row("SELECT value FROM meta WHERE key = 'sequence'", [], |row| {
            row.get(0)
        })
        .optional()
        .map_err(|error| datastore_error(path, "cannot read session library sequence", error))?;
    match value {
        Some(value) if value >= 0 => Ok(value as u64),
        _ => Err(SessionLibraryError::Corrupt {
            path: path.to_path_buf(),
            detail: "meta.sequence is missing or negative".to_string(),
        }),
    }
}

fn load_folders(conn: &Connection, path: &Path) -> Result<Vec<Folder>, SessionLibraryError> {
    let mut statement = conn
        .prepare("SELECT id, name, parent_id, created_at, updated_at FROM folders ORDER BY created_at ASC, id ASC")
        .map_err(|error| datastore_error(path, "cannot read folders", error))?;
    let rows = statement
        .query_map([], folder_from_row)
        .map_err(|error| datastore_error(path, "cannot read folders", error))?;
    collect_rows(rows, path, "cannot read folders")
}

fn folder_from_row(row: &Row<'_>) -> rusqlite::Result<Folder> {
    Ok(Folder {
        id: row.get(0)?,
        name: row.get(1)?,
        parent_id: row.get(2)?,
        created_at: row.get(3)?,
        updated_at: row.get(4)?,
    })
}

fn load_folder(conn: &Connection, path: &Path, id: &str) -> Result<Folder, SessionLibraryError> {
    load_folder_optional(conn, path, id)?.ok_or_else(|| not_found_folder(id))
}

fn load_folder_optional(
    conn: &Connection,
    path: &Path,
    id: &str,
) -> Result<Option<Folder>, SessionLibraryError> {
    conn.query_row(
        "SELECT id, name, parent_id, created_at, updated_at FROM folders WHERE id = ?1",
        [id],
        folder_from_row,
    )
    .optional()
    .map_err(|error| datastore_error(path, "cannot read folder", error))
}

fn load_tags(conn: &Connection, path: &Path) -> Result<Vec<Tag>, SessionLibraryError> {
    let mut statement = conn
        .prepare("SELECT id, name, created_at FROM tags ORDER BY created_at ASC, id ASC")
        .map_err(|error| datastore_error(path, "cannot read tags", error))?;
    let rows = statement
        .query_map([], tag_from_row)
        .map_err(|error| datastore_error(path, "cannot read tags", error))?;
    collect_rows(rows, path, "cannot read tags")
}

fn tag_from_row(row: &Row<'_>) -> rusqlite::Result<Tag> {
    Ok(Tag {
        id: row.get(0)?,
        name: row.get(1)?,
        created_at: row.get(2)?,
    })
}

fn load_summaries(
    conn: &Connection,
    path: &Path,
) -> Result<Vec<SessionSummary>, SessionLibraryError> {
    let sql =
        format!("SELECT {SUMMARY_COLUMNS} FROM sessions s ORDER BY s.created_at ASC, s.id ASC");
    let mut statement = conn
        .prepare(&sql)
        .map_err(|error| datastore_error(path, "cannot read session summaries", error))?;
    let rows = statement
        .query_map([], summary_from_row)
        .map_err(|error| datastore_error(path, "cannot read session summaries", error))?;
    collect_rows(rows, path, "cannot read session summaries")
}

fn summary_from_row(row: &Row<'_>) -> rusqlite::Result<SessionSummary> {
    Ok(SessionSummary {
        id: SavedSessionId(row.get(0)?),
        name: row.get(1)?,
        plugin_id: row.get(2)?,
        endpoint: row.get(3)?,
        folder_id: row.get(4)?,
        favorite: row.get(5)?,
        tag_ids: Vec::new(),
        transfer_enabled: row.get(6)?,
        transfer_protocol: row.get(7)?,
        send_bar_enabled: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
        last_used_at: row.get(11)?,
        use_count: row.get(12)?,
        revision: row.get(13)?,
        definition_revision: row.get(14)?,
        target_digest: row.get(15)?,
    })
}

fn load_session_tag_map(
    conn: &Connection,
    path: &Path,
) -> Result<HashMap<String, Vec<String>>, SessionLibraryError> {
    let mut statement = conn
        .prepare(
            "SELECT st.session_id, st.tag_id FROM session_tags st \
             JOIN tags t ON t.id = st.tag_id \
             ORDER BY st.session_id ASC, t.created_at ASC, t.id ASC",
        )
        .map_err(|error| datastore_error(path, "cannot read session tag links", error))?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| datastore_error(path, "cannot read session tag links", error))?;
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        let (session_id, tag_id) =
            row.map_err(|error| datastore_error(path, "cannot read session tag links", error))?;
        map.entry(session_id).or_default().push(tag_id);
    }
    Ok(map)
}

fn tag_ids_for_session(
    conn: &Connection,
    path: &Path,
    session_id: &str,
) -> Result<Vec<String>, SessionLibraryError> {
    let mut statement = conn
        .prepare(
            "SELECT st.tag_id FROM session_tags st \
             JOIN tags t ON t.id = st.tag_id \
             WHERE st.session_id = ?1 \
             ORDER BY t.created_at ASC, t.id ASC",
        )
        .map_err(|error| datastore_error(path, "cannot read session tag links", error))?;
    let rows = statement
        .query_map([session_id], |row| row.get::<_, String>(0))
        .map_err(|error| datastore_error(path, "cannot read session tag links", error))?;
    collect_rows(rows, path, "cannot read session tag links")
}

fn load_summary(
    conn: &Connection,
    path: &Path,
    id: &str,
) -> Result<SessionSummary, SessionLibraryError> {
    load_summary_optional(conn, path, id)?.ok_or_else(|| not_found_session(id))
}

fn load_summary_optional(
    conn: &Connection,
    path: &Path,
    id: &str,
) -> Result<Option<SessionSummary>, SessionLibraryError> {
    let sql = format!("SELECT {SUMMARY_COLUMNS} FROM sessions s WHERE s.id = ?1");
    let mut summary = conn
        .query_row(&sql, [id], summary_from_row)
        .optional()
        .map_err(|error| datastore_error(path, "cannot read session summary", error))?;
    if let Some(summary) = summary.as_mut() {
        summary.tag_ids = tag_ids_for_session(conn, path, id)?;
    }
    Ok(summary)
}

fn load_detail(
    conn: &Connection,
    path: &Path,
    id: &str,
) -> Result<SessionDetail, SessionLibraryError> {
    load_detail_optional(conn, path, id)?.ok_or_else(|| not_found_session(id))
}

fn load_detail_optional(
    conn: &Connection,
    path: &Path,
    id: &str,
) -> Result<Option<SessionDetail>, SessionLibraryError> {
    let Some(summary) = load_summary_optional(conn, path, id)? else {
        return Ok(None);
    };
    let params_json: Option<String> = conn
        .query_row(
            "SELECT params_json FROM sessions WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| datastore_error(path, "cannot read session params", error))?;
    let Some(params_json) = params_json else {
        return Err(SessionLibraryError::Corrupt {
            path: path.to_path_buf(),
            detail: format!("session {id} disappeared while reading its detail"),
        });
    };
    let params = parse_stored_json(&params_json, path, "params")?;
    Ok(Some(SessionDetail { summary, params }))
}

fn load_definition(
    conn: &Connection,
    path: &Path,
    id: &str,
) -> Result<DefinitionRecord, SessionLibraryError> {
    let row: Option<(u64, String)> = conn
        .query_row(
            "SELECT definition_revision, definition_json FROM sessions WHERE id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| datastore_error(path, "cannot read session definition", error))?;
    let Some((revision, definition_json)) = row else {
        return Err(not_found_session(id));
    };
    let definition = parse_stored_json(&definition_json, path, "definition")?;
    Ok(DefinitionRecord {
        revision,
        definition,
    })
}

fn collect_rows<T>(
    rows: rusqlite::MappedRows<'_, impl FnMut(&Row<'_>) -> rusqlite::Result<T>>,
    path: &Path,
    context: &str,
) -> Result<Vec<T>, SessionLibraryError> {
    let mut values = Vec::new();
    for row in rows {
        values.push(row.map_err(|error| datastore_error(path, context, error))?);
    }
    Ok(values)
}

fn parse_stored_json(text: &str, path: &Path, field: &str) -> Result<Value, SessionLibraryError> {
    serde_json::from_str(text).map_err(|_| SessionLibraryError::Corrupt {
        path: path.to_path_buf(),
        detail: format!("stored {field} JSON cannot be parsed"),
    })
}

// ---------------------------------------------------------------------------
// 校验与通用小工具
// ---------------------------------------------------------------------------

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// 大小写不敏感的键。文件夹与标签共用（Unicode `to_lowercase`）。
/// Canonical user-facing label shared with `normalizeLibraryName` on the frontend:
/// Unicode NFC, trim ends and collapse every whitespace run to one ASCII space.
/// Folder, tag and saved-session names are stored in this canonical form.
fn canonical_label(value: &str) -> String {
    value
        .nfc()
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn name_key(name: &str) -> String {
    canonical_label(name).to_lowercase()
}

fn validate_name(value: &str, field: &str) -> Result<String, SessionLibraryError> {
    let canonical = canonical_label(value);
    if canonical.is_empty() {
        return Err(SessionLibraryError::Invalid {
            detail: format!("{field} must not be empty"),
        });
    }
    Ok(canonical)
}

fn validate_required_text(value: &str, field: &str) -> Result<String, SessionLibraryError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(SessionLibraryError::Invalid {
            detail: format!("{field} must not be empty"),
        });
    }
    Ok(trimmed.to_string())
}

fn normalize_optional_text(value: Option<String>) -> Option<String> {
    value.and_then(|text| {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn validate_params(params: Value) -> Result<Value, SessionLibraryError> {
    if !params.is_object() {
        return Err(SessionLibraryError::Invalid {
            detail: "params must be a JSON object".to_string(),
        });
    }
    Ok(params)
}

fn to_json_text(value: &Value, field: &str) -> Result<String, SessionLibraryError> {
    serde_json::to_string(value).map_err(|error| SessionLibraryError::Invalid {
        detail: format!("{field} cannot be serialized as JSON: {error}"),
    })
}

/// 规范化为 [`canonical_label`]（NFC、去首尾空白、内部空白折叠为 ASCII 空格），丢弃空项，并按
/// 大小写不敏感键去重（保留首次出现的规范写法）；返回 `(name_key, display_name)`。
fn normalize_tag_names(names: &[impl AsRef<str>]) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    let mut normalized = Vec::new();
    for raw in names {
        let canonical = canonical_label(raw.as_ref());
        if canonical.is_empty() {
            continue;
        }
        let key = name_key(&canonical);
        if seen.insert(key.clone()) {
            normalized.push((key, canonical));
        }
    }
    normalized
}

fn empty_change(sequence: u64, kind: &str) -> LibraryChange {
    LibraryChange {
        sequence,
        kind: kind.to_string(),
        upserted_sessions: Vec::new(),
        removed_session_ids: Vec::new(),
        upserted_folders: Vec::new(),
        removed_folder_ids: Vec::new(),
        upserted_tags: Vec::new(),
        removed_tag_ids: Vec::new(),
        resync_required: false,
    }
}

fn noop_change(
    conn: &Connection,
    path: &Path,
    kind: &str,
) -> Result<LibraryChange, SessionLibraryError> {
    Ok(empty_change(read_sequence(conn, path)?, kind))
}

fn bump_sequence(conn: &Connection, path: &Path) -> Result<u64, SessionLibraryError> {
    let current = read_sequence(conn, path)?;
    let next = current
        .checked_add(1)
        .ok_or_else(|| SessionLibraryError::Invalid {
            detail: "session library sequence overflowed".to_string(),
        })?;
    conn.execute(
        "UPDATE meta SET value = ?1 WHERE key = 'sequence'",
        params![next],
    )
    .map_err(|error| write_error(path, "cannot advance session library sequence", error))?;
    Ok(next)
}

fn folder_exists(conn: &Connection, id: &str) -> Result<bool, SessionLibraryError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM folders WHERE id = ?1)",
        [id],
        |row| row.get::<_, i64>(0),
    )
    .map(|found| found != 0)
    .map_err(|error| {
        // 不存在任何可映射的路径参数；调用方在 read/write 中会再归一为带路径的错误。
        SessionLibraryError::Unavailable {
            path: None,
            detail: format!("cannot check folder existence: {error}"),
        }
    })
}

fn ensure_folder_exists(
    conn: &Connection,
    _path: &Path,
    folder_id: &str,
) -> Result<(), SessionLibraryError> {
    if folder_exists(conn, folder_id)? {
        Ok(())
    } else {
        Err(not_found_folder(folder_id))
    }
}

fn find_tag_by_key(
    conn: &Connection,
    path: &Path,
    key: &str,
) -> Result<Option<Tag>, SessionLibraryError> {
    conn.query_row(
        "SELECT id, name, created_at FROM tags WHERE name_key = ?1",
        [key],
        tag_from_row,
    )
    .optional()
    .map_err(|error| datastore_error(path, "cannot read tag", error))
}

fn find_tag_by_id(
    conn: &Connection,
    path: &Path,
    id: &str,
) -> Result<Option<Tag>, SessionLibraryError> {
    conn.query_row(
        "SELECT id, name, created_at FROM tags WHERE id = ?1",
        [id],
        tag_from_row,
    )
    .optional()
    .map_err(|error| datastore_error(path, "cannot read tag", error))
}

/// 按 `name_key` 查找标签，不存在则以规范化的 `name` 新建。返回 `(tag_id, 新建的 Tag)`。
///
/// 显示名始终经 [`canonical_label`] 规范化后落库，与 `create_tag`/`rename_tag` 保持同一形态；
/// 已存在的标签保留其当前规范显示名。
fn upsert_tag(
    conn: &Connection,
    path: &Path,
    key: &str,
    name: &str,
    now: u64,
) -> Result<(String, Option<Tag>), SessionLibraryError> {
    if let Some(existing) = find_tag_by_key(conn, path, key)? {
        return Ok((existing.id, None));
    }
    let display_name = validate_name(name, "name")?;
    let key = name_key(&display_name);
    let tag = Tag {
        id: Uuid::new_v4().to_string(),
        name: display_name,
        created_at: now,
    };
    conn.execute(
        "INSERT INTO tags (id, name, name_key, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![tag.id, tag.name, key, tag.created_at],
    )
    .map_err(|error| write_error(path, "cannot create tag", error))?;
    Ok((tag.id.clone(), Some(tag)))
}

fn insert_session(
    conn: &Connection,
    path: &Path,
    summary: &SessionSummary,
    params: &Value,
    definition: &Value,
    tag_ids: &[String],
) -> Result<(), SessionLibraryError> {
    let params_json = to_json_text(params, "params")?;
    let definition_json = to_json_text(definition, "definition")?;
    conn.execute(
        "INSERT INTO sessions (id, name, plugin_id, endpoint, params_json, folder_id, favorite, \
         transfer_enabled, transfer_protocol, send_bar_enabled, created_at, updated_at, \
         last_used_at, use_count, revision, definition_revision, definition_json, target_digest) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
        params![
            summary.id.as_str(),
            summary.name,
            summary.plugin_id,
            summary.endpoint,
            params_json,
            summary.folder_id,
            summary.favorite,
            summary.transfer_enabled,
            summary.transfer_protocol,
            summary.send_bar_enabled,
            summary.created_at,
            summary.updated_at,
            summary.last_used_at,
            summary.use_count,
            summary.revision,
            summary.definition_revision,
            definition_json,
            summary.target_digest,
        ],
    )
    .map_err(|error| write_error(path, "cannot insert session", error))?;
    for tag_id in tag_ids {
        conn.execute(
            "INSERT OR IGNORE INTO session_tags (session_id, tag_id) VALUES (?1, ?2)",
            params![summary.id.as_str(), tag_id],
        )
        .map_err(|error| write_error(path, "cannot link session tag", error))?;
    }
    Ok(())
}

fn session_ids_in_folder(
    conn: &Connection,
    path: &Path,
    folder_id: &str,
) -> Result<Vec<String>, SessionLibraryError> {
    let mut statement = conn
        .prepare("SELECT id FROM sessions WHERE folder_id = ?1 ORDER BY created_at ASC, id ASC")
        .map_err(|error| datastore_error(path, "cannot list folder sessions", error))?;
    let rows = statement
        .query_map([folder_id], |row| row.get::<_, String>(0))
        .map_err(|error| datastore_error(path, "cannot list folder sessions", error))?;
    collect_rows(rows, path, "cannot list folder sessions")
}

/// 在给定父级下查找同名（大小写不敏感）文件夹；`exclude_id` 用于重命名/移动时排除自身。
fn find_sibling_folder(
    conn: &Connection,
    path: &Path,
    parent_id: Option<&str>,
    candidate_name_key: &str,
    exclude_id: Option<&str>,
) -> Result<Option<String>, SessionLibraryError> {
    conn.query_row(
        "SELECT id FROM folders WHERE name_key = ?1 AND parent_id IS ?2 AND id <> ?3 \
         ORDER BY created_at ASC, id ASC LIMIT 1",
        params![candidate_name_key, parent_id, exclude_id.unwrap_or("")],
        |row| row.get(0),
    )
    .optional()
    .map_err(|error| datastore_error(path, "cannot check sibling folder names", error))
}

fn folder_conflict(name: &str) -> SessionLibraryError {
    SessionLibraryError::FolderConflict {
        detail: format!(
            "a sibling folder named \"{name}\" already exists at the destination level"
        ),
    }
}

fn tag_conflict(name: &str) -> SessionLibraryError {
    SessionLibraryError::TagConflict {
        detail: format!("a tag named \"{name}\" already exists"),
    }
}

fn revision_conflict(id: &str, expected: u64, actual: u64, what: &str) -> SessionLibraryError {
    SessionLibraryError::Conflict {
        detail: format!("session {id} {what} revision is {actual}, expected {expected}"),
        expected: Some(expected),
        actual: Some(actual),
    }
}

// ---------------------------------------------------------------------------
// 会话写 API
// ---------------------------------------------------------------------------

impl SessionLibrary {
    /// 新建保存会话并分配新的 UUID v4 身份。
    ///
    /// 名称、`plugin_id`、`endpoint` 会 trim 且不得为空；`params` 必须是 JSON 对象。
    /// `options.folder_id` 必须已存在（不隐式创建文件夹）；`options.tag_names` 中不存在的标签自动创建。
    pub fn create_session(
        &self,
        input: SessionInput,
    ) -> Result<LibraryCommit<SessionDetail>, SessionLibraryError> {
        self.write(|transaction, path| {
            create_session_in_tx(transaction, path, SavedSessionId::new_random(), input, true)
        })
    }

    /// 以调用方预定的 UUID 新建保存会话。
    ///
    /// 供命令层在插件 `prepare` 前确定资产身份并绑定凭据 account。`id` 必须是合法 UUID（按规范化
    /// 小写连字符形式保存；其它等价格式会被归一），且不得与已有会话重复——格式无效返回
    /// `session_library_invalid`，重复返回 `session_library_conflict`，两者都不写任何数据。
    /// 其余校验与行为同 [`create_session`](Self::create_session)。
    pub fn create_session_with_id(
        &self,
        id: impl Into<String>,
        input: SessionInput,
    ) -> Result<LibraryCommit<SessionDetail>, SessionLibraryError> {
        let raw = id.into();
        let id = normalize_session_id(&raw)?;
        self.write(|transaction, path| create_session_in_tx(transaction, path, id, input, true))
    }

    /// 复制保存会话（D47）：分配新 ID，复制连接配置与工程定义（工程定义修订重置为 1），
    /// 默认沿用标签；不复制使用历史、最近使用、收藏。调用方传入插件声明的可复用投影；
    /// 内核不自行猜测敏感字段。
    ///
    /// `options` 可省略（传 `None` 或默认 [`DuplicateOptions`]）。默认名称为 `"{源名称} (copy)"`，
    /// 默认沿用源文件夹；`to_root` 或 `folder_id` 可改变目标。副本 `revision`/`definition_revision`
    /// 恒为 1，`last_used_at` 为 `None`，`use_count` 为 0。
    pub fn duplicate_session(
        &self,
        id: &str,
        options: impl Into<Option<DuplicateOptions>>,
    ) -> Result<LibraryCommit<SessionDetail>, SessionLibraryError> {
        let options = options.into().unwrap_or_default();
        self.write(|transaction, path| {
            let source = load_detail(transaction, path, id)?;
            let source_definition = load_definition(transaction, path, id)?;
            let now = now_ms();
            let proposed_name = match options.name.as_deref() {
                Some(name) => name.to_string(),
                None => format!("{} (copy)", source.summary.name),
            };
            let name = validate_name(&proposed_name, "name")?;
            let folder_id = if options.to_root {
                None
            } else if let Some(folder_id) = options.folder_id.as_deref() {
                ensure_folder_exists(transaction, path, folder_id)?;
                Some(folder_id.to_string())
            } else {
                source.summary.folder_id.clone()
            };
            let params = validate_params(
                options
                    .params_override
                    .unwrap_or_else(|| source.params.clone()),
            )?;
            let definition = options
                .definition_override
                .unwrap_or(source_definition.definition);
            let summary = SessionSummary {
                id: SavedSessionId::new_random(),
                name,
                plugin_id: source.summary.plugin_id.clone(),
                endpoint: source.summary.endpoint.clone(),
                folder_id,
                favorite: options.inherit_favorite && source.summary.favorite,
                tag_ids: Vec::new(),
                transfer_enabled: source.summary.transfer_enabled,
                transfer_protocol: source.summary.transfer_protocol.clone(),
                send_bar_enabled: source.summary.send_bar_enabled,
                created_at: now,
                updated_at: now,
                last_used_at: None,
                use_count: 0,
                revision: 1,
                definition_revision: 1,
                target_digest: target_digest(&source.summary.plugin_id, &source.summary.endpoint),
            };
            let inherited_tags: Vec<String> = if options.inherit_tags {
                source.summary.tag_ids.clone()
            } else {
                Vec::new()
            };
            insert_session(
                transaction,
                path,
                &summary,
                &params,
                &definition,
                &inherited_tags,
            )?;
            let detail = load_detail(transaction, path, summary.id.as_str())?;
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "session_duplicated");
            change.upserted_sessions.push(detail.summary.clone());
            Ok(LibraryCommit {
                value: detail,
                change,
            })
        })
    }

    /// 整体替换连接配置（乐观并发）。
    ///
    /// 必须命中 `id`（否则 `not_found`，不隐式创建）且 `expected_revision` 等于当前修订（否则 `conflict`，
    /// 不覆盖已有数据、草稿由调用方保留）。成功时 `revision` +1、`updated_at` 刷新并重算 `target_digest`；
    /// 不改变目录、收藏、标签、最近使用、使用次数、工程定义及其修订。
    pub fn update_session_config(
        &self,
        update: SessionConfigUpdate,
    ) -> Result<LibraryCommit<SessionDetail>, SessionLibraryError> {
        self.write(|transaction, path| {
            let current = load_summary(transaction, path, &update.id)?;
            if current.revision != update.expected_revision {
                return Err(revision_conflict(
                    &update.id,
                    update.expected_revision,
                    current.revision,
                    "config",
                ));
            }
            if current.plugin_id != update.plugin_id {
                return Err(SessionLibraryError::Invalid {
                    detail: format!(
                        "plugin of saved session {} cannot be changed in place ({} -> {}); create a new asset instead",
                        update.id, current.plugin_id, update.plugin_id
                    ),
                });
            }
            let name = validate_name(&update.name, "name")?;
            let plugin_id = validate_required_text(&update.plugin_id, "pluginId")?;
            let endpoint = validate_required_text(&update.endpoint, "endpoint")?;
            let params = validate_params(update.params)?;
            let params_json = to_json_text(&params, "params")?;
            let transfer_protocol = normalize_optional_text(update.transfer_protocol);
            let digest = target_digest(&plugin_id, &endpoint);
            let now = now_ms();
            let next_revision = current.revision + 1;
            transaction
                .execute(
                    "UPDATE sessions SET name = ?2, plugin_id = ?3, endpoint = ?4, params_json = ?5, \
                     transfer_enabled = ?6, transfer_protocol = ?7, send_bar_enabled = ?8, \
                     updated_at = ?9, revision = ?10, target_digest = ?11 WHERE id = ?1",
                    params![
                        update.id,
                        name,
                        plugin_id,
                        endpoint,
                        params_json,
                        update.transfer_enabled,
                        transfer_protocol,
                        update.send_bar_enabled,
                        now,
                        next_revision,
                        digest,
                    ],
                )
                .map_err(|error| write_error(path, "cannot update session config", error))?;
            let detail = load_detail(transaction, path, &update.id)?;
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "session_updated");
            change.upserted_sessions.push(detail.summary.clone());
            Ok(LibraryCommit {
                value: detail,
                change,
            })
        })
    }

    /// 替换工程定义（独立于连接配置修订的乐观并发）。
    ///
    /// 命中 `id` 且 `expected_definition_revision` 等于当前定义修订才写入；成功时
    /// `definition_revision` +1、`updated_at` 刷新，`revision` 不变。定义可为任意 JSON 值。
    pub fn update_definition(
        &self,
        id: &str,
        expected_definition_revision: u64,
        definition: Value,
    ) -> Result<LibraryCommit<DefinitionRecord>, SessionLibraryError> {
        self.write(|transaction, path| {
            let current: Option<u64> = transaction
                .query_row(
                    "SELECT definition_revision FROM sessions WHERE id = ?1",
                    [id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| datastore_error(path, "cannot read session definition revision", error))?;
            let Some(current_revision) = current else {
                return Err(not_found_session(id));
            };
            if current_revision != expected_definition_revision {
                return Err(revision_conflict(
                    id,
                    expected_definition_revision,
                    current_revision,
                    "definition",
                ));
            }
            // Re-writing the exact captured value is not a new revision. In particular an
            // editor or workspace view replaying its loaded definition on mount must not make
            // every other live instance stale.
            if load_definition(transaction, path, id)?.definition == definition {
                let value = DefinitionRecord {
                    revision: current_revision,
                    definition,
                };
                let change = noop_change(transaction, path, "session_definition_updated")?;
                return Ok(LibraryCommit { value, change });
            }
            let definition_json = to_json_text(&definition, "definition")?;
            let next_revision = current_revision + 1;
            let now = now_ms();
            transaction
                .execute(
                    "UPDATE sessions SET definition_json = ?2, definition_revision = ?3, updated_at = ?4 \
                     WHERE id = ?1",
                    params![id, definition_json, next_revision, now],
                )
                .map_err(|error| write_error(path, "cannot update session definition", error))?;
            let summary = load_summary(transaction, path, id)?;
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "session_definition_updated");
            change.upserted_sessions.push(summary);
            Ok(LibraryCommit {
                value: DefinitionRecord {
                    revision: next_revision,
                    definition,
                },
                change,
            })
        })
    }

    /// 记录一次真实使用（D18）：`last_used_at = now`、`use_count` +1。不改变 `revision`、`updated_at`、
    /// 收藏、目录或标签；不拒绝“上帝视角”的调用，是否调用由命令层按 D18 决定。
    pub fn mark_session_used(
        &self,
        id: &str,
    ) -> Result<LibraryCommit<SessionSummary>, SessionLibraryError> {
        self.write(|transaction, path| {
            let now = now_ms();
            let changed = transaction
                .execute(
                    "UPDATE sessions SET last_used_at = ?2, use_count = use_count + 1 WHERE id = ?1",
                    params![id, now],
                )
                .map_err(|error| write_error(path, "cannot mark session used", error))?;
            if changed == 0 {
                return Err(not_found_session(id));
            }
            let summary = load_summary(transaction, path, id)?;
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "session_used");
            change.upserted_sessions.push(summary.clone());
            Ok(LibraryCommit {
                value: summary,
                change,
            })
        })
    }

    /// 提交收藏目标值。不改变连接配置修订、目录、标签或使用记录。
    pub fn set_favorite(
        &self,
        id: &str,
        favorite: bool,
    ) -> Result<LibraryCommit<SessionSummary>, SessionLibraryError> {
        self.write(|transaction, path| {
            let now = now_ms();
            let changed = transaction
                .execute(
                    "UPDATE sessions SET favorite = ?2, updated_at = ?3 WHERE id = ?1",
                    params![id, favorite, now],
                )
                .map_err(|error| write_error(path, "cannot set session favorite", error))?;
            if changed == 0 {
                return Err(not_found_session(id));
            }
            let summary = load_summary(transaction, path, id)?;
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "session_favorite");
            change.upserted_sessions.push(summary.clone());
            Ok(LibraryCommit {
                value: summary,
                change,
            })
        })
    }

    /// 把会话移到指定文件夹；`folder_id: None` 表示根目录。目标文件夹必须存在。
    /// 不改变连接配置修订、收藏、标签或使用记录。
    pub fn move_session(
        &self,
        id: &str,
        folder_id: Option<&str>,
    ) -> Result<LibraryCommit<SessionSummary>, SessionLibraryError> {
        self.write(|transaction, path| {
            let _current = load_summary(transaction, path, id)?;
            if let Some(folder_id) = folder_id {
                ensure_folder_exists(transaction, path, folder_id)?;
            }
            let now = now_ms();
            transaction
                .execute(
                    "UPDATE sessions SET folder_id = ?2, updated_at = ?3 WHERE id = ?1",
                    params![id, folder_id, now],
                )
                .map_err(|error| write_error(path, "cannot move session", error))?;
            let summary = load_summary(transaction, path, id)?;
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "session_moved");
            change.upserted_sessions.push(summary.clone());
            Ok(LibraryCommit {
                value: summary,
                change,
            })
        })
    }

    /// 用标签名称集合替换会话的标签关联。
    ///
    /// 名称规范化为 NFC、去首尾空白、内部空白折叠为单个 ASCII 空格后忽略空项、大小写不敏感
    /// 去重（保留首次出现的规范写法）；不存在且非空的名称以规范显示名自动创建标签。
    /// 传入空集合即清空关联。替换关联不改变连接配置修订；不自动删除任何旧标签。
    pub fn set_session_tags(
        &self,
        id: &str,
        tag_names: &[impl AsRef<str>],
    ) -> Result<LibraryCommit<SessionSummary>, SessionLibraryError> {
        self.write(|transaction, path| {
            let _current = load_summary(transaction, path, id)?;
            let now = now_ms();
            let mut new_tags = Vec::new();
            let mut tag_ids = Vec::new();
            for (key, tag_name) in normalize_tag_names(tag_names) {
                let (tag_id, created) = upsert_tag(transaction, path, &key, &tag_name, now)?;
                if let Some(tag) = created {
                    new_tags.push(tag);
                }
                tag_ids.push(tag_id);
            }
            transaction
                .execute("DELETE FROM session_tags WHERE session_id = ?1", [id])
                .map_err(|error| write_error(path, "cannot replace session tags", error))?;
            for tag_id in &tag_ids {
                transaction
                    .execute(
                        "INSERT OR IGNORE INTO session_tags (session_id, tag_id) VALUES (?1, ?2)",
                        params![id, tag_id],
                    )
                    .map_err(|error| write_error(path, "cannot link session tag", error))?;
            }
            transaction
                .execute(
                    "UPDATE sessions SET updated_at = ?2 WHERE id = ?1",
                    params![id, now],
                )
                .map_err(|error| {
                    write_error(path, "cannot touch session after tag change", error)
                })?;
            let summary = load_summary(transaction, path, id)?;
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "session_tags");
            change.upserted_sessions.push(summary.clone());
            change.upserted_tags = new_tags;
            Ok(LibraryCommit {
                value: summary,
                change,
            })
        })
    }

    /// 删除单个会话及其标签关联与工程定义（均随该行删除）。标签本身保留。
    ///
    /// 返回被删会话的详情供调用方清理凭据/运行态；`value` 为 `None` 表示该 id 不存在（空操作：
    /// 不增加序列，`change` 为当前序列的空变化）。迟到的更新不会重建已删除资产。
    pub fn delete_session(
        &self,
        id: &str,
    ) -> Result<LibraryCommit<Option<SessionDetail>>, SessionLibraryError> {
        self.write(|transaction, path| {
            let Some(detail) = load_detail_optional(transaction, path, id)? else {
                return Ok(LibraryCommit {
                    value: None,
                    change: noop_change(transaction, path, "session_deleted")?,
                });
            };
            delete_session_row(transaction, path, id)?;
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "session_deleted");
            change.removed_session_ids.push(id.to_string());
            Ok(LibraryCommit {
                value: Some(detail),
                change,
            })
        })
    }

    /// 在一个事务里删除多个会话。重复 id 忽略；不存在的 id 忽略（不视为错误）。
    ///
    /// 返回实际删除的会话详情（按输入首次出现顺序）。只要实际删除了至少一个会话，序列恰好 +1、
    /// 产生一条 `removed_session_ids` 非空的变化；没有任何命中时不增加序列。
    pub fn delete_sessions(
        &self,
        ids: &[impl AsRef<str>],
    ) -> Result<LibraryCommit<Vec<SessionDetail>>, SessionLibraryError> {
        self.write(|transaction, path| {
            let mut ordered: Vec<String> = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            for raw in ids {
                let id = raw.as_ref();
                if seen.insert(id.to_string()) {
                    ordered.push(id.to_string());
                }
            }
            let mut removed: Vec<SessionDetail> = Vec::new();
            for id in &ordered {
                if let Some(detail) = load_detail_optional(transaction, path, id)? {
                    delete_session_row(transaction, path, id)?;
                    removed.push(detail);
                }
            }
            if removed.is_empty() {
                return Ok(LibraryCommit {
                    value: removed,
                    change: noop_change(transaction, path, "sessions_deleted")?,
                });
            }
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "sessions_deleted");
            change.removed_session_ids = removed
                .iter()
                .map(|detail| detail.summary.id.as_str().to_string())
                .collect();
            Ok(LibraryCommit {
                value: removed,
                change,
            })
        })
    }

    /// 批量修改资产：先校验全部 id、期望修订与补丁（缺一即失败且不写任何行），再在同一事务内提交。
    ///
    /// 补丁语义见 [`SessionPatch`]。任一失败整个事务回滚；成功只产生一条 `sessions_updated` 变化，
    /// `value` 为按输入首次出现顺序（去重）的更新后摘要。`ids` 为空返回 `session_library_invalid`。
    /// 未给出任何字段的补丁只做存在性校验，不增加序列、不改变任何行。
    pub fn batch_update_checked(
        &self,
        ids: &[impl AsRef<str>],
        patch: &SessionPatch,
        expected_revisions: &HashMap<String, u64>,
    ) -> Result<LibraryCommit<Vec<SessionSummary>>, SessionLibraryError> {
        self.write(|transaction, path| {
            let mut ordered: Vec<String> = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            for raw in ids {
                let id = raw.as_ref();
                if seen.insert(id.to_string()) {
                    ordered.push(id.to_string());
                }
            }
            if ordered.is_empty() {
                return Err(SessionLibraryError::Invalid {
                    detail: "batch_update requires at least one session id".to_string(),
                });
            }
            // 先完成全部存在性与补丁校验，之后才写第一行。
            let mut current: Vec<SessionSummary> = Vec::with_capacity(ordered.len());
            for id in &ordered {
                let summary = load_summary(transaction, path, id)?;
                if let Some(expected) = expected_revisions.get(summary.id.as_str()) {
                    if summary.revision != *expected {
                        return Err(SessionLibraryError::Conflict {
                            detail: format!(
                                "session {} config revision conflict: expected {expected}, actual {}",
                                summary.id, summary.revision
                            ),
                            expected: Some(*expected),
                            actual: Some(summary.revision),
                        });
                    }
                }
                current.push(summary);
            }
            let replacement_name = match patch.name.as_deref() {
                Some(name) => Some(validate_name(name, "name")?),
                None => None,
            };
            if patch.folder_set {
                if let Some(folder_id) = patch.folder_id.as_deref() {
                    ensure_folder_exists(transaction, path, folder_id)?;
                }
            }
            let remove_tags = normalize_tag_names(&patch.remove_tags);
            let remove_keys: HashSet<String> = remove_tags.iter().map(|(key, _)| key.clone()).collect();
            let add_tags: Vec<(String, String)> = normalize_tag_names(&patch.add_tags)
                .into_iter()
                .filter(|(key, _)| !remove_keys.contains(key))
                .collect();
            let has_fields = patch.folder_set
                || patch.favorite.is_some()
                || patch.name.is_some()
                || patch.transfer_enabled.is_some()
                || patch.send_bar_enabled.is_some()
                || !add_tags.is_empty()
                || !remove_tags.is_empty();
            if !has_fields {
                let value = current.clone();
                let change = noop_change(transaction, path, "sessions_updated")?;
                return Ok(LibraryCommit { value, change });
            }

            let now = now_ms();
            let mut new_tags: Vec<Tag> = Vec::new();
            let mut added_tag_ids: Vec<String> = Vec::new();
            for (key, tag_name) in &add_tags {
                let (tag_id, created) = upsert_tag(transaction, path, key, tag_name, now)?;
                if let Some(tag) = created {
                    new_tags.push(tag);
                }
                added_tag_ids.push(tag_id);
            }
            let mut removed_tag_ids: HashSet<String> = HashSet::new();
            for (key, _) in &remove_tags {
                if let Some(tag) = find_tag_by_key(transaction, path, key)? {
                    removed_tag_ids.insert(tag.id);
                }
            }

            let mut updated: Vec<SessionSummary> = Vec::with_capacity(current.len());
            for summary in &current {
                let config_changed = patch.name.is_some()
                    || patch.transfer_enabled.is_some()
                    || patch.send_bar_enabled.is_some();
                let next_revision = if config_changed {
                    summary.revision + 1
                } else {
                    summary.revision
                };
                let next_name = replacement_name
                    .clone()
                    .unwrap_or_else(|| summary.name.clone());
                let next_folder = if patch.folder_set {
                    patch.folder_id.clone()
                } else {
                    summary.folder_id.clone()
                };
                let next_favorite = patch.favorite.unwrap_or(summary.favorite);
                let next_transfer = patch.transfer_enabled.unwrap_or(summary.transfer_enabled);
                let next_send_bar = patch.send_bar_enabled.unwrap_or(summary.send_bar_enabled);
                // remove 优先：先移除命中的名称，再并入新增（与 remove 同名的 add 已在上方过滤）。
                let mut tag_ids: Vec<String> = summary
                    .tag_ids
                    .iter()
                    .filter(|tag_id| !removed_tag_ids.contains(*tag_id))
                    .cloned()
                    .collect();
                for tag_id in &added_tag_ids {
                    if !tag_ids.contains(tag_id) {
                        tag_ids.push(tag_id.clone());
                    }
                }
                transaction
                    .execute(
                        "UPDATE sessions SET name = ?2, folder_id = ?3, favorite = ?4, \
                         transfer_enabled = ?5, send_bar_enabled = ?6, revision = ?7, updated_at = ?8 \
                         WHERE id = ?1",
                        params![
                            summary.id.as_str(),
                            next_name,
                            next_folder,
                            next_favorite,
                            next_transfer,
                            next_send_bar,
                            next_revision,
                            now,
                        ],
                    )
                    .map_err(|error| write_error(path, "cannot apply batch session update", error))?;
                transaction
                    .execute(
                        "DELETE FROM session_tags WHERE session_id = ?1",
                        [summary.id.as_str()],
                    )
                    .map_err(|error| write_error(path, "cannot replace batch session tags", error))?;
                for tag_id in &tag_ids {
                    transaction
                        .execute(
                            "INSERT OR IGNORE INTO session_tags (session_id, tag_id) VALUES (?1, ?2)",
                            params![summary.id.as_str(), tag_id],
                        )
                        .map_err(|error| write_error(path, "cannot link batch session tag", error))?;
                }
                updated.push(load_summary(transaction, path, summary.id.as_str())?);
            }
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "sessions_updated");
            change.upserted_sessions = updated.clone();
            change.upserted_tags = new_tags;
            Ok(LibraryCommit {
                value: updated,
                change,
            })
        })
    }

    /// Test/helper entry for batches without pinned revisions. Production command paths call
    /// [`batch_update_checked`](Self::batch_update_checked) with the revisions captured by the
    /// editor so that concurrent config edits cannot be overwritten.
    #[cfg(test)]
    pub fn batch_update(
        &self,
        ids: &[impl AsRef<str>],
        patch: &SessionPatch,
    ) -> Result<LibraryCommit<Vec<SessionSummary>>, SessionLibraryError> {
        self.batch_update_checked(ids, patch, &HashMap::new())
    }
}

fn delete_session_row(conn: &Connection, path: &Path, id: &str) -> Result<(), SessionLibraryError> {
    conn.execute("DELETE FROM session_tags WHERE session_id = ?1", [id])
        .map_err(|error| write_error(path, "cannot delete session tag links", error))?;
    conn.execute("DELETE FROM sessions WHERE id = ?1", [id])
        .map_err(|error| write_error(path, "cannot delete session", error))?;
    Ok(())
}

/// 校验并规范化调用方预定的保存会话 UUID；非法输入返回 `session_library_invalid`。
fn normalize_session_id(raw: &str) -> Result<SavedSessionId, SessionLibraryError> {
    match Uuid::parse_str(raw.trim()) {
        Ok(parsed) => Ok(SavedSessionId(parsed.hyphenated().to_string())),
        Err(_) => Err(SessionLibraryError::Invalid {
            detail: format!("session id must be a UUID: {raw}"),
        }),
    }
}

/// [`SessionLibrary::create_session`] 与 [`SessionLibrary::create_session_with_id`] 的共同实现。
///
/// 先确认预定 id 未占用，再校验输入并写标签、会话行与关联；全部在同一次写事务内完成。
fn create_session_in_tx(
    transaction: &mut Transaction<'_>,
    path: &Path,
    id: SavedSessionId,
    input: SessionInput,
    advance_sequence: bool,
) -> Result<LibraryCommit<SessionDetail>, SessionLibraryError> {
    let duplicate: Option<String> = transaction
        .query_row(
            "SELECT id FROM sessions WHERE id = ?1",
            [id.as_str()],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| datastore_error(path, "cannot check session id uniqueness", error))?;
    if duplicate.is_some() {
        return Err(SessionLibraryError::Conflict {
            detail: format!("session id already exists: {}", id.as_str()),
            expected: None,
            actual: None,
        });
    }

    let now = now_ms();
    let name = validate_name(&input.name, "name")?;
    let plugin_id = validate_required_text(&input.plugin_id, "pluginId")?;
    let endpoint = validate_required_text(&input.endpoint, "endpoint")?;
    let params = validate_params(input.params)?;
    let options = input.options;
    if let Some(folder_id) = options.folder_id.as_deref() {
        ensure_folder_exists(transaction, path, folder_id)?;
    }
    let mut new_tags = Vec::new();
    let mut tag_ids = Vec::new();
    for (key, tag_name) in normalize_tag_names(&options.tag_names) {
        let (tag_id, created) = upsert_tag(transaction, path, &key, &tag_name, now)?;
        if let Some(tag) = created {
            new_tags.push(tag);
        }
        tag_ids.push(tag_id);
    }
    let definition = options.definition.unwrap_or(Value::Null);
    let digest = target_digest(&plugin_id, &endpoint);
    let summary = SessionSummary {
        id,
        name,
        plugin_id,
        endpoint,
        folder_id: options.folder_id,
        favorite: options.favorite,
        tag_ids: Vec::new(),
        transfer_enabled: options.transfer_enabled,
        transfer_protocol: normalize_optional_text(options.transfer_protocol),
        send_bar_enabled: options.send_bar_enabled,
        created_at: now,
        updated_at: now,
        last_used_at: None,
        use_count: 0,
        revision: 1,
        definition_revision: 1,
        target_digest: digest,
    };
    insert_session(transaction, path, &summary, &params, &definition, &tag_ids)?;
    let detail = load_detail(transaction, path, summary.id.as_str())?;
    let mut change = if advance_sequence {
        let sequence = bump_sequence(transaction, path)?;
        empty_change(sequence, "session_created")
    } else {
        empty_change(0, "session_created")
    };
    change.upserted_sessions.push(detail.summary.clone());
    change.upserted_tags = new_tags;
    Ok(LibraryCommit {
        value: detail,
        change,
    })
}

// ---------------------------------------------------------------------------
// 文件夹写 API
// ---------------------------------------------------------------------------

impl SessionLibrary {
    /// 新建文件夹。`parent_id: None` 表示根目录；父文件夹必须存在。同级名称大小写不敏感唯一。
    pub fn create_folder(
        &self,
        name: &str,
        parent_id: Option<&str>,
    ) -> Result<LibraryCommit<Folder>, SessionLibraryError> {
        self.write(|transaction, path| {
            let name = validate_name(name, "name")?;
            let key = name_key(&name);
            if let Some(parent_id) = parent_id {
                ensure_folder_exists(transaction, path, parent_id)?;
            }
            if let Some(existing) = find_sibling_folder(transaction, path, parent_id, &key, None)? {
                let _ = existing;
                return Err(folder_conflict(&name));
            }
            let now = now_ms();
            let folder = Folder {
                id: Uuid::new_v4().to_string(),
                name,
                parent_id: parent_id.map(str::to_string),
                created_at: now,
                updated_at: now,
            };
            transaction
                .execute(
                    "INSERT INTO folders (id, name, name_key, parent_id, created_at, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        folder.id,
                        folder.name,
                        key,
                        folder.parent_id,
                        folder.created_at,
                        folder.updated_at
                    ],
                )
                .map_err(|error| write_error(path, "cannot create folder", error))?;
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "folder_created");
            change.upserted_folders.push(folder.clone());
            Ok(LibraryCommit {
                value: folder,
                change,
            })
        })
    }

    /// 重命名文件夹（大小写不敏感同级唯一）。不改变父子关系、会话或修订。
    pub fn rename_folder(
        &self,
        id: &str,
        name: &str,
    ) -> Result<LibraryCommit<Folder>, SessionLibraryError> {
        self.write(|transaction, path| {
            let current = load_folder(transaction, path, id)?;
            let name = validate_name(name, "name")?;
            let key = name_key(&name);
            if find_sibling_folder(
                transaction,
                path,
                current.parent_id.as_deref(),
                &key,
                Some(id),
            )?
            .is_some()
            {
                return Err(folder_conflict(&name));
            }
            let now = now_ms();
            transaction
                .execute(
                    "UPDATE folders SET name = ?2, name_key = ?3, updated_at = ?4 WHERE id = ?1",
                    params![id, name, key, now],
                )
                .map_err(|error| write_error(path, "cannot rename folder", error))?;
            let folder = load_folder(transaction, path, id)?;
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "folder_renamed");
            change.upserted_folders.push(folder.clone());
            Ok(LibraryCommit {
                value: folder,
                change,
            })
        })
    }

    /// 移动文件夹到新父级（`None` = 根目录）。禁止移到自身或后代（环）；目标同级重名返回
    /// `session_library_folder_conflict`。不改变会话或修订。
    pub fn move_folder(
        &self,
        id: &str,
        parent_id: Option<&str>,
    ) -> Result<LibraryCommit<Folder>, SessionLibraryError> {
        self.write(|transaction, path| {
            let current = load_folder(transaction, path, id)?;
            if let Some(target_parent) = parent_id {
                if target_parent == id {
                    return Err(SessionLibraryError::FolderCycle {
                        detail: "cannot move a folder into itself".to_string(),
                    });
                }
                ensure_folder_exists(transaction, path, target_parent)?;
                if folder_chain_contains(transaction, path, target_parent, id)? {
                    return Err(SessionLibraryError::FolderCycle {
                        detail: format!(
                            "cannot move folder {id} into its descendant {target_parent}"
                        ),
                    });
                }
            }
            if find_sibling_folder(
                transaction,
                path,
                parent_id,
                &name_key(&current.name),
                Some(id),
            )?
            .is_some()
            {
                return Err(folder_conflict(&current.name));
            }
            let now = now_ms();
            transaction
                .execute(
                    "UPDATE folders SET parent_id = ?2, updated_at = ?3 WHERE id = ?1",
                    params![id, parent_id, now],
                )
                .map_err(|error| write_error(path, "cannot move folder", error))?;
            let folder = load_folder(transaction, path, id)?;
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "folder_moved");
            change.upserted_folders.push(folder.clone());
            Ok(LibraryCommit {
                value: folder,
                change,
            })
        })
    }

    /// 删除文件夹，返回被删文件夹 id 与被删会话详情供调用方清理凭据/运行态。
    ///
    /// - 非递归：把直接子文件夹与其中直接会话上移到上级。若子文件夹名称在目标同级冲突，返回
    ///   `session_library_folder_conflict` 并整体回滚。此模式不删除任何会话，`value.session_ids` 为空。
    /// - 递归：删除整棵子树及其中全部会话（标签关联随之解除，标签本身保留）。
    ///
    /// 两种模式都只影响该文件夹子树；整次删除只产生一条 `folder_deleted` 变化。
    pub fn delete_folder(
        &self,
        id: &str,
        recursive: bool,
    ) -> Result<LibraryCommit<FolderDeletion>, SessionLibraryError> {
        self.write(|transaction, path| {
            let target = load_folder(transaction, path, id)?;
            let now = now_ms();
            if recursive {
                // 先按层序收集整棵子树（父出现在子之前），再删会话，最后逆序删文件夹。
                let mut subtree: Vec<String> = Vec::new();
                let mut seen: HashSet<String> = HashSet::new();
                let mut frontier: Vec<String> = vec![target.id.clone()];
                while !frontier.is_empty() {
                    let mut next: Vec<String> = Vec::new();
                    for folder_id in &frontier {
                        if !seen.insert(folder_id.clone()) {
                            continue;
                        }
                        subtree.push(folder_id.clone());
                        let mut statement = transaction
                            .prepare(
                                "SELECT id FROM folders WHERE parent_id = ?1 \
                                 ORDER BY created_at ASC, id ASC",
                            )
                            .map_err(|error| datastore_error(path, "cannot list child folders", error))?;
                        let rows = statement
                            .query_map([folder_id], |row| row.get::<_, String>(0))
                            .map_err(|error| datastore_error(path, "cannot list child folders", error))?;
                        for row in rows {
                            next.push(row.map_err(|error| {
                                datastore_error(path, "cannot list child folders", error)
                            })?);
                        }
                    }
                    frontier = next;
                }
                let mut removed_sessions: Vec<SessionDetail> = Vec::new();
                for folder_id in &subtree {
                    for session_id in session_ids_in_folder(transaction, path, folder_id)? {
                        removed_sessions.push(load_detail(transaction, path, &session_id)?);
                    }
                }
                for detail in &removed_sessions {
                    delete_session_row(transaction, path, detail.summary.id.as_str())?;
                }
                for folder_id in subtree.iter().rev() {
                    transaction
                        .execute("DELETE FROM folders WHERE id = ?1", [folder_id])
                        .map_err(|error| write_error(path, "cannot delete folder", error))?;
                }
                let session_ids: Vec<String> = removed_sessions
                    .iter()
                    .map(|detail| detail.summary.id.as_str().to_string())
                    .collect();
                let sequence = bump_sequence(transaction, path)?;
                let mut change = empty_change(sequence, "folder_deleted");
                change.removed_folder_ids = subtree.clone();
                change.removed_session_ids = session_ids.clone();
                Ok(LibraryCommit {
                    value: FolderDeletion {
                        folder_ids: subtree,
                        session_ids,
                        sessions: removed_sessions,
                    },
                    change,
                })
            } else {
                let parent_id = target.parent_id.clone();
                let mut child_folders: Vec<(String, String)> = Vec::new();
                {
                    let mut statement = transaction
                        .prepare(
                            "SELECT id, name_key FROM folders WHERE parent_id = ?1 \
                             ORDER BY created_at ASC, id ASC",
                        )
                        .map_err(|error| datastore_error(path, "cannot list child folders", error))?;
                    let rows = statement
                        .query_map([id], |row| {
                            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                        })
                        .map_err(|error| datastore_error(path, "cannot list child folders", error))?;
                    for row in rows {
                        child_folders.push(row.map_err(|error| {
                            datastore_error(path, "cannot list child folders", error)
                        })?);
                    }
                }
                // 先在目标同级完成全部冲突检查，再写任何行。
                for (child_id, child_key) in &child_folders {
                    if find_sibling_folder(
                        transaction,
                        path,
                        parent_id.as_deref(),
                        child_key,
                        Some(child_id),
                    )?
                    .is_some()
                    {
                        return Err(SessionLibraryError::FolderConflict {
                            detail: format!(
                                "cannot move child folder {child_id} up: a sibling with the same name \
                                 already exists at the destination level"
                            ),
                        });
                    }
                }
                let session_ids = session_ids_in_folder(transaction, path, id)?;
                for (child_id, _) in &child_folders {
                    transaction
                        .execute(
                            "UPDATE folders SET parent_id = ?2, updated_at = ?3 WHERE id = ?1",
                            params![child_id, parent_id, now],
                        )
                        .map_err(|error| write_error(path, "cannot move child folder up", error))?;
                }
                for session_id in &session_ids {
                    transaction
                        .execute(
                            "UPDATE sessions SET folder_id = ?2, updated_at = ?3 WHERE id = ?1",
                            params![session_id, parent_id, now],
                        )
                        .map_err(|error| write_error(path, "cannot move folder session up", error))?;
                }
                transaction
                    .execute("DELETE FROM folders WHERE id = ?1", [id])
                    .map_err(|error| write_error(path, "cannot delete folder", error))?;
                let mut upserted_folders = Vec::with_capacity(child_folders.len());
                for (child_id, _) in &child_folders {
                    upserted_folders.push(load_folder(transaction, path, child_id)?);
                }
                let mut upserted_sessions = Vec::with_capacity(session_ids.len());
                for session_id in &session_ids {
                    upserted_sessions.push(load_summary(transaction, path, session_id)?);
                }
                let sequence = bump_sequence(transaction, path)?;
                let mut change = empty_change(sequence, "folder_deleted");
                change.removed_folder_ids = vec![id.to_string()];
                change.upserted_folders = upserted_folders;
                change.upserted_sessions = upserted_sessions;
                Ok(LibraryCommit {
                    value: FolderDeletion {
                        folder_ids: vec![id.to_string()],
                        ..FolderDeletion::default()
                    },
                    change,
                })
            }
        })
    }
}

/// `candidate` 是否位于 `ancestor_id` 的子树中（含 `candidate == ancestor_id`）。
/// 沿 `candidate` 的父链向上走；若既有数据已构成环则报 `corrupt`。
fn folder_chain_contains(
    conn: &Connection,
    path: &Path,
    candidate: &str,
    ancestor_id: &str,
) -> Result<bool, SessionLibraryError> {
    let mut visited: HashSet<String> = HashSet::new();
    let mut current = Some(candidate.to_string());
    while let Some(candidate_id) = current {
        if candidate_id == ancestor_id {
            return Ok(true);
        }
        if !visited.insert(candidate_id.clone()) {
            return Err(SessionLibraryError::Corrupt {
                path: path.to_path_buf(),
                detail: "folder hierarchy contains a cycle".to_string(),
            });
        }
        current = conn
            .query_row(
                "SELECT parent_id FROM folders WHERE id = ?1",
                [candidate_id.as_str()],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(|error| datastore_error(path, "cannot read folder parent", error))?
            .flatten();
    }
    Ok(false)
}

// ---------------------------------------------------------------------------
// 标签写 API
// ---------------------------------------------------------------------------

impl SessionLibrary {
    /// 新建标签；名称 trim 后不得为空，大小写不敏感唯一（冲突返回 `session_library_tag_conflict`）。
    pub fn create_tag(&self, name: &str) -> Result<LibraryCommit<Tag>, SessionLibraryError> {
        self.write(|transaction, path| {
            let name = validate_name(name, "name")?;
            let key = name_key(&name);
            if let Some(existing) = find_tag_by_key(transaction, path, &key)? {
                return Err(tag_conflict(&existing.name));
            }
            let tag = Tag {
                id: Uuid::new_v4().to_string(),
                name,
                created_at: now_ms(),
            };
            transaction
                .execute(
                    "INSERT INTO tags (id, name, name_key, created_at) VALUES (?1, ?2, ?3, ?4)",
                    params![tag.id, tag.name, key, tag.created_at],
                )
                .map_err(|error| write_error(path, "cannot create tag", error))?;
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "tag_created");
            change.upserted_tags.push(tag.clone());
            Ok(LibraryCommit { value: tag, change })
        })
    }

    /// 重命名标签。新名称与其它标签大小写不敏感冲突时返回 `session_library_tag_conflict`；
    /// 仅改变自身大小写是允许的。已有关联会话的 `tag_ids` 不变，无需 upsert 会话摘要。
    pub fn rename_tag(
        &self,
        id: &str,
        name: &str,
    ) -> Result<LibraryCommit<Tag>, SessionLibraryError> {
        self.write(|transaction, path| {
            let current =
                find_tag_by_id(transaction, path, id)?.ok_or_else(|| not_found_tag(id))?;
            let name = validate_name(name, "name")?;
            let key = name_key(&name);
            if let Some(existing) = find_tag_by_key(transaction, path, &key)? {
                if existing.id != current.id {
                    return Err(tag_conflict(&existing.name));
                }
            }
            transaction
                .execute(
                    "UPDATE tags SET name = ?2, name_key = ?3 WHERE id = ?1",
                    params![id, name, key],
                )
                .map_err(|error| write_error(path, "cannot rename tag", error))?;
            let tag = Tag {
                id: current.id,
                name,
                created_at: current.created_at,
            };
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "tag_renamed");
            change.upserted_tags.push(tag.clone());
            Ok(LibraryCommit { value: tag, change })
        })
    }

    /// 删除标签并解除它与所有会话的关联（仅解除关联，不删除会话）。返回被删标签；标签不存在时
    /// 为空操作（`value: None`、序列不变）。`change.upserted_sessions` 列出 `tag_ids` 已变化的会话。
    pub fn delete_tag(&self, id: &str) -> Result<LibraryCommit<Option<Tag>>, SessionLibraryError> {
        self.write(|transaction, path| {
            let Some(tag) = find_tag_by_id(transaction, path, id)? else {
                return Ok(LibraryCommit {
                    value: None,
                    change: noop_change(transaction, path, "tag_deleted")?,
                });
            };
            let affected: Vec<String> = {
                let mut statement = transaction
                    .prepare(
                        "SELECT st.session_id FROM session_tags st \
                         JOIN sessions s ON s.id = st.session_id \
                         WHERE st.tag_id = ?1 ORDER BY s.created_at ASC, s.id ASC",
                    )
                    .map_err(|error| datastore_error(path, "cannot list tag sessions", error))?;
                let rows = statement
                    .query_map([id], |row| row.get::<_, String>(0))
                    .map_err(|error| datastore_error(path, "cannot list tag sessions", error))?;
                collect_rows(rows, path, "cannot list tag sessions")?
            };
            transaction
                .execute("DELETE FROM session_tags WHERE tag_id = ?1", [id])
                .map_err(|error| write_error(path, "cannot unlink tag sessions", error))?;
            transaction
                .execute("DELETE FROM tags WHERE id = ?1", [id])
                .map_err(|error| write_error(path, "cannot delete tag", error))?;
            let mut upserted_sessions = Vec::with_capacity(affected.len());
            for session_id in &affected {
                if let Some(summary) = load_summary_optional(transaction, path, session_id)? {
                    upserted_sessions.push(summary);
                }
            }
            let sequence = bump_sequence(transaction, path)?;
            let mut change = empty_change(sequence, "tag_deleted");
            change.upserted_sessions = upserted_sessions;
            change.removed_tag_ids = vec![id.to_string()];
            Ok(LibraryCommit {
                value: Some(tag),
                change,
            })
        })
    }
}

// ---------------------------------------------------------------------------
// 模板 API（D50）
// ---------------------------------------------------------------------------

struct TemplateRow {
    id: String,
    name: String,
    plugin_id: String,
    endpoint: String,
    params_json: String,
    transfer_enabled: bool,
    transfer_protocol: Option<String>,
    send_bar_enabled: bool,
    definition_json: String,
    created_at: u64,
    updated_at: u64,
}

const TEMPLATE_COLUMNS: &str = "id, name, plugin_id, endpoint, params_json, transfer_enabled, \
transfer_protocol, send_bar_enabled, definition_json, created_at, updated_at";

fn template_row_from_row(row: &Row<'_>) -> rusqlite::Result<TemplateRow> {
    Ok(TemplateRow {
        id: row.get(0)?,
        name: row.get(1)?,
        plugin_id: row.get(2)?,
        endpoint: row.get(3)?,
        params_json: row.get(4)?,
        transfer_enabled: row.get(5)?,
        transfer_protocol: row.get(6)?,
        send_bar_enabled: row.get(7)?,
        definition_json: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

fn template_from_stored(
    stored: TemplateRow,
    path: &Path,
) -> Result<TemplateRecord, SessionLibraryError> {
    let TemplateRow {
        id,
        name,
        plugin_id,
        endpoint,
        params_json,
        transfer_enabled,
        transfer_protocol,
        send_bar_enabled,
        definition_json,
        created_at,
        updated_at,
    } = stored;
    Ok(TemplateRecord {
        id,
        name,
        plugin_id,
        endpoint,
        params: parse_stored_json(&params_json, path, "template params")?,
        transfer_enabled,
        transfer_protocol,
        send_bar_enabled,
        definition: parse_stored_json(&definition_json, path, "template definition")?,
        created_at,
        updated_at,
    })
}

fn load_templates(
    conn: &Connection,
    path: &Path,
) -> Result<Vec<TemplateRecord>, SessionLibraryError> {
    let sql = format!("SELECT {TEMPLATE_COLUMNS} FROM templates ORDER BY created_at ASC, id ASC");
    let mut statement = conn
        .prepare(&sql)
        .map_err(|error| datastore_error(path, "cannot read templates", error))?;
    let rows = statement
        .query_map([], template_row_from_row)
        .map_err(|error| datastore_error(path, "cannot read templates", error))?;
    let mut templates = Vec::new();
    for row in rows {
        let stored = row.map_err(|error| datastore_error(path, "cannot read templates", error))?;
        templates.push(template_from_stored(stored, path)?);
    }
    Ok(templates)
}

fn load_template(
    conn: &Connection,
    path: &Path,
    id: &str,
) -> Result<TemplateRecord, SessionLibraryError> {
    let sql = format!("SELECT {TEMPLATE_COLUMNS} FROM templates WHERE id = ?1");
    let stored = conn
        .query_row(&sql, [id], template_row_from_row)
        .optional()
        .map_err(|error| datastore_error(path, "cannot read template", error))?;
    match stored {
        Some(stored) => template_from_stored(stored, path),
        None => Err(SessionLibraryError::NotFound {
            detail: format!("template not found: {id}"),
        }),
    }
}

impl SessionLibrary {
    /// 列出全部模板（按 `created_at ASC, id ASC` 排序）。模板不进入 [`LibrarySnapshot`]；
    /// 前端通过本方法与 [`get_template`](Self::get_template) 独立读取模板列表。
    pub fn list_templates(&self) -> Result<Vec<TemplateRecord>, SessionLibraryError> {
        self.read(load_templates)
    }

    /// 读取单个模板。不存在返回 `session_library_not_found`。
    pub fn get_template(&self, id: &str) -> Result<TemplateRecord, SessionLibraryError> {
        self.read(|conn, path| load_template(conn, path, id))
    }

    /// 从已保存会话创建模板（D50）：复制其连接配置、选项与工程定义。
    ///
    /// `params` 与 `definition` 是由插件声明的可复用投影，凭据引用不会进入该投影；内核原样保存，不猜测
    /// 秘密字段。不保存会话 id、目录、标签、收藏、使用历史或运行态。模板 id 为新 UUID；`name` 规范化后
    /// 不得为空。成功后序列 +1、`kind = "template_created"`。由于 [`LibraryChange`] 不含模板列表，
    /// 其 upsert/removed 列表为空，调用方使用返回的 [`TemplateRecord`] 或 [`list_templates`](Self::list_templates)
    /// 刷新模板列表（快照序列仍已推进）。
    pub fn save_template_from_projection(
        &self,
        name: &str,
        source: TemplateSource,
    ) -> Result<LibraryCommit<TemplateRecord>, SessionLibraryError> {
        self.write(|transaction, path| {
            let TemplateSource {
                plugin_id,
                endpoint,
                params,
                definition,
                transfer_enabled,
                transfer_protocol,
                send_bar_enabled,
            } = source;
            let name = validate_name(name, "name")?;
            let plugin_id = validate_required_text(&plugin_id, "pluginId")?;
            let endpoint = validate_required_text(&endpoint, "endpoint")?;
            let params = validate_params(params)?;
            let now = now_ms();
            let record = TemplateRecord {
                id: Uuid::new_v4().to_string(),
                name,
                plugin_id,
                endpoint,
                params,
                transfer_enabled,
                transfer_protocol,
                send_bar_enabled,
                definition,
                created_at: now,
                updated_at: now,
            };
            let params_json = to_json_text(&record.params, "params")?;
            let definition_json = to_json_text(&record.definition, "definition")?;
            transaction
                .execute(
                    "INSERT INTO templates (id, name, plugin_id, endpoint, params_json, transfer_enabled, \
                     transfer_protocol, send_bar_enabled, definition_json, created_at, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        record.id,
                        record.name,
                        record.plugin_id,
                        record.endpoint,
                        params_json,
                        record.transfer_enabled,
                        record.transfer_protocol,
                        record.send_bar_enabled,
                        definition_json,
                        record.created_at,
                        record.updated_at,
                    ],
                )
                .map_err(|error| write_error(path, "cannot create template", error))?;
            let saved = load_template(transaction, path, &record.id)?;
            let sequence = bump_sequence(transaction, path)?;
            let change = empty_change(sequence, "template_created");
            Ok(LibraryCommit {
                value: saved,
                change,
            })
        })
    }

    /// 删除模板。存在时删除并推进序列（`kind = "template_deleted"`、`value = Some(id)`）；不存在时
    /// 为空操作（`value = None`、序列不变）。[`LibraryChange`] 不含模板列表，其列表字段为空，调用方
    /// 依据 `value` 或 [`list_templates`](Self::list_templates) 刷新模板列表。
    pub fn delete_template(
        &self,
        id: &str,
    ) -> Result<LibraryCommit<Option<String>>, SessionLibraryError> {
        self.write(|transaction, path| {
            let existing: Option<String> = transaction
                .query_row("SELECT id FROM templates WHERE id = ?1", [id], |row| {
                    row.get(0)
                })
                .optional()
                .map_err(|error| datastore_error(path, "cannot read template", error))?;
            let Some(existing) = existing else {
                return Ok(LibraryCommit {
                    value: None,
                    change: noop_change(transaction, path, "template_deleted")?,
                });
            };
            transaction
                .execute("DELETE FROM templates WHERE id = ?1", [existing.as_str()])
                .map_err(|error| write_error(path, "cannot delete template", error))?;
            let sequence = bump_sequence(transaction, path)?;
            let change = empty_change(sequence, "template_deleted");
            Ok(LibraryCommit {
                value: Some(existing),
                change,
            })
        })
    }
}

impl SessionLibrary {
    /// Apply one validated exchange plan in a single `BEGIN IMMEDIATE` transaction.
    ///
    /// All `Replace` targets are validated before the first row is written: the target must exist,
    /// keep the same plugin, and still match BOTH the pinned config revision and the pinned
    /// definition revision from the preview. Replace then writes only portable content (name,
    /// connection config, options and definition); the local folder, favorite flag, tags and
    /// usage history stay untouched. Folders/tags are created only when reachable from a `Create`
    /// session. Any error rolls the whole import back; credentials are never written here and the
    /// returned previous details let the caller retire old references after commit.
    pub fn apply_import(
        &self,
        plan: &ImportApplyPlan,
    ) -> Result<LibraryCommit<ImportApplyOutcome>, SessionLibraryError> {
        let mut skipped: Vec<String> = plan
            .sessions
            .iter()
            .filter(|session| matches!(session.decision, ImportSessionDecision::Skip))
            .map(|session| session.archive_id.clone())
            .collect();
        let has_work = plan
            .sessions
            .iter()
            .any(|session| !matches!(session.decision, ImportSessionDecision::Skip));
        if !has_work {
            let sequence = self.read(read_sequence)?;
            return Ok(LibraryCommit {
                value: ImportApplyOutcome {
                    created: Vec::new(),
                    replaced: Vec::new(),
                    skipped,
                    changed_session_ids: Vec::new(),
                    replaced_details: Vec::new(),
                },
                change: empty_change(sequence, "library_imported"),
            });
        }
        self.write(|transaction, path| {
            let now = now_ms();
            // Pin every replace target's two revisions (and plugin) before any folder, tag or
            // session row is written. The map keeps the exact pre-replace detail/definition used
            // by the update step below; duplicate targets are rejected instead of applying twice.
            let mut replace_targets: HashMap<String, (SessionDetail, Value)> = HashMap::new();
            for spec in &plan.sessions {
                let ImportSessionDecision::Replace {
                    target_id,
                    expected_revision,
                    expected_definition_revision,
                } = &spec.decision
                else {
                    continue;
                };
                if replace_targets.contains_key(target_id) {
                    return Err(SessionLibraryError::Invalid {
                        detail: format!(
                            "import plan replaces session {target_id} more than once"
                        ),
                    });
                }
                let previous = load_detail(transaction, path, target_id)?;
                if previous.summary.revision != *expected_revision {
                    return Err(SessionLibraryError::Conflict {
                        detail: format!(
                            "session {target_id} config revision conflict: expected {expected_revision}, actual {}",
                            previous.summary.revision
                        ),
                        expected: Some(*expected_revision),
                        actual: Some(previous.summary.revision),
                    });
                }
                if previous.summary.definition_revision != *expected_definition_revision {
                    return Err(SessionLibraryError::Conflict {
                        detail: format!(
                            "session {target_id} definition revision conflict: expected {expected_definition_revision}, actual {}",
                            previous.summary.definition_revision
                        ),
                        expected: Some(*expected_definition_revision),
                        actual: Some(previous.summary.definition_revision),
                    });
                }
                let plugin_id = validate_required_text(&spec.plugin_id, "pluginId")?;
                if previous.summary.plugin_id != plugin_id {
                    return Err(SessionLibraryError::Invalid {
                        detail: format!(
                            "import replace cannot change plugin of session {target_id}: local '{}' vs archive '{plugin_id}'",
                            previous.summary.plugin_id
                        ),
                    });
                }
                let definition = load_definition(transaction, path, target_id)?.definition;
                replace_targets.insert(target_id.clone(), (previous, definition));
            }
            let mut local_folders = load_folders(transaction, path)?;
            let mut folder_map: HashMap<String, String> = HashMap::new();
            let mut upserted_folders: Vec<Folder> = Vec::new();
            for spec in &plan.folders {
                if spec.archive_id.trim().is_empty() {
                    return Err(SessionLibraryError::Invalid {
                        detail: "import folder has an empty archive id".to_string(),
                    });
                }
                if let Some(existing) = local_folders
                    .iter()
                    .find(|folder| folder.id == spec.archive_id)
                {
                    folder_map.insert(spec.archive_id.clone(), existing.id.clone());
                    continue;
                }
                let parent_local = match spec.parent_archive_id.as_deref() {
                    Some(parent) => Some(folder_map.get(parent).cloned().ok_or_else(|| {
                        SessionLibraryError::Invalid {
                            detail: format!(
                                "import folder {} references parent {parent} before it was mapped",
                                spec.archive_id
                            ),
                        }
                    })?),
                    None => None,
                };
                let name = validate_name(&spec.name, "folder name")?;
                let key = name_key(&name);
                if let Some(existing) = local_folders.iter().find(|folder| {
                    folder.parent_id == parent_local && name_key(&folder.name) == key
                }) {
                    folder_map.insert(spec.archive_id.clone(), existing.id.clone());
                    continue;
                }
                let folder = Folder {
                    id: Uuid::new_v4().to_string(),
                    name,
                    parent_id: parent_local,
                    created_at: now,
                    updated_at: now,
                };
                transaction
                    .execute(
                        "INSERT INTO folders (id, name, name_key, parent_id, created_at, updated_at) \
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![
                            folder.id,
                            folder.name,
                            key,
                            folder.parent_id,
                            folder.created_at,
                            folder.updated_at
                        ],
                    )
                    .map_err(|error| write_error(path, "cannot create import folder", error))?;
                folder_map.insert(spec.archive_id.clone(), folder.id.clone());
                local_folders.push(folder.clone());
                upserted_folders.push(folder);
            }

            let mut local_tags = load_tags(transaction, path)?;
            let mut tag_map: HashMap<String, String> = HashMap::new();
            let mut upserted_tags: Vec<Tag> = Vec::new();
            for spec in &plan.tags {
                if spec.archive_id.trim().is_empty() {
                    return Err(SessionLibraryError::Invalid {
                        detail: "import tag has an empty archive id".to_string(),
                    });
                }
                if let Some(existing) = local_tags.iter().find(|tag| tag.id == spec.archive_id) {
                    tag_map.insert(spec.archive_id.clone(), existing.id.clone());
                    continue;
                }
                let name = validate_name(&spec.name, "tag name")?;
                let key = name_key(&name);
                if let Some(existing) = local_tags
                    .iter()
                    .find(|tag| name_key(&tag.name) == key)
                {
                    tag_map.insert(spec.archive_id.clone(), existing.id.clone());
                    continue;
                }
                let tag = Tag {
                    id: Uuid::new_v4().to_string(),
                    name,
                    created_at: now,
                };
                transaction
                    .execute(
                        "INSERT INTO tags (id, name, name_key, created_at) VALUES (?1, ?2, ?3, ?4)",
                        params![tag.id, tag.name, key, tag.created_at],
                    )
                    .map_err(|error| write_error(path, "cannot create import tag", error))?;
                tag_map.insert(spec.archive_id.clone(), tag.id.clone());
                local_tags.push(tag.clone());
                upserted_tags.push(tag);
            }

            let mut created: Vec<String> = Vec::new();
            let mut replaced: Vec<String> = Vec::new();
            let mut replaced_details: Vec<SessionDetail> = Vec::new();
            let mut upserted_sessions: Vec<SessionSummary> = Vec::new();
            skipped.clear();

            for spec in &plan.sessions {
                match &spec.decision {
                    ImportSessionDecision::Skip => skipped.push(spec.archive_id.clone()),
                    ImportSessionDecision::Create => {
                        let folder_id = match spec.folder_archive_id.as_deref() {
                            Some(archive_id) => Some(
                                folder_map
                                    .get(archive_id)
                                    .cloned()
                                    .ok_or_else(|| SessionLibraryError::Invalid {
                                        detail: format!(
                                            "import session {} references unplanned folder {archive_id}",
                                            spec.archive_id
                                        ),
                                    })?,
                            ),
                            None => None,
                        };
                        let mut tag_names: Vec<String> = Vec::new();
                        for archive_id in &spec.tag_archive_ids {
                            let local_id = tag_map.get(archive_id).ok_or_else(|| {
                                SessionLibraryError::Invalid {
                                    detail: format!(
                                        "import session {} references unplanned tag {archive_id}",
                                        spec.archive_id
                                    ),
                                }
                            })?;
                            let name = local_tags
                                .iter()
                                .find(|tag| &tag.id == local_id)
                                .map(|tag| tag.name.clone())
                                .ok_or_else(|| SessionLibraryError::Invalid {
                                    detail: format!("import tag mapping {local_id} disappeared"),
                                })?;
                            if !tag_names.contains(&name) {
                                tag_names.push(name);
                            }
                        }
                        let input = SessionInput {
                            name: spec.name.clone(),
                            plugin_id: spec.plugin_id.clone(),
                            endpoint: spec.endpoint.clone(),
                            params: spec.params.clone(),
                            options: SessionOptions {
                                transfer_enabled: spec.transfer_enabled,
                                transfer_protocol: spec.transfer_protocol.clone(),
                                send_bar_enabled: spec.send_bar_enabled,
                                favorite: spec.favorite,
                                folder_id,
                                tag_names,
                                definition: Some(spec.definition.clone()),
                            },
                        };
                        let commit = create_session_in_tx(
                            transaction,
                            path,
                            SavedSessionId::new_random(),
                            input,
                            false,
                        )?;
                        created.push(commit.value.summary.id.as_str().to_string());
                        upserted_sessions.push(commit.value.summary);
                    }
                    ImportSessionDecision::Replace {
                        target_id,
                        expected_revision: _,
                        expected_definition_revision: _,
                    } => {
                        let (previous, current_definition) = replace_targets.remove(target_id).ok_or_else(
                            || SessionLibraryError::Invalid {
                                detail: format!(
                                    "import replace target {target_id} was not validated"
                                ),
                            },
                        )?;
                        let name = validate_name(&spec.name, "name")?;
                        let plugin_id = validate_required_text(&spec.plugin_id, "pluginId")?;
                        let endpoint = validate_required_text(&spec.endpoint, "endpoint")?;
                        let params = validate_params(spec.params.clone())?;
                        let transfer_protocol =
                            normalize_optional_text(spec.transfer_protocol.clone());
                        let digest = target_digest(&plugin_id, &endpoint);
                        let next_definition_revision = if current_definition == spec.definition {
                            previous.summary.definition_revision
                        } else {
                            previous.summary.definition_revision + 1
                        };
                        let next_revision = previous.summary.revision + 1;
                        let params_json = to_json_text(&params, "params")?;
                        let definition_json = to_json_text(&spec.definition, "definition")?;
                        transaction
                            .execute(
                                "UPDATE sessions SET name = ?2, plugin_id = ?3, endpoint = ?4, \
                                 params_json = ?5, transfer_enabled = ?6, transfer_protocol = ?7, \
                                 send_bar_enabled = ?8, updated_at = ?9, revision = ?10, \
                                 definition_revision = ?11, definition_json = ?12, \
                                 target_digest = ?13 WHERE id = ?1",
                                params![
                                    target_id,
                                    name,
                                    plugin_id,
                                    endpoint,
                                    params_json,
                                    spec.transfer_enabled,
                                    transfer_protocol,
                                    spec.send_bar_enabled,
                                    now,
                                    next_revision,
                                    next_definition_revision,
                                    definition_json,
                                    digest,
                                ],
                            )
                            .map_err(|error| {
                                write_error(path, "cannot replace session during import", error)
                            })?;
                        let detail = load_detail(transaction, path, target_id.as_str())?;
                        replaced.push(target_id.clone());
                        upserted_sessions.push(detail.summary);
                        replaced_details.push(previous);
                    }
                }
            }

            let sequence = bump_sequence(transaction, path)?;
            let mut changed_session_ids = created.clone();
            changed_session_ids.extend(replaced.iter().cloned());
            let mut change = empty_change(sequence, "library_imported");
            change.upserted_sessions = upserted_sessions;
            change.upserted_folders = upserted_folders;
            change.upserted_tags = upserted_tags;
            Ok(LibraryCommit {
                value: ImportApplyOutcome {
                    created,
                    replaced,
                    skipped,
                    changed_session_ids,
                    replaced_details,
                },
                change,
            })
        })
    }
}

impl SessionLibrary {
    /// Create a consistent SQLite backup under `<library dir>/backups/` and return its path.
    ///
    /// Used before explicit reset (and available to migration code). The backup is produced by
    /// `VACUUM INTO` from the live connection, so a WAL database is copied as one consistent
    /// snapshot. Credentials are never part of the database and therefore never included.
    pub fn create_backup(&self, label: &str) -> Result<PathBuf, SessionLibraryError> {
        self.with_connection(|open| {
            let db_path = open.db_path.clone();
            let parent = db_path
                .parent()
                .filter(|path| !path.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."));
            let backup_dir = parent.join("backups");
            std::fs::create_dir_all(&backup_dir).map_err(|error| {
                io_unavailable(
                    &backup_dir,
                    "cannot create session library backup directory",
                    error,
                )
            })?;
            let safe_label: String = label
                .chars()
                .filter(|character| character.is_ascii_alphanumeric() || *character == '-')
                .collect();
            let backup_path = backup_dir.join(format!(
                "sessions-{}-{}.sqlite3",
                if safe_label.is_empty() {
                    "backup"
                } else {
                    &safe_label
                },
                Uuid::new_v4().simple()
            ));
            let backup_text = backup_path.to_string_lossy().into_owned();
            if let Err(error) = open
                .connection
                .execute("VACUUM INTO ?1", params![backup_text])
            {
                let _ = std::fs::remove_file(&backup_path);
                return Err(datastore_error(
                    &db_path,
                    "cannot back up session library",
                    error,
                ));
            }
            Ok(backup_path)
        })
    }

    /// User-confirmed reset: back up the complete current database first, then atomically remove
    /// all library rows (sessions, folders, tags, templates and associations). The global commit
    /// sequence keeps increasing so a late stale snapshot/delta can never override the empty
    /// state; the removed details let the application retire credentials afterwards.
    pub fn reset_library(&self) -> Result<LibraryCommit<LibraryResetOutcome>, SessionLibraryError> {
        self.with_connection(|open| {
            let db_path = open.db_path.clone();
            let backup_path = {
                let parent = db_path
                    .parent()
                    .filter(|path| !path.as_os_str().is_empty())
                    .unwrap_or_else(|| Path::new("."));
                let backup_dir = parent.join("backups");
                std::fs::create_dir_all(&backup_dir).map_err(|error| {
                    io_unavailable(
                        &backup_dir,
                        "cannot create session library backup directory",
                        error,
                    )
                })?;
                let backup_path = backup_dir.join(format!(
                    "sessions-before-reset-{}.sqlite3",
                    Uuid::new_v4().simple()
                ));
                if let Err(error) = open.connection.execute(
                    "VACUUM INTO ?1",
                    params![backup_path.to_string_lossy().to_string()],
                ) {
                    let _ = std::fs::remove_file(&backup_path);
                    return Err(datastore_error(
                        &db_path,
                        "cannot back up session library before reset",
                        error,
                    ));
                }
                backup_path
            };

            let transaction = open
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|error| {
                    datastore_error(
                        &db_path,
                        "cannot start session library reset transaction",
                        error,
                    )
                })?;
            let session_ids: Vec<String> = {
                let mut statement = transaction
                    .prepare("SELECT id FROM sessions ORDER BY created_at, id")
                    .map_err(|error| {
                        datastore_error(&db_path, "cannot list sessions for reset", error)
                    })?;
                let rows = statement
                    .query_map([], |row| row.get::<_, String>(0))
                    .map_err(|error| {
                        datastore_error(&db_path, "cannot list sessions for reset", error)
                    })?;
                let mut ids = Vec::new();
                for row in rows {
                    ids.push(row.map_err(|error| {
                        datastore_error(&db_path, "cannot read session id for reset", error)
                    })?);
                }
                ids
            };
            let mut removed_sessions = Vec::with_capacity(session_ids.len());
            for id in &session_ids {
                removed_sessions.push(load_detail(&transaction, &db_path, id)?);
            }
            let removed_folder_ids: Vec<String> = load_folders(&transaction, &db_path)?
                .into_iter()
                .map(|folder| folder.id)
                .collect();
            let removed_tag_ids: Vec<String> = load_tags(&transaction, &db_path)?
                .into_iter()
                .map(|tag| tag.id)
                .collect();
            let removed_template_ids: Vec<String> = {
                let mut statement = transaction
                    .prepare("SELECT id FROM templates ORDER BY created_at, id")
                    .map_err(|error| {
                        datastore_error(&db_path, "cannot list templates for reset", error)
                    })?;
                let rows = statement
                    .query_map([], |row| row.get::<_, String>(0))
                    .map_err(|error| {
                        datastore_error(&db_path, "cannot list templates for reset", error)
                    })?;
                let mut ids = Vec::new();
                for row in rows {
                    ids.push(row.map_err(|error| {
                        datastore_error(&db_path, "cannot read template id for reset", error)
                    })?);
                }
                ids
            };
            for statement in [
                "DELETE FROM session_tags",
                "DELETE FROM sessions",
                "DELETE FROM templates",
                "DELETE FROM tags",
            ] {
                transaction.execute(statement, []).map_err(|error| {
                    write_error(&db_path, "cannot clear session library for reset", error)
                })?;
            }
            // Folders reference their parents with ON DELETE RESTRICT. A single unordered
            // DELETE can visit a parent before its child and fail with a foreign-key error, so
            // remove leaf folders level by level and only then remove the remaining roots.
            loop {
                let deleted = transaction
                    .execute(
                        "DELETE FROM folders \
                         WHERE parent_id IS NOT NULL \
                           AND NOT EXISTS (SELECT 1 FROM folders child WHERE child.parent_id = folders.id)",
                        [],
                    )
                    .map_err(|error| {
                        write_error(&db_path, "cannot clear session library folders for reset", error)
                    })?;
                if deleted == 0 {
                    break;
                }
            }
            transaction
                .execute("DELETE FROM folders", [])
                .map_err(|error| {
                    write_error(&db_path, "cannot clear session library for reset", error)
                })?;
            let sequence = bump_sequence(&transaction, &db_path)?;
            transaction.commit().map_err(|error| {
                datastore_error(&db_path, "cannot commit session library reset", error)
            })?;
            let mut change = empty_change(sequence, "library_reset");
            change.removed_session_ids = session_ids;
            change.removed_folder_ids = removed_folder_ids.clone();
            change.removed_tag_ids = removed_tag_ids.clone();
            Ok(LibraryCommit {
                value: LibraryResetOutcome {
                    backup_path,
                    removed_sessions,
                    removed_folder_ids,
                    removed_tag_ids,
                    removed_template_ids,
                },
                change,
            })
        })
    }
}

#[cfg(debug_assertions)]
impl SessionLibrary {
    /// Deterministic 10,000-asset dataset used only by the real-WebView benchmark harness.
    /// Requires an empty library and commits all rows in one transaction. Never compiled into
    /// release builds.
    pub fn seed_e2e_benchmark_library(
        &self,
        count: usize,
    ) -> Result<LibraryCommit<usize>, SessionLibraryError> {
        if !(1..=20_000).contains(&count) {
            return Err(SessionLibraryError::Invalid {
                detail: "e2e seed count must be between 1 and 20000".to_string(),
            });
        }
        self.write(|transaction, path| {
            let existing: u64 = transaction
                .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
                .map_err(|error| datastore_error(path, "cannot count sessions for e2e seed", error))?;
            if existing == count as u64 && existing > 0 {
                let sequence = read_sequence(transaction, path)?;
                return Ok(LibraryCommit {
                    value: count,
                    change: empty_change(sequence, "session_updated"),
                });
            }
            if existing != 0 {
                return Err(SessionLibraryError::Conflict {
                    expected: Some(0),
                    actual: Some(existing),
                    detail: "e2e benchmark seed requires an empty Session Library".to_string(),
                });
            }
            let now = now_ms();
            for folder in 0..100usize {
                let id = format!("e2e-folder-{folder:03}");
                let name = format!("Benchmark Group {folder:03}");
                let parent = if folder < 10 {
                    None
                } else {
                    Some(format!("e2e-folder-{:03}", folder % 10))
                };
                transaction
                    .execute(
                        "INSERT INTO folders (id, name, name_key, parent_id, created_at, updated_at) \
                         VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
                        params![id, name, name_key(&name), parent, now],
                    )
                    .map_err(|error| write_error(path, "cannot seed benchmark folder", error))?;
            }
            for tag in 0..50usize {
                let name = format!("Bench Tag {tag:02}");
                transaction
                    .execute(
                        "INSERT INTO tags (id, name, name_key, created_at) VALUES (?1, ?2, ?3, ?4)",
                        params![format!("e2e-tag-{tag:02}"), name, name_key(&name), now],
                    )
                    .map_err(|error| write_error(path, "cannot seed benchmark tag", error))?;
            }
            let params_value = serde_json::json!({
                "baud": 115200,
                "data_bits": 8,
                "stop_bits": 1,
                "parity": "none"
            });
            let digest = target_digest("serial", "COM3");
            for index in 0..count {
                let id = SavedSessionId(format!(
                    "e2e00000-0000-4000-8000-{index:012x}"
                ));
                let folder = format!("e2e-folder-{:03}", index % 100);
                let tag_ids = vec![
                    format!("e2e-tag-{:02}", index % 50),
                    format!("e2e-tag-{:02}", (index * 7 + 3) % 50),
                ];
                let summary = SessionSummary {
                    id: id.clone(),
                    name: format!("Bench Asset {index:05}"),
                    plugin_id: "serial".to_string(),
                    endpoint: "COM3".to_string(),
                    folder_id: Some(folder),
                    favorite: index % 10 == 0,
                    tag_ids: tag_ids.clone(),
                    transfer_enabled: false,
                    transfer_protocol: None,
                    send_bar_enabled: false,
                    created_at: now.saturating_add(index as u64),
                    updated_at: now.saturating_add(index as u64),
                    last_used_at: None,
                    use_count: 0,
                    revision: 1,
                    definition_revision: 1,
                    target_digest: digest.clone(),
                };
                insert_session(
                    transaction,
                    path,
                    &summary,
                    &params_value,
                    &Value::Null,
                    &tag_ids,
                )?;
            }
            let sequence = bump_sequence(transaction, path)?;
            Ok(LibraryCommit {
                value: count,
                change: empty_change(sequence, "session_created"),
            })
        })
    }
}

#[cfg(test)]
mod tests;
