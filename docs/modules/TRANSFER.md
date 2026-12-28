# 文件传输子系统设计

## 目标

传输子系统把串口 X/Y/ZModem、SSH/SFTP 与 FTP 客户端统一成一套 Session 级的传输生命周期，同时保留协议所需的资源语义。

## 当前方案

后端存在统一 `FileTransfer` 抽象和统一进度模型。请求选择 Inline 协议或 Auxiliary 资源策略。实际提供者对外报告协议 ID。

- **Inline**：X/Y/ZModem 通过 `SessionIo::acquire_exclusive` 获取当前 Session DataPlane 的独占 lease；
- **Auxiliary**：SFTP 和 FTP 客户端使用已连接 Session 的 `FileTransfer` 能力，进度和工单标识来自该能力。前端共用文件管理界面和传输任务存储，SFTP 的专用操作由 SSH 侧提供。连接语义归 [SSH.md](SSH.md) 和 [NETWORK.md](NETWORK.md)。

可在同一个 Session 内更换的文件传输提供者声明自己的实例标识。Auxiliary 入队时同时核对 Session 运行时代际和提供者实例，并捕获该实例给后台任务。客户端断开时撤销提交入口并取消对应任务，重连后旧操作应重新从当前远端目录发起。

FTP 上传默认保留远端文件。外部服务端支持 `STOU` 时可以以服务端选择的唯一名称另存。TauTerm 服务端在允许接收文件时通过 `SITE` 声明原名排他创建能力。其他服务端按原名上传需要用户选择允许替换，并使用同目录临时文件和重命名提交。服务端拒绝或提交状态不明确时报告失败。FTP 下载与 SFTP 共用本地文件名校验、临时文件提交与冲突处理。

未实现的协议 ID在 transfer provider 路由入口直接失败，不在 Kernel、公共命令层或 UI 建立兜底映射。目录、覆盖、批量等 provider 专属约束由对应传输实现负责；例如 Inline provider 自己拒绝目录发送，公共 IPC 不通过识别 X/Y/ZModem 名称来推导能力。插件 canonical manifest 只负责声明该插件对外支持哪些传输协议 ID，不与 Kernel 再维护一份能力 descriptor。

SFTP 是 Auxiliary provider，但它的通道、能力探测、错误分类与起始目录解析属于 SSH 侧通道，由 [SSH.md](SSH.md) 拥有。本文只定义协议无关的传输生命周期，以及 SFTP 传输语义（覆盖事务、冲突策略、递归目录规则、进度采样）。

Inline 传输不会取得具体 `serialport::SerialPort` 或做协议层 downcast。DataPlane 仍是底层资源的唯一生命周期 owner，但 Exclusive lease 会把当前通用 `Box<dyn BlockingByteStream>` 从共享 actor 临时移动到协议 worker：独占期间普通 Session write/resize 被拒绝，actor 不再持有或读取该 driver，X/Y/ZModem 通过 `TransferIo = Read + Write + Send` 直接执行同一个 driver 的 read/write/flush；任务结束、失败或取消后 drop lease 把 driver 归还 actor，再恢复共享模式。

Exclusive acquire 是无损所有权交接：申请开始后 actor 不再启动新的共享 read；若已有 read 正在进行，则该 read 返回但尚未交付共享订阅者的字节进入 handoff buffer。尚未交给任何订阅者的 startup bytes 也随 driver 一起交给 lease。协议先消费这些 prefetched bytes，再读取 driver。lease 归还时仍未消费的 prefetched bytes 会随 driver 返回 actor 并重新进入共享接收流。Inline 适配层禁止在取得 lease 后无条件清空 RX，避免丢失切换边界已经到达的 `C`、`NAK` 或 ZModem 初始化帧。

编排器负责 setup → execute → cleanup，并统一取消、进度广播、panic/error 清理和调度槽释放。每个 Session 的活动任务准入、精确任务 ID 和取消状态由 `TransferScheduler` 单一拥有；默认 `max_active=1`。Inline 与 Auxiliary 在开始执行后共用按运行实例和任务 ID 清理的守卫，正常完成先释放槽位再发布结果，异常退出由守卫补发失败事件。两者使用同一个共享原子取消令牌，资源占用方式不再决定取消机制；协议循环、用户取消和 Session shutdown 观察同一状态源，不创建每任务一个阻塞 OS 线程做取消桥接。串口适配器根据这个取消源返回明确的 Cancelled，不解析协议错误文案猜测用户意图。

