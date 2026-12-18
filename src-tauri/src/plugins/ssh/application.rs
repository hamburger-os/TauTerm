//! SSH application-layer persistence and credential policy.
//!
//! The common Session command layer treats plugin params as opaque JSON. SSH owns how transient
//! authentication material is projected into the Session Library and hydrated again at connect time.

use serde_json::Value;

use crate::kernel::session_library::SessionDetail;
use crate::plugin_application::{
    reject_session_definition, PreparedSessionConfig, ProjectedSessionAsset, SessionConfigHandler,
    SessionConfigServices,
};
use crate::security::credential_store::{
    CredentialStore, CredentialStoreError, CredentialType, CredentialValue,
};

use super::{SshConfig, SshConnectionParams};

const CREDENTIAL_ACCOUNT_KEY: &str = "credential_account";

/// Credential account for a freshly entered secret. Every save with a plaintext secret mints a new
/// unique reference (`ssh-session:<asset id>:<uuid>`) so an interrupted rotation can never make an
/// old target reuse a new target's credential.
fn new_credential_account(asset_id: &str) -> String {
    format!("ssh-session:{asset_id}:{}", uuid::Uuid::new_v4())
}

fn existing_credential_account(params: &Value) -> Option<String> {
    params
        .get(CREDENTIAL_ACCOUNT_KEY)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn non_empty_param<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

fn credential_from_params(
    params: &Value,
) -> Result<Option<(CredentialType, CredentialValue)>, String> {
    let auth_method = params
        .get("auth_method")
        .and_then(Value::as_str)
        .unwrap_or("password");

    match auth_method {
        "password" => Ok(non_empty_param(params, "password").map(|password| {
            (
                CredentialType::Password,
                CredentialValue::Password(password.to_string()),
            )
        })),
        "key" => Ok(non_empty_param(params, "private_key").map(|private_key| {
            let passphrase = non_empty_param(params, "passphrase").map(str::to_string);
            (
                CredentialType::SshKey,
                CredentialValue::SshKey {
                    private_key: private_key.to_string(),
                    passphrase,
                },
            )
        })),
        other => Err(format!("不支持的 SSH 认证方式: {other}")),
    }
}

fn credential_matches_auth(auth_method: &str, credential: &CredentialValue) -> bool {
    matches!(
        (auth_method, credential),
        ("password", CredentialValue::Password(_)) | ("key", CredentialValue::SshKey { .. })
    )
}

/// A saved SSH asset may only keep a suffixed credential reference it owns. The deleted
/// unsuffixed form is never accepted; foreign references (for example the source asset's
/// account sent by an edit-form Save As) must re-enter credentials.
fn credential_account_owned_by(asset_id: &str, account: &str) -> bool {
    account
        .strip_prefix("ssh-session:")
        .and_then(|rest| rest.strip_prefix(asset_id))
        .and_then(|rest| rest.strip_prefix(':'))
        .is_some_and(|suffix| !suffix.is_empty())
}

pub(crate) fn strip_secret_fields(params: &mut Value) -> Result<bool, String> {
    let object = params
        .as_object_mut()
        .ok_or_else(|| "SSH 会话参数必须是 JSON object".to_string())?;
    let mut changed = false;
    changed |= object.remove("password").is_some();
    changed |= object.remove("private_key").is_some();
    changed |= object.remove("passphrase").is_some();
    Ok(changed)
}

const EPHEMERAL_CREDENTIAL_PREFIX: &str = "ephemeral:ssh:";

/// Prepare a temporary SSH connection's authentication material in memory only.
///
/// A temporary instance has no saved asset and therefore must never write to `CredentialStore`.
/// Plaintext password / private-key fields are lifted into a `PendingSshCredential` with an
/// ephemeral account identifier and stripped from `params` before those params are published or
/// kept in the runtime handle. The credential is passed to `hydrate_config_with_pending` and is
/// dropped (and zeroized) with the connection setup; losing it on restart is intentional.
///
/// Returns `Ok(None)` when `params` carries no plaintext secret. A temporary reconnect without a
/// fresh plaintext secret is rejected by the caller: there is no stored credential to fall back to.
pub(crate) fn prepare_ephemeral_session_params(
    runtime_key: &str,
    params: &mut Value,
) -> Result<Option<PendingSshCredential>, String> {
    let username = params
        .get("username")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let host = params
        .get("host")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let pending =
        credential_from_params(params)?.map(|(credential_type, value)| PendingSshCredential {
            account: format!("{EPHEMERAL_CREDENTIAL_PREFIX}{runtime_key}"),
            credential_type,
            value,
            description: format!("SSH {username}@{host} (temporary)"),
        });
    strip_secret_fields(params)?;
    Ok(pending)
}

#[derive(Debug)]
pub(crate) struct PendingSshCredential {
    account: String,
    credential_type: CredentialType,
    value: CredentialValue,
    description: String,
}

/// Prepare the canonical SSH Session Library representation without mutating the credential store.
///
/// Plaintext secrets are transient input only; persisted params contain a credential account
/// reference and the actual secret is committed after the Session Library transaction. A save with
/// a new plaintext secret always mints a fresh unique reference (keeping the previous reference
/// alive until the new secret is committed). A save without a plaintext secret keeps an explicit
/// `credential_account` only when it is owned by this asset, still resolves in the credential
/// store, and matches the selected auth method; otherwise the user must re-enter the secret.
/// Connect-time hydration repeats the resolution/type validation as the final boundary.
pub(crate) fn prepare_session_params(
    credential_store: &CredentialStore,
    asset_id: &str,
    params: &mut Value,
) -> Result<Option<PendingSshCredential>, String> {
    let auth_method = params
        .get("auth_method")
        .and_then(Value::as_str)
        .unwrap_or("password")
        .to_string();
    let pending = if let Some((credential_type, value)) = credential_from_params(params)? {
        let account = new_credential_account(asset_id);
        let username = params
            .get("username")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let host = params
            .get("host")
            .and_then(Value::as_str)
            .unwrap_or_default();
        Some(PendingSshCredential {
            account: account.clone(),
            credential_type,
            value,
            description: format!("SSH {username}@{host}"),
        })
    } else {
        let account = existing_credential_account(params)
            .ok_or_else(|| "SSH 会话没有可用的安全凭据，请重新输入密码或私钥".to_string())?;
        if !credential_account_owned_by(asset_id, &account) {
            return Err("SSH 会话没有可用的安全凭据，请重新输入密码或私钥".into());
        }
        match credential_store.get_credential(&account) {
            Ok(value) if credential_matches_auth(&auth_method, &value) => {}
            Ok(_) => return Err("SSH 认证方式已变更，请重新输入对应凭据".into()),
            Err(CredentialStoreError::NotFound(_)) => {
                return Err("SSH 会话没有可用的安全凭据，请重新输入密码或私钥".into());
            }
            Err(error) => return Err(format!("无法读取 SSH 安全凭据: {error}")),
        }
        None
    };

    let object = params
        .as_object_mut()
        .ok_or_else(|| "SSH 会话参数必须是 JSON object".to_string())?;
    if let Some(pending) = &pending {
        object.insert(
            CREDENTIAL_ACCOUNT_KEY.to_string(),
            Value::String(pending.account.clone()),
        );
    }
    strip_secret_fields(params)?;
    Ok(pending)
}

pub(crate) fn commit_credential(
    credential_store: &CredentialStore,
    pending: PendingSshCredential,
) -> Result<(), String> {
    credential_store
        .store_credential(
            &pending.account,
            pending.credential_type,
            pending.value,
            &pending.description,
        )
        .map_err(|error| format!("无法安全保存 SSH 凭据: {error}"))
}

fn prepare_persisted_config(
    services: &SessionConfigServices<'_>,
    asset_id: &str,
    params: &mut Value,
) -> Result<PreparedSessionConfig, String> {
    let previous_account = existing_credential_account(params);
    let pending = prepare_session_params(services.credential_store, asset_id, params)?;
    Ok(match pending {
        Some(pending) => {
            let replaced = previous_account.filter(|account| {
                account != &pending.account && account.starts_with("ssh-session:")
            });
            let new_account = pending.account.clone();
            PreparedSessionConfig::staged(
                move |store| commit_credential(store, pending),
                move |store, session_store| {
                    // Only an account this plugin owns, that the committed configuration no
                    // longer references, and that no captured instance configuration still
                    // needs is reclaimed. A disconnected instance may retry its original target
                    // (D23), so its old reference stays valid until it closes or is reconfigured.
                    if let Some(account) = replaced {
                        let in_use = session_store
                            .lock()
                            .map(|instances| instances.credential_reference_in_use(&account))
                            .unwrap_or(true);
                        if !in_use {
                            if let Err(error) = store.delete_credential(&account) {
                                if !matches!(error, CredentialStoreError::NotFound(_)) {
                                    log::warn!("无法回收已替换的 SSH 凭据引用 {account}: {error}");
                                }
                            }
                        }
                    }
                    Ok(())
                },
                move |store| {
                    if let Err(error) = store.delete_credential(&new_account) {
                        if !matches!(error, CredentialStoreError::NotFound(_)) {
                            log::warn!("无法清理未提交的 SSH 凭据引用 {new_account}: {error}");
                        }
                    }
                },
            )
        }
        None => PreparedSessionConfig::unchanged(),
    })
}

fn delete_session_config(
    credential_store: &CredentialStore,
    detail: &SessionDetail,
) -> Result<(), String> {
    let mut owned = std::collections::BTreeSet::new();
    if let Some(account) = existing_credential_account(&detail.params) {
        owned.insert(account);
    }
    // Replaced references that were still captured by an instance are retained above; on asset
    // deletion every reference owned by this asset must retire even if an instance becomes
    // temporary, otherwise the detached instance could implicitly reconnect with the old secret
    // (D08). The unique account prefix is plugin-owned; unrelated credential entries stay intact.
    let prefix = format!("ssh-session:{}:", detail.summary.id.as_str());
    let mut inventory_error = None;
    match credential_store.list_credentials() {
        Ok(entries) => {
            for entry in entries {
                if entry.account.starts_with(&prefix) {
                    owned.insert(entry.account);
                }
            }
        }
        Err(error) => inventory_error = Some(format!("无法枚举 SSH 自有凭据引用: {error}")),
    }
    let mut first_error = inventory_error;
    for account in owned {
        match credential_store.delete_credential(&account) {
            Ok(()) | Err(CredentialStoreError::NotFound(_)) => {}
            Err(error) => {
                if first_error.is_none() {
                    first_error = Some(format!("无法删除 SSH 安全凭据: {error}"));
                }
            }
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

pub(crate) fn session_config_handler() -> SessionConfigHandler {
    SessionConfigHandler {
        validate: None,
        validate_definition: Some(reject_session_definition),
        prepare: prepare_persisted_config,
        default_name: None,
        project_asset: Some(project_ssh_asset),
        delete: Some(delete_session_config),
    }
}

/// Explicit allowlist projection: only non-secret connection fields are reusable. The credential
/// reference and every plaintext secret field stay private to this asset.
fn project_ssh_asset(params: &Value, definition: &Value) -> Result<ProjectedSessionAsset, String> {
    if !definition.is_null() {
        return Err("SSH does not store an engineering definition".to_string());
    }
    let _: SshConnectionParams = serde_json::from_value(params.clone())
        .map_err(|error| format!("SSH 配置解析失败: {error}"))?;
    let source = params
        .as_object()
        .ok_or_else(|| "SSH 会话参数必须是 JSON object".to_string())?;
    let mut projected = serde_json::Map::new();
    for key in ["host", "port", "username", "auth_method"] {
        if let Some(value) = source.get(key) {
            projected.insert(key.to_string(), value.clone());
        }
    }
    Ok(ProjectedSessionAsset {
        params: Value::Object(projected),
        definition: Value::Null,
    })
}

fn runtime_config(params: &Value, mut credential: CredentialValue) -> Result<SshConfig, String> {
    let connection: SshConnectionParams = serde_json::from_value(params.clone())
        .map_err(|error| format!("SSH 配置解析失败: {error}"))?;

    match (connection.auth_method.as_str(), &mut credential) {
        ("password", CredentialValue::Password(password)) => {
            Ok(SshConfig::password(connection, std::mem::take(password)))
        }
        (
            "key",
            CredentialValue::SshKey {
                private_key,
                passphrase,
            },
        ) => Ok(SshConfig::key(
            connection,
            std::mem::take(private_key),
            passphrase.take(),
        )),
        _ => Err("SSH 安全凭据类型与当前认证方式不匹配，请重新配置会话".into()),
    }
}

pub(crate) fn hydrate_config(
    credential_store: &CredentialStore,
    params: &Value,
) -> Result<SshConfig, String> {
    let account = params
        .get(CREDENTIAL_ACCOUNT_KEY)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "SSH 会话缺少安全凭据引用，请重新配置会话".to_string())?;
    let credential = credential_store
        .get_credential(account)
        .map_err(|error| format!("无法读取 SSH 安全凭据: {error}"))?;
    runtime_config(params, credential)
}

pub(crate) fn hydrate_config_with_pending(
    credential_store: &CredentialStore,
    params: &Value,
    pending: Option<&PendingSshCredential>,
) -> Result<SshConfig, String> {
    if let Some(pending) = pending {
        runtime_config(params, pending.value.clone())
    } else {
        hydrate_config(credential_store, params)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Tests that only inspect params may use the store without reading; tests that
    /// store a credential must unlock the non-native fallback vault first (Ubuntu CI
    /// has no desktop Secret Service), independent of test ordering.
    fn test_credential_store(dir: &tempfile::TempDir) -> CredentialStore {
        let store = CredentialStore::with_data_dir(dir.path().to_path_buf());
        if !store.status().native_available {
            store
                .unlock_fallback("tauterm ssh application tests")
                .expect("fallback credential vault should unlock for tests");
        }
        store
    }

    #[test]
    fn ephemeral_params_keep_plaintext_out_of_params_and_build_an_in_memory_credential() {
        let mut params = serde_json::json!({
            "host": "127.0.0.1",
            "port": 22,
            "username": "engineer",
            "auth_method": "password",
            "password": "correct horse battery staple",
            "encoding": "utf-8"
        });
        let pending = prepare_ephemeral_session_params("runtime-session-1", &mut params)
            .expect("temporary params")
            .expect("plaintext password becomes an in-memory credential");

        assert_eq!(pending.account, "ephemeral:ssh:runtime-session-1");
        assert!(pending.description.contains("127.0.0.1"));
        assert!(params.get("password").is_none());
        assert!(params.get("private_key").is_none());
        assert!(params.get("passphrase").is_none());
        // Temporary connections do not acquire a Session Library credential reference.
        assert!(params.get("credential_account").is_none());
        assert_eq!(params["encoding"], "utf-8");

        // `hydrate_config_with_pending` does not read the credential store for a pending secret;
        // a directory-only store is enough for this pure assertion.
        let dir = tempfile::tempdir().unwrap();
        let store = test_credential_store(&dir);
        let config = hydrate_config_with_pending(&store, &params, Some(&pending)).unwrap();
        assert_eq!(config.username, "engineer");
        assert_eq!(config.host, "127.0.0.1");
        assert_eq!(config.auth_method(), super::super::SshAuthMethod::Password);
    }

    #[test]
    fn ephemeral_params_without_plaintext_return_none_and_never_read_the_store() {
        let mut params = serde_json::json!({
            "host": "127.0.0.1",
            "port": 22,
            "username": "engineer",
            "auth_method": "password"
        });
        assert!(
            prepare_ephemeral_session_params("runtime-session-2", &mut params)
                .unwrap()
                .is_none()
        );
        assert!(params.get("credential_account").is_none());

        let mut key_params = serde_json::json!({
            "host": "127.0.0.1",
            "port": 22,
            "username": "engineer",
            "auth_method": "key",
            "private_key": "-----BEGIN TEST KEY-----",
            "passphrase": "secret passphrase"
        });
        let pending = prepare_ephemeral_session_params("runtime-session-2", &mut key_params)
            .unwrap()
            .expect("private key becomes an in-memory credential");
        assert_eq!(pending.account, "ephemeral:ssh:runtime-session-2");
        assert!(key_params.get("private_key").is_none());
        assert!(key_params.get("passphrase").is_none());

        let dir = tempfile::tempdir().unwrap();
        let store = test_credential_store(&dir);
        let config = hydrate_config_with_pending(&store, &key_params, Some(&pending)).unwrap();
        assert_eq!(config.auth_method(), super::super::SshAuthMethod::Key);
    }

    #[test]
    fn saved_ssh_params_without_a_new_secret_keep_the_explicit_credential_reference() {
        let account = "ssh-session:asset-a:existing-ref";
        let mut params = serde_json::json!({
            "host": "127.0.0.1",
            "port": 22,
            "username": "engineer",
            "auth_method": "password",
            "credential_account": account
        });
        let dir = tempfile::tempdir().unwrap();
        let store = test_credential_store(&dir);
        store
            .store_credential(
                account,
                CredentialType::Password,
                CredentialValue::Password("saved-secret".into()),
                "SSH test",
            )
            .unwrap();
        let pending = prepare_session_params(&store, "asset-a", &mut params).unwrap();
        assert!(pending.is_none());
        assert_eq!(params["credential_account"], account);
    }

    #[test]
    fn a_foreign_credential_reference_is_rejected_for_a_new_asset_identity() {
        let original = "ssh-session:asset-a:existing-ref";
        let mut params = serde_json::json!({
            "host": "127.0.0.1",
            "port": 22,
            "username": "engineer",
            "auth_method": "password",
            "credential_account": original
        });
        let dir = tempfile::tempdir().unwrap();
        let store = test_credential_store(&dir);
        store
            .store_credential(
                original,
                CredentialType::Password,
                CredentialValue::Password("saved-secret".into()),
                "SSH test",
            )
            .unwrap();
        // Edit -> Save As creates a new asset id. The source credential must not
        // silently authenticate the copy: re-entry is required.
        let error = prepare_session_params(&store, "asset-b", &mut params).unwrap_err();
        assert!(error.contains("重新输入"), "{error}");
        assert_eq!(params["credential_account"], original);
    }

    #[test]
    fn an_auth_method_change_without_a_new_secret_is_rejected() {
        let account = "ssh-session:asset-a:existing-ref";
        let mut params = serde_json::json!({
            "host": "127.0.0.1",
            "port": 22,
            "username": "engineer",
            "auth_method": "key",
            "credential_account": account
        });
        let dir = tempfile::tempdir().unwrap();
        let store = test_credential_store(&dir);
        store
            .store_credential(
                account,
                CredentialType::Password,
                CredentialValue::Password("saved-secret".into()),
                "SSH test",
            )
            .unwrap();
        let error = prepare_session_params(&store, "asset-a", &mut params).unwrap_err();
        assert!(error.contains("认证方式已变更"), "{error}");
    }

    #[test]
    fn a_missing_credential_record_requires_reentry_instead_of_saving_a_dangling_reference() {
        let mut params = serde_json::json!({
            "host": "127.0.0.1",
            "port": 22,
            "username": "engineer",
            "auth_method": "password",
            "credential_account": "ssh-session:asset-a:missing-ref"
        });
        let dir = tempfile::tempdir().unwrap();
        let store = test_credential_store(&dir);
        let error = prepare_session_params(&store, "asset-a", &mut params).unwrap_err();
        assert!(error.contains("重新输入"), "{error}");
    }

    #[test]
    fn a_save_without_secret_and_without_reference_requires_reentry() {
        let mut params = serde_json::json!({
            "host": "127.0.0.1",
            "port": 22,
            "username": "engineer",
            "auth_method": "password"
        });
        let dir = tempfile::tempdir().unwrap();
        let store = test_credential_store(&dir);
        let error = prepare_session_params(&store, "asset-a", &mut params).unwrap_err();
        assert!(error.contains("重新输入"));
        assert!(params.get("credential_account").is_none());
    }

    #[test]
    fn a_new_plaintext_secret_mints_a_unique_reference_and_strips_secret_fields() {
        let dir = tempfile::tempdir().unwrap();
        let store = test_credential_store(&dir);
        let mut first = serde_json::json!({
            "host": "127.0.0.1",
            "port": 22,
            "username": "engineer",
            "auth_method": "password",
            "password": "first-secret"
        });
        let pending = prepare_session_params(&store, "asset-a", &mut first)
            .unwrap()
            .expect("plaintext password becomes a pending credential");
        assert!(pending.account.starts_with("ssh-session:asset-a:"));
        assert_eq!(first["credential_account"], pending.account.as_str());
        assert!(first.get("password").is_none());

        let mut second = serde_json::json!({
            "host": "127.0.0.1",
            "port": 22,
            "username": "engineer",
            "auth_method": "password",
            "credential_account": pending.account.clone(),
            "password": "second-secret"
        });
        let rotated = prepare_session_params(&store, "asset-a", &mut second)
            .unwrap()
            .expect("rotated password becomes a pending credential");
        assert_ne!(rotated.account, pending.account);
        assert_eq!(second["credential_account"], rotated.account.as_str());
        assert!(second.get("password").is_none());
    }
}
