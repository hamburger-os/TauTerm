# 发送与自动化设计

## 目标

TauTerm 的发送能力既要支持人工调试，也要支持命令面板、自动回复和脚本。不同入口必须共享同一个 Session 发送语义，避免“手动发送能工作、脚本却走另一条路径”。

## 当前方案

全局 SendBar 是插件能力，而不是所有 Session 的固定 UI。Serial、SSH、Telnet、Network Debug、RTT 等声明支持时可使用；Local Shell、TFTP、iperf、TRDP、Modbus 由各自工作流完成操作，不强制显示发送栏。支持 SendBar 的插件还可以通过运行态 presentation contribution 临时隐藏 surface，例如 RTT 切入 SystemView 语义观察器时回收发送栏空间；隐藏只影响布局，不卸载该 Session 的 SendBar provider，也不能停止已经取得执行权的 Auto Reply/Lua。

SendBar 的人工与自动化入口统一依赖协议无关的 `AutomationIo`。普通流式 Session 由 `SessionIo/DataPlane` 直接实现该能力：文本路径按 Session encoding 转码，HEX/raw 原样写入；Network Debug 保留 targeted send；RTT 这类多路 Container Session 则提供自己的 bounded automation source 与 Down target，而不伪造根 `DataPlane`。因此 Basic/Command/Auto Reply/Lua 能复用同一 SendBar，同时协议仍保留自己的真实 I/O 模型。

基础发送和指令面板共享 payload 编码。文本采用会话字符集及所选 CRLF/LF/CR/无换行，HEX 按原始字节发送。基础发送仅在写入成功或至少一个广播目标发送成功后记录历史，重复发送相同内容只记一次。基础发送历史由 `ConfigStore` 全局持久化最近 50 条去重记录（保留文本/HEX 与换行模式），历史弹窗支持 Escape 关闭和焦点恢复，支持输入框方向键回填并可一键沉淀为 `CommandPanel` 个人指令，不另建平行模板库；当分屏广播开启时，基础发送可显式勾选同步广播至当前广播组（**默认不勾选**，勾选状态由 `BroadcastContext` 拥有、跨 SendBar 模式切换保留，但目标集合或广播态变化时复位），同时 SendBar 的活动执行锁会向广播分发器声明锁定，避免广播打断运行中的自动回复或 Lua 脚本。指令面板支持单条与有限串行批次，按命令 ID 跟踪进度。重复发送和批次在底层写入返回后才调度下一条。需要根据远端结果继续的流程使用 Lua 或协议专用能力。

SendBar 的四个模式不全部常驻 DOM，只挂载当前模式。真正需要跨模式保留的输入、选择和执行所有权由每个 Session 的 `SendBarContext` 保存；Command Set、Auto Reply Config 与 Lua Script 的定义则是跨 Session 复用的工程资产。

SendBar 的垂直分割尺寸采用像素空间模型：用户调整的是主体高度，主体最小值直接由主题中的 `--sendbar-min-height` 解析，保证四个竖排模式按钮在启动状态和拖回最小状态具有完全相同的几何；`TargetBar` 是固定附加行，不参与主体比例换算。终端区域始终通过 flex 获取剩余高度，SendBar 总高度上限为主内容区的 80%，主内容区高度变化时重新钳制当前值。禁止把主体最小高度先换算为整数百分比再回算像素，以免产生不可逆的高度量化误差。

命令集、规则集和 Lua 脚本由稳定 ID 标识。Rust ConfigStore 保存当前资产格式，WebView 中 assetStore 负责串行提交和广播。编辑按资产 ID 应用到最近一次成功快照。同一资产被其它会话更新时，需要重新基于最新版本修改，或将 Lua 草稿另存。当前格式启用独立命名空间，原有记录留在旧键位。发送栏的选择器分别列出个人资产与内置示例。没有个人资产时打开该模式的首个示例。内置示例直接用于查看和运行，编辑时复制为个人资产。发送栏从同一内置目录读取模板。

