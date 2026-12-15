//! Narrow user-mediated file commands.
//!
//! The WebView never receives a generic filesystem capability or an arbitrary selected path.
//! Rust opens the native picker itself and only reads/writes the specific Command Set payload.

use crate::app_error::AppError;
use crate::kernel::persistence::atomic_write;
use serde_json::Value;
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

const MAX_COMMAND_SET_BYTES: usize = 4 * 1024 * 1024;
const MAX_COMMAND_SET_MB: &str = "4";

fn command_set_too_large(actual_bytes: usize) -> AppError {
    AppError::new(
        "files_too_large",
        format!(
            "Command Set file is {actual_bytes} bytes and exceeds the {MAX_COMMAND_SET_BYTES}-byte limit"
        ),
    )
    .with_params([("max_mb", MAX_COMMAND_SET_MB.to_string())])
}

fn validate_command_set_json(content: &str) -> Result<(), AppError> {
    if content.len() > MAX_COMMAND_SET_BYTES {
        return Err(command_set_too_large(content.len()));
    }

    let value: Value = serde_json::from_str(content).map_err(|error| {
        AppError::new(
            "files_invalid_command_set",
            format!("invalid Command Set JSON: {error}"),
        )
    })?;
    let object = value.as_object().ok_or_else(|| {
        AppError::new(
            "files_invalid_command_set",
            "Command Set root must be a JSON object",
        )
    })?;

    if object.get("version").and_then(Value::as_u64).is_none() {
        return Err(AppError::new(
            "files_invalid_command_set",
            "Command Set version is missing or invalid",
        ));
    }
    if object.get("name").and_then(Value::as_str).is_none() {
        return Err(AppError::new(
            "files_invalid_command_set",
            "Command Set name is missing or invalid",
        ));
    }
    if object.get("commands").and_then(Value::as_array).is_none() {
        return Err(AppError::new(
            "files_invalid_command_set",
            "Command Set commands must be an array",
        ));
    }

    Ok(())
}

fn safe_json_file_name(suggested_name: &str) -> String {
    let mut sanitized = suggested_name
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            {
                '_'
            } else {
                ch
            }
        })
        .collect::<String>();

    sanitized = sanitized
        .trim()
        .trim_matches('.')
        .trim_end_matches(' ')
        .chars()
        .take(120)
        .collect();

    if sanitized.is_empty() {
        sanitized = "commands.json".to_string();
    } else if !sanitized.to_ascii_lowercase().ends_with(".json") {
        sanitized.push_str(".json");
    }

    sanitized
}

#[tauri::command]
pub async fn import_command_set_file(app: AppHandle) -> Result<Option<String>, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(selected) = app
            .dialog()
            .file()
            .add_filter("JSON", &["json"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };

        let path = selected.into_path().map_err(|error| {
            AppError::new(
                "files_invalid_path",
                format!("selected file is not a local path: {error}"),
            )
        })?;
        let metadata = std::fs::metadata(&path).map_err(|error| {
            AppError::new(
                "files_read_failed",
                format!(
                    "read Command Set metadata for {} failed: {error}",
                    path.display()
                ),
            )
            .param("path", path.display().to_string())
        })?;
        if metadata.len() > MAX_COMMAND_SET_BYTES as u64 {
            return Err(command_set_too_large(metadata.len() as usize));
        }

        let content = std::fs::read_to_string(&path).map_err(|error| {
            AppError::new(
                "files_read_failed",
                format!("read Command Set {} failed: {error}", path.display()),
            )
            .param("path", path.display().to_string())
        })?;
        validate_command_set_json(&content)?;
        Ok(Some(content))
    })
    .await
    .map_err(|error| {
        AppError::internal(format!("Command Set import worker task failed: {error}"))
    })?
}

#[tauri::command]
pub async fn export_command_set_file(
    app: AppHandle,
    suggested_name: String,
    content: String,
) -> Result<bool, AppError> {
    validate_command_set_json(&content)?;
    let file_name = safe_json_file_name(&suggested_name);

    tauri::async_runtime::spawn_blocking(move || {
        let Some(selected) = app
            .dialog()
            .file()
            .add_filter("JSON", &["json"])
            .set_file_name(file_name)
            .blocking_save_file()
        else {
            return Ok(false);
        };

        let path = selected.into_path().map_err(|error| {
            AppError::new(
                "files_invalid_path",
                format!("selected file is not a local path: {error}"),
            )
        })?;
        atomic_write(&path, content.as_bytes()).map_err(|error| {
            AppError::new(
                "files_write_failed",
                format!("write Command Set {} failed: {error}", path.display()),
            )
            .param("path", path.display().to_string())
        })?;
        Ok(true)
    })
    .await
    .map_err(|error| {
        AppError::internal(format!("Command Set export worker task failed: {error}"))
    })?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_set_validation_rejects_non_command_json() {
        assert!(validate_command_set_json(r#"{"version":1,"name":"demo","commands":[]}"#).is_ok());
        let missing_commands = validate_command_set_json(r#"{"version":1,"name":"demo"}"#)
            .expect_err("missing commands must be rejected");
        assert_eq!(missing_commands.code, "files_invalid_command_set");
        assert!(
            missing_commands
                .detail
                .contains("commands must be an array"),
            "detail was: {}",
            missing_commands.detail
        );

        let wrong_shape = validate_command_set_json(r#"["not","a","command","set"]"#)
            .expect_err("non-object root must be rejected");
        assert_eq!(wrong_shape.code, "files_invalid_command_set");
        assert!(wrong_shape.detail.contains("root must be a JSON object"));

        let malformed =
            validate_command_set_json("{not json").expect_err("malformed JSON must be rejected");
        assert_eq!(malformed.code, "files_invalid_command_set");
        assert!(malformed.params.is_empty());
    }

    #[test]
    fn command_set_size_failures_carry_the_megabyte_limit() {
        let oversized = "x".repeat(MAX_COMMAND_SET_BYTES + 1);
        let error =
            validate_command_set_json(&oversized).expect_err("oversized content must be rejected");
        assert_eq!(error.code, "files_too_large");
        assert_eq!(error.params.get("max_mb").map(String::as_str), Some("4"));
        assert!(error.detail.contains("4194305"));
    }

    #[test]
    fn suggested_file_name_is_sanitized_and_json_suffixed() {
        assert_eq!(safe_json_file_name("demo"), "demo.json");
        assert_eq!(safe_json_file_name("../bad:name.json"), "_bad_name.json");
        assert_eq!(safe_json_file_name("   "), "commands.json");
    }
}
