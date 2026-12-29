# 数据、日志与工程工具设计

## 目标

这一模块覆盖两类共享能力：

1. **可观测性数据路径**：高频 Session 数据如何送往前端、如何记录日志、如何形成统计；
2. **无连接工程工具**：校验、编码、位操作、数值转换和轻量协议解析等不应绑定某个协议 Session 的辅助能力。

它们都属于跨协议公共能力，但不能因此进入协议核心状态机。

## 当前方案

### 数据批处理

高频接收数据先在 Rust 侧按短时间窗口和大小阈值合并，再以 Base64 事件发送前端，降低大量小包造成的 IPC/JSON/渲染开销。关闭时必须 flush 已缓存数据。

批处理键采用 [CORE.md](CORE.md) 的完整运行实例身份，同一保存会话的旧/新连接不能合并成一批。显示数据和统计事件携带原代次，由前端丢弃迟到结果；这不改变 Session Data Log 的 best-effort 属性。

DataBatcher 属于 **Presentation Path**，并且**不丢字节**：展示队列满时 `push` 阻塞该 Session 的接收 pump 线程，而不是丢弃数据块。原因是展示链路与 Recorder/Evidence Path 不同——它直接决定 xterm 的解析状态：丢一块就可能打断正在解析的 VT 序列（半个 CSI/OSC，或一个模式开关），让屏幕进入**永久错位**，比“慢一拍”严重得多。因此这条链路没有 `session-display-overflow` 事件，也没有丢弃计数；队列滞留时间超过阈值时会记一条 warning 作为过载证据。

背压的边界必须说清楚：pump 只是 DataPlane 的一个订阅者，Transport actor 发布时仍然是 `try_send`（不阻塞物理读侧）。持续堵住超过订阅队列容量时，该订阅者因 `BacklogExceeded` 被摘除，表现为该 Session **显式断开**（由 `DataPlaneSubscriptionEnd` 记录原因）——仍然不是静默丢块，但也不是“一直慢下去”。这个“不丢”语义只属于展示队列，不能复制到 Recorder/Evidence Path 的丢弃计数模型。RTT 等多路观测数据同样必须把 acquisition/history loss、Session Log loss 与 WebView presentation loss 分开计数，不能用“界面丢帧”冒充目标或采集链路丢失。

### 日志

日志分成两个语义不同的流：

- **System Log**：应用诊断事件，受启用状态和最低级别控制；
- **Session Data Log**：用户对某个 Session 显式启动后记录的 TX/RX transcript，属于 best-effort 调试日志，不是证据记录器。

LogEngine 使用有界生产者/消费者队列和独立写线程完成磁盘 I/O。共享入口不是无差别竞争：Session 数据和 System 事件分别拥有软预算，必须给控制命令保留队列容量；Session 数据达到自己的预算后先丢弃并累计 loss counter，不能把 Start/Stop/Clear 等控制命令一起挤出队列。控制命令仍保持 fail-fast ACK 语义，调用方不能为了等待日志队列而阻塞通信热路径或 Tauri 命令线程。

Session Data Log 有两级开关。`session_enabled` 只表示应用允许使用 Session 日志；真正的数据生产还要求对应 Session 已成功创建活动 writer。未显式开始记录的 Session 必须在生产端短路，不能把 TX/RX 数据塞入共享日志队列后再由消费者丢弃。能够在调用点判断活动状态的发送路径还应在构造/复制日志 payload 前短路，避免日志关闭时仍承担无意义的数据复制成本。

运行中的 Session 数据日志同时是所属根连接的非终端 usage holder（`session_log`，以被记录的 SessionId 为 label）：只有日志引擎确认启动成功后，才按启动前捕获的根代次登记；并发停止已经生效时不登记。最后一个终端关闭时它保持根连接；停止日志须等日志引擎确认 flush 并移除后才释放 holder，记录目标通道关闭或运行时关闭时也会停止日志/使 holder 失效。该 holder 只保活，不触发有损工作确认；主动断开/退出仍然关闭根并使 holder 失效。启动失败不登记；启动成功但登记失败（根已进入 draining、已关闭或重连）时不留保活占用，并尽力停止刚启动的日志。

`system_enabled/system_level` 只控制应用诊断日志。Rust `log` facade 的全局 ceiling 保持可接收 Trace，真正的运行时级别过滤由 LogBridge 统一负责，因此 Settings 中的 Debug/Trace 不能在到达 LogBridge 前被静态 `Info` 上限提前吞掉。前端 `log_event` 与 Rust `log::*` 进入同一最低级别语义；非法级别不得伪装成普通日志事件。

