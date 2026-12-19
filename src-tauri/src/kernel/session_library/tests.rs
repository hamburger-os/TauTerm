//! SessionLibrary 单元测试。
//!
//! 全部使用隔离的 `tempfile::tempdir()`；不读取或写入任何真实用户数据。

use super::*;
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tempfile::TempDir;

// ---------------------------------------------------------------------------
// 测试辅助
// ---------------------------------------------------------------------------

fn db_file(dir: &Path) -> PathBuf {
    dir.join(SESSION_LIBRARY_DB_FILE_NAME)
}

fn legacy_file(dir: &Path) -> PathBuf {
    dir.join(LEGACY_SESSION_LIBRARY_FILE_NAME)
}

fn new_library() -> (TempDir, PathBuf, PathBuf, SessionLibrary) {
    let dir = tempfile::tempdir().unwrap();
    let db = db_file(dir.path());
    let legacy = legacy_file(dir.path());
    let (library, init) = SessionLibrary::open(&db, &legacy).unwrap();
    assert_eq!(init.status, LibraryInitStatus::FirstRun);
    assert!(!init.legacy_present);
    (dir, db, legacy, library)
}

fn base_input(name: &str) -> SessionInput {
    SessionInput {
        name: name.to_string(),
        plugin_id: "serial".to_string(),
        endpoint: "COM3".to_string(),
        params: json!({"baud": 115200, "data_bits": 8}),
        options: SessionOptions::default(),
    }
}

fn create_named(library: &SessionLibrary, name: &str) -> SessionDetail {
    library.create_session(base_input(name)).unwrap().value
}

fn create_in_folder(
    library: &SessionLibrary,
    name: &str,
    folder_id: Option<&str>,
) -> SessionDetail {
    let mut input = base_input(name);
    input.options.folder_id = folder_id.map(str::to_string);
    library.create_session(input).unwrap().value
}

fn assert_code(error: &SessionLibraryError, code: &str) {
    assert_eq!(error.code(), code, "unexpected error: {error}");
}

fn legacy_v2_bytes() -> Vec<u8> {
    serde_json::to_vec(&json!({
        "version": 2,
        "sessions": [
            {
                "id": "legacy-session-1",
                "name": "Legacy serial",
                "plugin_id": "serial",
                "endpoint": "COM1",
                "params": {"baud": 9600},
                "timestamp": 1_700_000_000_000u64,
                "transfer_enabled": false,
                "transfer_protocol": null,
                "send_bar_enabled": false
            },
            {
                "id": "legacy-session-2",
                "name": "Legacy ssh",
                "plugin_id": "ssh",
                "endpoint": "user@example:22",
                "params": {},
                "timestamp": 1_700_000_000_001u64
            }
        ]
    }))
    .unwrap()
}

/// 用原生 rusqlite 构造一个测试用数据库文件，再关闭连接让字节落盘。
fn write_raw_database(path: &Path, setup: impl FnOnce(&Connection)) {
    let conn = Connection::open(path).unwrap();
    conn.execute_batch("PRAGMA journal_mode = DELETE;").unwrap();
    setup(&conn);
    drop(conn);
}

fn stamp_library_identity(conn: &Connection) {
    conn.execute_batch(&format!(
        "PRAGMA application_id = {LIBRARY_APPLICATION_ID}; PRAGMA user_version = {LIBRARY_SCHEMA_VERSION};"
    ))
    .unwrap();
}

fn config_update(id: &str, expected_revision: u64, name: &str) -> SessionConfigUpdate {
    SessionConfigUpdate {
        id: id.to_string(),
        expected_revision,
        name: name.to_string(),
        plugin_id: "serial".to_string(),
        endpoint: "COM3".to_string(),
        params: json!({"baud": 115200}),
        transfer_enabled: false,
        transfer_protocol: None,
        send_bar_enabled: false,
    }
}

fn sorted_names(tags: &[Tag]) -> Vec<String> {
    let mut names: Vec<String> = tags.iter().map(|tag| tag.name.clone()).collect();
    names.sort();
    names
}

fn import_spec(
    archive_id: &str,
    decision: ImportSessionDecision,
    name: &str,
    plugin_id: &str,
    endpoint: &str,
    params: Value,
    definition: Value,
) -> ImportSessionSpec {
    ImportSessionSpec {
        archive_id: archive_id.to_string(),
        decision,
        name: name.to_string(),
        plugin_id: plugin_id.to_string(),
        endpoint: endpoint.to_string(),
        params,
        transfer_enabled: false,
        transfer_protocol: None,
        send_bar_enabled: false,
        favorite: false,
        definition,
        folder_archive_id: None,
        tag_archive_ids: Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// 初始化、PRAGMA 与 D14
// ---------------------------------------------------------------------------

#[test]
fn first_run_initializes_empty_library_and_reopens_as_opened() {
    let dir = tempfile::tempdir().unwrap();
    let db = db_file(dir.path());
    let legacy = legacy_file(dir.path());
    let (library, init) = SessionLibrary::open(&db, &legacy).unwrap();
    assert_eq!(init.status, LibraryInitStatus::FirstRun);
    assert!(!init.legacy_present);
    assert_eq!(init.db_path, db);
    assert!(db.is_file());
    assert_eq!(library.db_path().as_deref(), Some(db.as_path()));
    assert!(library.is_configured());

    let snapshot = library.snapshot().unwrap();
    assert_eq!(snapshot.sequence, 0);
    assert!(snapshot.folders.is_empty());
    assert!(snapshot.tags.is_empty());
    assert!(snapshot.sessions.is_empty());

    // 检查活动连接上的 PRAGMA 契约。
    {
        let guard = library.lock_inner().unwrap();
        let open = guard.as_ref().unwrap();
        let conn = &open.connection;
        let application_id: u32 = conn
            .query_row("PRAGMA application_id", [], |row| row.get(0))
            .unwrap();
        assert_eq!(application_id, LIBRARY_APPLICATION_ID);
        let user_version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(user_version, LIBRARY_SCHEMA_VERSION);
        let journal_mode: String = conn
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
        let foreign_keys: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .unwrap();
        assert_eq!(foreign_keys, 1);
        let busy_timeout: i64 = conn
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
            .unwrap();
        assert_eq!(busy_timeout as u64, SESSION_LIBRARY_BUSY_TIMEOUT_MS);
    }

    drop(library);

    // 落盘文件中存在完整 schema。
    let raw = Connection::open(&db).unwrap();
    let mut statement = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .unwrap();
    let tables: HashSet<String> = statement
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(|row| row.unwrap())
        .collect();
    for expected in [
        "meta",
        "folders",
        "sessions",
        "tags",
        "session_tags",
        "templates",
    ] {
        assert!(tables.contains(expected), "missing table {expected}");
    }
    drop(statement);
    drop(raw);

    // 重开为 Opened；同路径重复 configure 幂等；其它路径冲突。
    let (library, init) = SessionLibrary::open(&db, &legacy).unwrap();
    assert_eq!(init.status, LibraryInitStatus::Opened);
    assert!(!init.legacy_present);
    assert_eq!(library.snapshot().unwrap().sequence, 0);
    let again = library.configure(&db, &legacy).unwrap();
    assert_eq!(again.status, LibraryInitStatus::Opened);
    assert!(!again.legacy_present);
    let other = dir.path().join("other.sqlite3");
    let err = library.configure(&other, &legacy).unwrap_err();
    assert_code(&err, "session_library_conflict");
    assert!(!other.exists());
    assert_eq!(library.snapshot().unwrap().sequence, 0);

    // 未配置句柄的读写报 unavailable，构造后不落盘任何东西。
    let unconfigured = SessionLibrary::new();
    assert!(!unconfigured.is_configured());
    assert_eq!(unconfigured.db_path(), None);
    let err = unconfigured.snapshot().unwrap_err();
    assert_code(&err, "session_library_unavailable");
    assert!(err.path().is_none());
    assert_eq!(
        SessionLibrary::default().snapshot().unwrap_err().code(),
        "session_library_unavailable"
    );
}

#[test]
fn recognized_v2_legacy_library_is_preserved_without_backup_or_migration() {
    let dir = tempfile::tempdir().unwrap();
    let db = db_file(dir.path());
    let legacy = legacy_file(dir.path());
    let legacy_bytes = legacy_v2_bytes();
    fs::write(&legacy, &legacy_bytes).unwrap();
    fs::write(dir.path().join("credentials.json"), b"{\"keep\":true}").unwrap();
    fs::write(dir.path().join("known_hosts"), b"host key keep").unwrap();
    let unrelated_before = fs::read(dir.path().join("credentials.json")).unwrap();

    let (library, init) = SessionLibrary::open(&db, &legacy).unwrap();
    assert_eq!(init.status, LibraryInitStatus::InitializedFromLegacy);
    assert!(init.legacy_present);
    assert_eq!(
        fs::read(&legacy).unwrap(),
        legacy_bytes,
        "recognized legacy file must be preserved byte for byte"
    );
    assert!(db.is_file());

    // D14: 不迁移旧数据；只建立空库，旧库原样留住。
    let snapshot = library.snapshot().unwrap();
    assert_eq!(snapshot.sequence, 0);
    assert!(snapshot.sessions.is_empty());
    assert!(snapshot.folders.is_empty());
    assert!(snapshot.tags.is_empty());

    // 新库正常可用，不因旧库存在而阻塞写入。
    create_named(&library, "New library asset");
    assert_eq!(library.snapshot().unwrap().sessions.len(), 1);

    // 不生成旧库备份、不碰无关文件。
    let names: Vec<String> = fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    assert!(
        !names
            .iter()
            .any(|name| name.contains("bak") || name.contains("backup")),
        "D14 requires no backup; directory: {names:?}"
    );
    assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes);
    assert_eq!(
        fs::read(dir.path().join("credentials.json")).unwrap(),
        unrelated_before
    );
    assert_eq!(
        fs::read(dir.path().join("known_hosts")).unwrap(),
        b"host key keep"
    );

    drop(library);
    let (_, init) = SessionLibrary::open(&db, &legacy).unwrap();
    assert_eq!(init.status, LibraryInitStatus::Opened);
    assert!(init.legacy_present);
    assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes);
}

#[test]
fn recognized_v1_object_and_bare_array_legacy_libraries_are_preserved() {
    let payloads = [
        (
            "v1 object",
            json!({
                "version": 1,
                "sessions": [{"id": "a", "name": "A", "plugin_id": "serial"}]
            }),
        ),
        (
            "bare array",
            json!([
                {"id": "b", "name": "B", "plugin_id": "tcp", "endpoint": "127.0.0.1:1"},
                {"id": "c", "name": "C", "plugin_id": "serial", "params": {"baud": 9600}}
            ]),
        ),
    ];
    for (label, payload) in payloads {
        let dir = tempfile::tempdir().unwrap();
        let db = db_file(dir.path());
        let legacy = legacy_file(dir.path());
        let legacy_bytes = serde_json::to_vec(&payload).unwrap();
        fs::write(&legacy, &legacy_bytes).unwrap();
        let (library, init) =
            SessionLibrary::open(&db, &legacy).unwrap_or_else(|error| panic!("{label}: {error}"));
        assert_eq!(
            init.status,
            LibraryInitStatus::InitializedFromLegacy,
            "{label}"
        );
        assert!(init.legacy_present, "{label}");
        assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes, "{label}");
        assert!(db.is_file(), "{label}");
        assert_eq!(library.snapshot().unwrap().sessions.len(), 0, "{label}");
    }
}

#[test]
fn unrecognized_or_broken_legacy_files_block_initialization_and_are_preserved() {
    let invalid_json = b"{ this is not json".to_vec();
    let empty_file = Vec::new();
    let payloads: Vec<(&str, Vec<u8>)> = vec![
        ("invalid json", invalid_json),
        ("empty file", empty_file),
        (
            "unknown version",
            br#"{"version":3,"sessions":[]}"#.to_vec(),
        ),
        (
            "string version",
            br#"{"version":"2","sessions":[]}"#.to_vec(),
        ),
        ("missing sessions", br#"{"version":2}"#.to_vec()),
        (
            "sessions not array",
            br#"{"version":2,"sessions":{}}"#.to_vec(),
        ),
        (
            "entry not object",
            br#"{"version":2,"sessions":[42]}"#.to_vec(),
        ),
        (
            "entry missing plugin_id",
            br#"[{"id":"a","name":"A"}]"#.to_vec(),
        ),
        (
            "entry with empty name",
            br#"[{"id":"a","name":" ","plugin_id":"serial"}]"#.to_vec(),
        ),
        ("empty bare array", b"[]".to_vec()),
        ("unrelated object", br#"{"hello":"world"}"#.to_vec()),
        ("json null", b"null".to_vec()),
        ("json string", br#""sessions""#.to_vec()),
    ];
    for (label, bytes) in payloads {
        let dir = tempfile::tempdir().unwrap();
        let db = db_file(dir.path());
        let legacy = legacy_file(dir.path());
        fs::write(&legacy, &bytes).unwrap();
        fs::write(dir.path().join("unrelated.txt"), b"leave me alone").unwrap();

        let err = SessionLibrary::open(&db, &legacy)
            .err()
            .unwrap_or_else(|| panic!("{label}: unexpectedly accepted legacy file"));
        assert_eq!(
            err.code(),
            "session_library_legacy_unrecognized",
            "{label}: {err}"
        );
        assert_eq!(err.path(), Some(legacy.as_path()), "{label}");
        assert_eq!(
            fs::read(&legacy).unwrap(),
            bytes,
            "{label}: legacy bytes changed"
        );
        assert!(!db.exists(), "{label}: DB must not be created");
        assert_eq!(
            fs::read(dir.path().join("unrelated.txt")).unwrap(),
            b"leave me alone",
            "{label}"
        );
        // 失败后不残留半配置状态：同一实例仍可重试。
        let library = SessionLibrary::new();
        assert_code(
            &library.configure(&db, &legacy).unwrap_err(),
            "session_library_legacy_unrecognized",
        );
        assert!(!library.is_configured());
        assert!(!db.exists());
    }
}

#[test]
fn non_regular_legacy_path_is_not_removed() {
    let dir = tempfile::tempdir().unwrap();
    let db = db_file(dir.path());
    let legacy = legacy_file(dir.path());
    fs::create_dir(&legacy).unwrap();
    fs::write(legacy.join("inside.txt"), b"directory contents").unwrap();

    let err = SessionLibrary::open(&db, &legacy).unwrap_err();
    assert_code(&err, "session_library_legacy_unrecognized");
    assert_eq!(err.path(), Some(legacy.as_path()));
    assert!(legacy.is_dir());
    assert_eq!(
        fs::read(legacy.join("inside.txt")).unwrap(),
        b"directory contents"
    );
    assert!(!db.exists());
}

#[test]
fn corrupt_database_is_reported_and_left_byte_for_byte_intact() {
    let dir = tempfile::tempdir().unwrap();
    let db = db_file(dir.path());
    let legacy = legacy_file(dir.path());
    {
        let (library, _) = SessionLibrary::open(&db, &legacy).unwrap();
        create_named(&library, "Survivor");
    }

    // 非 SQLite 内容。
    let garbage = b"this is definitely not a SQLite database \x00\x01\x02".to_vec();
    fs::write(&db, &garbage).unwrap();
    let recognized_legacy = legacy_v2_bytes();
    fs::write(&legacy, &recognized_legacy).unwrap();
    let err = SessionLibrary::open(&db, &legacy).unwrap_err();
    assert_code(&err, "session_library_corrupt");
    assert_eq!(err.path(), Some(db.as_path()));
    assert_eq!(
        fs::read(&db).unwrap(),
        garbage,
        "corrupt DB bytes must be preserved"
    );
    assert_eq!(
        fs::read(&legacy).unwrap(),
        recognized_legacy,
        "legacy file must not be touched when the current database fails validation"
    );

    // 零字节文件：视为损坏，绝不当成新库覆盖。
    fs::write(&db, b"").unwrap();
    let err = SessionLibrary::open(&db, &legacy).unwrap_err();
    assert_code(&err, "session_library_corrupt");
    assert_eq!(fs::metadata(&db).unwrap().len(), 0);
    assert_eq!(fs::read(&legacy).unwrap(), recognized_legacy);
}

#[test]
fn truncated_database_is_corrupt_and_preserved() {
    let (_dir, db, legacy, library) = new_library();
    create_named(&library, "Survivor");
    drop(library);
    let bytes = fs::read(&db).unwrap();
    assert!(bytes.len() > 512, "expected a multi-page SQLite file");
    let truncated = bytes[..bytes.len() / 2].to_vec();
    fs::write(&db, &truncated).unwrap();

    let err = SessionLibrary::open(&db, &legacy).unwrap_err();
    assert_code(&err, "session_library_corrupt");
    assert_eq!(
        fs::read(&db).unwrap(),
        truncated,
        "a failed open must not rewrite a truncated database"
    );
}

#[test]
fn foreign_or_future_sqlite_databases_are_unsupported_and_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let legacy = legacy_file(dir.path());

    // 其它应用的 SQLite 文件（application_id 不符）。
    let foreign = dir.path().join("foreign.sqlite3");
    write_raw_database(&foreign, |conn| {
        conn.execute_batch("CREATE TABLE something (id INTEGER); PRAGMA application_id = 42; PRAGMA user_version = 1;")
            .unwrap();
    });
    let before = fs::read(&foreign).unwrap();
    let err = SessionLibrary::open(&foreign, &legacy).unwrap_err();
    assert_code(&err, "session_library_unsupported");
    assert_eq!(err.path(), Some(foreign.as_path()));
    assert_eq!(fs::read(&foreign).unwrap(), before);

    // 本应用的 application_id，但 schema 版本是未来版本。
    let future = dir.path().join("future.sqlite3");
    write_raw_database(&future, |conn| {
        conn.execute_batch(&format!(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER); PRAGMA application_id = {LIBRARY_APPLICATION_ID}; PRAGMA user_version = 2;"
        ))
        .unwrap();
    });
    let before = fs::read(&future).unwrap();
    let err = SessionLibrary::open(&future, &legacy).unwrap_err();
    assert_code(&err, "session_library_unsupported");
    assert_eq!(fs::read(&future).unwrap(), before);

    // 普通空白 SQLite 库（application_id = 0）不被本模块接管。
    let blank = dir.path().join("blank.sqlite3");
    write_raw_database(&blank, |conn| {
        conn.execute_batch("CREATE TABLE t (x TEXT);").unwrap();
    });
    let before = fs::read(&blank).unwrap();
    let err = SessionLibrary::open(&blank, &legacy).unwrap_err();
    assert_code(&err, "session_library_unsupported");
    assert_eq!(fs::read(&blank).unwrap(), before);
}

#[test]
fn incomplete_schema_is_corrupt_and_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let legacy = legacy_file(dir.path());

    // 只有 meta 表。
    let missing_tables = dir.path().join("missing-tables.sqlite3");
    write_raw_database(&missing_tables, |conn| {
        conn.execute_batch(&format!(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER); \
             INSERT INTO meta VALUES ('sequence', 0); \
             PRAGMA application_id = {LIBRARY_APPLICATION_ID}; PRAGMA user_version = {LIBRARY_SCHEMA_VERSION};"
        ))
        .unwrap();
    });
    let before = fs::read(&missing_tables).unwrap();
    let err = SessionLibrary::open(&missing_tables, &legacy).unwrap_err();
    assert_code(&err, "session_library_corrupt");
    let detail = err.detail().to_string();
    assert!(detail.contains("schema differs"), "detail: {detail}");
    assert_eq!(fs::read(&missing_tables).unwrap(), before);

    // 表齐全但 tags 缺 name_key 列。
    let missing_column = dir.path().join("missing-column.sqlite3");
    write_raw_database(&missing_column, |conn| {
        conn.execute_batch(SCHEMA_SQL).unwrap();
        stamp_library_identity(conn);
        conn.execute_batch(
            "DROP TABLE tags; CREATE TABLE tags (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);",
        )
        .unwrap();
    });
    let before = fs::read(&missing_column).unwrap();
    let err = SessionLibrary::open(&missing_column, &legacy).unwrap_err();
    assert_code(&err, "session_library_corrupt");
    assert!(
        err.detail().contains("schema differs"),
        "detail: {}",
        err.detail()
    );
    assert_eq!(fs::read(&missing_column).unwrap(), before);

    // 表与列齐全，但 meta 中没有 sequence 行。
    let missing_sequence = dir.path().join("missing-sequence.sqlite3");
    write_raw_database(&missing_sequence, |conn| {
        conn.execute_batch(SCHEMA_SQL).unwrap();
        conn.execute_batch("DELETE FROM meta;").unwrap();
        stamp_library_identity(conn);
    });
    let before = fs::read(&missing_sequence).unwrap();
    let err = SessionLibrary::open(&missing_sequence, &legacy).unwrap_err();
    assert_code(&err, "session_library_corrupt");
    assert_eq!(fs::read(&missing_sequence).unwrap(), before);
}

