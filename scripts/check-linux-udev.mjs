#!/usr/bin/env node
/**
 * Linux debug-probe udev permission packaging contract.
 *
 * The RTT native backend opens USB debug probes through probe-rs. On Linux a
 * non-root user needs a udev rule to access those USB device nodes. The .deb and
 * .rpm bundles install one rules file; this contract keeps that file, its
 * explicit device allowlist and the Tauri Linux bundle mapping consistent.
 *
 * Validated:
 *  - src-tauri/linux/udev/70-tauterm-probes.rules exists and is not world-writable;
 *  - every active rule either matches an allowlisted VID/PID pair or the single
 *    CMSIS-DAP product matcher documented below;
 *  - every rule grants MODE="0660" (no world-writable bits), one consistent group
 *    (dialout or plugdev) and TAG+="uaccess"; no vendor-wide/wildcard/PID-less
 *    catch-all rules are present;
 *  - the probe-rs supported VID/PID allowlist and the rules file match exactly;
 *  - the Linux Tauri overlay maps /lib/udev/rules.d/70-tauterm-probes.rules to the
 *    checked-in file for both deb and rpm, and does not add AppImage files.
 *
 * VID/PID source: probe-rs 0.32.0 (the version locked by src-tauri/Cargo.lock) and
 * the upstream probe-rs udev list https://probe.rs/files/69-probe-rs.rules.
 * When probe-rs or the supported probe set changes, update the rules file and the
 * allowlist below together.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const RULES_REL = "src-tauri/linux/udev/70-tauterm-probes.rules";
const INSTALLED_PATH = "/lib/udev/rules.d/70-tauterm-probes.rules";
const LINUX_CONFIG_REL = "src-tauri/tauri.linux.conf.json";
const BASE_CONFIG_REL = "src-tauri/tauri.conf.json";

const ALLOWED_GROUPS = new Set(["dialout", "plugdev"]);
const CMSIS_DAP_PRODUCT_MATCHER = 'ATTRS{product}=="*CMSIS-DAP*"';
const REQUIRED_GUARDS = [
  'ACTION=="remove", GOTO="tauterm_probes_end"',
  'SUBSYSTEM!="usb|tty|hidraw", GOTO="tauterm_probes_end"',
  'LABEL="tauterm_probes_end"',
];

/** Expand an inclusive hex PID range into zero-padded lowercase 4-digit strings. */
function pidRange(first, last) {
  const out = [];
  for (let value = Number.parseInt(first, 16); value <= Number.parseInt(last, 16); value += 1) {
    out.push(value.toString(16).padStart(4, "0"));
  }
  return out;
}

/**
 * Probe VID/PID allowlist, derived from the probe drivers compiled into
 * probe-rs 0.32.0 (default features, `object` feature only) plus the probe-rs
 * upstream udev list. Do not widen this to a vendor-only or wildcard entry.
 */
const ALLOWED_VID_PIDS = new Map([
  // STMicroelectronics ST-LINK/V2, V2-1 and V3 — probe-rs src/probe/stlink/usb_interface.rs
  ["0483", ["3742", "3748", "374a", "374b", "374e", "374f", "3752", "3753", "3754", "3757"]],
  // SEGGER J-Link — legacy IDs plus new-format IDs (probe-rs src/probe/jlink/mod.rs and upstream list)
  ["1366", [
    "0101", "0102", "0103", "0104", "0105", "0107", "0108",
    ...pidRange("1001", "100f"),
    ...pidRange("1010", "102f"),
    ...pidRange("1050", "106f"),
  ]],
  // FTDI FT232H / FT2232x / FT4232H and Olimex ARM-USB — probe-rs src/probe/ftdi/mod.rs
  ["0403", ["6010", "6011", "6014"]],
  ["15ba", ["0003", "0004", "002a", "002b"]],
  // Espressif USB JTAG/serial debug unit and USB bridge
  ["303a", ["1001", "1002"]],
  // WCH-Link (RV mode 8010, CMSIS-DAP mode 8012) and CH347 USB JTAG — probe-rs wlink/cmsisdap/ch347
  ["1a86", ["8010", "8012", "55dd", "55de", "55e8"]],
  // Infineon KitProg and NXP mbed/DAPLink — probe-rs upstream udev list
  ["04b4", ["f155"]],
  ["0d28", ["0204"]],
]);

