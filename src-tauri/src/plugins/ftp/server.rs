use std::{
    collections::{BTreeMap, VecDeque},
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    ops::RangeInclusive,
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime},
};

use argon2::{password_hash::PasswordHash, Argon2, PasswordVerifier};
use cap_std::fs::{Dir, OpenOptions};
use libunftp::{
    notification::{EventMeta, PresenceEvent, PresenceListener},
    options::{
        Binder, FailedLoginsPolicy, FtpsRequired, Reply, ReplyCode, Shutdown, SiteCommandContext,
        SiteCommandHandler,
    },
    ServerBuilder,
};
use serde::Serialize;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{TcpSocket, TcpStream},
};
use tokio_util::sync::CancellationToken;
use unftp_core::{
    auth::{AuthenticationError, Authenticator, Credentials, DefaultUser, Principal},
    storage::{Error, ErrorKind, Fileinfo, Metadata, Permissions, StorageBackend},
};
use zeroize::Zeroizing;

use crate::transfer::local_files::local_safe_component;

use super::{
    config::{Security, ServerConfig},
    tls::ServerIdentity,
    NO_REPLACE_SITE,
};

const TEMP_PREFIX: &str = ".tauterm-ftp-";

#[derive(Debug)]
struct PassiveBinder;

#[async_trait::async_trait]
impl Binder for PassiveBinder {
    async fn bind(&mut self, ip: IpAddr, ports: RangeInclusive<u16>) -> io::Result<TcpSocket> {
        let first = u32::from(*ports.start());
        let count = u32::from(*ports.end()) - first + 1;
        let mut random = [0; 4];
        getrandom::fill(&mut random).map_err(|error| io::Error::other(error.to_string()))?;
        let start = u32::from_ne_bytes(random) % count;
        for offset in 0..count.min(64) {
            let socket = if ip.is_ipv4() {
                TcpSocket::new_v4()?
            } else {
                TcpSocket::new_v6()?
            };
            let port = (first + (start + offset) % count) as u16;
            // Keep the default exclusive bind. SO_REUSEADDR permits two
            // simultaneous passive listeners on the same endpoint on Windows.
            match socket.bind(SocketAddr::new(ip, port)) {
                Ok(()) => return Ok(socket),
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::AddrInUse | io::ErrorKind::PermissionDenied
                    ) => {}
                Err(error) => return Err(error),
            }
        }
        Err(io::ErrorKind::AddrInUse.into())
    }
}

fn temporary_name(name: &str) -> bool {
    name.get(..TEMP_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(TEMP_PREFIX))
}

struct Account {
    username: String,
    verifier: Arc<Zeroizing<String>>,
    attempts: Arc<tokio::sync::Semaphore>,
}

impl std::fmt::Debug for Account {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FtpAccount").finish_non_exhaustive()
    }
}

#[async_trait::async_trait]
impl Authenticator for Account {
    async fn authenticate(
        &self,
        username: &str,
        credentials: &Credentials,
    ) -> Result<Principal, AuthenticationError> {
        let password = credentials
            .password
            .as_ref()
            .filter(|value| value.len() <= 1024)
            .ok_or(AuthenticationError::BadPassword)?;
        let permit = self
            .attempts
            .clone()
            .try_acquire_owned()
            .map_err(|_| AuthenticationError::BadPassword)?;
        let password = Zeroizing::new(password.clone());
        let verifier = self.verifier.clone();
        let accepted = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            PasswordHash::new(&verifier).is_ok_and(|hash| {
                Argon2::default()
                    .verify_password(password.as_bytes(), &hash)
                    .is_ok()
            })
        })
        .await
        .unwrap_or(false);
        if !accepted || username != self.username {
            return Err(AuthenticationError::BadPassword);
        }
        Ok(Principal {
            username: username.into(),
        })
    }
}

#[derive(Clone, Serialize)]
pub(super) struct Activity {
    pub id: String,
    pub path: String,
    pub direction: &'static str,
    pub bytes: u64,
    pub state: &'static str,
}

#[derive(Debug, Clone, Default)]
struct Monitor(Arc<Mutex<MonitorState>>);