#[test]
fn valid_library_preserves_recognized_legacy_and_rejects_unknown_legacy() {
    let dir = tempfile::tempdir().unwrap();
    let db = db_file(dir.path());
    let legacy = legacy_file(dir.path());
    let (library, _) = SessionLibrary::open(&db, &legacy).unwrap();
    let mut input = base_input("Keep me");
    input.options.tag_names = vec!["prod".to_string()];
    let created = library.create_session(input).unwrap().value;
    let folder = library.create_folder("Work", None).unwrap().value;
    drop(library);

    // 当前库有效 + 残留已识别旧库 -> 旧库原样保留，当前库照常打开且数据完整。
    let legacy_bytes = legacy_v2_bytes();
    fs::write(&legacy, &legacy_bytes).unwrap();
    let (reopened, init) = SessionLibrary::open(&db, &legacy).unwrap();
    assert_eq!(init.status, LibraryInitStatus::Opened);
    assert!(init.legacy_present);
    assert_eq!(
        fs::read(&legacy).unwrap(),
        legacy_bytes,
        "recognized legacy file must survive opening a valid current library"
    );
    let snapshot = reopened.snapshot().unwrap();
    assert_eq!(snapshot.sessions.len(), 1);
    assert_eq!(snapshot.sessions[0].id, created.summary.id);
    assert_eq!(snapshot.folders.len(), 1);
    assert_eq!(snapshot.folders[0].id, folder.id);
    assert_eq!(snapshot.tags.len(), 1);
    assert_eq!(
        reopened
            .get_session(created.summary.id.as_str())
            .unwrap()
            .params,
        created.params
    );
    assert_eq!(reopened.snapshot().unwrap().sequence, snapshot.sequence);

    // 当前库有效 + 未知旧库 -> 报错、两者保留、数据仍可读。
    let unknown = br#"{"not":"a session library"}"#.to_vec();
    fs::write(&legacy, &unknown).unwrap();
    let err = SessionLibrary::open(&db, &legacy).unwrap_err();
    assert_code(&err, "session_library_legacy_unrecognized");
    assert_eq!(err.path(), Some(legacy.as_path()));
    assert_eq!(fs::read(&legacy).unwrap(), unknown);
    let after = reopened.snapshot().unwrap();
    assert_eq!(after.sequence, snapshot.sequence);
    assert_eq!(after.sessions.len(), 1);
    drop(reopened);

    // 已识别的旧库仍在时重开：继续报告 legacy_present 且当前库数据不变。
    fs::write(&legacy, &legacy_bytes).unwrap();
    let (library, init) = SessionLibrary::open(&db, &legacy).unwrap();
    assert_eq!(init.status, LibraryInitStatus::Opened);
    assert!(init.legacy_present);
    assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes);
    assert_eq!(library.snapshot().unwrap().sessions.len(), 1);
}

#[test]
fn inaccessible_or_occupied_database_fails_closed_without_losing_the_scene() {
    // 无效 parent：父路径是普通文件 -> unavailable；已识别旧库也保持原样。
    let dir = tempfile::tempdir().unwrap();
    let blocker = dir.path().join("blocker");
    fs::write(&blocker, b"not a directory").unwrap();
    let db = blocker.join("nested").join(SESSION_LIBRARY_DB_FILE_NAME);
    let legacy = legacy_file(dir.path());
    fs::write(&legacy, legacy_v2_bytes()).unwrap();
    let err = SessionLibrary::open(&db, &legacy).unwrap_err();
    assert_code(&err, "session_library_unavailable");
    assert!(err.path().is_some());
    assert_eq!(fs::read(&legacy).unwrap(), legacy_v2_bytes());
    assert!(!db.exists());

    // 数据库路径是目录 -> unavailable，旧库不动。
    let dir = tempfile::tempdir().unwrap();
    let db = db_file(dir.path());
    let legacy = legacy_file(dir.path());
    fs::create_dir(&db).unwrap();
    fs::write(&legacy, legacy_v2_bytes()).unwrap();
    let err = SessionLibrary::open(&db, &legacy).unwrap_err();
    assert_code(&err, "session_library_unavailable");
    assert!(db.is_dir());
    assert_eq!(fs::read(&legacy).unwrap(), legacy_v2_bytes());

    // 被其它连接以 EXCLUSIVE 事务占用 -> busy_timeout 之后 fail closed，字节不变。
    let (_dir, db, legacy, library) = new_library();
    let created = create_named(&library, "Occupied");
    drop(library);
    let before = fs::read(&db).unwrap();
    let holder = Connection::open(&db).unwrap();
    holder.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let started = Instant::now();
    let err = SessionLibrary::open(&db, &legacy).unwrap_err();
    let elapsed = started.elapsed();
    assert_code(&err, "session_library_unavailable");
    assert!(
        elapsed >= Duration::from_millis(SESSION_LIBRARY_BUSY_TIMEOUT_MS.saturating_sub(100)),
        "expected busy_timeout wait before failing, waited {elapsed:?}"
    );
    assert_eq!(
        fs::read(&db).unwrap(),
        before,
        "occupied DB must not be rewritten"
    );
    holder.execute_batch("ROLLBACK;").unwrap();
    drop(holder);
    // 占用解除后可以正常打开，数据仍在。
    let (reopened, init) = SessionLibrary::open(&db, &legacy).unwrap();
    assert_eq!(init.status, LibraryInitStatus::Opened);
    assert_eq!(
        reopened
            .get_session(created.summary.id.as_str())
            .unwrap()
            .summary
            .name,
        "Occupied"
    );
}

// ---------------------------------------------------------------------------
// 会话 CRUD、摘要/详情、修订
// ---------------------------------------------------------------------------

#[test]
fn snapshot_excludes_params_and_detail_includes_them() {
    let (_dir, _db, _legacy, library) = new_library();
    let mut input = base_input("Leaky?");
    input.params = json!({
        "baud": 57600,
        "marker": "PARAMS_MUST_NOT_APPEAR_IN_SUMMARY",
        "nested": {"k": 1}
    });
    let created = library.create_session(input).unwrap().value;
    assert_eq!(
        created.params,
        json!({"baud": 57600, "marker": "PARAMS_MUST_NOT_APPEAR_IN_SUMMARY", "nested": {"k": 1}})
    );

    let snapshot = library.snapshot().unwrap();
    assert_eq!(snapshot.sequence, 1);
    assert_eq!(snapshot.sessions.len(), 1);
    let summary = &snapshot.sessions[0];
    assert_eq!(summary.id, created.summary.id);
    assert_eq!(summary.name, "Leaky?");
    assert_eq!(summary.plugin_id, "serial");
    assert_eq!(summary.endpoint, "COM3");
    assert_eq!(summary.folder_id, None);
    assert!(!summary.favorite);
    assert!(summary.tag_ids.is_empty());
    assert!(!summary.transfer_enabled);
    assert_eq!(summary.transfer_protocol, None);
    assert!(!summary.send_bar_enabled);
    assert_eq!(summary.revision, 1);
    assert_eq!(summary.definition_revision, 1);
    assert_eq!(summary.last_used_at, None);
    assert_eq!(summary.use_count, 0);
    assert_eq!(summary.created_at, summary.updated_at);
    assert_eq!(summary.target_digest.len(), 64);
    assert!(summary
        .target_digest
        .chars()
        .all(|character| character.is_ascii_hexdigit() && !character.is_ascii_uppercase()));

    // 序列化后的快照既不含参数值，也不含 params 字段；摘要键为 camelCase。
    let serialized = serde_json::to_string(&snapshot).unwrap();
    assert!(!serialized.contains("PARAMS_MUST_NOT_APPEAR_IN_SUMMARY"));
    assert!(!serialized.contains("\"params\""));
    let value = serde_json::to_value(summary).unwrap();
    for key in [
        "id",
        "name",
        "pluginId",
        "endpoint",
        "folderId",
        "favorite",
        "tagIds",
        "transferEnabled",
        "transferProtocol",
        "sendBarEnabled",
        "createdAt",
        "updatedAt",
        "lastUsedAt",
        "useCount",
        "revision",
        "definitionRevision",
        "targetDigest",
    ] {
        assert!(
            value.get(key).is_some(),
            "summary is missing camelCase key {key}"
        );
    }
    assert!(value.get("params").is_none());

    // 详情平铺摘要 + params。
    let detail_value = serde_json::to_value(&created).unwrap();
    assert_eq!(detail_value["name"], "Leaky?");
    assert_eq!(
        detail_value["params"]["marker"],
        "PARAMS_MUST_NOT_APPEAR_IN_SUMMARY"
    );
    assert_eq!(detail_value["params"]["nested"]["k"], 1);
    assert_eq!(
        library.get_session(created.summary.id.as_str()).unwrap(),
        created
    );
    assert_eq!(
        library.get_definition(created.summary.id.as_str()).unwrap(),
        DefinitionRecord {
            revision: 1,
            definition: Value::Null
        }
    );

    // 未知 id 报 not_found，不创建任何资产。
    assert_code(
        &library.get_session("no-such-session").unwrap_err(),
        "session_library_not_found",
    );
    assert_code(
        &library.get_definition("no-such-session").unwrap_err(),
        "session_library_not_found",
    );
    assert_code(
        &library.get_session_summary("no-such-session").unwrap_err(),
        "session_library_not_found",
    );
    assert_eq!(library.snapshot().unwrap(), snapshot);
}

#[test]
fn summaries_never_parse_or_expose_params_or_definition() {
    let (_dir, db, _legacy, library) = new_library();
    {
        let conn = Connection::open(&db).unwrap();
        conn.execute(
            "INSERT INTO sessions (id, name, plugin_id, endpoint, params_json, folder_id, favorite, \
             transfer_enabled, transfer_protocol, send_bar_enabled, created_at, updated_at, \
             last_used_at, use_count, revision, definition_revision, definition_json, target_digest) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
            params![
                "raw-session",
                "Raw",
                "serial",
                "COM1",
                "this is not json",
                Option::<String>::None,
                false,
                false,
                Option::<String>::None,
                false,
                1u64,
                1u64,
                Option::<u64>::None,
                0u64,
                1u64,
                1u64,
                "also not json",
                target_digest("serial", "COM1"),
            ],
        )
        .unwrap();
    }

    // 摘要读取完全不触碰 params/definition 文本，因此即使它们不是合法 JSON 也能成功。
    let snapshot = library.snapshot().unwrap();
    assert_eq!(snapshot.sessions.len(), 1);
    assert_eq!(snapshot.sessions[0].id.as_str(), "raw-session");
    let serialized = serde_json::to_string(&snapshot).unwrap();
    assert!(!serialized.contains("this is not json"));
    assert!(!serialized.contains("also not json"));

    // 按需读取详情/定义时才解析；损坏的存储 JSON 报 corrupt 且不回显原始内容。
    let detail_error = library.get_session("raw-session").unwrap_err();
    assert_code(&detail_error, "session_library_corrupt");
    assert!(!detail_error.detail().contains("not json"));
    let definition_error = library.get_definition("raw-session").unwrap_err();
    assert_code(&definition_error, "session_library_corrupt");
    assert!(!format!("{definition_error}").contains("not json"));
}

#[test]
fn create_session_trims_validates_and_never_creates_references() {
    let (_dir, _db, _legacy, library) = new_library();
    let mut input = base_input("  Trimmed name  ");
    input.plugin_id = "  serial ".to_string();
    input.endpoint = "  COM7  ".to_string();
    input.params = json!({"baud": 9600, "flag": true, "list": [1, "x"]});
    let commit = library.create_session(input).unwrap();
    let created = &commit.value;
    assert_eq!(created.summary.name, "Trimmed name");
    assert_eq!(created.summary.plugin_id, "serial");
    assert_eq!(created.summary.endpoint, "COM7");
    assert_eq!(
        created.summary.target_digest,
        target_digest("serial", "COM7")
    );
    assert_eq!(
        created.params,
        json!({"baud": 9600, "flag": true, "list": [1, "x"]})
    );
    assert_eq!(commit.change.sequence, 1);
    assert_eq!(commit.change.kind, "session_created");
    assert_eq!(
        commit.change.upserted_sessions,
        vec![created.summary.clone()]
    );
    assert!(commit.change.upserted_tags.is_empty());
    assert!(!commit.change.resync_required);

    let snapshot = library.snapshot().unwrap();
    // 各类非法输入都返回 invalid，且不写任何行/标签/序列。
    assert_code(
        &library.create_session(base_input("   ")).unwrap_err(),
        "session_library_invalid",
    );
    let mut bad_plugin = base_input("P");
    bad_plugin.plugin_id = "  ".to_string();
    assert_code(
        &library.create_session(bad_plugin).unwrap_err(),
        "session_library_invalid",
    );
    let mut bad_endpoint = base_input("P");
    bad_endpoint.endpoint = String::new();
    assert_code(
        &library.create_session(bad_endpoint).unwrap_err(),
        "session_library_invalid",
    );
    let mut bad_params = base_input("P");
    bad_params.params = json!([1, 2, 3]);
    assert_code(
        &library.create_session(bad_params).unwrap_err(),
        "session_library_invalid",
    );
    let mut bad_null_params = base_input("P");
    bad_null_params.params = Value::Null;
    assert_code(
        &library.create_session(bad_null_params).unwrap_err(),
        "session_library_invalid",
    );

    // 引用不存在的文件夹（或父级）不隐式创建；失败前不落标签。
    let mut bad_folder = base_input("P");
    bad_folder.options.folder_id = Some("missing-folder".to_string());
    bad_folder.options.tag_names = vec!["must-not-be-created".to_string()];
    assert_code(
        &library.create_session(bad_folder).unwrap_err(),
        "session_library_not_found",
    );
    assert_eq!(
        library.snapshot().unwrap(),
        snapshot,
        "failed creates must leave the library untouched"
    );
}

#[test]
fn create_session_with_id_validates_uuid_normalizes_and_rejects_duplicates() {
    let (_dir, _db, _legacy, library) = new_library();
    let uppercase = "550E8400-E29B-41D4-A716-446655440000";
    let commit = library
        .create_session_with_id(uppercase, base_input("Predetermined"))
        .unwrap();
    assert_eq!(
        commit.value.summary.id.as_str(),
        "550e8400-e29b-41d4-a716-446655440000"
    );
    assert_eq!(
        library
            .get_session("550e8400-e29b-41d4-a716-446655440000")
            .unwrap()
            .summary
            .name,
        "Predetermined"
    );

    // 无连字符 UUID 也被规范化成小写连字符形式。
    let simple = "6ba7b8109dad11d180b400c04fd430c8";
    let commit = library
        .create_session_with_id(simple, base_input("Simple form"))
        .unwrap();
    assert_eq!(
        commit.value.summary.id.as_str(),
        "6ba7b810-9dad-11d1-80b4-00c04fd430c8"
    );

    // 重复 id（任意等价写法）-> conflict；已存在资产保持不变。
    let before = library.snapshot().unwrap();
    let err = library
        .create_session_with_id("550e8400e29b41d4a716446655440000", base_input("Duplicate"))
        .unwrap_err();
    assert_code(&err, "session_library_conflict");
    assert_eq!(library.snapshot().unwrap(), before);
    assert_eq!(
        library
            .get_session("550e8400-e29b-41d4-a716-446655440000")
            .unwrap()
            .summary
            .name,
        "Predetermined"
    );

    // 非法 UUID -> invalid；绝不静默改成随机 id 或写入任何行。
    for bad in [
        "",
        "not-a-uuid",
        "550e8400-e29b-41d4-a716-44665544000",
        "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz",
    ] {
        let err = library
            .create_session_with_id(bad, base_input("Bad id"))
            .unwrap_err();
        assert_code(&err, "session_library_invalid");
    }
    assert_eq!(library.snapshot().unwrap(), before);

    // 随机路径仍生成合法且唯一的 v4 UUID。
    let random = library
        .create_session(base_input("Random id"))
        .unwrap()
        .value;
    let parsed = uuid::Uuid::parse_str(random.summary.id.as_str()).unwrap();
    assert_eq!(parsed.get_version_num(), 4);
    assert_ne!(
        random.summary.id.as_str(),
        "550e8400-e29b-41d4-a716-446655440000"
    );
}

