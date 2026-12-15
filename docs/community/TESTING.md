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
| Package lifecycle | Real release installers built with the release commands, installed, launched, upgraded and uninstalled on hosted runners | Package Verification workflow (packaging-path PRs, master pushes, weekly, manual, release `workflow_call`) | Verify the shipped package, not just its raw artifacts |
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

The `com.tauterm.e2e` identifier also scopes the test app's credential vault, crash artifacts and keyring service (`<local-app-data>/com.tauterm.e2e`, crash under `com.tauterm.e2e/crash`, keyring `com.tauterm.e2e.credentials`); the E2E build therefore cannot read or write production user data.

Install the locked test dependencies with `npm ci --prefix tests/e2e --no-audit --no-fund`. The external driver defaults to the Cargo bin directory; `TAUTERM_E2E_DRIVER` and `TAUTERM_E2E_NATIVE_DRIVER` can select explicit existing driver executables. `TAUTERM_E2E_BINARY` overrides the staged application path and still requires the E2E identifier. The driver waits for readiness before creating a WebView session; test failures preserve screenshots locally under `.cache/e2e/artifacts/`. All network fixtures bind only `127.0.0.1`, choose ephemeral ports, and release sockets even when an assertion fails. They require no hardware, driver changes, remote account, or authentication secrets.

Windows and Linux are the automated real-WebView targets for this direct external-driver path. Both are hard gates with exactly two outcomes:

- `passed`: the real WebView smoke assertions executed and the result gate proved it;
- `failed`: anything else, including a session that was never created or a suite that executed zero tests.

`node scripts/check-e2e-results.mjs <log>` is what turns a driver log into evidence. It fails unless the log shows at least one executed test, zero failing, zero pending/skipped tests, and no session-creation, IPC-bridge or app-root failure marker. WebdriverIO exits 0 when zero tests run, so the exit code alone is not accepted. `npm run check:e2e-gate` tests those rejection rules.

There is no environment-based exemption. On GitHub-hosted Windows runners the host process is elevated, and WebView2 ignores `WEBVIEW2_*` environment overrides for elevated hosts — which is the channel the `msedgedriver` handshake relies on by default, so session creation can fail before any assertion runs. That is a harness defect, not a reason to count the run as anything other than `failed`. The failure uploads the driver log, failure screenshots (`.cache/e2e/artifacts/`) and the application's own logs (`.cache/e2e/app/logs/`), and the workflow prints the WebView2 runtime version it ran against.

The E2E-only build (`tests/e2e/tauri.conf.json`) therefore opens the DevTools port programmatically through `additionalBrowserArgs` (`--remote-debugging-port=0`) — the channel WebView2 honours for elevated hosts — while keeping wry's default `--disable-features`. `npm run check:e2e-config` fails if that affordance, wry's defaults' omission, or any security-weakening flag appears anywhere near the shipped configuration. Local evidence (2026-12-15, this configuration): the suite executed 23 tests, all passing, against WebView2 159.0.4402.55 on a non-elevated Windows host. Hosted evidence (2026-12-15, PR #240 run 49435957447): the elevated `windows-2025` runner executed 23 smoke tests plus 2 startup-fault-injection tests, all passing, against WebView2 158.0.4370.61; Ubuntu 22.04 executed the same 23 + 2 tests, all passing. The second invocation runs `fault-injection.spec.js` with `TAUTERM_FAULT_INJECT=service_down` and asserts the injected `get_startup_health` report and the persistent click-through banner (see [Startup fault injection](#startup-fault-injection-debuge2e-builds-only)). Separately, the hosted Windows package verification launched the installed package on WebView2 131.0.2903.86 (Server 2022) with a visible main window and clean startup logs; that run does not execute the E2E assertion suite.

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

### Startup fault injection (debug/E2E builds only)

`TAUTERM_FAULT_INJECT=service_down,driver_missing,webview_old` simulates startup health inputs in debug builds (the E2E build is a debug build): `service_down` forces the `virtual_port_privilege` report to Degraded, `driver_missing` forces the driver file probe to missing (emitting the normal degraded report and `com0com-driver-missing` event), and `webview_old` lowers the reported WebView below the floor so startup takes the real Fatal path. Unknown tokens make startup fatal instead of being ignored. The module is declared under `#[cfg(debug_assertions)]` and is not compiled into release builds.

Evidence is layered: Rust unit tests cover token parsing and overrides; `npm run check:fault-injection` checks the source boundary; the Runtime E2E workflow runs a second real-WebView invocation (`TAUTERM_E2E_FAULT_INJECTION=1`, `TAUTERM_FAULT_INJECT=service_down`) that asserts `get_startup_health` reports the injected Degraded item and that the persistent banner is displayed and click-through; and `scripts/stage-release.js` scans the actual release executable for the environment variable and injected-detail strings, failing staging if they appear. The real Fatal dialog path is not automated (it blocks on a native dialog); it is covered by the unit-level profile override plus the shared startup decision, and remains a manual check.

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

