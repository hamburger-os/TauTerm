# 前端基础与应用壳设计

## 目标

前端基础层负责把所有 Session 和工具组织成一个一致的桌面工作台：应用壳、内容分发、通用 renderer、设置、国际化、快捷键、命令面板、底边状态栏和共享 UI 上下文都属于这一层。

协议页面可以有自己的业务 UI，但不应各自建立一套应用导航、设置、翻译、快捷键或独立状态栏机制。

## 当前方案

连接状态类型与纯 reducer 由 `core/session-lifecycle.ts`、`core/session-state.ts` 单一拥有；`SessionContext` 按更新频率拆分：低频会话生命周期与操作保留在 `SessionContext`（Provider value 经 `useMemo` 稳定化），高频 1Hz I/O 字节统计与 5s 日志状态隔离到 `SessionTelemetryContext`（仅 `StatusBar` 与网络包计数等遥测组件订阅，避免每秒触发整棵应用树重渲染）。目录摘要、目录选择、增量定序与目录操作由 `SessionLibraryContext` 和 `core/session-library*.ts` 单独拥有，目录虚拟滚动由独立的 `LibraryVirtualList` 组件持有本地 `scrollTop`；工作区视图/恢复由 SplitLayoutContext 拥有；未保存编辑器草稿（共享会话编辑器、远程文档、Lua 草稿、冲突工作台定义）通过 `UnsavedDraftProvider` 零重渲染汇聚至退出保护。目录选择、搜索、右键与多选不得改写运行实例 active 或发送目标。连接身份规则见 [CORE.md](CORE.md)，资产/目录合同见 [SESSION_LIBRARY.md](SESSION_LIBRARY.md)，传输活动规则见 [TRANSFER.md](TRANSFER.md)。断开命令失败后的查询只允许校正仍在 Disconnecting 的同一实例，不能覆盖已收到的断开终态。

会话库与运行实例统一由左栏上下两区组织：活动区只定位运行实例/通道，库区每份资产一行。目录行使用固定行高虚拟列表和共享选择模型（Ctrl/Shift 范围、Space、Ctrl+A、roving tabindex、菜单键/Shift+F10），上下文菜单在目录焦点范围内操作；只有打开资产或显式聚焦实例才改变 Pane 与发送目标。快速连接、新建、编辑、另存和从模板创建共用一个编辑器，协议字段、规范化、默认名与校验由插件 contribution 提供，提交意图与冲突处理由公共层决定。Quick Open 与命令面板共用浮层/焦点/快捷键机制但分别查询会话摘要和命令；Ctrl+Tab 视图切换只遍历已打开视图并按最近激活顺序按住确认。批量编辑/连接、模板与导入导出均由公共弹窗和同一目录摘要投影驱动，具体规则见 [SESSION_LIBRARY.md](SESSION_LIBRARY.md)。

根会话断开时，删除活动子终端必须把活动上下文回退到根会话；保留现场的子终端各自保存实际退出原因和退出码，父容器的汇总断开信息不能覆盖已结束子终端。展示数据按运行身份过滤，同一实例在 EOF 前入队的尾批仍可写入保留终端，不能被连接状态提前截断。

共享 ContextMenu 组件统一拥有外部 `pointerdown` 与 Escape 关闭、焦点恢复和键盘导航；菜单状态 hook 只管理状态。不得再用第二个全局 `click` 监听器关闭菜单，避免把右键打开过程中的平台事件误判为关闭操作。

插件 Session store 区分注册存活期、连接实例和查询请求：注册 token 防止删除后重新使用同 ID 产生 ABA；连接事件按 runtime 身份推进；每次状态查询只允许最新请求提交。断连使在途查询失效，即使插件要求 keepAlive 也一样；getStatus 内部的状态写入同样经过守卫，异步初始化完成时若注册已撤销则立即清理监听。

