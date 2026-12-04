use std::sync::{atomic::AtomicBool, Arc, Weak};
use std::{net::SocketAddr, time::Duration};

use super::{
    client::Client,
    config::{ClientConfig, Security, ServerConfig},
    credentials::server_verifier,
    server::Server,
    tls::GeneratedIdentity,
    Runtime, SessionService,
};
use crate::{
    kernel::file_transfer::{
        FileTransfer, FileTransferOptions, OverwritePolicy, TransferProgressKind,
    },
    transfer::types::{BatchFileStatus, FileInfo},
};
use suppaftp::tokio::AsyncRustlsFtpStream;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zeroize::Zeroizing;

fn address() -> SocketAddr {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
}

#[tokio::test]
async fn ftps_detects_untrusted_peer_and_preserves_existing_file() {
    let root = tempfile::tempdir().unwrap();
    let trust = tempfile::tempdir().unwrap();
    let cert = trust.path().join("certificate.pem");
    let address = address();
    let passive = self::address().port();
    let identity = GeneratedIdentity::new("127.0.0.1").unwrap();
    let packed = serde_json::to_string(&identity).unwrap();
    let recovered: GeneratedIdentity = serde_json::from_str(&packed).unwrap();
    let material = recovered.material().unwrap();
    std::fs::write(&cert, &material.public_pem).unwrap();
    std::fs::write(root.path().join("original.txt"), b"original").unwrap();
    let server = Arc::new(
        Server::start(
            ServerConfig {
                bind: address,
                root: root.path().into(),
                username: "tester".into(),
                write_enabled: true,
                security: Security::ExplicitTls,
                passive_start: passive.saturating_sub(8),
                passive_end: passive.saturating_add(8),
                identity: None,
            },
            server_verifier("local-test-password").unwrap(),
            Some(material),
        )
        .await
        .unwrap(),
    );

    let config = |trusted| ClientConfig {
        host: "127.0.0.1".into(),
        port: address.port(),
        username: "tester".into(),
        anonymous: false,
        security: Security::ExplicitTls,
        trust_certificate: trusted,
    };
    let password = || Zeroizing::new("local-test-password".to_string());
    assert!(Client::connect(config(None), password(), Weak::new())
        .await
        .is_err());
    let workspace = Arc::new(Runtime::default());
    workspace.roles().server = Some(server.clone());
    assert!(server
        .local_trust_certificate(SocketAddr::new(address.ip(), 0))
        .is_none());
    let local = Client::connect(config(None), password(), Arc::downgrade(&workspace))
        .await
        .unwrap();
    assert!(local
        .list(None)
        .await
        .unwrap()
        .entries
        .iter()
        .any(|entry| entry.name == "original.txt"));
    local.stop();
    let client = Client::connect(config(Some(cert)), password(), Weak::new())
        .await
        .unwrap();
    let listing = client.list(None).await.unwrap();
    assert!(listing
        .entries
        .iter()
        .any(|entry| entry.name == "original.txt"));
    client
        .run(|ftp| {
            Box::pin(async move {
                let mut data = ftp
                    .put_with_stream("/fresh.txt")
                    .await
                    .map_err(|e| e.to_string())?;
                data.write_all(b"new").await.map_err(|e| e.to_string())?;
                data.finish().await.map_err(|e| e.to_string())?;
                Ok(())
            })
        })
        .await
        .expect("new remote file should upload");
    let rejected = client
        .run(|ftp| {
            Box::pin(async move {
                let mut data = ftp
                    .put_with_stream("/original.txt")
                    .await
                    .map_err(|e| e.to_string())?;
                data.write_all(b"replacement")
                    .await
                    .map_err(|e| e.to_string())?;
                data.finish().await.map_err(|e| e.to_string())
            })
        })
        .await;
    assert!(rejected.is_err(), "existing remote file must reject STOR");
    assert_eq!(
        std::fs::read(root.path().join("fresh.txt")).unwrap(),
        b"new"
    );
    assert_eq!(
        std::fs::read(root.path().join("original.txt")).unwrap(),
        b"original"
    );
    let source = trust.path().join("original.txt");
    std::fs::write(&source, b"save as new").unwrap();
    let (progress, mut events) = tokio::sync::mpsc::unbounded_channel();
    let named = trust.path().join("named.txt");
    std::fs::write(&named, b"named upload").unwrap();
    let named_result = client
        .send(
            &[FileInfo::from_path(named.to_str().unwrap()).unwrap()],
            Some("/"),
            &FileTransferOptions {
                overwrite_policy: OverwritePolicy::Skip,
                ..Default::default()
            },
            progress.clone(),
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();
    assert_eq!(
        named_result[0].status,
        BatchFileStatus::Completed,
        "{named_result:?}"
    );
    assert_eq!(
        std::fs::read(root.path().join("named.txt")).unwrap(),
        b"named upload"
    );
    let replacement = client
        .send(
            &[FileInfo::from_path(source.to_str().unwrap()).unwrap()],
            Some("/"),
            &FileTransferOptions {
                overwrite_policy: OverwritePolicy::Replace,
                ..Default::default()
            },
            progress.clone(),
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();
    assert_eq!(replacement[0].status, BatchFileStatus::Failed);
    assert_eq!(
        std::fs::read(root.path().join("original.txt")).unwrap(),
        b"original"
    );
    assert!(std::fs::read_dir(root.path()).unwrap().all(|entry| !entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".tauterm-upload-")));
    let uploaded = client
        .send(
            &[FileInfo::from_path(source.to_str().unwrap()).unwrap()],
            Some("/"),
            &FileTransferOptions {
                overwrite_policy: OverwritePolicy::KeepBoth,
                ..Default::default()
            },
            progress.clone(),
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();
    assert_eq!(
        uploaded[0].status,
        BatchFileStatus::Completed,
        "{uploaded:?}"
    );
    let saved = root.path().join(&uploaded[0].file_name);
    assert_eq!(std::fs::read(saved).unwrap(), b"save as new");
    while events.try_recv().is_ok() {}
    std::fs::write(trust.path().join("fresh.txt"), b"old download").unwrap();
    let downloaded = client
        .receive(
            trust.path().to_str().unwrap(),
            &["/fresh.txt".into(), "/named.txt".into()],
            &FileTransferOptions {
                overwrite_policy: OverwritePolicy::Replace,
                ..Default::default()
            },
            progress,
            Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();
    assert!(downloaded
        .iter()
        .all(|file| file.status == BatchFileStatus::Completed));
    let mut indexes = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event.kind == TransferProgressKind::FileStart {
            indexes.push((event.file_name, event.file_index));
        }
    }
    assert_eq!(indexes, [("fresh.txt".into(), 0), ("named.txt".into(), 1)]);
    assert_eq!(
        std::fs::read(trust.path().join("fresh.txt")).unwrap(),
        b"new"
    );
    assert!(std::fs::read_dir(root.path()).unwrap().all(|entry| !entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".tauterm-ftp-")));
    client.stop();
    tokio::task::spawn_blocking(move || workspace.shutdown())
        .await
        .unwrap();
    assert!(tokio::net::TcpStream::connect(address).await.is_err());
}

#[tokio::test]
async fn plain_read_only_server_serves_a_file_and_rejects_writes() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("hello.txt"), b"hello").unwrap();
    let address = address();
    let passive = self::address().port();
    let server = Server::start(
        ServerConfig {
            bind: address,
            root: root.path().into(),
            username: "tester".into(),
            write_enabled: false,
            security: Security::Plain,
            passive_start: passive.saturating_sub(8),
            passive_end: passive.saturating_add(8),
            identity: None,
        },
        server_verifier("local-test-password").unwrap(),
        None,
    )
    .await
    .unwrap();
    let mut ftp = AsyncRustlsFtpStream::connect(address).await.unwrap();
    ftp.login("tester", "local-test-password").await.unwrap();
    let mut data = ftp.retr_as_stream("/hello.txt").await.unwrap();
    let mut bytes = Vec::new();
    data.read_to_end(&mut bytes).await.unwrap();
    data.finish().await.unwrap();
    assert_eq!(bytes, b"hello");
    let mut data = ftp.put_with_stream("/denied.txt").await.unwrap();
    let _ = data.write_all(b"denied").await;
    assert!(data.finish().await.is_err());
    assert!(!root.path().join("denied.txt").exists());
    server.stop();
}