#[test]
fn config_update_requires_matching_revision_and_preserves_other_fields() {
    let (_dir, _db, _legacy, library) = new_library();
    let folder = library.create_folder("Work", None).unwrap().value;
    let mut input = base_input("Original");
    input.params = json!({"baud": 9600});
    let created = library.create_session(input).unwrap().value;
    let id = created.summary.id.as_str().to_string();

    library.set_favorite(&id, true).unwrap();
    library.move_session(&id, Some(&folder.id)).unwrap();
    library
        .set_session_tags(&id, &["prod".to_string()])
        .unwrap();
    let used = library.mark_session_used(&id).unwrap().value;
    let current = library.get_session(&id).unwrap();
    assert_eq!(current.summary.revision, 1);
    assert!(current.summary.favorite);
    assert_eq!(current.summary.tag_ids.len(), 1);
    assert_eq!(
        current.summary.folder_id.as_deref(),
        Some(folder.id.as_str())
    );
    assert_eq!(current.summary.last_used_at, used.last_used_at);
    assert_eq!(current.summary.use_count, 1);
    let before = library.snapshot().unwrap();

    // 过期修订 -> conflict，最新数据与序列原样保留（草稿由调用方保留）。
    let stale = SessionConfigUpdate {
        id: id.clone(),
        expected_revision: 0,
        name: "Stale".to_string(),
        plugin_id: "tcp".to_string(),
        endpoint: "127.0.0.1:1".to_string(),
        params: json!({"stale": true}),
        transfer_enabled: true,
        transfer_protocol: Some("sftp".to_string()),
        send_bar_enabled: true,
    };
    let err = library.update_session_config(stale).unwrap_err();
    assert_code(&err, "session_library_conflict");
    assert!(matches!(
        &err,
        SessionLibraryError::Conflict {
            expected: Some(0),
            actual: Some(1),
            ..
        }
    ));
    assert_eq!(library.snapshot().unwrap(), before);
    assert_eq!(
        library.get_session(&id).unwrap(),
        current,
        "the latest stored data must survive a stale update"
    );

    // 不存在的 id -> not_found，不隐式创建资产。
    let ghost = config_update("00000000-0000-4000-8000-000000000000", 1, "Ghost");
    assert_code(
        &library.update_session_config(ghost).unwrap_err(),
        "session_library_not_found",
    );
    assert_eq!(library.snapshot().unwrap(), before);

    // 成功更新：revision +1、updated_at 刷新、重算摘要；其它字段不变。
    let update = SessionConfigUpdate {
        id: id.clone(),
        expected_revision: 1,
        name: "  Renamed  ".to_string(),
        plugin_id: "serial".to_string(),
        endpoint: "  127.0.0.1:9000  ".to_string(),
        params: json!({"host": "127.0.0.1", "port": 9000}),
        transfer_enabled: true,
        transfer_protocol: Some(" sftp ".to_string()),
        send_bar_enabled: true,
    };
    let commit = library.update_session_config(update).unwrap();
    let updated = &commit.value;
    assert_eq!(updated.summary.name, "Renamed");
    assert_eq!(updated.summary.plugin_id, "serial");
    assert_eq!(updated.summary.endpoint, "127.0.0.1:9000");
    assert_eq!(updated.params, json!({"host": "127.0.0.1", "port": 9000}));
    assert_eq!(updated.summary.revision, 2);
    assert_eq!(updated.summary.definition_revision, 1);
    assert!(updated.summary.transfer_enabled);
    assert_eq!(updated.summary.transfer_protocol.as_deref(), Some("sftp"));
    assert!(updated.summary.send_bar_enabled);
    assert_eq!(
        updated.summary.target_digest,
        target_digest("serial", "127.0.0.1:9000")
    );
    // 目录、收藏、标签、最近使用、使用次数与创建时间不受配置更新影响。
    assert_eq!(
        updated.summary.folder_id.as_deref(),
        Some(folder.id.as_str())
    );
    assert!(updated.summary.favorite);
    assert_eq!(updated.summary.tag_ids, current.summary.tag_ids);
    assert_eq!(updated.summary.last_used_at, current.summary.last_used_at);
    assert_eq!(updated.summary.use_count, 1);
    assert_eq!(updated.summary.created_at, current.summary.created_at);
    assert!(updated.summary.updated_at >= current.summary.updated_at);
    assert_eq!(commit.change.sequence, before.sequence + 1);
    assert_eq!(commit.change.kind, "session_updated");
    assert_eq!(
        commit.change.upserted_sessions,
        vec![updated.summary.clone()]
    );

    // 插件身份不可原地改变；跨插件必须新建资产。
    let mut change_plugin = config_update(&id, 2, "Cross Plugin");
    change_plugin.plugin_id = "tcp".to_string();
    assert_code(
        &library.update_session_config(change_plugin).unwrap_err(),
        "session_library_invalid",
    );
    let after_rejected_plugin = library.get_session(&id).unwrap();
    assert_eq!(after_rejected_plugin.summary.plugin_id, "serial");
    assert_eq!(after_rejected_plugin.summary.revision, 2);

    // 再次用 revision 1 提交 -> conflict，已保存的 revision 2 不被覆盖。
    let stale_again = config_update(&id, 1, "Overwrite");
    assert_code(
        &library.update_session_config(stale_again).unwrap_err(),
        "session_library_conflict",
    );
    let after_conflict = library.get_session(&id).unwrap();
    assert_eq!(after_conflict.summary.name, "Renamed");
    assert_eq!(after_conflict.summary.revision, 2);

    // 修订匹配但输入非法 -> invalid；事务回滚，数据不变。
    let mut invalid = config_update(&id, 2, "Would Be Fine");
    invalid.params = json!("not-an-object");
    assert_code(
        &library.update_session_config(invalid).unwrap_err(),
        "session_library_invalid",
    );
    assert_eq!(library.get_session(&id).unwrap(), after_conflict);
}

#[test]
fn definition_revision_is_independent_from_config_revision() {
    let (_dir, _db, _legacy, library) = new_library();
    let created = create_named(&library, "Defs");
    let id = created.summary.id.as_str().to_string();
    let initial = library.get_definition(&id).unwrap();
    assert_eq!(initial.revision, 1);
    assert_eq!(initial.definition, Value::Null);

    let committed = library
        .update_definition(&id, 1, json!({"watch": [{"addr": 1}]}))
        .unwrap();
    assert_eq!(committed.value.revision, 2);
    assert_eq!(committed.value.definition, json!({"watch": [{"addr": 1}]}));
    assert_eq!(committed.change.kind, "session_definition_updated");
    assert_eq!(committed.change.upserted_sessions[0].definition_revision, 2);
    assert_eq!(committed.change.upserted_sessions[0].revision, 1);
    let snapshot = library.snapshot().unwrap();
    assert_eq!(snapshot.sessions[0].definition_revision, 2);
    assert_eq!(snapshot.sessions[0].revision, 1);
    assert_eq!(snapshot.sequence, committed.change.sequence);

    // 过期的定义修订 -> conflict，已存定义不被覆盖。
    let err = library
        .update_definition(&id, 1, json!({"stale": true}))
        .unwrap_err();
    assert_code(&err, "session_library_conflict");
    assert!(matches!(
        &err,
        SessionLibraryError::Conflict {
            expected: Some(1),
            actual: Some(2),
            ..
        }
    ));
    assert_eq!(
        library.get_definition(&id).unwrap().definition,
        json!({"watch": [{"addr": 1}]})
    );
    // 缺失 id -> not_found，不隐式创建。
    assert_code(
        &library
            .update_definition("missing-session", 1, json!({}))
            .unwrap_err(),
        "session_library_not_found",
    );
    assert_eq!(library.snapshot().unwrap().sessions.len(), 1);

    // 连接配置修订仍是 1：配置更新成功，且不会改动定义/定义修订。
    let mut update = config_update(&id, 1, "Defs renamed");
    update.endpoint = "COM4".to_string();
    update.params = json!({"baud": 1200});
    let updated = library.update_session_config(update).unwrap().value;
    assert_eq!(updated.summary.revision, 2);
    assert_eq!(updated.summary.definition_revision, 2);
    assert_eq!(
        library.get_definition(&id).unwrap(),
        DefinitionRecord {
            revision: 2,
            definition: json!({"watch": [{"addr": 1}]})
        }
    );

    // 配置已变（2）后，定义更新只检查定义修订（2），并且不影响配置修订。
    let committed = library.update_definition(&id, 2, Value::Null).unwrap();
    assert_eq!(committed.value.revision, 3);
    assert_eq!(committed.value.definition, Value::Null);
    assert_eq!(library.get_session(&id).unwrap().summary.revision, 2);
    assert_eq!(
        library.get_definition(&id).unwrap(),
        DefinitionRecord {
            revision: 3,
            definition: Value::Null
        }
    );
    assert_eq!(library.snapshot().unwrap().sessions[0].revision, 2);
}

#[test]
fn mark_session_used_updates_recency_without_touching_config_revision() {
    let (_dir, _db, _legacy, library) = new_library();
    let created = create_named(&library, "Used");
    let id = created.summary.id.as_str().to_string();
    let before = library.snapshot().unwrap();

    let first = library.mark_session_used(&id).unwrap();
    assert_eq!(first.value.use_count, 1);
    let last_used = first.value.last_used_at.expect("last_used_at is set");
    assert!(last_used >= created.summary.created_at);
    assert_eq!(first.value.revision, 1);
    assert_eq!(first.value.definition_revision, 1);
    assert_eq!(first.value.updated_at, created.summary.updated_at);
    assert_eq!(first.change.sequence, before.sequence + 1);
    assert_eq!(first.change.kind, "session_used");
    assert_eq!(first.change.upserted_sessions, vec![first.value.clone()]);

    let second = library.mark_session_used(&id).unwrap();
    assert_eq!(second.value.use_count, 2);
    assert!(second.value.last_used_at.unwrap() >= last_used);
    assert_eq!(second.value.revision, 1);
    assert_eq!(library.get_session(&id).unwrap().summary, second.value);
    // 选择、编辑、收藏等其它操作不更新最近使用。
    library.set_favorite(&id, true).unwrap();
    let after_other_writes = library.get_session(&id).unwrap().summary;
    assert_eq!(after_other_writes.use_count, 2);
    assert_eq!(after_other_writes.last_used_at, second.value.last_used_at);

    assert_code(
        &library.mark_session_used("missing-session").unwrap_err(),
        "session_library_not_found",
    );
    assert_eq!(library.snapshot().unwrap().sessions.len(), 1);
}

#[test]
fn favorite_move_and_tags_do_not_bump_config_revision() {
    let (_dir, _db, _legacy, library) = new_library();
    let folder = library.create_folder("Work", None).unwrap().value;
    let created = create_named(&library, "Organized");
    let id = created.summary.id.as_str().to_string();

    let fav = library.set_favorite(&id, true).unwrap();
    assert!(fav.value.favorite);
    assert_eq!(fav.value.revision, 1);
    assert_eq!(fav.change.kind, "session_favorite");
    assert_eq!(fav.change.upserted_sessions, vec![fav.value.clone()]);
    assert!(!library.set_favorite(&id, false).unwrap().value.favorite);

    let moved = library.move_session(&id, Some(&folder.id)).unwrap();
    assert_eq!(moved.value.folder_id.as_deref(), Some(folder.id.as_str()));
    assert_eq!(moved.value.revision, 1);
    assert_eq!(moved.change.kind, "session_moved");
    assert_eq!(moved.change.upserted_folders.len(), 0);
    assert_code(
        &library
            .move_session(&id, Some("missing-folder"))
            .unwrap_err(),
        "session_library_not_found",
    );
    assert_eq!(
        library
            .get_session(&id)
            .unwrap()
            .summary
            .folder_id
            .as_deref(),
        Some(folder.id.as_str())
    );
    let to_root = library.move_session(&id, None).unwrap();
    assert_eq!(to_root.value.folder_id, None);
    assert_eq!(to_root.value.revision, 1);

    // set_session_tags：trim、去空、大小写不敏感去重、自动创建标签、替换关联。
    let tagged = library
        .set_session_tags(
            &id,
            &[
                " Prod ".to_string(),
                "prod".to_string(),
                String::new(),
                "  ".to_string(),
                "Dev".to_string(),
                "DEV".to_string(),
            ],
        )
        .unwrap();
    assert_eq!(tagged.value.revision, 1);
    assert_eq!(tagged.change.kind, "session_tags");
    assert_eq!(tagged.change.upserted_tags.len(), 2);
    assert_eq!(
        sorted_names(&tagged.change.upserted_tags),
        vec!["Dev".to_string(), "Prod".to_string()]
    );
    let snapshot = library.snapshot().unwrap();
    assert_eq!(
        sorted_names(&snapshot.tags),
        vec!["Dev".to_string(), "Prod".to_string()]
    );
    assert_eq!(tagged.value.tag_ids.len(), 2);
    let mut sorted_tag_ids = tagged.value.tag_ids.clone();
    sorted_tag_ids.sort();
    let mut expected_tag_ids: Vec<String> =
        snapshot.tags.iter().map(|tag| tag.id.clone()).collect();
    expected_tag_ids.sort();
    assert_eq!(sorted_tag_ids, expected_tag_ids);
    assert_eq!(
        snapshot
            .sessions
            .iter()
            .find(|s| s.id == created.summary.id)
            .unwrap()
            .tag_ids,
        tagged.value.tag_ids
    );

    // 再次设置相同标签：关联不变、不新建标签、仍然恰好一个提交序列。
    let before_again = library.snapshot().unwrap();
    let again = library
        .set_session_tags(&id, &["prod".to_string(), "dev".to_string()])
        .unwrap();
    assert_eq!(again.value.tag_ids, tagged.value.tag_ids);
    assert!(again.change.upserted_tags.is_empty());
    assert_eq!(again.change.sequence, before_again.sequence + 1);
    assert_eq!(library.snapshot().unwrap().tags.len(), 2);

    // 清空关联：会话 tag_ids 为空；标签行保留（不自动删除旧标签）。
    let empty: Vec<String> = Vec::new();
    let cleared = library.set_session_tags(&id, &empty).unwrap();
    assert!(cleared.value.tag_ids.is_empty());
    assert_eq!(cleared.value.revision, 1);
    let snapshot = library.snapshot().unwrap();
    assert_eq!(snapshot.tags.len(), 2);
    assert!(snapshot
        .sessions
        .iter()
        .all(|session| session.tag_ids.is_empty()));

    // 以上全部元数据写入之后，连接配置修订仍然为 1（用 revision 1 提交能成功）。
    assert_eq!(library.get_session(&id).unwrap().summary.revision, 1);
    let updated = library
        .update_session_config(config_update(&id, 1, "Organized renamed"))
        .unwrap();
    assert_eq!(updated.value.summary.revision, 2);
}

#[test]
fn delete_session_removes_only_that_asset_and_late_writes_cannot_resurrect_it() {
    let (_dir, db, _db_legacy, library) = new_library();
    let first = create_named(&library, "First");
    let second = create_named(&library, "Second");
    let first_id = first.summary.id.as_str().to_string();
    let second_id = second.summary.id.as_str().to_string();
    library.create_tag("keep-me").unwrap();
    library
        .set_session_tags(&first_id, &["keep-me".to_string()])
        .unwrap();

    let before_delete = library.snapshot().unwrap();
    let first_detail = library.get_session(&first_id).unwrap();
    let deleted = library.delete_session(&first_id).unwrap();
    assert_eq!(deleted.value, Some(first_detail));
    assert_eq!(deleted.change.sequence, before_delete.sequence + 1);
    assert_eq!(deleted.change.kind, "session_deleted");
    assert_eq!(deleted.change.removed_session_ids, vec![first_id.clone()]);
    assert!(deleted.change.upserted_sessions.is_empty());

    let snapshot = library.snapshot().unwrap();
    assert_eq!(snapshot.sessions.len(), 1);
    assert_eq!(snapshot.sessions[0].id.as_str(), second_id);
    assert_eq!(snapshot.sequence, deleted.change.sequence);
    // 标签本身保留；该会话的标签关联已清除。
    assert_eq!(snapshot.tags.len(), 1);
    assert_eq!(snapshot.tags[0].name, "keep-me");
    assert_eq!(
        raw_count(
            &db,
            "SELECT COUNT(*) FROM session_tags WHERE session_id = ?1",
            &[&first_id]
        ),
        0
    );

    // 重复删除：空操作，不重建、不增加序列。
    let again = library.delete_session(&first_id).unwrap();
    assert!(again.value.is_none());
    assert!(again.change.removed_session_ids.is_empty());
    assert_eq!(again.change.sequence, snapshot.sequence);
    assert_eq!(library.snapshot().unwrap(), snapshot);

    // 迟到的更新/收藏/移动/标签/使用写入：全部 not_found，不重建资产、不动其它会话。
    let ghost_update = config_update(&first_id, 1, "Zombie");
    assert_code(
        &library.update_session_config(ghost_update).unwrap_err(),
        "session_library_not_found",
    );
    assert_code(
        &library
            .update_definition(&first_id, 1, json!({"zombie": true}))
            .unwrap_err(),
        "session_library_not_found",
    );
    assert_code(
        &library.mark_session_used(&first_id).unwrap_err(),
        "session_library_not_found",
    );
    assert_code(
        &library.set_favorite(&first_id, true).unwrap_err(),
        "session_library_not_found",
    );
    assert_code(
        &library.move_session(&first_id, None).unwrap_err(),
        "session_library_not_found",
    );
    assert_code(
        &library
            .set_session_tags(&first_id, &["zombie".to_string()])
            .unwrap_err(),
        "session_library_not_found",
    );
    assert_eq!(
        library.snapshot().unwrap(),
        snapshot,
        "late writes must not resurrect the deleted asset"
    );
    // 同一个 id 可以在显式 create_session_with_id 时重新成为全新资产，但旧修订不会自动复活。
    // （此处不重建，避免把“迟到写入”和显式新建混为一谈。）

    // delete_sessions：一次事务批量删除；重复/缺失 id 忽略；恰好一条变化、序列 +1。
    let before_batch = library.snapshot().unwrap();
    let batch = library
        .delete_sessions(&[
            second_id.clone(),
            "missing-session".to_string(),
            second_id.clone(),
        ])
        .unwrap();
    assert_eq!(batch.value.len(), 1);
    assert_eq!(batch.value[0].summary.id.as_str(), second_id);
    assert_eq!(batch.change.kind, "sessions_deleted");
    assert_eq!(batch.change.sequence, before_batch.sequence + 1);
    assert_eq!(batch.change.removed_session_ids, vec![second_id.clone()]);
    let after_batch = library.snapshot().unwrap();
    assert!(after_batch.sessions.is_empty());
    assert_eq!(after_batch.sequence, batch.change.sequence);
    assert_eq!(after_batch.tags.len(), 1, "tags survive session deletion");

    // 只有缺失 id / 空列表：空操作，不增加序列。
    let noop_missing = library
        .delete_sessions(&["missing-session".to_string()])
        .unwrap();
    assert!(noop_missing.value.is_empty());
    assert!(noop_missing.change.removed_session_ids.is_empty());
    assert_eq!(noop_missing.change.sequence, after_batch.sequence);
    let none: Vec<String> = Vec::new();
    let noop_empty = library.delete_sessions(&none).unwrap();
    assert!(noop_empty.value.is_empty());
    assert_eq!(noop_empty.change.sequence, after_batch.sequence);
    assert_eq!(library.snapshot().unwrap(), after_batch);
}

/// 在活动库之外用原生连接读取计数，验证删除确实清理了关联表。
fn raw_count(db: &Path, sql: &str, args: &[&dyn rusqlite::ToSql]) -> i64 {
    let conn = Connection::open(db).unwrap();
    conn.query_row(sql, args, |row| row.get(0)).unwrap()
}

// ---------------------------------------------------------------------------
// 批量编辑
// ---------------------------------------------------------------------------

#[test]
fn batch_update_validates_before_writing_and_rolls_back_on_failure() {
    let (_dir, _db, _legacy, library) = new_library();
    let created: Vec<SessionDetail> = (0..3)
        .map(|index| create_named(&library, &format!("S{index}")))
        .collect();
    let ids: Vec<String> = created
        .iter()
        .map(|detail| detail.summary.id.as_str().to_string())
        .collect();
    let baseline = library.snapshot().unwrap();

    // 有效 id 中混入不存在的 id：先校验后写，任何行都不变。
    let favorite_patch = SessionPatch {
        favorite: Some(true),
        ..SessionPatch::default()
    };
    let mixed = vec![
        ids[0].clone(),
        "missing-session".to_string(),
        ids[1].clone(),
    ];
    let err = library.batch_update(&mixed, &favorite_patch).unwrap_err();
    assert_code(&err, "session_library_not_found");
    assert_eq!(library.snapshot().unwrap(), baseline);

    // 目标文件夹不存在：也不得先写收藏/标签。
    let mut bad_folder_patch = SessionPatch {
        folder_set: true,
        folder_id: Some("missing-folder".to_string()),
        favorite: Some(true),
        add_tags: vec!["should-not-exist".to_string()],
        ..SessionPatch::default()
    };
    bad_folder_patch.transfer_enabled = Some(true);
    assert_code(
        &library.batch_update(&ids, &bad_folder_patch).unwrap_err(),
        "session_library_not_found",
    );
    assert_eq!(library.snapshot().unwrap(), baseline);

    // 非法名称（空）-> invalid，整体回滚。
    let bad_name_patch = SessionPatch {
        name: Some("   ".to_string()),
        favorite: Some(true),
        ..SessionPatch::default()
    };
    assert_code(
        &library.batch_update(&ids, &bad_name_patch).unwrap_err(),
        "session_library_invalid",
    );
    assert_eq!(library.snapshot().unwrap(), baseline);

    // 空 id 列表 -> invalid。
    let none: Vec<String> = Vec::new();
    assert_code(
        &library.batch_update(&none, &favorite_patch).unwrap_err(),
        "session_library_invalid",
    );
    assert_eq!(library.snapshot().unwrap(), baseline);
}

