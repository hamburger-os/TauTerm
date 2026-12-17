# 平台与安全权威知识索引

## Tauri v2

### 权威来源

- Tauri Security: https://v2.tauri.app/security/
- Capabilities / permissions: https://v2.tauri.app/security/capabilities/
- Updater plugin: https://v2.tauri.app/plugin/updater/
- Updater JavaScript 生命周期与资源释放: https://v2.tauri.app/reference/javascript/updater/
- 动态能力授权: https://docs.rs/tauri/latest/tauri/trait.Manager.html#method.add_capability
- Windows Code Signing: https://v2.tauri.app/distribute/sign/windows/
- Configuration: https://v2.tauri.app/reference/config/

TauTerm 的 IPC 能力、CSP、资源打包、sidecar/updater 等设计必须与当前 Tauri v2 文档一致。平台专属配置覆盖规则也要按 Tauri 配置合并语义核对，不能假设数组/资源一定自动合并。

## Windows 安装/卸载、WebView2 分发与单实例

- Tauri Windows installer / NSIS hooks：https://v2.tauri.app/distribute/windows-installer/ 。Tauri 生成的 NSIS 模板通过 `NSIS_HOOK_PREINSTALL` / `POSTINSTALL` / `PREUNINSTALL` / `POSTUNINSTALL` 扩展安装生命周期；hook 文件在模板靠前位置 `!include`，所以不能把 installer `Function` 或会固化头的指令放在 hook 顶层。模板在 perMachine 安装中通过 `SetShellVarContext all` 选择 all-users 上下文，只有它自己的“删除应用数据”分支会切回 `current`。TauTerm 替换该分支时必须自己恢复上下文，否则 `$APPDATA`/`$LOCALAPPDATA` 指向 all-users profile。
- WebView2 Evergreen 与 Fixed Version 分发：https://learn.microsoft.com/microsoft-edge/webview2/concepts/evergreen-vs-fixed-version 。Evergreen 运行时由离线安装器或在线 bootstrapper 初次安装后自动更新；Fixed Version 需随应用打包。TauTerm 选择 Evergreen + 在线 `downloadBootstrapper`（不内嵌离线运行时；目标机缺少运行时由安装器在安装期联网获取），并把支持矩阵声明的最低版本同时下达到安装器 `minimumWebview2Version` 与应用启动门，不能把“已安装”当作“版本满足地板”。分发策略由 [PLATFORM_SECURITY 模块文档](../modules/PLATFORM_SECURITY.md#打包与更新)拥有。
- WebView2 浏览器参数与提升权限宿主：https://learn.microsoft.com/microsoft-edge/webview2/concepts/webview-features-flags 。提升权限的宿主会忽略通过本机环境变量设置的 WebView2 参数，必须在代码里通过 `AdditionalBrowserArguments` 传入；生产构建不应依赖 Chromium 调试旗标，E2E 专用配置的调试端口与 wry 默认开关由 `check:e2e-config` 锁定。
- Windows reparse point / junction：https://learn.microsoft.com/windows/win32/fileio/reparse-point-tags 与 `FILE_ATTRIBUTE_REPARSE_POINT`（https://learn.microsoft.com/windows/win32/fileio/file-attribute-constants ）。对用户可写目录做递归删除/遍历时必须先识别 reparse point，只移除链接本身而不进入目标；`RmDir /r` / 普通递归 API 是否跟随链接不能想当然。
- Tauri v2 single-instance 插件：https://v2.tauri.app/plugin/single-instance/ 。插件用应用 identifier 作用域的锁保证单实例，并把第二次启动的 args/cwd 交给首个实例的回调；回调应负责还原/聚焦已有窗口。Linux Snap/Flatpak 的沙箱会限制 D-Bus 名称，TauTerm 当前发布 deb/rpm/AppImage，不在此范围。

## Linux USB 调试探针权限（udev）

RTT native backend 通过 `probe-rs` 访问 USB 调试探针；Linux 上普通用户访问 `/dev/bus/usb/*`、hidraw 等设备节点需要 udev 授权。相关规则、打包映射和用户指引必须以下列一手资料为准：

