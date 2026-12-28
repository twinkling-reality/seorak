import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildSignalBody,
  buildSignalNarrative,
  parseSignalBody,
  SIGNAL_IDS,
  type SignalBodyContext,
} from "../src/notification-catalog.ts";

/** At least one context per signal, including every optional-field branch. */
const CONTEXTS: SignalBodyContext[] = [
  { signalId: "cost_spike", costUsd: 7.97, capUsd: 5 },
  { signalId: "cost_spike", costUsd: 1234.5, capUsd: 1000 },
  { signalId: "high_burn_rate", burnRateUsdPerMin: 0.64, elapsedMinutes: 24 },
  { signalId: "high_burn_rate", burnRateUsdPerMin: 0.5, elapsedMinutes: 0 },
  { signalId: "cost_spike", costUsd: 7.97, capUsd: 5, isPartial: true },
  { signalId: "high_burn_rate", burnRateUsdPerMin: 0.64, elapsedMinutes: 24, isPartial: true },
  { signalId: "high_burn_rate", burnRateUsdPerMin: 0.5, elapsedMinutes: 0, isPartial: true },
  { signalId: "session_ended", durationMinutes: 12, costUsd: 0.62, commits: 1, isPartial: true },
  { signalId: "long_session", elapsedMinutes: 63 },
  { signalId: "stuck_loop", tool: "Bash", count: 3, failing: true },
  { signalId: "stuck_loop", tool: "Read", count: 5, failing: false },
  { signalId: "stuck_loop", tool: "Edit file", count: 4, failing: true },
  { signalId: "stuck_loop", tool: "Bash", count: 1, failing: true },
  { signalId: "stuck_loop", tool: "Read", count: 1, failing: false },
  { signalId: "went_cold", silentMinutes: 14 },
  { signalId: "full_machine", command: "python3:unittest", commandCores: 8.2, load1m: 68, cpuCores: 18 },
  { signalId: "full_machine", command: "chrome-headless", commandCores: 4, load1m: 68.5, cpuCores: 18 },
  { signalId: "full_machine", command: "node:vitest", commandCores: 2.5, load1m: 30, cpuCores: 12 },
  { signalId: "full_machine", command: "cargo", commandCores: 3, load1m: 14, cpuCores: 8 },
  { signalId: "machine_memory", trigger: "memory_pressure_critical", availableGiB: 2.4 },
  {
    signalId: "machine_memory",
    trigger: "memory_pressure_critical",
    availableGiB: 1.8,
    idleSessions: 2,
    idleHeldGiB: 3.6,
  },
  {
    signalId: "machine_memory",
    trigger: "memory_below_reserve",
    availableGiB: 3.1,
    reserveGiB: 4,
    belowReserve: true,
  },
  {
    signalId: "machine_memory",
    trigger: "memory_below_reserve",
    availableGiB: 4.5,
    reserveGiB: 4,
    belowReserve: false,
    idleSessions: 1,
    idleHeldGiB: 2.2,
  },
  {
    signalId: "machine_memory",
    trigger: "swap_growing",
    swapGrowthMiBPerMin: 340,
    availableGiB: 6.2,
  },
  {
    signalId: "machine_memory",
    trigger: "swap_high",
    swapUsedPercent: 68,
    availableGiB: 5.5,
    idleSessions: 3,
    idleHeldGiB: 4.8,
  },
  { signalId: "file_collision", sessionCount: 2, fileLabel: "auth.ts" },
  { signalId: "file_collision", sessionCount: 3 },
  { signalId: "stale_verification", unverifiedEdits: 1 },
  { signalId: "stale_verification", unverifiedEdits: 4 },
  { signalId: "stale_verification", unverifiedEdits: 1, checkKind: "test" },
  { signalId: "stale_verification", unverifiedEdits: 2, checkKind: "typecheck" },
  { signalId: "stale_verification", unverifiedEdits: 3, failureOpen: true },
  { signalId: "stale_verification", unverifiedEdits: 1, failureOpen: true, openFailures: ["lint"] },
  { signalId: "stale_verification", unverifiedEdits: 2, failureOpen: true, openFailures: ["test", "lint"] },
  {
    signalId: "stale_verification",
    unverifiedEdits: 2,
    failureOpen: true,
    openFailures: ["test", "build", "typecheck", "lint"],
  },
  { signalId: "session_ended", durationMinutes: 42, costUsd: 3.1, linesAdded: 120, commits: 1 },
  { signalId: "session_ended", durationMinutes: 42, costUsd: 3.1, commits: 2 },
  { signalId: "session_ended", durationMinutes: 42, costUsd: null },
  { signalId: "session_ended", durationMinutes: 8, costUsd: null, linesAdded: 0, commits: 0 },
  { signalId: "daily_cost_cap", totalUsd: 22, capUsd: 20 },
  { signalId: "first_error", tool: "Bash" },
  {
    signalId: "project_spend_share",
    sharePercent: 78,
    projectUsd: 15.6,
    totalUsd: 20,
    thresholdPercent: 70,
  },
  {
    signalId: "token_budget",
    totalKTokens: 620,
    budgetKTokens: 500,
  },
  { signalId: "token_budget", totalKTokens: 620, budgetKTokens: 500, isPartial: true },
  {
    signalId: "account_quota_high",
    accountLabel: "Claude 20x #1",
    window: "5h",
    usedPercent: 88,
    thresholdPercent: 85,
  },
  {
    signalId: "account_quota_high",
    accountLabel: "Codex Work",
    window: "7d",
    usedPercent: 96,
    thresholdPercent: 95,
    siblingLabel: "Codex Default",
    siblingRemainingPercent: 72,
    siblingWindow: "5h",
  },
  {
    signalId: "account_quota_reset",
    accountLabel: "Claude 20x #1",
    window: "5h",
    usedPercent: 4,
  },
  {
    signalId: "account_quota_reset",
    accountLabel: "Claude Code #2",
    window: "5h",
    usedPercent: 0,
    highSiblingLabel: "Claude Code Default",
    highSiblingUsedPercent: 91,
    highSiblingWindow: "5h",
  },
  { signalId: "account_quota_reset", accountLabel: "Codex Work", window: "7d" },
  {
    signalId: "account_quota_reset",
    accountLabel: "Codex Work",
    window: "5h",
    highSiblingLabel: "Codex Default",
    highSiblingUsedPercent: 91,
    highSiblingWindow: "7d",
  },
];

