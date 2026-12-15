// Shared markers for the debug/E2E-only fault-injection layer.
//
// The module is compiled only under `debug_assertions`; release binaries must not carry the
// environment variable or the injected detail strings. `stage-release.js` scans the executable
// it is about to ship and `scripts/check-fault-injection.mjs` applies the same rule to a binary
// passed on the command line (useful locally after `cargo build --release`).

export const FAULT_INJECTION_MARKERS = [
  "TAUTERM_FAULT_INJECT",
  "fault injection: privileged service unavailable",
];

/**
 * @param {Buffer|Uint8Array} bytes
 * @param {string} label
 * @returns {string[]} markers found in the bytes
 */
export function faultInjectionMarkersIn(bytes, label) {
  const haystack = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return FAULT_INJECTION_MARKERS.filter((marker) => haystack.includes(Buffer.from(marker, "utf8"))).map(
    (marker) => `${label}: ${marker}`,
  );
}
