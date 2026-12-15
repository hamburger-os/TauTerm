//! Windows 管理员 Local Shell 桥接。
//!
//! GUI 保持普通权限；当前可执行文件以隐藏 helper 模式通过 `runas` 启动，只承载一个
//! ConPTY。配置/命令与终端事件通过一对随机、逻辑单向命名管道的结构化帧传输，避免
//! 同步管道句柄上的阻塞读写互相等待。
//!
//! 提权边界（决策 11，详见 `docs/modules/LOCAL_SHELL.md`）：
//! - 管道 payload 只携带固定 Shell 类型、工作目录与环境变量；不接受任意 executable/args；
//! - 父进程在发送配置前核验两条管道的客户端就是 `ShellExecuteExW` 启动的 helper（PID 与
//!   当前 TauTerm 映像）；
//! - helper 在读取任何配置前核验两条管道的服务器是同一进程、不是自己、映像是同一个
//!   TauTerm 可执行文件；
//! - helper 依据 payload 中的 Shell 类型，只从受保护系统目录解析 Shell 并使用固定参数。

use super::driver::LocalShellDriver;
use super::elevated_policy::{
    self, ElevatedShellKind, ElevatedShellRejection, ProtectedShellRoots,
};
use super::error::LocalShellError;
use crate::session::DisconnectInfo;
use crate::transport::{BlockingByteStream, ReadStatus, StreamCloseMetadata, TransportError};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::{FromRawHandle, RawHandle};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use windows_sys::core::{GUID, PWSTR};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_CANCELLED, ERROR_PIPE_CONNECTED, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FILE_ATTRIBUTE_NORMAL, OPEN_EXISTING};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, GetNamedPipeServerProcessId,
    SetNamedPipeHandleState,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcessId, GetProcessId, OpenProcess, QueryFullProcessImageNameW, TerminateProcess,
    WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Shell::{
    FOLDERID_ProgramFiles, FOLDERID_System, SHGetKnownFolderPath, ShellExecuteExW,
    SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
};

const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
const PIPE_TYPE_BYTE: u32 = 0;
const PIPE_READMODE_BYTE: u32 = 0;
const PIPE_WAIT: u32 = 0;
const PIPE_NOWAIT: u32 = 1;
const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x0000_0008;
const ERROR_PIPE_LISTENING: u32 = 536;
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const WAIT_OBJECT_0: u32 = 0;
const FRAME_CONFIG: u8 = 1;
const FRAME_DATA: u8 = 2;
const FRAME_EXIT: u8 = 3;
const FRAME_ERROR: u8 = 4;
const FRAME_WRITE: u8 = 10;
const FRAME_RESIZE: u8 = 11;
const FRAME_SHUTDOWN: u8 = 12;
const MAX_FRAME: usize = 1024 * 1024;
const READ_TIMEOUT: Duration = Duration::from_millis(50);
const HELPER_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// 跨提权管道的唯一配置形状：固定 Shell 类型、工作目录、已校验的环境变量。
///
/// 这里刻意没有 `executable`/`args` 字段，并启用 `deny_unknown_fields`：旧格式或伪造
/// payload 若携带这些字段，会在反序列化阶段直接失败，而不是被静默忽略。
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HelperConfig {
    shell: ElevatedShellKind,
    cwd: PathBuf,
    #[serde(default)]
    env: Vec<super::LocalShellEnvVar>,
}

#[derive(Debug, Serialize, Deserialize)]
struct ResizeRequest {
    cols: u32,
    rows: u32,
}

enum ReaderEvent {
    Data(Vec<u8>),
    Exit(DisconnectInfo),
    Error(String),
}

/// Why launching or authenticating the elevated helper failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ElevatedSpawnError {
    /// The user dismissed the UAC elevation prompt.
    Cancelled,
    /// Any other helper startup/authentication failure; technical detail only.
    Failed(String),
}

pub struct ElevatedShellDriver {
    writer: Arc<Mutex<std::fs::File>>,
    reader_rx: mpsc::Receiver<ReaderEvent>,
    pending: VecDeque<u8>,
    running: Arc<AtomicBool>,
    exit: Arc<Mutex<Option<DisconnectInfo>>>,
    helper_process: HANDLE,
    shutdown_started: bool,
}

unsafe impl Send for ElevatedShellDriver {}

impl ElevatedShellDriver {
    /// 启动一个管理员 child。`shell` 必须是父进程已按白名单判定过的固定 Shell 类型；
    /// 可执行文件路径与参数由 helper 自己派生，不经过管道。
    pub fn spawn(
        shell: ElevatedShellKind,
        cwd: &Path,
        env: &[super::LocalShellEnvVar],
    ) -> Result<Self, ElevatedSpawnError> {
        let pipe_base = format!(
            r"\\.\pipe\TauTermElevatedShell-{}",
            uuid::Uuid::new_v4().simple()
        );
        // The handles are deliberately duplex-capable even though traffic is
        // logically one-way. SetNamedPipeHandleState needs write-attributes
        // access when switching PIPE_NOWAIT back to PIPE_WAIT after connect.
        let command_pipe = create_server_pipe(&format!("{pipe_base}-commands"), PIPE_ACCESS_DUPLEX)
            .map_err(|error| {
                ElevatedSpawnError::Failed(format!("create elevated command pipe failed: {error}"))
            })?;
        let event_pipe =
            match create_server_pipe(&format!("{pipe_base}-events"), PIPE_ACCESS_DUPLEX) {
                Ok(pipe) => pipe,
                Err(error) => {
                    unsafe { CloseHandle(command_pipe) };
                    return Err(ElevatedSpawnError::Failed(format!(
                        "create elevated event pipe failed: {error}"
                    )));
                }
            };

        let helper_process = match launch_helper(&pipe_base) {
            Ok(process) => process,
            Err(error) => {
                unsafe {
                    CloseHandle(command_pipe);
                    CloseHandle(event_pipe);
                }
                return Err(error);
            }
        };

        // 两条管道都连接后、发送任何配置之前，双向核验对端：两条管道的客户端 PID 必须
        // 等于 ShellExecuteEx 返回的 helper 进程 PID，且该进程仍在运行、映像仍是当前
        // TauTerm 可执行文件。任一条件失败都立即终止 helper，不向管道写入配置。
        if let Err(error) = wait_for_helper_connection(command_pipe, helper_process)
            .and_then(|_| wait_for_helper_connection(event_pipe, helper_process))
            .and_then(|_| authenticate_parent_pipes(command_pipe, event_pipe, helper_process))
        {
            unsafe {
                TerminateProcess(helper_process, 1);
                CloseHandle(helper_process);
                CloseHandle(command_pipe);
                CloseHandle(event_pipe);
            }
            return Err(ElevatedSpawnError::Failed(format!(
                "elevated helper authentication failed: {error}"
            )));
        }

        let mut writer = unsafe { std::fs::File::from_raw_handle(command_pipe as RawHandle) };
        let reader = unsafe { std::fs::File::from_raw_handle(event_pipe as RawHandle) };
        let config = HelperConfig {
            shell,
            cwd: cwd.to_path_buf(),
            env: env.to_vec(),
        };
        let payload = match serde_json::to_vec(&config) {
            Ok(payload) => payload,
            Err(error) => {
                unsafe {
                    TerminateProcess(helper_process, 1);
                    CloseHandle(helper_process);
                }
                return Err(ElevatedSpawnError::Failed(format!(
                    "serialize elevated shell configuration failed: {error}"
                )));
            }
        };
        if let Err(error) = write_frame(&mut writer, FRAME_CONFIG, &payload) {
            unsafe {
                TerminateProcess(helper_process, 1);
                CloseHandle(helper_process);
            }
            return Err(ElevatedSpawnError::Failed(format!(
                "send elevated shell configuration failed: {error}"
            )));
        }

        let writer = Arc::new(Mutex::new(writer));
        let (reader_tx, reader_rx) = mpsc::sync_channel(64);
        let running = Arc::new(AtomicBool::new(true));
        let running_reader = running.clone();
        let exit = Arc::new(Mutex::new(None));
        let exit_reader = exit.clone();
        std::thread::Builder::new()
            .name("elevated-shell-pipe-reader".into())
            .spawn(move || read_helper_frames(reader, reader_tx, running_reader, exit_reader))
            .map_err(|error| {
                ElevatedSpawnError::Failed(format!(
                    "start elevated shell reader thread failed: {error}"
                ))
            })?;

        Ok(Self {
            writer,
            reader_rx,
            pending: VecDeque::new(),
            running,
            exit,
            helper_process,
            shutdown_started: false,
        })
    }

