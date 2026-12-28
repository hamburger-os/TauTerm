# Workspace 与分屏设计

## 目标

Workspace 是 TauTerm 的工程上下文容器。长期它不仅回答“在哪里显示”，还应回答“这个工程任务由哪些 Session、命令、脚本、解码器、记录配置和标记共同组成”。

当前已经交付的是 Workspace 的 **Layout 层**：1–4 Pane 的稳定放置、选择和恢复。Layout 不负责替用户恢复真实网络连接或进程。

## 当前方案

当前 Workspace Layout 使用 1–4 个 Pane 组成的分割树。每个 Pane 在进程内引用一个工作视图（运行实例或其恢复占位）；持久化时只保存该视图对应的连接引用 `ConnectionRef = { savedSessionId, groupId, channelIndex }`，不保存 `RuntimeId`、凭据、配置副本或进程内身份。同一实例的子通道共享 `groupId`，同一保存资产的两个独立实例使用不同 `groupId`。`channelIndex` 是 Workspace 拥有的**逻辑通道槽位**：只接受非负安全整数，保持保存时的槽位号与空洞（例如 `[2, 5]` 不会重编号成 `[0, 1]`），也不把可重置的后端分配序号当作持久身份。选中的 Pane 决定右侧上下文、发送区等辅助 UI 的当前对象。Pane 数量上限由 `src/core/split-layout.ts` 的 `MAX_WORKSPACE_PANES` 统一定义，UI、布局运算和持久化校验不得各自维护副本。

Workspace 根节点拥有工作区材质，Pane 内容共享这层基底，标题栏表达选中态。分屏拖拽负责逐帧提交布局比例，并由 [UI Foundation](UI_FOUNDATION.md) 的共享拖拽状态协调视觉效果。

布局数据和运行时连接严格分离：应用重启后可恢复 Pane 树、分割比例和连接分组引用，但只为仍存在的保存资产生成不连接的占位视图，等待用户显式打开/连接。恢复本身不发起连接、不启动进程、脚本或传输，也不恢复运行期任务。

启动恢复依赖两个明确的读取结果：SessionLibraryContext 单独拥有目录快照、加载状态与增量定序；SplitLayoutContext 只接受当前 v2 布局并把持久值分类为 absent、valid v2 与 invalid，等待布局与目录都 ready 后调用 `planWorkspaceRestore` 生成占位。损坏或非 v2 布局 fail-closed，不覆盖磁盘原内容、不自动保存；目录加载失败同样不覆盖。只有布局读取成功、目录 ready 且恢复结束后才允许自动保存；任一读取失败都保留现场，本次进程不以默认单 Pane 覆盖。应用重启后会重新尝试读取。

进程内的 Session 视图连续性也与持久化严格分离。非终端 Session 一旦在本次应用运行期间真正打开，Workspace 以稳定 Session ID 保留该视图实例；切换左侧会话、把 Session 从一个 Pane 移到另一个 Pane、清空 Pane 或关闭 Pane，只改变视图的投放位置/可见性，不把“暂时不可见”解释成 Session 结束。这样页面导航、筛选、选中项、临时输入等 React 运行态可以自然保留，运行中的插件任务也不会因为 Pane assignment 改变而收到组件卸载清理。该实例池不是持久化机制：应用重启后不会恢复这些临时 UI 状态，也不会因此自动恢复连接或任务。

为避免把全部保存资产在启动时都挂载，非终端实例池采用按需保留：只有实际打开过的运行实例才进入实例池。默认 `workspace.availability = "connected"` 的工作区在 Session 真正断开后释放运行态视图实例；声明 `always` 的离线工作台在断连后仍保留，因为其客户端/离线功能本身就是有效工作区。删除保存资产时，当前发生活实例与 Pane 位置保持不变并转为临时；只有尚未连接的恢复占位与持久引用被清除，重启后该位置为空。

恢复分组中的子通道槽位由 Workspace 显式物化，而不是交给后端从 0 自动分配：一个分组的保存槽位按升序组成物化计划，最低槽位作为连接器首个子通道的 `initialChannelIndex`；根运行时建立后，其余保存槽位逐个经 `open_channel` 的显式 `channelIndex` 打开。后端拒绝与此代已占用槽位（包括已断开但尚未释放的保留通道视图）重复的槽位；自动分配的新通道始终落在所有已用槽位之上。连接尚未落到保存槽位时，前端 reducer 不允许自动创建的低槽位子通道抢走仍待恢复的 Pane 的激活/绑定。真实 child 连接事件到达后，恢复占位和已处理/保留的子通道视图都按父实例 + 保存槽位 + 分组重绑到新的运行时子通道 ID；运行时里位于其它槽位的子通道永远不会接管该 Pane，也不复制或替换发送目标。

