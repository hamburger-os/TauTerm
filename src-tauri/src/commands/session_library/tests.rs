use super::exchange::*;
use super::*;
use std::path::Path;

fn open_library(dir: &Path) -> SessionLibrary {
    let db = dir
        .join(SESSION_LIBRARY_SUBDIR)
        .join(crate::kernel::session_library::SESSION_LIBRARY_DB_FILE_NAME);
    let (library, _init) = SessionLibrary::open(db).expect("open test library");
    library
}

struct TestEnv {
    library: SessionLibrary,
    missing_plugins: Vec<String>,
    invalid_plugins: Vec<String>,
    cleaned: std::cell::RefCell<Vec<String>>,
}

impl TestEnv {
    fn new(library: SessionLibrary) -> Self {
        Self {
            library,
            missing_plugins: Vec::new(),
            invalid_plugins: Vec::new(),
            cleaned: std::cell::RefCell::new(Vec::new()),
        }
    }
}

impl ImportEnvironment for TestEnv {
    fn session_library(&self) -> &SessionLibrary {
        &self.library
    }

    fn connector_available(&self, plugin_id: &str) -> bool {
        !self
            .missing_plugins
            .iter()
            .any(|missing| missing == plugin_id)
    }

    fn project_asset(
        &self,
        plugin_id: &str,
        params: &Value,
        definition: &Value,
    ) -> Result<ProjectedSessionAsset, String> {
        if !params.is_object() {
            return Err("params must be a JSON object".into());
        }
        let mut params = params.clone();
        let mut definition = definition.clone();
        // Isolated test double for the production plugin policies: SSH publishes only its
        // connection identity, TRDP moves engineering state into the definition object.
        if plugin_id == "ssh" {
            let object = params.as_object_mut().unwrap();
            object.remove("password");
            object.remove("token");
            object.remove("credential_account");
            if let Some(nested) = object.get_mut("nested").and_then(Value::as_object_mut) {
                nested.remove("private_key");
                nested.remove("token");
            }
            if let Some(workspace) = definition
                .get_mut("workspace")
                .and_then(Value::as_object_mut)
            {
                workspace.remove("apiKey");
            }
        } else if plugin_id == "trdp" {
            let object = params.as_object_mut().unwrap();
            object.remove("password");
            if object.contains_key("trdp_workspace") {
                return Err(
                        "TRDP engineering workspace must use the definition API, not params.trdp_workspace"
                            .into(),
                    );
            }
        }
        Ok(ProjectedSessionAsset { params, definition })
    }

    fn validate_asset(
        &self,
        plugin_id: &str,
        params: &Value,
        _definition: &Value,
    ) -> Result<(), String> {
        if self
            .invalid_plugins
            .iter()
            .any(|invalid| invalid == plugin_id)
        {
            return Err("test validation failure".into());
        }
        if !params.is_object() {
            return Err("params must be a JSON object".into());
        }
        Ok(())
    }

    fn cleanup_credentials(&self, detail: &SessionDetail) {
        self.cleaned
            .borrow_mut()
            .push(detail.summary.id.as_str().to_string());
    }
}

fn create_via_library(
    library: &SessionLibrary,
    name: &str,
    plugin: &str,
    endpoint: &str,
) -> SessionDetail {
    let id = uuid::Uuid::new_v4().to_string();
    library
        .create_session_with_id(
            id,
            SessionInput {
                name: name.into(),
                plugin_id: plugin.into(),
                endpoint: endpoint.into(),
                params: serde_json::json!({ "encoding": "utf-8" }),
                options: SessionOptions::default(),
            },
        )
        .expect("create")
        .value
}

fn connect_req(plugin: &str, endpoint: &str, params: Value) -> ConnectSessionRequest {
    ConnectSessionRequest {
        endpoint: endpoint.into(),
        params,
        name: None,
        plugin_id: plugin.into(),
        transfer_enabled: None,
        transfer_protocol: None,
        send_bar_enabled: None,
        session_id: None,
        initial_elevated: false,
        initial_channel_index: None,
        saved_session_id: None,
        preserve_captured: false,
        definition: None,
        definition_revision: None,
    }
}

fn bind_instance(
    store: &mut SessionStore,
    session_id: &str,
    asset_id: Option<&str>,
    definition: Value,
    revision: u64,
) {
    store
        .prepare_instance_source(
            session_id,
            InstanceSource {
                saved_session_id: asset_id.map(str::to_string),
                definition,
                definition_revision: revision,
            },
        )
        .unwrap();
    let uuid = uuid::Uuid::parse_str(session_id).unwrap().to_string();
    store
        .create_container_session(
            crate::kernel::session_store::ContainerSessionCreateOptions {
                name: "instance".into(),
                plugin_id: "ssh".into(),
                endpoint: "127.0.0.1:22".into(),
                params: serde_json::json!({ "host": "127.0.0.1" }),
                transfer_enabled: false,
                transfer_protocol: None,
                send_bar_enabled: false,
                id_override: Some(uuid),
            },
            crate::kernel::session_store::ContainerSessionRuntime::default(),
        )
        .unwrap();
}

#[test]
fn batch_patch_distinguishes_missing_folder_from_explicit_null() {
    let keep: BatchUpdatePatchRequest =
        serde_json::from_value(serde_json::json!({ "favorite": true })).unwrap();
    let (patch, has_fields) = keep.into_session_patch();
    assert!(!patch.folder_set);
    assert!(has_fields);
    assert_eq!(patch.favorite, Some(true));

    let root: BatchUpdatePatchRequest =
        serde_json::from_value(serde_json::json!({ "folderId": null })).unwrap();
    let (patch, _) = root.into_session_patch();
    assert!(patch.folder_set);
    assert_eq!(patch.folder_id, None);

    let moved: BatchUpdatePatchRequest =
        serde_json::from_value(serde_json::json!({ "folderId": "folder-a" })).unwrap();
    let (patch, _) = moved.into_session_patch();
    assert!(patch.folder_set);
    assert_eq!(patch.folder_id.as_deref(), Some("folder-a"));

    let empty: BatchUpdatePatchRequest = serde_json::from_value(serde_json::json!({})).unwrap();
    let (_, has_fields) = empty.into_session_patch();
    assert!(!has_fields);
}

#[test]
fn batch_update_patch_conversion_preserves_tag_names_and_flags() {
    let request: BatchUpdatePatchRequest = serde_json::from_value(serde_json::json!({
        "folderId": "f1",
        "favorite": false,
        "addTags": ["lab", "critical"],
        "removeTags": ["old"],
        "transferEnabled": true,
        "sendBarEnabled": false
    }))
    .unwrap();
    let (patch, has_fields) = request.into_session_patch();
    assert!(has_fields);
    assert!(patch.folder_set);
    assert_eq!(patch.folder_id.as_deref(), Some("f1"));
    assert_eq!(patch.favorite, Some(false));
    assert_eq!(
        patch.add_tags,
        vec!["lab".to_string(), "critical".to_string()]
    );
    assert_eq!(patch.remove_tags, vec!["old".to_string()]);
    assert_eq!(patch.transfer_enabled, Some(true));
    assert_eq!(patch.send_bar_enabled, Some(false));
    assert!(patch.name.is_none());
}

#[test]
fn batch_connect_plan_orders_capacity_duplicates_and_existing_instances() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let a = create_via_library(&library, "ssh a", "ssh", "10.0.0.1:22");
    let b = create_via_library(&library, "ssh b", "ssh", "10.0.0.2:22");
    let dup = create_via_library(&library, "ssh a dup", "ssh", "10.0.0.1:22");
    let mut store = SessionStore::new();
    let open_id = uuid::Uuid::new_v4().to_string();
    bind_instance(
        &mut store,
        &open_id,
        Some(b.summary.id.as_str()),
        Value::Null,
        0,
    );
    let stale_id = uuid::Uuid::new_v4().to_string();

    let ids = vec![
        a.summary.id.as_str().to_string(),
        b.summary.id.as_str().to_string(),
        dup.summary.id.as_str().to_string(),
        stale_id.clone(),
        a.summary.id.as_str().to_string(),
    ];
    let plan =
        build_batch_connect_plan(&library, &store, &ids, |plugin| plugin == "ssh").expect("plan");
    assert_eq!(plan.capacity, 64);
    assert_eq!(plan.active_roots, 1);
    assert_eq!(plan.slots, 63);
    assert_eq!(
        plan.duplicate_target_ids,
        vec![dup.summary.id.as_str().to_string()]
    );
    assert_eq!(plan.items.len(), 4, "duplicate input ids are collapsed");
    assert_eq!(plan.items[0].status, "executable");
    assert_eq!(plan.items[0].reason, None);
    assert_eq!(plan.items[1].status, "already_open");
    assert_eq!(plan.items[1].existing_session_ids, vec![open_id.clone()]);
    assert_eq!(plan.items[2].status, "executable");
    assert_eq!(plan.items[2].reason, Some("duplicate_target"));
    assert_eq!(plan.items[3].status, "not_found");
    assert_eq!(plan.items[3].reason, Some("session_not_found"));
    for id in store.tab_ids() {
        if let Some(identity) = store.runtime_identity(&id) {
            let _ = store
                .close_if_current(&identity)
                .map(|c| c.join_resources());
        }
    }
}

