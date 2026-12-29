# Releasing TauTerm / 发布 TauTerm

This document is the canonical maintainer procedure for producing a release. Release history itself belongs only in [CHANGELOG.md](../../CHANGELOG.md).

## Release source of truth

A release version is prepared from one `master` commit.

- Version metadata is synchronized from `package.json` by the repository version scripts.
- `npm version X.Y.Z --no-git-tag-version` updates the npm metadata, and the `postversion` synchronizer updates Tauri, Cargo manifest and TauTerm's root-package entry in `Cargo.lock` so subsequent `--locked` checks operate on one version.
- The released change description exists once: the matching version section in `CHANGELOG.md`.
- Do **not** add `docs/RELEASE_NOTES_vX.Y.Z.md` files. The GitHub Release body is derived from the CHANGELOG section by the release workflow.
- The exact compiler is pinned in `rust-toolchain.toml`.

## 1. Prepare the release PR

Start from current `master`, install dependencies, and set the release version:

```bash
git switch master
git pull --ff-only
npm ci
npm version X.Y.Z --no-git-tag-version
```

Move the completed `Unreleased` entries into:

```text
## [X.Y.Z] — YYYY-MM-DD
```

Keep a fresh `## [Unreleased]` section above it for future work. Do not cut the version section until its entries describe all merged user-visible and release-critical changes. `release:check` fails closed when `Unreleased` still contains content before the target version, so changes merged after release preparation must be moved into that release section before publishing.

Then validate metadata, documentation/licensing, and build the current platform release:

```bash
npm run release:check -- X.Y.Z
npm run docs:check
npm run license:check
npm run license:cargo
npm run build:release
```

`build:release` may update the pinned stable Rust version. Review and commit that toolchain change with the release PR. Merge only after normal CI and Runtime E2E have completed for the PR head.

## Upgrade and rollback checklist

v0.7.2 is a stable patch on the 0.7 line. It keeps the current storage model only (no 0.6.x cutover code): a profile already on 0.7.0/0.7.1 upgrades in place with no schema migration, while a user still on 0.6.x must install 0.7.1 first. User-visible upgrade wording and mechanism details are owned by [CHANGELOG.md](../../CHANGELOG.md); this checklist records only release gates.

- [ ] Back up the user's TauTerm application data before installing (config, credentials, and any legacy `sessions.json`). No automatic backup covers the whole app-data tree.
- [ ] Confirm both READMEs link [CHANGELOG.md](../../CHANGELOG.md) for the v0.7.2 upgrade boundary: 0.7.0/0.7.1 data is preserved, 0.6.x users must go through 0.7.1, and a direct 0.6.x → 0.7.2 install leaves `sessions.json` untouched/unimported and pauses autosave for an unsupported workspace layout until the user resets it.
- [ ] **0.7.1 → 0.7.2:** this patch changes no SQLite schema, workspace v2 format, ConfigStore version or credential reference format. On a real profile, verify normal in-place install/upgrade/launch/uninstall, and that Session Library assets, settings, credentials and a non-default v2 workspace survive unchanged. Do not rerun a 0.6.x cutover flow on an already-migrated profile.
- [ ] **Direct 0.6.x → 0.7.2 recovery (not a supported migration):** if tested on a disposable profile, verify legacy `sessions.json` bytes are unchanged and an empty Session Library opens; an old v1/corrupt `workspace.layout` pauses autosave and shows the recoverable workspace banner. Clicking **Back up and reset layout** preserves the raw value under `workspace.layout.invalid.backup` (timestamped when a backup already exists), removes the active key, starts from the default workspace and resumes autosave. Old sessions must be re-created; do not describe this as automatic migration or deletion.
- [ ] **ConfigStore safety:** on a disposable profile with an unreadable or newer-version `settings.json`, verify first start copies the raw file to a non-overwriting quarantine path, starts with defaults, surfaces the Degraded `config_quarantined` startup notice, and that the next settings write produces a valid file while the quarantine copy survives.
- [ ] Record the release channel explicitly: v0.7.2 follows the stable release path. Final hosted CI, package-verification and real-WebView evidence for the exact source SHA are owned by [TESTING.md](TESTING.md); do not tag or publish on local or partial evidence.
- [ ] Rollback: there is no supported downgrade path. Keep the app-data backup taken before upgrade. Do not claim 0.7.2 → 0.7.1 or 0.7.x → 0.6.x rollback support without a separate lifecycle validation.