打开资产的并发请求按“目标 Pane + 资产 + 意图（默认打开 / 强制连接 / 新实例）”合并：同一 Pane 对同一资产同一意图的重复请求共享一次进行中的打开；不同 Pane 并发打开同一资产时各自执行，不把一方的结果或目标归属套到另一方。该合并只影响进行中的去重，不改变持久化或恢复规则。

非终端插件的“断连后是否仍展示工作台”属于插件能力，而不是 Workspace 对具体协议的硬编码。`PluginRegistration.workspace.availability` 默认语义为 `connected`；像 TFTP、iPerf 这类客户端任务可独立于常驻服务端运行的工具显式声明 `always`。这类 Session 在未连接时仍渲染完整 custom view，“连接/断开”只管理插件常驻运行时或服务端，不决定工作台本身是否存在。

插件声明由工作区管理连接时，可在公共会话表单贡献配置字段，并提供卡片「连接 / 断开」对应的操作。公共侧栏沿用同一套菜单名称、图标和状态展示。公共状态栏保留传输等通用信息，连接摘要由插件提供。

当前 Layout 只是未来 `TauWorkspace` 的一个字段，而不是完整 Workspace 数据模型。目标模型：

```text
TauWorkspace
├─ identity / version
├─ sessions[]
├─ layout
├─ assets
│  ├─ command_sets[]
│  ├─ scripts[]
│  ├─ auto_reply_rules[]
│  ├─ highlights[]
│  ├─ decoders[]
│  └─ recording_profiles[]
└─ metadata
```

安全凭据永远不进入 Workspace；这里只保存 `ConnectionRef`，不保存 credential reference、认证上下文或连接配置副本。

Pane Header 是 Pane 级操作的正式边界；会话内容区的右键行为属于 Session。需要连接运行时才能展示内容的未连接 Session 继续使用统一占位页，并提供一致的连接/配置/删除直觉；声明 `workspace.availability = "always"` 的离线工作台则保持真实内容可交互，Workspace 不再用“未连接”状态覆盖它的内容区域。公共会话操作始终可从左侧 Session 卡片和 Pane Header 到达，不能因为是 custom view 就失去公共操作。占位页的未连接会话菜单复用公共 `ContextMenu` 的外部点击关闭机制；由于菜单通过 React Portal 渲染，Workspace 祖先节点不得再用冒泡 `mousedown` 提前关闭该菜单，否则会在菜单项 `click` 执行前打断操作。

在多 Pane Workspace 中，Pane Header 通过可见的 `…` 按钮和右键打开同一套公共 `ContextMenu`，提供以下结构操作：

- **清空分屏**：只把该 Pane 的 assignment 设为 `null`，不关闭、不删除、不重连 Session，也不改变 Split Tree 或比例；若清空的是 selected Pane，则当前 UI Session 上下文变为真正的 `null`，发送区、右栏和状态上下文随之退出会话态。
- **向右分屏 / 向下分屏**：作为可发现的标准入口，可从 Pane 级 chrome（多 Pane 的 Pane Header `…` 菜单）、四角小块热区、命令面板与可配置快捷键进入；四角热区平时完全不可见，只有指针靠近角标约 26px 时才淡入，并由指针离哪条边更近决定方向；若优选方向不满足最小 Pane 尺寸，则回退到该角另一条仍可用的边，绝不在内容边缘中段设热区，文本选择、鼠标上报和 TUI 自身的点击因此始终优先。分屏动作默认不绑定快捷键，避免抢占全屏应用使用的 `Ctrl+Shift+数字`。
- **均分当前分屏**：只把目标 Pane 的直接父 Split 恢复为 50/50，不改动更外层 Split。
- **关闭分屏**：删除 Pane 并折叠失去意义的父 Split；Session 生命周期不受影响。

“清空分屏”和“关闭分屏”必须保持为两个不同状态转换：前者保留 Pane，仅解除 Pane → Session 显示绑定；后者删除 Pane 本身。打开非 selected Pane 的 Pane 菜单不应为了显示菜单而先切换当前 Session，上述动作直接作用于目标 Pane。

