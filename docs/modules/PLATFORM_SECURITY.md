# 平台与安全边界设计

## 目标

平台层吸收 Windows/Linux/macOS 差异，并把凭据、提权、native helper、安装包和在线更新放在可审查的信任边界内。原则是：普通工程功能默认以普通用户权限运行，只有确实需要的动作进入最窄特权边界。

## 当前方案

### 平台矩阵与运行时能力

最低 OS 版本、最低 WebView 版本、运行时依赖和 Windows 的 WebView2 分发策略只有一份机器可读来源：`src-tauri/platform-matrix.json`。Windows 条目以 `webviewInstallMode` 声明安装策略；Tauri 构建配置（含 `tauri.windows.conf.json` 按 JSON Merge Patch 合并后的有效值）中的 `webviewInstallMode.type` 与 `minimumWebview2Version` 只是镜像，`scripts/platform-matrix.mjs` 与 `npm run check:windows-webview` 锁定两者一致，禁止静默改回内嵌离线运行时。Rust 在编译期把它嵌入二进制，启动时据此判断当前平台是否受支持；`docs/community/SUPPORTED_PLATFORMS.md` 的表格由 `scripts/platform-matrix.mjs` 从同一文件生成并在 CI 校验；社区文档不再手写版本号。

Rust 的 `PlatformProfile`（`src-tauri/src/platform_profile.rs`，IPC `get_platform_profile`）是前端唯一允许的平台事实来源：OS、架构、OS 版本、WebView 类型与版本（Windows 读 WebView2 注册表、Linux `dlopen` 读取 WebKitGTK 版本、macOS 取系统版本）、以及每项平台能力的静态可用性与运行时前提。前端通过 `PlatformContext` 消费它，**不得**用 `navigator.platform` / `userAgentData` / `userAgent` 判断行为。能力“未知”按不可用处理（fail-closed）；平台本身已在其上运行而无法测量版本时，profile 记录为未知但不据此判定不支持——只有矩阵中存在且实测低于 OS 地板的组合才判为 Fatal，矩阵中不存在的 OS/架构组合才直接判为不支持。前端构建的 JS 基线（`vite.config.ts` 的 `chrome110` / `safari15`）必须被矩阵声明的 WebView 地板覆盖，矩阵脚本校验两者一致。

启动结果分为 **Ok / Info / Degraded / Fatal** 四级，由 `runtime_health.rs` 收集并暴露为 `get_startup_health`（DTO 经 ts-rs 导出）：**Fatal**（配置目录不可用、OS 低于地板或不受支持、WebView 低于地板、故障注入参数非法）→ 写 `startup-fatal.txt`、弹原生错误框并退出；主窗口在配置中初始隐藏，setup 完成前不会显示，因此 Fatal 不会先露出半初始化的主界面。**Degraded**（配置/插件持久化失败、日志落到临时目录、会话库初始化失败、虚拟串口资源文件缺失、启动孤儿清理失败、原生 PTY 后端不可用、特权服务不可用且非 Program Files 安装无法使用 direct-UAC 回退、SCM 驱动状态无法验证等）→ 正常进入主界面，由右下通知栈以持久、可关闭的健康通知列出，与临时 Toast 共用同一种通知落点；受影响入口仍由各自能力状态决定是否可用，不设全局禁用开关，不再使用不可关闭的全局浮层。**Info**（SCM 明确确认 `ERROR_SERVICE_DOES_NOT_EXIST` 的 com0com 驱动尚未安装、受信任 Program Files 安装中特权服务不可用但可按需直连回退等）→ 不表示能力不可用，不计入降级/致命，不作为全局告警；驱动未安装/回退状态不进入通知栈，只在 Serial 能力入口的显式安装/修复动作或失败错误中表达（未安装驱动时 Serial 状态栏另提供安装动作）。**Ok** → 无提示。`get_startup_health` / 诊断导出遇到被污染的健康状态锁时返回显式 Degraded 报告（`startup_health`），不得把“读不到报告”呈现为无问题。归类规则只在本模块维护；影响用户能力的启动失败必须记录对应 id，不得只 `log::warn!` 后当作正常继续；`Info` 只用于明确不降低能力的事实，不得用来掩盖真实失败。

### 开发与 E2E 数据隔离

开发与 E2E 构建不得读写生产用户数据。运行时应用标识由 `src-tauri/src/app_identity.rs` 单独拥有：`run()` 在 `crash_diagnostics::install()` 与 `CredentialStore::new()` 之前从 `tauri::generate_context!().config().identifier` 读取合并后的标识，并按构建模式 fail-closed 校验——Debug（`debug_assertions`）只接受 `com.tauterm.desktop.dev` 与 `com.tauterm.e2e`，Release 只接受 `com.tauterm.desktop`。`npm run tauri dev` 经 `scripts/tauri-cli.mjs` 自动合并 `src-tauri/tauri.dev.conf.json`（`com.tauterm.desktop.dev`）；E2E 构建显式使用 `tests/e2e/tauri.conf.json`（`com.tauterm.e2e`）。`npm run tauri -- build|bundle|signer|--version` 等其它调用原样透传、不合并 dev 配置；`trdp-native.yml` 的 release-profile `--config src-tauri/tauri.dev.conf.json` 只用于打包、不启动应用。

