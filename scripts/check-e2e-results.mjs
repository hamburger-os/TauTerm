// Gate the real-desktop E2E log so "the suite never ran" can never look like success.
//
// WebdriverIO exits 0 when zero tests execute (a failed session, an empty spec glob), and a
// skipped/pending test would silently narrow coverage. This checks the mocha spec reporter's
// summary instead of trusting the exit code alone.

import { readFileSync } from "node:fs";

const logPath = process.argv[2];
if (!logPath) {
  console.error("Usage: node scripts/check-e2e-results.mjs <wdio-log>");
  process.exit(2);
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
if (passing <= 0) problems.push("no test executed (0 passing)");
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

console.log(`E2E log proves ${passing} executed tests with no failures, skips, or pending cases.`);
