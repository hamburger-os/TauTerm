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

1. **首次运行**：当前库不存在 → 创建当前 schema 的空库。
2. **打开当前库**：当前库通过 SQLite 头、application ID、schema 版本、结构化 schema 指纹、sequence 与 `quick_check` 校验 → 正常使用。
3. **失败关闭**：当前库损坏、未知格式或非当前 `user_version`、文件不可读或被占用 → 报告稳定错误并保留现场，不按空库覆盖。

当前库通过 `application_id`、`user_version == LIBRARY_SCHEMA_VERSION` 与**结构化 schema 指纹**校验：实际 schema 从 SQLite PRAGMA 读取表、有序列（类型、NOT NULL、默认值、主键顺序、隐藏列）、唯一/普通索引（列、排序、collation、部分索引谓词）、外键动作与意外 schema 对象（如 view/trigger），并结合 DDL 中规范化的 CHECK 表达式比较。随后执行 `quick_check` 与 `foreign_key_check`；删掉约束/索引、改变部分索引谓词或遗留孤立关联的库按损坏拒绝。需要恢复时提供显式、用户确认的“先备份当前库再重置会话库”命令：先成功备份到库目录的 `backups/`，再单事务清空资产、文件夹、标签、模板与关联并推进提交序列；运行实例解除绑定转为临时实例，旧凭据按宿主类型化引用回收，其它存储不进入备份也不受影响。

旧 JSON 整库、旧库检测/内联须知、空前向迁移骨架与 `.invalid.bak` 均已移除。用户可见状态（启动健康降级、目录加载错误）分别通过全局通知栈与目录错误条呈现，不混成“空库”。

### 资产、目录与修订

每份保存资产是一个摘要加按需读取的参数/定义。摘要只包含 `id`、名称、插件、规范目标、目标摘要、目录、收藏、标签 ID、选项、时间、使用次数、配置修订 `revision` 和定义修订 `definitionRevision`；**不包含原始插件 `params` 或 definition**。`targetDigest` 由规范化 `pluginId + endpoint` 的 SHA-256 派生，不参与秘密或完整参数。目录索引、搜索、协议/标签分组全部使用摘要；打开编辑器才读取详情。

