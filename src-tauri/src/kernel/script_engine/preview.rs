use std::cell::RefCell;
use std::rc::Rc;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use serde::Serialize;

use super::{
    create_sandboxed_lua,
    execution::ScriptExecution,
    input::ScriptInput,
    lua_api::{inject_regex, inject_wall_clock},
};

#[derive(Default, Serialize)]
pub struct ReplyPreview {
    pub hits: Vec<ReplyHit>,
    pub sends: Vec<ReplySend>,
    pub diagnostics: Vec<String>,
}

#[derive(Serialize)]
pub struct ReplyHit {
    rule_id: String,
    captures: std::collections::BTreeMap<u32, String>,
}

#[derive(Serialize)]
pub struct ReplySend {
    format: &'static str,
    bytes: Vec<u8>,
}

pub fn preview(code: &str, chunks: &[Vec<u8>]) -> mlua::Result<ReplyPreview> {
    preview_driven(code, |feed, _| {
        chunks.iter().try_for_each(|bytes| feed(bytes))
    })
}

fn preview_driven(
    code: &str,
    drive: impl FnOnce(&dyn Fn(&[u8]) -> mlua::Result<()>, &RefCell<ReplyPreview>) -> mlua::Result<()>,
) -> mlua::Result<ReplyPreview> {
    let lua = create_sandboxed_lua()?;
    let exec = ScriptExecution::new(&lua, Arc::new(AtomicBool::new(false)))?;
    let globals = lua.globals();
    let output = Rc::new(RefCell::new(ReplyPreview::default()));
    for (function, format) in [("send", "hex"), ("send_text", "text")] {
        let output = output.clone();
        globals.set(
            function,
            lua.create_function(move |_, data: mlua::String| {
                let mut output = output.borrow_mut();
                if output.sends.len() >= 1024 {
                    return Err(mlua::Error::RuntimeError("预演输出超出上限".into()));
                }
                output.sends.push(ReplySend {
                    format,
                    bytes: data.as_bytes().to_vec(),
                });
                Ok(())
            })?,
        )?;
    }
    let trace = output.clone();
    globals.set(
        "_trace_reply",
        lua.create_function(move |_, (id, caps): (String, Option<mlua::Table>)| {
            let captures = match caps {
                Some(caps) => caps.pairs::<u32, String>().collect::<mlua::Result<_>>()?,
                None => Default::default(),
            };
            let mut trace = trace.borrow_mut();
            if trace.hits.len() >= 1024 {
                return Err(mlua::Error::RuntimeError("预演命中超出上限".into()));
            }
            trace.hits.push(ReplyHit {
                rule_id: id,
                captures,
            });
            Ok(())
        })?,
    )?;
    let diagnostics = output.clone();
    globals.set(
        "log",
        lua.create_function(move |_, message: String| {
            let mut out = diagnostics.borrow_mut();
            if out.diagnostics.len() < 32 {
                out.diagnostics.push(message);
            }
            Ok(())
        })?,
    )?;
    inject_regex(&lua)?;
    inject_wall_clock(&lua)?;
    lua.load(
        r#"
        local now = 0
        local pending = {}
        function unregister_timer(id)
            for index = #pending, 1, -1 do
                if pending[index].id == id then table.remove(pending, index) end
            end
        end
        local function schedule(id, delay, callback)
            unregister_timer(id)
            if #pending >= 1024 then error("Preview timer limit exceeded") end
            pending[#pending + 1] = { id = id, at = now + delay, callback = callback }
        end
        register_timer = schedule -- simulate one period
        register_timeout = schedule
        function _monotonic_ms() return now end
        function _preview_tick()
            if #pending == 0 then return false end
            local next = 1
            for index = 2, #pending do
                if pending[index].at < pending[next].at then next = index end
            end
            local item = table.remove(pending, next)
            now = item.at
            item.callback()
            return true
        end
    "#,
    )
    .exec()?;
    let input = ScriptInput::new(&lua)?;
    exec.call(&lua, lua.load(code).into_function()?, ())?;
    drive(&|chunk| input.feed(&lua, &exec, chunk), &output)?;
    let tick: mlua::Function = globals.get("_preview_tick")?;
    for _ in 0..4096 {
        let result = exec.call(&lua, tick.clone(), ())?;
        if matches!(result.front(), Some(mlua::Value::Boolean(false))) {
            return Ok(std::mem::take(&mut *output.borrow_mut()));
        }
    }
    Err(mlua::Error::RuntimeError("预演动作超出上限".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kernel::script_engine::codegen::compile_rules;

    #[test]
    fn reassembles_split_and_coalesced_lines_and_skips_cooling_rules() {
        let rules = serde_json::from_value::<Vec<_>>(serde_json::json!([
            {
                "id": "one", "enabled": true, "triggerType": "data",
                "conditions": [{"pattern": "AT", "mode": "equals", "caseSensitive": true}],
                "actions": [{"data": "OK\\r\\n", "format": "text", "delayMs": 0}],
                "cooldownMs": 250,
            },
            {
                "id": "two", "enabled": true, "triggerType": "data",
                "conditions": [
                    {"pattern": "AT", "mode": "equals", "caseSensitive": true},
                    {"pattern": "AT+RST", "mode": "equals", "caseSensitive": true}
                ],
                "conditionLogic": "or",
                "actions": [{"data": "BUSY", "format": "text", "delayMs": 0}]
            }
        ]))
        .unwrap();
        let code = compile_rules(&rules, "AT", "first", "line").unwrap();
        let result = preview(&code, &[b"A".to_vec(), b"T\r".to_vec(), b"\nAT\n".to_vec()]).unwrap();
        assert_eq!(
            result
                .hits
                .iter()
                .map(|hit| hit.rule_id.as_str())
                .collect::<Vec<_>>(),
            ["one", "two"]
        );
        assert_eq!(result.sends[0].bytes, b"OK\r\n");
        assert_eq!(result.sends[1].bytes, b"BUSY");
    }

    #[test]
    fn handshake_example_ignores_echo_and_finishes_after_the_complete_reply() {
        let code = include_str!("../../../../src/components/SendBar/examples/handshake.lua");
        let result = preview(
            code,
            &[b"PING\r\nPO".to_vec(), b"NG\r\nDEVICE=fixture\r\n".to_vec()],
        )
        .expect("run the bundled example");
        assert_eq!(result.sends[0].bytes, b"PING\r\n");
        assert_eq!(result.sends[1].bytes, b"INFO?\r\n");
        assert_eq!(result.diagnostics, ["DEVICE=fixture"]);
    }

    #[test]
    fn coalesced_lines_get_independent_callback_budgets() {
        let code = r#"
            on_line(function(line)
                local count = 0
                for index = 1, 4000 do count = count + index end
                if line == 'CHECK' then log(tostring(count)) end
            end)
        "#;
        let mut chunk = b"NEXT\r\n".repeat(500);
        chunk.extend_from_slice(b"CHECK\r\n");
        let result = preview(code, &[chunk]).unwrap();
        assert_eq!(result.diagnostics, ["8002000"]);
    }

    #[test]
    fn removing_a_data_handler_skips_it_during_the_current_dispatch() {
        let code = r#"
            local second
            on_data('', function() unregister_data(second) end)
            second = on_data('', function() send('unexpected') end)
        "#;
        assert!(preview(code, &[b"message".to_vec()])
            .unwrap()
            .sends
            .is_empty());
    }

    #[test]
    fn replacement_line_handler_receives_the_next_line_in_the_same_chunk() {
        let code = r#"
            local remove
            remove = on_line(function(line)
                log('first ' .. line)
                remove()
                on_line(function(next_line) log('second ' .. next_line) end)
            end)
        "#;
        for chunks in [
            vec![b"A\r\nB\r\n".to_vec()],
            vec![b"A\r\n".to_vec(), b"B\r\n".to_vec()],
        ] {
            assert_eq!(
                preview(code, &chunks).unwrap().diagnostics,
                ["first A", "second B"]
            );
        }
    }

    #[test]
    fn text_regex_skips_binary_input_so_hex_rules_can_reply() {
        let rules = serde_json::from_value::<Vec<_>>(serde_json::json!([
            {
                "id": "text", "triggerType": "data",
                "conditions": [{"pattern": "^AT$", "mode": "regex"}],
                "actions": [{"data": "OK", "format": "text", "delayMs": 0}]
            },
            {
                "id": "binary", "triggerType": "data",
                "conditions": [{"pattern": "FF", "mode": "equals", "matchFormat": "hex"}],
                "actions": [{"data": "01", "format": "hex", "delayMs": 0}]
            }
        ]))
        .unwrap();
        let code = compile_rules(&rules, "Mixed input", "first", "chunk").unwrap();
        let result = preview(&code, &[vec![0xFF]]).unwrap();
        assert_eq!(result.sends.len(), 1);
        assert_eq!(result.sends[0].bytes, [0x01]);
    }

    fn run_clock_example(apply: bool, offline: bool, replies: &[&str]) -> ReplyPreview {
        let code = include_str!("../../../../src/components/SendBar/examples/linux-clock.lua")
            .replacen("local APPLY = false", &format!("local APPLY = {apply}"), 1)
            .replacen(
                "local OFFLINE_DEVICE = false",
                &format!("local OFFLINE_DEVICE = {offline}"),
                1,
            );
        let code = format!("function _time_ms() return 1700000000123 end\n{code}");
        preview_driven(&code, |feed, output| {
            for (index, value) in replies.iter().enumerate() {
                let request = output.borrow().sends[index].bytes.clone();
                let command = std::str::from_utf8(&request).unwrap();
                let line = command.strip_suffix('\r').unwrap();
                assert!(!line.contains(['\r', '\n']), "expected one shell line");
                let marker = line
                    .split('\'')
                    .find(|part| part.starts_with("__TAUTERM_CLOCK_"))
                    .expect("the request has a clock marker");
                feed(format!("prompt$ {command}\n{marker} ").as_bytes())?;
                feed(format!("{value}\r\n").as_bytes())?;
            }
            Ok(())
        })
        .expect("run the bundled clock example")
    }

    #[test]
    fn linux_clock_example_compares_without_writing_by_default() {
        let result = run_clock_example(false, false, &["1700000008"]);
        assert_eq!(result.sends.len(), 1);
        assert!(String::from_utf8_lossy(&result.sends[0].bytes).contains("date -u +%s"));
        assert!(result.diagnostics[0].contains("device minus computer +7877 ms"));
        assert!(result.diagnostics[1].starts_with("Compare only."));
    }

    #[test]
    fn linux_clock_example_writes_once_and_reports_readback() {
        let result = run_clock_example(
            true,
            false,
            &["1700000008", "inactive", "written", "1700000000"],
        );
        assert_eq!(result.sends.len(), 4);
        let write = String::from_utf8_lossy(&result.sends[2].bytes);
        assert!(write.contains("epoch=1700000000"));
        assert!(write.contains("date -u -d") && write.contains("date -u -s"));
        assert!(result.diagnostics[1].starts_with("Readback:"));
        assert_eq!(
            result.diagnostics[2],
            "Clock synchronized within the sample tolerance."
        );
    }

    #[test]
    fn linux_clock_example_respects_time_service_state() {
        for (service, offline, expected_sends) in [
            ("active", true, 2),
            ("unknown", false, 2),
            ("unknown", true, 3),
        ] {
            let result = run_clock_example(true, offline, &["1700000008", service]);
            assert_eq!(result.sends.len(), expected_sends, "{service}, {offline}");
        }
    }

    #[test]
    fn linux_clock_example_reports_failures_without_retrying_the_write() {
        let no_reply = run_clock_example(true, false, &[]);
        assert_eq!(no_reply.sends.len(), 1);
        assert_eq!(no_reply.diagnostics, ["Comparison failed (no shell reply)"]);

        let rejected = run_clock_example(true, false, &["1700000008", "inactive", "rejected"]);
        assert_eq!(rejected.sends.len(), 3);
        assert!(rejected.diagnostics[1].starts_with("Device rejected"));

        let no_readback = run_clock_example(true, false, &["1700000008", "inactive", "written"]);
        assert_eq!(no_readback.sends.len(), 4);
        assert_eq!(
            no_readback.diagnostics[1],
            "Clock change unconfirmed: readback failed (no shell reply)"
        );
    }

    #[test]
    fn modbus_example_reassembles_a_response_and_rejects_an_invalid_crc() {
        let code = include_str!("../../../../src/components/SendBar/examples/modbus-read.lua");
        let body = [1, 3, 4, 0, 1, 0, 2];
        let crc = body.into_iter().fold(0xffffu16, |crc, byte| {
            (0..8).fold(crc ^ u16::from(byte), |crc, _| {
                (crc >> 1) ^ if crc & 1 != 0 { 0xA001 } else { 0 }
            })
        });
        let good =
            preview(code, &[body.to_vec(), crc.to_le_bytes().to_vec()]).expect("valid response");
        assert_eq!(good.diagnostics, ["r0=1 r1=2"]);
        let bad = preview(code, &[body.to_vec(), vec![0, 0]]).expect("invalid response");
        assert_eq!(bad.diagnostics, ["Invalid CRC"]);
    }
}
