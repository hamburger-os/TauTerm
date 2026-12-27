# Product Integrity & Daily Driver Plan

> 本文是 TauTerm 在下一轮大功能开发前的执行计划。它把产品战略中的长期方向转化为当前研发阶段可验证的工程门槛；版本号只是交付载体。

## 1. 为什么先做完整性收敛

TauTerm 的连接能力已经覆盖 SSH/SFTP、Serial、Local Shell、TCP/UDP、TFTP、Telnet、iperf 与 TRDP。后续仍可以根据真实工程需求、用户价值和行业深度少量新增协议，但协议数量不作为阶段完成度或竞争力的主要指标。下一阶段更需要强化：

- 全天候主力工具的稳定性和操作效率；
- 可复用、可导出、可复现的工程 Workspace；
- 不静默丢失的工程证据链；
- 统一的 Event/Framing/Decoder 数据底座；
- 跨 Session / Instrument 的关联分析与自动化。

在 Recording、Data Lens、Signal Lab、CAN/Instrument 等能力进入 Core 之前，先消除多份 source of truth、临时持久化和不可观测丢失，可以显著降低后续重构成本。

## 2. Product Integrity baseline（本轮完成）

### 2.1 Trust Contract

本轮已落实：

- Tauri updater signing 与 Windows Authenticode 的当前状态在 workflow、CHANGELOG、平台/安全文档中一致；
- System Log 与 Session Data Log 使用独立启用语义；
- 日志/显示缓冲丢失必须计数并可观察；
- SSH host key 信任使用持久 known-host 模型；已知主机密钥变化默认拒绝；
- 生产 SSH 连接路径不存在“缺少 verifier 就自动接受”的 fallback。

### 2.2 Plugin Contract

本轮已落实：

- Plugin manifest / capabilities 只有一个 canonical 定义；
- 前后端从同一份 manifest 消费或由 CI 证明完全一致；
- Core 不再维护与运行路径重复的“影子插件状态”。

Connect Form、默认命名、reconnect preflight 等剩余协议语义继续按实际收益逐步回到插件边界，但不再作为 Product Integrity 的阻塞项；迁移时必须避免再制造第二份 manifest/capability。

### 2.3 Persistence Contract

本轮已落实：

- 持久化文件必须有明确 schema version；
- 保存配置不占用活动根连接预算，运行资源不写回会话库。多实例身份和前端目录的进一步拆分见下文 Session Library；
- Workspace Layout 的持久化 owner 已从 WebView 本地状态收敛到 Rust ConfigStore，并正式定义完整 TauWorkspace 资产模型；
- 当前已存在的 Command Set、Script、Auto Reply 有明确 global ownership；Highlight、Decoder、Recording Profile 在各自能力落地时必须直接进入同一资产模型，不再新增临时存储；
- 安全凭据只保存 reference，永不进入 Workspace export。

### 2.4 Observability Contract

TauTerm 明确区分：

```text
Presentation Path                    Evidence Path
I/O → batching → terminal UI         I/O → recorder/event store
      可在过载时受控降级                   不允许静默制造完整记录
      丢失必须可观察                       gap/overflow 必须成为显式事件
```

普通 Session Log 是诊断/文本日志；未来 Recorder 是工程证据系统，两者不能通过重命名互相替代。

### 2.5 Frontend Quality Gate

至少自动覆盖：

- 1 / 横向 2 / 纵向 2 / 2×2 Pane；
- Terminal、Network、TFTP、iperf、TRDP Node/Monitor/Analysis；
- 无不可达主操作、无意外 document overflow、无重复同轴滚动、Pane header 几何一致；
- source-level UI contract 与 split-layout 不变量进入 CI；视觉/E2E smoke 在能够稳定启动 WebView fixture 后继续扩展。

### 2.6 Dead Architecture Cleanup

每一个 Core service 必须满足二选一：

1. 它是当前运行时 canonical owner；或
2. 删除。

