# SSH、SFTP 与远端工程工作流

## 目标

SSH 模块把远端终端、文件管理和远端日志放在同一个认证上下文中，避免每项能力重复建立独立连接和身份状态。

## 当前方案

### 主机身份信任

SSH 使用版本化的本地 `known_hosts.json` 作为主机身份信任源：

- 首次连接：展示 `host:port`、主机密钥算法与 SHA-256 fingerprint，用户明确接受后才持久化；
- 一个 endpoint 可以同时保存多个已经明确接受的 host-key 算法/指纹，不把服务器新增另一种合法算法误判为原密钥发生变化；
- 已知算法且 fingerprint 一致：自动通过，并只更新该算法/指纹记录的 `last_seen`；
- 已知 endpoint 出现新的 host-key 算法：进入独立的 **Additional Key** 状态，界面明确提示该主机已经有其它受信算法；必须再次核对设备身份并确认，不能伪装成“首次见到主机”；
- 同一 host-key 算法的 fingerprint 变化：当前连接始终先拒绝。后端为这次实际观察到的 mismatch 生成一次性 `request_id`；只有对应安全确认对话框仍在有效期内时才能替换该算法的旧信任，替换后必须重新发起连接，不能用任意 host/fingerprint 参数直接覆写信任；
- `known_hosts.json` 使用当前 schema v2。加载时先只读取 schema version：非当前版本或当前版本内容损坏都会先写入持久化 blocked marker，再隔离原文件；因此即使隔离过程中异常退出，以后重启也继续 fail-closed，不会把被隔离的信任库静默降级成 fresh TOFU。只有用户在主题安全确认框中显式“重置信任库”后才创建空的当前信任库，此后所有主机都必须重新核对 fingerprint；
- 设置 → 安全提供 SSH 受信主机管理器：展示 endpoint、算法与 fingerprint，可显式删除单个 endpoint 的全部信任或重置整个信任库；两类破坏性操作都复用公共 `ConfirmDialog`，不会通过普通 Toast 或无确认按钮直接改写信任；
- endpoint key 对 IPv6 做标准化，不让带/不带方括号的同一地址形成两份信任记录；
- 首次/新增算法确认与 Host Key Changed 替换都以独立 `request_id` 关联，不再用 fingerprint 作为 pending key；
- 通用 `ProtocolAdapter::connect()` 不允许绕过 HostKeyVerifier；SSH 生产连接必须走应用层注册的受信连接 contribution；
- TCP/KEX 网络阶段与用户 Host Key 确认分别计时。网络阶段固定 deadline 不包含用户阅读时间；用户安全决策拥有独立的较长上限，确认完成后 KEX 重新获得完整网络 deadline。确认事件无法送达、用户确认过期、信任存储不可用都 fail-closed。
- 服务器出示主机证书（host certificate）时仍 fail-closed：TauTerm 的主机身份信任源只有 `known_hosts.json` 中的指纹，没有 `@cert-authority` 一类的 CA 信任库，无法校验证书的签发授权，因此不能把“证书内公钥的指纹”当作信任依据；该拒绝会以明确原因写入日志，而不是伪装成普通的 host-key 变化或 KEX 失败。

`known_hosts.json` 只保存公开主机身份信息，不保存密码、私钥或 passphrase。

### 认证与连接建立

SSH 把非敏感连接参数与运行时认证秘密拆开：持久化参数只包含 host / port / username / auth method 与 credential reference，hydrate 后再构造 `SshAuthSecret::Password` 或 `SshAuthSecret::Key`。因此“密码和私钥同时存在”这类无效运行态不能进入协议核心。连接流程直接 move 这份运行时秘密，不为会话名称等展示元数据额外 clone 密码/私钥；秘密对象销毁时主动 zeroize。认证失败仍保留 russh 返回的 `partial_success` 与可继续认证方法信息用于诊断，不能把多阶段认证要求误报成普通密码错误。

RSA 私钥签名算法属于 SSH 协商结果而不是固定配置。服务端提供 `server-sig-algs` 时按协商结果选择 `rsa-sha2-*`；未提供 EXT_INFO 时以 `rsa-sha2-512` 做现代算法 best-effort。服务端若明确只接受旧式 `ssh-rsa`/SHA-1，TauTerm 默认拒绝静默降级。客户端握手配置也显式从 russh 默认集合中移除包含 SHA-1 的 KEX/MAC 与 `ssh-rsa` 主机密钥算法，不把上游默认值变化当作安全策略。