    fn send(&self, kind: u8, payload: &[u8]) -> std::io::Result<()> {
        let mut writer = self
            .writer
            .lock()
            .map_err(|_| io_other("管理员 Shell 管道锁已损坏"))?;
        write_frame(&mut *writer, kind, payload)
    }

    fn shutdown_helper(&mut self) {
        if self.shutdown_started {
            return;
        }
        self.shutdown_started = true;
        let _ = self.send(FRAME_SHUTDOWN, &[]);
        if !self.helper_process.is_null() {
            let wait = unsafe { WaitForSingleObject(self.helper_process, 1000) };
            if wait != WAIT_OBJECT_0 {
                unsafe { TerminateProcess(self.helper_process, 1) };
            }
        }
        self.running.store(false, Ordering::SeqCst);
    }
}

fn create_server_pipe(name: &str, access: u32) -> std::io::Result<HANDLE> {
    let name = wide(name);
    let pipe = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            access,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            64 * 1024,
            64 * 1024,
            0,
            std::ptr::null(),
        )
    };
    if pipe == INVALID_HANDLE_VALUE {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(pipe)
    }
}

fn wait_for_helper_connection(pipe: HANDLE, helper_process: HANDLE) -> std::io::Result<()> {
    let deadline = std::time::Instant::now() + HELPER_CONNECT_TIMEOUT;
    loop {
        let connected = unsafe { ConnectNamedPipe(pipe, std::ptr::null_mut()) };
        if connected != 0 {
            break;
        }
        let error = unsafe { GetLastError() };
        if error == ERROR_PIPE_CONNECTED {
            break;
        }
        if error != ERROR_PIPE_LISTENING {
            return Err(std::io::Error::from_raw_os_error(error as i32));
        }
        if unsafe { WaitForSingleObject(helper_process, 0) } == WAIT_OBJECT_0 {
            return Err(io_other("管理员 Shell helper 在连接管道前退出"));
        }
        if std::time::Instant::now() >= deadline {
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "管理员 Shell helper 连接超时",
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    }

    let mode = PIPE_READMODE_BYTE | PIPE_WAIT;
    if unsafe { SetNamedPipeHandleState(pipe, &mode, std::ptr::null_mut(), std::ptr::null_mut()) }
        == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// 父进程侧管道认证：在两条管道都连接后、写入配置前调用。
///
/// 设计要点：
/// - helper PID 取自 `ShellExecuteExW` 返回的进程句柄，而不是命令行或 payload；
/// - 两条管道的 `GetNamedPipeClientProcessId` 都必须等于该 PID；
/// - 该句柄必须仍指向一个*存活的*进程（`WaitForSingleObject(..., 0)`）。存活进程的 PID
///   不会被复用，因此“客户端 PID == helper PID + helper 存活”唯一确定了 pipe 对端就是
///   我们启动的进程对象；
/// - 通过同一个进程句柄读取映像路径并与 `current_exe()` 规范化比较，既避免以 PID 重新
///   `OpenProcess` 在 UAC 下的访问问题，也直接证明对端映像是当前 TauTerm 可执行文件。
fn authenticate_parent_pipes(
    command_pipe: HANDLE,
    event_pipe: HANDLE,
    helper_process: HANDLE,
) -> std::io::Result<()> {
    if unsafe { WaitForSingleObject(helper_process, 0) } == WAIT_OBJECT_0 {
        return Err(io_other("管理员 Shell helper 在发送配置前已退出"));
    }
    let helper_pid = unsafe { GetProcessId(helper_process) };
    let current_pid = unsafe { GetCurrentProcessId() };
    if helper_pid == 0 || helper_pid == current_pid {
        return Err(io_other(format!(
            "管理员 Shell helper 进程标识无效 (helper PID {helper_pid}, 当前 PID {current_pid})"
        )));
    }
    let current_exe = std::env::current_exe().map_err(|error| {
        io_other(format!(
            "无法解析当前 TauTerm 可执行文件路径以认证管理员 Shell helper: {error}"
        ))
    })?;
    verify_helper_process_image(helper_process, &current_exe)?;
    for (label, pipe) in [("commands", command_pipe), ("events", event_pipe)] {
        let mut client_pid = 0u32;
        if unsafe { GetNamedPipeClientProcessId(pipe, &mut client_pid) } == 0 || client_pid == 0 {
            let code = unsafe { GetLastError() };
            return Err(io_other(format!(
                "无法读取管理员 Shell {label} 管道客户端 PID (Win32 {code})"
            )));
        }
        if client_pid != helper_pid {
            return Err(io_other(format!(
                "管理员 Shell {label} 管道客户端不是已启动的 helper (期望 PID {helper_pid}, 实际 PID {client_pid})"
            )));
        }
    }
    Ok(())
}

/// 校验 helper 进程句柄的映像就是当前 TauTerm 可执行文件（规范化后比较）。
fn verify_helper_process_image(helper_process: HANDLE, current_exe: &Path) -> std::io::Result<()> {
    let helper_image = process_image_path(helper_process)
        .map_err(|error| io_other(format!("无法读取管理员 Shell helper 映像路径: {error}")))?;
    if !elevated_policy::same_executable_path(&helper_image, current_exe) {
        return Err(io_other(format!(
            "管理员 Shell helper 映像不是当前 TauTerm 可执行文件: {}",
            helper_image.display()
        )));
    }
    Ok(())
}

/// 读取进程映像路径（Win32 路径格式）。失败时返回原始 OS 错误，由调用方 fail closed。
fn process_image_path(process: HANDLE) -> std::io::Result<PathBuf> {
    let mut buffer = vec![0u16; 32_768];
    let mut length = buffer.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut length) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(PathBuf::from(OsString::from_wide(
        &buffer[..length as usize],
    )))
}

impl Read for ElevatedShellDriver {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if !self.pending.is_empty() {
            return Ok(drain_pending(&mut self.pending, buf));
        }
        match self.reader_rx.recv_timeout(READ_TIMEOUT) {
            Ok(ReaderEvent::Data(data)) => {
                self.pending.extend(data);
                Ok(drain_pending(&mut self.pending, buf))
            }
            Ok(ReaderEvent::Exit(info)) => {
                if let Ok(mut slot) = self.exit.lock() {
                    *slot = Some(info);
                }
                self.running.store(false, Ordering::SeqCst);
                Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "管理员 Shell 已退出",
                ))
            }
            Ok(ReaderEvent::Error(error)) => Err(io_other(error)),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "管理员 Shell 读取超时",
            )),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(std::io::Error::new(
                std::io::ErrorKind::BrokenPipe,
                "管理员 Shell 管道已关闭",
            )),
        }
    }
}

