# Local Shell 设计

## 目标

Local Shell 让本机命令行与远端/设备 Session 使用同一套终端工作区，同时保持本地进程、工作目录和权限语义清晰。

## 当前方案

Shell 预设发现属于配置辅助能力，只在进入 Local Shell 配置页时按需执行。自动发现结果以实际探测到的组件名称为主体；仅在有助于区分来源时保留必要分类，例如 WSL 发行版显示为 `WSL · <注册发行版名称>`，不再生成编号或泛化别名。Windows 上的 WSL 发行版探测运行在后台 blocking worker，并设置有限等待时间；平台命令异常或 WSL 服务不可用时只跳过对应预设，不能阻塞配置页面或 Session 核心。

Local Shell 通过平台原生 PTY 创建终端：

- Windows 使用 ConPTY；
- Linux/macOS 使用 Unix PTY。

一个保存配置可以作为父 Session 创建多个独立本地终端。公共核心负责 child lifecycle，Local Shell 工厂负责解析 shell、参数、工作目录并创建对应进程。

Windows 的“以管理员身份新建”只提升某一个 child terminal。主 TauTerm 进程保持普通权限，通过一次性受控 helper/本地 IPC 建立管理员 ConPTY；拒绝 UAC 不产生 child。只有白名单内的受保护系统 Shell 可以提权（见下文“Windows 管理员 Shell 信任边界”），自定义、WSL、Git Bash 等预设不进入该路径。WSL 仍按 Linux 环境语义运行，不使用该 Windows 原生提权路径。

### Windows 管理员 Shell 信任边界

管理员 Shell 的提权对象收敛为固定系统 Shell 白名单，父进程与提权 helper 各自独立校验，不信任对方传入的可执行文件或参数：

- **白名单**：仅 `%SystemRoot%\System32\cmd.exe`、`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`，以及存在时的 `%ProgramFiles%\PowerShell\7\pwsh.exe`。受保护根由 Windows 已知文件夹 API（`FOLDERID_System` / `FOLDERID_ProgramFiles`）解析，不读取环境变量；可执行文件规范化后必须仍位于对应受保护根内、是常规文件且文件名仍为该 Shell 的固定名。因此大小写与 8.3 短名不影响判定，而指向用户可写目录的符号链接/junction 会被拒绝。用户可写位置（如 `%LOCALAPPDATA%\Programs\Git\bin\bash.exe`、Store 执行别名）以及 WSL、自定义 Shell 均不合格。
- **固定参数**：helper 自行派生可执行文件与 argv，只使用固定参数：`cmd /D`（关闭 AutoRun，避免用户可写的 `HKCU` AutoRun 在管理员会话中执行）与 Windows PowerShell / PowerShell 7 的 `-NoProfile -NoLogo`（跳过用户可写的 profile 脚本）。不使用 `-Command`、`-EncodedCommand`、`/C` 或任何调用方提供的参数。
- **管道可携带内容**：父进程发给 helper 的配置只有固定 Shell 类型（`cmd` / `powershell` / `pwsh`）、已解析的绝对工作目录与经父进程校验的环境变量行。payload 不再包含 `executable` 或 `args`，启用未知字段拒绝；旧格式或夹带额外字段的帧在反序列化阶段即失败。环境变量与工作目录由 helper 在特权边界按与父进程相同的上限重新校验（数量/名称/长度、NUL、绝对路径、存在性与长度上限），不因提权而放宽。
- **双向 PID 与映像认证**：父进程在两条管道都连接后、发送配置前，从 `ShellExecuteExW` 返回的进程句柄取得 helper PID 与映像路径，要求该进程仍存活、映像规范化后等于当前 TauTerm 可执行文件，并且两条管道的 `GetNamedPipeClientProcessId` 都等于 helper PID。helper 在读取任何配置前，要求两条管道的 `GetNamedPipeServerProcessId` 成功且相等、不等于自身 PID，且服务器进程映像规范化后等于 helper 自身的可执行文件。
- **失败行为**：父进程在发起 UAC 前就以明确错误拒绝白名单外的配置（自定义 Shell、Git Bash、MSYS2、Cygwin、Nushell、带启动参数或非受保护路径），Local Shell 前端把错误映射为本地化文案；WSL 沿用既有能力拒绝，UI 不提供管理员入口；UAC 取消仍不产生 child。任一双向认证失败都会终止 helper/关闭管道，不发送也不执行配置；失败显式报错，不回退到普通权限或其它 Shell。

## 关键数据流

```mermaid
flowchart TB
  Config["Shell 配置"] --> Factory["Channel Factory"]
  Factory --> Normal["普通 child PTY"]
  Factory --> Elevated["Windows 管理员 child"]
  Elevated --> Helper["一次性提权 helper"]
  Normal --> Core["公共 Session 生命周期"]
  Elevated --> Core
```

## 设计边界

关闭成功以等待线程取得真实子进程退出状态为准。强制终止后仍无法确认退出时报告关闭失败，等待失败不合成进程退出码。