const failures = [];
const notes = [];
const fail = (message) => failures.push(message);
const check = (condition, message) => {
  if (!condition) fail(message);
};

function describePair(vid, pid) {
  return `${vid}:${pid}`;
}

function parseRules(content) {
  const seenPairs = new Set();
  const seenProductMatcher = { count: 0 };
  const groups = new Set();
  const guards = new Set();
  const lines = content.split(/\r?\n/);

  lines.forEach((rawLine, index) => {
    const line = rawLine.trim();
    const lineNo = index + 1;
    if (!line || line.startsWith("#")) return;

    if (REQUIRED_GUARDS.includes(line)) {
      guards.add(line);
      return;
    }
    if (/^(?:ACTION|SUBSYSTEM|GOTO|LABEL)\b/.test(line)) {
      fail(`${RULES_REL}:${lineNo}: unexpected control rule "${line}"`);
      return;
    }
    if (!line.startsWith("ATTRS{")) {
      fail(`${RULES_REL}:${lineNo}: rule must start with an ATTRS device matcher: ${line}`);
      return;
    }

    const attributes = { vendors: [], products: [], modes: [], groups: [], uaccess: 0 };
    for (const rawClause of line.split(",")) {
      const clause = rawClause.trim();
      let match = clause.match(/^ATTRS\{idVendor\}=="([^"]*)"$/);
      if (match) { attributes.vendors.push(match[1]); continue; }
      match = clause.match(/^ATTRS\{idProduct\}=="([^"]*)"$/);
      if (match) { attributes.products.push(match[1]); continue; }
      match = clause.match(/^ATTRS\{product\}=="([^"]*)"$/);
      if (match) { attributes.products.push(`product:${match[1]}`); continue; }
      match = clause.match(/^MODE="([^"]*)"$/);
      if (match) { attributes.modes.push(match[1]); continue; }
      match = clause.match(/^GROUP="([^"]*)"$/);
      if (match) { attributes.groups.push(match[1]); continue; }
      if (clause === 'TAG+="uaccess"') { attributes.uaccess += 1; continue; }
      fail(`${RULES_REL}:${lineNo}: unsupported udev clause "${clause}"`);
    }

    check(attributes.modes.length === 1, `${RULES_REL}:${lineNo}: rule must set exactly one MODE`);
    check(attributes.groups.length === 1, `${RULES_REL}:${lineNo}: rule must set exactly one GROUP`);
    check(attributes.uaccess === 1, `${RULES_REL}:${lineNo}: rule must add TAG+="uaccess" once`);

    for (const mode of attributes.modes) {
      const bits = Number.parseInt(mode, 8);
      if (!Number.isFinite(bits)) {
        fail(`${RULES_REL}:${lineNo}: MODE "${mode}" is not an octal mode`);
        continue;
      }
      if ((bits & 0o002) !== 0) {
        fail(`${RULES_REL}:${lineNo}: MODE "${mode}" is world-writable`);
      }
      if (bits !== 0o660) {
        fail(`${RULES_REL}:${lineNo}: MODE "${mode}" must be 0660 (owner+group read/write, no other access)`);
      }
    }
    for (const group of attributes.groups) {
      groups.add(group);
      if (!ALLOWED_GROUPS.has(group)) {
        fail(`${RULES_REL}:${lineNo}: GROUP "${group}" is not an allowed probe access group (${[...ALLOWED_GROUPS].join("/")})`);
      }
    }

    const productMatchers = attributes.products.filter((value) => value.startsWith("product:"));
    if (productMatchers.length > 0) {
      seenProductMatcher.count += 1;
      check(
        productMatchers.length === 1
          && attributes.vendors.length === 0
          && attributes.products.length === 1
          && line.includes(CMSIS_DAP_PRODUCT_MATCHER),
        `${RULES_REL}:${lineNo}: the only allowed non-VID/PID matcher is the exact CMSIS-DAP product matcher`,
      );
      return;
    }

    check(
      attributes.vendors.length === 1 && attributes.products.length === 1,
      `${RULES_REL}:${lineNo}: probe rules must match exactly one idVendor and one idProduct`,
    );
    if (attributes.vendors.length !== 1 || attributes.products.length !== 1) return;

    const vid = attributes.vendors[0];
    const pid = attributes.products[0];
    check(/^[0-9a-f]{4}$/.test(vid), `${RULES_REL}:${lineNo}: idVendor must be four lowercase hex digits`);
    check(/^[0-9a-f]{4}$/.test(pid), `${RULES_REL}:${lineNo}: idProduct must be four lowercase hex digits`);
    const pair = describePair(vid, pid);
    check(!seenPairs.has(pair), `${RULES_REL}:${lineNo}: duplicate rule for ${pair}`);
    seenPairs.add(pair);
    const allowedPids = ALLOWED_VID_PIDS.get(vid);
    check(
      Boolean(allowedPids) && allowedPids.includes(pid),
      `${RULES_REL}:${lineNo}: ${pair} is not in the probe-rs 0.32.0 allowlist`,
    );
  });

  return { seenPairs, seenProductMatcher, groups, guards };
}

