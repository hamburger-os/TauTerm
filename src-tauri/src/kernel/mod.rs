//! TauTerm 微内核模块
//!
//! 当前内核模块提供平台能力，不包含任何协议实现或业务 UI 组件。
//! 所有会话类型（Serial、SSH、Telnet 等）均作为插件注册到 Plugin Runtime。
//!
//! ## 模块
//!
//! - `config_store`    — 版本化非敏感 KV/工程资产存储，命名空间隔离与磁盘持久化
//! - `plugin_runtime`  — canonical PluginManifest、ProtocolAdapter 与类型化 contribution 的唯一运行时目录
//! - `plugin_adapter`  — ProtocolAdapter trait + protocol/session capability definitions
//! - `file_transfer`   — 统一文件传输 trait（FileTransfer）+ 进度/取消抽象
//! - `session_store`   — 会话存储、I/O 生命周期、统计采集
//! - `theme_engine`    — CSS 变量生成、运行时主题切换、插件 token 注入
//! - `log_engine`      — 生产者-消费者异步日志引擎，系统事件 + 会话数据日志
//! - `log_filename`    — System/Session 共用的按 segment 创建时间可排序文件名协议
//! - `log_writer`      — 单日志文件写入器，格式化（text/hex/dual）、自动分卷
//! - `charset`         — 字符编码转码（UTF-8 ↔ GBK/Big5/Shift-JIS 等，发送转码 + 日志解码）
//! - `process`         — 子进程可见性：桌面构建上唯一允许的后台进程启动入口

pub mod charset;
pub mod config_store;
pub mod data_batcher;
pub mod evidence_capture;
pub mod file_transfer;
pub mod log_engine;
pub mod log_filename;
pub mod log_writer;
pub mod persistence;
pub mod plugin_adapter;
pub mod plugin_runtime;
pub mod process;
pub mod script_engine;
pub mod session_library;
pub mod session_store;
pub mod signal_pipeline;
pub mod theme_engine;
