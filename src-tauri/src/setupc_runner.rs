//! Bounded, argument-whitelisted runner for com0com's `setupc.exe`.
//!
//! The NSIS installer/uninstaller must run `setupc` (`install 0 - -`, `remove 0`, `list`,
//! `uninstall`) with a hard timeout. NSIS `ExecWait` has no timeout, and a cmd.exe wrapper that
//! leaves the exit code in a file under the invoking user's `%TEMP%` can be forged by a
//! medium-integrity process of the same user — which would let a failed install look successful
//! or an occupied `list` look empty (and authorize removal of a shared driver).
//!
//! `tauterm-setupc.exe` is bundled next to `setupc.exe`. It accepts only the fixed command set
//! below, starts `setupc.exe --silent ...` itself, bounds child execution to 90 s plus a fixed
//! termination/drain grace, forwards stdout and stderr, and exits with setupc's exit code.
//! `nsExec::ExecToStack` captures the output and the exit code without a temporary file.
//! Exit codes: 124 timeout, 127 setupc missing or failed to start, 2 rejected command line,
//! otherwise setupc's own code.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// Deadline for one `setupc` invocation to finish on its own (driver retries can take ~30 s).
/// Timed-out children then get a bounded termination/drain grace before the runner returns.
pub const SETUPC_TIMEOUT: Duration = Duration::from_secs(90);
const POLL_INTERVAL: Duration = Duration::from_millis(25);
const SETUPC_EXE: &str = "setupc.exe";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetupcCommand {
    Install,
    Remove,
    List,
    Uninstall,
}

impl SetupcCommand {
    /// Parse the arguments passed by the installer hooks. Anything outside the fixed set is
    /// rejected: this helper is not a general-purpose `setupc` launcher.
    pub fn parse(args: &[String]) -> Result<Self, String> {
        let tokens: Vec<&str> = args.iter().map(String::as_str).collect();
        match tokens.as_slice() {
            ["install", "0", "-", "-"] => Ok(Self::Install),
            ["remove", "0"] => Ok(Self::Remove),
            ["list"] => Ok(Self::List),
            ["uninstall"] => Ok(Self::Uninstall),
            other => Err(format!(
                "tauterm-setupc: rejected argument list {other:?}; expected one of \
                 `install 0 - -`, `remove 0`, `list`, `uninstall`"
            )),
        }
    }

    fn silent_args(self) -> &'static [&'static str] {
        match self {
            Self::Install => &["--silent", "install", "0", "-", "-"],
            Self::Remove => &["--silent", "remove", "0"],
            Self::List => &["--silent", "list"],
            Self::Uninstall => &["--silent", "uninstall"],
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Install => "install 0 - -",
            Self::Remove => "remove 0",
            Self::List => "list",
            Self::Uninstall => "uninstall",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Completion {
    Exited(i32),
    TimedOut,
    WaitFailed,
    SpawnFailed,
}

/// Outcome of one bounded child-process invocation.
///
/// `still_running` is deliberately explicit: a timeout is only useful to the caller if it can
/// tell whether the process was actually reaped or is still alive (and possibly holding a driver
/// mutation lock). Pipe readers are never allowed to keep the caller blocked after the deadline.
/// The timing/PID/exit diagnostics are consumed by the Windows virtual-port manager; the shared
/// return shape is retained on other targets for the runner contract tests and future consumers.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug)]
pub(crate) struct BoundedRun {
    pub(crate) completion: Completion,
    pub(crate) stdout: Vec<u8>,
    pub(crate) stderr: Vec<u8>,
    pub(crate) elapsed: Duration,
    pub(crate) pid: u32,
    pub(crate) still_running: bool,
}

/// `setupc list` prints nothing when no port pair exists. Treat whitespace-only output as empty
/// so a stray newline cannot be mistaken for an occupied port list (which would keep the driver
/// installed forever). Everything else is forwarded verbatim: any diagnostic is non-empty and
/// therefore keeps the shared driver installed, as the uninstall contract requires.
pub fn normalize_list_output(command: SetupcCommand, output: Vec<u8>) -> Vec<u8> {
    if command == SetupcCommand::List && String::from_utf8_lossy(&output).trim().is_empty() {
        Vec::new()
    } else {
        output
    }
}

fn drain(mut stream: impl Read + Send + 'static, tag: u8, tx: mpsc::Sender<(u8, Vec<u8>)>) {
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stream.read_to_end(&mut bytes);
        let _ = tx.send((tag, bytes));
    });
}

