use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use suppaftp::Status;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::mpsc::UnboundedSender,
};

use crate::{
    kernel::file_transfer::{
        FileTransfer, FileTransferError, FileTransferOptions, OverwritePolicy, ProgressPosition,
        TransferDirection, TransferRateMeter, UnifiedProgress,
    },
    transfer::{
        local_files::{
            commit_local_temp, local_safe_component, resolve_local_destination,
            sibling_local_artifact,
        },
        types::{BatchFileResult, BatchFileStatus, FileInfo},
    },
};

use super::{
    client::{clean_path, join, protocol_error, Client, Stream, COMMAND_TIMEOUT},
    NO_REPLACE_SITE, PLUGIN_ID,
};

async fn cancelled(flag: &AtomicBool) {
    while !flag.load(Ordering::Acquire) {
        tokio::time::sleep(Duration::from_millis(75)).await;
    }
}

async fn timed<T>(future: impl Future<Output = Result<T, String>>) -> Result<T, String> {
    tokio::time::timeout(COMMAND_TIMEOUT, future)
        .await
        .map_err(|_| "FTP operation timed out".to_string())?
}

struct Progress {
    tx: UnboundedSender<UnifiedProgress>,
    pos: ProgressPosition,
    direction: TransferDirection,
}

impl Progress {
    fn start(&self, name: &str, size: u64) {
        let _ = self.tx.send(UnifiedProgress::file_start(
            PLUGIN_ID,
            name,
            size,
            self.pos,
            self.direction,
        ));
    }

    fn finish(
        &mut self,
        name: &str,
        result: Result<Option<(String, u64)>, String>,
    ) -> BatchFileResult {
        let (name, size, status, error) = match result {
            Ok(Some((name, size))) => (name, size, BatchFileStatus::Completed, None),
            Ok(None) => (name.into(), 0, BatchFileStatus::Skipped, None),
            Err(error) => (name.into(), 0, BatchFileStatus::Failed, Some(error)),
        };
        self.pos.aggregate_bytes += size;
        let _ = self.tx.send(UnifiedProgress::file_complete(
            PLUGIN_ID,
            &name,
            size,
            self.pos,
            self.direction,
            status != BatchFileStatus::Failed,
            error.clone(),
        ));
        self.pos.file_index += 1;
        BatchFileResult {
            file_name: name,
            status,
            size,
            error,
        }
    }

    async fn copy(
        &self,
        name: &str,
        size: u64,
        mut from: impl AsyncRead + Unpin,
        mut to: impl AsyncWrite + Unpin,
    ) -> Result<u64, String> {
        let mut buffer = vec![0; 128 * 1024];
        let mut done = 0;
        let mut tick = Instant::now();
        let mut meter = TransferRateMeter::new(Duration::from_secs(1), Duration::from_millis(100));
        meter.sample(0);
        loop {
            let count = timed(async {
                from.read(&mut buffer)
                    .await
                    .map_err(|error| error.to_string())
            })
            .await?;
            if count == 0 {
                return Ok(done);
            }
            timed(async {
                to.write_all(&buffer[..count])
                    .await
                    .map_err(|error| error.to_string())
            })
            .await?;
            done += count as u64;
            if tick.elapsed() >= Duration::from_millis(100) || done == size {
                let mut pos = self.pos;
                pos.aggregate_bytes += done;
                let _ = self.tx.send(UnifiedProgress::chunk_with_speed(
                    PLUGIN_ID,
                    name,
                    done,
                    size,
                    pos,
                    self.direction,
                    meter.sample(done),
                ));
                tick = Instant::now();
            }
        }
    }
}