#[derive(Default, Debug)]
struct MonitorState {
    clients: BTreeMap<String, String>,
    active: BTreeMap<uuid::Uuid, (String, &'static str, u64)>,
    history: VecDeque<(uuid::Uuid, String, &'static str, u64, &'static str)>,
}

#[derive(Serialize)]
pub(crate) struct Status {
    address: SocketAddr,
    listening: bool,
    clients: Vec<String>,
    activities: Vec<Activity>,
    has_certificate: bool,
}

#[async_trait::async_trait]
impl PresenceListener for Monitor {
    async fn receive_presence_event(&self, event: PresenceEvent, meta: EventMeta) {
        let mut state = self.0.lock().unwrap_or_else(|error| error.into_inner());
        match event {
            PresenceEvent::LoggedIn => {
                state.clients.insert(meta.trace_id, meta.username);
            }
            PresenceEvent::LoggedOut => {
                state.clients.remove(&meta.trace_id);
            }
        }
    }
}

struct Record {
    id: uuid::Uuid,
    monitor: Monitor,
    success: bool,
}

impl Record {
    fn new(monitor: &Monitor, path: &Path, direction: &'static str) -> Self {
        let id = uuid::Uuid::new_v4();
        monitor
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .active
            .insert(id, (path.to_string_lossy().into_owned(), direction, 0));
        Self {
            id,
            monitor: monitor.clone(),
            success: false,
        }
    }

    fn update(&self, bytes: u64) {
        if let Some(record) = self
            .monitor
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .active
            .get_mut(&self.id)
        {
            record.2 = bytes;
        }
    }
}

impl Drop for Record {
    fn drop(&mut self) {
        let mut state = self
            .monitor
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some((path, direction, bytes)) = state.active.remove(&self.id) {
            let status = if self.success { "completed" } else { "failed" };
            state
                .history
                .push_front((self.id, path, direction, bytes, status));
            state.history.truncate(64);
        }
    }
}

#[derive(Debug, Clone)]
struct SharedDirectory {
    root: Arc<Dir>,
    write_enabled: bool,
    stopping: CancellationToken,
    monitor: Monitor,
}

#[derive(Debug)]
struct NoReplaceCapability;

#[async_trait::async_trait]
impl SiteCommandHandler<SharedDirectory, DefaultUser> for NoReplaceCapability {
    async fn handle(&self, context: &SiteCommandContext<SharedDirectory, DefaultUser>) -> Reply {
        if context.storage.write_enabled {
            Reply::new(ReplyCode::CommandOkay, NO_REPLACE_SITE)
        } else {
            Reply::new(ReplyCode::FileError, "FTP uploads are disabled")
        }
    }
}

fn denied() -> Error {
    ErrorKind::PermissionDenied.into()
}

fn relative_path(path: &Path) -> Result<PathBuf, Error> {
    let mut relative = PathBuf::new();
    for component in path.components() {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(name) => {
                let name = name.to_str().ok_or_else(denied)?;
                if temporary_name(name) || local_safe_component(name).is_err() {
                    return Err(denied());
                }
                relative.push(name);
            }
            _ => return Err(denied()),
        }
    }
    if relative.as_os_str().is_empty() {
        relative.push(".");
    }
    Ok(relative)
}

impl SharedDirectory {
    fn path(&self, path: &Path) -> Result<PathBuf, Error> {
        if self.stopping.is_cancelled() {
            return Err(ErrorKind::ConnectionClosed.into());
        }
        relative_path(path)
    }

    fn read_file(&self, path: &Path) -> Result<tokio::fs::File, Error> {
        let path = self.path(path)?;
        if !self.root.symlink_metadata(&path)?.is_file() {
            return Err(denied());
        }
        let file = self.root.open(path)?;
        if !file.metadata()?.is_file() {
            return Err(denied());
        }
        Ok(tokio::fs::File::from_std(file.into_std()))
    }
}

struct PendingFile<'a> {
    dir: &'a Dir,
    name: String,
}