/// Spawn a background process in a private kill-on-close job object, bound its lifetime, and
/// collect its output without ever waiting past the deadline for pipe EOF.
///
/// This is the single implementation shared by the NSIS `tauterm-setupc` wrapper and the
/// TauTermService / direct-UAC virtual-port manager. The manager previously used a different
/// runner that relied on a shelled-out `taskkill` and joined `wait_with_output`; a timed-out
/// `setupc install` could therefore keep its pipes, handles and process alive indefinitely.
pub(crate) fn run_bounded_command(
    program: &Path,
    args: &[&str],
    timeout: Duration,
    current_dir: Option<&Path>,
) -> BoundedRun {
    let mut command = crate::kernel::process::hidden_command(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(directory) = current_dir {
        command.current_dir(directory);
    }
    let mut child: Child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let message = format!("failed to start {}: {error}", program.display());
            return BoundedRun {
                completion: Completion::SpawnFailed,
                stdout: Vec::new(),
                stderr: message.into_bytes(),
                elapsed: Duration::ZERO,
                pid: 0,
                still_running: false,
            };
        }
    };
    let pid = child.id();
    #[cfg(windows)]
    let job = windows_job::JobGuard::attach(&child);

    let (tx, rx) = mpsc::channel();
    if let Some(stdout) = child.stdout.take() {
        drain(stdout, 1, tx.clone());
    }
    if let Some(stderr) = child.stderr.take() {
        drain(stderr, 2, tx.clone());
    }
    drop(tx);

    let started = Instant::now();
    let completion = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                break Completion::Exited(status.code().unwrap_or(1));
            }
            Ok(None) => {
                if started.elapsed() >= timeout {
                    break Completion::TimedOut;
                }
                std::thread::sleep(POLL_INTERVAL);
            }
            Err(_) => {
                let _ = child.kill();
                break Completion::WaitFailed;
            }
        }
    };

    let mut still_running = false;
    if matches!(completion, Completion::TimedOut | Completion::WaitFailed) {
        #[cfg(windows)]
        {
            windows_job::terminate_child_tree(&mut child, job.as_ref());
        }
        #[cfg(not(windows))]
        {
            let _ = child.kill();
            // `Child::kill` is asynchronous; reap within a bound before reporting whether the
            // process is still alive, otherwise `try_wait` races SIGKILL delivery.
            let _ = wait_for_exit(&mut child, Duration::from_secs(2));
        }
        still_running = !matches!(child.try_wait(), Ok(Some(_)));
    }

    // Readers are detached workers sending into a channel. After a normal exit they normally
    // finish immediately; after a kill, a grandchild may keep an inherited pipe open. Bound this
    // wait so the caller's timeout remains a real upper bound.
    let drain_deadline = if matches!(completion, Completion::Exited(_)) {
        Instant::now() + Duration::from_secs(2)
    } else {
        Instant::now() + Duration::from_millis(250)
    };
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut received = 0u8;
    while received != 0b11 {
        let now = Instant::now();
        if now >= drain_deadline {
            break;
        }
        let remaining = drain_deadline.saturating_duration_since(now);
        match rx.recv_timeout(remaining) {
            Ok((1, bytes)) => {
                stdout = bytes;
                received |= 1;
            }
            Ok((2, bytes)) => {
                stderr = bytes;
                received |= 2;
            }
            Ok(_) => {}
            Err(_) => break,
        }
    }

    BoundedRun {
        completion,
        stdout,
        stderr,
        elapsed: started.elapsed(),
        pid,
        still_running,
    }
}

fn wait_for_exit(child: &mut Child, limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(25));
            }
            _ => return false,
        }
    }
}

fn run_bounded(program: &Path, args: &[&str], timeout: Duration) -> (Completion, Vec<u8>, Vec<u8>) {
    let run = run_bounded_command(program, args, timeout, None);
    if matches!(run.completion, Completion::SpawnFailed) {
        eprintln!(
            "tauterm-setupc: {}",
            String::from_utf8_lossy(&run.stderr).trim()
        );
    }
    (run.completion, run.stdout, run.stderr)
}

