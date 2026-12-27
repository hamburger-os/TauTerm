//! TauTerm - 面向连接系统的本地优先工程工作台
//!
//! 基于 Tauri v2 + Rust 的插件化工程工作台运行时。
//!
//! ## 架构
//!
//! - **Plugin Runtime**: canonical manifest、Adapter 与类型化 contribution 的唯一注册目录（`kernel/plugin_runtime`）
//! - **Plugin Catalog**: 内建插件 composition、宿主生命周期注入与专属 IPC 的唯一目录（`plugins/catalog`）
//! - **Protocol Adapter**: 协议插件通过 `ProtocolAdapter` trait 管理连接
//! - **Transport Runtime**: 协议无关的物理 I/O、DataPlane 与独占租约（`transport`）
//! - **Session Runtime**: 会话生命周期、脚本 I/O 与断开语义（`session`）
//! - **Session Store**: 活跃会话注册与持久化（`kernel/session_store`）
//! - **Transfer Manager**: 文件传输调度（`transfer/manager`）
//! - **Config Store**: 版本化非敏感配置/工程资产存储（`kernel/config_store`）
//! - **Theme Engine**: CSS 变量主题切换（`kernel/theme_engine`）
//! - **Content Renderers**: content_type 驱动的渲染器系统（前端 `renderers/`）

mod app_error;
mod app_identity;
#[cfg(test)]
mod architecture_contract;
mod commands;
mod crash_diagnostics;
mod diagnostics;
mod embedded_debug;
#[cfg(debug_assertions)]
mod fault_injection;
mod ipc_transport;
mod kernel;
#[cfg(test)]
mod performance_contract;
mod platform_profile;
mod plugin_application;
mod plugins;
mod runtime_health;
mod security;
mod session;
pub mod setupc_runner;
mod single_instance;
mod transfer;
mod transport;
mod updater_policy;
pub mod virtual_port;

#[cfg(windows)]
pub fn maybe_run_helper() -> bool {
    crash_diagnostics::maybe_run_helper()
        || virtual_port::elevated::maybe_run_helper()
        || plugins::catalog::maybe_run_elevated_shell_helper()
}

use embedded_debug::runtime::EmbeddedDebugManager;
use kernel::config_store::ConfigStore;
use kernel::log_engine::{LogBridge, LogConfig, LogEngine};
use kernel::plugin_runtime::PluginRuntime;
use kernel::session_library::SessionLibrary;
use kernel::session_store::SessionStore;
use kernel::theme_engine::ThemeEngine;
use security::CredentialStore;
use std::any::Any;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};
use virtual_port::backend::VirtualPortBackend;
#[cfg(target_os = "windows")]
use virtual_port::manager::VirtualPortManager;

#[cfg(not(target_os = "windows"))]
use virtual_port::pty::PtyBackend;

/// 全局应用状态
pub struct AppState {
    pub session_store: Mutex<SessionStore>,
    /// SQLite Session Library (saved sessions, folders, tags, templates and engineering
    /// definitions). Configured in setup against `<app data>/library/sessions.sqlite3`; stays
    /// unconfigured (every command returns `session_library_unavailable`) if initialization fails
    /// so a corrupt or occupied database is reported and never overwritten.
    pub session_library: SessionLibrary,
    pub plugins: PluginRuntime,
    pub config_store: ConfigStore,
    pub theme_engine: ThemeEngine,
    pub credential_store: CredentialStore,
    /// Serializes credential sweep/retirement with staged credential writes. Staging happens
    /// before the SQLite commit; without this lock a post-unlock orphan sweep could classify a
    /// not-yet-committed generation as an orphan and delete it before its row commits.
    pub credential_coordination: Mutex<()>,
    /// Rust-owned path selected by the native open picker during Session Library import preview,
    /// keyed by its preview SHA-256 digest so WebView never passes arbitrary filesystem paths.
    pub staged_import_path: Mutex<Option<(String, std::path::PathBuf)>>,
    pub log_engine: Mutex<LogEngine>,
    pub evidence_capture: Arc<kernel::evidence_capture::EvidenceCaptureManager>,
    pub signal_pipeline: Arc<kernel::signal_pipeline::SignalPipelineManager>,
    pub(crate) embedded_debug: Arc<EmbeddedDebugManager>,
    pub virtual_port_manager: Mutex<Box<dyn VirtualPortBackend>>,
    /// Startup four-state report (ok / info / degraded / fatal); see `runtime_health`.
    pub startup_health: Mutex<runtime_health::StartupHealth>,
}

