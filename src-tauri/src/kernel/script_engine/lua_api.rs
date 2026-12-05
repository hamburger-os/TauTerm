//! Lua API 注入
//!
//! 向 Lua VM 全局环境注入 `send()`、`sleep()`、`log()`、`on_data()` 函数，
//! 以及 regex 匹配引擎和时间工具函数。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use mlua::{Function, Lua, Table};
use tauri::Emitter;

use crate::session::AutomationIo;

fn ensure_running(shutdown: &AtomicBool) -> mlua::Result<()> {
    if shutdown.load(Ordering::Acquire) {
        Err(mlua::Error::RuntimeError("脚本已取消".into()))
    } else {
        Ok(())
    }
}

/// 向 Lua 全局环境注入脚本 API
///
/// `shutdown` 为脚本线程共享的关闭标志：`sleep()` 分片睡眠期间检查它，
/// 使停止脚本时长睡眠能及时中断（否则 join 会阻塞整段睡眠时长并卡住全局锁）。
pub fn inject_lua_api(
    lua: &Lua,
    io: Arc<dyn AutomationIo>,
    app_handle: tauri::AppHandle,
    session_id: &str,
    shutdown: Arc<AtomicBool>,
    clock: Instant,
) -> mlua::Result<()> {
    let globals = lua.globals();

    let timers_table = lua.create_table()?;
    globals.set("__timers", timers_table)?;

    let raw_io = io.clone();
    let raw_shutdown = shutdown.clone();
    let send_fn = lua.create_function(move |_, data: mlua::String| {
        ensure_running(&raw_shutdown)?;
        let bytes: Vec<u8> = data.as_bytes().to_vec();
        raw_io
            .send(&bytes)
            .map_err(|error| mlua::Error::RuntimeError(format!("send 失败: {error}")))
    })?;
    globals.set("send", send_fn)?;

    let text_io = io.clone();
    let text_shutdown = shutdown.clone();
    let send_text_fn = lua.create_function(move |_, data: mlua::String| {
        ensure_running(&text_shutdown)?;
        let bytes: Vec<u8> = data.as_bytes().to_vec();
        text_io
            .send_text(&bytes)
            .map(|_| ())
            .map_err(|error| mlua::Error::RuntimeError(format!("send_text 失败: {error}")))
    })?;
    globals.set("send_text", send_text_fn)?;

    let targeted_io = io.clone();
    let targeted_shutdown = shutdown.clone();
    let send_to_fn =
        lua.create_function(move |_, (target, data): (mlua::String, mlua::String)| {
            ensure_running(&targeted_shutdown)?;
            let target = target.to_str()?.to_string();
            let bytes: Vec<u8> = data.as_bytes().to_vec();
            targeted_io
                .send_to(&target, &bytes)
                .map_err(|error| mlua::Error::RuntimeError(format!("send_to 失败: {error}")))
        })?;
    globals.set("send_to", send_to_fn)?;

    let targeted_text_io = io;
    let targeted_text_shutdown = shutdown.clone();
    let send_to_text_fn =
        lua.create_function(move |_, (target, data): (mlua::String, mlua::String)| {
            ensure_running(&targeted_text_shutdown)?;
            let target = target.to_str()?.to_string();
            let bytes: Vec<u8> = data.as_bytes().to_vec();
            targeted_text_io
                .send_to_text(&target, &bytes)
                .map(|_| ())
                .map_err(|error| mlua::Error::RuntimeError(format!("send_to_text 失败: {error}")))
        })?;
    globals.set("send_to_text", send_to_text_fn)?;

    let sleep_shutdown = shutdown.clone();
    let sleep_fn = lua.create_function(move |_, ms: u64| {
        ensure_running(&sleep_shutdown)?;
        const SLICE_MS: u64 = 50;
        let mut remaining = ms;
        while remaining > 0 {
            ensure_running(&sleep_shutdown)?;
            let chunk = remaining.min(SLICE_MS);
            std::thread::sleep(Duration::from_millis(chunk));
            remaining -= chunk;
        }
        Ok(())
    })?;
    globals.set("sleep", sleep_fn)?;

    let app_log = app_handle.clone();
    let sid = session_id.to_string();
    let log_fn = lua.create_function(move |_, msg: mlua::String| {
        let text = msg.to_str()?.to_string();
        let timestamp = chrono::Local::now().format("%H:%M:%S%.3f").to_string();
        let formatted = format!("[{timestamp}] {text}");
        let _ = app_log.emit(
            "script-log",
            serde_json::json!({
                "session_id": sid,
                "message": formatted,
            }),
        );
        Ok(())
    })?;
    globals.set("log", log_fn)?;

    for (name, once) in [("register_timer", false), ("register_timeout", true)] {
        let register = lua.create_function(
            move |lua, (id, interval_ms, callback): (mlua::String, u64, Function)| {
                let id = id.to_str()?.to_string();
                let globals = lua.globals();
                let remove: Function = globals.raw_get("unregister_timer")?;
                remove.call::<()>(id.clone())?;
                let timers: Table = globals.raw_get("__timers")?;
                if timers.raw_len() >= 1024 {
                    return Err(mlua::Error::RuntimeError("计时器数量超出上限".into()));
                }
                let entry = lua.create_table()?;
                entry.raw_set("id", id)?;
                entry.raw_set("interval_ms", interval_ms.max(1) as f64)?;
                entry.raw_set("last_fire", clock.elapsed().as_millis() as f64)?;
                entry.raw_set("once", once)?;
                entry.raw_set("callback", callback)?;
                timers.raw_set(timers.raw_len() + 1, entry)?;
                Ok(())
            },
        )?;
        globals.set(name, register)?;
    }
    globals.set(
        "_monotonic_ms",
        lua.create_function(move |_, ()| Ok(clock.elapsed().as_millis() as f64))?,
    )?;

    let unregister_timer_fn = lua.create_function(|lua, id: mlua::String| {
        let id_str = id.to_str()?.to_string();
        let globals = lua.globals();
        let timers: Table = globals.get("__timers")?;
        let kept = lua.create_table()?;
        let mut idx = 1i64;
        for pair in timers.sequence_values::<Table>() {
            let timer = pair?;
            let timer_id: String = timer.get("id")?;
            if timer_id != id_str {
                kept.set(idx, timer)?;
                idx += 1;
            }
        }
        globals.set("__timers", kept)?;
        Ok(())
    })?;
    globals.set("unregister_timer", unregister_timer_fn)?;

    inject_regex(lua)?;

    inject_wall_clock(lua)
}

