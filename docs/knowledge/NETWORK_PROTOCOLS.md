# 网络协议权威知识索引

## TCP / UDP

### 权威来源

- TCP — RFC 9293: https://www.rfc-editor.org/rfc/rfc9293
- UDP — RFC 768: https://www.rfc-editor.org/rfc/rfc768
- IPv4 multicast / IGMP 等行为应按对应 IETF RFC 与操作系统 socket API 共同核对。

### TauTerm 适用范围

Network Debug 的 TCP 是可靠字节流；UDP 是保留 datagram 边界的无连接消息。实现不能把 TCP 的“连接/流”语义直接套到 UDP，也不能丢失 UDP 的单报文来源信息。

内部设计：[NETWORK.md](../modules/NETWORK.md)。

## SSH

### 权威来源

- SSH Architecture — RFC 4251: https://www.rfc-editor.org/rfc/rfc4251
- SSH Authentication — RFC 4252: https://www.rfc-editor.org/rfc/rfc4252
- SSH Transport Layer — RFC 4253: https://www.rfc-editor.org/rfc/rfc4253
- SSH Connection Protocol — RFC 4254: https://www.rfc-editor.org/rfc/rfc4254
- SSH Extension Negotiation / `server-sig-algs` — RFC 8308: https://www.rfc-editor.org/rfc/rfc8308
- RSA SHA-2 Signature Algorithms — RFC 8332: https://www.rfc-editor.org/rfc/rfc8332
- `russh` client API / negotiated RSA hash behavior: https://docs.rs/russh/

TauTerm 的多终端 child channel 语义应以 SSH Connection Protocol 的 channel 模型和当前 `russh` 行为共同校验。RSA 用户认证不能把 SHA-2 算法硬编码成与服务器能力无关的常量；服务端提供 `server-sig-algs` 时按协商结果选择，且默认不静默降级到旧式 `ssh-rsa`/SHA-1。SSH 用户认证还必须保留 RFC 4252 的 `partial success` 与“可继续认证方法”语义，不能把多阶段认证统一压平成普通认证失败。

## SFTP

SFTP 没有最终发布为 IETF RFC。TauTerm 当前依赖 `russh-sftp`，其实现目标是 SFTP v3；文档中不要把“SFTP v3”写成“RFC 标准”，需要实现扩展时应优先确认 `russh-sftp` 实际支持范围。

### 权威来源

- SSH 子系统请求（subsystem request）— RFC 4254 §6.5: https://www.rfc-editor.org/rfc/rfc4254#section-6.5
- SFTP v3 草案（含 `SSH_FXP_REALPATH`、`SSH_FXP_EXTENDED` 等）: https://datatracker.ietf.org/doc/html/draft-ietf-secsh-filexfer-02
- `russh-sftp` 官方 crate 文档: https://docs.rs/russh-sftp/
- OpenSSH `sftp` 客户端（起始目录通过 `realpath(".")` 发现）: https://github.com/openssh/openssh-portable/blob/master/sftp.c
- OpenSSH `PROTOCOL` 扩展清单: https://github.com/openssh/openssh-portable/blob/master/PROTOCOL
  - `posix-rename@openssh.com`：原子 rename/覆盖语义
  - `fsync@openssh.com`：提交前 flush/持久化
  - `limits@openssh.com`：服务端限制查询
  - `hardlink@openssh.com`：硬链接
  - `expand-path@openssh.com`：`~` 展开
- OpenSSH 9.0 发布说明（`scp` 默认改用 SFTP 协议）: https://www.openssh.com/txt/release-9.0

### TauTerm 适用范围

文件管理实现必须区分 `stat` 与 no-follow/`lstat` 语义；递归树默认不跟随 symbolic link。符号链接解析依赖 `SSH_FXP_READLINK`（链接目标原文）与 `SSH_FXP_REALPATH`（规范化路径），跟随后的类型由 `SSH_FXP_STAT` 判定；具体错误类别与操作语义由 [SSH.md](../modules/SSH.md) 的模块契约定义。覆盖文件不能依赖“直接 create 后失败再删除”的模式，因为便利 `create()` 会 truncate 已有文件；TauTerm 使用 `CREATE | EXCLUDE` 创建新对象/临时文件，并通过同目录临时产物与 rename 提交边界保护正式目标。SFTP v3 草案未覆盖、需要扩展能力时（例如原子覆盖、fsync、`~` 展开），必须按 OpenSSH 扩展名称核对上游语义，并确认 `russh-sftp` 实际支持范围。

