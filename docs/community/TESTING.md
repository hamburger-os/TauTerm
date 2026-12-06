# Testing TauTerm / 测试 TauTerm

This document is the repository source of truth for automated verification levels, long-running reliability checks, and the remaining role of manual hardware validation.

本文定义 TauTerm 的自动测试分层、性能/长稳验证方式，以及仍需真实硬件人工验证的边界。

## Test layers

| Layer | Scope | Typical trigger | Purpose |
|---|---|---|---|
| Static/contract | TypeScript, Clippy, formatting, docs, plugin/persistence/UI contracts | Every PR + release exact SHA | Catch structural regressions cheaply |
| Rust unit/integration | Session/I/O, persistence, security, protocol algorithms and localhost sockets | Every PR + release exact SHA | Verify core lifecycle and error semantics |
| Protocol fixtures | Reusable Telnet/Serial/TRDP test peers and fixture self-tests | Every PR where practical | Keep deterministic simulated devices healthy |
| Runtime E2E | Real TauTerm desktop app driven through Tauri WebDriver on Windows/Linux | Every PR + release exact SHA | Verify user-visible application paths in an actual WebView |
| Performance contract | Release-mode I/O dispatch and persistence benchmark with JSON artifact | Scheduled/manual + release exact SHA | Track performance trends and keep release evidence current |
| Reliability soak | Repeated create/write/shutdown I/O lifecycle for configurable duration | Scheduled/manual + release exact SHA | Find leaks, hangs and lifecycle accumulation |
| Dependency security | npm + RustSec advisory reports and Dependabot | Every PR + master push + scheduled/manual + release exact SHA | Keep dependency risk visible before release qualification |

## Pull-request gate

The normal CI workflow remains the fast correctness gate. In addition to build/type/Rust checks it validates:

- Tauri commands that perform potentially blocking filesystem/process/credential/driver work are not synchronous command handlers;
- frontend ErrorBoundary/unhandled errors use the shared diagnostic path and localized public copy;
- terminal clipboard contracts verify configurable copy/paste shortcuts, terminal-reserved key invariants, capture-phase paste routing, xterm `paste()` ownership, Bracketed Paste Mode awareness, newline auto-submit protection and the 5 KiB large-paste threshold;
- shortcut bindings must include Ctrl or Alt, and the matcher must refuse reserved and modifier-less chords even when persisted data was edited by hand (`check:shortcuts`);
- the production frontend build ends with the terminal artifact gate (`check:terminal-bundle`): it loads the real minified `dist` xterm chunk and proves it still answers DECRQM, tolerates DECSCUSR and keeps rendering output. Source-level checks cannot see a miscompiled dependency; the root cause and correction are recorded in [CHANGELOG](../../CHANGELOG.md) under 0.6.12;
- reusable protocol fixture scripts remain executable and the Telnet fixture passes an actual loopback login/command exchange;
- existing split-layout, product-integrity, security and persistence contracts.

Runtime E2E is a separate PR workflow because it builds and starts the real desktop application.

## Runtime E2E

`tests/e2e` uses bare WebdriverIO against a pinned external `tauri-driver` process. No WebDriver/automation plugin is compiled into or shipped with TauTerm itself.

The permanent smoke contract covers:

- application shell starts and renders;
- no root document overflow at the default window size;
- command palette opens and closes;
- development builds expose manual update checks while native ACL rejects downloading, installation, and combined download/install;
- new-session workflow opens and closes;
- the Modbus connection form exposes its default RTU client configuration;
- FTP saves the local server configuration from the session dialog, displays its listening address in the sidebar, and connects or disconnects the server from the sidebar while a remote client remains usable;
- the FTPS client opens a directory from the same workspace's local listener with its generated certificate, and TFTP cards display the shared folder name;
- TCP client receives bytes sent immediately on accept, sends confirmed data, observes remote EOF, and reconnects the same saved Session;
- UDP client exchanges loopback datagrams before and after disconnect/reconnect;
- TCP server registers an incoming peer before displaying its early data, sends a reply, and closes the active child when its parent disconnects;
- no unhandled frontend runtime errors occur during those interactions.

