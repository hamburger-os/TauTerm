# Supported Platforms / 支持平台

This file is the canonical repository document for current packaging targets and important platform-specific runtime requirements.

本文是当前打包目标与平台运行时差异的权威文档。

## Current release targets

| Platform | Architecture | Packages | Status |
|---|---|---|---|
| Windows | x86_64 | NSIS installer | Supported release target |
| Linux | x86_64 | `.deb`, `.rpm`, `.AppImage` | Supported release target |
| macOS | Apple Silicon / aarch64 | `.dmg` + updater app archive | Tech preview release target |

Windows ARM64, macOS Intel, and other architectures are not current packaged release targets unless the release workflow changes.

## Support matrix

The table below is generated from `src-tauri/platform-matrix.json`, which is also the source the
application reads at runtime (via `PlatformProfile`) and CI checks. Do not hand-edit the block;
edit the matrix and run `node scripts/platform-matrix.mjs --write`.

<!-- platform-matrix:start -->
| 平台 | OS / 架构 | 安装包 | 最低 OS | 最低 WebView | 运行时依赖 |
|---|---|---|---|---|---|
| Windows 10 22H2 / Windows 11（x64） | windows / x86_64 | NSIS | `19045` (windows-build) | `131.0.2903.86` (webview2) | Microsoft Edge WebView2 Evergreen Runtime（安装时若缺失，由安装器联网自动安装；已有合格运行时不会下载）；实时抓包另需用户自备 Npcap |
| glibc ≥ 2.35 的 x64 发行版（Ubuntu 22.04 / Debian 12 基线） | linux / x86_64 | deb / rpm / AppImage | `2.35` (glibc) | `2.36.0` (webkit2gtk-4.1) | libwebkit2gtk-4.1-0、libgtk-3-0、libsoup-3.0-0、libjavascriptcoregtk-4.1-0；实时抓包需系统 libpcap；RTT 调试探针（J-Link、CMSIS-DAP、ST-Link 等 probe-rs 支持的探针）需 udev 规则（随 deb/rpm 安装；AppImage 需手动安装） |
| macOS 12+（Apple Silicon） | macos / aarch64 | DMG / .app | `12.0` (macos-version) | `12.0` (wkwebview) | WKWebView 随系统提供；实时抓包需系统 libpcap；RTT 调试探针无需 udev，通常无需额外驱动 |
<!-- platform-matrix:end -->

Supported means "this repository publishes a package for it and declares the floors above".
Anything outside the table is not a supported target, even if it happens to launch.

## Uncovered by automated evidence

These cases are **not** covered by current automated evidence; they remain explicit manual
release checks or known gaps rather than implied support. The verification layers and the
manual release checklist are owned by [TESTING.md](TESTING.md).

- **WebView versions at the declared floors.** Automated real-WebView E2E has run against
  WebView2 158.0.4370.61 (hosted elevated runner) and 159.0.4402.55 (local non-elevated host), and
  on the hosted Ubuntu 22.04 runner with its current WebKitGTK. The hosted Windows package
  verification additionally launched TauTerm with a visible main window and clean startup logs on
  WebView2 131.0.2903.86 (Server 2022, 2026-12-15); it does not replace the full E2E assertion
  suite on that runtime. WebKitGTK 2.36.0 and WKWebView on macOS 12 remain declared floors without
  measured passes.
- **Windows standard-user install/update/uninstall and UAC prompts.** The real-WebView smoke now
  runs on the hosted elevated Windows runner and hosted package verification covers installing,
  launching and uninstalling the current package on a Server image. Upgrading from the published
  baseline and the com0com ownership/preservation scenarios need the full verifier mode on a real
  Windows 10/11 host (Server `setupc` does not exit after creating the driver pair); standard-user
  UAC/consent flows and interactive installers are not automated.