- probe-rs Probe Setup：https://probe.rs/docs/getting-started/probe-setup/ 。非 root 访问 Linux 调试探针需安装 udev 规则，放入规则目录后执行 `udevadm control --reload` 与 `udevadm trigger`；仍有问题时才尝试把用户加入 `plugdev` 组（systemd > v258 要求该组为 system group）。同页说明 macOS 上 CMSIS-DAP、ST-Link、J-Link、FTDI 均无需额外驱动。
- probe-rs 上游 udev 规则：https://probe.rs/files/69-probe-rs.rules 。该文件按 probe-rs 支持的探针维护 VID/PID 列表，文件头注明基于 OpenOCD 规则、GPL-2.0。TauTerm 不复制其正文，只依据锁定版本 `probe-rs` 的驱动匹配与该列表中的 VID/PID 事实编写自己的规则（MIT OR Apache-2.0）。
- SEGGER J-Link Linux 资料：https://www.segger.com/downloads/jlink/ 、https://kb.segger.com/J-Link_cannot_connect_to_the_CPU （Linux 包与 USB 连接权限步骤）；J-Link 安装包自带 `99-jlink.rules` 的背景见 https://kb.segger.com/Using_J-Link_VCOM_functionality 。
- systemd udev 规则语义：https://www.freedesktop.org/software/systemd/man/latest/udev.html 。`ATTRS{...}` 沿设备父链匹配，`MODE`/`GROUP` 设置节点权限，`TAG` 为设备打标签，`GOTO`/`LABEL` 控制规则流。该页列出的系统规则目录为 `/usr/lib/udev/rules.d`、`/usr/local/lib/udev/rules.d`、`/run/udev/rules.d` 与 `/etc/udev/rules.d`；Ubuntu 22.04、Debian 12 与 Fedora 等 merged-/usr 系统中 `/lib` 指向 `/usr/lib`，因此 deb/rpm 安装到 `/lib/udev/rules.d/` 会落入 udev 读取的目录。
- `uaccess` 标签语义与 systemd 版本行为：https://www.freedesktop.org/software/systemd/man/latest/sd-login.html （标签把设备访问绑定到活动 seat）；systemd v258 起 `uaccess` ACL 由 systemd-udevd 应用，设置该标签的规则文件名必须以小于 73 的数字开头，且应对除 `remove` 外的 action 生效：https://raw.githubusercontent.com/systemd/systemd/v258/NEWS 。因此 TauTerm 规则采用 `70-` 前缀，并用 `ACTION=="remove", GOTO=...` 保留 add/change 事件。
- Tauri v2 平台配置与 JSON Merge Patch：https://v2.tauri.app/develop/configuration-files/#platform-specific-configuration 。`tauri.linux.conf.json` 自动与主配置合并；对象按键合并，数组整体替换。
- Tauri v2 Debian 自定义文件：https://v2.tauri.app/distribute/debian/#custom-files 。`bundle.linux.deb.files` 的键是包内目标路径，值是按 `tauri.conf.json` 所在目录解析的构建机源文件路径。
- Tauri v2 RPM 配置：https://v2.tauri.app/reference/config/#rpmconfig 与 bundler 实现 https://github.com/tauri-apps/tauri/blob/dev/crates/tauri-bundler/src/bundle/linux/rpm.rs 。`bundle.linux.rpm.files` 同样是“包内路径 → 构建机源文件”映射；`bundle.linux.appimage.files` 只作用于 AppImage，不应承载需要安装到宿主机的 udev 规则。

TauTerm 的 udev 规则以 `MODE="0660"` + `TAG+="uaccess"` 授权，不授予 other 写权限，也不引入 root 守护进程或特权 helper。规则只允许明确列出的受支持探针 VID/PID 与一条精确的 CMSIS-DAP 产品串匹配，禁止厂商通配、PID 通配或子系统级兜底；支持探针集合、规则文件与打包映射由 `npm run check:linux-udev` 共同锁定。当前规则使用 `dialout` 组作为无本地 seat 会话（如 SSH）的回退组。deb/rpm 自动安装该规则；AppImage 不安装宿主机文件，用户需从仓库取得规则并手动放入 `/etc/udev/rules.d/` 或 `/lib/udev/rules.d/` 后重载 udev。

## Windows 权限与服务

涉及以下能力时，应使用 Microsoft Learn 的对应 Win32/Service/Named Pipe 文档：

