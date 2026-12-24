// Dedicated WebdriverIO configuration for the real-WebView render/throughput benchmark.
//
// The normal runtime suite (wdio.conf.js / runtime.spec.js, 26 tests) and the
// fault-injection selection (2 tests) are untouched: this config only overrides
// the spec list and the Mocha budget. Everything else (external tauri-driver
// lifecycle, isolated com.tauterm.e2e app, failure screenshots) is shared.

import { config as base } from "./wdio.conf.js";

export const config = {
  ...base,
  specs: ["./specs/render-perf.spec.js"],
  waitforTimeout: 20_000,
  mochaOpts: { ...base.mochaOpts, timeout: 360_000 },
};
