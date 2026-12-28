// Real-WebView Session Library 10k benchmark. Run through `npm run perf:session-library`.
// Measures DOM interactions against the Rust-generated deterministic dataset in the isolated
// com.tauterm.e2e debug build. Outputs a measurement for scripts/check-session-library-perf.mjs.
import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  LIBRARY_PERF_MEASUREMENT_KIND,
  LIBRARY_PERF_SCHEMA_VERSION,
  LIBRARY_PERF_WORKLOAD,
  summarizeSamples,
} from "../perf/session-library-policy.mjs";
import { dismissStartupHealthNotifications } from "../helpers/notifications.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const artifacts = path.join(root, ".cache/e2e/artifacts");
const outputPath = process.env.TAUTERM_LIBRARY_PERF_OUTPUT
  || path.join(artifacts, "session-library-perf-measurement.json");

async function invoke(command, args) {
  return browser.executeAsync((cmd, payload, done) => {
    window.__TAURI_INTERNALS__.invoke(cmd, payload).then(done, error => done({
      __error: typeof error === "string" ? error : JSON.stringify(error),
    }));
  }, command, args);
}

async function waitApp() {
  await browser.waitUntil(
    async () => browser.execute(() => Boolean(window.__TAURI_INTERNALS__ && document.querySelector('[data-testid="session-library-panel"]'))),
    { timeout: 30000, timeoutMsg: "E2E app / Session Library panel did not become ready" },
  );
}

async function collectRows() {
  return browser.execute(() => document.querySelectorAll('[data-testid="session-entry"]').length);
}

async function waitRows(timeout = 30000) {
  await browser.waitUntil(async () => (await collectRows()) > 0, { timeout, timeoutMsg: "library rendered no virtual rows" });
}

async function setView(view) {
  await browser.executeAsync((target, done) => {
    const select = document.querySelector('[data-testid="library-view-mode"]');
    if (!select) { done("missing view mode"); return; }
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    setter.call(select, target);
    select.dispatchEvent(new Event("change", { bubbles: true }));
    done("ok");
  }, view);
}

async function setSearch(text) {
  await browser.executeAsync((value, done) => {
    const input = document.querySelector('[data-testid="session-library-search"]');
    if (!input) { done("missing search"); return; }
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    done("ok");
  }, text);
  await browser.pause(80);
}

async function timed(action, args = [], timeout = 20000) {
  const result = await browser.executeAsync((operation, payload, done) => {
    const rows = () => document.querySelectorAll('[data-testid="session-entry"]');
    const start = performance.now();
    const fail = message => done({ error: message });
    const deadline = performance.now() + 15000;
    let applied = false;
    try {
      if (operation === "flatView") {
        const select = document.querySelector('[data-testid="library-view-mode"]');
        if (!select) return fail("missing view select");
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "flat");
        select.dispatchEvent(new Event("change", { bubbles: true }));
        applied = true;
      } else if (operation === "tagView") {
        const select = document.querySelector('[data-testid="library-view-mode"]');
        if (!select) return fail("missing view select");
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "tag");
        select.dispatchEvent(new Event("change", { bubbles: true }));
        applied = true;
      } else if (operation === "search") {
        const input = document.querySelector('[data-testid="session-library-search"]');
        if (!input) return fail("missing search input");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, payload);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        applied = true;
      } else if (operation === "scrollToEnd") {
        const container = document.querySelector('[data-testid="library-rows"]');
        if (!container) return fail("missing library rows");
        const before = rows()[0]?.getAttribute("data-session-name") ?? "";
        container.scrollTop = container.scrollHeight;
        container.dispatchEvent(new Event("scroll"));
        applied = true;
        payload = before;
      }
    } catch (error) { return fail(String(error)); }
    if (!applied) return fail(`unknown operation ${operation}`);
    const check = () => {
      if (operation === "flatView") return rows().length > 0 && Boolean(document.querySelector('[data-testid="library-rows"]'));
      if (operation === "tagView") return document.querySelectorAll('[data-testid="library-group-row"]').length > 0;
      if (operation === "search") return [...rows()].some(row => (row.getAttribute("data-session-name") ?? "").includes("09999"));
      if (operation === "scrollToEnd") {
        const list = rows();
        const container = document.querySelector('[data-testid="library-rows"]');
        const target = [...list].find(row => row.getAttribute("data-session-name") === "Bench Asset 09999");
        if (!target || !container) return false;
        const rect = target.getBoundingClientRect();
        const box = container.getBoundingClientRect();
        return (target.getAttribute("data-session-name") ?? "") !== payload
          && rect.bottom >= box.top && rect.bottom <= box.bottom + 4;
      }
      return false;
    };
    const settle = () => {
      let finished = false;
      const finish = () => { if (!finished) { finished = true; done({ ms: performance.now() - start }); } };
      // Two animation frames prove a paint was scheduled; the timer is a fallback for an
      // occluded/minimized WebView that throttles rAF (the interaction work is still measured).
      requestAnimationFrame(() => requestAnimationFrame(finish));
      setTimeout(finish, 60);
    };
    const poll = () => {
      if (check()) settle();
      else if (performance.now() >= deadline) fail(`condition timeout: ${operation}`);
      else setTimeout(poll, 0);
    };
    poll();
  }, action, args);
  if (!result || typeof result.ms !== "number") throw new Error(`timed ${action} failed: ${JSON.stringify(result)}`);
  return result.ms;
}

