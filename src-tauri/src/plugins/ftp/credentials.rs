use argon2::{password_hash::SaltString, Argon2, PasswordHasher};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

use crate::security::credential_store::{
    CredentialStore, CredentialStoreError, CredentialType, CredentialValue,
};

use super::{
    config::{clean_arg, ClientConfig, Identity, Security, ServerConfig},
    tls::{GeneratedIdentity, ServerIdentity},
};

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Secrets {
    client: Option<ClientSecret>,
    server: Option<ServerSecret>,
}

#[derive(Serialize, Deserialize)]
struct ClientSecret {
    scope: ClientScope,
    password: String,
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
struct ClientScope {
    host: String,
    port: u16,
    security: Security,
    username: String,
}

impl From<&ClientConfig> for ClientScope {
    fn from(config: &ClientConfig) -> Self {
        Self {
            host: config.host.clone(),
            port: config.port,
            security: config.security,
            username: config.username.clone(),
        }
    }
}

impl Drop for ClientSecret {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}

#[derive(Serialize, Deserialize)]
struct ServerSecret {
    username: String,
    verifier: String,
    generated: Option<GeneratedIdentity>,
}

impl Drop for ServerSecret {
    fn drop(&mut self) {
        self.verifier.zeroize();
    }
}

pub(super) fn new_account(asset_id: &str) -> String {
    format!("ftp-session:{asset_id}:{}", uuid::Uuid::new_v4())
}

pub(super) fn account_owned_by(asset_id: &str, account: &str) -> bool {
    account
        .strip_prefix("ftp-session:")
        .and_then(|rest| rest.strip_prefix(asset_id))
        .and_then(|rest| rest.strip_prefix(':'))
        .is_some_and(|suffix| !suffix.is_empty())
}

/// Delete every generation-specific credential owned by an asset. Only the exact plugin-owned
/// prefix is touched; legacy fixed accounts and unrelated credentials are never removed.
pub(super) fn delete_asset(store: &CredentialStore, asset_id: &str) -> Result<(), String> {
    let prefix = format!("ftp-session:{asset_id}:");
    let entries = store
        .list_credentials()
        .map_err(|error| format!("Could not enumerate FTP credentials: {error}"))?;
    let mut first_error = None;
    for entry in entries {
        if !entry.account.starts_with(&prefix) {
            continue;
        }
        match store.delete_credential(&entry.account) {
            Ok(()) | Err(CredentialStoreError::NotFound(_)) => {}
            Err(error) => {
                if first_error.is_none() {
                    first_error = Some(format!("Could not delete FTP credentials: {error}"));
                }
            }
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

pub(super) fn server_verifier(password: &str) -> Result<String, String> {
    let mut salt = [0; 16];
    getrandom::fill(&mut salt).map_err(|error| error.to_string())?;
    let salt = SaltString::encode_b64(&salt).map_err(|error| error.to_string())?;
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|error| error.to_string())
}

pub(super) fn validate_password(password: &str) -> Result<(), String> {
    clean_arg(password)?;
    if password.len() > 256 {
        return Err("FTP password must be at most 256 bytes".into());
    }
    Ok(())
}

impl Secrets {
    pub(super) fn load(store: &CredentialStore, account: Option<&str>) -> Result<Self, String> {
        let Some(account) = account.filter(|value| !value.trim().is_empty()) else {
            return Ok(Self::default());
        };
        match store.get_credential(account) {
            Ok(CredentialValue::Token(ref value)) => {
                serde_json::from_str(value).map_err(|_| "Stored FTP credentials are invalid".into())
            }
            Err(CredentialStoreError::NotFound(_)) => Ok(Self::default()),
            Ok(_) => Err("Stored FTP credentials are invalid".into()),
            Err(error) => Err(format!("Could not read FTP credentials: {error}")),
        }
    }

    pub(super) fn save(&self, store: &CredentialStore, account: &str) -> Result<(), String> {
        let packed =
            Zeroizing::new(serde_json::to_string(self).map_err(|error| error.to_string())?);
        store
            .store_credential(
                account,
                CredentialType::Token,
                CredentialValue::Token(packed.to_string()),
                "FTP workspace",
            )
            .map_err(|error| format!("Could not save FTP credentials: {error}"))
    }

    pub(super) fn configure_client(
        &mut self,
        config: &ClientConfig,
        password: Option<&str>,
    ) -> Result<bool, String> {
        if config.anonymous {
            return Ok(self.client.take().is_some());
        }
        if let Some(password) = password {
            self.client = Some(ClientSecret {
                scope: config.into(),
                password: password.into(),
            });
            return Ok(true);
        }
        self.client_password(config)?;
        Ok(false)
    }

    pub(super) fn client_password(
        &self,
        config: &ClientConfig,
    ) -> Result<Zeroizing<String>, String> {
        if config.anonymous {
            return Ok(Zeroizing::default());
        }
        self.client
            .as_ref()
            .filter(|secret| secret.scope == ClientScope::from(config))
            .map(|secret| Zeroizing::new(secret.password.clone()))
            .ok_or_else(|| "Enter the password for this FTP destination".into())
    }

    pub(super) fn configure_server(
        &mut self,
        config: &ServerConfig,
        password: Option<&str>,
    ) -> Result<bool, String> {
        let mut changed = false;
        if let Some(password) = password {
            let verifier = server_verifier(password)?;
            let server = self.server.get_or_insert_with(|| ServerSecret {
                username: String::new(),
                verifier: String::new(),
                generated: None,
            });
            server.username.clone_from(&config.username);
            server.verifier.zeroize();
            server.verifier = verifier;
            changed = true;
        }
        let secret = self
            .server
            .as_mut()
            .filter(|record| record.username == config.username)
            .ok_or("Enter the server account password")?;
        match (config.security, &config.identity) {
            (Security::ExplicitTls, Some(Identity::Generated { host })) => {
                if secret
                    .generated
                    .as_ref()
                    .is_none_or(|identity| identity.host != *host)
                {
                    secret.generated = Some(GeneratedIdentity::new(host)?);
                    changed = true;
                }
            }
            (Security::ExplicitTls, Some(Identity::Files { certificate, key })) => {
                ServerIdentity::read(certificate, key)?;
                changed |= secret.generated.take().is_some();
            }
            _ => {}
        }
        Ok(changed)
    }

    pub(super) fn server_material(
        &self,
        config: &ServerConfig,
    ) -> Result<(String, Option<ServerIdentity>), String> {
        let secret = self
            .server
            .as_ref()
            .filter(|record| record.username == config.username)
            .ok_or("Enter the server account password")?;
        let identity = match (config.security, &config.identity) {
            (Security::Plain, _) => None,
            (_, Some(Identity::Generated { host })) => Some(
                secret
                    .generated
                    .as_ref()
                    .filter(|identity| identity.host == *host)
                    .ok_or("Missing local FTPS identity")?
                    .material()?,
            ),
            (_, Some(Identity::Files { certificate, key })) => {
                Some(ServerIdentity::read(certificate, key)?)
            }
            _ => return Err("Missing FTPS server identity".into()),
        };
        Ok((secret.verifier.clone(), identity))
    }
}