- 主应用不因管理员 Shell 整体提权。
- 管理员属性属于单个运行时 child，不写回父配置。
- 每个 child 是独立进程/PTY，不共享 shell 进程状态。
- Local Shell 配置包含“环境变量”字段（KEY/VALUE 行），在表单中位于启动参数之前：后端校验名称（A-Z/a-z/0-9/_）、数量与长度上限后通过 `CommandBuilder` 注入 shell 进程环境，不经过 shell 语法解析；连接前忽略空行，非法/重名名称在表单内联提示，切到 WSL preset 时表单清空该区块；WSL shell 明确拒绝该字段（子系统自己管理环境），管理员 shell 仅对白名单内的系统 Shell 开放并通过 helper 配置一并传递，后端可识别的失败文案由插件层本地化。
- Windows 普通本地 Shell 不经过任何额外的 helper/launcher 进程：`LocalShellDriver` 在创建伪控制台前先锁定随包分发的 ConPTY 引擎（`conpty.dll` + `OpenConsole.exe`，Microsoft Windows Console ConPTY 1.25.260930003，MIT，见 `THIRD_PARTY_LICENSES.md` 与 `src-tauri/vendor/conpty/`），然后把请求的 shell 直接作为 PTY 子进程启动。管理员 Shell 仍只多一次提权 helper，helper 内同样由驱动直接启动 shell，不改变引擎选择。选择该引擎的原因：系统内置 conhost 引擎只有在控制台输入模式已带 `ENABLE_VIRTUAL_TERMINAL_INPUT` 时才转发子进程写入的鼠标上报模式（`DECSET 1000/1002/1003/1006`），而 VT-first 全屏程序（pi 等 Node TUI）在进入 raw mode 之前就写这些序列，导致外层终端永远收不到鼠标；native console 程序（Codex/crossterm）走 `SetConsoleMode` 另一条路径，所以一直正常。随包引擎是 Windows Terminal 使用的实现，对两类程序都按字节转发，因此终端能力由终端引擎负责，不需要按程序白名单或轮询控制台模式。
- 引擎启动握手由驱动在本地完成：引擎初始化伪控制台时会查询光标位置（`ESC[6n`）和设备属性（`ESC[c`），驱动在启动窗口内本地应答并从可见输出中移除这些查询，避免 shell 启动依赖 WebView/xterm 是否就绪，也避免 xterm 的第二次应答变成 shell 的杂散输入。
- 该引擎**不是字节直通**：它维护自己的控制台屏幕模型，跨行时用「裸 LF + 相对光标移动（`CUB n`）」重绘行首，所以行首列只有在裸 LF 不被改写时才成立。因此宿主终端**不得**为 PTY 会话开启 xterm 的 `convertEol`：它把每个 LF 改写成 CR+LF，注入的 CR 会把光标钳到第 0 列，随后的相对移动变成空操作，整行贴到最左侧（半块像素画 logo 会因此碎成错位方块）。`convertEol` 只保留给 Serial / RTT 等非 PTY 原始字节流；该契约由 `npm run check:terminal-screen` 锁定。
- Local Shell 使用终端搜索、尺寸与日志能力，但不启用远端传输或全局 SendBar。
- shell 发现只提供可解释的候选；自定义 executable、参数和工作目录必须保持独立字段，避免命令字符串拼接。
- WSL 端点发现与工作目录探针都经 `kernel::process::hidden_command` 启动。Windows 子进程可见性边界（含 UAC 提权 helper 的 `SW_HIDE` 例外）由 [PLATFORM_SECURITY.md](PLATFORM_SECURITY.md) 拥有，由 `npm run check:windows-spawn` 锁定，本文不复述其机制。
- `LocalShellConfig::resolve()` 是**纯计算**：只做参数校验、executable 解析、工作目录/argv 拼装，不启动任何进程。它同时服务于“生成默认会话名”，因此任何探测放进 `resolve()` 都会变成“改一个配置项就跑一次发行版”。WSL 工作目录的存在性由 `connect_with_mode` 在建立 PTY 前用一次隐藏探针确认，并放在 blocking worker 上执行。
- 该探针不能被删除：`wsl.exe --cd <dir>` 对**不存在**的目录不会失败——实测它只在 stderr 报一行 `chdir(...) failed`，然后在 `/` 里启动进程并返回 0。因此探针不再依赖 `--cd` 的退出码，而是在同一个发行版/同一用户下直接 `cd` 到目标目录（与真实会话同一个 chdir）；成功即通过，失败返回专用退出码（目录不可用）并给出明确错误。`~`/`~/…` 在探针脚本内用 `$HOME` 展开，路径以位置参数传入，不参与 shell 语法拼接。探针有界（15s，进程等待与管道收集都受限）并在超时后 kill。
- Local Shell 启动的 shell 进程固定获得 `TERM=xterm-256color` 与 `COLORTERM=truecolor`；配置的环境变量行在默认值之后应用，因此显式 `TERM` 行可覆盖它。子进程看到的 terminal type 决定 `clear` 等 terminfo 行为，宿主不改写其输出。
- Local Shell 的 PTY 以宿主共享初始几何（`crate::session::DEFAULT_TERMINAL_COLUMNS/ROWS`）=120×30 建立，不依赖 `portable-pty` 的默认 24×80。终端几何的所有权、前端首次 `fit()` 的下发时机与防抖策略由 [UI_FOUNDATION.md](UI_FOUNDATION.md) 拥有。

## 代码锚点

- `src/plugins/local-shell/`
- `src-tauri/src/plugins/local_shell/`
- `src-tauri/src/plugins/local_shell/elevated.rs` — Windows helper、双向 PID/映像认证、管道帧与提权侧 Shell 派生
- `src-tauri/src/plugins/local_shell/elevated_policy.rs` — 固定 Shell 白名单、受保护路径规范化、固定参数与 payload 契约
- `src-tauri/src/plugins/catalog.rs` — helper 入口分发（`maybe_run_elevated_shell_helper`）
- `src-tauri/src/kernel/session_store.rs`
- `src/plugins/local-shell/index.ts` — 提权错误的前端本地化映射

## 何时更新本文

修改 PTY 后端、shell 解析/发现、父子会话、管理员 child、提权白名单/管道认证、IPC/权限边界时，必须同步更新本文。