async function measureRun() {
  const values = {};
  await setView("folders");
  await browser.pause(100);
  values.flatViewMs = await timed("flatView");
  await waitRows();
  values.tagViewMs = await timed("tagView");
  await setView("flat");
  await waitRows();
  await setSearch("");
  values.searchMs = await timed("search", "Bench Asset 09999");
  await setSearch("");
  await waitRows();
  await browser.execute(() => {
    const container = document.querySelector('[data-testid="library-rows"]');
    if (container) container.scrollTop = 0;
    window.__libraryRenderedRows = document.querySelectorAll('[data-testid="session-entry"]').length;
  });
  await browser.pause(80);
  values.scrollToEndMs = await timed("scrollToEnd");
  return values;
}

describe("Session Library 10k real-WebView benchmark", () => {
  let identifier = "";
  let environment = {};
  let errors = [];
  let renderedRowCount = 0;
  const samples = Object.fromEntries(LIBRARY_PERF_WORKLOAD.metrics.map(metric => [metric, []]));

  before(async () => {
    identifier = await browser.executeAsync(done => {
      window.__TAURI_INTERNALS__.invoke("plugin:app|identifier").then(done, error => done(String(error)));
    });
    if (identifier !== "com.tauterm.e2e") throw new Error(`benchmark must run in com.tauterm.e2e, got ${identifier}`);
    await waitApp();
    const seeded = await invoke("session_library_e2e_seed", { count: LIBRARY_PERF_WORKLOAD.assets });
    if (!seeded || seeded.__error || seeded.count !== LIBRARY_PERF_WORKLOAD.assets) {
      throw new Error(`could not seed deterministic 10k library: ${JSON.stringify(seeded)}`);
    }
    await browser.refresh();
    await waitApp();
    // Refresh remounts the provider and re-fetches startup health, so dismiss only after the
    // refreshed app is ready; a call before refresh is discarded with the old document.
    await dismissStartupHealthNotifications();
    environment = await browser.execute(() => ({
      platform: navigator.platform,
      userAgent: navigator.userAgent,
      webview: (navigator.userAgent.match(/(?:Edg|Chrome)\/[\d.]+/) ?? ["unknown"])[0],
      hardwareConcurrency: navigator.hardwareConcurrency,
      devicePixelRatio: window.devicePixelRatio,
    }));
    await browser.execute(() => {
      window.__libraryPerfErrors = [];
      window.addEventListener("error", event => window.__libraryPerfErrors.push(String(event.error || event.message)));
      window.addEventListener("unhandledrejection", event => window.__libraryPerfErrors.push(String(event.reason)));
    });
    await setView("flat");
    await waitRows();
  });

  after(async () => {
    try {
      errors = await browser.execute(() => window.__libraryPerfErrors ?? []);
      renderedRowCount = await browser.execute(() => window.__libraryPerfRenderedRows ?? 0);
    } catch { /* page unavailable */ }
    await mkdir(artifacts, { recursive: true });
    const metrics = {};
    for (const metric of LIBRARY_PERF_WORKLOAD.metrics) metrics[metric] = summarizeSamples(samples[metric]);
    await writeFile(outputPath, JSON.stringify({
      kind: LIBRARY_PERF_MEASUREMENT_KIND,
      schemaVersion: LIBRARY_PERF_SCHEMA_VERSION,
      workload: { ...LIBRARY_PERF_WORKLOAD },
      identifier,
      environment,
      renderedRowCount,
      metrics,
      errors,
      recordedAt: new Date().toISOString(),
    }, null, 2));
    // The 10k benchmark seed is test data, not a reusable fixture. Reset the isolated E2E
    // library so a later Runtime E2E run (or a second benchmark) starts from an empty library
    // instead of inheriting thousands of Benchmark Group rows. This is the same user-confirmed
    // reset command the app exposes; a failure must fail the benchmark run rather than silently
    // returning a polluted profile.
    if (identifier === "com.tauterm.e2e") {
      const reset = await invoke("session_library_reset", {});
      if (!reset || reset.__error) {
        throw new Error(`could not clean the seeded E2E Session Library: ${JSON.stringify(reset)}`);
      }
    }
  });

  it("records deterministic warmup and measured interaction samples", async () => {
    for (let run = 0; run < LIBRARY_PERF_WORKLOAD.warmupRuns; run += 1) await measureRun();
    for (let run = 0; run < LIBRARY_PERF_WORKLOAD.measuredRuns; run += 1) {
      const values = await measureRun();
      for (const metric of LIBRARY_PERF_WORKLOAD.metrics) samples[metric].push(values[metric]);
    }
    const renderedRows = await browser.execute(() => document.querySelectorAll('[data-testid="session-entry"]').length);
    if (renderedRows < 1 || renderedRows > 200) throw new Error(`virtualization window invalid: ${renderedRows} rows`);
    await browser.execute(count => { window.__libraryPerfRenderedRows = count; }, renderedRows);
  });
});
