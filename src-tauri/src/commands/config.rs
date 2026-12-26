//! Configuration and theme Tauri commands.

use crate::app_error::AppError;
use crate::kernel::config_store::ConfigStoreError;
use crate::kernel::theme_engine::ThemeError;
use crate::AppState;
use serde_json::Value;
use tauri::State;

/// Map a [`ConfigStoreError`] at a command boundary. `fallback_code` names the write operation
/// that failed; invalid keys and an uninitialized store have their own stable codes.
pub(crate) fn config_store_error(error: ConfigStoreError, fallback_code: &'static str) -> AppError {
    match error {
        ConfigStoreError::InvalidKey(_) => AppError::new("config_invalid_key", error.to_string()),
        ConfigStoreError::NotConfigured => {
            AppError::new("config_store_unavailable", error.to_string())
        }
        ConfigStoreError::LockError => {
            AppError::internal(format!("config store lock poisoned: {error}"))
        }
        ConfigStoreError::Serialization(_) | ConfigStoreError::Io(_) => {
            AppError::new(fallback_code, error.to_string())
        }
    }
}

fn theme_error(error: ThemeError, requested: &str) -> AppError {
    match error {
        ThemeError::ThemeNotFound(name) => {
            AppError::new("theme_not_found", format!("theme '{name}' does not exist"))
                .param("theme", requested.to_string())
        }
        ThemeError::LockError => AppError::internal("theme engine lock poisoned"),
    }
}

// ── ConfigStore 命令 ────────────────────────────────

#[tauri::command]
pub fn get_config(state: State<'_, AppState>, key: String) -> Result<Option<Value>, AppError> {
    if !state.config_store.persistence_ready() {
        return Err(AppError::new(
            "config_store_unavailable",
            "ConfigStore persistence is unavailable",
        ));
    }
    Ok(state.config_store.get::<Value>(&key))
}

#[tauri::command]
pub async fn set_config(app: tauri::AppHandle, key: String, value: Value) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager as _;
        let state = app.state::<AppState>();
        state
            .config_store
            .set(&key, &value)
            .map_err(|error| config_store_error(error, "config_write_failed"))
    })
    .await
    .map_err(|error| AppError::internal(format!("config write worker panicked: {error}")))?
}

#[tauri::command]
pub async fn delete_config(app: tauri::AppHandle, key: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager as _;
        let state = app.state::<AppState>();
        state
            .config_store
            .delete(&key)
            .map_err(|error| config_store_error(error, "config_write_failed"))
    })
    .await
    .map_err(|error| AppError::internal(format!("config delete worker panicked: {error}")))?
}

// ── ThemeEngine 命令 ────────────────────────────────

#[tauri::command]
pub fn get_theme_list(state: State<'_, AppState>) -> Vec<String> {
    state.theme_engine.theme_names()
}

#[tauri::command]
pub fn get_active_theme(state: State<'_, AppState>) -> String {
    state.theme_engine.active_name()
}

#[tauri::command]
pub fn set_theme(state: State<'_, AppState>, name: String) -> Result<(), AppError> {
    state
        .theme_engine
        .apply_theme(&name)
        .map_err(|error| theme_error(error, &name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_store_failures_map_to_stable_codes() {
        let unavailable =
            config_store_error(ConfigStoreError::NotConfigured, "config_write_failed");
        assert_eq!(unavailable.code, "config_store_unavailable");

        let invalid_key = config_store_error(
            ConfigStoreError::InvalidKey("bad".into()),
            "config_write_failed",
        );
        assert_eq!(invalid_key.code, "config_invalid_key");
        assert!(invalid_key.detail.contains("bad"));

        let io = config_store_error(
            ConfigStoreError::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "denied",
            )),
            "config_write_failed",
        );
        assert_eq!(io.code, "config_write_failed");
        assert!(io.detail.contains("denied"));
    }

    #[test]
    fn theme_failures_map_to_stable_codes_and_keep_the_requested_name() {
        let missing = theme_error(ThemeError::ThemeNotFound("ghost".into()), "ghost");
        assert_eq!(missing.code, "theme_not_found");
        assert_eq!(
            missing.params.get("theme").map(String::as_str),
            Some("ghost")
        );
        assert!(missing.detail.contains("ghost"));

        let poisoned = theme_error(ThemeError::LockError, "ocean");
        assert_eq!(poisoned.code, "internal");
        assert!(poisoned.params.is_empty());
    }
}
