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
| Performance contract | Release-mode I/O dispatch and persistence benchmark plus the real-WebView render/throughput gate (recorded baseline, JSON artifact) | Scheduled/manual + release exact SHA + perf/E2E-path PRs | Track performance trends, catch rendering stalls/regressions and keep release evidence current |
| Reliability soak | Repeated create/write/shutdown I/O lifecycle for configurable duration | Scheduled/manual + release exact SHA | Find leaks, hangs and lifecycle accumulation |
| Dependency security | npm + RustSec advisory reports and Dependabot | Every PR + master push + scheduled/manual + release exact SHA | Keep dependency risk visible before release qualification |

## Test strategy

TauTerm uses a risk-based strategy: every failure class is assigned the cheapest layer that can actually observe it, and anything automation cannot reach is published as a residual risk instead of being hidden behind a green check.

1. **Evidence is stronger than exit codes.** Runtime E2E, the render benchmark and package verification each have a result gate that inspects executed tests, assertions and artifacts; a zero-test or skipped run fails even when the runner exits 0. No gate is exempted by an environment variable.
2. **Verify the real boundary.** Real WebView2/WebKitGTK for UI, real NSIS/deb/rpm/AppImage/DMG packages on hosted runners for install/upgrade/uninstall, real `codesign`/`spctl` output for macOS signing, real signed updater artifacts and manifests for update trust. Mocks are used for pure logic and failure injection only.
3. **One behaviour, one owner gate.** The table below maps the main risk areas to the gate that owns them; the owning design document stays the source of truth for the contract.
4. **Measured thresholds, declared limits.** Performance hard floors come from a recorded baseline with provenance; where no baseline (or no self-hosted runner) exists the gate says `hard-floor-only` and the gap is listed as uncovered. Windows Server-hosted package verification runs a documented reduced lifecycle because the Server `setupc`/baseline installer cannot complete the driver transaction.
5. **Fail closed on drift.** Rust/TS dependency pairing, updater keys, target catalogues, platform matrix, install payload inventory, and the AppError code ↔ `appErrors.*` catalogue are all checked by executable contracts. Adding a code or target without its counterpart fails CI.
6. **Tests are not relaxed to pass.** When hosted runs exposed real defects (Program Files log directory, uninstaller shell context, AppImage log directory, command-palette focus race), the product was fixed and the run repeated; coverage gaps were written into the uncovered lists rather than skipped silently.

| Risk area | Primary evidence | Owning gate / workflow | Residual / owner |
|---|---|---|---|
| Startup/platform matrix, three-state health | Rust tests + real-WebView smoke + fault-injection invocation | `cargo test`, Runtime E2E | Older WebView/OS floors not measured — SUPPORTED_PLATFORMS |
| IPC error contract (`AppError`) | `check:app-error-contract` (codes ↔ catalogs, raw-render ban, code-only classification, event-payload envelope scan and consumer pins), Rust mapping tests | CI hygiene + `cargo test` | Event payloads and their migrated consumers follow the same envelope — UI_FOUNDATION |
| Install/upgrade/uninstall, service, data cleanup | Package Verification on hosted Windows/Linux/macOS; NSIS compile + runtime probes locally/CI | Package Verification + CI | Windows full driver scenarios require real Win10/11 — TESTING / SUPPORTED_PLATFORMS |
| Updater trust, channels, key rotation, rollback | `check:updater-trust`, `check:updater-release-channel`, `check:release-publish`, `drill:updater-keys`, signature tests | CI + Release | No live prerelease/rotation run; channel release not yet created — RELEASING |
| Privilege boundaries (Local Shell, virtual-port helpers) | Rust auth/policy tests, hosted install/service checks, NSIS helper probe | `cargo test`, Package Verification | Real UAC prompt and interactive elevation not automated |
| Data isolation (dev/E2E/prod) | Rust identity/root tests, E2E identifier assertions, hosted package data roots | `cargo test`, Runtime E2E, Package Verification | Cross-user/standard-user paths not automated |
| Terminal data plane, backlog, render/throughput | Rust/TS unit tests, real-WebView flood/echo benchmark | CI + Performance Contract | Self-hosted runner path + `selfhosted-windows-x64` baseline recorded on self-managed host; no GitHub-registered self-hosted CI run; Linux/macOS render baseline open — TESTING |
| Release artifacts/signing/attestation | staging checks, announce/publish state machine, macOS signing evidence | Release + CI | Release workflow not run on this branch; notarization/authenticode not enabled |
| Dependency/supply-chain risk | npm audit + RustSec + Dependabot | Dependency Security | Advisory gates depend on upstream database freshness |