## Windows release trust status

当前开发阶段的 Windows 发布**不要求 Authenticode**。Release workflow 仍然 fail-closed 地要求并验证 Tauri updater 签名，但 NSIS、主程序、TauTerm service 和 TRDP helper 当前可能没有 Windows publisher signature，因此 Windows reputation/SmartScreen 提示属于当前已知发布限制。

在 TauTerm 进入面向广泛生产分发的 Windows 发布阶段前，应恢复 Authenticode + RFC 3161 时间戳，并在 workflow 中重新建立 signer/timestamp 的 fail-closed 验证。PFX、密码和时间戳配置届时只能来自 Actions secrets，不得提交到仓库。

## 2. Run the permanent Release workflow

After the release PR is merged:

1. open **Actions → Release → Run workflow**;
2. select `master`;
3. enter the full version such as `0.7.0` or `0.7.0-rc.1`;
4. start the workflow. The `publish` job waits for approval in the protected `release` Environment after `assemble` finishes; see [Publication approval environment](#publication-approval-environment).

Do not create the tag manually. The workflow verifies that the selected commit is still current `master`, validates version/CHANGELOG metadata, and then runs the permanent qualification set against that exact source SHA. The quality, TRDP Native, Runtime E2E, dependency security, performance and reliability gates block the platform build jobs; package-level lifecycle verification runs in parallel after `prepare`, builds its own installers, and gates assembly and publication:

- normal cross-platform CI quality gate;
- TRDP Native/interoperability gate;
- Linux and Windows Runtime E2E;
- dependency advisory security gate;
- release-mode performance contract;
- 15-minute release-mode reliability qualification soak;
- package-level lifecycle verification on hosted runners: Windows NSIS **install/launch/uninstall of the current package** in `-HostedLifecycleOnly` mode (upgrade from the published baseline and com0com-ownership scenarios need full mode on a real Windows 10/11 host), Linux deb/rpm/AppImage, and macOS DMG.

The build jobs consume the same immutable source SHA used by these gates.

Release runs themselves are serialized by the workflow-level `tauterm-release` concurrency group with `cancel-in-progress: false`. The reusable gates that apply PR cancellation — `runtime-e2e.yml`, `package-verification.yml` and `trdp-native.yml` — use run-unique concurrency groups for every non-PR event, so a manual `workflow_dispatch` for the same SHA cannot cancel an in-flight Release gate; pull-request runs keep cancelling superseded runs for the same pull request. Other reusable gates called by Release either expose no `ref` input on dispatch (`ci.yml`) or define no concurrency group (`performance.yml`, `security.yml`, `reliability.yml`), so they cannot cancel a Release run.

The `publish` job targets the `release` GitHub Environment. Required reviewers and deployment branch protection are configured in repository settings rather than in this repository; see [Publication approval environment](#publication-approval-environment).

### Runtime E2E outcome

Release ships only when **both** the Linux and Windows real-WebView runtime gates executed their exact expected assertions and passed for the exact source SHA. Each platform runs the 30-test runtime smoke selection and the separate 2-test fault-injection selection, and each log must prove exactly that passing count with no failures, skips or pending tests. `runtime-e2e.yml` exposes `linux_status` and `windows_status`; the Release `runtime-policy` job requires both to be `passed`, so a skipped, cancelled or unproven Linux or Windows run fails the release. There is no environment-based exemption and no partial-platform pass: if the hosted runner cannot drive a real WebView, the release fails and the harness gets fixed. The result gate in [TESTING.md](TESTING.md#runtime-e2e) rejects a run that executed the wrong count, skipped tests, or never created a WebDriver session.

## 3. Artifact and updater gates

The workflow requires the exact updater targets and artifact suffixes in the [canonical target catalog](../../src-tauri/updater-targets.json). Runtime policy, manifest assembly, and public download verification all consume this catalog.

Staging verifies required bundled components, non-empty assets, TauTerm's MIT/Apache license texts, the TCNOpen MPL license, the curated `THIRD_PARTY_LICENSES.md`, and the dependency notice generated from the resolved Cargo/npm graph. Windows staging additionally verifies the com0com GPL license text is present in the installer.

Assembly first downloads the official com0com 3.0.0.0 corresponding-source ZIP (218,810 bytes) into a temporary path, verifies the pinned SHA-256 `6751E911F73980B23CC878A456EB99D1DC6D0603C11C1D3CED109ABE1C556380` with `scripts/verify-com0com-source.mjs`, checks ZIP integrity, and only then adds it to the release asset set as `com0com-3.0.0.0-source.zip`. `scripts/assemble-release.js` and `scripts/publish-release.mjs` verify the same pin again when that archive is present, so a tampered download cannot be checksummed, attested or uploaded. The archive, the pin and the GPL source-delivery obligation are recorded in [resources/com0com/SOURCE.md](../../resources/com0com/SOURCE.md). Assembly then verifies updater signatures and generates the channel manifest (`latest.json` for stable releases, `prerelease.json` for alpha/beta/rc releases) plus `SHA256SUMS`.

The publish job validates local `SHA256SUMS` before any remote mutation: the manifest must exist, cover every staged asset (every file except itself), and match the staged bytes. After it creates the draft release and uploads the assets — and before making the release public or promoting it to latest — it verifies every uploaded asset's name, non-zero size and SHA-256 against the local files. It uses the GitHub release-asset digest when the API provides one; when the digest is missing it downloads that exact asset through the release-asset API and hashes the downloaded bytes. Any missing or unexpected asset, size mismatch, digest mismatch or downloaded-bytes mismatch fails closed and rolls back through the normal ownership rules.

Updater signature verification trusts only the single active public key in `src-tauri/tauri.conf.json` for a normal release. A declared bridge release — the release that ships a new updater public key while its artifacts are still signed with the previous private key — may additionally verify against old public key(s) listed in `src-tauri/updater-bridge-pubkeys.json`, for exactly the declared version. The shared trust policy lives in `scripts/lib/updater-trust.js`; see [Updater signing key rotation](#updater-signing-key-rotation).

The publish job derives a temporary GitHub Release notes file from the corresponding `CHANGELOG.md` section; no second committed release-note document exists.

## Package-level lifecycle gate

The `package-verification` job calls `.github/workflows/package-verification.yml` for the exact release SHA, and `assemble` waits for it; a failure blocks assembly and therefore publish. It builds its own installers with the release bundle commands and an ephemeral per-run updater key, then exercises the hosted lifecycle: on Windows (`windows-2022`) install → launch → uninstall of the current package (`-HostedLifecycleOnly`); on Linux deb/rpm/AppImage under Xvfb; on macOS the DMG + updater archive + real `codesign`/`spctl` evidence. The previous-baseline upgrade and the third-party/owned-driver com0com scenarios are **not** part of the hosted Windows run: they require full mode on a real Windows 10/11 host because Server's `setupc` does not exit after creating the driver pair and the published `0.6.15` installer waits on it. Coverage, log rules, evidence artifacts, self-tests and the explicit uncovered list are owned by [TESTING.md](TESTING.md#package-level-verification). Because it rebuilds every installer, release wall-clock time grows by roughly one package-build run; the job runs in parallel with the normal build jobs and only gates assembly.

Hosted Windows images already provide a qualifying WebView2 runtime, so the installer's online-bootstrapper branch (runtime absent) and minimum-version upgrade branch are not exercised there. Releases that change the Windows WebView2 distribution policy or version floor additionally require the manual validation owned by [TESTING.md](TESTING.md#manual-validation-that-still-matters): a clean Windows VM without WebView2 for the missing-runtime branch and a machine with an older-than-floor runtime for the upgrade branch; record the OS build, runtime versions and installer evidence with the release.

## macOS signing evidence gate

The macOS package is a tech preview and is not Developer ID signed or notarized today; [SUPPORTED_PLATFORMS.md](SUPPORTED_PLATFORMS.md#signing-and-updater-status) owns the public status statement. The Release workflow never claims a signing state the artifacts do not have.

The `build-macos-arm` job declares `MACOS_SIGNING_STATE: unsigned` and runs `scripts/verify-macos-signing.sh` against the built `.app` (`src-tauri/target/release/bundle/macos/TauTerm.app`) after bundling and before staging. The script runs the real commands and records their complete output:

- `codesign --verify --deep --strict --verbose=2 "<app>"`
- `codesign -dv --verbose=4 "<app>"`
- `spctl -a -vvv "<app>"`

It writes an evidence directory `macos-signing-evidence/` containing `codesign-verify.txt`, `codesign-identity.txt`, `spctl.txt` and `summary.md`, appends the summary to the job's step summary, and the workflow uploads it as the `macos-signing-evidence` Actions artifact. That artifact is retained for 7 days and is not part of the `release-*` asset set or the GitHub Release.

The gate fails closed on the declared state:

- `unsigned` passes only when `codesign -dv` reports no `Developer ID Application` authority and `spctl` rejects the app. Tauri may emit an ad-hoc signature for the bundle; that is recorded explicitly, and `codesign --verify` may pass for it, but it is still reported as not developer-signed and not notarized.
- `signed` requires `codesign --verify --deep --strict` to pass, a `Developer ID Application` authority in `codesign -dv`, and `spctl` acceptance.
- `notarized` requires everything in `signed` plus `spctl` reporting a `Notarized Developer ID` source.

A missing `.app`, an unavailable tool, empty command output, an unset/unknown state, or evidence that contradicts the declaration all fail the job while still writing the evidence that was observed. If a valid Developer ID signature appears while the workflow still declares `unsigned`, the job fails until the declaration and the real signing/notarization setup are updated together. Never flip `MACOS_SIGNING_STATE` without matching runner evidence; real notarization credentials are not configured yet.

`scripts/test-verify-macos-signing.mjs` exercises the gate's parsing and verdict logic end to end with fake `codesign`/`spctl` executables. It needs a POSIX bash, so run it on Linux, macOS, or WSL; the fake commands test only the gate, not a real Apple signature.

## Update channels (stable and prerelease)

Stable and prerelease updates are explicit, independent channels. Clients never switch channel based on a request header, user agent, or "newest version wins" fallback.

**Stable channel.** A stable release (`X.Y.Z`) publishes `latest.json` (manifest `channel: "stable"`) whose artifact URLs point at that version's tag. Stable builds are compiled with `plugins.updater.endpoints` from `src-tauri/tauri.conf.json`, i.e. `https://github.com/hamburger-os/TauTerm/releases/latest/download/latest.json`. A stable release becomes `/releases/latest` only after its public tag-scoped manifest and downloadable artifacts verify; the `/releases/latest` endpoint is verified again before finalization.

**Prerelease channel.** An alpha/beta/rc release (`X.Y.Z-rc.N`) publishes `prerelease.json` (manifest `channel: "prerelease"`) instead of `latest.json`, with artifact URLs pointing at its own tag. It is still a GitHub pre-release, so it never replaces `/releases/latest` or the stable manifest. Pre-release builds are compiled with the explicit prerelease updater profile `src-tauri/tauri.prerelease.conf.json`, which sets the compiled endpoint to the dedicated channel release `updater-prerelease`:

`https://github.com/hamburger-os/TauTerm/releases/download/updater-prerelease/prerelease.json`

The `updater-prerelease` release is permanent channel infrastructure, not a versioned release. Its tag is created once; once a prerelease publish succeeds it is never moved or deleted (do not treat it as a version tag). Only a rollback of the attempt that first created it may delete the release and its tag to restore the prior "channel absent" state. It is marked as a pre-release so it cannot become `/releases/latest`, and its only updater asset is `prerelease.json`, which the publish job replaces after each successful prerelease publish. The channel release carries a fixed `<!-- tauterm-updater-channel: prerelease -->` marker and a machine-readable-only body; publish refuses to update a release with that tag that lacks the marker or is not a published pre-release. The workflow uploads `prerelease.json` only after the tag-scoped public prerelease manifest verifies, then verifies the public channel URL (same version, targets, artifact URLs and signatures) before finalizing. Stable publishes never read or modify the channel release.

**Opting in and out.** A client opts into prereleases only by installing a build produced from a prerelease version (from the GitHub pre-release page); that build embeds the prerelease endpoint. It then receives later prereleases through the channel release as they are published. To return to stable, install a stable build manually — prerelease builds never silently follow `latest.json` to stable, and stable builds are never offered a prerelease. There is no in-app cross-channel switch today.

**Native policy.** `src-tauri/src/updater_policy.rs` derives `channel` (`stable` / `prerelease` / `custom`) only from the updater endpoints compiled into the build and reports it in `get_updater_policy` and the diagnostics bundle. A channel/version mismatch (a prerelease version compiled with the stable endpoint, or a stable version compiled with the prerelease endpoint) fails closed with mode `unavailable` instead of letting the compiled endpoint move the client across channels. An endpoint list that is not one of the two known endpoints is reported as the explicit `custom` override.

**Verification and trust.** `assemble-release.js` writes exactly the manifest of the version's channel and rejects an asset set that already contains any updater manifest. `verify-published-updater.js` requires the manifest URL to be one of the two allowed endpoints for the version's channel, requires `version` and `channel` fields to match, checks the exact target set and tag-scoped artifact URLs, and applies the normal signature/signed-version checks. Bridge-key trust works identically for prereleases: `bridgeVersion` must equal the exact release version (including any `-rc.N` suffix), and a prerelease bridge is only visible to prerelease-channel clients.

**Rollback of a prerelease publish.** Before finalization, a failed prerelease publish restores the previous channel manifest asset (or, if the channel release was created by this run, deletes that channel release and its tag), then rolls back the version release and tag as described under [Failure recovery](#failure-recovery). If the previous channel manifest cannot be restored, the published prerelease release and tag are kept in place and a warning is emitted, so the channel never points at deleted artifacts; fix the channel release manually and then remove the leftover version release/tag if needed. Stable publishes are unaffected by this path.

## Publication approval environment

The `publish` job declares `environment: release`. The repository's `release` Environment currently requires reviewer approval and permits deployment only from `master`; those rules are configured in repository settings, not in this repository, and the workflow does not create or modify them. The publish job therefore waits for approval after `assemble` has verified the release assets. An environment approval never replaces the preflight, build, assembly or asset-verification gates, which all run before the publish job. Record the reviewers in the private release log rather than committing account details here.

### Tag protection

The repository ruleset `release-tags` blocks deletion and non-fast-forward updates of `v*` and `updater-prerelease` tags; repository administrators are allowed to bypass it for recovery. The publish job creates an annotated tag owned by that run and removes it on rollback. If the workflow token cannot bypass the tag ruleset and a failed publish must remove the run-owned tag, an administrator must delete that exact tag before retrying. Never move, delete or reuse a tag that points to published or unknown content.

## Failure recovery

The publish stage is fail-closed. Its state machine lives in `scripts/publish-release.mjs` (called by the publish job) and is unit-tested with simulated `gh`/`git` outcomes and signals by `scripts/test-release-publish.mjs`.

A missing or malformed local `SHA256SUMS` entry, a local-byte mismatch or an invalid pinned com0com source archive aborts before any tag, release or upload exists. Post-upload asset verification failures happen while the release is still a draft and before the prerelease channel is updated, so the same ownership-based rollback below applies.

### Publish ownership, rollback and cancellation

Before creating anything, publish re-checks that `master` still equals the release source SHA and that the tag does not exist remotely. An existing published release, a draft that carries any asset, or a draft whose asset list cannot be verified is blocking: it is never deleted or overwritten. Only stale drafts with zero assets are removed, explicitly and before any tag or release exists, after which the release list is re-checked. A non-empty or published release that appears for the same tag after the prepare job or after this run created its draft makes publishing fail; releases without this run's marker are left untouched.

A release belongs to this run only when its body carries the run marker `<!-- tauterm-release-run: <run-id>-<run-attempt> -->`, appended as a hidden HTML comment to the generated notes before `gh release create` starts. Rollback (and draft verification) locate the release by that marker, so a draft is found and deleted even when `gh release create` exits non-zero after a partial upload, a lost response, or a timeout. A tag belongs to this run only when the remote ref still points at the exact annotated tag object created locally during this run; pre-existing or moved tags are never deleted.

Any failure before the release is finalized deletes the marker-owned release (draft or already made public) and then the run-owned tag. Release deletion is retried up to three times; HTTP 404 counts as already deleted. If an owned release cannot be removed, tag cleanup is skipped and a warning is emitted so the leftover release and tag are removed manually; partial rollback is never reported as clean. Rollback problems never replace the original failing command's exit status.

For a prerelease publish, the shared `updater-prerelease` channel is rolled back first: the previous `prerelease.json` asset is restored (or the asset/channel release created by this run is removed) before the version release and tag are deleted. If that restore fails, version cleanup is skipped with a warning. The publish unit tests cover channel replacement, restore on failed channel verification, first-publish channel creation and deletion, restore failure, cancellation during channel verification, and channel state that must not be overwritten. They also cover local `SHA256SUMS` coverage, hash and malformed-manifest failures, and post-upload digest mismatch, size mismatch, missing-digest download+hash and tampered-download rollback cases.

`SIGINT` and `SIGTERM` before finalization abort the active command, run the same rollback, and exit with 128+signal (130 for `SIGINT`, 143 for `SIGTERM`). Cancellation therefore does not leave a half-published tag or release, and the cancellation status is preserved whether rollback succeeds or fails. Once a release is finalized, a later cancellation does not delete it.

If a runner is force-killed before rollback can run, leftovers may remain; a non-empty draft or existing tag then blocks the next attempt. Confirm no release run is still active, manually remove only the marker-owned draft / the tag object created by that run if it is safe to do so, otherwise start from a new version. Never move or reuse a tag of a published release. After a clean rollback the same version can be released again; every run attempt has a distinct marker because it includes `GITHUB_RUN_ATTEMPT`.

- If a build/assembly job fails without source changes, re-run the failed jobs.
- The macOS release job compiles the application once, then uses Tauri's standalone bundle command. The bundle script removes only generated bundle output before each attempt and retries the specific `bundle_dmg.sh` / `hdiutil: create failed - Resource busy` failure at most three times with 5/10/20-second backoff. Other failures and exhausted retries remain fatal; the complete signed updater archive and DMG must still pass normal staging and verification, and the signing evidence gate must pass, before the job's artifacts are staged. CI exercises the retry policy with simulated command outcomes.
- If Windows Runtime E2E fails, the release stops. Fix the harness or the product on `master` and start a new run; never reinterpret a failed or zero-test run as a pass.
- If source must change, merge the fix through normal CI and start a new release run from the new `master`.
- Never move a tag that belongs to an already published release.

## Updater signing key rotation

The Tauri updater key is separate from Apple code signing and Windows Authenticode. Installed clients verify updates against the minisign public key compiled into the build they are running (`plugins.updater.pubkey` in `src-tauri/tauri.conf.json`; the current key id is `9EE5D45721C67400`, update this line after a rotation). Whoever holds the private key can sign an update for every installed client, so it is the highest-value release secret.

### Custody and access

- The private key and its password live only in the repository Actions secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, passed to the build jobs. Never print, commit, upload, or share them; do not put them in repository variables.
- Repository administrators can create or replace Actions secrets; secret values are write-only in GitHub. Anyone who can merge to `master` or change `.github/workflows/release.yml` can reach the secret through a workflow run, so `master` and workflow changes are inside the trust boundary and require maintainer review. Keep the short list of key custodians in the private password manager, not in this repository. The `publish` job targets the `release` GitHub Environment; configure required reviewers and deployment branch protection there and record the reviewers in the private release log. Environment protection rules are repository settings, not versioned in this repository.
- Keep an encrypted offline backup of the private key and a separate copy of the password in two secure locations. Losing the private key without a bridge release strands installed clients on the old key.
- Only the updater key rotates here; Apple notarization and Windows Authenticode credentials are separate trust layers and separate secrets.

### Generate and store a replacement key

1. On a trusted offline machine, generate a new pair with `npm run tauri -- signer generate -w <path>` and a strong, unique password (do not reuse the old password).
2. Keep the private key file and password offline in the custody locations above; record only the new public key id in the private rotation log.
3. Set `plugins.updater.pubkey` to the base64 of the new minisign public key text, the same shape as the current value. The decoded `untrusted comment: minisign public key: <id>` line carries the key id.
4. Do not overwrite the Actions signing secrets with the new key until the bridge release has been published: the bridge itself must still be signed with the old private key.

### Rotation with overlap (bridge release)

Clients that trust key K1 cannot verify an update signed by K2 until they run a build that embeds K2. Rotation therefore uses a bridge release produced by the normal Release workflow:

1. Prepare a bridge PR that (a) sets `plugins.updater.pubkey` in `src-tauri/tauri.conf.json` to the new key K2 and (b) fills in `src-tauri/updater-bridge-pubkeys.json`:

   ```json
   {
     "schemaVersion": 1,
     "bridgeVersion": "X.Y.Z",
     "previousPublicKeys": ["<base64 Tauri pubkey of K1>"]
   }
   ```

   `bridgeVersion` must be the bridge release version, and each `previousPublicKeys` entry uses the same base64 format as `plugins.updater.pubkey`. Leave the Actions signing secrets on the old private key S1 for this release.
2. Release the bridge version. Its artifacts are signed with S1, its app embeds K2, and `assemble-release.js` / `verify-published-updater.js` verify against K2 first and then against K1 only because the bridge file declares exactly this version. Logs name the declared bridge key (`verified with declared bridge key <id>; the active key did not verify it`). Normal releases verify against the active key only; an unknown key or a bridge file left over for another version fails closed. A bridge for stable clients must be a stable release: the stable endpoint only serves `/releases/latest`, while a prerelease bridge is visible only to prerelease-channel clients through `prerelease.json`. `bridgeVersion` is the exact version being released, including any prerelease suffix. `scripts/test-updater-trust.mjs` covers accepted bridge keys and rejected unknown keys.
3. After the bridge is published, switch `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` to S2; all later releases are signed with K2.
4. In the very next release PR, reset `src-tauri/updater-bridge-pubkeys.json` to `bridgeVersion: null` and `previousPublicKeys: []` (or remove the file) while keeping K2 active. A stale bridge file makes verification fail closed, so K1 cannot remain trusted silently.
5. Clients that installed the bridge trust K2 and keep updating. Clients that missed the bridge still trust K1 and cannot verify K2-signed releases: they must reinstall manually from a current release (or install the bridge first).

Do not rotate by simply replacing the secret and pubkey together: the first new-key release would be rejected by every installed client, with no automatic recovery path.

### Compromise or revocation

- If the active private key is suspected compromised, stop starting releases and treat published updates as untrusted. Replace the Actions secret, remove any bridge entries that trust the compromised key, and preserve workflow/audit logs. Clients that trust a compromised key cannot be repaired by a normally signed update — the attacker can produce a validly signed manifest too. Publish a security advisory with manual reinstall instructions and make the clean replacement build embed the new key.
- If the old key is retired normally, remove it from the bridge trust file in the next release PR as above, then delete the old secret after the overlap window closes and keep the old public key id recorded for audit.

### Drill and verification

- Run the offline drill before a rotation PR: `npm run drill:updater-keys` (or `node scripts/drill-updater-key-rotation.mjs`). It generates ephemeral old/new key pairs in a temporary directory, assembles and publishes a bridge release through the real `assemble-release.js` / `publish-release.mjs` / `verify-published-updater.js` state machines with a simulated GitHub/git transport, and proves: the bridge key is accepted only for the declared bridge version; the next version with the bridge file still present fails closed; once the bridge file is removed, old-key-signed artifacts are rejected; and a new-key-signed release publishes normally. The drill's minisign step is a policy-equivalent simulated runner (fixtures are mapped to their signing key), so it needs no real key, secret, or `minisign` binary; real signature parsing is covered by `npm run check:release-signatures`. `npm run check:updater-trust` runs the drill plus the trust and release-channel tests, and `npm run check:release-publish` covers the publish state machine including the prerelease channel rollback paths, local `SHA256SUMS` validation and post-upload asset digest/download verification. `node scripts/test-com0com-source.mjs` covers the pinned corresponding-source verifier; `npm run license:check` checks the provenance markers and workflow wiring.
- Before a rotation PR, also run `npm run check:updater-trust`, `npm run check:updater-release-channel`, `npm run check:release-publish`, and the signing-gate tests; all are deterministic and need no signing key.
- Rehearse the full bridge sequence on a non-production fork or with throwaway keys: fill the bridge file, confirm the bridge artifacts verify with the old key and the logs name the declared bridge key, then switch keys and publish a follow-up release. In production, plan the bridge for stable clients as a stable release because the stable endpoint is `/releases/latest/download/latest.json` and pre-releases do not reach stable clients; prerelease-channel clients only see the `updater-prerelease` channel manifest. Confirm an installation of the previous version updates to the bridge and on to the next release. Record key ids and dates in the private rotation log, never the private key or password.

## Workflow policy

Keep the repository release mechanism centralized in the permanent CI and Release workflows. CI validates source but must not modify or push source code.