impl Write for ElevatedShellDriver {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.send(FRAME_WRITE, buf)?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.writer
            .lock()
            .map_err(|_| io_other("管理员 Shell 管道锁已损坏"))?
            .flush()
    }
}

impl BlockingByteStream for ElevatedShellDriver {
    fn read(&mut self, buf: &mut [u8]) -> Result<ReadStatus, TransportError> {
        match Read::read(self, buf) {
            Ok(n) if n > 0 => Ok(ReadStatus::Data(n)),
            Ok(_) => Ok(ReadStatus::Idle),
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ) =>
            {
                Ok(ReadStatus::Idle)
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::UnexpectedEof
                ) =>
            {
                Ok(ReadStatus::Eof)
            }
            Err(error) => Err(TransportError::io("elevated_shell_read", error)),
        }
    }

    fn write_all(&mut self, data: &[u8]) -> Result<(), TransportError> {
        Write::write_all(self, data)
            .map_err(|error| TransportError::io("elevated_shell_write", error))
    }

    fn flush(&mut self) -> Result<(), TransportError> {
        Write::flush(self).map_err(|error| TransportError::io("elevated_shell_flush", error))
    }

    fn resize_terminal(&mut self, cols: u32, rows: u32) -> Result<(), TransportError> {
        let payload = serde_json::to_vec(&ResizeRequest { cols, rows }).map_err(|error| {
            TransportError::io("elevated_shell_resize", io_other(error.to_string()))
        })?;
        self.send(FRAME_RESIZE, &payload)
            .map_err(|error| TransportError::io("elevated_shell_resize", error))
    }

    fn supports_terminal_control(&self) -> bool {
        true
    }

    fn shutdown(&mut self) -> Result<(), TransportError> {
        self.shutdown_helper();
        Ok(())
    }

    fn close_metadata(&self) -> StreamCloseMetadata {
        self.exit
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
            .map(|info| StreamCloseMetadata {
                exit_code: info.exit_code,
                signal: None,
            })
            .unwrap_or_default()
    }
}

impl Drop for ElevatedShellDriver {
    fn drop(&mut self) {
        self.shutdown_helper();
        if !self.helper_process.is_null() {
            unsafe { CloseHandle(self.helper_process) };
            self.helper_process = std::ptr::null_mut();
        }
    }
}

/// 在 `main` 启动 Tauri 前调用。返回 true 表示当前进程已作为 helper 处理完毕。
pub fn maybe_run_helper() -> bool {
    let mut args = std::env::args_os();
    let _exe = args.next();
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--tauterm-elevated-shell-helper")) {
        return false;
    }
    let result = args
        .next()
        .ok_or_else(|| "缺少管理员 Shell 管道名".to_string())
        .and_then(|pipe| run_helper(&pipe.to_string_lossy()).map_err(|error| error.to_string()));
    if let Err(error) = result {
        log::error!("管理员 Shell helper 失败: {error}");
    }
    true
}

fn run_helper(pipe_base: &str) -> std::io::Result<()> {
    let command_handle = open_helper_pipe(&format!("{pipe_base}-commands"), GENERIC_READ)?;
    let event_handle = match open_helper_pipe(&format!("{pipe_base}-events"), GENERIC_WRITE) {
        Ok(handle) => handle,
        Err(error) => {
            unsafe { CloseHandle(command_handle) };
            return Err(error);
        }
    };
    // Authenticate the pipe pair before reading any config bytes: this process is elevated
    // and must not act on configuration from a server that is not another live instance of
    // the same TauTerm executable. Both pipes must belong to the same server process, the
    // server must not be this helper itself, and its image must equal our own executable.
    if let Err(error) = authenticate_helper_pipes(command_handle, event_handle) {
        unsafe {
            CloseHandle(command_handle);
            CloseHandle(event_handle);
        }
        return Err(error);
    }
    let mut command_pipe = unsafe { std::fs::File::from_raw_handle(command_handle as RawHandle) };
    let mut event_pipe = unsafe { std::fs::File::from_raw_handle(event_handle as RawHandle) };
    let (kind, payload) = read_frame(&mut command_pipe)?;
    if kind != FRAME_CONFIG {
        return Err(io_other("管理员 Shell helper 收到无效握手"));
    }
    let config: HelperConfig = serde_json::from_slice(&payload)
        .map_err(|error| io_other(format!("管理员 Shell 配置无效: {error}")))?;
    validate_helper_config(&config)?;

    // The executable and argv never come from the pipe. Re-resolve the fixed shell from
    // protected system directories and use only the compile-time fixed argument list.
    let roots = trusted_shell_roots()?;
    let executable = elevated_policy::resolve_protected_shell(config.shell, &roots)
        .map_err(|reason| io_other(format!("管理员 Shell helper 拒绝启动: {reason}")))?;
    let fixed_args: Vec<String> = config
        .shell
        .fixed_args()
        .iter()
        .map(|arg| (*arg).to_string())
        .collect();
    let mut shell = LocalShellDriver::spawn(
        &executable.to_string_lossy(),
        &fixed_args,
        &config.cwd,
        &config.env,
    )
    .map_err(|error| io_other(error.to_string()))?;
    let (command_tx, command_rx) = mpsc::sync_channel(64);
    std::thread::Builder::new()
        .name("elevated-shell-command-reader".into())
        .spawn(move || {
            while let Ok(frame) = read_frame(&mut command_pipe) {
                if command_tx.send(frame).is_err() {
                    break;
                }
            }
        })?;

    let mut buffer = [0u8; 8192];
    loop {
        while let Ok((kind, payload)) = command_rx.try_recv() {
            match kind {
                FRAME_WRITE => {
                    std::io::Write::write_all(&mut shell, &payload)?;
                    std::io::Write::flush(&mut shell)?;
                }
                FRAME_RESIZE => {
                    let resize: ResizeRequest = serde_json::from_slice(&payload)
                        .map_err(|error| io_other(error.to_string()))?;
                    BlockingByteStream::resize_terminal(&mut shell, resize.cols, resize.rows)
                        .map_err(|error| io_other(error.to_string()))?;
                }
                FRAME_SHUTDOWN => {
                    let _ = BlockingByteStream::shutdown(&mut shell);
                    return Ok(());
                }
                _ => return Err(io_other("管理员 Shell helper 收到未知命令")),
            }
        }

        match std::io::Read::read(&mut shell, &mut buffer) {
            Ok(0) => {}
            Ok(count) => write_frame(&mut event_pipe, FRAME_DATA, &buffer[..count])?,
            Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {}
            Err(error) => {
                let metadata = BlockingByteStream::close_metadata(&shell);
                let info = metadata
                    .exit_code
                    .map(|code| DisconnectInfo::process_exited(code, metadata.signal.as_deref()))
                    .unwrap_or_else(|| DisconnectInfo::io_error(error.to_string()));
                let payload = serde_json::to_vec(&info)
                    .map_err(|serialize_error| io_other(serialize_error.to_string()))?;
                write_frame(&mut event_pipe, FRAME_EXIT, &payload)?;
                return Ok(());
            }
        }
    }
}