#[tokio::test]
async fn concurrent_uploads_commit_once_and_stop_discards_incomplete_file() {
    let root = tempfile::tempdir().unwrap();
    let address = address();
    let passive = self::address().port();
    let server = Server::start(
        ServerConfig {
            bind: address,
            root: root.path().into(),
            username: "tester".into(),
            write_enabled: true,
            security: Security::Plain,
            passive_start: passive.saturating_sub(8),
            passive_end: passive.saturating_add(8),
            identity: None,
        },
        server_verifier("local-test-password").unwrap(),
        None,
    )
    .await
    .unwrap();
    async fn login(address: SocketAddr) -> AsyncRustlsFtpStream {
        let mut client = AsyncRustlsFtpStream::connect(address).await.unwrap();
        client.login("tester", "local-test-password").await.unwrap();
        client
    }
    let (mut first, mut second) = tokio::join!(login(address), login(address));
    let mut first_upload = first.put_with_stream("/same.txt").await.unwrap();
    let mut second_upload = second.put_with_stream("/same.txt").await.unwrap();
    first_upload.write_all(b"first").await.unwrap();
    second_upload.write_all(b"second").await.unwrap();
    let (first_result, second_result) = tokio::join!(first_upload.finish(), second_upload.finish());
    assert_ne!(first_result.is_ok(), second_result.is_ok());
    let expected: &[u8] = if first_result.is_ok() {
        b"first"
    } else {
        b"second"
    };
    assert_eq!(
        std::fs::read(root.path().join("same.txt")).unwrap(),
        expected
    );
    let mut partial = first.put_with_stream("/partial.txt").await.unwrap();
    partial.write_all(b"in progress").await.unwrap();
    tokio::time::timeout(Duration::from_secs(4), async {
        while std::fs::read_dir(root.path()).unwrap().count() == 1 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        server.stop();
        while std::fs::read_dir(root.path()).unwrap().count() != 1 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    drop(partial);
    assert!(!root.path().join("partial.txt").exists());
}
