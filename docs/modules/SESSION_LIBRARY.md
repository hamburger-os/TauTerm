# 会话库、运行实例与工作视图

## 目标

会话库把三类原本混在一起的对象拆开：**保存资产**、**运行实例**和**工作视图**。大量配置可以长期保存而不连接；同一配置可以产生多个独立实例；一个实例的终端、传输与设置可以分别出现在不同 Pane 中。目录操作、运行操作和布局操作各有明确目标，不再用同一个 Session ID 推断三者。

本文拥有会话库的持久化、身份、乐观并发、凭据协调、目录投影、模板与交换契约。运行时资源所有权仍归 [CORE.md](CORE.md)，凭据与权限边界归 [PLATFORM_SECURITY.md](PLATFORM_SECURITY.md)，布局与恢复归 [WORKSPACE.md](WORKSPACE.md)，侧栏与编辑器交互归 [UI_FOUNDATION.md](UI_FOUNDATION.md)。已确认的产品决策见 [SESSION_LIBRARY.md](../product/SESSION_LIBRARY.md)。

## 身份模型

| 身份 | Owner | 生命周期与规则 |
|---|---|---|
| `SavedSessionId` | `SessionLibrary` | 资产的稳定 UUID。重命名、改目录、收藏和标签不改变它；新资产或复制总是分配新 ID。 |
| `SessionId` | `SessionStore` | 一次可独立管理、可出现在 Pane 中的运行/打开视图身份的 UUID。重连保留该 ID 并签发新 `RuntimeId`；同一资产的新实例获得新 `SessionId`。 |
| `RuntimeId` | `SessionStore` | 每次成功建立根连接递增的运行代次，子通道继承根代次。所有异步结果、I/O、关闭和插件运行命令都校验捕获的 `(SessionId, RuntimeId)`。 |
| `ChannelId` | 插件/`SessionStore` | 容器协议（SSH、Local Shell）的子终端或子通道身份。简单协议不建立无职责的通道层。 |
| `ViewId` | 前端 Workspace | 具体工作视图的进程内身份。运行实例尚无时，恢复占位也拥有临时 UUID；占位不连接、不启动任务。 |
| `PaneId` / 连接分组 | 前端 Workspace | 布局拥有 Pane 树与 `ConnectionRef`。`ConnectionRef = { savedSessionId, groupId, channelIndex }`：同一实例的子通道共享 `groupId`；同一资产的两个独立实例使用不同 `groupId`。布局不保存 `RuntimeId`、认证上下文或配置副本。 |

`SessionLibrary` 只持久化 `SavedSessionId` 及其关系；`SessionStore` 只保存运行态与实例当前归属。运行中的实例可处于临时状态（无资产引用），也可在资产被删除后转为临时；这不会断开当前连接或改变 Pane 位置。

## 持久化

### 唯一存储与启动判定

SQLite 数据库是会话库唯一正式存储，位于应用数据目录的 `library/sessions.sqlite3`（WAL 同目录）。数据库有自己的 application ID、schema 版本、内建 schema 完整性检查和单调提交序列；`params`、工程定义、文件夹、标签、模板都只在这里。设置、布局、凭据、主机信任与日志各自拥有存储，不进入此数据库。

启动或首次访问按以下互斥结果处理，且全部检查先于任何写入：

1. **首次运行**：当前库与旧库均不存在 → 创建当前 schema 的空库。
2. **已识别旧库**：当前库不存在，`sessions.json` 是可识别的 TauTerm 旧会话库（v1/v2 对象或旧裸会话数组）→ 直接初始化空库并删除旧文件；**不迁移、不备份、不读入旧配置**。不触碰凭据库或其它数据。
3. **打开当前库**：当前库通过 SQLite 头、application ID、schema 版本、必需表/列、sequence 与 `quick_check` 校验 → 正常使用；若残留已识别旧库则清理旧文件。
4. **失败关闭**：当前库损坏、未知格式/版本、文件不可读或被占用，或旧库存在但无法识别 → 报告稳定错误并保留现场，不按空库覆盖，也不回退到旧格式。