## Pull-request gate

The normal CI workflow remains the fast correctness gate. In addition to build/type/Rust checks it validates:

- Tauri commands that perform potentially blocking filesystem/process/credential/driver work are not synchronous command handlers;
- frontend ErrorBoundary/unhandled errors use the shared diagnostic path and localized public copy;
- `check:app-error-contract` verifies every Rust-emitted `AppError` code has en-US/zh-CN copy, that placeholder sets match, that no raw `String(error)`/`error.message` rendering remains outside four diagnostic helpers, that Rust event `"error":` fields are AppError expressions (not raw string/`format!` values) and the migrated event consumers render through `formatAppError`, and that the Local Shell/journald/SFTP/host-key/RTT/etc. classification modules branch on `code`, not message text;
- `check:render-perf` runs the 51 gate self-tests (fail-closed measurement integrity, hard floors, relative limits, environment/workload mismatch, `record` refusal rules, structural validation of every shipped baseline, and the hosted/self-hosted workflow runner wiring);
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

`.github/workflows/performance.yml` has two jobs. The `benchmark` job (ubuntu-22.04) is the release-mode Rust contract; it records:

- 32 MiB in-memory Session I/O dispatch throughput;
- 200 atomic 16 KiB persistence replacements;
- elapsed time and derived throughput/rate.

The workflow stores `performance-contract.json` and logs as artifacts. Hosted-runner measurements are trend data, not strict PR blockers. Release still runs the contract on its exact source SHA so the published version has current evidence. A numerical threshold should become a hard gate only after enough history exists to distinguish product regressions from runner variance.

The `render-perf` job (windows-2025) is the real-WebView rendering/throughput gate described next.

### Render/throughput performance gate (real WebView)

`tests/e2e/specs/render-perf.spec.js` runs through `npm run test:e2e:perf` against the isolated E2E build and a loopback Telnet fixture. It is an env-gated selection (`TAUTERM_E2E_PERF=1` or `wdio.perf.conf.js`): the default Runtime E2E selection remains the 23 runtime tests, and the fault-injection selection remains its 2 tests.

The benchmark pins the persisted visual preferences (`spectrum-flow`, quality mode, font 14, 10,000-line scrollback, and renderer `auto` for the first surface) and records them in the workload signature. It measures two surfaces: `auto` (the default policy: WebGL when available, DOM otherwise) and `cpu` (the user-visible CPU/DOM renderer, switched through Settings → Appearance). Each surface runs one discarded warm-up, then 7 measured floods and 9 measured echoes; the measurement JSON keeps the raw samples and min/p50/p95/max.

- **Flood parse latency** (`flood.parseMs`): 10,000 deterministic terminal lines (about 450 KB, each shorter than the terminal width) are written over a real loopback Telnet connection. The stream ends with an xterm DSR query (`ESC[6n`); the timestamp at which the fixture receives xterm's `ESC[row;colR` reply proves every byte before the query was parsed by the real terminal. The reply cursor must be the bottom-left cell (row = terminal rows, col = 1), so dropped output or unintended line wrapping fails the run. Throughput is payload bytes divided by parse time.
- **Flood paint latency** (`flood.paintMs`, CPU/DOM surface only): the animation-frame timestamp at which the final marker line is present in the rendered `.xterm-rows` DOM. The WebGL surface does not put terminal text in the DOM, so it records parse completion and compositor frame cadence instead of inventing a paint timestamp.
- **Frame cadence** (`flood.frameGapP95Ms`, `flood.longestFrameGapMs`, `framesOver50Ms`): rAF frame gaps during the flood window (write → DSR reply + 250 ms). `longTaskCalibration` runs a deliberate 250 ms busy loop through `PerformanceObserver("longtask")`; WebView2 159.0.4402.55 lists `longtask` as a supported entry type but emits no entries for that block. The calibration is recorded as `usable: false`, and the gate uses frame gaps instead of fabricated long-task data.
- **Input echo latency** (`echo.roundTripMs`, and `echo.paintMs` on DOM): the real SendBar input is filled and its send button clicked; the fixture echoes a unique marker plus a DSR query. Round-trip ends when the fixture receives the DSR reply (click → IPC → fixture → IPC → xterm parse); `echo.paintMs` ends when the echoed marker is visible in `.xterm-rows` on the DOM surface.