#[test]
fn batch_connect_plan_reports_over_capacity_and_invalid_plugins() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let a = create_via_library(&library, "a", "ssh", "10.0.0.1:22");
    let b = create_via_library(&library, "b", "ssh", "10.0.0.2:22");
    let store = SessionStore::new();

    let plan = build_batch_connect_plan(
        &library,
        &store,
        &[
            a.summary.id.as_str().to_string(),
            b.summary.id.as_str().to_string(),
        ],
        |_| true,
    )
    .unwrap();
    assert_eq!(plan.slots, 64);
    assert!(plan.items.iter().all(|item| item.status == "executable"));

    let invalid = build_batch_connect_plan(
        &library,
        &store,
        &[a.summary.id.as_str().to_string()],
        |_| false,
    )
    .unwrap();
    assert_eq!(invalid.items[0].status, "invalid");
    assert_eq!(invalid.items[0].reason, Some("connector_unavailable"));
}

#[test]
fn resolved_saved_connect_forces_latest_library_configuration_and_definition() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let asset = create_via_library(&library, "saved", "ssh", "10.0.0.9:22");
    let asset_id = asset.summary.id.as_str().to_string();
    library
        .update_definition(
            &asset_id,
            1,
            serde_json::json!({ "format": "tauterm-trdp-workspace/v2", "objects": [] }),
        )
        .unwrap();
    let mut store = SessionStore::new();
    let mut request = connect_req("telnet", "stale:23", serde_json::json!({ "stale": true }));
    request.saved_session_id = Some(asset_id.clone());
    let runtime_session = uuid::Uuid::new_v4().to_string();
    request.session_id = Some(runtime_session.clone());
    let resolved = resolve_connect_request_with(&library, &mut store, request).unwrap();
    assert_eq!(
        resolved.saved_session_id.as_deref(),
        Some(asset_id.as_str())
    );
    assert_eq!(resolved.request.plugin_id, "ssh");
    assert_eq!(resolved.request.endpoint, "10.0.0.9:22");
    assert_eq!(resolved.request.name.as_deref(), Some("saved"));
    assert_eq!(
        resolved.request.params,
        serde_json::json!({ "encoding": "utf-8" })
    );
    assert_eq!(
        resolved.request.session_id.as_deref(),
        Some(runtime_session.as_str())
    );
    assert_eq!(resolved.request.definition_revision, Some(2));
    assert_eq!(
        resolved.request.definition.as_ref().unwrap()["format"],
        "tauterm-trdp-workspace/v2"
    );
}

#[test]
fn resolved_temporary_connect_keeps_request_params_and_generates_a_uuid() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let mut store = SessionStore::new();
    let mut request = connect_req(
        "modbus",
        "tcp://127.0.0.1:502",
        serde_json::json!({ "mode": "tcp" }),
    );
    request.definition = Some(serde_json::json!({ "watchRows": [] }));
    request.definition_revision = Some(0);
    let resolved = resolve_connect_request_with(&library, &mut store, request).unwrap();
    assert_eq!(resolved.saved_session_id, None);
    assert!(uuid::Uuid::parse_str(resolved.request.session_id.as_deref().unwrap()).is_ok());
    assert_eq!(resolved.request.saved_session_id, None);
    assert_eq!(resolved.request.params["mode"], "tcp");
    assert_eq!(resolved.request.definition_revision, Some(0));
}

#[test]
fn resolved_missing_saved_asset_is_rejected_and_never_falls_back_to_request_params() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let mut store = SessionStore::new();
    let mut request = connect_req(
        "ssh",
        "attacker:22",
        serde_json::json!({ "host": "attacker" }),
    );
    request.saved_session_id = Some("missing-asset".into());
    let error = resolve_connect_request_with(&library, &mut store, request).unwrap_err();
    assert_eq!(error.code, "session_library_not_found");
}

#[test]
fn preserved_reconnect_uses_captured_handle_and_ignores_client_config() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let asset = create_via_library(&library, "saved", "ssh", "10.0.0.1:22");
    let asset_id = asset.summary.id.as_str().to_string();
    library.set_favorite(&asset_id, true).unwrap();
    // Change the latest library config; a preserved retry must still use the captured target.
    let latest = library.get_session(&asset_id).unwrap();
    library
        .update_session_config(SessionConfigUpdate {
            id: asset_id.clone(),
            expected_revision: latest.summary.revision,
            name: "renamed in library".into(),
            plugin_id: "ssh".into(),
            endpoint: "10.0.0.2:22".into(),
            params: serde_json::json!({ "host": "10.0.0.2" }),
            transfer_enabled: false,
            transfer_protocol: None,
            send_bar_enabled: false,
        })
        .unwrap();
    let mut store = SessionStore::new();
    let session_id = uuid::Uuid::new_v4().to_string();
    bind_instance(
        &mut store,
        &session_id,
        Some(&asset_id),
        serde_json::json!({ "format": "tauterm-trdp-workspace/v2", "objects": [] }),
        3,
    );
    let identity = store.runtime_identity(&session_id).unwrap();
    store.close_if_current(&identity).unwrap().join_resources();

    let mut request = connect_req("telnet", "wrong:1", serde_json::json!({ "host": "wrong" }));
    request.session_id = Some(session_id.clone());
    request.saved_session_id = Some(asset_id.clone());
    request.preserve_captured = true;
    let resolved = resolve_connect_request_with(&library, &mut store, request).unwrap();
    assert_eq!(resolved.request.plugin_id, "ssh");
    assert_eq!(resolved.request.endpoint, "127.0.0.1:22");
    assert_eq!(resolved.request.name.as_deref(), Some("instance"));
    assert_eq!(
        resolved.request.params,
        serde_json::json!({ "host": "127.0.0.1" })
    );
    assert_eq!(resolved.request.definition_revision, Some(3));
    assert_eq!(
        resolved.request.session_id.as_deref(),
        Some(session_id.as_str())
    );
    assert_eq!(
        resolved.saved_session_id.as_deref(),
        Some(asset_id.as_str())
    );
}

#[test]
fn preserved_reconnect_rejects_deleted_asset_and_missing_or_mismatched_links() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let asset = create_via_library(&library, "saved", "ssh", "10.0.0.1:22");
    let asset_id = asset.summary.id.as_str().to_string();
    let mut store = SessionStore::new();
    let session_id = uuid::Uuid::new_v4().to_string();
    bind_instance(&mut store, &session_id, Some(&asset_id), Value::Null, 0);
    let identity = store.runtime_identity(&session_id).unwrap();
    store.close_if_current(&identity).unwrap().join_resources();
    library.delete_session(&asset_id).unwrap();

    let mut request = connect_req("ssh", "x", serde_json::json!({}));
    request.session_id = Some(session_id.clone());
    request.saved_session_id = Some(asset_id.clone());
    request.preserve_captured = true;
    let error = resolve_connect_request_with(&library, &mut store, request).unwrap_err();
    assert_eq!(error.code, "session_library_not_found");

    // Handle link cleared (detached): preserve with a stale saved id is still refused.
    store.detach_saved_session(&asset_id);
    let mut request = connect_req("ssh", "x", serde_json::json!({}));
    request.session_id = Some(session_id.clone());
    request.saved_session_id = Some(asset_id.clone());
    request.preserve_captured = true;
    assert_eq!(
        resolve_connect_request_with(&library, &mut store, request)
            .unwrap_err()
            .code,
        "session_library_not_found"
    );

    // A preserved temporary instance requires `savedSessionId: null`.
    let mut request = connect_req("ssh", "x", serde_json::json!({}));
    request.session_id = Some(session_id.clone());
    request.saved_session_id = None;
    request.preserve_captured = true;
    let resolved = resolve_connect_request_with(&library, &mut store, request).unwrap();
    assert_eq!(resolved.saved_session_id, None);
    assert_eq!(resolved.request.plugin_id, "ssh");

    // Unknown runtime SessionId is refused instead of falling back to the latest config.
    let mut request = connect_req("ssh", "x", serde_json::json!({}));
    request.session_id = Some(uuid::Uuid::new_v4().to_string());
    request.preserve_captured = true;
    assert_eq!(
        resolve_connect_request_with(&library, &mut store, request)
            .unwrap_err()
            .code,
        "session_runtime_changed"
    );
}

#[test]
fn a_connected_handle_cannot_be_rebound_or_overwritten() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let mut store = SessionStore::new();
    let session_id = uuid::Uuid::new_v4().to_string();
    bind_instance(&mut store, &session_id, None, Value::Null, 0);

    let mut request = connect_req("ssh", "x", serde_json::json!({}));
    request.session_id = Some(session_id.clone());
    assert_eq!(
        resolve_connect_request_with(&library, &mut store, request)
            .unwrap_err()
            .code,
        "session_already_connected"
    );
    let mut request = connect_req("ssh", "x", serde_json::json!({}));
    request.session_id = Some(session_id.clone());
    request.preserve_captured = true;
    assert_eq!(
        resolve_connect_request_with(&library, &mut store, request)
            .unwrap_err()
            .code,
        "session_already_connected"
    );
}

