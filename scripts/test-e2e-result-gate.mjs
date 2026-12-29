// Test the anti-fake E2E result gate and the workflow wiring around it.
//
// The gate exists so that "the suite never ran" or "a subset ran" cannot look
// like success. Its own tests are therefore part of the trust chain: a
// regression here would re-open the loophole it closes. The workflow checks
// pin the exact expected counts, always-on Linux evidence, both-platform
// status reporting, the release runtime policy and the run-unique concurrency
// groups that keep a manual dispatch from cancelling an in-flight Release gate.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const gate = fileURLToPath(new URL("./check-e2e-results.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "tauterm-e2e-gate-"));

function readWorkflow(name) {
  return readFileSync(join(repoRoot, ".github/workflows", name), "utf8");
}

function run(log, args = ["--expected", "30"]) {
  const path = join(work, `log-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(path, log, "utf8");
  const result = spawnSync(process.execPath, [gate, path, ...args], { encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const cases = [
  {
    name: "passes a real run with exactly the expected 30 runtime tests",
    log: "TauTerm runtime smoke\n  ✓ renders the shell\n\n  30 passing (95s)\n",
    args: ["--expected", "30"],
    expect: 0,
    match: /proves exactly 30 executed tests \(expected 30\)/,
  },
  {
    name: "passes the separate 2-test fault-injection selection",
    log: "TauTerm fault injection\n  ✓ reports degraded service\n  ✓ renders notification\n\n  2 passing (6s)\n",
    args: ["--expected", "2"],
    expect: 0,
    match: /proves exactly 2 executed tests \(expected 2\)/,
  },
  {
    name: "rejects fewer passing tests than the workflow expects",
    log: "  29 passing (95s)\n",
    args: ["--expected", "30"],
    expect: 1,
    match: /expected exactly 30 passing tests, observed 29/,
  },
  {
    name: "rejects more passing tests than the workflow expects",
    log: "  31 passing (95s)\n",
    args: ["--expected", "30"],
    expect: 1,
    match: /expected exactly 30 passing tests, observed 31/,
  },
  {
    name: "rejects a zero-test run",
    log: "  \n  0 passing (0ms)\n",
    args: ["--expected", "30"],
    expect: 1,
    match: /no test executed/,
  },
  {
    name: "requires an explicit expected passing count",
    log: "  30 passing (95s)\n",
    args: [],
    expect: 2,
    match: /exact expected passing count is required/,
  },
  {
    name: "rejects non-positive or malformed expected counts",
    log: "  30 passing (95s)\n",
    args: ["--expected", "0"],
    expect: 2,
    match: /positive integer count/,
  },
  {
    name: "rejects a missing --expected value",
    log: "  30 passing (95s)\n",
    args: ["--expected"],
    expect: 2,
    match: /requires a positive integer count/,
  },
  {
    name: "rejects failures",
    log: "  30 passing (95s)\n  1 failing\n",
    args: ["--expected", "30"],
    expect: 1,
    match: /1 failing/,
  },
  {
    name: "rejects pending/skipped tests",
    log: "  30 passing (95s)\n  1 pending\n",
    args: ["--expected", "30"],
    expect: 1,
    match: /pending/,
  },
  {
    name: "rejects a run that never created a session",
    log: "WebDriverError: session not created: DevToolsActivePort file doesn't exist\n  0 passing (0ms)\n",
    args: ["--expected", "30"],
    expect: 1,
    match: /DevTools port was never opened/,
  },
  {
    name: "rejects a run where the app never rendered",
    log: "TauTerm app root was not rendered\n  30 passing (95s)\n",
    args: ["--expected", "30"],
    expect: 1,
    match: /application root never rendered/,
  },
];

const failures = [];
for (const entry of cases) {
  const { status, output } = run(entry.log, entry.args);
  if (status !== entry.expect) {
    failures.push(`${entry.name}: expected exit ${entry.expect}, got ${status}\n${output}`);
  } else if (!entry.match.test(output)) {
    failures.push(`${entry.name}: output did not match ${entry.match}\n${output}`);
  } else {
    console.log(`ok - ${entry.name}`);
  }
}

const runtimeE2e = readWorkflow("runtime-e2e.yml");
const release = readWorkflow("release.yml");
const performance = readWorkflow("performance.yml");
const packageVerification = readWorkflow("package-verification.yml");
const trdpNative = readWorkflow("trdp-native.yml");

function wiringCheck(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push(`${name}: ${error?.message ?? error}`);
  }
}

function assertIncludesAll(source, markers, label) {
  for (const marker of markers) {
    if (!source.includes(marker)) throw new Error(`${label} is missing: ${marker}`);
  }
}

wiringCheck("workflows pass the exact expected passing counts explicitly", () => {
  assertIncludesAll(
    runtimeE2e,
    [
      "node scripts/check-e2e-results.mjs linux-e2e.log --expected 30",
      "node scripts/check-e2e-results.mjs linux-fault-e2e.log --expected 2",
      "node scripts/check-e2e-results.mjs windows-e2e.log --expected 30",
      "node scripts/check-e2e-results.mjs windows-fault-e2e.log --expected 2",
    ],
    "runtime-e2e.yml",
  );
  const gateCalls = runtimeE2e.match(/scripts\/check-e2e-results\.mjs/g) ?? [];
  const countedCalls = runtimeE2e.match(/scripts\/check-e2e-results\.mjs [^\n]*--expected \d+/g) ?? [];
  if (gateCalls.length !== 4 || countedCalls.length !== 4) {
    throw new Error(
      `runtime-e2e.yml must pass --expected on every gate invocation (found ${gateCalls.length} calls, ${countedCalls.length} with --expected)`,
    );
  }
  assertIncludesAll(
    performance,
    ["node scripts/check-e2e-results.mjs render-perf.log --expected 2"],
    "performance.yml",
  );
});

wiringCheck("runtime-e2e uploads Linux and Windows evidence with if: always()", () => {
  for (const platform of ["linux", "windows"]) {
    const pattern = new RegExp(
      `if: always\\(\\)[\\s\\S]{0,200}?name: runtime-e2e-${platform}-\\$\\{\\{ github\\.sha \\}\\}`,
    );
    if (!pattern.test(runtimeE2e)) {
      throw new Error(`runtime-e2e.yml must upload runtime-e2e-${platform}-* evidence with if: always()`);
    }
  }
  for (const marker of [
    "linux-e2e.log",
    "linux-fault-e2e.log",
    "windows-e2e.log",
    "windows-fault-e2e.log",
    ".cache/e2e/artifacts/**",
    ".cache/e2e/app/logs/**",
  ]) {
    if (!runtimeE2e.includes(marker)) throw new Error(`runtime-e2e.yml evidence upload is missing: ${marker}`);
  }
});

wiringCheck("runtime-e2e exposes both platform statuses and only reports passed when both suites succeed", () => {
  assertIncludesAll(
    runtimeE2e,
    [
      "linux_status:",
      "windows_status:",
      "value: ${{ jobs.linux.outputs.runtime_status }}",
      "value: ${{ jobs.windows.outputs.runtime_status }}",
      '[ "$SMOKE_OUTCOME" = "success" ] && [ "$FAULT_OUTCOME" = "success" ]',
      "$env:SMOKE_OUTCOME -eq 'success' -and $env:FAULT_OUTCOME -eq 'success'",
    ],
    "runtime-e2e.yml",
  );
  const passedWrites = runtimeE2e.match(/runtime_status=passed/g) ?? [];
  if (passedWrites.length !== 2) {
    throw new Error(`runtime-e2e.yml must set runtime_status=passed once per platform (found ${passedWrites.length})`);
  }
  const failedWrites = runtimeE2e.match(/runtime_status=failed/g) ?? [];
  if (failedWrites.length !== 2) {
    throw new Error(`runtime-e2e.yml must set runtime_status=failed once per platform (found ${failedWrites.length})`);
  }
  if (!runtimeE2e.includes("SMOKE_OUTCOME: ${{ steps.linux-smoke.outcome }}")) {
    throw new Error("runtime-e2e.yml Linux outcome must depend on the runtime smoke step");
  }
  if (!runtimeE2e.includes("FAULT_OUTCOME: ${{ steps.linux-fault.outcome }}")) {
    throw new Error("runtime-e2e.yml Linux outcome must depend on the fault-injection step");
  }
  if (!runtimeE2e.includes("SMOKE_OUTCOME: ${{ steps.windows-smoke.outcome }}")) {
    throw new Error("runtime-e2e.yml Windows outcome must depend on the runtime smoke step");
  }
  if (!runtimeE2e.includes("FAULT_OUTCOME: ${{ steps.windows-fault.outcome }}")) {
    throw new Error("runtime-e2e.yml Windows outcome must depend on the fault-injection step");
  }
});

wiringCheck("release runtime policy requires both Linux and Windows passed statuses before building", () => {
  assertIncludesAll(
    release,
    [
      "LINUX_STATUS: ${{ needs.runtime-e2e.outputs.linux_status }}",
      "WINDOWS_STATUS: ${{ needs.runtime-e2e.outputs.windows_status }}",
      'if [ "$LINUX_STATUS" != "passed" ]; then',
      'if [ "$WINDOWS_STATUS" != "passed" ]; then',
    ],
    "release.yml",
  );
  const gatedBuilds = release.match(
    /needs: \[prepare, quality, trdp-native, runtime-policy, dependency-security, performance, reliability\]/g,
  ) ?? [];
  if (gatedBuilds.length !== 3) {
    throw new Error(
      `release.yml platform build jobs must depend on runtime-policy (found ${gatedBuilds.length} of 3)`,
    );
  }
  if (!/publish:[\s\S]*environment: release/.test(release)) {
    throw new Error("release.yml publish job must target the `release` environment");
  }
});

wiringCheck("non-PR reusable-workflow runs use run-unique groups while PR runs still cancel", () => {
  const workflows = [
    ["runtime-e2e.yml", "runtime-e2e", runtimeE2e],
    ["package-verification.yml", "package-verification", packageVerification],
    ["trdp-native.yml", "trdp-native", trdpNative],
  ];
  for (const [file, prefix, source] of workflows) {
    assertIncludesAll(
      source,
      [
        `group: "${prefix}-` +
          "${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('run-{0}', github.run_id) }}\"",
        "cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
      ],
      file,
    );
    if (source.includes("cancel-in-progress: true")) {
      throw new Error(`${file} still cancels non-PR runs; a manual dispatch could cancel a release gate`);
    }
    if (source.includes("inputs.ref || github.ref")) {
      throw new Error(`${file} still groups runs by ref/SHA, which lets a manual dispatch collide with a release gate`);
    }
  }
});

rmSync(work, { recursive: true, force: true });
if (failures.length > 0) {
  for (const failure of failures) console.error(failure);
  process.exit(1);
}
console.log(`${cases.length} E2E result gate checks plus 5 workflow wiring checks passed.`);