生产位置保持不变：vault 为 `ProjectDirs::from("com", "TauTerm", "TauTerm").data_local_dir()`，crash 为 `BaseDirs::data_local_dir()/TauTerm/crash`，keyring service 为 `com.tauterm.desktop.credentials`。已接受的非生产标识以 `BaseDirs::data_local_dir()/<identifier>` 为根（vault 即根目录、crash 为 `<root>/crash`），keyring service 为 `<identifier>.credentials`。身份不匹配时绝不回退到生产根：vault/crash 指向每个进程唯一的 `%TEMP%/TauTerm-rejected-<pid>` 根，keyring service 同样按 PID 隔离，setup 在解析配置、日志与插件持久化之前记录 Fatal 的 `identity` 健康项并走既有中止路径（`startup-fatal.txt` 写入隔离 crash 目录、原生对话框、退出）。`CredentialStore::with_data_dir`（测试/隔离工具）固定使用独立的 `com.tauterm.test.credentials`，不借用生产 keyring 命名空间。Windows crash-helper 从已通过父 PID 校验的父进程接收已解析的 crash 目录，不自行按 PID 推导。身份校验只在运行时生效：release-profile 构建即使带 dev 标识也能编译/打包，但启动会进入上述 Fatal 路径而不是使用生产数据。

### 凭据

凭据存储优先使用操作系统提供的安全存储；不可用时使用应用自己的加密 vault 回退。协议模块不直接决定存储实现，只通过统一凭据接口消费。

凭据 vault 目录与 keyring service 由运行时身份决定，见“开发与 E2E 数据隔离”。