连接目标始终以独立的 host + port 传给 socket resolver，不通过字符串拼接构造网络地址；错误消息和界面展示再单独格式化 endpoint。IPv6 因此使用 `[host]:port` 展示，但 resolver 接收不带方括号的原始 IPv6 host。

连接建立 future 直接受调用方生命周期管理，不再额外 spawn 一个可能脱离 Tauri 命令生命周期的后台 connect task；命令取消、超时或 Host Key 拒绝都会通过 drop 取消尚未完成的连接过程，不留下孤儿连接任务。父 Session 一旦创建，首个 PTY 注册、运行态快照和 DataPlane 激活被视为同一个连接事务；任一阶段失败都会统一关闭父 Session，而不是在多个错误分支分别补偿。连接过程只消费已准备或内存中的凭据，不再提交持久凭据。

认证秘密只存在于瞬时连接配置和平台安全凭据存储中。运行时 SSH 配置的 Debug 输出会主动隐藏密码、私钥和 passphrase，并在对象销毁时清零这些字符串缓冲区；Session/Workspace 仍然只保存凭据引用。

### 会话身份展示

新建 SSH 父会话在未填写自定义名称时，把登录身份固化为默认会话名 `SSH @ <username>`；侧栏第一行始终显示持久化会话名，第二行显示网络目标 `<host>:<port>`。默认会话名只在创建时生成，之后修改主机、端口或用户名不会隐式重写会话名；用户自定义名称同样保持不变。IPv6 目标采用 `[host]:port` 形式，避免地址与端口边界含糊。

一份保存的 SSH 配置每次打开都创建独立运行实例并建立自己的认证连接；同一实例内可由父 Session 暴露可创建多个远端 PTY 的通道工厂，多个通道共享该实例的认证连接，不同实例之间不共享认证（D05/D21）。公共 Session 核心管理 child terminal 的生命周期和编号，SSH 插件只负责在同一认证上下文中创建远端通道。SSH `EOF` 是方向性的半关闭，不等同于整个 channel `Close`；收到远端 EOF 后仍允许本端完成必要的写入和关闭握手，本端 shutdown 显式发送 EOF/Close。只有真正 Close 后才拒绝继续 write/resize，不依赖 Rust 对象析构隐式结束协议通道。

`SshRuntime` 的强引用只由 SessionStore 持有的 service / file-transfer / channel-factory capability graph 管理。注册到 `PluginRuntime` 的 `SshAdapter` 自己持有 `SessionRuntimeRegistry<SshRuntime>` 弱索引；该索引不拥有连接、不能延长连接生命周期，失效 weak entry 会被视为运行时不可用并清理。SSH 不使用模块级静态 runtime registry，因此插件实例与其私有运行态索引具有明确 ownership，SessionStore 仍是运行时资源生命周期的单一强 ownership source。

SFTP 和 journald 属于 SSH 的侧通道工作流：它们复用已建立的 SSH 身份/连接资源，通过专用通道工作，不把文件管理或日志读取伪装成终端字节流；通道分工与能力模型见下节。SFTP 文件管理器由启动命令直接取得 `transfer_id`，再用公共传输事件跟踪单次上传/下载，并把“字节已到 100%”与“flush/提交后真正 finished”区分开。文件覆盖使用同目录临时文件 + commit/rollback，目录复制保留空目录；递归传输默认不跟随符号链接，批量 Replace 拒绝替换链接本身，唯一例外是文件管理器里用户显式选中的顶层条目（解析一次并跟随，见下文）；具体事件顺序、冲突策略和状态机由 [TRANSFER.md](TRANSFER.md) 统一定义。

正在使用的 SFTP 浏览视图是非终端使用者：当前活动标签中**展开**的 SFTP 面板在所属 SSH 根连接存活时登记 `sftp_browser` usage holder；默认展开的面板即视为打开的浏览器视图，折叠、切换标签页、断开或卸载时释放。关闭最后一个终端后根连接因该 holder 保持，但主动断开/退出不会因此弹出有损工作确认；释放 holder 本身不会自动关闭已无终端的根，根保持到显式断开/退出。SFTP 批量/删除等文件操作尚未登记为使用 holder 或工作租约，不参与该检查（见产品已知边界）。

### 侧通道能力模型