fn bind_plugin_instance(
    store: &mut SessionStore,
    session_id: &str,
    plugin_id: &str,
    asset_id: Option<&str>,
    definition: Value,
    revision: u64,
) -> crate::session::RuntimeId {
    store
        .prepare_instance_source(
            session_id,
            InstanceSource {
                saved_session_id: asset_id.map(str::to_string),
                definition,
                definition_revision: revision,
            },
        )
        .unwrap();
    let uuid = uuid::Uuid::parse_str(session_id).unwrap().to_string();
    store
        .create_container_session(
            crate::kernel::session_store::ContainerSessionCreateOptions {
                name: "instance".into(),
                plugin_id: plugin_id.into(),
                endpoint: "127.0.0.1:502".into(),
                params: serde_json::json!({ "mode": "tcp_client" }),
                transfer_enabled: false,
                transfer_protocol: None,
                send_bar_enabled: false,
                id_override: Some(uuid),
            },
            crate::kernel::session_store::ContainerSessionRuntime::default(),
        )
        .unwrap();
    store.runtime_identity(session_id).unwrap().runtime_id
}

fn write_definition(
    store: &mut SessionStore,
    library: &SessionLibrary,
    session_id: &str,
    runtime_id: crate::session::RuntimeId,
    expected_revision: u64,
    definition: Value,
) -> Result<DefinitionWriteOutcome, AppError> {
    write_instance_definition(
        store,
        library,
        session_id,
        runtime_id,
        expected_revision,
        definition,
        |_plugin_id, _definition| Ok(()),
    )
}

fn seed_definition(
    library: &SessionLibrary,
    asset_id: &str,
    expected_revision: u64,
    definition: Value,
) -> DefinitionRecord {
    library
        .update_definition(asset_id, expected_revision, definition)
        .unwrap()
        .value
}

#[test]
fn saved_definition_write_is_cas_checked_and_only_aligns_the_committing_instance() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let asset_id = create_via_library(&library, "TRDP A", "trdp", "224.0.0.1")
        .summary
        .id
        .as_str()
        .to_owned();
    let original = serde_json::json!({
        "format": "tauterm-trdp-workspace/v2",
        "objects": [{ "id": "a" }]
    });
    let seeded = seed_definition(&library, &asset_id, 1, original.clone());
    assert_eq!(seeded.revision, 2);

    let mut store = SessionStore::new();
    let session_a = uuid::Uuid::new_v4().to_string();
    let session_b = uuid::Uuid::new_v4().to_string();
    let runtime_a = bind_plugin_instance(
        &mut store,
        &session_a,
        "trdp",
        Some(asset_id.as_str()),
        original.clone(),
        2,
    );
    let runtime_b = bind_plugin_instance(
        &mut store,
        &session_b,
        "trdp",
        Some(asset_id.as_str()),
        original.clone(),
        2,
    );
    let sequence_before = library.snapshot().unwrap().sequence;

    // Both instances read the library row; the read is not a write and keeps the sequence.
    let read_a = sync_instance_definition_in(&mut store, &library, &session_a)
        .unwrap()
        .expect("instance A must resolve");
    assert_eq!(read_a.revision, 2);
    assert_eq!(read_a.definition, original);
    assert_eq!(library.snapshot().unwrap().sequence, sequence_before);

    // Instance A commits a new definition with the revision it read.
    let updated = serde_json::json!({
        "format": "tauterm-trdp-workspace/v2",
        "objects": [{ "id": "a" }, { "id": "b" }]
    });
    let committed = write_definition(
        &mut store,
        &library,
        &session_a,
        runtime_a,
        2,
        updated.clone(),
    )
    .expect("CAS write at the current revision must succeed");
    assert_eq!(committed.state.revision, 3);
    assert_eq!(committed.state.definition, updated);
    assert_eq!(
        committed.state.saved_session_id.as_deref(),
        Some(asset_id.as_str())
    );
    assert!(committed.state.persisted);
    let change = committed
        .change
        .expect("a real definition change must be published");
    assert_eq!(change.kind, "session_definition_updated");
    assert_eq!(change.sequence, sequence_before + 1);
    assert_eq!(change.upserted_sessions[0].definition_revision, 3);
    assert_eq!(library.get_definition(&asset_id).unwrap().revision, 3);
    assert_eq!(
        library.get_definition(&asset_id).unwrap().definition,
        updated
    );
    assert_eq!(library.snapshot().unwrap().sequence, sequence_before + 1);
    assert_eq!(
        store.instance_definition(&session_a),
        Some((updated.clone(), 3)),
        "only the committing handle is aligned"
    );
    assert_eq!(
        store.instance_definition(&session_b),
        Some((original.clone(), 2)),
        "another live instance keeps its own working copy"
    );

    // Instance B writes from its stale baseline: rejected, nothing overwritten or aligned.
    let stale = write_definition(
        &mut store,
        &library,
        &session_b,
        runtime_b,
        2,
        serde_json::json!({ "stale": true }),
    )
    .expect_err("a stale expected revision must conflict");
    assert_eq!(stale.code, "session_library_conflict");
    assert!(
        stale
            .detail
            .contains("definition revision is 3, expected 2"),
        "unexpected conflict detail: {}",
        stale.detail
    );
    assert_eq!(library.get_definition(&asset_id).unwrap().revision, 3);
    assert_eq!(
        library.get_definition(&asset_id).unwrap().definition,
        updated
    );
    assert_eq!(library.snapshot().unwrap().sequence, sequence_before + 1);
    assert_eq!(
        store.instance_definition(&session_b),
        Some((original.clone(), 2))
    );

    // Reload reads the authoritative row and aligns B's snapshot/revision to it.
    let reloaded = sync_instance_definition_in(&mut store, &library, &session_b)
        .unwrap()
        .expect("instance B must resolve");
    assert_eq!(reloaded.revision, 3);
    assert_eq!(reloaded.definition, updated);
    assert!(reloaded.persisted);
    assert_eq!(
        store.instance_definition(&session_b),
        Some((updated.clone(), 3))
    );
    assert_eq!(library.snapshot().unwrap().sequence, sequence_before + 1);

    // After the reload B can write again from the fresh baseline.
    let followed = write_definition(
        &mut store,
        &library,
        &session_b,
        runtime_b,
        3,
        serde_json::json!({ "after": "reload" }),
    )
    .expect("write after reload must succeed");
    assert_eq!(followed.state.revision, 4);
    assert_eq!(library.get_definition(&asset_id).unwrap().revision, 4);
}

#[test]
fn identical_definition_write_is_a_sequence_preserving_noop() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let asset_id = create_via_library(&library, "Modbus A", "modbus", "127.0.0.1:502")
        .summary
        .id
        .as_str()
        .to_owned();
    let definition = serde_json::json!({ "watchRows": [{ "id": "w1" }] });
    seed_definition(&library, &asset_id, 1, definition.clone());
    let mut store = SessionStore::new();
    let session_id = uuid::Uuid::new_v4().to_string();
    let runtime_id = bind_plugin_instance(
        &mut store,
        &session_id,
        "modbus",
        Some(asset_id.as_str()),
        definition.clone(),
        2,
    );
    let sequence_before = library.snapshot().unwrap().sequence;

    let noop = write_definition(
        &mut store,
        &library,
        &session_id,
        runtime_id,
        2,
        definition.clone(),
    )
    .expect("re-writing the captured value is not an error");
    assert_eq!(noop.state.revision, 2);
    assert!(noop.state.persisted);
    assert!(
        noop.change.is_none(),
        "an identical value must not publish a library change event"
    );
    assert_eq!(library.get_definition(&asset_id).unwrap().revision, 2);
    assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
    assert_eq!(
        store.instance_definition(&session_id),
        Some((definition, 2))
    );
}

#[test]
fn temporary_definition_write_uses_handle_revision_and_only_changes_memory() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let mut store = SessionStore::new();
    let session_id = uuid::Uuid::new_v4().to_string();
    let runtime_id = bind_plugin_instance(&mut store, &session_id, "modbus", None, Value::Null, 0);
    let sequence_before = library.snapshot().unwrap().sequence;

    let first = write_definition(
        &mut store,
        &library,
        &session_id,
        runtime_id,
        0,
        serde_json::json!({ "edited": 1 }),
    )
    .expect("temporary instance write");
    assert_eq!(first.state.revision, 1);
    assert_eq!(first.state.saved_session_id, None);
    assert!(!first.state.persisted);
    assert!(first.change.is_none());
    assert_eq!(
        store.instance_definition(&session_id),
        Some((serde_json::json!({ "edited": 1 }), 1))
    );

    // A stale baseline conflicts instead of overwriting the newer memory snapshot.
    let stale = write_definition(
        &mut store,
        &library,
        &session_id,
        runtime_id,
        0,
        serde_json::json!({ "stale": true }),
    )
    .expect_err("stale temporary revision must conflict");
    assert_eq!(stale.code, "session_library_conflict");
    assert_eq!(
        store.instance_definition(&session_id),
        Some((serde_json::json!({ "edited": 1 }), 1))
    );

    // Same value is a no-op; a real change advances the memory revision.
    let noop = write_definition(
        &mut store,
        &library,
        &session_id,
        runtime_id,
        1,
        serde_json::json!({ "edited": 1 }),
    )
    .unwrap();
    assert_eq!(noop.state.revision, 1);
    assert!(noop.change.is_none());
    let second = write_definition(
        &mut store,
        &library,
        &session_id,
        runtime_id,
        1,
        serde_json::json!({ "edited": 2 }),
    )
    .unwrap();
    assert_eq!(second.state.revision, 2);

    // Reads of a temporary instance return its in-memory snapshot.
    let read = sync_instance_definition_in(&mut store, &library, &session_id)
        .unwrap()
        .unwrap();
    assert_eq!(read.revision, 2);
    assert_eq!(read.definition, serde_json::json!({ "edited": 2 }));
    assert!(!read.persisted);

    // The library was never touched.
    assert_eq!(library.snapshot().unwrap().sessions.len(), 0);
    assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
}

