use std::{
    future::Future,
    net::{IpAddr, SocketAddr},
    ops::{Deref, DerefMut},
    pin::Pin,
    sync::Weak,
    time::{Duration, UNIX_EPOCH},
};

use serde::Serialize;
use suppaftp::{
    list::File,
    tokio::{AsyncRustlsConnector, AsyncRustlsFtpStream, AsyncRustlsStream, TransferStream},
    types::{FileType, Mode, Response},
    FtpError, FtpResult, Status,
};
use tokio::{io::AsyncReadExt, net::TcpStream, sync::Mutex};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use super::{
    config::{clean_arg, ClientConfig, Security},
    tls, Runtime,
};

pub(super) struct Stream {
    ftp: AsyncRustlsFtpStream,
    try_pasv: bool,
}

impl Deref for Stream {
    type Target = AsyncRustlsFtpStream;
    fn deref(&self) -> &Self::Target {
        &self.ftp
    }
}

impl DerefMut for Stream {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.ftp
    }
}

type Data = TransferStream<AsyncRustlsStream>;
type OpenData<'a, T> = Pin<Box<dyn Future<Output = FtpResult<T>> + Send + 'a>>;

impl Stream {
    async fn open_data<T>(
        &mut self,
        open: impl for<'a> Fn(&'a mut AsyncRustlsFtpStream) -> OpenData<'a, T> + Send,
    ) -> FtpResult<T> {
        match open(&mut self.ftp).await {
            Err(error) if self.try_pasv && unsupported(&error) => {
                // An explicit unsupported reply permits a fallback before transfer starts.
                self.try_pasv = false;
                self.ftp.set_mode(Mode::Passive);
                open(&mut self.ftp).await
            }
            result => result,
        }
    }

    pub async fn retrieve(&mut self, path: &str) -> FtpResult<Data> {
        self.open_data(|ftp| {
            let path = path.to_owned();
            Box::pin(async move { ftp.retr_as_stream(path).await })
        })
        .await
    }

    pub async fn store(&mut self, path: &str) -> FtpResult<Data> {
        self.open_data(|ftp| {
            let path = path.to_owned();
            Box::pin(async move { ftp.put_with_stream(path).await })
        })
        .await
    }

    pub async fn data_command(
        &mut self,
        command: &'static str,
        expected: &'static [Status],
    ) -> FtpResult<(Response, Data)> {
        self.open_data(|ftp| {
            Box::pin(async move { ftp.custom_data_command(command, expected).await })
        })
        .await
    }
}
pub(super) const COMMAND_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_LISTING_BYTES: u64 = 16 * 1024 * 1024;
pub(super) type Operation<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

pub(super) struct Client {
    pub(super) id: String,
    config: ClientConfig,
    password: Zeroizing<String>,
    workspace: Weak<Runtime>,
    stream: Mutex<Option<Stream>>,
    stop: CancellationToken,
}

#[derive(Serialize)]
pub(crate) struct Listing {
    pub path: String,
    pub entries: Vec<Entry>,
}

#[derive(Serialize)]
pub(crate) struct Entry {
    pub name: String,
    pub path: String,
    pub entry_type: &'static str,
    pub size: Option<u64>,
    pub modified: Option<u64>,
    pub accessed: Option<u64>,
    pub permissions: Option<String>,
}

impl Client {
    pub async fn connect(
        config: ClientConfig,
        password: Zeroizing<String>,
        workspace: Weak<Runtime>,
    ) -> Result<Self, String> {
        let client = Self {
            id: uuid::Uuid::new_v4().to_string(),
            config,
            password,
            workspace,
            stream: Mutex::new(None),
            stop: CancellationToken::new(),
        };
        *client.stream.lock().await = Some(client.open().await?);
        Ok(client)
    }