Stable `data-testid` attributes are test contracts only; they do not carry product state.

Fixture text entry uses the shared `fill` helper: Linux WebKitWebDriver inputs and controlled textareas use the native DOM value setter followed by a bubbling input event, with an exact value assertion. This avoids truncated or case-altered fixture text from native typing while still exercising React form state and real save/connection actions. Tests for keyboard navigation and shortcuts continue to use native WebDriver key actions.

Build the test application with `npm run test:e2e:build`, then run `npm run test:e2e`. The build uses `tests/e2e/tauri.conf.json` to select the separate `com.tauterm.e2e` application identifier and stages the executable under `.cache/e2e/app/`. The suite checks that identifier through the regular read-only Tauri app API before changing any Session, so pointing it at a normal TauTerm binary fails before the tests write user data. It creates uniquely named test Sessions and removes only those Sessions through the normal UI.

Install the locked test dependencies with `npm ci --prefix tests/e2e --no-audit --no-fund`. The external driver defaults to the Cargo bin directory; `TAUTERM_E2E_DRIVER` and `TAUTERM_E2E_NATIVE_DRIVER` can select explicit existing driver executables. `TAUTERM_E2E_BINARY` overrides the staged application path and still requires the E2E identifier. The driver waits for readiness before creating a WebView session; test failures preserve screenshots locally under `.cache/e2e/artifacts/`. All network fixtures bind only `127.0.0.1`, choose ephemeral ports, and release sockets even when an assertion fails. They require no hardware, driver changes, remote account, or authentication secrets.

Windows and Linux are the automated real-WebView targets for this direct external-driver path. Linux is a hard real-WebView gate. On GitHub-hosted Windows runners, WebView2 Runtime 150+ currently blocks the remote-debugging port when the host is elevated. The workflow therefore records one of three explicit Windows outcomes:

- `passed`: the real Windows WebView smoke assertions executed successfully;
- `blocked`: only the exact Runtime 150+ `DevToolsActivePort file doesn't exist` hosted-runner limitation occurred, so no Windows UI assertion is counted as passed;
- `failed`: any other Windows E2E failure, which remains fatal.

A PR may remain green when Windows is `blocked` so an upstream hosted-runner limitation does not stop normal development. Release still re-runs Runtime E2E against the exact release SHA and preserves `blocked` as an explicit warning, but that narrowly recognized hosted-runner condition does not require a manual SHA input and does not stop package builds. Any other Windows E2E failure remains fatal. Remove this exception when the upstream WebView2/WRY limitation is resolved.

macOS remains covered by build/Rust checks and manual release validation until a no-production-backdoor native automation path is adopted.

## Protocol fixtures

Reusable fixture assets include:

- `scripts/test-serial-session.py`: high-fidelity RT-Thread/FinSH-style Serial device simulator, including transfer/script scenarios; real virtual COM use remains Windows/manual where com0com is required;
- `scripts/test-vport-stress.ps1`: Windows real-com0com external-peer stress driver for rapid open/write/close cycles plus periodic open-without-reading stalls; run it against a VPort owned by a live TauTerm Serial Session;
- `scripts/test-telnet-server.py`: deterministic Telnet negotiation/login/shell peer;
- `scripts/test-protocol-fixtures.py`: automated fixture self-test;
- `tools/trdp-test-peer/`: native TRDP interoperability peer used by the TRDP workflow.

Protocol fixtures should model peer behavior, not duplicate TauTerm protocol implementations.

## Fault and lifecycle testing

Core I/O tests deliberately exercise abnormal paths such as partial async writes, injected write failure, cancellation, graceful Shutdown and repeated channel create/write/shutdown cycles.

When a new Session resource owns a thread, task, subprocess, native handle, transfer, listener or VM, tests should cover interruption during an active operation whenever practical.

## Performance contract

Performance results are measurements, not a synthetic TauTerm score.

The current release-mode contract records:

