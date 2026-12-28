/**
 * The gate is only worth its runtime if it FAILS on the thing it claims to
 * catch, so every rule here is proved by planting a violation into the real
 * source and watching the gate find it, then proving the unmutated source is
 * clean. A gate tested against a hand-written fixture proves that the fixture
 * is shaped the way the gate expects, which is not the same claim.
 *
 * Two of these tests exist because the gate was wrong in exactly that way while
 * it was being written:
 *
 *   - `acceptsProperty` originally descended only the parameter's type node. It
 *     found every `rowBudget`, because those are written inline as an
 *     intersection, and no `rangeDays`, because that is a member of the named
 *     `LocalOverviewOptions`. Rule 1 reported clean on the one inline fold in
 *     the tree. `derives the window and budget classification` is what would
 *     have caught it.
 *   - guard detection has to descend the WHOLE handler, because three of the
 *     five ticks are written `() => void (async () => { ... })()` and the guard
 *     sits two function bodies down. `sees the guard through the nested async
 *     shape` is what holds that.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";

import {
  ACCEPTANCE_PATH,
  builderSet,
  checkPlaneWork,
  daemonSpawns,
  daemonTicks,
  formatPlaneWork,
  staleDeclarations,
} from "./check-plane-work.mjs";
import { REPO_ROOT } from "./open-core-ownership.mjs";

const SOURCE_ROOT = resolve(REPO_ROOT, "packages/collector/src");

/** A `read` that serves one module mutated and every other module untouched. */
function planted(relativePath, mutate) {
  const target = resolve(SOURCE_ROOT, relativePath);
  return (absolute) => {
    const source = readFileSync(absolute, "utf8");
    if (absolute !== target) return source;
    const next = mutate(source);
    assert.notEqual(next, source, `the mutation did not change ${relativePath}`);
    return next;
  };
}

function keysOf(result) {
  return result.reconciliation.undeclared.map((finding) => finding.key);
}

test("the tree is clean: every finding is declared and nothing is stale", () => {
  const result = checkPlaneWork();
  assert.deepEqual(result.problems, []);
  assert.deepEqual(keysOf(result), []);
  assert.deepEqual(result.reconciliation.stale, []);
  assert.equal(result.exitCode, 0);
});

test("rule 1 fails when a route stops folding its window through serveProjection", () => {
  // Both window routes are wrapped as `await serveProjection(`, so renaming the
  // call is a route that folds inline while still looking like the old code.
  const result = checkPlaneWork({
    read: planted("local-plane.ts", (source) =>
      source.replaceAll("await serveProjection(", "await foldRightHere("),
    ),
  });
  assert.deepEqual(keysOf(result).sort(), [
    "inline-fold::local-plane.ts::buildLocalDeveloperModel",
    "inline-fold::local-plane.ts::buildLocalOverview",
  ]);
  assert.equal(result.exitCode, 1);
});

test("rule 1 fails when the private period read folds its window on the request thread", () => {
  // The fold lives one module away from the route, and this is the call that kept
  // the request thread for seconds.
  const result = checkPlaneWork({
    read: planted("local-private-queries.ts", (source) =>
      source.replace("await serveProjection(", "await foldRightHere("),
    ),
  });
  assert.deepEqual(keysOf(result), [
    "inline-fold::local-private-queries.ts::buildLocalPeriodFold",
  ]);
  assert.equal(result.exitCode, 1);
});

/** What a wrapped scoreboard route looks like once somebody folds it in place. */
const INLINE_READING = [
  [
    "local-plane/chat.ts",
    "await loadScoreboard(directoryOption, days)",
    'buildCliScoreboard({ all: true })',
    'import { buildCliScoreboard } from "../local-readings/cli-scoreboard.ts";',
    "buildCliScoreboard",
  ],
  [
    "local-private-queries/scoreboard.ts",
    "const { now, boundary } = window.opened();",
    "readScoreboardRowsOn(options.database, window);",
    'import { readScoreboardRowsOn } from "../local-readings/scoreboard.ts";',
    "readScoreboardRowsOn",
  ],
];

for (const [module, call, inline, importLine, reading] of INLINE_READING) {
  test(`rule 1 fails when ${module} reads the scoreboard's window on the request thread`, () => {
    // Neither name begins with buildLocal and neither lives in the builder module, so
    // what gives them away is the SQL that they reach.
    const result = checkPlaneWork({
      read: planted(module, (source) => `${importLine}\n${source.replace(call, inline)}`),
    });
    assert.deepEqual(keysOf(result), [`inline-fold::${module}::${reading}`]);
    assert.equal(result.exitCode, 1);
  });
}

test("a window reading inside serveProjection's inline fallback is deferred like a builder", () => {
  const result = checkPlaneWork({
    read: planted(
      "local-plane/chat.ts",
      (source) =>
        `import { buildCliScoreboard } from "../local-readings/cli-scoreboard.ts";\n${source.replace(
          "(nowMs) => buildLocalScoreboardFold({ ...directoryOption, ...windowTo(nowMs) })",
          "() => buildCliScoreboard({ all: true })",
        )}`,
    ),
  });
  assert.deepEqual(keysOf(result), []);
});