日志目录属于**进程启动期一次性资源**，不是运行时可变设置。LogEngine 创建时只建立有界队列和 LogBridge，不启动消费者、也不创建文件；Tauri setup 解析出最终可写的绝对目录后一次性完成目录配置并启动消费者。配置完成前产生的启动事件保留在有界队列中，随后统一写入最终目录。目录绑定成功后本进程不允许再次切换，因此 `get_log_dir`、设置 UI 和实际 writer 始终指向同一个位置，也不会因为 `tauri dev` 的当前工作目录而隐式创建 `src-tauri/logs`。解析顺序：可执行文件同级的 `logs`（仅当它可写，且**不用于 AppImage、也不用于位于 Windows Program Files 下的已安装程序**）；否则 `app_data_dir()/logs`；仍不可写时回退系统临时目录并在 stderr 警告。AppImage 的可执行文件位于运行时的临时解包目录（`APPIMAGE`/`APPDIR` 由 AppImage runtime 设置），写入同级目录会让日志随解包目录一起消失，因此 AppImage 始终使用持久的应用数据目录。Windows 已安装程序即使以管理员身份运行使 Program Files 变为可写，也仍写应用数据目录：否则卸载器只删除自己安装的文件与空安装目录，会留下 `Program Files\TauTerm\logs`。安装到系统目录的 deb/rpm 因普通用户对安装目录不可写而自然落到同一回退路径；便携版（未安装、exe 不在 Program Files）仍保留同级日志。

所有可从 IPC/ConfigStore 到达的日志参数都必须由 Rust 再验证。单文件大小、buffer、flush interval、retention 等不能只依赖前端 slider 范围；非法值必须在发布运行态之前失败，不能出现 `flush_interval=0` 忙轮询、零大小无限分卷等状态。配置仍采用 ConfigStore snapshot 先持久化、后应用运行态；若 LogEngine 运行态应用失败，必须恢复旧 ConfigStore snapshot 并把失败显式返回给 UI。

#### Flush 与分段存储

`flush_interval` 表示最大缓冲驻留周期，而不是“队列连续空闲这么久才 flush”。消费者维护绝对 flush deadline；即使 Session 持续有数据进入，deadline 到达后也必须刷新全部活动 writer。这样低速但持续的流量不会因为永远触发不到 `recv_timeout` 的 idle timeout 而长期留在用户态 buffer。

System Log 与 Session Data Log 共用同一组文件大小、buffer、flush 和 retention 存储策略，但保留不同格式语义。两者都使用**只追加分段**：达到阈值时关闭当前 segment 并新建下一个，禁止原地读取尾部、truncate、重写旧文件。Session 每个 segment 都写独立 Header，至少能识别 Session、Endpoint、开始时间、数据模式、segment 编号和 TauTerm 版本；单独拿到任意一个 rotated segment 也必须可以理解其来源。Session 数据行使用带时区的完整时间戳，不能只记录跨午夜后会失去日期语义的 `HH:mm:ss`。

System Log 与 Session Data Log 的所有 segment 文件名统一以实际 segment 创建时刻的 `TauTerm_<YYYYMMDD_HHMMSS_mmm>_` 前缀开头，随后才放 `system/session`、Session key、PID、nonce 与 segment 序号。文件名的字典序因此直接对应 segment 创建时间；PID、Session 身份和序号只负责唯一性/来源识别，不再承担排序职责。用户可修改的 Session 名称只进入 Header，不能把路径字符带入文件系统命名。每次 rotation 都重新取得 segment creation time，不能沿用 Session 启动时刻。System Log 同样采用独立 segment，避免单个日期文件无限增长。

#### Retention、容量与清理

Retention 不是只在应用启动时运行一次。消费者启动时先执行一次维护，随后在运行期间周期执行，因此应用连续运行数天时过期文件仍会被回收。目录同时有独立于 `retention_days` 的总容量保护上限；达到上限时只从**已经关闭且不属于当前活动 writer** 的 segment 中按时间淘汰，绝不能 truncate 活动文件。

“清除所有日志”继续由唯一持有 writer 的消费者线程执行 `close/flush → delete → reopen → ACK`。活动 Session reopen 后必须创建新的 segment 并重新写 Header，不能在 Linux 上继续向被 unlink 的 inode 写入，也不能在 Windows 上依赖删除仍打开的文件。

#### 失败与健康状态