- 一个资产属于一个主文件夹或根目录；可有多个标签。文件夹同级名称、标签名称均大小写不敏感唯一。用户可见的文件夹、标签与会话名称由后端规范化为 Unicode NFC、去除首尾空白并把内部空白折叠为单个 ASCII 空格后保存；唯一键基于该规范形式的大小写折叠，前端 `normalizeLibraryName` 采用同一规则。插件 ID/endpoint 只 trim，不改写内部结构。删除标签只解除关联并删除标签；删除文件夹默认把直接子项上移，名称冲突时整体回滚，递归删除必须显式选择。
- 收藏、最近使用、目录与标签关联不改连接配置 `revision`。`lastUsedAt`/`useCount` 只由成功建立根连接或真正打开离线工作台写入（D18）；保存、选择、编辑、失败、恢复布局与流量不更新。
- 连接配置更新必须命中已有 `SavedSessionId` 并携带 `expectedRevision`；不匹配返回 `session_library_conflict` 且不覆盖。成功 `revision` 加一并只影响连接配置，不隐式创建资产。更新不存在即失败。编辑作用于活动实例时不会自动换目标或重连。共享编辑器与协议工作台都不得先读取最新修订再整体覆盖连接配置，不存在绕过 `expectedRevision` 的自动写回旁路。批量更新在同一个内核写事务中先校验再写入：传入的期望修订在写入任何行之前逐项校验，不匹配返回冲突；修改连接选项（`transferEnabled`/`sendBarEnabled`）的批量请求必须为每个输入目标提供期望修订，缺失按无效请求拒绝（期望修订 map 中多余的 key 目前被忽略，不会因此拒绝请求）。
- 定义提交后同步运行实例时同时核对连接代次和保存资产 ID。若实例已改绑，不覆盖新资产的定义。临时定义更新只允许未绑定资产的实例。
- 工程定义（Modbus Watch/Server 初始模型、TRDP Workspace 等）按资产独立保存，拥有与连接配置分离的 `definitionRevision`，每次写入都经插件校验，形状不再由 `params` 内的旧字段承载或回退。**编辑读取以 Session Library 为唯一权威**；保存资产所有插件工作台读取都从库加载并把实例执行快照/修订对齐到该值，运行句柄本身只作连接/重试快照。所有定义写入经唯一宿主写入路径，必须携带并校验 `(sessionId, runtimeId)` 当前代次、实例与资产插件一致以及期望修订；写同一值是无操作，不推进修订或序列。保存成功只对齐提交实例并推进库；其他实例保留各自工作副本，重连、重新读取或显式应用才采用库中的新定义。自动保存只在草稿相对加载基线确实变化时提交；冲突保留实例草稿与错误并停止自动保存，提供从库重新加载并重置基线的显式入口。保存资产的 `plugin_id` 不可原地改变；跨插件只能新建资产，因此不存在旧插件实例继续向新插件资产写定义或原地切换退役凭据的路径。临时实例或已删除资产只更新实例内存，永不写库或重建资产；删除后迟到的写入不得复活旧资产。
- **保存校验 fail-closed 且 create/update/import 共用同一规则**：未知插件或未注册 asset policy 直接拒绝；插件声明的 `validate` 是参数权威，未声明时只回退到“参数必须是 JSON 对象”的形状检查；非 null 工程定义必须由已声明的定义校验器接受，否则拒绝。导入预览/apply、创建与连接配置更新走同一规则；复制与模板保存先对投影输出执行同一校验，再落库。
- 资产策略由插件声明，不再由内核按字段名黑名单猜测秘密：插件提供参数/定义校验以及显式可复用投影，宿主默认不复制未声明字段，凭据引用永不进入投影。模板、复制、导出、导入共用这一投影；模板和副本新建资产总是新 ID 的独立副本，且不携带凭据。导入/导出是版本化交换，文件选择由 Rust 宿主通过原生文件对话框完成（WebView 不向后端传入任意本地路径），导入预览在 Rust 侧暂存选定路径与摘要供 `session_library_import_repreview` / `session_library_import_apply` 校验。导出范围可为选中资产、文件夹子树或完整库；导入先预览缺失插件、冲突、差异与本地修订，默认创建独立本地资产，跳过或替换必须显式选择；不自动连接、执行命令或恢复布局。导入 apply 在单个内核写事务中先校验全部替换目标：同插件、连接修订与定义修订双 CAS、不得重复替换同一 ID；任一校验失败整批回滚。**Replace 只替换可移植内容（名称、连接配置、选项与工程定义）并保留本地文件夹、收藏、标签与使用记录**；归档中的目录/标签引用只随 Create 生效，只从选中且非跳过条目可达的文件夹/标签才会创建，全跳过是纯无操作。替换成功后返回旧资产详情供调用方在事务外按宿主引用规则回收凭据；导入不携带、不恢复凭据。
- 所有 Session Library SQLite 读写命令均经 `spawn_blocking` 在阻塞工作池执行，不阻塞 Tokio async 运行时，且绝不跨 SQLite I/O 持有 `SessionStore` 锁。

### 凭据协调