impl Drop for PendingFile<'_> {
    fn drop(&mut self) {
        if let Err(error) = self.dir.remove_file(&self.name) {
            log::warn!("Could not remove FTP upload temporary file: {error}");
        }
    }
}

#[derive(Clone)]
struct EntryMetadata(cap_std::fs::Metadata, bool);

impl Metadata for EntryMetadata {
    fn len(&self) -> u64 {
        self.0.len()
    }
    fn is_dir(&self) -> bool {
        self.0.is_dir()
    }
    fn is_file(&self) -> bool {
        self.0.is_file()
    }
    fn is_symlink(&self) -> bool {
        self.0.is_symlink()
    }
    fn modified(&self) -> Result<SystemTime, Error> {
        Ok(self.0.modified()?.into_std())
    }
    fn gid(&self) -> u32 {
        0
    }
    fn uid(&self) -> u32 {
        0
    }
    fn permissions(&self) -> Permissions {
        Permissions(match (self.is_dir(), self.1) {
            (true, true) => 0o700,
            (true, false) => 0o500,
            (false, _) => 0o400,
        })
    }
}

async fn stream_copy<R, W>(
    mut reader: R,
    mut writer: W,
    record: &Record,
    stop: &CancellationToken,
) -> io::Result<u64>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buffer = vec![0; 64 * 1024];
    let mut total = 0;
    loop {
        let count = tokio::select! {
            biased;
            _ = stop.cancelled() => return Err(io::ErrorKind::ConnectionAborted.into()),
            result = tokio::time::timeout(Duration::from_secs(30), reader.read(&mut buffer)) => result??,
        };
        if count == 0 {
            return Ok(total);
        }
        tokio::select! {
            biased;
            _ = stop.cancelled() => return Err(io::ErrorKind::ConnectionAborted.into()),
            result = tokio::time::timeout(Duration::from_secs(30), writer.write_all(&buffer[..count])) => result??,
        }
        total += count as u64;
        record.update(total);
    }
}

#[async_trait::async_trait]
impl StorageBackend<DefaultUser> for SharedDirectory {
    type Metadata = EntryMetadata;

    async fn metadata<P: AsRef<Path> + Send + std::fmt::Debug>(
        &self,
        _: &DefaultUser,
        path: P,
    ) -> Result<EntryMetadata, Error> {
        let meta = self.root.symlink_metadata(self.path(path.as_ref())?)?;
        if !meta.is_file() && !meta.is_dir() {
            return Err(denied());
        }
        Ok(EntryMetadata(meta, self.write_enabled))
    }

    async fn list<P: AsRef<Path> + Send + std::fmt::Debug>(
        &self,
        _: &DefaultUser,
        path: P,
    ) -> Result<Vec<Fileinfo<PathBuf, EntryMetadata>>, Error> {
        let path = self.path(path.as_ref())?;
        let root = self.root.clone();
        let writable = self.write_enabled;
        tokio::task::spawn_blocking(move || {
            let mut entries = Vec::new();
            for result in root.read_dir(path)? {
                let entry = result?;
                let name = entry.file_name();
                let Some(text) = name.to_str() else { continue };
                if temporary_name(text) || local_safe_component(text).is_err() {
                    continue;
                }
                let meta = entry.metadata()?;
                if meta.is_dir() || meta.is_file() {
                    entries.push(Fileinfo {
                        path: name.into(),
                        metadata: EntryMetadata(meta, writable),
                    });
                }
                if entries.len() > 50_000 {
                    return Err(ErrorKind::LocalError.into());
                }
            }
            Ok(entries)
        })
        .await
        .map_err(|_| Error::from(ErrorKind::LocalError))?
    }

    async fn get<P: AsRef<Path> + Send + std::fmt::Debug>(
        &self,
        _: &DefaultUser,
        path: P,
        offset: u64,
    ) -> Result<Box<dyn AsyncRead + Send + Sync + Unpin>, Error> {
        if offset != 0 {
            return Err(denied());
        }
        Ok(Box::new(self.read_file(path.as_ref())?))
    }