日志仍然是 best-effort：通信成功不能因为日志磁盘慢、队列满或磁盘不可写而失败。所有丢失必须可观察。健康状态除 System/Session 总丢失计数外，还区分队列丢弃、文件写入失败和存储维护失败，并暴露当前 queue pressure、活动 Session writer 数与目录保护上限。System sink 打开/写入失败后采用有限退避，不能对每个后续事件立即重复打开失败路径形成 I/O/诊断风暴。

System Log 文件自身无法打开/写入时，消费者不得再调用同一个 `log` bridge 递归记录该失败；只使用 stderr 诊断并累计 loss counter。System Log 持久化前还必须经过最终防御性 sanitizer：至少覆盖常见 password/passphrase/token/API key/authorization/cookie/private-key 形式，并把 CR/LF 转义为单条物理记录，避免任意前端/远端错误字符串伪造额外日志行。真正的凭据仍要求调用方在格式化日志前就移除，sanitizer 不能成为传输 Secret 的理由。

Session Data Log 与 System Log 的安全边界不同：Session Data Log 的用途就是在用户明确启动后记录真实线路 TX/RX，所以不能为了“脱敏”任意改变 payload。它必须依靠显式启动、独立生命周期、文件边界和未来 Recorder/Evidence Path 的更强合同来保护。

多路 Session 的日志条目可以携带显式 logical stream identity，例如 RTT 使用 `RTT:<channel>`。LogWriter 将其渲染为方向旁的独立标签，而不是把 Channel 编码进 `data_mode` 或 payload。普通单流 Session 的 stream 为 `None`。logical stream 只标识来源，不改变用户选择的 text/hex/dual Session Log 渲染模式。

启动 Session Log 与清除日志的 ACK 等待必须运行在 blocking worker，而不是占用同步 Tauri 命令分发路径；日志控制命令使用有界队列的 fail-fast 入队语义，队列过载时向 UI 明确返回错误。

### 证据级会话抓包与只读离线回放（Evidence Capture & Replay）

与 best-effort 的 Session Data Log 不同，Evidence Capture 是面向故障复现与离线取证的独立 **Recorder / Evidence Path**：

