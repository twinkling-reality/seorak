/**
 * One shared event fixture for the local read models.
 *
 * The collector re-implements the projection the worker also builds (ADR 001
 * puts local projections here, and CLAUDE.md's boundary forbids importing the
 * worker's). Duplication drifts, so both the parity test and the plane test read
 * THIS fixture rather than each inventing rows that happen to suit them.
 *
 * It deliberately exercises the shapes the honesty rules turn on: a priced
 * Claude session with per-model rows, an unpriced model, an errored call, a
 * verification pass and fail, edit rows with file and dir identity, a Codex
 * session whose money rides the cumulative `session.tokens` carrier, git
 * momentum and delta, and a matured line-survival check.
 *
 * Four shapes below exist because a UNIFORM fixture cannot tell two rules apart.
 * The repos sweep momentum over DIFFERENT `windowDays`, and the survival check
 * is RE-EMITTED for the same `(sessionId, rung)`. Both are real shapes the
 * product produces, and while the fixture was uniform in each the local plane
 * and the worker disagreed on four values with nothing failing.
 *
 * The other two arrived with the KV-fold pass, for the same reason. One session
 * STARTS BEFORE the window and works inside it, because `usage.totals.sessions`
 * windows by `lastEventAt` while a start-counting rule windows by `startedAt`,
 * and every session here used to satisfy both. One session is PRICEABLE BUT
 * ENTIRELY UNPRICED, because `usage.cost.costPartial` is about a session dropped
 * from the total, and the only unpriced model here used to sit beside priced ones
 * in a session the total still counted.
 */
import { createHash } from "node:crypto";
import type { AgentId, SessionEvent } from "@seorak/types";

export const FIXTURE_NOW = Date.parse("2026-08-02T12:00:00.000Z");

export const REPO_A = "a".repeat(64);
export const REPO_B = "b".repeat(64);
/** A THIRD project, so a per-repo cut is never a two-way split by accident. */
export const REPO_C = "9".repeat(64);
const FILE_ONE = "1".repeat(64);
const FILE_TWO = "2".repeat(64);
const FILE_THREE = "3".repeat(64);
const DIR_ONE = "d".repeat(64);
const DIR_TWO = "f".repeat(64);
const COMMIT_ONE = "c".repeat(64);
const COMMIT_TWO = "e".repeat(64);

/** Claude's per-call money, Codex's session-carrier money, and one model the
 *  price table has no row for. */
const PRICED_MODEL = "claude-opus-4-5";
const UNPRICED_MODEL = "totally-unknown-model-9";
/** An unpriceable model that burned NOTHING — the pricing-gap list must skip it. */
const ZERO_TOKEN_MODEL = "totally-unknown-model-0";

/** What a current claude-code collector declares. Written once so the sessions
 *  that need to differ from it differ VISIBLY rather than by omission. */
const CLAUDE_CAPABILITIES = {
  hasTokens: true,
  hasCacheTokens: true,
  cost: "estimated",
  toolResult: "both",
  endReason: true,
  duration: "measured",
  verification: "both",
  costScope: "call",
  usageWindow: "count",
} as const;

function at(dayOffset: number, hour: number, minute = 0): string {
  return new Date(
    FIXTURE_NOW - dayOffset * 24 * 60 * 60 * 1000 + (hour - 12) * 3_600_000 + minute * 60_000,
  ).toISOString();
}

/**
 * The complete fixture, oldest first. Day offsets are relative to
 * `FIXTURE_NOW`, so a 7-day window covers everything except the deliberately
 * out-of-window prior-window rows.
 */
