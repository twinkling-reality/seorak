/**
 * hang-up-while-loading.mjs: a `node --import` preload that sends its own process SIGHUP
 * when it loads the collector's event log, as a terminal does that is closed meanwhile.
 */
import { registerHooks } from "node:module";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith("/src/event-log.ts")) process.kill(process.pid, "SIGHUP");
    return nextLoad(url, context);
  },
});
