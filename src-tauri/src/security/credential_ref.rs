//! Host-owned, typed session credential references.
//!
//! The persisted form is an opaque string owned by the host, not by a plugin:
//! `tauterm-credential:<pluginId>:<assetId>:<purpose>:<generation>`.
//! Plugins choose a purpose and validate the credential value; only the host generates,
//! parses, enumerates and retires references. An unparseable or foreign account is never
//! treated as a session credential.

use std::collections::BTreeSet;

use serde_json::Value;

use crate::security::credential_store::CredentialStore;

const PREFIX: &str = "tauterm-credential:";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CredentialRef {
    pub(crate) plugin_id: String,
    pub(crate) asset_id: String,
    pub(crate) purpose: String,
    pub(crate) generation: String,
}

impl CredentialRef {
    /// Mint a new generation for one asset-owned credential purpose.
    pub(crate) fn generate(plugin_id: &str, asset_id: &str, purpose: &str) -> Self {
        Self {
            plugin_id: plugin_id.to_string(),
            asset_id: asset_id.to_string(),
            purpose: purpose.to_string(),
            generation: uuid::Uuid::new_v4().to_string(),
        }
    }

    pub(crate) fn account(&self) -> String {
        format!(
            "{PREFIX}{}:{}:{}:{}",
            self.plugin_id, self.asset_id, self.purpose, self.generation
        )
    }

    pub(crate) fn parse(account: &str) -> Option<Self> {
        let rest = account.strip_prefix(PREFIX)?;
        let mut parts = rest.split(':');
        let plugin_id = parts.next()?.trim();
        let asset_id = parts.next()?.trim();
        let purpose = parts.next()?.trim();
        let generation = parts.next()?.trim();
        if parts.next().is_some()
            || plugin_id.is_empty()
            || asset_id.is_empty()
            || purpose.is_empty()
            || generation.is_empty()
        {
            return None;
        }
        Some(Self {
            plugin_id: plugin_id.to_string(),
            asset_id: asset_id.to_string(),
            purpose: purpose.to_string(),
            generation: generation.to_string(),
        })
    }

    pub(crate) fn is_owned_by(&self, plugin_id: &str, asset_id: &str) -> bool {
        self.plugin_id == plugin_id && self.asset_id == asset_id
    }
}

/// Prefix covering every purpose/generation owned by one plugin asset. Used for explicit
/// deletion of all remaining generations after the library row is gone.
pub(crate) fn asset_prefix(plugin_id: &str, asset_id: &str) -> String {
    format!("{PREFIX}{plugin_id}:{asset_id}:")
}

/// Whether `account` is a host-owned session credential reference for this plugin asset.
pub(crate) fn account_owned_by(account: &str, plugin_id: &str, asset_id: &str) -> bool {
    CredentialRef::parse(account)
        .is_some_and(|reference| reference.is_owned_by(plugin_id, asset_id))
}

/// Collect every parseable session credential reference contained in a JSON value.
///
/// Runtime handles and in-flight connection sources capture prepared params; a reference
/// anywhere in those params must keep its generation alive until the capture is released.
/// Unrelated strings and foreign credential formats are ignored.
pub(crate) fn accounts_in(value: &Value) -> BTreeSet<String> {
    fn visit(value: &Value, accounts: &mut BTreeSet<String>) {
        match value {
            Value::String(text) => {
                if let Some(reference) = CredentialRef::parse(text) {
                    accounts.insert(reference.account());
                }
            }
            Value::Array(items) => {
                for item in items {
                    visit(item, accounts);
                }
            }
            Value::Object(object) => {
                for item in object.values() {
                    visit(item, accounts);
                }
            }
            _ => {}
        }
    }
    let mut accounts = BTreeSet::new();
    visit(value, &mut accounts);
    accounts
}

/// Delete only the references owned by one plugin asset, ignoring unrelated credential entries.
pub(crate) fn delete_asset(
    store: &CredentialStore,
    plugin_id: &str,
    asset_id: &str,
) -> Result<(), String> {
    let prefix = asset_prefix(plugin_id, asset_id);
    let entries = store
        .list_credentials()
        .map_err(|error| format!("Could not enumerate session credentials: {error}"))?;
    let mut first_error = None;
    for entry in entries {
        if !entry.account.starts_with(&prefix) {
            continue;
        }
        match store.delete_credential(&entry.account) {
            Ok(()) | Err(crate::security::credential_store::CredentialStoreError::NotFound(_)) => {}
            Err(error) => {
                if first_error.is_none() {
                    first_error = Some(format!("Could not delete session credentials: {error}"));
                }
            }
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_validates_host_owned_references() {
        let reference = CredentialRef::generate("ssh", "asset-a", "login");
        let account = reference.account();
        assert!(account.starts_with("tauterm-credential:ssh:asset-a:login:"));
        assert_eq!(CredentialRef::parse(&account), Some(reference));
        assert!(account_owned_by(&account, "ssh", "asset-a"));
        assert!(!account_owned_by(&account, "ftp", "asset-a"));
        assert!(!account_owned_by(&account, "ssh", "asset-b"));
        for invalid in [
            "",
            "ssh-session:asset-a:generation",
            "tauterm-credential:ssh:asset-a:login",
            "tauterm-credential:ssh:asset-a:login:gen:extra",
            "tauterm-credential::asset-a:login:gen",
        ] {
            assert_eq!(CredentialRef::parse(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn collects_only_parseable_references_from_nested_values() {
        let account = CredentialRef::generate("ftp", "asset-b", "workspace").account();
        let value = serde_json::json!({
            "client": { "credential_account": account },
            "server": { "note": "not-a-credential" },
            "other": "tauterm-credential:ssh:asset-c:login:generation"
        });
        let accounts = accounts_in(&value);
        assert_eq!(accounts.len(), 2);
        assert!(accounts.contains(&account));
        assert!(accounts.contains("tauterm-credential:ssh:asset-c:login:generation"));
    }
}