每个已启动传输分配唯一 `transfer_id`，并绑定 [CORE.md](CORE.md) 定义的原连接身份。启动 ACK 和每个事件都携带 `runtime_id`。后端顺序是：

`任务登记 → file-transfer:started → 开放执行 gate → file-transfer:progress* → progress broadcaster drain → ExclusiveIo/Auxiliary 资源释放 → 原实例调度槽释放 → file-transfer:finished`。

启动 ACK 与事件走不同返回通道，不能假设 ACK 先抵达，快速任务甚至可能先完成。前端先完成监听注册再启动任务；started 是建任务的唯一事件，ACK 只补充已登记任务的初始文件清单。终态任务拒绝迟到 progress；已清理任务也不能被旧 ACK/progress 重建。任务完成只释放原实例的调度槽，不把已断开的连接恢复为 Connected。

辅助传输命令只负责接受并注册后台任务，不能等待整个传输完成；调用方需要等待精确 `transfer_id` 的 `finished`。`session_id` 只标识资源归属，`transfer_id` 才标识一次具体传输。

前端 `TransferContext` 是 started/progress/finished 的唯一监听者，纯任务 reducer 保存 `ManagedTransferTask` 快照；Transmission/FileTransfer 与 SSH 文件管理器只消费这个统一任务存储。ACK 补充用户本次选择的完整文件清单，协议 progress 逐项覆盖真实状态；ACK 晚于 finished 时直接按终态解释尚未执行的文件，不能留下 pending。批量 UI 因此不能依赖“协议已经走到第几个文件”推断用户最初选择了多少文件。任务活动只有在所属实例仍连接时才投影到终端和状态栏。

## 数据流

```mermaid
flowchart LR
  UI["Transfer UI"] --> Context["TransferContext"]
  Context --> Command["传输命令"]
  Command --> ProtocolId["不透明传输协议 ID"]
  ProtocolId --> Orchestrator["transfer provider 路由 / 策略编排器"]
  Orchestrator --> Inline["SessionIo ExclusiveIo"]
  Orchestrator --> Side["Auxiliary FileTransfer"]
  Orchestrator --> Progress["UnifiedProgress"]
  DP["DataPlane actor"] -- "driver + unread bytes" --> Inline
  Inline -- "driver + unread bytes" --> DP
  Progress --> Context
```

## 事件模型

`file-transfer:started` 和 `file-transfer:finished` 分别表示任务正式注册和唯一终态。`file-transfer:progress` 只承载任务执行期间的进度流，并通过显式 `kind` 表达阶段：

- `file_start`
- `progress`
- `file_complete`
- `batch_complete`

不得使用多个 `is_*` 布尔字段组合阶段，也不得使用 `__batch_complete__` 等特殊文件名编码控制事件。`batch_complete` 仍只是协议文件循环完成，不等价于任务终态；真正 completed / failed / cancelled 只由精确匹配 `transfer_id` 的 `file-transfer:finished` 决定。

`file-transfer:finished` 的 `transfer_id`、`protocol`、`cancelled`、`error` 与 `results` 均属于正式事件契约，不以 optional 字段兼容旧事件形态。TauTerm 当前不维护内部文件传输事件的兼容版本。`error`、`results[].error` 与 `file-transfer:progress.file_error` 使用与命令拒绝相同的 `AppError` 信封（`{code, params?, detail}`）：顶层失败为 `transfer_failed`，批次部分失败为 `transfer_partial_failure`（参数 `failed`），取消为 `transfer_cancelled`（同时 `cancelled: true`），任务 panic/abort 为 `transfer_task_aborted`，逐文件失败为 `transfer_file_failed`（参数 `file`）；成功时 `error` 为 `null`、逐文件错误缺省。前端按 code 渲染本地化文案，逐文件行的技术 `detail` 只放在 `title` 中。

## 设计边界