#[test]
fn batch_update_applies_only_selected_fields_in_one_change() {
    let (_dir, _db, _legacy, library) = new_library();
    let folder = library.create_folder("Batch", None).unwrap().value;
    let created: Vec<SessionDetail> = (0..3)
        .map(|index| create_named(&library, &format!("S{index}")))
        .collect();
    let ids: Vec<String> = created
        .iter()
        .map(|detail| detail.summary.id.as_str().to_string())
        .collect();
    let baseline = library.snapshot().unwrap();

    // 第一批：目录 + 收藏 + 标签 + transfer_enabled（配置项 -> revision +1）。
    let patch = SessionPatch {
        folder_set: true,
        folder_id: Some(folder.id.clone()),
        favorite: Some(true),
        add_tags: vec![
            " Shared ".to_string(),
            "shared".to_string(),
            "Second".to_string(),
        ],
        ..SessionPatch::default()
    };
    let mut patch = patch;
    patch.transfer_enabled = Some(true);
    let commit = library
        .batch_update(
            &[
                ids[2].clone(),
                ids[0].clone(),
                ids[2].clone(),
                ids[1].clone(),
            ],
            &patch,
        )
        .unwrap();
    assert_eq!(commit.change.sequence, baseline.sequence + 1);
    assert_eq!(commit.change.kind, "sessions_updated");
    assert_eq!(commit.change.upserted_sessions, commit.value);
    assert_eq!(commit.value.len(), 3);
    // 输入首次出现顺序（去重）。
    assert_eq!(
        commit
            .value
            .iter()
            .map(|summary| summary.id.as_str())
            .collect::<Vec<_>>(),
        vec![ids[2].as_str(), ids[0].as_str(), ids[1].as_str()]
    );
    assert_eq!(commit.change.upserted_tags.len(), 2);
    assert_eq!(
        sorted_names(&commit.change.upserted_tags),
        vec!["Second".to_string(), "Shared".to_string()]
    );
    for summary in &commit.value {
        assert_eq!(summary.folder_id.as_deref(), Some(folder.id.as_str()));
        assert!(summary.favorite);
        assert_eq!(summary.revision, 2, "transfer_enabled is a config field");
        assert_eq!(summary.tag_ids.len(), 2);
        assert_eq!(summary.definition_revision, 1);
        assert_eq!(summary.use_count, 0);
    }
    let snapshot = library.snapshot().unwrap();
    assert_eq!(snapshot.sequence, commit.change.sequence);
    assert_eq!(snapshot.tags.len(), 2);
    assert_eq!(snapshot.sessions.len(), 3);
    assert!(snapshot
        .sessions
        .iter()
        .all(|summary| summary.favorite && summary.revision == 2 && summary.tag_ids.len() == 2));

    // 第二批：仅元数据（目录回根、取消收藏、移除一个标签）-> revision 不变。
    let metadata_patch = SessionPatch {
        folder_set: true,
        folder_id: None,
        favorite: Some(false),
        remove_tags: vec!["SECOND".to_string(), "does-not-exist".to_string()],
        ..SessionPatch::default()
    };
    let second = library.batch_update(&ids[..2], &metadata_patch).unwrap();
    assert_eq!(second.change.sequence, snapshot.sequence + 1);
    assert_eq!(second.change.upserted_tags.len(), 0);
    for summary in &second.value {
        assert_eq!(
            summary.revision, 2,
            "metadata-only patch must not bump config revision"
        );
        assert!(!summary.favorite);
        assert_eq!(summary.folder_id, None);
        assert_eq!(summary.tag_ids.len(), 1);
    }
    // 未选中的第三个会话保持不变。
    assert_eq!(
        library.get_session(&ids[2]).unwrap().summary,
        commit.value[0]
    );
    // 被解除关联的标签仍然保留在库内。
    let snapshot = library.snapshot().unwrap();
    assert_eq!(snapshot.tags.len(), 2);

    // 第三批：name + send_bar_enabled（都是配置字段）-> revision +1，名字 trim。
    let rename_patch = SessionPatch {
        name: Some("  Batch renamed  ".to_string()),
        ..SessionPatch::default()
    };
    let mut rename_patch = rename_patch;
    rename_patch.send_bar_enabled = Some(true);
    let before_rename = library.snapshot().unwrap();
    let renamed = library.batch_update(&ids, &rename_patch).unwrap();
    assert!(renamed
        .value
        .iter()
        .all(|summary| summary.name == "Batch renamed"
            && summary.send_bar_enabled
            && summary.revision == 3));
    assert_eq!(renamed.change.sequence, before_rename.sequence + 1);

    // 同名同时出现在 add_tags/remove_tags：remove 优先（不新增标签，也不保留该关联）。
    // 选中的第三个会话此时仍带 Shared + Second 两个标签；patch 后只剩 Shared。
    let conflict_tags_patch = SessionPatch {
        add_tags: vec!["second".to_string()],
        remove_tags: vec!["SECOND".to_string()],
        favorite: Some(true),
        ..SessionPatch::default()
    };
    let third = library
        .batch_update(&[ids[2].clone()], &conflict_tags_patch)
        .unwrap();
    assert_eq!(third.value[0].id.as_str(), ids[2].as_str());
    assert_eq!(
        third.value[0].tag_ids.len(),
        1,
        "remove wins over add for the same tag name"
    );
    let shared_id = library
        .snapshot()
        .unwrap()
        .tags
        .iter()
        .find(|tag| tag.name == "Shared")
        .unwrap()
        .id
        .clone();
    assert_eq!(third.value[0].tag_ids, vec![shared_id]);
    assert_eq!(third.change.upserted_tags.len(), 0);
    assert!(third.value[0].favorite);
    assert_eq!(third.value[0].revision, 3);
    assert_eq!(library.snapshot().unwrap().tags.len(), 2);

    // 空补丁：仅校验存在性，不写任何行、不增加序列。
    let current = library.snapshot().unwrap();
    let noop = library
        .batch_update(&ids, &SessionPatch::default())
        .unwrap();
    assert_eq!(noop.change.sequence, current.sequence);
    assert!(noop.change.upserted_sessions.is_empty());
    assert_eq!(noop.value.len(), 3);
    for (index, id) in ids.iter().enumerate() {
        assert_eq!(noop.value[index], library.get_session_summary(id).unwrap());
    }
    assert_eq!(library.snapshot().unwrap(), current);
}

// ---------------------------------------------------------------------------
// 文件夹
// ---------------------------------------------------------------------------

#[test]
fn folders_enforce_case_insensitive_sibling_uniqueness_and_validate_names() {
    let (_dir, _db, _legacy, library) = new_library();
    let work = library.create_folder("  Work  ", None).unwrap().value;
    assert_eq!(work.name, "Work");
    assert_eq!(work.parent_id, None);
    assert_eq!(work.created_at, work.updated_at);
    let sub = library.create_folder("Sub", Some(&work.id)).unwrap().value;
    assert_eq!(sub.parent_id.as_deref(), Some(work.id.as_str()));
    let second = library
        .create_folder("Second", Some(&work.id))
        .unwrap()
        .value;
    assert_eq!(second.parent_id.as_deref(), Some(work.id.as_str()));

    // 同级大小写不敏感冲突（根级与子级）。
    assert_code(
        &library.create_folder("work", None).unwrap_err(),
        "session_library_folder_conflict",
    );
    assert_code(
        &library.create_folder("SUB", Some(&work.id)).unwrap_err(),
        "session_library_folder_conflict",
    );
    // 不同父级下允许同名。
    let other = library.create_folder("Other", None).unwrap().value;
    let sub_other = library.create_folder("sub", Some(&other.id)).unwrap().value;
    assert_eq!(sub_other.parent_id.as_deref(), Some(other.id.as_str()));
    assert_eq!(sub_other.name, "sub");

    // 缺失父级 / 空名称 / 缺失目标。
    assert_code(
        &library
            .create_folder("X", Some("missing-parent"))
            .unwrap_err(),
        "session_library_not_found",
    );
    assert_code(
        &library.create_folder("   ", None).unwrap_err(),
        "session_library_invalid",
    );
    assert_code(
        &library.rename_folder("missing-folder", "X").unwrap_err(),
        "session_library_not_found",
    );

    // 重命名冲突：与根级 Other 冲突；与子级兄弟 Second 冲突。
    assert_code(
        &library.rename_folder(&work.id, "other").unwrap_err(),
        "session_library_folder_conflict",
    );
    assert_code(
        &library.rename_folder(&sub.id, "SECOND").unwrap_err(),
        "session_library_folder_conflict",
    );
    assert_code(
        &library.rename_folder(&work.id, "   ").unwrap_err(),
        "session_library_invalid",
    );
    let renamed = library.rename_folder(&work.id, "  Workbench  ").unwrap();
    assert_eq!(renamed.value.name, "Workbench");
    assert_eq!(renamed.value.id, work.id);
    assert_eq!(renamed.value.parent_id, None);
    assert_eq!(renamed.change.kind, "folder_renamed");
    assert_eq!(renamed.change.upserted_folders, vec![renamed.value.clone()]);
    // 仅改变自身大小写允许。
    let case_only = library.rename_folder(&work.id, "workbench").unwrap();
    assert_eq!(case_only.value.name, "workbench");
    // 重命名不会创建或删除文件夹，也不会改变父子关系。
    let snapshot = library.snapshot().unwrap();
    assert_eq!(snapshot.folders.len(), 5);
    assert!(snapshot
        .folders
        .iter()
        .all(|folder| !folder.name.trim().is_empty()));
    assert_eq!(
        snapshot
            .folders
            .iter()
            .find(|folder| folder.id == sub.id)
            .unwrap()
            .parent_id
            .as_deref(),
        Some(work.id.as_str())
    );
    assert_eq!(snapshot.sequence, case_only.change.sequence);
}

#[test]
fn move_folder_rejects_cycles_and_destination_conflicts() {
    let (_dir, _db, _legacy, library) = new_library();
    let a = library.create_folder("A", None).unwrap().value;
    let b = library.create_folder("B", Some(&a.id)).unwrap().value;
    let c = library.create_folder("C", Some(&b.id)).unwrap().value;
    let root = library.create_folder("Root", None).unwrap().value;

    // 环：移到自身或任意后代。
    let before_cycles = library.snapshot().unwrap();
    assert_code(
        &library.move_folder(&a.id, Some(&a.id)).unwrap_err(),
        "session_library_folder_cycle",
    );
    assert_code(
        &library.move_folder(&a.id, Some(&b.id)).unwrap_err(),
        "session_library_folder_cycle",
    );
    assert_code(
        &library.move_folder(&a.id, Some(&c.id)).unwrap_err(),
        "session_library_folder_cycle",
    );
    assert_code(
        &library
            .move_folder(&a.id, Some("missing-parent"))
            .unwrap_err(),
        "session_library_not_found",
    );
    assert_eq!(
        library.snapshot().unwrap(),
        before_cycles,
        "failed moves must not change anything"
    );

    // 目标同级冲突："Root" 已有子文件夹 "b"；把 "B" 从 A 移到 Root 会冲突。
    let root_b = library.create_folder("b", Some(&root.id)).unwrap().value;
    let err = library.move_folder(&b.id, Some(&root.id)).unwrap_err();
    assert_code(&err, "session_library_folder_conflict");
    let snapshot = library.snapshot().unwrap();
    assert_eq!(
        snapshot
            .folders
            .iter()
            .find(|folder| folder.id == b.id)
            .unwrap()
            .parent_id
            .as_deref(),
        Some(a.id.as_str())
    );

    // 移到根目录成功（根级没有名为 C 的文件夹）。
    let moved_c = library.move_folder(&c.id, None).unwrap();
    assert_eq!(moved_c.value.parent_id, None);
    assert_eq!(moved_c.value.id, c.id);
    assert_eq!(moved_c.change.kind, "folder_moved");
    assert_eq!(moved_c.change.upserted_folders, vec![moved_c.value.clone()]);

    // 把 Root 的子项改名后，B 可以移到 Root。
    library.rename_folder(&root_b.id, "Other").unwrap();
    let moved_b = library.move_folder(&b.id, Some(&root.id)).unwrap();
    assert_eq!(moved_b.value.parent_id.as_deref(), Some(root.id.as_str()));

    // 父级带着子树移动也是允许的（A 已无子项，移到 C 下不会成环）。
    let moved_a = library.move_folder(&a.id, Some(&c.id)).unwrap();
    assert_eq!(moved_a.value.parent_id.as_deref(), Some(c.id.as_str()));
    assert_eq!(
        library.move_folder(&c.id, Some(&a.id)).unwrap_err().code(),
        "session_library_folder_cycle"
    );
    // 同一父级重复移动是幂等的成功操作（仍只推进一条变化）。
    let before = library.snapshot().unwrap();
    let again = library.move_folder(&a.id, Some(&c.id)).unwrap();
    assert_eq!(again.value.parent_id.as_deref(), Some(c.id.as_str()));
    assert_eq!(again.change.sequence, before.sequence + 1);
}

#[test]
fn non_recursive_folder_delete_moves_children_up_and_rolls_back_on_conflict() {
    let (_dir, _db, _legacy, library) = new_library();
    let parent = library.create_folder("Parent", None).unwrap().value;
    let child = library
        .create_folder("Child", Some(&parent.id))
        .unwrap()
        .value;
    let grandchild = library
        .create_folder("Grandchild", Some(&child.id))
        .unwrap()
        .value;
    let blocker = library.create_folder("Shared", None).unwrap().value;
    let conflicting_child = library
        .create_folder("Shared", Some(&parent.id))
        .unwrap()
        .value;

    let mut tagged_input = base_input("Session in parent");
    tagged_input.options.folder_id = Some(parent.id.clone());
    tagged_input.options.tag_names = vec!["keep".to_string()];
    let session_in_parent = library.create_session(tagged_input).unwrap().value;
    let session_in_child = create_in_folder(&library, "Session in child", Some(&child.id));
    let session_root = create_named(&library, "Root session");

    // 冲突：直接子文件夹 "Shared" 上移到根级时，与根级 "Shared" 重名 -> 整体回滚。
    let before = library.snapshot().unwrap();
    let err = library.delete_folder(&parent.id, false).unwrap_err();
    assert_code(&err, "session_library_folder_conflict");
    assert_eq!(
        library.snapshot().unwrap(),
        before,
        "conflicting non-recursive delete must roll back entirely"
    );
    assert_eq!(
        library
            .get_session(session_in_parent.summary.id.as_str())
            .unwrap()
            .summary
            .folder_id
            .as_deref(),
        Some(parent.id.as_str())
    );

    // 解除根级重名后成功：直接子文件夹与直接会话上移；孙文件夹留在 Child 下；只删 Parent。
    library
        .rename_folder(&blocker.id, "Shared elsewhere")
        .unwrap();
    let before = library.snapshot().unwrap();
    let commit = library.delete_folder(&parent.id, false).unwrap();
    assert_eq!(commit.change.kind, "folder_deleted");
    assert_eq!(commit.change.sequence, before.sequence + 1);
    assert_eq!(commit.change.removed_folder_ids, vec![parent.id.clone()]);
    assert!(commit.change.removed_session_ids.is_empty());
    assert_eq!(commit.value.folder_ids, vec![parent.id.clone()]);
    assert!(commit.value.session_ids.is_empty());
    assert!(commit.value.sessions.is_empty());
    assert_eq!(commit.change.upserted_folders.len(), 2);
    assert_eq!(commit.change.upserted_sessions.len(), 1);
    assert_eq!(
        commit.change.upserted_sessions[0].id,
        session_in_parent.summary.id
    );
    assert_eq!(commit.change.upserted_sessions[0].folder_id, None);

    let snapshot = library.snapshot().unwrap();
    assert_eq!(snapshot.sequence, commit.change.sequence);
    assert!(snapshot.folders.iter().all(|folder| folder.id != parent.id));
    assert_eq!(
        snapshot
            .folders
            .iter()
            .find(|folder| folder.id == child.id)
            .unwrap()
            .parent_id,
        None
    );
    assert_eq!(
        snapshot
            .folders
            .iter()
            .find(|folder| folder.id == conflicting_child.id)
            .unwrap()
            .parent_id,
        None
    );
    // 孙文件夹只随其父 Child 上移而移动，自身 parent 不变。
    assert_eq!(
        snapshot
            .folders
            .iter()
            .find(|folder| folder.id == grandchild.id)
            .unwrap()
            .parent_id
            .as_deref(),
        Some(child.id.as_str())
    );
    // 会话：Parent 中的会话移到根；Child 中的会话仍归 Child；根会话不变。
    let by_id = |id: &SavedSessionId| {
        snapshot
            .sessions
            .iter()
            .find(|summary| summary.id == *id)
            .unwrap()
            .clone()
    };
    let moved_session = by_id(&session_in_parent.summary.id);
    assert_eq!(moved_session.folder_id, None);
    assert_eq!(moved_session.revision, 1);
    assert_eq!(moved_session.tag_ids, session_in_parent.summary.tag_ids);
    assert_eq!(moved_session.tag_ids.len(), 1);
    assert_eq!(
        by_id(&session_in_child.summary.id),
        session_in_child.summary
    );
    assert_eq!(by_id(&session_root.summary.id), session_root.summary);
    // 标签不受影响。
    assert_eq!(snapshot.tags.len(), 1);
    assert_eq!(snapshot.tags[0].name, "keep");

    // 递归删除也适用于空文件夹；缺失目标 -> not_found 且不改变序列。
    let empty = library.create_folder("Empty", None).unwrap().value;
    let before = library.snapshot().unwrap();
    let removed = library.delete_folder(&empty.id, true).unwrap();
    assert_eq!(removed.value.folder_ids, vec![empty.id.clone()]);
    assert!(removed.value.sessions.is_empty());
    assert_eq!(removed.change.sequence, before.sequence + 1);
    assert_code(
        &library.delete_folder(&empty.id, true).unwrap_err(),
        "session_library_not_found",
    );
    assert_eq!(
        library.snapshot().unwrap().sequence,
        removed.change.sequence
    );
}