SSH 的三类通道分工固定：终端是 shell channel，文件工作是 `subsystem sftp` channel，远端命令输出是 exec channel。三者复用同一认证连接但互不越界：exec 通道不承载文件元数据，文件工作不要求远端 shell。

- **SFTP 能力对象**：`SftpCapability` 是一个 SSH 连接内 SFTP 子系统会话的唯一 owner。SFTP 能力只通过 `SshRuntime::sftp()` 以 `Arc<SftpCapability>` 暴露，服务、传输和远程文档都不接触原始 session 或缓存锁。子系统通道在首次访问时惰性打开并缓存；观察到 `Closed|Timeout|Io` 时丢弃缓存，下一次访问自动重建。远端起始目录由 SFTP `realpath(".")`（`canonicalize(".")`）解析，失败时用 `expand_path("~")` 兜底，不回退到 `/`，也不占用 exec 通道。`probe()` 用于能力探测；清理临时产物走 best-effort，失败只记日志，不覆盖主错误。
- **错误分类**：SFTP 命令以统一 `AppError` 拒绝，code 为 `sftp_not_found | sftp_permission_denied | sftp_conflict | sftp_closed | sftp_timeout | sftp_unsupported | sftp_invalid_target | sftp_rejected | sftp_limit_exceeded | sftp_io | sftp_protocol`（文档编辑另有 `sftp_document_unsupported_format | sftp_document_too_large | sftp_document_incomplete | sftp_document_conflict | sftp_document_target_changed`）。`sftp/error.rs` 从结构化协议状态码与 io kind 分类，**不再使用报错文案关键词**：服务端通用 `Failure` 里的 ELOOP 不再被嗅探为独立循环分类，归为 `sftp_rejected`（`loop` 已删除）。`sftp_closed`/`sftp_timeout`/`sftp_io` 表示按连接失效处理（缓存失效、重连后重试），`sftp_conflict` 交给 UI 选择重新加载或覆盖，`sftp_unsupported` 表示连接或服务端不支持此能力。单路径命令带 `path` param，rename 带 `from`/`to`，批量删除带 `count`；`detail` 仅作技术提示。`ResolvedEntry.resolution_error_code` 仍是未加 `sftp_` 前缀的语义分类（如 `rejected`/`closed`），`resolution_error` 是技术文本；前端按 code 分支，不解析错误文案。
- **能力探测与降级**：`ssh_sftp_availability_cmd` 探测 SFTP 子系统并返回 `{ available, reason, code? }`（不可用时 `code` 给出 `sftp_*` 分类）。只有“可用”结果按连接缓存；失败结果不缓存，因为通道/传输瞬时错误与“服务端确实没有 `sftp` 子系统”无法可靠区分，缓存失败会把一次瞬时错误固定成整连接不可用。`refresh=true` 丢弃缓存强制重探，供前端“不可用 + 重试”使用。文件功能最终可见性 = 用户偏好 AND 探测结果，不可用时 UI 禁用并标注原因，而不是在首次操作时抛原始传输错误。journald 不做预先探测，可用性在首次实际查询时判定。Session 参数 `journald_enabled` / `file_service_enabled` 只是用户偏好，不代表实际能力；`file_service_protocol` 已删除（它只可能取值 `sftp`）。
- **文件管理器导航**：`sftp_list_dir_cmd` 接受可选路径，空路径表示起始目录，一次调用返回 `{ path, entries }`。起始目录解析失败直接报错。面包屑从当前路径派生，进入深层目录时优先显示末段，祖先目录仍可横向滚动访问。
- **符号链接的“分类”与“跟随”分离**：目录项类型只由 lstat 得到的 `entry_type` 表达（不再有 `is_dir` 双真源）。列表浏览与属性按 lstat 分类，不做 N+1 stat；用户显式激活（双击/打开/下载顶层选中项）时由 `sftp_resolve_entry_cmd` 一次解析出目标原文（`READLINK`）、真实路径（`REALPATH` 优先，失败时按链接目录拼接目标原文）和目标类型（`STAT` follow）。目标悬空、无权限、循环层数过深或指向特殊文件是结构化结果而不是列表错误；进入链接目录保留逻辑路径（服务端自行解析），属性/右键提供“打开链接目标位置”和“复制链接目标”。
- **exec 通道策略**：`plugins/ssh/exec.rs` 是 exec 通道构造、命令执行和有界输出收集的唯一实现；journald 是唯一消费者，`$HOME` 等文件工作不再借用 exec。查询的超时覆盖开通道、启动命令和收集输出。持续订阅限制启动等待，远端关闭却无退出状态时报告异常。
- journald 导出先登记可取消操作，再由 Rust 弹出保存对话框。取消后不启动写入，完整 JSON 在目标目录独占创建临时文件，提交失败时只清理临时文件。

