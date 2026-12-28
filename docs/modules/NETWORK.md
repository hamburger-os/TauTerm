# 网络调试模块设计

## 目标

网络模块提供通用网络连通、协议观察和吞吐测试能力，但共享 Session/Workspace/Transport Runtime，不为每个工具重新实现生命周期或底层 socket 所有权。

当前模块族包括 Network Debug（TCP/UDP）、FTP/FTPS、TFTP、Telnet 和 iperf。

## 当前方案

### Network Debug

peer 注册、数据和退出绑定 [CORE.md](CORE.md) 的根连接身份；后台 child 数据面遵循根/child 发布屏障。前端 peer 列表只有一个查询入口，实时 peer 事件使较早的列表查询失效，删除后重新建立同 ID store 使用新的请求作用域；带旧身份的 peer/stats/data 事件不能覆盖当前实例。

Network runtime store 同时拥有 TCP 分帧/流式解码、UDP 报文时间线与有界展示缓存；视图只投影同一快照，不再维护第二个 view store、监听依赖注册表或另一套 RX/TX 缓存。连接预检先等待插件全局数据监听就绪，因而 accept 后立即到达的首包也能在视图尚未挂载时保留。断连/删除清理实例的分帧定时器与解码器，迟到事件和查询不能重建已释放的 store。发送展示消费真实 ACK 返回的线上字节；UDP IPC 同样校验调用方捕获的运行身份。

TCP server 的已关闭 peer 随历史保留接收路由，承接 DataBatcher 在 peer-left 之后投递的最后一批字节；显式清除历史或根会话结束时才移除路由。实时统计事件也使较早的 peer 查询失效，防止旧快照把已增长的计数回滚。

TCP/UDP 使用统一的网络调试入口，但保持传输语义差异：

- TCP Client 是单连接流；TCP Server 可以管理多个 peer；每个 TCP peer 由独立 `DataPlaneRuntime` 驱动并作为 Session 子连接注册；
- UDP 是无连接 datagram，使用共享 `UdpTransport`，保留报文边界和来源/目标地址；
- Network 根 Session 持有一个 aggregate DataPlane，负责把 TCP peer/UDP 的接收数据镜像给脚本和自动回复，而地址感知 UI 事件仍由 Network 模块产生。aggregate 入口使用有界队列并保持 Gap 的流内顺序：已接受的数据先于其后的 Gap 交付；TCP 字节在队列满时对 peer reader 施加有界背压（不静默丢流）；若根消费者停滞超过截止时间，在已接受数据之后记录逐 Session Gap 并关闭已损坏的 TCP 会话（关闭前到达的 TCP 字节折叠计入该 Gap），绝不让它在缺少字节的情况下继续 Connected。根 DataPlane 的关闭回调会把当前根代次提交为 `Disconnected`、调度清理并发出带真实原因的 `session-disconnected`（用户主动关闭仍不产生合成断连事件），因此 SessionStore/UI、peer、监听器与证据租约收敛到同一状态。UDP 无有序流可破坏，队列满时在丢弃点记录逐 Session Gap 并继续运行；
- TCP peer 的普通写入走各自 `SessionIo`，TCP server 的选中 peer/全部 peer 路由由 Network 的明确目标语义处理；
- 发送目标由公共目标上下文表达，而不是把“广播”做成独立 UI 模式；
- 目标选择可以在未连接会话中保留，但只有父 Session 已连接后才同步到后端运行时。

TCP connect/listen 使用 `transport::tcp`，UDP bind/recv/send 使用 `transport::udp`。Network 协议层不再维护自己的通用 TCP channel 或第二套 I/O loop。 Network、TFTP、iperf 各自注册到 `PluginRuntime` 的 Adapter 持有自己的 `SessionRuntimeRegistry<T>` 弱索引；SessionStore capability graph 才持有 runtime 强引用，模块级静态 registry 不参与会话生命周期。

### FTP / FTPS

一个 FTP 会话包含客户端和服务端。会话配置页保存本地监听 IP、控制端口、共享目录和服务端账号，默认监听 `127.0.0.1:21`。左侧卡片用 `FTP @ 目录名` 作为默认名称，副行显示服务端地址，状态点跟随监听状态。右键「连接 / 断开」与服务端页按钮共用启停操作。停止监听后可编辑服务端参数，客户端继续独立运行。创建会话和恢复应用时两侧均停止。

工作区顶部并列显示两侧状态和各自地址。客户端页配置远端连接并提供文件管理，服务端页显示共享目录、来访连接和传输记录。

首次启用任一侧时创建公共 Session 运行时。FTP 插件持有两个可替换的角色实例，启停按角色串行化，两侧可并行。切换标签或启停服务端时保留客户端实例。客户端重新连接时创建新的目录与传输上下文。关闭会话由 SessionStore 统一关闭两侧。客户端文件管理与调度契约见 [TRANSFER.md](TRANSFER.md)。

两端支持被动模式。客户端优先使用 EPSV，IPv4 遇到明确的协议不支持时使用 PASV，并坚持使用控制连接对端的 IP。目录优先使用 `MLSD`，在命令不可用时使用可识别的 `LIST` 输出。首版支持 UTF-8 和文件批量传输。主动模式、隐式 FTPS 和目录递归传输留待真实设备需求确认。

服务端默认回环监听和只读。被动监听按配置的端口范围独立绑定，避免并发连接共用同一监听端点。启用上传后，Rust 存储实现将上传写入共享目录内的临时文件，并排他创建最终名称。文件操作使用共享根目录句柄，内部临时名称不可从会话请求，关闭时取消活动流。仍在等待数据连接的被动监听由协议库按接受超时回收。覆盖、递归管理和远端删除不属于服务端接收新文件权限。