#[test]
fn recursive_folder_delete_removes_subtree_and_keeps_unrelated_assets() {
    let (_dir, _db, _legacy, library) = new_library();
    let root = library.create_folder("RootA", None).unwrap().value;
    let child = library
        .create_folder("ChildA", Some(&root.id))
        .unwrap()
        .value;
    let grandchild = library
        .create_folder("GrandA", Some(&child.id))
        .unwrap()
        .value;
    let other = library.create_folder("Other", None).unwrap().value;

    let in_root = create_in_folder(&library, "S root", Some(&root.id));
    let in_child = create_in_folder(&library, "S child", Some(&child.id));
    let in_grand = create_in_folder(&library, "S grand", Some(&grandchild.id));
    let in_other = create_in_folder(&library, "S other", Some(&other.id));
    let at_root = create_named(&library, "S top");

    // 所有被删会话与保留会话共享同一个标签；标签及保留会话的关联必须存活。
    library
        .set_session_tags(in_grand.summary.id.as_str(), &["shared".to_string()])
        .unwrap();
    for detail in [&in_root, &in_child, &in_other] {
        library
            .set_session_tags(detail.summary.id.as_str(), &["shared".to_string()])
            .unwrap();
    }
    let tag = library.snapshot().unwrap().tags.into_iter().next().unwrap();
    assert_eq!(tag.name, "shared");

    let before = library.snapshot().unwrap();
    let details_before: Vec<SessionDetail> = [&in_root, &in_child, &in_grand]
        .iter()
        .map(|detail| library.get_session(detail.summary.id.as_str()).unwrap())
        .collect();
    let commit = library.delete_folder(&root.id, true).unwrap();

    // 结果包含整棵子树与其中全部会话详情（供凭据/运行态清理）。
    assert_eq!(commit.change.kind, "folder_deleted");
    assert_eq!(commit.change.sequence, before.sequence + 1);
    assert_eq!(commit.value.folder_ids.len(), 3);
    assert_eq!(commit.value.folder_ids[0], root.id);
    assert_eq!(
        commit.value.folder_ids.iter().collect::<HashSet<_>>(),
        HashSet::from([&root.id, &child.id, &grandchild.id])
    );
    assert_eq!(commit.change.removed_folder_ids, commit.value.folder_ids);
    assert_eq!(commit.value.session_ids.len(), 3);
    assert_eq!(
        commit
            .value
            .session_ids
            .iter()
            .map(String::as_str)
            .collect::<HashSet<_>>(),
        HashSet::from([
            in_root.summary.id.as_str(),
            in_child.summary.id.as_str(),
            in_grand.summary.id.as_str()
        ])
    );
    let mut sorted_session_ids = commit.value.session_ids.clone();
    sorted_session_ids.sort();
    let mut change_session_ids = commit.change.removed_session_ids.clone();
    change_session_ids.sort();
    assert_eq!(change_session_ids, sorted_session_ids);
    assert_eq!(commit.value.sessions, details_before);
    assert!(commit.change.upserted_sessions.is_empty());
    assert!(commit.change.upserted_folders.is_empty());
    assert!(commit.change.removed_tag_ids.is_empty());

    // 只影响子树：Other、其他会话与其标签关联、根级会话都完好。
    let after = library.snapshot().unwrap();
    assert_eq!(after.sequence, commit.change.sequence);
    assert_eq!(after.folders.len(), 1);
    assert_eq!(after.folders[0].id, other.id);
    assert_eq!(after.sessions.len(), 2);
    assert!(after
        .sessions
        .iter()
        .all(|summary| { summary.id == in_other.summary.id || summary.id == at_root.summary.id }));
    let other_summary = after
        .sessions
        .iter()
        .find(|s| s.id == in_other.summary.id)
        .unwrap();
    assert_eq!(other_summary.folder_id.as_deref(), Some(other.id.as_str()));
    assert_eq!(other_summary.tag_ids, vec![tag.id.clone()]);
    assert_eq!(other_summary.revision, 1);
    assert_eq!(after.tags, vec![tag.clone()]);
    assert_eq!(
        after
            .sessions
            .iter()
            .find(|s| s.id == at_root.summary.id)
            .unwrap()
            .tag_ids
            .len(),
        0
    );

    // 被删会话不可再读，也不会因为旧修订写入而复活；旧标签仍存在。
    for detail in [&in_root, &in_child, &in_grand] {
        let id = detail.summary.id.as_str();
        assert_code(
            &library.get_session(id).unwrap_err(),
            "session_library_not_found",
        );
        assert_code(
            &library.get_definition(id).unwrap_err(),
            "session_library_not_found",
        );
        assert_code(
            &library
                .update_session_config(config_update(id, 1, "zombie"))
                .unwrap_err(),
            "session_library_not_found",
        );
        assert_code(
            &library
                .update_definition(id, 1, json!({"zombie": true}))
                .unwrap_err(),
            "session_library_not_found",
        );
    }
    assert_eq!(
        after.tags.len(),
        1,
        "tags are never deleted by folder deletion"
    );
    assert_eq!(library.snapshot().unwrap(), after);

    // 再次递归删除同一文件夹：not_found，不增加序列、不改动数据。
    assert_code(
        &library.delete_folder(&root.id, true).unwrap_err(),
        "session_library_not_found",
    );
    assert_eq!(library.snapshot().unwrap(), after);
}

// ---------------------------------------------------------------------------
// 标签
// ---------------------------------------------------------------------------

#[test]
fn tags_are_deduplicated_renamed_and_deleted_without_touching_sessions() {
    let (_dir, _db, _legacy, library) = new_library();
    let s1 = create_named(&library, "One");
    let s2 = create_named(&library, "Two");
    let s1_id = s1.summary.id.as_str().to_string();
    let s2_id = s2.summary.id.as_str().to_string();

    let prod = library.create_tag("  Prod  ").unwrap();
    assert_eq!(prod.value.name, "Prod");
    assert_eq!(prod.change.kind, "tag_created");
    assert_eq!(prod.change.upserted_tags, vec![prod.value.clone()]);
    assert_eq!(prod.change.sequence, 3);
    // 大小写不敏感唯一。
    assert_code(
        &library.create_tag("prod").unwrap_err(),
        "session_library_tag_conflict",
    );
    assert_code(
        &library.create_tag("  PROD  ").unwrap_err(),
        "session_library_tag_conflict",
    );
    assert_code(
        &library.create_tag("   ").unwrap_err(),
        "session_library_invalid",
    );
    let dev = library.create_tag("Dev").unwrap().value;
    assert_ne!(prod.value.id, dev.id);
    let snapshot_before = library.snapshot().unwrap();
    assert_eq!(
        sorted_names(&snapshot_before.tags),
        vec!["Dev".to_string(), "Prod".to_string()]
    );
    assert_eq!(snapshot_before.tags.len(), 2);

    // 重命名冲突 / 缺失 / 空名。
    assert_code(
        &library.rename_tag(&dev.id, "PROD").unwrap_err(),
        "session_library_tag_conflict",
    );
    assert_code(
        &library.rename_tag("missing-tag", "X").unwrap_err(),
        "session_library_not_found",
    );
    assert_code(
        &library.rename_tag(&dev.id, "   ").unwrap_err(),
        "session_library_invalid",
    );
    let renamed = library.rename_tag(&dev.id, "  Development  ").unwrap();
    assert_eq!(renamed.value.name, "Development");
    assert_eq!(renamed.value.id, dev.id);
    assert_eq!(renamed.value.created_at, dev.created_at);
    assert_eq!(renamed.change.kind, "tag_renamed");
    assert_eq!(renamed.change.upserted_tags, vec![renamed.value.clone()]);
    assert_eq!(renamed.change.sequence, snapshot_before.sequence + 1);
    let after_rename = library.snapshot().unwrap();
    assert_eq!(after_rename.sequence, renamed.change.sequence);
    assert_eq!(
        sorted_names(&after_rename.tags),
        vec!["Development".to_string(), "Prod".to_string()]
    );
    assert_eq!(after_rename.sessions, snapshot_before.sessions);

    // 关联：s1 同时带两个标签（名称大小写不敏感匹配已有标签，不新建）；s2 带 prod。
    let attached = library
        .set_session_tags(&s1_id, &["Prod".to_string(), "development".to_string()])
        .unwrap();
    assert_eq!(attached.value.tag_ids.len(), 2);
    assert!(attached.change.upserted_tags.is_empty());
    library
        .set_session_tags(&s2_id, &["prod".to_string()])
        .unwrap();

    // 仅改自身大小写允许。
    let recased = library.rename_tag(&prod.value.id, "PROD").unwrap();
    assert_eq!(recased.value.name, "PROD");
    assert_eq!(recased.value.id, prod.value.id);
    // 其它标签重命名为已存在名称 -> 冲突，且不会改变名字。
    assert_code(
        &library
            .rename_tag(&prod.value.id, "development")
            .unwrap_err(),
        "session_library_tag_conflict",
    );
    assert_eq!(
        library
            .snapshot()
            .unwrap()
            .tags
            .iter()
            .find(|tag| tag.id == prod.value.id)
            .unwrap()
            .name,
        "PROD"
    );

    // 删除标签：只解除关联；会话、其它标签与配置修订不受影响；变更列出受影响会话。
    let before_delete = library.snapshot().unwrap();
    let deleted = library.delete_tag(&prod.value.id).unwrap();
    assert_eq!(
        deleted.value.as_ref().map(|tag| tag.name.as_str()),
        Some("PROD")
    );
    assert_eq!(deleted.change.sequence, before_delete.sequence + 1);
    assert_eq!(deleted.change.kind, "tag_deleted");
    assert_eq!(deleted.change.removed_tag_ids, vec![prod.value.id.clone()]);
    assert_eq!(deleted.change.upserted_sessions.len(), 2);
    let affected_ids: HashSet<&str> = deleted
        .change
        .upserted_sessions
        .iter()
        .map(|summary| summary.id.as_str())
        .collect();
    assert_eq!(
        affected_ids,
        HashSet::from([s1_id.as_str(), s2_id.as_str()])
    );

    let after = library.snapshot().unwrap();
    assert_eq!(after.sequence, deleted.change.sequence);
    assert_eq!(after.tags.len(), 1);
    assert_eq!(after.tags[0].id, dev.id);
    assert_eq!(after.tags[0].name, "Development");
    assert_eq!(after.sessions.len(), 2);
    for summary in &after.sessions {
        if summary.id == s1.summary.id {
            // s1 同时带有 Prod 与 Development：删除 Prod 只解除 Prod 关联。
            assert_eq!(summary.tag_ids, vec![dev.id.clone()]);
        } else {
            // s2 只带 Prod：删除后不再有任何标签。
            assert!(summary.tag_ids.is_empty());
        }
        assert_eq!(summary.revision, 1);
    }
    assert_eq!(
        library.get_session(&s1_id).unwrap().summary.tag_ids,
        vec![dev.id.clone()]
    );
    assert_eq!(
        library.get_session(&s2_id).unwrap().summary.tag_ids,
        Vec::<String>::new()
    );
    // 删标签不删会话：既有会话仍可用其修订提交。
    assert_eq!(
        library
            .update_session_config(config_update(&s1_id, 1, "One renamed"))
            .unwrap()
            .value
            .summary
            .revision,
        2
    );

    // 删除不存在的标签：空操作，不增序列。
    let current = library.snapshot().unwrap();
    let noop = library.delete_tag("missing-tag").unwrap();
    assert!(noop.value.is_none());
    assert!(noop.change.removed_tag_ids.is_empty());
    assert!(noop.change.upserted_sessions.is_empty());
    assert_eq!(noop.change.sequence, current.sequence);
    assert_eq!(library.snapshot().unwrap(), current);
    // 存活的标签仍占用大小写不敏感名称。
    assert_code(
        &library.create_tag("DEVELOPMENT").unwrap_err(),
        "session_library_tag_conflict",
    );
}

// ---------------------------------------------------------------------------
// 复制（D47）
// ---------------------------------------------------------------------------

#[test]
fn duplicate_session_gets_new_identity_and_copies_the_declared_projection() {
    let (_dir, _db, _legacy, library) = new_library();
    let folder = library.create_folder("Work", None).unwrap().value;
    let mut input = base_input("Source");
    input.endpoint = "ssh://example".to_string();
    input.params = json!({
        "host": "example",
        "password": "pw",
        "nested": {
            "private_key": "KEYDATA",
            "token": "tok",
            "keep": "ok",
            "credential_account": "acct",
            "items": [{"api_key": "k", "x": 1}, {"secret": "s", "y": 2}]
        },
        "credential_account": "acct",
        "passphrase": "phrase",
        "passWord": "camelcase-pw",
        "normal": "value"
    });
    input.options = SessionOptions {
        favorite: true,
        folder_id: Some(folder.id.clone()),
        tag_names: vec!["Prod".to_string()],
        ..SessionOptions::default()
    };
    let source = library.create_session(input).unwrap().value;
    let source_id = source.summary.id.as_str().to_string();
    library
        .update_definition(&source_id, 1, json!({"watch": [{"reg": 1}]}))
        .unwrap();
    library.mark_session_used(&source_id).unwrap();
    library.mark_session_used(&source_id).unwrap();
    let source_before = library.get_session(&source_id).unwrap();

    let before = library.snapshot().unwrap();
    // The application layer passes the plugin-declared reusable projection. The kernel copies
    // that projection verbatim and never guesses which raw fields are secret.
    let projected_params = json!({
        "host": "example",
        "nested": { "keep": "ok", "items": [{"x": 1}, {"y": 2}] },
        "normal": "value"
    });
    let commit = library
        .duplicate_session(
            &source_id,
            Some(DuplicateOptions {
                params_override: Some(projected_params.clone()),
                ..DuplicateOptions::default()
            }),
        )
        .unwrap();
    let copy = &commit.value;
    assert_eq!(commit.change.kind, "session_duplicated");
    assert_eq!(commit.change.sequence, before.sequence + 1);
    assert_eq!(commit.change.upserted_sessions, vec![copy.summary.clone()]);
    assert!(commit.change.upserted_tags.is_empty());

    // 新身份 + 新生命周期字段；配置、定义与标签沿用；历史/收藏不复制。
    assert_ne!(copy.summary.id, source.summary.id);
    assert_eq!(copy.summary.name, "Source (copy)");
    assert_eq!(copy.summary.plugin_id, "serial");
    assert_eq!(copy.summary.endpoint, "ssh://example");
    assert_eq!(copy.summary.folder_id.as_deref(), Some(folder.id.as_str()));
    assert!(!copy.summary.favorite, "favorite is not copied by default");
    assert_eq!(copy.summary.tag_ids, source.summary.tag_ids);
    assert_eq!(copy.summary.tag_ids.len(), 1);
    assert_eq!(copy.summary.last_used_at, None);
    assert_eq!(copy.summary.use_count, 0);
    assert_eq!(copy.summary.revision, 1);
    assert_eq!(copy.summary.definition_revision, 1);
    assert_eq!(copy.summary.target_digest, source.summary.target_digest);
    assert_eq!(
        copy.summary.transfer_enabled,
        source.summary.transfer_enabled
    );
    assert_eq!(
        copy.summary.transfer_protocol,
        source.summary.transfer_protocol
    );
    assert_eq!(
        copy.summary.send_bar_enabled,
        source.summary.send_bar_enabled
    );
    assert!(copy.summary.created_at >= source.summary.created_at);
    assert_eq!(
        library.get_definition(copy.summary.id.as_str()).unwrap(),
        DefinitionRecord {
            revision: 1,
            definition: json!({"watch": [{"reg": 1}]})
        }
    );

    // 显式敏感/凭据键被递归移除（任意大小写/分隔写法）；普通参数保留。
    let params = &copy.params;
    assert_eq!(params["host"], "example");
    assert_eq!(params["normal"], "value");
    assert_eq!(params["nested"]["keep"], "ok");
    assert_eq!(params["nested"]["items"][0]["x"], 1);
    assert_eq!(params["nested"]["items"][1]["y"], 2);
    for key in ["password", "credential_account", "passphrase", "passWord"] {
        assert!(
            params.get(key).is_none(),
            "top-level {key} should be stripped"
        );
    }
    for key in [
        "private_key",
        "token",
        "credential_account",
        "secret",
        "api_key",
    ] {
        assert!(
            params["nested"].get(key).is_none(),
            "nested {key} should be stripped"
        );
    }
    assert!(params["nested"]["items"][0].get("api_key").is_none());
    assert!(params["nested"]["items"][1].get("secret").is_none());
    let serialized_params = serde_json::to_string(params).unwrap();
    assert!(!serialized_params.contains("KEYDATA"));
    assert!(!serialized_params.contains("camelcase-pw"));
    assert!(!serialized_params.contains("\"password\""));
    assert!(!serialized_params.contains("\"token\""));

    // 源资产及其历史、定义、收藏、标签完全不变。
    assert_eq!(library.get_session(&source_id).unwrap(), source_before);
    let after = library.snapshot().unwrap();
    assert_eq!(after.sessions.len(), 2);
    let source_summary = after
        .sessions
        .iter()
        .find(|summary| summary.id == source.summary.id)
        .unwrap();
    assert_eq!(source_summary.use_count, 2);
    assert_eq!(source_summary.revision, 1);
    assert_eq!(source_summary.definition_revision, 2);
    assert!(source_summary.favorite);
    assert_eq!(
        after
            .sessions
            .iter()
            .find(|summary| summary.id == copy.summary.id)
            .unwrap()
            .use_count,
        0
    );

    // 显式选项：新名称、放根目录、不沿用标签、覆盖定义。
    let custom = library
        .duplicate_session(
            &source_id,
            DuplicateOptions {
                name: Some("  Custom copy  ".to_string()),
                to_root: true,
                inherit_tags: false,
                definition_override: Some(json!({"override": true})),
                params_override: Some(projected_params.clone()),
                ..DuplicateOptions::default()
            },
        )
        .unwrap();
    assert_eq!(custom.value.summary.name, "Custom copy");
    assert_eq!(custom.value.summary.folder_id, None);
    assert!(custom.value.summary.tag_ids.is_empty());
    assert!(!custom.value.summary.favorite);
    assert_eq!(custom.value.summary.definition_revision, 1);
    assert_eq!(custom.value.params, copy.params);
    assert_eq!(
        library
            .get_definition(custom.value.summary.id.as_str())
            .unwrap(),
        DefinitionRecord {
            revision: 1,
            definition: json!({"override": true})
        }
    );

    // 指定目标文件夹 + 沿用收藏。
    let elsewhere = library.create_folder("Elsewhere", None).unwrap().value;
    let inherited = library
        .duplicate_session(
            &source_id,
            DuplicateOptions {
                folder_id: Some(elsewhere.id.clone()),
                inherit_favorite: true,
                ..DuplicateOptions::default()
            },
        )
        .unwrap();
    assert_eq!(
        inherited.value.summary.folder_id.as_deref(),
        Some(elsewhere.id.as_str())
    );
    assert!(inherited.value.summary.favorite);
    assert_eq!(inherited.value.summary.tag_ids, source.summary.tag_ids);

    // 非法参数/引用都不写入数据。
    let before_errors = library.snapshot().unwrap();
    assert_code(
        &library
            .duplicate_session("missing-session", None)
            .unwrap_err(),
        "session_library_not_found",
    );
    assert_code(
        &library
            .duplicate_session(
                &source_id,
                DuplicateOptions {
                    name: Some("   ".to_string()),
                    ..DuplicateOptions::default()
                },
            )
            .unwrap_err(),
        "session_library_invalid",
    );
    assert_code(
        &library
            .duplicate_session(
                &source_id,
                DuplicateOptions {
                    folder_id: Some("missing-folder".to_string()),
                    ..DuplicateOptions::default()
                },
            )
            .unwrap_err(),
        "session_library_not_found",
    );
    assert_eq!(library.snapshot().unwrap(), before_errors);
}

#[test]
fn target_digest_is_a_pure_helper() {
    let digest = target_digest("serial", "COM3");
    assert_eq!(digest, target_digest(" serial ", " COM3 "));
    assert_eq!(digest.len(), 64);
    assert!(digest
        .chars()
        .all(|character| character.is_ascii_hexdigit() && !character.is_ascii_uppercase()));
    assert_ne!(digest, target_digest("serial", "COM4"));
    assert_ne!(digest, target_digest("tcp", "COM3"));
    // 长度前缀/域分隔避免拼接歧义。
    assert_ne!(target_digest("ab", "c"), target_digest("a", "bc"));
}

#[test]
fn target_digest_depends_on_endpoint_and_plugin_but_not_params() {
    let (_dir, _db, _legacy, library) = new_library();
    let mut first = base_input("Digest one");
    first.params = json!({"baud": 9600});
    let one = library.create_session(first).unwrap().value;
    let mut second = base_input("Digest two");
    second.params = json!({"baud": 19200, "extra": [1, 2, 3]});
    let two = library.create_session(second).unwrap().value;
    assert_eq!(one.summary.target_digest, two.summary.target_digest);
    let mut third = base_input("Digest three");
    third.endpoint = "COM4".to_string();
    let three = library.create_session(third).unwrap().value;
    assert_ne!(one.summary.target_digest, three.summary.target_digest);
    let mut fourth = base_input("Digest four");
    fourth.plugin_id = "tcp".to_string();
    let four = library.create_session(fourth).unwrap().value;
    assert_ne!(one.summary.target_digest, four.summary.target_digest);
}

