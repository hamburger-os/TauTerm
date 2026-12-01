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
