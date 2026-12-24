// Startup-health / notification contract.
//
// Locks the convergence: Info items never become global alerts; real Degraded items and
// transient toasts share one bottom-right notification stack whose provider owns stable
// timers, dedupe, hover/focus pause and message-specific close names; the legacy-library
// notice lives inline in the Session Library and is acknowledged through ConfigStore.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LEGACY_LIBRARY_NOTICE_ACK_KEY,
  LEGACY_LIBRARY_NOTICE_ID,
  STARTUP_HEALTH_MESSAGE_KEYS,
  degradedStartupHealthItems,
  shouldShowLegacyLibraryNotice,
  startupHealthMessageKey,
} from "../src/core/startup-notices.ts";
import {
  addNotification,
  expireNotification,
  pauseNotification,
  removeNotification,
  resumeNotification,
} from "../src/core/notification-state.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = relative => readFileSync(resolve(root, relative), "utf8");
const messages = Object.fromEntries(
  ["zh-CN", "en-US"].map(locale => [locale, JSON.parse(read(`src/i18n/locales/${locale}.json`))]),
);
const lookup = (locale, key) => key.split(".").reduce(
  (value, part) => (value && typeof value === "object" ? value[part] : undefined),
  messages[locale],
);

// Every startup-health id recorded by Rust is mapped to a message key, and that key
// exists in both shipped locales. This catches ids such as library_storage/identity
// that the old dynamic `startupHealth.${id}` lookup silently rendered as "unknown".
const rustIds = new Set();
const libSource = read("src-tauri/src/lib.rs");
for (const match of libSource.matchAll(/startup_health\.record\(\s*"([a-z_]+)"/g)) {
  rustIds.add(match[1]);
}
const runtimeSource = read("src-tauri/src/runtime_health.rs");
for (const match of runtimeSource.matchAll(/id:\s*"([a-z_]+)"/g)) {
  rustIds.add(match[1]);
}
assert.ok(rustIds.has(LEGACY_LIBRARY_NOTICE_ID));
assert.deepEqual(
  Object.keys(STARTUP_HEALTH_MESSAGE_KEYS).sort(),
  [...rustIds].sort(),
  "startup-notices.ts must map exactly the startup-health ids recorded by Rust",
);
for (const [id, key] of Object.entries(STARTUP_HEALTH_MESSAGE_KEYS)) {
  for (const locale of ["zh-CN", "en-US"]) {
    const text = lookup(locale, key);
    assert.equal(typeof text, "string", `${locale} ${key} (for ${id}) must exist`);
    assert.ok(text.trim().length > 0, `${locale} ${key} (for ${id}) must not be empty`);
  }
}
for (const locale of ["zh-CN", "en-US"]) {
  for (const key of [
    "notifications.regionLabel",
    "notifications.dismissToast",
    "notifications.dismissStartupHealth",
    "startupHealth.unknown",
    "sessionLibrary.legacyNoticeTitle",
    "sessionLibrary.legacyNoticeDismiss",
    "sessionLibrary.legacyNoticeDismissAria",
    "sessionLibrary.legacyNoticeAckFailed",
  ]) {
    const text = lookup(locale, key);
    assert.equal(typeof text, "string", `${locale} ${key} must exist`);
    assert.ok(text.trim().length > 0, `${locale} ${key} must not be empty`);
  }
}
assert.equal(startupHealthMessageKey("__missing__"), "startupHealth.unknown");

// Info is informational: only Degraded is a global startup alert.
const legacyInfo = { id: LEGACY_LIBRARY_NOTICE_ID, level: "info", detail: "preserved" };
const legacyDegraded = { id: LEGACY_LIBRARY_NOTICE_ID, level: "degraded", detail: "unexpected" };
assert.deepEqual(degradedStartupHealthItems({ items: [legacyInfo] }), []);
assert.deepEqual(
  degradedStartupHealthItems({ items: [legacyInfo, legacyDegraded] }).map(item => item.id),
  [LEGACY_LIBRARY_NOTICE_ID],
);
assert.deepEqual(degradedStartupHealthItems(null), []);
assert.equal(shouldShowLegacyLibraryNotice({ items: [legacyInfo] }, false), true);
assert.equal(shouldShowLegacyLibraryNotice({ items: [legacyInfo] }, true), false);
assert.equal(shouldShowLegacyLibraryNotice({ items: [legacyDegraded] }, false), false);
assert.equal(shouldShowLegacyLibraryNotice(null, false), false);

// Provider-independent notification state: adding/removing siblings never moves an
// existing deadline; hover/focus pause freezes remaining time; duplicates refresh in
// place; only timed toasts expire and their stack is capped.
const first = addNotification([], {
  id: 1, type: "success", message: "saved", key: "a", durationMs: 5000, now: 1000,
});
assert.equal(first.length, 1);
assert.equal(first[0].expiresAt, 6000);
const withSibling = addNotification(first, {
  id: 2, type: "error", message: "failed", key: "b", durationMs: 5000, now: 3000,
});
assert.equal(withSibling[0].expiresAt, 6000, "a sibling must not extend an existing toast");
assert.equal(withSibling[1].expiresAt, 8000);
const refreshed = addNotification(withSibling, {
  id: 3, type: "error", message: "failed again", key: "a", durationMs: 5000, now: 4000,
});
assert.equal(refreshed.length, 2, "same key must refresh one card instead of stacking");
assert.equal(refreshed[0].id, 1);
assert.equal(refreshed[0].message, "failed again");
assert.equal(refreshed[0].createdAt, 1000);
assert.equal(refreshed[0].expiresAt, 9000);
const paused = pauseNotification(refreshed, 1, 5000);
assert.equal(paused[0].expiresAt, null);
assert.equal(paused[0].remainingMs, 4000);
assert.equal(pauseNotification(paused, 1, 6000), paused, "a pause on an already paused card is a no-op");
const resumed = resumeNotification(paused, 1, 7000);
assert.equal(resumed[0].expiresAt, 11000);
assert.equal(resumed[0].remainingMs, null);
assert.deepEqual(removeNotification(resumed, 2).map(item => item.id), [1]);
const pausedAgain = pauseNotification(resumed, 1, 8000);
const refreshedWhilePaused = addNotification(pausedAgain, {
  id: 4, type: "error", message: "failed once more", key: "a", durationMs: 5000, now: 9000,
});
assert.equal(refreshedWhilePaused.find(item => item.id === 1).expiresAt, null);
assert.equal(refreshedWhilePaused.find(item => item.id === 1).remainingMs, 5000);
assert.equal(
  resumeNotification(refreshedWhilePaused, 1, 10000).find(item => item.id === 1).expiresAt,
  15000,
);
// A timer armed for an old deadline must not delete a refreshed or paused card.
assert.deepEqual(
  expireNotification(resumed, 1, 9000).map(item => item.id),
  [1, 2],
  "a stale timer must not expire a card whose deadline was refreshed",
);
assert.deepEqual(expireNotification(paused, 1, 9000).map(item => item.id), [1, 2]);
assert.deepEqual(expireNotification(resumed, 1, 11000).map(item => item.id), [2]);
const persistentToast = addNotification([], {
  id: 9, type: "warning", message: "stays", key: "p", durationMs: null, now: 1000,
});
assert.equal(persistentToast[0].persistent, true);
assert.equal(persistentToast[0].expiresAt, null);
assert.equal(pauseNotification(persistentToast, 9, 5000), persistentToast);
let capped = [];
for (let i = 0; i < 6; i++) {
  capped = addNotification(capped, {
    id: 100 + i, type: "info", message: `m${i}`, key: `k${i}`, durationMs: 5000, now: 1000 + i,
  });
}
assert.deepEqual(capped.map(item => item.key), ["k2", "k3", "k4", "k5"]);
// A paused (hover/focus) card must survive incoming siblings; unpaused overflow is evicted
// first. When every existing card is paused, a newly arriving unpaused toast is dropped
// instead of destroying the card the user is reading.
let pausedOverflow = pauseNotification(capped, 104, 2000);
pausedOverflow = addNotification(pausedOverflow, {
  id: 200, type: "info", message: "x", key: "x", durationMs: 5000, now: 2000,
});
assert.equal(pausedOverflow.length, 4);
assert.ok(pausedOverflow.some(item => item.id === 104), "hover/focus pause protects the card from eviction");
assert.ok(pausedOverflow.some(item => item.id === 200), "new toast stays while older unpaused siblings are evicted");
assert.ok(!pausedOverflow.some(item => item.id === 102), "oldest unpaused toast is evicted first");
let allPaused = [];
for (let i = 0; i < 4; i++) {
  allPaused = addNotification(allPaused, {
    id: 300 + i, type: "info", message: `p${i}`, key: `p${i}`, durationMs: 5000, now: 3000 + i,
  });
  allPaused = pauseNotification(allPaused, 300 + i, 4000 + i);
}
allPaused = addNotification(allPaused, {
  id: 304, type: "info", message: "p4", key: "p4", durationMs: 5000, now: 4001,
});
assert.equal(allPaused.length, 4);
assert.ok(!allPaused.some(item => item.id === 304), "overflow drops the new unpaused toast while all existing cards are paused");
assert.ok(allPaused.every(item => item.id >= 300 && item.id < 304));

// Rust classification: the reclassified states are Info; real failures stay Degraded.
assert.match(
  runtimeSource,
  /enum HealthLevel\s*\{\s*Ok,\s*(?:\/\/\/[^\n]*\n\s*)?Info,\s*Degraded,\s*Fatal,/s,
);
assert.match(libSource, /"legacy_library_preserved",\s*runtime_health::HealthLevel::Info,/);
assert.match(
  libSource,
  /"virtual_port_privilege",\s*runtime_health::HealthLevel::Info,\s*format!\("privileged service unavailable/,
);
assert.match(
  libSource,
  /"virtual_port_driver",\s*runtime_health::HealthLevel::Info,\s*"com0com driver not installed yet/,
);
assert.match(
  libSource,
  /"library_storage",\s*runtime_health::HealthLevel::Degraded,\s*format!\("session library could not be initialized/,
);
assert.match(
  libSource,
  /"virtual_port_driver_files",\s*runtime_health::HealthLevel::Degraded,\s*"com0com driver files are missing/,
);

// The old permanent, click-through banner is deleted and no longer mounted.
assert.equal(existsSync(resolve(root, "src/components/common/StartupHealthBanner.tsx")), false);
assert.equal(existsSync(resolve(root, "src/components/common/StartupHealthBanner.module.css")), false);
assert.ok(!read("src/context/PlatformContext.tsx").includes("StartupHealthBanner"));

// The notification stack owns both lanes, timers, dedupe, pause and accessible close names.
const toastContext = read("src/context/ToastContext.tsx");
assert.ok(toastContext.includes("useStartupHealth"));
assert.ok(toastContext.includes("degradedStartupHealthItems"));
assert.ok(toastContext.includes('data-testid="notification-stack"'));
assert.ok(toastContext.includes("expiresAt"));
assert.ok(toastContext.includes("pauseNotification"));
assert.ok(toastContext.includes("resumeNotification"));
assert.ok(toastContext.includes("notifications.dismissStartupHealth"));
assert.ok(toastContext.includes("notifications.dismissToast"));
assert.ok(toastContext.includes("addNotification(prev"));
assert.ok(toastContext.includes("pauseTimedNotification(prev"));
assert.ok(toastContext.includes("resumeTimedNotification(prev"));
assert.ok(toastContext.includes("removeNotification(prev"));
assert.ok(!toastContext.includes("onClose={() =>"));
const toastSource = read("src/components/common/Toast.tsx");
assert.ok(!toastSource.includes("setTimeout"));
assert.ok(toastSource.includes("aria-label={closeLabel}"));
assert.ok(toastSource.includes("onMouseEnter"));
assert.ok(toastSource.includes("onMouseLeave"));
assert.ok(toastSource.includes("onFocus"));
assert.ok(toastSource.includes("onBlur"));
assert.ok(toastSource.includes("onPause"));
assert.ok(toastSource.includes("onResume"));

// Legacy is an inline, persistently acknowledged Session Library notice, never a global alert.
const panelSource = read("src/components/SessionLibrary/SessionLibraryPanel.tsx");
assert.ok(panelSource.includes("LEGACY_LIBRARY_NOTICE_ACK_KEY"));
assert.ok(panelSource.includes('invoke<boolean | null>("get_config"'));
assert.ok(panelSource.includes('invoke("set_config", { key: LEGACY_LIBRARY_NOTICE_ACK_KEY, value: true })'));
assert.ok(panelSource.includes('data-testid="library-legacy-notice"'));
assert.ok(panelSource.includes("library-legacy-notice-dismiss"));
assert.ok(LEGACY_LIBRARY_NOTICE_ACK_KEY.startsWith("ui."));
assert.ok(!toastContext.includes("legacy_library_preserved"));
assert.ok(!toastContext.includes("shouldShowLegacyLibraryNotice"));

// The E2E contract targets the persistent closable notification and rejects the old banner.
const e2eSource = read("tests/e2e/specs/fault-injection.spec.js");
assert.ok(e2eSource.includes('data-testid="notification-stack"'));
assert.ok(e2eSource.includes('data-persistent="true"'));
assert.ok(e2eSource.includes("startup-health-banner"));
assert.ok(e2eSource.includes("isExisting()).toBe(false)"));
assert.ok(e2eSource.includes("aria-label"));
assert.ok(!e2eSource.includes('pointerEvents).toBe("none")'));

console.log(
  `startup-health/notification contract: ${rustIds.size} recorded ids mapped, both locales covered, `
  + "Info stays non-global, legacy notice acknowledges through ConfigStore, stack owns timers and accessible close names.",
);
