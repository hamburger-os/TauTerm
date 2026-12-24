//! Windows com0com 驱动安装状态探测。
//!
//! 驱动是否安装、是否正在运行都是 Windows SCM 的事实，不需要启动 `setupc.exe` 或 `sc.exe`。
//! 打包后的 `setupc.exe` 可能因为执行清单/UAC 策略连只读 `list` 也要求提升，
//! 因此普通 GUI 启动和状态查询直接使用 SCM API；端口对枚举属于特权服务或用户明确
//! 触发的提权操作边界。
//!
//! 注册存在（`OpenService` 成功）只说明驱动包/服务已登记；它不代表驱动当前已加载，
//! 更不能用来宣告虚拟串口“已就绪”。`ServiceStopped` 是设备上实际出现过的状态：此时
//! setupc 的安装路径可能等待 PnP/驱动加载，调用方应先尝试启动服务并保留明确错误，
//! 而不是把“已注册”当作“可创建端口”。

use std::ptr;
use std::time::{Duration, Instant};
use windows_sys::Win32::System::Services::{
    CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatus, StartServiceW,
    SC_MANAGER_CONNECT, SERVICE_QUERY_STATUS, SERVICE_RUNNING, SERVICE_START,
    SERVICE_START_PENDING, SERVICE_STATUS, SERVICE_STOPPED, SERVICE_STOP_PENDING,
};

