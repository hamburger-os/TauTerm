use super::*;

fn try_create_test_container(
    store: &mut SessionStore,
    id: &str,
    name: &str,
    params: serde_json::Value,
) -> Result<RuntimeIdentity, String> {
    store.create_container_session(
        ContainerSessionCreateOptions {
            name: name.into(),
            plugin_id: "dummy".into(),
            endpoint: "local".into(),
            params,
            transfer_enabled: false,
            transfer_protocol: None,
            send_bar_enabled: false,
            id_override: Some(id.into()),
        },
        ContainerSessionRuntime::default(),
    )
}

fn create_test_container_with(
    store: &mut SessionStore,
    id: &str,
    name: &str,
    params: serde_json::Value,
) -> RuntimeIdentity {
    try_create_test_container(store, id, name, params).unwrap()
}

fn create_test_container(store: &mut SessionStore, id: &str) -> RuntimeIdentity {
    create_test_container_with(store, id, "test", serde_json::json!({}))
}

struct TestStream(std::sync::mpsc::Receiver<Vec<u8>>);

impl crate::transport::BlockingByteStream for TestStream {
    fn read(
        &mut self,
        buf: &mut [u8],
    ) -> Result<crate::transport::ReadStatus, crate::transport::TransportError> {
        match self.0.recv_timeout(Duration::from_millis(1)) {
            Ok(bytes) => {
                buf[..bytes.len()].copy_from_slice(&bytes);
                Ok(crate::transport::ReadStatus::Data(bytes.len()))
            }
            Err(_) => Ok(crate::transport::ReadStatus::Idle),
        }
    }
    fn write_all(&mut self, _: &[u8]) -> Result<(), crate::transport::TransportError> {
        Ok(())
    }
    fn flush(&mut self) -> Result<(), crate::transport::TransportError> {
        Ok(())
    }
    fn shutdown(&mut self) -> Result<(), crate::transport::TransportError> {
        Ok(())
    }
}

fn test_child(
    identity: &RuntimeIdentity,
) -> (
    SubConnection,
    std::sync::mpsc::Sender<Vec<u8>>,
    std::sync::mpsc::Receiver<RuntimeIdentity>,
) {
    let (input, rx) = std::sync::mpsc::channel();
    let runtime = crate::transport::DataPlaneRuntime::spawn(Box::new(TestStream(rx)));
    let io = Arc::new(SessionIo::new(Some(runtime.handle.clone()), None, "utf-8"));
    let (delivered, delivery) = std::sync::mpsc::channel();
    let plane = SessionDataPlane::attach_paused(
        runtime,
        identity.clone(),
        Box::new(move |identity, _| {
            let _ = delivered.send(identity);
        }),
        Box::new(|_, _| {}),
    )
    .unwrap();
    (
        SubConnection::new(
            identity.session_id.clone(),
            "child".into(),
            plane,
            io,
            0,
            false,
        ),
        input,
        delivery,
    )
}

fn try_create_test_stream_with_connection(
    store: &mut SessionStore,
    id: &str,
    params: serde_json::Value,
    conn: ProtocolConnection,
) -> Result<RuntimeIdentity, String> {
    store.create_session_with_stats(
        SessionCreateOptions {
            name: "test".into(),
            plugin_id: "dummy".into(),
            endpoint: "local".into(),
            params,
            transfer_enabled: false,
            transfer_protocol: None,
            send_bar_enabled: false,
            id_override: Some(id.into()),
        },
        conn,
        Box::new(|_, _| {}),
        Box::new(|_, _| {}),
        |_, _, _, _| {},
    )
}

fn create_test_stream_with(
    store: &mut SessionStore,
    id: &str,
    params: serde_json::Value,
) -> (
    Result<RuntimeIdentity, String>,
    std::sync::mpsc::Sender<Vec<u8>>,
) {
    let (input, rx) = std::sync::mpsc::channel();
    let runtime = crate::transport::DataPlaneRuntime::spawn(Box::new(TestStream(rx)));
    let conn = ProtocolConnection {
        data_plane: Some(runtime),
        service: None,
        file_transfer: None,
        channel_factory: None,
        on_attached: None,
        teardown_delay: Duration::ZERO,
    };
    let result = try_create_test_stream_with_connection(store, id, params, conn);
    (result, input)
}

fn close_all_test_sessions(store: &mut SessionStore) {
    let ids: Vec<String> = store.sessions.keys().cloned().collect();
    for id in ids {
        if let Some(identity) = store.runtime_identity(&id) {
            if store.session_state(&id) != Some(SessionState::Disconnected) {
                if let Ok(cleanup) = store.close_if_current(&identity) {
                    cleanup.join_resources();
                }
            }
        }
    }
    store.sessions.clear();
}

#[test]
fn stale_runtime_cannot_close_replace_or_register_children_of_a_new_connection() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let old = create_test_container(&mut store, &id);
    store.close_if_current(&old).unwrap().join_resources();
    let current = create_test_container(&mut store, &id);
    assert!(current.runtime_id.0 > old.runtime_id.0);
    assert!(store.close_if_current(&old).is_err());
    assert!(store.mark_disconnected(&old).is_none());
    assert!(store.activate_data_plane(&old).is_err());
    let (child, _, _) = test_child(&old.for_session("old-child".into()));
    assert!(store.add_sub_connection(&id, child).is_err());
    assert!(store.runtime_is_connected(&current));
    assert!(store.sessions[&id].sub_connections.is_empty());
    let child_id = "io-child".to_string();
    let (child, _, _) = test_child(&current.for_session(child_id.clone()));
    store.add_sub_connection(&id, child).unwrap();
    assert!(store
        .connected_runtime_owner(&old.for_session(child_id.clone()))
        .is_none());
    assert_eq!(
        store
            .connected_runtime_owner(&current.for_session(child_id.clone()))
            .map(|owner| &owner.plugin_id),
        store.get_session(&id).map(|owner| &owner.plugin_id),
    );
    assert!(store
        .io_for_runtime(&old.for_session(child_id.clone()))
        .is_err());
    assert!(store
        .io_for_runtime(&current.for_session(child_id.clone()))
        .is_ok());
    store.close_if_current(&current).unwrap().join_resources();
    assert!(store
        .io_for_runtime(&current.for_session(child_id))
        .is_err());
    store.sessions.clear();
}

#[test]
fn child_data_waits_for_both_parent_and_child_publication_in_either_order() {
    for parent_first in [false, true] {
        let mut store = SessionStore::new();
        let parent = create_test_container(&mut store, &uuid::Uuid::new_v4().to_string());
        let identity = parent.for_session("child".into());
        let (child, input, delivery) = test_child(&identity);
        store.add_sub_connection(&parent.session_id, child).unwrap();
        input.send(vec![42]).unwrap();
        let (first, second) = if parent_first {
            (&parent, &identity)
        } else {
            (&identity, &parent)
        };
        store.activate_data_plane(first).unwrap();
        assert!(delivery.recv_timeout(Duration::from_millis(30)).is_err());
        store.activate_data_plane(second).unwrap();
        assert_eq!(
            delivery.recv_timeout(Duration::from_secs(2)).unwrap(),
            identity
        );
        store.close_if_current(&parent).unwrap().join_resources();
        store.sessions.clear();
    }
}

#[test]
fn credential_reference_in_use_tracks_captured_instance_configuration() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let identity = create_test_container(&mut store, &id);
    store.get_session_mut(&id).unwrap().params = serde_json::json!({
        "auth": { "credential_account": "ssh-session:asset:old" },
        "list": ["unrelated"]
    });
    assert!(store.credential_reference_in_use("ssh-session:asset:old"));
    assert!(!store.credential_reference_in_use("ssh-session:asset:new"));
    assert!(!store.credential_reference_in_use("ssh-session:asset:other"));

    // A disconnected instance keeps its captured configuration for an original-target retry,
    // so the old reference remains in use until the handle is actually released.
    store.close_if_current(&identity).unwrap().join_resources();
    assert!(store.credential_reference_in_use("ssh-session:asset:old"));
    store.sessions.clear();
    assert!(!store.credential_reference_in_use("ssh-session:asset:old"));

    // A connect that resolved the same generation before its handle exists pins it too.
    let pending_id = uuid::Uuid::new_v4().to_string();
    assert!(store
        .pin_pending_credential_accounts(&pending_id, ["ssh-session:asset:pending".to_string()],));
    assert!(store.credential_reference_in_use("ssh-session:asset:pending"));
    store.clear_pending_instance_source(&pending_id);
    assert!(!store.credential_reference_in_use("ssh-session:asset:pending"));
}