#[test]
fn definition_write_requires_the_current_runtime_generation() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let asset_id = create_via_library(&library, "TRDP A", "trdp", "224.0.0.1")
        .summary
        .id
        .as_str()
        .to_owned();
    let original = serde_json::json!({ "objects": [] });
    seed_definition(&library, &asset_id, 1, original.clone());
    let mut store = SessionStore::new();
    let session_id = uuid::Uuid::new_v4().to_string();
    let runtime_id = bind_plugin_instance(
        &mut store,
        &session_id,
        "trdp",
        Some(asset_id.as_str()),
        original.clone(),
        2,
    );
    let sequence_before = library.snapshot().unwrap().sequence;

    let stale_runtime = crate::session::RuntimeId(runtime_id.0 + 1);
    let error = write_definition(
        &mut store,
        &library,
        &session_id,
        stale_runtime,
        2,
        serde_json::json!({ "objects": [{ "id": "stale" }] }),
    )
    .expect_err("a previous runtime generation must not write definitions");
    assert_eq!(error.code, "session_runtime_changed");
    assert_eq!(
        library.get_definition(&asset_id).unwrap().definition,
        original
    );
    assert_eq!(library.get_definition(&asset_id).unwrap().revision, 2);
    assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
    assert_eq!(store.instance_definition(&session_id), Some((original, 2)));
}

#[test]
fn definition_write_and_read_require_the_asset_to_belong_to_the_same_plugin() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let asset_id = create_via_library(&library, "SSH asset", "ssh", "10.0.0.1:22")
        .summary
        .id
        .as_str()
        .to_owned();
    let foreign = serde_json::json!({ "objects": [{ "id": "ssh-owned" }] });
    seed_definition(&library, &asset_id, 1, foreign.clone());
    let sequence_before = library.snapshot().unwrap().sequence;
    let mut store = SessionStore::new();
    let session_id = uuid::Uuid::new_v4().to_string();
    // A stale modbus binding left on an asset that now belongs to ssh.
    let runtime_id = bind_plugin_instance(
        &mut store,
        &session_id,
        "modbus",
        Some(asset_id.as_str()),
        foreign.clone(),
        2,
    );

    let error = write_definition(
        &mut store,
        &library,
        &session_id,
        runtime_id,
        2,
        serde_json::json!({ "watchRows": [] }),
    )
    .expect_err("a foreign plugin must never write into the asset");
    assert_eq!(error.code, "session_library_invalid");
    assert!(error.detail.contains("belongs to plugin 'ssh'"));
    assert_eq!(
        library.get_definition(&asset_id).unwrap().definition,
        foreign
    );
    assert_eq!(library.get_definition(&asset_id).unwrap().revision, 2);
    assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
    assert_eq!(
        store.instance_definition(&session_id),
        Some((foreign.clone(), 2))
    );

    // A read of that stale binding must not adopt the other plugin's definition either: the
    // instance is detached and continues with its in-memory snapshot only.
    let read = sync_instance_definition_in(&mut store, &library, &session_id)
        .unwrap()
        .expect("the instance still exists as a temporary one");
    assert_eq!(read.saved_session_id, None);
    assert_eq!(read.revision, 2);
    assert_eq!(read.definition, foreign);
    assert!(!read.persisted);
    assert_eq!(store.instance_saved_session_id(&session_id), None);
    assert_eq!(
        library.get_definition(&asset_id).unwrap().definition,
        foreign
    );
    assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
}

#[test]
fn deleted_asset_definition_writes_stay_in_memory_and_never_resurrect_the_row() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let asset_id = create_via_library(&library, "Modbus A", "modbus", "127.0.0.1:502")
        .summary
        .id
        .as_str()
        .to_owned();
    let original = serde_json::json!({ "watchRows": [{ "id": "w1" }] });
    seed_definition(&library, &asset_id, 1, original.clone());
    let mut store = SessionStore::new();
    let session_id = uuid::Uuid::new_v4().to_string();
    let runtime_id = bind_plugin_instance(
        &mut store,
        &session_id,
        "modbus",
        Some(asset_id.as_str()),
        original.clone(),
        2,
    );
    library.delete_session(&asset_id).unwrap();
    assert_eq!(library.snapshot().unwrap().sessions.len(), 0);
    let sequence_after_delete = library.snapshot().unwrap().sequence;

    // The store still holds the old link (the delete detach has not reached it yet). A late
    // write must clear the link and update memory only, never recreate the deleted row.
    let written = write_definition(
        &mut store,
        &library,
        &session_id,
        runtime_id,
        2,
        serde_json::json!({ "watchRows": [{ "id": "w2" }] }),
    )
    .expect("a deleted asset keeps the instance editable in memory");
    assert_eq!(written.state.saved_session_id, None);
    assert_eq!(written.state.revision, 3);
    assert!(!written.state.persisted);
    assert!(written.change.is_none());
    assert_eq!(store.instance_saved_session_id(&session_id), None);
    assert_eq!(
        store.instance_definition(&session_id),
        Some((serde_json::json!({ "watchRows": [{ "id": "w2" }] }), 3))
    );
    let snapshot = library.snapshot().unwrap();
    assert!(
        snapshot.sessions.is_empty(),
        "a late write must not resurrect the asset"
    );
    assert_eq!(snapshot.sequence, sequence_after_delete);

    // Reads after the deletion use the in-memory snapshot without touching the library.
    let read = sync_instance_definition_in(&mut store, &library, &session_id)
        .unwrap()
        .unwrap();
    assert_eq!(read.saved_session_id, None);
    assert_eq!(read.revision, 3);
    assert!(!read.persisted);
    assert_eq!(library.snapshot().unwrap().sequence, sequence_after_delete);
}

#[test]
fn definition_read_prefers_the_library_and_aligns_a_stale_handle() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let asset_id = create_via_library(&library, "Modbus A", "modbus", "127.0.0.1:502")
        .summary
        .id
        .as_str()
        .to_owned();
    let original = serde_json::json!({ "watchRows": [] });
    seed_definition(&library, &asset_id, 1, original.clone());
    let mut store = SessionStore::new();
    let session_id = uuid::Uuid::new_v4().to_string();
    bind_plugin_instance(
        &mut store,
        &session_id,
        "modbus",
        Some(asset_id.as_str()),
        original.clone(),
        2,
    );
    // Another instance commits while this handle still holds the old snapshot.
    let newer = serde_json::json!({ "watchRows": [{ "id": "from-other" }] });
    seed_definition(&library, &asset_id, 2, newer.clone());
    let sequence_before = library.snapshot().unwrap().sequence;
    assert_eq!(store.instance_definition(&session_id), Some((original, 2)));

    let read = sync_instance_definition_in(&mut store, &library, &session_id)
        .unwrap()
        .expect("saved instance must resolve");
    assert_eq!(read.saved_session_id.as_deref(), Some(asset_id.as_str()));
    assert_eq!(read.revision, 3);
    assert_eq!(read.definition, newer);
    assert!(read.persisted);
    assert_eq!(
        store.instance_definition(&session_id),
        Some((newer.clone(), 3)),
        "the handle snapshot/revision must be aligned to the library row"
    );
    assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
    assert_eq!(library.get_definition(&asset_id).unwrap().revision, 3);

    // Reading again is stable and still does not advance anything.
    let again = sync_instance_definition_in(&mut store, &library, &session_id)
        .unwrap()
        .unwrap();
    assert_eq!(again, read);
    assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
}

#[test]
fn definition_write_validates_with_the_owning_plugin_before_touching_state() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_library(temp.path());
    let asset_id = create_via_library(&library, "TRDP A", "trdp", "224.0.0.1")
        .summary
        .id
        .as_str()
        .to_owned();
    let original = serde_json::json!({ "objects": [] });
    seed_definition(&library, &asset_id, 1, original.clone());
    let mut store = SessionStore::new();
    let session_id = uuid::Uuid::new_v4().to_string();
    let runtime_id = bind_plugin_instance(
        &mut store,
        &session_id,
        "trdp",
        Some(asset_id.as_str()),
        original.clone(),
        2,
    );
    let sequence_before = library.snapshot().unwrap().sequence;

    let error = write_instance_definition(
        &mut store,
        &library,
        &session_id,
        runtime_id,
        2,
        serde_json::json!({ "invalid": true }),
        |plugin_id, _definition| {
            Err(AppError::new(
                "trdp_workspace_invalid",
                format!("{plugin_id} rejected the payload"),
            ))
        },
    )
    .expect_err("plugin validation failures must abort the write");
    assert_eq!(error.code, "trdp_workspace_invalid");
    assert_eq!(
        library.get_definition(&asset_id).unwrap().definition,
        original
    );
    assert_eq!(library.get_definition(&asset_id).unwrap().revision, 2);
    assert_eq!(library.snapshot().unwrap().sequence, sequence_before);
    assert_eq!(store.instance_definition(&session_id), Some((original, 2)));
}

fn export_session(
    library: &SessionLibrary,
    id: &str,
    name: &str,
    plugin: &str,
    endpoint: &str,
    params: Value,
    options: SessionOptions,
) {
    library
        .create_session_with_id(
            id,
            SessionInput {
                name: name.into(),
                plugin_id: plugin.into(),
                endpoint: endpoint.into(),
                params,
                options,
            },
        )
        .expect("seed export session");
}

