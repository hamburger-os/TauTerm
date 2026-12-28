//! 持久化配置存储
//!
//! 为非敏感的应用设置与工程资产索引提供命名空间 KV 存储。
//! 磁盘格式带显式版本；凭据不得进入本存储。

use crate::kernel::persistence::atomic_write;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};

const CONFIG_STORE_VERSION: u32 = 1;

#[derive(Debug, Serialize, Deserialize)]
struct PersistedConfigStore {
    version: u32,
    namespaces: HashMap<String, HashMap<String, serde_json::Value>>,
}

type ConfigNamespaces = HashMap<String, HashMap<String, serde_json::Value>>;
type LoadedConfigFile = (ConfigNamespaces, Option<PathBuf>);

/// Outcome of binding the on-disk settings file.
///
/// A missing file is a normal first run. Unreadable or unsupported content is copied to a
/// non-overwriting quarantine path before the empty in-memory store can later overwrite it; a
/// byte-identical quarantine from an earlier launch is reused; the startup layer turns that into
/// a Degraded health item instead of a silent settings loss.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigStoreLoadReport {
    pub quarantined_path: Option<PathBuf>,
}

/// 非敏感配置的进程级权威存储。
///
/// `configure_persistence()` 在 Tauri setup 阶段绑定 app config 目录并加载磁盘快照；
/// 之后 `set()` / `delete()` 会同步持久化。安全凭据始终由 CredentialStore 管理。
pub struct ConfigStore {
    data: RwLock<HashMap<String, HashMap<String, serde_json::Value>>>,
    persistence_path: RwLock<Option<PathBuf>>,
    mutation_lock: Mutex<()>,
}

impl ConfigStore {
    pub fn new() -> Self {
        Self {
            data: RwLock::new(HashMap::new()),
            persistence_path: RwLock::new(None),
            mutation_lock: Mutex::new(()),
        }
    }

    /// 绑定磁盘文件并加载当前版本配置。
    ///
    /// 不保留旧格式兼容，但绝不静默丢弃用户现场：损坏或版本不匹配的文件会先复制到
    /// 同目录下的隔离备份，再从空配置开始，调用方据此记录 Degraded 启动健康项。
    /// 无效 UTF-8 属于损坏内容而非读取 I/O 失败；读取的是原始字节，解码失败同样进入隔离。
    pub fn configure_persistence(
        &self,
        path: PathBuf,
    ) -> Result<ConfigStoreLoadReport, ConfigStoreError> {
        let _mutation = self
            .mutation_lock
            .lock()
            .map_err(|_| ConfigStoreError::LockError)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(ConfigStoreError::Io)?;
        }

