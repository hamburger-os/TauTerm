use argon2::{password_hash::PasswordHash, Argon2, PasswordVerifier};
use std::sync::{atomic::AtomicBool, Arc, Weak};
use std::{net::SocketAddr, time::Duration};

use super::{
    client::Client,
    config::{ClientConfig, Identity, Profiles, Role, Security, ServerConfig},
    credentials::{server_verifier, Secrets},
    prepare_connect_params, resolve_start_profile,
    server::Server,
    tls::GeneratedIdentity,
    Runtime, SessionService, StartProfile,
};
use crate::app_error::AppError;
use crate::{
    kernel::file_transfer::{
        FileTransfer, FileTransferOptions, OverwritePolicy, TransferProgressKind,
    },
    kernel::session_store::SessionStore,
    security::credential_store::CredentialStore,
    transfer::types::{BatchFileStatus, FileInfo},
};
use suppaftp::tokio::AsyncRustlsFtpStream;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zeroize::Zeroizing;

/// These three tests start a real loopback FTP server and reserve a passive-port window around
/// an OS-assigned ephemeral port. Serialize them so two windows cannot overlap and steal each
/// other's data connections under parallel `cargo test`.
static LOOPBACK_SERVER_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn test_account(asset_id: &str, generation: &str) -> String {
    crate::security::credential_ref::CredentialRef {
        plugin_id: "ftp".to_string(),
        asset_id: asset_id.to_string(),
        purpose: "workspace".to_string(),
        generation: generation.to_string(),
    }
    .account()
}

fn address() -> SocketAddr {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
}