function checkRulesFile() {
  const rulesPath = path.join(ROOT, RULES_REL);
  if (!existsSync(rulesPath)) {
    fail(`${RULES_REL} is missing`);
    return;
  }
  check(statSync(rulesPath).isFile(), `${RULES_REL} must be a regular file`);
  const content = readFileSync(rulesPath, "utf8");
  const parsed = parseRules(content);

  const allowedPairs = new Set();
  for (const [vid, pids] of ALLOWED_VID_PIDS) {
    for (const pid of pids) allowedPairs.add(describePair(vid, pid));
  }
  const missingRules = [...allowedPairs].filter((pair) => !parsed.seenPairs.has(pair));
  const extraRules = [...parsed.seenPairs].filter((pair) => !allowedPairs.has(pair));
  check(missingRules.length === 0, `${RULES_REL} is missing allowlisted probe rules: ${missingRules.join(", ")}`);
  check(extraRules.length === 0, `${RULES_REL} has probe rules outside the allowlist: ${extraRules.join(", ")}`);
  check(parsed.seenProductMatcher.count === 1, `${RULES_REL} must contain the CMSIS-DAP product matcher exactly once`);
  check(parsed.groups.size === 1, `${RULES_REL} must use one consistent group, found: ${[...parsed.groups].join(", ") || "<none>"}`);
  for (const guard of REQUIRED_GUARDS) {
    check(parsed.guards.has(guard), `${RULES_REL} is missing guard rule: ${guard}`);
  }

  if (process.platform === "win32") {
    notes.push("POSIX file-mode check skipped on Windows; rule MODE values were still validated");
  } else {
    check(
      (statSync(rulesPath).mode & 0o002) === 0,
      `${RULES_REL} must not be world-writable on disk`,
    );
  }

  try {
    const listed = execFileSync("git", ["ls-files", "-s", "--", RULES_REL], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!listed) {
      notes.push(`${RULES_REL} is not tracked yet; git file-mode check skipped`);
    } else {
      const indexMode = listed.split(/\s+/)[0];
      check(indexMode === "100644", `${RULES_REL} must be tracked as mode 100644, found ${indexMode}`);
    }
  } catch {
    notes.push("git is unavailable; git file-mode check skipped");
  }

  return {
    pairs: parsed.seenPairs.size,
    productMatchers: parsed.seenProductMatcher.count,
    group: [...parsed.groups][0],
  };
}