#[test]
fn creating_an_unrelated_session_keeps_disconnected_handles_and_captured_source() {
    let mut store = SessionStore::new();
    assert_eq!(store.max_active_root_sessions(), 64);
    assert_eq!(store.active_root_count(), 0);
    let id_a = uuid::Uuid::new_v4().to_string();
    let id_b = uuid::Uuid::new_v4().to_string();
    let id_c = uuid::Uuid::new_v4().to_string();
    let asset = "asset-a";
    let definition = serde_json::json!({ "workspace": { "safe": 1 } });
    let params_a = serde_json::json!({ "host": "a.example", "encoding": "utf-8" });

    store
        .prepare_instance_source(&id_a, source(Some(asset), definition.clone(), 7))
        .unwrap();
    let old_a = create_test_container_with(&mut store, &id_a, "A", params_a.clone());
    assert_eq!(store.active_root_count(), 1);
    store.close_if_current(&old_a).unwrap().join_resources();
    assert_eq!(store.session_state(&id_a), Some(SessionState::Disconnected));
    assert_eq!(store.active_root_count(), 0);

    // Another disconnected handle C exists before B is created.
    let old_c = create_test_container_with(
        &mut store,
        &id_c,
        "C",
        serde_json::json!({ "host": "c.example" }),
    );
    store.close_if_current(&old_c).unwrap().join_resources();

    let b = create_test_container(&mut store, &id_b);
    assert_eq!(store.active_root_count(), 1);
    assert_eq!(store.get_session(&id_b).unwrap().runtime_id, b.runtime_id);
    assert_eq!(store.tab_ids(), vec![id_b.clone()]);

    // Creating B neither purged A/C nor changed A's captured retry snapshot.
    let handle_a = store
        .get_session(&id_a)
        .expect("A remains after creating B");
    assert_eq!(handle_a.state, SessionState::Disconnected);
    assert_eq!(handle_a.runtime_id, old_a.runtime_id);
    assert_eq!(handle_a.saved_session_id.as_deref(), Some(asset));
    assert_eq!(handle_a.definition, definition);
    assert_eq!(handle_a.definition_revision, 7);
    assert_eq!(handle_a.params, params_a);
    assert_eq!(
        store.instance_saved_session_id(&id_a).as_deref(),
        Some(asset)
    );
    assert_eq!(
        store.instance_definition(&id_a),
        Some((definition.clone(), 7))
    );
    assert_eq!(
        store.session_generation(&id_a),
        Some((
            old_a.runtime_id,
            Some(asset.to_string()),
            "dummy".to_string()
        ))
    );
    let handle_c = store
        .get_session(&id_c)
        .expect("C remains after creating B");
    assert_eq!(handle_c.state, SessionState::Disconnected);
    assert_eq!(handle_c.runtime_id, old_c.runtime_id);

    // The reconnect resolver reads the preserved snapshot from the retained handle and
    // prepares it for the new runtime generation.
    let preserved_source = InstanceSource {
        saved_session_id: store.instance_saved_session_id(&id_a),
        definition: store.instance_definition(&id_a).unwrap().0,
        definition_revision: store.instance_definition(&id_a).unwrap().1,
    };
    assert_eq!(preserved_source, source(Some(asset), definition.clone(), 7));
    store
        .prepare_instance_source(&id_a, preserved_source)
        .unwrap();
    let new_a = create_test_container_with(
        &mut store,
        &id_a,
        "A",
        serde_json::json!({ "host": "retry.example", "encoding": "utf-8" }),
    );
    assert!(new_a.runtime_id.0 > old_a.runtime_id.0);
    assert!(store.pending_instance_source(&id_a).is_none());
    assert_eq!(store.session_state(&id_a), Some(SessionState::Connected));
    assert_eq!(
        store.instance_saved_session_id(&id_a).as_deref(),
        Some(asset)
    );
    assert_eq!(
        store.instance_definition(&id_a),
        Some((definition.clone(), 7))
    );
    assert_eq!(
        store.get_session(&id_a).unwrap().params["host"],
        "retry.example"
    );
    assert_eq!(store.active_root_count(), 2);
    assert_eq!(
        store.sessions.len(),
        3,
        "A, B and the still-disconnected C all remain"
    );

    // Children resolve to the owning root's current generation.
    let child_id = "generation-child".to_string();
    let (child, _child_input, _delivery) = test_child(&new_a.for_session(child_id.clone()));
    store.add_sub_connection(&id_a, child).unwrap();
    assert_eq!(
        store.session_generation(&child_id),
        Some((
            new_a.runtime_id,
            Some(asset.to_string()),
            "dummy".to_string()
        ))
    );
    assert_eq!(store.session_generation("missing-session"), None);

    close_all_test_sessions(&mut store);
}

#[test]
fn creating_a_stream_session_keeps_disconnected_snapshots_and_reconnects_with_captured_source() {
    let mut store = SessionStore::new();
    let id_a = uuid::Uuid::new_v4().to_string();
    let id_b = uuid::Uuid::new_v4().to_string();
    let id_c = uuid::Uuid::new_v4().to_string();
    let asset = "stream-asset-a";
    let definition = serde_json::json!({ "layout": ["x"] });
    let params_a = serde_json::json!({ "encoding": "utf-8", "host": "stream-a.example" });

    store
        .prepare_instance_source(&id_a, source(Some(asset), definition.clone(), 11))
        .unwrap();
    let (created_a, _input_a) = create_test_stream_with(&mut store, &id_a, params_a.clone());
    let old_a = created_a.unwrap();
    store.close_if_current(&old_a).unwrap().join_resources();
    assert_eq!(store.session_state(&id_a), Some(SessionState::Disconnected));
    assert_eq!(store.active_root_count(), 0);

    let old_c = create_test_container(&mut store, &id_c);
    store.close_if_current(&old_c).unwrap().join_resources();

    let (created_b, _input_b) = create_test_stream_with(
        &mut store,
        &id_b,
        serde_json::json!({ "encoding": "utf-8" }),
    );
    let b = created_b.unwrap();
    assert_eq!(store.active_root_count(), 1);
    assert_eq!(store.session_state(&id_a), Some(SessionState::Disconnected));
    assert_eq!(store.session_state(&id_c), Some(SessionState::Disconnected));
    assert_eq!(
        store.instance_saved_session_id(&id_a).as_deref(),
        Some(asset)
    );
    assert_eq!(
        store.instance_definition(&id_a),
        Some((definition.clone(), 11))
    );
    assert_eq!(store.get_session(&id_a).unwrap().params, params_a);

    // No new pending source: the retry uses the captured binding from the preserved handle.
    let (retried_a, _input_retried_a) = create_test_stream_with(
        &mut store,
        &id_a,
        serde_json::json!({ "encoding": "utf-8", "host": "retry.example" }),
    );
    let new_a = retried_a.unwrap();
    assert!(new_a.runtime_id.0 > old_a.runtime_id.0);
    assert_eq!(store.session_state(&id_a), Some(SessionState::Connected));
    assert_eq!(
        store.instance_saved_session_id(&id_a).as_deref(),
        Some(asset)
    );
    assert_eq!(store.instance_definition(&id_a), Some((definition, 11)));
    assert_eq!(
        store.get_session(&id_a).unwrap().params["host"],
        "retry.example"
    );
    assert!(store.pending_instance_source(&id_a).is_none());
    assert_eq!(store.session_state(&id_c), Some(SessionState::Disconnected));
    assert_eq!(store.active_root_count(), 2);

    assert_eq!(
        store.session_generation(&id_a),
        Some((
            new_a.runtime_id,
            Some(asset.to_string()),
            "dummy".to_string()
        ))
    );
    assert_eq!(
        store.session_generation(&id_b),
        Some((b.runtime_id, None, "dummy".to_string()))
    );
    close_all_test_sessions(&mut store);
}