/**
 * THE load-bearing test. The narrative voice needs the numbers a fire measured,
 * but a stored fire only kept its push sentence — so the numbers are read back
 * out of that sentence. That is only safe while build and parse agree, and this
 * is what makes them agree: edit a body string and this fails until you edit its
 * pattern too. Without it, a copy tweak would silently start returning null and
 * every fire would quietly fall back to the old stiff wording.
 */
test("every signal body round-trips: parse(build(ctx)) recovers exactly what fired", () => {
  for (const ctx of CONTEXTS) {
    const body = buildSignalBody(ctx);
    const parsed = parseSignalBody(body, ctx.signalId);
    assert.deepEqual(parsed, ctx, `round trip failed for ${ctx.signalId}: ${body}`);
  }
});

test("one call is told as once, in both voices", () => {
  const failed = { signalId: "stuck_loop", tool: "Bash", count: 1, failing: true } as const;
  assert.equal(buildSignalBody(failed), "Stuck retrying, failed Bash once.");
  assert.equal(buildSignalNarrative(failed), "looked stuck, with Bash failing once");
  const ran = { ...failed, failing: false };
  assert.equal(buildSignalBody(ran), "Looks like a loop, ran Bash once.");
  assert.equal(buildSignalNarrative(ran), "looked like it was looping, running Bash once");
  const twice = { ...failed, count: 2 };
  assert.equal(buildSignalBody(twice), "Stuck retrying, failed Bash 2 times in a row.");
  // A fire stored before keeps its sentence, and it still reads back.
  assert.deepEqual(
    parseSignalBody("Stuck retrying, failed Bash 1 times in a row.", "stuck_loop"),
    failed,
  );
});

test("tokens that are only a part are told as at least, in both voices", () => {
  const used = { signalId: "token_budget", totalKTokens: 620, budgetKTokens: 500, isPartial: true } as const;
  assert.equal(buildSignalBody(used), "Used at least 620k tokens so far, past your 500k token budget.");
  assert.equal(buildSignalNarrative(used), "used at least 620k tokens, past your 500k token budget");
});

test("a window that reset with no reading since is told without a figure, in both voices", () => {
  const reset = { signalId: "account_quota_reset", accountLabel: "Codex Work", window: "5h" } as const;
  assert.equal(buildSignalBody(reset), "Codex Work 5h window reset.");
  assert.equal(buildSignalNarrative(reset), "reset the 5h window for Codex Work");
});

test("every signal in the catalog is covered by a round-trip context", () => {
  const covered = new Set(CONTEXTS.map((c) => c.signalId));
  for (const id of SIGNAL_IDS) {
    assert.ok(covered.has(id), `signal "${id}" has no round-trip context`);
  }
});

