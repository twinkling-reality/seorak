#!/usr/bin/env node
/**
 * What one installed hook costs the agent that waits for it.
 *
 * Every Claude Code event starts a fresh Node process, so a hook pays for its
 * module graph, its lease, and its syncs each time. This runs the six real hook
 * executables, from `bin/` or from the built `dist/`, and reports:
 *
 *   - wall time per hook (median and p95) beside an empty Node process, with the
 *     hooks interleaved so a change in machine load falls on all of them;
 *   - the same for hooks started together, which is what an agent running
 *     parallel tools does;
 *   - two counters that do not depend on the machine: how many collector modules
 *     the entry statically reaches, and how many fsyncs its JavaScript asks for.
 *
 * Read the counters first. An fsync is nearly free on some Linux disks and is a
 * full drive flush on macOS, so times from one system say little about another.
 *
 * Measured for hook-tool-use.mjs, on a shared 4 vCPU Linux VM with Node 22.24
 * and a load of 7 to 27. Times are in ms, from 60 (src) and 100 (dist) hooks of
 * each version and 12 rounds of 16 at once, the two versions taking turns. An
 * empty Node process took 27.
 *
 *                    median    p95   file sync   dir sync   modules    lines
 *   With each hook taking the lifecycle lock to publish its lease:
 *   src                 277    344           2          8        72   22,257
 *   dist                127    160           2          8        10   14,232
 *   16 at once, src    2443   2926    36 to 41 137 to 143
 *   16 at once, dist    536    629    34 to 42 133 to 156
 *   Without the lock, and with no directory sync for a lease:
 *   src                 275    335           1          0        72   22,416
 *   dist                122    158           1          0        10   14,281
 *   16 at once, src    2444   4360          16          0
 *   16 at once, dist    551    622          16          0
 *
 * Here the times differ by no more than the noise: one slow round is behind the
 * 4360. What changed is the syncs.
 *
 * Then each hook stopped loading what it never calls: the store and account facades,
 * the installer, and the builders of the other hooks. The same hook before and after,
 * as the medians of 60 (src) and 100 (dist) alternating pairs at a load of 11 to 22,
 * with the CPU time of the process beside its wall time:
 *
 *                      wall     CPU     modules    lines
 *   src, before         213     386          72   22,416
 *   src, after          178     326          52   13,275
 *   dist, before         96     104          10   14,281
 *   dist, after          94     101          11    8,465
 *
 * From source, Node strips the types of every file it loads, so each one counts. The
 * built package gains about 3 ms, and its SessionStart and SessionEnd hooks nothing
 * that shows above the noise.
 *
 * Strictly sandboxed: a fresh `mkdtemp` directory holds the state, the lifecycle
 * control files and HOME, and is deleted in `finally`. It never reads or writes
 * `~/.seorak`. Git capture is off, so this measures Seorak and not git.
 *
 * Usage:
 *   node packages/collector/scripts/bench-hook-startup.mjs \
 *     [--layout src|dist] [--iters 30] [--parallel 16] [--rounds 5] \
 *     [--package DIR] [--json]
 *
 * `--layout dist` needs `npm run build:publish --workspace seorak` first.
 * `--package` measures another checkout's collector with this script, so a
 * before and an after are taken the same way.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import ts from "typescript";
import {
  activateCollectorState,
  claimCollectorState,
  resolveCollectorLifecyclePaths,
} from "../src/collector-lifecycle.ts";

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const FSYNC_COUNTER = join(PACKAGE_ROOT, "test", "support", "count-fsync.mjs");
const SESSION_ID = "bench-hook-startup";

/** One payload per executable, each of which appends one of CAPTURED_KINDS. */
export const HOOKS = {
  "hook-session-start.mjs": { hook_event_name: "SessionStart", source: "startup" },
  "hook-user-prompt.mjs": { hook_event_name: "UserPromptSubmit" },
  "hook-tool-use.mjs": { hook_event_name: "PostToolUse", tool_name: "Bash" },
  "hook-notification.mjs": {
    hook_event_name: "Notification",
    notification_type: "permission_prompt",
  },
  "hook-turn-end.mjs": { hook_event_name: "Stop", stop_hook_active: false },
  "hook-session-end.mjs": { hook_event_name: "SessionEnd", reason: "clear" },
};
const CAPTURED_KINDS = new Set([
  "session.start",
  "session.prompt",
  "tool.call",
  "session.notification",
  "session.turn",
  "session.end",
]);
const PARALLEL_HOOK = "hook-tool-use.mjs";

function summarize(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? sorted[middle]
      : (sorted[middle - 1] + sorted[middle]) / 2;
  const p95 = sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)];
  return { medianMs: Number(median.toFixed(1)), p95Ms: Number(p95.toFixed(1)) };
}