真实桌面回归使用独立应用标识和外部 WebDriver，不向生产运行时加入测试命令、状态注入或自动化插件。测试边界与准备流程由 [测试文档](../community/TESTING.md#runtime-e2e) 单一维护。

React 应用由全局上下文和通用组件组成：

- `App.tsx` 负责桌面应用壳与顶层组合；窗口装饰由平台档案决定：macOS 使用原生窗口装饰与系统标题栏（`src-tauri/tauri.macos.conf.json` 的 `decorations: true`），Windows/Linux 保持无边框窗口并由 `TitleBar` 自绘最小化/最大化/关闭控件；`TitleBar` 通过 `needsCustomWindowControls(platform)` 判断是否渲染自绘按钮，不用 UA 嗅探，也不在系统已提供原生控件的平台重复绘制；
- `TabContentDispatcher` / Workspace 将 Session 映射到 Pane；
- renderer 层统一承载 Terminal、Custom 和文件浏览内容；Pane 是显示槽位而不是 Session 实例身份，`CustomRenderer` 以 `pluginId + sessionId` 给插件视图建立 React identity，同一 Pane 被重新分配到另一个 custom Session 时必须重建插件视图，不能把组件本地状态泄漏给新的 Session；
- Session 列表与 Pane Header 采用统一的双层身份模型：第一行 `Session.name` 是稳定、可显式重命名的会话身份，默认名称仅在创建时计算一次；第二行是当前配置摘要，允许随 host/port/串口/角色等参数变化。协议默认名与摘要由 `PluginRegistration.sessionPresentation` 声明；需要宿主能力计算默认名时使用 `resolveDefaultSessionName`，应用壳不维护 built-in 协议格式。新建会话配置页的名称输入在用户留空时保持“使用自动默认名”的语义，并以 placeholder 实时预览当前参数会生成的默认名称；异步默认名与最终保存必须复用同一 Registry resolver，参数变化后的过期解析结果不能覆盖当前预览。新建会话按插件声明分组，宽窗双列、窄窗单列。入口与配置标题根据插件 ID 读取同一双语类型名。新建入口、配置标题与分屏标题的图标来自同一插件清单。两步共用模态焦点管理，返回选择时聚焦之前的条目，关闭后恢复到打开弹窗的位置；
- 前端只有一个运行时 `PluginRegistry`。协议的 presentation、运行态、发送目标、共享 surface 的运行态可见性、应用覆盖层和右侧栏面板都由 registration contribution 声明；`App.tsx` / `SessionRightSidebar` 只挂载这些 contribution，不识别 SSH、Network、RTT、Local Shell 等具体插件 ID；
- Settings 集中管理外观、语言、日志、安全、快捷键和版本信息；
- i18next 维护 `en-US` / `zh-CN` 两套公共资源；协议插件可通过 `PluginRegistration.locales` 注册自己的双语资源，Plugin Registry 在注册时把资源注入同一个 i18n 实例，协议专属文案因此不需要堆进全局 locale；
- Shortcut Registry 和 Command Palette 共享稳定 action id；
- Terminal renderer 明确拥有剪贴板交互：默认 `Ctrl+Shift+C / Ctrl+Shift+V` 进入可配置 action，`Ctrl+C / Ctrl+V` 保留给 PTY；兼容 `Ctrl+Insert / Shift+Insert` 与 macOS `Meta+C / Meta+V`；
- 所有 xterm surface 共用 `src/components/Terminal/xtermHostLifecycle.ts` 的 DOM 生命周期；公共 Terminal renderer 与 RTT Terminal 都只通过唯一的 `TerminalSurface` 接入，不各自创建 xterm 实例。xterm 只在宿主节点仍连接到文档且具有非零可测量尺寸后创建；`open` 后的初始 fit、Pane/窗口 resize、字体变化、Pane 重新激活和 imperative `fit()` 全部进入同一个 RAF 合并调度器；ResizeObserver 只负责请求调度，不直接同步调用 FitAddon。cleanup 统一先取消待执行 init/fit RAF、断开 observer，再执行实例级 listener/timer cleanup 并释放 xterm，确保 React StrictMode 的开发期 effect 探测、隐藏 Pane、RTT 视图切换和快速卸载不会让已销毁 renderer 继续读取 dimensions；
- `TerminalSurface` 是终端渲染的唯一代码所有者：`src/components/Terminal/TerminalSurface.tsx` 是唯一允许构造 xterm 实例的位置，`src/components/Terminal/terminalTheme.ts` 单一生成主题与透明背景常量；渲染器策略（`auto` 档仅在真正显示的 Pane 上加载 WebGL、`cpu` 档禁用 WebGL、WebGL2 不可用或上下文丢失时回退 DOM）、`customGlyphs`、cell-grid 对齐、搜索、粘贴安全、右键菜单、滚动到底部与超链接都由该 surface 统一实现。公共 `Terminal.tsx` 只是基于它的 PTY 适配层，协议终端（例如 RTT Terminal）通过数据源适配器复用同一 surface，禁止出现第二套 xterm 构造、局部主题或另一份透明背景常量。玻璃透明仍由 `allowTransparency` 与主题背景 `rgba(0, 0, 0, 0)` 共同保持。该所有权契约由 `npm run check:terminal-surface` 门禁锁定：它拒绝 `TerminalSurface` 之外对 xterm runtime/addon 的值导入与实例构造，禁止把 `background: "transparent"` 当作 xterm 主题关键字，断言透明背景常量 `TERMINAL_SURFACE_BACKGROUND`（`rgba(0, 0, 0, 0)`）与 `createTerminalTheme` 由 `terminalTheme.ts` 提供并被 surface 使用，并要求 `RttTerminalView.tsx` 保持删除；它与 `check:terminal-screen` 的分工是——后者验证“字节 → 单元格”的解析结果，前者验证“只有一个渲染宿主”。主题颜色规则仍只在 `.agents/skills/tauterm-theme/SKILL.md` 维护；
- xterm.js 是终端语义的唯一所有者。除 [LOCAL_SHELL.md](LOCAL_SHELL.md) 记录的 ConPTY 启动握手外，TauTerm 不解析、不重写 PTY 输出，也不向 PTY 注入清屏/复位序列；宿主只通过 `Terminal.modes`（鼠标上报协议、Bracketed Paste 等）与 `buffer.active.type`（普通/备用屏幕）读取只读呈现状态，只在终端右键菜单显示模式摘要（全屏应用、鼠标上报协议）并支撑恢复入口，不用常驻浮层遮挡内容。全屏应用异常或未清理状态时只提供显式的“重置终端”（xterm `reset()`，RIS），不自动触发，避免打断仍在运行的交互式程序。xterm 6 的备用屏幕、输入法合成层与内部滚动容器属于 renderer 私有 DOM：宿主只通过主题/CSS 维持透明材质与裁剪边界（例如用 `overflow: clip` 防止输入法合成把宿主滚动容器顶偏），不解析其文本或改写模式状态。xterm 与官方 addon 版本由 `package.json` 单一维护。
- 终端宿主命令只有一套：`ACTION_IDS.TERMINAL_COPY/PASTE/SEARCH/SELECT_ALL/CLEAR/RESET` 由 `src/hooks/useTerminalActions.ts` 在 App 层注册一次，经 `src/components/Terminal/terminalCommandTarget.ts` 作用于“当前活跃、可见且可测量”的 `TerminalSurface`；PTY 池与 RTT 共用这套目标，禁止每个视图各注册一份命令或各维护一份活跃终端引用。命令实现只存在于 core：`clear` 是 `src/core/terminal-presentation.ts` 的 `clearTerminalSurface()`（xterm `clear()`＝清屏并清除回滚历史，保留光标行），`reset` 是 `resetTerminalSurface()`（RIS）；焦点归还写在共享实现里（`commandTarget.clear/reset` 调用 `terminalFocus` 的归还入口），因此右键菜单、快捷键（clear 默认 `Ctrl+Shift+K`、reset 无默认键）与命令面板三个入口行为一致。远端 `clear` 不属于宿主命令：它按 VT 语义发 ED0/ED2 时只清视口并保留回滚历史，ED3 才清除（`clear(1)` 是否发 ED3 取决于远端 terminfo 的 E3 能力），宿主不得把 ED2 改写成 ED3；两者差异由命令名“清屏并清除历史”显式表达。会在 surface 重挂载时回放自带历史的数据源（RTT）必须实现 `TerminalSurfaceSource.clearReplayHistory()` 丢弃回放窗口，契约见 [RTT.md](RTT.md)，回放水位与单次注册由 `npm run check:terminal-commands` 锁定，ED2/ED3 与宿主 `clear()` 的语义由 `npm run check:terminal-screen` 锁定。
- 所有终端粘贴入口统一经 xterm `paste()`；终端剪贴板读写统一经 Tauri 原生 clipboard 插件（capability 只授予读写文本），不使用 `navigator.clipboard`：Tauri 窗口不响应 WebView2 的 `CLIPBOARD_READ` 权限询问，`readText()` 会静默失败并让粘贴表现为“没反应”。读取结果必须区分“空”和“不可用”，不可用时必须用 i18n toast 告知用户；当内容包含换行且当前终端未启用 Bracketed Paste Mode（DECSET 2004），或粘贴内容超过 5 KiB 字符时，先进入安全确认预览（广播态下显式切换为 danger 意图并列出全部目标会话）；右键复制/粘贴/全选/清屏完成后恢复终端焦点；
- 终端搜索（`SearchBar`）支持大小写与正则表达式切换（`.*`），无效正则行内报错并保护零宽匹配与可变长度选区；流式输出只增量扫描改写尾部（anchor 与 scrollback marker 锚定并随回滚裁剪重定位，viewport 上界的行文本 guard 捕获 ESC7/恢复光标等不改写完整回滚区的重绘；标记失配时回退全量重扫），增量更新后空闲 800 ms 分批核对历史区，每批最多 256 行，输入或重排时取消旧扫描。匹配上限 5000 并使用 `N/5000+` 提示，大缓冲区的自动全量重扫会延后并显示显式刷新按钮，查询输入经过防抖；window/sidebar resize 始终合并并延迟重扫（不逐帧同步全扫），重排期间保留当前匹配序号并在新结果到达后重新选中。高亮装饰与搜索选区统一通过 buffer cell 宽度映射成单元格列，宽字符、emoji 与组合字符不再按 UTF-16 下标错位。终端高亮与观测触发规则（`core/terminal-highlights.ts` + `useTerminalHighlights` + `HighlightManagerDialog`）以无损 xterm v6 `registerMarker`/`registerDecoration` 渲染（绝不改写原始字节流/ANSI 序列，单终端上限 500 个活跃装饰器按 FIFO 淘汰），全局规则集与已保存会话覆盖模式统一持久化于 Rust `ConfigStore`（临时会话覆盖仅存内存），触发动作仅限观测型（命中计数、带冷却时间的 Toast/提示音/录制 Marker 事件），不竞争 SendBar 自动应答发送权；
- 终端光标形态由 `terminalTheme.ts` 单一决定：`cursorStyle: block`、失焦 `cursorInactiveStyle: outline`、`cursorBlink: true`。前两者都是 xterm 6 的默认值，本文仍要求显式写出，因为光标形态是用户可见契约：本仓库曾把它强制成 `underline`，而 WebGL 渲染器只画 1 个设备像素高的一条线，在深色玻璃背景 + 高分屏上等于“没有光标”（vim / less / htop 都按覆盖字符的方块设计），这是 v0.6.8 换成 WebGL 渲染器后暴露的真实回归，不是终端仿真缺陷。显式声明让该契约不随上游默认值漂移。DECSCUSR 归应用所有：xterm 6 的 `decPrivateModes.cursorStyle` / `decPrivateModes.cursorBlink` 优先于选项，vim/less 退出后会留下它最后一次设定的形态（通常是常亮方块），宿主不代偿——公开 API 无法清除 `decPrivateModes`，只有应用自己发 `CSI 0 SP q`（恢复默认）或 RIS（重置终端）能清掉。不要用“关闭 `cursorBlink`”掩盖这类状态。
- 终端写管线必须可观测、可恢复：xterm 的 `WriteBuffer` 只有一个消费者，解析异常逸出后不会重排，屏幕会永久定格而 PTY 继续运行（表现为“程序在工作、画面是死的”，vim / less 最明显）。`TerminalSurface` 因此按实例记录“已交付但未解析”的字节，超过 5s 没有解析进展即判定管线失效：停止继续投喂（否则只会堆到 xterm 的丢弃阈值后抛错），写入 System Log（`terminal.pipeline`），并在终端**上方**占一行显示失效提示和唯一可行的恢复动作“重建终端”（销毁并重建 xterm 实例，并像 `clear` 一样调用 `clearReplayHistory`，因此 PTY 与 RTT 重建后都是空画面、不回放旧历史）。清屏与 RIS 都不能恢复，因为它们只是继续向一个不再消费字节的解析器投喂数据。判定只在有未解析字节时安排，空闲终端不轮询；它只影响宿主呈现，不向 PTY 写字节、也不重置终端，因此不属于下面“不自动触发破坏性动作”的限制。“重建终端”是失效提示自带的故障恢复动作，不是全局终端命令：它只在管线已死时可达，不注册到 `ACTION_IDS` / 命令面板，避免健康终端暴露一个会丢弃历史的等价命令。
- 终端行为以**构建产物**为准：Vite 产物会被压缩并按 `build.target` 降级，源码正确不代表发布产物正确（根因与更正过程见 [CHANGELOG](../../CHANGELOG.md) 的 0.6.12 条目）。因此 `npm run build` 必须以 `npm run check:terminal-bundle` 收尾：它加载真实的 `dist/assets/xterm-*.js`，构造终端并验证 DECRQM 有 DECRPM 应答、DECSCUSR 不中断管线、后续文本仍进入屏幕。`vite.config.ts` 的 `build.target` 声明 WebView2 / WebKitGTK / WKWebView 运行时基线；改动 target 或打包工具必须在该门禁下重新验证。
- 终端几何的所有权只有一个：前端按真实视口 `fit()` 后通过 `resize_pty` 下发。后端 PTY 在建立时使用 `crate::session::DEFAULT_TERMINAL_COLUMNS/ROWS` = 120×30 的显式初始值（不依赖 PTY 库默认的 24×80），因为全屏 TUI 会按启动瞬间的行列排版。前端的**首个** `fit()` 必须立即下发：不吃 150ms 防抖、且不能因为 `runtimeId` 尚未就绪而丢弃（要记住尺寸并在就绪后补发）；只有后续 resize 才防抖。`resize_pty` 失败通过 `reportFrontendError` 进入 System Log，不再静默吞掉。
- 终端渲染器策略是用户可见设置（`设置 → 外观 → 终端渲染器`，`auto` / `cpu`），不是隐式行为：透明玻璃背景 + WebGL 在部分 WebView 组合下存在渲染缺陷，`cpu` 档是唯一既不改变数据、又能把问题与渲染器绑定的自证手段。策略类型与判定函数由 `src/core/terminal-renderer.ts` 单一拥有；实际渲染结果仍按下面的 WebGL 渲染器条目上报，右键菜单摘要区分“用户关闭 WebGL”与“WebGL 不可用回退”两种原因。
- 终端键盘焦点只有一个所有者（`src/components/Terminal/terminalFocus.ts`）：连接完成、切换标签、切换分屏后必须由终端自己拿到键盘焦点，否则按键落到宿主按钮上，表现为“输出在动但终端没反应”。是否允许抢焦点由该模块统一回答——弹窗（`[aria-modal="true"]`）打开或真实输入框持有焦点时一律不抢；终端内部操作（复制/粘贴/搜索/右键菜单）之后的“归还焦点”也走同一模块。
- 终端展示链路不丢字节：UTF-8 会话的字节直接交给 xterm（宿主不再 `TextDecoder` 解成字符串再让 xterm 重新编码），只有声明了非 UTF-8 编码的会话由宿主转码一次。后端展示队列在过载时对接收 pump 施加背压而不是丢块，原因与契约见 [OBSERVABILITY_TOOLS.md](OBSERVABILITY_TOOLS.md)。
- 会话字节路由只有一层权威：SessionContext 只把实时数据交给当前终端消费者（消费者卸载时必须传 `null` 取消订阅，不能安装空回调），挂载前的有界缓冲由 `src/core/pending-session-data.ts` 在 TerminalView 内统一负责，禁止在上下文层再保留第二份无上限副本；
- 终端渲染器优先使用 xterm 的 WebGL 渲染器（`@xterm/addon-webgl`），由 `customGlyphs` 把 block / quadrant / box-drawing 字符绘制成精确的单元格四边形：DOM 渲染器把每个单元格当作独立文本段，在分数单元格宽度（例如 8.1875px）下相邻单元格的字形与底色会各自按设备像素取整，半块像素画 logo、TUI 边框和字符滚动条因此出现 1px 网格缝。GPU 渲染器只在真正显示的 Pane 终端上加载，池中隐藏的终端保持 DOM 渲染，活跃 WebGL 上下文数量由可见 Pane 数（≤4）而非标签页数决定；WebGL2 不可用、上下文创建失败或运行中上下文丢失时自动回退到 DOM 渲染器，终端功能不中断，但 `customGlyphs` 只存在于 WebGL 路径：回退后 block / box-drawing 字符改由字体字形绘制，半块像素画可能因此失去精确的单元格几何。回退不得静默——`src/core/terminal-renderer.ts` 记录实际渲染器，加载失败与上下文丢失都输出一次 console 警告，右键菜单的只读状态摘要按原因显示 `terminal.rendererCpu`（用户选择 CPU 档）或 `terminal.rendererFallback`（WebGL 不可用或上下文丢失），避免把「修复没有生效」误判为终端仿真缺陷。玻璃透明由 `allowTransparency` 与 `rgba(0, 0, 0, 0)` 主题背景共同保持；
- xterm 6 的 DOM 渲染器按整数设备像素单元格计算行高，再除以设备像素比得到 CSS 行高；在 200% 等分数缩放下会出现半像素行界，逐行裁剪会把框线字符和 TUI 字符滚动条切成虚线。宿主在字体就绪后把 CSS 行高向上对齐到设备像素网格（仅调整 `lineHeight`，不改字号/字距），并据此重新 fit；该处理只影响渲染呈现，不改变 PTY 语义；
- 终端「字节 → 单元格」契约由 `npm run check:terminal-screen` 锁定：用与宿主一致的 xterm 选项回放抓取到的真实半块像素画输出（`tests/fixtures/agy-half-block-logo.bin`），断言字符、行首缩进与逐格 24 位前景/背景色，并直接断言宿主源码中的 `convertEol` 接线（PTY 插件关闭、`TerminalInstance` 读取该 prop），因此宿主配置本身变化也会让门禁失败。它覆盖「宿主配置是否把字节解析成正确的单元格」，不覆盖 WebGL 光栅化本身；
- 宿主不得为 PTY 会话开启 xterm `convertEol`：各插件通过 `PluginRegistration.terminalBehavior`（`convertEol` / `allowProtocolInspect`）声明终端行结束与协议检查能力，Local Shell 与 SSH 显式声明 `convertEol: false`（Local Shell 同时声明 `allowProtocolInspect: false`），`TerminalView` 只读取插件声明而不再硬编码插件 ID；
- SendBar 模态框（重命名、导入确认、Lua 帮助、自动回复规则编辑）统一经 `useModalFocus` / `SendBarModal` 提供 ARIA、Escape、焦点陷阱与焦点恢复；导入覆盖等破坏性选项使用 danger 按钮并与 Cancel 分离；
- `AppShell` 顶层包裹 `<MotionConfig reducedMotion="user">`，配合各 CSS Module 的 `prefers-reduced-motion` 规则统一响应系统减少动态效果偏好；
- 前端生产包 chunk 图（`vite.config.ts`）保持严格单向 DAG，CI 门禁拒绝任意 `Circular chunk:` 或超预算块警告；
- 终端滚动条使用 xterm 自绘的 4px 极窄滚动条：xterm 6 的 `Viewport` 没有独立宽度选项，几何来自内联样式且右对齐，宿主按固定版本覆盖宽度，并用主题 `scrollbarSlider*` 颜色把滑块降为半透明玻璃提示；滚动条默认由 xterm 自动隐藏，只在滚动/悬停时出现，`.xterm-viewport` 不再绘制常驻原生滚动条；
- 所有二元确认流程统一使用 `src/components/common/ConfirmDialog.tsx`：Portal、主题外壳、动画、ARIA、焦点陷阱、焦点恢复与动作布局只维护一份，动作文案固定消费 `common.cancel` / `common.confirm`（中文“取消 / 确认”）；文件删除、会话删除、清空日志、终端安全粘贴与 SSH 首次主机密钥均不得自行创建另一套二元确认弹窗；
- 可理解且可撤销的专业配置风险优先使用就地非阻塞提示与就地确认；例如 TFTP 的“非回环监听 + 允许写入 + 允许覆盖”显示行内 warning，并要求在同一配置表单中显式确认风险后才允许提交，不占用 `ConfirmDialog`；
- 多项互斥业务决策（例如文件冲突 Replace / Keep Both / Skip Existing）仍使用自己的业务选项标签与独立 Cancel，不伪装成二元确认；
- 通用组件与图标系统供协议模块复用。图标语义、家族与键以 [图标清单](../../src/assets/icons/style-contract.json) 为准，运行时加载同名 PNG，素材生成与校验也读取该清单；互斥 Tab / 模式 / 筛选器只消费主题 SSOT 定义的共享 selector 类，业务组件不再各自维护按钮高度、padding 与切换位移动画。连接配置中的普通 text / number / select 控件统一消费共享 `--select-height` / `--select-padding` 几何，协议表单不得依赖浏览器原生控件高度形成偶然对齐；
- 原生 checkbox、radio 和开关的几何与交互状态由共享控件样式统一，协议页面只负责布局位置；
- 右侧可折叠工具面板使用 CSS 布局状态完成展开/收起，不为装饰性高度动画持续挂载 ResizeObserver；右侧栏的 `SignalPlotterPanel` 默认折叠且懒加载至 `ui-engineering` chunk，未显式启动采集前不订阅后端信号流；
- ErrorBoundary、`window.error` 与 `unhandledrejection` 通过统一诊断桥进入 Rust System Log，并进行重复错误节流；公共错误页只消费 i18n key；
- Windows/Linux 的真实 TauTerm WebView 使用稳定 `data-testid` 合同通过外部 `tauri-driver` 执行最小运行时 smoke，测试自动化不进入生产运行时插件边界；
- 全局通知只有一个渲染落点：右下通知栈同时承载临时 Toast 与可关闭、持久的启动健康通知；到期计时、去重、hover/focus 暂停与消息专属的关闭按钮可访问名由 `ToastProvider` 统一拥有，展示组件不自行计时。通知栈受视口高度约束并可滚动，多子系统同时降级时所有卡片与关闭动作仍可到达。启动健康的等级归类、状态判定与各能力入口的呈现责任由 [PLATFORM_SECURITY.md](PLATFORM_SECURITY.md) 及所属能力模块拥有；本模块只定义呈现路由：Degraded 项进入通知栈并保持到用户关闭；Info 项不进入全局告警，由所属能力入口或诊断按需呈现；不存在通用通知中心；
- 底边 `StatusBar` 是应用唯一常驻状态带：全局组件只负责 surface、左右区域、排序与响应式收缩，不解释 Serial/SSH/Modbus/TRDP 等协议字段；左侧表达当前活跃 Session 的运行上下文，右侧由应用壳独占，保留版本、更新器等应用级状态；
- 协议专属运行信息统一通过 `PluginRegistration.statusBarItems` 注入左侧。状态项 ID 在插件注册时校验唯一，宿主渲染 key 自动加入 plugin namespace；插件 API 不提供右侧对齐入口，避免协议模块把应用级区域变成第二套状态栏；
- 状态项视觉统一复用 `StatusBarPrimitives` 提供的 Text / Badge / Indicator / Action / Group。插件可以组合运行态内容，但不各自复制 padding、badge、action、focus 与颜色规则；复杂编辑仍回到 Session 工作区；
- StatusBar 不复制 Pane Header 已经稳定展示的会话标题，也不把配置页字段整段搬进状态栏。优先显示连接健康、当前运行目标、活动、吞吐和最近结果等“运行时事实”；连接健康与文件传输 Activity 在视觉上正交表达，传输期间连接指示仍保持已连接语义；
- StatusBar 响应式收缩使用 `priority + overflow policy`，而不是依赖容器末端随机裁切：`preserve` 项始终保留，`early` 辅助项最先隐藏，其余项按高/中/低 priority 随窗口变窄逐级隐藏；
- 通用 stream 状态（文本/Hex 模式、编码、TX/RX 字节与速率）只属于真正拥有 terminal/send-bar 数据流语义的插件。`custom` 协议工作台不会因为 `params` 存在就被默认标成“文本 / UTF-8”，其状态由插件自己贡献；
- TX/RX 短窗口速率从 Session 累计字节统计通过共享 `useSessionTrafficRate` 派生，StatusBar Shell 不再自行维护采样器；需要同一 presentation-rate 语义的轻量 UI 应复用该 hook，而不是复制滑动窗口计算；
- Session Data Log 在状态栏只展开当前活跃 Session 的文件与字节数；其它后台记录只用数量摘要表达，避免多 Session 文件名横向占满整个底栏；
- 版本入口使用真实 button 语义，所有状态栏交互项必须支持键盘 focus；脉冲类状态遵循 `prefers-reduced-motion`。

主题清单拥有 UI 的主题 ID、默认项和标签键。终端调色板在编译时覆盖全部主题 ID，主题合同检查从清单核对 CSS 主题令牌。共享样式拥有表面材质、控件状态和数据呈现规则，模块只定义布局、内容和操作语义。外观设置和工作区工具复用同一分段选择组件，传输、发送和更新复用同一进度组件。系统视觉偏好通过共享样式作用于普通组件和 Portal。分屏、侧栏与发送栏各自计算拖拽几何，实际手柄持有拖拽生命周期，文档级交互状态由共享逻辑协调。材质规则与验收条件由 [主题规范](../../.agents/skills/tauterm-theme/SKILL.md) 维护。

终端 RX 呈现有界：窗口隐藏时 `requestAnimationFrame` 不运行而 `session-data` 仍在到达，未交给 xterm 的积压按 Session 设硬上限（8 MiB 线上字节数，按 `data.byteLength` 计；低于 xterm 单次写入的拒绝阈值），超限时丢弃新到达的字节并在恢复输出时向终端写入一条含丢弃字节数的显式标记——不静默丢字节，也不把"慢"当成"死"。交给 xterm 的数据按 256 KiB 分片、文本分片不切开代理对。写管线的停摆宽限在积压开始或最近一次解析推进时按当时的未解析字节数计算（`pipelineStallBudgetMs`），随后冻结；只有解析回调证明还在推进时才重算，因此持续新到达的输出既不能把已经死掉的解析器"续命"，也不会因为合法的 8 MiB 追赶被 5 s 固定阈值误杀。固定 5 s 只用于空闲或小积压；只有 `terminal.write` 抛错或冻结的宽限真正耗尽才进入需要用户重建的失败状态。相关纯函数与契约见 `src/core/terminal-backlog.ts` 与 `npm run check:terminal-backlog`。

终端 TX 的 IPC 载荷双向使用 base64（`src/utils/byteCodec.ts` ↔ `ipc_transport::write_data`），不用 JSON 数字数组——后者每字节要 5 字节 JSON，一次多兆字节粘贴会把 WebView 主线程卡住数秒。同一 Session 的写入在前端按调用顺序串行（promise 链），快速连续按键不会因为没有等待前一次 ACK 而乱序到达传输层。

显示缩放与恢复：窗口被移动到 DPR 不同的显示器、或从隐藏/睡眠恢复（`visibilitychange`、`focus`）时重跑 `applyCellGrid` 与 fit，不再依赖"切一次标签"才修正。xterm 自己会重测单元格，但宿主的整数行高规划是按旧 DPR 算的，半像素行会被宿主的 `overflow: clip` 切掉。隐藏时释放 WebGL addon 是有意为之：Chromium 对每页存活 WebGL 上下文有上限并会驱逐最旧的（上下文丢失 → 永久 DOM 回退），保留每个池化终端的上下文只会把"切换时重建的闪烁"换成"标签多了之后静默降级"。

IPC 错误统一为 `AppError { code, params, detail }` 信封（`src-tauri/src/app_error.rs`）：`code` 是稳定、与语言无关的分类，前端 `formatAppError` 只按 code 取前端 i18n 文案并把 `params` 插值进去，**不把 `detail` 拼进主文案**；`detail` 仅作辅助技术提示（例如状态栏项的 `title`/tooltip）与日志上下文，通过 `appErrorDetail` 读取。`params` 为空时不出现在 wire 上，因此没有动态值的 code 仍是 `{code, detail}`。迁移状态：全部 `#[tauri::command]` 命令与各插件 `session_connector` / `connect_session` 路径已在出错点返回明确 code（不再有 `Result<_, String>` 命令；`From<String>` 已移除，内部 helper 也使用显式错误分类）；298 个后端 code 与 33 个 `ui_*` 前端 code 由 `check:app-error-contract` 与文案目录锁定。事件 payload 的 `error` 字段（`file-transfer:finished` 的 `error` 与 `results[].error`、`file-transfer:progress.file_error`、`iperf-server-status` / `iperf-test-done`、`trdp-event`、`script-run-state`、`tftp-transfer-done` / `tftp-server-status`）与命令拒绝使用同一信封：失败时是 `{code, params?, detail}`，成功/无错误时保持 `null` 或缺省；`trdp-event` 的桥接自由 JSON 在 Rust 转发边界把字符串/未知 `error` 归一为 `trdp_event_failed`，其余桥接字段原样保留。取消保持可区分：`file-transfer:finished.cancelled` 与 `transfer_cancelled`、客户端测速 `iperf_test_cancelled`、服务端中断 `iperf_server_stopped`、TFTP 服务端停止时传输错误使用共享 `cancelled`；脚本取消由 `status: "cancelled"` 且 `error: null` 表达，不得折叠成通用失败。禁止新增 `Result<_, String>` 命令；禁止在前端用错误文案子串分类（用 code）。错误文案只存在于 `src/i18n/locales/*.json` 的 `appErrors.*` 或各功能自己的 `i18n` key。

前端消费约定（`npm run check:app-error-contract` 校验）：面向用户的命令拒绝一律经 `formatAppError(error)` 渲染本地化整句，或作为功能模板的 `{{error}}` 参数；技术提示才用 `appErrorDetail`，不得 `String(error)`、插值 `${error}` 或直接展示 `error.message`，公共错误页（`ErrorBoundary`）只消费 `runtimeErrors.*`。`reportFrontendError` 的系统日志/崩溃诊断会把 `AppError` 信封格式化为 `code | params | detail`（`formatDiagnosticError`），不得只留下 `[object Object]`；`check:runtime-errors` 用行为测试锁定该格式化。`terminal.resize` 收到 `session_io_unavailable`（会话已连接但暂无主数据面，例如 Local Shell 父会话的终端字节在子通道上）时按无操作处理，不记错误日志；终端已经断开/非连接态时，防抖到期或保留终端对旧 runtime 发出的 `session_not_connected` 也按无操作处理，断开时取消 pending debounce 且不得把旧 geometry 发往已失效 runtime；`session_resize_failed` 以及“仍处于连接态但 runtime 拒绝 resize”的 `session_not_connected` 等真实失败仍上报诊断。前端自己的校验/守卫失败抛 `frontendError("ui_*", params?)` 信封，文案同样在 `appErrors.*`；分类只按 code：Local Shell 只把 7 个 `localshell_*` 提权/参数/环境 code 映射到既有 `localShell.*` 文案，其余回落 `formatAppError`；`sftpErrors.ts` 把 `sftp_*` 归一化为无前缀语义类别（`unsupported` 进入不可用态、`not_found` 回退上次成功目录），`SftpAvailability.code` 优先于原始 `reason`；journald 命令拒绝与 `journald:error`/`journald:export-error` 事件、RTT 快照 `last_error` 都是 AppError 信封（`JournaldErrorPayload`、`RttErrorSnapshot`），不可用态只认 `journald_not_installed`；SSH 主机密钥确认只把 `ssh_host_key_request_stale` 视为过期；RTT 探针权限只认 `probe_permission_denied`；自动回复的脚本日志不再按“失败/错误/Error”文案子串弹错误提示，运行失败只经 `useScriptRun` 的结构化错误回调呈现。事件错误同样本地化渲染：传输任务/历史/逐文件条目保存 `AppError` 信封，`TransmissionPanel`、`PerFileList`、文件管理器进度条与 `App.tsx` toast 在渲染时调用 `formatAppError`，逐文件行把技术 `detail` 放在 `title`（`appErrorDetail`）里、主文案为本地化的 `transfer_file_failed`（参数 `file`）；`sftpErrors.ts` 的 `sftpErrorMessage` 一律走 `formatAppError`，不再透传普通 `Error.message`。iperf 记录/面板、TFTP 传输列表/服务端面板与 TRDP 错误横幅都在渲染时本地化事件信封，iperf 前端自有的看门狗超时/主动停止/断连状态使用 `ui_iperf_*` 信封；`useScriptRun` 把 AppError 信封交给回调：AutoReplyPanel 的 toast 用 `formatAppError`，ScriptEditor 的脚本输出日志写本地化句子并在其后附 `appErrorDetail` 的技术细节（保留 Lua 语法错误位置等信息）。`trdp-event.error` 的空缺/`null` 保持原状，已是带字符串 `code` 的信封则保留。契约检查要求每个 Rust `AppError` code（`AppError::new` 字面量/常量、模块前缀字面量，以及 `LocalShellError::new`、`RttErrorCode::as_str`、`SftpErrorCode::app_code` 等映射字面量）与每个 `frontendError("ui_*")` 都在 en-US/zh-CN `appErrors` 有非空文案、两份 locale 的 `appErrors` 键集合与 `{{param}}` 集合一致，拒绝迁移面上的原始错误转换，拒绝 Rust 事件 `"error":` 字段中的字符串字面量/`format!` 等非信封表达式（`#[cfg(test)]` 夹具除外），锁定上述事件消费者的本地化渲染并禁止回退到原始 payload 渲染，并拒绝分类站点中的错误/日志文案子串判断；允许列表仅限信封实现与纯诊断/日志 helper。

## 关键关系

```mermaid
flowchart TB
  App["App Shell"] --> Workspace["Workspace / Pane"]
  Workspace --> Dispatcher["内容分发"]
  Dispatcher --> Renderer["Terminal / Custom / File / Stats"]
  App --> StatusBar["StatusBar Shell"]
  Core["Core Status Contributions"] --> StatusBar
  Plugin["Plugin Registry / statusBarItems"] --> StatusBar
  Metrics["Session stats / shared rate sampler"] --> Core
  Plugin --> I18N["i18n"]
  App --> Settings["Settings"]
  App --> Command["Command Palette / Shortcuts"]
  Settings --> I18N
  Renderer --> Shared["通用组件 / 图标 / 主题 token"]
```

## StatusBar 信息架构

StatusBar 是辅助观察面，不是第二个工具栏或缩小版配置页。

左侧区段按优先级组织：

1. 当前 Session 的连接健康与 endpoint；
2. 插件声明的高价值运行上下文，例如协议类型/角色、当前目标、Watch/传输运行态、最近事务结果；
3. 通用 Activity 与运行时间；
4. 只对适用内容类型出现的数据模式、编码与吞吐；
5. 低频告警和日志状态。

右侧只放应用级状态，例如版本与更新器。协议模块在类型层面没有右侧状态项入口。

插件 `statusBarItems` 必须保持低交互、低噪声：它们声明可见性、priority、overflow policy 与内容节点；内容优先由共享 primitive 组成。`preserve` 只用于不能丢失的核心身份或应用状态，插件辅助指标不得滥用它阻止响应式收缩。

## 单实例与窗口恢复

每个 Tauri 应用标识同时只允许一个 TauTerm 主实例（用户决策 15）：再次启动时，新进程把启动参数交给已运行的实例后立即退出，不创建第二个主窗口；已运行实例恢复其主窗口（取消最小化、显示、聚焦）。实例归属由 `tauri-plugin-single-instance` v2 的标识作用域锁决定：生产标识 `com.tauterm.desktop`、开发标识 `com.tauterm.desktop.dev` 与 E2E 标识 `com.tauterm.e2e` 各自拥有独立的单实例域。因此开发实例不会唤醒或占用生产实例，E2E 也不会被正在运行的开发或生产实例拦截；同一标识下的多个进程才互相折叠。单实例锁在进程存活期间一直持有，正常退出时释放。第二次启动不携带工程或会话语义，前端不感知实例归属，也不提供“在新实例中打开”的入口。

这是应用壳行为，不是某个页面、业务插件或会话状态的一部分。它只拥有“只有一个主窗口”和“唤醒既有窗口”两件事，不参与启动健康分级，也不改动更新器、日志或持久化流程；新进程在应用 setup、窗口创建和持久化配置之前就退出。

它与启动健康分级（定义见 [PLATFORM_SECURITY.md](PLATFORM_SECURITY.md)）的交互是硬边界：

- 主窗口在启动健康结论产生之前保持隐藏。单实例回调在启动完成前不调用任何窗口操作：若回调在启动期间到达，只记录待聚焦请求，该请求仅在主窗口已通过健康检查并由启动流程显示后消费一次。Fatal 启动会在显示主窗口前写入报告、显示原生对话框并退出，待聚焦请求不会被执行；Fatal 对话框等待期间首个实例不处理聚焦回调，新进程的转发等待有界并自行退出，期间主窗口始终不可见。第二次启动因此不能提前露出半初始化窗口，也不能让 Fatal 状态的界面被其它进程恢复，用户看到的仍然只是首个实例的 Fatal 对话框。
- Degraded 启动照常显示主窗口，并通过右下通知栈中的持久、可关闭健康通知呈现；Info 项不进入全局通知，Fatal 不显示主窗口。此后的第二次启动与正常启动相同，恢复并聚焦该窗口。单实例机制不提升、不降低健康等级，也不作为启动健康项出现在通知或诊断报告中。
- 启动完成前不探测或操作窗口；启动完成后来请求聚焦时若主窗口已不存在，只记录告警并忽略本次请求，不 panic、不创建替代窗口，也不影响新进程退出。
- 主窗口的显示仍只有启动流程这一个入口；单实例回调不是第二个显示入口，只能在窗口已允许显示之后恢复（取消最小化、显示、聚焦）它。

平台已知边界：Windows 由命名互斥量与插件辅助窗口（`<identifier>-siw`）判定实例，辅助窗口是透明、不可激活的 tool window，不出现在任务栏；macOS 上插件以 `/tmp/<identifier>_si.sock` 约定套接字，若该路径被本机其他用户预先占用，第二次启动的实例转发会失败并退出（第一个实例仍正常运行），这是上游插件的本地边界，记录为已知低风险而不是本应用新增的行为。

## 更新器交互与生命周期

应用级更新控制器唯一拥有请求、更新资源、检查频率和生命周期状态；React hook 只连接宿主 API 与订阅，关于页和状态栏仅投影同一份状态。运行模式与权限由 [平台更新边界](PLATFORM_SECURITY.md#打包与更新)提供，前端不再根据构建环境变量推断安装身份。开发/未知安装身份只提供手动查询入口和更新说明，不显示自动检查频率或下载安装动作；不支持的平台与策略读取失败都必须明确呈现，禁止可点按钮静默返回。

正式安装版流程为：检查 → 可更新 → 下载并验签 → 已下载、等待确认 → 安装 → 需要时重启。下载完成不能自动安装，安装前复用公共 `ConfirmDialog` 提醒连接与任务可能中断。Windows 安装器成功接管后应用退出；其他平台安装返回后提供独立重启动作。未知下载总长度时显示已下载字节，不能伪造百分比。

检查、下载、安装与重启互斥；手动查询加入正在进行的自动查询时共用请求，并将结果升级为用户可见。手动操作取代尚未执行的启动检查；修改为“从不检查”立即取消待执行任务。自动调度不依赖翻译函数，每次执行前复核当前频率；失败不推进上次成功检查时间。自动失败保持静默，手动查询始终显示最新、可更新或失败结果。

状态保存版本、结果码与失败阶段，不保存翻译文本；界面切换语言即可重新翻译。错误重试恢复失败动作：检查、下载、安装与重启不能统一退回重新检查。更新对象替换、弃用、过期回包和卸载时统一释放；仍在使用资源的原生操作完成后再清理，旧操作不能覆盖重新挂载后的状态。

## 设计边界

- 连接/子通道失败的协议专属错误格式化由插件 registration 贡献；公共 SessionContext 只负责调用 formatter 和维护通用连接状态，不解析 UAC、SSH、TFTP 等错误文本。
- 所有声明 `connection` capability 的插件必须同时注册 `sessionPresentation.defaultName`，使新建配置页能在不依赖协议分支的情况下立即预览创建时默认名称；`resolveDefaultSessionName` 只能用于需要宿主/系统解析的进一步细化，不能成为唯一的默认名来源。
- 协议模块声明内容与能力，不直接拥有整个应用导航。Session 创建/编辑也遵循同一边界：`ConnectDialog` 只承载 `connectForm`，默认参数、SessionOptions、校验、提交前准备和 endpoint 解析由 `PluginRegistration` contribution 所有；共享 UI 可以消费稳定的跨插件 capability，但 capability 的配置适用性必须由插件判定，例如 `elevated_session` 的可用性由 `canCreateElevatedSession` 决定，Workspace 不读取 `shell_kind` 等协议私有参数。
- Pane 的布局/显示身份与 Session 的业务身份必须分离：Pane 可以切换 Session，但 custom renderer 不得复用前一个 Session 的 React 本地状态；需要跨切换保留的状态必须由明确的 Session-scoped store 持有，而不是依赖组件实例偶然存活。
- 会话配置更新、连接/重连事件只能刷新动态参数与运行态，不得重新生成已存在根会话的 `Session.name`；名称变化必须来自显式重命名或编辑名称字段。协议若需要不同的默认身份或第二行摘要，应扩展自己的 `sessionPresentation`，而不是在 `SessionSidebar` 中增加协议分支。
- 左侧会话树以名称、摘要和连接状态识别会话。根会话通过提示提供与新建会话一致的连接类型文字，子项通过缩进表达归属，分屏位置在对应会话行末显示。行选择和展开各用独立按钮，Tab 聚焦，Enter 或空格激活，菜单键或 Shift+F10 打开该行的上下文菜单。
- 设置窗口与连接、确认对话框共用焦点管理，远程文件预览也使用同一套 Tab 停靠点判定。Tab 留在顶层窗口，关闭后将焦点归还触发控件。快捷键录制期间，Esc 优先取消当前录制。应用级快捷键在模态窗口打开期间暂停分发，工作区单选项获得焦点时仍可分发。
- 快捷键注册表拥有动作分类、文案和默认键位，本地只保存用户对键位的覆盖。设置、命令面板和操作提示订阅同一份绑定，修改或重置后立即反映当前按键。
- `Ctrl+Tab` / `Ctrl+Shift+Tab` 的按住 MRU 循环也读取同一注册表的 `SESSION_NEXT` / `SESSION_PREV` 绑定：仅在注册表匹配时以 capture 阶段拦截 Tab 焦点遍历，并遵守与共享分发器一致的模态窗口和文本输入守卫；绑定改键或解绑后循环随之迁移或停用，松开确认与 Esc/失焦取消只由该循环拥有。
- 插件专属翻译资源由 `PluginRegistration.locales` 与插件代码共同所有；`en-US` / `zh-CN` 必须同时提供同一组 key。全局公共文案继续只属于 `src/i18n/locales/`，不得把协议专属大块文案反向塞回公共资源。
- 二元确认框的组件所有权属于 `components/common/ConfirmDialog`；调用方只声明 title / message / children / intent，不允许覆盖“取消 / 确认”按钮文案，也不允许回退到浏览器原生 `alert()/confirm()/prompt()`。非阻塞的瞬时结果反馈统一使用右下通知栈中的 Toast；持久启动健康通知共用同一栈但必须可关闭。0.7.2 不再保留 0.6.x 迁移须知；损坏/不支持的工作区布局由可恢复横幅与显式重置动作处理，ConfigStore 隔离备份以 Degraded 启动健康项呈现。
- 共享会话编辑器存在未保存草稿时保护用户输入：编辑、另存、快速连接等状态下修改过字段后，Escape、点击对话遮罩、“取消”和两步表单的“返回”都先经共享 `ConfirmDialog` 确认放弃：关闭类动作确认后关闭，返回动作确认后回到类型选择并清空草稿；没有草稿时直接执行。仅选择连接类型不算修改，类型默认表单状态是脏检查基线。`Reload from server` 只在编辑保存因修订冲突失败后出现，用于显式从库重新加载并重置基线，不作为通用的关闭/丢弃入口。
- Terminal 的控制键语义与应用快捷键必须显式分层：普通 `Ctrl+C / Ctrl+V` 不应被通用 WebView 剪贴板逻辑隐式劫持；应用级复制/粘贴必须由 TauTerm 宿主明确路由。设置页不得把 `Ctrl+C`、`Ctrl+V`、`Ctrl+Insert`、`Shift+Insert` 重新绑定给其它动作。所有快捷键绑定必须含 `Ctrl` 或 `Alt`：终端是全键盘输入面，无修饰键的绑定（`:`、`Up`、`F5`）会整段截走终端程序的输入。可绑定判定与事件匹配由 `src/shortcuts/shortcut-keys.ts` 单点实现（`isBindableShortcut` / `findShortcut` / `validateBinding`），设置页只呈现拒绝原因，持久化读取时丢弃非法绑定并回落到默认值，匹配层对保留键与无修饰键一律 fail closed；由 `npm run check:shortcuts` 锁定。
- Terminal 的 DOM 生命周期必须先于 xterm renderer 生命周期：禁止在隐藏/零尺寸容器上 `open()`，禁止在 ResizeObserver、设置 effect 或 imperative API 中绕过统一调度直接调用 `FitAddon.fit()`，也禁止通过关闭 React StrictMode 掩盖 effect cleanup 竞态。解析管线失效后的“重建终端”必须销毁并重新构造实例（`surfaceEpoch` 触发重新挂载到新的宿主节点），不得复用已失效的解析状态或 renderer。
- 终端粘贴不能绕过 xterm 直接调用 Session `onData`；换行风险在 Bracketed Paste Mode 开启时可免提示，但超过 5 KiB 的大粘贴始终需要确认，以降低误粘贴导致远端/串口被大量灌入数据或 UI 短时阻塞的风险。打开右键菜单不得预读系统剪贴板，只有用户明确执行 Paste 动作后才允许读取；待确认内容只属于当时的 active Terminal，切换 Pane/Session 或断开连接必须取消。
- checkbox / radio 属于选择控件，不参与文本输入框和下拉框的统一高度规则；组件局部 CSS 可以调整对齐和间距，但不得重写其可视宽高、disabled/focus 语义或建立协议私有皮肤。
- 中英文翻译 key 必须保持结构一致，不能让某个插件只在一个语言资源中增加 key；全局错误兜底不得退回硬编码单语文案。
- renderer 只负责表现稳定的内容类型，不应吞并协议生命周期。
- StatusBar Shell 不增加 `if pluginId === ...` 式协议分支，不读取 SSH 认证、Modbus Unit、TRDP Mode 等协议私有字段；具体协议状态语义只属于插件贡献。
- StatusBar 插件贡献只能进入左侧 Session 区；右侧应用级区域不能被插件扩展。
- StatusBar 不得通过高频请求拉取大对象；插件状态项只读取轻量 summary/cursor 状态，不搬运完整历史、文件列表或地址空间。
- StatusBar 的共享 primitive 是状态栏视觉和交互语义的唯一 owner；协议 CSS 不再建立另一套 badge/action 皮肤。
- 响应式隐藏必须遵循 priority/overflow contract，不能恢复成简单 `overflow:hidden` 后依赖 DOM 顺序随机截断信息。
- 主题视觉合同只在 theme skill 维护；模块文档只描述结构所有权和信息职责。
- About 页面不复制 README 的产品 Description，避免第二份品牌定位来源。

## 代码锚点

- `src/App.tsx`
- `src/components/TabContentDispatcher.tsx`
- `src/components/Layout/StatusBar.tsx`
- `src/components/Layout/StatusBarItems.tsx`
- `src/components/Layout/StatusBarPrimitives.tsx`
- `src/components/Layout/sessionPresentation.ts`
- `src/hooks/useSessionTrafficRate.ts`
- `src/components/Terminal/Terminal.tsx`
- `src/components/Terminal/TerminalSurface.tsx`
- `src/components/Terminal/terminalTheme.ts`
- `src/components/Terminal/terminalFocus.ts`
- `src/components/Terminal/terminalCommandTarget.ts`
- `src/hooks/useTerminalActions.ts`
- `src/context/SessionLibraryContext.tsx`
- `src/components/SessionLibrary/`
- `src/components/Layout/SessionSidebar.tsx`
- `src/components/Layout/ConnectDialog.tsx`
- `src/core/session-library.ts`、`session-library-state.ts`、`session-library-projection.ts`、`session-library-query.ts`
- `src/core/terminal-renderer.ts`
- `src/core/terminal-backlog.ts`
- `src-tauri/src/app_error.rs` 与 `src/utils/appError.ts` / `src/utils/localError.ts`（AppError 信封与前端渲染）
- `src/core/plugin-registry.ts`
- `src/components/Settings/`
- `src/components/CommandPalette/`
- `src/renderers/`
- `src/i18n/`
- `src/shortcuts/`
- `src/styles/controls.css` 和 `src/styles/data-display.css`
- `src/components/common/`
- `src/context/ToastContext.tsx`（通知栈、计时、去重、暂停与可访问关闭名）
- `src/core/notification-state.ts`（通知栈纯状态机：绝对截止时间、去重、暂停与上限）
- `src/core/startup-notices.ts`（启动健康 id → 文案映射与 Info/通知分流）
- `src-tauri/src/single_instance.rs`（单实例接入与主窗口恢复）
- `src-tauri/src/lib.rs`（单实例插件注册、启动完成后标记主窗口就绪）
- `scripts/check-app-error-contract.mjs`（AppError code ↔ i18n ↔ 消费面契约门）

## 何时更新本文

修改应用壳、单实例与窗口恢复行为及其与启动健康分级的交互、全局通知/Toast 与一次性须知的分流、内容适配模型、renderer 类型/实例身份、Terminal/xterm 生命周期与 TerminalSurface 渲染所有权、终端渲染器策略、终端焦点所有权、终端命令目标/命令分发所有权、会话库侧栏/共享编辑器/Quick Open/Ctrl+Tab/批量与交换 UI、设置架构、i18n 组织、共享选择控件、插件 locale/status-bar/session-presentation 扩展、底边状态栏信息职责、快捷键/命令注册或公共 UI 所有权时，必须同步更新本文。