不保留“未来可能使用”的平行 TabHost/WindowManager/IPC 等骨架，避免架构文档和实际运行路径发生漂移。

## 3. 当前 0.6.x 收敛边界

在启动下一轮大功能开发前，0.6.x 继续承担已有能力的成熟度收敛。当前阶段允许：

- 修复正确性、安全、资源生命周期和持久化问题；
- 补齐已有功能的错误处理、状态反馈和交互一致性；
- 提升长时间运行、断线/重连、异常退出和高负载场景的稳定性；
- 建立可重复的性能基线、诊断能力和 CI 防回归门；
- 打磨现有 SSH、Serial、Network、Transfer、TRDP、Automation、Workspace Layout 等已交付能力；
- 在有明确工程价值时少量新增协议，但不得以“凑协议数量”替代当前成熟度工作，也不得为新增协议复制第二套 Session、持久化、发送或插件模型；
- 当 0.6.x 正在修改 Transport / Session 的底层 I/O、source identity、时间戳或 overflow 语义时，可以顺手把边界设计成未来 EngineeringEvent 可承接的形态，但不在 0.6.x 提前建设 Recording、Data Lens、Signal Lab、Named Workspace 等下一阶段大功能。

0.6.x 的目标是让当前产品更可信、更稳定、更容易诊断，而不是提前消耗下一阶段的功能预算。

协议检查器与无连接工程工具也在 0.6.x 内按 Data Foundation 的前置约束完成收敛：共享 strict byte input、typed result、统一 field/check/issue 模型和可复用 Modbus decoder，避免未来 Modbus Session、Data Lens 或其它在线协议工作流再次复制 parser。这里仍是显式输入的离线工具，不提前建设 Recorder/自动抓取/自动订阅 Session 数据，也不把“支持更多协议名称”当作成熟度指标。

0.6.4 将这一收敛目标固化为长期工程门：移除无需求的 WebView 通用文件系统权限、审计阻塞 command、让前端异常进入 System Log、提供脱敏 Diagnostic Bundle，并建立 I/O fault/lifecycle tests、协议 fixture self-test、真实桌面 runtime smoke、性能合同、可配置 soak 与依赖 advisory 工作流。这些工作属于当前能力的质量底座，不代表提前启动 0.7.0。

### Phase 0 · Windows 安装验证器收尾

