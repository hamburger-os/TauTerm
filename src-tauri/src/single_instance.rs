//! Single-instance ownership and "focus the existing window" behavior.
//!
//! TauTerm is one application per Tauri identifier. The official
//! `tauri-plugin-single-instance` v2 plugin takes an identifier-scoped lock while the first
//! instance is running (Windows named mutex `<identifier>-sim`, Linux D-Bus name
//! `<identifier>.SingleInstance`, macOS socket `<identifier>_si.sock`). A second launch hands
//! its arguments and working directory to that first instance and exits from the plugin's setup
//! hook, before the application's own setup, window creation or persistence run. Development and
//! E2E identifiers therefore never collide with each other or with the production instance.
//!
//! The plugin invokes this module's callback on the first instance. The main window is created
//! hidden and only shown after startup health has been evaluated (`lib.rs`), so the callback must
//! never make an unverified window visible:
//!
//! - before startup completes, the request is only recorded (`StartupFocus::request_focus`
//!   returns `SecondLaunch::Deferred`). No window API is touched, so a callback delivered while
//!   setup is still running (or from a non-main thread) cannot deadlock or expose a Fatal state;
//! - `mark_main_window_ready` runs after `window.show()` succeeds. A request that arrived while
//!   startup was still running is then restored and focused;
//! - once ready, a second launch restores the existing window immediately (`unminimize`, `show`,
//!   `set_focus`). A missing or destroyed main window is logged and ignored, never a panic.
//!
//! A Fatal startup exits inside `runtime_health::abort_if_fatal` before `window.show()`, so a
//! deferred request is never applied: the fatal dialog stays the only visible surface, and the
//! second process exits on its own without showing any window of its own. While the native
//! dialog is waiting, the first instance's main thread does not dispatch the plugin's forwarding
//! message, so the second process leaves only after the plugin's bounded forwarding wait expires.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

/// Label of the application's main window (the only window declared in the Tauri configs).
const MAIN_WINDOW_LABEL: &str = "main";

/// What the first instance should do when a second launch is detected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SecondLaunch {
    /// Startup has not shown the main window yet; focus is applied after it is shown.
    Deferred,
    /// The main window is ready; restore and focus it now.
    FocusNow,
}

/// Startup handoff between "the main window is shown" and "a second launch asked for focus".
///
/// `request_focus` and `mark_ready` may run on any thread and in any order. Both pairs of
/// operations are sequentially consistent, so in every interleaving either the request observes
/// `ready` and focuses immediately, or `mark_ready` observes the pending request and reports it
/// for replay. A request can never be stored without a later observer.
#[derive(Debug, Default)]
struct StartupFocus {
    ready: AtomicBool,
    pending: AtomicBool,
}

impl StartupFocus {
    const fn new() -> Self {
        Self {
            ready: AtomicBool::new(false),
            pending: AtomicBool::new(false),
        }
    }

    /// Record a second-launch focus request and decide whether the caller must focus now.
    fn request_focus(&self) -> SecondLaunch {
        self.pending.store(true, Ordering::SeqCst);
        if self.ready.load(Ordering::SeqCst) {
            // This request is handled by the caller; do not replay it on a later `mark_ready`.
            self.pending.store(false, Ordering::SeqCst);
            SecondLaunch::FocusNow
        } else {
            SecondLaunch::Deferred
        }
    }

    /// Mark the main window as shown; returns whether a request arrived before this point.
    fn mark_ready(&self) -> bool {
        self.ready.store(true, Ordering::SeqCst);
        self.pending.swap(false, Ordering::SeqCst)
    }
}

static STARTUP_FOCUS: StartupFocus = StartupFocus::new();

/// Build the single-instance plugin.
///
/// Must be the first plugin registered on the Tauri builder: plugin setup hooks run in
/// registration order during `tauri::Builder::build`, so the second instance exits from this
/// hook before the remaining plugins or the application setup run.
pub(crate) fn plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri_plugin_single_instance::init(|app, _args, _cwd| on_second_launch(app))
}

/// Tauri setup calls this once, immediately after the main window has been shown.
///
/// Replays a focus request that arrived while startup was still running. The ready flag is only
/// set here, after `window.show()` succeeded, so nothing can focus or expose the hidden window
/// before startup health allowed it.
pub(crate) fn mark_main_window_ready<R: Runtime>(app: &AppHandle<R>) {
    if STARTUP_FOCUS.mark_ready() {
        log::info!("主窗口已显示，处理启动期间暂存的第二次启动聚焦请求");
        restore_main_window(app);
    }
}

fn on_second_launch<R: Runtime>(app: &AppHandle<R>) {
    match STARTUP_FOCUS.request_focus() {
        SecondLaunch::Deferred => {
            log::info!("检测到第二次启动，但主窗口尚未显示；将在启动完成后恢复并聚焦");
        }
        SecondLaunch::FocusNow => {
            log::info!("收到第二次启动请求，恢复并聚焦已有主窗口");
            restore_main_window(app);
        }
    }
}

fn restore_main_window<R: Runtime>(app: &AppHandle<R>) {
    match app.get_webview_window(MAIN_WINDOW_LABEL) {
        Some(window) => restore_window(&window),
        None => {
            log::warn!(
                "第二次启动需要聚焦主窗口，但窗口 '{MAIN_WINDOW_LABEL}' 当前不存在；忽略本次请求"
            );
        }
    }
}