impl AppState {
    /// 获取 bootstrap 已注册的类型化插件 contribution。
    ///
    /// 这是应用 composition 层的编程不变量：缺失表示内建插件注册与调用点不一致，
    /// 不属于可由用户输入恢复的运行时错误。
    pub fn plugin<T>(&self, plugin_id: &str) -> Arc<T>
    where
        T: Any + Send + Sync + 'static,
    {
        self.plugins
            .contribution_by_str::<T>(plugin_id)
            .unwrap_or_else(|| {
                panic!("built-in plugin contribution '{plugin_id}' is not registered")
            })
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    log::set_logger(&LogBridge)
        .map(|()| log::set_max_level(log::LevelFilter::Info))
        .ok();

    // The runtime identifier is only known from the merged Tauri configuration, so it is read
    // from the generated context before any data-root consumer runs. `npm run tauri dev` merges
    // tauri.dev.conf.json (com.tauterm.desktop.dev); the E2E build passes its own config
    // (com.tauterm.e2e); release builds accept only com.tauterm.desktop. A mismatch is routed to
    // an isolated temporary root here and aborts in setup (Fatal `identity` item).
    let context = tauri::generate_context!();
    let identity = app_identity::initialize(context.config().identifier.as_str());
    log::info!(
        "应用身份: identifier={} kind={:?} vault={} crash={}",
        identity.identifier,
        identity.kind,
        identity.vault_dir.display(),
        identity.crash_dir.display()
    );

    crash_diagnostics::install();

    let plugin_runtime = plugins::catalog::build_runtime();

    tauri::Builder::default()
        // Single-instance gate registered first: plugin setup hooks run in registration order
        // during `Builder::build`, so a second launch is forwarded to this instance and exits
        // before any other plugin setup or application setup/window creation runs.
        .plugin(single_instance::plugin())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Terminal clipboard reads/writes must not depend on WebView2's
        // CLIPBOARD_READ permission prompt (which Tauri windows never answer),
        // so the renderer uses the capability-scoped native clipboard plugin.
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            let mut startup_health = runtime_health::StartupHealth::default();
            // Identity is already resolved before crash diagnostics or the credential store were
            // constructed. A rejected identifier has redirected their roots to a unique temp
            // directory; stop before setup can resolve config, log or plugin persistence from
            // the same (possibly production-derived) Tauri identifier, and let the shared Fatal
            // path write startup-fatal.txt, show the native dialog and exit.
            let identity_problem = match app_identity::current() {
                Some(identity) => identity.rejection_detail(),
                None => Some(
                    "application identity was not resolved before startup; refusing to derive \
                     data roots"
                        .to_string(),
                ),
            };
            if let Some(detail) = identity_problem {
                startup_health.record("identity", runtime_health::HealthLevel::Fatal, detail);
                runtime_health::abort_if_fatal(app.handle(), &startup_health);
                return Ok(());
            }
            // Session Library initialization happens after identity validation and before any
            // config/plugin persistence. A real initialization failure is reported as a Degraded
            // startup item and leaves the database untouched; the UI can still open and every
            // library command returns a concrete error code.
            if let Some(state) = app.try_state::<AppState>() {
                match app.path().app_data_dir() {
                    Ok(data_dir) => {
                        let db_path = commands::session_library::library_db_path(&data_dir);
                        match state.session_library.configure(&db_path) {
                            Ok(init) => {
                                log::info!(
                                    "会话库已就绪: {} (status={:?})",
                                    init.db_path.display(),
                                    init.status
                                );
                                startup_health.record(
                                    "library_storage",
                                    runtime_health::HealthLevel::Ok,
                                    format!("session library: {}", init.db_path.display()),
                                );
                                commands::session_library::sweep_orphan_credentials(&state);
                            }
                            Err(error) => {
                                log::error!("会话库初始化失败: {}", error);
                                startup_health.record(
                                    "library_storage",
                                    runtime_health::HealthLevel::Degraded,
                                    format!("session library could not be initialized: {error}"),
                                );
                            }
                        }
                    }
                    Err(error) => {
                        startup_health.record(
                            "library_storage",
                            runtime_health::HealthLevel::Degraded,
                            format!("application data directory is unavailable: {error}"),
                        );
                    }
                }
            }
            #[cfg(debug_assertions)]
            let injected_faults = match fault_injection::Faults::from_env() {
                Ok(faults) => faults,
                Err(error) => {
                    startup_health.record(
                        "fault_injection",
                        runtime_health::HealthLevel::Fatal,
                        error,
                    );
                    fault_injection::Faults::default()
                }
            };
            updater_policy::UpdaterPolicy::configure(app)?;
            let window = app
                .get_webview_window("main")
                .expect("main window not found");
            #[cfg(target_os = "windows")]
            let _ = window.set_shadow(true);

            #[cfg(target_os = "windows")]
            let work_area: Option<(u32, u32)> = {
                use windows_sys::Win32::Foundation::RECT;
                use windows_sys::Win32::UI::WindowsAndMessaging::{
                    SystemParametersInfoW, SPI_GETWORKAREA,
                };
                let mut rect = RECT {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                };
                let ok = unsafe {
                    SystemParametersInfoW(
                        SPI_GETWORKAREA,
                        0,
                        &mut rect as *mut RECT as *mut core::ffi::c_void,
                        0,
                    )
                };
                if ok != 0 && rect.right > rect.left && rect.bottom > rect.top {
                    Some(((rect.right - rect.left) as u32, (rect.bottom - rect.top) as u32))
                } else {
                    None
                }
            };
            #[cfg(not(target_os = "windows"))]
            let work_area: Option<(u32, u32)> = app.primary_monitor().ok().flatten().map(|m| {
                let s = m.size();
                (s.width, s.height)
            });
            if let (Some((work_w, work_h)), Ok(current)) = (work_area, window.outer_size()) {
                let w = current.width.min(work_w);
                let h = current.height.min(work_h);
                if w != current.width || h != current.height {
                    let _ = window.set_size(tauri::PhysicalSize::new(w, h));
                }
            }
            let _ = window.center();

            if let Some(state) = app.try_state::<AppState>() {
                match app.path().app_config_dir() {
                    Ok(config_dir) => {
                        startup_health.record(
                            "config",
                            runtime_health::HealthLevel::Ok,
                            config_dir.display().to_string(),
                        );
                        let settings_path = config_dir.join("settings.json");
                        match state.config_store.configure_persistence(settings_path) {
                            Err(error) => {
                                log::warn!("配置存储初始化失败: {}", error);
                                startup_health.record(
                                    "config_persistence",
                                    runtime_health::HealthLevel::Degraded,
                                    format!("settings could not be persisted: {error}"),
                                );
                            }
                            Ok(load_report) => {
                            if let Some(backup) = load_report.quarantined_path {
                                log::warn!(
                                    "配置存储无法读取，已隔离保存到 {} 并从空配置启动",
                                    backup.display()
                                );
                                startup_health.record(
                                    "config_quarantined",
                                    runtime_health::HealthLevel::Degraded,
                                    format!(
                                        "settings.json was unreadable and preserved at {}; TauTerm started with default settings",
                                        backup.display()
                                    ),
                                );
                            }
                            let system_enabled = state
                                .config_store
                                .get::<bool>("logging.system_enabled")
                                .unwrap_or(true);
                            let system_level = state
                                .config_store
                                .get::<String>("logging.system_level")
                                .unwrap_or_else(|| "info".to_string());
                            if let Err(error) =
                                kernel::log_engine::set_system_log_config(system_enabled, &system_level)
                            {
                                log::warn!("系统日志运行态配置初始化失败: {}", error);
                            }

                            if let Ok(log_engine) = state.log_engine.lock() {
                                if let Err(error) =
                                    log_engine.update_config(kernel::log_engine::LogConfigUpdate {
                                        session_enabled: state
                                            .config_store
                                            .get::<bool>("logging.session_enabled"),
                                        file_max_size: state
                                            .config_store
                                            .get::<u64>("logging.file_max_size"),
                                        buffer_size: state
                                            .config_store
                                            .get::<usize>("logging.buffer_size"),
                                        flush_interval_ms: state
                                            .config_store
                                            .get::<u64>("logging.flush_interval_ms"),
                                        retention_days: state
                                            .config_store
                                            .get::<u64>("logging.retention_days"),
                                    })
                                {
                                    log::warn!("Session 日志运行态配置初始化失败: {}", error);
                                }
                            }
                            }
                        }

                        if let Err(error) =
                            plugins::catalog::configure_persistence(&state.plugins, &config_dir)
                        {
                            log::warn!("插件持久化资源初始化失败: {}", error);
                            startup_health.record(
                                "plugin_persistence",
                                runtime_health::HealthLevel::Degraded,
                                format!("plugin storage could not be initialized: {error}"),
                            );
                        }
                    }
                    Err(error) => {
                        startup_health.record(
                            "config",
                            runtime_health::HealthLevel::Fatal,
                            format!("application config directory is unavailable: {error}"),
                        );
                        log::warn!(
                            "应用配置目录不可用；ConfigStore 与插件持久化资源保持 fail-closed: {}",
                            error
                        );
                    }
                }
            }

            let log_dir = {
                let writable = |dir: std::path::PathBuf| -> Option<std::path::PathBuf> {
                    std::fs::create_dir_all(&dir).ok()?;
                    let test_file = dir.join(".write_test");
                    std::fs::write(&test_file, b"tau").ok()?;
                    let _ = std::fs::remove_file(&test_file);
                    Some(dir)
                };

                // An AppImage runs from a throwaway extraction directory (`APPIMAGE`/`APPDIR` are
                // set by the runtime). Writing logs next to that executable would make every log
                // vanish with the extraction dir, so AppImage always uses the durable app-data
                // directory. Installed deb/rpm builds already fall back there because the
                // system-wide install directory is not writable for a normal user; portable
                // Windows/macOS builds keep the exe-adjacent directory.
                let appimage = std::env::var_os("APPIMAGE").is_some()
                    || std::env::var_os("APPDIR").is_some();
                // Running the installed app from an elevated process (e.g. "Run as
                // administrator", or a hosted CI runner) makes Program Files writable for that
                // process; writing `<install dir>\logs` there would survive the NSIS uninstaller
                // (it removes its own files and an empty install dir, not unknown subdirectories).
                // The installed layout therefore always uses the app-data log directory.
                let exe_under_program_files = if cfg!(windows) {
                    std::env::current_exe().ok().is_some_and(|exe| {
                        let exe = exe.to_string_lossy().to_lowercase();
                        ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
                            .iter()
                            .any(|key| {
                                std::env::var_os(key).is_some_and(|root| {
                                    let root =
                                        root.to_string_lossy().trim_end_matches('\\').to_lowercase();
                                    !root.is_empty() && exe.starts_with(&format!("{root}\\"))
                                })
                            })
                    })
                } else {
                    false
                };
                let exe_candidate = if appimage || exe_under_program_files {
                    None
                } else {
                    std::env::current_exe()
                        .ok()
                        .and_then(|path| path.parent().map(|dir| dir.join("logs")))
                };
                if let Some(dir) = exe_candidate.and_then(&writable) {
                    dir
                } else {
                    let app_candidate = app.path().app_data_dir().ok().map(|dir| dir.join("logs"));
                    if let Some(dir) = app_candidate.and_then(&writable) {
                        log::warn!("exe 同级日志目录不可写，回退到应用数据目录: {:?}", dir);
                        dir
                    } else {
                        let temp = std::env::temp_dir().join("TauTerm").join("logs");
                        match writable(temp.clone()) {
                            Some(dir) => {
                                eprintln!(
                                    "TauTerm: durable log directories unavailable; using temporary directory {:?}",
                                    dir
                                );
                                dir
                            }
                            None => {
                                eprintln!(
                                    "TauTerm: no writable log directory is available; using unresolved temporary path {:?}",
                                    temp
                                );
                                temp
                            }
                        }
                    }
                }
            };
            if let Some(state) = app.try_state::<AppState>() {
                if let Ok(log_engine) = state.log_engine.lock() {
                    if let Err(error) = log_engine.set_log_dir(log_dir.clone()) {
                        log::warn!("日志目录运行态配置失败: {}", error);
                    }
                }
            }
            if let Err(error) = std::fs::create_dir_all(&log_dir) {
                eprintln!(
                    "TauTerm: failed to create resolved log directory {:?}: {}",
                    log_dir, error
                );
            }
            // The log directory falls back to the temp directory only when neither the
            // executable-adjacent nor the app-data location is writable. That is a degraded
            // state the user must be able to see, not a silent relocation.
            let log_dir_in_temp = log_dir.starts_with(std::env::temp_dir().join("TauTerm"));
            startup_health.record(
                "logging",
                if log_dir_in_temp {
                    runtime_health::HealthLevel::Degraded
                } else {
                    runtime_health::HealthLevel::Ok
                },
                format!("log directory: {}", log_dir.display()),
            );
            log::info!("TauTerm v{} 已启动", env!("CARGO_PKG_VERSION"));
            log::info!("日志目录: {:?}", log_dir);

            log::info!(
                "崩溃诊断目录: {:?} (native_minidump={})",
                crash_diagnostics::directory(),
                crash_diagnostics::native_minidump_enabled()
            );

            // Platform support is a startup gate, not a hint: an unsupported OS/architecture or
            // a WebView below the declared floor means the application cannot be trusted to run.
            let platform_profile = platform_profile::PlatformProfile::build();
            #[cfg(debug_assertions)]
            let platform_profile = {
                let mut profile = platform_profile;
                injected_faults.apply_platform_overrides(&mut profile);
                profile
            };
            if !platform_profile.os_supported {
                startup_health.record(
                    "platform",
                    runtime_health::HealthLevel::Fatal,
                    platform_profile
                        .os_support_note
                        .clone()
                        .unwrap_or_else(|| "unsupported operating system".into()),
                );
            } else if platform_profile.webview_supported == Some(false) {
                startup_health.record(
                    "platform",
                    runtime_health::HealthLevel::Fatal,
                    platform_profile
                        .webview_support_note
                        .clone()
                        .unwrap_or_else(|| "WebView version below the supported floor".into()),
                );
            } else {
                startup_health.record(
                    "platform",
                    runtime_health::HealthLevel::Ok,
                    format!(
                        "{} {} / {} {}",
                        platform_profile.os,
                        platform_profile.os_version.as_deref().unwrap_or("?"),
                        platform_profile.webview.kind,
                        platform_profile.webview.version.as_deref().unwrap_or("unknown")
                    ),
                );
            }

            if let Some(state) = app.try_state::<AppState>() {
                plugins::catalog::attach_app_handle(&state.plugins, app.handle().clone());
                if let Ok(mut vpm) = state.virtual_port_manager.lock() {
                    #[cfg(target_os = "windows")]
                    {
                        let state_dir = virtual_port::windows_state::ownership_state_dir();
                        // The build stages the com0com payload into the Tauri resource directory;
                        // there is no second, working-directory-relative copy and no temporary
                        // placeholder path. An unresolvable resource directory is an explicit
                        // degraded state and the manager is pointed at the protected state
                        // directory, which cannot contain a setupc.exe.
                        let vpm_dir = match app.path().resource_dir() {
                            Ok(dir) => dir,
                            Err(error) => {
                                log::warn!(
                                    "应用资源目录不可用，虚拟串口驱动资源保持不可用状态: {error}"
                                );
                                startup_health.record(
                                    "virtual_port_resources",
                                    runtime_health::HealthLevel::Degraded,
                                    format!("application resource directory is unavailable: {error}"),
                                );
                                state_dir.clone()
                            }
                        };
                        #[cfg(debug_assertions)]
                        {
                            // Development binaries are not accepted by the installed privileged
                            // service identity boundary. Select the documented direct-UAC backend
                            // immediately instead of generating an expected pipe-handshake warning.
                            log::info!(
                                "虚拟串口管理后端: development-direct-uac（debug build）"
                            );
                            startup_health.record(
                                "virtual_port_privilege",
                                runtime_health::HealthLevel::Ok,
                                "development-direct-uac (debug build)".to_string(),
                            );
                            *vpm = Box::new(VirtualPortManager::new_direct_uac(vpm_dir, state_dir));
                        }

                        #[cfg(not(debug_assertions))]
                        {
                            let service_backend =
                                virtual_port::service_backend::ServiceBackend::new();
                            match service_backend.connect() {
                                Ok(()) => {
                                    log::info!("虚拟串口管理后端: privileged-service");
                                    startup_health.record(
                                        "virtual_port_privilege",
                                        runtime_health::HealthLevel::Ok,
                                        "privileged-service".to_string(),
                                    );
                                    *vpm = Box::new(service_backend);
                                    match vpm.cleanup_orphans() {
                                        Ok(orphan_count) if orphan_count > 0 => {
                                            log::info!("已清理 {} 个孤儿虚拟端口对", orphan_count);
                                        }
                                        Ok(_) => {}
                                        Err(error) => {
                                            log::warn!("虚拟串口启动恢复失败: {error}");
                                            startup_health.record(
                                                "virtual_port_orphans",
                                                runtime_health::HealthLevel::Degraded,
                                                format!("leftover virtual ports could not be reconciled: {error}"),
                                            );
                                        }
                                    }
                                }
                                Err(error) => {
                                    // Direct-UAC fallback is only usable from the trusted Program
                                    // Files install. A portable/user-writable release fails closed
                                    // at the helper boundary, so losing the service there is a
                                    // real capability degradation and must stay Degraded.
                                    if virtual_port::elevated::current_exe_trusted_for_direct_uac() {
                                        startup_health.record(
                                            "virtual_port_privilege",
                                            runtime_health::HealthLevel::Info,
                                            format!("privileged service unavailable: {error}"),
                                        );
                                    } else {
                                        startup_health.record(
                                            "virtual_port_privilege_unavailable",
                                            runtime_health::HealthLevel::Degraded,
                                            format!(
                                                "privileged service unavailable outside Program Files; direct-UAC fallback is disabled: {error}"
                                            ),
                                        );
                                    }
                                    log::warn!(
                                        "虚拟串口管理后端: direct-uac-on-demand（特权服务不可用: {}）",
                                        error
                                    );
                                    // Installed-release fallback remains explicit-action UAC only:
                                    // ordinary startup never enumerates or cleans setupc resources.
                                    // The elevated helper itself rejects user-writable portable
                                    // release locations instead of trusting their setupc.exe.
                                    *vpm = Box::new(VirtualPortManager::new_direct_uac(vpm_dir, state_dir));
                                }
                            }
                        }

                        let files_present = vpm.are_files_present();
                        #[cfg(debug_assertions)]
                        let files_present = files_present
                            && !injected_faults.contains(fault_injection::Fault::DriverMissing);
                        // `registered` is fail-closed on SCM access errors; `Missing` together
                        // with `registered` means the service could not be verified (1060 would
                        // be unregistered). Only a confirmed absence is the benign first-use
                        // Info state.
                        let driver_status =
                            virtual_port::windows_driver::query_com0com_driver();
                        let driver_unverified = driver_status.could_not_verify();
                        let driver_installed = files_present
                            && driver_status.registered
                            && !driver_unverified;
                        if !files_present {
                            log::warn!("com0com 驱动文件状态: missing；虚拟串口功能不可用");
                            startup_health.record(
                                "virtual_port_driver_files",
                                runtime_health::HealthLevel::Degraded,
                                "com0com driver files are missing from the installation".to_string(),
                            );
                        } else if driver_unverified {
                            log::warn!(
                                "com0com 驱动状态无法验证 (Win32 {})；不将缺失当作正常首次使用",
                                driver_status.win32_exit_code
                            );
                            startup_health.record(
                                "virtual_port_driver_unverified",
                                runtime_health::HealthLevel::Degraded,
                                format!(
                                    "com0com driver state could not be verified (Win32 {})",
                                    driver_status.win32_exit_code
                                ),
                            );
                        } else if driver_installed {
                            log::info!("com0com 驱动状态: installed");
                            startup_health.record(
                                "virtual_port_driver",
                                runtime_health::HealthLevel::Ok,
                                "com0com driver installed".to_string(),
                            );
                        } else {
                            log::info!(
                                "com0com 驱动状态: not-installed；首次使用时需要安装或管理员权限"
                            );
                            // A not-yet-installed driver is the normal first-use state; the
                            // Serial status surface owns the install action. Missing driver
                            // files and an unavailable backend above/below stay Degraded.
                            startup_health.record(
                                "virtual_port_driver",
                                runtime_health::HealthLevel::Info,
                                "com0com driver not installed yet; it is installed on first use".to_string(),
                            );
                        }

                        drop(vpm);
                        if files_present && !driver_installed && !driver_unverified {
                            let _ = app.handle().emit("com0com-driver-missing", serde_json::json!({
                                "reason": "com0com driver not installed. Run TauTerm as administrator once to install the driver.",
                                "can_install": true,
                            }));
                        } else if !files_present {
                            let _ = app.handle().emit("com0com-driver-missing", serde_json::json!({
                                "reason": "com0com driver files missing. Virtual serial port feature unavailable.",
                                "can_install": false,
                            }));
                        }
                    }
                    #[cfg(any(target_os = "linux", target_os = "macos"))]
                    {
                        *vpm = Box::new(PtyBackend::new());
                        match vpm.cleanup_orphans() {
                            Ok(orphan_count) if orphan_count > 0 => {
                                log::info!("已清理 {} 个遗留虚拟端点资源", orphan_count);
                            }
                            Ok(_) => {}
                            Err(error) => {
                                log::warn!("虚拟端点启动清理失败: {error}");
                                startup_health.record(
                                    "virtual_port_orphans",
                                    runtime_health::HealthLevel::Degraded,
                                    format!("leftover virtual endpoints could not be reconciled: {error}"),
                                );
                            }
                        }
                        if vpm.are_files_present() {
                            log::info!("原生 PTY 后端已就绪，虚拟串口功能可用");
                        } else {
                            log::warn!("原生 PTY 后端不可用");
                            startup_health.record(
                                "virtual_serial",
                                runtime_health::HealthLevel::Degraded,
                                "native PTY backend unavailable".to_string(),
                            );
                            let _ = app.handle().emit("com0com-driver-missing", serde_json::json!({
                                "reason": "Native PTY backend unavailable",
                                "can_install": false,
                            }));
                        }
                        drop(vpm);
                    }
                    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
                    {
                        log::warn!("当前平台不支持虚拟串口功能");
                        let _ = app.handle().emit("com0com-driver-missing", serde_json::json!({
                            "reason": "Virtual serial port feature not yet supported on this platform",
                            "can_install": false,
                        }));
                        drop(vpm);
                    }
                }
            }
            // Fault-injection overrides are applied before the report is published so the
            // banner, diagnostics export and fatal check all read the same state.
            #[cfg(debug_assertions)]
            injected_faults.apply_health_overrides(&mut startup_health);
            if let Some(state) = app.try_state::<AppState>() {
                match state.startup_health.lock() {
                    Ok(mut slot) => *slot = startup_health.clone(),
                    Err(error) => {
                        log::error!("启动健康状态锁已污染，无法保存启动报告: {error}");
                    }
                }
            }
            runtime_health::abort_if_fatal(app.handle(), &startup_health);
            // Fatal startup exits above, before the window is ever shown; the main window is
            // created hidden in the Tauri configs so a fatal dialog cannot sit behind (or be
            // replaced by) a half-initialized application shell.
            window.show()?;
            // Only after `show()` may a second-launch request restore/focus the window; a request
            // that arrived during startup was deferred and is replayed here.
            single_instance::mark_main_window_ready(app.handle());
            Ok(())
        })
        .manage(AppState {
            session_store: Mutex::new(SessionStore::new()),
            session_library: SessionLibrary::new(),
            plugins: plugin_runtime,
            config_store: ConfigStore::new(),
            theme_engine: ThemeEngine::new(),
            credential_store: CredentialStore::new(),
            credential_coordination: Mutex::new(()),
            staged_import_path: Mutex::new(None),
            log_engine: Mutex::new(LogEngine::new(LogConfig::default())),
            evidence_capture: Arc::new(kernel::evidence_capture::EvidenceCaptureManager::new()),
            signal_pipeline: Arc::new(kernel::signal_pipeline::SignalPipelineManager::new()),
            embedded_debug: Arc::new(EmbeddedDebugManager::new()),
            #[cfg(target_os = "windows")]
            virtual_port_manager: Mutex::new(Box::new(VirtualPortManager::new_direct_uac(
                virtual_port::windows_state::ownership_state_dir(),
                virtual_port::windows_state::ownership_state_dir(),
            ))),
            #[cfg(not(target_os = "windows"))]
            virtual_port_manager: Mutex::new(Box::new(PtyBackend::new())),
            startup_health: Mutex::new(runtime_health::StartupHealth::default()),
        })
        .invoke_handler(crate::tauterm_invoke_handler![
            commands::get_connection_types,
            commands::enumerate_endpoints,
            commands::connect_session,
            commands::disconnect_session,
            commands::remove_disconnected_session,
            ipc_transport::write_data,
            commands::switch_active_session,
            commands::reorder_tabs,
            commands::get_tabs,
            commands::get_runtime_guard_summary,
            commands::acquire_usage_holder,
            commands::release_usage_holder,
            commands::shutdown_all_sessions_for_exit,
            commands::open_channel,
            ipc_transport::close_channel,
            commands::session_library::session_library_snapshot,
            commands::session_library::session_library_get,
            commands::session_library::session_library_create,
            commands::session_library::session_library_update_config,
            commands::session_library::session_library_rename,
            commands::session_library::session_library_delete,
            commands::session_library::session_library_set_favorite,
            commands::session_library::session_library_move,
            commands::session_library::session_library_set_tags,
            commands::session_library::session_library_duplicate,
            commands::session_library::session_library_batch_update,
            commands::session_library::session_library_batch_delete,
            commands::session_library::session_library_create_folder,
            commands::session_library::session_library_rename_folder,
            commands::session_library::session_library_move_folder,
            commands::session_library::session_library_delete_folder,
            commands::session_library::session_library_create_tag,
            commands::session_library::session_library_rename_tag,
            commands::session_library::session_library_delete_tag,
            commands::session_library::session_library_mark_used,
            commands::session_library::session_library_batch_connect_plan,
            commands::session_library::session_library_templates_list,
            commands::session_library::session_library_template_get,
            commands::session_library::session_library_template_save_from_session,
            commands::session_library::session_library_template_delete,
            commands::session_library::exchange::session_library_export,
            commands::session_library::exchange::session_library_import_preview,
            commands::session_library::exchange::session_library_import_repreview,
            commands::session_library::exchange::session_library_import_apply,
            commands::session_library::exchange::session_library_reset,
            commands::session_library::exchange::session_library_e2e_seed,
            commands::session_library::session_definition_get,
            commands::session_library::session_library_bind_instance,
            commands::transfer::file_transfer_send,
            commands::transfer::file_transfer_receive,
            commands::transfer::file_transfer_cancel,
            commands::files::import_command_set_file,
            commands::files::export_command_set_file,
            commands::credential_storage_status,
            commands::unlock_credential_vault,
            commands::lock_credential_vault,
            commands::config::get_config,
            commands::config::set_config,
            commands::config::delete_config,
            commands::config::get_theme_list,
            commands::config::get_active_theme,
            commands::config::set_theme,
            commands::logging::start_session_log,
            commands::logging::stop_session_log,
            commands::logging::log_event,
            commands::logging::get_log_status,
            commands::logging::get_log_health,
            commands::logging::set_system_log_config,
            commands::logging::get_log_dir,
            commands::logging::get_log_config,
            commands::logging::open_log_dir,
            commands::logging::update_log_config,
            commands::logging::clear_all_logs,
            commands::capture::evidence_capture_start,
            commands::capture::evidence_capture_stop,
            commands::capture::evidence_capture_marker,
            commands::capture::evidence_capture_status,
            commands::capture::evidence_capture_limits,
            commands::capture::evidence_capture_replay_highlights,
            commands::capture::evidence_capture_open_replay_dialog,
            commands::capture::evidence_capture_open_replay_by_id,
            commands::capture::evidence_capture_read_events,
            commands::capture::evidence_capture_close_replay,
            commands::capture::evidence_capture_export_copy,
            commands::signal::signal_pipeline_start,
            commands::signal::signal_pipeline_stop,
            commands::signal::signal_pipeline_clear,
            commands::signal::signal_pipeline_snapshot,
            commands::signal::signal_pipeline_analyze_replay,
            commands::signal::signal_pipeline_export_csv,
            commands::platform::install_virtual_port_driver,
            commands::platform::check_virtual_port_driver,
            commands::platform::cleanup_virtual_ports,
            platform_profile::get_platform_profile,
            runtime_health::get_startup_health,
            commands::scripting::start_script_engine,
            commands::scripting::stop_script_engine,
            commands::scripting::rules_to_script,
            commands::scripting::preview_auto_reply,
            commands::scripting::check_lua_syntax,
            ipc_transport::resize_pty,
            diagnostics::export_diagnostics,
            updater_policy::get_updater_policy,
        ])
        .build(context)
        .expect("启动 TauTerm 时发生错误")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    let (mut cleanups, parked) = if let Ok(mut store) = state.session_store.lock() {
                        // Close every connected root (not only tab_order) and drain any cleanup
                        // handles parked after earlier failed disconnect/exit attempts.
                        let outcome = store.shutdown_all_sessions();
                        for failure in outcome.failed {
                            log::warn!(
                                "退出时关闭会话 {} 失败: {}",
                                failure.session_id,
                                failure.message
                            );
                        }
                        let parked = store.take_pending_exit_cleanups();
                        // Saved Session Library is configuration state, not an exit snapshot.
                        // Closing runtime resources must never overwrite it.
                        (outcome.cleanups, parked)
                    } else {
                        (Vec::new(), Vec::new())
                    };
                    for item in parked {
                        cleanups.push(item.into_cleanup());
                    }
                    tauri::async_runtime::block_on(async move {
                        for cleanup in cleanups {
                            if let Err(error) = cleanup.finish().await {
                                log::warn!("退出时等待会话清理失败: {error}");
                            }
                        }
                    });
                    state.evidence_capture.shutdown_all();
                    state.signal_pipeline.shutdown_all();
                    if let Ok(mut vpm) = state.virtual_port_manager.lock() {
                        vpm.cleanup_all();
                    }
                }
            }
        });
}