// ---------------------------------------------------------------------------
// 并发与 10k 摘要
// ---------------------------------------------------------------------------

#[test]
fn library_is_send_sync_and_serializes_concurrent_readers_and_writers() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<SessionLibrary>();

    let (_dir, _db, _legacy, library) = new_library();
    let created = create_named(&library, "Shared");
    let id = created.summary.id.as_str().to_string();
    let library = Arc::new(library);
    let baseline = library.snapshot().unwrap();

    let writers = 8usize;
    let per_writer = 25usize;
    let writer_threads: Vec<_> = (0..writers)
        .map(|_| {
            let library = Arc::clone(&library);
            let id = id.clone();
            thread::spawn(move || {
                let mut sequences = Vec::with_capacity(per_writer);
                for _ in 0..per_writer {
                    sequences.push(library.mark_session_used(&id).unwrap().change.sequence);
                }
                sequences
            })
        })
        .collect();
    let reader_thread = {
        let library = Arc::clone(&library);
        thread::spawn(move || {
            for _ in 0..50 {
                let snapshot = library.snapshot().unwrap();
                assert_eq!(
                    snapshot.sessions.len(),
                    1,
                    "reader saw an inconsistent session count"
                );
                assert!(snapshot.sequence >= baseline.sequence);
                let summary = &snapshot.sessions[0];
                assert_eq!(summary.id, created.summary.id);
                assert_eq!(summary.revision, 1);
            }
            50
        })
    };

    let mut sequences: Vec<u64> = Vec::new();
    for handle in writer_threads {
        sequences.extend(handle.join().unwrap());
    }
    assert_eq!(reader_thread.join().unwrap(), 50);
    sequences.sort_unstable();
    sequences.dedup();
    assert_eq!(
        sequences.len(),
        writers * per_writer,
        "every committed write got a distinct sequence"
    );
    assert_eq!(
        *sequences.first().unwrap(),
        baseline.sequence + 1,
        "first commit continues the snapshot sequence"
    );
    assert_eq!(
        *sequences.last().unwrap(),
        baseline.sequence + (writers * per_writer) as u64
    );
    // 没有缺号：提交序列严格连续。
    for window in sequences.windows(2) {
        assert_eq!(window[1], window[0] + 1);
    }

    let snapshot = library.snapshot().unwrap();
    assert_eq!(
        snapshot.sequence,
        baseline.sequence + (writers * per_writer) as u64
    );
    assert_eq!(snapshot.sessions.len(), 41 - 40); // 只有初始会话，尚未并发创建
    assert_eq!(
        snapshot.sessions[0].use_count,
        (writers * per_writer) as u64
    );
    assert_eq!(
        snapshot.sessions[0].revision, 1,
        "mark_session_used must not bump config revision"
    );
    assert!(snapshot.sessions[0].last_used_at.is_some());

    // 并发新建：每个提交一个序列，40 个新 id 互不相同。
    let creators: Vec<_> = (0..4)
        .map(|worker| {
            let library = Arc::clone(&library);
            thread::spawn(move || {
                (0..10)
                    .map(|index| {
                        library
                            .create_session(base_input(&format!("Worker {worker}-{index}")))
                            .unwrap()
                            .value
                            .summary
                            .id
                            .as_str()
                            .to_string()
                    })
                    .collect::<Vec<_>>()
            })
        })
        .collect();
    let mut created_ids: HashSet<String> = HashSet::new();
    for handle in creators {
        for id in handle.join().unwrap() {
            assert!(
                created_ids.insert(id),
                "concurrent creates must mint unique ids"
            );
        }
    }
    assert_eq!(created_ids.len(), 40);
    let final_snapshot = library.snapshot().unwrap();
    assert_eq!(final_snapshot.sessions.len(), 41);
    assert_eq!(final_snapshot.sequence, snapshot.sequence + 40);
    assert!(final_snapshot
        .sessions
        .iter()
        .all(|summary| summary.revision == 1));
}

#[test]
fn ten_thousand_session_summaries_are_complete_and_param_free() {
    let (_dir, db, _legacy, library) = new_library();
    const SESSION_COUNT: usize = 10_000;
    const FOLDER_COUNT: usize = 100;
    const TAG_COUNT: usize = 200;
    const MARKER: &str = "TEN_K_PARAMS_MARKER_9f3a";

    // 用一个原生 SQLite 事务批量种入 10k 条（含 100 文件夹、200 标签、20k 标签关联）。
    let seed_started = Instant::now();
    {
        let mut conn = Connection::open(&db).unwrap();
        conn.busy_timeout(Duration::from_millis(SESSION_LIBRARY_BUSY_TIMEOUT_MS))
            .unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        let transaction = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        for index in 0..FOLDER_COUNT {
            let parent: Option<String> = if index > 10 && index % 10 != 0 {
                Some(format!("folder-{:04}", index / 10 * 10))
            } else {
                None
            };
            let created = 1_700_000_000_000i64 + index as i64;
            transaction
                .execute(
                    "INSERT INTO folders (id, name, name_key, parent_id, created_at, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        format!("folder-{index:04}"),
                        format!("Folder {index:04}"),
                        format!("folder {index:04}"),
                        parent,
                        created,
                        created
                    ],
                )
                .unwrap();
        }
        for index in 0..TAG_COUNT {
            transaction
                .execute(
                    "INSERT INTO tags (id, name, name_key, created_at) VALUES (?1, ?2, ?3, ?4)",
                    params![
                        format!("tag-{index:04}"),
                        format!("Tag {index:04}"),
                        format!("tag {index:04}"),
                        1_700_000_000_000i64 + index as i64
                    ],
                )
                .unwrap();
        }
        {
            let mut statement = transaction
                .prepare(
                    "INSERT INTO sessions (id, name, plugin_id, endpoint, params_json, folder_id, \
                     favorite, transfer_enabled, transfer_protocol, send_bar_enabled, created_at, \
                     updated_at, last_used_at, use_count, revision, definition_revision, \
                     definition_json, target_digest) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
                )
                .unwrap();
            for index in 0..SESSION_COUNT {
                let created = 1_700_000_000_000i64 + index as i64;
                let plugin_id = if index % 2 == 0 { "serial" } else { "tcp" };
                let endpoint = format!("endpoint-{index}");
                let digest = target_digest(plugin_id, &endpoint);
                statement
                    .execute(params![
                        format!("tenk-session-{index:05}"),
                        format!("Session {index:05}"),
                        plugin_id,
                        endpoint,
                        format!("{{\"marker\":\"{MARKER}\",\"index\":{index}}}"),
                        format!("folder-{:04}", index % FOLDER_COUNT),
                        (index % 7 == 0),
                        (index % 3 == 0),
                        if index % 5 == 0 { Some("sftp") } else { None },
                        (index % 11 == 0),
                        created,
                        created,
                        if index % 4 == 0 {
                            Some(created + 5)
                        } else {
                            None
                        },
                        (index % 13) as i64,
                        1i64,
                        1i64,
                        "null",
                        digest,
                    ])
                    .unwrap();
            }
        }
        {
            let mut statement = transaction
                .prepare("INSERT INTO session_tags (session_id, tag_id) VALUES (?1, ?2)")
                .unwrap();
            for index in 0..SESSION_COUNT {
                statement
                    .execute(params![
                        format!("tenk-session-{index:05}"),
                        format!("tag-{:04}", index % TAG_COUNT)
                    ])
                    .unwrap();
                statement
                    .execute(params![
                        format!("tenk-session-{index:05}"),
                        format!("tag-{:04}", (index * 7 + 3) % TAG_COUNT)
                    ])
                    .unwrap();
            }
        }
        transaction
            .execute("UPDATE meta SET value = 1 WHERE key = 'sequence'", [])
            .unwrap();
        transaction.commit().unwrap();
    }
    let seed_elapsed = seed_started.elapsed();

    // 公开摘要路径：加载全部 10k 摘要 + 文件夹 + 标签 + 标签关联，不读 params/definition。
    let read_started = Instant::now();
    let snapshot = library.snapshot().unwrap();
    let read_elapsed = read_started.elapsed();
    eprintln!(
        "[session_library] seeded {SESSION_COUNT} sessions in one transaction in {seed_elapsed:?}; snapshot() read all summaries in {read_elapsed:?}"
    );

    assert_eq!(snapshot.sequence, 1);
    assert_eq!(snapshot.sessions.len(), SESSION_COUNT);
    assert_eq!(snapshot.folders.len(), FOLDER_COUNT);
    assert_eq!(snapshot.tags.len(), TAG_COUNT);
    let mut seen_ids: HashSet<&str> = HashSet::new();
    for (index, summary) in snapshot.sessions.iter().enumerate() {
        // 读取顺序：created_at ASC, id ASC；种入时 created_at 严格递增。
        assert_eq!(summary.id.as_str(), format!("tenk-session-{index:05}"));
        assert!(
            seen_ids.insert(summary.id.as_str()),
            "duplicate id in snapshot"
        );
        assert_eq!(summary.name, format!("Session {index:05}"));
        assert_eq!(summary.tag_ids.len(), 2);
        assert_eq!(summary.revision, 1);
        assert_eq!(summary.definition_revision, 1);
        assert_eq!(summary.target_digest.len(), 64);
        let expected_folder = format!("folder-{:04}", index % FOLDER_COUNT);
        assert_eq!(summary.folder_id.as_deref(), Some(expected_folder.as_str()));
        assert_eq!(summary.favorite, index % 7 == 0);
        assert_eq!(summary.use_count, (index % 13) as u64);
        assert_eq!(summary.last_used_at.is_some(), index % 4 == 0);
    }
    let serialized = serde_json::to_string(&snapshot).unwrap();
    assert!(
        !serialized.contains(MARKER),
        "snapshot must never contain params values"
    );
    assert!(!serialized.contains("\"params\""));
    assert!(!serialized.contains("\"definition\""));
    assert!(!serialized.contains("TEN_K_PARAMS_MARKER"));

    // 按需详情/定义仍读取正确；摘要未因大库而丢字段。
    let detail = library.get_session("tenk-session-00042").unwrap();
    assert_eq!(detail.params["marker"], MARKER);
    assert_eq!(detail.params["index"], 42);
    assert_eq!(detail.summary.name, "Session 00042");
    assert_eq!(
        library.get_definition("tenk-session-00042").unwrap(),
        DefinitionRecord {
            revision: 1,
            definition: Value::Null
        }
    );

    // 大库上的单条写入仍只推进一个序列、不影响其它摘要；再次快照仍是 10k 条。
    let used = library.mark_session_used("tenk-session-00042").unwrap();
    assert_eq!(used.change.sequence, 2);
    // 种入时 use_count = index % 13 = 42 % 13 = 3；一次 mark 后为 4。
    assert_eq!(used.value.use_count, 4);
    assert_eq!(used.value.revision, 1);
    let after = library.snapshot().unwrap();
    assert_eq!(after.sequence, 2);
    assert_eq!(after.sessions.len(), SESSION_COUNT);
    let summary_42 = after
        .sessions
        .iter()
        .find(|summary| summary.id.as_str() == "tenk-session-00042")
        .unwrap();
    assert_eq!(summary_42.use_count, 4);
    assert_ne!(summary_42.last_used_at, None);

    // 另外记录按需详情读取耗时（仅日志，不设硬阈值）。
    let started = Instant::now();
    for index in (0..SESSION_COUNT).step_by(1000) {
        let detail = library
            .get_session(&format!("tenk-session-{index:05}"))
            .unwrap();
        assert_eq!(detail.params["index"], index);
    }
    eprintln!(
        "[session_library] 10 detail reads from 10k library took {:?}",
        started.elapsed()
    );
}

// ---------------------------------------------------------------------------
// 模板（D50）
// ---------------------------------------------------------------------------

#[test]
fn templates_are_saved_from_sessions_with_sensitive_params_stripped_and_can_be_deleted() {
    let (_dir, db, legacy, library) = new_library();
    let folder = library.create_folder("Work", None).unwrap().value;
    let mut input = base_input("Template source");
    input.endpoint = "ssh://example".to_string();
    input.params = json!({
        "host": "example",
        "password": "pw",
        "nested": {"private_key": "KEYDATA", "token": "tok", "keep": "ok"},
        "credential_account": "acct",
        "normal": "value"
    });
    input.options = SessionOptions {
        transfer_enabled: true,
        transfer_protocol: Some("sftp".to_string()),
        send_bar_enabled: true,
        favorite: true,
        folder_id: Some(folder.id.clone()),
        tag_names: vec!["tag".to_string()],
        definition: Some(json!({"initial": true})),
    };
    let source = library.create_session(input).unwrap().value;
    let source_id = source.summary.id.as_str().to_string();
    library
        .update_definition(&source_id, 1, json!({"watch": [{"addr": 1}]}))
        .unwrap();
    library.mark_session_used(&source_id).unwrap();
    let source_before = library.get_session(&source_id).unwrap();
    let before = library.snapshot().unwrap();
    assert!(library.list_templates().unwrap().is_empty());
    let projected_params = json!({
        "host": "example",
        "nested": { "keep": "ok" },
        "normal": "value"
    });
    let projected_definition = json!({"watch": [{"addr": 1}]});
    let save_template = |name: &str| {
        library.save_template_from_projection(
            name,
            TemplateSource {
                plugin_id: "serial".to_string(),
                endpoint: "ssh://example".to_string(),
                params: projected_params.clone(),
                definition: projected_definition.clone(),
                transfer_enabled: true,
                transfer_protocol: Some("sftp".to_string()),
                send_bar_enabled: true,
            },
        )
    };

    // 空名称 / 缺失会话都不创建模板、不推进序列。
    assert_code(
        &save_template("   ").unwrap_err(),
        "session_library_invalid",
    );
    assert_eq!(library.snapshot().unwrap(), before);
    assert!(library.list_templates().unwrap().is_empty());

    let saved = save_template("  SSH template  ").unwrap();
    let template = &saved.value;
    assert_eq!(template.name, "SSH template");
    assert_eq!(template.plugin_id, "serial");
    assert_eq!(template.endpoint, "ssh://example");
    assert!(template.transfer_enabled);
    assert_eq!(template.transfer_protocol.as_deref(), Some("sftp"));
    assert!(template.send_bar_enabled);
    assert_eq!(template.definition, json!({"watch": [{"addr": 1}]}));
    assert_eq!(template.created_at, template.updated_at);
    assert!(template.created_at >= source.summary.created_at);
    assert_eq!(template.id.len(), 36);
    assert_ne!(template.id, source_id);

    // 参数：敏感/凭据键递归移除，普通参数保留；不含任何秘密文本。
    assert_eq!(template.params["host"], "example");
    assert_eq!(template.params["normal"], "value");
    assert_eq!(template.params["nested"]["keep"], "ok");
    assert!(template.params.get("password").is_none());
    assert!(template.params.get("credential_account").is_none());
    assert!(template.params["nested"].get("private_key").is_none());
    assert!(template.params["nested"].get("token").is_none());
    let serialized = serde_json::to_string(template).unwrap();
    assert!(!serialized.contains("KEYDATA"));
    assert!(!serialized.contains("\"password\""));
    // 模板不携带会话身份、目录、标签、收藏、使用历史或修订。
    for key in [
        "sessionId",
        "folderId",
        "favorite",
        "tagIds",
        "lastUsedAt",
        "useCount",
        "revision",
    ] {
        assert!(
            !serialized.contains(&format!("\"{key}\"")),
            "template must not carry {key}"
        );
    }

    // 写模板也推进全局序列（空 LibraryChange 列表 + 新 sequence）；会话快照数据不变。
    assert_eq!(saved.change.kind, "template_created");
    assert_eq!(saved.change.sequence, before.sequence + 1);
    assert!(saved.change.upserted_sessions.is_empty());
    assert!(saved.change.removed_session_ids.is_empty());
    assert!(saved.change.upserted_folders.is_empty());
    assert!(saved.change.upserted_tags.is_empty());
    assert!(!saved.change.resync_required);
    let after = library.snapshot().unwrap();
    assert_eq!(after.sequence, saved.change.sequence);
    assert_eq!(after.sessions, before.sessions);
    assert_eq!(after.folders, before.folders);
    assert_eq!(after.tags, before.tags);
    // 独立模板读取：列表/详情；camelCase 序列化字段；源会话未被修改。
    assert_eq!(library.list_templates().unwrap(), vec![template.clone()]);
    assert_eq!(
        library.get_template(&template.id).unwrap(),
        template.clone()
    );
    let value = serde_json::to_value(template).unwrap();
    for key in [
        "id",
        "name",
        "pluginId",
        "endpoint",
        "params",
        "transferEnabled",
        "transferProtocol",
        "sendBarEnabled",
        "definition",
        "createdAt",
        "updatedAt",
    ] {
        assert!(
            value.get(key).is_some(),
            "TemplateRecord is missing camelCase key {key}"
        );
    }
    assert_eq!(library.get_session(&source_id).unwrap(), source_before);
    assert_code(
        &library.get_template("missing-template").unwrap_err(),
        "session_library_not_found",
    );

    // 允许同名模板；两个模板 id 不同，各自独立读取。
    let second = save_template("Second template").unwrap();
    assert_ne!(template.id, second.value.id);
    assert_eq!(second.change.sequence, after.sequence + 1);
    let templates = library.list_templates().unwrap();
    assert_eq!(templates.len(), 2);
    assert!(templates.iter().any(|item| item.id == template.id));
    assert!(templates.iter().any(|item| item.id == second.value.id));
    assert_eq!(
        library.get_template(&second.value.id).unwrap(),
        second.value
    );

    // 删除模板：序列 +1、空 upsert/removed 列表、value = Some(id)；其余模板不受影响。
    let before_delete = library.snapshot().unwrap();
    let deleted = library.delete_template(&template.id).unwrap();
    assert_eq!(deleted.value.as_deref(), Some(template.id.as_str()));
    assert_eq!(deleted.change.kind, "template_deleted");
    assert_eq!(deleted.change.sequence, before_delete.sequence + 1);
    assert!(deleted.change.upserted_sessions.is_empty());
    assert!(deleted.change.removed_session_ids.is_empty());
    assert!(deleted.change.removed_tag_ids.is_empty());
    assert_eq!(
        library.list_templates().unwrap(),
        vec![second.value.clone()]
    );
    assert_code(
        &library.get_template(&template.id).unwrap_err(),
        "session_library_not_found",
    );
    let after_delete = library.snapshot().unwrap();
    assert_eq!(after_delete.sequence, deleted.change.sequence);
    assert_eq!(after_delete.sessions, before_delete.sessions);
    assert_eq!(library.get_session(&source_id).unwrap(), source_before);

    // 删除不存在的模板：幂等空操作，不推进序列。
    let noop = library.delete_template(&template.id).unwrap();
    assert!(noop.value.is_none());
    assert_eq!(noop.change.kind, "template_deleted");
    assert_eq!(noop.change.sequence, after_delete.sequence);
    assert_eq!(library.snapshot().unwrap(), after_delete);

    // 删除第二个模板后列表为空；模板写入不改变会话库资产。
    let deleted_second = library.delete_template(&second.value.id).unwrap();
    assert_eq!(
        deleted_second.value.as_deref(),
        Some(second.value.id.as_str())
    );
    assert!(library.list_templates().unwrap().is_empty());
    let final_snapshot = library.snapshot().unwrap();
    assert_eq!(final_snapshot.sessions, before.sessions);
    assert_eq!(final_snapshot.folders, before.folders);
    assert_eq!(final_snapshot.tags, before.tags);
    assert_eq!(final_snapshot.sequence, deleted_second.change.sequence);

    // 模板持久化在重开后仍可读取（删除后为空）。
    drop(library);
    let (reopened, _) = SessionLibrary::open(&db, &legacy).unwrap();
    assert!(reopened.list_templates().unwrap().is_empty());
    assert_eq!(reopened.get_session(&source_id).unwrap(), source_before);
}