fn validate_helper_config(config: &HelperConfig) -> std::io::Result<()> {
    // Re-check the environment and working directory at the privilege boundary: the parent
    // validates them too, but the elevated helper must not trust the pipe payload it
    // deserialized. Bounds are identical to the parent's (`MAX_ENV_*`, `MAX_CWD_LENGTH`).
    if config.env.len() > super::MAX_ENV_VARS {
        return Err(io_other(
            "管理员 Shell helper 配置校验失败: 环境变量数量超过上限",
        ));
    }
    for entry in &config.env {
        if entry.key.is_empty()
            || entry.key.len() > super::MAX_ENV_VAR_LENGTH
            || !entry
                .key
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
        {
            return Err(io_other(
                "管理员 Shell helper 配置校验失败: 环境变量名称无效",
            ));
        }
        if entry.value.contains('\0') || entry.value.len() > super::MAX_ENV_VAR_LENGTH {
            return Err(io_other("管理员 Shell helper 配置校验失败: 环境变量值无效"));
        }
    }
    if config.cwd.as_os_str().is_empty()
        || !config.cwd.is_absolute()
        || config.cwd.as_os_str().len() > super::MAX_CWD_LENGTH
        || !config.cwd.is_dir()
    {
        return Err(io_other(
            "管理员 Shell helper 配置校验失败: 工作目录无效或超出长度上限",
        ));
    }
    Ok(())
}

fn open_helper_pipe(name: &str, access: u32) -> std::io::Result<HANDLE> {
    let name = wide(name);
    let handle = unsafe {
        CreateFileW(
            name.as_ptr(),
            access,
            0,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(handle)
    }
}

/// helper 侧管道认证：读取任何配置之前核验管道服务器。
///
/// - 两条管道的 `GetNamedPipeServerProcessId` 都必须成功且相等；
/// - 服务器 PID 不得等于 helper 自身 PID（"同一个可执行文件"不是"同一个进程"）；
/// - 以 `PROCESS_QUERY_LIMITED_INFORMATION` 打开服务器进程并读取映像路径，规范化后必须
///   与 helper 自己的 `current_exe()` 指向同一个 TauTerm 可执行文件。
fn authenticate_helper_pipes(command_pipe: HANDLE, event_pipe: HANDLE) -> std::io::Result<()> {
    let own_pid = unsafe { GetCurrentProcessId() };
    let own_image = std::env::current_exe().map_err(|error| {
        io_other(format!(
            "无法解析管理员 Shell helper 自身可执行文件路径: {error}"
        ))
    })?;
    let command_server = pipe_server_pid(command_pipe, "commands")?;
    let event_server = pipe_server_pid(event_pipe, "events")?;
    if command_server != event_server {
        return Err(io_other(format!(
            "管理员 Shell 两条管道的服务器 PID 不一致 (commands={command_server}, events={event_server})"
        )));
    }
    if command_server == own_pid {
        return Err(io_other("管理员 Shell helper 拒绝以自身进程作为管道服务器"));
    }
    let server_process =
        unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, command_server) };
    if server_process.is_null() {
        let code = unsafe { GetLastError() };
        return Err(io_other(format!(
            "无法打开管理员 Shell 管道服务器进程 PID {command_server} (Win32 {code})"
        )));
    }
    let server_image = process_image_path(server_process);
    unsafe { CloseHandle(server_process) };
    let server_image = server_image.map_err(|error| {
        io_other(format!(
            "无法读取管理员 Shell 管道服务器映像路径 (PID {command_server}): {error}"
        ))
    })?;
    if !elevated_policy::same_executable_path(&server_image, &own_image) {
        return Err(io_other(format!(
            "管理员 Shell 管道服务器不是同一个 TauTerm 可执行文件 (PID {command_server}): {}",
            server_image.display()
        )));
    }
    Ok(())
}

fn pipe_server_pid(pipe: HANDLE, label: &str) -> std::io::Result<u32> {
    let mut server_pid = 0u32;
    if unsafe { GetNamedPipeServerProcessId(pipe, &mut server_pid) } == 0 || server_pid == 0 {
        let code = unsafe { GetLastError() };
        return Err(io_other(format!(
            "无法确认管理员 Shell {label} 管道服务器 PID (Win32 {code})"
        )));
    }
    Ok(server_pid)
}

/// 解析受保护系统目录（`FOLDERID_System` / `FOLDERID_ProgramFiles`），不使用可被用户
/// 环境覆盖的 `%SystemRoot%` / `%ProgramFiles%` 环境变量。
fn trusted_shell_roots() -> std::io::Result<ProtectedShellRoots> {
    let system_dir = known_folder(&FOLDERID_System)?;
    let program_files = known_folder(&FOLDERID_ProgramFiles)?;
    if !system_dir.is_absolute() || !program_files.is_absolute() {
        return Err(io_other("受保护系统目录不是绝对路径"));
    }
    Ok(ProtectedShellRoots {
        system_dir,
        program_files,
    })
}

fn known_folder(id: &GUID) -> std::io::Result<PathBuf> {
    unsafe {
        let mut raw: PWSTR = std::ptr::null_mut();
        let result = SHGetKnownFolderPath(id, 0, std::ptr::null_mut(), &mut raw);
        if result != 0 || raw.is_null() {
            if !raw.is_null() {
                CoTaskMemFree(raw.cast());
            }
            return Err(io_other(format!(
                "无法解析 Windows 已知文件夹 (HRESULT {result:#x})"
            )));
        }
        let mut len = 0usize;
        while *raw.add(len) != 0 {
            len += 1;
        }
        let path = PathBuf::from(OsString::from_wide(std::slice::from_raw_parts(raw, len)));
        CoTaskMemFree(raw.cast());
        Ok(path)
    }
}

/// 父进程侧提权白名单判定。仅当配置是内置 native 预设、无任何参数，且规范化后的可执行
/// 文件等于受保护系统目录里的白名单 Shell 时返回固定 Shell 类型；拒绝原因携带稳定错误码，
/// 前端据此选择本地化文案。
pub(super) fn classify_shell_config(
    shell_kind: &str,
    executable: &Path,
    resolved_args: &[String],
) -> Result<ElevatedShellKind, LocalShellError> {
    // Cheap, Win32-independent rejections first so unsupported presets always get the
    // policy message even if known-folder resolution were unavailable.
    if shell_kind != "native" {
        return Err(ElevatedShellRejection::UnsupportedKind.into());
    }
    if !resolved_args.is_empty() {
        return Err(ElevatedShellRejection::ArgumentsNotAllowed.into());
    }
    let roots = trusted_shell_roots().map_err(|error| {
        LocalShellError::new(
            "localshell_elevation_failed",
            format!("unable to resolve protected shell roots: {error}"),
        )
    })?;
    elevated_policy::classify_elevated_shell(shell_kind, executable, resolved_args, &roots)
        .map_err(LocalShellError::from)
}