- Windows 机器级数据目录：[CSIDL_COMMON_APPDATA](https://learn.microsoft.com/windows/win32/shell/csidl)
- Windows 驱动服务注册：[Services registry tree](https://learn.microsoft.com/windows-hardware/drivers/install/hklm-system-currentcontrolset-services-registry-tree)，[打开已有键](https://learn.microsoft.com/windows/win32/api/winreg/nf-winreg-regopenkeyexw)
- Windows Services: https://learn.microsoft.com/windows/win32/services/services
- Named Pipes: https://learn.microsoft.com/windows/win32/ipc/named-pipes
- Process creation/elevation: https://learn.microsoft.com/windows/win32/api/shellapi/nf-shellapi-shellexecuteexw
- Pseudoconsole: 见 [TERMINAL_SERIAL_AUTOMATION.md](TERMINAL_SERIAL_AUTOMATION.md)

TauTerm 的长期原则是主 GUI 保持普通权限，只把必要动作放到窄特权边界。平台 API 允许做某事不等于 TauTerm 应扩大权限范围。

### Windows 崩溃诊断

进程级异常与本地 minidump 以 Microsoft Learn 为权威来源：

- SetUnhandledExceptionFilter: https://learn.microsoft.com/windows/win32/api/errhandlingapi/nf-errhandlingapi-setunhandledexceptionfilter
- MiniDumpWriteDump: https://learn.microsoft.com/windows/win32/api/minidumpapiset/nf-minidumpapiset-minidumpwritedump
- MINIDUMP_EXCEPTION_INFORMATION: https://learn.microsoft.com/windows/win32/api/minidumpapiset/ns-minidumpapiset-minidump_exception_information
- Windows Error Reporting LocalDumps: https://learn.microsoft.com/windows/win32/wer/collecting-user-mode-dumps
- CreateToolhelp32Snapshot: https://learn.microsoft.com/windows/win32/api/tlhelp32/nf-tlhelp32-createtoolhelp32snapshot
- Process32FirstW / parent PID: https://learn.microsoft.com/windows/win32/api/tlhelp32/nf-tlhelp32-process32firstw
- Overlapped communications I/O: https://learn.microsoft.com/windows/win32/devio/overlapped-operations
- WaitCommEvent: https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-waitcommevent
- CancelIoEx: https://learn.microsoft.com/windows/win32/fileio/cancelioex-func

TauTerm 自己只采集最小必要的本地崩溃证据，不把平台提供的 full-memory dump 能力自动打开，也不把 dump 当作普通遥测上传。Windows com0com bridge 应使用 overlapped communications I/O 与 WaitCommEvent，不用固定周期轮询模拟状态事件。确定性 shutdown 使用 CancelIoEx 时，必须仍由 handle owner 收口完成状态并等待线程退出，不能把“发出 cancel”当作资源已经销毁。

## 凭据与加密

TauTerm 当前凭据存储设计由 [PLATFORM_SECURITY 模块文档](../modules/PLATFORM_SECURITY.md) 负责。密码派生和 AEAD 算法实现应依据所使用 Rust crates 的当前官方文档与相应算法规范，不在知识库复制密码学细节。

高风险调整（KDF 参数、密钥生命周期、vault 格式、认证失败处理）必须同时检查：

- 当前依赖库官方文档；
- persisted format 向后/向前兼容边界；
- 跨平台 contract tests；
- 不在日志中泄露秘密。

## 软件更新

Tauri updater 使用签名验证。TauTerm 自己的 release workflow 还会验证最终资产集合、签名和 public download 后再把稳定版本提升为 updater latest。

更新网络故障不得通过关闭证书校验、接受无效主机名或允许不安全传输来规避。Tauri updater 支持请求超时、代理和请求头；涉及网络兼容性时应先保留完整错误链并区分 transport、DNS、proxy、TLS、HTTP、metadata、signature 与 install 阶段，再针对有证据的故障调整实现。任何 fallback 都必须继续保持签名验证和 HTTPS fail-closed 边界。

Updater 的 Rust core 与 JavaScript bindings 属于同一发布基础设施边界。升级时应同步验证两侧解析版本、Windows 安装生命周期和真实 updater asset，不允许依赖宽泛版本范围在构建时静默漂移。

精确目标、自定义查询目标与平台安装行为需结合锁定版本的[官方实现](https://github.com/tauri-apps/plugins-workspace/tree/updater-v2.14.0/plugins/updater/src)核对；不能从面向通用清单的简化示例推断开发进程的安装身份。分离下载与安装时，必须核实下载返回已完成签名校验、安装后各平台的退出/重启行为，以及未安装更新资源的显式释放要求。

外部机制依据以 Tauri updater 文档为准；TauTerm 自己额外的 fail-closed 发布流程属于 [PLATFORM_SECURITY.md](../modules/PLATFORM_SECURITY.md) 与 [RELEASING.md](../community/RELEASING.md)。

## 第三方 native 组件

com0com、TCNOpen、Npcap/libpcap 等组件同时涉及平台安全与许可证。来源/许可证权威索引见 [LICENSE_COMPLIANCE.md](LICENSE_COMPLIANCE.md) 和根目录 `THIRD_PARTY_LICENSES.md`。