#[test]
fn rewriting_the_same_definition_is_a_sequence_preserving_noop() {
    let (_dir, _db, _legacy, library) = new_library();
    let created = create_named(&library, "Noop def");
    let id = created.summary.id.as_str().to_string();
    let first = library
        .update_definition(&id, 1, json!({"watch": [{"addr": 1}]}))
        .unwrap();
    assert_eq!(first.value.revision, 2);
    let before = library.snapshot().unwrap();
    let again = library
        .update_definition(&id, 2, json!({"watch": [{"addr": 1}]}))
        .unwrap();
    assert_eq!(again.value.revision, 2);
    assert_eq!(again.change.sequence, before.sequence);
    assert!(again.change.upserted_sessions.is_empty());
    assert_eq!(library.snapshot().unwrap(), before);
    // A different value still advances the independent revision and sequence.
    let changed = library
        .update_definition(&id, 2, json!({"watch": [{"addr": 2}]}))
        .unwrap();
    assert_eq!(changed.value.revision, 3);
    assert_eq!(changed.change.sequence, before.sequence + 1);
}

#[test]
fn batch_update_checked_pins_revisions_inside_the_write_transaction() {
    let (_dir, _db, _legacy, library) = new_library();
    let first = create_named(&library, "One");
    let second = create_named(&library, "Two");
    let first_id = first.summary.id.as_str().to_string();
    let second_id = second.summary.id.as_str().to_string();
    let before = library.snapshot().unwrap();
    let mut expected = HashMap::new();
    expected.insert(first_id.clone(), 1);
    expected.insert(second_id.clone(), 1);
    let patch = SessionPatch {
        favorite: Some(true),
        transfer_enabled: Some(true),
        ..SessionPatch::default()
    };
    let first_commit = library
        .batch_update_checked(&[first_id.clone(), second_id.clone()], &patch, &expected)
        .unwrap();
    assert_eq!(first_commit.value.len(), 2);
    let after_first = library.snapshot().unwrap();
    assert_eq!(after_first.sequence, before.sequence + 1);
    // Second batch pinned to the same revisions: conflict, no row mutated (favorite toggle back).
    let revert = SessionPatch {
        favorite: Some(false),
        transfer_enabled: Some(false),
        ..SessionPatch::default()
    };
    let err = library
        .batch_update_checked(&[second_id.clone(), first_id.clone()], &revert, &expected)
        .unwrap_err();
    assert_code(&err, "session_library_conflict");
    assert_eq!(library.snapshot().unwrap(), after_first);
}

#[test]
fn schema_fingerprint_rejects_dropped_indexes_and_foreign_key_orphans() {
    let dir = tempfile::tempdir().unwrap();
    let legacy = legacy_file(dir.path());
    let dropped_index = dir.path().join("dropped-index.sqlite3");
    write_raw_database(&dropped_index, |conn| {
        conn.execute_batch(SCHEMA_SQL).unwrap();
        stamp_library_identity(conn);
        conn.execute_batch("DROP INDEX sessions_folder_id_idx;")
            .unwrap();
    });
    let before = fs::read(&dropped_index).unwrap();
    let err = SessionLibrary::open(&dropped_index, &legacy).unwrap_err();
    assert_code(&err, "session_library_corrupt");
    assert!(err.detail().contains("schema differs"), "{}", err.detail());
    assert_eq!(fs::read(&dropped_index).unwrap(), before);

    let orphan = dir.path().join("orphan.sqlite3");
    write_raw_database(&orphan, |conn| {
        conn.execute_batch(SCHEMA_SQL).unwrap();
        stamp_library_identity(conn);
        conn.execute_batch(
            "PRAGMA foreign_keys = OFF; \
             INSERT INTO session_tags (session_id, tag_id) VALUES ('missing-session', 'missing-tag');",
        )
        .unwrap();
    });
    let before = fs::read(&orphan).unwrap();
    let err = SessionLibrary::open(&orphan, &legacy).unwrap_err();
    assert_code(&err, "session_library_corrupt");
    assert!(err.detail().contains("foreign key"), "{}", err.detail());
    assert_eq!(fs::read(&orphan).unwrap(), before);
}

#[test]
fn structural_schema_fingerprint_accepts_equivalent_ddl_and_rejects_constraint_tampering() {
    let dir = tempfile::tempdir().unwrap();
    let legacy = legacy_file(dir.path());

    // Same tables/columns/constraints/indexes/FKs, rewritten with different keyword case,
    // whitespace and no space before CHECK parentheses. Raw DDL text differs; the structural
    // fingerprint must still accept the database.
    let equivalent_sql = SCHEMA_SQL
        .replace("CREATE TABLE", "create   table")
        .replace("CREATE UNIQUE INDEX", "create unique index")
        .replace("CREATE INDEX", "create index")
        .replace("TEXT NOT NULL", "text    not null")
        .replace("INTEGER NOT NULL", "integer   not null")
        .replace("CHECK (", "check(")
        .replace("WHERE parent_id IS NULL", "where parent_id is null")
        .replace("WHERE parent_id IS NOT NULL", "where parent_id is not null");
    assert_ne!(equivalent_sql, SCHEMA_SQL);
    let equivalent = dir.path().join("equivalent.sqlite3");
    write_raw_database(&equivalent, |conn| {
        conn.execute_batch(&equivalent_sql).unwrap();
        stamp_library_identity(conn);
    });
    let (library, init) = SessionLibrary::open(&equivalent, &legacy).unwrap();
    assert_eq!(init.status, LibraryInitStatus::Opened);
    assert_eq!(library.snapshot().unwrap().sequence, 0);
    drop(library);

    // Same explicit index name/columns/unique+partial flags but a different partial predicate:
    // PRAGMA index_list alone cannot see this, so the predicate must be fingerprinted.
    let changed_predicate = dir.path().join("changed-predicate.sqlite3");
    write_raw_database(&changed_predicate, |conn| {
        conn.execute_batch(SCHEMA_SQL).unwrap();
        stamp_library_identity(conn);
        conn.execute_batch(
            "DROP INDEX folders_root_name_unique; \
             CREATE UNIQUE INDEX folders_root_name_unique ON folders(name_key) WHERE parent_id IS NOT NULL;",
        )
        .unwrap();
    });
    let before = fs::read(&changed_predicate).unwrap();
    let err = SessionLibrary::open(&changed_predicate, &legacy).unwrap_err();
    assert_code(&err, "session_library_corrupt");
    assert!(err.detail().contains("schema differs"), "{}", err.detail());
    assert!(
        err.detail()
            .contains("index folders_root_name_unique on folders differs"),
        "{}",
        err.detail()
    );
    assert_eq!(fs::read(&changed_predicate).unwrap(), before);

    // A rebuilt table that keeps every column and index but drops a CHECK constraint is reject.
    let dropped_check = dir.path().join("dropped-check.sqlite3");
    write_raw_database(&dropped_check, |conn| {
        conn.execute_batch(SCHEMA_SQL).unwrap();
        stamp_library_identity(conn);
        conn.execute_batch(
            "DROP TABLE tags; \
             CREATE TABLE tags (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, \
             name_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL CHECK (created_at >= 0));",
        )
        .unwrap();
    });
    let before = fs::read(&dropped_check).unwrap();
    let err = SessionLibrary::open(&dropped_check, &legacy).unwrap_err();
    assert_code(&err, "session_library_corrupt");
    assert!(err.detail().contains("schema differs"), "{}", err.detail());
    assert!(
        err.detail()
            .contains("check constraints differ on table tags"),
        "{}",
        err.detail()
    );
    assert_eq!(fs::read(&dropped_check).unwrap(), before);

    // `_` is a LIKE wildcard: an unexpected table named `sqlite` + one character + suffix is
    // valid SQLite (only the exact `sqlite_` prefix is reserved) and must not escape validation.
    let lookalike = dir.path().join("sqlite-lookalike.sqlite3");
    write_raw_database(&lookalike, |conn| {
        conn.execute_batch(SCHEMA_SQL).unwrap();
        stamp_library_identity(conn);
        conn.execute_batch("CREATE TABLE sqliteXevil (value TEXT NOT NULL);")
            .unwrap();
    });
    let before = fs::read(&lookalike).unwrap();
    let err = SessionLibrary::open(&lookalike, &legacy).unwrap_err();
    assert_code(&err, "session_library_corrupt");
    assert!(
        err.detail().contains("unexpected table sqliteXevil"),
        "{}",
        err.detail()
    );
    assert_eq!(fs::read(&lookalike).unwrap(), before);
}