#[test]
fn failed_replacement_attempts_keep_disconnected_handle_and_pending_source_intact() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let asset = "asset-retry";
    let definition = serde_json::json!({ "workspace": { "safe": 1 } });
    let params = serde_json::json!({ "host": "original.example", "encoding": "utf-8" });
    store
        .prepare_instance_source(&id, source(Some(asset), definition.clone(), 3))
        .unwrap();
    let (created, _input) = create_test_stream_with(&mut store, &id, params.clone());
    let old = created.unwrap();

    // A connected handle is never overwritten.
    let connected_error =
        try_create_test_container(&mut store, &id, "replacement", serde_json::json!({}))
            .unwrap_err();
    assert!(connected_error.contains("拒绝覆盖"), "{connected_error}");
    assert_eq!(store.get_session(&id).unwrap().runtime_id, old.runtime_id);
    assert_eq!(store.session_state(&id), Some(SessionState::Connected));

    store.close_if_current(&old).unwrap().join_resources();
    assert_eq!(store.session_state(&id), Some(SessionState::Disconnected));

    let pending_definition = serde_json::json!({ "workspace": { "pending": true } });
    store
        .prepare_instance_source(&id, source(Some(asset), pending_definition.clone(), 9))
        .unwrap();
    let before_order = store.tab_ids();
    let before_names = store.session_names.clone();
    let before_pending = store.pending_instance_source(&id).cloned();

    // Invalid id (container creation validator).
    let invalid_error =
        try_create_test_container(&mut store, "not-a-uuid", "invalid", serde_json::json!({}))
            .unwrap_err();
    assert!(
        invalid_error.contains("无效的 session_id 格式"),
        "{invalid_error}"
    );

    // A stream creation without a DataPlane fails after capacity/overwrite checks.
    let missing_plane_error = try_create_test_stream_with_connection(
        &mut store,
        &id,
        serde_json::json!({ "encoding": "utf-8" }),
        ProtocolConnection {
            data_plane: None,
            service: None,
            file_transfer: None,
            channel_factory: None,
            on_attached: None,
            teardown_delay: Duration::ZERO,
        },
    )
    .unwrap_err();
    assert!(
        missing_plane_error.contains("requires a DataPlane"),
        "{missing_plane_error}"
    );

    let handle = store
        .get_session(&id)
        .expect("disconnected handle survives failed attempts");
    assert_eq!(handle.state, SessionState::Disconnected);
    assert_eq!(handle.runtime_id, old.runtime_id);
    assert_eq!(handle.saved_session_id.as_deref(), Some(asset));
    assert_eq!(handle.definition, definition);
    assert_eq!(handle.definition_revision, 3);
    assert_eq!(handle.params, params);
    assert_eq!(store.tab_ids(), before_order);
    assert_eq!(store.session_names, before_names);
    assert_eq!(store.pending_instance_source(&id).cloned(), before_pending);
    assert_eq!(store.active_root_count(), 0);

    // The preserved pending source is still consumed by a later successful replacement.
    let replacement = create_test_container_with(
        &mut store,
        &id,
        "replaced",
        serde_json::json!({ "host": "new.example" }),
    );
    assert!(replacement.runtime_id.0 > old.runtime_id.0);
    assert_eq!(
        store.instance_definition(&id),
        Some((pending_definition, 9))
    );
    assert!(store.pending_instance_source(&id).is_none());
    close_all_test_sessions(&mut store);
}

#[test]
fn active_root_budget_counts_only_live_roots_and_rejects_replacement_at_capacity() {
    let mut store = SessionStore::new();
    let max = store.max_active_root_sessions();
    assert_eq!(max, 64);
    let id_a = uuid::Uuid::new_v4().to_string();
    let asset = "asset-capacity";
    let definition = serde_json::json!({ "rows": [1] });
    let params = serde_json::json!({ "host": "a.example" });
    store
        .prepare_instance_source(&id_a, source(Some(asset), definition.clone(), 5))
        .unwrap();
    let old_a = create_test_container_with(&mut store, &id_a, "A", params.clone());
    store.close_if_current(&old_a).unwrap().join_resources();
    assert_eq!(store.active_root_count(), 0);
    assert_eq!(store.sessions.len(), 1);

    let mut live = Vec::new();
    for _ in 0..max {
        let id = uuid::Uuid::new_v4().to_string();
        live.push((id.clone(), create_test_container(&mut store, &id)));
    }
    assert_eq!(store.active_root_count(), max);
    assert_eq!(
        store.sessions.len(),
        max + 1,
        "the disconnected snapshot is retained and does not consume the budget"
    );

    // Disconnecting one live root opens exactly one budget slot; the snapshot remains.
    let (freed_id, freed_identity) = live.pop().unwrap();
    store
        .close_if_current(&freed_identity)
        .unwrap()
        .join_resources();
    assert_eq!(store.active_root_count(), max - 1);
    assert_eq!(store.sessions.len(), max + 1);

    // Refill the slot with a fresh session.
    let extra_id = uuid::Uuid::new_v4().to_string();
    let extra = create_test_container(&mut store, &extra_id);
    assert_eq!(store.active_root_count(), max);
    assert_eq!(store.sessions.len(), max + 2);
    assert_eq!(store.session_state(&id_a), Some(SessionState::Disconnected));
    assert_eq!(
        store.session_state(&freed_id),
        Some(SessionState::Disconnected)
    );

    // Reconnecting A would add another active root, so it is rejected at capacity while
    // its snapshot, pending source, tab order and cached names remain intact.
    let pending_definition = serde_json::json!({ "rows": [2, 3] });
    store
        .prepare_instance_source(&id_a, source(Some(asset), pending_definition.clone(), 6))
        .unwrap();
    let pending_before = store.pending_instance_source(&id_a).cloned();
    let order_before = store.tab_ids();
    let names_before = store.session_names.clone();
    let error =
        try_create_test_container(&mut store, &id_a, "A retry", serde_json::json!({})).unwrap_err();
    assert!(error.contains(&max.to_string()), "{error}");
    let handle_a = store.get_session(&id_a).unwrap();
    assert_eq!(handle_a.state, SessionState::Disconnected);
    assert_eq!(handle_a.runtime_id, old_a.runtime_id);
    assert_eq!(handle_a.saved_session_id.as_deref(), Some(asset));
    assert_eq!(handle_a.definition, definition);
    assert_eq!(handle_a.definition_revision, 5);
    assert_eq!(handle_a.params, params);
    assert_eq!(
        store.pending_instance_source(&id_a).cloned(),
        pending_before
    );
    assert_eq!(store.tab_ids(), order_before);
    assert_eq!(store.session_names, names_before);
    assert_eq!(store.active_root_count(), max);
    assert_eq!(store.sessions.len(), max + 2);

    // Creating a brand-new session at capacity is also rejected without consuming its
    // pending source or touching existing handles.
    let new_id = uuid::Uuid::new_v4().to_string();
    store
        .prepare_instance_source(&new_id, source(None, serde_json::json!({ "new": true }), 1))
        .unwrap();
    let new_error =
        try_create_test_container(&mut store, &new_id, "new", serde_json::json!({})).unwrap_err();
    assert!(new_error.contains(&max.to_string()), "{new_error}");
    assert!(store.get_session(&new_id).is_none());
    assert!(store.pending_instance_source(&new_id).is_some());
    assert_eq!(store.sessions.len(), max + 2);

    // Release one slot; retrying A now succeeds using the pending source and snapshot.
    store.close_if_current(&extra).unwrap().join_resources();
    assert_eq!(store.active_root_count(), max - 1);
    let new_a = create_test_container_with(
        &mut store,
        &id_a,
        "A",
        serde_json::json!({ "host": "retry" }),
    );
    assert!(new_a.runtime_id.0 > old_a.runtime_id.0);
    assert_eq!(store.active_root_count(), max);
    assert_eq!(
        store.instance_definition(&id_a),
        Some((pending_definition, 6))
    );
    assert!(store.pending_instance_source(&id_a).is_none());
    assert_eq!(
        store
            .pending_instance_source(&new_id)
            .map(|pending| pending.definition.clone()),
        Some(serde_json::json!({ "new": true }))
    );

    close_all_test_sessions(&mut store);
}

#[test]
fn replace_instance_params_adopts_workspace_config_without_changing_runtime_identity() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let identity = create_test_container(&mut store, &id);
    store
        .replace_instance_params(
            &id,
            serde_json::json!({ "server": {}, "client": { "host": "127.0.0.1" } }),
        )
        .unwrap();
    let handle = store.get_session(&id).unwrap();
    assert_eq!(handle.runtime_id, identity.runtime_id);
    assert_eq!(handle.params["client"]["host"], "127.0.0.1");
    assert_eq!(handle.state, SessionState::Connected);
    assert!(store
        .replace_instance_params("missing", serde_json::json!({}))
        .is_err());
    assert!(store
        .replace_instance_params(&id, serde_json::json!("not-object"))
        .is_err());
    store.close_if_current(&identity).unwrap().join_resources();
    store.sessions.clear();
}

