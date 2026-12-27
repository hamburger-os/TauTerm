<p align="center">
  <img src="src-tauri/icons/icon.png" width="112" alt="TauTerm logo">
</p>

<h1 align="center">TauTerm</h1>

<p align="center"><strong>面向连接系统的本地优先工程工作台。</strong></p>

<p align="center">
  SSH/SFTP · 串口 · 本地 Shell · TCP/UDP · FTP/FTPS · TFTP · Telnet · iPerf · Modbus · TRDP · RTT
</p>

<p align="center">
  <a href="https://github.com/hamburger-os/TauTerm/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/hamburger-os/TauTerm/actions/workflows/ci.yml/badge.svg?branch=master"></a>
  <a href="https://github.com/hamburger-os/TauTerm/releases"><img alt="Release" src="https://img.shields.io/github/v/release/hamburger-os/TauTerm?include_prereleases&label=release"></a>
  <a href="LICENSE"><img alt="License: MIT OR Apache-2.0" src="https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue.svg"></a>
  <img alt="Rust + Tauri" src="https://img.shields.io/badge/Rust%20%2B%20Tauri-v2-24C8DB">
</p>

<p align="center">
  <a href="https://github.com/hamburger-os/TauTerm/releases"><strong>下载</strong></a>
  · <a href="docs/community/BUILDING.md">构建</a>
  · <a href="CONTRIBUTING.md">参与贡献</a>
  · <a href="README.md">English</a>
</p>

TauTerm 把远端系统、嵌入式设备和网络调试工作流放进同一个桌面工作区。它面向需要在服务器、实验室设备和工业网络之间切换的工程师，让这些上下文共享 Session、日志、自动化和一致的操作方式。

核心工程流程采用 **本地优先** 设计：即使没有账号或云服务，也应能在实验室、工厂和隔离网络中完成主要调试工作。

> 本 README 描述当前 `master` 分支。正式安装包可能滞后于 `master`；版本变化的唯一权威记录见 [CHANGELOG.md](CHANGELOG.md)。

