//! Platform/virtual-port Tauri commands.

use crate::app_error::AppError;
use crate::virtual_port::backend::VirtualPortBackend;
use crate::AppState;
use tauri::{AppHandle, Emitter, Manager};

#[cfg(target_os = "windows")]
fn driver_installed(_backend: &dyn VirtualPortBackend) -> bool {
    crate::virtual_port::windows_driver::is_com0com_driver_installed()
}

#[cfg(target_os = "windows")]
fn driver_status() -> crate::virtual_port::windows_driver::DriverServiceStatus {
    crate::virtual_port::windows_driver::query_com0com_driver()
}

#[cfg(not(target_os = "windows"))]
fn driver_installed(backend: &dyn VirtualPortBackend) -> bool {
    backend.detect_driver()
}

#[cfg(not(target_os = "windows"))]
fn driver_running(backend: &dyn VirtualPortBackend) -> bool {
    backend.detect_driver()
}

async fn with_virtual_port_backend<T, F>(app: AppHandle, operation: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce(&mut dyn VirtualPortBackend) -> Result<T, AppError> + Send + 'static,
{
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let mut backend = state.virtual_port_manager.lock().map_err(|error| {
            AppError::internal(format!("virtual-port backend mutex poisoned: {error}"))
        })?;
        operation(backend.as_mut())
    })
    .await
    .map_err(|error| AppError::internal(format!("virtual-port worker task failed: {error}")))?
}

// ── 虚拟串口驱动管理 ────────────────────────────────

/// 返回虚拟串口后端能力状态。
///
/// `orphan_count` 的唯一语义是：TauTerm 能证明由自己创建、但当前没有活跃 owner
/// 且仍待回收的资源数量。不得把驱动中任意 com0com bus 计入其中。
/// Windows 的驱动安装状态只查询 SCM；普通状态刷新不得启动 `setupc.exe`。
#[tauri::command]
pub async fn check_virtual_port_driver(app: AppHandle) -> Result<serde_json::Value, AppError> {
    with_virtual_port_backend(app, |backend| {
        #[cfg(target_os = "windows")]
        let (driver_installed, driver_running, driver_state, driver_exit_code) = {
            let status = driver_status();
            (
                status.registered,
                status.running(),
                status.label(),
                status.win32_exit_code,
            )
        };
        #[cfg(not(target_os = "windows"))]
        let (driver_installed, driver_running, driver_state, driver_exit_code) = (
            driver_installed(backend),
            driver_running(backend),
            "running",
            0u32,
        );
        Ok(serde_json::json!({
            "files_present": backend.are_files_present(),
            "driver_installed": driver_installed,
            "driver_running": driver_running,
            "driver_state": driver_state,
            "driver_exit_code": driver_exit_code,
            "orphan_count": backend.pending_orphan_count(),
        }))
    })
    .await
}

/// 安装/初始化虚拟串口后端。
#[tauri::command]
pub async fn install_virtual_port_driver(app: AppHandle) -> Result<String, AppError> {
    let outcome = with_virtual_port_backend(app.clone(), |backend| {
        if !backend.are_files_present() {
            return Err(AppError::new(
                "vport_files_missing",
                "com0com driver files are missing from the installation",
            ));
        }

        let was_installed = driver_installed(backend);
        if was_installed {
            // Registered is not the same as running. Let the backend attempt a start/repair
            // (Windows SCM start); returning "already_installed" without doing so left a
            // stopped driver as an unrecoverable dead end in the UI.
            log::info!("虚拟串口驱动已注册，检查运行状态并按需修复");
            backend
                .install_driver()
                .map_err(|error| AppError::new("vport_install_failed", error))?;
            return Ok("already_installed".to_string());
        }

        log::info!("尝试初始化虚拟串口驱动...");
        backend
            .install_driver()
            .map_err(|error| AppError::new("vport_install_failed", error))?;
        if !driver_installed(backend) {
            return Err(AppError::new(
                "vport_driver_unavailable",
                "driver installation completed but the driver is still unavailable",
            ));
        }
        Ok("installed".to_string())
    })
    .await?;

    let _ = app.emit("virtual-port-driver-ready", serde_json::json!({}));
    Ok(outcome)
}

/// 清理确认属于 TauTerm 且当前无活跃 owner 的残留虚拟端口。
///
/// 安全边界：
/// - 不触碰当前 active endpoint；
/// - 不扫描删除第三方/用户自己创建的 com0com bus；
/// - 这是用户显式动作；Windows direct-UAC 后端只在这里启动一次窄类型 helper；
/// - 普通启动与 Session 断开路径不会执行 setupc，也不会弹 UAC。
#[tauri::command]
pub async fn cleanup_virtual_ports(app: AppHandle) -> Result<serde_json::Value, AppError> {
    with_virtual_port_backend(app, |backend| {
        let cleaned = backend
            .cleanup_orphans()
            .map_err(|error| AppError::new("vport_cleanup_failed", error))?;
        // The count is the fact; the sentence is the UI's job (it knows the language).
        Ok(serde_json::json!({ "cleaned": cleaned }))
    })
    .await
}