/** The specifier of `const { a } = await import("./b.ts")`. */
function awaitedImport(statement) {
  if (!ts.isVariableStatement(statement)) return undefined;
  const value = statement.declarationList.declarations[0]?.initializer;
  if (value === undefined || !ts.isAwaitExpression(value)) return undefined;
  const call = value.expression;
  const isImport = ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword;
  return isImport ? call.arguments[0]?.text : undefined;
}

/**
 * Every package file `entry` loads before it does its work, by an import statement or a top
 * level `const ... = await import()`, each mapped to the file that imports it on the
 * shortest way there, or to null for `entry` itself. A
 * specifier marked `type` one by one still counts: type stripping leaves
 * `import {} from`, which loads the module. Only `import type` and `export type` are
 * erased.
 */
export function staticModuleClosure(entry) {
  const importers = new Map([[resolve(entry), null]]);
  // A file added here is visited in its turn, so the walk is breadth first.
  for (const file of importers.keys()) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
    for (const statement of source.statements) {
      const erased = ts.isImportDeclaration(statement)
        ? statement.importClause?.isTypeOnly === true
        : ts.isExportDeclaration(statement) && statement.isTypeOnly;
      const specifier = statement.moduleSpecifier?.text ?? awaitedImport(statement);
      if (erased || !specifier?.startsWith(".")) continue;
      const imported = resolve(dirname(file), specifier);
      if (!importers.has(imported)) importers.set(imported, file);
    }
  }
  return importers;
}

function lineCount(files) {
  return files.reduce((total, file) => total + readFileSync(file, "utf8").split("\n").length - 1, 0);
}

function countFsyncs(log) {
  const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
  return {
    file: lines.filter((line) => line === "file").length,
    directory: lines.filter((line) => line === "directory").length,
  };
}

