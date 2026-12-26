use super::*;

// ── 脚本引擎命令 ────────────────────────────────────

/// 启动会话脚本。Lua 加载结果和终态由 script-run-state 发出。
#[tauri::command]
pub fn start_script_engine(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    runtime_id: crate::session::RuntimeId,
    run_id: String,
    code: String,
) -> Result<(), AppError> {
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    let identity = crate::session::RuntimeIdentity {
        session_id,
        runtime_id,
    };
    if !store.runtime_is_connected(&identity) {
        return Err(AppError::new(
            "session_not_connected",
            "session runtime has changed or disconnected",
        ));
    }
    store
        .start_script(&identity.session_id, run_id, code, app)
        .map_err(|error| AppError::new("script_start_failed", error))
}

#[tauri::command]
pub fn stop_script_engine(
    state: State<'_, AppState>,
    session_id: String,
    run_id: String,
) -> Result<(), AppError> {
    let mut store = state
        .session_store
        .lock()
        .map_err(|error| AppError::internal(format!("session store lock poisoned: {error}")))?;
    store
        .cancel_script(&session_id, &run_id)
        .map_err(|error| AppError::new("session_not_found", error))
}

/// 将自动应答规则列表编译为 Lua 脚本代码。
#[tauri::command]
pub async fn rules_to_script(
    rules: Vec<crate::kernel::script_engine::codegen::AutoReplyRule>,
    name: String,
    match_strategy: String,
    framing: String,
) -> Result<String, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::kernel::script_engine::codegen::compile_rules(
            &rules,
            &name,
            &match_strategy,
            &framing,
        )
    })
    .await
    .map_err(|error| AppError::internal(format!("rule compilation worker task failed: {error}")))?
    .map_err(|error| AppError::new("script_invalid_rules", error))
}

#[tauri::command]
pub async fn preview_auto_reply(
    rules: Vec<crate::kernel::script_engine::codegen::AutoReplyRule>,
    match_strategy: String,
    framing: String,
    input: String,
    hex: bool,
) -> Result<crate::kernel::script_engine::preview::ReplyPreview, AppError> {
    if input.len() > 65536 {
        return Err(AppError::new(
            "script_preview_too_large",
            format!(
                "auto-reply preview input is {} bytes; the limit is 65536",
                input.len()
            ),
        )
        .param("max_bytes", "65536"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = if hex {
            hex_to_bytes(&input).map_err(|error| AppError::new("script_invalid_input", error))?
        } else {
            interpret_escape_sequences(&input).into_bytes()
        };
        let code = crate::kernel::script_engine::codegen::compile_rules(
            &rules,
            "Preview",
            &match_strategy,
            &framing,
        )
        .map_err(|error| AppError::new("script_invalid_rules", error))?;
        crate::kernel::script_engine::preview::preview(&code, &[bytes])
            .map_err(|error| AppError::new("script_preview_failed", error.to_string()))
    })
    .await
    .map_err(|error| {
        AppError::internal(format!("auto-reply preview worker task failed: {error}"))
    })?
}

#[tauri::command]
pub async fn check_lua_syntax(code: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let lua = create_sandboxed_lua()
            .map_err(|error| AppError::new("script_engine_unavailable", error.to_string()))?;
        lua.load(&code)
            .set_name("script")
            .into_function()
            .map(|_| ())
            .map_err(|error| AppError::new("script_syntax_error", error.to_string()))
    })
    .await
    .map_err(|error| AppError::internal(format!("Lua syntax check worker task failed: {error}")))?
}