#[tokio::test]
async fn ftps_detects_untrusted_peer_and_preserves_existing_file() {
    let _server_slot = LOOPBACK_SERVER_TEST_LOCK.lock().await;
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
    let _server_slot = LOOPBACK_SERVER_TEST_LOCK.lock().await;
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
    let _server_slot = LOOPBACK_SERVER_TEST_LOCK.lock().await;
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

fn test_credential_store(dir: &tempfile::TempDir) -> CredentialStore {
    let store = CredentialStore::with_data_dir(dir.path().to_path_buf());
    if !store.status().native_available {
        store
            .unlock_fallback("tauterm ftp plugin tests")
            .expect("fallback credential vault should unlock for tests");
    }
    store
}

fn test_client(anonymous: bool) -> ClientConfig {
    ClientConfig {
        host: "127.0.0.1".into(),
        port: 2121,
        security: Security::Plain,
        anonymous,
        username: if anonymous {
            String::new()
        } else {
            "engineer".into()
        },
        trust_certificate: None,
    }
}

fn test_server(
    root: &std::path::Path,
    security: Security,
    identity: Option<Identity>,
) -> ServerConfig {
    ServerConfig {
        bind: "127.0.0.1:2121".parse().unwrap(),
        root: root.to_path_buf(),
        username: "engineer".into(),
        security,
        write_enabled: false,
        passive_start: 50000,
        passive_end: 50031,
        identity,
    }
}

fn test_profiles(
    client: Option<ClientConfig>,
    server: Option<ServerConfig>,
    credential_account: Option<&str>,
) -> Profiles {
    Profiles {
        client,
        server,
        credential_account: credential_account.map(str::to_string),
    }
}

fn expect_start_error(result: Result<StartProfile, AppError>) -> AppError {
    match result {
        Ok(_) => panic!("expected the role profile to be rejected"),
        Err(error) => error,
    }
}

#[test]
fn temporary_connect_moves_password_to_runtime_and_keeps_unrelated_fields() {
    let runtime = Runtime::default();
    let foreign_account = test_account("other-asset", "generation");
    let mut params = serde_json::json!({
        "client": {
            "host": "127.0.0.1",
            "port": 2121,
            "security": "plain",
            "anonymous": false,
            "username": "engineer",
            "trust_certificate": null
        },
        "server": {
            "bind": "127.0.0.1:2121",
            "root": "/srv/share",
            "username": "engineer",
            "security": "plain",
            "write_enabled": false,
            "passive_start": 50000,
            "passive_end": 50031,
            "identity": null
        },
        "password": "quick-connect-secret",
        "credential_account": foreign_account,
        "extension": { "label": "preserved", "value": 1 }
    });
    prepare_connect_params(&mut params, None, &runtime).unwrap();

    assert!(params.get("password").is_none());
    assert!(params.get("credential_account").is_none());
    assert_eq!(
        params["extension"],
        serde_json::json!({ "label": "preserved", "value": 1 })
    );
    assert_eq!(params["client"]["username"], "engineer");
    assert_eq!(params["server"]["root"], "/srv/share");
    let serialized = params.to_string();
    assert!(!serialized.contains("quick-connect-secret"));
    // The in-memory secret survives on the runtime until shutdown/drop.
    assert_eq!(
        runtime.ephemeral_password().as_deref().map(String::as_str),
        Some("quick-connect-secret")
    );
}

#[test]
fn saved_connect_strips_plaintext_and_keeps_credential_reference_only() {
    let runtime = Runtime::default();
    let account = test_account("asset-a", "generation-1");
    let mut params = serde_json::json!({
        "client": {
            "host": "127.0.0.1",
            "port": 2121,
            "security": "plain",
            "anonymous": false,
            "username": "engineer",
            "trust_certificate": null
        },
        "credential_account": account,
        "password": "plaintext-must-not-leak",
        "extension": { "label": "kept" }
    });
    prepare_connect_params(&mut params, Some("asset-a"), &runtime).unwrap();

    assert!(params.get("password").is_none());
    assert_eq!(params["extension"]["label"], "kept");
    assert_eq!(
        params["credential_account"],
        test_account("asset-a", "generation-1")
    );
    let serialized = params.to_string();
    assert!(!serialized.contains("plaintext-must-not-leak"));
    // Saved assets never acquire a plaintext/ephemeral secret from connect params.
    assert!(runtime.ephemeral_password().is_none());
}

#[test]
fn empty_password_is_dropped_and_invalid_password_is_rejected_before_storage() {
    let runtime = Runtime::default();
    let mut empty = serde_json::json!({ "password": "", "keep": true });
    prepare_connect_params(&mut empty, None, &runtime).unwrap();
    assert!(empty.get("password").is_none());
    assert_eq!(empty["keep"], true);
    assert!(runtime.ephemeral_password().is_none());

    let mut non_string = serde_json::json!({ "password": 42, "keep": true });
    prepare_connect_params(&mut non_string, None, &runtime).unwrap();
    assert!(non_string.get("password").is_none());
    assert_eq!(non_string["keep"], true);
    assert!(runtime.ephemeral_password().is_none());

    let mut control = serde_json::json!({ "password": "line\nbreak" });
    let error = prepare_connect_params(&mut control, None, &runtime).unwrap_err();
    assert!(error.contains("control character"), "{error}");
    assert!(control.get("password").is_none());
    assert!(runtime.ephemeral_password().is_none());

    let mut oversized = serde_json::json!({ "password": "x".repeat(257) });
    let error = prepare_connect_params(&mut oversized, None, &runtime).unwrap_err();
    assert!(error.contains("at most 256 bytes"), "{error}");
    assert!(oversized.get("password").is_none());
    assert!(runtime.ephemeral_password().is_none());
}

#[test]
fn temporary_client_role_uses_the_ephemeral_password_not_a_credential_reference() {
    let dir = tempfile::tempdir().unwrap();
    let store = test_credential_store(&dir);
    let asset_id = "asset-temp-client";
    let account = test_account(asset_id, "generation-1");
    let mut saved = Secrets::default();
    saved
        .configure_client(&test_client(false), Some("saved-secret"))
        .unwrap();
    saved.save(&store, &account).unwrap();

    let profiles = test_profiles(Some(test_client(false)), None, Some(account.as_str()));
    let resolved = resolve_start_profile(
        profiles,
        None,
        &store,
        Some("quick-connect-secret"),
        Role::Client,
    )
    .unwrap();
    match resolved {
        StartProfile::Client(config, password) => {
            assert_eq!(config.username, "engineer");
            assert_eq!(password.as_str(), "quick-connect-secret");
        }
        StartProfile::Server(..) => panic!("expected a client profile"),
    }
    let _ = store.delete_credential(&account);
}

#[test]
fn temporary_anonymous_client_needs_no_ephemeral_secret() {
    let dir = tempfile::tempdir().unwrap();
    let store = test_credential_store(&dir);
    let profiles = test_profiles(Some(test_client(true)), None, None);
    let resolved = resolve_start_profile(profiles, None, &store, None, Role::Client).unwrap();
    match resolved {
        StartProfile::Client(_, password) => assert!(password.is_empty()),
        StartProfile::Server(..) => panic!("expected a client profile"),
    }
}

#[test]
fn temporary_non_anonymous_client_without_ephemeral_requires_reentry() {
    let dir = tempfile::tempdir().unwrap();
    let store = test_credential_store(&dir);
    let account = test_account("asset-temp", "generation-1");
    let profiles = test_profiles(Some(test_client(false)), None, Some(account.as_str()));
    let error = expect_start_error(resolve_start_profile(
        profiles,
        None,
        &store,
        None,
        Role::Client,
    ));
    assert_eq!(error.code, "ftp_credentials_unavailable");
    assert!(error.detail.contains("password"), "{}", error.detail);
}

#[test]
fn temporary_server_role_builds_verifier_and_generated_identity_from_ephemeral_password() {
    let dir = tempfile::tempdir().unwrap();
    let store = test_credential_store(&dir);
    let root = tempfile::tempdir().unwrap();
    let server = test_server(
        root.path(),
        Security::ExplicitTls,
        Some(Identity::Generated {
            host: "127.0.0.1".into(),
        }),
    );
    let account = test_account("asset-temp-server", "generation-1");
    let profiles = test_profiles(None, Some(server), Some(account.as_str()));
    let resolved = resolve_start_profile(
        profiles,
        None,
        &store,
        Some("quick-connect-secret"),
        Role::Server,
    )
    .unwrap();
    match resolved {
        StartProfile::Server(config, verifier, certificate) => {
            assert_eq!(config.username, "engineer");
            let parsed = PasswordHash::new(&verifier).expect("PHC verifier");
            assert!(Argon2::default()
                .verify_password(b"quick-connect-secret", &parsed)
                .is_ok());
            assert!(Argon2::default()
                .verify_password(b"wrong-password", &parsed)
                .is_err());
            let identity = certificate.expect("generated FTPS identity");
            assert!(identity.public_pem.contains("BEGIN CERTIFICATE"));
        }
        StartProfile::Client(..) => panic!("expected a server profile"),
    }
}

#[test]
fn temporary_server_without_ephemeral_secret_requires_reentry() {
    let dir = tempfile::tempdir().unwrap();
    let store = test_credential_store(&dir);
    let root = tempfile::tempdir().unwrap();
    let profiles = test_profiles(
        None,
        Some(test_server(root.path(), Security::Plain, None)),
        None,
    );
    let error = expect_start_error(resolve_start_profile(
        profiles,
        None,
        &store,
        None,
        Role::Server,
    ));
    assert_eq!(error.code, "ftp_credentials_unavailable");
    assert!(error.detail.contains("password"), "{}", error.detail);
}

#[test]
fn saved_asset_role_secrets_still_come_from_the_generation_credential_account() {
    let dir = tempfile::tempdir().unwrap();
    let store = test_credential_store(&dir);
    let root = tempfile::tempdir().unwrap();
    let asset_id = "asset-saved-ftp";
    let account = test_account(asset_id, "generation-1");
    let client = test_client(false);
    let server = test_server(root.path(), Security::Plain, None);
    let mut saved = Secrets::default();
    saved
        .configure_client(&client, Some("stored-client-secret"))
        .unwrap();
    saved
        .configure_server(&server, Some("stored-server-secret"))
        .unwrap();
    saved.save(&store, &account).unwrap();
    let profiles = || {
        test_profiles(
            Some(test_client(false)),
            Some(test_server(root.path(), Security::Plain, None)),
            Some(account.as_str()),
        )
    };

    let client_profile = resolve_start_profile(
        profiles(),
        Some(asset_id),
        &store,
        Some("ephemeral-must-be-ignored"),
        Role::Client,
    )
    .unwrap();
    match client_profile {
        StartProfile::Client(_, password) => {
            assert_eq!(password.as_str(), "stored-client-secret");
        }
        StartProfile::Server(..) => panic!("expected a client profile"),
    }

    let server_profile = resolve_start_profile(
        profiles(),
        Some(asset_id),
        &store,
        Some("ephemeral-must-be-ignored"),
        Role::Server,
    )
    .unwrap();
    match server_profile {
        StartProfile::Server(_, verifier, certificate) => {
            let parsed = PasswordHash::new(&verifier).expect("PHC verifier");
            assert!(Argon2::default()
                .verify_password(b"stored-server-secret", &parsed)
                .is_ok());
            assert!(Argon2::default()
                .verify_password(b"ephemeral-must-be-ignored", &parsed)
                .is_err());
            assert!(certificate.is_none(), "plain FTP needs no TLS identity");
        }
        StartProfile::Client(..) => panic!("expected a server profile"),
    }
    let _ = store.delete_credential(&account);
}

#[test]
fn keeping_the_existing_account_does_not_retire_its_credential() {
    let dir = tempfile::tempdir().unwrap();
    let store = test_credential_store(&dir);
    let asset_id = "asset-ftp-retain";
    let account = test_account(asset_id, "generation-1");
    let client = test_client(false);
    let mut secrets = Secrets::default();
    secrets
        .configure_client(&client, Some("stored-secret"))
        .unwrap();
    secrets.save(&store, &account).unwrap();

    // No new password, same account kept in the committed row: an edit to unrelated fields
    // must be an idempotent credential step, not a deletion of the still-referenced secret.
    let mut prepared = super::prepared_ftp_config(
        asset_id,
        Secrets::default(),
        None,
        Some(account.clone()),
        Some(account.clone()),
        None,
    );
    prepared.stage(&store).unwrap();
    let session_store = std::sync::Mutex::new(SessionStore::new());
    prepared.commit(&store, &session_store).unwrap();
    assert!(
        store.get_credential(&account).is_ok(),
        "the kept account must still resolve its stored secret"
    );
    let _ = store.delete_credential(&account);
}

#[test]
fn replacing_or_removing_saved_credentials_retires_the_old_generation() {
    let dir = tempfile::tempdir().unwrap();
    let store = test_credential_store(&dir);
    let session_store = std::sync::Mutex::new(SessionStore::new());
    let asset_id = "asset-ftp-rotate";
    let old_account = test_account(asset_id, "old-generation");
    let mut old_secrets = Secrets::default();
    old_secrets
        .configure_client(&test_client(false), Some("old-secret"))
        .unwrap();
    old_secrets.save(&store, &old_account).unwrap();

    let new_account = test_account(asset_id, "new-generation");
    let mut new_secrets = Secrets::default();
    new_secrets
        .configure_client(&test_client(false), Some("new-secret"))
        .unwrap();
    let mut rotate = super::prepared_ftp_config(
        asset_id,
        new_secrets,
        Some(new_account.clone()),
        Some(old_account.clone()),
        Some(new_account.clone()),
        None,
    );
    rotate.stage(&store).unwrap();
    rotate.commit(&store, &session_store).unwrap();
    assert!(
        store.get_credential(&old_account).is_err(),
        "the replaced generation is retired after commit"
    );
    assert!(
        store.get_credential(&new_account).is_ok(),
        "the new generation is committed"
    );

    let removed_account = test_account(asset_id, "removed-generation");
    old_secrets.save(&store, &removed_account).unwrap();
    let mut remove = super::prepared_ftp_config(
        asset_id,
        Secrets::default(),
        None,
        Some(removed_account.clone()),
        None,
        None,
    );
    remove.stage(&store).unwrap();
    remove.commit(&store, &session_store).unwrap();
    assert!(
        store.get_credential(&removed_account).is_err(),
        "credentials no longer used by the committed row are retired"
    );
    let _ = store.delete_credential(&new_account);
}

#[test]
fn saved_asset_does_not_fall_back_to_ephemeral_or_foreign_credentials() {
    let dir = tempfile::tempdir().unwrap();
    let store = test_credential_store(&dir);
    let foreign_account = test_account("someone-else", "generation-1");
    let profiles = test_profiles(
        Some(test_client(false)),
        None,
        Some(foreign_account.as_str()),
    );
    let error = expect_start_error(resolve_start_profile(
        profiles,
        Some("asset-saved"),
        &store,
        Some("ephemeral-must-be-ignored"),
        Role::Client,
    ));
    assert_eq!(error.code, "ftp_credentials_unavailable");
}

#[tokio::test]
async fn ephemeral_password_is_cleared_when_the_runtime_shuts_down() {
    let runtime = Arc::new(Runtime::default());
    runtime.set_ephemeral_password(Zeroizing::new("quick-connect-secret".into()));
    assert!(runtime.ephemeral_password().is_some());
    let shutdown_runtime = runtime.clone();
    tokio::task::spawn_blocking(move || shutdown_runtime.shutdown())
        .await
        .unwrap();
    assert!(runtime.ephemeral_password().is_none());
}