        let (loaded, quarantined_path) = Self::load_file(&path)?;
        {
            let mut data = self.data.write().map_err(|_| ConfigStoreError::LockError)?;
            *data = loaded;
        }
        {
            let mut persisted = self
                .persistence_path
                .write()
                .map_err(|_| ConfigStoreError::LockError)?;
            *persisted = Some(path);
        }
        Ok(ConfigStoreLoadReport { quarantined_path })
    }

    fn load_file(path: &Path) -> Result<LoadedConfigFile, ConfigStoreError> {
        if !path.exists() {
            return Ok((HashMap::new(), None));
        }
        // Read bytes, not a String: invalid UTF-8 is corrupt content that must be quarantined
        // like any other decode failure instead of leaving the store permanently unbound with
        // the unreadable evidence still in place.
        let raw = std::fs::read(path).map_err(ConfigStoreError::Io)?;
        if raw.iter().all(|byte| byte.is_ascii_whitespace()) {
            let backup = Self::quarantine_invalid(path, &raw)?;
            log::warn!(
                "配置存储文件为空，已隔离到 {} 并从空配置启动",
                backup.display()
            );
            return Ok((HashMap::new(), Some(backup)));
        }
        match serde_json::from_slice::<PersistedConfigStore>(&raw) {
            Ok(snapshot) if snapshot.version == CONFIG_STORE_VERSION => {
                Ok((snapshot.namespaces, None))
            }
            Ok(snapshot) => {
                let backup = Self::quarantine_invalid(path, &raw)?;
                log::warn!(
                    "配置存储版本不受支持: {} (expected {})，已隔离到 {} 并从空配置启动",
                    snapshot.version,
                    CONFIG_STORE_VERSION,
                    backup.display()
                );
                Ok((HashMap::new(), Some(backup)))
            }
            Err(error) => {
                let backup = Self::quarantine_invalid(path, &raw)?;
                log::warn!(
                    "配置存储损坏: {}，已隔离到 {} 并从空配置启动",
                    error,
                    backup.display()
                );
                Ok((HashMap::new(), Some(backup)))
            }
        }
    }

    /// Preserve the exact bytes that failed to load before the next write can replace them.
    ///
    /// Existing evidence is never overwritten or duplicated: a byte-identical quarantine file
    /// (for example from an earlier launch that never wrote a valid replacement) is reused;
    /// otherwise a free numeric suffix is chosen and created exclusively. The active file is
    /// left untouched until a successful write replaces it, so a repeated launch reaches the
    /// same recovery state and backup path.
    fn quarantine_invalid(path: &Path, raw: &[u8]) -> Result<PathBuf, ConfigStoreError> {
        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("settings.json");
        let parent = path.parent().unwrap_or_else(|| Path::new("."));
        for index in 0..=999u32 {
            let suffix = if index == 0 {
                String::new()
            } else {
                format!(".{index}")
            };
            let candidate = parent.join(format!("{file_name}.invalid{suffix}.bak"));
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&candidate)
            {
                Ok(mut file) => {
                    if let Err(error) = file.write_all(raw) {
                        drop(file);
                        let _ = std::fs::remove_file(&candidate);
                        return Err(ConfigStoreError::Io(error));
                    }
                    return Ok(candidate);
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    // Reuse an existing identical quarantine instead of creating another copy on
                    // every launch against the same invalid file.
                    if std::fs::read(&candidate).is_ok_and(|existing| existing == raw) {
                        return Ok(candidate);
                    }
                }
                Err(error) => return Err(ConfigStoreError::Io(error)),
            }
        }
        Err(ConfigStoreError::Io(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "no free quarantine path is available for the unreadable configuration",
        )))
    }

    fn persist_snapshot(
        &self,
        namespaces: &HashMap<String, HashMap<String, serde_json::Value>>,
    ) -> Result<(), ConfigStoreError> {
        let path = self
            .persistence_path
            .read()
            .map_err(|_| ConfigStoreError::LockError)?
            .clone();
        let Some(path) = path else {
            return Err(ConfigStoreError::NotConfigured);
        };

        let snapshot = PersistedConfigStore {
            version: CONFIG_STORE_VERSION,
            namespaces: namespaces.clone(),
        };
        let json = serde_json::to_string_pretty(&snapshot)
            .map_err(|e| ConfigStoreError::Serialization(e.to_string()))?;
        atomic_write(&path, json.as_bytes()).map_err(ConfigStoreError::Io)
    }

    pub fn get<T: DeserializeOwned>(&self, key: &str) -> Option<T> {
        let (ns, k) = Self::parse_key(key)?;
        let data = self.data.read().ok()?;
        let value = data.get(ns)?.get(k)?;
        serde_json::from_value(value.clone()).ok()
    }

    pub fn get_or_default<T: DeserializeOwned + Default>(&self, key: &str) -> T {
        self.get(key).unwrap_or_default()
    }

    pub fn persistence_ready(&self) -> bool {
        self.persistence_path
            .read()
            .map(|path| path.is_some())
            .unwrap_or(false)
    }

    pub fn set<T: Serialize>(&self, key: &str, value: &T) -> Result<(), ConfigStoreError> {
        let (ns, k) = Self::parse_key(key).ok_or(ConfigStoreError::InvalidKey(key.to_string()))?;
        let json_value = serde_json::to_value(value)
            .map_err(|e| ConfigStoreError::Serialization(e.to_string()))?;
        let _mutation = self
            .mutation_lock
            .lock()
            .map_err(|_| ConfigStoreError::LockError)?;

        let mut next = self
            .data
            .read()
            .map_err(|_| ConfigStoreError::LockError)?
            .clone();
        next.entry(ns.to_string())
            .or_default()
            .insert(k.to_string(), json_value);

        self.persist_snapshot(&next)?;
        *self.data.write().map_err(|_| ConfigStoreError::LockError)? = next;
        Ok(())
    }

    /// 在一个持久化事务中更新多个非敏感配置键。
    ///
    /// 所有值先应用到 next snapshot，原子提交成功后才发布到内存，避免多个相关设置
    /// 出现部分落盘或“运行态已更新、重启后回退”的状态撕裂。
    pub fn set_batch(&self, entries: &[(&str, serde_json::Value)]) -> Result<(), ConfigStoreError> {
        let _mutation = self
            .mutation_lock
            .lock()
            .map_err(|_| ConfigStoreError::LockError)?;

        let mut next = self
            .data
            .read()
            .map_err(|_| ConfigStoreError::LockError)?
            .clone();
        for (key, value) in entries {
            let (ns, k) =
                Self::parse_key(key).ok_or(ConfigStoreError::InvalidKey((*key).to_string()))?;
            next.entry(ns.to_string())
                .or_default()
                .insert(k.to_string(), value.clone());
        }

        self.persist_snapshot(&next)?;
        *self.data.write().map_err(|_| ConfigStoreError::LockError)? = next;
        Ok(())
    }

    pub fn delete(&self, key: &str) -> Result<(), ConfigStoreError> {
        let (ns, k) = Self::parse_key(key).ok_or(ConfigStoreError::InvalidKey(key.to_string()))?;
        let _mutation = self
            .mutation_lock
            .lock()
            .map_err(|_| ConfigStoreError::LockError)?;

        let mut next = self
            .data
            .read()
            .map_err(|_| ConfigStoreError::LockError)?
            .clone();
        if let Some(namespace) = next.get_mut(ns) {
            namespace.remove(k);
            if namespace.is_empty() {
                next.remove(ns);
            }
        }

        self.persist_snapshot(&next)?;
        *self.data.write().map_err(|_| ConfigStoreError::LockError)? = next;
        Ok(())
    }

    pub fn namespace(&self, ns: &str) -> Option<HashMap<String, serde_json::Value>> {
        let data = self.data.read().ok()?;
        data.get(ns).cloned()
    }

    fn parse_key(key: &str) -> Option<(&str, &str)> {
        let (ns, k) = key.split_once('.')?;
        if ns.is_empty() || k.is_empty() {
            None
        } else {
            Some((ns, k))
        }
    }
}

