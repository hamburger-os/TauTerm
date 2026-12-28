# tauri-plugin-single-instance vendor backport

- **Baseline**: `tauri-plugin-single-instance 2.5.5` (crates.io, Tauri Programme within The Commons Conservancy, Apache-2.0 OR MIT).
- **Upstream fix**: [tauri-apps/plugins-workspace#3759](https://github.com/tauri-apps/plugins-workspace/pull/3759), commit `f88a7fdae2e6467803a5ac7fd5cc58f066b4eb58` (`fix(single-instance): update zbus to v6`).
- **Reference**: `src-tauri/Cargo.toml` → `tauri-plugin-single-instance = { path = "vendor/tauri-plugin-single-instance" }`.
- **Reason**: the published 2.5.5 crate requires `zbus 5.9` on Linux. `RUSTSEC-2026-0724` (D-Bus denial of service through unknown header fields, patched in `zbus >= 6.9.0`) makes that dependency graph fail TauTerm's mandatory Dependency Security gate.

## Changes relative to 2.5.5

1. Adopted the upstream Linux backend from PR #3759: it drives zbus's async API with Tauri's runtime, validates the D-Bus name/object path before building the connection, and avoids holding Tauri's runtime while waiting for the name release.
2. Updated the Linux dependency from `zbus 5.9` to `zbus 6.9` with `default-features = false` and the `default-rt` + `service` features. The upstream PR used 6.2; TauTerm requires the 6.9 security patch.
3. Added `rt-multi-thread` to the plugin's Tokio features as the upstream PR does, because `block_in_place` is used to avoid deadlocks on single-worker runtimes.
4. Removed the published archive metadata (`Cargo.lock`, `.cargo_vcs_info.json`, `.cargo-ok`) and kept the upstream source, tests, README, changelog, security policy and license files.

Windows and macOS implementations are unchanged from 2.5.5. Linux-specific behavior is covered by the upstream PR's runtime matrix; local validation is recorded in `docs/community/TESTING.md`.

## Upstream synchronization

When `tauri-plugin-single-instance` publishes a release that depends on `zbus >= 6.9.0`, delete this directory, restore the crates.io dependency, rerun the Cargo lock/security checks and update `THIRD_PARTY_LICENSES.md` and `docs/knowledge/LICENSE_COMPLIANCE.md`.