旧 JSON 整库读改写、清理回写、`.invalid.bak`、进程内 JSON 文件锁及兼容读取路径全部移除。用户可见状态（首次、旧库重置、当前库错误、访问失败）通过启动健康和目录加载错误分别呈现，不混成“空库”。

### 资产、目录与修订

每份保存资产是一个摘要加按需读取的参数/定义。摘要只包含 `id`、名称、插件、规范目标、目标摘要、目录、收藏、标签 ID、选项、时间、使用次数、配置修订 `revision` 和定义修订 `definitionRevision`；**不包含原始插件 `params` 或 definition**。`targetDigest` 由规范化 `pluginId + endpoint` 的 SHA-256 派生，不参与秘密或完整参数。目录索引、搜索、协议/标签分组全部使用摘要；打开编辑器才读取详情。

- 一个资产属于一个主文件夹或根目录；可有多个标签。文件夹同级名称、标签名称均大小写不敏感唯一。删除标签只解除关联并删除标签；删除文件夹默认把直接子项上移，名称冲突时整体回滚，递归删除必须显式选择。
- 收藏、最近使用、目录与标签关联不改连接配置 `revision`。`lastUsedAt`/`useCount` 只由成功建立根连接或真正打开离线工作台写入（D18）；保存、选择、编辑、失败、恢复布局与流量不更新。
- 连接配置更新必须命中已有 `SavedSessionId` 并携带 `expectedRevision`；不匹配返回 `session_library_conflict` 且不覆盖。成功 `revision` 加一并只影响连接配置，不隐式创建资产。更新不存在即失败。编辑作用于活动实例时不会自动换目标或重连。
- 工程定义（Modbus Watch/Server 初始模型、TRDP Workspace 等）按资产独立保存，拥有与连接配置分离的 `definitionRevision`，由插件校验并转换。运行实例连接时捕获定义快照；提交先校验捕获修订，成功同时推进库和实例，冲突保留实例草稿与错误。临时实例或已删除资产只更新实例内存，永不写库或重建资产。删除后迟到的配置/定义写入不得复活旧资产。
- 模板按插件允许范围复制可复用配置和工程定义，默认排除秘密、本机凭据引用、信任、运行态、观测/计数、历史与不适用的本机路径；模板新建资产总是新 ID 的独立副本。导入/导出是版本化交换：复制范围可为选中资产、文件夹子树或完整库；导入先预览缺失插件、冲突和差异，默认创建独立本地资产，跳过或替换必须显式选择；不自动连接、执行命令或恢复布局。

### 凭据协调

秘密只进入 `CredentialStore`，会话库仅保存插件拥有的不透明引用。引用式凭据（当前为 SSH）由插件从明文输入生成新引用并剥离秘密；连接只消费已保存引用，不在连接过程中提交秘密。临时实例可以携带一次性明文建立连接，但秘密只在内存中存在，不写库也不写凭据存储；另存为资产时需要重新提供秘密或显式保存凭据。FTP 的客户端/服务端记录使用按资产 ID 定位的固定角色键，保存时原位更新并保留对侧凭据，其细节由 [PLATFORM_SECURITY](PLATFORM_SECURITY.md) 拥有，不套用 SSH 的唯一后缀引用规则。

更新 SSH 配置时，新凭据使用新的唯一引用，旧引用在提交前保持可用；库写入和凭据写入任一步失败都保留原资产/旧引用并返回组合错误，不能出现“配置已更新但无可用凭据”。活动实例继续使用建连时捕获的引用与目标：应用最新配置并重连必须显式选择；旧目标重试不会使用新目标凭据。SSH 引用只接受属于当前资产前缀、仍可读取且与认证方式匹配的记录：另存为新资产或更换认证方式却未重新提供秘密时保存被拒绝并要求重新输入。删除资产后运行实例转为临时且旧私有引用不可再被隐式重连使用。删除资产是不可逆的库操作；库行移除后的凭据回收是 best-effort：失败仅可能留下孤儿凭据记录并写入 warning 日志供诊断，不复活或回滚资产，也不按名称扩大到无关凭据，成功删除仍返回成功而不把孤儿记录报告成删除失败。

