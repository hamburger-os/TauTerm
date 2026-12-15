// Compile the real Windows installer hooks outside a release bundle.
//
// `hooks.nsh` only runs during `tauri build --bundles nsis`, i.e. minutes into a release.
// Two failure classes are worth catching earlier:
//   * NSIS syntax/register errors in the hooks themselves;
//   * `driver-mutation-lock.nsh` silently scraping empty constants from the Rust source,
//     which makes the driver transaction be skipped while the installer still succeeds.
//
// Set TAUTERM_NSIS_OPTIONAL=1 to skip when makensis is not installed (local development).

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const stub = resolve(root, "src-tauri/windows/hooks-stub.nsi");
const makensis = process.env.TAUTERM_NSIS_MAKENSIS || "makensis";

// makensis accepts `-`-prefixed options on every platform. `/VERSION` is parsed as an absolute
// file path on POSIX builds (Ubuntu's apt package), so the probe failed there with exit 1 and
// the whole compile gate was reported as "makensis is unavailable".
const probe = spawnSync(makensis, ["-VERSION"], { encoding: "utf8" });
if (probe.error?.code === "ENOENT" || probe.status !== 0) {
  const message =
    `makensis is unavailable (${probe.error?.message ?? `exit ${probe.status}`}). ` +
    "Install NSIS or set TAUTERM_NSIS_MAKENSIS to its path.";
  if (process.env.TAUTERM_NSIS_OPTIONAL === "1") {
    console.log(`SKIPPED: ${message}`);
    process.exit(0);
  }
  console.error(message);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "tauterm-nsis-hooks-"));
try {
  const outfile = join(work, "hooks-check.exe");
  const result = spawnSync(makensis, ["-V2", "-NOCD", `-DTAUTERM_NSIS_OUTFILE=${outfile}`, stub], {
    cwd: root,
    encoding: "utf8",
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(output);
    throw new Error(`makensis failed with exit code ${result.status}`);
  }
  // NSIS reports errors on stdout but can still exit 0 with /V2 warnings; require the artifact.
  const size = statSync(outfile).size;
  if (size <= 0) {
    throw new Error("makensis produced an empty installer");
  }
  // NSIS prints "Error:" prefixes for fatal errors; treat any occurrence as a failure.
  if (/^Error:/m.test(output)) {
    console.error(output);
    throw new Error("makensis reported an error while compiling the installer hooks");
  }
  console.log(`Windows installer hooks compile cleanly (${makensis}, ${size} byte artifact).`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