    async fn open(&self) -> Result<Stream, String> {
        tokio::time::timeout(COMMAND_TIMEOUT, async {
            let config = &self.config;
            let socket = TcpStream::connect((config.host.as_str(), config.port))
                .await
                .map_err(|error| format!("FTP control connection failed: {error}"))?;
            let peer = socket.peer_addr().map_err(|error| error.to_string())?;
            let mut ftp = AsyncRustlsFtpStream::connect_with_stream(socket)
                .await
                .map_err(protocol_error)?;
            ftp = ftp.passive_stream_builder(move |endpoint| {
                Box::pin(async move {
                    TcpStream::connect(SocketAddr::new(peer.ip(), endpoint.port()))
                        .await
                        .map_err(FtpError::ConnectionError)
                })
            });
            ftp.set_mode(Mode::ExtendedPassive);
            if config.security == Security::ExplicitTls {
                let extra_ca = config.trust_certificate.as_deref();
                let host_is_loopback = config.host.eq_ignore_ascii_case("localhost")
                    || config
                        .host
                        .parse::<IpAddr>()
                        .is_ok_and(|ip| ip.is_loopback());
                let local_certificate = if extra_ca.is_none() && host_is_loopback {
                    self.workspace.upgrade().and_then(|workspace| {
                        workspace
                            .roles()
                            .server
                            .as_ref()?
                            .local_trust_certificate(peer)
                    })
                } else {
                    None
                };
                let tls_config = tls::client_config(extra_ca, local_certificate)?;
                let connector = tokio_rustls::TlsConnector::from(tls_config);
                ftp = ftp
                    .into_secure(AsyncRustlsConnector::from(connector), &config.host)
                    .await
                    .map_err(|error| {
                        format!("FTPS negotiation failed: {}", protocol_error(error))
                    })?;
            }
            let (name, password) = if config.anonymous {
                ("anonymous", "tauterm@localhost")
            } else {
                (config.username.as_str(), self.password.as_str())
            };
            clean_arg(password)?;
            ftp.login(name, password)
                .await
                .map_err(|_| "FTP authentication failed".to_string())?;
            ftp.transfer_type(FileType::Binary)
                .await
                .map_err(protocol_error)?;
            Ok(Stream {
                ftp,
                try_pasv: peer.is_ipv4(),
            })
        })
        .await
        .map_err(|_| "FTP connection timed out".to_string())?
    }

    pub fn stop(&self) {
        self.stop.cancel();
        if let Ok(mut stream) = self.stream.try_lock() {
            stream.take();
        }
    }

    pub async fn run<T>(
        &self,
        action: impl for<'a> FnOnce(&'a mut Stream) -> Operation<'a, T> + Send,
    ) -> Result<T, String> {
        let mut guard = tokio::select! {
            biased;
            _ = self.stop.cancelled() => return Err("FTP session closed".into()),
            guard = self.stream.lock() => guard,
        };
        // Only a completed operation may return the socket to the session. Dropping a
        // caller mid-command must discard any remaining replies along with the socket.
        let mut stream = match guard.take() {
            Some(stream) => stream,
            None => tokio::select! {
                biased;
                _ = self.stop.cancelled() => return Err("FTP session closed".into()),
                result = self.open() => result?,
            },
        };
        let result = tokio::select! {
            biased;
            _ = self.stop.cancelled() => Err("FTP session closed".into()),
            result = action(&mut stream) => result,
        };
        if result.is_ok() {
            *guard = Some(stream);
        }
        result
    }

    pub async fn list(&self, path: Option<String>) -> Result<Listing, String> {
        self.run(move |ftp| {
            Box::pin(async move {
                tokio::time::timeout(COMMAND_TIMEOUT, list_inner(ftp, path.as_deref()))
                    .await
                    .map_err(|_| "FTP directory listing timed out".to_string())?
            })
        })
        .await
    }

    pub async fn mutate(&self, action: Mutation) -> Result<(), String> {
        self.run(move |ftp| {
            Box::pin(async move {
                tokio::time::timeout(COMMAND_TIMEOUT, async {
                    match action {
                        Mutation::Mkdir { path } => ftp.mkdir(clean_path(&path)?).await,
                        Mutation::Delete { path, directory } if directory => {
                            ftp.rmdir(clean_path(&path)?).await
                        }
                        Mutation::Delete { path, .. } => ftp.rm(clean_path(&path)?).await,
                    }
                    .map_err(protocol_error)
                })
                .await
                .map_err(|_| "FTP filesystem operation timed out".to_string())?
            })
        })
        .await
    }
}

#[derive(serde::Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub(crate) enum Mutation {
    Mkdir { path: String },
    Delete { path: String, directory: bool },
}

pub(super) fn clean_path(path: &str) -> Result<&str, String> {
    clean_arg(path)?;
    if path.is_empty() || path.contains('\\') || path.split('/').any(|part| part == "..") {
        return Err("Invalid FTP path".into());
    }
    Ok(path)
}

pub(super) fn join(dir: &str, name: &str) -> Result<String, String> {
    clean_arg(name)?;
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
        return Err("Invalid FTP file name".into());
    }
    Ok(format!("{}/{name}", clean_path(dir)?.trim_end_matches('/')))
}