/** Run the benchmark in a sandbox of its own and return the measurements. */
export async function benchHookStartup(options = {}) {
  const packageRoot = resolve(options.packageRoot ?? PACKAGE_ROOT);
  const layout = options.layout ?? "src";
  const iterations = options.iterations ?? 30;
  const parallel = options.parallel ?? 16;
  const rounds = options.rounds ?? 5;
  const executables = join(packageRoot, layout === "dist" ? "dist" : "bin");
  for (const hook of Object.keys(HOOKS)) {
    if (!existsSync(join(executables, hook))) {
      throw new Error(`${join(executables, hook)} is missing; build the package first.`);
    }
  }

  const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-bench-"));
  try {
    const state = join(sandbox, "state");
    const control = join(sandbox, "control");
    const home = join(sandbox, "home");
    const empty = join(sandbox, "empty.mjs");
    mkdirSync(home);
    writeFileSync(empty, "");
    // A real install has a lifecycle record, and every hook reads it.
    const lifecycle = resolveCollectorLifecyclePaths(state, { homeDir: home, controlDir: control });
    claimCollectorState(lifecycle, { homeDir: home, cwd: PACKAGE_ROOT });
    activateCollectorState(lifecycle);

    const env = {
      PATH: process.env.PATH,
      HOME: home,
      SEORAK_DIR: state,
      SEORAK_CONTROL_DIR: control,
      SEORAK_MOMENTUM: "0",
    };
    const payload = (hook) =>
      JSON.stringify({ session_id: SESSION_ID, cwd: sandbox, ...HOOKS[hook] });
    const command = (hook, fsyncLog) => ({
      args: [...(fsyncLog ? ["--import", FSYNC_COUNTER] : []), join(executables, hook)],
      env: fsyncLog ? { ...env, SEORAK_FSYNC_LOG: fsyncLog } : env,
    });
    let hookRuns = 0;

    const runOne = (hook, fsyncLog) => {
      const { args, env: childEnv } =
        hook === null ? { args: [empty], env } : command(hook, fsyncLog);
      const startedAt = performance.now();
      const result = spawnSync(process.execPath, args, {
        cwd: sandbox,
        env: childEnv,
        input: hook === null ? "" : payload(hook),
        encoding: "utf8",
      });
      const elapsed = performance.now() - startedAt;
      if (result.status !== 0) throw new Error(`${hook} exited ${result.status}: ${result.stderr}`);
      if (hook !== null) hookRuns++;
      return elapsed;
    };

    const runTogether = async (fsyncLog) => {
      const { args, env: childEnv } = command(PARALLEL_HOOK, fsyncLog);
      const startedAt = performance.now();
      const samples = await Promise.all(
        Array.from({ length: parallel }, () => new Promise((settle, fail) => {
          const childStartedAt = performance.now();
          const child = spawn(process.execPath, args, {
            cwd: sandbox,
            env: childEnv,
            stdio: ["pipe", "ignore", "pipe"],
          });
          let stderr = "";
          child.stderr.setEncoding("utf8");
          child.stderr.on("data", (chunk) => {
            stderr += chunk;
          });
          child.on("error", fail);
          child.on("exit", (code) =>
            code === 0
              ? settle(performance.now() - childStartedAt)
              : fail(new Error(`${PARALLEL_HOOK} exited ${code}: ${stderr}`)),
          );
          child.stdin.end(payload(PARALLEL_HOOK));
        })),
      );
      hookRuns += parallel;
      return { samples, elapsed: performance.now() - startedAt };
    };

    const loadBefore = loadavg()[0];
    // The first run of each hook creates the history database and warms the page
    // cache, neither of which an ordinary hook pays for.
    for (const hook of [null, ...Object.keys(HOOKS)]) runOne(hook);

    const serial = new Map([null, ...Object.keys(HOOKS)].map((hook) => [hook, []]));
    for (let index = 0; index < iterations; index++) {
      for (const [hook, samples] of serial) samples.push(runOne(hook));
    }
    const together = { samples: [], elapsed: [] };
    for (let index = 0; index < rounds; index++) {
      const round = await runTogether();
      together.samples.push(...round.samples);
      together.elapsed.push(round.elapsed);
    }

    const hooks = {};
    for (const hook of Object.keys(HOOKS)) {
      const log = join(sandbox, `${hook}.fsync`);
      runOne(hook, log);
      const closure = [...staticModuleClosure(join(executables, hook)).keys()];
      hooks[hook] = {
        ...summarize(serial.get(hook)),
        modules: closure.length,
        lines: lineCount(closure),
        fsyncs: countFsyncs(log),
      };
    }
    const parallelLog = join(sandbox, "parallel.fsync");
    await runTogether(parallelLog);

    // A hook that gave up early would be the fastest one here.
    const captured = readFileSync(join(state, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter((line) => CAPTURED_KINDS.has(JSON.parse(line).kind)).length;
    if (captured !== hookRuns) {
      throw new Error(`${hookRuns} hooks captured ${captured} events; these timings include lost work.`);
    }

    return {
      layout,
      node: process.version,
      platform: process.platform,
      iterations,
      loadAverage: { before: loadBefore, after: loadavg()[0] },
      emptyNode: summarize(serial.get(null)),
      hooks,
      parallel: {
        hook: PARALLEL_HOOK,
        processes: parallel,
        rounds,
        ...summarize(together.samples),
        wholeBatch: summarize(together.elapsed),
        fsyncs: countFsyncs(parallelLog),
      },
    };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

function printReport(report) {
  const row = (name, cells) => console.log(name.padEnd(26) + cells.map((cell) => String(cell).padStart(12)).join(""));
  console.log(
    `${report.layout} layout, node ${report.node} on ${report.platform}, ${report.iterations} runs each, ` +
      `load ${report.loadAverage.before.toFixed(1)} to ${report.loadAverage.after.toFixed(1)}\n`,
  );
  row("", ["median ms", "p95 ms", "modules", "lines", "file sync", "dir sync"]);
  row("empty node", [report.emptyNode.medianMs, report.emptyNode.p95Ms]);
  for (const [hook, result] of Object.entries(report.hooks)) {
    row(hook, [
      result.medianMs,
      result.p95Ms,
      result.modules,
      result.lines,
      result.fsyncs.file,
      result.fsyncs.directory,
    ]);
  }
  const { parallel } = report;
  console.log(`\n${parallel.processes} of ${parallel.hook} at once, ${parallel.rounds} rounds`);
  row("each hook", [parallel.medianMs, parallel.p95Ms, "", "", parallel.fsyncs.file, parallel.fsyncs.directory]);
  row("whole batch", [parallel.wholeBatch.medianMs, parallel.wholeBatch.p95Ms]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      layout: { type: "string", default: "src" },
      iters: { type: "string", default: "30" },
      parallel: { type: "string", default: "16" },
      rounds: { type: "string", default: "5" },
      package: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const count = (name) => {
    const value = Number(values[name]);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`--${name} needs a positive integer`);
    return value;
  };
  if (values.layout !== "src" && values.layout !== "dist") {
    throw new Error("--layout is src or dist");
  }
  const report = await benchHookStartup({
    layout: values.layout,
    iterations: count("iters"),
    parallel: count("parallel"),
    rounds: count("rounds"),
    ...(values.package === undefined ? {} : { packageRoot: values.package }),
  });
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
}
