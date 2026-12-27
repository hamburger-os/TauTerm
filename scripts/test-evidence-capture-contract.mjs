#!/usr/bin/env node
/**
 * Evidence Session Capture & Read-Only Replay contract tests.
 *
 * Verifies pure timeline stepping, base64/hex/text decoding, protocol-inspector
 * payload projection, and ensures CaptureReplayOverlay reuses TerminalSurface
 * in strictly read-only mode without bypassing Rust-owned file dialogs.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_REPLAY_STEP_DELAY_MS,
  buildProtocolInspectPayload,
  bytesToHexPreview,
  bytesToTextPreview,
  clampReplayCursor,
  collectReplayChunksRange,
  computePlaybackDelayMs,
  decodeBase64Bytes,
  formatCaptureBytes,
  formatRelativeOffsetNs,
} from "../src/core/evidence-capture.ts";
import { RUNTIME_GUARD_ACTIVITY_KINDS } from "../src/core/runtime-guard.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 1. Formatting helpers
assert.equal(formatRelativeOffsetNs(0), "+0.000s");
assert.equal(formatRelativeOffsetNs(-500), "+0.000s");
assert.equal(formatRelativeOffsetNs(1_250_000_000), "+1.250s");
assert.equal(formatRelativeOffsetNs(65_400_000_000), "+1m 05.4s");

assert.equal(formatCaptureBytes(0), "0 B");
assert.equal(formatCaptureBytes(512), "512 B");
assert.equal(formatCaptureBytes(2048), "2.0 KB");
assert.equal(formatCaptureBytes(5 * 1024 * 1024), "5.00 MB");

// 2. Base64 & hex/text preview
const helloB64 = Buffer.from("AT+CGMI\r\n", "utf8").toString("base64");
const helloBytes = decodeBase64Bytes(helloB64);
assert.equal(helloBytes.length, 9);
assert.equal(bytesToTextPreview(helloBytes), "AT+CGMI\\r\\n");
assert.equal(bytesToHexPreview(helloBytes, 4), "41 54 2B 43 …");
assert.equal(
  Buffer.from(decodeBase64Bytes(helloB64, 4)).toString("utf8"),
  "AT+C",
  "table previews must decode only the requested Base64 prefix",
);
assert.equal(decodeBase64Bytes(helloB64, 4).length, 4);
assert.equal(decodeBase64Bytes(helloB64, 999).length, helloBytes.length);
const longPreviewB64 = Buffer.from("A".repeat(200), "utf8").toString("base64");
assert.ok(
  bytesToHexPreview(decodeBase64Bytes(longPreviewB64, 49), 48).endsWith("…"),
  "prefix-decoded hex previews must still mark truncation with an ellipsis",
);
assert.ok(
  bytesToTextPreview(decodeBase64Bytes(longPreviewB64, 111), 110).endsWith("…"),
  "prefix-decoded text previews must still mark truncation with an ellipsis",
);

// 3. Playback speed & bounded delay clamping
assert.equal(computePlaybackDelayMs(1_000_000, 2_000_000, "instant"), 0);
assert.equal(computePlaybackDelayMs(1_000_000_000, 1_500_000_000, 1), 500);
assert.equal(computePlaybackDelayMs(1_000_000_000, 1_500_000_000, 2), 250);
assert.equal(computePlaybackDelayMs(1_000_000_000, 1_500_000_000, 0.5), 1000);
assert.equal(
  computePlaybackDelayMs(0, 120_000_000_000, 1),
  MAX_REPLAY_STEP_DELAY_MS,
  "long idle gaps must clamp to MAX_REPLAY_STEP_DELAY_MS",
);

// 4. Cursor clamping & range collection (RX-only vs RX+TX)
assert.equal(clampReplayCursor(-5, 10), -1);
assert.equal(clampReplayCursor(25, 10), 9);
assert.equal(clampReplayCursor(0, 0), -1);

const sampleEvents = [
  { seq: 1, kind: "rx", wallNs: 1, monoNs: 10, payloadB64: Buffer.from("RX1").toString("base64") },
  { seq: 2, kind: "tx", wallNs: 2, monoNs: 20, payloadB64: Buffer.from("TX1").toString("base64") },
  { seq: 3, kind: "marker", wallNs: 3, monoNs: 30, label: "boot" },
  { seq: 4, kind: "rx", wallNs: 4, monoNs: 40, payloadB64: Buffer.from("RX2").toString("base64") },
];
const rxOnly = collectReplayChunksRange(sampleEvents, -1, 3, false);
assert.equal(rxOnly.length, 2);
assert.equal(Buffer.from(rxOnly[0]).toString("utf8"), "RX1");
assert.equal(Buffer.from(rxOnly[1]).toString("utf8"), "RX2");

const rxAndTx = collectReplayChunksRange(sampleEvents, -1, 3, true);
assert.equal(rxAndTx.length, 3);
assert.equal(Buffer.from(rxAndTx[1]).toString("utf8"), "TX1");

// Incremental advance (from index 1 to 3) only collects index 2..=3.
const incremental = collectReplayChunksRange(sampleEvents, 1, 3, true);
assert.equal(incremental.length, 1);
assert.equal(Buffer.from(incremental[0]).toString("utf8"), "RX2");

// 5. Protocol Inspector payload handoff (binary -> HEX, AT/NMEA -> text)
const modbusB64 = Buffer.from([0x01, 0x03, 0x00, 0x00, 0x00, 0x02, 0xc4, 0x0b]).toString("base64");
assert.equal(
  buildProtocolInspectPayload({ seq: 1, kind: "rx", wallNs: 0, monoNs: 0, payloadB64: modbusB64 }),
  "01 03 00 00 00 02 C4 0B",
);
assert.equal(
  buildProtocolInspectPayload({ seq: 2, kind: "tx", wallNs: 0, monoNs: 0, payloadB64: helloB64 }),
  "AT+CGMI",
);
assert.equal(
  buildProtocolInspectPayload({ seq: 3, kind: "marker", wallNs: 0, monoNs: 0, label: "m" }),
  null,
);

// 6. WorkGuard activity kind includes evidence_capture
assert.ok(
  RUNTIME_GUARD_ACTIVITY_KINDS.includes("evidence_capture"),
  "evidence_capture must be registered in RUNTIME_GUARD_ACTIVITY_KINDS",
);

// 7. Architectural contracts: read-only replay surface & no raw path inputs in capture commands
const replaySource = readFileSync(
  path.join(ROOT, "src", "components", "Capture", "CaptureReplayOverlay.tsx"),
  "utf8",
);
assert.match(replaySource, /<TerminalSurface\b/, "CaptureReplayOverlay must reuse TerminalSurface");
assert.match(replaySource, /inputEnabled=\{false\}/, "CaptureReplayOverlay TerminalSurface must stay read-only");
assert.match(replaySource, /tauterm:protocol-inspect/, "CaptureReplayOverlay must support Protocol Inspector handoff");
assert.match(replaySource, /evidence_capture_replay_highlights/, "Replay must load the complete marker/gap index");
assert.match(replaySource, /requestWindow/, "Replay must page across timeline windows instead of stopping at 2000 events");
assert.doesNotMatch(
  replaySource,
  /list\.length >= 24/,
  "marker/gap navigation must not be truncated to the first 24 entries of a window",
);

const rustCommandsSource = readFileSync(
  path.join(ROOT, "src-tauri", "src", "commands", "capture.rs"),
  "utf8",
);
assert.match(rustCommandsSource, /blocking_pick_file/, "Replay open must use Rust native file dialog");
assert.match(rustCommandsSource, /blocking_save_file/, "Capture save/export must use Rust native file dialog");
assert.match(rustCommandsSource, /begin_activity_for/, "Evidence capture must register SessionStore activity lease");
assert.match(rustCommandsSource, /evidence_capture_limits/, "Capture limits must come from a backend command");
assert.match(rustCommandsSource, /evidence_capture_replay_highlights/, "Replay highlights command must be exposed");
assert.match(rustCommandsSource, /capture_unsupported/, "Unsupported plugins must be rejected instead of producing empty captures");

const captureControlSource = readFileSync(
  path.join(ROOT, "src", "components", "Layout", "CaptureControl.tsx"),
  "utf8",
);
assert.match(captureControlSource, /evidence_capture_limits/, "CaptureControl must consume backend capture limits");
assert.match(captureControlSource, /evidence_capture/, "CaptureControl must gate on the manifest evidence_capture capability");
assert.doesNotMatch(captureControlSource, /4096/, "CaptureControl must not advertise the retired 4 GB preset");

const libSource = readFileSync(path.join(ROOT, "src-tauri", "src", "lib.rs"), "utf8");
assert.match(libSource, /commands::capture::evidence_capture_limits/, "evidence_capture_limits must be registered");
assert.match(libSource, /commands::capture::evidence_capture_replay_highlights/, "highlight command must be registered");

const captureBackend = readFileSync(
  path.join(ROOT, "src-tauri", "src", "kernel", "evidence_capture.rs"),
  "utf8",
);
assert.match(captureBackend, /MAX_CAPTURE_MAX_BYTES: u64 = 512 \* 1024 \* 1024/);
assert.match(captureBackend, /MIN_CAPTURE_MAX_BYTES: u64 = 64 \* 1024 \* 1024/);
assert.match(captureBackend, /END_RECORD_RESERVE_BYTES/, "size limit must reserve room for the End record");
assert.match(captureBackend, /side_channel_backpressure/, "side-channel overflow must become an explicit gap");
assert.match(captureBackend, /unreported_gap_counts/, "close must account for undelivered transport gaps");

for (const supported of ["serial", "ssh", "telnet", "network", "local-shell", "rtt"]) {
  const manifest = JSON.parse(readFileSync(
    path.join(ROOT, "src", "plugin-manifests", `${supported}.json`),
    "utf8",
  ));
  assert.ok(manifest.capabilities.includes("evidence_capture"), `${supported} must declare evidence_capture`);
}
for (const unsupported of ["modbus", "trdp", "tftp", "iperf", "ftp"]) {
  const manifest = JSON.parse(readFileSync(
    path.join(ROOT, "src", "plugin-manifests", `${unsupported}.json`),
    "utf8",
  ));
  assert.ok(!manifest.capabilities.includes("evidence_capture"), `${unsupported} must not claim evidence_capture`);
}

console.log("[check:evidence-capture] OK (contract + read-only replay + work-guard checks passed)");