## 目录、运行与布局投影

前端只维护一份目录快照：`{ sequence, folders, tags, sessions }`。通常每次库事务提交后后端发布一条 `session-library-changed` 增量（带新 sequence 与 upsert/removed 列表）；批量事务只产生一条。导入 apply 是例外：中间写入不逐条广播，提交完成后发送一条 `resyncRequired=true` 并附带权威完整快照的事件。前端 reducer 按 sequence 提交：旧快照/旧事件忽略，等于已应用序列的事件不重复应用，下一序列原子应用；发现缺口时只标记重取；收到带合法且不陈旧权威完整快照的 `resyncRequired` 事件时可直接整体替换，否则保持上一份快照并重取，不把局部结果当权威。任何加载失败都保留上一份可用快照并标记错误，布局持久化保持禁止，避免把读取失败解释成“用户删除了资产”。

目录 UI 先建立父子索引，再自然排序、展开并投影可见行；折叠文件夹不生成不可见子行。文件夹、协议、标签、平铺是同一摘要集合的派生视图，活动数量与运行状态也由运行投影派生，不写回库。搜索支持多关键词及 `type:`、`tag:`、`folder:`、`status:`、`favorite:` 条件；精确目标优先于前缀和其它子串，同等匹配依次考虑活动、收藏与最近使用。大量资产使用固定行高虚拟列表，只渲染可见窗口。

活动会话区与保存会话库是同一侧栏的两个独立区域：前者定位运行实例/通道，后者每份配置一个资产。目录单击、右键、多选、展开或搜索都不改变工作区或发送目标；只有显式聚焦/打开才改变 Pane、SendBar 与状态栏上下文。活动实例单击聚焦，展开箭头只切换展开。目录的多选、范围选择、重命名与删除只在目录焦点范围生效；右键已选项保留多选，右键未选项只选它。

打开资产优先聚焦最近使用的有效实例或正在连接的操作；没有有效实例时，用最新保存配置创建新实例并连接，`workspace.availability = "always"` 的离线工作台则直接打开并记录使用。显式“新实例”始终分配新 `SessionId` 与 `groupId`。双击/Enter 打开，快速连接默认临时；保存只写库不连接，保存并连接先持久化资产再连接，连接失败保留资产。

Workspace v2 只持久化 Pane 树、比例、选中 Pane、以及每个 Pane 的 `ConnectionRef`。恢复先校验目录，只为仍存在的资产生成不连接的占位视图：同一 SSH 实例的两个通道归一组，同配置两个独立实例分组不同。缺失/已删除资产清空对应位置但保留其它 Pane；临时实例不持久引用。真实子通道连接到达时按父占位与 channel 索引重绑，不复制或替换发送目标。恢复不发起连接、不启动进程、脚本或传输；目录加载失败不得回写空布局。

恢复占位或活动区中的 Connect 动作按该占位所属 Pane/group 定位：即使同一保存资产在其它 Pane 已有活动实例，也连接目标占位自己的分组，不跳到别的实例或选中 Pane。

删除配置默认只删除资产并保留活动实例与 Pane：实例变为临时，持久引用清除，重启该位置为空。可在确认中明确选择“断开并删除”。删除文件夹的递归选项复用同一资产删除、任务保护与凭据清理语义。

## 操作效率

