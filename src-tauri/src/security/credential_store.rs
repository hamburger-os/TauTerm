//! Persistent credential storage: native OS keyring first, authenticated encrypted vault fallback.
use aes_gcm::aead::{Aead, KeyInit, Nonce, Payload};
use aes_gcm::Aes256Gcm;
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use zeroize::{Zeroize, Zeroizing};

use keyring_core as keyring;

/// Keyring namespace reserved for `CredentialStore::with_data_dir`, which exists for tests and
/// tools that inject an explicit vault directory. It is intentionally distinct from every
/// runtime namespace so a test binary can never read or write production credentials.
const ISOLATED_KEYRING_SERVICE: &str = "com.tauterm.test.credentials";
const INDEX: &str = "__tauterm_index_v1";
const VAULT: &str = "credentials.vault.json";
const VERSION_NO: u32 = 1;
const M_COST: u32 = 64 * 1024;
const T_COST: u32 = 3;
const P_COST: u32 = 1;
const SALT: usize = 16;
const NONCE_LEN: usize = 12;

/// The process-wide native credential store is created once, on first use.
///
/// This mirrors the previous keyring 4 `v1` setup, but links keyring-core directly to one explicit
/// platform store instead of pulling the wrapper's zbus 5 Linux backend. A failed initialization
/// keeps the encrypted-vault fallback active for the rest of the process; the original error is
/// logged once and returned if a caller tries to address the unavailable store.
static NATIVE_STORE_INIT: LazyLock<Result<(), String>> = LazyLock::new(|| {
    let result = init_native_store();
    if let Err(error) = &result {
        log::warn!("系统原生安全凭据存储初始化失败，将使用加密 vault 回退: {error}");
    }
    result
});

fn init_native_store() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let store =
            windows_native_keyring_store::Store::new().map_err(|error| error.to_string())?;
        keyring::set_default_store(store);
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let store = apple_native_keyring_store::keychain::Store::new()
            .map_err(|error| error.to_string())?;
        keyring::set_default_store(store);
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        let store =
            zbus_secret_service_keyring_store::Store::new().map_err(|error| error.to_string())?;
        keyring::set_default_store(store);
        Ok(())
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        Err("native credential storage is unsupported on this platform".to_string())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum CredentialType {
    Password,
    SshKey,
    Certificate,
    Token,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CredentialEntry {
    pub account: String,
    pub credential_type: CredentialType,
    pub description: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum CredentialValue {
    Password(String),
    SshKey {
        private_key: String,
        passphrase: Option<String>,
    },
    Certificate {
        cert_data: Vec<u8>,
        key_data: Vec<u8>,
    },
    Token(String),
}

impl fmt::Debug for CredentialValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Password(_) => f.write_str("Password(<redacted>)"),
            Self::SshKey { passphrase, .. } => f
                .debug_struct("SshKey")
                .field("private_key", &"<redacted>")
                .field("passphrase", &passphrase.as_ref().map(|_| "<redacted>"))
                .finish(),
            Self::Certificate { .. } => f
                .debug_struct("Certificate")
                .field("cert_data", &"<redacted>")
                .field("key_data", &"<redacted>")
                .finish(),
            Self::Token(_) => f.write_str("Token(<redacted>)"),
        }
    }
}

impl Zeroize for CredentialValue {
    fn zeroize(&mut self) {
        match self {
            Self::Password(secret) | Self::Token(secret) => secret.zeroize(),
            Self::SshKey {
                private_key,
                passphrase,
            } => {
                private_key.zeroize();
                if let Some(passphrase) = passphrase.as_mut() {
                    passphrase.zeroize();
                }
            }
            Self::Certificate {
                cert_data,
                key_data,
            } => {
                cert_data.zeroize();
                key_data.zeroize();
            }
        }
    }
}