test("derives the readings that fold a window from the SQL they reach, not from a list", () => {
  const { readings } = checkPlaneWork().reach;
  assert.deepEqual(
    [...readings].filter((reading) => reading.startsWith("local-readings/")).sort(),
    [
      "local-readings/cli-scoreboard.ts::buildCliScoreboard",
      "local-readings/scoreboard.ts::readScoreboardRowsOn",
    ],
  );

  // The preflight reads a window too, and its row budget is what keeps it off the list.
  const unbounded = checkPlaneWork({
    read: planted("local-readings/preflight-parts.ts", (source) =>
      source.replace(/(kind = 'session\.integrity'[^`]*?)LIMIT \?/, "$1"),
    ),
  });
  assert.ok(
    unbounded.reach.readings.has("local-readings/preflight-parts.ts::readIntegrityCountsOn"),
  );
  assert.deepEqual(keysOf(unbounded), [
    "inline-fold::local-chat/reading-adapters.ts::buildCliPreflight",
    "inline-fold::local-plane/footprint.ts::buildCliPreflight",
    "inline-fold::local-private-queries/preflight.ts::readIntegrityCountsOn",
  ]);
});

test("finding no reading that folds a window is a problem, because the rule then covers none", () => {
  const result = checkPlaneWork({
    read: (absolute) => readFileSync(absolute, "utf8").replaceAll("FROM local_event", "FROM renamed"),
  });
  assert.ok(
    result.problems.some((problem) => problem.includes("local-readings/")),
    `got ${JSON.stringify(result.problems)}`,
  );
  assert.equal(result.exitCode, 1);
});

/** Ways to write a window's SQL that a rule about `FROM local_event` alone would miss. */
const WINDOW_SQL = [
  "SELECT * FROM local_event WHERE session_id IN (SELECT session_id FROM local_session)",
  "SELECT * FROM local_event e JOIN local_session s ON s.session_id = e.session_id",
  "SELECT * FROM local_session s JOIN local_event e ON s.session_id = e.session_id",
  "SELECT * FROM local_session s, local_event e WHERE e.at >= ?",
  "SELECT * FROM main.local_event WHERE at >= ?",
  'SELECT * FROM "local_event" WHERE at >= ?',
  "SELECT * FROM local_event WHERE at >= (SELECT at FROM local_hour LIMIT 1)",
  "SELECT * FROM (SELECT * FROM local_event WHERE at >= ?) LIMIT 5",
  "SELECT * FROM local_event WHERE at >= ? -- no LIMIT",
];
const HELD_SQL = [
  "SELECT * FROM local_event WHERE session_id = ? AND (at >= ? OR at IS NULL)",
  "SELECT * FROM local_event WHERE at >= ? ORDER BY at DESC LIMIT ?",
  "SELECT COUNT(*) FROM (SELECT 1 FROM local_event WHERE at >= ? LIMIT ?)",
  "SELECT * FROM local_event_note WHERE at >= ?",
];

for (const [sqls, folds] of [[WINDOW_SQL, true], [HELD_SQL, false]]) {
  for (const sql of sqls) {
    test(`${folds ? "a window" : "no window"}: ${sql}`, () => {
      const { reach } = checkPlaneWork({
        read: planted(
          "local-readings/scoreboard.ts",
          (source) =>
            `${source}\nexport function plantedReading(database) { return database.prepare(\`${sql}\`).all(); }\n`,
        ),
      });
      assert.equal(reach.readings.has("local-readings/scoreboard.ts::plantedReading"), folds);
    });
  }
}

/** Ways to run a reading in a chat intent, which a loop calls through a variable. */
const INTENT_CALLS = [
  "buildCliScoreboard({ all: true })",
  "(buildCliScoreboard)({ all: true })",
  "buildCliScoreboard.call(null, { all: true })",
  "[7].map(buildCliScoreboard)",
];

for (const call of INTENT_CALLS) {
  test(`rule 1 fails when a chat intent runs ${call}`, () => {
    const result = checkPlaneWork({
      read: planted(
        "local-chat/intents/agents.ts",
        (source) =>
          `import { buildCliScoreboard } from "../../local-readings/cli-scoreboard.ts";\n${source.replace(
            "await loaders.getScoreboard(overviewDays)",
            call,
          )}`,
      ),
    });
    assert.deepEqual(keysOf(result), [
      "inline-fold::local-chat/intents/agents.ts::buildCliScoreboard",
    ]);
  });
}

/** One intent of each table that the chat asks in turn. */
for (const module of ["local-chat/intents/preflight.ts", "local-chat/intents/agents.ts"]) {
  test(`rule 1 fails when ${module} folds the overview itself`, () => {
    const result = checkPlaneWork({
      read: planted(
        module,
        (source) =>
          `import { buildLocalOverview } from "../../local-projection.ts";\n${source.replace(
            /(export async function answer\w+\([^{]*\{)/,
            "$1\n  buildLocalOverview({ rangeDays: 7 });",
          )}`,
      ),
    });
    assert.deepEqual(keysOf(result), [`inline-fold::${module}::buildLocalOverview`]);
  });
}

/** Ways a facade can hand the scoreboard query on. */
const HAND_ON = [
  'export * from "./local-private-queries/scoreboard.ts";',
  'import { queryLocalPrivateRepoScoreboard } from "./local-private-queries/scoreboard.ts";\nexport { queryLocalPrivateRepoScoreboard };',
];

for (const statement of HAND_ON) {
  test(`the walk goes through a facade that says ${statement.split("\n").at(-1)}`, () => {
    const direct = 'export { queryLocalPrivateRepoScoreboard } from "./local-private-queries/scoreboard.ts";';
    const { reached } = checkPlaneWork({
      read: planted("local-private-queries.ts", (source) => source.replace(direct, statement)),
    }).reach;
    assert.ok(reached.has("local-private-queries/scoreboard.ts"));
  });
}

test("rule 1 fails when a window reading comes to a query through the builder module", () => {
  // `local-projection.ts` only hands `boardSummary` on, so it is no builder's name.
  const result = checkPlaneWork({
    read: planted("local-projection/live.ts", (source) =>
      source.replace(
        /(export function boardSummary\([^{]*\{)/,
        '$1\n  openLocalHistory().prepare("SELECT * FROM local_event WHERE at >= ?").all("");',
      ),
    ),
  });
  assert.deepEqual(keysOf(result), ["inline-fold::local-private-queries/sessions.ts::boardSummary"]);
});

test("a reading counts when its file exports it at the end, or as the default", () => {
  const { readings } = checkPlaneWork({
    read: planted(
      "local-readings/scoreboard.ts",
      (source) =>
        `${source}\nfunction last(database) { return database.prepare("SELECT * FROM local_event").all(); }\nexport { last };\nexport default last;\n`,
    ),
  }).reach;
  assert.ok(readings.has("local-readings/scoreboard.ts::last"));
});

test("rule 1 fails when a query runs the fold behind a builder itself", () => {
  const result = checkPlaneWork({
    read: planted(
      "local-private-queries/scoreboard.ts",
      (source) =>
        `import { buildLocalScoreboardFoldOn } from "../local-projection/scoreboard.ts";\n${source.replace(
          "const { now, boundary } = window.opened();",
          "buildLocalScoreboardFoldOn(options.database, {});",
        )}`,
    ),
  });
  assert.deepEqual(keysOf(result), [
    "inline-fold::local-private-queries/scoreboard.ts::buildLocalScoreboardFoldOn",
  ]);
});

test("rule 1 is not satisfied by the job argument, which runs on the request thread", () => {
  const result = checkPlaneWork({
    read: planted("local-plane/chat.ts", (source) =>
      source.replace(/\(nowMs\) => \(\{\s*kind: "scoreboard"/, '(nowMs) => ({ now: buildLocalScoreboardFold(windowTo(nowMs)), kind: "scoreboard"'),
    ),
  });
  assert.deepEqual(keysOf(result), ["inline-fold::local-plane/chat.ts::buildLocalScoreboardFold"]);
});

test("rule 2 fails when a budgeted read stops declaring a budget", () => {
  // `/live` is the one route budgeted on BOTH bindings. Dropping the property
  // does not read as unbounded at the call site, which is the whole point: the
  // builder's default is null and the omission is invisible without this gate.
  //
  // The shape is `unprovable` rather than `absent` because what is left is
  // `{ ...directoryOption }`, and a spread can carry a budget this gate cannot
  // see into. Saying so is the honest answer; what it must never do is read the
  // absence of a literal property as proof of a bound.
  const result = checkPlaneWork({
    read: planted("local-plane.ts", (source) =>
      source.replace("            rowBudget: SESSION_MATERIALIZATION_MAX_ROWS,\n", ""),
    ),
  });
  assert.deepEqual(keysOf(result), [
    "unbounded-read::local-plane.ts::buildLocalLive::unprovable",
  ]);
  assert.match(
    result.reconciliation.undeclared[0].detail,
    /cannot prove is a number/,
  );
  assert.equal(result.exitCode, 1);
});

test("rule 2 refuses `rowBudget: undefined`, which is the default spelled out", () => {
  // The one-token bypass. `undefined` is byte-for-byte what the builder falls
  // back to, so a gate that reads it as a budget can be cleared by a diff that
  // changes nothing at runtime, and the diff looks like compliance.
  const result = checkPlaneWork({
    read: planted("local-plane.ts", (source) =>
      source.replace(
        "rowBudget: SESSION_MATERIALIZATION_MAX_ROWS,",
        "rowBudget: undefined,",
      ),
    ),
  });
  assert.deepEqual(keysOf(result), [
    "unbounded-read::local-plane.ts::buildLocalLive::absent",
  ]);
  assert.equal(result.exitCode, 1);
});

test("rule 2 refuses a budget it cannot prove is a number", () => {
  const result = checkPlaneWork({
    read: planted("local-plane.ts", (source) =>
      source.replace(
        "rowBudget: SESSION_MATERIALIZATION_MAX_ROWS,",
        "rowBudget: budgetFor(binding),",
      ),
    ),
  });
  assert.deepEqual(keysOf(result), [
    "unbounded-read::local-plane.ts::buildLocalLive::unprovable",
  ]);
  assert.equal(result.exitCode, 1);
});

test("a regression away from the accepted shape does not match its acceptance", () => {
  // The shape is in the key for this reason. Keyed on module::builder alone, a
  // site that dropped its conditional budget entirely matched the entry that
  // excused the conditional, and the gate excused a strictly worse shape than
  // anyone agreed to. The accepted shape here is `nullable`; what is left after
  // the property is deleted is `unprovable`, and the point is that it is a
  // DIFFERENT key rather than which word it is.
  const result = checkPlaneWork({
    read: planted("local-plane.ts", (source) =>
      source.replace(
        "            rowBudget: binding.mode === \"loopback\" ? null : SESSION_OUTCOME_MAX_ROWS,\n",
        "",
      ),
    ),
  });
  assert.deepEqual(keysOf(result), [
    "unbounded-read::local-plane.ts::buildLocalSessionOutcome::unprovable",
  ]);
  assert.equal(result.exitCode, 1);
});

test("rule 1 is not satisfied by sitting inside serveProjection's argument list", () => {
  // Arguments one to four are evaluated on the request thread before
  // serveProjection is entered. Only the function literals defer anything.
  const result = checkPlaneWork({
    read: planted("local-plane.ts", (source) =>
      source.replace(
        '    { rangeDays, archivedRepoIds: [...archivedRepoIds].sort(), merges, ...days },',
        '    buildLocalOverview({ ...directoryOption, nowMs: 0, rangeDays, archivedRepoIds }),',
      ),
    ),
  });
  assert.ok(
    keysOf(result).includes("inline-fold::local-plane.ts::buildLocalOverview"),
    `a fold in argument position must be reported, got ${JSON.stringify(keysOf(result))}`,
  );
  assert.equal(result.exitCode, 1);
});

test("rule 1 is not satisfied by calling the fold where the inline fallback belongs", () => {
  const result = checkPlaneWork({
    read: planted("local-plane.ts", (source) =>
      source.replace(/\(nowMs\) =>\s+buildLocalOverview\(/, "buildLocalOverview("),
    ),
  });
  assert.deepEqual(keysOf(result), ["inline-fold::local-plane.ts::buildLocalOverview"]);
  assert.equal(result.exitCode, 1);
});

test("rule 1 follows a namespace import into the builder module", () => {
  const result = checkPlaneWork({
    read: planted("local-plane.ts", (source) =>
      source
        .replace(
          'import {\n  buildLocalDeveloperModel,',
          'import * as projection from "./local-projection.ts";\nimport {\n  buildLocalDeveloperModel,',
        )
        .replace(
          "    case \"/settings\":",
          "    case \"/smuggled\":\n      sendJson(binding, res, 200, projection.buildLocalOverview({ nowMs: 0, rangeDays: 90 }));\n      return;\n\n    case \"/settings\":",
        ),
    ),
  });
  assert.ok(
    keysOf(result).includes("inline-fold::local-plane.ts::buildLocalOverview"),
    `a namespace-imported fold must be reported, got ${JSON.stringify(keysOf(result))}`,
  );
  assert.equal(result.exitCode, 1);
});

test("rule 3 fails a guard that is taken and never released", () => {
  // A run-once latch: the tick fires, takes the flag, and every later tick
  // returns immediately for the life of the process. Strictly worse than the
  // overlap the guard was added to prevent, and invisible in a two-line diff.
  const result = checkPlaneWork({
    read: planted("daemon.ts", (source) =>
      source.replace(
        "          .finally(() => {\n            syncingCaptureSettings = false;\n          });",
        ";",
      ),
    ),
  });
  assert.deepEqual(keysOf(result), ["latched-tick::SETTINGS_SYNC_MS"]);
  assert.equal(result.exitCode, 1);
});

test("rule 3 fails when recurring work escapes managedInterval entirely", () => {
  const result = checkPlaneWork({
    read: planted("daemon.ts", (source) =>
      source.replace(
        "    managedInterval(() => void flush(), COMPACT_SYNC_MS);",
        "    setInterval(() => void flush(), COMPACT_SYNC_MS);",
      ),
    ),
  });
  assert.ok(
    result.problems.some((problem) => problem.includes("setInterval")),
    `a bare setInterval must be a problem, got ${JSON.stringify(result.problems)}`,
  );
  assert.equal(result.exitCode, 1);
});

test("the reach floor fails when the walk stops applying the rules to a module", () => {
  // The floor counts builder call SITES, not files opened. Keyed on files, it
  // could not detect the blindness it exists for: the entry modules were marked
  // reached before a single call was inspected.
  const result = checkPlaneWork({
    read: planted("local-private-queries.ts", (source) =>
      source.replaceAll("buildLocalPeriodFold", "someOtherFold"),
    ),
  });
  assert.ok(
    result.problems.some((problem) => problem.includes("local-private-queries.ts")),
    `a module that stopped being covered must be a problem, got ${JSON.stringify(result.problems)}`,
  );
  assert.equal(result.exitCode, 1);
});

test("rule 3 fails when a tick loses its re-entrancy guard", () => {
  const result = checkPlaneWork({
    read: planted("daemon.ts", (source) =>
      source.replace("        if (syncingCaptureSettings) return;\n", ""),
    ),
  });
  assert.deepEqual(keysOf(result), ["unguarded-tick::SETTINGS_SYNC_MS"]);
  assert.equal(result.exitCode, 1);
});

test("a tick nobody has classified fails, even when it is guarded", () => {
  const result = checkPlaneWork({ acceptanceDocument: { ticks: [] } });
  const unclassified = keysOf(result).filter((key) => key.startsWith("unclassified-tick::"));
  assert.equal(unclassified.length, 8, "all eight ticks should want a classification");
  assert.equal(result.exitCode, 1);
});

test("a classification for a tick the daemon no longer schedules is stale", () => {
  const result = checkPlaneWork({
    acceptanceDocument: {
      ticks: [{ key: "A_TICK_THAT_WAS_DELETED_MS", timeBudget: "not-needed", why: "gone" }],
    },
  });
  assert.ok(
    result.problems.some((problem) => problem.includes("A_TICK_THAT_WAS_DELETED_MS")),
    "a stale tick classification must be a problem, not a silently ignored row",
  );
  assert.equal(result.exitCode, 1);
});

test("derives the window and budget classification from the builder module itself", () => {
  const builders = builderSet(
    readFileSync(resolve(SOURCE_ROOT, "local-projection.ts"), "utf8"),
  );
  // `rangeDays` reaches these only through the named `LocalOverviewOptions` and
  // `LocalDeveloperModelOptions`, so a classifier that does not follow a type
  // reference reports every one of them as unwindowed.
  assert.equal(builders.get("buildLocalOverviewProjectionOn").windowed, true);
  assert.equal(builders.get("buildLocalDeveloperModel").windowed, true);
  assert.equal(builders.get("buildLocalPeriodFold").windowed, true);
  // `rowBudget` is written inline as an intersection on these.
  assert.equal(builders.get("buildLocalReplay").budgeted, true);
  assert.equal(builders.get("buildLocalLive").budgeted, true);
  // And a builder that is neither is not this gate's business.
  assert.equal(builders.get("buildLocalSessionSummary").windowed, false);
  assert.equal(builders.get("buildLocalSessionSummary").budgeted, false);
});

test("sees the guard through the nested async shape three ticks are written in", () => {
  const { ticks, problems } = daemonTicks(
    readFileSync(resolve(SOURCE_ROOT, "daemon.ts"), "utf8"),
  );
  assert.deepEqual(problems, []);
  const guarded = Object.fromEntries(ticks.map((tick) => [tick.key, tick.guard]));
  // These four are `() => void (async () => { ... })()`.
  assert.equal(guarded.MOMENTUM_SWEEP_MS, "guarded");
  assert.equal(guarded.INTERVENTION_SWEEP_MS, "guarded");
  assert.equal(guarded.CODEX_POLL_MS, "guarded");
  assert.equal(guarded.RESOURCES_POLL_MS, "guarded");
  // This one is a plain arrow body whose release sits in a promise `.finally`.
  assert.equal(guarded.SETTINGS_SYNC_MS, "guarded");
});

test("staleDeclarations names only the classifications with no live tick", () => {
  const ticks = [{ key: "LIVE_MS", line: 1, guard: "guarded", guarded: true }];
  const declared = [
    { key: "LIVE_MS", timeBudget: "not-needed", why: "here" },
    { key: "DEAD_MS", timeBudget: "not-needed", why: "gone" },
  ];
  assert.deepEqual(
    staleDeclarations(ticks, declared).map((tick) => tick.key),
    ["DEAD_MS"],
  );
});

/* -------------------------------------------------------------------------- */
/* Rule 4                                                                      */
/* -------------------------------------------------------------------------- */

// Planted into the real source first, like the rules above. The small trees after that
// are for the forms an import, a spawn and a function can take: the collector has few of
// them today, and the rule has to know the others on the day somebody writes one.

const ACCEPTANCE = JSON.parse(readFileSync(resolve(REPO_ROOT, ACCEPTANCE_PATH), "utf8"));

/** `git/runner.ts`, a module daemon.ts has to reach, with one more function in it. */
const withStall = planted(
  "git/runner.ts",
  (source) =>
    `import { spawnSync as stall } from "node:child_process";\n${source}\nexport const hold = () => stall("ls");\n`,
);
const STALL = {
  key: "git/runner.ts::hold",
  tools: "ls",
  bound: "none",
  why: "a test",
  falsifiedWhen: "never",
};
const declaring = (...syncSpawns) => ({ ...ACCEPTANCE, syncSpawns });

test("rule 4 fails when a module that daemon.ts reaches spawns in a function nobody declared", () => {
  const result = checkPlaneWork({ read: withStall });
  assert.deepEqual(keysOf(result), ["undeclared-spawn::git/runner.ts::hold"]);
  const [{ detail }] = result.reconciliation.undeclared;
  assert.match(detail, /^git\/runner\.ts:\d+ uses spawnSync in hold\b/);
  assert.match(detail, /runCapture/, "the message has to say what to do instead");
  assert.match(detail, /syncSpawns/, "and where to declare it");
  assert.match(detail, /tools .* bound, why .* falsify that$/, "with every field that the table asks for");
  assert.equal(result.exitCode, 1);
});

test("rule 4 finds a spawn in the real source by each form it can be planted in", () => {
  const result = checkPlaneWork({
    read: planted(
      "git/runner.ts",
      (source) => `import * as whole from "node:child_process";
import { createRequire } from "node:module";
${source}
const run = spawnSync;
export function byCall() { return spawnSync("ls"); }
export function byAlias() { return run("ls"); }
export function byNamespace() { return whole.execFileSync("ls"); }
export function byDefault(spawn: typeof spawnSync = spawnSync) { return spawn("ls"); }
export function byRequire() { return createRequire(import.meta.url)("child_process").execSync("ls"); }
`,
    ),
  });
  assert.deepEqual(
    keysOf(result),
    ["(module)", "byAlias", "byCall", "byDefault", "byNamespace", "byRequire"].map(
      (name) => `undeclared-spawn::git/runner.ts::${name}`,
    ),
  );
});

test("a declared spawn passes, and one that is gone is stale", () => {
  const declared = declaring(...ACCEPTANCE.syncSpawns, STALL);
  assert.equal(checkPlaneWork({ read: withStall, acceptanceDocument: declared }).exitCode, 0);

  const result = checkPlaneWork({ acceptanceDocument: declared });
  assert.deepEqual(keysOf(result), []);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /git\/runner\.ts::hold.*remove it/);
  assert.equal(result.exitCode, 1);
});

test("an acceptance file without a syncSpawns table fails", () => {
  const { syncSpawns, ...without } = ACCEPTANCE;
  assert.ok(Array.isArray(syncSpawns));
  const result = checkPlaneWork({ acceptanceDocument: without });
  assert.deepEqual(result.problems, [`${ACCEPTANCE_PATH} has no syncSpawns array`]);
  assert.equal(result.exitCode, 1);
});

test("a declaration has to say every part of itself, once", () => {
  const partial = Object.keys(STALL).flatMap((field) =>
    [undefined, "", " "].map((value) => ({ ...STALL, [field]: value })),
  );
  const result = checkPlaneWork({
    read: withStall,
    acceptanceDocument: declaring(...partial, ...ACCEPTANCE.syncSpawns, STALL, STALL),
  });
  assert.deepEqual(result.problems, [
    ...Object.keys(STALL).flatMap((field, index) =>
      [0, 1, 2].map(
        (value) => `${ACCEPTANCE_PATH} syncSpawns entry ${index * 3 + value} is missing ${field}`,
      ),
    ),
    `${ACCEPTANCE_PATH} syncSpawns declares ${STALL.key} twice; keep one`,
  ]);
  assert.equal(result.exitCode, 1);
});

test("rule 4 fails when the walk from daemon.ts stops reaching a module it must reach", () => {
  // git.ts only hands the git layer on. Written as types, its re-exports load nothing, and
  // the spawns behind them would leave the rule's sight as if somebody had removed them.
  const result = checkPlaneWork({
    read: planted("git.ts", (source) => source.replaceAll("export {", "export type {")),
  });
  assert.ok(
    result.problems.some((problem) => /no longer reaches git\/runner\.ts/.test(problem)),
    `a walk that went blind must be a problem, got ${JSON.stringify(result.problems)}`,
  );
  assert.equal(result.exitCode, 1);
});

test("the report counts the modules that daemon.ts reaches and the spawns in them", () => {
  const { spawns } = checkPlaneWork();
  const report = formatPlaneWork(checkPlaneWork({ read: withStall }));
  const functions = new Set(spawns.uses.map((use) => use.key)).size;
  assert.ok(
    report.includes(
      `Synchronous spawns: ${spawns.uses.length + 1} uses in ${functions + 1} functions, in the ${spawns.reached.size} modules that daemon.ts reaches.`,
    ),
    report,
  );
});

const trees = [];
after(() => {
  for (const tree of trees) rmSync(tree, { recursive: true, force: true });
});

/** What rule 4 sees in a small tree of modules, which has no floor unless it is asked for. */
function spawnsIn(files, options = { floor: [] }) {
  const sourceRoot = mkdtempSync(join(tmpdir(), "seorak-plane-work-"));
  trees.push(sourceRoot);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(sourceRoot, name)), { recursive: true });
    writeFileSync(join(sourceRoot, name), text);
  }
  const { uses, problems } = daemonSpawns({ sourceRoot, ...options });
  return { keys: [...new Set(uses.map((use) => use.key))].sort(), uses, problems };
}

/** The functions that rule 4 names for one module, which daemon.ts imports. */
function functionsIn(text) {
  const { keys, problems } = spawnsIn({ "daemon.ts": 'import "./a.ts";', "a.ts": text });
  assert.deepEqual(problems, [], text);
  return keys.map((key) => key.replace(/^a\.ts::/, ""));
}

const LISTER = `import { spawnSync } from "node:child_process";
export type Listing = string;
export const list = () => spawnSync("ls");
export default list;
`;

test("the walk follows every import and re-export that loads a module", () => {
  for (const load of [
    'import { list } from "./a.ts";',
    'import list from "./a.ts";',
    'import * as a from "./a.ts";',
    'import "./a.ts";',
    'export { list } from "./a.ts";',
    'export * from "./a.ts";',
    'export * as a from "./a.ts";',
    'const later = async () => (await import("./a.ts")).list();',
    "const later = () => import(`./a.ts`);",
    // Node takes the names out and loads the module all the same, and a daemon that is
    // started from a checkout runs that way.
    'import { type Listing } from "./a.ts";',
    'export { type Listing } from "./a.ts";',
  ]) {
    const { keys, problems } = spawnsIn({ "daemon.ts": load, "a.ts": LISTER });
    assert.ok(keys.includes("a.ts::list"), `${load} was not followed`);
    assert.deepEqual(problems, [], load);
  }
});

test("the walk does not follow what is only a type", () => {
  for (const load of [
    'import type { Listing } from "./a.ts";',
    'import type list from "./a.ts";',
    'import type * as a from "./a.ts";',
    'export type { Listing } from "./a.ts";',
    'export type * from "./a.ts";',
    'let listing: import("./a.ts").Listing;',
  ]) {
    assert.deepEqual(spawnsIn({ "daemon.ts": load, "a.ts": LISTER }).keys, [], load);
  }
});

test("the walk goes through any number of facades, and round a ring of imports once", () => {
  const { keys } = spawnsIn({
    "daemon.ts": 'import { list } from "./all.ts";',
    "all.ts": 'export * from "./some/index.ts";',
    "some/index.ts": 'export { list } from "./a.ts";\nimport "../all.ts";',
    "some/a.ts": LISTER,
    "elsewhere.ts": LISTER,
  });
  assert.deepEqual(keys, ["some/a.ts::list"]);
});

test("an import the walk cannot follow is a problem, where daemon.ts reaches it", () => {
  const unfollowed = (load) =>
    spawnsIn({ "daemon.ts": 'import "./a.ts";', "a.ts": `\n${load}`, "b.ts": "import(name);" })
      .problems;
  for (const load of ["import(name);", "import(`./${name}.ts`);", 'import("./" + name);']) {
    const problems = unfollowed(load);
    assert.equal(problems.length, 1, load);
    assert.match(problems[0], /^a\.ts:2 .*not a literal/);
  }
  // Node loads b.js, whatever stands in the b.ts beside it.
  for (const specifier of ["./gone.ts", "./b.js", "./b", "#inner", "/tmp/a.ts", "file:///tmp/a.ts"]) {
    const problems = unfollowed(`import "${specifier}";`);
    assert.equal(problems.length, 1, specifier);
    assert.ok(problems[0].startsWith(`a.ts:2 loads ${specifier}, `), problems[0]);
  }
  for (const load of [
    'import "fs/promises";',
    'import "node:fs";',
    'import "@seorak/types/event-validation";',
    'import table from "./table.json" with { type: "json" };',
  ]) {
    assert.deepEqual(unfollowed(load), [], load);
  }
});

test("rule 4 counts every way a function can use one of the three", () => {
  const named = 'import { execFileSync, execSync, spawnSync } from "node:child_process";\n';
  const whole = 'import * as cp from "node:child_process";\n';
  for (const text of [
    `${named}function run() { spawnSync("ls"); }`,
    `${named}function run() { return execFileSync("ls"); }`,
    `${named}function run() { return execSync("ls").toString(); }`,
    `${named}function run(spawn = spawnSync) { spawn("ls"); }`,
    `${named}function run({ spawn = spawnSync } = {}) { spawn("ls"); }`,
    `${named}function run(deps = { spawn: spawnSync }) { deps.spawn("ls"); }`,
    `${named}function run() { attempt(spawnSync, "ls"); }`,
    `${named}function run() { return spawnSync; }`,
    `${named}function run() { let go; go = spawnSync; }`,
    `${named}function run() { return [spawnSync]; }`,
    `${named}function run() { return { go: spawnSync }; }`,
    `${named}function run() { return { spawnSync }; }`,
    `${named}function run() { return (options.spawn ?? spawnSync)("ls"); }`,
    `${named}function run() { return (spawnSync ?? options.spawn)("ls"); }`,
    `${named}function run() { return (spawnSync as Runner)("ls"); }`,
    `${named}function run() { return spawnSync.bind(null, "ls"); }`,
    `${named}function run() { return class extends toolsWith(spawnSync) {}; }`,
    `${named}function run() { const go = spawnSync; go("ls"); }`,
    'import { spawnSync as go } from "child_process";\nfunction run() { go("ls"); }',
    'import cp from "node:child_process";\nfunction run() { cp.spawnSync("ls"); }',
    'import { default as cp } from "child_process";\nfunction run() { cp.spawnSync("ls"); }',
    `${whole}function run() { cp.spawnSync("ls"); }`,
    `${whole}function run() { cp["spawnSync"]("ls"); }`,
    `${whole}function run() { cp.default.spawnSync("ls"); }`,
    `${whole}function run() { return cp?.execSync; }`,
    `${whole}function run() { const { spawnSync } = cp; }`,
    `${whole}function run() { const { default: { spawnSync: go } } = cp; }`,
    `${whole}function run() { const { execSync: go } = cp; }`,
    `${whole}function run({ spawnSync } = cp) {}`,
    `${whole}function run() { const { spawn, ...rest } = cp; rest.spawnSync("ls"); }`,
    // Whatever it is that these take, it can be one of the three.
    `${whole}function run() { cp[name]("ls"); }`,
    `${whole}function run() { const { [name]: go } = cp; go("ls"); }`,
    `${whole}function run() { cp[name].call(null, "ls"); }`,
    `${whole}function run() { (cp[name] as Runner).bind(null, "ls")(); }`,
    `${whole}function run() { const go = cp[name]; go.apply(null, ["ls"]); }`,
    `${whole}function run() { const { [name]: go } = cp; go.call(null, "ls"); }`,
    `${whole}function run() { attempt(cp); }`,
    `${whole}function run() { return { ...cp }; }`,
    `${whole}function run(child = cp) { child.spawnSync("ls"); }`,
    'function run() { require("child_process").spawnSync("ls"); }',
    'function run() { module.require("child_process").spawnSync("ls"); }',
    'function run() { Module._load("child_process").spawnSync("ls"); }',
    'function run() { process.getBuiltinModule("node:child_process").spawnSync("ls"); }',
    'function run() { const { spawnSync } = require("node:child_process"); }',
    'function run() { const cp = createRequire(import.meta.url)("node:child_process"); cp.execSync("ls"); }',
    'async function run() { (await import("node:child_process")).execSync("ls"); }',
    'async function run() { const { execSync } = await import("node:child_process"); }',
    'function run() { return import("node:child_process").then((cp) => cp.execSync("ls")); }',
    // A call that is given the word stands for the module, and its other arguments are read.
    `${named}function run() { log("child_process", spawnSync("ls")); }`,
    `${named}function run() { const { status } = timed("child_process", () => spawnSync("ls")); }`,
    `${named}function run() { return typeof timed("child_process", spawnSync("ls")); }`,
    `${named}function run() { timed("child_process", spawnSync("ls")).default = fake; }`,
    `${whole}function run() { return typeof cp[cp.spawnSync("ls")]; }`,
  ]) {
    assert.deepEqual(functionsIn(text), ["run"], text);
  }
});

test("rule 4 is quiet about a name that is not one of the three where it stands", () => {
  const named = 'import { spawnSync } from "node:child_process";\n';
  const whole = 'import * as cp from "node:child_process";\n';
  for (const text of [
    `${named}// spawnSync("ls")\nconst text = "spawnSync";`,
    `${named}type Spawn = typeof spawnSync;`,
    `${named}function run(spawn: typeof spawnSync) { spawn("ls"); }`,
    `${named}const has = typeof spawnSync === "function";`,
    'import type { spawnSync } from "node:child_process";\nlet spawn: typeof spawnSync;',
    'import { spawn, type SpawnSyncReturns } from "node:child_process";\nspawn("ls");',
    `${named}function run(spawnSync: Runner) { spawnSync("ls"); }`,
    `${named}function run() { const spawnSync = fake; spawnSync("ls"); }`,
    `${named}function run() { function spawnSync() {} spawnSync(); }`,
    `${named}for (const spawnSync of fakes) spawnSync("ls");`,
    'import { spawn } from "node:child_process";\nfunction spawnSync() {}\nspawnSync();',
    'import { spawnSync } from "cross-spawn";\nspawnSync("ls"); // not child_process',
    `${named}tools.spawnSync("ls");\nconst fakes = { spawnSync: fake };`,
    `${named}class Tools { spawnSync() { this.spawnSync(); } }`,
    `${whole}cp.spawn("ls");\ncp["exec"]("ls");\nconst { spawn, execFile } = cp;`,
    'const cp = require("node:child_process");\ncp.spawn("ls");',
    'const { spawn } = await import("node:child_process");\nspawn("ls");',
    `${whole}cp;`,
    `${whole}function run({ spawn } = cp) { spawn("ls"); }`,
    `${whole}const { default: inner } = cp;\ninner.spawn("ls");`,
    `${whole}const has = typeof cp[name] === "function";`,
    `${named}let a = b, b = a;\na("ls"); // two names that stand for each other`,
    // A method that is given the word, and is none of the three that load a module.
    'function names(text) { return text.includes("child_process"); }',
    'if (loaded.has("node:child_process")) report();',
    'report(import.meta.resolve("node:child_process"));',
  ]) {
    assert.deepEqual(functionsIn(text), [], text);
  }
});

test("a re-export is a use at the top of its module, and whoever imports the name has one too", () => {
  const run = 'import { go } from "./a.ts";\nexport function run() { go("ls"); }';
  for (const [facade, use = run] of [
    ['export { spawnSync as go } from "node:child_process";'],
    ['import { spawnSync } from "node:child_process";\nexport { spawnSync as go };'],
    ['import { spawnSync } from "node:child_process";\nexport const go = spawnSync;'],
    ['import { spawnSync } from "node:child_process";\nexport default spawnSync;', run.replace("{ go }", "go")],
    ['export * from "node:child_process";', run.replace("{ go }", "{ execSync as go }")],
    ['export * from "node:child_process";', 'import * as a from "./a.ts";\nexport function run() { a.execSync("ls"); }'],
    ['export const { spawnSync: go } = require("node:child_process");'],
    ['export * as cp from "node:child_process";', 'import { cp } from "./a.ts";\nexport function run() { cp.execSync("ls"); }'],
    ['export const cp = require("node:child_process");', 'import { cp } from "./a.ts";\nexport function run() { cp.execSync("ls"); }'],
  ]) {
    const { keys } = spawnsIn({
      "daemon.ts": 'export { run } from "./use.ts";',
      "use.ts": use.replace("./a.ts", "./all.ts"),
      "all.ts": 'export * from "./a.ts";\nexport { default } from "./a.ts";',
      "a.ts": facade,
    });
    assert.ok(keys.includes("a.ts::(module)"), `${facade} is a use itself`);
    assert.ok(keys.includes("use.ts::run"), `${use} was not seen through ${facade}`);
  }
  assert.deepEqual(functionsIn('export type { spawnSync } from "node:child_process";'), []);
  assert.deepEqual(functionsIn('export { spawn, type spawnSync } from "node:child_process";'), []);
  assert.deepEqual(
    functionsIn('import type { spawnSync } from "node:child_process";\nexport { spawnSync };'),
    [],
  );
  // `export *` leaves the default export behind.
  const { keys } = spawnsIn({
    "daemon.ts": 'export * from "./a.ts";',
    "a.ts": 'import { spawnSync } from "node:child_process";\nexport default spawnSync;',
  });
  assert.deepEqual(keys, ["a.ts::(module)"]);
});

test("a use belongs to the nearest function around it that has a name", () => {
  const spawn = 'import { spawnSync } from "node:child_process";\n';
  for (const [text, ...names] of [
    ['spawnSync("ls");', "(module)"],
    ['setTimeout(() => spawnSync("ls"), 1);', "(module)"],
    ["const go = spawnSync;", "(module)"],
    ['const go = spawnSync;\nfunction run() { go("ls"); }', "(module)", "run"],
    ['const go = spawnSync satisfies Runner;\nfunction run() { go("ls"); }', "(module)", "run"],
    ['const go = spawnSync!;\nfunction run() { go("ls"); }', "(module)", "run"],
    ["let go = spawnSync;\nfunction run() { go = spawnSync; }", "(module)", "run"],
    ["let go = spawnSync;\nfunction reset() { go = fake; }", "(module)"],
    ['const run = () => spawnSync("ls");', "run"],
    ['const run = (async () => { spawnSync("ls"); }) as Runner;', "run"],
    ['const run = function () { spawnSync("ls"); };', "run"],
    ['setTimeout(function later() { spawnSync("ls"); }, 1);', "later"],
    ['once(load("child_process", function later() { spawnSync("ls"); }));', "(module)", "later"],
    ['export default function () { spawnSync("ls"); }', "default"],
    ['export default () => spawnSync("ls");', "default"],
    ['function run() { files.map((file) => spawnSync("ls", [file])); }', "run"],
    ['function run() { const each = () => spawnSync("ls"); }', "each"],
    ['const tools = { run() { spawnSync("ls"); } };', "run"],
    ['const tools = { run: () => spawnSync("ls") };', "run"],
    ['const tools = { "run-it": () => spawnSync("ls") };', "run-it"],
    ['const tools = { [name]() { spawnSync("ls"); } };', "[name]"],
    ['class Tools { run() { spawnSync("ls"); } }', "Tools.run"],
    ['class Tools { static run() { spawnSync("ls"); } }', "Tools.run"],
    ['class Tools { #run() { spawnSync("ls"); } }', "Tools.#run"],
    ['class Tools { get list() { return spawnSync("ls"); } }', "Tools.list"],
    ["class Tools { constructor(spawn = spawnSync) {} }", "Tools.constructor"],
    ["class Tools { spawn = spawnSync; }", "Tools.spawn"],
    ['class Tools { run = () => spawnSync("ls"); }', "Tools.run"],
    ['const Tools = class { run() { spawnSync("ls"); } };', "Tools.run"],
    ['register(class { run() { spawnSync("ls"); } });', "(class).run"],
  ]) {
    assert.deepEqual(functionsIn(`${spawn}${text}`), names, text);
  }
});

test("two uses in one function are one key, which has no line in it", () => {
  const { uses } = spawnsIn({
    "daemon.ts": `import { execSync, spawnSync } from "node:child_process";
function run() {
  (spawnSync as Runner)("ls");
  execSync("ls");
}`,
  });
  assert.deepEqual(uses, [
    { key: "daemon.ts::run", module: "daemon.ts", function: "run", line: 3, names: ["spawnSync"] },
    { key: "daemon.ts::run", module: "daemon.ts", function: "run", line: 4, names: ["execSync"] },
  ]);
});

test("the message of an undeclared spawn has every line, every name and the way from daemon.ts", () => {
  const { reconciliation } = checkPlaneWork({
    read: planted(
      "git/runner.ts",
      (source) => `import { execSync, spawnSync as stall } from "node:child_process";
${source}
export function hold() {
  stall("ls");
  execSync("ls");
}
`,
    ),
  });
  assert.match(
    reconciliation.undeclared[0].detail,
    /^git\/runner\.ts:\d+, \d+ uses spawnSync, execSync in hold, .*\(git\/runner\.ts <- .* <- daemon\.ts\)/,
  );
});

test("a second function of the same name is a problem, because one key cannot declare both", () => {
  const spawn = 'import { spawnSync } from "node:child_process";\n';
  const alike = (text) => spawnsIn({ "daemon.ts": `${spawn}${text}` }).problems;
  for (const [text, lines] of [
    ['function run() { spawnSync("ls"); }\nconst tools = { run() { spawnSync("rm"); } };', "2, 3"],
    ['const a = { run() { spawnSync("ls"); } }, b = { run() { spawnSync("rm"); } };', "2"],
  ]) {
    const problems = alike(text);
    assert.equal(problems.length, 1, text);
    assert.ok(problems[0].startsWith(`daemon.ts:${lines} use `), problems[0]);
    assert.match(problems[0], /all called run, .* daemon\.ts::run /);
  }
  // The top of a module is one place, whatever is written there without a name.
  assert.deepEqual(alike('once(() => spawnSync("ls"));\nonce(() => spawnSync("rm"));'), []);
});

test("the floor of rule 4 has a module from each side of the daemon", () => {
  const { problems } = spawnsIn({ "daemon.ts": "" }, {});
  assert.deepEqual(
    problems.map((problem) => /no longer reaches (\S+)/.exec(problem)?.[1]),
    ["git/runner.ts", "local-readings/cli-verify.ts", "machine-observer.ts"],
  );
});