代码已落地；`v0.7.0` tag 已创建，其发布结果与 `v0.7.1` 精确提交的托管 CI、包验证证据归 [测试指南](../community/TESTING.md#package-level-verification) 与 GitHub Release 所有。实现与验证分层统一由测试指南维护。

- [Windows 安装验证器](../../scripts/verify-installed-package.ps1) 的启动预检只读，发现已有安装、用户数据、驱动或无法判定状态即停止并保留现场；本次独立诊断目录是唯一预检允许写入的位置。
- 托管和完整模式共用同一套所有权账本与清理规则：每个待清理资源都必须有“启动前缺失 + 本次动作结果 + 动作后资源身份”的证据；预检失败不进入安装资源清理，清理失败保留原始失败与诊断证据，重复清理幂等。
- 隔离模拟覆盖预检拒绝、安装中断、部分创建、重复清理、外部资源混入和清理失败，并断言拒绝路径的删除、停进程、卸载和驱动操作调用次数为零。真实安装、升级与卸载生命周期仍需由 Package Verification 在适用 Windows 10/11 环境执行，模拟结果不替代真机证据。

## 4. Daily Driver Gate

Product Integrity 完成且 0.6.x 收敛达到预期后，下一阶段优先提升日常主力工具成熟度：

### Session Library

本阶段已按[会话库升级设计](SESSION_LIBRARY.md)落地 Phase 1–5，并在 v0.7.0/v0.7.1 完成发布安全实现；v0.7.2 交付架构清理、零兼容收敛、Rust↔TS 单一事实源、Daily Driver（Terminal Regex/Highlight & Trigger、分屏广播输入、Serial 控制线与 BasicSend 持久化历史）以及 Data Foundation 首切片（证据级 `.tauterm-capture.jsonl` 抓包与只读离线回放、共享 Rust Framing/Extractor 信号管线与 Canvas 2D 快捷波形图），并完成证据完整性、回放长档案、广播显式 opt-in、工作区恢复与配置隔离等发布前收敛。大量保存资产、少量独立运行实例和多个工作视图现各自拥有清晰的生命周期。D01–D60 产品决策与验收状态保留在产品文档（[会话库产品决策](SESSION_LIBRARY.md)），当前实现契约由 [会话库模块设计](../modules/SESSION_LIBRARY.md) 拥有，已执行测试计数、证据与未覆盖边界统一见[测试指南](../community/TESTING.md)，不在本文或产品文档中重复。建议的版本节奏仍按发布计划与实际验收结果确定；当前工作树处于 v0.7.2 发布准备阶段，精确提交的托管门禁与发布状态以 TESTING 与 GitHub Release 为准。

### Serial Maturity

- USB device identity（VID/PID/serial/manufacturer/product）元数据采集（Integrity baseline 已完成）；
- 基于 stable identity 的热插拔与 same-device reconnect；
- DTR / RTS / BREAK 控制；
- CTS / DSR / RI / CD 状态；
- 明确时间戳与 framing 入口。

### SSH Maturity

- persistent known-host trust（Integrity baseline 已完成）；
- OpenSSH config interoperability；
- SSH Agent；
- ProxyJump；
- Local / Remote / Dynamic forwarding。

### Terminal Maturity

- Regex search；
- persistent highlight profiles；
- Workspace/Session 级规则覆盖。

## 5. Data Foundation

Data Foundation 不要求等待所有 Daily Driver 项目全部结束后才开始。面向用户的大功能仍按阶段控制，但只要某个 Transport / Session 正在进行底层重构，就应优先建立与 EngineeringEvent 兼容的 source identity、时间、方向、raw payload 和 gap/overflow 边界，减少未来 Recorder/Data Lens 的二次重构。共享数据底层成熟后，再建设高级 UI。

```text
Transport / Instrument
        ↓
 EngineeringEvent
        ↓
 Raw payload + timestamp + clock domain
        ↓
 Framing
        ↓
 Decoder
        ↓
 Structured Event / Signal
```

EngineeringEvent 至少应覆盖：

- stable source/session identity；
- wall + monotonic timestamp；
- clock domain；
- peer/transport；
- TX/RX；
- raw payload；
- event type；
- metadata；
- optional structured payload；
- explicit gap/overflow markers。

## 6. 后续能力顺序

```text
Product Integrity
      ↓
0.6.x Maturity Closure
      ↓
Daily Driver ──────┐
      ↓             │ 可在底层渐进铺设
Data Foundation ◀──┘
      ↓
Engineering Memory
Recording / Replay / Marker
      ↓
Unified Timeline
      ↓
Signal Lab + Data Lens
      ↓
Automation Flow
      ↓
Industrial Depth / Instrument Platform
```

Data Lens 的底层 Framing/Decoder 应早于 Signal Lab 高级 UI，避免 Serial/TRDP/TCP/CAN 各自复制 parser。

## 7. 版本边界原则

- 不为了版本号强行塞入无关功能；
- 0.x 开发阶段允许清理旧开发数据格式，不维护无价值迁移分支；
- 每次 minor 版本应有一个清晰的用户结果，而不是协议数量 KPI；协议扩展保持开放，可根据真实需求少量新增；
- v1.0 前优先消除影响长期数据模型、安全边界和可复现性的技术债。

## 8. Done 定义

一次“完成”至少同时满足：

- 代码只有一个权威状态/配置来源；
- Rust/TypeScript/文档契约一致；
- CI 有防回归检查；
- 错误与数据丢失可观察；
- 运行时资源有显式生命周期；
- 用户工作区中的工程资产可以解释其所有权和持久化位置。