async fn upload(
    ftp: &mut Stream,
    file: &FileInfo,
    dir: Option<&str>,
    policy: OverwritePolicy,
    progress: &Progress,
) -> Result<Option<(String, u64)>, String> {
    if file.is_dir {
        return Err("Select files for FTP upload".into());
    }
    let dir = match dir {
        Some(dir) => clean_path(dir)?.to_string(),
        None => timed(async { ftp.pwd().await.map_err(protocol_error) }).await?,
    };
    let destination = join(&dir, &file.name)?;
    let source = tokio::fs::File::open(&file.path)
        .await
        .map_err(|error| error.to_string())?;
    if policy == OverwritePolicy::Skip
        && timed(async { Ok(ftp.size(&destination).await.is_ok()) }).await?
    {
        return Ok(None);
    }
    if policy != OverwritePolicy::KeepBoth && supports_named_creation(ftp).await? {
        let count = store_named(ftp, file, source, &destination, progress).await?;
        return Ok(Some((file.name.clone(), count)));
    }
    if policy == OverwritePolicy::Skip {
        return Err("FTP cannot guarantee creating the original name without replacing a file. Choose Save as new or authorize replacement.".into());
    }
    if policy == OverwritePolicy::KeepBoth {
        timed(async { ftp.cwd(&dir).await.map_err(protocol_error) }).await?;
        let (response, mut data) = timed(async {
            ftp.data_command(
                "STOU",
                &[
                    Status::AlreadyOpen,
                    Status::AboutToSend,
                    Status::RequestedFileActionOk,
                ],
            )
            .await
            .map_err(protocol_error)
        })
        .await?;
        let reply = response.as_string().unwrap_or_default();
        let assigned = unique_name(&reply);
        let copied = progress
            .copy(&file.name, file.size, source, &mut data)
            .await;
        let size = copied?;
        timed(async {
            data.shutdown().await.map_err(|error| error.to_string())?;
            // The generic data-command stream does not know STOU is an upload.
            // Read the peer's close before dropping the TLS socket.
            match tokio::io::copy(&mut data, &mut tokio::io::sink()).await {
                Ok(_) => {}
                // There is no inbound file body on STOU. A server can close its
                // receive-only TLS socket without sending an alert. Completion
                // still requires the authenticated control reply below.
                Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => {}
                Err(error) => return Err(error.to_string()),
            }
            data.finish().await.map_err(protocol_error)
        })
        .await?;
        return Ok(Some((
            assigned.unwrap_or_else(|| "Server-assigned file".into()),
            size,
        )));
    }
    let temporary = join(&dir, &format!(".tauterm-upload-{}", uuid::Uuid::new_v4()))?;
    let result = async {
        let count = store_named(ftp, file, source, &temporary, progress).await?;
        timed(async {
            ftp.rename(&temporary, &destination)
                .await
                .map_err(protocol_error)
        })
        .await?;
        Ok(Some((file.name.clone(), count)))
    }
    .await;
    if result.is_err() {
        let _ = timed(async { ftp.rm(&temporary).await.map_err(protocol_error) }).await;
    }
    result
}

async fn supports_named_creation(ftp: &mut Stream) -> Result<bool, String> {
    timed(async {
        match ftp
            .custom_command(format!("SITE {NO_REPLACE_SITE}"), &[Status::CommandOk])
            .await
        {
            Ok(response) => Ok(response
                .as_string()
                .is_ok_and(|line| line.trim() == format!("200 {NO_REPLACE_SITE}"))),
            Err(suppaftp::FtpError::UnexpectedResponse(_)) => Ok(false),
            Err(error) => Err(protocol_error(error)),
        }
    })
    .await
}

async fn store_named(
    ftp: &mut Stream,
    file: &FileInfo,
    source: tokio::fs::File,
    path: &str,
    progress: &Progress,
) -> Result<u64, String> {
    let mut data = timed(async { ftp.store(path).await.map_err(protocol_error) }).await?;
    let count = progress
        .copy(&file.name, file.size, source, &mut data)
        .await?;
    if count != file.size {
        return Err("Local source size changed during FTP upload".into());
    }
    timed(async { data.finish().await.map_err(protocol_error) }).await?;
    Ok(count)
}

fn unique_name(reply: &str) -> Option<String> {
    let (_, reply) = reply.trim().split_once(' ')?;
    let name = reply.trim().strip_prefix("FILE: ").unwrap_or(reply.trim());
    (!name.is_empty() && clean_path(name).is_ok()).then(|| name.to_string())
}

struct LocalTemp(PathBuf);

impl Drop for LocalTemp {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_file(&self.0) {
            if error.kind() != std::io::ErrorKind::NotFound {
                log::warn!("Could not remove FTP download temporary file: {error}");
            }
        }
    }
}

struct StagedDownload {
    temporary: LocalTemp,
    target: PathBuf,
    size: u64,
}