秘密只进入 `CredentialStore`，会话库仅保存宿主类型化的不透明凭据引用 `tauterm-credential:<pluginId>:<assetId>:<purpose>:<generation>`（SSH 用途为 `login`，FTP 为 `workspace`；匿名且无秘密的 FTP 为空）。引用的生成、解析、枚举与回收由宿主 `security/credential_ref` 统一拥有，插件只声明凭据值类型/校验与用途；无法按该格式解析的旧式或外来账号既不被当作会话凭据，也不被清理。公共写入编排（`PreparedSessionConfig` 与 Session Library 命令层）统一执行顺序：**先写入新代次凭据（stage）→ 单事务提交指向新引用的资产行 → 提交成功后只回收不再被活动实例或 in-flight 连接捕获的旧引用**。写库失败或取消时删除刚写入的新凭据；已提交行的旧引用只从**已提交旧行**推导（创建不会沿用草稿中已有的引用），新凭据与旧引用在提交前均保持可用。**凭据的 staging、提交、旧代次回收与孤儿清理在 `AppState.credential_coordination` 锁上串行**：一次完整的 stage→commit→retirement 或一整轮清理持有同一把锁，已写入但尚未被提交行引用的新代次因此不会被并发孤儿清理误删。连接解析完成后、句柄尚未创建前，宿主为本次请求中解析出的引用登记 in-flight 租约，连接完成或失败时释放；旧引用被活动实例配置或 in-flight 租约引用时不回收。崩溃/清理失败遗留的孤儿由启动时及 fallback vault 解锁后的同一幂等清理回收：仅处理可解析为宿主引用、未被活动/断开句柄或 in-flight 租约占用、对应资产已不存在/插件不匹配、或持久化参数与工程定义都不再引用的记录，其它凭据一概不碰；回收失败只记录警告，不把业务写入报告为失败，也不回滚已提交资产。更新时活动实例继续使用建连时捕获的引用与目标，应用最新配置并重连必须显式选择。SSH 只有在主机、端口、用户名与认证方式均未变化、引用来自已提交旧行且仍归属该资产并匹配认证方式时才复用旧引用；目标或认证范围变化、旧式引用、外来引用或引用缺失时必须重新输入秘密。临时实例可以携带一次性明文建立连接（SSH 仅在内存凭据对象中；FTP 把临时密码剥离到运行实例的零化内存槽并在运行时关闭时清除），不写库、不进入参数/事件也不写凭据存储；另存为资产时需要重新提供秘密或显式保存凭据。保存资产的 `plugin_id` 不可原地修改，跨插件只能新建资产，不存在旧插件实例继续向新插件资产写定义或原地切换退役凭据的路径；删除资产后运行实例转为临时/解除绑定，旧私有引用不可再被隐式重连使用。**显式删除资产或重置会话库是吊销而非普通轮换**：按资产移除全部代次（包括已被 in-flight 连接固定的代次）。尚未读取认证材料的连接因此失败；已读取到内存的进行中或活动连接不会被追溯中断，按删除语义保留为临时实例，但已删除引用不可再用于隐式重连；普通轮换、替换与孤儿清理则继续尊重活动句柄捕获与 in-flight 固定。凭据策略及 FTP 角色细节由 [PLATFORM_SECURITY](PLATFORM_SECURITY.md) 拥有。

## 目录、运行与布局投影

订阅变更事件失败时仍读取快照，并以最长 15 秒的退避间隔重新订阅。注册成功后重新读取快照，补齐断订期间的变更。

前端只维护一份目录快照：`{ sequence, folders, tags, sessions }`。通常每次库事务提交后后端发布一条 `session-library-changed` 增量（带新 sequence 与 upsert/removed 列表）；批量事务只产生一条。导入 apply 是例外：中间写入不逐条广播，提交完成后发送一条 `resyncRequired=true` 并附带权威完整快照的事件。**数据库提交是唯一成功边界**：提交后的发布/重取失败只记录日志并保留已提交结果，不把写命令报告为失败。前端 reducer 维护单调的 `highestObservedSequence` 高水位：每个结构合法事件都推进水位（包括已处于 resync 状态时到达的更新事件），旧快照/嵌入快照只有覆盖全部已观察序列才可应用并清除重取标记；发现缺口时只标记重取，任何在飞刷新完成后若仍落后于水位则继续补偿取数。任何加载失败都保留上一份可用快照并标记错误，布局持久化保持禁止，避免把读取失败解释成“用户删除了资产”。**目录事件是 best-effort**：若一条事件被静默丢弃，目录在下一次事件或手动刷新时收敛；客户端只保证拒绝陈旧快照与补偿取数，不保证最后一条事件丢失时立即自愈。