「嵌入式 Linux 时钟同步」是脚本编辑器的 Lua 示例，使用当前会话连接的空闲 POSIX shell（例如 SSH）读取设备 Unix 秒，与电脑时钟比较。在测试设备上需要同步时，复制示例并将 `APPLY` 设为 `true`。写入使用当前 shell 用户的权限。检测到运行中的校时服务时跳过写入。校时状态未知时，核实设备离线且校时服务未运行后可启用 `OFFLINE_DEVICE`。脚本先检查 `date` 输入格式，再单次设置系统时钟并回读，时差估算与结果显示在脚本输出中。日期工具参考见 [Linux 系统时钟](../knowledge/TERMINAL_SERIAL_AUTOMATION.md#linux-系统时钟)。

资产选择、Lua 草稿和运行状态都属于当前会话。选择 ID 只存在于 SendBarContext，不再读取或写入全局默认选择键；新会话使用首个个人资产，无个人资产时使用首个内置示例。共享资产更新不会覆盖未保存草稿。运行、保存、导出读取显式选择的编辑快照，运行不写入工程资产。

自动应答规则集明确使用 LF/CRLF 行分帧或原始接收块。按行缓冲有上限，并在超长行结束处恢复。顺序模式采用首条可触发规则，冷却中的规则允许后续规则继续匹配。预演、运行和转 Lua 共用规则编译与接收分帧，预演在隔离 VM 中采集命中和回复，文本输出为会话转码前的字节。延迟回复由一次性定时器续执行，同一回复内保持动作顺序。

自动应答、Lua 和指令批次使用启动时的不可变快照。目标控件在运行期间锁定，运行事件由运行 ID 对应到发起的实例。Lua VM 在加载成功且有待处理工作时进入运行中，完成或失败时释放执行权。目标和运行状态不写入资产。

Lua VM 可以长期驻留，但脚本加载、每个数据回调和每个定时回调分别获得独立指令预算；空闲驻留与 `sleep()` 等待不消耗总生命周期限额。执行控制由公共脚本运行时拥有，不由 Serial、Network、RTT 等插件各自实现。指令 hook 与受控 `pcall`/`xpcall`/coroutine 入口共同传播宿主中断，脚本不能吞掉预算或取消结果；原生库调用 Lua 回调时也检查同一预算。预算限制 Lua 指令计算，不能抢占正在执行的原生库或 Rust I/O 调用；这些调用仍遵循各自的超时/背压合同。

沙箱禁止自定义 `__gc`/`__close` 清理函数，避免 Lua 在关闭 hook 的 finalizer 阶段重新进入不可中断的用户计算。普通 metatable 仍可安装、替换与移除；安装和无保护标记的读取都使用快照，修改原始表或读取结果不会修改已安装的 metatable。需要更新时必须重新安装；显式 `__metatable` 保护语义保留。该限制是当前自动化沙箱合同，不建立旧脚本兼容分支。

错误处理器也属于受控执行范围；宿主先接住原始 Lua 错误值，再生成诊断，不通过用户错误对象的 `__tostring` 进行格式化，避免错误报告本身绕过预算。字符串错误与宿主 I/O 错误保留具体原因。

每次执行创建独立 Lua VM。每个 Session 的 ScriptRuntime 拥有运行 ID、取消状态和线程，上一实例退出后才可启动下一个实例。接收按有限批次调度，定时与冷却使用单调时钟。周期计时器等待完整间隔后首次触发，另有一次性定时器。Unix 墙钟用于显示与时间戳。停止绑定到当前运行 ID，断开时取出清理对象并在会话存储锁之外等待退出。

Network Debug 与 RTT 的目标选择都由各自插件 runtime store 拥有；公共 SendBar 只通过 `sendTarget` / `sendData` contribution 挂载目标选择和发送策略。Network 目标同步只在已连接 runtime 上执行。RTT 将“当前 Up automation receive source”和“当前 Down send target”建模为两个独立选择，重连 generation 变化后重新同步，不能假设同 index 一定双向；有多个普通 Up Channel 时，两者统一在 TargetBar 中选择，不再把接收源控件塞进 RTT viewer header。AutomationRx 在启动时捕获 Up source，因此运行中的 Auto Reply/Lua 不会因为用户浏览其它 RTT Channel 而改变输入流。

## 数据流

```mermaid
flowchart LR
  Manual["手动发送"] --> Io["AutomationIo"]
  Command["命令面板"] --> Io
  Reply["自动回复"] --> Io
  Script["Lua 脚本"] --> Io
  Target["插件目标 / 编码"] --> Io
  Io --> Stream["SessionIo / DataPlane"]
  Io --> Multi["Multiplexed plugin runtime"]
  Stream --> Transport["Transport / protocol-native stream"]
  Multi --> TargetIo["protocol-owned target"]
```

普通流式 Session 的接收方向由 `SessionDataPlane` subscription 分发，脚本启动使用确认订阅屏障并在脚本 worker 线程等待 actor 安装订阅者后才报告运行态，避免启动瞬间的数据被在途传输读取越过，同时不阻塞 Tauri 主线程或持有 `SessionStore` 锁等待。**DataPlane 驱动**的自动化订阅使用明确的 EmitGap 策略：上游 `Gap`（包括网络聚合丢弃与独占传输租约边界）作为 `AutomationRxEvent::Gap` 交给脚本引擎，行缓冲立即丢弃未完成的行并记录丢失，不能把断点两侧字节拼成一条伪行；无状态 chunk 处理器无需重置。多路 Container Session 可以提供自己的 `AutomationRx`，但必须保持有界、独立订阅和明确来源选择；它们不自动继承上述 DataPlane Gap 合同，RTT 自有源的当前边界见 [RTT.md](RTT.md#历史日志与丢失语义)，公共脚本引擎不解释协议 Channel。

## 设计边界

- SendBar 显示能力由插件 manifest/注册信息定义，Session 配置只能在支持范围内关闭，不能给不支持的插件强行开启；运行态 contribution 只能控制 presentation visibility，不能通过卸载 provider 改写自动化生命周期。
- SendBar 主体最小高度必须直接保持 CSS 定义的 canonical 像素值；拖高后再次拖到最小值必须与首次打开一致，不能通过百分比取整、向上取整或其它量化模型改变几何。
- 自动回复与脚本必须受 Session 生命周期约束，断开后不能继续使用失效的运行时能力。
- Network Debug/RTT 目标属于插件私有 Session runtime 状态；公共 SessionContext 不保存 peer/Channel 字段。RTT 的 Up automation source 与 Down send target 必须分离校验。
- 文本编码和 raw bytes 明确分流，不能对 HEX/raw 数据做字符集二次转换。
- 重复发送和命令序列必须尊重底层写入背压，不能用不等待结果的固定间隔制造重叠发送。
- 自动化不能绕过协议模块的目标选择、安全确认、独占 lease 或连接状态。
- 脚本 VM/状态按 Session 隔离，避免不同连接共享不可控状态。
- 资产定义与会话选择、编辑草稿、执行所有权分离；`isRunning`、临时日志、当前 VM/DataPlane 不进入持久化资产。
- 破坏性二元确认统一使用公共 `ConfirmDialog`，不在 SendBar 内复制临时确认控件。

## 代码锚点

- `src/components/SendBar/`
- `src/components/SendBar/SendBarContext.tsx`
- `src/components/SendBar/sendBarLayout.ts`
- `src/components/SendBar/useSendBarLayout.ts`
- `src/components/SendBar/sendPayload.ts`
- `src/components/SendBar/assetStore.ts`
- `src/components/SendBar/assetValidation.ts`
- `src/plugins/network/NetworkSendTarget.tsx`
- `src/plugins/network/runtime-store.ts`
- `src-tauri/src/session/io.rs`
- `src-tauri/src/session/runtime.rs`
- `src-tauri/src/transport/runtime.rs`
- `src-tauri/src/kernel/script_engine/`
- `src-tauri/src/kernel/config_store.rs`
- `src/context/SessionContext.tsx`

## 回归检查

`npm run check:sendbar` 验证基础发送 payload、重复发送背压、导入 schema、会话态/工程资产边界、Network Debug 目标同步生命周期、执行锁、公共确认弹窗以及发送栏像素级最小高度/TargetBar 附加高度等关键合同，并作为 CI 的前端 hygiene 检查之一。

## 何时更新本文

修改 SendBar 能力模型、布局尺寸合同、SessionIo 发送语义、目标/编码路径、工程资产所有权、自动回复、Lua API、脚本隔离或自动化与 Session 生命周期的关系时，必须同步更新本文。

Lua 5.4 与终端控制序列的权威入口见 [TERMINAL_SERIAL_AUTOMATION.md](../knowledge/TERMINAL_SERIAL_AUTOMATION.md)。
