//! 管理员 Local Shell 的固定 Shell 白名单与提权输入契约。
//!
//! 提权路径不接受 GUI 解析出的任意可执行文件/参数：跨提权管道只携带固定 Shell 类型、
//! 工作目录与环境变量；父进程与提权 helper 各自依据受保护的系统目录派生可执行文件与
//! 固定参数。这里只放可跨平台编译的纯逻辑（白名单、路径归一化比较、固定参数），
//! Win32 调用留在 `elevated.rs`，非 Windows 目标上的 `cargo test`/`clippy` 仍可编译。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use super::error::LocalShellError;

/// 允许以管理员身份启动的固定 Shell 安装。
///
/// 序列化名称是跨提权管道的协议值；未知值在反序列化时直接失败（fail closed）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum ElevatedShellKind {
    /// `%SystemRoot%\System32\cmd.exe`
    #[serde(rename = "cmd")]
    Cmd,
    /// `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`
    #[serde(rename = "powershell")]
    WindowsPowerShell,
    /// `%ProgramFiles%\PowerShell\7\pwsh.exe`（仅在存在时可用）
    #[serde(rename = "pwsh")]
    PowerShell7,
}

impl ElevatedShellKind {
    pub(crate) const ALL: [Self; 3] = [Self::Cmd, Self::WindowsPowerShell, Self::PowerShell7];

    /// 固定 argv：helper 只使用这里的参数，永不使用任何外部传入或保存的参数。
    ///
    /// - `cmd /D` 关闭 AutoRun，避免 `HKCU\Software\Microsoft\Command Processor\AutoRun`
    ///   这类用户可写配置在管理员会话启动时执行；
    /// - Windows PowerShell / PowerShell 7 使用 `-NoProfile` 跳过用户可写的 profile
    ///   脚本，`-NoLogo` 仅去掉启动横幅；不使用 `-Command` / `-EncodedCommand`。
    pub(crate) fn fixed_args(self) -> &'static [&'static str] {
        match self {
            Self::Cmd => &["/D"],
            Self::WindowsPowerShell | Self::PowerShell7 => &["-NoProfile", "-NoLogo"],
        }
    }

    /// (受保护根, 相对该根的可执行文件路径段)。
    fn executable_parts(self) -> (ProtectedRoot, &'static [&'static str]) {
        match self {
            Self::Cmd => (ProtectedRoot::System, &["cmd.exe"]),
            Self::WindowsPowerShell => (
                ProtectedRoot::System,
                &["WindowsPowerShell", "v1.0", "powershell.exe"],
            ),
            Self::PowerShell7 => (
                ProtectedRoot::ProgramFiles,
                &["PowerShell", "7", "pwsh.exe"],
            ),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProtectedRoot {
    System,
    ProgramFiles,
}

/// 受保护系统目录的根，由 Windows 平台层从已知文件夹 API 解析（不读取环境变量）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProtectedShellRoots {
    /// `FOLDERID_System`：64 位进程中即 `%SystemRoot%\System32`。
    pub system_dir: PathBuf,
    /// `FOLDERID_ProgramFiles`：即 `%ProgramFiles%`。
    pub program_files: PathBuf,
}

impl ElevatedShellKind {
    fn root(self, roots: &ProtectedShellRoots) -> &Path {
        match self.executable_parts().0 {
            ProtectedRoot::System => &roots.system_dir,
            ProtectedRoot::ProgramFiles => &roots.program_files,
        }
    }

    /// 受保护目录下的字面路径；不保证存在，也不信任其中的重解析点。
    pub(crate) fn trusted_path(self, roots: &ProtectedShellRoots) -> PathBuf {
        let mut path = self.root(roots).to_path_buf();
        for segment in self.executable_parts().1 {
            path.push(segment);
        }
        path
    }
}

/// 父进程拒绝提权配置的原因。`code` 是稳定的 IPC 错误码，前端据此选择本地化文案；`detail`
/// 只作为技术上下文（日志/tooltip），不进入主文案。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ElevatedShellRejection {
    /// 不是内置 native 预设（自定义可执行文件、WSL 等）。
    UnsupportedKind,
    /// 配置带自定义启动参数或预设参数。
    ArgumentsNotAllowed,
    /// 可执行文件不是受保护系统目录中的白名单 Shell。
    UntrustedExecutable,
}