目录 UI 先建立父子索引，再自然排序、展开并投影可见行；折叠文件夹不生成不可见子行。文件夹、协议、标签、平铺是同一摘要集合的派生视图，活动数量与运行状态也由运行投影派生，不写回库。搜索支持多关键词及 `type:`、`tag:`、`folder:`、`status:`、`favorite:` 条件；精确目标优先于前缀和其它子串，同等匹配依次考虑活动、收藏与最近使用。大量资产使用固定行高虚拟列表，只渲染可见窗口。

活动会话区与保存会话库是同一侧栏的两个独立区域：前者定位运行实例/通道，后者每份配置一个资产。目录单击、右键、多选、展开或搜索都不改变工作区或发送目标；只有显式聚焦/打开才改变 Pane、SendBar 与状态栏上下文。活动实例单击聚焦，展开箭头只切换展开。目录的多选、范围选择、重命名与删除只在目录焦点范围生效；右键已选项保留多选，右键未选项只选它。

打开资产优先聚焦最近使用的有效实例或正在连接的操作；没有有效实例时，用最新保存配置创建新实例并连接，`workspace.availability = "always"` 的离线工作台则直接打开并记录使用。显式“新实例”始终分配新 `SessionId` 与 `groupId`。双击/Enter 打开，快速连接默认临时；保存只写库不连接，保存并连接先持久化资产再连接，连接失败保留资产。

Workspace v2 只持久化 Pane 树、比例、选中 Pane、以及每个 Pane 的 `ConnectionRef`。恢复先校验目录，只为仍存在的资产生成不连接的占位视图：同一 SSH 实例的两个通道归一组，同配置两个独立实例分组不同。缺失/已删除资产清空对应位置但保留其它 Pane；临时实例不持久引用。真实子通道连接到达时按父占位与 channel 索引重绑，不复制或替换发送目标。恢复不发起连接、不启动进程、脚本或传输；目录加载失败不得回写空布局。

恢复占位或活动区中的 Connect 动作按该占位所属 Pane/group 定位：即使同一保存资产在其它 Pane 已有活动实例，也连接目标占位自己的分组，不跳到别的实例或选中 Pane。

删除配置默认只删除资产并保留活动实例与 Pane：实例变为临时，持久引用清除，重启该位置为空。可在确认中明确选择“断开并删除”。删除文件夹的递归选项复用同一资产删除、任务保护与凭据清理语义。

## 操作效率

虚拟列表在滚动跨度超过视口与预渲染余量时同步切换行窗口，避免跳转后先出现空白帧。常规滚动仍使用局部批量更新。

