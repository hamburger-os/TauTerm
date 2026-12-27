// Self-tests for the Tauri blocking-command contract. Guards the regression where merely containing
// a blocking wrapper anywhere in an async command exempted unrelated blocking operations.
import assert from "node:assert/strict";
import { validateSource } from "./check-tauri-blocking-contract.mjs";

const cases = [
  {
    name: "blocking work inside spawn_blocking is allowed",
    source: `#[tauri::command]
pub async fn good(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _ = std::fs::read("settings.json");
        app.state::<AppState>().config_store.set("x.y", &1);
    }).await.map_err(|error| error.to_string())?;
    Ok(())
}`,
    violations: 0,
  },
  {
    name: "expression closure inside spawn_blocking is covered",
    source: `#[tauri::command]
pub async fn good_expression() -> Result<(), String> {
    let _ = tauri::async_runtime::spawn_blocking(move || std::fs::metadata("x")).await;
    Ok(())
}`,
    violations: 0,
  },
  {
    name: "blocking work before spawn_blocking is rejected",
    source: `#[tauri::command]
pub async fn bad_before() -> Result<(), String> {
    let _ = std::fs::read("settings.json");
    let _ = tauri::async_runtime::spawn_blocking(move || {}).await;
    Ok(())
}`,
    violations: 1,
  },
  {
    name: "blocking work after spawn_blocking is rejected",
    source: `#[tauri::command]
pub async fn bad_after() -> Result<(), String> {
    let _ = tauri::async_runtime::spawn_blocking(move || {}).await;
    let _ = std::fs::read("settings.json");
    Ok(())
}`,
    violations: 1,
  },
  {
    name: "synchronous commands never get the wrapper exemption",
    source: `#[tauri::command]
pub fn sync_command() -> Result<(), String> {
    let _ = std::fs::read("settings.json");
    let _ = tauri::async_runtime::spawn_blocking(move || {});
    Ok(())
}`,
    violations: 1,
  },
  {
    name: "run_library_blocking closure is covered",
    source: `#[tauri::command]
pub async fn library(app: AppHandle) -> Result<(), AppError> {
    run_library_blocking(app, move |_app, state| {
        state.session_library.snapshot().map_err(library_error)?;
        let _ = std::fs::read("x");
        Ok(())
    }).await
}`,
    violations: 0,
  },
  {
    name: "with_virtual_port_backend closure is covered",
    source: `#[tauri::command]
pub async fn probe(app: AppHandle) -> Result<(), AppError> {
    with_virtual_port_backend(app, |backend| {
        let _ = backend.detect_driver();
        Ok(())
    }).await
}`,
    violations: 0,
  },
  {
    name: "strings and comments do not look like blocking calls",
    source: `#[tauri::command]
pub async fn harmless() -> Result<(), String> {
    // std::fs::read("ignored");
    let _message = "std::fs::read and .credential_store are data";
    let _raw = r#"std::fs::metadata("still data")"#;
    Ok(())
}`,
    violations: 0,
  },
  {
    name: "blocking credential access outside the wrapper is rejected",
    source: `#[tauri::command]
pub async fn bad_credentials(state: State<'_, AppState>) -> Result<(), String> {
    let _ = state.credential_store.status();
    let _ = tauri::async_runtime::spawn_blocking(move || {}).await;
    Ok(())
}`,
    violations: 1,
  },
];

for (const testCase of cases) {
  const violations = validateSource("synthetic.rs", testCase.source);
  assert.equal(
    violations.length,
    testCase.violations,
    `${testCase.name}: ${violations.join(" | ")}`,
  );
}

console.log(`tauri blocking contract self-test: ${cases.length} cases passed.`);
