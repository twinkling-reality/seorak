#!/usr/bin/env node
/**
 * One supervised resource scan (ADR 011 decision 11), for a person watching
 * before SEORAK_RESOURCES=1 turns the daemon's scanner on. It runs the same
 * ResourceScanner the daemon would, with this machine's platform adapter and
 * the default discovery context (HOME, TMPDIR, and the collector's repo
 * registry under SEORAK_DIR), one pass after another until a cycle completes
 * or --max-passes or --max-minutes (default 10) runs out. Each pass prints
 * one JSON line; the last line is a summary: what it cost (wall time, this
 * process's CPU time, its peak resident memory, every child process it
 * spawned), the items by kind and by kind and state, bytes measured against
 * items left unmeasured, and the temp dir's group rows and members: how many
 * are present, sized, unmeasurable, and still waiting to be sized.
 *
 * It only reads. The one file it writes is its own store, resources.sqlite,
 * in --dir (default: the Seorak folder, SEORAK_DIR or ~/.seorak). Sessions
 * for attribution come from the Seorak folder's history.sqlite, opened
 * read-only, wherever the store goes. It never removes, moves, or renames
 * anything it scans.
 *
 *   node packages/collector/scripts/resources-scan-once.mjs \
 *     [--dir <folder>] [--budget-ms 2000] [--max-passes 500] [--max-minutes 10]
 *     [--no-processes]
 *
 * Exit 0: a cycle completed. 1: the scanner was disabled or its store could
 * not be opened (the reason is printed). 2: --max-passes or --max-minutes ran
 * out first. 64: a bad argument.
 */
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { parseArgs } from "node:util";
import { collectorDir } from "../src/paths.ts";
import { resourcesDatabasePath } from "../src/resources/paths.ts";
import { RESOURCE_PASS_BUDGET_MS, ResourceScanner } from "../src/resources/scanner.ts";
import { openHistorySessions } from "../src/resources/sessions.ts";
import { openResourceStoreReadOnly } from "../src/resources/store.ts";

const parsed = (() => {
  try {
    return parseArgs({
      options: {
        dir: { type: "string" },
        "budget-ms": { type: "string" },
        "max-passes": { type: "string" },
        "max-minutes": { type: "string" },
        "no-processes": { type: "boolean", default: false },
      },
      strict: true,
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(64);
  }
})();
const { values } = parsed;

const positiveInt = (raw, fallback, name) => {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    console.error(`--${name} must be a positive integer`);
    process.exit(64);
  }
  return value;
};

const positiveNumber = (raw, fallback, name) => {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    console.error(`--${name} must be a positive number`);
    process.exit(64);
  }
  return value;
};

const directory = values.dir ?? collectorDir();
const budgetMs = positiveInt(values["budget-ms"], RESOURCE_PASS_BUDGET_MS, "budget-ms");
const maxPasses = positiveInt(values["max-passes"], 500, "max-passes");
const maxMs = positiveNumber(values["max-minutes"], 10, "max-minutes") * 60_000;

// Count every child process the scan spawns. Builtin ES module exports are
// live bindings, so the scanner's own imports see these wrappers once synced.
let spawned = 0;
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  const original = childProcess[name];
  childProcess[name] = function counted(...args) {
    spawned += 1;
    return original.apply(this, args);
  };
}
syncBuiltinESMExports();

const startedAt = performance.now();
const cpuAtStart = process.cpuUsage();

const scanner = new ResourceScanner({
  directory,
  budgetMs,
  processes: !values["no-processes"],
  sessions: () => openHistorySessions(collectorDir()),
});
let passes = 0;
let completed = false;
let stoppedBy = "max_passes";
try {
  while (passes < maxPasses) {
    const result = await scanner.tick();
    passes += 1;
    if (result === null) {
      stoppedBy = "disabled";
      break;
    }
    console.log(JSON.stringify({ pass: passes, ...result }));
    completed = result.cycleCompleted;
    if (completed) {
      stoppedBy = "cycle";
      break;
    }
    if (performance.now() - startedAt >= maxMs) {
      stoppedBy = "time";
      break;
    }
  }
} finally {
  scanner.close();
}
const wallMs = Math.round(performance.now() - startedAt);
const cpu = process.cpuUsage(cpuAtStart);
// Kilobytes on every platform Node supports.
const maxRssMb = Math.round(process.resourceUsage().maxRSS / 1024);

const store = openResourceStoreReadOnly(directory);
const summary = {
  store: resourcesDatabasePath(directory),
  passes,
  cycleCompleted: completed,
  stoppedBy,
  disabled: scanner.disabledReason,
  wallMs,
  cpuMs: { user: Math.round(cpu.user / 1000), system: Math.round(cpu.system / 1000) },
  maxRssMb,
  spawned,
  kinds: [],
  states: [],
  bytes: { measured: null, measuredItems: 0, unmeasuredItems: 0 },
  groups: 0,
  members: { present: 0, measured: 0, unmeasurable: 0, backlog: 0 },
};
if (store !== null) {
  try {
    summary.kinds = store.db
      .prepare(
        `SELECT kind, count(*) AS items, sum(bytes_private) AS privateBytes,
                sum(bytes_private IS NULL) AS unmeasuredItems
           FROM resource WHERE gone_at IS NULL GROUP BY kind ORDER BY kind`,
      )
      .all();
    summary.states = store.db
      .prepare(
        `SELECT kind, state, count(*) AS items
           FROM resource WHERE gone_at IS NULL GROUP BY kind, state ORDER BY kind, state`,
      )
      .all();
    const bytes = store.db
      .prepare(
        `SELECT sum(bytes_private) AS measured, count(bytes_private) AS measuredItems,
                sum(bytes_private IS NULL) AS unmeasuredItems
           FROM resource WHERE gone_at IS NULL`,
      )
      .get();
    summary.bytes = {
      measured: bytes?.measured ?? null,
      measuredItems: Number(bytes?.measuredItems ?? 0),
      unmeasuredItems: Number(bytes?.unmeasuredItems ?? 0),
    };
    summary.groups = Number(
      store.db.prepare("SELECT count(*) AS n FROM resource WHERE gone_at IS NULL AND location_type = 'group'").get()?.n ?? 0,
    );
    const members = store.db
      .prepare(
        `SELECT count(*) AS present,
                sum(bytes_private IS NOT NULL) AS measured,
                sum(measured_ms IS NOT NULL AND bytes_private IS NULL) AS unmeasurable,
                sum(measured_ms IS NULL) AS backlog
           FROM temp_member WHERE gone_ms IS NULL`,
      )
      .get();
    summary.members = {
      present: Number(members?.present ?? 0),
      measured: Number(members?.measured ?? 0),
      unmeasurable: Number(members?.unmeasurable ?? 0),
      backlog: Number(members?.backlog ?? 0),
    };
    summary.scanner = store.readState("scanner");
  } finally {
    store.close();
  }
}
console.log(JSON.stringify({ summary }));

if (completed) process.exitCode = 0;
else if (stoppedBy === "disabled" || scanner.disabledReason !== null) process.exitCode = 1;
else process.exitCode = 2;