#[test]
fn closing_a_slow_service_releases_the_store_before_shutdown() {
    use std::sync::{mpsc, Mutex};
    struct SlowService {
        started: mpsc::Sender<()>,
        release: Mutex<mpsc::Receiver<()>>,
    }
    impl SessionService for SlowService {
        fn shutdown(&self) {
            self.started.send(()).expect("started");
            self.release
                .lock()
                .expect("release lock")
                .recv_timeout(Duration::from_secs(2))
                .expect("release cleanup");
        }
    }
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let mut store = SessionStore::new();
    let id = store
        .create_container_session(
            ContainerSessionCreateOptions {
                name: "slow".into(),
                plugin_id: "dummy".into(),
                endpoint: "local".into(),
                params: serde_json::json!({}),
                transfer_enabled: false,
                transfer_protocol: None,
                send_bar_enabled: false,
                id_override: None,
            },
            ContainerSessionRuntime {
                service: Some(Arc::new(SlowService {
                    started: started_tx,
                    release: Mutex::new(release_rx),
                })),
                file_transfer: None,
                channel_factory: None,
                io: None,
                automation_io: None,
                attachment: None,
                teardown_delay: Duration::ZERO,
            },
        )
        .expect("session");
    let store = Arc::new(Mutex::new(store));
    let cleanup = store
        .lock()
        .expect("store")
        .close_if_current(&id)
        .expect("detach resources");
    assert!(
        started_rx.try_recv().is_err(),
        "close_session must not call plugin shutdown under the lock"
    );
    let worker = std::thread::spawn(move || cleanup.join_resources());
    started_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("shutdown started");
    {
        let mut unlocked = store
            .try_lock()
            .expect("sibling Session operations remain available");
        assert_eq!(
            unlocked.session_state(&id.session_id),
            Some(SessionState::Disconnected)
        );
        unlocked.sessions.clear();
    }
    release_tx.send(()).expect("finish service");
    worker.join().expect("cleanup worker");
}
fn source(saved: Option<&str>, definition: serde_json::Value, revision: u64) -> InstanceSource {
    InstanceSource {
        saved_session_id: saved.map(str::to_string),
        definition,
        definition_revision: revision,
    }
}

#[test]
fn binding_a_temporary_instance_attaches_the_saved_asset_without_rebinding() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let temp_params = serde_json::json!({
        "host": "temp.example",
        "auth": { "credential_account": "temp-credential" }
    });
    let identity = create_test_container_with(&mut store, &id, "test", temp_params);
    assert_eq!(store.instance_saved_session_id(&id), None);
    let persisted_params = serde_json::json!({
        "host": "saved.example",
        "auth": { "credential_account": "ssh-session:asset-new:credential" }
    });
    let definition = serde_json::json!({ "watch_rows": [1, 2] });
    store
        .bind_instance_to_saved_asset(
            &id,
            "asset-new",
            persisted_params.clone(),
            definition.clone(),
            4,
        )
        .unwrap();
    assert_eq!(
        store.get_session(&id).unwrap().params,
        persisted_params,
        "Save As adopts the asset's persisted params (including credential references)"
    );
    assert!(store.credential_reference_in_use("ssh-session:asset-new:credential"));
    assert!(!store.credential_reference_in_use("temp-credential"));
    assert_eq!(
        store.instance_saved_session_id(&id).as_deref(),
        Some("asset-new")
    );
    assert_eq!(
        store.instance_definition(&id),
        Some((definition.clone(), 4))
    );
    assert_eq!(store.instance_plugin_id(&id).as_deref(), Some("dummy"));
    assert_eq!(store.runtime_identity(&id), Some(identity.clone()));

    // Non-object params are rejected exactly like replace_instance_params, without
    // changing the existing binding, definition or params.
    let error = store
        .bind_instance_to_saved_asset(
            &id,
            "asset-new",
            serde_json::json!("not-object"),
            serde_json::json!({}),
            9,
        )
        .unwrap_err();
    assert!(error.contains("JSON object"), "{error}");
    assert_eq!(store.get_session(&id).unwrap().params, persisted_params);
    assert_eq!(
        store.instance_definition(&id),
        Some((definition.clone(), 4))
    );

    // A bound instance cannot silently jump to a different asset.
    let error = store
        .bind_instance_to_saved_asset(
            &id,
            "asset-other",
            serde_json::json!({ "host": "other" }),
            serde_json::json!({}),
            1,
        )
        .unwrap_err();
    assert!(error.contains("asset-new"), "{error}");
    assert_eq!(
        store.instance_saved_session_id(&id).as_deref(),
        Some("asset-new")
    );
    assert_eq!(store.instance_definition(&id), Some((definition, 4)));
    assert_eq!(store.get_session(&id).unwrap().params, persisted_params);
    assert_eq!(store.runtime_identity(&id), Some(identity.clone()));
    store.close_if_current(&identity).unwrap().join_resources();
    store.sessions.clear();
}

#[test]
fn pending_source_binds_saved_asset_and_definition_for_multiple_instances() {
    let mut store = SessionStore::new();
    let first = uuid::Uuid::new_v4().to_string();
    let second = uuid::Uuid::new_v4().to_string();
    let asset = "saved-asset-a";
    let definition = serde_json::json!({ "format": "tauterm-trdp-workspace/v2", "objects": [] });

    store
        .prepare_instance_source(&first, source(Some(asset), definition.clone(), 3))
        .unwrap();
    assert!(store.pending_instance_source(&first).is_some());
    create_test_container(&mut store, &first);
    assert!(store.pending_instance_source(&first).is_none());

    store
        .prepare_instance_source(
            &second,
            source(Some(asset), serde_json::json!({ "copy": 2 }), 4),
        )
        .unwrap();
    create_test_container(&mut store, &second);

    // The same saved asset can back multiple independent runtime instances.
    assert_eq!(store.sessions.len(), 2);
    assert_eq!(
        store.instance_saved_session_id(&first).as_deref(),
        Some(asset)
    );
    assert_eq!(
        store.instance_saved_session_id(&second).as_deref(),
        Some(asset)
    );
    assert_eq!(store.instance_definition(&first), Some((definition, 3)));
    assert_eq!(
        store.instance_definition(&second),
        Some((serde_json::json!({ "copy": 2 }), 4))
    );

    store
        .set_instance_definition(&first, serde_json::json!({ "edited": true }), 5)
        .unwrap();
    assert_eq!(
        store.instance_definition(&first),
        Some((serde_json::json!({ "edited": true }), 5))
    );
    assert_eq!(
        store.instance_definition(&second),
        Some((serde_json::json!({ "copy": 2 }), 4))
    );

    store
        .close_if_current(&store.runtime_identity(&first).unwrap())
        .unwrap()
        .join_resources();
    store
        .close_if_current(&store.runtime_identity(&second).unwrap())
        .unwrap()
        .join_resources();
    store.sessions.clear();
}

#[test]
fn instance_source_is_rejected_while_connected_and_replaced_after_disconnect() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let old = create_test_container(&mut store, &id);

    let error = store
        .prepare_instance_source(&id, source(Some("asset-a"), serde_json::Value::Null, 0))
        .expect_err("a connected instance cannot be rebound in place");
    assert!(error.contains(&id));
    assert!(store.pending_instance_source(&id).is_none());

    store.close_if_current(&old).unwrap().join_resources();
    store
        .prepare_instance_source(
            &id,
            source(Some("asset-b"), serde_json::json!({ "v": 2 }), 7),
        )
        .unwrap();
    // The pending entry is only recorded until the connector replaces the disconnected handle.
    assert!(store.instance_saved_session_id(&id).is_none());
    assert!(store.pending_instance_source(&id).is_some());

    let current = create_test_container(&mut store, &id);
    assert!(current.runtime_id.0 > old.runtime_id.0);
    assert_eq!(
        store.instance_saved_session_id(&id).as_deref(),
        Some("asset-b")
    );
    assert_eq!(
        store.instance_definition(&id),
        Some((serde_json::json!({ "v": 2 }), 7))
    );
    assert!(store.pending_instance_source(&id).is_none());
    store.close_if_current(&current).unwrap().join_resources();
    store.sessions.clear();
}