async fn download(
    ftp: &mut Stream,
    path: &str,
    target: &Path,
    policy: OverwritePolicy,
    progress: &Progress,
) -> Result<Option<StagedDownload>, String> {
    let path = clean_path(path)?;
    let Some(target) = resolve_local_destination(target, policy).await? else {
        return Ok(None);
    };
    let path_to_create = sibling_local_artifact(&target, "part");
    let (file, temporary) = tokio::task::spawn_blocking(move || {
        let file = std::fs::File::create_new(&path_to_create)?;
        Ok::<_, std::io::Error>((file, LocalTemp(path_to_create)))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())?;
    let mut file = tokio::fs::File::from_std(file);
    let size = timed(async { Ok(ftp.size(path).await.unwrap_or_default() as u64) }).await?;
    let mut data = timed(async { ftp.retrieve(path).await.map_err(protocol_error) }).await?;
    let name = path.rsplit('/').next().unwrap_or(path);
    let count = progress.copy(name, size, &mut data, &mut file).await?;
    timed(async { data.finish().await.map_err(protocol_error) }).await?;
    if size > 0 && size != count {
        return Err("FTP source size changed during the download".into());
    }
    file.flush().await.map_err(|error| error.to_string())?;
    file.sync_all().await.map_err(|error| error.to_string())?;
    drop(file);
    Ok(Some(StagedDownload {
        temporary,
        target,
        size: count,
    }))
}

#[async_trait::async_trait]
impl FileTransfer for Client {
    fn provider_id(&self) -> Option<&str> {
        Some(&self.id)
    }

    fn protocol(&self) -> &str {
        PLUGIN_ID
    }

    async fn send(
        &self,
        files: &[FileInfo],
        remote_dir: Option<&str>,
        options: &FileTransferOptions,
        tx: UnboundedSender<UnifiedProgress>,
        cancel: Arc<AtomicBool>,
    ) -> Result<Vec<BatchFileResult>, FileTransferError> {
        let mut progress = Progress {
            tx,
            pos: ProgressPosition {
                file_index: 0,
                total_files: files.len(),
                aggregate_bytes: 0,
                aggregate_total: files.iter().map(|file| file.size).sum(),
            },
            direction: TransferDirection::Send,
        };
        let mut results = Vec::with_capacity(files.len());
        for file in files {
            progress.start(&file.name, file.size);
            let event_name = file.name.clone();
            let source = file.clone();
            let dir = remote_dir.map(str::to_string);
            let policy = options.overwrite_policy;
            let context = Progress {
                tx: progress.tx.clone(),
                pos: progress.pos,
                direction: progress.direction,
            };
            let result = tokio::select! {
                biased;
                _ = cancelled(&cancel) => return Err(FileTransferError::Cancelled),
                result = self.run(move |ftp| Box::pin(async move { upload(ftp, &source, dir.as_deref(), policy, &context).await })) => result,
            };
            results.push(progress.finish(&event_name, result));
        }
        Ok(results)
    }

    async fn receive(
        &self,
        download_dir: &str,
        remote_paths: &[String],
        options: &FileTransferOptions,
        tx: UnboundedSender<UnifiedProgress>,
        cancel: Arc<AtomicBool>,
    ) -> Result<Vec<BatchFileResult>, FileTransferError> {
        let mut progress = Progress {
            tx,
            pos: ProgressPosition {
                file_index: 0,
                total_files: remote_paths.len(),
                aggregate_bytes: 0,
                aggregate_total: 0,
            },
            direction: TransferDirection::Receive,
        };
        let mut results = Vec::with_capacity(remote_paths.len());
        for (index, path) in remote_paths.iter().enumerate() {
            let name = local_safe_component(path.rsplit('/').next().unwrap_or(path))?;
            let target = options
                .destination_paths
                .get(index)
                .map(PathBuf::from)
                .unwrap_or_else(|| Path::new(download_dir).join(&name));
            if !target.is_absolute() {
                return Err(FileTransferError::Other(
                    "Select an absolute download path".into(),
                ));
            }
            progress.start(&name, 0);
            let remote = path.clone();
            let policy = options.overwrite_policy;
            let context = Progress {
                tx: progress.tx.clone(),
                pos: progress.pos,
                direction: progress.direction,
            };
            let staged = tokio::select! {
                biased;
                _ = cancelled(&cancel) => return Err(FileTransferError::Cancelled),
                result = self.run(move |ftp| Box::pin(async move { download(ftp, &remote, &target, policy, &context).await })) => result,
            };
            if cancel.load(Ordering::Acquire) {
                return Err(FileTransferError::Cancelled);
            }
            let result = match staged {
                Ok(Some(download)) => {
                    commit_local_temp(&download.temporary.0, &download.target, policy)
                        .await
                        .map(|target| {
                            target.map(|target| {
                                (
                                    target
                                        .file_name()
                                        .unwrap_or_default()
                                        .to_string_lossy()
                                        .into_owned(),
                                    download.size,
                                )
                            })
                        })
                }
                Ok(None) => Ok(None),
                Err(error) => Err(error),
            };
            results.push(progress.finish(&name, result));
        }
        Ok(results)
    }
}