### 远程文档查看与编辑

文件管理器把普通文件的“预览”和“编辑”统一为 **Remote Document** 工作流，而不是维护两套弹窗和两套字节/编码状态。双击普通文件或选择“打开”会建立一个前端文档会话；目录继续进入目录；指向普通文件的符号链接在打开时解析一次并绑定真实目标（write-through，链接本身保留），特殊文件与悬空链接不进入文档系统。

- 文档以远端原始字节快照为读取真相源。Text/HEX 是同一快照的不同视图；文本工作区进入可编辑状态后，文本 buffer 是唯一可变内容，HEX 视图显示该工作内容按当前保存格式序列化后的真实字节，不维护第二份可变 byte buffer。
- 首次打开最多读取 1 MiB；完整文档上限为 4 MiB。截断快照永远只读，只有显式加载完整文档成功后才允许保存；超过完整文档上限的文件保持有界查看，不允许用前缀覆盖原文件。HEX 为保证渲染成本最多显示 128 KiB。
- 编码自动判断只信任 BOM 与严格 UTF-8；无法严格识别的区域编码不伪造自动识别结果。用户可以显式“重新按某编码打开”，保存编码则是独立格式属性。默认保存保留读取时的 encoding、BOM 与主导 EOL；改变这些属性属于文档修改。
- UTF-8 / UTF-16LE / UTF-16BE 由文档格式显式处理 BOM 与字节序；GB18030、Big5、Shift-JIS、EUC-JP/KR、Windows-1252 使用严格编码，遇到不可映射字符时拒绝保存，不以 `?` 静默替换工程文件内容。
- 文档保存是专用的 SFTP document transaction，不伪装成下载/上传 Transfer 任务，也不占用 `TransferScheduler`。后端先把文本严格序列化到同目录排他临时文件，再完成 flush、权限同步与 commit/rollback。首次读取会返回 `resolvedPath`：打开路径是符号链接时它就是解析后的真实目标，保存前后端重新解析，链接已重指向时按冲突拒绝，绝不写入新目标。进行中的保存按命令受理时捕获的当前运行代次登记为有损工作租约（`sftp_save`），断开/退出前的确认与排空涵盖它；保存结算后释放，不提供取消回调，排空超时时根保持打开供重试。保存请求仍以读取时的版本 token 与解析目标校验，不会仅凭连接重建就覆盖已变化的远端文件。未保存的 Remote Document 草稿经前端共享 `UnsavedDraftProvider` 并入退出保护摘要，在退出时与其他未保存内容一并参与检查；具体汇聚与退出规则见 [CORE.md](CORE.md#关键生命周期)。
- 完整打开后版本 token 由 `size + mtime + CRC32(content)` 组成。非强制保存会在写临时文件前和正式 commit 前各验证一次 expected version；远端文件被其他工具修改时返回 conflict，由 UI 明确选择重新加载或覆盖，禁止 silent lost update。
- SSH 断开不会销毁已经打开的 dirty 文档；编辑内容仍留在当前 UI 生命周期中，但保存被禁用。重连后保存仍重新校验远端版本，不因“本地还有编辑内容”绕过并发保护。
- 关闭 dirty 文档统一走共享的二元确认流程：明确询问是否保存，确认只在保存成功后关闭，取消返回编辑器；不再维护“关闭 / 保存 / 取消”三项并列的私有确认卡片。

### journald 日志查看器

远端日志的数据源只由 `src-tauri/src/plugins/ssh/journald.rs` 负责理解 `journalctl` 语义；前端不直接拼接 journalctl 参数，也不自行推断分页方向：

- 历史查询统一使用 **newest → oldest** 顺序。后端以反向输出、inclusive cursor 和 look-ahead 生成页面；`has_more` 与 `next_cursor` 由分页器 `finalize_page` 单一产出（只有 look-ahead 证明存在更老一页且 cursor 有效时才成立），IPC 命令直接返回该分页响应，不再重算 `hasMore`。
- 全量导出复用同一分页器，从首次页面向更老 cursor 遍历；导出过程逐页写同目录临时文件，完成后再提交目标文件，不在内存中收集全部日志。
- 实时追踪显式使用“点击开始后产生的新日志”语义，不继承 journalctl 的默认尾部记录；Rust 端先按时间/批大小聚合，再通过批量事件跨 IPC 发送，避免每条日志都触发一次 WebView 边界调用。
- 查询执行器同时收集 stdout、stderr 和远端 exit status，并对响应大小、单条实时记录和查询时长设置上限；远端命令失败不会再被空结果吞掉。
- 原始 journald JSON 以任意 JSON 字段值保存，再额外规范化 timestamp/cursor/message/priority/unit 等常用视图字段；数组、数字、null 或二进制数组不会因为“不是字符串”而使整条记录丢失。
- “文本搜索”和“正则搜索”是显式不同语义。文本模式在客户端转义 PCRE 元字符，正则模式才把用户表达式作为 journalctl grep pattern 传递。
- “仅内核”用 journald 字段 `_TRANSPORT=kernel` 表达，不使用会隐式限制到当前 boot 的 `-k` 快捷参数。
- 实时、历史和导出拥有独立前端生命周期；历史查询通过 generation 丢弃过期响应，实时/导出任务由后端 operation state + notify 管理取消和完成，不用轮询注册表等待任务退出。
- journald stream/export 操作表属于单个 `SshRuntime`，表内仍按请求的根/child ID 保持独立槽位。实例 shutdown 在同一注册锁下封闭新任务并取消已有任务；旧实例迟到 cleanup 只能作用于自己的操作表，不能取消重连实例。实时流与导出按请求的运行代次登记为有损工作租约（`journald`）：准入经 `begin_activity_for` 代次栅栏校验，旧代次不能登记到重连后的新实例；断开/退出前确认并可取消、等待任务退出，任务结算后释放。guard 注销验证实际操作身份。启动/停止命令与事件携带原连接代次，查询成功/失败和导出文件选择返回后都要确认实例仍有效；前端日志工作区随运行实例重建，旧卸载清理不能停止新实例任务。
- 错误分类与事件：命令以 `AppError` 拒绝，`journald:error` / `journald:export-error` 的 `error` 字段也是同一信封（`{code, params?, detail}`）。`journald_not_installed` 由 `journalctl` 退出码 127 得出，`journald_permission_denied` 由退出码 126 或本地导出 `EACCES` 得出，其余非零退出、超限、解析失败归为 `journald_failed` 且 stderr 只进入 `detail`；另有 `journald_already_running | journald_timeout | journald_cancelled | journald_connection_error | journald_export_failed`（导出/权限类带 `path` param）。后端不再从 journalctl 文案推断分类，前端只按 code 分支，不再从错误文案猜测“未安装/无权限”。`journalctl` 自身以退出码 1 报权限错误时在协议上与其它 exit 1 失败不可区分，因此不会谎称 `journald_permission_denied`。
- 紧凑列表采用窗口化渲染，完整视图保留按需布局优化；UI 缓冲区有固定上限，日志展示不会无限增长 DOM。

持久化 SSH 配置与认证秘密分离：Session Library 的 SSH 资产只保留宿主凭据引用（`credential_account`），密码、私钥和 passphrase 由平台安全模块持有。引用格式、生成/解析/归属、旧代次回收、in-flight pin、启动/解锁后的孤儿清理及删除资产回收等宿主规则由 [PLATFORM_SECURITY](PLATFORM_SECURITY.md) 与 [SESSION_LIBRARY](SESSION_LIBRARY.md) 拥有。SSH 侧只声明触发条件：保存时提供新明文即生成新代次；无新秘密的编辑只有引用来自已提交旧行、归属当前资产、在凭据库中存在且与 `auth_method` 匹配，并且主机、端口、用户名与认证方式相对旧行未变化时才可复用；目标或认证范围变化、旧式/外来引用、引用缺失或编辑态另存为新资产复用源引用时，必须重新输入秘密。临时 SSH 连接的一次性明文只保存在内存凭据对象，不写凭据库；断开后没有可重连的捕获凭据，共享菜单不提供必然失败的 Connect，只保留另存以重新输入秘密并保存。资产删除后实例转为临时，旧私有引用不可再用于隐式重连；显式删除资产或重置会话库会吊销该资产全部代次（包括已被 in-flight 连接固定的代次）：尚未读取认证材料的连接因此失败；已读取到内存的进行中或活动连接不会被追溯中断，按删除语义转为临时实例，但已删除的引用不可再用于隐式重连。D14 保留旧 JSON 会话库文件，不擦除整个凭据库，旧会话需要重新输入凭据。

## 关键数据流

```mermaid
flowchart TB
  Auth["SSH 认证连接"] --> Parent["SSH 父 Session"]
  Parent --> PTY1["远端终端 N"]
  Parent --> PTY2["远端终端 N+1"]
  Auth --> SFTP["SFTP 文件服务"]
  SFTP --> Browser["文件浏览 / Transfer"]
  SFTP --> Document["Remote Document"]
  Document --> Text["Text Editor"]
  Document --> Hex["HEX Viewer"]
  Auth --> Journal["journald 数据源"]
  Journal --> History["历史分页"]
  Journal --> Realtime["实时批量流"]
  Journal --> Export["流式导出"]
```

## 设计边界

- 身份认证与 host-key 校验属于 SSH 连接边界，不能由前端绕过。
- Host Key 信任以 `endpoint + key algorithm + fingerprint` 为核心；同 endpoint 可以信任多个算法，但新增算法必须和首次 TOFU 区分展示，同算法的指纹变化必须先 fail-closed，再通过后端实际 mismatch request 做显式替换。
- 信任库损坏/未知 schema 必须跨重启保持 blocked；只有显式 reset 可以清空信任库，不能自动回退到 fresh TOFU。
- 用户交互等待和网络阶段 timeout 必须是不同生命周期，不能重新把 Host Key 对话框等待时间包进 TCP/KEX 固定超时。
- host 与 port 是结构化网络目标；IPv6 连接不能依赖 `host + ":" + port` 拼接。
- RSA 签名算法优先遵循服务器 `server-sig-algs`，默认不允许静默退回 `ssh-rsa`/SHA-1。
- SSH connect future 必须受发起命令本身的 cancellation 生命周期约束，不创建脱离调用方的孤儿连接任务。
- 多终端共享认证连接，但每个 child terminal 有独立 PTY/I/O 生命周期；远端 EOF 是方向性半关闭，真正 Close 与本端 EOF/Close 握手必须区分。
- SessionStore capability graph 是 SSH 运行时资源的强 owner；任何按协议维护的 session-id lookup 只能是非持有索引，不能形成第二套资源 ownership。
- 文件传输、远程文档和远端日志都通过各自的侧通道实现，不侵入终端流：终端=shell channel，文件=`subsystem sftp`，远端命令输出=exec channel；exec 不承载文件元数据，文件工作不要求 shell。Remote Document 保存有自己的小文件事务语义，不复用批量 Transfer 状态机。SFTP 能力探测和起始目录解析必须 lazy，不能让未使用的 side capability 增加基础 SSH 建连步骤。
- journald 的 cursor、排序方向、stderr/exit status 与 command-line 参数属于后端数据源实现细节；React 只消费规范化页面/批量事件。
- journald 实时任务的停止必须等后端 operation 完成后才允许同一 Session 重新启动；不要恢复基于固定间隔 polling 或“已在运行中”字符串补偿的旧模型。
- SFTP 浏览/属性/Remote Document 使用 lstat 分类；跟随只发生在用户显式操作上（激活、打开、下载顶层选中项），递归传输和批量 Replace 不跟随、也不替换链接本身。SFTP 子系统会话只由 `SftpCapability` 持有，服务、传输和文档层只消费 `Arc<SftpCapability>`，不维护第二份 session/cache；文档读取只打开普通文件，链接在打开时绑定真实目标并在提交前重新校验。chmod 只对普通文件/目录开放，避免通过符号链接意外修改目标对象。
- Remote Document 的 truncated snapshot、working text、save format、expected version 与 dirty/conflict 状态必须由文档会话统一拥有；FileManager 只表达 Open 意图，不能重新维护 Preview 专用数据状态。
- Remote Document 保存必须在后端完成严格序列化、expected-version 校验和临时文件 commit/rollback；partial snapshot、编码失败、远端版本冲突或目标类型变化都必须 fail-closed。
- 文件管理器的新建/重命名交互只接受单一文件名，不能把 `/`、`.` 或 `..` 偷渡成移动/跨目录操作；真正的 move 应作为独立操作语义。新建文件使用排他创建，同名对象存在时返回冲突而不是清空原文件。重命名提交前检查目标是否存在，已存在时返回冲突而不是依赖 POSIX rename 的静默覆盖；大小写不敏感服务端上的“仅大小写改名”因两个真实路径指向同一对象而放行（SFTP v3 没有 rename-noreplace，检查与 rename 之间仍有并发窗口）。
- Keep Both/Skip 的冲突语义必须在最终 commit 时再次成立；目录 Keep Both 必须创建独立根目录，不允许静默合并到已有目录。文件管理器支持文件与目录上传；目录上传保留空目录并默认跳过本地符号链接/特殊文件。
- 桌面拖放上传使用 Tauri 原生 WebView drag/drop 路径事件，并按窗口 scale factor 把物理坐标映射到 DOM 逻辑坐标；只有文件管理器面板命中的 drop 才接受。拖放路径可能混合文件/目录，因此发生同名冲突时只提供 Keep Both/Skip，不提供目录级危险 Replace。
- 从 SFTP 远端名称派生本地下载路径时，后端逐组件执行跨平台安全验证；Linux 远端合法的反斜杠文件名不能在 Windows 客户端被重新解释成目录分隔符。
- 交互式终端通道的 pty-req 使用宿主共享初始几何（`crate::session::DEFAULT_TERMINAL_COLUMNS/ROWS`）=120×30，终端类型固定为 `xterm-256color`（sshd 将其导出为远端 `TERM`；远端 `clear`、TUI 配色与终端能力查询都以该值与远端 terminfo 为准），并单独发送 `COLORTERM=truecolor` env 请求（服务端未配置 `AcceptEnv` 时静默忽略）。终端几何的所有权、前端 `fit()` 下发时机与防抖策略由 [UI_FOUNDATION.md](UI_FOUNDATION.md) 拥有。***terminal modes 列表保持为空***：pty-req 的 modes 是“客户端本地 termios 的镜像”，而 TauTerm 没有也不应该伪造一份本地 termios——服务端默认值加上远端程序自己的 `tcsetattr` 才是权威。`want_reply` 的 Success/Failure 作为通道控制消息被读取循环消费（`SshDriver` 统一忽略非数据消息），因此拒绝 pty 的表现是“拿到一个非 tty 的 shell”，而不是一个需要额外超时机制去验证的握手分支。
- SSH 通道对终端字节是透明的：后端不解码、不换行转换、不剥离序列。宿主侧“UTF-8 会话把字节直接交给 xterm”的呈现契约由 [UI_FOUNDATION.md](UI_FOUNDATION.md) 拥有。
- 父配置可以持久化；临时 child terminal 的运行状态不能作为 Workspace 可恢复资源。
- 凭据存储策略由平台安全模块统一负责，SSH 只消费安全凭据接口；运行时配置不能通过 Debug 输出秘密，生命周期结束应主动清理秘密缓冲区。
- Session Library 与安全凭据虽然属于两个物理存储，但保存/删除流程必须通过显式准备、提交与回滚边界保持可恢复一致性；不能先静默覆盖旧目标仍在使用的凭据再尝试保存配置。SSH 凭据引用的生成、解析、归属、目标范围复用判断、in-flight pin 与旧代次回收规则由 [PLATFORM_SECURITY](PLATFORM_SECURITY.md#凭据) 和 [SESSION_LIBRARY](SESSION_LIBRARY.md#凭据协调) 共同约束，本文只描述 SSH 侧触发条件。

## 代码锚点

- `src/plugins/ssh/`
- `src-tauri/src/plugins/ssh/`
- `src-tauri/src/plugins/ssh/exec.rs`
- `src-tauri/src/plugins/ssh/sftp/`
- `src/components/FileManager/`
- `src/components/FileEditor/`
- `src/components/JournaldViewer/`

## 何时更新本文

修改 SSH 父子会话、认证连接复用、侧通道能力模型（SFTP/远端文档/远端日志）、Workspace 恢复语义时，必须同步更新本文。

SFTP 传输的公共生命周期与传输语义见 [TRANSFER.md](TRANSFER.md)，SSH/SFTP 的 RFC/上游依据见 [网络协议知识索引](../knowledge/NETWORK_PROTOCOLS.md)。
