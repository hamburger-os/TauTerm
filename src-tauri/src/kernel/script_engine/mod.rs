//! 脚本引擎模块
//!
//! 基于 mlua (Lua 5.4) 的嵌入式脚本运行时，每个会话独立的 Lua VM。
//! 发送与接收只依赖协议无关的 AutomationIo/AutomationRx 能力；普通流式 Session 由
//! SessionIo/DataPlane 适配，RTT 等多流容器可提供自己的有界自动化流而无需伪造主 DataPlane。

pub mod codegen;
mod execution;
mod input;
pub mod lua_api;
pub mod preview;
mod runtime;
pub mod sandbox;

pub use runtime::{ScriptCleanup, ScriptRuntime};

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use tauri::Emitter;

use crate::app_error::AppError;
use crate::session::{AutomationIo, AutomationRx, AutomationRxEvent, SubscriptionBarrier};

use self::execution::ScriptExecution;
use self::input::ScriptInput;
use self::lua_api::inject_lua_api;
use self::sandbox::create_sandboxed_lua;

struct ScriptRun {
    session_id: String,
    id: String,
    code: String,
    shutdown: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
}

struct ScriptEngine {
    lua: mlua::Lua,
    app_handle: tauri::AppHandle,
    session_id: String,
    execution: ScriptExecution,
    input: ScriptInput,
    clock: Instant,
}

impl ScriptEngine {
    fn new(
        io: Arc<dyn AutomationIo>,
        app_handle: tauri::AppHandle,
        session_id: &str,
        shutdown: Arc<AtomicBool>,
    ) -> Result<Self, ScriptEngineError> {
        let lua = create_sandboxed_lua()?;
        let execution = ScriptExecution::new(&lua, shutdown.clone())?;
        let clock = Instant::now();
        inject_lua_api(&lua, io, app_handle.clone(), session_id, shutdown, clock)?;
        let input = ScriptInput::new(&lua)?;
        Ok(Self {
            lua,
            app_handle,
            session_id: session_id.to_string(),
            execution,
            input,
            clock,
        })
    }

    fn load_script(&self, code: &str) -> Result<(), ScriptEngineError> {
        let result = self
            .execution
            .call(&self.lua, self.lua.load(code).into_function()?, ());
        if let Err(error) = result {
            return Err(error.into());
        }
        let count = self.input.handler_count();
        log::info!("脚本已加载，注册了 {} 个数据处理器", count);
        self.emit_log(&format!("脚本已加载（{} 个处理器）", count));
        Ok(())
    }

    fn feed_data(&self, bytes: &[u8]) -> Result<(), ScriptEngineError> {
        self.input.feed(&self.lua, &self.execution, bytes)?;
        Ok(())
    }

    /// Break script line framing at an upstream RX discontinuity and surface the loss. The
    /// partial line buffered before the gap is dropped so bytes received after it can never
    /// complete a line that was never contiguous.
    fn handle_rx_gap(&self, dropped_events: u64, dropped_bytes: u64, reason: &str) {
        self.input.reset_framing();
        log::warn!(
            "脚本接收流不连续，已重置行缓冲 (session={}, reason={}, dropped_events={}, dropped_bytes={})",
            self.session_id,
            reason,
            dropped_events,
            dropped_bytes
        );
        self.emit_log(&format!(
            "接收流不连续：丢弃 {dropped_events} 个事件 / {dropped_bytes} 字节（{reason}），已重置行缓冲"
        ));
    }

    fn tick_timers(&self) -> Result<(), ScriptEngineError> {
        let now = self.clock.elapsed().as_millis() as f64;
        for timer in self.callbacks("__timers")? {
            if self.execution.is_cancelled() {
                break;
            }
            let last_fire: f64 = timer.raw_get("last_fire")?;
            let interval: f64 = timer.raw_get("interval_ms")?;
            if now - last_fire < interval {
                continue;
            }
            let id: mlua::String = timer.raw_get("id")?;
            let timers: mlua::Table = self.lua.globals().raw_get("__timers")?;
            if !timers.sequence_values::<mlua::Table>().any(|current| {
                current.is_ok_and(|current| current.to_pointer() == timer.to_pointer())
            }) {
                continue;
            }
            if timer.raw_get::<bool>("once")? {
                let remove: mlua::Function = self.lua.globals().raw_get("unregister_timer")?;
                remove.call::<()>(id)?;
            } else {
                timer.raw_set("last_fire", now)?;
            }
            let callback = timer.raw_get("callback")?;
            self.execution.call(&self.lua, callback, ())?;
        }
        Ok(())
    }

    fn callbacks(&self, name: &str) -> mlua::Result<Vec<mlua::Table>> {
        let entries: mlua::Table = self.lua.globals().raw_get(name)?;
        (1..=entries.raw_len())
            .map(|index| entries.raw_get(index))
            .collect()
    }

    fn is_idle(&self) -> Result<bool, ScriptEngineError> {
        let timers: mlua::Table = self.lua.globals().raw_get("__timers")?;
        Ok(self.input.handler_count() == 0 && timers.raw_len() == 0)
    }