- **有序事件流与归档格式**：使用自描述 JSONL 归档（`*.tauterm-capture.jsonl`，`schemaVersion: 1`）。首行写入 `meta`（会话、插件、端点、编码、单调时钟域、版本、容量上限），随后按单调序号记录 `rx`、`tx`（Base64 原始字节 + 可选 channel/peer）、`gap`（订阅/侧通道/传输背压显式丢弃事件/字节计数与原因）、`marker`（用户手动标注或终端高亮触发器转发的观察标注）、`control`（串口 DTR/RTS/BREAK 等控制线操作，BREAK 脉冲在断言时记录一次、在脉冲窗口结束后按实际观察状态记录一次 release），结束时写入 `end`（`user_stopped` / `size_limit_truncated` / `session_closed` / `io_error`）。主 `DataPlane` 事件（RX/TX/Gap）与侧通道事件进入同一个有界 FIFO 接入队列，`seq` 只在写线程按队列顺序消费时分配，marker/control 不能越过已入队的主事件；队列满时丢弃按丢弃点内联折叠为紧随其后的 `gap`（主订阅侧 `primary_intake_backpressure`、侧通道 `side_channel_backpressure`），之后到达的记录排在该 Gap 之后；非有损的 marker 在队列满或停止准入时被拒绝。独立的主订阅 reader 持续把已接受的 `DataPlane` 事件送入队列；Stop/断开时先关闭侧通道准入，再通过 `DataPlaneSubscription::close_admission()` 经 actor 确认 detach 以暂停主订阅生产，排空已接受的主/侧事件与 transport 未上报 Gap（`BacklogExceeded`），最后写 `end`；普通 Stop 不得在 `end` 前丢弃订阅队列中已接受的事件，已接受但无法投递的事件必须落为显式 `gap`。周期 flush、尾记录或 flush 失败覆写为 `io_error`；`end` sync 失败追加纠正性 `io_error` `end`，回放取最后一条 `end` 为准。
- **单一容量合同与能力门禁**：容量只由后端 `evidence_capture_limits` 拥有：最小 64 MB、最大 512 MB、默认 256 MB、档位 64/128/256/512 MB。写入端在每条记录前检查大小并为 `end` 预留空间，保证文件不超过 `maxBytes`；回放上限复用同一常量，任何合法配置的抓包文件都可回放。只有 manifest 声明 `evidence_capture` 且确认真实字节源的插件（serial/ssh/telnet/network/local-shell/rtt）可以开始抓包；后端命令独立校验 capability，不依赖前端隐藏按钮。
- **与展示路径解耦**：对于拥有主 `DataPlane` 的会话，抓包在 `spawn_blocking` worker 中通过 `SessionIo::subscribe_with_filter(..., SubscriptionFilter::evidence())` 以独立订阅者接入 RX/TX/Gap，并在 actor 确认订阅已安装后才调用 `start_capture`；专用 reader 按订阅顺序把事件转发进共享队列，等待期间不持有 `SessionStore` 锁或阻塞 WebView 线程。对于 Network TCP 子对端转发 TX、UDP 直接发送、RTT 多通道和串口控制线事件，通过 `EvidenceCaptureManager` 侧通道按当前 `RuntimeId` 代次围栏写入同一 intake。主/侧队列满时按丢弃点累计并折叠为显式 `gap`；`BacklogExceeded` 未上报计数在写 `end` 前落为 `gap`，不得随通道消失。`evidence_capture_start` 通过启动屏障保证在活动租约挂接且 `evidence-capture-started` 发出前，写线程不会 finalize 或发出 `evidence-capture-stopped`。
- **有损工作保护**：运行中的抓包以 `evidence_capture` 活动租约向 `SessionStore` 注册，参与断开前与退出前的统一 WorkGuard 确认；排空或断开时会停止写线程、flush 并同步写入 `end` 尾记录后释放租约。启动 gate 保证租约挂载与 `evidence-capture-started` 先于完成事件，停止事件不会被晚到的启动状态覆盖。
- **独立只读回放器**：`CaptureReplayOverlay` 以受控只读模式打开抓包档案（打开/导出副本均由 Rust 原生文件对话框完成，WebView 不提交任意磁盘路径）。打开时统一校验首行 `meta`/`schemaVersion`、`seq` 严格递增、RX/TX 的 Base64 可解码、`end` 为终止记录（仅允许紧随其后的纠正性 `io_error` `end`）、不得有 `end` 之后的记录，且 `end` 的 `totalEvents`/`gapCount` 与已加载前缀一致；遇到第一条不可读或违反契约的记录即停止加载其后记录，事件表、只读终端与离线提取看到同一前缀，不在损坏行两侧拼接 RX。`ReplayOpenResult` 显式返回 `integrity`（`live_snapshot`=打开时抓包仍在写入且无 End；`incomplete`=缺少 End；`corrupt_stop`=有 End 但结束原因/尾部/校验未通过；`clean_ended`=以非错误 End 干净结束）与 `rxChannels`（按首次出现排序的唯一非空 RX 通道，排除 TX）。回放 UI 始终显示完整性徽标，对非 clean 状态显示警告，不把缺 End 或损坏尾部当作无损完成。离线信号提取对非 clean-ended 档案在流末尾追加一个合成 `ReplayStreamEvent::Gap`（损坏尾部时 `dropped_events`=未加载记录数，仅缺 End 时为 0）。`ReplayStreamEvent::Data` 携带 `channel`/`peer`；多 RX 通道档案的离线波形/CSV 导出显示通道选择器并把选中 `channel` 传给 `signal_pipeline_analyze_replay` / `signal_pipeline_export_csv`（只喂该逻辑通道、Gap 仍视为该通道断点），不静默合并通道。后台保存不可变原始字节与行偏移索引，按页解析事件，离线波形逐条读取。时间轴以 2000 条窗口分页加载，最多保留最近四页，导航以**已加载窗口**为真值：加载期间锁定翻页/跳转/播放并在成功后应用待跳转游标，Marker 与 Gap 通过全量索引精确跳转（跳过损坏行导致索引漂移时以序号定位）；追加窗口按增量继续终端回放而非重建全部历史，`instant` 速度以窗口为单位批量推进。复用 `TerminalSurface`（`inputEnabled={false}`）只读重放；事件表按类型（含 `end`）与关键词过滤分页，搜索输入经过防抖并显示等待状态，预览只解码所需 Base64 前缀并按页缓存；离线波形页的结果/错误绑定当前档案、提取规则与所选通道，切换方案或分析失败时不保留旧曲线；支持单帧一键送入右侧 `Protocol Inspector`。短窗口下允许堆叠区域收缩并在对话框主体内滚动，保证事件表分页与跳转控件可达。

### 共享信号提取管线与快捷波形图（Signal Pipeline & Quick Plotter）

作为 Data Foundation 首切片，Rust 内核新增协议无关的 `SignalPipelineManager`（`src-tauri/src/kernel/signal_pipeline/`），供实时会话与离线抓包回放复用同一套 Framing 与 Extractor 语义：

