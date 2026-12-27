<p align="center">
  <img src="src-tauri/icons/icon.png" width="112" alt="TauTerm logo">
</p>

<h1 align="center">TauTerm</h1>

<p align="center"><strong>Local-first engineering workbench for connected systems.</strong></p>

<p align="center">
  SSH/SFTP · Serial · Local Shell · TCP/UDP · FTP/FTPS · TFTP · Telnet · iPerf · Modbus · TRDP · RTT
</p>

<p align="center">
  <a href="https://github.com/hamburger-os/TauTerm/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/hamburger-os/TauTerm/actions/workflows/ci.yml/badge.svg?branch=master"></a>
  <a href="https://github.com/hamburger-os/TauTerm/releases"><img alt="Release" src="https://img.shields.io/github/v/release/hamburger-os/TauTerm?include_prereleases&label=release"></a>
  <a href="LICENSE"><img alt="License: MIT OR Apache-2.0" src="https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue.svg"></a>
  <img alt="Rust + Tauri" src="https://img.shields.io/badge/Rust%20%2B%20Tauri-v2-24C8DB">
</p>

<p align="center">
  <a href="https://github.com/hamburger-os/TauTerm/releases"><strong>Download</strong></a>
  · <a href="docs/community/BUILDING.md">Build</a>
  · <a href="CONTRIBUTING.md">Contribute</a>
  · <a href="README.zh-CN.md">中文</a>
</p>

TauTerm brings remote systems, embedded devices, and network-debugging workflows into one desktop workspace. It is designed for engineers who move between servers, lab devices, and industrial networks and want those contexts to share sessions, logging, automation, and a consistent UI.

Core engineering workflows are **local-first**: they are intended to remain useful without an account or cloud dependency, including in isolated lab and industrial networks.

> This README describes the current `master` branch. Packaged releases may lag behind `master`; see [CHANGELOG.md](CHANGELOG.md) for the canonical change history.