- 共享编辑器支持快速连接、新建、保存、保存并连接、编辑、另存、从模板创建；协议字段、规范化、校验、默认名与引用准备仍由插件贡献。冲突保留草稿并提供重新加载/另存；临时实例另存后由后端把同一运行句柄绑定到新资产而不重连，后续定义保存持久化到新资产；编辑态另存同时携带源资产的工程定义，但凭据引用必须属于新资产或重新输入。
- 共享编辑器保存始终只写资产，不改变活动实例；应用最新配置并重连是显式动作。例外是协议拥有的常驻工作台内编辑：例如 FTP 工作台保存客户端配置时，命令提交资产后把新配置采纳到**同一实例**的捕获参数并保持 SessionId/RuntimeId，随后启动客户端角色即读取新配置；它同步本地已应用修订，不显示“配置有更新”。该例外不扩展到共享编辑器的服务器/连接配置。
- 批量编辑预览将写入的字段操作与受影响对象，只写勾选字段，提交时先校验后事务提交；修订冲突返回结构化错误并保留草稿（逐字段差异/冲突预检与跨协议能力过滤尚未实现，见[产品已知边界](../product/SESSION_LIBRARY.md#验收记录与未覆盖边界)）。批量连接先给出已有实例、重复目标、可执行与超容量项，确认后受控并发并在执行时复核容量，实时展示逐项进度并支持取消剩余队列、保留已成功实例。连接、断开和其它单项运行操作仍各自独立取消与汇总。
- Quick Open 与命令面板共享浮层、焦点与快捷键注册表，但会话查询和命令查询分开；不得把每份资产注册成全局命令。Quick Open 使用与目录面板相同的运行态投影，状态筛选和活动计数与目录一致。`Ctrl+Tab`/反向切换只遍历已打开的 Pane 视图，按最近激活排序，按住期间固定候选，松开确认；已在其它 Pane 时聚焦该位置。
- 拖放到文件夹移动、到标签/收藏建立关联、到 Pane 打开或移动视图，并禁止目录环；菜单与键盘提供等价操作。模板与交换不自动执行任何连接或命令。
- 修改活动实例目标、断开与退出前，公共层展示受影响任务并允许取消或有序停止；退出保护统一汇总未保存内容、重要任务、保存失败与冲突，避免插件各自弹窗。后端权威的租约/holder 分类、`guardRevision` 绑定、draining/重试、代次栅栏与 D22 最后一个终端决策统一由 [CORE](CORE.md#关键生命周期) 拥有；各插件的登记范围见 [SSH](SSH.md)、[NETWORK](NETWORK.md)、[OBSERVABILITY_TOOLS](OBSERVABILITY_TOOLS.md) 等所属模块，前端不复制后端任务账本。

## 代码锚点

- `src-tauri/src/kernel/session_library.rs` 与 `src-tauri/src/kernel/session_library/model.rs`（SQLite、资产/目录/标签/模板、修订、序列与领域模型）
- `src-tauri/src/commands/session_library.rs` 与 `src-tauri/src/commands/session_library/exchange.rs`（命令、事件、凭据协调、连接解析、批量、定义与宿主文件选择交换）
- `src-tauri/src/kernel/session_store.rs`、`src-tauri/src/kernel/session_store/stats.rs`（只读运行态、实例归属、代次、统计与清理）
- `src-tauri/src/commands.rs`（运行任务摘要、退出统一关闭、已断开句柄回收）
- `src-tauri/src/plugins/ssh/application.rs`、`src-tauri/src/plugins/ftp/mod.rs`、`src-tauri/src/plugins/modbus/mod.rs`、`src-tauri/src/plugins/trdp.rs`（插件凭据与定义）
- `src-tauri/src/security/credential_ref.rs`（宿主类型化凭据引用的生成、解析、归属与按资产回收）
- `src/core/generated/`（由 Rust 经 ts-rs 自动生成的 60 份线协议 DTO 与 Rust-owned 信号限制模块，覆盖会话库、运行时守卫、启动健康、证据抓包、信号管线与核心 IPC；`scripts/check-session-library-types.mjs` 校验新鲜度）与 `src/core/session-library.ts`、`session-library-state.ts`、`session-library-projection.ts`、`session-library-query.ts`、`session-views.ts`（前端纯模型）
- `src/core/workspace-layout.ts`、`src/context/SessionLibraryContext.tsx`、`src/context/SplitLayoutContext.tsx`、`src/context/SessionContext.tsx`、`src/context/UnsavedDraftContext.tsx`
- `src/components/SessionLibrary/`（含独立视口虚拟列表 `LibraryVirtualList.tsx`）、`src/components/Layout/SessionSidebar.tsx`、`src/components/Layout/ConnectDialog.tsx`
- `src/services/sessionLibraryService.ts`（IPC 合同）
- `src/core/session-dnd.ts`、`src/core/view-switcher.ts`、`src/core/runtime-guard.ts`（拖放载荷、MRU 候选、预检/退出判定纯模型）
- `src/hooks/useViewSwitcher.ts`、`src/hooks/useUsageHolder.ts`、`src/components/Layout/ViewSwitcherOverlay.tsx`、`src/components/Layout/WorkGuardDialog.tsx`、`src/services/runtimeGuardService.ts`

## 何时更新本文

修改资产/实例/视图身份、会话库 schema 或启动判定、修订与乐观并发、目录/标签/收藏/最近使用、凭据准备/回滚/清理、模板与交换格式、目录快照序列、Workspace 持久引用、共享/批量/模板/交换界面或断开预检与退出保护时，必须同步更新本文。协议专属字段、定义形状或凭据范围变化同时更新对应协议模块文档；视觉规范只属于 `tauterm-theme` 技能。
