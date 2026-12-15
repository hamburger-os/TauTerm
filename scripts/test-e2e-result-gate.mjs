// Test the anti-fake E2E result gate.
//
// The gate exists so that "the suite never ran" cannot look like success. Its own tests are
// therefore part of the trust chain: a regression here would re-open the loophole it closes.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const gate = fileURLToPath(new URL("./check-e2e-results.mjs", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "tauterm-e2e-gate-"));

function run(log) {
  const path = join(work, `log-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(path, log, "utf8");
  const result = spawnSync(process.execPath, [gate, path], { encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const cases = [
  {
    name: "passes a real run",
    log: "TauTerm runtime smoke\n  ✓ renders the shell\n\n  23 passing (95s)\n",
    expect: 0,
    match: /proves 23 executed tests/,
  },
  {
    name: "rejects a zero-test run",
    log: "  \n  0 passing (0ms)\n",
    expect: 1,
    match: /no test executed/,
  },
  {
    name: "rejects failures",
    log: "  22 passing (95s)\n  1 failing\n",
    expect: 1,
    match: /1 failing/,
  },
  {
    name: "rejects skipped tests",
    log: "  22 passing (95s)\n  1 pending\n",
    expect: 1,
    match: /pending/,
  },
  {
    name: "rejects a run that never created a session",
    log: "WebDriverError: session not created: DevToolsActivePort file doesn't exist\n  0 passing (0ms)\n",
    expect: 1,
    match: /DevTools port was never opened/,
  },
  {
    name: "rejects a run where the app never rendered",
    log: "TauTerm app root was not rendered\n  22 passing (95s)\n",
    expect: 1,
    match: /application root never rendered/,
  },
];

const failures = [];
for (const entry of cases) {
  const { status, output } = run(entry.log);
  if (status !== entry.expect) {
    failures.push(`${entry.name}: expected exit ${entry.expect}, got ${status}\n${output}`);
  } else if (!entry.match.test(output)) {
    failures.push(`${entry.name}: output did not match ${entry.match}\n${output}`);
  } else {
    console.log(`ok - ${entry.name}`);
  }
}

rmSync(work, { recursive: true, force: true });
if (failures.length > 0) {
  for (const failure of failures) console.error(failure);
  process.exit(1);
}
console.log(`${cases.length} E2E result gate checks passed.`);
