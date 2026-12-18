import { config as base } from "./wdio.conf.js";

export const config = {
  ...base,
  specs: ["./specs/session-library-perf.spec.js"],
  waitforTimeout: 30_000,
  mochaOpts: { ...base.mochaOpts, timeout: 360_000 },
};