#[test]
fn exchange_export_is_versioned_scoped_and_excludes_secrets_and_history() {
    let temp = tempfile::tempdir().unwrap();
    let env = TestEnv::new(open_library(temp.path()));
    let library = env.session_library();
    let work = library.create_folder("Work", None).unwrap().value;
    let prod = library.create_folder("Prod", Some(&work.id)).unwrap().value;
    let other = library.create_folder("Other", None).unwrap().value;
    let tag = library.create_tag("lab").unwrap().value;
    let a_id = uuid::Uuid::new_v4().to_string();
    let b_id = uuid::Uuid::new_v4().to_string();
    let c_id = uuid::Uuid::new_v4().to_string();
    export_session(
        library,
        &a_id,
        "A",
        "ssh",
        "10.0.0.1:22",
        serde_json::json!({
            "host": "10.0.0.1",
            "username": "engineer",
            "password": "super-secret",
            "token": "tok-value",
            "credential_account": "credential-account-ref",
            "nested": { "private_key": "keydata", "keep": 1 }
        }),
        SessionOptions {
            favorite: true,
            folder_id: Some(work.id.clone()),
            tag_names: vec!["lab".into()],
            definition: Some(serde_json::json!({
                "workspace": { "apiKey": "abc", "safe": 1 }
            })),
            ..SessionOptions::default()
        },
    );
    library.mark_session_used(&a_id).unwrap();
    export_session(
        library,
        &b_id,
        "B",
        "ssh",
        "10.0.0.2:22",
        serde_json::json!({ "host": "10.0.0.2" }),
        SessionOptions {
            folder_id: Some(prod.id.clone()),
            ..SessionOptions::default()
        },
    );
    export_session(
        library,
        &c_id,
        "C",
        "ssh",
        "10.0.0.3:22",
        serde_json::json!({ "host": "10.0.0.3" }),
        SessionOptions {
            folder_id: Some(other.id.clone()),
            ..SessionOptions::default()
        },
    );

    // Whole library.
    let all_path = temp.path().join("out").join("all.json");
    let all =
        export_library_inner(&env, &all_path.to_string_lossy(), ExportScopeRequest::All).unwrap();
    assert_eq!(all.format_version, 1);
    assert_eq!(all.session_count, 3);
    assert_eq!(all.folder_count, 3);
    assert_eq!(all.tag_count, 1);
    assert_eq!(all.warnings.len(), 2);
    let raw = std::fs::read_to_string(&all_path).unwrap();
    for leaked in [
        "super-secret",
        "tok-value",
        "credential-account-ref",
        "keydata",
        "\"abc\"",
    ] {
        assert!(!raw.contains(leaked), "export leaked {leaked}");
    }
    assert!(!raw.contains("lastUsedAt"));
    assert!(!raw.contains("useCount"));
    let parsed: ExchangeFile = serde_json::from_str(&raw).unwrap();
    assert_eq!(parsed.format, EXCHANGE_FORMAT);
    assert_eq!(parsed.format_version, EXCHANGE_FORMAT_VERSION);
    let a = parsed.sessions.iter().find(|s| s.id == a_id).unwrap();
    assert!(a.params.get("password").is_none());
    assert!(a.params.get("token").is_none());
    assert!(a.params.get("credential_account").is_none());
    assert!(a.params["nested"].get("private_key").is_none());
    assert_eq!(a.params["nested"]["keep"], 1);
    assert_eq!(
        a.definition,
        serde_json::json!({ "workspace": { "safe": 1 } })
    );
    assert!(a.favorite);
    assert_eq!(a.folder_id.as_deref(), Some(work.id.as_str()));
    assert_eq!(a.tag_ids, vec![tag.id.clone()]);

    // Folder scope: subtree only, root parent cleared, only referenced tags/sessions.
    let work_path = temp.path().join("work.json");
    let work_export = export_library_inner(
        &env,
        &work_path.to_string_lossy(),
        ExportScopeRequest::Folder {
            folder_id: work.id.clone(),
        },
    )
    .unwrap();
    assert_eq!(work_export.session_count, 2);
    assert_eq!(work_export.folder_count, 2);
    assert_eq!(work_export.tag_count, 1);
    let work_file: ExchangeFile =
        serde_json::from_slice(&std::fs::read(&work_path).unwrap()).unwrap();
    assert_eq!(
        work_file
            .sessions
            .iter()
            .map(|s| s.id.as_str())
            .collect::<HashSet<_>>(),
        HashSet::from([a_id.as_str(), b_id.as_str()])
    );
    let exported_work = work_file.folders.iter().find(|f| f.id == work.id).unwrap();
    assert_eq!(exported_work.parent_id, None);
    let exported_prod = work_file.folders.iter().find(|f| f.id == prod.id).unwrap();
    assert_eq!(exported_prod.parent_id.as_deref(), Some(work.id.as_str()));

    // Selected-session scope: the session's folder chain is included so placement survives
    // re-import; unreferenced folders/tags are not.
    let c_path = temp.path().join("c.json");
    let c_export = export_library_inner(
        &env,
        &c_path.to_string_lossy(),
        ExportScopeRequest::Sessions {
            ids: vec![c_id.clone()],
        },
    )
    .unwrap();
    assert_eq!(c_export.session_count, 1);
    assert_eq!(c_export.folder_count, 1);
    assert_eq!(c_export.tag_count, 0);

    let missing = export_library_inner(
        &env,
        &temp.path().join("missing.json").to_string_lossy(),
        ExportScopeRequest::Sessions {
            ids: vec!["missing-asset".into()],
        },
    )
    .unwrap_err();
    assert_eq!(missing.code, "session_library_not_found");
    let missing_folder = export_library_inner(
        &env,
        &temp.path().join("missing-folder.json").to_string_lossy(),
        ExportScopeRequest::Folder {
            folder_id: "missing-folder".into(),
        },
    )
    .unwrap_err();
    assert_eq!(missing_folder.code, "session_library_not_found");
}

fn exchange_session(
    id: &str,
    name: &str,
    plugin: &str,
    endpoint: &str,
    params: Value,
) -> ExchangeSession {
    ExchangeSession {
        id: id.into(),
        name: name.into(),
        plugin_id: plugin.into(),
        endpoint: endpoint.into(),
        params,
        transfer_enabled: false,
        transfer_protocol: None,
        send_bar_enabled: false,
        favorite: false,
        folder_id: None,
        tag_ids: Vec::new(),
        definition: Value::Null,
    }
}

#[test]
fn import_plan_clears_unknown_folder_references_and_keeps_the_valid_subtree() {
    let temp = tempfile::tempdir().unwrap();
    let env = TestEnv::new(open_library(temp.path()));
    let archive = ExchangeFile {
        format: EXCHANGE_FORMAT.into(),
        format_version: EXCHANGE_FORMAT_VERSION,
        exported_at: 0,
        folders: vec![ExchangeFolder {
            id: "folder-1".into(),
            parent_id: Some("missing-parent".into()),
            name: "Recovered".into(),
        }],
        tags: Vec::new(),
        sessions: vec![
            ExchangeSession {
                folder_id: Some("missing-folder".into()),
                ..exchange_session(
                    "unknown-folder",
                    "Unknown folder",
                    "serial",
                    "COM1",
                    serde_json::json!({ "baud": 9600 }),
                )
            },
            ExchangeSession {
                folder_id: Some("folder-1".into()),
                ..exchange_session(
                    "known-folder",
                    "Known folder",
                    "serial",
                    "COM2",
                    serde_json::json!({ "baud": 9600 }),
                )
            },
        ],
    };
    let path = temp.path().join("folders.json");
    std::fs::write(&path, serde_json::to_vec(&archive).unwrap()).unwrap();
    let (_, preview) = load_import(&env, &path.to_string_lossy()).unwrap();
    assert!(preview.sessions.iter().all(|session| session.valid));
    let plan = build_import_plan(
        &env,
        &archive,
        &[ImportPlanDecision::Create, ImportPlanDecision::Create],
    )
    .unwrap();
    assert_eq!(plan.folders.len(), 1);
    assert_eq!(plan.folders[0].archive_id, "folder-1");
    assert_eq!(plan.folders[0].parent_archive_id, None);
    assert_eq!(plan.sessions[0].folder_archive_id, None);
    assert_eq!(
        plan.sessions[1].folder_archive_id.as_deref(),
        Some("folder-1")
    );
}

