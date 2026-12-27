//! One owner for each script run and its worker.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::session::AutomationIo;

use super::spawn_script_thread;

pub struct ScriptRuntime {
    id: String,
    finished: Arc<AtomicBool>,
    shutdown: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

pub struct ScriptCleanup {
    worker: std::thread::JoinHandle<()>,
}

impl ScriptCleanup {
    pub fn join(self) {
        if let Err(error) = self.worker.join() {
            log::error!("脚本线程异常退出: {error:?}");
        }
    }
}

impl ScriptRuntime {
    pub fn start(
        io: Arc<dyn AutomationIo>,
        app: tauri::AppHandle,
        session_id: &str,
        run_id: String,
        code: String,
    ) -> Result<Self, String> {
        let (subscription, barrier) = io
            .subscribe_with_barrier(&format!("script:{session_id}"))
            .map_err(|error| error.to_string())?;
        let shutdown = Arc::new(AtomicBool::new(false));
        let finished = Arc::new(AtomicBool::new(false));
        let worker = spawn_script_thread(
            io,
            subscription,
            barrier,
            app,
            super::ScriptRun {
                session_id: session_id.to_owned(),
                id: run_id.clone(),
                code,
                shutdown: shutdown.clone(),
                finished: finished.clone(),
            },
        )?;
        Ok(Self {
            id: run_id,
            finished,
            shutdown,
            worker: Some(worker),
        })
    }

    pub fn is_finished(&self) -> bool {
        self.finished.load(Ordering::Acquire)
            || self
                .worker
                .as_ref()
                .is_some_and(|worker| worker.is_finished())
    }

    pub fn cancel_run(&self, run_id: &str) {
        if self.id == run_id {
            self.cancel();
        }
    }

    pub fn cancel(&self) {
        self.shutdown.store(true, Ordering::Release);
    }

    pub fn into_cleanup(mut self) -> ScriptCleanup {
        self.cancel();
        ScriptCleanup {
            worker: self.worker.take().expect("ScriptRuntime owns its worker"),
        }
    }
}

impl Drop for ScriptRuntime {
    fn drop(&mut self) {
        // Fallback cancellation never sends into a potentially full queue or joins under a lock.
        self.cancel();
    }
}