- **4 种有界成帧模式（`FramingMode`）**：`Line`（自定义分隔符 + 最大行长上限）、`Delimiter`（可选 `startHex` + `endHex` 定界）、`FixedLength`（可选 `syncHeaderHex` 同步头 + 固定字节长）、`PassThrough`（整包直通）。缓冲超限显式丢弃并计入 `droppedFrames`，防止无终止流耗尽内存；`Line` 与无起始定界的 `Delimiter` 超限后进入“丢弃至下一个定界符”状态，不能把超长帧的尾部当成新帧。`maxBytes` 度量负载长度（不包含成帧定界符；定界符跨 chunk 时也不误计），同一负载单块或分块到达结果一致。收到传输或离线回放 Gap 时必须丢弃半帧并累计一次丢帧，保留既有累计计数；绝不能把断点两侧字节拼成伪帧。
- **5 种确定性数值提取器（`ExtractorConfig`）**：`KeyValue`（支持自动发现 `k=v` / `k:v` 或白名单键）、`Csv`（按列索引 + 线性缩放/偏移）、`Json`（点分嵌套路径 + 缩放/偏移）、`Regex`（Rust `regex` 线性时间捕获组，零 ReDoS 风险）、`BinaryOffset`（`I8/U8/I16/U16/I32/U32/F32/F64` × `Big/Little` 端序 + 缩放/偏移）。采用严格全有或全无语义：已配置的 CSV/JSON/Regex/Binary 映射必须全部得到有限原始值与有限缩放结果，KeyValue 显式键必须全部出现，否则整帧计一次 `parseErrors` 且不泄漏部分样本；编译期拒绝重复通道名（trim 后比较）。自动发现与所有来源上限 8 通道，超出样本计入 `droppedChannelSamples`，不静默丢失。
- **有界环形缓冲、包络降采样与多源接入**：每通道维护 10,000 点 `VecDeque` 环形缓冲并计算实时 `latest / min / max / avg / hz`；实时采集线程以 20 Hz（50 ms）推送 Min-Max 包络降采样批次（保留波峰/波谷不截断，同时避免万点高频跨 IPC 阻塞），并按 `RuntimeId` 代次围栏。实时样本时间来自 `DataPlaneEvent.timestamp.mono_ns` 相对管线启动时 host-monotonic 基准的差值；只有非 host 时钟域才回退到 elapsed，侧通道/结构化样本同样使用入队时的 host 基准，处理积压不能压缩时间轴或抬高频率读数。同一 Session 的 start/stop 生命周期串行化，重叠启动不会创建失去停止入口的第二个 worker。`DataPlane` 会话经 `SubscriptionFilter::signal_rx()`（仅订阅 RX 且背压时 `EmitGap`，不因高频背压摘除订阅）接入；RTT 选定主通道 RX 经侧通道接入，侧通道队列满时递增 gap epoch，worker 在下一批 post-gap 字节前复位成帧器并累计丢帧；运行中切换 RTT automation receive source 时同样视为断点并丢弃旧通道半帧，禁止跨丢弃或跨通道拼接半帧。独占传输租约获取/归还向连续性订阅者发布零字节 Gap，信号成帧与 evidence 均据此断开帧状态；RTT 意外断连的证据结束原因为 `session_closed` 而非 `user_stopped`。Modbus Watch 轮询数值/布尔点位跳过成帧直接注入结构化样本；失败的事务为该 Watch 行产生显式信号 gap，有效标签（trim 后 name，缺省为 row id）重复的行会被拒绝保存，避免不同行静默合并为同一信号通道。`.tauterm-capture.jsonl` 回放按原顺序重建带 `channel`/`peer` 的 RX 与 Gap 事件（非 clean-ended 档案末尾追加断点 Gap），离线提取按 `ReplayOpenResult.rxChannels` 的单一选定逻辑通道喂帧；多通道档案未选择时显式失败，绝不跨通道拼接，遇到损坏行即停止装载其后的记录。每通道快照保留最多 64 个最新 `SignalGap`（时间、丢弃事件/字节）；DataPlane/传输 gap、side epoch overflow、RTT source switch 与 Modbus 失败轮询都写入对应通道的 gap，Canvas 在 gap 处断线而不是跨缺口连线；更早的缺口仍计入累计 `droppedFrames`。停止或断开后会话最近的 10k 样本窗口仍在内存中保留，直到下一次启动或关闭会话，支持停表后直接导出 CSV。
- **高 DPI Canvas 2D 快捷波形图与资产持久化**：内置 + 个人 `ExtractorProfile` 统一存于 Rust `ConfigStore`（`assets.v2.extractor_profiles`），经前端 `assetStore` 序列化读写与跨组件同步。右侧栏 `SignalPlotterPanel`（含 Modbus 与 RTT 会话右侧栏）懒加载且默认折叠；未启动时零后端订阅与 Canvas 测量开销，启动后折叠/隐藏面板不会停止已运行管线（回到面板可继续查看与导出，停止或会话断开才释放后端管线与订阅），提供全部 Framing/Extractor 参数的结构化编辑、映射行增删与对照后端限制的校验（数值映射字段保留输入中的 `-`/小数/科学计数中间态，失焦时才提交有限数值，编辑内置预设后保存为个人方案）；160 px 最窄侧栏下保存/删除与映射编辑保持可达。与 `CaptureReplayOverlay` 离线波形页签共用零第三方依赖的高 DPI Canvas 2D `SignalPlotterCanvas`（1–8 曲线显隐、在 gap 处断线、暂停、非被动滚轮缩放、拖拽平移、悬停十字游标与统计读数，统计区显示帧数、解析错误、丢帧与丢弃通道样本；Frosted 使用深色高对比色板并为各系列提供线型区分，通道开关暴露 `aria-pressed`，Canvas 提供可访问名称与键盘缩放/重置）；CSV 导出由 Rust 原生保存对话框写出全量 10k 缓冲样本。成帧/提取限制与默认值由 Rust `model.rs` 单一拥有并生成 `src/core/generated/SignalLimits.ts`；前端只消费生成常量，不再手写镜像。