#[test]
fn exchange_import_creates_independent_ids_replaces_explicitly_and_skips_cleanly() {
    let source_temp = tempfile::tempdir().unwrap();
    let env = TestEnv::new(open_library(source_temp.path()));
    let source = env.session_library();
    let work = source.create_folder("Work", None).unwrap().value;
    let prod = source.create_folder("Prod", Some(&work.id)).unwrap().value;
    source.create_tag("lab").unwrap();
    let a_id = uuid::Uuid::new_v4().to_string();
    let b_id = uuid::Uuid::new_v4().to_string();
    export_session(
        source,
        &a_id,
        "A",
        "ssh",
        "10.0.0.1:22",
        serde_json::json!({
            "host": "10.0.0.1",
            "password": "should-not-import",
            "credential_account": "ssh-session:a:old",
            "nested": { "token": "t", "keep": 1 }
        }),
        SessionOptions {
            favorite: true,
            folder_id: Some(work.id.clone()),
            tag_names: vec!["lab".into()],
            definition: Some(serde_json::json!({ "workspace": { "safe": 1 } })),
            ..SessionOptions::default()
        },
    );
    export_session(
        source,
        &b_id,
        "B",
        "ssh",
        "10.0.0.2:22",
        serde_json::json!({ "host": "10.0.0.2" }),
        SessionOptions {
            folder_id: Some(prod.id.clone()),
            ..SessionOptions::default()
        },
    );
    let export_path = source_temp.path().join("exchange.json");
    export_library_inner(
        &env,
        &export_path.to_string_lossy(),
        ExportScopeRequest::All,
    )
    .unwrap();
    let export_path = export_path.to_string_lossy().to_string();

    // Empty target: default create mints new local ids and reconstructs folder/tag topology.
    let target_temp = tempfile::tempdir().unwrap();
    let env = TestEnv::new(open_library(target_temp.path()));
    let (archive, preview) = load_import(&env, &export_path).unwrap();
    assert_eq!(preview.digest.len(), 64);
    assert_eq!(preview.folder_count, 2);
    assert_eq!(preview.tag_count, 1);
    assert_eq!(preview.sessions.len(), 2);
    assert!(preview
        .sessions
        .iter()
        .all(|s| s.valid && !s.conflicts && s.existing_id.is_none() && s.differences.is_empty()));
    let index_a = preview.sessions.iter().position(|s| s.name == "A").unwrap();
    let index_b = preview.sessions.iter().position(|s| s.name == "B").unwrap();
    let decide = |index: usize, action: &str| ImportApplyDecision {
        index,
        action: action.into(),
        expected_revision: preview.sessions[index].existing_revision,
        expected_definition_revision: preview.sessions[index].existing_definition_revision,
    };
    let decisions = vec![decide(index_a, "create"), decide(index_b, "create")];
    let plan = plan_import_actions(&preview, &decisions).unwrap();
    let result = execute_import(&env, &archive, &plan, &preview.warnings).unwrap();
    assert_eq!(result.created.len(), 2);
    assert!(result.replaced.is_empty());
    assert!(result.skipped.is_empty());
    assert!(!result.created.contains(&a_id));
    assert!(!result.created.contains(&b_id));
    let snapshot = env.session_library().snapshot().unwrap();
    assert_eq!(snapshot.sessions.len(), 2);
    assert_eq!(snapshot.folders.len(), 2);
    assert_eq!(snapshot.tags.len(), 1);
    let created_id_for = |env: &TestEnv, ids: &[String], name: &str| {
        ids.iter()
            .find(|id| {
                env.session_library()
                    .get_session(id)
                    .map(|detail| detail.summary.name == name)
                    .unwrap_or(false)
            })
            .cloned()
            .unwrap()
    };
    let created_a_id = created_id_for(&env, &result.created, "A");
    let created_b_id = created_id_for(&env, &result.created, "B");
    let imported_a = env.session_library().get_session(&created_a_id).unwrap();
    assert_eq!(imported_a.summary.name, "A");
    assert_eq!(imported_a.summary.endpoint, "10.0.0.1:22");
    assert!(imported_a.summary.favorite);
    assert!(imported_a.params.get("password").is_none());
    assert!(imported_a.params.get("credential_account").is_none());
    assert_eq!(imported_a.params["nested"]["keep"], 1);
    assert!(imported_a.params["nested"].get("token").is_none());
    assert_eq!(imported_a.summary.tag_ids.len(), 1);
    let imported_work_id = imported_a.summary.folder_id.clone().unwrap();
    let imported_work = snapshot
        .folders
        .iter()
        .find(|f| f.id == imported_work_id)
        .unwrap();
    assert_eq!(imported_work.name, "Work");
    assert!(imported_work.parent_id.is_none());
    let imported_b = env.session_library().get_session(&created_b_id).unwrap();
    let imported_prod = snapshot
        .folders
        .iter()
        .find(|f| Some(&f.id) == imported_b.summary.folder_id.as_ref())
        .unwrap();
    assert_eq!(imported_prod.name, "Prod");
    assert_eq!(
        imported_prod.parent_id.as_deref(),
        Some(imported_work_id.as_str())
    );
    let def_a = env.session_library().get_definition(&created_a_id).unwrap();
    assert_eq!(
        def_a.definition,
        serde_json::json!({ "workspace": { "safe": 1 } })
    );
    assert!(env.cleaned.borrow().is_empty());

    // Target with the same-id asset and a same-name local folder: preview flags the conflict
    // and portable differences; replace keeps the id, replaces only portable content, keeps
    // the asset's local folder/favorite/tags, and reclaims the replaced asset's old credentials.
    let replace_temp = tempfile::tempdir().unwrap();
    let replace_library = open_library(replace_temp.path());
    let local_work = replace_library.create_folder("Work", None).unwrap().value;
    replace_library
        .create_session_with_id(
            &a_id,
            SessionInput {
                name: "Old A".into(),
                plugin_id: "ssh".into(),
                endpoint: "old:22".into(),
                params: serde_json::json!({ "host": "old" }),
                options: SessionOptions {
                    folder_id: Some(local_work.id.clone()),
                    tag_names: vec!["local-only".into()],
                    ..SessionOptions::default()
                },
            },
        )
        .unwrap();
    let env = TestEnv::new(replace_library);
    let (archive, preview) = load_import(&env, &export_path).unwrap();
    let index_a = preview.sessions.iter().position(|s| s.name == "A").unwrap();
    let index_b = preview.sessions.iter().position(|s| s.name == "B").unwrap();
    let decide = |index: usize, action: &str| ImportApplyDecision {
        index,
        action: action.into(),
        expected_revision: preview.sessions[index].existing_revision,
        expected_definition_revision: preview.sessions[index].existing_definition_revision,
    };
    let preview_a = &preview.sessions[index_a];
    assert!(preview_a.conflicts);
    assert_eq!(preview_a.existing_id.as_deref(), Some(a_id.as_str()));
    assert_eq!(preview_a.existing_plugin_id.as_deref(), Some("ssh"));
    assert_eq!(preview_a.existing_revision, Some(1));
    assert_eq!(preview_a.existing_definition_revision, Some(1));
    for field in ["name", "endpoint", "params", "definition"] {
        assert!(
            preview_a.differences.contains(&field.to_string()),
            "missing difference {field}"
        );
    }
    for preserved in ["favorite", "folderId", "tagIds"] {
        assert!(
            !preview_a.differences.contains(&preserved.to_string()),
            "local-only field {preserved} must not be reported as replaceable"
        );
    }
    assert!(!preview.sessions[index_b].conflicts);
    assert_eq!(preview.sessions[index_b].existing_plugin_id, None);
    assert_eq!(preview.sessions[index_b].existing_definition_revision, None);
    let bad_plan = plan_import_actions(
        &preview,
        &[decide(index_a, "replace"), decide(index_b, "replace")],
    );
    assert_eq!(bad_plan.unwrap_err().code, "session_library_import_invalid");
    let plan = plan_import_actions(
        &preview,
        &[decide(index_a, "replace"), decide(index_b, "create")],
    )
    .unwrap();
    let result = execute_import(&env, &archive, &plan, &preview.warnings).unwrap();
    assert_eq!(result.replaced, vec![a_id.clone()]);
    assert_eq!(result.created.len(), 1);
    assert!(!result.created.contains(&b_id));
    assert_eq!(result.changed_session_ids.len(), 2);
    let replaced = env.session_library().get_session(&a_id).unwrap();
    assert_eq!(replaced.summary.name, "A");
    assert_eq!(replaced.summary.endpoint, "10.0.0.1:22");
    // The archive's `favorite: true` and `lab` tag are local-only concerns and are ignored.
    assert!(!replaced.summary.favorite);
    assert_eq!(
        replaced.summary.folder_id.as_deref(),
        Some(local_work.id.as_str())
    );
    assert_eq!(replaced.summary.tag_ids.len(), 1);
    assert_eq!(replaced.summary.revision, 2);
    assert_eq!(
        replaced.summary.definition_revision, 2,
        "definition changed from null to the archive definition"
    );
    assert!(replaced.params.get("password").is_none());
    assert!(replaced.params.get("credential_account").is_none());
    let snapshot = env.session_library().snapshot().unwrap();
    assert_eq!(
        snapshot.folders.len(),
        2,
        "Work is reused, only Prod is new"
    );
    assert_eq!(
        snapshot.tags.len(),
        1,
        "the archive tag reachable only from a replaced session must not be created"
    );
    assert_eq!(snapshot.tags[0].name, "local-only");
    assert_eq!(replaced.summary.tag_ids, vec![snapshot.tags[0].id.clone()]);
    let new_prod = snapshot.folders.iter().find(|f| f.name == "Prod").unwrap();
    assert_eq!(new_prod.parent_id.as_deref(), Some(local_work.id.as_str()));
    assert_eq!(env.cleaned.borrow().as_slice(), std::slice::from_ref(&a_id));

    // Skip-only apply performs no library mutation at all.
    let skip_temp = tempfile::tempdir().unwrap();
    let env = TestEnv::new(open_library(skip_temp.path()));
    let (archive, preview) = load_import(&env, &export_path).unwrap();
    let plan = plan_import_actions(
        &preview,
        &[decide(index_a, "skip"), decide(index_b, "skip")],
    )
    .unwrap();
    let result = execute_import(&env, &archive, &plan, &preview.warnings).unwrap();
    assert!(result.changed_session_ids.is_empty());
    let expected_skipped: Vec<String> = archive.sessions.iter().map(|s| s.id.clone()).collect();
    assert_eq!(result.skipped, expected_skipped);
    assert!(result.created.is_empty());
    assert!(result.replaced.is_empty());
    assert!(result.changed_session_ids.is_empty());
    let snapshot = env.session_library().snapshot().unwrap();
    assert_eq!(snapshot.sequence, 0);
    assert!(snapshot.sessions.is_empty());
    assert!(snapshot.folders.is_empty());
    assert!(snapshot.tags.is_empty());

    // Missing decision defaults to skip (conservative).
    let env = TestEnv::new(open_library(skip_temp.path()));
    let (archive, preview) = load_import(&env, &export_path).unwrap();
    let plan = plan_import_actions(&preview, &[]).unwrap();
    assert!(plan
        .iter()
        .all(|action| *action == ImportPlanDecision::Skip));
    let result = execute_import(&env, &archive, &plan, &preview.warnings).unwrap();
    assert!(result.changed_session_ids.is_empty());
    assert_eq!(result.skipped.len(), 2);
}