impl Drop for CredentialValue {
    fn drop(&mut self) {
        self.zeroize();
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Stored {
    entry: CredentialEntry,
    value: CredentialValue,
}
#[derive(Debug, Clone, Serialize)]
pub struct CredentialStorageStatus {
    pub backend: &'static str,
    pub native_available: bool,
    pub fallback_configured: bool,
    pub fallback_unlocked: bool,
}
#[derive(Debug, Serialize, Deserialize)]
struct Kdf {
    algorithm: String,
    salt_b64: String,
    memory_kib: u32,
    iterations: u32,
    lanes: u32,
}
#[derive(Debug, Serialize, Deserialize)]
struct Cipher {
    algorithm: String,
    nonce_b64: String,
}
#[derive(Debug, Serialize, Deserialize)]
struct Envelope {
    version: u32,
    kdf: Kdf,
    cipher: Cipher,
    ciphertext_b64: String,
}
#[derive(Default)]
struct Runtime {
    key: Option<Zeroizing<Vec<u8>>>,
}

pub struct CredentialStore {
    runtime: Mutex<Runtime>,
    vault_path: PathBuf,
    /// Keyring service derived from the runtime identity (or the isolated test namespace).
    service: String,
}
impl Default for CredentialStore {
    fn default() -> Self {
        Self::new()
    }
}
impl CredentialStore {
    /// Application constructor: consumes the runtime identity resolved from the Tauri context.
    ///
    /// The vault directory and keyring service are redirected to identifier-scoped roots for
    /// development/E2E builds and to a temporary root for a rejected identifier; the production
    /// namespace is only used by an accepted release build.
    pub fn new() -> Self {
        let identity = crate::app_identity::current()
            .expect("application identity must be initialized before CredentialStore::new()");
        Self::with_paths(identity.vault_dir.clone(), identity.keyring_service.clone())
    }
    /// Vault-directory constructor for tests and isolated tooling.
    ///
    /// `with_data_dir` never borrows the production keyring namespace: it uses a dedicated test
    /// service so native-keyring coverage cannot touch real user credentials.
    pub fn with_data_dir(d: PathBuf) -> Self {
        Self::with_paths(d, ISOLATED_KEYRING_SERVICE.to_string())
    }
    fn with_paths(vault_dir: PathBuf, service: String) -> Self {
        Self {
            runtime: Mutex::new(Runtime::default()),
            vault_path: vault_dir.join(VAULT),
            service,
        }
    }
    pub fn status(&self) -> CredentialStorageStatus {
        let n = Self::native_available();
        let u = self
            .runtime
            .lock()
            .map(|x| x.key.is_some())
            .unwrap_or(false);
        CredentialStorageStatus {
            backend: if n {
                "native_keyring"
            } else {
                "encrypted_vault"
            },
            native_available: n,
            fallback_configured: self.vault_path.exists(),
            fallback_unlocked: u,
        }
    }
    pub fn unlock_fallback(&self, password: &str) -> Result<(), CredentialStoreError> {
        if Self::native_available() {
            return Err(CredentialStoreError::Backend(
                "系统原生安全凭据存储可用，无需 fallback vault".into(),
            ));
        }
        if password.chars().count() < 10 {
            return Err(CredentialStoreError::Backend("主密码至少 10 个字符".into()));
        }
        if let Some(p) = self.vault_path.parent() {
            fs::create_dir_all(p).map_err(be)?
        }
        let retained = if self.vault_path.exists() {
            let e = self.read_env()?;
            let salt = dec_fixed::<SALT>(&e.kdf.salt_b64, "salt")?;
            let mut k = derive(password, &salt, &e.kdf)?;
            decrypt(&e, &k).map_err(|_| CredentialStoreError::InvalidMasterPassword)?;
            let z = Zeroizing::new(k.to_vec());
            k.zeroize();
            z
        } else {
            let mut salt = [0u8; SALT];
            getrandom::fill(&mut salt).map_err(|e| CredentialStoreError::Backend(e.to_string()))?;
            let kdf = Kdf {
                algorithm: "argon2id".into(),
                salt_b64: B64.encode(salt),
                memory_kib: M_COST,
                iterations: T_COST,
                lanes: P_COST,
            };
            let mut k = derive(password, &salt, &kdf)?;
            self.write_map(&BTreeMap::new(), &k, kdf)?;
            let z = Zeroizing::new(k.to_vec());
            k.zeroize();
            z
        };
        self.runtime
            .lock()
            .map_err(|_| CredentialStoreError::LockError)?
            .key = Some(retained);
        Ok(())
    }
    pub fn lock_fallback(&self) {
        if let Ok(mut s) = self.runtime.lock() {
            s.key = None
        }
    }
    pub fn store_credential(
        &self,
        account: &str,
        credential_type: CredentialType,
        value: CredentialValue,
        description: &str,
    ) -> Result<(), CredentialStoreError> {
        valid_account(account)?;
        let stored = Stored {
            entry: CredentialEntry {
                account: account.into(),
                credential_type,
                description: description.into(),
            },
            value,
        };
        if Self::native_available() {
            self.native_store(account, &stored)
        } else {
            self.with_map_mut(|m| {
                m.insert(account.into(), stored);
                Ok(())
            })
        }
    }
    pub fn get_credential(&self, account: &str) -> Result<CredentialValue, CredentialStoreError> {
        valid_account(account)?;
        if Self::native_available() {
            self.native_get(account)?
                .map(|s| s.value)
                .ok_or_else(|| CredentialStoreError::NotFound(account.into()))
        } else {
            self.with_map(|m| {
                m.get(account)
                    .map(|s| s.value.clone())
                    .ok_or_else(|| CredentialStoreError::NotFound(account.into()))
            })
        }
    }
    pub fn list_credentials(&self) -> Result<Vec<CredentialEntry>, CredentialStoreError> {
        if Self::native_available() {
            let mut out = Vec::new();
            for a in self.read_index()? {
                if let Some(s) = self.native_get(&a)? {
                    out.push(s.entry)
                }
            }
            Ok(out)
        } else {
            self.with_map(|m| Ok(m.values().map(|s| s.entry.clone()).collect()))
        }
    }
    pub fn delete_credential(&self, account: &str) -> Result<(), CredentialStoreError> {
        valid_account(account)?;
        if Self::native_available() {
            let entry = self.entry(account)?;
            let previous = self.native_get(account)?;
            let original_index = self.read_index()?;
            let mut next_index = original_index.clone();

            match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(error) => return Err(be(error)),
            }

            if next_index.remove(account) {
                if let Err(error) = self.write_index(&next_index) {
                    return match self.restore_native_state(
                        &entry,
                        previous.as_ref(),
                        &original_index,
                    ) {
                        Ok(()) => Err(error),
                        Err(rollback_error) => Err(CredentialStoreError::Backend(format!(
                            "{}; native credential/index rollback failed: {}",
                            error, rollback_error
                        ))),
                    };
                }
            }
            Ok(())
        } else {
            self.with_map_mut(|m| {
                m.remove(account);
                Ok(())
            })
        }
    }
    fn native_available() -> bool {
        NATIVE_STORE_INIT.is_ok()
    }
    fn entry(&self, a: &str) -> Result<keyring::Entry, CredentialStoreError> {
        if let Err(error) = &*NATIVE_STORE_INIT {
            return Err(CredentialStoreError::Backend(format!(
                "系统原生安全凭据存储不可用: {error}"
            )));
        }
        keyring::Entry::new(&self.service, a).map_err(be)
    }
    fn native_store(&self, a: &str, s: &Stored) -> Result<(), CredentialStoreError> {
        let entry = self.entry(a)?;
        let previous = self.native_get(a)?;
        let original_index = self.read_index()?;
        let mut next_index = original_index.clone();

        Self::native_write_secret(&entry, s)?;

        if next_index.insert(a.into()) {
            if let Err(error) = self.write_index(&next_index) {
                return match self.restore_native_state(&entry, previous.as_ref(), &original_index) {
                    Ok(()) => Err(error),
                    Err(rollback_error) => Err(CredentialStoreError::Backend(format!(
                        "{}; native credential/index rollback failed: {}",
                        error, rollback_error
                    ))),
                };
            }
        }
        Ok(())
    }

    fn native_write_secret(
        entry: &keyring::Entry,
        stored: &Stored,
    ) -> Result<(), CredentialStoreError> {
        let mut bytes = serde_json::to_vec(stored).map_err(be)?;
        let result = entry.set_secret(&bytes).map_err(be);
        bytes.zeroize();
        result
    }

    fn restore_native_secret(
        entry: &keyring::Entry,
        previous: Option<&Stored>,
    ) -> Result<(), CredentialStoreError> {
        match previous {
            Some(stored) => Self::native_write_secret(entry, stored),
            None => match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(error) => Err(be(error)),
            },
        }
    }