impl ElevatedShellRejection {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::UnsupportedKind | Self::UntrustedExecutable => "localshell_shell_unsupported",
            Self::ArgumentsNotAllowed => "localshell_args_unsupported",
        }
    }

    /// Technical detail for logs/tooltips; the user-facing sentence comes from frontend i18n.
    pub(crate) fn detail(self) -> &'static str {
        match self {
            Self::UnsupportedKind => {
                "elevated shell requires a built-in native preset (Command Prompt, Windows PowerShell, or PowerShell 7); custom shells, WSL, Git Bash, MSYS2, Cygwin, and Nushell are not eligible"
            }
            Self::ArgumentsNotAllowed => {
                "elevated shell does not accept custom startup arguments"
            }
            Self::UntrustedExecutable => {
                "shell executable is not a trusted system installation under System32 or Program Files"
            }
        }
    }
}

impl From<ElevatedShellRejection> for LocalShellError {
    fn from(rejection: ElevatedShellRejection) -> Self {
        Self::new(rejection.code(), rejection.detail())
    }
}

/// 父进程对一份已解析 Shell 配置的提权判定。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ElevatedAccess {
    /// 通过白名单；helper 只被允许以该固定 Shell 类型启动。
    Allowed(ElevatedShellKind),
    /// Windows 原生配置但不满足白名单，携带稳定的错误码与技术细节。
    Rejected(LocalShellError),
    /// 当前平台或该 Shell 类型没有提权路径（非 Windows / WSL）。
    Unavailable,
}

fn canonical_path(path: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(path).ok()
}

