# TRDP 模块设计

## 目标

TRDP 是面向铁路/工业调试的第一方 custom Session。它同时覆盖主动 Node 和被动 Monitor，但必须把“运行时发报”和“被动抓包/离线分析”保持为不同安全边界。

## 当前方案

### Node

Node 可以承载 PD 与 MD 对象。Rust 侧为启用的网络 Link 管理 native runtime，所有 TCNOpen 生命周期操作进入单一运行时 owner，避免多个线程并发驱动同一 native 状态。

对象 Start/Stop/Send、实时抓包以及 MD Confirm 都属于运行时操作，只有 Session 真正 Connected 后才允许执行。连接状态以 native open 的结果为准，helper 异常退出会让 Session 回到 Disconnected。

sidecar 启动、命令结果和事件保留捕获的 [公共连接身份](CORE.md)，跨异步等待不重新按裸 Session ID 取得其它实例。Node/Monitor 视图只接收当前实例事件，旧 sidecar 的退出或迟到消息不能关闭、更新重连后的会话。

Node 工作区拥有主动对象配置与控制；总览、PD、MD、分析四个页面中的 PD/MD 页面可以创建和编辑 Publisher、Subscriber、Request、Listener、Notify 等主动对象。

### Monitor 与分析

Node 和 Monitor 共用后端抓包打开、保存命令。文件选择与抓包读写在 Rust 阻塞工作线程完成，取消打开保留现有分析结果。离线打开与实时采集切换互斥。视图卸载、运行代次或当前抓包变化时，过期的打开结果由原请求释放。

Monitor 是独立的被动工作区，不复用 Node 的主动对象编辑页面。它固定提供“总览 / PD / MD / 分析”四个页面：总览用于确认抓包链路、过滤器和流量摘要；PD/MD 分别按协议族查看捕获到的 Flow 与 Packet；分析页保留完整 Flow、Packet、报文检查器和 XML Dataset 解码。Monitor 的 PD/MD 页面只表达已观察到的网络流量，不提供 Publisher/Subscriber/Request/Listener/Notify 等主动发送控件。

实时抓包保存和离线另存共用同目录暂存与原子提交。完整写出 pcapng 后才替换目标，转换失败时保留原文件，包括源与目标指向同一文件的情况。

Monitor 的实时抓包通过 native sidecar 调用系统 pcap 兼容抓包能力，上送 raw frame；Rust 使用同一套 canonical decoder 处理实时帧和离线 pcap/pcapng，并在 Rust 侧保存有上限的 CaptureStore、聚合 Flow/序列/间隔/Jitter 统计。React 只获取聚合结果和分页报文，不把有限 UI 预览当成全量数据。

抓包接口 A/B、自动/自定义 BPF filter 与 TRDP 端口属于 Monitor Session 配置，在创建/编辑会话时持久化。每个抓包接口引用同时保存 native pcap 设备标识与面向用户的显示名称：native runtime 只消费设备标识，配置页、总览和会话卡片只消费显示名称，避免把 Windows NPF GUID 等底层标识泄漏到日常界面。未配置 B 即表示单链路抓包，不再维护独立的“B 已启用”状态。Windows 使用系统安装的 Npcap/wpcap，Linux/macOS 使用系统 libpcap；TauTerm 不捆绑这些系统抓包运行库。

离线 pcap/pcapng、XML 和 Dataset 分析可以在 Session 未连接时使用，因为它们不需要主动网络运行时。实时抓包仍要求 Monitor Session 已连接，并在首次抓包时按需启动 monitor sidecar。

TRDP custom view 在插件边界先按 Session 模式路由到 Node 或 Monitor 工作区，避免把两种责任混在同一交互页面；通用 Custom renderer 仍以 `pluginId + sessionId` 作为视图实例身份，保证不同 Session 的页面、筛选、选中项和临时分析状态彼此隔离。Workspace 在本次应用运行期间按运行实例的 Session ID 保留已经打开且仍有运行意义的非终端视图，因此从 TRDP 切换到其它会话、清空其 Pane 或把它移动到另一个 Pane 时，不会因为视图卸载而停止 Monitor 抓包或 Node 运行对象；切回同一 Session 时仍停留在原来的总览/PD/MD/分析页面和本次运行期 UI 状态。同一保存配置可打开多个独立实例，各自拥有独立的 sidecar/runtime/视图状态。应用重启后不恢复这些临时 UI 状态，也不会自动恢复抓包或连接。

这种视图保活只是展示连续性，不改变 TRDP 的运行时所有权：实时抓包、Node 对象和 native sidecar 的权威生命周期仍由 TRDP Session runtime 控制；完整抓包数据仍以 Rust CaptureStore 为准。runtime 同时保存当前 live capture 的标识与运行状态，视图重新挂载时只做状态 hydration；清理 live capture 也通过 runtime 释放其拥有的 CaptureStore 条目，不把 unsupported 的 UI 命令直接透传给 sidecar。runtime 关闭或 sidecar 异常退出时必须释放自己拥有的 live capture，避免后台任务结束后遗留全局抓包数据。

