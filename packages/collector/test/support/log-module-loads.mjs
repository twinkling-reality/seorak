/**
 * log-module-loads.mjs: a `node --import` preload that appends the URL of every
 * module the process loads to `SEORAK_MODULE_LOG`, one per line. It sees an
 * `import()` that runs as well as a static import, and nothing that type stripping
 * erased.
 */
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const log = process.env.SEORAK_MODULE_LOG;
if (!log) throw new Error("log-module-loads.mjs needs SEORAK_MODULE_LOG");

registerHooks({
  load(url, context, nextLoad) {
    appendFileSync(log, `${url}\n`);
    return nextLoad(url, context);
  },
});