/// Result classification for the NSIS caller: exit code plus captured output.
pub fn run_setupc_at(setupc: &Path, command: SetupcCommand, timeout: Duration) -> (i32, Vec<u8>) {
    let (completion, stdout, stderr) = run_bounded(setupc, command.silent_args(), timeout);
    let mut output = normalize_list_output(command, stdout);
    output.extend_from_slice(&stderr);
    let code = match completion {
        Completion::Exited(code) => code,
        Completion::SpawnFailed => 127,
        Completion::TimedOut => {
            output.extend_from_slice(
                format!(
                    "tauterm-setupc: setupc {} did not finish within {} s; terminated\n",
                    command.label(),
                    timeout.as_secs()
                )
                .as_bytes(),
            );
            124
        }
        Completion::WaitFailed => 1,
    };
    (code, output)
}

#[cfg(windows)]
mod windows_job {
    use std::cell::Cell;
    use std::os::windows::io::AsRawHandle;
    use std::path::PathBuf;
    use std::process::Child;
    use std::time::Duration;

    use super::wait_for_exit;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub(super) struct JobGuard(HANDLE);

    thread_local! {
        /// Guards against a hung, job-less `taskkill` recursing through its own fallback.
        static TASKKILL_FALLBACK_DEPTH: Cell<u32> = const { Cell::new(0) };
    }

    struct TaskkillFallbackGuard;

    impl Drop for TaskkillFallbackGuard {
        fn drop(&mut self) {
            TASKKILL_FALLBACK_DEPTH.with(|depth| {
                depth.set(depth.get().saturating_sub(1));
            });
        }
    }

    impl JobGuard {
        pub(super) fn attach(child: &Child) -> Option<Self> {
            let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if job.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let configured = unsafe {
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            let assigned = configured != 0
                && unsafe { AssignProcessToJobObject(job, child.as_raw_handle() as HANDLE) != 0 };
            if !assigned {
                log::warn!("setupc runner could not assign child to a kill-on-close Job Object; using process-tree fallback");
                unsafe { CloseHandle(job) };
                return None;
            }
            Some(Self(job))
        }
    }

    impl Drop for JobGuard {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    /// Kill the process and every descendant, then verify death within a short bound. Direct
    /// termination through the job/process handle is authoritative; `taskkill` is only a
    /// last-resort fallback with an absolute path, and its result is not trusted blindly.
    pub(super) fn terminate_child_tree(child: &mut Child, job: Option<&JobGuard>) {
        let pid = child.id().to_string();
        if let Some(job) = job {
            unsafe { TerminateJobObject(job.0, 124) };
            let _ = child.kill();
            if wait_for_exit(child, Duration::from_secs(2)) {
                return;
            }
        } else {
            // Without job containment the parent PID is the only tree anchor. Run taskkill /T
            // while the parent still exists; killing the direct child first would orphan
            // grandchildren and make the fallback unable to find them.
            taskkill_tree(&pid);
            if wait_for_exit(child, Duration::from_secs(2)) {
                return;
            }
            let _ = child.kill();
        }
        taskkill_tree(&pid);
        let _ = wait_for_exit(child, Duration::from_secs(2));
    }

    fn taskkill_tree(pid: &str) {
        if TASKKILL_FALLBACK_DEPTH.with(|depth| depth.get()) > 0 {
            return;
        }
        TASKKILL_FALLBACK_DEPTH.with(|depth| depth.set(1));
        let _fallback_guard = TaskkillFallbackGuard;
        let taskkill = trusted_system32().join("taskkill.exe");
        let _ = super::run_bounded_command(
            &taskkill,
            &["/T", "/F", "/PID", pid],
            Duration::from_secs(2),
            None,
        );
    }

    /// Resolve `System32` from the OS rather than a user-overridable `SystemRoot` environment
    /// variable: this helper may run elevated through the direct-UAC execution path.
    fn trusted_system32() -> PathBuf {
        use std::os::windows::ffi::OsStringExt;
        use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

        let mut buffer = vec![0u16; 260];
        let len = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) };
        if len > 0 && (len as usize) < buffer.len() {
            buffer.truncate(len as usize);
            PathBuf::from(std::ffi::OsString::from_wide(&buffer))
        } else {
            PathBuf::from(r"C:\Windows\System32")
        }
    }
}