    fn restore_native_state(
        &self,
        entry: &keyring::Entry,
        previous: Option<&Stored>,
        original_index: &BTreeSet<String>,
    ) -> Result<(), CredentialStoreError> {
        let secret_result = Self::restore_native_secret(entry, previous);
        let index_result = self.write_index(original_index);

        match (secret_result, index_result) {
            (Ok(()), Ok(())) => Ok(()),
            (Err(secret_error), Ok(())) => Err(secret_error),
            (Ok(()), Err(index_error)) => Err(index_error),
            (Err(secret_error), Err(index_error)) => Err(CredentialStoreError::Backend(format!(
                "secret rollback failed: {}; index rollback failed: {}",
                secret_error, index_error
            ))),
        }
    }
    fn native_get(&self, a: &str) -> Result<Option<Stored>, CredentialStoreError> {
        match self.entry(a)?.get_secret() {
            Ok(mut b) => {
                let x = serde_json::from_slice(&b).map_err(be);
                b.zeroize();
                x.map(Some)
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(be(e)),
        }
    }
    fn read_index(&self) -> Result<BTreeSet<String>, CredentialStoreError> {
        match self.entry(INDEX)?.get_secret() {
            Ok(mut b) => {
                let x = serde_json::from_slice(&b).map_err(be);
                b.zeroize();
                x
            }
            Err(keyring::Error::NoEntry) => Ok(BTreeSet::new()),
            Err(e) => Err(be(e)),
        }
    }
    fn write_index(&self, i: &BTreeSet<String>) -> Result<(), CredentialStoreError> {
        let mut b = serde_json::to_vec(i).map_err(be)?;
        let x = self.entry(INDEX)?.set_secret(&b).map_err(be);
        b.zeroize();
        x
    }
    fn key(&self) -> Result<Zeroizing<Vec<u8>>, CredentialStoreError> {
        self.runtime
            .lock()
            .map_err(|_| CredentialStoreError::LockError)?
            .key
            .as_ref()
            .map(|x| Zeroizing::new(x.to_vec()))
            .ok_or(CredentialStoreError::VaultLocked)
    }
    fn with_map<T>(
        &self,
        f: impl FnOnce(&BTreeMap<String, Stored>) -> Result<T, CredentialStoreError>,
    ) -> Result<T, CredentialStoreError> {
        let k = self.key()?;
        let e = self.read_env()?;
        let m = decrypt(&e, &k)?;
        f(&m)
    }
    fn with_map_mut<T>(
        &self,
        f: impl FnOnce(&mut BTreeMap<String, Stored>) -> Result<T, CredentialStoreError>,
    ) -> Result<T, CredentialStoreError> {
        let k = self.key()?;
        let e = self.read_env()?;
        let mut m = decrypt(&e, &k)?;
        let x = f(&mut m)?;
        self.write_map(&m, &k, e.kdf)?;
        Ok(x)
    }
    fn read_env(&self) -> Result<Envelope, CredentialStoreError> {
        let b = fs::read(&self.vault_path).map_err(be)?;
        let e: Envelope = serde_json::from_slice(&b).map_err(be)?;
        validate_env(&e)?;
        Ok(e)
    }
    fn write_map(
        &self,
        m: &BTreeMap<String, Stored>,
        key: &[u8],
        kdf: Kdf,
    ) -> Result<(), CredentialStoreError> {
        let mut p = serde_json::to_vec(m).map_err(be)?;
        let mut n = [0u8; NONCE_LEN];
        getrandom::fill(&mut n).map_err(|e| CredentialStoreError::Backend(e.to_string()))?;
        let c = Aes256Gcm::new_from_slice(key)
            .map_err(|_| CredentialStoreError::Backend("invalid vault key".into()))?;
        let aad = aad(&kdf);
        let nonce = <&Nonce<Aes256Gcm>>::try_from(n.as_slice())
            .map_err(|_| CredentialStoreError::Backend("invalid nonce length".into()))?;
        let ct = c
            .encrypt(
                nonce,
                Payload {
                    msg: &p,
                    aad: aad.as_bytes(),
                },
            )
            .map_err(|_| CredentialStoreError::Backend("vault encryption failed".into()))?;
        p.zeroize();
        let e = Envelope {
            version: VERSION_NO,
            kdf,
            cipher: Cipher {
                algorithm: "aes-256-gcm".into(),
                nonce_b64: B64.encode(n),
            },
            ciphertext_b64: B64.encode(ct),
        };
        private_atomic_write(
            &self.vault_path,
            &serde_json::to_vec_pretty(&e).map_err(be)?,
        )
    }
}
fn be(e: impl std::fmt::Display) -> CredentialStoreError {
    CredentialStoreError::Backend(e.to_string())
}
fn valid_account(a: &str) -> Result<(), CredentialStoreError> {
    if a.trim().is_empty() || a.len() > 512 || a.contains('\0') || a == INDEX {
        Err(CredentialStoreError::Backend(
            "invalid credential account".into(),
        ))
    } else {
        Ok(())
    }
}
fn validate_env(e: &Envelope) -> Result<(), CredentialStoreError> {
    if e.version != VERSION_NO
        || e.kdf.algorithm != "argon2id"
        || e.cipher.algorithm != "aes-256-gcm"
    {
        return Err(be("unsupported vault format"));
    }
    validate_kdf(&e.kdf)
}
fn validate_kdf(k: &Kdf) -> Result<(), CredentialStoreError> {
    if !(32 * 1024..=1024 * 1024).contains(&k.memory_kib)
        || !(1..=10).contains(&k.iterations)
        || !(1..=16).contains(&k.lanes)
    {
        Err(be("unsafe vault KDF parameters"))
    } else {
        Ok(())
    }
}
fn derive(password: &str, salt: &[u8; SALT], k: &Kdf) -> Result<[u8; 32], CredentialStoreError> {
    validate_kdf(k)?;
    let p = Params::new(k.memory_kib, k.iterations, k.lanes, Some(32)).map_err(be)?;
    let mut out = [0u8; 32];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, p)
        .hash_password_into(password.as_bytes(), salt, &mut out)
        .map_err(be)?;
    Ok(out)
}
fn aad(k: &Kdf) -> String {
    format!(
        "TauTerm:credential-vault:v{}:argon2id:m={}:t={}:p={}",
        VERSION_NO, k.memory_kib, k.iterations, k.lanes
    )
}
fn decrypt(e: &Envelope, key: &[u8]) -> Result<BTreeMap<String, Stored>, CredentialStoreError> {
    validate_env(e)?;
    let n = dec_fixed::<NONCE_LEN>(&e.cipher.nonce_b64, "nonce")?;
    let ct = B64.decode(&e.ciphertext_b64).map_err(be)?;
    let c = Aes256Gcm::new_from_slice(key).map_err(|_| be("invalid vault key"))?;
    let a = aad(&e.kdf);
    let nonce =
        <&Nonce<Aes256Gcm>>::try_from(n.as_slice()).map_err(|_| be("invalid nonce length"))?;
    let mut p = c
        .decrypt(
            nonce,
            Payload {
                msg: &ct,
                aad: a.as_bytes(),
            },
        )
        .map_err(|_| be("vault authentication failed"))?;
    let x = serde_json::from_slice(&p).map_err(be);
    p.zeroize();
    x
}
fn dec_fixed<const N: usize>(s: &str, name: &str) -> Result<[u8; N], CredentialStoreError> {
    B64.decode(s)
        .map_err(be)?
        .try_into()
        .map_err(|_| be(format!("invalid {name} length")))
}
fn private_atomic_write(path: &Path, b: &[u8]) -> Result<(), CredentialStoreError> {
    let parent = path.parent().ok_or_else(|| be("vault has no parent"))?;
    fs::create_dir_all(parent).map_err(be)?;

    #[cfg(unix)]
    let options = {
        use atomic_write_file::unix::OpenOptionsExt as _;
        use std::os::unix::fs::OpenOptionsExt as _;

        let mut options = atomic_write_file::OpenOptions::new();
        options.mode(0o600);
        options.preserve_mode(true);
        options
    };
    #[cfg(not(unix))]
    let options = atomic_write_file::OpenOptions::new();

    let mut file = options.open(path).map_err(be)?;
    file.write_all(b).map_err(be)?;
    file.commit().map_err(be)
}
#[derive(Debug, thiserror::Error)]
pub enum CredentialStoreError {
    #[error("凭据 '{0}' 不存在")]
    NotFound(String),
    #[error("类型不匹配")]
    TypeMismatch,
    #[error("内部锁错误")]
    LockError,
    #[error("加密凭据 vault 尚未解锁")]
    VaultLocked,
    #[error("主密码错误或 vault 被篡改")]
    InvalidMasterPassword,
    #[error("凭据存储错误: {0}")]
    Backend(String),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_dir_constructor_never_uses_the_production_keyring_namespace() {
        let dir = tempfile::tempdir().unwrap();
        let store = CredentialStore::with_data_dir(dir.path().into());
        assert_eq!(store.service, ISOLATED_KEYRING_SERVICE);
        assert_ne!(store.service, "com.tauterm.desktop.credentials");
        assert_eq!(store.vault_path, dir.path().join(VAULT));
    }

    #[test]
    fn aead_detects_tamper() {
        let d = tempfile::tempdir().unwrap();
        let s = CredentialStore::with_data_dir(d.path().into());
        let salt = [7u8; SALT];
        let kdf = Kdf {
            algorithm: "argon2id".into(),
            salt_b64: B64.encode(salt),
            memory_kib: 32 * 1024,
            iterations: 1,
            lanes: 1,
        };
        let key = derive("correct horse battery staple", &salt, &kdf).unwrap();
        let mut m = BTreeMap::new();
        m.insert(
            "x".into(),
            Stored {
                entry: CredentialEntry {
                    account: "x".into(),
                    credential_type: CredentialType::Password,
                    description: "".into(),
                },
                value: CredentialValue::Password("secret".into()),
            },
        );
        s.write_map(&m, &key, kdf).unwrap();
        let mut e = s.read_env().unwrap();
        assert!(decrypt(&e, &key).is_ok());
        let mut ct = B64.decode(&e.ciphertext_b64).unwrap();
        ct[0] ^= 1;
        e.ciphertext_b64 = B64.encode(ct);
        assert!(decrypt(&e, &key).is_err());
    }
}