fn launch_helper(pipe_name: &str) -> Result<HANDLE, ElevatedSpawnError> {
    let executable = std::env::current_exe().map_err(|error| {
        ElevatedSpawnError::Failed(format!("resolve current executable failed: {error}"))
    })?;
    let verb = wide("runas");
    let file = wide(&executable.to_string_lossy());
    let params = wide(&format!(
        "--tauterm-elevated-shell-helper \"{}\"",
        pipe_name
    ));
    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_NOCLOSEPROCESS;
    info.lpVerb = verb.as_ptr();
    info.lpFile = file.as_ptr();
    info.lpParameters = params.as_ptr();
    info.nShow = 0;
    if unsafe { ShellExecuteExW(&mut info) } == 0 {
        let error = unsafe { GetLastError() };
        if error == ERROR_CANCELLED {
            return Err(ElevatedSpawnError::Cancelled);
        }
        return Err(ElevatedSpawnError::Failed(format!(
            "elevated helper launch failed (Win32 {error})"
        )));
    }
    if info.hProcess.is_null() {
        return Err(ElevatedSpawnError::Failed(
            "elevated helper did not return a process handle".into(),
        ));
    }
    Ok(info.hProcess)
}

fn read_helper_frames(
    mut reader: std::fs::File,
    tx: mpsc::SyncSender<ReaderEvent>,
    running: Arc<AtomicBool>,
    exit: Arc<Mutex<Option<DisconnectInfo>>>,
) {
    loop {
        match read_frame(&mut reader) {
            Ok((FRAME_DATA, payload)) => {
                if tx.send(ReaderEvent::Data(payload)).is_err() {
                    break;
                }
            }
            Ok((FRAME_EXIT, payload)) => {
                let info = serde_json::from_slice::<DisconnectInfo>(&payload)
                    .unwrap_or_else(|error| DisconnectInfo::io_error(error.to_string()));
                if let Ok(mut slot) = exit.lock() {
                    *slot = Some(info.clone());
                }
                let _ = tx.send(ReaderEvent::Exit(info));
                break;
            }
            Ok((FRAME_ERROR, payload)) => {
                let _ = tx.send(ReaderEvent::Error(String::from_utf8_lossy(&payload).into()));
                break;
            }
            Ok(_) => {
                let _ = tx.send(ReaderEvent::Error("管理员 Shell 管道帧无效".into()));
                break;
            }
            Err(error) => {
                let _ = tx.send(ReaderEvent::Error(error.to_string()));
                break;
            }
        }
    }
    running.store(false, Ordering::SeqCst);
}

fn write_frame(writer: &mut impl Write, kind: u8, payload: &[u8]) -> std::io::Result<()> {
    if payload.len() > MAX_FRAME {
        return Err(io_other("管理员 Shell 管道帧过大"));
    }
    writer.write_all(&[kind])?;
    writer.write_all(&(payload.len() as u32).to_le_bytes())?;
    writer.write_all(payload)?;
    writer.flush()
}

fn read_frame(reader: &mut impl Read) -> std::io::Result<(u8, Vec<u8>)> {
    let mut kind = [0u8; 1];
    let mut len = [0u8; 4];
    reader.read_exact(&mut kind)?;
    reader.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(io_other("管理员 Shell 管道帧过大"));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload)?;
    Ok((kind[0], payload))
}

fn drain_pending(pending: &mut VecDeque<u8>, buf: &mut [u8]) -> usize {
    let count = pending.len().min(buf.len());
    for slot in &mut buf[..count] {
        *slot = pending.pop_front().expect("pending length checked");
    }
    count
}