#[test]
fn reconnect_without_a_new_pending_source_preserves_the_previous_binding() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    store
        .prepare_instance_source(
            &id,
            source(Some("asset-a"), serde_json::json!({ "v": 1 }), 2),
        )
        .unwrap();
    let old = create_test_container(&mut store, &id);
    store.close_if_current(&old).unwrap().join_resources();

    // No prepare_instance_source call: the disconnected handle keeps its saved binding.
    let current = create_test_container(&mut store, &id);
    assert!(current.runtime_id.0 > old.runtime_id.0);
    assert_eq!(
        store.instance_saved_session_id(&id).as_deref(),
        Some("asset-a")
    );
    assert_eq!(
        store.instance_definition(&id),
        Some((serde_json::json!({ "v": 1 }), 2))
    );
    store.close_if_current(&current).unwrap().join_resources();
    store.sessions.clear();
}

#[test]
fn clear_pending_source_drops_an_unconsumed_binding() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    store
        .prepare_instance_source(&id, source(Some("asset-a"), serde_json::Value::Null, 0))
        .unwrap();
    store.clear_pending_instance_source(&id);
    assert!(store.pending_instance_source(&id).is_none());
    create_test_container(&mut store, &id);
    assert!(store.instance_saved_session_id(&id).is_none());
    store.sessions.clear();
}

#[test]
fn detach_saved_session_keeps_live_instances_and_clears_only_matching_bindings() {
    let mut store = SessionStore::new();
    let first = uuid::Uuid::new_v4().to_string();
    let second = uuid::Uuid::new_v4().to_string();
    let other = uuid::Uuid::new_v4().to_string();
    for (id, asset) in [
        (&first, Some("asset-a")),
        (&second, Some("asset-a")),
        (&other, Some("asset-b")),
    ] {
        store
            .prepare_instance_source(id, source(asset, serde_json::json!({}), 1))
            .unwrap();
        create_test_container(&mut store, id);
    }

    let mut expected = vec![first.clone(), second.clone()];
    expected.sort();
    let detached = store.detach_saved_session("asset-a");
    assert_eq!(detached, expected);
    assert_eq!(store.instance_saved_session_id(&first), None);
    assert_eq!(store.instance_saved_session_id(&second), None);
    assert_eq!(
        store.instance_saved_session_id(&other).as_deref(),
        Some("asset-b")
    );
    for id in [&first, &second, &other] {
        let handle = store.get_session(id).expect("instance survives detachment");
        assert_eq!(handle.state, SessionState::Connected);
        assert_eq!(handle.name, "test");
    }
    assert!(store.detach_saved_session("asset-a").is_empty());
    for id in [&first, &second, &other] {
        if let Some(identity) = store.runtime_identity(id) {
            let _ = store
                .close_if_current(&identity)
                .map(|cleanup| cleanup.join_resources());
        }
    }
    store.sessions.clear();
}

#[test]
fn rename_instances_for_saved_updates_only_bound_instances_without_reconnecting() {
    let mut store = SessionStore::new();
    let first = uuid::Uuid::new_v4().to_string();
    let second = uuid::Uuid::new_v4().to_string();
    let other = uuid::Uuid::new_v4().to_string();
    for (id, asset) in [
        (&first, "asset-a"),
        (&second, "asset-a"),
        (&other, "asset-b"),
    ] {
        store
            .prepare_instance_source(id, source(Some(asset), serde_json::Value::Null, 0))
            .unwrap();
        create_test_container(&mut store, id);
    }
    let old_runtime = store.runtime_identity(&first).unwrap();

    let mut expected = vec![first.clone(), second.clone()];
    expected.sort();
    assert_eq!(
        store.rename_instances_for_saved("asset-a", "Renamed A"),
        expected
    );
    assert_eq!(store.get_session(&first).unwrap().name, "Renamed A");
    assert_eq!(store.get_session(&second).unwrap().name, "Renamed A");
    assert_eq!(store.get_session(&other).unwrap().name, "test");
    // Rename is display-only: the runtime identity is unchanged.
    assert_eq!(store.runtime_identity(&first).unwrap(), old_runtime);

    for id in [&first, &second, &other] {
        if let Some(identity) = store.runtime_identity(id) {
            let _ = store
                .close_if_current(&identity)
                .map(|cleanup| cleanup.join_resources());
        }
    }
    store.sessions.clear();
}

fn open_guard_test_library(
    dir: &std::path::Path,
) -> crate::kernel::session_library::SessionLibrary {
    let (library, _init) = crate::kernel::session_library::SessionLibrary::open(
        dir.join("library").join("sessions.sqlite3"),
    )
    .expect("open test library");
    library
}

fn seed_guard_test_asset(library: &crate::kernel::session_library::SessionLibrary, asset_id: &str) {
    library
        .create_session_with_id(
            asset_id,
            crate::kernel::session_library::SessionInput {
                name: "Saved guard asset".into(),
                plugin_id: "dummy".into(),
                endpoint: "loopback".into(),
                params: serde_json::json!({ "encoding": "utf-8" }),
                options: crate::kernel::session_library::SessionOptions::default(),
            },
        )
        .expect("seed saved asset");
}

#[test]
fn guard_activity_helpers_cover_running_scripts_and_activity_order() {
    assert_eq!(count_running_scripts(false, Vec::<bool>::new()), 0);
    assert_eq!(count_running_scripts(true, [false, true, true]), 3);
    assert_eq!(count_running_scripts(false, [true]), 1);
    assert_eq!(count_running_scripts(false, [false, false]), 0);

    assert!(build_guard_activities(0, 0).is_empty());
    assert_eq!(
        build_guard_activities(2, 3),
        vec![
            RuntimeGuardActivity {
                kind: "transfer".into(),
                label: None,
                count: 2,
            },
            RuntimeGuardActivity {
                kind: "script".into(),
                label: None,
                count: 3,
            },
        ]
    );
    assert_eq!(
        build_guard_activities(0, 2),
        vec![RuntimeGuardActivity {
            kind: "script".into(),
            label: None,
            count: 2,
        }]
    );
    assert_eq!(
        serde_json::to_value(build_guard_activities(2, 3)).unwrap(),
        serde_json::json!([
            { "kind": "transfer", "count": 2 },
            { "kind": "script", "count": 3 }
        ]),
        "activity entries are camelCase with no null label"
    );
}