- 共享编辑器支持快速连接、新建、保存、保存并连接、编辑、另存、从模板创建；协议字段、规范化、校验、默认名与引用准备仍由插件贡献。冲突保留草稿并提供重新加载/另存；临时实例另存后由后端把同一运行句柄绑定到新资产而不重连，后续定义保存持久化到新资产；编辑态另存同时携带源资产的工程定义，但凭据引用必须属于新资产或重新输入。
- 共享编辑器保存始终只写资产，不改变活动实例；应用最新配置并重连是显式动作。例外是协议拥有的常驻工作台内编辑：例如 FTP 工作台保存客户端配置时，命令提交资产后把新配置采纳到**同一实例**的捕获参数并保持 SessionId/RuntimeId，随后启动客户端角色即读取新配置；它同步本地已应用修订，不显示“配置有更新”。该例外不扩展到共享编辑器的服务器/连接配置。
- 批量编辑先预览受影响对象、差异与冲突，只写勾选字段，先校验后事务提交。批量连接先给出已有实例、重复目标、可执行与超容量项，确认后受控并发并在执行时复核容量，逐项列出跳过原因，保留已成功实例。连接、断开和其它运行操作各自独立取消与汇总。
- Quick Open 与命令面板共享浮层、焦点与快捷键注册表，但会话查询和命令查询分开；不得把每份资产注册成全局命令。Quick Open 使用与目录面板相同的运行态投影，状态筛选和活动计数与目录一致。`Ctrl+Tab`/反向切换只遍历已打开的 Pane 视图，按最近激活排序，按住期间固定候选，松开确认；已在其它 Pane 时聚焦该位置。
- 拖放到文件夹移动、到标签/收藏建立关联、到 Pane 打开或移动视图，并禁止目录环；菜单与键盘提供等价操作。模板与交换不自动执行任何连接或命令。
- 修改活动实例目标、断开与退出前，公共层展示受影响任务并允许取消或有序停止；退出保护统一汇总未保存内容、重要任务、保存失败与冲突，避免插件各自弹窗。传输、脚本与插件后台任务的身份随实例代次校验，旧代次结果不得影响新连接。

## 代码锚点

- `src-tauri/src/kernel/session_library.rs`（SQLite、D14、资产/目录/标签/模板、修订与序列）
- `src-tauri/src/commands/session_library.rs`（命令、事件、凭据协调、连接解析、批量与定义）
- `src-tauri/src/kernel/session_store.rs`（只读运行态、实例归属、代次、清理）
- `src-tauri/src/commands.rs`（运行任务摘要、退出统一关闭）
- `src-tauri/src/plugins/ssh/application.rs`、`src-tauri/src/plugins/ftp/mod.rs`、`src-tauri/src/plugins/modbus/mod.rs`、`src-tauri/src/plugins/trdp.rs`（插件凭据与定义）
- `src/core/session-library.ts`、`session-library-state.ts`、`session-library-projection.ts`、`session-library-query.ts`、`session-views.ts`（前端纯模型）
- `src/core/workspace-layout.ts`、`src/context/SessionLibraryContext.tsx`、`src/context/SplitLayoutContext.tsx`、`src/context/SessionContext.tsx`
- `src/components/SessionLibrary/`、`src/components/Layout/SessionSidebar.tsx`、`src/components/Layout/ConnectDialog.tsx`
- `src/services/sessionLibraryService.ts`（IPC 合同）
- `src/core/session-dnd.ts`、`src/core/view-switcher.ts`、`src/core/runtime-guard.ts`（拖放载荷、MRU 候选、预检/退出判定纯模型）
- `src/hooks/useViewSwitcher.ts`、`src/components/Layout/ViewSwitcherOverlay.tsx`、`src/components/Layout/WorkGuardDialog.tsx`、`src/services/runtimeGuardService.ts`

## 何时更新本文

修改资产/实例/视图身份、会话库 schema 或启动判定、修订与乐观并发、目录/标签/收藏/最近使用、凭据准备/回滚/清理、模板与交换格式、目录快照序列、Workspace 持久引用、共享/批量/模板/交换界面或断开预检与退出保护时，必须同步更新本文。协议专属字段、定义形状或凭据范围变化同时更新对应协议模块文档；视觉规范只属于 `tauterm-theme` 技能。