> **升级到 0.7.2 前，请先备份 TauTerm 应用数据。** 0.7.2 会原地升级 0.7.0/0.7.1 的数据（会话库、设置、凭据与工作区均保留）。如果你仍在使用 **0.6.x**，请先安装 **[0.7.1](CHANGELOG.md#071--2026-12-24)**：0.7.2 只保留当前存储模型，直接从 0.6.x 升级到 0.7.2 时，旧版 `sessions.json` 会原样保留但不会导入，旧版工作区布局会暂停自动保存，直到你在工作区执行 **备份并重置布局**。降级不是迁移路径。安装前请阅读 [0.7.2 变更](CHANGELOG.md#072--2026-12-27) 与 [0.7.0 存储迁移细节](CHANGELOG.md#070--2026-12-19)。

![TauTerm 工作区](docs/assets/hero-zh-CN.webp)

## 为什么是 TauTerm？

- **一个工程工作区** —— 终端、设备、文件、网络与分析工作流使用统一的 Session 模型。
- **远端与嵌入式并列** —— SSH/SFTP、本地 Shell 与串口、TCP/UDP、FTP/FTPS、TFTP、Telnet、iPerf、Modbus、TRDP、RTT 处于同一工作台。
- **本地优先** —— 核心调试能力不依赖云账号。
- **可扩展架构** —— 协议语义留在模块中，Session、Workspace、日志和自动化等公共能力统一复用。
- **跨平台目标** —— Windows、Linux、macOS 均有发布目标，并明确记录平台差异。

## 当前支持

| 工作流 | 当前 `master` |
|---|---|
| SSH 终端 + SFTP + 远端 journald | ✅ |
| FTP / FTPS 客户端和本地服务端 | ✅ |
| 串口 RS-232/485 + Text/HEX/Dual + X/Y/ZModem | ✅ |
| 原生 PTY/ConPTY 本地 Shell | ✅ |
| TCP/UDP 网络调试 | ✅ |
| TFTP 客户端/服务端 | ✅ |
| Telnet 终端 | ✅ |
| iPerf2 / iPerf3 测试 | ✅ |
| Modbus RTU/ASCII/TCP 客户端、监视与服务端模拟器 | ✅ |
| TRDP Node + 被动实时/离线 Monitor | ✅ |
| RTT 调试助手：调试探针或已有本机 J-Link 调试会话 | ✅ |
| 指令集、自动应答和 Lua 脚本，附内置示例 | ✅ |
| 证据级会话抓包（`.tauterm-capture.jsonl`）与带标注/Gap 索引的只读回放 | ✅ |
| 终端正则搜索、无损高亮/触发器、显式 opt-in 的分屏广播输入 | ✅ |
| 串口 RS-232 控制线（DTR/RTS/BREAK/调制解调器状态） | ✅ |
| 可配置成帧与五种数值提取器的快捷波形图 | ✅ |
| 可持久化的 1–4 分屏 Workspace | ✅ |
| 会话库：文件夹、标签、收藏、搜索、模板与导入导出 | ✅ |
| 协议检查器 + 数据/CRC/位工程工具 | ✅ |

对于 TFTP 与 iPerf，Session 工作区本身可在**未连接**状态使用：客户端 GET/PUT 或测速任务属于瞬态操作；“连接”只启动该 Session 的 TFTP/iPerf 服务端，“断开”停止服务端但不隐藏客户端工作台。TFTP 若在非回环接口上同时开启远程写入和覆盖，配置页必须显式确认风险后才允许启动服务端。

TRDP 包含主动 PD/MD Node 与被动 Monitor/抓包分析，但**不声明** SDTv2/SDTv4 安全验证或安全认证能力。

保存的会话统一放在本地 SQLite **会话库**中，支持文件夹、标签、收藏、多关键词搜索、模板以及版本化导入/导出。一份保存配置可以打开多个相互独立的运行实例；保存编辑不会隐式改变活动连接，需显式应用最新配置并重连。侧栏提供 Quick Open（`Ctrl+P`）、按最近激活顺序切换的视图切换器（`Ctrl+Tab`）、拖放整理、只写勾选字段的批量编辑，以及先检查已有实例/重复目标/容量的批量连接。关闭最后一个终端时，只要仍有其它通道、已登记的工作、打开的 SFTP 浏览视图或运行中的会话数据日志在使用该连接，连接就会保持；断开与退出会在停止进行中的工作前请求确认。恢复分屏布局只重建 Pane 与占位视图，不会自动连接、启动脚本或传输数据。

## 安装

请从 [GitHub Releases](https://github.com/hamburger-os/TauTerm/releases) 下载正式构建。

当前发布目标包括 Windows x86_64、Linux x86_64 与 macOS Apple Silicon。安装包类型、签名状态和平台运行时依赖统一维护在 [支持平台](docs/community/SUPPORTED_PLATFORMS.md)。

> **macOS 预览版：** 当前 macOS 包没有使用 Developer ID 签名，也未经过 Apple 公证。请先核对 DMG 的 SHA-256 与 Release 一致，再查看 [macOS 首次启动说明](docs/community/SUPPORTED_PLATFORMS.md#macos-first-launch-unsigned-preview) 中的临时办法。请勿全局关闭 Gatekeeper。

## 从源码构建

常规开发入口：

```bash
git clone https://github.com/hamburger-os/TauTerm.git
cd TauTerm
npm install
npm run tauri dev
```

需要 Node.js 22、由 `rust-toolchain.toml` 固定的 Rust 工具链，以及对应平台的构建依赖。完整环境说明见 [源码构建指南](docs/community/BUILDING.md)。

## 文档

文档按读者分层，而不是在多个文件里重复维护同一事实：

- **用户与社区开发者：** 本 README、[CONTRIBUTING.md](CONTRIBUTING.md) 和 [docs/community/](docs/community/)。
- **架构/方案审查：** [docs/README.md](docs/README.md) 与 [docs/modules/](docs/modules/)，使用中文供项目维护者审查。
- **维护者开发操作：** [docs/maintainer/DEVELOPMENT.md](docs/maintainer/DEVELOPMENT.md) 保存中文日常开发流程与命令速查。
- **标准与权威知识：** [docs/knowledge/](docs/knowledge/) 索引实现协议/平台能力时应核对的原始标准和上游官方资料。
- **AI 编码代理：** [AGENTS.md](AGENTS.md) 与 [`.agents/skills/`](.agents/skills/)。
- **产品方向：** [docs/product/](docs/product/) 描述未来方向，不代表已经交付。
- **版本历史：** [CHANGELOG.md](CHANGELOG.md) 是唯一权威来源。

## 参与贡献

欢迎贡献。请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，再按照 [源码构建指南](docs/community/BUILDING.md) 配置环境。

如果修改架构或行为，Pull Request 必须同步更新对应设计文档；CI 会执行文档一致性检查。

## 安全

安全问题请按照 [SECURITY.md](SECURITY.md) 中的流程报告。请勿在公开 Issue 中提交凭据、私钥、敏感端点或敏感日志。

## 许可证

TauTerm 源代码采用 **MIT OR Apache-2.0** 双许可证，可任选其一。详见 [LICENSE](LICENSE) 与 [LICENSE-APACHE](LICENSE-APACHE)。

随项目分发或 vendoring 的第三方组件保留各自许可证，清单见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