fn canonical_paths_equal(left: &Path, right: &Path) -> bool {
    let left = left.to_string_lossy();
    let right = right.to_string_lossy();
    #[cfg(windows)]
    {
        left.eq_ignore_ascii_case(&right)
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

/// 比较两个路径是否指向同一个已存在文件。
///
/// 两侧都先 `canonicalize`：解析大小写差异、8.3 短名、符号链接与 junction，再在 Windows
/// 上按大小写不敏感比较。任一侧无法规范化（不存在、无权限、被占用）即判定不相等，
/// 不退回字面比较。
pub(crate) fn same_executable_path(left: &Path, right: &Path) -> bool {
    match (canonical_path(left), canonical_path(right)) {
        (Some(left), Some(right)) => canonical_paths_equal(&left, &right),
        _ => false,
    }
}

/// helper 侧：仅从受保护系统目录解析白名单 Shell 并再次校验。
///
/// 校验点：
/// - 字面路径来自 `ProtectedShellRoots` + 固定相对段，不接受任何外部路径；
/// - 规范化后仍位于受保护根之内（阻止 `Program Files\PowerShell\7` 被替换成指向
///   用户可写目录的 junction/符号链接）；
/// - 必须是常规文件且文件名仍是该 Shell 的固定文件名（阻止短名/重定向到其它文件）。
pub(crate) fn resolve_protected_shell(
    kind: ElevatedShellKind,
    roots: &ProtectedShellRoots,
) -> Result<PathBuf, String> {
    let literal = kind.trusted_path(roots);
    let canonical_root = canonical_path(kind.root(roots))
        .ok_or_else(|| format!("受保护系统目录不可用: {}", kind.root(roots).display()))?;
    let canonical_exe = canonical_path(&literal)
        .ok_or_else(|| format!("受保护系统位置未找到允许的 Shell: {}", literal.display()))?;
    let expected_name = kind
        .executable_parts()
        .1
        .last()
        .copied()
        .unwrap_or_default();
    let actual_name = canonical_exe
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    let inside_root = canonical_exe.starts_with(&canonical_root);
    let is_regular_file = canonical_exe.is_file();
    if !inside_root || !is_regular_file || !actual_name.eq_ignore_ascii_case(expected_name) {
        return Err(format!(
            "受保护位置解析到的 Shell 不在受保护目录内或不是允许的常规文件: {}",
            canonical_exe.display()
        ));
    }
    Ok(canonical_exe)
}

/// 父进程侧白名单判定：只接受内置 native 预设、无任何参数、且可执行文件就是受保护
/// 系统目录中的白名单 Shell。每次判定都重新解析受保护根，不复用配置里的旧路径。
pub(crate) fn classify_elevated_shell(
    shell_kind: &str,
    executable: &Path,
    resolved_args: &[String],
    roots: &ProtectedShellRoots,
) -> Result<ElevatedShellKind, ElevatedShellRejection> {
    if shell_kind != "native" {
        return Err(ElevatedShellRejection::UnsupportedKind);
    }
    if !resolved_args.is_empty() {
        return Err(ElevatedShellRejection::ArgumentsNotAllowed);
    }
    let actual = canonical_path(executable).ok_or(ElevatedShellRejection::UntrustedExecutable)?;
    for kind in ElevatedShellKind::ALL {
        if let Ok(trusted) = resolve_protected_shell(kind, roots) {
            if canonical_paths_equal(&actual, &trusted) {
                return Ok(kind);
            }
        }
    }
    Err(ElevatedShellRejection::UntrustedExecutable)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_placeholder(path: &Path) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, b"placeholder").unwrap();
    }

    fn fixture_roots(root: &Path) -> ProtectedShellRoots {
        let system_dir = root.join("Windows").join("System32");
        let program_files = root.join("Program Files");
        write_placeholder(&system_dir.join("cmd.exe"));
        write_placeholder(
            &system_dir
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe"),
        );
        write_placeholder(&program_files.join("PowerShell").join("7").join("pwsh.exe"));
        // 用户可写的同名“白名单”文件：不得因为文件名相同而通过。
        write_placeholder(&root.join("user-writable").join("cmd.exe"));
        write_placeholder(&root.join("user-writable").join("pwsh.exe"));
        ProtectedShellRoots {
            system_dir,
            program_files,
        }
    }

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
    }

    #[test]
    fn fixed_args_never_accept_user_commands() {
        assert_eq!(ElevatedShellKind::Cmd.fixed_args(), ["/D"]);
        assert_eq!(
            ElevatedShellKind::WindowsPowerShell.fixed_args(),
            ["-NoProfile", "-NoLogo"]
        );
        assert_eq!(
            ElevatedShellKind::PowerShell7.fixed_args(),
            ["-NoProfile", "-NoLogo"]
        );
        for kind in ElevatedShellKind::ALL {
            for arg in kind.fixed_args() {
                let lower = arg.to_ascii_lowercase();
                assert!(!lower.contains("command") && !lower.contains("encodedcommand"));
                assert!(!arg.eq_ignore_ascii_case("/c") && !arg.eq_ignore_ascii_case("/k"));
            }
        }
    }

    #[test]
    fn pipe_shell_kind_names_are_the_stable_protocol_values() {
        let cases = [
            (ElevatedShellKind::Cmd, "\"cmd\""),
            (ElevatedShellKind::WindowsPowerShell, "\"powershell\""),
            (ElevatedShellKind::PowerShell7, "\"pwsh\""),
        ];
        for (kind, expected) in cases {
            assert_eq!(serde_json::to_string(&kind).unwrap(), expected);
            assert_eq!(
                serde_json::from_str::<ElevatedShellKind>(expected).unwrap(),
                kind
            );
        }
        // 任意其它字符串（包括试图传路径或未列入白名单的 shell 名）必须失败。
        for invalid in [
            "\"bash\"",
            "\"wsl\"",
            "\"powershell.exe\"",
            "\"..\\cmd\"",
            "\"\"",
        ] {
            assert!(serde_json::from_str::<ElevatedShellKind>(invalid).is_err());
        }
    }

    #[test]
    fn classifies_only_protected_windows_shell_installations() {
        let root = tempfile::tempdir().unwrap();
        let roots = fixture_roots(root.path());
        let system_dir = &roots.system_dir;
        let program_files = &roots.program_files;

        assert_eq!(
            classify_elevated_shell("native", &system_dir.join("cmd.exe"), &[], &roots),
            Ok(ElevatedShellKind::Cmd)
        );
        assert_eq!(
            classify_elevated_shell(
                "native",
                &system_dir
                    .join("WindowsPowerShell")
                    .join("v1.0")
                    .join("powershell.exe"),
                &[],
                &roots
            ),
            Ok(ElevatedShellKind::WindowsPowerShell)
        );
        assert_eq!(
            classify_elevated_shell(
                "native",
                &program_files.join("PowerShell").join("7").join("pwsh.exe"),
                &[],
                &roots
            ),
            Ok(ElevatedShellKind::PowerShell7)
        );

        // 用户可写位置即使文件名相同也必须拒绝。
        for rejected in [
            root.path().join("user-writable").join("cmd.exe"),
            root.path().join("user-writable").join("pwsh.exe"),
            root.path().join("does-not-exist").join("cmd.exe"),
        ] {
            assert_eq!(
                classify_elevated_shell("native", &rejected, &[], &roots),
                Err(ElevatedShellRejection::UntrustedExecutable),
                "{}",
                rejected.display()
            );
        }
    }

    #[test]
    fn rejects_custom_kinds_and_any_arguments_even_for_protected_shells() {
        let root = tempfile::tempdir().unwrap();
        let roots = fixture_roots(root.path());
        let cmd = roots.system_dir.join("cmd.exe");

        assert_eq!(
            classify_elevated_shell("custom", &cmd, &[], &roots),
            Err(ElevatedShellRejection::UnsupportedKind)
        );
        assert_eq!(
            classify_elevated_shell("wsl", &cmd, &[], &roots),
            Err(ElevatedShellRejection::UnsupportedKind)
        );
        assert_eq!(
            classify_elevated_shell("native", &cmd, &args(&["/C", "whoami"]), &roots),
            Err(ElevatedShellRejection::ArgumentsNotAllowed)
        );
        assert_eq!(
            classify_elevated_shell("native", &cmd, &args(&["-NoLogo"]), &roots),
            Err(ElevatedShellRejection::ArgumentsNotAllowed)
        );
        assert_eq!(
            classify_elevated_shell("native", &cmd, &args(&[""]), &roots),
            Err(ElevatedShellRejection::ArgumentsNotAllowed)
        );
    }

    #[test]
    fn rejections_map_to_stable_codes_with_technical_details() {
        assert_eq!(
            ElevatedShellRejection::UnsupportedKind.code(),
            "localshell_shell_unsupported"
        );
        assert_eq!(
            ElevatedShellRejection::ArgumentsNotAllowed.code(),
            "localshell_args_unsupported"
        );
        assert_eq!(
            ElevatedShellRejection::UntrustedExecutable.code(),
            "localshell_shell_unsupported"
        );
        assert!(ElevatedShellRejection::UnsupportedKind
            .detail()
            .contains("built-in native preset"));
        assert!(ElevatedShellRejection::ArgumentsNotAllowed
            .detail()
            .contains("does not accept custom startup arguments"));
        assert!(ElevatedShellRejection::UntrustedExecutable
            .detail()
            .contains("not a trusted system installation"));
        let error = LocalShellError::from(ElevatedShellRejection::ArgumentsNotAllowed);
        assert_eq!(error.code, "localshell_args_unsupported");
        assert_eq!(
            error.detail,
            ElevatedShellRejection::ArgumentsNotAllowed.detail()
        );
    }

    #[test]
    fn same_executable_path_normalizes_case_and_missing_files() {
        let root = tempfile::tempdir().unwrap();
        let executable = root.path().join("shell.exe");
        write_placeholder(&executable);
        assert!(same_executable_path(&executable, &executable));
        assert!(!same_executable_path(
            &executable,
            &root.path().join("missing.exe")
        ));

        #[cfg(windows)]
        {
            let upper = PathBuf::from(executable.to_string_lossy().to_uppercase());
            assert!(same_executable_path(&executable, &upper));
            assert_eq!(
                classify_elevated_shell(
                    "native",
                    &fixture_roots(root.path()).system_dir.join("CMD.EXE"),
                    &[],
                    &fixture_roots(root.path()),
                ),
                Ok(ElevatedShellKind::Cmd)
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn protected_shell_resolution_rejects_redirects_outside_the_protected_root() {
        let root = tempfile::tempdir().unwrap();
        let outside = root.path().join("user-writable");
        write_placeholder(&outside.join("pwsh.exe"));
        let program_files = root.path().join("Program Files");
        std::fs::create_dir_all(program_files.join("PowerShell")).unwrap();
        // Creating a directory symlink can require Developer Mode/admin on Windows; when the
        // host cannot create one, this scenario is not testable here and is skipped explicitly.
        if std::os::windows::fs::symlink_dir(&outside, program_files.join("PowerShell").join("7"))
            .is_err()
        {
            return;
        }
        let roots = ProtectedShellRoots {
            system_dir: root.path().join("Windows").join("System32"),
            program_files,
        };
        assert_eq!(
            classify_elevated_shell("native", &outside.join("pwsh.exe"), &[], &roots),
            Err(ElevatedShellRejection::UntrustedExecutable)
        );
        assert!(resolve_protected_shell(ElevatedShellKind::PowerShell7, &roots).is_err());
    }
}
