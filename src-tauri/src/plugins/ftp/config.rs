use std::{net::SocketAddr, path::PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Security {
    #[default]
    ExplicitTls,
    Plain,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct Profiles {
    pub(super) client: Option<ClientConfig>,
    pub(super) server: Option<ServerConfig>,
    /// Generation-specific credential reference owned by the saved asset. `None` for profiles
    /// that never use credentials (for example an anonymous-only client).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) credential_account: Option<String>,
}

impl Profiles {
    pub(super) fn uses_credentials(&self) -> bool {
        self.server.is_some()
            || self
                .client
                .as_ref()
                .is_some_and(|profile| !profile.anonymous)
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Role {
    Client,
    Server,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct ClientConfig {
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub security: Security,
    #[serde(default)]
    pub anonymous: bool,
    #[serde(default)]
    pub username: String,
    pub trust_certificate: Option<PathBuf>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct ServerConfig {
    pub bind: SocketAddr,
    pub root: PathBuf,
    pub username: String,
    #[serde(default)]
    pub security: Security,
    #[serde(default)]
    pub write_enabled: bool,
    pub passive_start: u16,
    pub passive_end: u16,
    pub identity: Option<Identity>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "source", rename_all = "snake_case")]
pub(super) enum Identity {
    Generated { host: String },
    Files { certificate: PathBuf, key: PathBuf },
}

pub(super) fn clean_arg(value: &str) -> Result<(), String> {
    if value.chars().any(char::is_control) {
        return Err("FTP command argument contains a control character".into());
    }
    Ok(())
}

fn valid_host(host: &str) -> bool {
    host.parse::<std::net::IpAddr>().is_ok()
        || (host.len() <= 253
            && host.split('.').all(|label| {
                !label.is_empty()
                    && label.len() <= 63
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            }))
}

impl ClientConfig {
    pub(super) fn validate(&self) -> Result<(), String> {
        if !valid_host(&self.host) || self.port == 0 {
            return Err("Enter a valid FTP server host and port".into());
        }
        if !self.anonymous {
            valid_username(&self.username)?;
        }
        Ok(())
    }
}

impl ServerConfig {
    pub(super) fn validate(&self) -> Result<(), String> {
        valid_username(&self.username)?;
        if self.username.eq_ignore_ascii_case("anonymous")
            || self.username.eq_ignore_ascii_case("ftp")
        {
            return Err("Choose a named FTP server account".into());
        }
        if !self.root.is_absolute() || self.bind.port() == 0 {
            return Err("Select an absolute shared directory and a listening port".into());
        }
        if self.passive_start < 1024
            || self.passive_end < self.passive_start
            || (self.passive_start..=self.passive_end).contains(&self.bind.port())
        {
            return Err("Choose a valid passive port range separate from the control port".into());
        }
        if self.security == Security::ExplicitTls {
            match &self.identity {
                Some(Identity::Generated { host }) if valid_host(host) => {}
                Some(Identity::Files { certificate, key })
                    if certificate.is_absolute() && key.is_absolute() => {}
                _ => return Err("Configure an FTPS certificate and private key".into()),
            }
        }
        Ok(())
    }
}

fn valid_username(username: &str) -> Result<(), String> {
    clean_arg(username)?;
    if username.is_empty() || username.trim() != username || username.len() > 128 {
        return Err("Enter a valid FTP username".into());
    }
    Ok(())
}
