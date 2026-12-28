# TauTerm 维护者开发手册

> 这份文档主要给项目维护者使用。它回答“平时开发时应该让 AI 做什么、我应该看什么、常用命令是什么”。命令本身的可执行定义仍以根目录 `package.json` 为唯一来源，本表只做中文导航。

## 1. 日常开发方式

推荐把一次开发任务分成四步：

1. **先设计**：让 AI 先阅读 `AGENTS.md`、对应 `docs/modules/*.md` 和相关 `docs/knowledge/*.md`，明确方案与标准依据。
2. **再实现**：代码和对应模块设计文档在同一个变更中完成。
3. **再验证**：执行与改动匹配的检查；涉及跨平台、native helper 或权限边界时不能只跑前端检查。
4. **最后审查文档**：你优先审查 `docs/README.md` 与被修改的模块文档，确认架构、数据流、边界与实现意图一致。

如果 AI 只修改代码，没有更新被影响的模块文档，应视为任务未完成。

## 2. 常用命令速查

| 命令 | 什么时候用 |
|---|---|
| `npm run tauri dev` | **最常用开发入口。** 构建 TRDP native helper 后启动完整桌面应用；`scripts/tauri-cli.mjs` 自动合并 `src-tauri/tauri.dev.conf.json`（`com.tauterm.desktop.dev`），vault/crash/keyring 与 Tauri 应用数据均落在开发专用目录，不读写生产数据 |
| `npm run tauri -- <子命令>` | 透传到本地 `@tauri-apps/cli`（`scripts/tauri-cli.mjs`）。仅 `dev` 在未显式传 `--config`/`-c` 时追加 `--config src-tauri/tauri.dev.conf.json`；`build`/`bundle`/`signer`/`--version` 等原样透传并保持退出码；发布与 E2E 构建继续显式传各自的 `--config` |
| `npm run dev` | 只需要 Vite 前端时使用；不代表完整 TauTerm |
| `npm run build` | TypeScript 检查并生成前端生产资源，结尾以 `check:terminal-bundle` 加载真实压缩产物校验 xterm 解析管线（不能只靠源码级检查替代） |
| `npm run test:e2e:build` | 构建独立测试标识的桌面应用；流程与外部驱动准备见 [测试文档](../community/TESTING.md#runtime-e2e) |
| `npm run test:e2e` | 执行真实 WebView 的会话创建、回环收发、异常断开与重连回归 |
| `npm run test:e2e:perf` | 在真实 WebView 中运行渲染/吞吐基准（10,000 行终端 flood 的解析/绘制耗时、rAF 帧间隔、SendBar 输入回显），写出带环境溯源的 measurement JSON；不改变默认 Runtime E2E 与故障注入 E2E 选择（测试计数与已执行证据以 [测试文档](../community/TESTING.md#runtime-e2e) 为准），规则见 [测试文档](../community/TESTING.md#renderthroughput-performance-gate-real-webview) |
| `npm run perf:render` | 本地串联 `test:e2e:perf` 与 `scripts/check-render-perf.mjs`，对默认输出执行硬下限与同类环境基线相对回归门 |
| `npm run check:render-perf` | 校验渲染/吞吐 gate 自身：缺失/过短/畸形/零样本测量、硬下限、相对回退、环境与 workload/基线不匹配、无基线类报告 `hard-floor-only` 以及 `record` 的拒绝规则 |
| `npm run check:agents` | 校验根 `AGENTS.md`、`.agents/skills/*/SKILL.md` frontmatter、命名、行数与按需参考资料引用 |
| `npm run check:updater` | 验证更新器权限投影、自动/手动检查并发、分离下载安装、失败恢复与资源生命周期 |
| `npm run check:release-signatures` | 校验发布脚本的更新签名解析：拒绝未在 trusted comment 里记录 version/file、版本不符或文件名不符的签名 |
| `npm run check:updater-trust` | 校验 updater 签名信任策略：普通发布只信 active key；仅声明的 bridge 版本可额外信任 bridge 文件列出的旧 key；过期/重复/畸形/未知 key 均 fail-closed |
| `npm run check:release-publish` | 用模拟的 gh/git 结果测试发布状态机：部分上传或丢失响应的草稿回滚、tag 对象所有权、仅空草稿清理、非空草稿阻断、SIGINT/SIGTERM 回滚与退出码保持 |
| `npm run check:macos-signing` | 用伪造 codesign/spctl 输出测试 macOS 签名证据门：unsigned/signed/notarized 声明与证据不符即失败，并生成证据与摘要（需 Linux/macOS/WSL 的 bash） |
| `npm run check:updater-release-channel` | 校验 stable/prerelease 独立更新通道：stable 只写 `latest.json`，prerelease 只写 `prerelease.json` 并维护专用 `updater-prerelease` 通道；manifest 的 version/channel、端点白名单与 bridge 密钥窗口均 fail-closed（`check:updater-trust` 已一并执行） |
| `npm run drill:updater-keys` | 离线演练 updater 密钥轮换：生成临时旧/新 key，经真实 assemble/verify/publish 状态机证明 bridge 只对声明版本生效、忘删 bridge 文件或旧 key 继续签名下一版本都会失败（`check:updater-trust` 已一并执行） |
| `npm run check:nsis-hooks` | 用 `makensis` 编译真实安装器 hooks（含从 Rust 源码抓取互斥锁常量的校验）。本地无 NSIS 时可设 `TAUTERM_NSIS_OPTIONAL=1` 跳过；CI 不跳过 |
| `npm run check:e2e-gate` | 校验 E2E 结果门自身：零用例、有跳过/挂起、有失败或未建立 WebDriver 会话的日志都必须被拒绝 |
| `npm run check:package-verification` | 本地运行包级验证自测：版本/日志/发布基线解析、`SHA256SUMS` 校验、纯 Node minisign 验签与 `verify-logs`/`verify-artifacts` 等 CLI 夹具；不安装任何软件。真实安装/升级/卸载生命周期只在 GitHub 托管 runner 的 Package Verification workflow 中执行，见 [测试文档](../community/TESTING.md) |
| `npm run check:platform-matrix` | 校验 `src-tauri/platform-matrix.json` 的结构、Windows WebView2 分发策略与 Tauri 有效配置（含 `tauri.windows.conf.json` 覆盖）一致，并确认 `SUPPORTED_PLATFORMS.md` 的生成表格与矩阵一致（改矩阵后运行 `node scripts/platform-matrix.mjs --write`） |
| `npm run check:windows-webview` | 校验 Windows WebView2 分发策略门禁自身：只接受在线 bootstrapper、矩阵与 Tauri 配置一致、生成 NSIS 模板的模式/最低版本匹配且未嵌入离线安装器载荷 |
| `npm run check:linux-udev` | 校验 Linux 调试探针 udev 规则（逐设备 VID/PID 允许列表、MODE/GROUP/uaccess、无通配规则），以及 deb/rpm 的 `/lib/udev/rules.d/70-tauterm-probes.rules` 打包映射与 AppImage 不受影响 |
| `npm run check:terminal-backlog` | 校验终端 RX 积压契约：上限低于 xterm 单次写入拒绝阈值、文本分片不切开代理对、停摆宽限随积压增长、溢出标记含丢弃字节数 |
| `npm run check:e2e-config` | 校验 E2E 专用调试端口只存在于 `tests/e2e/tauri.conf.json`：生产配置与平台覆盖不得含 `additionalBrowserArgs`/`remote-debugging`/devtools，E2E 配置必须保留 wry 默认 `--disable-features` 且不得放宽安全开关 |
| `npm run check:fault-injection` | 校验 `TAUTERM_FAULT_INJECT` 故障注入只存在于 `#[cfg(debug_assertions)]` 模块与文档/测试中；可附加 release 二进制路径扫描注入标记，发布 staging 也会扫描实际可执行文件 |
| `npm run preview` | 本地预览已经生成的前端生产资源 |
| `npm run docs:check` | 检查文档层级、链接、资产引用、README 对齐等 |
| `npm run check:changelog-history` | 校验已打 tag 发布的 CHANGELOG 段落未被改写，防止新条目误写进已发布版本；需要完整 Git 历史与 tag |
| `npm run license:check` | 检查第三方许可证、来源记录和分发 notice 契约 |
| `npm run license:cargo` | 读取完整 Cargo dependency metadata，检查缺失或需人工复核的许可证表达式 |
| `npm run trdp:build` | 单独诊断 TRDP native helper / vendored TCNOpen 构建 |
| `npm run build:release` | 正式发布前执行完整 release build |
| `npm run toolchain:check` | 检查 Rust 工具链是否与仓库锁定值一致 |
| `npm run version:check` | 检查各处版本号是否一致 |
| `npm run release:check -- X.Y.Z` | 发布前检查指定版本与 CHANGELOG |
| `npm run version:sync` | 从 `package.json` 同步 Tauri、Cargo manifest 与 `Cargo.lock` 中 TauTerm 自身版本；`package-lock.json` 由 `npm version` 维护 |
| `npm run check-com0com` | Windows com0com 分发文件与合规文件完整性检查 |
| `npm run check-reserved-region` | 检查虚拟串口测试保留区与产品常量一致 |
| `npm run check:brand-neutral-ui` | 检查产品 UI 与主题文案的品牌中性约束 |
| `npm run check:tauri-blocking` | 检查潜在阻塞的 Tauri command 是否错误地留在同步分发路径 |
| `npm run check:windows-spawn` | 检查后台子进程是否都经 `kernel::process::hidden_command` 启动（Release 是 GUI 子系统，裸 `Command::new` 会闪出控制台窗口） |
| `npm run check:runtime-errors` | 检查全局前端异常是否进入统一日志且公共错误文案已国际化；并运行诊断格式化行为测试（`AppError` 信封必须序列化为 `code | params | detail`，不能退化成 `[object Object]`） |
| `npm run check:terminal-clipboard` | 检查终端复制/粘贴快捷键、统一 paste 路径、焦点恢复和多行粘贴安全规则 |
| `npm run check:conpty` | 检查随包 ConPTY 引擎（`conpty.dll` + `OpenConsole.exe`）的文件哈希、来源记录、驱动接线与 Windows 打包映射 |
| `npm run check:terminal-cell-grid` | 检查终端行高设备像素对齐算法：所有支持缩放/字体组合都得到整数 CSS 行高，100% 等已对齐场景不被改写 |
| `npm run check:terminal-screen` | 检查终端「字节 → 单元格」契约：用与宿主一致的 xterm 选项回放抓取到的半块像素画输出，锁定字符、行首缩进与逐格 24 位前景/背景色；并锁定 ED2 保留回滚、ED3/宿主 `clear()` 删除回滚的清屏语义 |
| `npm run check:terminal-commands` | 检查终端宿主命令单一来源与 RTT 清屏回放：action 只在 `useTerminalActions` 注册一次（其他文件再注册即失败）、清屏焦点归还、RTT 水位按 `generation:channel` 隔离且生成自 runtime snapshot、清屏不删除记录数据、旧 per-view 终端目标保持删除 |
| `npm run check:terminal-surface` | 检查终端呈现单一来源：只有 `TerminalSurface` 可以构造 xterm 与主题，禁止第二套终端皮肤和非法 `transparent` 背景关键字 |
| `npm run check:terminal-bundle` | 检查终端构建产物：加载真实的 `dist/assets/xterm-*.js`，验证 DECRQM 有 DECRPM 应答、DECSCUSR 不中断解析、后续文本仍能进入屏幕（`npm run build` 自动执行；源码级检查看不到压缩器误编译） |
| `npm run check:shortcuts` | 检查快捷键绑定契约：无修饰键、终端保留键与冲突绑定被拒绝，匹配层对无修饰键 fail closed（持久化过滤与页面接线由 `check:terminal-clipboard` 锁定） |
| `npm run test:terminal-theme` | 单元测试终端主题构造器：三主题背景恒为 `rgba(0, 0, 0, 0)`、16 色 ANSI 完整、缺失四色 token 必须抛错 |
| `npm run check:i18n-usage` | 检查核心 UI 静态 i18n key 是否同时存在于 en-US / zh-CN（插件与运行时合并命名空间除外） |
| `npm run check:app-error-contract` | 校验 `AppError` 前后端契约：Rust 发出的每个错误 code（含 `AppError::new` 字面量/常量与 `LocalShellError::new`、`RttErrorCode::as_str`、`SftpErrorCode::app_code` 等映射字面量）及每个 `frontendError("ui_*")` 在 en-US / zh-CN `appErrors` 都有文案且占位符/键集合一致；拒绝迁移面上的 `String(error)`、`${error}`、`error.message` 原始渲染（允许列表仅限信封实现与纯诊断 helper）、Rust 事件 `"error":` 字段的原始字符串/`format!` 表达式（`#[cfg(test)]` 夹具除外）以及迁移后事件消费者对 payload 错误的原始渲染；拒绝分类站点中的错误/日志文案子串判断；附带通过/失败夹具自测 |
| `npm run check:engineering-tools` | 检查 CRC 标准向量、严格数值/位运算转换以及 Modbus/AT 协议解析合同 |
| `npm run check:sendbar` | 检查发送 payload、循环发送背压、SendBar 会话态/工程资产边界、运行快照与统一确认弹窗合同 |
| `npm run check:status-bar` | 检查底部状态栏字节/速率格式化、会话切换生命周期与传输状态本地化合同 |
| `npm run check:startup-health` | 检查启动健康 id ↔ 中英文文案映射、Info/Degraded 通知分流、旧会话须知持久确认、右下通知栈状态机（稳定截止时间/去重/暂停/上限），以及可访问关闭名合同 |
| `npm run check:file-transfer` | 检查文件传输 transfer_id、事件完成顺序、SFTP 测速/100% 语义以及窄栏状态条可达性合同 |
| `npm run check:file-manager` | 检查文件管理器符号链接契约：`entry_type` 单一真源、链接解析只在激活路径、远程文档绑定 `resolvedPath` 与拒绝重指向保存 |
| `npm run check:journald` | 检查 journald 历史分页方向、精确 `hasMore`、实时批量事件、搜索语义、任务取消与紧凑列表窗口化合同 |
| `npm run check:product-integrity` | 检查插件单一来源、工程资产持久化、日志可观测性、SSH 主机信任与 Pane UI 结构合同 |
| `npm run check:split-layout` | Workspace/Split View 几何、持久化、稳定通道槽位与 1/2/2×2 Pane 不变量回归 |
| `npm run check:session-buffer` | 会话启动数据缓冲回归 |
| `npm run check:session-lifecycle` | 会话代次、子连接归属、传输终态、Workspace 通道槽位/重绑及 RTT/Network 真实 store 的异步竞态与首包行为回归 |
| `npm run check:session-library` | 会话库目录快照/增量序列、筛选与搜索排序、模板/视图分组合同，以及 10,000 资产下的目录投影压力回归（纯前端模型） |
| `npm run check:session-library-types` | 从 Rust DTO 重新生成并校验 `src/core/generated/` 的 TypeScript 合同是否最新（ts-rs） |
| `npm run perf:session-library` | 隔离 E2E 调试应用的确定性 10k 会话库真实 WebView 交互基准，并按冻结 p95 预算门禁（需匹配 WebDriver） |
| `npm run check:phase5` | Quick Open、MRU Ctrl+Tab、拖放载荷、批量编辑/连接、模板/交换决策与共享侧栏静态合同回归 |
| `npm run check:runtime-guards` | 运行任务摘要、guard 修订令牌/陈旧确认、断开预检与退出保护纯逻辑（无任务不提示、dirty/任务阻止、失败保留、成功清理）及静态接线合同 |
| `npm run check:icons -- --strict` | 图标资产严格检查 |
| `npm run prompt:icon -- <key>` | 按图标语义规范生成提示词 |
| `npm run preview:icons` | 生成图标小尺寸/主题预览 |
| `npx tsc --noEmit` | 仅做 TypeScript 类型检查 |
| `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check` | Rust 格式检查 |
| `cargo clippy --locked --all-targets --no-deps --manifest-path src-tauri/Cargo.toml -- -D warnings` | Rust 严格静态检查 |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml` | Rust 测试 |

新增、删除或重命名 npm script 时，应同步调整本速查表，但不要在这里复制 script 的实际命令字符串。真实桌面 E2E、性能合同、长稳 soak 与依赖安全工作流见 [测试与可靠性文档](../community/TESTING.md)。

## 3. 我应该看哪些文档

| 情况 | 优先审查 |
|---|---|
| 总体架构改变 | `docs/README.md` |
| 某个功能/协议改变 | 对应 `docs/modules/*.md` |
| 是否符合协议/平台标准 | 对应 `docs/knowledge/*.md` |
| 产品方向改变 | `docs/product/*.md` |
| 构建/平台/发布流程改变 | `docs/community/*.md` |
| 安全漏洞报告方式 | `SECURITY.md` |
| 第三方许可与来源 | `THIRD_PARTY_LICENSES.md` |
| 已完成版本变化 | `CHANGELOG.md` |

## 4. 开发任务的文档验收问题

审查一次重要改动时，可以只问下面几件事：

- 这个改动属于哪个模块，模块职责有没有变？
- 数据从哪里进入、由谁拥有、在哪里释放？
- 持久化状态与运行时状态有没有混在一起？
- 是否新增权限、native helper、第三方库或外部标准依赖？
- 是否改变用户能看到的工作流？
- 对应模块文档有没有同步？
- 对应知识文档中的权威依据是否仍正确？
- 是否增加了需要长期维护的新重复事实？

## 5. 发布前

发布流程以 [社区发布文档](../community/RELEASING.md) 为准。维护者只需要特别确认：

1. `CHANGELOG.md` 已准确覆盖本版本全部合并内容，发布段与新的空 `Unreleased` 段边界正确；
2. `npm run docs:check`、`npm run license:check` 和需要时的 `npm run license:cargo` 通过；
3. 版本/工具链检查通过，`package.json`、npm lock、Tauri、Cargo manifest 与 `Cargo.lock` 版本一致；
4. CI 三平台与 PR Runtime E2E 已完成；
5. 正式 Release 会在 exact SHA 上重新执行 CI、TRDP Native、Runtime E2E、依赖安全、性能合同与 release reliability qualification，不使用旧 workflow 结果替代；
6. Windows Runtime E2E 只有 `passed` / `failed` 两种结果，发布处理直接遵循 [社区发布文档](../community/RELEASING.md) 的唯一规则，本手册不维护第二套 SHA attestation 流程；
7. 第三方源码、许可证和二进制分发方式没有在本版本中发生未记录变化。
