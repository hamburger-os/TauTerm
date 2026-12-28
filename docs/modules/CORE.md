# 核心与会话架构

## 目标

核心层负责把不同协议统一成可管理的 Session，并提供插件注册、运行时 I/O 能力、状态、配置和公共生命周期。它不解释任何具体协议的业务语义。

TauTerm 的插件模型是 **显式编译期内建插件架构**，不是运行时第三方插件市场。插件随应用一起编译、测试和发布；插件边界用于隔离协议语义、UI contribution 与生命周期，而不是引入动态 ABI、热卸载、第三方代码沙箱或兼容层。

## 当前方案

后端以 Rust `SessionStore` 作为用户可见 Session 生命周期的权威所有者。`PluginRuntime` 是插件身份、canonical manifest、通用 `ProtocolAdapter` 与类型化 contribution 的唯一后端运行时目录；`plugins/catalog.rs` 是唯一了解完整内建插件集合的后端 composition 模块，负责把 manifest、Adapter、连接/配置 contribution、插件专属 IPC wiring 以及需要宿主资源的插件初始化组装成 `PluginRuntime`。`AppState` 与应用 bootstrap 不再为 Serial、SSH、Telnet 等维护平行 adapter 字段、逐插件初始化分支或插件命令清单。协议 Adapter 负责建立协议资源，并以 `ProtocolConnection` 返回 `DataPlaneRuntime`、可选 `SessionService`、显式 `FileTransfer` capability、可选子终端工厂和 attach hook 等明确能力；核心把普通 DataPlane 绑定为 `SessionDataPlane + SessionIo`，统一承担收发、订阅、统计、终端 resize 和独占 I/O lease。Container Session 可以额外提供协议无关 `AutomationIo` capability，使多路协议参与 SendBar/Lua 而不伪造一个不存在的主 DataPlane。

Transport、Protocol、Session Runtime 三层职责固定：Transport 只拥有串口/TCP/UDP/PTY 等物理或系统资源；Protocol 解释 Telnet、Modbus、SSH 等协议语义；Session Runtime 负责生命周期、事件、日志、脚本、统计、子连接和取消。协议不得复制公共 Session 生命周期，Session Runtime 也不得解析协议字段。

公共连接事件由当前运行时所属的 Session 统一提供会话、运行时和插件标识，并携带 root 的 `saved_session_id`（临时实例为 `null`）；子通道继承根实例的保存资产引用与定义代次。子通道沿用父会话的插件标识，前端据此选择内容渲染器。

一个配置可以对应单个 Session，也可以由协议提供“一个父配置、多子终端/peer”的工厂能力。公共核心负责子连接编号、活动根 Session 资源预算、状态与清理，协议只负责创建自身资源。Network peer 和 SSH/local-shell 子终端都使用同一 `SubConnection` 生命周期；是否显示为独立 tab 属于表现能力，而不是第二套后端模型。终端子通道的逻辑槽位由 [WORKSPACE.md](WORKSPACE.md) 拥有：恢复分组时连接器首个子通道使用显式的 `initial_channel_index`，其余保存槽位在根运行时建立后经 `open_channel` 的 `channel_index` 显式创建；后端拒绝已被占用（含未删除的已断开保留通道）的槽位，并把后续自动分配保持在所有已用槽位之上，避免自动 channel 0 抢占保存槽位。

Session Library 是保存资产的唯一权威 owner（SQLite），不受活动运行时数量预算约束；资产身份、目录、修订、定义、模板、交换与凭据协调见 [SESSION_LIBRARY.md](SESSION_LIBRARY.md)。SessionStore 只消费稳定配置并在内存中保存运行实例及其 `saved_session_id`、定义快照与任务，不把 socket、PTY、DataPlane、任务、计数器等运行态写回会话库。ConfigStore 与 SSH known-host 等其它自有状态继续由各自 owner 管理，数据库回滚不代替跨存储协调。ConfigStore 读取到损坏或版本不匹配的 `settings.json`（包括无法按 UTF-8 解码的内容）时必须先复制到同目录的非覆盖隔离路径、以空配置继续并向启动健康表记 Degraded `config_quarantined`，不得静默覆盖原现场；重复启动遇到字节完全相同的损坏内容时复用既有隔离文件，不再递增副本。

