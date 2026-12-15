// Tests for scripts/verify-macos-signing.sh.
//
// The script is exercised end to end with fake `codesign` / `spctl` executables
// placed first on PATH, so the real bash gate, evidence files, step summary and
// verdict logic run exactly as they do on the macOS runner.
//
// These tests need a POSIX bash; the repository CI runs them on Ubuntu (and
// they can be run locally under WSL or macOS). On Windows they skip.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

if (process.platform === "win32") {
  console.log(
    "SKIP macOS signing gate tests: they need a POSIX bash (run them on Linux/macOS CI or under WSL).",
  );
  process.exit(0);
}

const SCRIPT = new URL("./verify-macos-signing.sh", import.meta.url);
const APP_RELATIVE = "src-tauri/target/release/bundle/macos/TauTerm.app";

const CODESIGN_SHIM = [
  "#!/usr/bin/env bash",
  "set -u",
  'case "$1" in',
  "  --verify)",
  '    [ "$#" -eq 5 ] || { echo "fake codesign: verify expected 5 args, got $#" >&2; exit 91; }',
  '    [ "$2" = "--deep" ] && [ "$3" = "--strict" ] && [ "$4" = "--verbose=2" ] || { echo "fake codesign: bad verify flags: $*" >&2; exit 91; }',
  '    [ -d "$5" ] || { echo "fake codesign: app bundle missing: $5" >&2; exit 92; }',
  '    cat "$FAKE_FIXTURES/verify.out" >&2',
  '    exit "$(cat "$FAKE_FIXTURES/verify.status")"',
  "    ;;",
  "  -dv)",
  '    [ "$#" -eq 3 ] || { echo "fake codesign: identity expected 3 args, got $#" >&2; exit 91; }',
  '    [ "$2" = "--verbose=4" ] || { echo "fake codesign: bad identity flags: $*" >&2; exit 91; }',
  '    [ -d "$3" ] || { echo "fake codesign: app bundle missing: $3" >&2; exit 92; }',
  '    cat "$FAKE_FIXTURES/identity.out" >&2',
  '    exit "$(cat "$FAKE_FIXTURES/identity.status")"',
  "    ;;",
  '  *) echo "fake codesign: unexpected args: $*" >&2; exit 91 ;;',
  "esac",
  "",
].join("\n");

const SPCTL_SHIM = [
  "#!/usr/bin/env bash",
  "set -u",
  'if [ "$#" -eq 3 ] && [ "$1" = "-a" ] && [ "$2" = "-vvv" ]; then',
  '  if [ ! -d "$3" ]; then echo "fake spctl: app bundle missing: $3" >&2; exit 92; fi',
  '  cat "$FAKE_FIXTURES/spctl.out" >&2',
  '  exit "$(cat "$FAKE_FIXTURES/spctl.status")"',
  "fi",
  'echo "fake spctl: unexpected args: $*" >&2',
  "exit 91",
  "",
].join("\n");

function fixture(status, out) {
  return { status, out };
}

const UNSIGNED = {
  verify: fixture(
    1,
    "TauTerm.app: code object is not signed at all\nIn subcomponent: /tmp/TauTerm.app/Contents/MacOS/tauterm\n",
  ),
  identity: fixture(1, "TauTerm.app: code object is not signed at all\n"),
  spctl: fixture(3, "/tmp/TauTerm.app: rejected\nsource=no usable signature\n"),
};

const ADHOC = {
  verify: fixture(
    0,
    "TauTerm.app: valid on disk\nTauTerm.app: satisfies its Designated Requirement\n",
  ),
  identity: fixture(
    0,
    [
      "Executable=/tmp/TauTerm.app/Contents/MacOS/tauterm",
      "Identifier=com.tauterm.desktop",
      "CodeDirectory v=20400 size=1234 flags=0x2(adhoc) hashes=123+5 location=embedded",
      "Signature=adhoc",
      "Info.plist=not bound",
      "TeamIdentifier=not set",
      "Sealed Resources=none",
      "",
    ].join("\n"),
  ),
  spctl: fixture(3, "/tmp/TauTerm.app: rejected\nsource=no usable signature\n"),
};