fn restore_window<R: Runtime>(window: &WebviewWindow<R>) {
    // Each step is attempted independently: a platform-specific failure in one call must not
    // skip the rest of the restore, and no failure may panic the running instance.
    if let Err(error) = window.unminimize() {
        log::warn!("恢复最小化的主窗口失败: {error}");
    }
    if let Err(error) = window.show() {
        log::warn!("显示主窗口失败: {error}");
    }
    if let Err(error) = window.set_focus() {
        log::warn!("聚焦主窗口失败: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};
    use std::thread;

    #[test]
    fn request_before_show_is_deferred_and_replayed_exactly_once() {
        let focus = StartupFocus::default();
        assert_eq!(focus.request_focus(), SecondLaunch::Deferred);
        assert!(
            focus.mark_ready(),
            "a request recorded before the window is shown must be replayed after show()"
        );
        assert!(
            !focus.mark_ready(),
            "the deferred request must be replayed at most once"
        );
    }

    #[test]
    fn request_after_show_focuses_immediately_without_later_replay() {
        let focus = StartupFocus::default();
        assert!(!focus.mark_ready(), "no request was recorded before show()");
        assert_eq!(focus.request_focus(), SecondLaunch::FocusNow);
        assert!(
            !focus.mark_ready(),
            "a request handled immediately must not be replayed"
        );
    }

    #[test]
    fn concurrent_request_and_show_never_loses_the_focus_request() {
        // `request_focus` and `mark_ready` racing on different threads must always leave the
        // focus request owned by exactly one side: either the callback focused immediately or
        // `mark_ready` reports a pending replay.
        for _ in 0..500 {
            let focus = Arc::new(StartupFocus::default());
            let barrier = Arc::new(Barrier::new(2));

            let requester = {
                let focus = Arc::clone(&focus);
                let barrier = Arc::clone(&barrier);
                thread::spawn(move || {
                    barrier.wait();
                    focus.request_focus()
                })
            };
            let ready = {
                let focus = Arc::clone(&focus);
                let barrier = Arc::clone(&barrier);
                thread::spawn(move || {
                    barrier.wait();
                    focus.mark_ready()
                })
            };

            let request = requester.join().expect("requester thread");
            let replay = ready.join().expect("ready thread");
            assert!(
                request == SecondLaunch::FocusNow || replay,
                "focus request was neither handled immediately nor replayed after show()"
            );
        }
    }

    #[test]
    fn lib_registers_single_instance_first_and_replays_focus_only_after_show() {
        let source = include_str!("lib.rs");
        let builder = source
            .find("tauri::Builder::default()")
            .expect("run() must build the Tauri application");
        let wiring = &source[builder..];

        let gate = wiring
            .find(".plugin(single_instance::plugin())")
            .expect("run() must register the single-instance plugin on the builder");
        let first_other_plugin = [
            ".plugin(tauri_plugin_dialog::init())",
            ".plugin(tauri_plugin_updater::Builder::new().build())",
            ".plugin(tauri_plugin_process::init())",
            ".plugin(tauri_plugin_clipboard_manager::init())",
        ]
        .iter()
        .filter_map(|needle| wiring.find(needle))
        .min()
        .expect("the other Tauri plugins must remain registered");

        assert!(
            gate < first_other_plugin,
            "single-instance must be registered before every other plugin so a second launch \
             exits before their setup runs"
        );

        let show = wiring
            .find("window.show()?;")
            .expect("setup must show the main window after startup health is known");
        let last_abort = wiring[..show]
            .rfind("runtime_health::abort_if_fatal(")
            .expect("the Fatal startup path must run before the main window is shown");
        let ready = wiring
            .find("single_instance::mark_main_window_ready(app.handle());")
            .expect("setup must replay a deferred focus request once the window is shown");
        assert!(
            last_abort < show,
            "Fatal startup must keep the main window hidden (abort before show)"
        );
        assert!(
            show < ready,
            "the deferred focus request must be replayed only after window.show() succeeds"
        );
        assert_eq!(
            wiring
                .matches("single_instance::mark_main_window_ready(")
                .count(),
            1,
            "startup must mark the main window ready exactly once"
        );
    }

    #[test]
    fn restore_path_targets_only_the_main_window_and_tolerates_a_missing_one() {
        let source = include_str!("single_instance.rs");
        // Inspect production code only: this test module itself contains `expect` calls.
        let production = &source[..source
            .find("#[cfg(test)]")
            .expect("single_instance.rs must keep its tests in a cfg(test) module")];
        let restore = &production[production
            .find("fn restore_main_window")
            .expect("restore_main_window must exist")..];
        assert!(
            restore.contains("app.get_webview_window(MAIN_WINDOW_LABEL)")
                && restore.contains("None =>"),
            "a missing main window must be handled without unwrapping"
        );
        assert!(
            restore.contains("window.unminimize()")
                && restore.contains("window.show()")
                && restore.contains("window.set_focus()"),
            "the callback must unminimize, show and focus the existing main window"
        );
        assert!(
            !restore.contains(".unwrap()") && !restore.contains(".expect("),
            "the second-launch callback must not panic on a missing or closed window"
        );
    }

    #[test]
    fn uses_the_official_tauri_single_instance_plugin() {
        let manifest = include_str!("../Cargo.toml");
        let lock = include_str!("../Cargo.lock");
        assert!(
            manifest.contains(
                "tauri-plugin-single-instance = { path = \"vendor/tauri-plugin-single-instance\" }"
            ),
            "Cargo.toml must use the reviewed official v2 single-instance plugin backport"
        );
        assert!(
            lock.contains("name = \"tauri-plugin-single-instance\""),
            "Cargo.lock must pin the single-instance plugin version"
        );
        assert!(
            include_str!("../vendor/tauri-plugin-single-instance/VENDOR-NOTES.md")
                .contains("tauri-apps/plugins-workspace#3759"),
            "the vendored plugin must retain its upstream zbus 6 patch provenance"
        );
    }
}