pub(super) fn protocol_error(error: FtpError) -> String {
    match error {
        FtpError::UnexpectedResponse(response) => format!(
            "FTP server rejected the operation ({})",
            response.status as u32
        ),
        other => other.to_string(),
    }
}

fn unsupported(error: &FtpError) -> bool {
    matches!(error, FtpError::UnexpectedResponse(response) if matches!(response.status as u32, 500 | 502 | 504 | 522))
}

pub(super) async fn list_inner(ftp: &mut Stream, path: Option<&str>) -> Result<Listing, String> {
    if let Some(path) = path {
        ftp.cwd(clean_path(path)?).await.map_err(protocol_error)?;
    }
    let path = ftp.pwd().await.map_err(protocol_error)?;
    clean_path(&path)?;
    let entries = match read_listing(ftp, "MLSD").await {
        Ok(lines) => lines
            .lines()
            .map(|line| parse_machine_entry(&path, line))
            .collect::<Result<Vec<_>, _>>()?,
        Err(error) if unsupported(&error) => read_listing(ftp, "LIST")
            .await
            .map_err(protocol_error)?
            .lines()
            .map(|line| parse_list_entry(&path, line))
            .collect::<Result<Vec<_>, _>>()?,
        Err(error) => return Err(protocol_error(error)),
    };
    Ok(Listing {
        path,
        entries: entries.into_iter().flatten().collect(),
    })
}

async fn read_listing(ftp: &mut Stream, command: &'static str) -> Result<String, FtpError> {
    let (_, mut data) = ftp
        .data_command(command, &[Status::AlreadyOpen, Status::AboutToSend])
        .await?;
    let mut bytes = Vec::new();
    (&mut data)
        .take(MAX_LISTING_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(FtpError::ConnectionError)?;
    if bytes.len() as u64 > MAX_LISTING_BYTES {
        return Err(FtpError::ConnectionError(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "FTP directory listing is too large",
        )));
    }
    data.finish().await?;
    String::from_utf8(bytes).map_err(|_| {
        FtpError::ConnectionError(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "FTP directory is not valid UTF-8",
        ))
    })
}

fn parse_machine_entry(dir: &str, line: &str) -> Result<Option<Entry>, String> {
    let (facts, name) = line
        .split_once(' ')
        .ok_or("Invalid FTP machine directory entry")?;
    if matches!(name, "." | "..") {
        return Ok(None);
    }
    let mut entry = Entry {
        name: name.into(),
        path: join(dir, name)?,
        entry_type: "other",
        size: None,
        modified: None,
        accessed: None,
        permissions: None,
    };
    for fact in facts.split(';').filter(|fact| !fact.is_empty()) {
        let (key, value) = fact.split_once('=').ok_or("Invalid FTP file fact")?;
        match key.to_ascii_lowercase().as_str() {
            "type" => {
                entry.entry_type = match value.to_ascii_lowercase().as_str() {
                    "cdir" | "pdir" => return Ok(None),
                    "dir" => "directory",
                    "file" => "file",
                    kind if kind.starts_with("os.unix=slink") => "symlink",
                    _ => "other",
                }
            }
            "size" => entry.size = value.parse().ok(),
            "modify" => {
                entry.modified = chrono::NaiveDateTime::parse_from_str(
                    value.split('.').next().unwrap_or(value),
                    "%Y%m%d%H%M%S",
                )
                .ok()
                .and_then(|time| time.and_utc().timestamp().try_into().ok())
            }
            _ => {}
        }
    }
    Ok(Some(entry))
}

fn parse_list_entry(dir: &str, line: &str) -> Result<Option<Entry>, String> {
    if line.starts_with("total ") {
        return Ok(None);
    }
    let file = File::try_from(line).map_err(|_| "Unsupported FTP LIST format".to_string())?;
    let name = file.name();
    if matches!(name, "." | "..") {
        return Ok(None);
    }
    let entry_type = if file.is_directory() {
        "directory"
    } else if file.is_file() {
        "file"
    } else if file.is_symlink() {
        "symlink"
    } else {
        "other"
    };
    Ok(Some(Entry {
        name: name.into(),
        path: join(dir, name)?,
        entry_type,
        size: file.is_file().then_some(file.size() as u64),
        modified: file
            .modified()
            .duration_since(UNIX_EPOCH)
            .ok()
            .map(|time| time.as_secs()),
        accessed: None,
        permissions: None,
    }))
}