export function localHistoryFixture(): SessionEvent[] {
  return [
    // ── prior window (8 days back): the delta pill's "previous" leg ─────────
    {
      kind: "session.start",
      eventId: "prior-start",
      sessionId: "prior-session",
      at: at(8, 10),
      repoId: REPO_A,
      repoLabel: "seorak",
      agent: "claude-code",
      agentVersion: "1.0.0",
    },
    {
      kind: "tool.call",
      eventId: "prior-call",
      sessionId: "prior-session",
      at: at(8, 10, 5),
      toolName: "Edit",
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheWriteTokens: 100,
      costUsd: 0,
      errored: false,
      linesAdded: 40,
      linesRemoved: 4,
      models: [
        {
          model: PRICED_MODEL,
          inputTokens: 1_000,
          outputTokens: 200,
          cacheReadTokens: 500,
          cacheWriteTokens: 100,
          costUsd: 0,
        },
      ],
    },
    {
      kind: "session.end",
      eventId: "prior-end",
      sessionId: "prior-session",
      at: at(8, 11),
      reason: "clear",
    },

    // ── MEASURELESS, in the prior window ────────────────────────────────────
    //
    // A session that opened and did nothing: `session.start`, `session.end`, no
    // call between them. The ordinary shape when an agent process boots and
    // exits without anyone typing, and on one real machine 93% of a day's
    // sessions had it. `usage.totals.sessions` counts sessions that MEASURED
    // something, so both engines must refuse this one.
    //
    // It sits in the PRIOR window on purpose. `sessionsDelta` has two legs, and
    // filtering only the current one does not half-fix the count: it compares a
    // measured window against a process-count baseline, which is a different
    // question rather than a smaller error. Without a measureless session on
    // this side, that mistake passes the gate.
    {
      kind: "session.start",
      eventId: "prior-measureless-start",
      sessionId: "prior-measureless-session",
      at: at(8, 13),
      repoId: REPO_A,
      repoLabel: "seorak",
      agent: "claude-code",
      agentVersion: "1.0.0",
      capabilities: { ...CLAUDE_CAPABILITIES },
    },
    {
      kind: "session.end",
      eventId: "prior-measureless-end",
      sessionId: "prior-measureless-session",
      at: at(8, 13, 1),
      reason: "other",
    },

    // ── STRADDLING the window start: begun before it, worked inside it ──────
    //
    // The shape a long-running session has whenever the picker lands mid-flight,
    // and the one every other session here fails to have. `usage.totals.sessions`
    // is "sessions currently held in KV within the window", which windows by
    // `lastEventAt`, so this session IS in that count while a rule counting
    // `session.start` rows misses it entirely. The same asymmetry decides
    // `tools.callStats.totalCalls`, whose contract is the sum of each resident
    // session's own `toolCallCount` — a cumulative figure that includes the
    // pre-window call below. Two rules, indistinguishable while every session
    // both started and worked inside the window.
    {
      kind: "session.start",
      eventId: "straddle-start",
      sessionId: "straddle-session",
      at: at(8, 12),
      repoId: REPO_C,
      repoLabel: "ridge",
      agent: "claude-code",
      agentVersion: "1.0.0",
      capabilities: { ...CLAUDE_CAPABILITIES },
    },
    {
      kind: "tool.call",
      eventId: "straddle-call-prior",
      sessionId: "straddle-session",
      at: at(8, 12, 30),
      toolName: "Edit",
      inputTokens: 300,
      outputTokens: 60,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      linesAdded: 12,
      linesRemoved: 3,
      models: [
        {
          model: PRICED_MODEL,
          inputTokens: 300,
          outputTokens: 60,
          cacheReadTokens: 200,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
      ],
    },

    // ── in window: priceable, and priced by nothing ─────────────────────────
    //
    // It declares `cost: 'estimated'` — it CAN price its work — and every model
    // it burned is missing from the price table, so it contributes no dollars at
    // all and the window total silently excludes it. That is what
    // `usage.cost.costPartial` is for. The unpriced model on `claude-session`
    // above cannot exercise it: that session had priced rows beside the unpriced
    // one, so the total still counted it and nothing was dropped.
    {
      kind: "session.start",
      eventId: "unpriced-start",
      sessionId: "unpriced-session",
      at: at(3, 8),
      repoId: REPO_A,
      repoLabel: "seorak",
      agent: "claude-code",
      agentVersion: "1.0.0",
      capabilities: { ...CLAUDE_CAPABILITIES },
    },
    {
      kind: "tool.call",
      eventId: "unpriced-call",
      sessionId: "unpriced-session",
      at: at(3, 8, 10),
      toolName: "Read",
      inputTokens: 400,
      outputTokens: 90,
      cacheReadTokens: 700,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      models: [
        {
          model: UNPRICED_MODEL,
          inputTokens: 400,
          outputTokens: 90,
          cacheReadTokens: 700,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
      ],
    },
    {
      kind: "session.end",
      eventId: "unpriced-end",
      sessionId: "unpriced-session",
      at: at(3, 8, 20),
      reason: "clear",
    },

    // ── the straddling session's in-window half, and its end ────────────────
    {
      kind: "tool.call",
      eventId: "straddle-call",
      sessionId: "straddle-session",
      at: at(3, 16),
      toolName: "Edit",
      inputTokens: 800,
      outputTokens: 150,
      cacheReadTokens: 1_200,
      cacheWriteTokens: 40,
      costUsd: 0,
      errored: false,
      linesAdded: 30,
      linesRemoved: 6,
      fileId: FILE_THREE,
      dirId: DIR_TWO,
      fileCategory: "source",
      fileLabel: "ridge-core.ts",
      dirLabel: "core",
      fileLanguage: "typescript",
      models: [
        {
          model: PRICED_MODEL,
          inputTokens: 800,
          outputTokens: 150,
          cacheReadTokens: 1_200,
          cacheWriteTokens: 40,
          costUsd: 0,
        },
      ],
    },
    {
      kind: "session.end",
      eventId: "straddle-end",
      sessionId: "straddle-session",
      at: at(3, 16, 30),
      // A SECOND reason, so the end-reason ring has more than one bucket and
      // "clear" carries a count above 1.
      reason: "resume",
    },

    // ── in window: a Claude session in repo A ───────────────────────────────
    {
      kind: "session.start",
      eventId: "claude-start",
      sessionId: "claude-session",
      at: at(2, 9),
      repoId: REPO_A,
      repoLabel: "seorak",
      agent: "claude-code",
      agentVersion: "1.0.0",
      capabilities: { ...CLAUDE_CAPABILITIES },
    },
    {
      kind: "session.prompt",
      eventId: "claude-prompt",
      sessionId: "claude-session",
      at: at(2, 9, 1),
    },
    {
      kind: "tool.call",
      eventId: "claude-edit-1",
      sessionId: "claude-session",
      at: at(2, 9, 2),
      toolName: "Edit",
      inputTokens: 2_000,
      outputTokens: 400,
      cacheReadTokens: 6_000,
      cacheWriteTokens: 300,
      costUsd: 0,
      errored: false,
      linesAdded: 120,
      linesRemoved: 15,
      fileId: FILE_ONE,
      dirId: DIR_ONE,
      fileCategory: "source",
      fileLabel: "local-plane.ts",
      dirLabel: "src",
      fileLanguage: "typescript",
      models: [
        {
          model: PRICED_MODEL,
          inputTokens: 2_000,
          outputTokens: 400,
          cacheReadTokens: 6_000,
          cacheWriteTokens: 300,
          costUsd: 0,
        },
      ],
    },
    {
      kind: "tool.call",
      eventId: "claude-edit-2",
      sessionId: "claude-session",
      at: at(2, 9, 3),
      toolName: "Edit",
      inputTokens: 500,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: true,
      linesAdded: 8,
      linesRemoved: 2,
      fileId: FILE_TWO,
      dirId: DIR_ONE,
      fileCategory: "test",
      models: [
        {
          // The stale-price-table case: it must be NAMED, not shrugged at.
          model: UNPRICED_MODEL,
          inputTokens: 500,
          outputTokens: 100,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
        {
          // The case that must NOT be named: an unpriceable model that burned
          // NOTHING. Claude Code stamps its synthetic assistant turns this way,
          // and every count is 0 — so the row is "unpriced" while there is no
          // spend to miss and no price row anyone should add. A pricing-gap list
          // that cries wolf here trains the reader to ignore the real entries.
          model: ZERO_TOKEN_MODEL,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
      ],
    },
    {
      kind: "tool.call",
      eventId: "claude-verify-pass",
      sessionId: "claude-session",
      at: at(2, 9, 4),
      toolName: "Bash",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      verificationKind: "test",
      verificationPassed: true,
    },
    {
      kind: "tool.call",
      eventId: "claude-verify-fail",
      sessionId: "claude-session",
      at: at(2, 9, 5),
      toolName: "Bash",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: true,
      verificationKind: "test",
      verificationPassed: false,
    },
    {
      kind: "session.notification",
      eventId: "claude-needs-you",
      sessionId: "claude-session",
      at: at(2, 9, 6),
      notificationType: "permission_prompt",
    },
    {
      kind: "session.delta",
      eventId: "claude-delta",
      sessionId: "claude-session",
      at: at(2, 10),
      repoId: REPO_A,
      repoLabel: "seorak",
      gitContext: "clean",
      startGitContext: "clean",
      commitsLanded: 2,
      headMoved: true,
      filesTouchedUncommitted: 3,
      linesAddedUncommitted: 20,
      linesDeletedUncommitted: 5,
      generatedLinesExcludedUncommitted: 900,
    },
    {
      kind: "session.end",
      eventId: "claude-end",
      sessionId: "claude-session",
      at: at(2, 10, 1),
      reason: "clear",
    },

    // ── MEASURELESS, in the current window ──────────────────────────────────
    //
    // The prior-window twin above, on this side of the boundary, so the current
    // leg of every count is exercised too: `usage.totals.sessions`,
    // `sessionsDelta.current`, `usage.dailyTrends[].sessions` and
    // `activity.hourlyDistribution` all read this shape and all must refuse it.
    //
    // Its `session.end` also keeps `outcomes.endReasons` honest. These sessions
    // DO end, with reason "other", so on a real machine the top end reason was
    // an artifact of processes nobody ran.
    {
      kind: "session.start",
      eventId: "measureless-start",
      sessionId: "measureless-session",
      at: at(2, 11),
      repoId: REPO_A,
      repoLabel: "seorak",
      agent: "claude-code",
      agentVersion: "1.0.0",
      capabilities: { ...CLAUDE_CAPABILITIES },
    },
    {
      kind: "session.end",
      eventId: "measureless-end",
      sessionId: "measureless-session",
      at: at(2, 11, 1),
      reason: "other",
    },
    {
      kind: "session.linesurvival",
      eventId: "claude-survival",
      sessionId: "claude-session",
      at: at(1, 10),
      repoId: REPO_A,
      gitContext: "clean",
      rung: "3d",
      fate: "retained",
      commitsChecked: 4,
      linesAuthored: 120,
      linesSurviving: 100,
      commits: [{ id: COMMIT_ONE, added: 200, contested: 10, authored: 120 }],
      filesGoneFromTip: 1,
    },
    {
      // The SAME session and rung, re-emitted because the attributed sha set
      // GREW — a file the session touched was committed after the first sweep.
      // `survival.ts` seeds the deterministic eventId with the sha set exactly
      // so this lands as a second row rather than collapsing on the primary key,
      // and its own comment names `(sessionId, rung)` as the reader's dedup key
      // because a reader keyed differently "is COUNTED TWICE". The counts here
      // are the UNION, not the increment, so summing both rows over-reports.
      kind: "session.linesurvival",
      eventId: "claude-survival-regrown",
      sessionId: "claude-session",
      at: at(1, 11),
      repoId: REPO_A,
      gitContext: "clean",
      rung: "3d",
      fate: "retained",
      commitsChecked: 6,
      linesAuthored: 180,
      linesSurviving: 140,
      commits: [
        { id: COMMIT_ONE, added: 200, contested: 10, authored: 120 },
        { id: COMMIT_TWO, added: 90, contested: 0, authored: 60 },
      ],
      filesGoneFromTip: 1,
    },

    // ── in window: a Codex session in repo B, money on the carrier ──────────
    {
      kind: "session.start",
      eventId: "codex-start",
      sessionId: "codex-session",
      at: at(1, 14),
      repoId: REPO_B,
      repoLabel: "atlas",
      agent: "codex",
      agentVersion: "0.144.3",
    },
    {
      kind: "tool.call",
      eventId: "codex-call",
      sessionId: "codex-session",
      at: at(1, 14, 1),
      toolName: "Shell",
      // Codex's tool.call rows carry a schema zero; no per-call dollar
      // aggregate may read them (capabilities.costScope === "session").
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
    },
    {
      kind: "session.tokens",
      eventId: "codex-tokens-1",
      sessionId: "codex-session",
      at: at(1, 14, 2),
      models: [
        {
          model: "gpt-5.1-codex",
          inputTokens: 10_000,
          outputTokens: 2_000,
          cacheReadTokens: 4_000,
          cacheWriteTokens: 0,
        },
      ],
    },
    {
      // A CUMULATIVE second snapshot. Summing both would double count.
      kind: "session.tokens",
      eventId: "codex-tokens-2",
      sessionId: "codex-session",
      at: at(1, 14, 3),
      models: [
        {
          model: "gpt-5.1-codex",
          inputTokens: 15_000,
          outputTokens: 3_000,
          cacheReadTokens: 6_000,
          cacheWriteTokens: 0,
        },
      ],
    },
    {
      kind: "git.momentum",
      eventId: "codex-momentum",
      sessionId: "codex-session",
      at: at(1, 15),
      repoId: REPO_B,
      repoLabel: "atlas",
      gitContext: "clean",
      windowDays: 7,
      commits: 0,
      filesTouched: 0,
      linesAdded: 0,
      linesDeleted: 0,
      generatedLinesExcluded: 0,
    },
    {
      kind: "git.momentum",
      eventId: "claude-momentum",
      sessionId: "claude-session",
      at: at(1, 15, 1),
      repoId: REPO_A,
      repoLabel: "seorak",
      gitContext: "clean",
      // WIDER than repo B's sweep beside it, and deliberately so. `windowDays`
      // mirrors each repo's own sweep, and two repos need not sweep the same
      // window. While both read 7 the plane could pick one arbitrarily and no
      // gate could tell — see `codebase.commitStats` and `usage.portfolio`.
      windowDays: 14,
      commits: 6,
      filesTouched: 21,
      linesAdded: 900,
      linesDeleted: 300,
      generatedLinesExcluded: 4_000,
    },

    // ── run verification receipts & diff hygiene (`session.integrity`) ──────
    // Pre-window receipt: both planes must exclude it from the 7-day window.
    {
      kind: "session.integrity",
      eventId: "prior-integrity",
      sessionId: "prior-session",
      at: at(8, 11, 1),
      repoId: REPO_A,
      repoLabel: "seorak",
      receipt: {
        status: "unverified",
        editCalls: 1,
        verifiedKinds: [],
        verificationRunsTotal: 0,
        verificationRunsPassed: 0,
        lastVerificationPassed: null,
        unverifiedEditsAfterCheck: 1,
        hygiene: {
          diffInspected: true,
          testFilesDeleted: 2,
          testCasesDeleted: 5,
          skipsAdded: 0,
          suppressionsAdded: 0,
          editThrashFiles: 0,
          assertionsWeakened: 0,
          gateFilesModified: 0,
          emptyCatchesAdded: 0,
        },
      },
    },
    // Earlier receipt on claude-session, superseded by claude-integrity-final
    // so latest-wins deduplication per sessionId is exercised directly.
    {
      kind: "session.integrity",
      eventId: "claude-integrity-old",
      sessionId: "claude-session",
      at: at(2, 9, 24),
      repoId: REPO_A,
      repoLabel: "seorak",
      receipt: {
        status: "stale_verification",
        editCalls: 4,
        verifiedKinds: ["typecheck"],
        verificationRunsTotal: 1,
        verificationRunsPassed: 1,
        lastVerificationPassed: true,
        unverifiedEditsAfterCheck: 3,
        hygiene: {
          diffInspected: true,
          testFilesDeleted: 9,
          testCasesDeleted: 9,
          skipsAdded: 9,
          suppressionsAdded: 9,
          editThrashFiles: 9,
          assertionsWeakened: 9,
          gateFilesModified: 9,
          emptyCatchesAdded: 9,
        },
      },
    },
    {
      kind: "session.integrity",
      eventId: "claude-integrity-final",
      sessionId: "claude-session",
      at: at(2, 9, 31),
      repoId: REPO_A,
      repoLabel: "seorak",
      receipt: {
        status: "clean",
        editCalls: 2,
        verifiedKinds: ["typecheck", "test"],
        verificationRunsTotal: 2,
        verificationRunsPassed: 2,
        lastVerificationPassed: true,
        unverifiedEditsAfterCheck: 0,
        hygiene: {
          diffInspected: true,
          testFilesDeleted: 0,
          testCasesDeleted: 0,
          skipsAdded: 0,
          suppressionsAdded: 0,
          editThrashFiles: 0,
          assertionsWeakened: 0,
          gateFilesModified: 0,
          emptyCatchesAdded: 0,
        },
      },
      rescuedFromSessionId: "codex-session",
      rescuedFromAgent: "codex",
      rescuedFilesCount: 2,
    },
    {
      kind: "session.integrity",
      eventId: "codex-integrity",
      sessionId: "codex-session",
      at: at(1, 14, 4),
      repoId: REPO_B,
      repoLabel: "atlas",
      receipt: {
        status: "stale_verification",
        editCalls: 3,
        verifiedKinds: ["test"],
        verificationRunsTotal: 1,
        verificationRunsPassed: 1,
        lastVerificationPassed: true,
        unverifiedEditsAfterCheck: 2,
        hygiene: {
          diffInspected: true,
          testFilesDeleted: 0,
          testCasesDeleted: 0,
          skipsAdded: 1,
          suppressionsAdded: 0,
          editThrashFiles: 1,
          assertionsWeakened: 0,
          gateFilesModified: 0,
          emptyCatchesAdded: 0,
        },
      },
    },
    {
      kind: "session.integrity",
      eventId: "straddle-integrity",
      sessionId: "straddle-session",
      at: at(3, 16, 31),
      repoId: REPO_C,
      repoLabel: "ridge",
      receipt: {
        status: "hygiene_warning",
        editCalls: 2,
        verifiedKinds: ["test"],
        verificationRunsTotal: 1,
        verificationRunsPassed: 1,
        lastVerificationPassed: true,
        unverifiedEditsAfterCheck: 0,
        hygiene: {
          diffInspected: true,
          testFilesDeleted: 1,
          testCasesDeleted: 3,
          skipsAdded: 2,
          suppressionsAdded: 1,
          editThrashFiles: 0,
          assertionsWeakened: 2,
          gateFilesModified: 1,
          emptyCatchesAdded: 1,
        },
      },
    },
    {
      kind: "session.integrity",
      eventId: "unpriced-integrity",
      sessionId: "unpriced-session",
      at: at(3, 8, 21),
      repoId: REPO_A,
      repoLabel: "seorak",
      receipt: {
        status: "unverified",
        editCalls: 1,
        verifiedKinds: [],
        verificationRunsTotal: 0,
        verificationRunsPassed: 0,
        lastVerificationPassed: null,
        unverifiedEditsAfterCheck: 1,
        hygiene: {
          diffInspected: false,
          testFilesDeleted: 0,
          testCasesDeleted: 0,
          skipsAdded: 0,
          suppressionsAdded: 0,
          editThrashFiles: 0,
          assertionsWeakened: 0,
          gateFilesModified: 0,
          emptyCatchesAdded: 0,
        },
      },
    },
  ];
}

/**
 * The still-running session, appended separately so a test can choose whether
 * the live board has a row on it.
 *
 * It STARTS BEFORE THE WINDOW and touches a file there, which is the shape that
 * tells `codebase.filesInPlay`'s two rules apart. The worker reads the WINDOWED
 * file grain; `filesInPlayFor` used to scan the session's whole history with no
 * bound, so a long-running session's pre-window file counted as "in play right
 * now". While every live session both started and worked inside the window the
 * two rules are one rule. A session in flight for more than a week is a shape
 * the product genuinely produces — it is what the reaper exists to bound.
 */
export function liveFixture(): SessionEvent[] {
  return [
    {
      kind: "session.start",
      eventId: "live-start",
      sessionId: "live-session",
      at: at(8, 9),
      repoId: REPO_A,
      repoLabel: "seorak",
      agent: "claude-code",
      agentVersion: "1.0.0",
    },
    // BEFORE the window opens. In the window's file grain this row does not
    // exist, so a rule that reads the grain never sees FILE_TWO in play and a
    // rule that scans the session does.
    {
      kind: "tool.call",
      eventId: "live-prior-call",
      sessionId: "live-session",
      at: at(8, 9, 30),
      toolName: "Edit",
      inputTokens: 80,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      fileId: FILE_TWO,
      dirId: DIR_ONE,
      fileCategory: "test",
      linesAdded: 3,
      linesRemoved: 1,
      models: [
        {
          model: PRICED_MODEL,
          inputTokens: 80,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
      ],
    },
    {
      kind: "tool.call",
      eventId: "live-call",
      sessionId: "live-session",
      at: new Date(FIXTURE_NOW - 10_000).toISOString(),
      toolName: "Read",
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 10,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      fileId: FILE_ONE,
      fileCategory: "source",
      models: [
        {
          model: PRICED_MODEL,
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 10,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
      ],
    },
  ];
}

/**
 * A session whose only IN-WINDOW row is a cumulative token carrier: it started
 * and did all its work before the window, and its `session.tokens` snapshot was
 * re-shipped inside it.
 *
 * Appended separately, like `liveFixture()`, so the collector's own pinned suite
 * chooses whether to hold it. It is the shape that tells apart two rules the
 * gate had no way to distinguish, because a carrier is the ONE kind that can be
 * in-window for a session that is not:
 *
 *   — LIVENESS. `applyBatch` reduces only the four lifecycle kinds into session
 *     state, so a carrier never moves the worker's `lastEventAt`. This plane
 *     advanced `last_event_at` on every kind, which put the session back inside
 *     `usage.totals.sessions` and made `statusFromSilence` read it active.
 *   — COST SCOPE. The cost HEADLINE sums the sessions the window holds; the cost
 *     TREND and delta sum the window's rows. One accumulator served both here.
 *
 * Codex is the agent that produces it, because it reports cumulative session
 * totals rather than per-call deltas and writes no `session.end` at all.
 */
export function carrierOnlyFixture(): SessionEvent[] {
  return [
    {
      kind: "session.start",
      eventId: "carrier-only-start",
      sessionId: "carrier-only-session",
      at: at(9, 10),
      repoId: REPO_B,
      repoLabel: "atlas",
      agent: "codex",
      agentVersion: "0.144.3",
    },
    {
      kind: "tool.call",
      eventId: "carrier-only-call",
      sessionId: "carrier-only-session",
      at: at(9, 10, 5),
      toolName: "Shell",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
    },
    // INSIDE the window, for a session that is not.
    {
      kind: "session.tokens",
      eventId: "carrier-only-tokens",
      sessionId: "carrier-only-session",
      at: at(2, 10),
      models: [
        {
          model: "gpt-5.1-codex",
          inputTokens: 9_000,
          outputTokens: 1_500,
          cacheReadTokens: 2_500,
          cacheWriteTokens: 0,
        },
      ],
    },
  ];
}

/**
 * A session that worked and measured no usage: its one call holds no tokens, no
 * model and no cost, which is what a call reads as before its transcript is
 * written. Its agent CAN price work, so the capability gate does not hide it.
 *
 * Appended separately, like `carrierOnlyFixture()`. While every priceable
 * session here had a priced call, "the sessions with a cost" and "the sessions
 * that priced a call at zero" were the same set on both planes.
 */
export function unmeasuredCallFixture(): SessionEvent[] {
  return [
    {
      kind: "session.start",
      eventId: "no-usage-start",
      sessionId: "no-usage-session",
      at: at(1, 7),
      repoId: "7".repeat(64),
      repoLabel: "quiet",
      agent: "claude-code",
      agentVersion: "1.0.0",
      capabilities: { ...CLAUDE_CAPABILITIES },
    },
    {
      kind: "tool.call",
      eventId: "no-usage-call",
      sessionId: "no-usage-session",
      at: at(1, 7, 5),
      toolName: "Read",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
    },
    {
      kind: "session.end",
      eventId: "no-usage-end",
      sessionId: "no-usage-session",
      at: at(1, 7, 10),
      reason: "clear",
    },
  ];
}

/**
 * Whole-machine load and heavy-command episodes (ADR 009), appended separately
 * like `liveFixture()` and `carrierOnlyFixture()` so `check-projection-parity`
 * compares non-empty `OverviewSnapshot.machine` values across two computers,
 * latest-wins `(deviceId, bucket)` and `(deviceId, commandRunId)` dedup,
 * hour-bucket windowing, and cross-hour saturation episode joining without
 * perturbing session-count fixtures.
 */
export function machineFixture(): SessionEvent[] {
  const m5Hardware = {
    chip: "Apple M5 Max",
    physicalCores: 18,
    logicalCores: 18,
    memoryBytes: 68_719_476_736,
    platform: "darwin" as const,
    arch: "arm64",
  };
  const ryzenHardware = {
    chip: "AMD Ryzen 9 7950X",
    physicalCores: 16,
    logicalCores: 32,
    memoryBytes: 68_719_476_736,
    platform: "linux" as const,
    arch: "x64",
  };
  return [
    // Late report of a PRE-window hour bucket (measured 7 days + 1 hour before
    // FIXTURE_NOW, shipped inside `sinceBucket`). Both planes must exclude it
    // because a `machine.load` bucket belongs to the hour it measured.
    {
      kind: "machine.load",
      eventId: "ml-prewindow-late",
      sessionId: "machine:dev-alpha",
      at: at(7, 12, 2),
      deviceId: "dev-alpha",
      bucket: at(7, 11).slice(0, 13) + ":00:00.000Z",
      hardware: m5Hardware,
      latestLoad1m: 10,
      latestSwapUsedBytes: 0,
      observedSeconds: 3_600,
      saturatedSeconds: 600,
      peakLoad1m: 24,
      peakAt: at(7, 11, 30),
      peakSwapBytes: 0,
      unattributedCoreSeconds: 9_999,
      byProject: [],
      byAgent: [],
      saturationWindows: [],
    },
    // Superseded snapshot of an in-window hour on dev-alpha, followed by its
    // closing snapshot ending in a saturation window right at the hour boundary.
    {
      kind: "machine.load",
      eventId: "ml-alpha-h1-old",
      sessionId: "machine:dev-alpha",
      at: at(2, 9, 15),
      deviceId: "dev-alpha",
      bucket: at(2, 9).slice(0, 13) + ":00:00.000Z",
      hardware: m5Hardware,
      latestLoad1m: 12,
      latestSwapUsedBytes: 1_073_741_824,
      observedSeconds: 900,
      saturatedSeconds: 0,
      peakLoad1m: 14,
      peakAt: at(2, 9, 10),
      peakSwapBytes: 1_073_741_824,
      unattributedCoreSeconds: 40,
      byProject: [],
      byAgent: [],
      saturationWindows: [],
    },
    {
      kind: "machine.load",
      eventId: "ml-alpha-h1-close",
      sessionId: "machine:dev-alpha",
      at: new Date(Date.parse(at(2, 10).slice(0, 13) + ":00:00.000Z") - 1).toISOString(),
      deviceId: "dev-alpha",
      bucket: at(2, 9).slice(0, 13) + ":00:00.000Z",
      hardware: m5Hardware,
      latestLoad1m: 42.5,
      latestSwapUsedBytes: 8_589_934_592,
      observedSeconds: 3_600,
      saturatedSeconds: 600,
      peakLoad1m: 54.0,
      peakAt: at(2, 9, 54),
      peakSwapBytes: 8_589_934_592,
      unattributedCoreSeconds: 210,
      byProject: [
        {
          repoId: REPO_A,
          repoLabel: "seorak-stale-label",
          loggedCoreSeconds: 4_200,
          unloggedCoreSeconds: 900,
          peakCores: 11.5,
          peakMemoryBytes: 6_442_450_944,
          saturatedSeconds: 600,
        },
      ],
      byAgent: [
        {
          agent: "claude-code",
          coreSeconds: 4_200,
          peakCores: 11.5,
        },
      ],
      saturationWindows: [
        {
          startedAt: at(2, 9, 50),
          endedAt: new Date(Date.parse(at(2, 10).slice(0, 13) + ":00:00.000Z") - 1).toISOString(),
          durationSeconds: 600,
          peakLoad1m: 54.0,
          avgLoad1m: 36.0,
          peakSwapBytes: 8_589_934_592,
          repoIds: [REPO_A],
          agents: ["claude-code"],
        },
      ],
    },
    // Next hour on dev-alpha: opens at the boundary so the saturation episode
    // joins into one continuous 18-minute stretch, plus a fresh live sample near now.
    {
      kind: "machine.load",
      eventId: "ml-alpha-h2",
      sessionId: "machine:dev-alpha",
      at: at(2, 10, 20),
      deviceId: "dev-alpha",
      bucket: at(2, 10).slice(0, 13) + ":00:00.000Z",
      hardware: m5Hardware,
      latestLoad1m: 9.2,
      latestSwapUsedBytes: 4_294_967_296,
      observedSeconds: 1_200,
      saturatedSeconds: 480,
      peakLoad1m: 68.4,
      peakAt: at(2, 10, 3),
      peakSwapBytes: 12_884_901_888,
      unattributedCoreSeconds: 95,
      byProject: [
        {
          repoId: REPO_A,
          repoLabel: "seorak",
          loggedCoreSeconds: 1_800,
          unloggedCoreSeconds: 300,
          peakCores: 14.0,
          peakMemoryBytes: 8_589_934_592,
          saturatedSeconds: 480,
        },
      ],
      byAgent: [
        {
          agent: "claude-code",
          coreSeconds: 1_800,
          peakCores: 14.0,
        },
      ],
      saturationWindows: [
        {
          startedAt: at(2, 10).slice(0, 13) + ":00:00.000Z",
          endedAt: at(2, 10, 8),
          durationSeconds: 480,
          peakLoad1m: 68.4,
          avgLoad1m: 48.0,
          peakSwapBytes: 12_884_901_888,
          repoIds: [REPO_A, REPO_B],
          agents: ["claude-code", "codex"],
        },
      ],
    },
    {
      kind: "machine.load",
      eventId: "ml-alpha-live",
      sessionId: "machine:dev-alpha",
      at: new Date(FIXTURE_NOW - 30_000).toISOString(),
      deviceId: "dev-alpha",
      bucket: new Date(FIXTURE_NOW - 30_000).toISOString().slice(0, 13) + ":00:00.000Z",
      hardware: m5Hardware,
      latestLoad1m: 11.4,
      latestSwapUsedBytes: 2_147_483_648,
      observedSeconds: 1_800,
      saturatedSeconds: 0,
      peakLoad1m: 15.2,
      peakAt: new Date(FIXTURE_NOW - 120_000).toISOString(),
      peakSwapBytes: 2_147_483_648,
      unattributedCoreSeconds: 60,
      byProject: [],
      byAgent: [],
      saturationWindows: [],
    },
    // Second computer (dev-beta, 32 logical cores): read against its own cores.
    {
      kind: "machine.load",
      eventId: "ml-beta-h1",
      sessionId: "machine:dev-beta",
      at: at(1, 14, 30),
      deviceId: "dev-beta",
      bucket: at(1, 14).slice(0, 13) + ":00:00.000Z",
      hardware: ryzenHardware,
      latestLoad1m: 22.0,
      latestSwapUsedBytes: 0,
      observedSeconds: 1_800,
      saturatedSeconds: 0,
      peakLoad1m: 28.5,
      peakAt: at(1, 14, 15),
      peakSwapBytes: 0,
      unattributedCoreSeconds: 140,
      byProject: [
        {
          repoId: REPO_B,
          repoLabel: "atlas",
          loggedCoreSeconds: 2_400,
          unloggedCoreSeconds: 600,
          peakCores: 9.0,
          peakMemoryBytes: 4_294_967_296,
          saturatedSeconds: 0,
        },
      ],
      byAgent: [
        {
          agent: "codex",
          coreSeconds: 2_400,
          peakCores: 9.0,
        },
      ],
      saturationWindows: [],
    },
    // Heavy command start + completion snapshots on dev-alpha (joined to claude-session).
    {
      kind: "machine.command",
      eventId: "mc-pytest-start",
      sessionId: "claude-session",
      at: at(2, 9, 52),
      deviceId: "dev-alpha",
      commandRunId: "run-pytest-1",
      command: "python3:pytest",
      startedAt: at(2, 9, 52),
      endedAt: null,
      durationSeconds: 15,
      avgCores: 6.0,
      peakCores: 8.0,
      peakMemoryBytes: 4_294_967_296,
      cpuCores: 18,
      load1mAtStart: 38.2,
      startedIntoFullMachine: true,
      ranDuringSaturation: true,
      repoId: REPO_A,
      repoLabel: "seorak-stale-label",
      joinedSessionId: "claude-session",
      agent: "claude-code",
    },
    {
      kind: "machine.command",
      eventId: "mc-pytest-end",
      sessionId: "claude-session",
      at: at(2, 10, 4),
      deviceId: "dev-alpha",
      commandRunId: "run-pytest-1",
      command: "python3:pytest",
      startedAt: at(2, 9, 52),
      endedAt: at(2, 10, 4),
      durationSeconds: 720,
      avgCores: 7.5,
      peakCores: 12.2,
      peakMemoryBytes: 8_589_934_592,
      cpuCores: 18,
      load1mAtStart: 38.2,
      startedIntoFullMachine: true,
      ranDuringSaturation: true,
      repoId: REPO_A,
      repoLabel: "seorak-stale-label",
      joinedSessionId: "claude-session",
      agent: "claude-code",
    },
    // Unlogged outside-repo process on dev-beta (for example a local model server).
    {
      kind: "machine.command",
      eventId: "mc-ollama-beta",
      sessionId: "machine:dev-beta",
      at: at(1, 14, 25),
      deviceId: "dev-beta",
      commandRunId: "run-ollama-1",
      command: "ollama",
      startedAt: at(1, 14, 5),
      endedAt: at(1, 14, 25),
      durationSeconds: 1_200,
      avgCores: 4.5,
      peakCores: 6.0,
      peakMemoryBytes: 17_179_869_184,
      cpuCores: 32,
      load1mAtStart: 18.0,
      startedIntoFullMachine: false,
      ranDuringSaturation: false,
      repoId: null,
      repoLabel: null,
      joinedSessionId: null,
      agent: null,
    },
  ];
}

/**
 * Multi-agent parent-to-child execution tree, live file contention, and
 * cross-agent rescue attribution (ADR 010). Appended alongside `liveFixture()`
 * in `check-projection-parity` so `activeFileCollisions` (both `sameRootTree: true`
 * and `sameRootTree: false`), `concurrentRepos`, and `subagentTrees` are all
 * exercised over non-empty data without altering `localHistoryFixture()` counts.
 */
export function integrityFixture(): SessionEvent[] {
  const fileSharedInTree = "4".repeat(64);
  return [
    {
      kind: "session.start",
      eventId: "ag-root-start",
      sessionId: "ag-root-session",
      at: new Date(FIXTURE_NOW - 8 * 60_000).toISOString(),
      repoId: REPO_A,
      repoLabel: "seorak",
      agent: "antigravity",
      agentVersion: "2.0.0",
      depth: 0,
    },
    {
      kind: "tool.call",
      eventId: "ag-root-edit",
      sessionId: "ag-root-session",
      at: new Date(FIXTURE_NOW - 7 * 60_000).toISOString(),
      toolName: "Edit",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      fileId: fileSharedInTree,
      dirId: DIR_ONE,
      fileLabel: "orchestrator.ts",
      fileCategory: "source",
      linesAdded: 18,
      linesRemoved: 2,
    },
    {
      kind: "session.tokens",
      eventId: "ag-root-tokens",
      sessionId: "ag-root-session",
      at: new Date(FIXTURE_NOW - 6 * 60_000).toISOString(),
      models: [
        {
          model: "gemini-3.1-pro",
          inputTokens: 4_000,
          outputTokens: 800,
          cacheReadTokens: 1_000,
          cacheWriteTokens: 0,
        },
      ],
    },
    {
      kind: "session.start",
      eventId: "ag-sub-1-start",
      sessionId: "ag-sub-1",
      at: new Date(FIXTURE_NOW - 5 * 60_000).toISOString(),
      repoId: REPO_A,
      repoLabel: "seorak",
      agent: "antigravity",
      agentVersion: "2.0.0",
      parentSessionId: "ag-root-session",
      rootSessionId: "ag-root-session",
      depth: 1,
    },
    // Collides with ag-root-session inside the same execution tree (sameRootTree: true).
    {
      kind: "tool.call",
      eventId: "ag-sub-1-edit-tree",
      sessionId: "ag-sub-1",
      at: new Date(FIXTURE_NOW - 4 * 60_000).toISOString(),
      toolName: "Edit",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      fileId: fileSharedInTree,
      dirId: DIR_ONE,
      fileLabel: "orchestrator.ts",
      fileCategory: "source",
      linesAdded: 9,
      linesRemoved: 1,
    },
    // Collides with live-session (claude-code) across independent trees (sameRootTree: false).
    {
      kind: "tool.call",
      eventId: "ag-sub-1-edit-cross",
      sessionId: "ag-sub-1",
      at: new Date(FIXTURE_NOW - 5_000).toISOString(),
      toolName: "Edit",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      fileId: FILE_ONE,
      dirId: DIR_ONE,
      fileLabel: "local-plane.ts",
      fileCategory: "source",
      linesAdded: 6,
      linesRemoved: 2,
    },
    {
      kind: "session.tokens",
      eventId: "ag-sub-1-tokens",
      sessionId: "ag-sub-1",
      at: new Date(FIXTURE_NOW - 4_000).toISOString(),
      models: [
        {
          model: "gemini-3.1-pro",
          inputTokens: 3_000,
          outputTokens: 600,
          cacheReadTokens: 500,
          cacheWriteTokens: 0,
        },
      ],
    },
    // Depth-2 child subagent that finished cleanly and rescued claude-code's errored edit.
    {
      kind: "session.start",
      eventId: "ag-sub-2-start",
      sessionId: "ag-sub-2",
      at: new Date(FIXTURE_NOW - 15 * 60_000).toISOString(),
      repoId: REPO_A,
      repoLabel: "seorak",
      agent: "antigravity",
      agentVersion: "2.0.0",
      parentSessionId: "ag-sub-1",
      rootSessionId: "ag-root-session",
      depth: 2,
    },
    {
      kind: "tool.call",
      eventId: "ag-sub-2-edit",
      sessionId: "ag-sub-2",
      at: new Date(FIXTURE_NOW - 14 * 60_000).toISOString(),
      toolName: "Edit",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      fileId: FILE_TWO,
      dirId: DIR_ONE,
      fileCategory: "test",
      linesAdded: 14,
      linesRemoved: 3,
    },
    {
      kind: "tool.call",
      eventId: "ag-sub-2-test",
      sessionId: "ag-sub-2",
      at: new Date(FIXTURE_NOW - 13 * 60_000).toISOString(),
      toolName: "Bash",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      verificationKind: "test",
      verificationPassed: true,
    },
    {
      kind: "session.tokens",
      eventId: "ag-sub-2-tokens",
      sessionId: "ag-sub-2",
      at: new Date(FIXTURE_NOW - 12 * 60_000).toISOString(),
      models: [
        {
          model: "gemini-3.1-pro",
          inputTokens: 2_500,
          outputTokens: 500,
          cacheReadTokens: 400,
          cacheWriteTokens: 0,
        },
      ],
    },
    {
      kind: "session.end",
      eventId: "ag-sub-2-end",
      sessionId: "ag-sub-2",
      at: new Date(FIXTURE_NOW - 11 * 60_000).toISOString(),
      reason: "clear",
    },
    {
      kind: "session.integrity",
      eventId: "ag-sub-2-integrity",
      sessionId: "ag-sub-2",
      at: new Date(FIXTURE_NOW - 11 * 60_000 + 1_000).toISOString(),
      repoId: REPO_A,
      repoLabel: "seorak",
      receipt: {
        status: "clean",
        editCalls: 1,
        verifiedKinds: ["test"],
        verificationRunsTotal: 1,
        verificationRunsPassed: 1,
        lastVerificationPassed: true,
        unverifiedEditsAfterCheck: 0,
        hygiene: {
          diffInspected: true,
          testFilesDeleted: 0,
          testCasesDeleted: 0,
          skipsAdded: 0,
          suppressionsAdded: 0,
          editThrashFiles: 0,
          assertionsWeakened: 0,
          gateFilesModified: 0,
          emptyCatchesAdded: 0,
        },
      },
      rescuedFromSessionId: "claude-session",
      rescuedFromAgent: "claude-code",
      rescuedFilesCount: 1,
    },
  ];
}

/**
 * A broad-repo tail: 21 files across 13 directories, each file edited by TWO
 * sessions.
 *
 * Appended separately because it is about ONE property and would otherwise
 * drown the shapes above in noise. Every codebase list is capped server-side,
 * and while a fixture stays under the SMALLER of two caps the two planes are
 * indistinguishable — `codebase.files`, `codebase.directories` and
 * `codebase.rework` were compared, passing, and truncating at different lengths
 * (40 locally against the worker's 20/12/20) for as long as the fixture held
 * three files in two directories. The counts here clear the tightest cap on
 * each list: 21 > 20 files, 13 > 12 directories, and 21 rework rows (a file in
 * two distinct sessions is what `rework` means) > 20.
 *
 * Edits are staggered so no two rows tie at a cap boundary: a tie AT the cut
 * decides which row is on the dashboard, and a fixture that ties there would
 * test the tie-break rather than the cap.
 */
export function capFixture(): SessionEvent[] {
  const events: SessionEvent[] = [];
  const hex = (prefix: string, n: number) =>
    `${prefix}${String(n).padStart(2, "0")}`.padEnd(64, "0");
  for (const [index, sessionId] of ["cap-session-a", "cap-session-b"].entries()) {
    events.push({
      kind: "session.start",
      eventId: `${sessionId}-start`,
      sessionId,
      at: at(3, 8 + index),
      repoId: REPO_B,
      // REPO_B's own label. Giving one repoId a SECOND label here would test how
      // the two planes resolve a label conflict, which is a different question
      // from the cap and would hide it.
      repoLabel: "atlas",
      agent: "claude-code",
      agentVersion: "1.0.0",
    });
    for (let file = 0; file < 21; file += 1) {
      // Descending edit counts, distinct per file, so the hottest-first order is
      // total and the cap cuts at an unambiguous row.
      for (let edit = 0; edit <= 21 - file; edit += 1) {
        events.push({
          kind: "tool.call",
          eventId: `${sessionId}-f${file}-e${edit}`,
          sessionId,
          at: at(3, 8 + index, 1 + file * 2 + (edit % 2)),
          toolName: "Edit",
          inputTokens: 10,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
          errored: false,
          fileId: hex("ca", file),
          // 21 files over 13 directories, so the directory list clears its own
          // (tighter) cap without the file list deciding it.
          dirId: hex("da", file % 13),
          fileCategory: "source",
          linesAdded: 1,
          linesRemoved: 0,
          models: [
            {
              model: PRICED_MODEL,
              inputTokens: 10,
              outputTokens: 2,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0,
            },
          ],
        });
      }
    }
    events.push({
      kind: "session.end",
      eventId: `${sessionId}-end`,
      sessionId,
      at: at(3, 8 + index, 55),
      reason: "clear",
    });
  }
  // A STILL-RUNNING session holding 51 files, because `filesInPlay` carries the
  // loosest cap of the five (50) and nothing else here comes near it. Its last
  // event is inside the idle threshold, so both planes read it `active` and the
  // board's membership is not what is under test.
  events.push({
    kind: "session.start",
    eventId: "cap-live-start",
    sessionId: "cap-live-session",
    at: new Date(FIXTURE_NOW - 20 * 60_000).toISOString(),
    repoId: REPO_B,
    repoLabel: "atlas",
    agent: "claude-code",
    agentVersion: "1.0.0",
  });
  for (let file = 0; file < 51; file += 1) {
    events.push({
      kind: "tool.call",
      eventId: `cap-live-f${file}`,
      sessionId: "cap-live-session",
      at: new Date(FIXTURE_NOW - (51 - file) * 1_000).toISOString(),
      toolName: "Edit",
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      fileId: hex("cb", file),
      dirId: hex("db", file % 13),
      fileCategory: "source",
      linesAdded: 1,
      linesRemoved: 0,
      models: [
        {
          model: PRICED_MODEL,
          inputTokens: 10,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
      ],
    });
  }
  return events;
}

export const FIXTURE_PRICED_MODEL = PRICED_MODEL;
export const FIXTURE_UNPRICED_MODEL = UNPRICED_MODEL;
export const FIXTURE_ZERO_TOKEN_MODEL = ZERO_TOKEN_MODEL;
export const FIXTURE_FILE_ONE = FILE_ONE;
export const FIXTURE_FILE_TWO = FILE_TWO;
export const FIXTURE_FILE_THREE = FILE_THREE;
export const FIXTURE_DIR_ONE = DIR_ONE;
export const FIXTURE_DIR_TWO = DIR_TWO;

/** The three shapes of the id of a stored delta, by who stores it. */
function deltaId(agent: AgentId, sessionId: string, index: number): string {
  const hash = createHash("sha256").update(`${sessionId}:${index}`).digest("hex");
  if (agent === "codex") return hash;
  const version = agent === "claude-code" ? 4 : 5;
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `${version}${hash.slice(13, 16)}`,
    `8${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join("-");
}

/**
 * Sessions that ended more than once. An agent with hooks counts the commits of each
 * stretch, and one that is read from its files counts from its first start each time.
 * `commits` are the counts as stored, one for each end, and `daysAgo` says when.
 */
export function endedAgainFixture(nowMs = FIXTURE_NOW): SessionEvent[] {
  const session = (
    sessionId: string,
    agent: AgentId,
    startedDaysAgo: number,
    ends: ReadonlyArray<{ daysAgo: number; commits?: number; repoId?: string }>,
  ): SessionEvent[] => {
    const daysAgo = (days: number): string => new Date(nowMs - days * 86_400_000).toISOString();
    const events: SessionEvent[] = [
      {
        kind: "session.start",
        eventId: `${sessionId}-start`,
        sessionId,
        at: daysAgo(startedDaysAgo),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent,
        agentVersion: "1.0.0",
      },
    ];
    for (const [index, { daysAgo: days, commits, repoId }] of ends.entries()) {
      events.push(
        {
          kind: "tool.call",
          eventId: `${sessionId}-call-${index}`,
          sessionId,
          at: daysAgo(days + 0.01),
          toolName: "Read",
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
          errored: false,
        },
        {
          kind: "session.delta",
          eventId: deltaId(agent, sessionId, index),
          sessionId,
          at: daysAgo(days),
          repoId: repoId ?? REPO_A,
          repoLabel: repoId === undefined ? "seorak" : "atlas",
          gitContext: "clean",
          startGitContext: "clean",
          headMoved: (commits ?? 0) > 0,
          ...(commits === undefined ? {} : { commitsLanded: commits }),
          filesTouchedUncommitted: 0,
          linesAddedUncommitted: 0,
          linesDeletedUncommitted: 0,
          generatedLinesExcludedUncommitted: 0,
        },
      );
    }
    return events;
  };
  return [
    // Two commits and two later questions: two commits in one session.
    ...session("ended-again-opencode", "opencode", 3, [
      { daysAgo: 2.9, commits: 2 },
      { daysAgo: 2.5, commits: 2 },
      { daysAgo: 2.1, commits: 2 },
    ]),
    // Three stretches with hooks: three commits in one session.
    ...session("ended-again-claude", "claude-code", 2.8, [
      { daysAgo: 2.7, commits: 2 },
      { daysAgo: 2.6, commits: 0 },
      { daysAgo: 2.3, commits: 1 },
    ]),
    // Its first two commits are older than any window here, and one lands in another repo.
    ...session("ended-again-codex", "codex", 100, [
      { daysAgo: 99, commits: 2 },
      { daysAgo: 1.9, commits: 2 },
      { daysAgo: 1.8, commits: 5 },
      { daysAgo: 1.7, commits: 6, repoId: REPO_B },
    ]),
    // Only asked again inside the window, so it landed nothing there.
    ...session("ended-again-codex-asked", "codex", 98, [
      { daysAgo: 97, commits: 4 },
      { daysAgo: 1.6, commits: 4 },
    ]),
    // HEAD was on another branch at its second end. Its four commits stay landed.
    ...session("ended-again-antigravity", "antigravity", 1.5, [
      { daysAgo: 1.4, commits: 4 },
      { daysAgo: 1.3, commits: 1 },
    ]),
    // The same, but its commits are older than any window here, so nobody can tell what
    // landed inside one.
    ...session("ended-again-opencode-switched", "opencode", 96, [
      { daysAgo: 95, commits: 4 },
      { daysAgo: 1.25, commits: 1 },
    ]),
    // A stretch that does not know its commits may have landed some.
    ...session("ended-again-unknown", "claude-code", 1.2, [
      { daysAgo: 1.1 },
      { daysAgo: 1.05, commits: 0 },
    ]),
  ];
}

/**
 * Runs with a price and a measured commit count, enough of them that the medians
 * and the cost for each run with a commit are numbers: five in which a commit
 * landed (one of them with a subagent, whose cost belongs to the run, and one with
 * a second delta that measured nothing), five in which none did, and four in which
 * nobody could tell, one of them with a call to a model that has no price and one with
 * a delta that saw no commit beside one that measured nothing. A Codex
 * session, which reports its tokens for itself and not for each call, is priced in
 * part as well.
 */
export function landingFixture(): SessionEvent[] {
  const events: SessionEvent[] = [];
  const session = (
    sessionId: string,
    minute: number,
    outputTokens: number,
    commits: ReadonlyArray<number | undefined>,
    parentSessionId?: string,
  ): void => {
    const usage = {
      inputTokens: 1_000,
      outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
    };
    events.push(
      {
        kind: "session.start",
        eventId: `${sessionId}-start`,
        sessionId,
        at: at(2, 9, minute),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
        capabilities: { ...CLAUDE_CAPABILITIES },
        ...(parentSessionId === undefined
          ? {}
          : { parentSessionId, rootSessionId: parentSessionId, depth: 1 }),
      },
      {
        kind: "tool.call",
        eventId: `${sessionId}-call`,
        sessionId,
        at: at(2, 9, minute + 1),
        toolName: "Read",
        errored: false,
        ...usage,
        // A model that used no tokens costs nothing, whatever its name.
        models: [
          { model: PRICED_MODEL, ...usage },
          { ...usage, model: UNPRICED_MODEL, inputTokens: 0, outputTokens: 0 },
        ],
      },
      ...commits.map(
        (commitsLanded, index): SessionEvent => ({
          kind: "session.delta",
          eventId: `${sessionId}-delta-${index}`,
          sessionId,
          at: at(2, 9, minute + 2 + index),
          repoId: REPO_A,
          repoLabel: "seorak",
          gitContext: "clean",
          startGitContext: "clean",
          ...(commitsLanded === undefined ? {} : { commitsLanded }),
          headMoved: (commitsLanded ?? 0) > 0,
          filesTouchedUncommitted: 0,
          linesAddedUncommitted: 0,
          linesDeletedUncommitted: 0,
          generatedLinesExcludedUncommitted: 0,
        }),
      ),
      {
        kind: "session.end",
        eventId: `${sessionId}-end`,
        sessionId,
        at: at(2, 9, minute + 5),
        reason: "clear",
      },
    );
  };
  for (let i = 0; i < 5; i += 1) {
    session(`landed-${i}`, i, 1_000 * (i + 1), i === 1 ? [2, undefined] : [1]);
    session(`not-landed-${i}`, 10 + i, 700 * (i + 1), [0]);
  }
  session("partly-counted", 15, 700, [0, undefined]);
  session("landed-0-child", 1, 9_000, [], "landed-0");
  session("no-commit-count", 20, 4_000, [undefined]);
  session("partly-priced", 21, 4_000, [undefined]);
  const unpriced = { inputTokens: 700, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
  // Before the session's end, which is the last event so far.
  events.splice(-1, 0, {
    kind: "tool.call",
    eventId: "partly-priced-call-unpriced",
    sessionId: "partly-priced",
    at: at(2, 9, 22),
    toolName: "Read",
    errored: false,
    ...unpriced,
    models: [{ model: UNPRICED_MODEL, ...unpriced }],
  });
  const carried = { inputTokens: 9_000, outputTokens: 1_500, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const codex = { sessionId: "partly-priced-codex" };
  events.push(
    {
      ...codex,
      kind: "session.start",
      eventId: "partly-priced-codex-start",
      at: at(2, 9, 30),
      repoId: REPO_A,
      repoLabel: "seorak",
      agent: "codex",
      agentVersion: "0.144.3",
    },
    {
      ...codex,
      ...unpriced,
      kind: "tool.call",
      eventId: "partly-priced-codex-call",
      at: at(2, 9, 31),
      toolName: "Shell",
      inputTokens: 0,
    },
    {
      ...codex,
      kind: "session.tokens",
      eventId: "partly-priced-codex-tokens",
      at: at(2, 9, 32),
      models: [
        { model: "gpt-5.1-codex", ...carried },
        { model: UNPRICED_MODEL, ...carried },
      ],
    },
  );
  return events;
}

/**
 * Failed checks and what it took to pass them again: five priced loops of tests, one
 * without an edit, two kinds open at once, and one failure that stays.
 */
export function recoveryFixture(): SessionEvent[] {
  const events: SessionEvent[] = [];
  const session = (sessionId: string, minute: number, steps: object[]) => {
    [
      {
        kind: "session.start",
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
        capabilities: { ...CLAUDE_CAPABILITIES },
      },
      ...steps,
    ].forEach((event, i) =>
      events.push({
        eventId: `${sessionId}-${i}`,
        sessionId,
        at: new Date(Date.parse(at(3, 9, minute)) + i * 20_000).toISOString(),
        ...event,
      } as SessionEvent),
    );
  };
  const call = (toolName: string, outputTokens: number, extra: object = {}) => {
    const usage = { inputTokens: 500, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
    return {
      kind: "tool.call",
      toolName,
      errored: false,
      ...usage,
      models: [{ model: PRICED_MODEL, ...usage }],
      ...extra,
    };
  };
  const check = (verificationKind: string, verificationPassed: boolean) =>
    call("Bash", 100, { errored: !verificationPassed, verificationKind, verificationPassed });

  for (let i = 0; i < 5; i += 1) {
    session(`recovery-${i}`, i, [
      check("test", false),
      ...Array.from({ length: i }, () => call("Edit", 300 * (i + 1))),
      ...(i === 2 ? [check("typecheck", false)] : []),
      check("test", true),
      ...(i === 2 ? [call("Edit", 50), check("typecheck", true)] : []),
      ...(i === 3 ? [check("build", false), check("test", true)] : []),
    ]);
  }
  return events;
}

/**
 * Sessions that wait for the person in every way that Claude Code reports: for an
 * approval, at an idle prompt, and at the end of a turn. One wait is over the limit,
 * one session ends while it waits, and one goes on by itself.
 */
export function waitsFixture(): SessionEvent[] {
  const events: SessionEvent[] = [];
  const session = (sessionId: string, startMs: number, steps: Array<[number, object]>) => {
    steps.forEach(([seconds, event], i) =>
      events.push({
        eventId: `${sessionId}-${i}`,
        sessionId,
        at: new Date(startMs + seconds * 1_000).toISOString(),
        ...event,
      } as SessionEvent),
    );
  };
  const start = {
    kind: "session.start",
    repoId: REPO_A,
    repoLabel: "seorak",
    agent: "claude-code",
    agentVersion: "2.1.0",
    capabilities: { ...CLAUDE_CAPABILITIES },
  };
  const prompt = { kind: "session.prompt" };
  const turn = { kind: "session.turn", outcome: "completed" };
  const notification = (notificationType: string) => ({
    kind: "session.notification",
    notificationType,
  });
  const call = (durationMs?: number) => ({
    kind: "tool.call",
    toolName: "Bash",
    inputTokens: 1_000,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    models: [
      {
        model: "claude-opus-4-8",
        inputTokens: 1_000,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
    ],
    errored: false,
    ...(durationMs === undefined ? {} : { durationMs }),
  });

  const base = Date.parse(at(2, 6));
  for (let i = 0; i < 6; i++) {
    session(`waits-${i}`, base + i * 60 * 60_000, [
      [0, start],
      [1, prompt],
      [20, call(4_000)],
      // The approval took 20 + 5i seconds, the approved call 40 more.
      [30, notification("permission_prompt")],
      [90 + 5 * i, call(40_000)],
      [100, notification("other")],
      [120, turn],
      [180, notification("idle_prompt")],
      [300 + 30 * i, prompt],
      [500, turn],
      [520 + 7 * i, prompt],
      [600, call()],
      [610, turn],
      ...((i === 0
        ? // Over the limit, although the notification came later.
          [[670, notification("idle_prompt")], [610 + 31 * 60, prompt], [2_500, call(500)]]
        : i === 1
          ? // Nobody comes back.
            [[670, notification("idle_prompt")], [900, { kind: "session.end", reason: "clear" }]]
          : i === 2
            ? // The agent goes on by itself.
              [[640, call(2_000)], [650, turn], [660, { kind: "session.compact", trigger: "manual" }], [700, prompt]]
            : i === 3
              ? // The person says no.
                [[650, prompt], [660, notification("permission_prompt")], [700, turn], [720, prompt]]
              : []) as Array<[number, object]>),
    ]);
  }
  return events;
}

/**
 * Dedicated fixture exercising every non-null branch of the five compounding
 * agentic performance stats across both local SQLite and hosted D1 projections:
 *   1. Context-depth bands (clearing CONTEXT_DEPTH_RATE_FLOOR >= 5) + >5m cache
 *      expiry spike + explicit `session.compact`.
 *   2. Autonomy span + human-wait transitions (notification + turn -> prompt).
 *   3. Exploration reads before first edit (calls + tokens to first edit) +
 *      prior-window read/edit delta.
 *   4. Edit-to-green verification loops (multi-cycle test + 1-cycle typecheck +
 *      flaky rerun ignored) + outcome-conditioned undo paired with ship & survival.
 *   5. Tool execution `durationMs`.
 */
export function performanceFixture(): SessionEvent[] {
  const mkCall = (
    eventId: string,
    sessionId: string,
    timestamp: string,
    toolName: string,
    cacheReadTokens: number,
    cacheWriteTokens: number,
    extra: Partial<Extract<SessionEvent, { kind: "tool.call" }>> = {},
  ): Extract<SessionEvent, { kind: "tool.call" }> => ({
    kind: "tool.call",
    eventId,
    sessionId,
    at: timestamp,
    toolName,
    inputTokens: 1_200,
    outputTokens: 300,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd: 0,
    errored: false,
    models: [
      {
        model: PRICED_MODEL,
        inputTokens: 1_200,
        outputTokens: 300,
        cacheReadTokens,
        cacheWriteTokens,
        costUsd: 0,
      },
    ],
    ...extra,
  });

  return [
    // Prior-window read calls so exploration.readsPerEditDelta.previous is > 0.
    {
      kind: "tool.call",
      eventId: "perf-prior-read-1",
      sessionId: "prior-session",
      at: at(8, 10, 2),
      toolName: "Read",
      inputTokens: 500,
      outputTokens: 100,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      models: [
        {
          model: PRICED_MODEL,
          inputTokens: 500,
          outputTokens: 100,
          cacheReadTokens: 200,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
      ],
    },
    {
      kind: "tool.call",
      eventId: "perf-prior-read-2",
      sessionId: "prior-session",
      at: at(8, 10, 3),
      toolName: "Grep",
      inputTokens: 400,
      outputTokens: 80,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      models: [
        {
          model: PRICED_MODEL,
          inputTokens: 400,
          outputTokens: 80,
          cacheReadTokens: 200,
          cacheWriteTokens: 0,
          costUsd: 0,
        },
      ],
    },

    // Deep-context Claude session exercising all 5 performance stats.
    {
      kind: "session.start",
      eventId: "perf-start",
      sessionId: "perf-deep-session",
      at: at(1, 10, 0),
      repoId: REPO_A,
      repoLabel: "seorak",
      agent: "claude-code",
      agentVersion: "1.0.0",
      capabilities: { ...CLAUDE_CAPABILITIES },
    },
    {
      kind: "session.prompt",
      eventId: "perf-prompt-1",
      sessionId: "perf-deep-session",
      at: at(1, 10, 0) .replace(":00.000Z", ":10.000Z"),
    },
    // 3 orientation reads before first edit (in 80k-150k band; 2 Greps avoids tie with Shell=1).
    mkCall("perf-read-1", "perf-deep-session", at(1, 10, 1), "Read", 95_000, 10_000, {
      durationMs: 120,
    }),
    mkCall("perf-grep-1", "perf-deep-session", at(1, 10, 2), "Grep", 110_000, 2_000, {
      durationMs: 240,
    }),
    mkCall("perf-grep-2", "perf-deep-session", at(1, 10, 2).replace(":00.000Z", ":30.000Z"), "Grep", 115_000, 1_000, {
      durationMs: 180,
    }),
    // First edit -> freezes callsBeforeFirstEdit = 2, tokensBeforeFirstEdit > 0.
    mkCall("perf-edit-1", "perf-deep-session", at(1, 10, 3), "Edit", 160_000, 500, {
      linesAdded: 24,
      linesRemoved: 4,
      fileId: FILE_ONE,
      dirId: DIR_ONE,
      fileCategory: "source",
      durationMs: 85,
    }),
    // Verification fail -> edit -> edit -> fail -> edit -> pass = 2 cycles (test).
    mkCall("perf-test-fail-1", "perf-deep-session", at(1, 10, 4), "Bash", 165_000, 0, {
      errored: true,
      verificationKind: "test",
      verificationPassed: false,
      durationMs: 3_400,
    }),
    mkCall("perf-edit-2", "perf-deep-session", at(1, 10, 5), "Edit", 170_000, 0, {
      linesAdded: 6,
      linesRemoved: 2,
      fileId: FILE_ONE,
      dirId: DIR_ONE,
      fileCategory: "source",
    }),
    mkCall("perf-edit-3", "perf-deep-session", at(1, 10, 6), "Edit", 175_000, 0, {
      linesAdded: 4,
      linesRemoved: 1,
      fileId: FILE_TWO,
      dirId: DIR_ONE,
      fileCategory: "test",
    }),
    mkCall("perf-test-fail-2", "perf-deep-session", at(1, 10, 7), "Bash", 180_000, 0, {
      errored: true,
      verificationKind: "test",
      verificationPassed: false,
    }),
    // Mid-session human wait via permission_prompt notification (8 min gap -> also triggers >5m cache expiry!).
    {
      kind: "session.notification",
      eventId: "perf-notif-1",
      sessionId: "perf-deep-session",
      at: at(1, 10, 8),
      notificationType: "permission_prompt",
    },
    mkCall("perf-edit-4", "perf-deep-session", at(1, 10, 16), "Edit", 185_000, 45_000, {
      linesAdded: 5,
      linesRemoved: 3,
      fileId: FILE_ONE,
      dirId: DIR_ONE,
      fileCategory: "source",
    }),
    mkCall("perf-test-pass-1", "perf-deep-session", at(1, 10, 17), "Bash", 190_000, 0, {
      errored: false,
      verificationKind: "test",
      verificationPassed: true,
    }),
    // 1-cycle typecheck recovery loop (fail -> edit -> pass) + 1 first-try pass (3 runs > lint 2 runs).
    mkCall("perf-typecheck-fail", "perf-deep-session", at(1, 10, 17).replace(":00.000Z", ":20.000Z"), "Bash", 191_000, 0, {
      errored: true,
      verificationKind: "typecheck",
      verificationPassed: false,
    }),
    mkCall("perf-edit-5", "perf-deep-session", at(1, 10, 17).replace(":00.000Z", ":40.000Z"), "Edit", 191_500, 0, {
      linesAdded: 2,
      linesRemoved: 1,
      fileId: FILE_ONE,
      dirId: DIR_ONE,
      fileCategory: "source",
    }),
    mkCall("perf-typecheck-pass-1", "perf-deep-session", at(1, 10, 17).replace(":00.000Z", ":50.000Z"), "Bash", 191_800, 0, {
      errored: false,
      verificationKind: "typecheck",
      verificationPassed: true,
    }),
    // Flaky lint rerun without edit -> ignored cleanly.
    mkCall("perf-lint-fail", "perf-deep-session", at(1, 10, 18), "Bash", 192_000, 0, {
      errored: true,
      verificationKind: "lint",
      verificationPassed: false,
    }),
    mkCall("perf-lint-pass", "perf-deep-session", at(1, 10, 19), "Bash", 194_000, 0, {
      errored: false,
      verificationKind: "lint",
      verificationPassed: true,
    }),
    // Explicit compaction boundary.
    {
      kind: "session.compact",
      eventId: "perf-compact-1",
      sessionId: "perf-deep-session",
      at: at(1, 10, 20),
      trigger: "auto",
    },
    // Completed turn followed by second human prompt (4 min human wait).
    {
      kind: "session.turn",
      eventId: "perf-turn-1",
      sessionId: "perf-deep-session",
      at: at(1, 10, 21),
      outcome: "completed",
    },
    {
      kind: "session.prompt",
      eventId: "perf-prompt-2",
      sessionId: "perf-deep-session",
      at: at(1, 10, 25),
    },
    // Within-session undo paired with ship + retained survival.
    mkCall("perf-undo-1", "perf-deep-session", at(1, 10, 26), "Bash", 55_000, 0, {
      errored: false,
      undoKind: "restore",
    }),
    mkCall("perf-typecheck-pass", "perf-deep-session", at(1, 10, 27), "Bash", 58_000, 0, {
      errored: false,
      verificationKind: "typecheck",
      verificationPassed: true,
    }),
    {
      kind: "session.delta",
      eventId: "perf-delta-1",
      sessionId: "perf-deep-session",
      at: at(1, 10, 28),
      repoId: REPO_A,
      repoLabel: "seorak",
      gitContext: "clean",
      startGitContext: "clean",
      commitsLanded: 1,
      headMoved: true,
      filesTouchedUncommitted: 0,
      linesAddedUncommitted: 0,
      linesDeletedUncommitted: 0,
      generatedLinesExcludedUncommitted: 0,
    },
    {
      kind: "session.end",
      eventId: "perf-end-1",
      sessionId: "perf-deep-session",
      at: at(1, 10, 29),
      reason: "clear",
    },
    {
      kind: "session.linesurvival",
      eventId: "perf-survival-1",
      sessionId: "perf-deep-session",
      at: at(1, 11, 0),
      repoId: REPO_A,
      gitContext: "clean",
      rung: "3d",
      fate: "retained",
      commitsChecked: 1,
      linesAuthored: 30,
      linesSurviving: 28,
      commits: [{ id: "f".repeat(64), added: 30, contested: 0, authored: 30 }],
    },
  ];
}