分屏广播输入（Broadcast Input）由进程内 `BroadcastContext` 独占管理，**永不持久化、重启绝不自动开启**。广播资格完全由插件清单驱动（`content_type === "terminal"` 或 `send_bar === true` 且处于 `connected` 状态，排除 TFTP/iperf/TRDP/Modbus/FTP 等非交互插件）；用户必须通过顶栏广播控制显式勾选目标会话（支持一键选择当前分屏内可见终端），激活期间顶栏与每个受影响 Pane Header 均显示醒目警示徽标与一键急停；支持在入组终端直接键入（多行粘贴触发带目标清单的危险确认）或经 SendBar 基础发送同步广播；广播写入复用 `SessionContext` 的按会话串行 TX 队列，与终端直接输入和 SendBar 发送共享同一顺序保证，快速输入或粘贴不会对同一会话并发乱序写入；遇到断开、独占传输租约或脚本锁的会话自动跳过并汇总提示，断开或清空目标后自动退出广播态。SendBar 同步广播对当前广播组是**显式未勾选的 opt-in**：勾选状态由 `BroadcastContext` 拥有、跨 SendBar 模式切换保留，但广播停止或目标集合变化时立即复位；纯视觉的分屏布局变化不改变目标组，也不会把旧 opt-in 带入新的目标集合；不得默认把基础发送放大到整个广播组。

持久化 Workspace Layout 只接受当前 v2 模型。损坏或不支持的版本（包括 0.6.x 的 v1 布局）不自动迁移、也不自动备份/覆盖：应用以默认布局启动、暂停自动保存、保留磁盘原值，并在工作区显示持久恢复提示；仅有缺失/`null`/空字符串才表示全新配置，任何已存在的非字符串原始值同样按无效布局 fail closed，不得当作缺失而被自动保存覆盖。用户显式执行“备份并重置布局”时，原值先保存到 ConfigStore 的 `workspace.layout.invalid.backup`（已存在则使用带时间戳的新键；非字符串原值也按原样备份），再删除活动键、恢复默认布局并重新开启自动保存；0.6.x 用户应优先升级到 0.7.1 完成一次性切换。

## 交互与数据流

布局写入串行执行，持久化成功后才更新已保存的布局。失败时保留最新待写内容，退出清理等待写入并允许一次补写，清空运行时标签不会覆盖用户布局。

```mermaid
flowchart LR
  Sidebar["活动实例 / 会话库"] --> Placement["打开视图 / 连接分组"]
  Placement --> Pane["Pane"]
  Placement --> Pool["进程内运行实例与恢复占位"]
  Pool --> Pane
  Pane --> Selection["当前选中上下文"]
  Selection --> Aux["发送区 / 右栏 / 状态"]
  Pane --> Clear["清空：assignment = null\nSession / 视图实例继续存活"]
  Pane --> Persist["Workspace Layout 持久化"]
  Persist --> Restore["下次启动恢复布局\n不恢复运行时连接/临时 UI 状态"]
```

协议任务、传输、抓包和事件订阅仍由 Session runtime 或插件会话 store 拥有；实例池只保证展示生命周期不会错误终止这些任务。需要在组件不可见甚至卸载后继续可靠接收事件的插件，应使用会话级 store/后端 runtime，而不是把后台任务的权威状态寄托在 React 局部 state 上。

## 分屏质量矩阵

CI 的 `check:split-layout` 与 `check:product-integrity` 共同守住结构级不变量；视觉 E2E 仍在未来稳定 WebView fixture 后补充。

| 布局 | 结构合同 | 内容合同 |
|---|---|---|
| 1 Pane | 单 Pane 无额外 Header inset | Terminal/Custom 均填满工作区 |
| 横向 2 Pane | 50/50 初始几何，可拖动且保留最小 Pane 尺寸 | 自定义视图按 Pane 宽度响应 |
| 纵向 2 Pane | 50/50 初始几何 | 高度不足时由内容视图自己滚动 |
| 2×2 | 四个 0.5×0.5 Pane，不复制同一 Session | TFTP/iperf/TRDP/Network 主操作仍可达 |
| Session 切换 / Pane 清空 | assignment 只改变投放，不销毁仍有效的 Session view | 切回保持本次运行期页面/筛选/输入状态；正在运行的任务继续运行 |
| 断连恢复 | Layout 恢复但不自动建立运行时 | `connected` 工作区显示统一占位并释放运行期视图；`always` 工作区保持客户端/离线工具可用 |

结构级 UI 合同：