### 诊断与性能合同

前端未捕获异常通过受限诊断桥进入 System Log。Settings/About 可以导出版本化、脱敏的诊断 JSON（当前 schema 3），包含构建/平台信息（`platform`：OS/WebView 版本与平台能力）、启动健康报告（`startupHealth`，含 Ok/Info/Degraded/Fatal 项）、更新器安装身份（`updater`）、日志目录路径（`logDir`）、ConfigStore/凭据后端健康、日志丢失计数、插件元数据与按插件聚合的 Session 状态；健康状态锁或更新器/日志状态无法读取时，对应字段必须表达“不可用”而不是伪装为健康或空对象。凭据、端点、Session 名称、raw payload、System Log 内容、Session Data Log 与 crash dump 正文不进入诊断包。保存路径由 Rust 发起的 native dialog 决定，WebView 不接收任意目标路径。

性能与长稳验证是独立工程合同：release-mode performance workflow 记录固定 32 MiB I/O dispatch 与原子持久化的趋势数据；reliability workflow 反复创建/发送/Shutdown I/O 生命周期并输出 JSON。Hosted Runner 的性能数值在形成稳定历史前只作为趋势证据，不凭单次波动设置拍脑袋阈值。

### 统计与工程工具

Stats renderer/状态区消费 Session 统计信息。右侧工程能力分成两个明确层级：

1. **Protocol Inspector / 协议检查器**：对用户显式提供的一段文本或字节做离线识别、字段解释、校验与诊断；
2. **Quick Tools / 快捷工具**：对字节、数值、CRC、编码、位、C 结构布局与常用工程参数做本地纯计算。

两者都属于无连接能力，不创建 socket、串口或远端 Session，也不自动订阅 Session I/O。

#### Protocol Inspector

协议检查器使用 `src/protocols/` 下的注册式模型，而不是在 UI 组件中按协议堆叠条件分支。所有 Inspector 输出统一包含：

- 带 `byte` / `char` 单位的字段 range，可与原始数据联动高亮；
- 独立的结构、checksum、协议语义 check；
- 带 severity 与可选 range 的 issue；
- 自动识别结果与置信度；
- 对有请求/响应语义的协议保留显式 direction。

当前 Inspector 覆盖：

- Modbus RTU：CRC-16/MODBUS、常用 01/02/03/04/05/06/0F/10 请求/响应与异常响应；
- Modbus ASCII：ASCII HEX/LRC 与同一套 Modbus PDU 解释；
- Modbus TCP：MBAP + PDU，不错误附加串行 CRC/LRC 语义；
- AT 文本：命令回显、信息响应/URC、prompt、最终结果与通用参数拆分；
- NMEA 0183：语句/talker/type/字段与 XOR checksum，常用 GGA/RMC 字段提供通用解释；
- Raw Frame：只展示规范化字节，不暗示存在协议语义；
- Custom Schema：用本地 JSON schema 描述固定 offset 的整数、浮点、bytes、ASCII/UTF-8、reserved、bitfield、enum/expected 约束、固定/remaining/`lengthFrom` 长度与可选 CRC 字段。动态长度只能引用此前已经解析出的非负整数字段，非法引用或越界必须失败关闭。