- 主字节流同一时间只有一个明确 owner；Inline 传输必须通过 DataPlane exclusive lease 协调。允许 lease 在 Transport 抽象内部移动通用 `BlockingByteStream` 的所有权，但禁止协议层取得具体串口类型、重新打开端口或维护第二套底层资源 owner。
- Exclusive lease 必须同时拥有**物理 driver、未消费输入字节和读写时序**：独占申请后 actor 不再发起新的 read；切换过程中已在途 read 的结果进入 handoff buffer；协议读取 prefetched bytes 后才继续驱动底层资源。禁止退化为 actor 后台 read-ahead，也禁止把每次协议 read/write 重新包装成 actor IPC proxy。
- Exclusive lease 释放时必须把同一个 driver 对象以及仍未消费的 prefetched bytes 归还 DataPlane actor，并在归还确认后才能重新开放共享 admission。失败、取消、panic 与 Session shutdown 都必须有确定的 driver 回收路径。
- Inline 适配层不得在取得 lease 后无条件清空输入；协议只有在协议状态机明确允许时才能有限丢弃噪声或前一阶段残留。
- Exclusive lease 的读必须保留可取消的短超时语义，协议远端无响应时不能无限阻塞任务取消。
- Exclusive 协议 I/O 错误默认属于当前传输，不自动等同于整个 Session transport 断开；任务清理并归还 driver 后，共享模式由下一次真实 I/O 判断设备是否仍可用。
- Session 级传输准入必须经过 `TransferScheduler`；当前默认并发上限为 1，未来并发策略只能演进 Scheduler，不能在 SessionHandle 增加平行状态字段。
- Inline / Auxiliary 只决定资源准入方式；取消统一使用 Scheduler 持有的同一类共享令牌，禁止新增协议专用取消通道或阻塞线程桥接。
- Kernel 只保存不透明传输协议 ID；具体协议 ID → Inline/Auxiliary provider 的映射只允许存在于 `transfer/` 的唯一 provider 路由入口。公共命令层和 UI 不得复制该分类，也不得根据协议名推导底层资源策略。
- 辅助文件传输 capability 不应阻塞普通终端 I/O。
- 进度、取消和完成事件使用统一模型，协议实现不创造第二套后端事件协议。
- Progress 阶段使用显式 `kind`，禁止通过互斥布尔组合或特殊文件名编码状态。
- 发送批次在启动 ACK 后必须保留完整初始文件清单；progress 只更新清单状态，不负责定义清单本身。任务失败/取消且后端没有逐文件终态时，仍处于 `pending/transferring` 的条目必须收敛为可解释的 `skipped`，不能在终态 UI 中残留 `pending`。
- **100% 是 payload 字节进度，不等价于完整生命周期结束。** 最后一个字节后仍可能存在 flush、metadata、协议收尾和资源释放；真正 `finished` 前 UI 显示 Finalizing。
- `bytes_done` 表示已经确认完成的 payload 字节，`bytes_total` 表示该文件原始总大小；失败的 `file_complete` 不能把 `bytes_total` 改写成已完成字节，否则会把部分失败伪装成 100%。
- **吞吐率由后端真实 I/O 路径使用单调时钟采样并通过 `bytes_per_second` 上报。** 串口 X/Y/ZModem 在已确认 payload 进度上使用短滑动窗口测速，SFTP 在 async I/O 层测速；首个无充分样本的进度允许返回 `None`。WebView 只展示后端样本，禁止使用 IPC/React 事件到达时间或任务开始时间反推速率。
- 正常完成路径必须先排空进度广播队列，再释放传输资源和原实例调度槽，最后 emit `finished`。用户收到完成事件时可以立即安全启动下一次传输。
- 辅助文件传输后台 task 使用 start gate：先把 JoinHandle 注册进 SessionStore，再 emit `started`，最后打开 gate，确保会话关闭能够看到并等待已接受任务。
- 批量传输中 failed 必须使最终传输失败；用户取消进入 cancelled；显式覆盖策略产生的 skipped 属于已解析用户意图。
- 失败、取消和 panic 都必须释放 lease/auxiliary resource，不改写连接健康状态。
- `cancel` 优先使用精确 `transfer_id`；Session 不是任务身份。
- 文件路径、覆盖策略、远端路径语义由对应传输实现负责，统一层只携带协议无关 `FileTransferOptions`。
- **覆盖事务式提交。** SFTP 和 FTP 下载先写同目录临时文件，完成写入与源文件检查后通过一次本地重命名提交 Replace。SFTP 远端上传使用临时文件、备份和失败回滚。取消或失败不得删除或截断用户原有正式文件。
- SFTP 冲突策略统一为 `replace / skip / keep-both`；KeepBoth/Skip 的不覆盖约束必须落实到提交时刻而不是只做事前 exists 检查。
- 新建远程文件与上传临时文件使用 `CREATE | EXCLUDE`，同名对象存在时失败，不能调用会 truncate 的便利 `create()`。
- SFTP 递归目录上传/下载必须保留空目录；符号链接和特殊文件默认不跟随/不隐式转换。唯一例外是文件管理器里用户显式选中的顶层条目：下载时解析一次并按目标文件/目标目录处理（本地名称仍取链接名），递归树内部的链接继续跳过；上传的 Replace 命中链接目标时按冲突拒绝，绝不替换链接本身。
- 远端名称不能直接作为本地 Path 片段；所有远端派生组件由后端逐段验证跨平台危险字符与保留名。
- 文件管理器成功状态可短暂保留后自动收起；失败/取消状态保留到用户明确关闭；cancelling 不能被迟到 progress 改回 transferring。
- 窄文件管理器状态条通过 container query 自适应，取消/关闭按钮必须始终可达。