fn wide(value: &str) -> Vec<u16> {
    std::ffi::OsStr::new(value)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn io_other(message: impl Into<String>) -> std::io::Error {
    std::io::Error::other(message.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::local_shell::LocalShellEnvVar;
    use std::os::windows::io::AsRawHandle;
    use std::process::Stdio;

    const TEST_MODE_ENV: &str = "TAUTERM_LOCAL_SHELL_ELEVATED_TEST_MODE";
    const TEST_PIPE_ENV: &str = "TAUTERM_LOCAL_SHELL_ELEVATED_TEST_PIPE";
    const TEST_READY_ENV: &str = "TAUTERM_LOCAL_SHELL_ELEVATED_TEST_READY";

    fn fixture_config(cwd: PathBuf, env: Vec<LocalShellEnvVar>) -> HelperConfig {
        HelperConfig {
            shell: ElevatedShellKind::Cmd,
            cwd,
            env,
        }
    }

    fn surgical_env_var(key: &str, value: &str) -> LocalShellEnvVar {
        LocalShellEnvVar {
            key: key.into(),
            value: value.into(),
        }
    }

    #[test]
    fn framed_pipe_protocol_round_trips_binary_payloads() {
        let mut bytes = Vec::new();
        write_frame(&mut bytes, FRAME_WRITE, &[0, 1, 2, 255]).unwrap();
        let (kind, payload) = read_frame(&mut std::io::Cursor::new(bytes)).unwrap();
        assert_eq!(kind, FRAME_WRITE);
        assert_eq!(payload, [0, 1, 2, 255]);
    }

    #[test]
    fn helper_rejects_legacy_executable_and_arguments_payload_fields() {
        let cwd = serde_json::to_string(&std::env::current_dir().unwrap()).unwrap();
        // Old-format payloads (and any attempt to smuggle an executable or argv through the
        // pipe) must fail deserialization instead of having those fields ignored.
        let rejected = [
            format!(
                r#"{{"shell":"cmd","executable":"C:\\Windows\\System32\\cmd.exe","cwd":{cwd}}}"#
            ),
            format!(r#"{{"shell":"cmd","args":["/C","whoami"],"cwd":{cwd}}}"#),
            format!(r#"{{"shell":"cmd","args":[],"executable":null,"cwd":{cwd}}}"#),
            format!(r#"{{"shell":"cmd","cwd":{cwd},"env":[],"unexpected":1}}"#),
            format!(r#"{{"shell":"bash","cwd":{cwd}}}"#),
            format!(r#"{{"shell":"C:\\Windows\\System32\\cmd.exe","cwd":{cwd}}}"#),
            // Missing required fields / wrong types.
            format!(r#"{{"cwd":{cwd}}}"#),
            r#"{"shell":"cmd"}"#.to_string(),
            r#"{"shell":"cmd","cwd":42}"#.to_string(),
        ];
        for payload in rejected {
            assert!(
                serde_json::from_str::<HelperConfig>(&payload).is_err(),
                "helper must reject payload: {payload}"
            );
        }

        let accepted = format!(r#"{{"shell":"cmd","cwd":{cwd},"env":[]}}"#);
        let config: HelperConfig = serde_json::from_str(&accepted).expect("minimal payload");
        assert_eq!(config.shell, ElevatedShellKind::Cmd);
        assert!(validate_helper_config(&config).is_ok());
    }

    #[test]
    fn helper_rejects_invalid_environment_and_working_directory() {
        let cwd = std::env::current_dir().unwrap();
        assert!(validate_helper_config(&fixture_config(cwd.clone(), vec![])).is_ok());

        // Environment: count, name alphabet, NUL, and length bounds stay enforced at the
        // privilege boundary exactly as the parent config validation does.
        let too_many = vec![surgical_env_var("K", ""); super::super::MAX_ENV_VARS + 1];
        assert!(validate_helper_config(&fixture_config(cwd.clone(), too_many)).is_err());
        let max_count = vec![surgical_env_var("K", ""); super::super::MAX_ENV_VARS];
        assert!(validate_helper_config(&fixture_config(cwd.clone(), max_count)).is_ok());
        let too_long_value = "v".repeat(super::super::MAX_ENV_VAR_LENGTH + 1);
        for invalid in [
            vec![surgical_env_var("", "value")],
            vec![surgical_env_var("BAD-NAME", "value")],
            vec![surgical_env_var("BAD NAME", "value")],
            vec![surgical_env_var("КЛЮЧ", "value")],
            vec![surgical_env_var("K", "bad\0value")],
            vec![surgical_env_var("K", &too_long_value)],
            vec![surgical_env_var(
                &"K".repeat(super::super::MAX_ENV_VAR_LENGTH + 1),
                "v",
            )],
        ] {
            assert!(validate_helper_config(&fixture_config(cwd.clone(), invalid)).is_err());
        }

        // Working directory: must be an existing absolute directory within the size bound.
        for invalid_cwd in [
            PathBuf::new(),
            PathBuf::from("relative-working-directory"),
            cwd.join("definitely-missing-directory-for-elevated-shell-test"),
            cwd.join("x".repeat(super::super::MAX_CWD_LENGTH)),
        ] {
            assert!(
                validate_helper_config(&fixture_config(invalid_cwd.clone(), vec![])).is_err(),
                "invalid cwd was accepted: {}",
                invalid_cwd.display()
            );
        }
        // The boundary itself is allowed.
        let at_limit =
            cwd.join("x".repeat(super::super::MAX_CWD_LENGTH - cwd.as_os_str().len() - 1));
        assert_eq!(at_limit.as_os_str().len(), super::super::MAX_CWD_LENGTH);
        assert!(validate_helper_config(&fixture_config(at_limit, vec![])).is_err());
    }

    #[test]
    fn production_one_way_pipes_switch_back_to_blocking_after_connect() {
        for (suffix, server_access, client_access) in [
            ("commands", PIPE_ACCESS_DUPLEX, GENERIC_READ),
            ("events", PIPE_ACCESS_DUPLEX, GENERIC_WRITE),
        ] {
            let pipe_name = format!(
                r"\\.\pipe\TauTermElevatedShellModeTest-{}-{suffix}",
                uuid::Uuid::new_v4().simple()
            );
            let server = create_server_pipe(&pipe_name, server_access).unwrap();
            let client_name = pipe_name.clone();
            let (client_tx, client_rx) = mpsc::sync_channel(1);
            std::thread::spawn(move || {
                let client = open_helper_pipe(&client_name, client_access);
                let _ = client_tx.send(client.map(|handle| handle as usize));
            });

            let result = wait_for_helper_connection(server, unsafe {
                windows_sys::Win32::System::Threading::GetCurrentProcess()
            });
            let client = client_rx
                .recv_timeout(Duration::from_secs(1))
                .expect("test client did not report")
                .expect("test client did not connect") as HANDLE;
            assert_ne!(client, INVALID_HANDLE_VALUE);
            unsafe {
                CloseHandle(client);
                CloseHandle(server);
            }
            result.expect("production pipe must become blocking without access denied");
        }
    }

    #[test]
    fn real_protected_roots_accept_installed_system_shells_only() {
        let roots = trusted_shell_roots().expect("Windows known folders must resolve");
        assert!(roots.system_dir.is_absolute());
        assert!(roots.program_files.is_absolute());
        for kind in [ElevatedShellKind::Cmd, ElevatedShellKind::WindowsPowerShell] {
            let resolved =
                elevated_policy::resolve_protected_shell(kind, &roots).unwrap_or_else(|error| {
                    panic!("{kind:?} must resolve from its protected system location: {error}")
                });
            assert_eq!(
                elevated_policy::classify_elevated_shell("native", &resolved, &[], &roots),
                Ok(kind)
            );
            // The protected executable must sit below its known-folder root after resolution.
            let root = match kind {
                ElevatedShellKind::Cmd | ElevatedShellKind::WindowsPowerShell => {
                    std::fs::canonicalize(&roots.system_dir).unwrap()
                }
                ElevatedShellKind::PowerShell7 => {
                    std::fs::canonicalize(&roots.program_files).unwrap()
                }
            };
            assert!(resolved.starts_with(root), "{}", resolved.display());
        }

        // PowerShell 7 qualifies only when the protected Program Files installation exists.
        let literal = ElevatedShellKind::PowerShell7.trusted_path(&roots);
        let classification =
            elevated_policy::classify_elevated_shell("native", &literal, &[], &roots);
        if literal.is_file() {
            assert_eq!(classification, Ok(ElevatedShellKind::PowerShell7));
        } else {
            assert!(classification.is_err());
        }

        // A store execution alias or any user-writable same-named executable must not qualify.
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let store_alias = PathBuf::from(local)
                .join("Microsoft")
                .join("WindowsApps")
                .join("pwsh.exe");
            if store_alias.is_file() {
                assert!(
                    elevated_policy::classify_elevated_shell("native", &store_alias, &[], &roots)
                        .is_err(),
                    "store/user alias {} must not be treated as the protected PowerShell 7 installation",
                    store_alias.display()
                );
            }
        }
    }

    #[test]
    fn parent_elevated_access_accepts_only_whitelisted_shells_without_arguments() {
        use super::super::{elevated_access, LocalShellConfig, ResolvedLocalShellConfig};

        let roots = trusted_shell_roots().expect("Windows known folders must resolve");
        let resolved = |executable: PathBuf, args: Vec<String>| ResolvedLocalShellConfig {
            executable,
            args,
            cwd: std::env::current_dir().unwrap(),
            env: vec![],
            label: "test-shell".into(),
            wsl_cwd_probe: None,
        };
        let config = |shell_kind: &str, executable: &Path, args: Vec<String>| LocalShellConfig {
            shell_mode: "path".into(),
            executable: executable.to_string_lossy().to_string(),
            args,
            shell_kind: shell_kind.into(),
            ..Default::default()
        };
        let rejected_error = |access: elevated_policy::ElevatedAccess| match access {
            elevated_policy::ElevatedAccess::Rejected(error) => error,
            other => panic!("expected allowlist rejection, got {other:?}"),
        };

        // Installed protected shells pass the parent-side check (well before UAC).
        let cmd = ElevatedShellKind::Cmd.trusted_path(&roots);
        assert_eq!(
            elevated_access(
                &config("native", &cmd, vec![]),
                &resolved(cmd.clone(), vec![])
            ),
            elevated_policy::ElevatedAccess::Allowed(ElevatedShellKind::Cmd)
        );
        let powershell = ElevatedShellKind::WindowsPowerShell.trusted_path(&roots);
        assert_eq!(
            elevated_access(
                &config("native", &powershell, vec![]),
                &resolved(powershell.clone(), vec![])
            ),
            elevated_policy::ElevatedAccess::Allowed(ElevatedShellKind::WindowsPowerShell)
        );

        // Any custom argument (even a harmless-looking one) is rejected with the stable
        // arguments code, never forwarded to the elevated helper.
        let with_args = vec!["-NoLogo".to_string()];
        let arguments_rejection = rejected_error(elevated_access(
            &config("native", &cmd, with_args.clone()),
            &resolved(cmd.clone(), with_args),
        ));
        assert_eq!(arguments_rejection.code, "localshell_args_unsupported");
        assert!(arguments_rejection
            .detail
            .contains("does not accept custom startup arguments"));

        // Custom kinds are rejected with the allowlist code.
        let rejection = rejected_error(elevated_access(
            &config("custom", &cmd, vec![]),
            &resolved(cmd.clone(), vec![]),
        ));
        assert_eq!(rejection.code, "localshell_shell_unsupported");
        assert!(rejection.detail.contains("built-in native preset"));

        // A user-writable same-named executable is rejected with the same unsupported-shell
        // code; the helper would also refuse to run it because it derives its own path.
        let user_dir = tempfile::tempdir().unwrap();
        let user_cmd = user_dir.path().join("cmd.exe");
        std::fs::write(&user_cmd, b"not really cmd").unwrap();
        let location_rejection = rejected_error(elevated_access(
            &config("native", &user_cmd, vec![]),
            &resolved(user_cmd.clone(), vec![]),
        ));
        assert_eq!(location_rejection.code, "localshell_shell_unsupported");
        assert!(location_rejection
            .detail
            .contains("not a trusted system installation"));

        // WSL never enters the Windows elevation path even if a config claimed the kind.
        let wsl_config = LocalShellConfig {
            shell_kind: "wsl".into(),
            ..Default::default()
        };
        let wsl_resolved = ResolvedLocalShellConfig {
            executable: cmd.clone(),
            args: vec![],
            cwd: std::env::current_dir().unwrap(),
            env: vec![],
            label: "wsl".into(),
            wsl_cwd_probe: None,
        };
        assert_eq!(
            elevated_access(&wsl_config, &wsl_resolved),
            elevated_policy::ElevatedAccess::Unavailable
        );
    }

    #[test]
    fn helper_rejects_its_own_process_as_pipe_server() {
        let pipe_base = format!(
            r"\\.\pipe\TauTermElevatedShellSelfServerTest-{}",
            uuid::Uuid::new_v4().simple()
        );
        let command_pipe =
            create_server_pipe(&format!("{pipe_base}-commands"), PIPE_ACCESS_DUPLEX).unwrap();
        let event_pipe =
            create_server_pipe(&format!("{pipe_base}-events"), PIPE_ACCESS_DUPLEX).unwrap();
        let (helper_done_tx, helper_done_rx) = mpsc::sync_channel(1);
        let helper_pipe_name = pipe_base.clone();
        std::thread::spawn(move || {
            let result = run_helper(&helper_pipe_name);
            let _ = helper_done_tx.send(result.map_err(|error| error.to_string()));
        });
        let self_process = unsafe { windows_sys::Win32::System::Threading::GetCurrentProcess() };
        // The helper rejects the pair and closes its handles immediately, so the server-side
        // connect loop may legitimately observe the pipe closing; only the helper's error is
        // asserted here.
        let _ = wait_for_helper_connection(command_pipe, self_process);
        let _ = wait_for_helper_connection(event_pipe, self_process);
        let helper_result = helper_done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("helper did not reject the same-process pipe server promptly");
        unsafe {
            CloseHandle(command_pipe);
            CloseHandle(event_pipe);
        }
        let error = helper_result.expect_err("helper must reject a pipe server in its own process");
        assert!(
            error.contains("自身进程"),
            "unexpected helper rejection error: {error}"
        );
    }

    fn test_selector(test_fn: &str) -> String {
        let module = module_path!();
        let relative = module
            .split_once("::")
            .map(|(_, rest)| rest)
            .unwrap_or(module);
        format!("{relative}::{test_fn}")
    }

    fn spawn_test_child(
        test_fn: &str,
        mode: &str,
        pipe_base: &str,
        ready: Option<&Path>,
    ) -> std::process::Child {
        let executable = std::env::current_exe().expect("current test executable");
        let mut command = crate::kernel::process::hidden_command(executable);
        command
            .args([
                "--exact",
                &test_selector(test_fn),
                "--nocapture",
                "--test-threads=1",
            ])
            .env(TEST_MODE_ENV, mode)
            .env(TEST_PIPE_ENV, pipe_base)
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit());
        if let Some(ready) = ready {
            command.env(TEST_READY_ENV, ready);
        }
        command.spawn().expect("spawn test child process")
    }

    fn raw_handle(child: &std::process::Child) -> HANDLE {
        child.as_raw_handle()
    }

    /// Child-process role dispatcher for tests that need a second process with the same
    /// image (a same-binary pipe peer with a different PID).
    fn dispatch_child_role() -> bool {
        let mode = match std::env::var(TEST_MODE_ENV) {
            Ok(mode) => mode,
            Err(_) => return false,
        };
        let pipe = std::env::var(TEST_PIPE_ENV).expect("child test role requires a pipe base");
        match mode.as_str() {
            "helper_server" => run_test_helper_server(&pipe),
            "pipe_client" => run_test_pipe_client(&pipe),
            "sleep" => std::thread::sleep(Duration::from_secs(15)),
            other => panic!("unknown child test role: {other}"),
        }
        true
    }

    /// A separate test process that connects as the pipe client and holds both handles open
    /// while the parent test authenticates the pair.
    fn run_test_pipe_client(pipe_base: &str) {
        let command_handle = open_helper_pipe(&format!("{pipe_base}-commands"), GENERIC_READ)
            .expect("client command pipe");
        let event_handle = open_helper_pipe(&format!("{pipe_base}-events"), GENERIC_WRITE)
            .expect("client event pipe");
        std::thread::sleep(Duration::from_secs(15));
        unsafe {
            CloseHandle(command_handle);
            CloseHandle(event_handle);
        }
    }

    /// A separate test process acting as the GUI pipe server: it creates the pair, sends the
    /// fixed-shell config, drives one prompt round-trip and expects the helper to stop on the
    /// first shutdown frame. Running as a separate process is what makes the helper's
    /// server-PID / same-binary checks exercisable without any test-only bypass.
    fn run_test_helper_server(pipe_base: &str) {
        let ready =
            std::env::var_os(TEST_READY_ENV).expect("helper server role requires a ready file");
        let command_pipe = create_server_pipe(&format!("{pipe_base}-commands"), PIPE_ACCESS_DUPLEX)
            .expect("create command pipe");
        let event_pipe = create_server_pipe(&format!("{pipe_base}-events"), PIPE_ACCESS_DUPLEX)
            .expect("create event pipe");
        std::fs::write(&ready, b"ready").expect("signal pipe readiness");
        let self_process = unsafe { windows_sys::Win32::System::Threading::GetCurrentProcess() };
        wait_for_helper_connection(command_pipe, self_process).expect("accept command pipe");
        wait_for_helper_connection(event_pipe, self_process).expect("accept event pipe");
        let mut command_server =
            unsafe { std::fs::File::from_raw_handle(command_pipe as RawHandle) };
        let mut event_server = unsafe { std::fs::File::from_raw_handle(event_pipe as RawHandle) };

        let config = HelperConfig {
            shell: ElevatedShellKind::Cmd,
            cwd: std::env::current_dir().expect("current directory"),
            env: vec![surgical_env_var("TAUTERM_ELEVATED_TEST", "1")],
        };
        write_frame(
            &mut command_server,
            FRAME_CONFIG,
            &serde_json::to_vec(&config).unwrap(),
        )
        .expect("send helper config");

        let (frame_tx, frame_rx) = mpsc::sync_channel(32);
        std::thread::spawn(move || {
            while let Ok(frame) = read_frame(&mut event_server) {
                if frame_tx.send(frame).is_err() {
                    break;
                }
            }
        });

        let wait_for_text = |needle: &[u8]| {
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            let mut output = Vec::new();
            let mut terminal_frame = None;
            while std::time::Instant::now() < deadline {
                if let Ok((kind, payload)) = frame_rx.recv_timeout(Duration::from_millis(100)) {
                    match kind {
                        FRAME_DATA => {
                            output.extend(payload);
                            if output.windows(needle.len()).any(|window| window == needle) {
                                return;
                            }
                        }
                        FRAME_EXIT | FRAME_ERROR => {
                            terminal_frame = Some((kind, payload));
                            break;
                        }
                        _ => {}
                    }
                }
            }
            panic!(
                "helper output did not contain {}; output={:?}; terminal_frame={:?}",
                String::from_utf8_lossy(needle),
                String::from_utf8_lossy(&output),
                terminal_frame
            );
        };

        write_frame(
            &mut command_server,
            FRAME_WRITE,
            b"echo TAUTERM_READY_%TAUTERM_ELEVATED_TEST%\r\n",
        )
        .unwrap();
        // ConPTY asks the terminal for its cursor position before presenting the
        // first prompt. xterm answers this automatically in production.
        write_frame(&mut command_server, FRAME_WRITE, b"\x1b[1;1R").unwrap();
        wait_for_text(b"TAUTERM_READY_1");
        write_frame(
            &mut command_server,
            FRAME_WRITE,
            b"echo TAUTERM_ROUNDTRIP\r\n",
        )
        .unwrap();
        wait_for_text(b"TAUTERM_ROUNDTRIP");
        write_frame(&mut command_server, FRAME_SHUTDOWN, &[]).unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            match frame_rx.recv_timeout(Duration::from_millis(100)) {
                Ok((FRAME_DATA, _)) => {}
                Ok((kind, payload)) => panic!(
                    "unexpected helper frame after shutdown: kind={kind}, payload={:?}",
                    String::from_utf8_lossy(&payload)
                ),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "helper did not close its event pipe after the first shutdown frame"
                    );
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    }

    fn wait_until_ready(ready: &Path, child: &mut std::process::Child) {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !ready.exists() {
            if let Ok(Some(status)) = child.try_wait() {
                panic!("helper server child exited before its pipes were ready: {status}");
            }
            assert!(
                std::time::Instant::now() < deadline,
                "helper server child did not signal readiness"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn helper_streams_prompt_input_and_stops_on_first_shutdown() {
        if dispatch_child_role() {
            return;
        }
        let pipe_base = format!(
            r"\\.\pipe\TauTermElevatedShellTest-{}",
            uuid::Uuid::new_v4().simple()
        );
        let ready = std::env::temp_dir().join(format!(
            "tauterm-elevated-shell-ready-{}.txt",
            uuid::Uuid::new_v4().simple()
        ));
        let _ = std::fs::remove_file(&ready);
        // The pipe server must be a different process from the helper: the helper rejects a
        // server whose PID equals its own. Both processes run the same test executable, so the
        // helper's "same binary" check is satisfied as well.
        let mut server_child = spawn_test_child(
            "helper_streams_prompt_input_and_stops_on_first_shutdown",
            "helper_server",
            &pipe_base,
            Some(&ready),
        );
        wait_until_ready(&ready, &mut server_child);

        let (helper_done_tx, helper_done_rx) = mpsc::sync_channel(1);
        let helper_pipe_name = pipe_base.clone();
        std::thread::spawn(move || {
            let result = run_helper(&helper_pipe_name);
            let _ = helper_done_tx.send(result.map_err(|error| error.to_string()));
        });
        let helper_result = helper_done_rx
            .recv_timeout(Duration::from_secs(20))
            .expect("helper did not stop after the first shutdown frame");
        let server_status = server_child
            .wait()
            .expect("wait for the helper server child process");
        let _ = std::fs::remove_file(&ready);
        assert!(helper_result.is_ok(), "helper failed: {helper_result:?}");
        assert!(
            server_status.success(),
            "test pipe server child failed: {server_status}"
        );
    }

    #[test]
    fn parent_authenticates_pipe_clients_against_the_launched_helper() {
        if dispatch_child_role() {
            return;
        }
        let pipe_base = format!(
            r"\\.\pipe\TauTermElevatedShellAuthTest-{}",
            uuid::Uuid::new_v4().simple()
        );
        let command_pipe =
            create_server_pipe(&format!("{pipe_base}-commands"), PIPE_ACCESS_DUPLEX).unwrap();
        let event_pipe =
            create_server_pipe(&format!("{pipe_base}-events"), PIPE_ACCESS_DUPLEX).unwrap();
        let mut client = spawn_test_child(
            "parent_authenticates_pipe_clients_against_the_launched_helper",
            "pipe_client",
            &pipe_base,
            None,
        );
        let client_handle = raw_handle(&client);
        let authenticated = wait_for_helper_connection(command_pipe, client_handle)
            .and_then(|_| wait_for_helper_connection(event_pipe, client_handle))
            .and_then(|_| authenticate_parent_pipes(command_pipe, event_pipe, client_handle));
        assert!(
            authenticated.is_ok(),
            "the launched helper's pipe pair must authenticate: {authenticated:?}"
        );

        // A different live process with the same image must not pass: both pipe client PIDs
        // belong to the launched child, not to this process.
        let mut other = spawn_test_child(
            "parent_authenticates_pipe_clients_against_the_launched_helper",
            "sleep",
            &pipe_base,
            None,
        );
        let other_handle = raw_handle(&other);
        let wrong_pid = authenticate_parent_pipes(command_pipe, event_pipe, other_handle);
        assert!(
            wrong_pid.is_err(),
            "a helper PID that is not the pipe client must be rejected"
        );

        // The parent process itself is never a valid helper.
        let self_handle = unsafe { windows_sys::Win32::System::Threading::GetCurrentProcess() };
        assert!(
            authenticate_parent_pipes(command_pipe, event_pipe, self_handle).is_err(),
            "the parent process must not authenticate as its own helper"
        );

        // Image identity: a live foreign image must never be accepted as the helper image.
        let mut foreign_command = crate::kernel::process::hidden_command("cmd.exe");
        foreign_command
            .args(["/D", "/C", "ping -n 10 127.0.0.1 >NUL"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut foreign = foreign_command
            .spawn()
            .expect("spawn a foreign-image child process");
        let foreign_handle = raw_handle(&foreign);
        let current_exe = std::env::current_exe().unwrap();
        let image_check = verify_helper_process_image(foreign_handle, &current_exe);
        assert!(
            image_check.is_err(),
            "a foreign process image must be rejected as helper"
        );
        assert!(
            authenticate_parent_pipes(command_pipe, event_pipe, foreign_handle).is_err(),
            "foreign-image helper handle must not authenticate"
        );
        let _ = foreign.kill();
        let _ = foreign.wait();

        let _ = other.kill();
        let _ = other.wait();
        let _ = client.kill();
        let _ = client.wait();
        unsafe {
            CloseHandle(command_pipe);
            CloseHandle(event_pipe);
        }
    }
}