const ERROR_SERVICE_ALREADY_RUNNING: u32 = 1056;
const ERROR_SERVICE_DOES_NOT_EXIST: u32 = 1060;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DriverServiceState {
    Missing,
    Stopped,
    StartPending,
    Running,
    StopPending,
    Other(u32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DriverServiceStatus {
    /// True when the service is registered, or when SCM access failed without confirming absence
    /// (fail closed: only `ERROR_SERVICE_DOES_NOT_EXIST` establishes "not installed").
    pub registered: bool,
    pub state: DriverServiceState,
    pub win32_exit_code: u32,
}

impl DriverServiceStatus {
    pub fn running(self) -> bool {
        self.state == DriverServiceState::Running
    }

    /// True when SCM could not establish a concrete registered state (access/query failure, or
    /// an unrecognized state returned after OpenService succeeded in the fail-closed branch).
    /// `registered` then means "do not treat as absent", not "verified installed".
    pub fn could_not_verify(self) -> bool {
        self.registered
            && matches!(
                self.state,
                DriverServiceState::Missing | DriverServiceState::Other(0)
            )
    }

    pub fn label(self) -> &'static str {
        match self.state {
            DriverServiceState::Missing => "missing",
            DriverServiceState::Stopped => "stopped",
            DriverServiceState::StartPending => "start-pending",
            DriverServiceState::Running => "running",
            DriverServiceState::StopPending => "stop-pending",
            DriverServiceState::Other(_) => "unknown",
        }
    }
}

fn service_name() -> Vec<u16> {
    "com0com\0".encode_utf16().collect()
}

fn state_from_raw(raw: u32) -> DriverServiceState {
    match raw {
        SERVICE_STOPPED => DriverServiceState::Stopped,
        SERVICE_START_PENDING => DriverServiceState::StartPending,
        SERVICE_RUNNING => DriverServiceState::Running,
        SERVICE_STOP_PENDING => DriverServiceState::StopPending,
        other => DriverServiceState::Other(other),
    }
}

fn service_open_failure(error: u32) -> DriverServiceStatus {
    DriverServiceStatus {
        registered: error != ERROR_SERVICE_DOES_NOT_EXIST,
        state: DriverServiceState::Missing,
        win32_exit_code: error,
    }
}

/// Query the registered state of the com0com kernel service without starting or mutating it.
pub fn query_com0com_driver() -> DriverServiceStatus {
    let manager = unsafe { OpenSCManagerW(ptr::null(), ptr::null(), SC_MANAGER_CONNECT) };
    if manager.is_null() {
        return service_open_failure(unsafe { windows_sys::Win32::Foundation::GetLastError() });
    }
    let name = service_name();
    let service = unsafe { OpenServiceW(manager, name.as_ptr(), SERVICE_QUERY_STATUS) };
    if service.is_null() {
        let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        unsafe { CloseServiceHandle(manager) };
        return service_open_failure(error);
    }

    let mut status: SERVICE_STATUS = unsafe { std::mem::zeroed() };
    let queried = unsafe { QueryServiceStatus(service, &mut status) };
    let query_error = if queried == 0 {
        unsafe { windows_sys::Win32::Foundation::GetLastError() }
    } else {
        0
    };
    unsafe {
        CloseServiceHandle(service);
        CloseServiceHandle(manager);
    }
    if queried == 0 {
        return DriverServiceStatus {
            registered: true,
            state: DriverServiceState::Other(0),
            win32_exit_code: query_error,
        };
    }
    DriverServiceStatus {
        registered: true,
        state: state_from_raw(status.dwCurrentState),
        win32_exit_code: status.dwWin32ExitCode,
    }
}

pub fn is_com0com_driver_installed() -> bool {
    query_com0com_driver().registered
}

/// Best-effort start of the registered com0com kernel service before a privileged port operation.
///
/// A stopped driver is a normal state after the last pair is removed. Starting it explicitly is
/// cheap and observable; if SCM refuses (for example because the root PnP device is absent), the
/// caller still owns the decision to proceed with the restore/install path.
pub fn ensure_com0com_running(timeout: Duration) -> Result<DriverServiceStatus, String> {
    let manager = unsafe { OpenSCManagerW(ptr::null(), ptr::null(), SC_MANAGER_CONNECT) };
    if manager.is_null() {
        let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        return Err(format!("cannot open SCM to start com0com (Win32 {error})"));
    }
    let name = service_name();
    let service =
        unsafe { OpenServiceW(manager, name.as_ptr(), SERVICE_QUERY_STATUS | SERVICE_START) };
    if service.is_null() {
        let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        unsafe { CloseServiceHandle(manager) };
        return Err(format!(
            "cannot open com0com service to start it (Win32 {error})"
        ));
    }

    let mut status: SERVICE_STATUS = unsafe { std::mem::zeroed() };
    let mut queried = unsafe { QueryServiceStatus(service, &mut status) };
    if queried == 0 {
        let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        unsafe {
            CloseServiceHandle(service);
            CloseServiceHandle(manager);
        }
        return Err(format!("cannot query com0com service (Win32 {error})"));
    }

    let initial_state = state_from_raw(status.dwCurrentState);
    if initial_state != DriverServiceState::Running
        && initial_state != DriverServiceState::StartPending
    {
        let started = unsafe { StartServiceW(service, 0, ptr::null()) };
        let start_error = if started == 0 {
            unsafe { windows_sys::Win32::Foundation::GetLastError() }
        } else {
            0
        };
        if started == 0 && start_error != ERROR_SERVICE_ALREADY_RUNNING {
            let exit_code = status.dwWin32ExitCode;
            unsafe {
                CloseServiceHandle(service);
                CloseServiceHandle(manager);
            }
            return Err(format!(
                "start com0com failed (Win32 {start_error}; state={} exit={exit_code})",
                initial_state_label(initial_state)
            ));
        }
    }

    let deadline = Instant::now() + timeout;
    loop {
        queried = unsafe { QueryServiceStatus(service, &mut status) };
        if queried == 0 {
            let error = unsafe { windows_sys::Win32::Foundation::GetLastError() };
            unsafe {
                CloseServiceHandle(service);
                CloseServiceHandle(manager);
            }
            return Err(format!(
                "cannot query com0com service after start (Win32 {error})"
            ));
        }
        let state = state_from_raw(status.dwCurrentState);
        if state == DriverServiceState::Running {
            let result = DriverServiceStatus {
                registered: true,
                state,
                win32_exit_code: status.dwWin32ExitCode,
            };
            unsafe {
                CloseServiceHandle(service);
                CloseServiceHandle(manager);
            }
            return Ok(result);
        }
        if Instant::now() >= deadline {
            let exit_code = status.dwWin32ExitCode;
            unsafe {
                CloseServiceHandle(service);
                CloseServiceHandle(manager);
            }
            return Err(format!(
                "com0com did not reach running within {} ms (state={}, exit={exit_code})",
                timeout.as_millis(),
                initial_state_label(state)
            ));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn initial_state_label(state: DriverServiceState) -> &'static str {
    match state {
        DriverServiceState::Missing => "missing",
        DriverServiceState::Stopped => "stopped",
        DriverServiceState::StartPending => "start-pending",
        DriverServiceState::Running => "running",
        DriverServiceState::StopPending => "stop-pending",
        DriverServiceState::Other(_) => "unknown",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_state_mapping_is_explicit() {
        assert_eq!(state_from_raw(SERVICE_STOPPED), DriverServiceState::Stopped);
        assert_eq!(
            state_from_raw(SERVICE_START_PENDING),
            DriverServiceState::StartPending
        );
        assert_eq!(state_from_raw(SERVICE_RUNNING), DriverServiceState::Running);
        assert_eq!(
            state_from_raw(SERVICE_STOP_PENDING),
            DriverServiceState::StopPending
        );
        assert_eq!(state_from_raw(0xDEAD), DriverServiceState::Other(0xDEAD));
        assert_eq!(
            DriverServiceStatus {
                registered: true,
                state: DriverServiceState::Running,
                win32_exit_code: 0,
            }
            .label(),
            "running"
        );
        assert_eq!(
            DriverServiceStatus {
                registered: true,
                state: DriverServiceState::Stopped,
                win32_exit_code: 31,
            }
            .label(),
            "stopped"
        );
    }

    #[test]
    fn only_confirmed_service_absence_reports_unregistered() {
        let missing = service_open_failure(ERROR_SERVICE_DOES_NOT_EXIST);
        assert!(!missing.registered);
        assert_eq!(missing.state, DriverServiceState::Missing);
        assert_eq!(missing.win32_exit_code, ERROR_SERVICE_DOES_NOT_EXIST);
        assert!(!missing.could_not_verify());

        // Access denied / transient SCM failures must not be presented as a missing driver.
        for error in [5u32, 1722, 1726] {
            let unverified = service_open_failure(error);
            assert!(
                unverified.registered,
                "Win32 {error} must fail closed, not claim absence"
            );
            assert_eq!(unverified.state, DriverServiceState::Missing);
            assert_eq!(unverified.win32_exit_code, error);
            assert!(unverified.could_not_verify());
        }
    }
}
