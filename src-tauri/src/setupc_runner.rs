//! Bounded, argument-whitelisted runner for com0com's `setupc.exe`.
//!
//! The NSIS installer/uninstaller must run `setupc` (`install 0 - -`, `remove 0`, `list`,
//! `uninstall`) with a hard timeout. NSIS `ExecWait` has no timeout, and a cmd.exe wrapper that
//! leaves the exit code in a file under the invoking user's `%TEMP%` can be forged by a
//! medium-integrity process of the same user — which would let a failed install look successful
//! or an occupied `list` look empty (and authorize removal of a shared driver).
//!
//! `tauterm-setupc.exe` is bundled next to `setupc.exe`. It accepts only the fixed command set
//! below, starts `setupc.exe --silent ...` itself, enforces the 90 s bound, forwards stdout and
//! stderr, and exits with setupc's exit code. `nsExec::ExecToStack` captures the output and the
//! exit code without a temporary file. Exit codes: 124 timeout, 127 setupc missing or failed to
//! start, 2 rejected command line, otherwise setupc's own code.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::thread;
use std::time::{Duration, Instant};

/// Hard upper bound for one `setupc` invocation (driver retries can legitimately take ~30 s).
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
enum Completion {
    Exited(i32),
    TimedOut,
    WaitFailed,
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

fn drain(mut stream: impl Read + Send + 'static) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stream.read_to_end(&mut bytes);
        bytes
    })
}

fn run_bounded(program: &Path, args: &[&str], timeout: Duration) -> (Completion, Vec<u8>, Vec<u8>) {
    let mut child: Child = match crate::kernel::process::hidden_command(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            eprintln!(
                "tauterm-setupc: failed to start {}: {error}",
                program.display()
            );
            return (Completion::Exited(127), Vec::new(), Vec::new());
        }
    };
    let stdout_reader = child.stdout.take().map(drain);
    let stderr_reader = child.stderr.take().map(drain);

    let started = Instant::now();
    let completion = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                break Completion::Exited(status.code().unwrap_or(1));
            }
            Ok(None) => {
                if started.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Completion::TimedOut;
                }
                thread::sleep(POLL_INTERVAL);
            }
            Err(error) => {
                eprintln!("tauterm-setupc: waiting for setupc failed: {error}");
                let _ = child.kill();
                let _ = child.wait();
                break Completion::WaitFailed;
            }
        }
    };

    // Only join the output readers when the direct child exited on its own. After a timeout (or
    // a wait failure) a grandchild may still hold the inherited pipe handles: joining there would
    // block past the bound we promise the installer. The helper process exits immediately after
    // this function returns, so detached readers cannot outlive it.
    let (stdout, stderr) = match completion {
        Completion::Exited(_) => (
            stdout_reader
                .and_then(|reader| reader.join().ok())
                .unwrap_or_default(),
            stderr_reader
                .and_then(|reader| reader.join().ok())
                .unwrap_or_default(),
        ),
        Completion::TimedOut | Completion::WaitFailed => {
            drop(stdout_reader);
            drop(stderr_reader);
            (Vec::new(), Vec::new())
        }
    };
    (completion, stdout, stderr)
}

/// Result classification for the NSIS caller: exit code plus captured output.
pub fn run_setupc_at(setupc: &Path, command: SetupcCommand, timeout: Duration) -> (i32, Vec<u8>) {
    let (completion, stdout, stderr) = run_bounded(setupc, command.silent_args(), timeout);
    let mut output = normalize_list_output(command, stdout);
    output.extend_from_slice(&stderr);
    let code = match completion {
        Completion::Exited(code) => code,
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