test("edits that a passing check did not see read alike from a worker of either wording", () => {
  for (const checkKind of ["test", "build", "typecheck", "lint", undefined] as const) {
    for (const unverifiedEdits of [1, 2]) {
      const ctx: SignalBodyContext = { signalId: "stale_verification", unverifiedEdits, ...(checkKind ? { checkKind } : {}) };
      const [edits, check] = [unverifiedEdits === 1 ? "edit" : "edits", checkKind ?? "check"];
      const older = `Made ${unverifiedEdits} unverified ${edits} after the last passing ${check}.`;
      const body = `Made ${unverifiedEdits} ${edits} that the last passing ${check} did not see.`;
      assert.equal(buildSignalBody(ctx), body);
      assert.ok(body.length <= older.length);
      assert.deepEqual(parseSignalBody(body, "stale_verification"), ctx);
      assert.deepEqual(parseSignalBody(older, "stale_verification"), ctx);
      assert.equal(buildSignalNarrative(ctx), `made ${unverifiedEdits} ${edits} that its last passing ${check} did not see`);
    }
  }
  assert.equal(parseSignalBody("Made 1 edit and left a failed test open.", "stale_verification"), null);
  assert.equal(parseSignalBody("Made 1 unverified edit that the last passing test did not see.", "stale_verification"), null);
});

test("a body that does not match its signal parses to null, never a guessed number", () => {
  assert.equal(parseSignalBody("Some older copy we no longer emit.", "went_cold"), null);
  assert.equal(parseSignalBody("", "cost_spike"), null);
  for (const kinds of ["testlint", "test and ", "test, "]) {
    const body = `Made 1 unverified edit and left a failed ${kinds} open.`;
    assert.equal(parseSignalBody(body, "stale_verification"), null, body);
  }
  // A body from the WRONG signal must not be coerced into this one's shape.
  assert.equal(
    parseSignalBody(buildSignalBody({ signalId: "long_session", elapsedMinutes: 9 }), "went_cold"),
    null,
  );
});

// ── The narrative voice ─────────────────────────────────────────────────────

test("the narrative clause reads like a person talking, not like a lock screen", () => {
  const clause = (ctx: SignalBodyContext) => buildSignalNarrative(ctx);

  assert.equal(
    clause({ signalId: "high_burn_rate", burnRateUsdPerMin: 0.64, elapsedMinutes: 24 }),
    "was burning about $0.64 a minute, and had been for 24 minutes",
  );
  assert.equal(
    clause({ signalId: "went_cold", silentMinutes: 14 }),
    "went quiet, with nothing happening for 14 minutes",
  );
  assert.equal(
    clause({ signalId: "cost_spike", costUsd: 7.97, capUsd: 5 }),
    "had run up about $7.97, past the $5.00 cap you set",
  );
  assert.equal(
    clause({ signalId: "stuck_loop", tool: "Bash", count: 3, failing: true }),
    "looked stuck, with Bash failing 3 times in a row",
  );
  assert.equal(
    clause({
      signalId: "full_machine",
      command: "python3:unittest",
      commandCores: 8.2,
      load1m: 68,
      cpuCores: 18,
    }),
    "started python3:unittest at 8.2 cores while about 68 threads were already running or waiting on an 18-core machine",
  );
});

test("a narrative clause is a subject-less past-tense clause, for every signal", () => {
  for (const ctx of CONTEXTS) {
    const clause = buildSignalNarrative(ctx);
    // Subject-less: a surface supplies "seorak" (or "your spend today"), so the
    // clause must not open with a capital or end its own sentence.
    assert.doesNotMatch(clause, /^[A-Z]/, `${ctx.signalId} clause starts a sentence: ${clause}`);
    assert.doesNotMatch(clause, /[.!?]$/, `${ctx.signalId} clause closes itself: ${clause}`);
    // The push voice's telegraphic tics must not leak into prose.
    assert.doesNotMatch(clause, /\/min\b/, `${ctx.signalId} keeps push shorthand: ${clause}`);
    assert.doesNotMatch(clause, /·|—/, `${ctx.signalId} uses a banned separator: ${clause}`);
  }
});

test("every dollar in the narrative voice stays hedged (it is an estimate, not a bill)", () => {
  for (const ctx of CONTEXTS) {
    const clause = buildSignalNarrative(ctx);
    if (!clause.includes("$")) continue;
    assert.match(
      clause,
      /about|estimated/i,
      `unhedged dollar in a narrative clause (reads as a bill): ${clause}`,
    );
  }
});