const NOTARIZED = {
  verify: fixture(
    0,
    "TauTerm.app: valid on disk\nTauTerm.app: satisfies its Designated Requirement\n",
  ),
  identity: fixture(
    0,
    [
      "Executable=/tmp/TauTerm.app/Contents/MacOS/tauterm",
      "Identifier=com.tauterm.desktop",
      "TeamIdentifier=ABCDE12345",
      "Authority=Developer ID Application: Example Software LLC (ABCDE12345)",
      "Authority=Developer ID Certification Authority",
      "Authority=Apple Root CA",
      "Timestamp=Dec 15, 2026 at 01:02:03",
      "",
    ].join("\n"),
  ),
  spctl: fixture(
    0,
    [
      "/tmp/TauTerm.app: accepted",
      "source=Notarized Developer ID",
      "origin=Developer ID Application: Example Software LLC (ABCDE12345)",
      "",
    ].join("\n"),
  ),
};

const DEVELOPER_ID_NOT_NOTARIZED = {
  verify: NOTARIZED.verify,
  identity: NOTARIZED.identity,
  spctl: fixture(
    3,
    [
      "/tmp/TauTerm.app: rejected",
      "source=Unnotarized Developer ID",
      "origin=Developer ID Application: Example Software LLC (ABCDE12345)",
      "",
    ].join("\n"),
  ),
};

const BROKEN_DEVELOPER_ID = {
  verify: fixture(
    1,
    "TauTerm.app: a sealed resource is missing or invalid\nfile added: /tmp/TauTerm.app/Contents/Resources/extra\n",
  ),
  identity: NOTARIZED.identity,
  spctl: fixture(
    3,
    "/tmp/TauTerm.app: rejected\nsource=Unnotarized Developer ID\norigin=Developer ID Application: Example Software LLC (ABCDE12345)\n",
  ),
};

const EMPTY_UNKNOWN = {
  verify: fixture(1, ""),
  identity: fixture(1, ""),
  spctl: fixture(3, ""),
};

const TOOL_MISSING = {
  verify: fixture(127, ""),
  identity: fixture(127, ""),
  spctl: fixture(127, ""),
};

function assertEvidence({ root, appExists, expected }) {
  const evidence = join(root, "macos-signing-evidence");
  const summary = readFileSync(join(evidence, "summary.md"), "utf8");
  const verifyRaw = readFileSync(join(evidence, "codesign-verify.txt"), "utf8");
  const identityRaw = readFileSync(join(evidence, "codesign-identity.txt"), "utf8");
  const spctlRaw = readFileSync(join(evidence, "spctl.txt"), "utf8");

  assert.ok(
    summary.includes(`Verdict: **${expected.verdict}**`),
    `summary verdict mismatch:\n${summary}`,
  );
  assert.ok(summary.includes(`Declared signing state: \`${expected.state ?? "<unset>"}\``), summary);
  assert.ok(
    summary.includes(`App bundle: \`${join(root, APP_RELATIVE)}\` (found: ${expected.appFound})`),
    summary,
  );
  for (const needle of expected.summaryIncludes ?? []) {
    assert.ok(summary.includes(needle), `summary missing ${JSON.stringify(needle)}:\n${summary}`);
  }
  for (const needle of expected.summaryExcludes ?? []) {
    assert.ok(!summary.includes(needle), `summary unexpectedly contains ${JSON.stringify(needle)}`);
  }
  if (expected.reason) {
    assert.ok(summary.includes(`Failure reason: ${expected.reason}`), summary);
  }
  for (const needle of expected.reasonIncludes ?? []) {
    assert.ok(summary.includes(needle), `summary missing reason fragment ${JSON.stringify(needle)}:\n${summary}`);
  }
  assert.ok(
    verifyRaw.startsWith('$ codesign --verify --deep --strict --verbose=2 "'),
    verifyRaw,
  );
  assert.ok(verifyRaw.includes(`\nexit status: ${expected.failures.verify}\n`), verifyRaw);
  assert.ok(identityRaw.startsWith('$ codesign -dv --verbose=4 "'), identityRaw);
  assert.ok(identityRaw.includes(`\nexit status: ${expected.failures.identity}\n`), identityRaw);
  assert.ok(spctlRaw.startsWith('$ spctl -a -vvv "'), spctlRaw);
  assert.ok(spctlRaw.includes(`\nexit status: ${expected.failures.spctl}\n`), spctlRaw);
  if (expected.rawOutput) {
    assert.ok(verifyRaw.includes(expected.rawOutput.verify), "raw codesign --verify output missing");
    assert.ok(identityRaw.includes(expected.rawOutput.identity), "raw codesign -dv output missing");
    assert.ok(spctlRaw.includes(expected.rawOutput.spctl), "raw spctl output missing");
    assert.ok(summary.includes(expected.rawOutput.verify), "summary must include raw verify output");
    assert.ok(summary.includes(expected.rawOutput.spctl), "summary must include raw spctl output");
  }
  return { summary, verifyRaw, identityRaw, spctlRaw };
}