内部设计：[SSH.md](../modules/SSH.md)、[TRANSFER.md](../modules/TRANSFER.md)。

## Telnet

### 权威来源

- Base Telnet — RFC 854: https://www.rfc-editor.org/rfc/rfc854
- Telnet Option Specifications — RFC 855: https://www.rfc-editor.org/rfc/rfc855
- Binary Transmission — RFC 856: https://www.rfc-editor.org/rfc/rfc856
- Echo — RFC 857: https://www.rfc-editor.org/rfc/rfc857
- Suppress Go Ahead — RFC 858: https://www.rfc-editor.org/rfc/rfc858
- NAWS — RFC 1073: https://www.rfc-editor.org/rfc/rfc1073

TauTerm 的 option negotiation、local echo 和窗口尺寸更新需要同时满足协议状态机与当前 telnet crate 的能力。

## FTP / FTPS

- FTP 基础协议、回复和文件操作见 [RFC 959](https://www.rfc-editor.org/rfc/rfc959)。
- 被动数据连接、IPv6 与 NAT 扩展见 [RFC 2428](https://www.rfc-editor.org/rfc/rfc2428)。
- 文件名国际化和能力协商见 [RFC 2640](https://www.rfc-editor.org/rfc/rfc2640)、[RFC 2389](https://www.rfc-editor.org/rfc/rfc2389)，机器可读目录列表见 [RFC 3659](https://www.rfc-editor.org/rfc/rfc3659)。
- 显式 FTPS 协商、TLS 配置和服务端身份验证见 [RFC 4217](https://www.rfc-editor.org/rfc/rfc4217)、[RFC 9325](https://www.rfc-editor.org/rfc/rfc9325) 和 [RFC 9525](https://www.rfc-editor.org/rfc/rfc9525)。

具体支持范围见 [NETWORK.md](../modules/NETWORK.md#ftp--ftps)。

## TFTP

### 权威来源

- TFTP Revision 2 — RFC 1350: https://www.rfc-editor.org/rfc/rfc1350
- TFTP Option Extension — RFC 2347: https://www.rfc-editor.org/rfc/rfc2347
- Blocksize Option — RFC 2348: https://www.rfc-editor.org/rfc/rfc2348
- Timeout Interval / Transfer Size — RFC 2349: https://www.rfc-editor.org/rfc/rfc2349
- Windowsize Option — RFC 7440: https://www.rfc-editor.org/rfc/rfc7440

当前 `tftpd 1.0` 上游声明覆盖 RFC 1350、2347、2348、2349 和 7440；TauTerm 的具体 UI/配置只应声称自身实际暴露和验证过的子集。安全暴露策略是 TauTerm 产品边界，不是 TFTP RFC 本身提供的权限系统。

## iperf

iperf2/iperf3 是工具协议实现，不是同一个 IETF wire standard，也不能假设互通。

- iperf3 官方 ESnet 文档: https://software.es.net/iperf/
- iperf2 官方项目: https://sourceforge.net/projects/iperf2/
- TauTerm vendored riperf3 上游: https://github.com/therealevanhenry/riperf3

TauTerm 的 iperf3 行为还必须参考 `src-tauri/vendor/riperf3/VENDOR-NOTES.md`，因为当前代码是有下游修改的 vendored fork。

## Modbus

Modbus RTU / ASCII / TCP 的规范性来源、framing、地址、功能码、异常和重试边界统一维护在专用 [MODBUS.md](MODBUS.md)。本文件不再复制 Modbus 协议事实。

当前实现设计见 [模块文档 MODBUS.md](../modules/MODBUS.md)；Protocol Inspector 的离线解析能力见 [OBSERVABILITY_TOOLS.md](../modules/OBSERVABILITY_TOOLS.md)。

## NMEA 0183

### 权威来源

- NMEA 0183 官方标准入口: https://www.nmea.org/nmea-0183.html

NMEA 0183 标准正文受 NMEA 发布和许可约束；仓库只保存权威入口与 TauTerm 的适用边界，不复制标准正文。当前 Protocol Inspector 只提供常见 ASCII sentence framing、talker/type/字段拆分、XOR checksum，以及少量常用 GGA/RMC 字段的通用解释，不声明覆盖所有 sentence、厂商扩展或 NMEA 合规认证。

内部设计：[OBSERVABILITY_TOOLS.md](../modules/OBSERVABILITY_TOOLS.md)。