- **Windows WebView2 bootstrapper and minimum-version upgrade.** Hosted Windows runners already
  provide a qualifying WebView2 runtime, so the installer's online-bootstrapper path (runtime
  absent) requires a clean Windows 10 22H2 / Windows 11 VM without WebView2, and the Edge Update
  path (runtime below the matrix floor) requires a machine with an older-than-floor runtime; see
  [TESTING.md](TESTING.md#manual-validation-that-still-matters).
- **DPI scaling changes, multi-monitor moves, sleep/resume and GPU/WebView compositor memory
  behavior.** Contract tests cover cell-grid replanning and backlog bounds; they do not exercise
  the real display/GPU stack.
- **Windows multi-user uninstall cleanup.** The elevated uninstaller removes the vault, crash,
  ledger and bundle-id data of the user profile running the uninstall (`SetShellVarContext current`);
  other local users' profiles on the same machine are intentionally not enumerated or deleted.
- **Rendering/throughput baselines on self-hosted runners and non-Windows WebViews.** The
  real-WebView render gate has recorded baselines for the developer Windows 11 host (WebView2
  159.0.4402.55), the `windows-2025` hosted runner (WebView2 158.0.4370.61, recorded from a
  hard-floor-only run and enforced relatively by later runs) and the `selfhosted-windows-x64`
  class measured on the maintainers' self-managed Windows 11 host. The workflow supports a
  self-hosted Windows runner labelled `tauterm-render-perf`, but no GitHub-registered self-hosted
  runner has executed it in this environment, and other self-hosted hosts need their own
  baseline/class. Linux/macOS WebKit rendering performance, direct WebGL paint observation, and
  GPU/display-scaling diversity are not covered by this gate and remain manual validation.
- **macOS Gatekeeper/notarization on real hardware.** Current packages are unsigned and
  unnotarized; the release gate records the real `codesign` / `spctl` outcome instead of
  claiming a signed build.
- **Linux distributions beyond the Ubuntu 22.04 build baseline and live J-Link/RTT access with
  the packaged udev rules.** Build and packaging contracts do not prove every distribution's
  group policy or real USB permissions.
- **Physical serial adapters, third-party com0com installations, Npcap/libpcap capture and real
  TRDP networks.**
- **Windows Authenticode signing and SmartScreen reputation.** See the signing status below.

## Signing and updater status

TauTerm's Tauri updater artifacts are signed and verified by the release pipeline. Platform-native distribution signing/notarization is separate from updater signing.

- Tauri updater signing is mandatory for published updater artifacts and is verified by the release pipeline.
- Windows Authenticode publisher signing is **not enabled in the current development-stage release process**. Current NSIS packages and TauTerm-owned Windows binaries may therefore be unsigned at the publisher/Authenticode layer and can trigger Windows reputation/SmartScreen warnings. Authenticode + RFC 3161 timestamping remains a planned release-trust milestone before TauTerm is treated as a fully production-distributed Windows desktop product.
- macOS remains a tech preview: current `.app` and DMG packages have no Developer ID signature or Apple notarization. Tauri may emit only an ad-hoc signature for the bundle. Tauri updater signatures authenticate updates but do not replace Apple distribution signing or notarization. The release workflow runs a fail-closed signing gate against the real built app (`codesign --verify`, `spctl -a -vvv`), records the actual results as evidence, and treats "unsigned" as a declared state rather than a verified signature. See [RELEASING.md](RELEASING.md).
- Linux packages use the Ubuntu 22.04 release environment as the current build baseline.

The release workflow is the authority for the actual artifact set.

### macOS first launch (unsigned preview)

A Safari-downloaded macOS package carries the quarantine attribute, and Gatekeeper may block its first launch with a misleading "damaged" message even when the DMG is intact. This is the current release-trust limitation, not file corruption.

Only when the downloaded DMG's SHA-256 matches the asset digest shown on its GitHub Release (or its `SHA256SUMS` asset):

1. Check the downloaded file with `shasum -a 256 <downloaded.dmg>` and confirm the result matches the official digest.
2. Open the DMG and drag `TauTerm.app` to `/Applications`.
3. Remove the quarantine attribute from that installed app only:

   ```bash
   xattr -dr com.apple.quarantine /Applications/TauTerm.app
   ```

4. Open `TauTerm` normally.

Removing the attribute bypasses Gatekeeper's quarantine assessment for that app. Treat this as a temporary workaround for a checksum-verified official preview build, not as a repair: do not disable Gatekeeper globally or apply it to a mismatched or untrusted download. A permanent fix requires Developer ID signing and Apple notarization of the release artifacts.

## TRDP

TRDP Node uses the bundled TauTerm native sidecar built from vendored TCNOpen source.

Live Monitor capture additionally depends on platform capture support:

- **Windows:** user-installed Npcap; TauTerm does not redistribute it.
- **Linux/macOS:** system libpcap.

Offline pcap/pcapng analysis requires neither Npcap nor a live capture interface.

Architecture and safety boundaries are documented in [the TRDP module design](../modules/TRDP.md).

## Virtual serial

- **Windows:** com0com-backed virtual COM pairs, with privileged operations delegated through the platform privilege boundary.
- **Linux/macOS:** in-process POSIX PTY bridge; no external `socat` helper is required.

The virtual bridge transports bytes; it is not a hardware UART/electrical simulator.

## RTT debug probe permissions

On Linux, the `.deb` and `.rpm` packages install `/lib/udev/rules.d/70-tauterm-probes.rules` (`MODE="0660"`, group `dialout`, plus `TAG+="uaccess"`) for the USB debug probes supported by the bundled probe-rs backend. If a probe is still not accessible, add your user to the `dialout` group, sign in again, and reconnect the probe. The AppImage does not install host rules; copy `src-tauri/linux/udev/70-tauterm-probes.rules` from the repository to `/etc/udev/rules.d/` and reload udev. macOS does not use udev and usually needs no extra driver. See the [RTT module design](../modules/RTT.md) for the supported probe set and failure semantics.

## Build requirements

Source-build prerequisites are maintained in [BUILDING.md](BUILDING.md). Packaging details are intentionally not duplicated here.