显式 FTPS 的传输与身份验证由 [PLATFORM_SECURITY.md](PLATFORM_SECURITY.md) 定义。协议权威依据见 [NETWORK_PROTOCOLS.md](../knowledge/NETWORK_PROTOCOLS.md#ftp--ftps)。

### TFTP

左侧卡片默认名称为 `TFTP @ 共享目录末级名称`，副行显示监听地址。

TFTP 是自包含 custom Session，文件传输和服务端控制在自己的视图完成，不使用全局 SendBar。工作台声明 `workspace.availability = "always"`：Session 未连接时仍可直接执行客户端 GET/PUT；这些客户端命令使用一次性 UDP 状态，不依赖已连接的 TFTP runtime。对 TFTP 来说，“连接”只创建该 Session 的常驻 runtime 并启动服务端，“断开”停止服务端但不隐藏客户端工作台。

服务端默认关闭远程写入和覆盖；用户主动开启“允许写入”后才可配置覆盖。对“非回环监听 + 允许写入 + 允许覆盖”的组合，配置页必须显示行内风险提示，并要求在同一配置表单中显式确认；确认状态由 TFTP 插件自己的配置校验与 `reconnectGuard` 共同消费，公共 Session 层不解释这些私有字段。风险条件发生变化后确认会失效，避免旧确认被复用于新的暴露配置。

### Telnet

Telnet 是终端型 Session。Telnet 协商与 IAC/NAWS 语义留在插件 driver 中，底层 TCP 与 Session 生命周期继续复用 Transport/DataPlane；UI 使用公共终端和发送能力。

### iperf

iperf 是自包含测试 Session，承载测试配置、运行过程、结果和服务端监听，不伪装成普通终端。工作台同样声明 `workspace.availability = "always"`：未连接时客户端测速仍可运行，客户端任务使用独立瞬态状态；“连接/断开”只管理该 Session 的常驻 iperf 服务端生命周期，不决定测试工作台是否可见。

已连接 Session 上运行的限时 iPerf 客户端测速是真实有损工作：按发起测试时捕获的根/子运行代次登记到活动账本（`iperf_client`），断开/退出前与传输、脚本等一起被确认，确认后通过该次测试的取消标志中止，测试结束、失败或取消后释放租约。未连接的离线客户端测速没有 Session 运行时，继续保持瞬态，不登记 guard；代次已变化或根已进入 draining 时拒绝登记。

每条测速记录持有一份区间采样。测试结束时以有区间数据的后端报告更新采样，汇总单独保存聚合值。吞吐图、区间表与 iperf 风格日志从同一记录派生。曲线按采样区间绘制，缺样保留间隔，纵轴统一使用随峰值选择的速率单位。

## 设计边界

- TCP stream 与 UDP datagram 的数据模型不能被强行统一到丢失报文边界/地址信息的表示。
- Server peer 是运行时对象；Saved Session 只保存稳定父配置。
- TCP peer 使用公共 DataPlane/SessionIo 生命周期；父监听器关闭时级联清理 peer，单 peer 关闭不反向关闭监听器。
- Network aggregate DataPlane 只为 Session 级脚本/自动回复提供统一接收与发送语义；来源地址、peer ID 等协议视图信息仍归 Network 模块。
- Network Debug 的目标选择必须被手动发送和脚本共享；目标同步属于运行时副作用，只能发生在已连接 Network Debug 会话。
- **已知 ingress 边界（v0.7.2）：** TCP peer 的展示 pump 与根 aggregate 镜像当前共用同一个订阅/回调链；若 UI 长时间阻塞导致 peer 展示订阅先被摘除，peer 后续读取的字节可能在到达 aggregate 前随连接终止丢失，且不会形成 aggregate Gap。彻底的入口隔离（aggregate 自有 EmitGap 订阅或 actor 级镜像通道）仍是后续架构项；root disconnect 收敛不代表该边界已关闭。
- TFTP/iperf 的工作台可见性与常驻服务端连接状态分离；是否允许断连使用由插件的 Workspace contribution 声明，公共 Workspace 不写协议特例。
- Network/TFTP/iperf 的私有工作台、状态展示和工具组件归各自 `src/plugins/<id>/` 所有；`src/components/` 只保留跨插件共享 UI。
- TFTP 的保护策略以保守默认值、显式开关和就地风险确认为主；高风险组合必须清楚可见且在启动服务端前得到显式确认，但不额外弹出第二套确认窗口。

## 代码锚点

- `src/plugins/network/`
- `src-tauri/src/plugins/network/mod.rs`
- `src-tauri/src/transport/tcp.rs`
- `src-tauri/src/transport/udp.rs`
- `src-tauri/src/transport/runtime.rs`
- `src-tauri/src/kernel/session_store.rs`
- `src/plugins/ftp/`
- `src-tauri/src/plugins/ftp/`
- `src/plugins/tftp/`
- `src-tauri/src/plugins/tftp/`
- `src/plugins/telnet/`
- `src-tauri/src/plugins/telnet/`
- `src/plugins/iperf/`
- `src-tauri/src/plugins/iperf/`

## 何时更新本文

修改 TCP peer 模型、UDP datagram 模型、aggregate DataPlane、目标选择、TFTP 风险边界、Telnet 协商职责、iperf 生命周期或这些模块与公共 Session 的关系时，必须同步更新本文。

Transport 语义见 [TRANSPORT_RUNTIME.md](TRANSPORT_RUNTIME.md)。TCP/UDP、Telnet、TFTP、iperf 相关权威依据索引在 [NETWORK_PROTOCOLS.md](../knowledge/NETWORK_PROTOCOLS.md)；Modbus 单独见 [MODBUS.md](MODBUS.md)。