> **Upgrading to 0.7.2? Back up your TauTerm app data first.** 0.7.2 upgrades 0.7.0/0.7.1 data in place (Session Library, settings, credentials and workspace are preserved). If you are still on **0.6.x**, install **[0.7.1](CHANGELOG.md#071--2026-12-24)** first: 0.7.2 keeps only the current storage model, so a direct 0.6.x → 0.7.2 upgrade leaves legacy `sessions.json` untouched but unimported and pauses workspace autosave until you use **Back up and reset layout** in the workspace. Downgrading is not a migration path. Read the [0.7.2 changes](CHANGELOG.md#072--2026-12-27) and [0.7.0 storage details](CHANGELOG.md#070--2026-12-19) before installing.

![TauTerm workspace](docs/assets/hero-en.webp)

## Why TauTerm?

- **One engineering workspace** — terminal, device, file, network, and analysis workflows share one session-oriented desktop model.
- **Remote + embedded together** — SSH/SFTP and local shells live beside Serial, TCP/UDP, FTP/FTPS, TFTP, Telnet, iPerf, Modbus, TRDP, and RTT.
- **Local-first by design** — core debugging does not require a cloud account.
- **Extensible architecture** — protocol-specific behavior stays in modules while common session, workspace, logging, and automation capabilities are shared.
- **Cross-platform targets** — Windows, Linux, and macOS packages are produced with platform-specific capability notes.

## What it supports

| Workflow | Current `master` |
|---|---|
| SSH terminal + SFTP + remote journald | ✅ |
| FTP / FTPS client and local server | ✅ |
| Serial RS-232/485 + Text/HEX/Dual + X/Y/ZModem | ✅ |
| Local Shell with native PTY/ConPTY | ✅ |
| TCP/UDP Network Debug | ✅ |
| TFTP client/server | ✅ |
| Telnet terminal | ✅ |
| iPerf2 / iPerf3 testing | ✅ |
| Modbus RTU/ASCII/TCP client, monitor and server simulator | ✅ |
| TRDP Node + passive live/offline Monitor | ✅ |
| RTT Debug Assistant via debug probes or an existing local J-Link debug session | ✅ |
| Command sets, auto-reply, and Lua scripting with built-in examples | ✅ |
| Evidence capture (`.tauterm-capture.jsonl`) + read-only replay with marker/gap index | ✅ |
| Terminal regex search, lossless highlights/triggers, explicit opt-in split-pane broadcast input | ✅ |
| Serial RS-232 control lines (DTR/RTS/BREAK/modem status) | ✅ |
| Signal Quick Plotter with configurable framing and five numeric extractors | ✅ |
| Persistent 1–4-pane Workspace | ✅ |
| Session Library with folders, tags, favorites, search, templates and import/export | ✅ |
| Protocol Inspector + data/CRC/bit engineering tools | ✅ |

For TFTP and iPerf, the Session workbench remains usable while **disconnected**: client GET/PUT and benchmark runs are transient operations. “Connect” starts the Session's TFTP/iPerf server; “Disconnect” stops that server without hiding the client workbench. TFTP configurations that combine remote write and overwrite on a non-loopback interface require an explicit in-form risk acknowledgement before the server can start.

TRDP includes active PD/MD Node workflows and passive Monitor/capture analysis. It does **not** claim SDTv2/SDTv4 safety validation or certification.

Saved sessions live in a local SQLite **Session Library** with folders, tags, favorites, full-text-style multi-keyword search, templates, and versioned import/export. One saved configuration can produce multiple independent running instances; saving an edit does not retarget an active connection until you explicitly apply it and reconnect. Quick Open (`Ctrl+P`), most-recently-used view switching (`Ctrl+Tab`), drag-and-drop organization, batch edit of selected fields, and batch connect with existing-instance/duplicate/capacity checks are available from the session sidebar. Closing the last terminal keeps a connection alive while another channel, tracked work, an open SFTP browser view or a running session data log still uses it; disconnect and exit confirm before stopping active work. Workspace restore rebuilds panes and placeholders without connecting, starting scripts, or transferring data.

## Install

Download packaged builds from [GitHub Releases](https://github.com/hamburger-os/TauTerm/releases).

Current release targets include Windows x86_64, Linux x86_64, and macOS Apple Silicon. Packaging, signing status, and platform-specific runtime requirements are maintained in [Supported Platforms](docs/community/SUPPORTED_PLATFORMS.md).

> **macOS preview:** Current macOS packages are not Developer ID signed or Apple notarized. After confirming the DMG's SHA-256 against the Release, see [macOS first launch](docs/community/SUPPORTED_PLATFORMS.md#macos-first-launch-unsigned-preview) for a temporary workaround. Do not disable Gatekeeper globally.

## Build from source

The normal development entry is:

```bash
git clone https://github.com/hamburger-os/TauTerm.git
cd TauTerm
npm install
npm run tauri dev
```

Node.js 22, the Rust toolchain pinned by `rust-toolchain.toml`, and platform build dependencies are required. See [Building TauTerm](docs/community/BUILDING.md) for the authoritative setup guide.

## Documentation

Documentation is organized by audience instead of duplicating the same facts in several files:

- **Users and contributors:** this README, [CONTRIBUTING.md](CONTRIBUTING.md), and [docs/community/](docs/community/).
- **Architecture/design review:** [docs/README.md](docs/README.md) and [docs/modules/](docs/modules/), maintained in Chinese for the project maintainer.
- **Maintainer workflow:** [docs/maintainer/DEVELOPMENT.md](docs/maintainer/DEVELOPMENT.md) provides the Chinese daily-development and command guide.
- **Standards & authoritative references:** [docs/knowledge/](docs/knowledge/) indexes the primary specifications and upstream documentation used to validate implementations.
- **AI coding agents:** [AGENTS.md](AGENTS.md) and [`.agents/skills/`](.agents/skills/).
- **Product direction:** [docs/product/](docs/product/) describes future direction and does not imply shipped status.
- **Release history:** [CHANGELOG.md](CHANGELOG.md) is the single canonical source.

## Contributing

Contributions are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md), then use the platform setup in [docs/community/BUILDING.md](docs/community/BUILDING.md).

Architecture or behavior changes must update the corresponding design document in the same pull request; the repository enforces documentation consistency in CI.

## Security

Please report security issues through the process described in [SECURITY.md](SECURITY.md). Do not publish credentials, private keys, vulnerable endpoints, or sensitive logs in public issues.

## License

TauTerm source code is available under **MIT OR Apache-2.0** at your option. See [LICENSE](LICENSE) and [LICENSE-APACHE](LICENSE-APACHE).

Bundled or vendored third-party components keep their own licenses; see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
