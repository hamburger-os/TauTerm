//! Receive framing and callback dispatch shared by script runs and rule previews.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use mlua::{Function, Lua, String as LuaString, Value};

use super::execution::ScriptExecution;

const MAX_HANDLERS: usize = 1024;
const MAX_LINE_BYTES: usize = 65536;

struct Handler {
    id: u64,
    pattern: Option<LuaString>,
    callback: Function,
    active: Cell<bool>,
}

#[derive(Default)]
struct State {
    handlers: Vec<Rc<Handler>>,
    next_id: u64,
    line: Vec<u8>,
    discarding: bool,
}

impl State {
    fn register(&mut self, pattern: Option<LuaString>, callback: Function) -> mlua::Result<u64> {
        if self.handlers.len() >= MAX_HANDLERS {
            return Err(mlua::Error::RuntimeError("数据处理器数量超出上限".into()));
        }
        self.next_id += 1;
        self.handlers.push(Rc::new(Handler {
            id: self.next_id,
            pattern,
            callback,
            active: Cell::new(true),
        }));
        Ok(self.next_id)
    }

    fn remove(&mut self, id: u64) {
        if let Some(index) = self.handlers.iter().position(|handler| handler.id == id) {
            let handler = self.handlers.remove(index);
            handler.active.set(false);
            if handler.pattern.is_none() && !self.handlers.iter().any(|h| h.pattern.is_none()) {
                self.line.clear();
                self.discarding = false;
            }
        }
    }
}

pub(super) struct ScriptInput {
    state: Rc<RefCell<State>>,
    find: Function,
    log: Function,
}

impl ScriptInput {
    pub(super) fn new(lua: &Lua) -> mlua::Result<Self> {
        let globals = lua.globals();
        let string: mlua::Table = globals.raw_get("string")?;
        let state = Rc::new(RefCell::new(State::default()));

        let handlers = state.clone();
        globals.set(
            "on_data",
            lua.create_function(move |_, (pattern, callback)| {
                handlers.borrow_mut().register(Some(pattern), callback)
            })?,
        )?;

        let handlers = state.clone();
        globals.set(
            "unregister_data",
            lua.create_function(move |_, id| {
                handlers.borrow_mut().remove(id);
                Ok(())
            })?,
        )?;

        let handlers = state.clone();
        globals.set(
            "on_line",
            lua.create_function(move |lua, callback| {
                let id = handlers.borrow_mut().register(None, callback)?;
                let handlers = Rc::downgrade(&handlers);
                lua.create_function(move |_, ()| {
                    if let Some(handlers) = handlers.upgrade() {
                        handlers.borrow_mut().remove(id);
                    }
                    Ok(())
                })
            })?,
        )?;

        Ok(Self {
            state,
            find: string.raw_get("find")?,
            log: globals.raw_get("log")?,
        })
    }

    pub(super) fn handler_count(&self) -> usize {
        self.state.borrow().handlers.len()
    }

    /// Drop buffered line state after an upstream RX discontinuity.
    ///
    /// A partial line read before the gap must not be completed by bytes received after it, and a
    /// line that was being discarded for exceeding the limit must not keep swallowing the next
    /// line. Chunk handlers are stateless per chunk and need no reset.
    pub(super) fn reset_framing(&self) {
        let mut state = self.state.borrow_mut();
        state.line.clear();
        state.discarding = false;
    }

    pub(super) fn feed(&self, lua: &Lua, exec: &ScriptExecution, bytes: &[u8]) -> mlua::Result<()> {
        let chunks: Vec<_> = self
            .state
            .borrow()
            .handlers
            .iter()
            .filter(|handler| handler.pattern.is_some())
            .cloned()
            .collect();
        if !chunks.is_empty() {
            let data = lua.create_string(bytes)?;
            for handler in chunks {
                if !handler.active.get() {
                    continue;
                }
                let pattern = handler
                    .pattern
                    .as_ref()
                    .expect("chunk handler has a pattern");
                if !pattern.as_bytes().is_empty() {
                    let matched =
                        exec.call(lua, self.find.clone(), (data.clone(), pattern.clone()))?;
                    if matches!(matched.front(), None | Some(Value::Nil)) {
                        continue;
                    }
                }
                exec.call(lua, handler.callback.clone(), data.clone())?;
            }
        }

        for segment in bytes.split_inclusive(|byte| *byte == b'\n') {
            let mut state = self.state.borrow_mut();
            if !state
                .handlers
                .iter()
                .any(|handler| handler.pattern.is_none())
            {
                break;
            }
            let payload = segment.strip_suffix(b"\n");
            let bytes = payload.unwrap_or(segment);
            if !state.discarding && state.line.len() + bytes.len() > MAX_LINE_BYTES {
                state.line.clear();
                state.discarding = true;
                self.log
                    .call::<()>(format!("Input line exceeded {MAX_LINE_BYTES} bytes"))?;
            }
            if !state.discarding {
                state.line.extend_from_slice(bytes);
            }
            if payload.is_none() {
                continue;
            }
            let line = if state.discarding {
                None
            } else {
                Some(lua.create_string(state.line.strip_suffix(b"\r").unwrap_or(&state.line))?)
            };
            state.line.clear();
            state.discarding = false;
            let handlers: Vec<_> = state
                .handlers
                .iter()
                .filter(|handler| handler.pattern.is_none())
                .cloned()
                .collect();
            drop(state);
            if let Some(line) = line {
                for handler in handlers {
                    if handler.active.get() {
                        exec.call(lua, handler.callback.clone(), line.clone())?;
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kernel::script_engine::sandbox::create_sandboxed_lua;
    use std::sync::atomic::AtomicBool;
    use std::sync::{mpsc, Arc};

    fn test_input() -> (Lua, ScriptExecution, ScriptInput, mpsc::Receiver<String>) {
        let lua = create_sandboxed_lua().expect("lua");
        lua.globals()
            .set(
                "log",
                lua.create_function(|_, _: mlua::String| Ok(()))
                    .expect("log"),
            )
            .expect("log global");
        let execution =
            ScriptExecution::new(&lua, Arc::new(AtomicBool::new(false))).expect("execution");
        let input = ScriptInput::new(&lua).expect("input");
        let (tx, rx) = mpsc::channel();
        let collect = lua
            .create_function(move |_, line: mlua::String| {
                let _ = tx.send(line.to_string_lossy());
                Ok(())
            })
            .expect("collector");
        lua.globals().set("collect_line", collect).expect("global");
        lua.load("on_line(collect_line)").exec().expect("handler");
        (lua, execution, input, rx)
    }

    #[test]
    fn gap_reset_discards_a_partial_line_instead_of_stitching_post_gap_bytes() {
        let (lua, execution, input, lines) = test_input();
        input
            .feed(&lua, &execution, b"pre-gap partial")
            .expect("partial line");
        input.reset_framing();
        input
            .feed(&lua, &execution, b"post-gap line\n")
            .expect("post-gap line");

        assert_eq!(
            lines.try_iter().collect::<Vec<_>>(),
            vec!["post-gap line".to_string()]
        );
    }

    #[test]
    fn gap_reset_stops_oversized_line_discard_from_swallowing_the_next_line() {
        let (lua, execution, input, lines) = test_input();
        input
            .feed(&lua, &execution, &vec![b'x'; MAX_LINE_BYTES + 1])
            .expect("oversized line");
        input.reset_framing();
        input
            .feed(&lua, &execution, b"fresh line\n")
            .expect("fresh line");

        assert_eq!(
            lines.try_iter().collect::<Vec<_>>(),
            vec!["fresh line".to_string()]
        );
    }
}