自动识别只在高置信模式下识别有明显 framing/checksum 特征的协议；无法可靠判断的 HEX 退化为 Raw Frame，普通文本退化为低置信 AT/Text 分析，不能伪造确定协议结论。

**未来 Modbus Session 与这里不是两套产品能力。** Inspector 是离线 decoder/validator；未来在线 Modbus Session 负责 Serial/TCP transport、request lifecycle、polling、timeout/retry、设备数据视图。功能码、PDU/ADU、异常码和 validation 规则必须复用同一个 canonical Modbus protocol core，禁止分别在 Session 与 Inspector 中维护两份功能码表和解析逻辑。

#### Quick Tools

工程工具使用统一的严格 ByteInput parser；支持连续 HEX、分隔 HEX、`0x` token、`\xHH`、冒号/横线和 C 数组形式。任何非法 token、奇数 nibble 或不完整 endian group 都失败关闭，不能部分解析后返回看似有效的结果。纯函数错误统一返回 typed `ToolResult`，UI 再完成本地化，不再用 `[Error: ...]` 字符串作为业务协议。

当前快捷工具包含：

- **Data Inspector**：同一份 bytes 同时解释为 HEX、ASCII/control、严格 UTF-8、8/16/32/64 位 signed/unsigned、BE/LE、Float32/64 与合法 Packed BCD；
- **CRC Lab**：SUM8/16/32、XOR、规范化 CRC-8/16/32 presets、公开参数/check vector、自定义 Poly/Init/RefIn/RefOut/XorOut、尾部 CRC 验证与 BE/LE 追加；
- **Encoding**：UTF-8/HEX、严格 Base64 与可选忽略空白兼容模式、URL、任意精度整数进制、Float32/64、16/32/64-bit endian、Packed BCD；
- **Bits / C Layout**：8/16/32/64-bit BigInt 位运算、signed/unsigned 结果、bit toggle/range mask，以及 ILP32/LP64/LLP64 + packing 的 C 结构布局估算；
- **Engineering**：串口 frame timing、Unix/HEX timestamp、IPv4/CIDR 与 Byte Diff。

C 结构布局不是编译器 ABI 认证器；位域、嵌套 struct/union 和未知类型失败关闭。文本转 bytes 的默认工程语义是 UTF-8；HEX → UTF-8 默认 strict/fatal，非法序列不能静默变成 replacement character。

Quick Tools 的各工具面板保持 mounted，因此在同一个 Session 的右侧栏中切换类别不会丢失当前输入。一级类别在窄右侧栏中使用统一主题 Select，而不是横向滚动 Tab；工具内部少量、高频互斥选项仍可使用 selector strip。协议检查器、Data Inspector、Encoding 和 Checksum 记录最近 10 条有效输入并允许运行态固定；历史只存在于当前前端组件生命周期，不写入磁盘，也不进入 Session Library/Workspace 持久化资产模型。

Session 与 Inspector 之间只允许**用户显式数据桥**：xterm 选区可通过右键“在协议检查器中查看所选内容”发送；Serial/TCP Dual、TCP Text/Hex 单栏以及 UDP datagram 网格都可对当前行/报文执行“在协议检查器中查看此帧”，且始终传递该行保存的原始 HEX，而不是从显示文本反推字节。事件携带 `sessionId` 并只由对应 Session 的 Inspector 消费，同时显式展开右侧栏。Inspector 不自动监听后台 RX/TX、不复制所有 Session 流量，也不因此承担 Recorder/Evidence Path 职责。

CRC canonical `123456789` check vector、严格 byte parsing、64-bit conversion/bitops、ABI layout、Modbus RTU/ASCII/TCP、AT、NMEA、Custom Schema、Data Inspector 与工程换算由 `npm run check:engineering-tools` 的合同测试覆盖，并作为 CI gate。

## 数据流

```mermaid
flowchart TB
  IO["Session I/O"] --> Batch["Presentation: DataBatcher"]
  Batch --> UI["Terminal / Renderer / Stats"]
  IO --> Gate["Active Session Log Gate"]
  Gate --> Log["Best-effort LogEngine"]
  Log --> Files["Append-only Segments"]
  Log --> LogLoss["显式分类 loss counters"]
  IO --> Evidence["Recorder / Evidence Path (.tauterm-capture.jsonl)"]
  Evidence --> Replay["只读离线回放 (CaptureReplayOverlay)"]
  IO --> Signal["Rust Signal Pipeline (Framing + Extractor + 10k Ring)"]
  Replay --> Signal
  Signal --> Plotter["Canvas 2D Quick Plotter (Live & Offline)"]
  Tools["工程工具"] --> Local["本地纯计算/轻量解析"]
```