It excludes credentials, endpoint values, Session names, raw Session payloads, System Log contents, Session Data Log contents, and crash dump contents. Rust panic reports and Windows native minidumps remain local under the current user's local application-data `TauTerm/crash` directory for release builds (E2E uses its own `com.tauterm.e2e/crash` root; with a PID-scoped temporary fallback only when a user directory cannot be resolved) and are never automatically included or uploaded. Windows native dumps are written by a pre-started, unprivileged same-binary crash helper rather than from the already-faulting GUI process. The native save dialog is opened by Rust so the WebView does not receive the destination path. Diagnostics are support evidence, not an Engineering Recording.

## Manual validation that still matters

Automation intentionally does not pretend to replace real environment testing. Before releases that touch the relevant areas, manual/real-hardware validation remains required where hosted automation cannot exercise the operating-system boundary:

- physical Serial adapters, unplug/replug and vendor drivers;
- Windows com0com/UAC/privileged-service behavior;
- real SSH servers, agents/key formats and remote journald/SFTP environments;
- Npcap/libpcap live capture permissions and real TRDP networks;
- OS-specific installer/updater/reputation behavior that hosted package verification cannot exercise (interactive UAC, SmartScreen, the NSIS wizard, FUSE-mounted AppImage, signed/notarized macOS distribution);
- visual judgment across GPUs, scaling factors and accessibility settings.

For a release that changes Windows virtual-port ownership, bridge I/O, or installer/uninstaller behavior, the Windows validation should cover the affected lifecycle rather than only launching the app: create/remove TauTerm-owned endpoints, preserve unrelated pre-existing com0com resources, exercise privileged-service recovery where applicable, and verify upgrade/uninstall ownership semantics. Bridge-I/O changes additionally require repeated external COM open/close, open-without-reading, sustained bidirectional traffic, peer close during active write, parent Serial disconnect while the peer is active, and repeated reconnect/shutdown cycles. `scripts/test-vport-stress.ps1 -Port COMxx` provides the repeatable external-peer half of this real-driver validation. A stalled or crashing peer must never stop sibling VPorts or leave a detached bridge handle owner. When reproducing a process-level failure, preserve the generated local panic report/minidump together with the matching System Log.

Unattended install/upgrade/uninstall and com0com ownership behavior are now covered by the Package Verification workflow; the manual checks above remain for interactive OS policy, hardware and visual boundaries and are not represented by a Release workflow SHA-attestation field.

## Installer hooks and release payload checks

The Windows installer hooks are only compiled during a release bundle build, so CI also compiles them out-of-band: `npm run check:nsis-hooks` runs `makensis` over `src-tauri/windows/hooks-stub.nsi`, which expands every hook macro and fails when the constants `driver-mutation-lock.nsh` scrapes from the Rust source come back empty. The real hooks additionally fail the build on an empty mutex name/SDDL instead of silently skipping the driver transaction. `makensis` can be pointed at with `TAUTERM_NSIS_MAKENSIS`; on a machine where Tauri has bundled an NSIS installer before, the CLI's cached compiler lives under `%LOCALAPPDATA%\tauri\NSIS\makensis.exe`. CI installs `nsis` and never skips this check (`TAUTERM_NSIS_OPTIONAL=1` is for local convenience only).

`scripts/stage-release.js` additionally verifies that the staged Windows installer contains every file the runtime opens: `tauterm.exe`, all seven com0com driver files, the bundled ConPTY payload (`conpty.dll`, `OpenConsole.exe`), the TRDP bridge and the licence/notice files. Whether the installed package actually launches, upgrades and uninstalls cleanly is checked by the Package Verification workflow below.

Compile-only NSIS checks cannot see runtime register or command-line mistakes, so the Windows CI job also runs `scripts/test-nsis-hooks-runtime.ps1` against a throwaway installer in `%TEMP%`: it builds a fake `setupc.exe` and `tauterm-setupc.exe`, then proves that `RunSetupcTimed` preserves exit code 3 and stderr text, treats an empty `list` as empty, forwards non-empty list output, and that `RemoveTreeNoFollow` deletes a junction as a link while leaving the junction target's files untouched. The probe never touches an installed TauTerm or the real com0com driver.

## Package-level verification

`.github/workflows/package-verification.yml` builds the real release installers on hosted runners with the same Tauri bundle commands as Release and an ephemeral per-run updater signing key (never release secrets), stages them through `scripts/stage-release.js`, verifies every `.sig`/trusted comment with the pure-Node minisign verifier, then exercises the installed lifecycle. It runs on packaging-surface pull requests, pushes to `master`, a weekly schedule, manual dispatch and `workflow_call`; Release calls it as a gate (see [RELEASING.md](RELEASING.md)). The Windows, Linux and macOS installers are built and tested on their own runners; evidence (`verify.log`, `summary.json`, app logs, installer output, raw `codesign`/`spctl` output) is uploaded as `package-verification-*` artifacts.