The gate is `scripts/check-render-perf.mjs`; its self-tests are `npm run check:render-perf` (`scripts/test-render-perf.mjs`).

- **Fail-closed integrity**: a missing, unreadable or malformed measurement, wrong workload/settings signature, missing surface, fewer runs than required (including zero runs), inconsistent or non-finite samples, non-empty benchmark errors, missing provenance (git SHA, E2E binary SHA-256, WebView, environment), a non-visible WebView or a missing long-task calibration all fail. The workflow additionally runs `scripts/check-e2e-results.mjs` on the WDIO log, so a zero-test invocation cannot pass.
- **Environment class**: the measurement records its runner class (`TAUTERM_PERF_RUNNER_CLASS`; the workflow sets `github-hosted-windows-2025` for the default hosted runner, `selfhosted-windows-x64` (or `render_runner_class`) for the self-hosted runner option, while a local run derives `local-<platform>-<os release>-<cpu slug>`), OS/arch, WebView version and major, device pixel ratio, renderer per surface, git SHA/dirty state and the E2E binary SHA-256/mtime. The gate requires the measured class to equal `--expected-environment-class`; each class has its own baseline file under `tests/e2e/perf/baselines/`.
- **Absolute hard floors** (always enforced; derived from the measured local baseline with a wide safety margin so shared-runner variance does not fail while pathological stalls do): flood parse p95 ≤ 3000 ms, flood throughput p50 ≥ 0.15 MiB/s, per-run frame-gap p95 (median across runs) ≤ 250 ms, longest single frame gap ≤ 2500 ms, DOM flood paint p95 ≤ 3000 ms, echo round-trip p95 ≤ 2500 ms, DOM echo paint p95 ≤ 2500 ms.
- **Relative regression** (only when a baseline exists for the same environment class, OS, arch, WebView major, device pixel ratio, per-surface renderer and workload signature): latency p50/p95 ratios ≤ 3×, throughput ratio ≥ 1/3. A baseline that claims the same class but disagrees on one of those fields is an environment mismatch and fails.
- **No baseline for the class**: the gate reports `hard-floor-only` and states explicitly that no relative-regression pass is claimed. `--require-baseline` (workflow input `require_render_baseline`, default `false`) turns a missing baseline into a failure.