会话凭据引用由宿主统一拥有，持久化形态为 `tauterm-credential:<pluginId>:<assetId>:<purpose>:<generation>`（SSH 用途为 `login`，FTP 为 `workspace`）。`src-tauri/src/security/credential_ref.rs` 是生成、解析、归属判断、按资产前缀删除与从参数/定义中收集引用的唯一实现；插件只拥有凭据类型/值校验和用途选择，不自行拼接或解析账号。无法按该格式解析的旧式（如 `ssh-session:`、`ftp-session:`）或外来账号既不被当作会话凭据，也不会被新前缀回收。保存资产的 `plugin_id` 不可原地修改，跨插件只能新建资产，因此不存在“切换插件后解除旧实例绑定并退役旧凭据”的原地流程；删除资产只清理该插件资产前缀下的宿主引用，不触碰其它凭据或整个 vault。资产保存/导入/删除时的凭据写入编排、stage→commit→retirement 顺序、in-flight pin、孤儿清理与显式吊销（含尚未读取秘密与已读取秘密连接的区别）由 [SESSION_LIBRARY](SESSION_LIBRARY.md#凭据协调) 拥有；本模块只拥有宿主引用的格式、归属、代次与按资产前缀删除的实现边界。原生凭据后端由 `keyring-core` 直接组合平台 store（Windows 原生凭据存储、macOS Keychain、Linux Secret Service，后者经 zbus 6），初始化失败时记录告警并保持加密 vault 回退；原生 keyring 自身在 credential/index 更新发生部分失败时尝试恢复旧 secret/index 状态。D14 保留旧会话库文件，不清空整份凭据库；新资产不继承旧引用。

SSH 的保存资产只保存宿主引用（用途 `login`），不保存密码、私钥正文或 passphrase。保存时若提供新的明文秘密，插件为其生成新代次；无新秘密的编辑只保留引用，并要求该引用来自已提交旧行、属于当前资产、仍可从存储读取、与 `auth_method` 匹配，且主机、端口、用户名与认证方式与已提交旧行的范围一致；任一不满足（包括目标/用户迁移或认证方式变化）都必须重新输入秘密。连接时由 Rust 后端从安全存储注入短生命周期认证材料；临时 SSH 实例把一次性明文准备在内存凭据对象中，不写库、不进入参数/事件也不写凭据存储，断开/退出即丢失，不能隐式重连。WebView 的 Session 状态和重新打开的配置表单不回填秘密，也不暴露可返回凭据明文的通用 Tauri command。删除资产后关联实例转为临时，宿主按 `tauterm-credential:ssh:<assetId>:` 前缀回收该资产所有代次，旧引用删除后无法被隐式重连使用。

SSH 主机身份另由版本化 `known_hosts.json` 保存公开的 host/port/fingerprint 与 first/last seen。首次信任需要明确确认；已知 fingerprint 匹配时自动通过；已知主机密钥变化时 fail-closed。known-host 文件损坏、schema 版本不支持或存储未初始化时同样 fail-closed：可以备份原文件用于诊断，但不能把已有信任状态解释成空库重新 TOFU。并发确认使用独立 request ID，不以 fingerprint 作为 pending key。

FTP 也使用宿主类型化引用（用途 `workspace`）：保存资产参数只保存 `credential_account` 引用（匿名且无秘密时为空），实际客户端密码、服务端验证器与生成的服务端身份保存在安全存储。两侧分别保存配置，修改一侧时保留对侧凭据；客户端密码绑定目标、模式和用户名，服务端保存带盐密码验证数据。运行实例默认只消费创建时捕获的配置快照；FTP 工作台内显式保存客户端配置时原地采纳到同一实例的例外由 [SESSION_LIBRARY](SESSION_LIBRARY.md) 的“操作效率”拥有。临时 FTPS/FTP 实例没有保存资产身份，一次性明文密码在连接器创建运行时之前从参数中剥离并移入该运行时的零化内存槽，不进入 Session handle 参数、`session-connected` 事件、持久化或凭据存储；运行时关闭（含断开）时清除该槽，保留实例的重试或再次启动必须重新输入密码，临时实例参数中的外来 `credential_account` 也不会被采用。临时实例另存为资产时必须重新提供秘密或显式保存凭据，配置保存要求先另存为资产。已保存资产的连接只按归属该资产的引用从安全存储加载秘密，明文 `password` 会被剥离而不会回退。FTPS 两个通道均要求 TLS，客户端使用系统信任和会话显式选择的附加证书，同时校验目标身份。服务端生成的证书使用该代次凭据记录保存，导入的证书与私钥由 Rust 从用户选择的文件加载。会话可导出公开证书，WebView 无权读取私钥。显式 FTPS 失败即结束连接，明文 FTP 是单独选择的模式。

FTPS 自测时，客户端连接同一会话中正在监听的回环端点，并且没有指定附加证书，可用该运行实例自生成的公开证书作为此次连接的信任根，仍校验证书有效期和地址身份。证书来自本地运行实例。远端、其他会话和导入的服务端证书沿用原有信任路径。

### WebView 文件访问边界

主 WebView 不拥有通用文件系统读写 capability，也不注册 `tauri-plugin-fs` 作为前端直接文件通道。Session Library 交换（导出/导入预览/重预览/应用）、Evidence Capture 抓包保存/回放打开/副本导出、TRDP 抓包打开与保存、journald 导出与 Command Set 导入导出统一由 Rust 后端直接打开系统原生文件对话框并暂存选定路径，WebView 不向后端传入任意本地文件路径。**尚未完成同一迁移的已知边界**：WebView 仍持有 `dialog:allow-open` / `dialog:allow-save`，文件传输（源文件与下载目录）、TRDP XML 与工作区导入等入口仍把 JS 选定路径回传后端；它们依赖 Tauri 对话框的用户选择语义，不是与 WebView 隔离的 Rust 暂存边界，属于后续版本必须收敛的文件访问债（见 [TESTING](../community/TESTING.md#v072-独立设计审查未覆盖项)）。`scripts/check-tauri-blocking-contract.mjs` 只静态检查命令体直接出现的阻塞 I/O；helper 间接调用的阻塞路径仍须人工核对，不能把门禁通过当作完整覆盖证明。

需要新增前端文件访问能力时，必须先证明 Rust 边界无法合理承载，并为实际目录设置最小 scope；禁止恢复全盘通配形式的 WebView 文件权限。

终端剪贴板是当前唯一的 WebView 系统访问例外：前端只经 Tauri `clipboard-manager` 的文本读写 capability（`clipboard-manager:allow-read-text` / `allow-write-text`）访问系统剪贴板，不注册 `navigator.clipboard` 或其它通用剪贴板通道。剪贴板读取结果必须区分“空”和“不可用”，失败要由 UI 明确告知用户；不得为该能力扩展到文件、图片或任意二进制剪贴板格式。

### Windows 特权操作

主 GUI 进程保持普通权限。虚拟串口等需要系统权限的操作，在正式安装场景通过受控服务执行，并限制 IPC API 与调用者身份；服务不可用或 Debug 开发场景使用明确的 `direct-uac-on-demand`。Release 下该回退只允许从 Windows Program Files 中的受保护安装目录启动；用户可写 portable 目录不具备可信资源边界，helper 必须拒绝提权执行其中的 `setupc.exe`。该回退不是 shell/batch 透传：普通 GUI 通过随机本地命名管道启动**当前 TauTerm 可执行文件本身**的窄类型 one-shot helper，helper 与 GUI 双向核对 pipe 对端 PID，只接受固定的 install/create/cleanup 请求，并在特权侧自行派生可信 resource/ownership 路径。Local Shell 的管理员 child 是另一条独立的一次性提权路径，不等于给主应用提权。

Local Shell 的管理员 child 只允许白名单内的受保护系统 Shell：System32 的 `cmd.exe`、System32 Windows PowerShell 与存在时的 Program Files PowerShell 7。父进程在发起 UAC 前就拒绝自定义/WSL/Git Bash/MSYS2/Cygwin/Nushell 以及任何带启动参数或位于用户可写路径的配置；提权 helper 不信任管道里的可执行文件或参数，而是从 Windows 已知文件夹 API 解析受保护根，规范化并确认文件仍在受保护根内后，只使用固定参数（`cmd /D`；PowerShell `-NoProfile -NoLogo`）启动。管道只承载固定 Shell 类型、绝对工作目录与经校验的环境变量行，未知字段直接拒绝。双向身份认证同时校验 PID 与映像：GUI 要求两条管道的客户端 PID 等于 `ShellExecuteExW` 返回的 helper 进程 PID、该进程仍存活且映像为当前 TauTerm 可执行文件；helper 要求两条管道的服务器 PID 相同、不等于自身且映像为同一个 TauTerm 可执行文件。任一项失败都终止 helper/关闭管道，不发送也不执行配置，不回退到普通权限或其它 Shell。信任边界细节与代码锚点由 [LOCAL_SHELL.md](LOCAL_SHELL.md#windows-管理员-shell-信任边界) 拥有。

Windows 虚拟串口的 endpoint ownership 统一存放在受保护的机器级目录 `%ProgramData%\TauTerm\virtual-port`。该目录的 DACL 禁止普通 Authenticated Users 写入，只允许读取；SYSTEM/Administrators 才能修改。TauTermService 与 direct-UAC helper 共用这一本 ledger，普通 GUI 只能读取，因而用户态状态文件不能被篡改成“删除第三方 bus”的特权授权。该目录同时保存 `com0com_state.json` 账本、`temporary-driver-pair.json` 临时对恢复标记、`tauterm-service.log` 与轮转 `.log.1`；这四个活动状态文件属于同一特权状态面，必须采用同一来源校验。目录 ACL 只约束之后创建的文件，因此每个活动状态文件都必须是常规文件（不是重解析点、硬链接数为 1 且可读取硬链接数）且所有者是 SYSTEM 或 Administrators 才被信任；特权入口首次接管目录时先验证并隔离不可信活动状态文件（可删除的文件直接删除，非空或受保护目录改名隔离，不中断 bootstrap；之后每次读取仍按来源 fail closed）；服务打开或轮转日志前还会再次校验目标路径。任何读者（含普通 GUI）读到不可信账本或标记都按“无归属”fail closed，绝不据此读取、改名、追加或删除驱动 bus。时间戳账本备份和原子写临时文件不是信任证据，内容从不被读取用于授权；卸载清理按已知模式删除它们。ledger 同时记录 owner PID；另一个仍在运行的 TauTerm 实例拥有的 endpoint 不能被服务/helper 当作 orphan 回收。服务重启后的 v2 握手会按已验证的 GUI PID 重新接管仍存在且驱动映射一致的 endpoint。任何删除动作都必须在执行 `remove` 前再次确认当前 bus 的 CNCA/CNCB→COM identity 与 protected ledger 完全一致；仅凭旧 bus 号绝不能授权删除。

Windows 安装器将共享驱动的归属记录在当前 com0com 服务的注册表键上。驱动服务被移除并重新注册后，新实例需要独立的归属证明。安装器与服务、direct-UAC helper 共用驱动变更互斥锁，检查端口、卸载驱动和清理账本在同一事务内完成。只有 SCM 明确报告驱动不存在（`ERROR_SERVICE_DOES_NOT_EXIST`），且本次安装成功，安装器才登记归属；SCM 访问/查询失败按“未确认缺失”fail closed，不据此宣告驱动未安装。已有驱动直接复用。在线升级保留归属值和端口账本；TauTermService 为不存在的驱动安装临时端口对时，先把自己的精确 COM 身份和安装前 bus 集合原子写入 protected 状态目录的 `temporary-driver-pair.json`，再验证实际新增 bus 恰好一个且 CNCA/CNCB→COM 映射与显式请求完全一致，才能按实际 bus 移除并删除标记，不能只凭 bus 集合差删“新 bus”。若后验不可读、映射不唯一、移除失败或进程中断，标记保留；下一次显式安装/创建重试或特权启动孤儿清理只移除匹配该精确映射且不在安装前 bus 集合中的新 bus，随后清除标记，绝不把已安装驱动当成已初始化完成而遗留无主临时对。无法解析的不完整标记不包含可授权删除的完整身份，特权入口会记录并丢弃它，避免损坏文件永久阻塞后续恢复。手工覆盖安装/升级与 `/UPDATE` 一样，必须在 Tauri 复制文件之前完成两件事：先关闭运行中的 GUI（在线更新由 updater 发起；手工非静默安装先提示，取消则服务尚未被触碰时中止；静默安装直接关闭；tasklist 探测失败按可能仍在运行处理），并轮询确认 `tauterm.exe` 真正退出，确认失败则在触碰服务前中止；再停止并轮询确认 `TauTermService` 真正退出，确认失败则中止安装，而不是在锁定状态下复制文件或留下失去后端的 GUI。正式卸载只在归属值有效、端口查询成功、输出为空且本次 `setupc uninstall` 成功时才移除驱动；端口仍存在、查询/卸载失败、`setupc.exe` 缺失或服务未确认停止时，驱动、`TauTermInstalled` 归属值与 endpoint 账本都保留，供后续重试，不把共享驱动悄悄转成无主状态。仅当服务已确认停止且驱动归属已释放（无 marker，或 marker=1 且上述 uninstall 成功清 marker）时才删除账本；清理账本时从 Windows 获取机器级数据目录，跳过重解析目录，只删除账本、它的备份与原子写临时文件、pending 临时对标记与临时文件、服务日志、轮转日志和空目录。安装器与卸载器不直接 `ExecWait setupc`，也不把退出码/输出写到用户可写的临时文件：随包的 `tauterm-setupc.exe` 只接受 `install 0 - -`、`remove 0`、`list`、`uninstall` 四个固定命令，自己执行 `setupc.exe --silent …`，以 90 s 为完成期限，超时后经 kill-on-close Job Object、有界 `try_wait`、验证后的进程终止及固定有界 drain 宽限返回 124；`taskkill` 使用 `GetSystemDirectoryW` 解析的绝对路径而非可被用户覆盖的 `SystemRoot`，且仅在无 Job 或验证仍未退出时兜底（无 Job 时先于子进程存活期间执行 `/T`）。输出经 `nsExec::ExecToStack` 直接捕获；`list` 输出仅在去除空白后为空时才算“无端口”，任何诊断文本都保留驱动。helper 缺失/启动失败返回 127，非法参数返回 2。`tauterm-setupc.exe`、`tauterm-service.exe` 与 TRDP bridge 一样由 `prepare-service-bin.js` 按当前构建 profile/target 解析并随安装包分发，发布 staging 校验其存在。

Release 构建无法连接服务时进入 `direct-uac-on-demand` 并记录真实服务故障；只有受保护的 Program Files 安装目录允许真正进入 helper 提权事务，portable/user-writable release 会在 helper 边界 fail closed。Debug 构建从启动时就处于该后端。普通启动阶段只读取 protected ownership 与 SCM 驱动状态；`setupc list` 只由 TauTermService 在 owned ledger 或待对账的 pending 临时对标记存在时对账使用，两者皆空时不运行 setupc，也不主动执行 direct-UAC cleanup，不因为“只读探测”触发 UAC；创建、安装或手动清理等用户明确动作才允许进入特权流程。所有产品 `setupc` 调用必须使用 `--silent`，并由特权上下文在全局 mutation lock 内完成状态枚举、bus/COM 分配、install 和安装后实际映射核验，禁止普通 GUI 预分配 bus，也禁止接受 com0com 的交互式“换一个 CNCA/CNCB 标识符”作为成功结果。

App ↔ TauTermService 的窄 IPC 握手携带显式协议版本，版本不匹配必须作为独立错误拒绝，而不是退化成模糊的 read failure；服务命名管道拒绝 remote clients，并在同目录可执行文件/PID 校验后为每个 GUI 连接建立独立处理线程，使多个 TauTerm 实例可以同时使用同一特权服务。每条连接必须先完成 hello，后续请求的 client_id 必须与该连接绑定值一致；com0com mutation 仍由共享 manager 与全局 mutex 串行化。管道断开本身不再等同于 GUI 退出：服务仅在已验证 GUI 进程实际退出后才清理该连接 endpoint，短暂 pipe 断开/重连保留 active ownership，避免旧连接线程与新连接 re-adoption 竞态误删仍在使用的端口。服务写响应失败时，只立即回滚该 `create_endpoints` 请求新建且未获确认的 endpoint；`hello` 接管的既有 endpoint 属于仍在运行的 GUI，不得因握手响应失败被销毁或从账本移除。客户端 pipe 操作超时提高至 120 s 以覆盖较慢的多步 setupc 操作，但多步事务仍可能超过客户端等待，未获确认的新建资源由服务端回滚作为兜底；服务端在每个 GUI 连接线程中使用单一有界 subprocess runner，超时后打开失败断路器并返回操作/PID/是否仍存活/输出摘要。断路器仅属于当前特权进程：常驻服务中持续到服务/系统重启；direct-UAC helper 每次显式操作都是新进程，下一次重试会重新探测并运行，错误文案重启服务/Windows 是恢复可能挂起的 PnP 状态。服务没有可见 stderr，因此每次服务启动时若 `tauterm-service.log` 已达到 2 MiB，先以一次原子重命名轮转为单份 `.log.1` 再追加（运行中的同一进程不按大小切分），卸载器在释放归属时清理该日志与轮转文件。驱动状态必须区分 `registered`、`running` 与退出码，SCM 错误必须 fail closed：只有 OpenService 成功才形成“已验证已注册”状态；`registered` 在非 1060 的 SCM 访问失败时保持 true 仅表示“不据此宣告缺失”，启动健康和状态必须用退出码/verification 将其记为 Degraded 未验证；只有 `ERROR_SERVICE_DOES_NOT_EXIST` 才确认缺失。`driver installed` 不等于驱动在运行，`privileged management backend available` 是独立状态，日志和 UI 不得混为“虚拟串口全部就绪”。驱动已注册但停止时显式尝试 SCM 启动：显式安装/修复动作返回启动错误；创建路径记录真实错误后仍进入有界 setupc（恢复根设备可能让 PnP 启动驱动），最终失败才上报给创建调用方。

### Windows 子进程可见性

Release 构建是 GUI 子系统（`main.rs` 的 `windows_subsystem = "windows"`），主进程自身没有控制台。因此任何 console 子系统子进程（`wsl.exe`、`setupc.exe`、`taskkill`、TRDP 原生 bridge、crash helper）都会被 Windows **新分配一个控制台窗口**，即使 stdio 全部重定向也不例外，用户看到的是“黑框一闪而过”。

所有通过 `Command` 启动的后台探针、探测与助手进程必须经 `src-tauri/src/kernel/process.rs` 的 `hidden_command`，由它在 Windows 上设置 `CREATE_NO_WINDOW`，其它平台等价于普通 `Command::new`。需要用户真正看见的程序（`explorer` / `open` / `xdg-open` 打开系统文件管理器）继续使用裸 `Command::new`，但必须在同一行标注 `// visible-launcher: <理由>`，让例外在评审中可见。

UAC 提权 helper 是本边界之外的显式例外：它们必须用 `ShellExecuteExW("runas")` 启动（`Command` 无法发起 UAC），并以 `nShow = 0`（SW_HIDE）自身隐藏窗口，因此不会闪出控制台；对应代码是 `src-tauri/src/plugins/local_shell/elevated.rs` 与 `src-tauri/src/virtual_port/elevated.rs`。新增提权 helper 必须同样显式设置 `nShow`，不能依赖默认显示状态。

`npm run check:windows-spawn` 锁定该边界：它扫描 `src-tauri/src` 下所有 Rust 源码，拒绝 `kernel/process.rs` 之外未标注的 `Command::new`，并断言该模块仍拥有 `hidden_command` 与 `CREATE_NO_WINDOW`。它不覆盖 `ShellExecuteExW`（提权路径）与 `portable-pty` 的 pseudoconsole 启动路径（不产生可见窗口）。

### 崩溃诊断与本地证据

System Log 只能覆盖仍能返回到 Rust 控制流的故障；native exception、驱动/FFI 导致的进程级异常可能在业务日志写入前直接终止进程。TauTerm 因此在 GUI 启动早期安装一层**本地、有限、非上传式** crash diagnostics：

- Rust panic 记录版本、时间、PID、线程、源位置、经系统日志同一规则脱敏的 panic payload 与 backtrace；
- Windows 正常启动时预先拉起同一可执行文件的普通权限 crash-helper；helper 启动后必须核验自己的实际父进程 PID 与目标 TauTerm PID 一致，单独伪造命令行 PID 不能获得进程转储能力。未处理 native exception 的过滤器只向已建立的私有 pipe 写入固定大小异常上下文并短暂等待，真正的 `MiniDumpWriteDump(MiniDumpNormal)` 在独立 helper 进程中执行，随后主进程返回正常 Windows/WER 异常处理链；
- crash artifact 正常保存在当前用户本地应用数据目录下的 `TauTerm/crash`；开发/E2E 构建使用标识隔离的 `<local-app-data>/<identifier>/crash`，被拒绝的标识使用 PID 隔离的临时根（见“开发与 E2E 数据隔离”）；只有无法解析用户目录时才使用带 PID 的临时 fallback。Unix 目录/文本报告分别收紧为仅当前用户可访问/读写，并按数量上限清理旧文件；应用不会自动上传、网络发送或并入普通 Session/System Log；
- 普通“导出诊断”只包含 crash artifact 数量与当前平台是否具备 native minidump 能力，不复制 dump 正文。诊断包（schema 3）的字段清单与脱敏边界由 [OBSERVABILITY_TOOLS.md](OBSERVABILITY_TOOLS.md#诊断与性能合同) 维护；日志正文与 Session 记录不进入诊断包（需要日志时由用户自行导出日志目录）。

即使使用 `MiniDumpNormal`，dump 仍可能包含线程栈和与崩溃现场有关的进程内存片段，必须视为潜在敏感诊断材料。产品不得静默上传、共享或扩大为 full-memory dump；用户主动提供 dump 时也应按敏感调试资料处理。

### Native helper 与动态库

TRDP sidecar、抓包库等 native 依赖只能从受控位置解析。生产构建不能把当前工作目录当成可信可执行文件/DLL 搜索源。

Local Shell 的随包 ConPTY 引擎（`conpty.dll` + `OpenConsole.exe`，来源与许可证见 `THIRD_PARTY_LICENSES.md`）同样按受控顺序解析：先 `<安装目录>/conpty/<arch>/`，仅开发构建再尝试仓库 `<manifest>/vendor/conpty/<version>/<arch>/`，最后才是可执行文件同目录的扁平诊断副本。发布布局只包含前者的受校验副本；扁平副本不参与发布布局，也不属于 `npm run check:conpty` 的哈希校验范围，不能作为免安装分发的可信来源。引擎由驱动在首次创建 PTY 前按绝对路径预加载，不从当前工作目录或 PATH 搜索；`OpenConsole.exe` 必须与 DLL 同目录，因为 DLL 会启动该 host。

### 打包与更新

构建产物由平台 CI 生成，更新包按 Tauri updater 的签名链校验，发布流程对此保持 fail-closed。Rust 更新策略是运行模式、精确查询目标和安装权限的唯一来源：开发/调试或未知安装身份的构建仅支持手动查询新版本及更新说明；平台没有对应发布目标时明确不可用。只读查询可以显式选取当前平台的默认精确目标，但不代表当前进程具有该安装包身份。

WebView 静态 updater 权限仅允许查询。只有非调试且原生 bundle 身份与受支持发布目标一致时，Rust 启动阶段才向主窗口授予独立下载与安装权限；macOS 还必须确认真实 `.app` 容器，不能仅信任上游默认的 App 类型。不授予合并下载安装权限。开发态即使绕过界面直接调用下载/安装 IPC 也必须被 ACL 拒绝。生产安装版的自动检查和用户操作流程见 [UI_FOUNDATION.md](UI_FOUNDATION.md#更新器交互与生命周期)。

正式更新清单只发布经过发布流水线验证的 exact bundle targets，例如 Windows NSIS 使用 `windows-x86_64-nsis`。[目标目录](../../src-tauri/updater-targets.json)是运行时策略、发布清单组装和公网产物验证共用的唯一来源，包含平台、架构、安装包身份、资产后缀与只读查询默认项。CI 必须持续验证 Rust/JS updater 版本配对、exact target 清单和签名产物，不能增加通用兼容键或用宽泛 fallback 掩盖安装身份与发布资产不一致。

更新清单的传输本身没有签名，只有下载的产物有签名，因此运行时启用 `requireSignedVersion`：客户端插件（`tauri-plugin-updater` 2.14.0）只解析签名 trusted comment 中的 `version` 并与清单公告版本比较，缺失或不一致即拒绝安装，从而不能把旧版本的真实签名配上虚高的 version 强制降级；该版本插件**不**校验 trusted comment 里的 `file` 字段，因此不得声称客户端会校验文件名。发布脚本在组装与公网复验阶段同时校验 `version` 与 `file`，缺少任一字段或与公告不一致的签名在该版本被拒绝发布；这是发布侧的 fail-closed 边界。签名密钥轮换的桥接发布规则见 [RELEASING.md](../community/RELEASING.md)。安装权限仍只由 Rust 的安装身份判定授予（见 [UI_FOUNDATION.md](UI_FOUNDATION.md#更新器交互与生命周期)）。Windows 采用 perMachine 安装，更新时以 `passive` 模式请求一次管理员确认并自动重启；界面在确认前说明会中断当前连接并请求管理员权限。Windows 安装包不内嵌 WebView2 离线安装器：`bundle.windows.webviewInstallMode = downloadBootstrapper` 由矩阵锁定，只有目标机器缺少运行时，NSIS 安装器才在安装期联网下载 bootstrapper 并安装；已有合格运行时的机器不会下载运行时。`bundle.windows.minimumWebview2Version` 与矩阵地板一致：已安装但低于地板的运行时由安装器尝试通过 Edge Update 升级；升级失败或被忽略时，应用启动期仍按平台地板 fail-closed 退出。首次安装若缺少运行时且无网络，安装器会因 WebView2 下载/安装失败而中止并提示重新运行安装器；离线首装不是默认交付承诺，需要预装运行时或另行分发离线安装包。`scripts/stage-release.js` 校验实际生成的 `target/release/nsis/x64/installer.nsi` 使用矩阵声明的在线模式与最低版本、且不嵌入离线安装器（规则由 `npm run check:windows-webview` 自测）。2026-12-17 的 Windows 安装包实测由 299.8 MB 降至 14.4 MB；Windows 发布资产与 `latest.json` 的更新目标都是这一个安装包，因此自动更新同样只下载该小包。托管 Windows CI 已预装合格运行时，不覆盖无运行时首装与旧运行时升级这两个分支；变更分发策略或版本地板时，发布前必须按 [TESTING.md](../community/TESTING.md#manual-validation-that-still-matters) 分别在无 WebView2 的干净 Windows VM（缺失分支）和装有低于地板运行时的机器（升级分支）上做手工验证并留证据。

Windows Authenticode 发布者签名当前尚未启用：开发阶段的 NSIS、主程序、service/setupc/TRDP helper 可能没有 publisher signature。这个限制必须在平台支持文档中明确披露；进入广泛生产分发前，需要恢复 Authenticode + RFC 3161 时间戳并在 CI 中验证 signer/timestamp。

依赖风险由 Dependabot 与定时 Dependency Security workflow 持续检查；npm 生产依赖高危 advisory 和 RustSec advisory 会形成明确失败/报告。许可证合规与漏洞风险是两个独立合同，不能用其中一个替代另一个。

修复传递依赖公告时优先更新当前依赖范围内的锁定版本；若修复跨越上游组件的依赖边界，则同步升级直接依赖并重新验证其接口。Updater 的 Rust core 与 JavaScript bindings 成对精确锁定，仅启用 TLS 与系统代理，按[当前发布资产合同](../community/RELEASING.md)直接消费原生安装包；不编译旧式 ZIP 更新包解压路径，macOS 必需的 app archive 支持仍由上游平台依赖提供。不能通过忽略公告或放宽 HTTPS、签名校验规避失败。

正式 bundle 前会从锁定的 Cargo/npm 依赖图生成第三方依赖 notice，并与 TauTerm 自有许可证、TCNOpen MPL 许可证和特殊第三方清单一起进入安装包；Windows 再包含 com0com GPL/来源材料。发布流程在公开稳定版本成为 latest updater 之前验证产物集合、签名、合规资源和可下载内容，并把 com0com 对应官方源码作为同一 Release 的 fail-closed 资产。

卸载不是“删掉安装目录”而已：卸载器先请求服务停止，并轮询最多 120 s 确认 `tauterm-service.exe` 真正退出（覆盖服务回收端口最多三轮 30 s 的驱动重试）；服务仍在运行时账本保留，宁可留下文件也不抹掉唯一的归属证据。服务已停止时，只有驱动归属已释放（无 marker，或 marker=1 且空端口列表与 `setupc uninstall` 均成功并已清 marker）才删除 endpoint ownership 账本；marker=1 但端口仍在、查询/卸载失败或 `setupc.exe` 缺失时，驱动、marker 与账本一并保留供下一次卸载/清理重试。凭据 vault 与崩溃转储位于 `%LOCALAPPDATA%\TauTerm` 而不是 bundle id 目录，卸载时与账本一并清除，不依赖“删除应用数据”勾选；Tauri 的 `%APPDATA%\<bundle id>`、`%LOCALAPPDATA%\<bundle id>` 由卸载器的“删除应用数据”勾选决定（静默卸载默认清理）。所有用户可写数据树的删除由 `RemoveTreeNoFollow` 显式遍历：遇到 junction/符号链接只删除链接本身，绝不进入目标；被提升权限的卸载器不使用会跟随重解析点的 `RMDir /r`。该模板默认块被 hooks 关闭并由同样的安全遍历接管。

Linux 调试探针权限通过安装包携带的 udev 规则交付：`src-tauri/tauri.linux.conf.json` 把规则映射到 `.deb`/`.rpm` 的 udev 目录；AppImage 不写宿主机规则，也不引入特权服务。规则内容、匹配范围、组/uaccess 语义、失败指引与用户手册由 [RTT.md](RTT.md#探针设备权限) 单一拥有；`npm run check:linux-udev` 在 CI 中校验规则与打包映射。

更新通道显式分为 stable 与 prerelease：stable 构建内嵌 `/releases/latest/download/latest.json`，prerelease 构建通过 [tauri.prerelease.conf.json](../../src-tauri/tauri.prerelease.conf.json) 内嵌专用 `updater-prerelease` 通道的 `prerelease.json`；客户端不按 UA/请求头/环境切换通道，也不在通道间 fallback。`updater_policy.rs` 从编译进构建的 endpoints 推导 `channel`（`stable|prerelease|custom|invalid`）。仅单个非空的其他地址可作为 custom，空列表、空白地址或多个地址均判为 invalid 并禁用更新，channel 与版本不匹配时 updater 进入 `unavailable`；因此 stable 用户不会收到 prerelease，prerelease 构建也不能悄悄退回 stable。alpha/beta/rc 发布只写 `prerelease.json`，绝不替换 stable `latest.json`；发布脚本拒绝同一资产集携带两个通道的清单，并在回滚时先恢复通道指针再删除版本发布。bridge 轮换规则对 prerelease 同样要求 `bridgeVersion` 精确匹配（含 `-rc.N`）。通道语义、升级/回滚与 opt-in 方式由 [RELEASING.md](../community/RELEASING.md) 拥有；`scripts/test-updater-release-channel.mjs` 与 `scripts/drill-updater-key-rotation.mjs` 锁定脚本行为。

签名信任与发布状态：普通发布只信任 `src-tauri/tauri.conf.json` 中嵌入的 active updater 公钥。声明的桥接发布可在 `src-tauri/updater-bridge-pubkeys.json` 列出旧公钥（仅当 `bridgeVersion` 精确等于本次发布版本时生效），用于“新包内嵌新公钥、但由旧私钥签名”的轮换桥接；桥接发布后必须在下一个发布 PR 中移除旧公钥，否则信任窗口无法关闭。发布状态机、取消/回滚与密钥轮换步骤的唯一归口是 [RELEASING.md](../community/RELEASING.md)，此处只固定客户端与脚本的信任规则。macOS 发布门对真实构建出的 `.app` 运行 `codesign --verify --deep --strict`、`codesign -dv` 与 `spctl -a -vvv` 并上传证据；未签名构建只能以 `unsigned` 声明通过该门（证据必须显示 codesign 失败且 Gatekeeper 拒绝），`signed`/`notarized` 声明缺少对应证据即失败，不得把未签名包描述为已签名。

具体平台支持矩阵和发布步骤属于社区工程文档，不在本文复制。

## 信任边界

```mermaid
flowchart LR
  GUI["普通权限 TauTerm"] --> API["窄 IPC / 系统 API"]
  API --> Service["必要时的特权服务/helper"]
  GUI --> Store["凭据抽象"]
  Store --> OSStore["系统安全存储"]
  Store --> Vault["加密 vault 回退"]
  Build["发布流水线"] --> Signed["签名产物"]
  Signed --> Updater["客户端验证后更新"]
```

## 设计边界

- 不能为了方便让主应用长期以管理员/root 权限运行。
- 特权 IPC 只暴露最小动作集合，并验证调用者和资源范围。
- Windows 直连 UAC fallback 不在普通启动阶段执行需要特权的 `setupc` 探测/清理；启动恢复属于 TauTermService，直连路径只在明确动作中提权。
- 密码、私钥、token 等不得进入普通日志或文档示例。
- WebView 不获得没有当前功能需求支撑的通用文件系统 capability；用户通过 dialog 选择路径不等于授权前端任意文件 I/O。
- 运行时可覆盖 native helper 的机制只能用于明确的受信开发场景，不能让导入配置变成任意代码执行入口。
- Crash diagnostics 默认仅本地、有限保留；自动采集不得使用 full-memory dump，也不得建立隐式上传通道。
- 安装/更新状态与应用版本元数据必须由发布流程验证，不能靠 README 手工同步。
- Updater 运行资格由生产 bundle 决定；开发态不访问正式 endpoint，正式 manifest 不提供为开发运行准备的通用平台 fallback。
- 安全漏洞披露流程只在根 `SECURITY.md` 维护。

## 代码锚点

- `src-tauri/src/security/`
- `src-tauri/platform-matrix.json` 与 `scripts/platform-matrix.mjs`（支持矩阵唯一定义与公开表生成/校验）
- `scripts/lib/windows-webview-policy.js` 与 `scripts/test-windows-webview.mjs`（Windows WebView2 分发策略门禁及自测）
- `src-tauri/src/platform_profile.rs`（运行期平台能力唯一来源，失败即关闭）
- `src-tauri/src/runtime_health.rs`（启动健康分级：Fatal / Degraded / Info / Ok）
- `src-tauri/src/app_identity.rs`（构建模式标识与数据根隔离）
- `src-tauri/src/fault_injection.rs`（仅 debug/E2E 的启动故障注入）
- `src-tauri/src/updater_policy.rs`（更新器运行资格与通道策略）
- `src-tauri/src/virtual_port/`
- `src-tauri/src/plugins/local_shell/elevated.rs`
- `src-tauri/src/plugins/local_shell/elevated_policy.rs`
- `src-tauri/src/bin/`
- `src-tauri/src/crash_diagnostics.rs`
- `src-tauri/src/kernel/process.rs`
- `src-tauri/tauri*.conf.json`
- `src/hooks/useUpdater.ts`
- `scripts/prepare-service-bin.js`
- `scripts/stage-release.js`
- `scripts/assemble-release.js`
- `scripts/check-windows-spawn.mjs`
- `scripts/check-linux-udev.mjs`
- `src-tauri/linux/udev/`
- `src-tauri/tauri.linux.conf.json`
- `src-tauri/updater-bridge-pubkeys.json`
- `scripts/lib/updater-trust.js`
- `scripts/publish-release.mjs`
- `scripts/verify-macos-signing.sh`
- `.github/workflows/release.yml`

## 何时更新本文

修改凭据后端、权限模型、服务/helper IPC、native 加载路径、Windows 子进程可见性边界、崩溃诊断/转储策略、打包信任边界、更新签名/发布验证策略时，必须同步更新本文。

Tauri/Windows 平台权威资料见 [PLATFORM_SECURITY.md](../knowledge/PLATFORM_SECURITY.md)；第三方分发和许可证依据见 [LICENSE_COMPLIANCE.md](../knowledge/LICENSE_COMPLIANCE.md)。