    async fn get_into<'a, P, W: ?Sized>(
        &self,
        _: &DefaultUser,
        path: P,
        offset: u64,
        output: &'a mut W,
    ) -> Result<u64, Error>
    where
        P: AsRef<Path> + Send + std::fmt::Debug,
        W: AsyncWrite + Unpin + Sync + Send,
    {
        if offset != 0 {
            return Err(denied());
        }
        let mut record = Record::new(&self.monitor, path.as_ref(), "send");
        let count = stream_copy(
            self.read_file(path.as_ref())?,
            output,
            &record,
            &self.stopping,
        )
        .await?;
        record.success = true;
        Ok(count)
    }

    async fn put<P, R>(
        &self,
        _: &DefaultUser,
        reader: R,
        path: P,
        offset: u64,
    ) -> Result<u64, Error>
    where
        P: AsRef<Path> + Send + std::fmt::Debug,
        R: AsyncRead + Send + Sync + Unpin + 'static,
    {
        if !self.write_enabled || offset != 0 {
            return Err(denied());
        }
        let relative = self.path(path.as_ref())?;
        let destination = relative.file_name().ok_or_else(denied)?;
        let parent = relative
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let parent = self.root.open_dir(parent)?;
        let mut record = Record::new(&self.monitor, path.as_ref(), "receive");
        let name = format!("{TEMP_PREFIX}{}", uuid::Uuid::new_v4());
        let file = parent.open_with(&name, OpenOptions::new().write(true).create_new(true))?;
        let pending = PendingFile { dir: &parent, name };
        let mut file = tokio::fs::File::from_std(file.into_std());
        let count = stream_copy(reader, &mut file, &record, &self.stopping).await?;
        file.flush().await?;
        file.sync_all().await?;
        drop(file);
        if self.stopping.is_cancelled() {
            return Err(ErrorKind::ConnectionClosed.into());
        }
        parent.hard_link(&pending.name, &parent, destination)?;
        record.success = true;
        Ok(count)
    }

    async fn del<P: AsRef<Path> + Send + std::fmt::Debug>(
        &self,
        _: &DefaultUser,
        _: P,
    ) -> Result<(), Error> {
        Err(denied())
    }
    async fn mkd<P: AsRef<Path> + Send + std::fmt::Debug>(
        &self,
        _: &DefaultUser,
        _: P,
    ) -> Result<(), Error> {
        Err(denied())
    }
    async fn rename<P: AsRef<Path> + Send + std::fmt::Debug>(
        &self,
        _: &DefaultUser,
        _: P,
        _: P,
    ) -> Result<(), Error> {
        Err(denied())
    }
    async fn rmd<P: AsRef<Path> + Send + std::fmt::Debug>(
        &self,
        _: &DefaultUser,
        _: P,
    ) -> Result<(), Error> {
        Err(denied())
    }

    async fn cwd<P: AsRef<Path> + Send + std::fmt::Debug>(
        &self,
        _: &DefaultUser,
        path: P,
    ) -> Result<(), Error> {
        self.root.open_dir(self.path(path.as_ref())?)?;
        Ok(())
    }
}

pub(super) struct Server {
    address: SocketAddr,
    pub certificate: Option<String>,
    generated_certificate: Option<rustls::pki_types::CertificateDer<'static>>,
    stop: CancellationToken,
    finished: CancellationToken,
    monitor: Monitor,
}