## 设计边界

实时证据抓包只创建新文件，选择已有路径会拒绝启动。导出副本和波形 CSV 在写入完成后原子替换目标。回放中导出使用打开时的原始字节快照，保存期间关闭回放或替换源文件不会改变副本。最近抓包列表直接从对应文件复制。按时间回放跨页时沿用上一页末条的单调时间；瞬时模式仍整页推进。波形方案在加载时检查分帧、提取器及嵌套字段，丢弃无效或重复的方案。拖拽由发起操作的指针持有，失焦或取消时结束。

- 高频数据批处理不能改变字节顺序和 Session 归属。
- 丢包、队列满、磁盘失败或截断必须可观察，不能静默制造“完整数据”的假象。
- Evidence Capture 的已知边界（v0.7.2）：Inline X/Y/ZModem 等独占传输期间，transfer 自身的字节不经过共享 DataPlane，因此证据只记录 `exclusive_lease` 边界 Gap，不包含传输载荷；独占交接/关闭时的自动 BREAK 清除也尚未写入 `control` 记录，后续版本如要求完整抓包需由传输层显式导出或建立独立证据旁路。抓包范围以 primary DataPlane 与已接入侧通道（Network TCP 子对端 TX/UDP TX、RTT、串口控制线等）为限，SSH 子终端等独立子通道与 Network peer 身份不在当前归档内。普通 Stop 通过确认式 `close_admission()` 关闭主订阅准入并排空已接受事件；但 transport 为 `EmitGap` 订阅维护的 pending Gap 计数只在下一次事件到达或 runtime 关闭时交付/进入 `BacklogExceeded`，当前 `DataPlaneSubscription` API 不在 Stop 时回传该 pending 计数，因此订阅队列恰好溢出、随后既无新事件又未断开时，紧接的用户 Stop 可能无法把该 pending Gap 计数写入档案；已发生的 `BacklogExceeded` 未上报计数会在写 `end` 前落为 `subscriber_backlog_overflow` Gap。`close_admission()` 的 actor 确认以 500 ms 为界；超时后在途读取发布的事件视为 Stop 之后。订阅确认受 [传输层超时](TRANSPORT_RUNTIME.md) 约束。文件系统写入卡住时，等待写线程收尾仍无独立时限。回放器当前将档案（受 512 MB 上限约束）整体装载并按窗口查询；超大档案的内存与搜索成本仍是后续优化项。
- 未启动 Session Log 的会话不能占用日志队列；能够提前判断的通信热路径还应避免构造日志 payload。
- 活动日志文件只允许 append/flush/close/rotate，不允许 retention 或容量维护原地改写。
- System Log 必须经过统一 sanitizer；Session Data Log 则保持真实线路字节，不把两种安全语义混为一谈。
- 工程工具默认是本地纯函数式能力，不应暗中建立网络连接。
- Modbus/AT 等 parser 只解析它明确支持的范围；协议标准依据记录在 `docs/knowledge/`，不能把工具 UI 当成标准。
- 性能参数只有在成为长期合同后才写入本文；具体实现常量仍留在代码。Benchmark 输出是回归趋势证据，不是产品宣传跑分。
- Diagnostic Bundle 只能包含经过明确白名单选择和脱敏的信息，不能变成绕过日志/凭据边界的数据导出通道。

## 代码锚点

- `src-tauri/src/kernel/data_batcher.rs`
- `src-tauri/src/kernel/evidence_capture.rs`
- `src-tauri/src/commands/capture.rs`
- `src-tauri/src/kernel/signal_pipeline/`
- `src-tauri/src/commands/signal.rs`
- `src-tauri/src/kernel/log_engine.rs`
- `src-tauri/src/kernel/log_writer.rs`
- `src-tauri/src/security/log_sanitizer.rs`
- `src-tauri/src/ipc_transport.rs`
- `src/core/evidence-capture.ts`
- `src/core/signal-plotter.ts`
- `src/context/CaptureContext.tsx`
- `src/components/Layout/CaptureControl.tsx`
- `src/components/Capture/CaptureReplayOverlay.tsx`
- `src/components/Tools/`
- `src/components/Settings/panels/LoggingSettings.tsx`

## 何时更新本文

修改数据批处理语义、日志数据模型/信任边界、日志存储与丢失语义、统计所有权、工程工具范围或轻量协议 parser 的定位时，必须同步更新本文。