#[test]
fn runtime_guard_summary_reports_root_level_activity_and_wire_shape() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_guard_test_library(temp.path());
    let asset_id = uuid::Uuid::new_v4().to_string();
    seed_guard_test_asset(&library, &asset_id);

    // Dedicated runtime for pending transfer task handles; the pending futures stay alive
    // until the runtime is shut down at the end of the test.
    let transfer_runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .expect("transfer test runtime");
    let mut store = SessionStore::new();
    let root_a = uuid::Uuid::new_v4().to_string();
    let root_b = uuid::Uuid::new_v4().to_string();
    let root_c = uuid::Uuid::new_v4().to_string();
    let root_d = uuid::Uuid::new_v4().to_string();

    // A: connected, one child, scheduler-reserved inline transfer, one finished task handle.
    let a = create_test_container(&mut store, &root_a);
    let child_identity = a.for_session("guard-child-a".into());
    let (child, _child_input, _child_delivery) = test_child(&child_identity);
    store.add_sub_connection(&root_a, child).unwrap();
    let cancel_flag = store
        .reserve_inline_transfer(&root_a, "guard-transfer-a")
        .unwrap();
    let finished_task = transfer_runtime.spawn(async {});
    transfer_runtime.block_on(async {
        tokio::time::sleep(Duration::from_millis(20)).await;
    });
    store
        .get_session_mut(&root_a)
        .unwrap()
        .transfer_tasks
        .push(finished_task);

    // B: connected + bound to a saved asset (temporary definition snapshot from the command
    // layer is carried on the handle; the guard never writes it back).
    store
        .prepare_instance_source(
            &root_b,
            InstanceSource {
                saved_session_id: Some(asset_id.clone()),
                definition: serde_json::json!({ "workspace": { "safe": 1 } }),
                definition_revision: 3,
            },
        )
        .unwrap();
    let b = create_test_container(&mut store, &root_b);

    // D: connected; two unfinished spawned transfer tasks without scheduler reservations.
    // pendingTransferCount takes max(scheduler active, unfinished tasks) = 2.
    let d = create_test_container(&mut store, &root_d);
    let pending_one = transfer_runtime.spawn(async { std::future::pending::<()>().await });
    let pending_two = transfer_runtime.spawn(async { std::future::pending::<()>().await });
    store
        .get_session_mut(&root_d)
        .unwrap()
        .transfer_tasks
        .extend([pending_one, pending_two]);

    // C: created before D and closed only after all creations. Its closed handle is retained
    // (creating a new root no longer purges disconnected handles); without unfinished work it
    // would be omitted. A transfer task left attached to this already-closed handle keeps it
    // in the `disconnected` guard projection; exit shutdown intentionally skips
    // already-disconnected roots.
    let c = create_test_container(&mut store, &root_c);
    store.close_if_current(&c).unwrap().join_resources();
    let lingering_task = transfer_runtime.spawn(async { std::future::pending::<()>().await });
    store
        .get_session_mut(&root_c)
        .unwrap()
        .transfer_tasks
        .push(lingering_task);

    let summary = store.runtime_guard_summary();
    assert_eq!(summary.active_root_count, 3, "A, B and D are live roots");
    assert_eq!(
        summary.active_task_count, 4,
        "A=1 transfer, C=1 lingering transfer, D=2 transfers"
    );
    let ids: Vec<&str> = summary
        .roots
        .iter()
        .map(|root| root.session_id.as_str())
        .collect();
    // Visible tab order first (A, B, D), then remaining handles sorted by id (C).
    assert_eq!(
        ids,
        vec![
            root_a.as_str(),
            root_b.as_str(),
            root_d.as_str(),
            root_c.as_str()
        ]
    );
    assert!(
        !ids.contains(&"guard-child-a"),
        "children are never registered as roots"
    );

    let guard_a = &summary.roots[0];
    assert_eq!(guard_a.runtime_id, a.runtime_id);
    assert_eq!(guard_a.name, "test");
    assert_eq!(guard_a.plugin_id, "dummy");
    assert_eq!(guard_a.saved_session_id, None);
    assert_eq!(guard_a.state, "connected");
    assert!(guard_a.transfer_active);
    assert_eq!(guard_a.pending_transfer_count, 1);
    assert_eq!(guard_a.running_scripts, 0);
    assert_eq!(guard_a.child_count, 1);
    assert_eq!(
        guard_a.activities,
        vec![RuntimeGuardActivity {
            kind: "transfer".into(),
            label: None,
            count: 1,
        }]
    );

    let guard_b = &summary.roots[1];
    assert_eq!(guard_b.runtime_id, b.runtime_id);
    assert_eq!(guard_b.saved_session_id.as_deref(), Some(asset_id.as_str()));
    assert_eq!(guard_b.state, "connected");
    assert!(!guard_b.transfer_active);
    assert_eq!(guard_b.pending_transfer_count, 0);
    assert_eq!(guard_b.running_scripts, 0);
    assert_eq!(guard_b.child_count, 0);
    assert!(guard_b.activities.is_empty());

    let guard_d = &summary.roots[2];
    assert_eq!(guard_d.runtime_id, d.runtime_id);
    assert!(guard_d.transfer_active);
    assert_eq!(guard_d.pending_transfer_count, 2);
    assert_eq!(
        guard_d.activities,
        vec![RuntimeGuardActivity {
            kind: "transfer".into(),
            label: None,
            count: 2,
        }]
    );

    let guard_c = &summary.roots[3];
    assert_eq!(guard_c.runtime_id, c.runtime_id);
    assert_eq!(guard_c.state, "disconnected");
    assert!(guard_c.transfer_active);
    assert_eq!(guard_c.pending_transfer_count, 1);
    assert_eq!(
        guard_c.activities,
        vec![RuntimeGuardActivity {
            kind: "transfer".into(),
            label: None,
            count: 1,
        }]
    );

    let wire = serde_json::to_value(&summary).unwrap();
    assert_eq!(wire["activeRootCount"], 3);
    assert_eq!(wire["activeTaskCount"], 4);
    let roots = wire["roots"].as_array().unwrap();
    assert_eq!(roots.len(), 4);
    let mut keys: Vec<&str> = roots[0]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        vec![
            "activities",
            "childCount",
            "name",
            "pendingTransferCount",
            "pluginId",
            "runningScripts",
            "runtimeId",
            "savedSessionId",
            "sessionId",
            "state",
            "transferActive",
        ]
    );
    assert_eq!(
        roots[0]["runtimeId"],
        serde_json::json!(a.runtime_id.0.to_string())
    );
    assert!(roots[0]["savedSessionId"].is_null());
    assert_eq!(roots[1]["savedSessionId"], asset_id);
    assert_eq!(roots[3]["state"], "disconnected");
    assert_eq!(
        roots[0]["activities"],
        serde_json::json!([{ "kind": "transfer", "count": 1 }])
    );

    // The guard is read-only: the saved asset is untouched and still present.
    assert_eq!(
        library.get_session(&asset_id).unwrap().summary.name,
        "Saved guard asset"
    );
    assert!(!cancel_flag.load(Ordering::SeqCst));

    // Cleanup: drop pending task handles, stop the helper runtime, then close the roots.
    store
        .get_session_mut(&root_d)
        .unwrap()
        .transfer_tasks
        .clear();
    store
        .get_session_mut(&root_c)
        .unwrap()
        .transfer_tasks
        .clear();
    transfer_runtime.shutdown_background();
    for id in [&root_a, &root_b, &root_d] {
        if let Some(identity) = store.runtime_identity(id) {
            if store
                .get_session(id)
                .is_some_and(|handle| handle.state != SessionState::Disconnected)
            {
                let _ = store
                    .close_if_current(&identity)
                    .map(|cleanup| cleanup.join_resources());
            }
        }
    }
    store.sessions.clear();
}

#[test]
fn shutdown_all_sessions_closes_connected_roots_children_and_preserves_library_assets() {
    let temp = tempfile::tempdir().unwrap();
    let library = open_guard_test_library(temp.path());
    let asset_id = uuid::Uuid::new_v4().to_string();
    seed_guard_test_asset(&library, &asset_id);

    let mut store = SessionStore::new();
    let root_a = uuid::Uuid::new_v4().to_string();
    let root_b = uuid::Uuid::new_v4().to_string();
    let root_closed = uuid::Uuid::new_v4().to_string();

    store
        .prepare_instance_source(
            &root_a,
            InstanceSource {
                saved_session_id: Some(asset_id.clone()),
                definition: serde_json::json!({ "workspace": { "safe": 1 } }),
                definition_revision: 4,
            },
        )
        .unwrap();
    let a = create_test_container(&mut store, &root_a);
    let b = create_test_container(&mut store, &root_b);
    let closed = create_test_container(&mut store, &root_closed);

    let child_identity = a.for_session("shutdown-child-a".into());
    let (child, _child_input, _child_delivery) = test_child(&child_identity);
    store.add_sub_connection(&root_a, child).unwrap();
    let cancel_flag = store
        .reserve_inline_transfer(&root_a, "shutdown-transfer-a")
        .unwrap();

    // A root that was already disconnected before exit shutdown stays untouched.
    store.close_if_current(&closed).unwrap().join_resources();
    assert_eq!(
        store.session_state(&root_closed),
        Some(SessionState::Disconnected)
    );

    let outcome = store.shutdown_all_sessions();
    assert_eq!(outcome.closed_roots, 2);
    assert!(outcome.failed.is_empty());
    assert_eq!(outcome.cleanups.len(), 2);
    let cleanup_ids: Vec<String> = outcome
        .cleanups
        .iter()
        .map(|cleanup| cleanup.identity().session_id.clone())
        .collect();
    assert_eq!(cleanup_ids, vec![root_a.clone(), root_b.clone()]);
    assert!(
        cancel_flag.load(Ordering::SeqCst),
        "pending transfer is cancelled"
    );

    // Under the lock only: handles are closed/detached, resources are owned by cleanups.
    assert!(store.tab_ids().is_empty());
    assert_eq!(store.active_id(), None);
    assert_eq!(
        store.session_state(&root_a),
        Some(SessionState::Disconnected)
    );
    assert_eq!(
        store.session_state(&root_b),
        Some(SessionState::Disconnected)
    );
    assert_eq!(
        store.session_state(&root_closed),
        Some(SessionState::Disconnected)
    );
    assert!(store
        .get_session(&root_a)
        .unwrap()
        .sub_connections
        .is_empty());
    // Closing runtime instances never clears the saved-asset link or modifies the library.
    assert_eq!(
        store.instance_saved_session_id(&root_a).as_deref(),
        Some(asset_id.as_str())
    );
    let asset = library
        .get_session(&asset_id)
        .expect("asset survives shutdown");
    assert_eq!(asset.summary.name, "Saved guard asset");
    assert_eq!(library.snapshot().unwrap().sessions.len(), 1);

    // Teardown runs outside the store lock (the lock is not held by the test at this point).
    for cleanup in outcome.cleanups {
        cleanup.join_resources();
    }

    // Idempotent: a repeated shutdown closes nothing and reports no failures.
    let again = store.shutdown_all_sessions();
    assert_eq!(again.closed_roots, 0);
    assert!(again.cleanups.is_empty());
    assert!(again.failed.is_empty());
    assert_eq!(library.snapshot().unwrap().sessions.len(), 1);
    assert_eq!(b.runtime_id, store.get_session(&root_b).unwrap().runtime_id);
    store.sessions.clear();
}