impl Server {
    pub async fn start(
        config: ServerConfig,
        verifier: String,
        identity: Option<ServerIdentity>,
    ) -> Result<Self, String> {
        let stop = CancellationToken::new();
        let monitor = Monitor::default();
        let storage = SharedDirectory {
            root: Arc::new(
                Dir::open_ambient_dir(&config.root, cap_std::ambient_authority())
                    .map_err(|error| format!("Could not open FTP shared directory: {error}"))?,
            ),
            write_enabled: config.write_enabled,
            stopping: stop.clone(),
            monitor: monitor.clone(),
        };
        let shutdown = stop.clone();
        let mut builder = ServerBuilder::with_authenticator(
            Box::new(move || storage.clone()),
            Arc::new(Account {
                username: config.username,
                verifier: Arc::new(Zeroizing::new(verifier)),
                attempts: Arc::new(tokio::sync::Semaphore::new(4)),
            }),
        )
        .greeting("TauTerm FTP")
        .site_command(NO_REPLACE_SITE, NoReplaceCapability)
        .binder(PassiveBinder)
        .passive_ports(config.passive_start..=config.passive_end)
        .idle_session_timeout(120)
        .failed_logins_policy(FailedLoginsPolicy::default())
        .notify_presence(monitor.clone())
        .shutdown_indicator(async move {
            shutdown.cancelled().await;
            Shutdown::new().grace_period(Duration::from_secs(3))
        });
        let (certificate, generated_certificate) = match (config.security, identity) {
            (Security::ExplicitTls, Some(identity)) => {
                builder = builder
                    .ftps_manual::<PathBuf>(identity.config)
                    .ftps_required(FtpsRequired::All, FtpsRequired::All);
                (Some(identity.public_pem), identity.generated_certificate)
            }
            (Security::ExplicitTls, None) => return Err("FTPS server identity is required".into()),
            (Security::Plain, _) => (None, None),
        };
        let server = builder.build().map_err(|error| error.to_string())?;
        let address = config.bind;
        let probe_ip = match address.ip() {
            IpAddr::V4(ip) if ip.is_unspecified() => Ipv4Addr::LOCALHOST.into(),
            IpAddr::V6(ip) if ip.is_unspecified() => Ipv6Addr::LOCALHOST.into(),
            ip => ip,
        };
        // Poll the real listener first so a bind error wins over the readiness probe.
        let mut listen = Box::pin(server.listen(address.to_string()));
        let probe = async {
            loop {
                if TcpStream::connect((probe_ip, address.port())).await.is_ok() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        };
        tokio::select! {
            biased;
            result = &mut listen => return Err(result.err().map(|e| e.to_string()).unwrap_or_else(|| "FTP listener stopped during startup".into())),
            result = tokio::time::timeout(Duration::from_secs(3), probe) => result.map_err(|_| "FTP listener did not become ready".to_string())?,
        }
        let finished = CancellationToken::new();
        let notify_finished = finished.clone().drop_guard();
        tokio::spawn(async move {
            let _notify_finished = notify_finished;
            if let Err(error) = listen.await {
                log::warn!("FTP listener stopped: {error}");
            }
        });
        Ok(Self {
            address,
            stop,
            finished,
            monitor,
            certificate,
            generated_certificate,
        })
    }

    pub fn stop(&self) {
        self.stop.cancel();
    }

    pub async fn stop_and_wait(&self) {
        self.stop();
        self.finished.cancelled().await;
    }

    pub fn is_listening(&self) -> bool {
        !self.finished.is_cancelled() && !self.stop.is_cancelled()
    }

    pub fn local_trust_certificate(
        &self,
        peer: SocketAddr,
    ) -> Option<rustls::pki_types::CertificateDer<'static>> {
        let bind = self.address;
        let matches = bind == peer
            || (bind.ip().is_unspecified()
                && bind.is_ipv4() == peer.is_ipv4()
                && bind.port() == peer.port());
        if !self.is_listening() || !peer.ip().is_loopback() || !matches {
            return None;
        }
        self.generated_certificate.clone()
    }

    pub fn status(&self) -> Status {
        let state = self
            .monitor
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let activities = state
            .active
            .iter()
            .map(|(id, (path, direction, bytes))| Activity {
                id: id.to_string(),
                path: path.clone(),
                direction,
                bytes: *bytes,
                state: "active",
            })
            .chain(
                state
                    .history
                    .iter()
                    .map(|(id, path, direction, bytes, status)| Activity {
                        id: id.to_string(),
                        path: path.clone(),
                        direction,
                        bytes: *bytes,
                        state: status,
                    }),
            )
            .collect();
        Status {
            address: self.address,
            listening: self.is_listening(),
            clients: state.clients.values().cloned().collect(),
            activities,
            has_certificate: self.certificate.is_some(),
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop();
    }
}