Tauri command 按阻塞风险分类：纯内存/短锁读取可以同步；文件系统、进程、凭据后端、SQLite、驱动/平台探测、thread join 等潜在阻塞工作必须使用 async command 并经 `spawn_blocking` / `run_library_blocking` / `with_virtual_port_backend` 进入阻塞工作池。`check:tauri-blocking` 按源码 span 检查命令体直接出现的 `std::fs::`、`join()` 等风险调用，仅仅在命令别处出现 `spawn_blocking` 不能豁免包装外的阻塞操作；该静态门禁目前不能证明 helper 间接发起的网络等待、SQLite 或子进程 I/O 都已梳理，新增/修改命令仍须按调用链人工核对（既有残留见 [TESTING](../community/TESTING.md#v072-独立设计审查未覆盖项)）。诊断导出等混合采集命令必须整体进入 blocking worker。端点发现同样是配置辅助能力，不属于 Session 生命周期；前端进入配置页时按需请求，后端不得让硬件枚举阻塞 UI。公共 `commands.rs` 聚焦协议无关会话生命周期与运行守卫，日志、抓包回放、脚本与传输命令分别拆分为 `commands/{logging,capture,scripting,transfer}.rs`；协议连接编排、协议专属 DTO/Tauri command 与断开后的协议副作用由各插件 application/commands 模块持有，通过 `PluginRuntime` contribution 接入。插件 runtime 挂载统一复用 `SessionRuntimeRegistry::attach_hook()`，不再在各插件复制平行 `RuntimeAttach` 结构体。插件专属 Tauri command 的实现、DTO 与策略保持在插件目录，唯一注册清单由 `plugins/catalog.rs` 持有；`lib.rs` 的 root invoke handler 只列协议无关命令。共享 Session 编排辅助函数位于 application contribution 层，不反向解释 SSH、TFTP、Network 等字段。

前端每个插件模块只导出惰性的 `PluginDefinition`，导入插件模块不得修改全局状态。`src/plugins/catalog.ts` 是唯一了解完整内建前端插件集合的 composition 模块；`main.tsx` 只调用 `installBuiltinPlugins()`。`PluginRegistry.install()` 在写入 registry 前整批校验插件 ID、能力与 contribution 基本不变量，并拒绝重复注册。应用运行期间不支持动态卸载内建插件，因此不存在与后端生命周期不对称的 `unregisterPlugin()` 假接口。

`plugin-contracts.ts` 只提供不依赖 React、i18n 或 SessionContext 的稳定类型合同，不建立第二套 registry。Session 类型的稳定身份来自 manifest ID，供前端索引类型的双语名称。连接表单可以通过 `PluginRegistration.isConnectionConfigValid(params)` 声明“允许创建/保存 Session”的最低条件；默认参数、提交前参数投影和 endpoint 解析分别由 `defaultConnectionParams`、`prepareConnectionParams` 与 `resolveEndpoint` 贡献。Session 选项默认值只通过 `PluginRegistry.getDefaultSessionOptions/resolveSessionOptions` 解析，公共页面不得再维护第二套 transfer/send-bar 默认策略。插件还可以通过 `reconnectGuard`、`reconnectTemporaryRequiresCredentials`（临时实例断开后需要重新输入凭据时隐藏无效的 Connect，仅提供另存）、`formatSessionError`、`sessionPresentation`、`workspace.availability` 与运行态 UI presentation contribution 分别拥有重连前置策略、协议错误展示、会话展示格式、断连工作台可见性和已声明共享 surface 的上下文可见性。临时实例的连接配置始终由后端捕获为运行时快照，前端不维护第二套持久化参数投影；保存资产的可复用投影与凭据引用由后端/插件策略决定。统一 Session/UI 层只消费这些通用 contribution，不按 SSH、TFTP、TRDP、RTT 等具体插件 ID 复制同一业务规则。

前端全局动作使用 `ShortcutActionId` 作为 canonical identity。`useKeyboard` 维护唯一的运行时 action registry 与共享 document 键盘监听器；键盘快捷键、命令面板和 Toolbar 只负责选择 Action ID，并通过同一 dispatcher 执行。具体行为只在 action owner 注册一次，不允许各入口再维护平行 `switch`、魔术字符串或“显示了命令但没有执行实现”的占位分支。

## 关键生命周期

```mermaid
stateDiagram-v2
  [*] --> Disconnected: placeholder / temporary / offline workbench
  [*] --> Connecting: open saved asset or Quick Connect
  Connecting --> Connected
  Connecting --> Disconnected
  Connected --> Disconnecting
  Disconnecting --> Disconnected
  Connected --> Disconnected
  Disconnected --> Connecting: explicit reconnect
  Disconnected --> [*]: remove instance / exit
```

上图描述运行实例（不属于保存资产本身）：保存资产没有连接状态，只作为配置模板长期存在；恢复占位属于 Disconnected，但不连接。连接健康与传输活动分别建模。前端的 Connecting/Disconnecting 表达待完成操作；后端连接事实由 SessionStore 提供，传输任务不能改写连接状态，移除最后一个 child 也不能由前端推断父 Session 断开。传输自身的状态机由 [TRANSFER.md](TRANSFER.md) 定义。保存资产、运行实例与工作视图的身份划分见 [SESSION_LIBRARY.md](SESSION_LIBRARY.md)。

SessionStore 为每个运行实例分配独立于 `SavedSessionId` 的 `SessionId`，并在每次根连接时签发进程内单调递增的 `runtime_id`；child 继承根连接代次。三者共同区分“哪份保存配置、哪个打开实例、哪次连接”，跨 IPC 使用十进制字符串保存完整 `runtime_id` 精度，不写入 Library。重连保留 `SessionId` 并换发 `RuntimeId`；同一保存资产的新实例获得新 `SessionId`。回调、统计、数据批次、传输结果与关闭命令携带捕获的身份；提交前验证实例仍匹配。跨异步边界的插件工作同时捕获匹配的类型化 runtime，不能在恢复执行后只按裸 Session ID 取回重连实例。

公共 `connect_session` 由唯一的连接解析入口决定使用哪份配置：新实例读取保存资产的最新配置与定义；重连原目标使用实例捕获的配置/定义与旧凭据引用；显式“应用最新配置并重连”才读取最新保存配置。临时实例没有资产引用，只使用请求配置；删除资产会把关联实例转为临时而不关闭连接。解析、修订与凭据规则只由 [SESSION_LIBRARY.md](SESSION_LIBRARY.md) 维护。

插件拥有的连接前预检（`reconnectGuard` contribution）在新建运行句柄之前对首次连接和重连统一执行，失败时不创建运行时或修改实例；它同时承担协议侧订阅准备，例如 Network 在连接前建立会话与运行时事件游标，使 `connected`、peer 加入和早到数据按代次接收，TFTP 用它执行暴露风险确认。预检不替代公共连接解析、凭据校验或状态所有者。

`SessionDataPlane` 使用 paused attach 建立订阅并暂缓回调。公共发布入口验证身份、补充 canonical Session 字段、发布 connected，再释放数据面；child 数据回调需要根与 child 都完成发布，因此初期数据和断开不能越过注册屏障。插件只贡献自身元数据，不复制公共发布逻辑。前端对同实例重复 connected 和已关闭实例的迟到 connected 保持幂等，对新实例丢弃旧 child。

公共 write/resize 命令也必须携带原连接身份；SessionStore 在同一短锁内校验实例仍连接并捕获其 SessionIo，随后锁外等待真实驱动 ACK。`resize_pty` 先向捕获的 `SessionIo` 询问终端控制能力：串口、网络调试、RTT 等原始字节流没有 PTY 几何可同步，此时按“成功空操作”返回，不当作故障（否则通用终端适配层会在每个非 PTY Session 上记一条错误日志）；只有具备 terminal-control capability 的会话才进入确认式 `resize_terminal`，其失败仍上报 System Log。能力语义见 [TRANSPORT_RUNTIME.md](TRANSPORT_RUNTIME.md)。Network 等插件可把根会话的运行身份传递给后台 child I/O；是否存在可见页签不决定底层发送能力。迟到请求不能重新按裸 Session ID 获取重连后的 I/O。

插件发送 contribution 接收原运行身份与通用默认发送能力；默认发送返回驱动确认后的真实线上字节，插件据此维护自身 TX 展示，不复制转码规则或猜测“原始输入就是已写入字节”。

显式根会话关闭使用两阶段资源清理：SessionStore 锁内提交断开状态、取消任务并移出根/子 DataPlane、脚本、传输任务及插件 service/attachment；返回的 `SessionCleanup` 是这些资源的唯一清理 owner。请求 transport 关闭、线程 join、teardown delay 和插件 shutdown/detach 在锁外 blocking worker 执行，用户断开命令等待清理后再返回。清理是可重入的：某次尝试失败或 panic 时，失败会作为错误报告，尚未完成的 DataPlane、服务关闭或 attachment 等资源仍由清理 owner 保留并可在后续调用重试（脚本 worker 的 join panic 会被消费并报告为失败，已结束的传输任务不再占用）；传输任务 join 超时是失败而不是成功，下一次尝试继续等待同一个任务句柄。**关闭 DataPlane 之前**，清理 owner 先调用 `SessionService::prepare_data_plane_shutdown()`（trait 默认空操作，可重入；panic 由宿主捕获并记录为该次清理失败，后续重试再次调用），让把 DataPlane subscription 当数据入口的插件先停止自己的 pump/worker——例如 Serial 虚拟端口桥先停桥接而不销毁端点，避免正常 DataPlane 终止被误判为 Fatal；随后才关闭 DataPlane、等待 teardown delay，并在最终 `SessionService::try_shutdown()` 中释放端点等协议自有资源。断开清理失败时句柄停放在 store 的待清理集合，后续退出命令先重试这些项；退出清理失败则保持窗口打开并同样留待下一次调用重试，只有所有清理真正完成后才报告成功。同步回调交出的后台清理任务由 Store 跟踪。传输线程结束时将未能关闭的驱动交还给清理任务，重试继续关闭同一驱动。三次尝试仍失败的资源回到待清理集合，退出时若仍有后台工作未结算则明确报告。关闭标签遇到活动租约时，回收请求在锁外退避重试，重连、实例消失或状态变化即停止。插件仍只提供自身能力，公共层不解释协议字段。插件 runtime 弱索引的 detach 校验实际实例身份，旧实例的迟到清理不能移除重连后的新索引。

后端维护权威活动账本、usage holder 集合、`guardRevision` 与关闭状态机，并区分两类占用者：**有损工作租约**（传输、脚本、journald 流/导出、Modbus Watch、TRDP 实时抓包、已连接的 iPerf 客户端测速、进行中的 SFTP 文档保存、运行中的证据级会话抓包 `evidence_capture`）要求断开/退出前确认，并可取消或等待；**非终端 usage holder**（活动 SFTP 浏览视图、运行中的会话数据日志）只保活，不触发有损确认。摘要含活动任务种类/标签/计数与单调修订；断开和退出的停止确认绑定到用户看到的修订快照，快照之后新登记的工作或新的运行代次不会套用旧确认，后端返回 `session_guard_stale`；未带确认且仍有活动时返回 `session_work_active`。确认后根进入 `draining`（拒绝新传输、脚本、子通道、登记租约与 usage holder），取消并在有界时间内等待任务/租约退出；超时才返回 `session_drain_timeout` 并保留打开且仍在排空的根供重试。工作租约与 usage holder 的准入按精确根/子运行代次校验（`begin_activity_for` / holder 登记）：旧代次不能登记到重连后的新实例；新接入的 journald 流/导出、已连接的 iPerf 客户端测速与 SFTP 文档保存使用代次栅栏。holder 在资源实际可用后登记（数据日志在日志引擎确认启动成功后登记，停止确认或运行时关闭时释放；SFTP 浏览面板在活动标签且面板展开时登记，折叠、切换标签或卸载时释放），显式断开/退出始终关闭根并使全部 holder 失效。holder 的取得/释放不改变摘要，也不递增 `guardRevision`；holder 或工作释放本身不会自动关闭已无终端的根，而是保持到显式断开/退出。所有退出路径（包括没有任务的普通退出）都经后端 `shutdown_all_sessions_for_exit`（强制校验 `guard_revision: u64`，立即触发所有活动取消回调并经 `JoinSet` 并发排空根会话）校验快照并完成清理后才销毁窗口；`RunEvent::Exit` 作为绕过关闭流程的兜底同样同步排空 `shutdown_all_sessions()` 与 `pending_exit_cleanups`。已断开的会话句柄在前端显式关闭页签时通过 `remove_disconnected_session` 从 `SessionStore` 回收，避免长会话运行中堆积；若该句柄仍有未完成传输/脚本/登记活动，回收必须拒绝（保持摘要与 `guardRevision` 一致），且只有成功回收后才丢弃该会话保留的信号样本；所有活动会话的 1Hz I/O 统计由单一空闲休眠的共享 `StatsCollectorHub`（`kernel/session_store/stats.rs`）统一采集，不再为每个会话创建独立 OS 线程。最后一个终端通道关闭时，`close_channel` 与同步断开回调复用同一使用者检查（D22）：根仍有有损工作、live 子通道或 usage holder 时保持连接，`CloseChannelResult` 返回 `rootClosed`/`rootKeptActive` 以及 `activeWorkCount`/`liveChildCount`/`usageHolderCount`（holder 单独计数，不计入有损工作），前端不得把终端关闭误当作根断开；没有使用者时才按正常根关闭处理。远程文档编辑器的未保存修改、SendBar Lua 脚本草稿以及 TRDP 冲突草稿经前端 `UnsavedDraftProvider` 统一并入退出保护摘要；D42 的 30 秒 SSH 空闲等待仍未实现。主动断开与退出前的公共任务摘要、有序停止和退出保护规则见 [SESSION_LIBRARY.md](SESSION_LIBRARY.md#操作效率)；Lua 执行控制与取消的具体合同见 [AUTOMATION.md](AUTOMATION.md)。

## 设计边界

- 核心只拥有可复用机制，不加入 TRDP、SSH、Modbus、串口等协议专属判断；`kernel/` 不允许依赖 `crate::plugins::*`。
- 后端内建插件集合只在 `plugins/catalog.rs` 组合。应用 bootstrap 调用 catalog 建立 runtime 和执行宿主生命周期注入，不直接构造具体 Adapter、访问 SSH/Telnet 等专属状态或注册具体插件命令。
- 协议连接入口由 `PluginRuntime` 中注册的类型化 Session connector contribution 分发；公共 `connect_session` 不按插件 ID `match`。新增内建插件使用已有扩展点时，只新增插件目录、canonical manifest，并在前后端 catalog 各加入一个 definition；不得修改公共 Session presentation/status contract、AppState 或通用连接路由。`connect_session`、端点枚举和保存配置都要求显式 `plugin_id`，公共层不提供 Serial 等具体插件的兼容默认值。
- 插件专属运行态必须由插件对象或 Session capability 持有，不把 SSH known-host verifier、协议 runtime registry 等字段泄漏到 `AppState`。Adapter 需要按 `session_id` 查找专属 runtime 时使用 `SessionRuntimeRegistry<T>`：索引实例由 Adapter 持有且只保存 `Weak<T>`，SessionStore capability graph 仍是唯一强生命周期 owner；禁止模块级 `OnceLock`/静态 runtime registry。
- 保存资产的参数/工程定义校验由 [SESSION_LIBRARY.md](SESSION_LIBRARY.md) 的单一 fail-closed 路径拥有；核心只保证保存/导入入口都调用该规则，前端不复制一套协议字段校验。
- 前端只保留一个 `PluginRegistry`，插件 definition 本身无副作用。依赖无关的 contract 可以独立成类型模块，但不得为了绕过循环依赖再镜像插件注册数据；会话 presentation、连接参数准备、重连策略、断连工作台可见性、状态栏项和自定义视图均由插件 definition 直接声明。
- 通用前端状态/渲染合同只包含协议无关字段。Serial 虚拟端口、SSH journald/文件服务、Network peer、TRDP A/B 链路等私有运行态不能为了某个 renderer 的便利继续扩张 `StatusBarContext`、通用 presentation helper 或其它公共 registry contract；插件 renderer 应通过自己的 Session/plugin store 获取私有状态。
- UI 能力由插件 manifest/definition 声明；SendBar、自定义视图、连接配置合法性、断连工作台可见性等不由页面临时猜测。插件声明支持某个共享 surface 后，可以再通过协议无关的运行态 presentation contribution 控制该 surface 当前是否显示，但不能借此改写其生命周期。公共页面不得通过 built-in plugin ID 分支决定这些行为。
- 插件私有工作台、协议视图和工具组件归 `src/plugins/<id>/` 所有；`src/components/` 只保留真正跨插件共享的 UI 组件。
- 全局动作行为只由 action registry owner 注册一次；Toolbar、命令面板和键盘绑定不得复制行为分发表，也不得使用脱离 `ShortcutActionId` 的第二套 action 名称。
- 运行时对象不能被持久化为 Session 配置；插件需要从编辑态参数剥离凭据或其它瞬态字段时，通过自己的持久化投影 contribution 完成，公共 Session 层不解释字段名。
- 所有单流 Session 都通过 `SessionIo/DataPlane` 发送、订阅和关闭。多路 Container Session 若需要公共 SendBar/脚本，只暴露最小 `AutomationIo/AutomationRx` capability；它不能为了接入公共 UI 把某个子流伪装成根 DataPlane。
- 需要独占主字节流的操作使用 `SessionIo::acquire_exclusive`；不转移底层 handle 所有权。
- PTY resize、targeted send、多 peer、SFTP 等属于独立 capability，不塞进万能 stream trait。文件传输 provider 的具体执行策略只存在于 `transfer/`；Kernel 仅传递不透明传输协议 ID，不维护 X/Y/ZModem、SFTP 等 provider 名称或执行模式。
- 异常断开必须保留足够信息供 UI 呈现，同时后端负责确定性资源清理。
- 不实现运行时第三方插件、动态 Rust ABI、热卸载或兼容 shim；出现明确产品需求前，优先保持显式、可审计、可静态验证的编译期插件组合。

## 代码锚点

- `src-tauri/src/kernel/session_store.rs`
- `src-tauri/src/plugin_application.rs`
- `src-tauri/src/kernel/session_library.rs`
- `src-tauri/src/commands/session_library.rs`
- `src-tauri/src/kernel/plugin_adapter.rs`
- `src-tauri/src/kernel/plugin_runtime.rs`
- `src-tauri/src/plugins/catalog.rs`
- `src-tauri/src/session/io.rs`
- `src-tauri/src/session/runtime.rs`
- `src-tauri/src/transport/runtime.rs`
- `src-tauri/src/kernel/config_store.rs`
- `src-tauri/src/kernel/persistence.rs`
- `src-tauri/src/commands.rs`
- `src-tauri/src/commands/`
- `src/core/plugin-contracts.ts`
- `src/core/plugin-registry.ts`
- `src/plugins/catalog.ts`
- `src/context/SessionContext.tsx`
- `src/hooks/useKeyboard.ts`
- `src/shortcuts/actionIds.ts`

## 单一来源约束

内建插件静态元数据位于 `src/plugin-manifests/*.json`，TypeScript `PluginDefinition` 与 Rust `PluginRuntime` 都消费这组 canonical manifest。manifest 统一拥有诊断元数据、会话类型图标与分组，以及内容类型、capabilities 和传输协议声明；`ProtocolAdapter` 不再维护第二份 `content_type`。前端 catalog 只叠加 UI/application contribution，重复插件 ID 在批量安装前直接失败；不存在独立的 Session presentation registry。后端 runtime 将 manifest、可选 `ProtocolAdapter` 与类型化 contribution 收敛为单一注册记录，并在启动时校验 Adapter 自声明 ID 与 manifest ID 一致。Session 运行时生命周期仍只由 `SessionStore` 负责。

全局动作的 identity 只来自 `src/shortcuts/actionIds.ts`，运行时行为只来自共享 action registry；快捷键配置、命令面板和 Toolbar 都消费这些 Action ID，不建立第二份行为映射。

分屏/Workspace Layout 的真实 owner 是前端 SplitLayoutContext + `core/split-layout.ts`；不保留未接入运行时的平行 WindowManager/TabHost/IPC 骨架。通用 Tauri invoke/event 是当前 IPC 边界。运行实例的保存资产归属、定义快照与任务摘要由 SessionStore 持有，保存资产本身与目录投影由 [SESSION_LIBRARY.md](SESSION_LIBRARY.md) 拥有。

架构回归测试不仅检查 Rust import 方向，也检查前端公共 plugin/status/presentation contract、catalog 装配方式、插件私有 UI 归属和默认策略不重新引入具体协议字段或 built-in plugin 分支。插件扩展性属于可执行架构约束，而不是仅靠文档约定。

## 何时更新本文

修改 Session 状态机、插件注册契约、前后端 catalog、公共连接路由、DataPlane/SessionIo 能力、父子会话模型、运行实例身份、任务预检、退出保护或配置公共职责时，必须同步更新本文。

Transport/DataPlane 细节见 [TRANSPORT_RUNTIME.md](TRANSPORT_RUNTIME.md)；共享文件传输见 [TRANSFER.md](TRANSFER.md)；数据批处理/日志见 [OBSERVABILITY_TOOLS.md](OBSERVABILITY_TOOLS.md)。