Baseline selection (`scripts/verify-installed-package.mjs resolve-baseline`) picks the newest published stable release older than `package.json`'s version that has the platform's installer assets and verifies the downloaded files against the published `SHA256SUMS`. The lifecycle scripts run only when `TAUTERM_PACKAGE_VERIFY=1` **and** `GITHUB_ACTIONS=true`; they refuse to run on a developer machine and never install over the local TauTerm.

- **Windows (`verify-installed-package.ps1`)**: the **full** mode (a real Windows 10/11 host) installs the previous stable NSIS package, launches it, installs the current package over it, asserts the installed `ProductVersion`/`FileVersion`, service `binPath`/delayed-auto state and running PID, absence of crash artifacts and of panic/fatal markers, then plants vault/ledger/bundle-id canaries and silently uninstalls. It asserts the install directory, `TauTermService` and its process, an owned driver with no pairs, the ProgramData ledger, `%LOCALAPPDATA%\TauTerm`, the bundle-id app dirs, `HKLM\Software\TauTerm`, the shortcut and uninstall registration are gone. Two separate scenarios prove third-party com0com pairs are reused/never claimed/preserved, and that a TauTerm-owned driver with a port pair is kept (only the ownership marker is cleared) when the driver cannot be removed safely.
  The **hosted** job (`windows-2022`) currently runs `-HostedLifecycleOnly`: it installs only the current package, asserts version metadata, service `binPath`/delayed-auto/running PID and the real launch/log checks, plants the vault/ledger/bundle-id canaries, silently uninstalls, and asserts the install directory, service, registry, shortcut, ProgramData ledger, `%LOCALAPPDATA%\TauTerm` and bundle-id dirs are gone. This reduced mode is a host limitation, not a relaxation of the full suite: the published `0.6.15` installer waits forever in an untimed `ExecWait setupc install` on Windows Server, and Server's `setupc` was observed to create the driver/pair and then not exit (both `windows-2025` and `windows-2022`, 2026-12-15). Hosted mode records the com0com state before/after uninstall; if an unowned driver remains (ownership was never recorded because the helper timed out), it records that as info and removes the driver as harness cleanup before the final baseline check. Upgrade, third-party-preservation and owned-driver-removal scenarios therefore require full mode on a real Windows 10/11 host.
- **Linux (`verify-installed-package.sh`)**: upgrades the previous `.deb`/`.rpm` to the current one, asserts metadata, installed udev rules and files, launches under Xvfb and checks a viewable window plus clean logs, then removes the package and asserts that user data is retained (the packages ship no postrm hook) before the verifier removes it itself. The AppImage runs in `APPIMAGE_EXTRACT_AND_RUN=1` mode and is "uninstalled" by removing the artifact.
- **macOS (`verify-installed-package.mjs macos`)**: mounts the DMG, runs the real `codesign --verify --deep --strict`, `codesign -dv`, `spctl -a -vvv` checks, verifies the updater archive/Info.plist/architecture/licences and byte identity with the DMG app, copies the app to `/Applications`, launches it and probes for a CoreGraphics window owner, then quits and removes it.
- **Log rules**: `[ERROR]` lines are recorded but do not fail (an offline auto-update check logs one); panics, `[FATAL]`/`[CRITICAL]`, `TauTerm failed to start.`, native-fault markers, a missing/mismatched startup banner or any crash artifact fail closed.

`npm run check:package-verification` runs the 26 local self-tests (baseline selection, checksum/log/transcript logic, minisign verification, CLI commands); the PowerShell verifier also has a `-SelfTest` mode (14 pure checks). These do not replace a hosted run.

Not covered by this workflow: the Windows full three-scenario suite (upgrade from the published baseline, third-party com0com preservation, owned-driver removal) on hosted runners — run `verify-installed-package.ps1` in full mode on a real Windows 10/11 host; interactive UAC prompts, SmartScreen and the NSIS wizard; the uninstaller's "service still running" ledger-preservation branch (the normal service-exited path is exercised; the branch is decided by `test-nsis-hooks-runtime.ps1` logic and the hook source); FUSE-mounted AppImage; rpm dependency resolution (the Ubuntu runner uses `rpm -Uvh --nodeps`, recorded as info); signed/notarized macOS acceptance until signing is enabled; and real GUI creation of vault/ledger data (canaries are planted after the real launches).

The goal is to reduce manual testing to cases where real hardware, OS policy or human visual judgment is genuinely necessary, while making those remaining cases explicit rather than hiding them behind a green workflow result.