function runScenario(name, scenario) {
  const root = mkdtempSync(join(tmpdir(), "tauterm-macos-signing-"));
  try {
    const scripts = join(root, "scripts");
    const bin = join(root, "bin");
    const fixtures = join(root, "fixtures");
    mkdirSync(scripts, { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(fixtures, { recursive: true });
    cpSync(SCRIPT, join(scripts, "verify-macos-signing.sh"));

    if (scenario.appExists !== false) {
      mkdirSync(join(root, APP_RELATIVE), { recursive: true });
    }

    for (const [key, value] of Object.entries(scenario.fixtures)) {
      writeFileSync(join(fixtures, `${key}.out`), value.out, "utf8");
      writeFileSync(join(fixtures, `${key}.status`), String(value.status), "utf8");
    }
    writeFileSync(join(bin, "codesign"), CODESIGN_SHIM, { mode: 0o755 });
    writeFileSync(join(bin, "spctl"), SPCTL_SHIM, { mode: 0o755 });

    const stepSummary = join(root, "step-summary.md");
    writeFileSync(stepSummary, "# Existing step summary\n", "utf8");

    const env = {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      FAKE_FIXTURES: fixtures,
      GITHUB_STEP_SUMMARY: stepSummary,
      GITHUB_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "4242",
    };
    if ("state" in scenario) {
      if (scenario.state === undefined) delete env.MACOS_SIGNING_STATE;
      else env.MACOS_SIGNING_STATE = scenario.state;
    }

    const result = spawnSync("bash", [join(scripts, "verify-macos-signing.sh")], {
      cwd: root,
      env,
      encoding: "utf8",
    });
    if (result.error) throw result.error;

    assert.equal(
      result.status,
      scenario.expectedExit,
      `${name}: exit code mismatch\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
    const { summary } = assertEvidence({ root, expected: scenario.expected });
    const appended = readFileSync(stepSummary, "utf8");
    assert.ok(appended.startsWith("# Existing step summary\n"), "step summary must be appended to");
    assert.ok(appended.includes("# macOS signing evidence"), "step summary must contain the evidence summary");
    assert.ok(appended.includes(`Verdict: **${scenario.expected.verdict}**`), appended);
    if (scenario.expectedExit === 0) {
      assert.ok(result.stdout.includes("macOS signing gate PASSED"), result.stdout);
      assert.ok(!result.stdout.includes("::error::"), result.stdout);
    } else {
      assert.ok(result.stdout.includes("::error::macOS signing gate FAILED"), result.stdout);
    }
    console.log(`PASS ${name}`);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

const scenarios = [
  [
    "declared unsigned + genuinely unsigned passes and records real codesign/spctl failures",
    {
      state: "unsigned",
      fixtures: UNSIGNED,
      expectedExit: 0,
      expected: {
        verdict: "PASS",
        state: "unsigned",
        appFound: true,
        failures: { verify: 1, identity: 1, spctl: 3 },
        summaryIncludes: [
          "Observed state: unsigned (no valid signature; not notarized)",
          "source=no usable signature",
          "codesign --verify --deep --strict --verbose=2",
          "codesign -dv --verbose=4",
          "spctl -a -vvv",
        ],
        rawOutput: {
          verify: "TauTerm.app: code object is not signed at all",
          identity: "TauTerm.app: code object is not signed at all",
          spctl: "source=no usable signature",
        },
      },
    },
  ],
  [
    "declared unsigned + ad-hoc signature passes but records the ad-hoc state explicitly",
    {
      state: "unsigned",
      fixtures: ADHOC,
      expectedExit: 0,
      expected: {
        verdict: "PASS",
        state: "unsigned",
        appFound: true,
        failures: { verify: 0, identity: 0, spctl: 3 },
        summaryIncludes: [
          "Observed state: ad-hoc-signed (no Developer ID authority, not notarized; not a distribution signature)",
          "Signature=adhoc",
          "## codesign --verify --deep --strict --verbose=2 (exit 0)",
        ],
        rawOutput: {
          verify: "satisfies its Designated Requirement",
          identity: "Signature=adhoc",
          spctl: "source=no usable signature",
        },
      },
    },
  ],
  [
    "declared unsigned + valid Developer ID signature fails as a stale declaration",
    {
      state: "unsigned",
      fixtures: NOTARIZED,
      expectedExit: 1,
      expected: {
        verdict: "FAIL",
        state: "unsigned",
        appFound: true,
        failures: { verify: 0, identity: 0, spctl: 0 },
        reason: "declared unsigned but codesign -dv reports a Developer ID Application authority",
        summaryIncludes: [
          "Observed state: developer-id-signed and notarized",
          "source=Notarized Developer ID",
        ],
        rawOutput: {
          verify: "satisfies its Designated Requirement",
          identity: "Authority=Developer ID Application: Example Software LLC (ABCDE12345)",
          spctl: "source=Notarized Developer ID",
        },
      },
    },
  ],
  [
    "declared signed + Developer ID signature accepted by Gatekeeper passes",
    {
      state: "signed",
      fixtures: NOTARIZED,
      expectedExit: 0,
      expected: {
        verdict: "PASS",
        state: "signed",
        appFound: true,
        failures: { verify: 0, identity: 0, spctl: 0 },
        summaryIncludes: [
          "Observed state: developer-id-signed and notarized",
          "Authority=Developer ID Application: Example Software LLC (ABCDE12345)",
        ],
        rawOutput: {
          verify: "valid on disk",
          identity: "TeamIdentifier=ABCDE12345",
          spctl: "accepted",
        },
      },
    },
  ],
  [
    "declared signed + unsigned bundle fails closed",
    {
      state: "signed",
      fixtures: UNSIGNED,
      expectedExit: 1,
      expected: {
        verdict: "FAIL",
        state: "signed",
        appFound: true,
        failures: { verify: 1, identity: 1, spctl: 3 },
        reason: "declared signed but codesign --verify --deep --strict failed (exit 1)",
        summaryIncludes: ["Observed state: unsigned (no valid signature; not notarized)"],
        rawOutput: {
          verify: "code object is not signed at all",
          identity: "code object is not signed at all",
          spctl: "source=no usable signature",
        },
      },
    },
  ],
  [
    "declared signed + ad-hoc signature (no Developer ID) fails closed",
    {
      state: "signed",
      fixtures: ADHOC,
      expectedExit: 1,
      expected: {
        verdict: "FAIL",
        state: "signed",
        appFound: true,
        failures: { verify: 0, identity: 0, spctl: 3 },
        reason: "declared signed but codesign -dv reports no Developer ID Application authority",
        summaryIncludes: ["Observed state: ad-hoc-signed"],
        rawOutput: {
          verify: "satisfies its Designated Requirement",
          identity: "Signature=adhoc",
          spctl: "source=no usable signature",
        },
      },
    },
  ],
  [
    "declared signed + Developer ID signature rejected by Gatekeeper (not notarized) fails closed",
    {
      state: "signed",
      fixtures: DEVELOPER_ID_NOT_NOTARIZED,
      expectedExit: 1,
      expected: {
        verdict: "FAIL",
        state: "signed",
        appFound: true,
        failures: { verify: 0, identity: 0, spctl: 3 },
        reason: "declared signed but spctl did not accept the app (exit 3)",
        summaryIncludes: [
          "Observed state: developer-id-signed but Gatekeeper rejected (not notarized / not accepted)",
          "source=Unnotarized Developer ID",
        ],
        rawOutput: {
          verify: "valid on disk",
          identity: "Authority=Developer ID Application",
          spctl: "source=Unnotarized Developer ID",
        },
      },
    },
  ],
  [
    "declared notarized + notarized Developer ID passes",
    {
      state: "notarized",
      fixtures: NOTARIZED,
      expectedExit: 0,
      expected: {
        verdict: "PASS",
        state: "notarized",
        appFound: true,
        failures: { verify: 0, identity: 0, spctl: 0 },
        summaryIncludes: [
          "Observed state: developer-id-signed and notarized",
          "source=Notarized Developer ID",
        ],
        rawOutput: {
          verify: "valid on disk",
          identity: "Authority=Developer ID Application",
          spctl: "source=Notarized Developer ID",
        },
      },
    },
  ],
  [
    "declared notarized + Gatekeeper accepted without Notarized Developer ID source fails",
    {
      state: "notarized",
      fixtures: {
        verify: NOTARIZED.verify,
        identity: NOTARIZED.identity,
        spctl: fixture(
          0,
          "/tmp/TauTerm.app: accepted\nsource=Developer ID\norigin=Developer ID Application: Example Software LLC (ABCDE12345)\n",
        ),
      },
      expectedExit: 1,
      expected: {
        verdict: "FAIL",
        state: "notarized",
        appFound: true,
        failures: { verify: 0, identity: 0, spctl: 0 },
        reason: "declared notarized but spctl output does not identify a Notarized Developer ID source",
        summaryIncludes: ["Observed state: developer-id-signed (Gatekeeper accepted; spctl did not report Notarized Developer ID)"],
        rawOutput: {
          verify: "valid on disk",
          identity: "Authority=Developer ID Application",
          spctl: "source=Developer ID",
        },
      },
    },
  ],
  [
    "declared notarized + broken Developer ID signature fails even though identity shows an authority",
    {
      state: "notarized",
      fixtures: BROKEN_DEVELOPER_ID,
      expectedExit: 1,
      expected: {
        verdict: "FAIL",
        state: "notarized",
        appFound: true,
        failures: { verify: 1, identity: 0, spctl: 3 },
        reason: "declared notarized but codesign --verify --deep --strict failed (exit 1)",
        summaryIncludes: [
          "Observed state: Developer ID authority present but codesign --verify failed (invalid signature)",
        ],
        rawOutput: {
          verify: "a sealed resource is missing or invalid",
          identity: "Authority=Developer ID Application",
          spctl: "source=Unnotarized Developer ID",
        },
      },
    },
  ],
  [
    "missing declared state fails closed while still recording command evidence",
    {
      state: undefined,
      fixtures: UNSIGNED,
      expectedExit: 1,
      expected: {
        verdict: "FAIL",
        state: undefined,
        appFound: true,
        failures: { verify: 1, identity: 1, spctl: 3 },
        reason: "MACOS_SIGNING_STATE must be one of unsigned|signed|notarized (got '<unset>')",
        summaryIncludes: ["Observed state: unsigned (no valid signature; not notarized)"],
        rawOutput: {
          verify: "code object is not signed at all",
          identity: "code object is not signed at all",
          spctl: "source=no usable signature",
        },
      },
    },
  ],
  [
    "unknown declared state fails closed",
    {
      state: "signed-by-hope",
      fixtures: NOTARIZED,
      expectedExit: 1,
      expected: {
        verdict: "FAIL",
        state: "signed-by-hope",
        appFound: true,
        failures: { verify: 0, identity: 0, spctl: 0 },
        reason: "MACOS_SIGNING_STATE must be one of unsigned|signed|notarized (got 'signed-by-hope')",
        summaryIncludes: ["Observed state: developer-id-signed and notarized"],
        rawOutput: {
          verify: "valid on disk",
          identity: "Authority=Developer ID Application",
          spctl: "source=Notarized Developer ID",
        },
      },
    },
  ],
  [
    "missing .app fails closed even when fake commands would look unsigned",
    {
      state: "unsigned",
      appExists: false,
      fixtures: UNSIGNED,
      expectedExit: 1,
      expected: {
        verdict: "FAIL",
        state: "unsigned",
        appFound: false,
        failures: { verify: 92, identity: 92, spctl: 92 },
        reasonIncludes: ["Failure reason: app bundle not found: ", APP_RELATIVE],
        summaryIncludes: ["Observed state: unknown (app bundle missing)"],
      },
    },
  ],
  [
    "unavailable codesign/spctl tools fail closed instead of passing as unsigned",
    {
      state: "unsigned",
      fixtures: TOOL_MISSING,
      expectedExit: 1,
      expected: {
        verdict: "FAIL",
        state: "unsigned",
        appFound: true,
        failures: { verify: 127, identity: 127, spctl: 127 },
        reason: "a required macOS verification tool is unavailable (exit status 127)",
        summaryIncludes: ["Observed state: unsigned (no valid signature; not notarized)"],
      },
    },
  ],
  [
    "empty command output fails closed instead of being classified as unsigned",
    {
      state: "unsigned",
      fixtures: EMPTY_UNKNOWN,
      expectedExit: 1,
      expected: {
        verdict: "FAIL",
        state: "unsigned",
        appFound: true,
        failures: { verify: 1, identity: 1, spctl: 3 },
        reason:
          "codesign/spctl produced no output for one or more checks; refusing to classify the signature state",
        summaryIncludes: ["Observed state: unsigned (no valid signature; not notarized)"],
      },
    },
  ],
];

let passed = 0;
for (const [name, details] of scenarios) {
  try {
    runScenario(name, details);
    passed += 1;
  } catch (error) {
    console.error(`FAIL ${name}\n${error?.stack ?? error}`);
    process.exitCode = 1;
    break;
  }
}
if (process.exitCode !== 1) {
  console.log(`\n✅ ${passed} macOS signing gate tests passed.`);
}