    fn emit_log(&self, message: &str) {
        let _ = self.app_handle.emit(
            "script-log",
            serde_json::json!({
                "session_id": self.session_id,
                "message": message,
            }),
        );
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ScriptEngineError {
    #[error("Lua 错误: {0}")]
    LuaError(String),
}

impl From<mlua::Error> for ScriptEngineError {
    fn from(error: mlua::Error) -> Self {
        ScriptEngineError::LuaError(error.to_string())
    }
}

impl ScriptEngineError {
    /// Map a script execution failure to the event error envelope.
    fn app_error(self) -> AppError {
        match self {
            ScriptEngineError::LuaError(detail) => AppError::new("script_run_failed", detail),
        }
    }
}

/// `script-run-state` payload. `error` is `null` for non-failed states (including `cancelled`)
/// and an `AppError` envelope only for `failed`; `detail` keeps the Lua error text.
fn run_state_event(
    session_id: &str,
    run_id: &str,
    status: &str,
    error: Option<&AppError>,
) -> serde_json::Value {
    serde_json::json!({
        "sessionId": session_id,
        "runId": run_id,
        "status": status,
        "error": error,
    })
}

fn drain_automation(
    engine: &ScriptEngine,
    subscription: &mut dyn AutomationRx,
) -> Result<bool, ScriptEngineError> {
    // Bound each drain so continuous RX cannot starve commands or timer callbacks.
    for _ in 0..64 {
        if engine.execution.is_cancelled() {
            return Ok(false);
        }
        match subscription.try_recv() {
            Ok(AutomationRxEvent::Data(data)) => engine.feed_data(&data)?,
            Ok(AutomationRxEvent::Gap {
                dropped_events,
                dropped_bytes,
                reason,
            }) => engine.handle_rx_gap(dropped_events, dropped_bytes, reason),
            Ok(AutomationRxEvent::Closed) => return Ok(false),
            Err(mpsc::TryRecvError::Empty) => return Ok(true),
            Err(mpsc::TryRecvError::Disconnected) => return Ok(false),
        }
    }
    Ok(true)
}

/// A run owns a fresh VM and its receive subscription.
fn spawn_script_thread(
    io: Arc<dyn AutomationIo>,
    mut subscription: Box<dyn AutomationRx>,
    barrier: SubscriptionBarrier,
    app_handle: tauri::AppHandle,
    run: ScriptRun,
) -> Result<std::thread::JoinHandle<()>, String> {
    std::thread::Builder::new()
        .name("tauterm-script".into())
        .spawn(move || {
            let emit = |status: &str, error: Option<AppError>| {
                let _ = app_handle.emit(
                    "script-run-state",
                    run_state_event(&run.session_id, &run.id, status, error.as_ref()),
                );
            };
            let result = (|| -> Result<&str, ScriptEngineError> {
                let engine = ScriptEngine::new(
                    io,
                    app_handle.clone(),
                    &run.session_id,
                    run.shutdown.clone(),
                )?;
                engine.load_script(&run.code)?;
                if run.shutdown.load(Ordering::Acquire) {
                    return Ok("cancelled");
                }
                if engine.is_idle()? {
                    return Ok("completed");
                }
                // Wait for the transport actor to install the subscription before reporting the
                // script as running. This wait happens on the script worker: it holds no
                // SessionStore lock and never blocks the WebView/main thread.
                if barrier.wait().is_err() {
                    return Ok("disconnected");
                }
                emit("running", None);
                while drain_automation(&engine, subscription.as_mut())? {
                    engine.tick_timers()?;
                    if engine.is_idle()? {
                        return Ok("completed");
                    }
                    std::thread::park_timeout(Duration::from_millis(10));
                }
                Ok("disconnected")
            })();
            drop(subscription);
            run.finished.store(true, Ordering::Release);
            if run.shutdown.load(Ordering::Acquire) {
                emit("cancelled", None);
            } else {
                match result {
                    Ok(status) => emit(status, None),
                    Err(error) => emit("failed", Some(error.app_error())),
                }
            }
        })
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_run_failure_maps_to_a_script_run_failed_envelope() {
        let error = ScriptEngineError::LuaError("attempt to call a nil value".into()).app_error();
        assert_eq!(error.code, "script_run_failed");
        assert!(error.params.is_empty());
        let payload = run_state_event("session-1", "run-1", "failed", Some(&error));
        assert_eq!(
            payload,
            serde_json::json!({
                "sessionId": "session-1",
                "runId": "run-1",
                "status": "failed",
                "error": {
                    "code": "script_run_failed",
                    "detail": "attempt to call a nil value",
                },
            })
        );
    }

    #[test]
    fn script_run_success_cancel_and_running_states_keep_error_null() {
        for status in ["running", "completed", "cancelled", "disconnected"] {
            let payload = run_state_event("session-1", "run-1", status, None);
            assert_eq!(payload["status"], status);
            assert_eq!(payload["error"], serde_json::Value::Null);
        }
    }
}