- `SplitView.paneSurface` 是命名 size container（`session-pane`）；
- Terminal 使用独立实例池；非终端 Session 使用按需的 Session-ID 实例池。Pane assignment 只决定实例的几何和显示/隐藏，不直接拥有组件生命周期；
- 非终端实例池只保留本次进程中实际打开过且仍有运行意义的 Session，不在应用启动时预挂载整个 Saved Session Library；
- custom view 的 Pane surface 本身 `overflow: hidden`，滚动由 TFTP/iperf/TRDP/Network 等内容视图拥有，避免同轴双滚动；
- Pane Header 的 24px 内容 inset 与实际 header 几何保持一致；
- Pane Header 在紧凑的单行高度内显示“会话名称 · 会话摘要”，名称仍是主身份；摘要与左侧同一 Session 卡片第二行共用一套派生规则（SSH host:port、TRDP 链路/抓包接口、Network client 本端地址等都保持一致），空间不足时整体省略，不增加 Header 高度；
- Pane Header 的 `…` 与右键菜单复用公共 `ContextMenu`，边界定位、键盘导航、焦点恢复和主题材质只维护一份实现；
- 分屏入口的显形与方向规则由上面的 Pane 级入口条款单一维护：四角触发区仅在指针靠近角标时显形并接收指针，未激活角与内容边缘中段不渲染透明覆盖层，避免与 xterm 文本选择、鼠标上报和全屏应用交互冲突；单 Pane 与键盘优先场景仍可通过命令面板和设置页录制的快捷键进入。Pane 菜单按目标 Pane 执行，快捷键与命令面板按当前选中 Pane 执行，两条路径共用同一个 `splitPane` 能力；
- TRDP 顶部 tab strip 高度固定，hover/selected 不改变兄弟按钮几何；
- TRDP Analysis 在窄 Pane 下从双列折叠为单列；
- TFTP/iperf 在窄 Pane 下将多列配置折叠为纵向布局；它们声明离线工作台能力后，断连不应退回统一空占位。

## 设计边界

- Pane 是显示容器，不拥有协议连接，也不拥有 Session view 生命周期。
- Workspace 是工程资产容器；Layout 只是 Workspace 的一个子对象。
- Session 是工程状态，不因 Pane 清空、关闭或切换到其它会话就自动断开、停止后台任务、删除配置或丢失本次运行期现场。
- 进程内视图保活只保证 UI 连续性，不是持久化；应用重启不恢复临时页面、筛选、选中项或正在运行的任务。
- 后台任务的权威生命周期属于 Session runtime / 插件会话 store；不得依赖 Pane 是否可见，也不得把通用 Workspace 保活当成协议资源所有权。
- 进程内 `PaneId -> ViewId | null` 是 Layout 的正式状态模型（`ViewId` 可为运行 `SessionId` 或恢复占位 UUID）；空 Pane 不使用空字符串或其它伪 ID 表示。持久层 `PaneId -> ConnectionRef | null` 与进程视图严格分离，同一完整连接引用最多占一个 Pane。
- 只有保存资产引用可以持久化；临时实例、已删除资产或无资产归属的视图在序列化时写 `null` 保留 Pane 槽位；缺失资产的引用在恢复时被丢弃，不把目录加载失败当作删除。`channelIndex` 是 Workspace 的稳定逻辑槽位，不从运行时分配值推断，也不在加载时重排；后端通道分配只消费显式槽位或产生高于全部已用槽位的新值。
- 断连内容可见性由 `PluginRegistration.workspace` 声明；`SplitView` 只消费通用策略，不允许增加 TFTP、iPerf 或其它 built-in plugin ID 分支。
- 分屏尺寸不足时，内容必须按 Pane 的真实宽度与高度响应式重排或进入明确的内部滚动，不能让控制项变得不可达；custom Session 自己拥有滚动边界，Pane surface 不再叠加第二层同轴滚动。
- Pane 级菜单只作用于 Pane chrome；内容区交互不得误触清空或关闭 Pane。
- 视觉材质、圆角和主题动画由主题规范统一定义，本文只记录结构和交互所有权。

## 代码锚点

- `src/core/split-layout.ts`
- `src/core/workspace-layout.ts`
- `src/core/session-views.ts`
- `src/core/session-state.ts`
- `src/context/SplitLayoutContext.tsx`
- `src/context/workspaceRestore.ts`
- `src/components/Layout/`
- `src/App.tsx`

## 何时更新本文

修改 Pane 数量/树模型、选择上下文、清空/关闭 Pane、Session 视图实例保活、拖拽分割、Workspace v2 持久引用/恢复计划、无效/不支持布局的恢复动作、打开请求合并、连接分组、临时/删除后的 Pane 语义、Pane/Session 操作边界或插件断连工作台可见性时，必须同步更新本文。连接身份与凭据规则见 [SESSION_LIBRARY.md](SESSION_LIBRARY.md)。
