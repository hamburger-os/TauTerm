import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const script = new URL("./bundle-macos-release.sh", import.meta.url);
const busy = "failed to run bundle_dmg.sh: hdiutil: create failed - Resource busy";

function check(name, failures, message, status, attempts, delays) {
  const root = mkdtempSync(join(tmpdir(), "tauterm-dmg-retry-"));
  try {
    const bin = join(root, "bin");
    const scripts = join(root, "scripts");
    const bundle = join(root, "src-tauri/target/release/bundle");
    mkdirSync(bin);
    mkdirSync(scripts);
    mkdirSync(bundle, { recursive: true });
    writeFileSync(join(bundle, "stale"), "old output");
    writeFileSync(join(root, "src-tauri/target/release/tauterm"), "compiled binary");
    cpSync(script, join(scripts, "bundle-macos-release.sh"));
    writeFileSync(join(bin, "npm"), `#!/usr/bin/env bash
set -euo pipefail
[[ "$*" == 'run tauri -- bundle --bundles dmg,app' ]] || exit 91
[[ ! -e src-tauri/target/release/bundle ]] || exit 92
[[ -f src-tauri/target/release/tauterm ]] || exit 93
printf 'bundle\\n' >> calls
count=$(wc -l < calls)
mkdir -p src-tauri/target/release/bundle
if (( count <= FAILURES )); then
  echo "$FAILURE_MESSAGE" >&2
  exit 7
fi
`, { mode: 0o755 });
    writeFileSync(join(bin, "sleep"), '#!/usr/bin/env bash\nprintf "%s\\n" "$1" >> delays\n', { mode: 0o755 });
    writeFileSync(join(root, "delays"), "");
    const result = spawnSync("bash", [join(scripts, "bundle-macos-release.sh")], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH, FAILURES: String(failures), FAILURE_MESSAGE: message },
    });
    if (result.error) throw result.error;
    assert.equal(result.status, status, `${name}: ${result.stdout}\n${result.stderr}`);
    assert.equal(readFileSync(join(root, "calls"), "utf8"), "bundle\n".repeat(attempts), name);
    assert.equal(readFileSync(join(root, "delays"), "utf8"), delays.map(value => `${value}\n`).join(""), name);
    console.log(`PASS ${name}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

check("first attempt succeeds", 0, "", 0, 1, []);
check("transient DMG error recovers", 2, busy, 0, 3, [5, 10]);
check("persistent DMG error fails closed", 4, busy, 7, 4, [5, 10, 20]);
check("signing failure is not retried", 1, "updater signing failed", 7, 1, []);
check("unrelated resource busy is not retried", 1, "hdiutil: attach failed - Resource busy", 7, 1, []);