- 32 MiB in-memory Session I/O dispatch throughput;
- 200 atomic 16 KiB persistence replacements;
- elapsed time and derived throughput/rate.

The workflow stores `performance-contract.json` and logs as artifacts. Hosted-runner measurements are trend data, not strict PR blockers. Release still runs the contract on its exact source SHA so the published version has current evidence. A numerical threshold should become a hard gate only after enough history exists to distinguish product regressions from runner variance.

## Reliability soak

The hosted reliability workflow runs repeated Session I/O lifecycle iterations for 5 seconds to 4 hours, within the GitHub-hosted job timeout. The underlying ignored Rust test accepts up to 8 hours for local or self-hosted runs.

Scheduled runs use a one-hour default. The permanent Release workflow additionally executes a 15-minute release-mode qualification soak against the exact release SHA before package builds begin. Maintainers can still request a longer manual run when a release substantially changes I/O ownership, transfer scheduling, subprocess/native-handle lifetime or other long-lived resources.

The soak produces a JSON artifact containing duration, completed iterations and payload volume. Any hang, panic or incorrect byte accounting fails the run.

## Dependency security

Dependabot tracks npm, Cargo and GitHub Actions dependencies weekly. The Dependency Security workflow also runs:

- production npm advisory gate at high severity;
- full npm advisory report;
- RustSec cargo audit.

Security reports are stored as workflow artifacts for review. The workflow runs on every pull request targeting `master` and every push to `master`, in addition to the scheduled/manual checks. Release still re-runs the same gate against the exact source SHA rather than relying on an earlier PR, master, or scheduled result.

## Diagnostics during testing

Settings → About → Diagnostics can export a sanitized JSON support bundle. It contains build/runtime health, plugin metadata, aggregated Session state, log loss counters, and only the count/capability status of local crash artifacts.

It excludes credentials, endpoint values, Session names, raw Session payloads, System Log contents, Session Data Log contents, and crash dump contents. Rust panic reports and Windows native minidumps remain local under the current user's local application-data `TauTerm/crash` directory (with a PID-scoped temporary fallback only when a user directory cannot be resolved) and are never automatically included or uploaded. Windows native dumps are written by a pre-started, unprivileged same-binary crash helper rather than from the already-faulting GUI process. The native save dialog is opened by Rust so the WebView does not receive the destination path. Diagnostics are support evidence, not an Engineering Recording.

## Manual validation that still matters

Automation intentionally does not pretend to replace real environment testing. Before releases that touch the relevant areas, manual/real-hardware validation remains required where hosted automation cannot exercise the operating-system boundary:

- physical Serial adapters, unplug/replug and vendor drivers;
- Windows com0com/UAC/privileged-service behavior;
- real SSH servers, agents/key formats and remote journald/SFTP environments;
- Npcap/libpcap live capture permissions and real TRDP networks;
- OS-specific installer/updater/reputation behavior;
- visual judgment across GPUs, scaling factors and accessibility settings.

For a release that changes Windows virtual-port ownership, bridge I/O, or installer/uninstaller behavior, the Windows validation should cover the affected lifecycle rather than only launching the app: create/remove TauTerm-owned endpoints, preserve unrelated pre-existing com0com resources, exercise privileged-service recovery where applicable, and verify upgrade/uninstall ownership semantics. Bridge-I/O changes additionally require repeated external COM open/close, open-without-reading, sustained bidirectional traffic, peer close during active write, parent Serial disconnect while the peer is active, and repeated reconnect/shutdown cycles. `scripts/test-vport-stress.ps1 -Port COMxx` provides the repeatable external-peer half of this real-driver validation. A stalled or crashing peer must never stop sibling VPorts or leave a detached bridge handle owner. When reproducing a process-level failure, preserve the generated local panic report/minidump together with the matching System Log.

These manual checks are still valuable release practice for OS and hardware boundaries, but they are not represented by a Release workflow SHA-attestation field.

The goal is to reduce manual testing to cases where real hardware, OS policy or human visual judgment is genuinely necessary, while making those remaining cases explicit rather than hiding them behind a green workflow result.