impl Default for ConfigStore {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ConfigStoreError {
    #[error("无效的配置键: {0}")]
    InvalidKey(String),
    #[error("序列化失败: {0}")]
    Serialization(String),
    #[error("配置存储 I/O 失败: {0}")]
    Io(#[from] std::io::Error),
    #[error("配置存储尚未绑定持久化文件")]
    NotConfigured,
    #[error("内部锁错误")]
    LockError,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "tauterm-config-store-{}-{}",
            name,
            uuid::Uuid::new_v4()
        ))
    }

    #[test]
    fn config_store_rejects_writes_before_persistence_is_configured() {
        let store = ConfigStore::new();
        assert!(!store.persistence_ready());
        assert!(matches!(
            store.set("workspace.sample", &42_u64),
            Err(ConfigStoreError::NotConfigured)
        ));
        assert_eq!(store.get::<u64>("workspace.sample"), None);
    }

    #[test]
    fn config_store_persists_across_reopen() {
        let dir = temp_path("reopen");
        let path = dir.join("settings.json");

        let store = ConfigStore::new();
        store.configure_persistence(path.clone()).unwrap();
        store.set("workspace.sample", &42_u64).unwrap();

        let reopened = ConfigStore::new();
        reopened.configure_persistence(path.clone()).unwrap();
        assert_eq!(reopened.get::<u64>("workspace.sample"), Some(42));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn config_store_batch_is_persisted_as_one_snapshot() {
        let dir = temp_path("batch");
        let path = dir.join("settings.json");

        let store = ConfigStore::new();
        store.configure_persistence(path.clone()).unwrap();
        store
            .set_batch(&[
                ("logging.system_enabled", serde_json::json!(false)),
                ("logging.system_level", serde_json::json!("warn")),
            ])
            .unwrap();

        let reopened = ConfigStore::new();
        reopened.configure_persistence(path).unwrap();
        assert_eq!(reopened.get::<bool>("logging.system_enabled"), Some(false));
        assert_eq!(
            reopened.get::<String>("logging.system_level"),
            Some("warn".to_string())
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn config_store_does_not_publish_failed_write_to_memory() {
        let dir = temp_path("write-failure");
        let path = dir.join("settings.json");

        let store = ConfigStore::new();
        store.configure_persistence(path).unwrap();

        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::write(&dir, b"blocks-directory-recreation").unwrap();

        assert!(store.set("workspace.sample", &42_u64).is_err());
        assert_eq!(store.get::<u64>("workspace.sample"), None);

        let _ = std::fs::remove_file(dir);
    }

    #[test]
    fn config_store_rejects_future_schema_without_migration() {
        let dir = temp_path("future");
        let path = dir.join("settings.json");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            &path,
            r#"{"version":999,"namespaces":{"test":{"value":1}}}"#,
        )
        .unwrap();

        let store = ConfigStore::new();
        let report = store.configure_persistence(path.clone()).unwrap();
        assert_eq!(store.get::<u64>("test.value"), None);
        let backup = report
            .quarantined_path
            .expect("unsupported schema must be quarantined");
        assert_eq!(backup, path.with_file_name("settings.json.invalid.bak"));
        assert_eq!(
            std::fs::read_to_string(&backup).unwrap(),
            r#"{"version":999,"namespaces":{"test":{"value":1}}}"#
        );
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            r#"{"version":999,"namespaces":{"test":{"value":1}}}"#,
            "loading must not overwrite the unreadable original before a new write"
        );

        store.set("test.value", &7_u64).unwrap();
        assert_eq!(store.get::<u64>("test.value"), Some(7));
        assert_eq!(
            std::fs::read_to_string(&backup).unwrap(),
            r#"{"version":999,"namespaces":{"test":{"value":1}}}"#,
            "the quarantine copy must survive the next successful write"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn config_store_quarantines_corrupt_and_empty_files_without_overwriting_prior_evidence() {
        let dir = temp_path("corrupt-quarantine");
        let path = dir.join("settings.json");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, b"{not-json").unwrap();

        let first = ConfigStore::new();
        let first_report = first.configure_persistence(path.clone()).unwrap();
        let first_backup = first_report
            .quarantined_path
            .expect("corrupt config must be quarantined");
        assert_eq!(
            std::fs::read(&first_backup).unwrap(),
            b"{not-json",
            "quarantine copies the original bytes"
        );
        assert_eq!(first.get::<u64>("test.value"), None);

        std::fs::write(&path, b"").unwrap();
        let second = ConfigStore::new();
        let second_report = second.configure_persistence(path.clone()).unwrap();
        let second_backup = second_report
            .quarantined_path
            .expect("empty config must also be quarantined");
        assert_ne!(first_backup, second_backup);
        assert_eq!(std::fs::read(&first_backup).unwrap(), b"{not-json");
        assert_eq!(std::fs::read(&second_backup).unwrap(), b"");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn config_store_quarantines_invalid_utf8_and_recovers() {
        let dir = temp_path("invalid-utf8");
        let path = dir.join("settings.json");
        std::fs::create_dir_all(&dir).unwrap();
        let corrupt = b"{\"version\":1,\"namespaces\":{\"test\":{\"value\":\"\xff\"}}}";
        std::fs::write(&path, corrupt).unwrap();

        let store = ConfigStore::new();
        let report = store.configure_persistence(path.clone()).unwrap();
        assert!(
            store.persistence_ready(),
            "invalid UTF-8 is corrupt content, not a reason to leave persistence unbound"
        );
        assert_eq!(store.get::<u64>("test.value"), None);
        let backup = report
            .quarantined_path
            .expect("invalid UTF-8 must be quarantined");
        assert_eq!(backup, path.with_file_name("settings.json.invalid.bak"));
        assert_eq!(
            std::fs::read(&backup).unwrap(),
            corrupt,
            "quarantine preserves the original bytes"
        );
        assert_eq!(
            std::fs::read(&path).unwrap(),
            corrupt,
            "loading must not overwrite the unreadable original before a new write"
        );

        store.set("test.value", &7_u64).unwrap();
        assert_eq!(store.get::<u64>("test.value"), Some(7));
        assert_eq!(
            std::fs::read(&backup).unwrap(),
            corrupt,
            "the quarantine copy must survive the next successful write"
        );
        assert!(std::fs::read_to_string(&path).unwrap().contains("\"test\""));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn config_store_reuses_identical_quarantine_across_reopens() {
        let dir = temp_path("quarantine-idempotent");
        let path = dir.join("settings.json");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, b"{not-json").unwrap();

        let first = ConfigStore::new();
        let first_backup = first
            .configure_persistence(path.clone())
            .unwrap()
            .quarantined_path
            .expect("corrupt config must be quarantined");
        let second = ConfigStore::new();
        let second_backup = second
            .configure_persistence(path.clone())
            .unwrap()
            .quarantined_path
            .expect("the same corrupt config must still report its quarantine");
        assert_eq!(
            second_backup, first_backup,
            "the same invalid bytes must reuse the existing quarantine instead of copying again"
        );
        assert!(
            !path.with_file_name("settings.json.invalid.1.bak").exists(),
            "a repeated launch must not mint another numeric quarantine suffix"
        );

        // A later, different corrupt payload still gets a new non-overwriting backup.
        std::fs::write(&path, b"{different-corrupt").unwrap();
        let third = ConfigStore::new();
        let third_backup = third
            .configure_persistence(path.clone())
            .unwrap()
            .quarantined_path
            .expect("different corrupt bytes must be quarantined too");
        assert_ne!(third_backup, first_backup);
        assert_eq!(std::fs::read(&third_backup).unwrap(), b"{different-corrupt");
        assert_eq!(
            std::fs::read(&first_backup).unwrap(),
            b"{not-json",
            "earlier evidence must never be overwritten"
        );

        let _ = std::fs::remove_dir_all(dir);
    }
}