Recorded baseline: `tests/e2e/perf/baselines/local-win32-10.0.26300-amd-ryzen-7-8745hs.json`. Its recorded provenance (`recorded`) carries the measurement date, host, Windows release, CPU model and memory, WebView2 runtime version, display/device pixel ratio, git SHA and dirty state, E2E binary SHA-256/mtime and the exact workload signature; `metrics` holds both surfaces' sample arrays and percentiles. It was measured on 2026-12-15T04:34:07Z on a non-elevated Windows 11 Pro desktop (`10.0.26300`, host `HOME`, AMD Ryzen 7 8745HS, 32,085 MiB RAM, 16 logical CPUs, DPR 2, WebView2 `159.0.4402.55`), against the local E2E debug build (`.cache/e2e/app/tauterm.exe`, built 2026-12-15T04:26:13Z, SHA-256 `e218924d2fb1509f835edbda37f635cf92584f65620c87e648110545a73b1eac`), at git `47b578634106b741a8a6a8e4c1061a7b7e8134f0` with a dirty PR #240 worktree (124 uncommitted files from concurrent hardening tasks). Measured values (7 flood and 9 echo samples per surface): auto/WebGL flood parse p50/p95 153/163 ms and throughput p50 2.81 MiB/s, longest frame gap 33.9 ms, echo round-trip p95 148 ms; CPU/DOM flood parse 154/168 ms, flood paint p95 169.5 ms, echo round-trip p95 139.9 ms, echo paint p95 167.1 ms. A repeat local run against the same binary passed the relative gate at 1.02–1.43× the baseline across the gated latency metrics; repeats are not merged into the recorded baseline. A **hosted baseline** is recorded separately at `tests/e2e/perf/baselines/github-hosted-windows-2025.json`: Performance Contract run `49466633287` (merge commit `678be06812ec5dd4699f023adbaef947a3e39d5c`, `windows-2025` Server 2025 `10.0.26100`, AMD EPYC 9V74, 4 vCPU, 16,379 MiB RAM, DPR 1, viewport 1024×768, WebView2 `158.0.4370.61`, E2E binary SHA-256 `cde16e489a92d43cd5e6126f5c26175d6f62efa0de40b23a9e33b4d9dd64913d`): auto/WebGL flood parse p50/p95 136/150 ms, throughput p50 3.16 MiB/s, longest frame gap 31.3 ms, echo round-trip p95 124.9 ms; CPU/DOM flood parse 137/141 ms, flood paint p95 117.5 ms, echo round-trip p95 126.3 ms, echo paint p95 121.3 ms. That recording run used hard floors only; later hosted runs apply the relative limits against this file. A third baseline, `tests/e2e/perf/baselines/selfhosted-windows-x64.json`, was recorded on 2026-12-15 from the maintainers' self-managed Windows 11 benchmark host (`HOME`, Windows 11 Pro `10.0.26300`, AMD Ryzen 7 8745HS, 16 logical CPUs, DPR 2, WebView2 `159.0.4402.55`, E2E binary SHA-256 `1bf93bc36cf0e62cbebaf38ca5403572f3ed773e82ccae021fd65d56853580cf`, git `2062712`) by running the benchmark with `TAUTERM_PERF_RUNNER_CLASS=selfhosted-windows-x64`: auto/WebGL flood parse p50/p95 156/230 ms, throughput p50 2.75 MiB/s, longest frame gap 62.8 ms, echo round-trip p95 130.3 ms; CPU/DOM flood parse 166/171 ms, flood paint p95 188.9 ms, echo round-trip p95 177.9 ms, echo paint p95 179.6 ms. It is the measured baseline for the self-hosted runner class of decision 18: a baseline measured by the maintainers on self-managed hardware, not a run on a GitHub-registered self-hosted runner (none is registered in this environment). `scripts/test-render-perf.mjs` validates the structure, class, workload signature, provenance and both surfaces of every shipped baseline; a self-hosted host with different OS/WebView/DPR/renderer needs its own `render_runner_class` and baseline.

Hosted runs compare against the recorded `github-hosted-windows-2025` baseline; a dispatched self-hosted run compares against `selfhosted-windows-x64` (or the overridden `render_runner_class`). Release passes `require_render_baseline: true`, so the hosted gate fails on a missing or mismatched baseline instead of silently degrading to hard floors. To refresh a baseline (or record a new runner class after a WebView major upgrade), download the measurement artifact and run:

```bash
node scripts/check-render-perf.mjs record \
  --measurement render-perf-measurement.json \
  --out tests/e2e/perf/baselines/github-hosted-windows-2025.json \
  --expected-environment-class github-hosted-windows-2025 \
  --notes "recorded by the Performance Contract workflow run <url>"
```

`record` refuses short measurements or measurements that fail the hard floors; review the recorded provenance, commit the file, and the next run of that class applies the relative checks as well. A WebView major upgrade changes the environment match and requires a fresh baseline.

**Self-hosted Windows runner path (decision 18).** The render job is selectable between the default hosted `windows-2025` runner and a self-hosted Windows runner:

- Register a Windows 10/11 x64 runner with the labels `self-hosted`, `Windows`, `X64`, `tauterm-render-perf` (the job's `runs-on` selector) and run the agent **interactively inside the logged-in desktop session**; a GitHub runner installed as a Windows service runs in Session 0 and cannot present the real WebView window this benchmark requires. The host needs PowerShell 7, Git, a rustup toolchain, Node 22 (provided by `setup-node`), MSVC build tools plus the Windows SDK (for the Tauri build) and the WebView2 Evergreen runtime; the job installs `tauri-driver`/`msedgedriver` and builds the E2E app itself.
- Once this workflow is on the default branch, dispatch `gh workflow run performance.yml --ref <ref> -f render_runner=selfhosted` (add `-f render_runner_class=<class>` for a host class other than `selfhosted-windows-x64`, and `-f require_render_baseline=true` to make a missing baseline fail). Pull requests, the weekly schedule and the Release `workflow_call` continue to use the hosted runner and `github-hosted-windows-2025`; `workflow_call` also accepts `render_runner`/`render_runner_class` for a caller that explicitly wants the self-hosted class.
- Record the first baseline on that host in the same way as above — run the benchmark there with `TAUTERM_PERF_RUNNER_CLASS=selfhosted-windows-x64` and `record --out tests/e2e/perf/baselines/selfhosted-windows-x64.json --expected-environment-class selfhosted-windows-x64`, or download the workflow artifact — then commit it. `selfhosted-windows-x64.json` in this repository was recorded this way on the maintainers' self-managed Windows 11 host; **no GitHub-registered self-hosted runner has executed the workflow in this environment**, so the dispatch path itself is validated only at the configuration/benchmark level, not by a hosted CI run.

Locally: `npm run test:e2e:perf` runs the benchmark; `npm run perf:render` runs it and gates the default output; `node scripts/check-render-perf.mjs --measurement <file>` gates any measurement (a local run matches its own class baseline automatically). The workflow runs the gate on path-filtered pull requests that touch the E2E/perf harness (`tests/e2e/**`, the gate scripts, `check-e2e-results.mjs` or the workflow), on schedule, on `workflow_dispatch` (optional `ref`, `render_runner`, `render_runner_class`, `require_render_baseline`) and on `workflow_call` (Release calls the workflow and therefore runs the gate on its exact SHA before package builds). Evidence is uploaded even on failure as the `render-perf-<sha>` artifact: WDIO log, measurement JSON, gate report JSON, Markdown summary, failure screenshots and application logs; the GitHub step summary shows the verdict, environment and measured table.

Hosted evidence: the `render-perf` job ran successfully in Performance Contract run `49466633287` (Windows Server 2025 hosted, WebView2 158.0.4370.61): benchmark 2 passing, E2E result gate passed, gate verdict `hard-floor-only` (no baseline existed yet); the measurement was then recorded as the hosted baseline above. Subsequent hosted runs applied the relative checks against that record and passed: run `49468594720` at 0.88–1.02× latency / 0.99–1.01× throughput, and run `49479837633` (on the event-migration commit `2062712`) at 0.98–1.43× latency / 0.98–0.99× throughput, verdict `PASSED`. Still unverified: no GitHub-registered self-hosted runner has run the self-hosted job path in this environment (the class baseline was recorded on the maintainers' self-managed Windows 11 host); other self-hosted hosts need their own class/baseline; Linux/macOS WebKit rendering is not covered by this gate (Runtime E2E smoke covers the Linux runtime); WebGL paint itself is not directly observed beyond parse completion, compositor frame cadence and active-renderer detection; long tasks are recorded as calibrated-unusable on WebView2 158/159 rather than gated; GPU/driver and display-scaling diversity remain manual validation.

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
- Windows WebView2 provisioning: hosted Windows runners already ship a qualifying runtime, so before publishing a release that changes WebView2 distribution policy or the version floor, run install → launch → uninstall on a clean Windows 10 22H2 / Windows 11 x64 VM without WebView2 (network available) for the missing-runtime bootstrapper branch, and exercise the minimum-version upgrade branch on a machine with an older-than-floor runtime, recording OS build, WebView2 versions before/after and installer evidence;
- visual judgment across GPUs, scaling factors and accessibility settings.

For a release that changes Windows virtual-port ownership, bridge I/O, or installer/uninstaller behavior, the Windows validation should cover the affected lifecycle rather than only launching the app: create/remove TauTerm-owned endpoints, preserve unrelated pre-existing com0com resources, exercise privileged-service recovery where applicable, and verify upgrade/uninstall ownership semantics. Bridge-I/O changes additionally require repeated external COM open/close, open-without-reading, sustained bidirectional traffic, peer close during active write, parent Serial disconnect while the peer is active, and repeated reconnect/shutdown cycles. `scripts/test-vport-stress.ps1 -Port COMxx` provides the repeatable external-peer half of this real-driver validation. A stalled or crashing peer must never stop sibling VPorts or leave a detached bridge handle owner. When reproducing a process-level failure, preserve the generated local panic report/minidump together with the matching System Log.

Unattended install/upgrade/uninstall and com0com ownership behavior are now covered by the Package Verification workflow; the manual checks above remain for interactive OS policy, hardware and visual boundaries and are not represented by a Release workflow SHA-attestation field.

## Installer hooks and release payload checks

The Windows installer hooks are only compiled during a release bundle build, so CI also compiles them out-of-band: `npm run check:nsis-hooks` runs `makensis` over `src-tauri/windows/hooks-stub.nsi`, which expands every hook macro and fails when the constants `driver-mutation-lock.nsh` scrapes from the Rust source come back empty. The real hooks additionally fail the build on an empty mutex name/SDDL instead of silently skipping the driver transaction. `makensis` can be pointed at with `TAUTERM_NSIS_MAKENSIS`; on a machine where Tauri has bundled an NSIS installer before, the CLI's cached compiler lives under `%LOCALAPPDATA%\tauri\NSIS\makensis.exe`. CI installs `nsis` and never skips this check (`TAUTERM_NSIS_OPTIONAL=1` is for local convenience only).

`scripts/stage-release.js` additionally verifies that the generated NSIS script implements the WebView2 mode and minimum version declared by `src-tauri/platform-matrix.json` without embedding the offline runtime installer (gate rules self-tested by `npm run check:windows-webview`), and that the staged Windows installer contains every file the runtime opens: `tauterm.exe`, all seven com0com driver files, the bundled ConPTY payload (`conpty.dll`, `OpenConsole.exe`), the TRDP bridge and the licence/notice files. Whether the installed package actually launches, upgrades and uninstalls cleanly is checked by the Package Verification workflow below.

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

Hosted evidence (2026-12-15, PR #240, run `49453318636`, commit `8e3b01e`): all jobs passed — Windows `windows-2022` hosted lifecycle 74 pass / 0 fail / 3 info against WebView2 131.0.2903.86, Linux 193 pass / 0 fail / 32 info, macOS 43 pass / 0 fail / 2 info. Final rerun on commit `25fa072` (run `49468594714`) passed again: Windows 74 pass / 0 fail / 4 info, Linux 193 pass / 0 fail / 32 info, macOS 43 pass / 0 fail / 2 info. The Windows verifier now enumerates the process's top-level windows and selects the real visible `TauTerm` window (`Tauri Window` class), posting WM_CLOSE to that handle: with the single-instance plugin the process also owns a visible layered helper window named `<identifier>-siw`, which `Process.MainWindowHandle` reports instead. Earlier hosted iterations found four real defects that were fixed rather than waived: the elevated-run log directory was under Program Files and survived uninstall; the perMachine uninstaller's all-users shell context made the data walker miss the real user's vault/crash/WebView directories; AppImage logs were written into the temporary extraction directory; and the verifier itself needed Server-specific `setupc`/service-PID/async-uninstall handling (documented above as the hosted-mode limitation). The current hosted Windows result is therefore install → launch → uninstall cleanup of the current package, not the full three-scenario suite.

Not covered by this workflow: the Windows full three-scenario suite (upgrade from the published baseline, third-party com0com preservation, owned-driver removal) on hosted runners — run `verify-installed-package.ps1` in full mode on a real Windows 10/11 host; the WebView2 online-bootstrapper branch (runtime absent) and minimum-version upgrade path, because hosted Windows images already ship a qualifying runtime (release operators run the clean-VM check under [Manual validation that still matters](#manual-validation-that-still-matters)); interactive UAC prompts, SmartScreen and the NSIS wizard; the uninstaller's "service still running" ledger-preservation branch (the normal service-exited path is exercised; the branch is decided by `test-nsis-hooks-runtime.ps1` logic and the hook source); FUSE-mounted AppImage; rpm dependency resolution (the Ubuntu runner uses `rpm -Uvh --nodeps`, recorded as info); signed/notarized macOS acceptance until signing is enabled; real GUI creation of vault/ledger data (canaries are planted after the real launches); and multi-user uninstall cleanup — the elevated uninstaller cleans only the profile of the user running it and intentionally does not enumerate other local users' data directories.

The goal is to reduce manual testing to cases where real hardware, OS policy or human visual judgment is genuinely necessary, while making those remaining cases explicit rather than hiding them behind a green workflow result.