pub(super) fn inject_wall_clock(lua: &Lua) -> mlua::Result<()> {
    let globals = lua.globals();
    let time_ms_fn = lua.create_function(|_, _: ()| {
        let ts = chrono::Utc::now().timestamp_millis() as f64;
        Ok(ts)
    })?;
    globals.set("_time_ms", time_ms_fn)?;

    let datetime_iso_fn = lua.create_function(|_, _: ()| {
        let value = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string();
        Ok(value)
    })?;
    globals.set("_datetime_iso", datetime_iso_fn)?;

    let datetime_format_fn = lua.create_function(|_, fmt: mlua::String| {
        let format_str = fmt.to_str()?;
        let value = chrono::Local::now().format(&format_str).to_string();
        Ok(value)
    })?;
    globals.set("_datetime_format", datetime_format_fn)?;

    Ok(())
}

pub(super) fn inject_regex(lua: &Lua) -> mlua::Result<()> {
    let regex_find_fn = lua.create_function(
        |lua, (pattern, data, case_sensitive): (mlua::String, mlua::String, Option<bool>)| {
            let pat_str = pattern.to_str()?;
            let re = regex::RegexBuilder::new(&pat_str)
                .case_insensitive(case_sensitive == Some(false))
                .build()
                .map_err(|error| {
                    mlua::Error::RuntimeError(format!("正则表达式语法错误: {error}"))
                })?;
            let Ok(data_str) = data.to_str() else {
                return Ok(mlua::Value::Nil);
            };
            if let Some(caps) = re.captures(&data_str) {
                let result = lua.create_table()?;
                for (index, cap) in caps.iter().enumerate() {
                    if let Some(value) = cap {
                        result.set(index, value.as_str().to_string())?;
                    }
                }
                Ok(mlua::Value::Table(result))
            } else {
                Ok(mlua::Value::Nil)
            }
        },
    )?;
    lua.globals().set("regex_find", regex_find_fn)
}