TRDP custom view 同时按 Pane 宽度和高度适配：2×2 分屏中的短 Pane 使用紧凑密度，宽单 Pane 与 2×2 都优先利用双列 Overview 卡片减少纵向空白；顶部总览/PD/MD/分析导航保持固定几何，不因 selected/hover 改变尺寸。Analysis 的 Flow/Packet 采用同构标题栏和等宽列，表格按角色决定最小宽度与滚动策略；空分析页只展示数据源与空表，选中真实报文后再出现报文检查器。复杂对象编辑和有数据的长表仍保留明确的局部/内容滚动，不通过隐藏有效功能换取适配。

### 配置与安全语义

Node 工程定义使用严格的 `tauterm-trdp-workspace/v2` schema，只属于 Node 主动对象工作流。Link A/B 表示网络路径，冗余组是独立业务概念，不把 A/B 隐式等同于主/备；Monitor 的 Capture A/B 同样只表示两条观察链路。Workspace 只通过资产定义 API 保存于 Session Library，连接 params 不再携带或回退 `trdp_workspace`，每次定义写入由 TRDP 插件校验。**Session Library 的定义行是唯一编辑权威**：`workspace_get` 返回当前实例应对齐的 `{ savedSessionId, definition, revision, persisted }`，保存资产从库读取并同步句柄的执行/重试快照与修订，临时实例或并发删除的资产只读/写实例内存。`workspace_store` 必须携带当前 `runtimeId` 与显式 `expectedRevision`，经宿主唯一定义写入路径校验生成、资产插件归属与修订 CAS；写同一值是无操作，成功只推进库并对齐提交实例，不向其他实例写入或覆盖其工作副本。自动保存只在草稿相对加载基线变化时执行；遇到 `session_library_conflict` 时保留本地草稿、停止自动保存并显示重新加载入口，重载会重新读取库定义并重置基线，重连本身不静默采用新修订。临时实例只改内存，已删除资产不得被写入复活。资产配置（mode、链路地址/端口等）与定义分开保存；通用持久化/修订/导入交换规则由 [SESSION_LIBRARY.md](SESSION_LIBRARY.md#持久化) 拥有。

SDT 相关信息可以被识别和保留，但 TauTerm 不声明 SDTv2/SDTv4 安全验证或安全认证能力。

## 关键数据流

```mermaid
flowchart TB
  UI["TRDP Session Router"] --> NodeUI["Node Workspace"]
  UI --> MonitorUI["Monitor Workspace"]
  NodeUI --> Rust["Rust TRDP 边界"]
  MonitorUI --> Rust
  Rust --> Runtime["单 owner TCNOpen / Monitor runtime"]
  Runtime --> Sidecar["TRDP native sidecar"]
  Sidecar --> Network["PD / MD 网络"]
  Sidecar --> Capture["系统 pcap 抓包"]
  Capture --> Decoder["Rust canonical decoder"]
  Offline["pcap / pcapng"] --> Decoder
  Decoder --> Store["CaptureStore / 聚合统计"]
  Store --> MonitorUI
  Store --> NodeUI
```

## 设计边界

- 前端不能通过“写入 sidecar stdin 成功”推断业务操作成功；native 请求必须有可关联结果。
- Node 主动运行时动作要求 Connected；Monitor 实时抓包要求 Connected；离线分析不要求连接。
- Monitor 是被动观察面，不允许复用 Node 的主动对象编辑/发送动作。
- 切换 Pane/Session 只改变 TRDP 视图可见性，不是停止抓包、停止对象或释放 runtime 的生命周期事件。
- live capture 的 `capture id / running` 状态和 CaptureStore 所有权属于 Session runtime；React 只能订阅、展示和请求显式 Start/Stop/Release。
- 抓包接口的 native 设备标识与用户显示名称必须分离；底层标识不能作为会话卡片的人类可读配置摘要。
- MD Confirm 只能针对当前 Node runtime 实际拥有的可确认 transaction；Monitor 捕获到的 `Mq` 不获得 Confirm 能力。
- 完整抓包和统计的权威数据在 Rust，不把大文件/全量帧长期放进 React state。
- helper 路径和抓包动态库加载必须遵守受控信任路径。
- vendored TCNOpen 的上游版本和 downstream patch 管理属于构建供应链，不由 UI 配置覆盖。

## 代码锚点

- `src/plugins/trdp/`
- `src/renderers/CustomRenderer.tsx`
- `src-tauri/src/plugins/trdp.rs`
- `src-tauri/src/plugins/trdp/`
- `src-tauri/native/trdp_bridge_capture.c`
- `src-tauri/vendor/tcnopen/`
- `scripts/bootstrap-trdp.*`
- `scripts/prepare-service-bin.js`

## 何时更新本文

修改 Node/Monitor 责任、模式路由、native runtime ownership、连接判定、抓包配置/数据所有权、运行期视图连续性、XML/Dataset/Workspace 模型、A/B/冗余语义或安全边界时，必须同步更新本文。

IEC/TCNOpen 依据与版本边界见 [TRDP 标准知识索引](../knowledge/TRDP.md)；TCNOpen 的许可证/patch provenance 见根 `THIRD_PARTY_LICENSES.md` 与 `src-tauri/vendor/tcnopen/SOURCE.json`。