#[test]
fn exchange_import_validates_plugins_sessions_decisions_and_extracts_definitions() {
    let temp = tempfile::tempdir().unwrap();
    let mut env = TestEnv::new(open_library(temp.path()));
    env.missing_plugins.push("ghost".into());
    let archive = ExchangeFile {
        format: EXCHANGE_FORMAT.into(),
        format_version: EXCHANGE_FORMAT_VERSION,
        exported_at: 0,
        folders: vec![ExchangeFolder {
            id: "folder-1".into(),
            parent_id: None,
            name: "Work".into(),
        }],
        tags: vec![ExchangeTag {
            id: "tag-1".into(),
            name: "lab".into(),
        }],
        sessions: vec![
            exchange_session(
                "ghost-asset",
                "Ghost",
                "ghost",
                "ghost://x",
                serde_json::json!({ "a": 1 }),
            ),
            ExchangeSession {
                folder_id: Some("folder-1".into()),
                tag_ids: vec!["tag-1".into()],
                params: serde_json::json!({
                    "mode": "node",
                    "password": "plaintext-must-not-be-stored"
                }),
                definition: serde_json::json!({
                    "format": "tauterm-trdp-workspace/v2",
                    "objects": []
                }),
                ..exchange_session("trdp-asset", "TRDP", "trdp", "trdp://node", Value::Null)
            },
        ],
    };
    let path = temp.path().join("manual.json");
    std::fs::write(&path, serde_json::to_vec(&archive).unwrap()).unwrap();
    let path = path.to_string_lossy().to_string();
    let (loaded, preview) = load_import(&env, &path).unwrap();
    assert_eq!(preview.missing_plugins, vec!["ghost".to_string()]);
    assert!(!preview.sessions[0].valid);
    assert_eq!(
        preview.sessions[0].reason.as_deref(),
        Some("missing_plugin")
    );
    assert!(preview.sessions[1].valid);
    assert_eq!(preview.sessions[1].reason, None);
    assert!(preview.warnings.iter().any(|w| w.contains("normalized")));
    assert_eq!(preview.format_version, EXCHANGE_FORMAT_VERSION);

    // Invalid / duplicate / out-of-range decisions are rejected before any write.
    for decisions in [
        vec![ImportApplyDecision {
            index: 1,
            action: "merge".into(),
            expected_revision: None,
            expected_definition_revision: None,
        }],
        vec![
            ImportApplyDecision {
                index: 1,
                action: "create".into(),
                expected_revision: None,
                expected_definition_revision: None,
            },
            ImportApplyDecision {
                index: 1,
                action: "skip".into(),
                expected_revision: None,
                expected_definition_revision: None,
            },
        ],
        vec![ImportApplyDecision {
            index: 9,
            action: "create".into(),
            expected_revision: None,
            expected_definition_revision: None,
        }],
    ] {
        let error = plan_import_actions(&preview, &decisions).unwrap_err();
        assert_eq!(error.code, "session_library_import_invalid");
    }
    let error = plan_import_actions(
        &preview,
        &[ImportApplyDecision {
            index: 0,
            action: "create".into(),
            expected_revision: None,
            expected_definition_revision: None,
        }],
    )
    .unwrap_err();
    assert_eq!(error.code, "session_library_import_invalid");
    let error = plan_import_actions(
        &preview,
        &[ImportApplyDecision {
            index: 1,
            action: "replace".into(),
            expected_revision: None,
            expected_definition_revision: None,
        }],
    )
    .unwrap_err();
    assert_eq!(error.code, "session_library_import_invalid");

    // Skip the unavailable plugin, create the valid one. The test double's declared
    // projection removes the password while the modern definition travels separately.
    let plan = plan_import_actions(
        &preview,
        &[
            ImportApplyDecision {
                index: 0,
                action: "skip".into(),
                expected_revision: None,
                expected_definition_revision: None,
            },
            ImportApplyDecision {
                index: 1,
                action: "create".into(),
                expected_revision: None,
                expected_definition_revision: None,
            },
        ],
    )
    .unwrap();
    let result = execute_import(&env, &loaded, &plan, &preview.warnings).unwrap();
    assert_eq!(result.created.len(), 1);
    assert_eq!(result.skipped, vec!["ghost-asset".to_string()]);
    assert_eq!(result.created.len(), 1);
    let created = env
        .session_library()
        .get_session(&result.created[0])
        .unwrap();
    assert!(created.params.get("password").is_none());
    assert!(created.params.get("trdp_workspace").is_none());
    assert_eq!(created.params["mode"], "node");
    let definition = env
        .session_library()
        .get_definition(&result.created[0])
        .unwrap();
    assert_eq!(definition.definition["format"], "tauterm-trdp-workspace/v2");
    let imported_folder = env
        .session_library()
        .snapshot()
        .unwrap()
        .folders
        .into_iter()
        .find(|folder| Some(&folder.id) == created.summary.folder_id.as_ref())
        .expect("imported folder mapping");
    assert_eq!(imported_folder.name, "Work");

    // A revised file yields a different digest (stale preview detection compares the digest).
    let mut changed = archive.clone();
    changed.sessions[1].name = "TRDP revised".into();
    let revised_path = temp.path().join("manual-revised.json");
    std::fs::write(&revised_path, serde_json::to_vec(&changed).unwrap()).unwrap();
    let (_, revised_preview) = load_import(&env, &revised_path.to_string_lossy()).unwrap();
    assert_ne!(preview.digest, revised_preview.digest);

    // Missing plugin vs invalid config are distinguished; format/version/cycles are rejected.
    env.missing_plugins.push("trdp".into());
    let (_, missing_preview) = load_import(&env, &path).unwrap();
    assert!(!missing_preview.sessions[1].valid);
    assert_eq!(
        missing_preview.sessions[1].reason.as_deref(),
        Some("missing_plugin")
    );
    env.missing_plugins.clear();
    env.invalid_plugins.push("trdp".into());
    let (_, invalid_preview) = load_import(&env, &path).unwrap();
    assert!(!invalid_preview.sessions[1].valid);
    assert_eq!(
        invalid_preview.sessions[1].reason.as_deref(),
        Some("invalid_config")
    );

    let mut bad_format = archive.clone();
    bad_format.format = "other-format".into();
    assert_eq!(
        validate_archive(&bad_format).unwrap_err().code,
        "session_library_import_invalid"
    );
    let mut bad_version = archive.clone();
    bad_version.format_version = 2;
    assert_eq!(
        validate_archive(&bad_version).unwrap_err().code,
        "session_library_import_invalid"
    );
    let mut cycle = archive.clone();
    cycle.folders = vec![
        ExchangeFolder {
            id: "f1".into(),
            parent_id: Some("f2".into()),
            name: "One".into(),
        },
        ExchangeFolder {
            id: "f2".into(),
            parent_id: Some("f1".into()),
            name: "Two".into(),
        },
    ];
    assert_eq!(
        validate_archive(&cycle).unwrap_err().code,
        "session_library_import_invalid"
    );
    let mut duplicate = archive.clone();
    duplicate.sessions.push(duplicate.sessions[0].clone());
    assert_eq!(
        validate_archive(&duplicate).unwrap_err().code,
        "session_library_import_invalid"
    );
}