#[test]
fn registered_activity_leases_join_the_guard_and_draining_rejects_new_work() {
    let mut store = SessionStore::new();
    let id = "11111111-1111-4111-8111-111111111111";
    let identity = create_test_container(&mut store, id);
    let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let done_probe = Arc::clone(&done);
    let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancel_flag = Arc::clone(&cancelled);
    let lease = store
        .begin_activity(
            id,
            "modbus_watch",
            Some("Holdings".into()),
            Some(Arc::new(move || {
                cancel_flag.store(true, Ordering::Release);
                done_probe.store(true, Ordering::Release);
            })),
            Some(Arc::new(move || {
                // The external flag is shared with the cancellation closure above through
                // `cancelled`; a done probe only completes once the task has stopped.
                cancelled.load(Ordering::Acquire)
            })),
        )
        .unwrap();
    let summary = store.runtime_guard_summary();
    assert_eq!(summary.active_task_count, 1);
    let root = &summary.roots[0];
    assert_eq!(root.pending_transfer_count, 0);
    assert_eq!(root.activities.len(), 1);
    assert_eq!(root.activities[0].kind, "modbus_watch");
    assert_eq!(root.activities[0].label.as_deref(), Some("Holdings"));
    assert!(!root.draining);

    let callbacks = store.mark_draining(&identity).unwrap();
    assert_eq!(callbacks.len(), 1);
    // Callbacks execute outside the store lock in production; here the store is not locked.
    callbacks[0]();
    assert_eq!(store.active_work_count(&identity).unwrap(), 0);
    assert!(store.draining_root_for(id).is_some());
    assert!(store
        .begin_activity(id, "journald", None, None, None)
        .is_err());
    assert!(store.reserve_inline_transfer(id, "after-drain").is_err());
    assert!(store.draining_root_for(id).is_some());
    let summary = store.runtime_guard_summary();
    assert!(summary.roots[0].draining);
    assert_eq!(summary.active_task_count, 0);

    store.end_activity(lease);
    drop(store.close_session(id).unwrap());
    assert!(store.draining_root_for(id).is_none());
}

#[test]
fn guard_revision_tracks_work_and_children_and_closed_roots_reject_new_work() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let identity = create_test_container(&mut store, &id);
    let r0 = store.guard_revision();

    let (child, _input, _delivery) = test_child(&identity.for_session("child-rev".into()));
    store.add_sub_connection(&id, child).unwrap();
    let r1 = store.guard_revision();
    assert!(r1 > r0, "a new child channel/user bumps the guard revision");
    assert_eq!(store.live_child_count(&identity).unwrap(), 1);

    let child_cleanup = store.close_sub_connection(&id, "child-rev").unwrap().1;
    let r2 = store.guard_revision();
    assert!(r2 > r1, "closing a child channel bumps the guard revision");
    assert_eq!(store.live_child_count(&identity).unwrap(), 0);
    child_cleanup.join();

    let lease = store
        .begin_activity(&id, "journald", Some("stream".into()), None, None)
        .unwrap();
    let r3 = store.guard_revision();
    assert!(r3 > r2, "registering work bumps the guard revision");
    assert_eq!(store.runtime_guard_summary().guard_revision, r3);

    store.end_activity(lease);
    let r4 = store.guard_revision();
    assert!(r4 > r3, "releasing work bumps the guard revision");

    let cleanup = store.close_if_current(&identity).unwrap();
    let r5 = store.guard_revision();
    assert!(r5 > r4, "closing a root bumps the guard revision");
    assert_eq!(store.runtime_guard_summary().guard_revision, r5);
    assert_eq!(store.live_root_identities().len(), 0);

    // A closed handle keeps its identity for D23 retry, but it must not accept new work that
    // could be silently stopped or orphaned after the close decision was made.
    assert!(store.reserve_inline_transfer(&id, "late-transfer").is_err());
    assert!(store
        .begin_activity(&id, "journald", None, None, None)
        .is_err());
    assert_eq!(
        store.guard_revision(),
        r5,
        "rejected work does not bump the revision"
    );
    cleanup.join_resources();
}

#[test]
fn last_terminal_close_is_blocked_by_active_work_or_another_live_child() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let identity = create_test_container(&mut store, &id);
    assert_eq!(
        store.last_terminal_close_blockers(&identity).unwrap(),
        None,
        "a root with no live child and no active work may close normally"
    );

    // Another live child channel is a real user: the last-terminal path must keep the root.
    let (child, _input, _delivery) = test_child(&identity.for_session("last-child".into()));
    store.add_sub_connection(&id, child).unwrap();
    assert_eq!(
        store.last_terminal_close_blockers(&identity).unwrap(),
        Some((0, 1, 0)),
        "a live child channel blocks the root close"
    );
    let child_cleanup = store.close_sub_connection(&id, "last-child").unwrap().1;
    child_cleanup.join();
    assert_eq!(
        store.last_terminal_close_blockers(&identity).unwrap(),
        None,
        "the last child gone with no work means normal close"
    );

    // Active work (transfers, scripts, registered plugin activity) is also a real user (D22).
    let lease = store
        .begin_activity(&id, "modbus_watch", Some("Holdings".into()), None, None)
        .unwrap();
    assert_eq!(
        store.last_terminal_close_blockers(&identity).unwrap(),
        Some((1, 0, 0)),
        "active work blocks the root close"
    );
    let transfer_cleanup = {
        store
            .reserve_inline_transfer(&id, "last-terminal-transfer")
            .unwrap();
        assert_eq!(
            store.last_terminal_close_blockers(&identity).unwrap(),
            Some((2, 0, 0))
        );
        store.transfer_done(&identity, Some("last-terminal-transfer"));
        store.end_activity(lease);
        store.last_terminal_close_blockers(&identity).unwrap()
    };
    assert_eq!(
        transfer_cleanup, None,
        "once work stops the root becomes closable again"
    );
    // The root stayed connected throughout the blocked checks; only the caller's explicit
    // close commits it.
    assert_eq!(store.session_state(&id), Some(SessionState::Connected));
    drop(store.close_if_current(&identity).unwrap());
}