/// Entry point for the `tauterm-setupc` binary. Returns the process exit code.
pub fn run_cli(args: &[String]) -> i32 {
    let command = match SetupcCommand::parse(args) {
        Ok(command) => command,
        Err(error) => {
            eprintln!("{error}");
            return 2;
        }
    };
    let setupc: Option<PathBuf> = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join(SETUPC_EXE)))
        .filter(|path| path.is_file());
    let Some(setupc) = setupc else {
        eprintln!("tauterm-setupc: {SETUPC_EXE} was not found next to the helper");
        return 127;
    };
    let (code, output) = run_setupc_at(&setupc, command, SETUPC_TIMEOUT);
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(&output);
    let _ = stdout.flush();
    code
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tokens(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn only_the_fixed_command_set_is_accepted() {
        assert_eq!(
            SetupcCommand::parse(&tokens(&["install", "0", "-", "-"])),
            Ok(SetupcCommand::Install)
        );
        assert_eq!(
            SetupcCommand::parse(&tokens(&["remove", "0"])),
            Ok(SetupcCommand::Remove)
        );
        assert_eq!(
            SetupcCommand::parse(&tokens(&["list"])),
            Ok(SetupcCommand::List)
        );
        assert_eq!(
            SetupcCommand::parse(&tokens(&["uninstall"])),
            Ok(SetupcCommand::Uninstall)
        );
        for rejected in [
            tokens(&["install", "0", "-", "-", "--extra"]),
            tokens(&["remove", "1"]),
            tokens(&["busynames", "COM?*"]),
            tokens(&[]),
            tokens(&["list", ""]),
        ] {
            assert!(SetupcCommand::parse(&rejected).is_err(), "{rejected:?}");
        }
    }

    #[test]
    fn list_treats_whitespace_only_output_as_empty_but_keeps_diagnostics() {
        assert!(normalize_list_output(SetupcCommand::List, b" \r\n\t".to_vec()).is_empty());
        assert_eq!(
            normalize_list_output(SetupcCommand::List, b"CNCA0\r\n".to_vec()),
            b"CNCA0\r\n".to_vec()
        );
        // Non-list output is never trimmed away.
        assert_eq!(
            normalize_list_output(SetupcCommand::Install, b"\r\n".to_vec()),
            b"\r\n".to_vec()
        );
    }

    #[cfg(windows)]
    fn slow_command() -> (&'static str, &'static [&'static str]) {
        ("cmd.exe", &["/D", "/Q", "/C", "ping -n 8 127.0.0.1 >NUL"])
    }
    #[cfg(windows)]
    fn quick_command() -> (&'static str, &'static [&'static str]) {
        ("cmd.exe", &["/D", "/Q", "/C", "echo setupc-ok & exit /b 3"])
    }
    #[cfg(not(windows))]
    fn slow_command() -> (&'static str, &'static [&'static str]) {
        ("/bin/sleep", &["8"])
    }
    #[cfg(not(windows))]
    fn quick_command() -> (&'static str, &'static [&'static str]) {
        ("/bin/sh", &["-c", "echo setupc-ok; exit 3"])
    }

    #[test]
    fn a_child_that_exceeds_the_bound_is_killed_and_reported_as_124() {
        let (program, args) = slow_command();
        let (code, output) = {
            let (completion, stdout, stderr) =
                run_bounded(Path::new(program), args, Duration::from_millis(150));
            assert_eq!(completion, Completion::TimedOut);
            (124, [stdout, stderr].concat())
        };
        assert_eq!(code, 124);
        assert!(output.len() < 4096, "unexpected output: {output:?}");
    }

    #[test]
    fn a_timed_out_child_is_reaped_and_partial_output_is_kept() {
        #[cfg(windows)]
        let (program, args) = (
            "cmd.exe",
            &[
                "/D",
                "/Q",
                "/C",
                "echo setupc-before-hang & ping -n 8 127.0.0.1 >NUL",
            ][..],
        );
        #[cfg(not(windows))]
        let (program, args) = (
            "/bin/sh",
            &["-c", "echo setupc-before-hang; exec sleep 8"][..],
        );

        let started = Instant::now();
        let run = run_bounded_command(Path::new(program), args, Duration::from_millis(200), None);
        assert_eq!(run.completion, Completion::TimedOut);
        assert!(
            !run.still_running,
            "timed-out child must be terminated and reaped"
        );
        assert!(
            String::from_utf8_lossy(&run.stdout).contains("setupc-before-hang"),
            "partial output before timeout should be captured: {:?}",
            run.stdout
        );
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "timeout path must remain bounded, took {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn the_real_exit_code_and_output_are_preserved() {
        let (program, args) = quick_command();
        let (completion, stdout, stderr) =
            run_bounded(Path::new(program), args, Duration::from_secs(30));
        assert_eq!(completion, Completion::Exited(3));
        assert!(
            String::from_utf8_lossy(&stdout).contains("setupc-ok"),
            "stdout was {stdout:?}"
        );
        let _ = stderr;
    }
}