#[test]
fn exchange_import_replace_requires_same_plugin_and_both_pinned_revisions() {
    let temp = tempfile::tempdir().unwrap();
    let env = TestEnv::new(open_library(temp.path()));
    let library = env.session_library();
    let cross_id = uuid::Uuid::new_v4().to_string();
    let same_id = uuid::Uuid::new_v4().to_string();
    library
        .create_session_with_id(
            &cross_id,
            SessionInput {
                name: "Local cross".into(),
                plugin_id: "ssh".into(),
                endpoint: "10.0.0.1:22".into(),
                params: serde_json::json!({ "host": "local" }),
                options: SessionOptions::default(),
            },
        )
        .unwrap();
    library
        .create_session_with_id(
            &same_id,
            SessionInput {
                name: "Local same".into(),
                plugin_id: "ssh".into(),
                endpoint: "10.0.0.2:22".into(),
                params: serde_json::json!({ "host": "local" }),
                options: SessionOptions {
                    definition: Some(serde_json::json!({"format": "probe", "rows": []})),
                    ..SessionOptions::default()
                },
            },
        )
        .unwrap();
    let mut cross = exchange_session(
        &cross_id,
        "Cross plugin",
        "trdp",
        "trdp://node",
        serde_json::json!({ "mode": "node" }),
    );
    cross.definition = serde_json::json!({"format": "tauterm-trdp-workspace/v2", "objects": []});
    let mut same = exchange_session(
        &same_id,
        "Portable replacement",
        "ssh",
        "10.0.0.9:22",
        serde_json::json!({ "host": "10.0.0.9" }),
    );
    same.definition = serde_json::json!({"format": "probe", "rows": [1]});
    same.favorite = true;
    same.folder_id = Some("archive-folder".into());
    same.tag_ids = vec!["archive-tag".into()];
    let archive = ExchangeFile {
        format: EXCHANGE_FORMAT.into(),
        format_version: EXCHANGE_FORMAT_VERSION,
        exported_at: 0,
        folders: vec![ExchangeFolder {
            id: "archive-folder".into(),
            parent_id: None,
            name: "Archive folder".into(),
        }],
        tags: vec![ExchangeTag {
            id: "archive-tag".into(),
            name: "archive-only".into(),
        }],
        sessions: vec![cross, same],
    };
    let preview = build_import_preview(&env, &archive, "digest".into()).unwrap();
    let cross = &preview.sessions[0];
    assert!(cross.valid);
    assert!(cross.conflicts);
    assert_eq!(cross.existing_id.as_deref(), Some(cross_id.as_str()));
    assert_eq!(cross.existing_plugin_id.as_deref(), Some("ssh"));
    assert_eq!(cross.existing_revision, Some(1));
    assert_eq!(cross.existing_definition_revision, Some(1));
    assert!(cross.differences.contains(&"pluginId".to_string()));
    let same = &preview.sessions[1];
    assert!(same.valid);
    assert!(same.conflicts);
    assert_eq!(same.existing_id.as_deref(), Some(same_id.as_str()));
    assert_eq!(same.existing_plugin_id.as_deref(), Some("ssh"));
    assert_eq!(same.existing_revision, Some(1));
    assert_eq!(same.existing_definition_revision, Some(1));

    let decision =
        |index: usize,
         action: &str,
         expected_revision: Option<u64>,
         expected_definition_revision: Option<u64>| ImportApplyDecision {
            index,
            action: action.into(),
            expected_revision,
            expected_definition_revision,
        };
    // Cross-plugin replace is refused in planning, even with both revisions pinned.
    let error =
        plan_import_actions(&preview, &[decision(0, "replace", Some(1), Some(1))]).unwrap_err();
    assert_eq!(error.code, "session_library_import_invalid");
    assert!(
        error.detail.contains("cannot change plugin"),
        "{}",
        error.detail
    );
    // Both revisions must be pinned; omitting either rejects the decision.
    let error =
        plan_import_actions(&preview, &[decision(1, "replace", None, Some(1))]).unwrap_err();
    assert_eq!(error.code, "session_library_import_invalid");
    assert!(
        error.detail.contains("pin the previewed local revision"),
        "{}",
        error.detail
    );
    let error =
        plan_import_actions(&preview, &[decision(1, "replace", Some(1), None)]).unwrap_err();
    assert_eq!(error.code, "session_library_import_invalid");
    assert!(
        error.detail.contains("definition revision"),
        "{}",
        error.detail
    );
    // A cross-plugin archive session can still be created as a new independent asset, while
    // the same-plugin conflict is planned as a replace carrying both pinned revisions.
    let planned = plan_import_actions(
        &preview,
        &[
            decision(0, "create", None, None),
            decision(1, "replace", Some(1), Some(1)),
        ],
    )
    .unwrap();
    assert_eq!(planned[0], ImportPlanDecision::Create);
    assert_eq!(
        planned[1],
        ImportPlanDecision::Replace {
            target_id: same_id.clone(),
            expected_revision: 1,
            expected_definition_revision: 1,
        }
    );
    let plan = build_import_plan(&env, &archive, &planned).unwrap();
    // Archive folder/tag ids are reachable only from the Replace decision and must not be
    // planned for creation or attached to the replace spec.
    assert!(
        plan.folders.is_empty(),
        "replace-only folders must not be created"
    );
    assert!(
        plan.tags.is_empty(),
        "replace-only tags must not be created"
    );
    let replace_spec = plan
        .sessions
        .iter()
        .find(|session| session.archive_id == same_id)
        .unwrap();
    assert_eq!(replace_spec.folder_archive_id, None);
    assert!(replace_spec.tag_archive_ids.is_empty());
    assert!(matches!(
        &replace_spec.decision,
        crate::kernel::session_library::ImportSessionDecision::Replace {
            target_id,
            expected_revision: 1,
            expected_definition_revision: 1,
        } if target_id == &same_id
    ));
}

#[test]
fn export_writes_atomically_and_cleans_up_temporary_files() {
    let temp = tempfile::tempdir().unwrap();
    let env = TestEnv::new(open_library(temp.path()));
    let library = env.session_library();
    let asset_id = uuid::Uuid::new_v4().to_string();
    export_session(
        library,
        &asset_id,
        "Atomic export",
        "serial",
        "COM1",
        serde_json::json!({ "baud": 9600 }),
        SessionOptions::default(),
    );
    let out_dir = temp.path().join("exports");
    let target = out_dir.join("library.json");
    let path = target.to_string_lossy().to_string();
    let result = export_library_inner(&env, &path, ExportScopeRequest::All).unwrap();
    assert_eq!(result.session_count, 1);
    let first = std::fs::read_to_string(&target).unwrap();
    assert!(first.contains("Atomic export"));
    assert_eq!(
        std::fs::read_dir(&out_dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect::<Vec<_>>(),
        vec!["library.json".to_string()],
        "the temporary export file must be renamed into place"
    );

    // Exporting over an existing destination replaces it without leaving temp files behind.
    let detail = library.get_session(&asset_id).unwrap();
    library
        .update_session_config(SessionConfigUpdate {
            id: asset_id.clone(),
            expected_revision: detail.summary.revision,
            name: "Atomically replaced".into(),
            plugin_id: detail.summary.plugin_id.clone(),
            endpoint: detail.summary.endpoint.clone(),
            params: detail.params.clone(),
            transfer_enabled: false,
            transfer_protocol: None,
            send_bar_enabled: false,
        })
        .unwrap();
    export_library_inner(&env, &path, ExportScopeRequest::All).unwrap();
    let second = std::fs::read_to_string(&target).unwrap();
    assert_ne!(first, second);
    assert!(second.contains("Atomically replaced"));
    let mut names: Vec<String> = std::fs::read_dir(&out_dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert_eq!(names, vec!["library.json".to_string()]);

    // A failed rename (destination is a directory) leaves the destination and its contents
    // intact and removes the temporary file.
    let blocked = out_dir.join("blocked.json");
    std::fs::create_dir(&blocked).unwrap();
    std::fs::write(blocked.join("keep.txt"), b"keep").unwrap();
    let error = export_library_inner(&env, &blocked.to_string_lossy(), ExportScopeRequest::All)
        .unwrap_err();
    assert_eq!(error.code, "session_library_export_failed");
    assert!(blocked.is_dir());
    assert_eq!(std::fs::read(blocked.join("keep.txt")).unwrap(), b"keep");
    let mut names: Vec<String> = std::fs::read_dir(&out_dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert_eq!(
        names,
        vec!["blocked.json".to_string(), "library.json".to_string()],
        "failed export must remove its same-directory temporary file"
    );

    // An unusable parent path fails before touching anything.
    let blocked_parent = out_dir.join("not-a-directory");
    std::fs::write(&blocked_parent, b"file contents").unwrap();
    let error = export_library_inner(
        &env,
        &blocked_parent.join("out.json").to_string_lossy(),
        ExportScopeRequest::All,
    )
    .unwrap_err();
    assert_eq!(error.code, "session_library_export_failed");
    assert_eq!(std::fs::read(&blocked_parent).unwrap(), b"file contents");
}

#[test]
fn post_commit_emission_failure_keeps_the_committed_result() {
    let result = LibraryResetResult {
        backup_path: "backups/sessions-before-reset.sqlite3".into(),
        removed_session_count: 2,
        removed_folder_count: 1,
        removed_tag_count: 1,
        removed_template_count: 1,
    };
    let mut calls = 0usize;
    let returned = publish_after_commit(result.clone(), "test", || {
        calls += 1;
        Err(AppError::new(
            "session_event_emit_failed",
            "simulated emission failure",
        ))
    });
    assert_eq!(calls, 1);
    assert_eq!(
        returned.backup_path, result.backup_path,
        "the committed result (including reset's backup path) must survive emission failure"
    );
    assert_eq!(returned.removed_session_count, 2);
    assert_eq!(returned.removed_folder_count, 1);
    assert_eq!(returned.removed_tag_count, 1);
    assert_eq!(returned.removed_template_count, 1);
}

#[test]
fn definition_commit_does_not_align_a_different_asset_on_the_same_runtime() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let original = serde_json::json!({"objects":[]});
    let runtime = bind_plugin_instance(
        &mut store,
        &id,
        "trdp",
        Some("asset-b"),
        original.clone(),
        2,
    );
    align_committed_definition(
        &mut store,
        &id,
        runtime,
        "asset-a",
        &serde_json::json!({"stale":true}),
        3,
    );
    assert_eq!(store.instance_definition(&id), Some((original, 2)));
    assert!(write_temporary_instance_definition(&mut store, &id, runtime, 2, Value::Null).is_err());
}
