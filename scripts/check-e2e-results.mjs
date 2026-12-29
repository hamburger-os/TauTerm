// Gate the real-desktop E2E log so "the suite never ran" or "a subset ran" can
// never look like success.
//
// WebdriverIO exits 0 when zero tests execute (a failed session, an empty spec
// glob), and a skipped/pending test would silently narrow coverage. This checks
// the mocha spec reporter's summary instead of trusting the exit code alone.
//
// The workflow must pass the expected passing count explicitly:
//   node scripts/check-e2e-results.mjs <wdio-log> --expected <count>
// A run with fewer OR more passing tests than expected fails closed, so adding
// or dropping a test requires an explicit workflow update.

import { readFileSync } from "node:fs";

const USAGE = "Usage: node scripts/check-e2e-results.mjs <wdio-log> --expected <count>";

function usageError(message) {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

const args = process.argv.slice(2);
let logPath = null;
let expectedPassing = null;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  let value = null;
  if (arg === "--expected") {
    if (index + 1 >= args.length) usageError("--expected requires a positive integer count.");
    value = args[(index += 1)];
  } else if (arg.startsWith("--expected=")) {
    value = arg.slice("--expected=".length);
  } else if (arg.startsWith("-")) {
    usageError(`Unknown argument: ${arg}`);
  } else if (logPath === null) {
    logPath = arg;
    continue;
  } else {
    usageError(`Unexpected argument: ${arg}`);
  }
  if (expectedPassing !== null) usageError("--expected may only be passed once.");
  if (!/^[1-9]\d*$/.test(String(value ?? ""))) {
    usageError(`--expected must be a positive integer count, got: ${String(value ?? "<empty>")}`);
  }
  expectedPassing = Number(value);
}

if (!logPath) usageError("Missing the WebdriverIO log path.");
if (expectedPassing === null) {
  usageError("An exact expected passing count is required; passing tests are no longer accepted with a >0 check alone.");
}

let log;
try {
  const raw = readFileSync(logPath);
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    log = raw.subarray(2).toString("utf16le");
  } else {
    log = raw.toString("utf8");
  }
} catch (error) {
  console.error(`Cannot read E2E log ${logPath}: ${error.message}`);
  process.exit(1);
}

function count(label) {
  const matches = [...log.matchAll(new RegExp(`(\\d+)\\s+${label}\\b`, "gi"))];
  return matches.reduce((total, match) => total + Number(match[1]), 0);
}

const passing = count("passing");
const failing = count("failing");
const pending = count("pending");
const skipped = count("skipped");

const infrastructure = [
  ["WebView DevTools port was never opened", /DevToolsActivePort file doesn't exist/i],
  ["the WebDriver session could not be created", /session not created/i],
  ["the Tauri IPC bridge never initialized", /Tauri IPC bridge did not initialize/i],
  ["the application root never rendered", /TauTerm app root was not rendered/i],
  ["tauri-driver never became ready", /tauri-driver did not become ready/i],
];

const problems = [];
if (passing === 0) {
  problems.push("no test executed (0 passing)");
} else if (passing !== expectedPassing) {
  problems.push(`expected exactly ${expectedPassing} passing tests, observed ${passing}`);
}
if (failing > 0) problems.push(`${failing} failing`);
if (pending > 0) problems.push(`${pending} pending/skipped tests`);
if (skipped > 0) problems.push(`${skipped} skipped tests`);
for (const [description, pattern] of infrastructure) {
  if (pattern.test(log)) problems.push(description);
}

if (problems.length > 0) {
  console.error(`E2E log does not prove a real desktop run (${logPath}):`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(
  `E2E log proves exactly ${passing} executed tests (expected ${expectedPassing}) with no failures, skips, or pending cases.`,
);