## 代码锚点

- `src-tauri/src/kernel/file_transfer.rs`
- `src-tauri/src/kernel/plugin_adapter.rs`
- `src-tauri/src/transfer/orchestrator.rs`
- `src-tauri/src/transfer/protocol.rs`
- `src-tauri/src/transfer/serial_transfer.rs`
- `src-tauri/src/transfer/scheduler.rs`
- `src-tauri/src/plugins/ssh/sftp/transfer.rs`（SFTP `FileTransfer` 实现；通道/能力语义归 [SSH.md](SSH.md)）
- `src-tauri/src/session/io.rs`
- `src-tauri/src/transport/runtime.rs`
- `src/context/TransferContext.tsx`
- `src/components/FileTransfer/`
- `src/components/Transmission/`
- `src/types/transfer.ts`

## 何时更新本文

修改传输 provider 路由、ExclusiveIo 所有权、统一进度/取消、批量传输、SFTP 传输语义（覆盖/冲突/递归）或传输状态与 Session 生命周期的关系时，必须同步更新本文。SFTP 通道/能力模型、远端文档与 journald 见 [SSH.md](SSH.md)。


## Modem 角色感知配置

传输命令边界使用带 `protocol` 标签的 `protocolOptions`，不再把 Modem 参数平铺到请求顶层。发送与接收分别使用 Rust/TypeScript 联合类型，使只属于本机某一角色的设置无法误作用到另一角色。已经删除的顶层 `blockSize`、checksum、streaming 形态不保留兼容解析。

- **YMODEM**：发送方可以选择 128/1024 字节数据块；接收方按协议握手运行，不复用发送方块大小偏好。
- **XMODEM**：发送块大小（SOH=128、STX=1024）与校验协商相互独立。接收方用 `C` 请求 CRC16、用 `NAK` 请求 8 位 checksum，`auto` 则先请求 CRC16、超时后降级到 checksum；`G` 不是 XMODEM-1K 选择器。标准 checksum 在线路上传输数据字节算术和的低 8 位；块号为 8 位序号并按 `1..255→0→1` 自然回绕。等待块头时只逐字节忽略噪声，不清空可能已经包含合法帧头的 RX 缓冲。
- **ZMODEM**：接收方通过 `ZRINIT.CANFC32` 声明 CRC32 能力。发送方 `auto` 仅在对端声明能力时使用 CRC32，`crc16` 固定使用 CRC16，`crc32-required` 在对端不支持时明确失败；最大发送块大小属于发送方策略。`crc16-only` 的含义是不向对端声明 CRC32 能力。

Inline 传输取消只有一个所有者：`TransferScheduler` 创建并保存与协议循环共享的同一个 `Arc<AtomicBool>`。旧的 oneshot 取消兼容参数已经删除；编排器中仍存在的 oneshot 仅用于任务启动门闩，不代表取消状态。
