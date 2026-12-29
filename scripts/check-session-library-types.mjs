// CI freshness gate for Rust-sourced Session Library TypeScript DTOs.
//
// `ts-rs` export tests regenerate `src/core/generated/*.ts` from the Rust kernel DTOs. This gate
// snapshots the generated files before regenerating and fails when regeneration changes bytes,
// so a Rust field/rename change cannot land without its TypeScript projection.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const generatedDir = path.join(root, "src", "core", "generated");
const expected = [
  "BatchConnectPlan.ts",
  "BatchConnectPlanItem.ts",
  "BatchDeleteResult.ts",
  "BatchUpdatePatchRequest.ts",
  "BinaryDataType.ts",
  "BinaryEndian.ts",
  "BinaryFieldSpec.ts",
  "ConnectionTypeInfo.ts",
  "CsvColumnSpec.ts",
  "DeleteFolderResult.ts",
  "DeleteSessionResult.ts",
  "DeleteTagResult.ts",
  "EndpointItem.ts",
  "EvidenceCaptureLimits.ts",
  "EvidenceCaptureStatus.ts",
  "ExportScopeRequest.ts",
  "ExportResult.ts",
  "ExtractorConfig.ts",
  "Folder.ts",
  "FramingMode.ts",
  "HealthItem.ts",
  "HealthLevel.ts",
  "ImportApplyDecision.ts",
  "ImportApplyResult.ts",
  "ImportPreview.ts",
  "ImportPreviewSession.ts",
  "JsonFieldSpec.ts",
  "LibraryChange.ts",
  "LibraryResetResult.ts",
  "LibrarySnapshot.ts",
  "RegexChannelSpec.ts",
  "ReplayEventItem.ts",
  "ReplayEventsPage.ts",
  "ReplayIntegrity.ts",
  "ReplayMeta.ts",
  "ReplayOpenResult.ts",
  "RuntimeGuardActivity.ts",
  "RuntimeGuardRoot.ts",
  "RuntimeGuardSummary.ts",
  "RuntimeId.ts",
  "SavedSessionId.ts",
  "SerialControlRequest.ts",
  "SerialControlResponse.ts",
  "SerialModemStatus.ts",
  "SessionDefinitionState.ts",
  "SessionDetail.ts",
  "SessionDraftRequest.ts",
  "SessionSummary.ts",
  "SessionUpdateDraftRequest.ts",
  "ShutdownAllResult.ts",
  "ShutdownFailure.ts",
  "SignalBatchPayload.ts",
  "SignalChannelSnapshot.ts",
  "SignalGap.ts",
  "SignalLimits.ts",
  "SignalPoint.ts",
  "StartupHealth.ts",
  "Tag.ts",
  "TemplateDeleteResult.ts",
  "TemplateRecord.ts",
];

function snapshot() {
  if (!existsSync(generatedDir)) return null;
  const names = readdirSync(generatedDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".ts"))
    .map(entry => entry.name)
    .sort();
  if (JSON.stringify(names) !== JSON.stringify([...expected].sort())) return null;
  const digest = createHash("sha256");
  for (const name of names) {
    const file = path.join(generatedDir, name);
    digest.update(name);
    digest.update("\0");
    digest.update(readFileSync(file));
    digest.update("\0");
  }
  return digest.digest("hex");
}

const before = snapshot();
if (!before) {
  console.error("session-library DTO bindings are missing or their file set does not match the checked inventory; run: cargo test --locked --manifest-path src-tauri/Cargo.toml --lib export_bindings_ and update scripts/check-session-library-types.mjs when adding/removing a DTO");
  process.exit(1);
}
const run = spawnSync(
  "cargo",
  ["test", "--locked", "--manifest-path", "src-tauri/Cargo.toml", "--lib", "export_bindings_", "--quiet"],
  { cwd: root, stdio: "inherit", env: process.env },
);
if (run.status !== 0) process.exit(run.status ?? 1);
const after = snapshot();
if (!after || after !== before) {
  console.error("session-library DTO bindings were stale or their file set changed and have been regenerated; inspect and commit src/core/generated (and update the explicit inventory for new/removed DTOs).");
  process.exit(1);
}
console.log(`session-library DTO freshness: ${expected.length} generated files match Rust DTOs`);