#[test]
fn usage_holders_keep_the_root_alive_without_counting_as_lossy_work() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let identity = create_test_container(&mut store, &id);
    let before = store.guard_revision();
    let holder = store
        .acquire_usage_holder(&identity, "sftp_browser", Some("SFTP".into()))
        .unwrap();
    assert_eq!(
            store.guard_revision(),
            before,
            "non-terminal holders are not in the guard summary and must not invalidate a work confirmation"
        );
    assert_eq!(
        store.last_terminal_close_blockers(&identity).unwrap(),
        Some((0, 0, 1)),
        "a usage holder keeps the root alive after the last terminal closes"
    );
    assert_eq!(store.active_work_count(&identity).unwrap(), 0);
    assert_eq!(
        store.runtime_guard_summary().active_task_count,
        0,
        "holders must not be presented as lossy work requiring confirmation"
    );

    assert!(store.release_usage_holder(holder));
    assert!(!store.release_usage_holder(holder));
    assert_eq!(store.guard_revision(), before);
    assert_eq!(store.last_terminal_close_blockers(&identity).unwrap(), None);

    let log = store
        .acquire_usage_holder(&identity, "session_log", None)
        .unwrap();
    assert_eq!(store.release_usage_holders_of_kind(&id, "session_log"), 1);
    assert!(!store.release_usage_holder(log));
    assert_eq!(store.usage_holder_count(&identity).unwrap(), 0);

    // Closing a logged child removes its id before the log stop command can resolve the root.
    // A labelled release must still find and drop that holder.
    let removed_child_log = store
        .acquire_usage_holder(&identity, "session_log", Some("removed-child".into()))
        .unwrap();
    assert_eq!(
        store.release_usage_holders_of_kind_label(
            "removed-child",
            "session_log",
            Some("removed-child"),
        ),
        1
    );
    assert!(!store.release_usage_holder(removed_child_log));
    assert_eq!(store.usage_holder_count(&identity).unwrap(), 0);

    // A container reconnect replaces the old generation without going through close_session.
    // Old holders are dropped with that generation; a stale release is a true no-op.
    let stale = store
        .acquire_usage_holder(&identity, "sftp_browser", None)
        .unwrap();
    store.sessions.get_mut(&id).unwrap().state = SessionState::Disconnected;
    let reconnected = create_test_container(&mut store, &id);
    assert_ne!(reconnected.runtime_id, identity.runtime_id);
    assert_eq!(store.usage_holder_count(&reconnected).unwrap(), 0);
    let after_reconnect = store.guard_revision();
    assert!(!store.release_usage_holder(stale));
    assert_eq!(store.guard_revision(), after_reconnect);

    // Explicit close drops holders with the root generation.
    let _held = store
        .acquire_usage_holder(&reconnected, "session_log", None)
        .unwrap();
    let cleanup = store.close_if_current(&reconnected).unwrap();
    cleanup.join_resources();
    assert_eq!(store.usage_holder_count(&reconnected).unwrap(), 0);
    assert_eq!(
        store.last_terminal_close_blockers(&reconnected).unwrap(),
        None
    );
}

#[test]
fn terminal_admission_is_atomic_and_draining_rejects_late_channels() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let identity = create_test_container(&mut store, &id);
    let before = store.guard_revision();
    let (child, _input, _delivery) = test_child(&identity.for_session("channel-a".into()));
    let admission = store
        .admit_terminal_sub_connection(&identity, child, None)
        .unwrap();
    assert_eq!(admission.channel_index, 0);
    assert_eq!(admission.name, "Channel 1");
    assert!(store.guard_revision() > before);
    assert_eq!(store.live_child_count(&identity).unwrap(), 1);

    let (duplicate, _input, _delivery) = test_child(&identity.for_session("channel-b".into()));
    let rejected = store
        .admit_terminal_sub_connection(&identity, duplicate, Some(0))
        .unwrap_err();
    assert_eq!(rejected.code, "session_channel_open_failed");
    assert!(rejected.message.contains("already in use"));
    assert_eq!(
        rejected.param,
        Some(("channel_index", "0".to_string())),
        "the final admission keeps the localized error parameters"
    );
    drop(rejected.sub);

    // A confirmed drain rejects the final commit even when the caller passed the earlier
    // preflight. This is the production race the atomic admission exists to close.
    let work = store
        .begin_activity(&id, "iperf_client", None, None, None)
        .unwrap();
    store.mark_draining(&identity).unwrap();
    let (late, _input, _delivery) = test_child(&identity.for_session("late".into()));
    let rejected = store
        .admit_terminal_sub_connection(&identity, late, None)
        .unwrap_err();
    assert_eq!(rejected.code, "session_busy");
    drop(rejected.sub);
    assert!(store
        .acquire_usage_holder(&identity, "session_log", None)
        .is_err());
    assert_eq!(store.live_child_count(&identity).unwrap(), 1);
    store.end_activity(work);
    drop(store.close_if_current(&identity).unwrap());
}

#[test]
fn generation_fenced_activity_admission_rejects_stale_runtime() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let identity = create_test_container(&mut store, &id);
    let stale = crate::session::RuntimeIdentity {
        session_id: id.clone(),
        runtime_id: RuntimeId(identity.runtime_id.0 + 100),
    };
    assert!(store
        .begin_activity_for(&stale, "iperf_client", None, None, None)
        .is_err());
    assert!(store
        .acquire_usage_holder(&stale, "sftp_browser", None)
        .is_err());
    assert!(store
        .begin_activity_for(&identity, "iperf_client", None, None, None)
        .is_ok());
}

#[test]
fn panicking_service_shutdown_is_retryable_not_reported_successful() {
    struct FlakyService {
        calls: Arc<std::sync::atomic::AtomicUsize>,
    }
    impl SessionService for FlakyService {
        fn shutdown(&self) {
            let call = self.calls.fetch_add(1, Ordering::SeqCst);
            if call == 0 {
                panic!("intentional first service shutdown panic");
            }
        }
    }

    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let (_input, rx) = std::sync::mpsc::channel();
    let runtime = crate::transport::DataPlaneRuntime::spawn(Box::new(TestStream(rx)));
    let conn = ProtocolConnection {
        data_plane: Some(runtime),
        service: Some(Arc::new(FlakyService {
            calls: calls.clone(),
        })),
        file_transfer: None,
        channel_factory: None,
        on_attached: None,
        teardown_delay: Duration::ZERO,
    };
    let identity =
        try_create_test_stream_with_connection(&mut store, &id, serde_json::json!({}), conn)
            .unwrap();
    let mut cleanup = store.close_if_current(&identity).unwrap();
    cleanup.set_transfer_join_timeout(Duration::from_millis(10));

    let first = tauri::async_runtime::block_on(cleanup.finish_retryable());
    let error = first.expect_err("a panicking service shutdown is a cleanup failure, not Ok");
    assert!(error.contains("服务关闭 panic"), "{error}");
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    let second = tauri::async_runtime::block_on(cleanup.finish_retryable());
    assert!(
        second.is_ok(),
        "retry completes the pending cleanup: {second:?}"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 2, "the service was retried");

    let third = tauri::async_runtime::block_on(cleanup.finish_retryable());
    assert!(third.is_ok(), "a completed cleanup is idempotent");
    assert_eq!(
        calls.load(Ordering::SeqCst),
        2,
        "no extra shutdown after completion"
    );
}

#[test]
fn remove_disconnected_session_reclaims_closed_handle_and_rejects_live_session() {
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let identity =
        try_create_test_container(&mut store, &id, "test", serde_json::json!({})).unwrap();

    assert!(
        !store.remove_disconnected_session(&id),
        "live connected session must not be removed by disconnected cleanup"
    );
    assert!(store.get_session(&id).is_some());

    store.transfer_start(&id, "transfer-1").unwrap();
    let cleanup = store.close_if_current(&identity).unwrap();
    tauri::async_runtime::block_on(cleanup.finish()).unwrap();

    assert!(store.get_session(&id).is_some());
    let guard_revision = store.guard_revision();
    let summary = store.runtime_guard_summary();
    assert_eq!(summary.active_task_count, 1);
    assert!(
        !store.remove_disconnected_session(&id),
        "a closed handle with unfinished registered work must stay guard-visible"
    );
    assert_eq!(store.guard_revision(), guard_revision);
    assert!(store.get_session(&id).is_some());
    assert_eq!(
        store.runtime_guard_summary().roots.len(),
        1,
        "refused reclamation must not make the guard root disappear"
    );

    store.transfer_done(&identity, Some("transfer-1"));
    assert!(store.remove_disconnected_session(&id));
    assert!(store.get_session(&id).is_none());
    assert!(!store.remove_disconnected_session(&id));
}

#[test]
fn background_failures_are_parked_and_retried_at_shutdown() {
    struct BusyService(std::sync::atomic::AtomicUsize);
    impl SessionService for BusyService {
        fn try_shutdown(&self) -> Result<(), String> {
            if self.0.fetch_add(1, Ordering::SeqCst) < 3 {
                Err("busy".into())
            } else {
                Ok(())
            }
        }
    }
    let mut store = SessionStore::new();
    let id = uuid::Uuid::new_v4().to_string();
    let identity =
        try_create_test_container(&mut store, &id, "test", serde_json::json!({})).unwrap();
    let cleanup = store.close_if_current(&identity).unwrap();
    cleanup.blocking.as_ref().unwrap().lock().unwrap().service =
        Some(Arc::new(BusyService(0.into())));
    cleanup.schedule();
    assert_eq!(store.background_cleanup_failures().len(), 1);
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    while store.pending_exit_cleanup_count() == 0 {
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(20));
    }
    let mut pending = store.take_pending_exit_cleanups();
    assert_eq!(pending[0].attempts(), 3);
    tauri::async_runtime::block_on(pending[0].attempt()).unwrap();
    assert!(store.background_cleanup_failures().is_empty());
}