#[test]
fn v1_database_migrates_to_v2_validates_and_reopens() {
    fn migrate_to_v2(transaction: &rusqlite::Transaction<'_>) -> rusqlite::Result<()> {
        transaction.execute_batch(
            "CREATE TABLE migration_probe (value TEXT NOT NULL); \
             INSERT INTO migration_probe (value) VALUES ('v2');",
        )
    }

    let (_dir, db, legacy, library) = new_library();
    let folder = library.create_folder("Work", None).unwrap().value;
    let mut input = base_input("Survivor");
    input.options.folder_id = Some(folder.id.clone());
    input.options.tag_names = vec!["keep".to_string()];
    input.options.definition = Some(json!({"format": "probe", "rows": [1]}));
    let created = library.create_session(input).unwrap().value;
    let created_id = created.summary.id.as_str().to_string();
    let before = library.snapshot().unwrap();
    let before_session = library.get_session(&created_id).unwrap();
    let before_definition = library.get_definition(&created_id).unwrap();
    drop(library);
    let raw = Connection::open(&db).unwrap();
    let v1_version: u32 = raw
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(v1_version, 1);
    drop(raw);

    // Test-only v2 target: the production schema version stays untouched; the migration chain,
    // structural validation and reopen path run exactly as a future v2 bump would.
    let v2_schema_sql =
        format!("{SCHEMA_SQL}\nCREATE TABLE migration_probe (value TEXT NOT NULL);");
    let steps: &[(u32, LibraryMigration)] = &[(2, migrate_to_v2)];
    let target = SchemaTarget {
        version: 2,
        schema_sql: &v2_schema_sql,
        migrations: steps,
    };
    let (migrated_open, init) = open_library_with_schema(&db, &legacy, &target).unwrap();
    let migrated = SessionLibrary {
        inner: Mutex::new(Some(migrated_open)),
    };
    assert_eq!(init.status, LibraryInitStatus::Opened);
    assert!(!init.legacy_present);
    let migrated_snapshot = migrated.snapshot().unwrap();
    assert_eq!(migrated_snapshot.sessions, before.sessions);
    assert_eq!(migrated_snapshot.folders, before.folders);
    assert_eq!(migrated_snapshot.tags, before.tags);
    assert_eq!(migrated.get_session(&created_id).unwrap(), before_session);
    assert_eq!(
        migrated.get_definition(&created_id).unwrap(),
        before_definition
    );
    let (user_version, probe, probe_count): (u32, String, i64) = {
        let guard = migrated.lock_inner().unwrap();
        let connection = &guard.as_ref().unwrap().connection;
        let version: u32 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        let probe: String = connection
            .query_row("SELECT value FROM migration_probe", [], |row| row.get(0))
            .unwrap();
        let count: i64 = connection
            .query_row("SELECT COUNT(*) FROM migration_probe", [], |row| row.get(0))
            .unwrap();
        (version, probe, count)
    };
    assert_eq!(user_version, 2);
    assert_eq!(probe, "v2");
    assert_eq!(probe_count, 1);

    // The pre-migration backup is a complete v1 snapshot and the only retained pre-migration file.
    let backups: Vec<PathBuf> = fs::read_dir(db.parent().unwrap().join("backups"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(backups.len(), 1, "one pre-migration backup: {backups:?}");
    assert!(backups[0]
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("sessions-pre-v1-"));
    {
        let backup = Connection::open(&backups[0]).unwrap();
        let backup_version: u32 = backup
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(backup_version, 1);
        let backup_probe: i64 = backup
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'migration_probe'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(backup_probe, 0);
        let backup_sessions: i64 = backup
            .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(backup_sessions, 1);
    }
    drop(migrated);

    // Reopen the migrated database through the same v2 target: validation passes, no migration
    // is replayed and data plus the single v2 probe row are intact.
    let (reopened_open, init) = open_library_with_schema(&db, &legacy, &target).unwrap();
    let reopened = SessionLibrary {
        inner: Mutex::new(Some(reopened_open)),
    };
    assert_eq!(init.status, LibraryInitStatus::Opened);
    assert_eq!(reopened.snapshot().unwrap(), migrated_snapshot);
    assert_eq!(
        reopened.get_session(&created_id).unwrap().summary.name,
        "Survivor"
    );
    assert_eq!(
        reopened.get_definition(&created_id).unwrap(),
        before_definition
    );
    let probe_count: i64 = {
        let guard = reopened.lock_inner().unwrap();
        guard
            .as_ref()
            .unwrap()
            .connection
            .query_row("SELECT COUNT(*) FROM migration_probe", [], |row| row.get(0))
            .unwrap()
    };
    assert_eq!(probe_count, 1, "reopen must not replay the v2 migration");
    let backups_after: usize = fs::read_dir(db.parent().unwrap().join("backups"))
        .unwrap()
        .count();
    assert_eq!(
        backups_after, 1,
        "reopen at the latest version must not create another backup"
    );
}

#[test]
fn atomic_import_rolls_back_everything_on_revision_conflict() {
    let (_dir, _db, _legacy, library) = new_library();
    let existing = create_named(&library, "Existing");
    let target_id = existing.summary.id.as_str().to_string();
    let before = library.snapshot().unwrap();
    let plan = ImportApplyPlan {
        folders: vec![ImportFolderSpec {
            archive_id: "f-new".into(),
            parent_archive_id: None,
            name: "Should not exist".into(),
        }],
        tags: vec![ImportTagSpec {
            archive_id: "t-new".into(),
            name: "should-not-exist".into(),
        }],
        sessions: vec![
            ImportSessionSpec {
                archive_id: "s-new".into(),
                decision: ImportSessionDecision::Create,
                name: "New".into(),
                plugin_id: "serial".into(),
                endpoint: "COM9".into(),
                params: json!({"baud": 9600}),
                transfer_enabled: false,
                transfer_protocol: None,
                send_bar_enabled: false,
                favorite: true,
                definition: Value::Null,
                folder_archive_id: Some("f-new".into()),
                tag_archive_ids: vec!["t-new".into()],
            },
            ImportSessionSpec {
                archive_id: target_id.clone(),
                decision: ImportSessionDecision::Replace {
                    target_id: target_id.clone(),
                    expected_revision: 99,
                    expected_definition_revision: 1,
                },
                name: "Conflict".into(),
                plugin_id: "serial".into(),
                endpoint: "COM1".into(),
                params: json!({"baud": 19200}),
                transfer_enabled: false,
                transfer_protocol: None,
                send_bar_enabled: false,
                favorite: false,
                definition: Value::Null,
                folder_archive_id: None,
                tag_archive_ids: Vec::new(),
            },
        ],
    };
    let err = library.apply_import(&plan).unwrap_err();
    assert_code(&err, "session_library_conflict");
    assert_eq!(
        library.snapshot().unwrap(),
        before,
        "folder, tag and created session must all roll back"
    );

    // With the pinned revision corrected, the entire plan commits once and reports the previous
    // detail so the application can retire old credentials after commit.
    let mut fixed = plan;
    if let ImportSessionDecision::Replace {
        expected_revision, ..
    } = &mut fixed.sessions[1].decision
    {
        *expected_revision = 1;
    }
    let commit = library.apply_import(&fixed).unwrap();
    assert_eq!(commit.change.sequence, before.sequence + 1);
    assert_eq!(commit.value.created.len(), 1);
    assert_eq!(commit.value.replaced, vec![target_id.clone()]);
    assert_eq!(commit.value.replaced_details.len(), 1);
    assert_eq!(
        commit.value.replaced_details[0].summary.id.as_str(),
        target_id
    );
    let after = library.snapshot().unwrap();
    assert_eq!(after.sessions.len(), 2);
    assert_eq!(after.folders.len(), 1);
    assert_eq!(after.tags.len(), 1);
    assert_eq!(
        library.get_session(&target_id).unwrap().summary.name,
        "Conflict"
    );

    // A plan containing only skips is a pure no-op (no sequence advance).
    let noop = ImportApplyPlan {
        folders: Vec::new(),
        tags: Vec::new(),
        sessions: vec![ImportSessionSpec {
            archive_id: "skip".into(),
            decision: ImportSessionDecision::Skip,
            name: String::new(),
            plugin_id: String::new(),
            endpoint: String::new(),
            params: Value::Null,
            transfer_enabled: false,
            transfer_protocol: None,
            send_bar_enabled: false,
            favorite: false,
            definition: Value::Null,
            folder_archive_id: None,
            tag_archive_ids: Vec::new(),
        }],
    };
    let skipped = library.apply_import(&noop).unwrap();
    assert_eq!(skipped.change.sequence, after.sequence);
    assert_eq!(skipped.value.skipped, vec!["skip".to_string()]);
    assert_eq!(library.snapshot().unwrap(), after);
}

#[test]
fn import_replace_is_same_plugin_content_only_and_pins_both_revisions() {
    let (_dir, _db, _legacy, library) = new_library();
    let folder = library.create_folder("Local folder", None).unwrap().value;
    let mut input = base_input("Local name");
    input.endpoint = "COM1".into();
    input.params = json!({"baud": 9600, "local": true});
    input.options.folder_id = Some(folder.id.clone());
    input.options.favorite = true;
    input.options.tag_names = vec!["local-tag".to_string()];
    input.options.definition = Some(json!({"local": 1}));
    let local = library.create_session(input).unwrap().value;
    let target_id = local.summary.id.as_str().to_string();
    // Bump only the definition revision: the config revision stays 1 while the definition is 2.
    library
        .update_definition(&target_id, 1, json!({"local": 2}))
        .unwrap();
    library.mark_session_used(&target_id).unwrap();
    let local_before = library.get_session(&target_id).unwrap();
    let local_tag_id = local_before.summary.tag_ids[0].clone();
    let before = library.snapshot().unwrap();
    assert_eq!(local_before.summary.revision, 1);
    assert_eq!(local_before.summary.definition_revision, 2);

    let mut create_spec = import_spec(
        "created-during-conflict",
        ImportSessionDecision::Create,
        "Created",
        "serial",
        "COM7",
        json!({"baud": 9600}),
        Value::Null,
    );
    create_spec.folder_archive_id = Some("archive-folder".into());
    create_spec.tag_archive_ids = vec!["archive-tag".into()];
    let mut stale_definition_plan = ImportApplyPlan {
        folders: vec![ImportFolderSpec {
            archive_id: "archive-folder".into(),
            parent_archive_id: None,
            name: "Archive folder".into(),
        }],
        tags: vec![ImportTagSpec {
            archive_id: "archive-tag".into(),
            name: "archive-tag".into(),
        }],
        sessions: vec![
            create_spec,
            ImportSessionSpec {
                archive_id: "archive-target".into(),
                decision: ImportSessionDecision::Replace {
                    target_id: target_id.clone(),
                    // Matches the current config revision, but the definition moved to 2.
                    expected_revision: 1,
                    expected_definition_revision: 1,
                },
                name: "Archive name".into(),
                plugin_id: "serial".into(),
                endpoint: "COM2".into(),
                params: json!({"baud": 19200}),
                transfer_enabled: true,
                transfer_protocol: Some("xmodem".into()),
                send_bar_enabled: true,
                favorite: false,
                definition: json!({"archive": 2}),
                folder_archive_id: Some("archive-folder".into()),
                tag_archive_ids: vec!["archive-tag".into()],
            },
        ],
    };
    let error = library.apply_import(&stale_definition_plan).unwrap_err();
    assert_code(&error, "session_library_conflict");
    assert!(
        error.detail().contains("definition revision conflict"),
        "{}",
        error.detail()
    );
    assert_eq!(
        library.snapshot().unwrap(),
        before,
        "a stale definition revision must roll back folders, tags, create and replace"
    );

    // Pin the previewed definition revision too: replace now changes only portable content.
    if let ImportSessionDecision::Replace {
        expected_definition_revision,
        ..
    } = &mut stale_definition_plan.sessions[1].decision
    {
        *expected_definition_revision = 2;
    }
    let valid_plan = stale_definition_plan;
    let commit = library.apply_import(&valid_plan).unwrap();
    assert_eq!(commit.change.sequence, before.sequence + 1);
    assert_eq!(commit.value.created.len(), 1);
    assert_eq!(commit.value.replaced, vec![target_id.clone()]);
    assert_eq!(commit.value.replaced_details.len(), 1);
    assert_eq!(commit.value.replaced_details[0], local_before);
    let replaced = library.get_session(&target_id).unwrap();
    assert_eq!(replaced.summary.name, "Archive name");
    assert_eq!(replaced.summary.plugin_id, "serial");
    assert_eq!(replaced.summary.endpoint, "COM2");
    assert_eq!(replaced.params, json!({"baud": 19200}));
    assert_eq!(
        replaced.summary.target_digest,
        target_digest("serial", "COM2")
    );
    assert!(replaced.summary.transfer_enabled);
    assert_eq!(
        replaced.summary.transfer_protocol.as_deref(),
        Some("xmodem")
    );
    assert!(replaced.summary.send_bar_enabled);
    // Local-only state survives even though the archive carried different values.
    assert!(replaced.summary.favorite);
    assert_eq!(
        replaced.summary.folder_id.as_deref(),
        Some(folder.id.as_str())
    );
    assert_eq!(replaced.summary.tag_ids, vec![local_tag_id.clone()]);
    assert_eq!(replaced.summary.created_at, local_before.summary.created_at);
    assert_eq!(
        replaced.summary.last_used_at,
        local_before.summary.last_used_at
    );
    assert_eq!(replaced.summary.use_count, local_before.summary.use_count);
    assert_eq!(replaced.summary.revision, 2);
    assert_eq!(replaced.summary.definition_revision, 3);
    let definition = library.get_definition(&target_id).unwrap();
    assert_eq!(definition.revision, 3);
    assert_eq!(definition.definition, json!({"archive": 2}));
    let after_valid = library.snapshot().unwrap();
    assert_eq!(after_valid.sessions.len(), 2);
    assert_eq!(after_valid.folders.len(), 2);
    assert_eq!(after_valid.tags.len(), 2);

    // A stale config revision is rejected even when the definition revision matches.
    let mut stale_config_plan = valid_plan.clone();
    if let ImportSessionDecision::Replace {
        expected_revision,
        expected_definition_revision,
        ..
    } = &mut stale_config_plan.sessions[1].decision
    {
        *expected_revision = 1;
        *expected_definition_revision = 3;
    }
    let error = library.apply_import(&stale_config_plan).unwrap_err();
    assert_code(&error, "session_library_conflict");
    assert!(
        error.detail().contains("config revision conflict"),
        "{}",
        error.detail()
    );
    assert_eq!(library.snapshot().unwrap(), after_valid);

    // Cross-plugin replace is refused; the local asset keeps its plugin and nothing is written.
    let mut wrong_plugin_plan = valid_plan.clone();
    if let ImportSessionDecision::Replace {
        expected_revision,
        expected_definition_revision,
        ..
    } = &mut wrong_plugin_plan.sessions[1].decision
    {
        *expected_revision = 2;
        *expected_definition_revision = 3;
    }
    wrong_plugin_plan.sessions[1].plugin_id = "ssh".into();
    let error = library.apply_import(&wrong_plugin_plan).unwrap_err();
    assert_code(&error, "session_library_invalid");
    assert!(
        error.detail().contains("cannot change plugin"),
        "{}",
        error.detail()
    );
    assert_eq!(library.snapshot().unwrap(), after_valid);
    assert_eq!(
        library.get_session(&target_id).unwrap().summary.plugin_id,
        "serial"
    );

    // Replacing the same target twice in one plan is refused before any write.
    let mut duplicate_plan = valid_plan.clone();
    if let ImportSessionDecision::Replace {
        expected_revision,
        expected_definition_revision,
        ..
    } = &mut duplicate_plan.sessions[1].decision
    {
        *expected_revision = 2;
        *expected_definition_revision = 3;
    }
    duplicate_plan
        .sessions
        .push(duplicate_plan.sessions[1].clone());
    let error = library.apply_import(&duplicate_plan).unwrap_err();
    assert_code(&error, "session_library_invalid");
    assert!(
        error.detail().contains("more than once"),
        "{}",
        error.detail()
    );
    assert_eq!(library.snapshot().unwrap(), after_valid);
}

#[test]
fn import_replace_ignores_archive_folder_and_tag_references() {
    let (_dir, _db, _legacy, library) = new_library();
    let folder = library.create_folder("Local folder", None).unwrap().value;
    let mut input = base_input("Local");
    input.options.folder_id = Some(folder.id.clone());
    input.options.tag_names = vec!["local-tag".to_string()];
    input.options.favorite = true;
    let local = library.create_session(input).unwrap().value;
    let target_id = local.summary.id.as_str().to_string();
    let local_tag_id = local.summary.tag_ids[0].clone();
    let before = library.snapshot().unwrap();
    let plan = ImportApplyPlan {
        folders: Vec::new(),
        tags: Vec::new(),
        sessions: vec![ImportSessionSpec {
            archive_id: "archive".into(),
            decision: ImportSessionDecision::Replace {
                target_id: target_id.clone(),
                expected_revision: 1,
                expected_definition_revision: 1,
            },
            name: "Renamed".into(),
            plugin_id: "serial".into(),
            endpoint: "COM3".into(),
            params: json!({"baud": 19200}),
            transfer_enabled: false,
            transfer_protocol: None,
            send_bar_enabled: false,
            favorite: false,
            definition: Value::Null,
            folder_archive_id: Some("archive-folder-not-planned".into()),
            tag_archive_ids: vec!["archive-tag-not-planned".into()],
        }],
    };
    let commit = library.apply_import(&plan).unwrap();
    assert_eq!(commit.value.replaced, vec![target_id.clone()]);
    assert!(commit.value.created.is_empty());
    let after = library.snapshot().unwrap();
    assert_eq!(after.folders, before.folders);
    assert_eq!(after.tags, before.tags);
    let replaced = library.get_session(&target_id).unwrap();
    assert_eq!(replaced.summary.name, "Renamed");
    assert_eq!(
        replaced.summary.folder_id.as_deref(),
        Some(folder.id.as_str())
    );
    assert_eq!(replaced.summary.tag_ids, vec![local_tag_id]);
    assert!(replaced.summary.favorite);
}

#[test]
fn reset_library_backs_up_first_then_clears_everything_atomically() {
    let (dir, _db, legacy, library) = new_library();
    let folder = library.create_folder("Keep in backup", None).unwrap().value;
    let mut input = base_input("Backed up asset");
    input.options.folder_id = Some(folder.id);
    input.options.tag_names = vec!["lab".into()];
    input.plugin_id = "serial".into();
    let created = library.create_session(input).unwrap().value;
    library
        .save_template_from_projection(
            "Template",
            TemplateSource {
                plugin_id: "serial".to_string(),
                endpoint: "COM3".to_string(),
                params: json!({"baud": 9600}),
                definition: Value::Null,
                transfer_enabled: false,
                transfer_protocol: None,
                send_bar_enabled: false,
            },
        )
        .unwrap();
    let before = library.snapshot().unwrap();
    let reset = library.reset_library().unwrap();
    assert!(reset.value.backup_path.exists());
    assert!(reset
        .value
        .backup_path
        .starts_with(dir.path().join("backups")));
    assert_eq!(reset.change.sequence, before.sequence + 1);
    assert_eq!(reset.change.kind, "library_reset");
    assert_eq!(reset.value.removed_sessions.len(), 1);
    assert_eq!(
        reset.value.removed_sessions[0].summary.id,
        created.summary.id
    );
    let after = library.snapshot().unwrap();
    assert_eq!(after.sequence, reset.change.sequence);
    assert!(after.sessions.is_empty());
    assert!(after.folders.is_empty());
    assert!(after.tags.is_empty());
    assert!(library.list_templates().unwrap().is_empty());

    // The backup is a complete, independently openable library snapshot with the old rows.
    let legacy_unused = dir.path().join("no-legacy.json");
    let (backup, _) = SessionLibrary::open(&reset.value.backup_path, &legacy_unused).unwrap();
    assert_eq!(backup.snapshot().unwrap().sessions.len(), 1);
    assert_eq!(backup.snapshot().unwrap().folders.len(), 1);
    assert_eq!(backup.snapshot().unwrap().tags.len(), 1);
    assert_eq!(backup.list_templates().unwrap().len(), 1);
    assert_eq!(legacy, dir.path().join("sessions.json"));
}

#[test]
fn forward_only_migration_chain_runs_steps_transactionally() {
    fn step_two(tx: &Transaction<'_>) -> rusqlite::Result<()> {
        tx.execute_batch(
            "CREATE TABLE migration_probe (value TEXT); INSERT INTO migration_probe VALUES ('v2');",
        )
    }
    fn step_three(tx: &Transaction<'_>) -> rusqlite::Result<()> {
        tx.execute_batch("INSERT INTO migration_probe VALUES ('v3');")
    }
    let steps: &[(u32, LibraryMigration)] = &[(2, step_two), (3, step_three)];
    assert_eq!(migration_target(1, steps), Some(3));
    assert_eq!(migration_target(1, &[(3, step_three)]), None);
    let mut conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE probe_source (x INTEGER);")
        .unwrap();
    let version = run_migrations(&mut conn, Path::new("<memory>"), 1, steps).unwrap();
    assert_eq!(version, 3);
    let stored: u32 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(stored, 3);
    let values: Vec<String> = conn
        .prepare("SELECT value FROM migration_probe ORDER BY rowid")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(values, vec!["v2".to_string(), "v3".to_string()]);
}

#[test]
fn labels_are_stored_in_the_shared_nfc_collapsed_space_canonical_form() {
    let (_dir, _db, _legacy, library) = new_library();
    // Decomposed e + combining acute, leading/trailing and repeated whitespace.
    let decomposed = "  Cafe\u{301}   Ops\tLab  ";
    let created = create_named(&library, decomposed);
    assert_eq!(created.summary.name, "Caf\u{e9} Ops Lab");
    let folder = library.create_folder(decomposed, None).unwrap().value;
    assert_eq!(folder.name, "Caf\u{e9} Ops Lab");
    let tag = library.create_tag(decomposed).unwrap().value;
    assert_eq!(tag.name, "Caf\u{e9} Ops Lab");
    // Case/whitespace/Unicode-equivalent duplicates are the same identity key.
    assert_code(
        &library
            .create_folder("CAF\u{c9}\u{a0}\u{2003}ops lab", None)
            .unwrap_err(),
        "session_library_folder_conflict",
    );
    assert_code(
        &library.create_tag("  cafe\u{301} ops   lab ").unwrap_err(),
        "session_library_tag_conflict",
    );
}

#[test]
fn tag_names_through_session_flows_are_stored_as_canonical_display_labels() {
    let (_dir, _db, _legacy, library) = new_library();
    let first = create_named(&library, "One");
    let second = create_named(&library, "Two");
    let decomposed = "  Cafe\u{301}   Ops\tLab  ";
    let canonical = "Caf\u{e9} Ops Lab";

    let mut input = base_input("Tagged on create");
    input.options.tag_names = vec![decomposed.to_string(), "cafe\u{301} ops lab".to_string()];
    let created = library.create_session(input).unwrap();
    assert_eq!(
        created.change.upserted_tags.len(),
        1,
        "Unicode/case/whitespace-equivalent tag names are one tag"
    );
    assert_eq!(created.change.upserted_tags[0].name, canonical);
    let created_tag_id = created.change.upserted_tags[0].id.clone();

    let attached = library
        .set_session_tags(
            first.summary.id.as_str(),
            &["  Field\u{a0}Ops  ".to_string(), "field ops".to_string()],
        )
        .unwrap();
    assert_eq!(attached.change.upserted_tags.len(), 1);
    assert_eq!(attached.change.upserted_tags[0].name, "Field Ops");
    assert_eq!(attached.value.tag_ids.len(), 1);

    let batch = library
        .batch_update(
            &[second.summary.id.as_str()],
            &SessionPatch {
                add_tags: vec![
                    "  Batch\t Cafe\u{301}  ".to_string(),
                    "batch cafe\u{301}".to_string(),
                ],
                ..SessionPatch::default()
            },
        )
        .unwrap();
    assert_eq!(batch.change.upserted_tags.len(), 1);
    assert_eq!(batch.change.upserted_tags[0].name, "Batch Caf\u{e9}");
    assert_eq!(batch.value[0].tag_ids.len(), 1);

    // Existing tags are matched by canonical key; no decomposed duplicate is created.
    let relinked = library
        .set_session_tags(
            first.summary.id.as_str(),
            &["  cafe\u{301}   OPS\tlab ".to_string()],
        )
        .unwrap();
    assert!(relinked.change.upserted_tags.is_empty());
    assert_eq!(relinked.value.tag_ids, vec![created_tag_id]);

    let snapshot = library.snapshot().unwrap();
    assert_eq!(
        sorted_names(&snapshot.tags),
        vec![
            "Batch Caf\u{e9}".to_string(),
            "Caf\u{e9} Ops Lab".to_string(),
            "Field Ops".to_string(),
        ]
    );
}

#[test]
fn upsert_tag_stores_canonical_display_name_even_for_direct_raw_names() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(SCHEMA_SQL).unwrap();
    let path = Path::new("<memory>");
    let raw = "  Cafe\u{301}   Tag  ";
    let canonical = "Caf\u{e9} Tag";
    let (tag_id, created) = upsert_tag(&conn, path, &name_key(raw), raw, 77).unwrap();
    let created = created.expect("new tag");
    assert_eq!(created.name, canonical);
    assert_eq!(created.created_at, 77);
    let stored: (String, String) = conn
        .query_row(
            "SELECT name, name_key FROM tags WHERE id = ?1",
            [tag_id.as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(stored.0, canonical);
    assert_eq!(stored.1, name_key(canonical));

    let (same_id, created_again) = upsert_tag(
        &conn,
        path,
        &name_key("CAF\u{c9} TAG"),
        "  caf\u{c9}   tag ",
        99,
    )
    .unwrap();
    assert_eq!(same_id, tag_id);
    assert!(created_again.is_none());
    let count: u64 = conn
        .query_row("SELECT COUNT(*) FROM tags", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
}

#[test]
fn export_snapshot_reads_catalog_details_and_definitions_from_one_transaction() {
    let (_dir, _db, _legacy, library) = new_library();
    let library = Arc::new(library);
    let mut input = base_input("v0");
    input.params = json!({"n": 0});
    input.options.definition = Some(json!({"n": 0}));
    let target_id = library.create_session(input).unwrap().value.summary.id;
    let target_id = target_id.as_str().to_string();

    let writer_library = Arc::clone(&library);
    let writer_target = target_id.clone();
    let writer_done = Arc::new(AtomicBool::new(false));
    let writer_done_flag = Arc::clone(&writer_done);
    let writer = thread::spawn(move || {
        for n in 1..=160u64 {
            let commit = writer_library
                .apply_import(&ImportApplyPlan {
                    folders: Vec::new(),
                    tags: Vec::new(),
                    sessions: vec![ImportSessionSpec {
                        archive_id: "writer".into(),
                        decision: ImportSessionDecision::Replace {
                            target_id: writer_target.clone(),
                            expected_revision: n,
                            expected_definition_revision: n,
                        },
                        name: format!("v{n}"),
                        plugin_id: "serial".into(),
                        endpoint: "COM3".into(),
                        params: json!({"n": n}),
                        transfer_enabled: false,
                        transfer_protocol: None,
                        send_bar_enabled: false,
                        favorite: false,
                        definition: json!({"n": n}),
                        folder_archive_id: None,
                        tag_archive_ids: Vec::new(),
                    }],
                })
                .unwrap();
            assert_eq!(commit.value.replaced, vec![writer_target.clone()]);
        }
        writer_done_flag.store(true, Ordering::Release);
    });

    let mut observations = 0usize;
    loop {
        let export = library.export_snapshot().unwrap();
        let record = export
            .sessions
            .iter()
            .find(|record| record.detail.summary.id.as_str() == target_id)
            .expect("exported session record");
        let name_n: u64 = record
            .detail
            .summary
            .name
            .strip_prefix('v')
            .expect("name carries generation")
            .parse()
            .unwrap();
        let params_n = record.detail.params["n"].as_u64().unwrap();
        let definition_n = record.definition.definition["n"].as_u64().unwrap();
        assert_eq!(
            name_n, params_n,
            "summary name and detail params from one commit"
        );
        assert_eq!(
            name_n, definition_n,
            "detail and definition must come from one commit"
        );
        assert_eq!(
            record.detail.summary.revision,
            name_n + 1,
            "catalog sequence and row revisions agree"
        );
        assert_eq!(
            record.detail.summary.definition_revision,
            name_n + 1,
            "definition revision advances with the replaced definition"
        );
        let catalog = export
            .snapshot
            .sessions
            .iter()
            .find(|summary| summary.id.as_str() == target_id)
            .expect("catalog summary");
        assert_eq!(catalog, &record.detail.summary);
        observations += 1;
        if writer_done.load(Ordering::Acquire) {
            break;
        }
        assert!(
            observations < 100_000,
            "writer failed to finish while export reader kept observing"
        );
    }
    writer.join().unwrap();
    assert!(observations > 0);
    let final_export = library.export_snapshot().unwrap();
    let final_record = final_export
        .sessions
        .iter()
        .find(|record| record.detail.summary.id.as_str() == target_id)
        .unwrap();
    assert_eq!(final_record.detail.summary.name, "v160");
    assert_eq!(final_record.detail.params, json!({"n": 160}));
    assert_eq!(final_record.definition.definition, json!({"n": 160}));
    assert_eq!(final_export.snapshot.sessions.len(), 1);
}

#[cfg(debug_assertions)]
#[test]
fn e2e_seed_is_deterministic_idempotent_and_requires_an_empty_or_matching_library() {
    let (_dir, _db, _legacy, library) = new_library();
    let first = library.seed_e2e_benchmark_library(25).unwrap();
    assert_eq!(first.value, 25);
    let snapshot = library.snapshot().unwrap();
    assert_eq!(snapshot.sessions.len(), 25);
    assert_eq!(snapshot.folders.len(), 100);
    assert_eq!(snapshot.tags.len(), 50);
    assert_eq!(snapshot.sessions[0].name, "Bench Asset 00000");
    assert_eq!(snapshot.sessions[24].name, "Bench Asset 00024");
    let second = library.seed_e2e_benchmark_library(25).unwrap();
    assert_eq!(second.change.sequence, snapshot.sequence);
    assert_eq!(library.snapshot().unwrap(), snapshot);
    // A non-empty library with a different asset count is never overwritten by the fixture.
    let err = library.seed_e2e_benchmark_library(26).unwrap_err();
    assert_code(&err, "session_library_conflict");
    assert_eq!(library.snapshot().unwrap(), snapshot);
}