function readJson(relativePath) {
  const absolute = path.join(ROOT, relativePath);
  if (!existsSync(absolute)) {
    fail(`${relativePath} is missing`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(absolute, "utf8"));
  } catch (error) {
    fail(`${relativePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function checkBundleConfig() {
  const linuxConfig = readJson(LINUX_CONFIG_REL);
  const baseConfig = readJson(BASE_CONFIG_REL);
  if (!linuxConfig) return;

  check(
    linuxConfig.$schema === "https://schema.tauri.app/config/2",
    `${LINUX_CONFIG_REL} must declare the Tauri v2 config schema`,
  );
  check(
    linuxConfig.bundle && typeof linuxConfig.bundle === "object" && !Array.isArray(linuxConfig.bundle),
    `${LINUX_CONFIG_REL} must define bundle`,
  );
  check(
    Object.keys(linuxConfig.bundle ?? {}).join(",") === "linux",
    `${LINUX_CONFIG_REL} must only contribute bundle.linux (Tauri loads it as the Linux platform overlay)`,
  );
  const linux = linuxConfig.bundle?.linux;
  check(linux && typeof linux === "object" && !Array.isArray(linux), `${LINUX_CONFIG_REL} must define bundle.linux`);
  if (!linux) return;

  check(
    Object.keys(linux).sort().join(",") === "deb,rpm",
    `bundle.linux in ${LINUX_CONFIG_REL} must only configure deb and rpm so AppImage stays untouched (found: ${Object.keys(linux).join(", ") || "<none>"})`,
  );

  const expectedDestinationShape = /^\/lib\/udev\/rules\.d\/\d{2}-[a-z0-9-]+\.rules$/;
  check(
    expectedDestinationShape.test(INSTALLED_PATH),
    `the udev install destination "${INSTALLED_PATH}" must be an absolute /lib/udev/rules.d/NN-name.rules path`,
  );

  const rulesPath = path.resolve(ROOT, RULES_REL);
  for (const bundleType of ["deb", "rpm"]) {
    const section = linux[bundleType];
    check(
      section && typeof section === "object" && !Array.isArray(section),
      `bundle.linux.${bundleType} must be configured in ${LINUX_CONFIG_REL}`,
    );
    const files = section?.files;
    check(
      files && typeof files === "object" && !Array.isArray(files),
      `bundle.linux.${bundleType}.files must map package paths to build-host files`,
    );
    if (!files || typeof files !== "object" || Array.isArray(files)) continue;

    const udevDestinations = Object.keys(files).filter((destination) =>
      destination.startsWith("/lib/udev/") || destination.startsWith("/usr/lib/udev/") || destination.startsWith("/etc/udev/"),
    );
    check(
      udevDestinations.length === 1 && udevDestinations[0] === INSTALLED_PATH,
      `bundle.linux.${bundleType}.files must contain exactly one udev destination: ${INSTALLED_PATH}`,
    );

    const source = files[INSTALLED_PATH];
    check(
      typeof source === "string" && source.length > 0,
      `bundle.linux.${bundleType}.files["${INSTALLED_PATH}"] must map to a source file`,
    );
    if (typeof source === "string" && source.length > 0) {
      check(!path.isAbsolute(source), `bundle.linux.${bundleType}.files source must be relative to src-tauri: ${source}`);
      const resolved = path.resolve(ROOT, "src-tauri", source);
      check(
        resolved === rulesPath && existsSync(resolved),
        `bundle.linux.${bundleType}.files source must resolve to ${RULES_REL} (got ${resolved})`,
      );
    }

    for (const destination of Object.keys(files)) {
      check(destination.startsWith("/"), `bundle.linux.${bundleType}.files destination must be absolute: ${destination}`);
      check(!destination.split("/").includes(".."), `bundle.linux.${bundleType}.files destination must not contain "..": ${destination}`);
    }
  }

  // The base config must not already claim the same udev destination; keeping the
  // mapping in the Linux overlay avoids affecting Windows/macOS bundles.
  for (const bundleType of ["deb", "rpm"]) {
    const baseFiles = baseConfig?.bundle?.linux?.[bundleType]?.files ?? {};
    check(
      !(INSTALLED_PATH in baseFiles),
      `${BASE_CONFIG_REL} must not define ${bundleType} udev files; keep them in ${LINUX_CONFIG_REL}`,
    );
  }
  const baseAppImageFiles = baseConfig?.bundle?.linux?.appimage?.files ?? {};
  check(
    !Object.keys(baseAppImageFiles).some((destination) => destination.includes("/udev/")),
    `${BASE_CONFIG_REL} must not add udev rules to the AppImage bundle`,
  );
}

function main() {
  const rules = checkRulesFile();
  checkBundleConfig();

  if (failures.length > 0) {
    console.error("linux-udev: Linux device-permission packaging contract failed:");
    for (const failure of failures) console.error(`  - ${failure}`);
    for (const note of notes) console.log(`  note: ${note}`);
    process.exit(1);
  }

  for (const note of notes) console.log(`linux-udev: note: ${note}`);
  console.log(
    `linux-udev: ${rules.pairs} allowlisted probe VID/PID rules + ${rules.productMatchers} CMSIS-DAP product rule ` +
      `(MODE="0660", GROUP="${rules.group}", TAG+="uaccess")`,
  );
  console.log(
    `linux-udev: deb and rpm install ${INSTALLED_PATH} -> ${RULES_REL}; AppImage untouched`,
  );
  console.log("linux-udev: contract is consistent.");
}

main();
