/**
 * The same history, read twice: once by the CLI builder an agent runs in a
 * terminal, once by the private query MCP and the loopback API serve.
 *
 * Both answers are printed under the same names, so a field may differ only where
 * a test here says so and pins what each side answers. Everything else has to be
 * equal, which is what stops one copy of a fold from being fixed alone.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  PrivatePreflightReading,
  RunVerificationReceipt,
  RunVerificationStatus,
  SessionCapabilities,
  SessionEvent,
  VerificationCheckKind,
} from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCliPreflight,
  buildCliScoreboard,
  buildCliVerify,
  cmdVerify,
  type CliPreflightResult,
} from "../src/cli-agent-tools.ts";
import { buildCliFleet } from "../src/cli-tools/fleet.ts";
import { toSessionIntegrity } from "../src/hooks.ts";
import {
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
  ensureLocalIntegrationSessionRefIn,
  type LocalIntegrationPrincipal,
} from "../src/local-integration-store.ts";
import {
  queryLocalPrivatePreflight,
  queryLocalPrivateRepoScoreboard,
  queryLocalPrivateVerifyRun,
} from "../src/local-private-queries.ts";
import { buildLocalScoreboardFold, LocalSessionOutcomeTooLargeError } from "../src/local-projection.ts";
import { completeStoredReceipt } from "../src/local-readings/verification.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";

const NOW_MS = Date.parse("2026-12-06T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;
const AUDIENCE = "http://127.0.0.1:4318/api/v1";
const REPO_A = "a".repeat(64);
const REPO_B = "b".repeat(64);
const FILE_1 = "1".repeat(64);
const FILE_2 = "2".repeat(64);

const daysAgo = (days: number): string => new Date(NOW_MS - days * DAY_MS).toISOString();

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-readings-parity-"));
  vi.stubEnv("SEORAK_DIR", directory);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function append(...events: SessionEvent[]): void {
  expect(appendLocalEvents(events, directory, NOW_MS)).toBe(events.length);
}

/**
 * Runs `read`, and commits `events` on another connection as it turns to the event rows,
 * or to the first statement that contains `statement`.
 */
function readWhileCommitting<T>(
  events: SessionEvent[],
  read: () => T,
  statement = "FROM local_event",
): T {
  const { prepare } = DatabaseSync.prototype;
  const spy = vi
    .spyOn(DatabaseSync.prototype, "prepare")
    .mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.includes(statement)) {
        spy.mockRestore();
        append(...events);
      }
      return prepare.call(this, sql);
    });
  try {
    return read();
  } finally {
    spy.mockRestore();
  }
}

function issuePrincipal(
  dates: { dataNotBefore?: string; dataNotAfter?: string } = {},
): LocalIntegrationPrincipal {
  const created = createLocalIntegrationCredential({
    ...dates,
    directory,
    audience: AUDIENCE,
    scopes: ["period:read"],
    expiresAt: new Date(NOW_MS + DAY_MS).toISOString(),
    nowMs: NOW_MS,
  });
  const auth = authorizeLocalIntegrationCredential(`Bearer ${created.token}`, {
    directory,
    audience: AUDIENCE,
    scope: "period:read",
    routeClass: "aggregate",
    nowMs: NOW_MS,
  });
  if (!auth.ok) throw new Error(`unexpected auth failure: ${auth.reason}`);
  return auth.principal;
}

function capabilities(costScope: "call" | "session"): SessionCapabilities {
  return {
    hasTokens: true,
    hasCacheTokens: true,
    cost: "estimated",
    toolResult: "both",
    endReason: true,
    duration: "measured",
    verification: "both",
    costScope,
    usageWindow: "none",
  };
}

function start(
  sessionId: string,
  days: number,
  agent: string,
  repoId: string,
  costScope: "call" | "session" = "call",
): Extract<SessionEvent, { kind: "session.start" }> {
  return {
    kind: "session.start",
    eventId: `${sessionId}-start`,
    sessionId,
    at: daysAgo(days),
    repoId,
    repoLabel: repoId === REPO_A ? "alpha" : "beta",
    agent,
    agentVersion: "1.0.0",
    capabilities: capabilities(costScope),
  };
}

type ToolCall = Extract<SessionEvent, { kind: "tool.call" }>;

function call(
  sessionId: string,
  suffix: string,
  days: number,
  fields: Partial<ToolCall> = {},
): ToolCall {
  return {
    kind: "tool.call",
    eventId: `${sessionId}-${suffix}`,
    sessionId,
    at: daysAgo(days),
    toolName: "Edit",
    errored: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    ...fields,
  };
}

function modelCall(model: string, inputTokens: number, outputTokens: number): Partial<ToolCall> {
  return {
    inputTokens,
    outputTokens,
    models: [
      { model, inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
    ],
  };
}

/** A cumulative carrier: every reading restates the session's totals so far. */
function tokens(sessionId: string, days: number, inputTokens: number): SessionEvent {
  return {
    kind: "session.tokens",
    eventId: `${sessionId}-tokens-${days}`,
    sessionId,
    at: daysAgo(days),
    models: [
      {
        model: "gpt-5-codex",
        inputTokens,
        outputTokens: inputTokens / 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    ],
  };
}

/** Keeps a session inside the window without giving it a tool call. */
function notified(sessionId: string, days: number): SessionEvent {
  return {
    kind: "session.notification",
    eventId: `${sessionId}-notified`,
    sessionId,
    at: daysAgo(days),
    notificationType: "idle_prompt",
  };
}

function delta(sessionId: string, days: number, repoId: string, commitsLanded: number): SessionEvent {
  return {
    kind: "session.delta",
    eventId: `${sessionId}-delta`,
    sessionId,
    at: daysAgo(days),
    repoId,
    repoLabel: repoId === REPO_A ? "alpha" : "beta",
    gitContext: "clean",
    startGitContext: "clean",
    headMoved: commitsLanded > 0,
    commitsLanded,
    filesTouchedUncommitted: 0,
    linesAddedUncommitted: 0,
    linesDeletedUncommitted: 0,
    generatedLinesExcludedUncommitted: 0,
  };
}

type Survival = Extract<SessionEvent, { kind: "session.linesurvival" }>;

function survival(
  sessionId: string,
  days: number,
  repoId: string,
  reading: Pick<
    Survival,
    "rung" | "fate" | "commitsChecked" | "linesAuthored" | "linesSurviving"
  >,
): SessionEvent {
  return {
    kind: "session.linesurvival",
    eventId: `${sessionId}-survival-${reading.rung}`,
    sessionId,
    at: daysAgo(days),
    repoId,
    gitContext: "clean",
    ...reading,
  };
}

function integrity(
  sessionId: string,
  days: number,
  repoId: string,
  status: RunVerificationStatus,
  rescued?: { sessionId: string; agent: string },
): Extract<SessionEvent, { kind: "session.integrity" }> {
  return {
    kind: "session.integrity",
    eventId: `${sessionId}-integrity`,
    sessionId,
    at: daysAgo(days),
    repoId,
    repoLabel: repoId === REPO_A ? "alpha" : "beta",
    receipt: {
      status,
      editCalls: 1,
      verifiedKinds: ["test"],
      verificationRunsTotal: 1,
      verificationRunsPassed: 1,
      lastVerificationPassed: true,
      unverifiedEditsAfterCheck: status === "stale_verification" ? 1 : 0,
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
    ...(rescued === undefined
      ? {}
      : {
          rescuedFromSessionId: rescued.sessionId,
          rescuedFromAgent: rescued.agent,
          rescuedFilesCount: 1,
        }),
  };
}

/**
 * One agent per question, so a row names the rule it tests:
 *  - claude-code: one commit checked at all three rungs, and a rescue in repo B.
 *  - gemini-cli: retained at 3d, unreachable by 30d.
 *  - cursor: two rungs inside the last week, and the session that needed rescuing.
 *  - codex: a carrier that started before every window and kept growing inside
 *    each one, and a zero-call session whose only tokens predate every window.
 */
function scoreboardHistory(): SessionEvent[] {
  return [
    start("three-rungs", 36, "claude-code", REPO_A),
    call("three-rungs", "edit", 35.9, {
      fileId: FILE_1,
      linesAdded: 100,
      linesRemoved: 0,
      ...modelCall("claude-opus-4-5", 4_000, 900),
    }),
    delta("three-rungs", 35.8, REPO_A, 1),
    survival("three-rungs", 32, REPO_A, {
      rung: "3d", fate: "retained", commitsChecked: 1, linesAuthored: 100, linesSurviving: 80,
    }),
    survival("three-rungs", 28, REPO_A, {
      rung: "7d", fate: "retained", commitsChecked: 1, linesAuthored: 100, linesSurviving: 60,
    }),
    survival("three-rungs", 5, REPO_A, {
      rung: "30d", fate: "retained", commitsChecked: 1, linesAuthored: 100, linesSurviving: 40,
    }),

    start("went-unreachable", 36, "gemini-cli", REPO_A),
    call("went-unreachable", "edit", 35.7, {
      fileId: FILE_1,
      linesAdded: 80,
      linesRemoved: 0,
      ...modelCall("a-model-with-no-list-price", 700, 70),
    }),
    delta("went-unreachable", 35.6, REPO_A, 4),
    survival("went-unreachable", 32, REPO_A, {
      rung: "3d", fate: "retained", commitsChecked: 4, linesAuthored: 80, linesSurviving: 60,
    }),
    survival("went-unreachable", 5, REPO_A, {
      rung: "30d", fate: "unreachable", commitsChecked: 4, linesAuthored: 80, linesSurviving: 0,
    }),

    start("recent-rungs", 9.2, "cursor", REPO_B),
    call("recent-rungs", "edit", 9.1, { fileId: FILE_2, linesAdded: 40, linesRemoved: 0 }),
    call("recent-rungs", "lint", 6.5, {
      toolName: "Bash", verificationKind: "lint", verificationPassed: false,
    }),
    delta("recent-rungs", 6.4, REPO_B, 0),
    survival("recent-rungs", 6, REPO_B, {
      rung: "3d", fate: "retained", commitsChecked: 4, linesAuthored: 40, linesSurviving: 36,
    }),
    survival("recent-rungs", 2, REPO_B, {
      rung: "7d", fate: "overwritten", commitsChecked: 4, linesAuthored: 40, linesSurviving: 20,
    }),
    integrity("recent-rungs", 6.3, REPO_B, "stale_verification"),

    start("rescuer", 3, "claude-code", REPO_B),
    // The file id straddling-carrier edits in repo A: one session in each repo is not rework.
    call("rescuer", "other-repo-edit", 2.9, { fileId: FILE_1, linesAdded: 3, linesRemoved: 1 }),
    call("rescuer", "edit", 2.8, {
      fileId: FILE_2,
      linesAdded: 12,
      linesRemoved: 9,
      ...modelCall("claude-opus-4-5", 1_500, 300),
    }),
    call("rescuer", "test", 2.7, {
      toolName: "Bash", verificationKind: "test", verificationPassed: true,
    }),
    integrity("rescuer", 2.6, REPO_B, "clean", { sessionId: "recent-rungs", agent: "cursor" }),

    start("straddling-carrier", 95, "codex", REPO_A, "session"),
    call("straddling-carrier", "first", 94.9, { toolName: "Bash" }),
    tokens("straddling-carrier", 94, 1_000),
    tokens("straddling-carrier", 40, 3_000),
    tokens("straddling-carrier", 12, 6_000),
    tokens("straddling-carrier", 2, 10_000),
    call("straddling-carrier", "last", 1.9, { fileId: FILE_1 }),

    start("zero-call", 100, "codex", REPO_A, "session"),
    tokens("zero-call", 99, 500),
    notified("zero-call", 1),
  ];
}

/** sessions, toolCalls, linesAuthored, linesSurviving, survivalRate. */
type AgentPins = Record<string, [number, number, number, number, number | null]>;

/**
 * What both answer, so that equal cannot mean equally wrong:
 *  - a session that straddles the window counts only the calls it made inside;
 *  - one session counts once, at the highest rung it reached, and one commit
 *    checked at all three rungs is still one commit;
 *  - work whose highest rung is unreachable is not rated from the lower ones;
 *  - a zero-call session counts when its tokens came before the window.
 */
const WINDOWS: ReadonlyArray<{
  rangeDays: 7 | 30 | 90;
  reworkHotspots: number;
  codexTokens: number;
  agents: AgentPins;
}> = [
  {
    rangeDays: 7,
    reworkHotspots: 0,
    codexTokens: 4_400,
    agents: {
      "claude-code": [1, 3, 100, 40, null],
      codex: [2, 1, 0, 0, null],
      cursor: [1, 1, 40, 20, 20 / 40],
    },
  },
  {
    rangeDays: 30,
    reworkHotspots: 1,
    codexTokens: 7_700,
    agents: {
      "claude-code": [1, 3, 100, 40, null],
      codex: [2, 1, 0, 0, null],
      cursor: [1, 2, 40, 20, 20 / 40],
    },
  },
  {
    rangeDays: 90,
    reworkHotspots: 2,
    codexTokens: 9_900,
    agents: {
      "claude-code": [2, 4, 100, 40, null],
      codex: [2, 1, 0, 0, null],
      cursor: [1, 2, 40, 20, 20 / 40],
      "gemini-cli": [1, 1, 0, 0, null],
    },
  },
];

describe("scoreboard: the CLI builder and the private query over one history", () => {
  it.each(WINDOWS)(
    "answer the same over $rangeDays days",
    async ({ rangeDays, reworkHotspots, codexTokens, agents }) => {
      const events = scoreboardHistory();
      expect(appendLocalEvents(events, directory, NOW_MS)).toBe(events.length);

      const {
        rangeDays: answeredRangeDays,
        scope,
        topReworkFilesCount,
        staleVerificationSessions,
        ...cliScoreboard
      } = buildCliScoreboard({ all: true, rangeDays, directory, nowMs: NOW_MS });
      const { scoreboard } = await queryLocalPrivateRepoScoreboard(
        issuePrincipal(),
        { rangeDays },
        { directory, now: new Date(NOW_MS) },
      );
      if (scoreboard === null) throw new Error("the private query answered no scoreboard");

      expect(answeredRangeDays).toBe(rangeDays);
      expect(scope).toBe("portfolio");
      expect(topReworkFilesCount).toBe(scoreboard.reworkHotspotCount);
      expect(staleVerificationSessions).toBe(scoreboard.integrity.staleVerificationCount);

      // Rework is counted per repo, a rescue once, and a straddling carrier only
      // for what it grew inside the window.
      expect(cliScoreboard.reworkHotspotCount).toBe(reworkHotspots);
      expect(cliScoreboard.integrity.rescueCount).toBe(1);
      expect(cliScoreboard.byModel.find((row) => row.agent === "codex")?.tokensTotal).toBe(
        codexTokens,
      );
      expect(
        Object.fromEntries(
          cliScoreboard.byAgent.map((row) => [
            row.agent,
            [
              row.sessions,
              row.toolCalls,
              row.linesAuthored,
              row.linesSurviving,
              row.survivalRate,
            ],
          ]),
        ),
      ).toEqual(agents);

      expect(cliScoreboard).toEqual(scoreboard);
    },
  );
});

describe("scoreboard: more sessions than one id list holds", () => {
  it("reads every session past the first 400", async () => {
    const count = 401;
    const events = Array.from({ length: count }, (_, i) => [
      // Last active before the window, so only its events inside find it. No
      // registry knows this agent: its own start says a carrier holds its spend.
      start(`carrier-${i}`, 40, "house-agent", REPO_A, "session"),
      tokens(`carrier-${i}`, 39, 1_000),
      tokens(`carrier-${i}`, 2, 3_000),
      delta(`carrier-${i}`, 2, REPO_A, 1),
      start(`quiet-${i}`, 40, "codex", REPO_A, "session"),
      tokens(`quiet-${i}`, 39, 500),
      notified(`quiet-${i}`, 1),
    ]).flat();
    expect(appendLocalEvents(events, directory, NOW_MS)).toBe(events.length);

    const { scoreboard } = await queryLocalPrivateRepoScoreboard(
      issuePrincipal(),
      { rangeDays: 7 },
      { directory, now: new Date(NOW_MS) },
    );

    const quiet = scoreboard?.byAgent.find((row) => row.agent === "codex");
    const carriers = scoreboard?.byAgent.find((row) => row.agent === "house-agent");
    expect(quiet?.sessions).toBe(count);
    expect(carriers?.shipDeterminableSessions).toBe(count);
    expect(scoreboard?.byModel).toEqual([
      expect.objectContaining({ agent: "house-agent", tokensTotal: count * 2_200 }),
    ]);
  });
});

describe("scoreboard: a session that commits while the CLI reads", () => {
  it("is in the next answer, and in no part of this one", () => {
    const shipped = (sessionId: string, days: number, agent: string) => [
      start(sessionId, days, agent, REPO_A),
      call(sessionId, "edit", days - 0.1),
      delta(sessionId, days - 0.2, REPO_A, 1),
    ];
    const read = () =>
      buildCliScoreboard({ all: true, rangeDays: 7, directory, nowMs: NOW_MS });
    append(...shipped("early", 2, "claude-code"));
    const before = read();

    // Half read, it would be a commit by an agent that ran no session.
    expect(readWhileCommitting(shipped("late", 1, "cursor"), read)).toEqual(before);
    expect(read().byAgent.map((row) => [row.agent, row.sessions, row.shippedSessions])).toEqual([
      ["claude-code", 1, 1],
      ["cursor", 1, 1],
    ]);
  });
});

describe("where SQLite refuses WAL, so a reader blocks every writer", () => {
  const week = { rangeDays: 7, nowMs: NOW_MS } as const;
  const boundary = {
    repoId: null,
    requestedSince: daysAgo(7),
    requestedUntil: daysAgo(0),
    confidentialSince: null,
    confidentialUntil: null,
  };
  it.each([
    ["the CLI counts", () => buildCliScoreboard({ all: true, directory, ...week })],
    [
      "a private or chat read counts",
      () => buildLocalScoreboardFold({ directory, boundary, ...week }),
    ],
    [
      "seorak verify judges a run",
      () => buildCliVerify({ sessionId: "early", skipGit: true, directory, nowMs: NOW_MS }),
    ],
  ])("a hook stores its event while %s", (_, count) => {
    const { prepare } = DatabaseSync.prototype;
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
      function (this: DatabaseSync, sql: string) {
        return prepare.call(this, sql.replace("journal_mode = WAL", "journal_mode = DELETE"));
      },
    );
    const { parse } = JSON;
    let storedWhileCounting: number | null = null;
    try {
      append(start("early", 2, "claude-code", REPO_A), call("early", "edit", 1.9));
      const database = openLocalHistory(directory);
      const journal = database.prepare("PRAGMA journal_mode").get();
      database.close();
      expect(journal).toEqual({ journal_mode: "delete" });

      // Counting starts at the first call it parses.
      const counting = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
        if (text.includes('"tool.call"')) {
          counting.mockRestore();
          storedWhileCounting = appendLocalEvents([notified("early", 1)], directory, NOW_MS);
        }
        return parse(text, reviver);
      });
      count();
    } finally {
      vi.restoreAllMocks();
    }
    expect(storedWhileCounting).toBe(1);
  });
});

const RUN = "one-run";

/** The checkpoint a session stored of itself, which counts one edit and one check unless told. */
function stored(
  suffix: string,
  days: number,
  status: RunVerificationStatus,
  counted: Partial<RunVerificationReceipt> = {},
): SessionEvent {
  const event = integrity(RUN, days, REPO_A, status);
  return {
    ...event,
    eventId: `${RUN}-${suffix}`,
    receipt: { ...event.receipt, ...counted },
  };
}

const edited = (suffix: string, days: number) =>
  call(RUN, suffix, days, { fileId: FILE_1, linesAdded: 1, linesRemoved: 0 });
const tested = (suffix: string, days: number, passed = true) =>
  call(RUN, suffix, days, {
    toolName: "Bash", verificationKind: "test", verificationPassed: passed, errored: !passed,
  });

const RUNS: ReadonlyArray<{
  history: string;
  events: SessionEvent[];
  status: RunVerificationStatus;
  verifiedKinds: VerificationCheckKind[];
}> = [
  {
    history: "no stored receipt",
    events: [edited("edit", 1.9), tested("test", 1.8), edited("late-edit", 1.7)],
    status: "stale_verification",
    verifiedKinds: ["test"],
  },
  {
    history: "a stored receipt that still holds",
    events: [
      edited("edit", 1.9),
      tested("test", 1.8),
      stored("receipt-1", 1.6, "unverified"),
      edited("late-edit", 1.55),
      // Stored at one instant and appended newest id first.
      stored("receipt-3", 1.5, "hygiene_warning", { editCalls: 2, verifiedKinds: ["lint", "test"] }),
      stored("receipt-2", 1.5, "clean", { editCalls: 2 }),
    ],
    status: "hygiene_warning",
    verifiedKinds: ["test", "lint"],
  },
  {
    history: "a receipt a later call outdated",
    events: [
      edited("edit", 1.9),
      stored("receipt", 1.8, "unverified"),
      tested("test", 1.7),
    ],
    status: "clean",
    verifiedKinds: ["test"],
  },
  {
    history: "a receipt outdated by a call that is neither an edit nor a check",
    events: [
      edited("edit", 1.9),
      stored("receipt", 1.8, "clean"),
      call(RUN, "read", 1.7, { toolName: "Read" }),
    ],
    status: "unverified",
    verifiedKinds: [],
  },
  {
    history: "an edit stored late, so dated before its session row starts",
    events: [edited("edit", 2.1)],
    status: "unverified",
    verifiedKinds: [],
  },
  {
    history: "an edit whose time is spelled to sort after its session row's last event",
    events: [
      edited("edit", 1.9),
      tested("test", 1.8),
      { ...edited("late-edit", 1.7), at: daysAgo(1.7).replace(/\.\d+Z$/, "Z") },
    ],
    status: "stale_verification",
    verifiedKinds: ["test"],
  },
];

describe("verify: the CLI builder and the private query over one session", () => {
  function sessionRef() {
    const database = openLocalHistory(directory);
    try {
      return ensureLocalIntegrationSessionRefIn(database, RUN, new Date(NOW_MS).toISOString());
    } finally {
      database.close();
    }
  }

  const cliVerify = () =>
    buildCliVerify({ sessionId: RUN, skipGit: true, directory, nowMs: NOW_MS });
  const privateVerify = (principal = issuePrincipal()) =>
    queryLocalPrivateVerifyRun(principal, sessionRef(), {
      directory,
      now: new Date(NOW_MS),
    });

  it.each(RUNS)("answer the same for a run with $history", async ({ events, status, verifiedKinds }) => {
    append(start(RUN, 2, "claude-code", REPO_A), ...events);

    const cli = cliVerify();
    const privateQuery = await privateVerify();

    expect(cli?.receipt).toMatchObject({ status, verifiedKinds });
    expect(cli?.receipt).toEqual(privateQuery.receipt);
    expect(cli?.handoff).toEqual(privateQuery.handoff);
    expect(cli?.resources).toEqual(privateQuery.resources);
  });

  it("differ for a credential cut to dates that do not hold all of the run", async () => {
    append(
      start(RUN, 2, "claude-code", REPO_A),
      edited("early-edit", 2.1),
      edited("edit", 1.9),
      tested("test", 1.8),
    );
    expect((await privateVerify()).receipt).toEqual(cliVerify()?.receipt);
    const since = (days: number) =>
      privateVerify(issuePrincipal({ dataNotBefore: daysAgo(days), dataNotAfter: daysAgo(-1) }));
    expect((await since(2.1)).receipt).toEqual(cliVerify()?.receipt);
    expect((await since(2.05)).receipt).toBeNull();
  });

  it("the CLI answers from one instant when a receipt and a later edit commit as it reads", () => {
    append(
      start(RUN, 2, "claude-code", REPO_A),
      edited("edit", 1.9),
      tested("test", 1.8),
      edited("late-edit", 1.7),
    );
    const before = cliVerify();
    expect(before?.receipt.status).toBe("stale_verification");

    expect(
      readWhileCommitting([stored("receipt", 1.6, "clean"), edited("last-edit", 1.5)], cliVerify),
    ).toEqual(before);
    expect(cliVerify()?.receipt).toMatchObject({ status: "stale_verification", editCalls: 3 });
  });

  type Filler = (index: number, days: number) => SessionEvent;
  const read: Filler = (index, days) => call(RUN, `read-${index}`, days, { toolName: "Read" });
  const prompted: Filler = (index, days) => ({
    kind: "session.prompt",
    eventId: `${RUN}-prompt-${index}`,
    sessionId: RUN,
    at: daysAgo(days),
  });
  /** A heavy command the run started. It carries the run's id, but its session row counts no such event. */
  const commanded: Filler = (index, days) => ({
    kind: "machine.command",
    eventId: `${RUN}-command-${index}`,
    sessionId: RUN,
    at: daysAgo(days),
    deviceId: "device",
    commandRunId: `command-${index}`,
    command: "vitest",
    startedAt: daysAgo(days),
    endedAt: null,
    durationSeconds: 0,
    avgCores: 1,
    peakCores: 1,
    peakMemoryBytes: null,
    cpuCores: 8,
    load1mAtStart: null,
    startedIntoFullMachine: false,
    ranDuringSaturation: false,
    repoId: REPO_A,
    repoLabel: "alpha",
    joinedSessionId: RUN,
    agent: "claude-code",
  });
  /** Under 10,000 calls, so the private query does not refuse the run. */
  const halfReads = (other: Filler): Filler => (index, days) =>
    index < 5_000 ? read(index, days) : other(index, days);

  /**
   * An edit and a passing check, then `filler`, a second apart: 10,001 events, one
   * more than a SessionEnd receipt once covered.
   */
  function appendLongRun(agent: string, filler: Filler, ...after: SessionEvent[]): void {
    const second = (index: number) => 1 - index / 86_400;
    append(
      start(RUN, 2, agent, REPO_A),
      edited("edit", second(0)),
      tested("test", second(1)),
      ...Array.from({ length: 9_998 }, (_, index) => filler(index, second(index + 2))),
      ...after,
    );
  }

  it("differ past 10,000 calls: the CLI reads to the last edit, the private query refuses", async () => {
    // The hook's receipt counts the check that is dated before the session row, so a
    // recount without it finds fewer checks and gives way to that receipt.
    appendLongRun("claude-code", read, tested("early-test", 2.1), edited("late-edit", 0.5));
    const stale = {
      status: "stale_verification",
      editCalls: 2,
      unverifiedEditsAfterCheck: 1,
    };
    expect(cliVerify()?.receipt).toMatchObject(stale);
    await expect(privateVerify()).rejects.toThrow(LocalSessionOutcomeTooLargeError);

    // Ending the run verifies nothing, however much of it the hook's receipt covers.
    const receipt = toSessionIntegrity({ phase: "end", sessionId: RUN, cwd: directory });
    if (receipt === undefined) throw new Error("the SessionEnd hook derived no receipt");
    append({ ...receipt, at: daysAgo(0.4) });
    expect(cliVerify()?.receipt).toMatchObject(stale);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(cmdVerify([], { session: RUN, cwd: directory, strict: true })).toBe(1);
      expect(log.mock.calls.flat().join("\n")).toContain("stale_verification [handoff: blocked]");
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    { agent: "claude-code", others: "prompts", filler: prompted },
    { agent: "cursor", others: "heavy commands", filler: commanded },
    { agent: "gemini-cli", others: "heavy commands", filler: commanded },
  ])("agree once a stored receipt stops before a $agent run with $others does: both count the rest", async ({ agent, filler }) => {
    appendLongRun(
      agent,
      halfReads(filler),
      edited("late-edit", 0.5),
      edited("later-edit", 0.49),
      stored("receipt", 0.4, "clean"),
    );
    expect(cliVerify()?.receipt).toMatchObject({
      status: "stale_verification",
      editCalls: 3,
      unverifiedEditsAfterCheck: 2,
    });
    expect((await privateVerify()).receipt).toEqual(cliVerify()?.receipt);

    // A pass that the next receipt missed as well does not clear what that receipt says.
    append(tested("late-test", 0.3), stored("late-receipt", 0.2, "unverified"));
    expect(cliVerify()?.receipt).toMatchObject({ status: "unverified", editCalls: 1 });
    expect((await privateVerify()).receipt).toEqual(cliVerify()?.receipt);
  });

  it("lose no receipt that a CLI run stored after its 10,000th call", () => {
    appendLongRun("claude-code", read, stored("receipt", 0.5, "hygiene_warning"));
    expect(cliVerify()?.receipt).toMatchObject({
      status: "hygiene_warning",
      hygiene: { diffInspected: true },
    });
  });

  it("agree on the receipt a Codex tailer stored of a long run, which counted every line of it", async () => {
    // A patch that failed is a call without an error mark, so only the tailer knows it is no edit.
    appendLongRun(
      "codex",
      halfReads(prompted),
      call(RUN, "failed-patch", 0.5, { toolName: "ApplyPatch" }),
      stored("receipt", 0.4, "clean"),
    );
    expect(cliVerify()?.receipt).toMatchObject({ status: "clean", editCalls: 1 });
    expect(cliVerify()?.receipt).toEqual((await privateVerify()).receipt);
  });

  /** A check that failed, stored late: its time lies between the pass and the receipt. */
  const failedLate = tested("late-failure", 1.5, false);
  const passed = () => [start(RUN, 2, "claude-code", REPO_A), edited("edit", 1.9), tested("test", 1.8)];
  const receiptOf = async () => {
    const cli = cliVerify();
    expect((await privateVerify()).receipt).toEqual(cli?.receipt);
    return cli;
  };

  it.each<[string, () => void]>([
    ["after the receipt", () => {
      append(...passed(), stored("receipt", 1, "clean"));
      append(failedLate);
    }],
    ["after the receipt of a run that ended", () => {
      const end: SessionEvent = {
        kind: "session.end", eventId: `${RUN}-end`, sessionId: RUN, at: daysAgo(1), reason: "other",
      };
      append(...passed(), end, stored("receipt", 1, "clean"));
      append(failedLate);
    }],
    ["with the receipt, behind it", () => append(...passed(), stored("receipt", 1, "clean"), failedLate)],
    // The hook reads the run, then inspects the diff, then stores what it found.
    ["before the receipt, but after the run was read for it", () => {
      append(...passed(), failedLate);
      append(stored("receipt", 1, "clean"));
    }],
    ["by an import that brings the receipt first", () => {
      append(stored("receipt", 1, "clean"));
      append(...passed(), failedLate);
    }],
  ])("count a failed check that was stored %s, which does not hold it", async (_name, record) => {
    record();
    const answer = await receiptOf();
    expect(answer?.receipt).toMatchObject({
      status: "unverified",
      lastVerificationPassed: false,
      verificationRunsTotal: 2,
      hygiene: { diffInspected: true },
    });
    expect(answer?.readyToFinish).toBe(false);
    expect(answer?.openFailures).toEqual(["test"]);
    expect(await privateVerify()).toMatchObject({
      openFailures: ["test"],
      openFailuresAdvice: "to record a pass, run test in a command of its own, without a pipe",
    });
  });

  it("count the failure of a check that still ran when the tailer stored the receipt", async () => {
    const hour = 1 / 24;
    append(
      start(RUN, 2, "codex", REPO_A), edited("edit", 1.9), tested("test", 1.8),
      stored("receipt", 1.7 - hour / 2, "clean", { verificationRunsTotal: 2 }),
    );
    expect((await receiptOf())?.readyToFinish).toBe(true);
    append(tested("long", 1.7, false));
    const answer = await receiptOf();
    expect(answer?.receipt).toMatchObject({ status: "unverified", lastVerificationPassed: false });
    expect(answer).toMatchObject({ readyToFinish: false, openFailures: ["test"] });
    expect((await privateVerify()).openFailures).toEqual(["test"]);
  });

  it.each([
    ["its receipt", []],
    ["the last of its two receipts", [stored("older-receipt", 1.95, "unverified")]],
  ])("leave a run as it was when %s knew of the failure under an older rule", async (_name, before) => {
    const linted = { ...tested("lint", 1.7), verificationKind: "lint" } as SessionEvent;
    append(
      start(RUN, 2, "codex", REPO_A), ...before, edited("edit", 1.9), tested("test", 1.8, false), linted,
      stored("receipt", 1, "clean", { verificationRunsTotal: 2, verificationRunsPassed: 1 }),
    );
    expect((await receiptOf())?.readyToFinish).toBe(true);
  });

  it("give no advice that cannot work for an agent whose passing checks are not on record", async () => {
    const { capabilities: _declared, ...undeclared } = start(RUN, 2, "codex", REPO_A);
    append(undeclared, edited("edit", 1.9), tested("test", 1.8, false));
    const answer = await privateVerify();
    expect(answer).toMatchObject({ passingChecksObservable: false, openFailures: ["test"] });
    expect(answer).not.toHaveProperty("openFailuresAdvice");
  });

  it("name no check when a stored receipt counts one that no call shows", async () => {
    const counted = { verificationRunsTotal: 3, verificationRunsPassed: 1, lastVerificationPassed: false };
    append(...passed(), tested("late", 1.5, false), stored("receipt", 1, "unverified", counted));
    expect((await privateVerify()).handoff?.blockingReasons).toContain("last_verification_failed");
    expect(await privateVerify()).not.toHaveProperty("openFailures");
    expect(cliVerify()).not.toHaveProperty("openFailures");
  });

  it("count an edit made after the clock was set back, which the receipt does not hold", async () => {
    append(...passed(), stored("receipt", 1, "clean"));
    append(edited("edit-after-clock-step", 1.7));
    expect((await receiptOf())?.receipt).toMatchObject({ status: "stale_verification", editCalls: 2 });
  });

  it("keep what the diff of a stored receipt showed when a late check passed", async () => {
    const { hygiene } = integrity(RUN, 1, REPO_A, "clean").receipt;
    append(...passed(), stored("receipt", 1, "hygiene_warning", { hygiene: { ...hygiene, skipsAdded: 1 } }));
    append(tested("late-pass", 1.5));
    const answer = await receiptOf();
    expect(answer?.receipt).toMatchObject({ status: "hygiene_warning", verificationRunsTotal: 2 });
    expect(answer?.blockingReasons).toEqual(["skips_added"]);
  });

  it("keep a stored receipt that holds every edit and check, whatever else was stored late", async () => {
    append(stored("receipt", 1, "hygiene_warning"));
    append(...passed());
    append(call(RUN, "late-read", 1.5, { toolName: "Read" }));
    expect((await receiptOf())?.receipt).toEqual(integrity(RUN, 1, REPO_A, "hygiene_warning").receipt);
  });

  it("count a late Codex patch only when it changed a file: a failed one has no error mark", async () => {
    append(start(RUN, 2, "codex", REPO_A), edited("edit", 1.9), tested("test", 1.8), stored("receipt", 1, "clean"));
    const { errored: _errored, ...failedPatch } = call(RUN, "failed-patch", 1.5, { toolName: "ApplyPatch" });
    append(failedPatch);
    expect((await receiptOf())?.receipt).toMatchObject({ status: "clean", editCalls: 1 });
    append(call(RUN, "patch", 1.4, { toolName: "ApplyPatch", fileId: FILE_2 }));
    expect((await receiptOf())?.receipt).toMatchObject({ status: "stale_verification", editCalls: 2 });
  });

  it.each<[string, Partial<RunVerificationReceipt>, SessionEvent[], Partial<RunVerificationReceipt>]>([
    ["keep a failure that no call shows",
      { status: "unverified", editCalls: 0, verificationRunsPassed: 0, lastVerificationPassed: false, verifiedKinds: [] },
      [], { status: "unverified", lastVerificationPassed: false }],
    ["keep a warning that only the label gives",
      { status: "hygiene_warning" }, [tested("late-pass", 1.5)], { status: "hygiene_warning" }],
    ["keep a blocking label that no count explains",
      { status: "unverified", editCalls: 0, verificationRunsTotal: 0, verificationRunsPassed: 0, lastVerificationPassed: false, verifiedKinds: [] },
      [tested("late-pass", 1.5)], { status: "unverified", lastVerificationPassed: false }],
    ["take a late failure beside an edit that no call shows",
      { editCalls: 2 }, [failedLate], { status: "unverified", lastVerificationPassed: false }],
    ["take a late edit beside a check that no call shows",
      { verificationRunsTotal: 2, verificationRunsPassed: 2 }, [edited("late-edit", 1.5)], { status: "stale_verification" }],
    ["name a check no longer as passed that failed late, beside an edit that no call shows",
      { status: "unverified", editCalls: 3, verificationRunsTotal: 2, lastVerificationPassed: false },
      [failedLate], { status: "unverified", lastVerificationPassed: false, verifiedKinds: [] }],
    ["take a late failure beside a pass that no call shows",
      { verificationRunsTotal: 2, verificationRunsPassed: 2 }, [failedLate], { status: "unverified" }],
  ])("%s in a stored receipt", async (_name, counted, late, expected) => {
    append(...passed(), stored("receipt", 1, "clean", counted));
    if (late.length > 0) append(...late);
    expect((await receiptOf())?.receipt).toMatchObject(expected);
  });

  it("give no receipt that counts a failure from before a credential's dates", async () => {
    append(
      start(RUN, 2, "claude-code", REPO_A),
      call(RUN, "hidden-lint", 2.1, {
        toolName: "Bash", verificationKind: "lint", verificationPassed: false, errored: true,
      }),
      tested("test", 1.8),
      stored("receipt", 1, "unverified", {
        editCalls: 0, verificationRunsTotal: 2, lastVerificationPassed: false,
      }),
    );
    append(tested("late-1", 1.5), tested("late-2", 1.4));
    const dated = issuePrincipal({ dataNotBefore: daysAgo(2.05), dataNotAfter: daysAgo(-1) });
    expect((await privateVerify(dated)).receipt).toBeNull();
    expect((await receiptOf())?.receipt).toMatchObject({ status: "unverified", verificationRunsTotal: 4 });
  });

  it.each<{ counted: string; receipt: Partial<RunVerificationReceipt>; calls: ToolCall[] }>([
    {
      counted: "a check",
      receipt: { verificationRunsTotal: 1 },
      calls: [edited("edit-1", 1)],
    },
    {
      counted: "an edit",
      receipt: { editCalls: 1 },
      calls: ["check-1", "check-2", "check-3"].map((suffix) => tested(suffix, 1)),
    },
  ])("keep a stored receipt when it counted $counted no call shows", ({ receipt, calls }) => {
    const kept = { ...integrity(RUN, 1, REPO_A, "clean").receipt, ...receipt };
    expect(completeStoredReceipt(kept, calls, "claude-code")).toBe(kept);
  });
});

/** An answer cut to what both sides say: the CLI names sessions, the private query holds references. */
function shared(answer: CliPreflightResult | PrivatePreflightReading) {
  const { status, verdict, blockingReasons, cautionReasons } = answer;
  const { machine, resources, quotaHeadroom, recentVerification } = answer;
  return {
    status, verdict, blockingReasons, cautionReasons,
    machine, resources, quotaHeadroom, recentVerification,
    activeSessions: answer.activeSessions.map(({ agent, status, depth }) => ({ agent, status, depth })),
    collisions: answer.collisions.map(({ overlappingFileCount, agents, sameRootTree }) =>
      ({ overlappingFileCount, agents, sameRootTree })),
  };
}

function preflights() {
  const cli = buildCliPreflight({ repoId: null, directory, nowMs: NOW_MS });
  const { preflight } = queryLocalPrivatePreflight(issuePrincipal(), {}, {
    directory,
    now: new Date(NOW_MS),
  });
  if (preflight === null) throw new Error("unexpected unavailable preflight");
  return { cli: shared(cli), query: shared(preflight) };
}

type StoredEvent = { kind: string; eventId: string; sessionId: string; at: string } & Record<string, unknown>;

/** Stores a row that `appendLocalEvents` refuses, because the shared event schema does. */
function appendUnchecked(event: StoredEvent): void {
  const database = openLocalHistory(directory);
  try {
    database
      .prepare(
        `INSERT INTO local_event (event_id, session_id, kind, at, payload_json, captured_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(event.eventId, event.sessionId, event.kind, event.at, JSON.stringify(event), event.at);
  } finally {
    database.close();
  }
}

describe("preflight: the CLI builder and the private query over one machine", () => {
  it("warn of the hygiene and the unchecked edits of a run whose label is a failed check", () => {
    const failed = stored("failed", 0.05, "unverified", {
      lastVerificationPassed: false,
      unverifiedEditsAfterCheck: 1,
    }) as Extract<SessionEvent, { kind: "session.integrity" }>;
    append(start(RUN, 0.1, "claude-code", REPO_A), {
      ...failed,
      receipt: { ...failed.receipt, hygiene: { ...failed.receipt.hygiene, skipsAdded: 1 } },
    });
    const { cli, query } = preflights();
    expect(cli.cautionReasons).toEqual(
      expect.arrayContaining(["recent_stale_verification", "recent_hygiene_warning"]),
    );
    expect(cli.recentVerification).toMatchObject({ staleVerificationCount: 0, hygieneWarningCount: 0 });
    expect(query).toEqual(cli);
    expect(buildCliPreflight({ repoId: null, directory, nowMs: NOW_MS }).recommendation).toBe(
      "reverify_recent_stale",
    );
  });

  const minutes = (count: number): number => count / (24 * 60);

  // No live sample, so the load of the machine that runs this test decides nothing.
  beforeEach(() => {
    vi.stubEnv("SEORAK_MACHINE", "0");
  });

  it("keep an agent tree whole when an active session's parent went quiet days ago", () => {
    append(
      start("root", 4, "claude-code", REPO_A),
      { ...start("parent", 3, "claude-code", REPO_A), parentSessionId: "root", depth: 1 },
      { ...start("leaf", 2, "claude-code", REPO_A), parentSessionId: "parent", depth: 2 },
      call("root", "edit", minutes(5), { fileId: FILE_1 }),
      call("leaf", "edit", minutes(6), { fileId: FILE_1 }),
    );
    const { cli, query } = preflights();
    expect(cli).toMatchObject({
      verdict: "caution",
      blockingReasons: [],
      collisions: [{ overlappingFileCount: 1, sameRootTree: true }],
    });
    expect(cli).toEqual(query);
  });

  /** Sessions that each name only the one before as parent, all quiet for days, oldest first. */
  const quietChain = (top: string, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...start(`quiet-${index + 1}`, 9 - index / 10, "codex", REPO_B),
      parentSessionId: index === 0 ? top : `quiet-${index}`,
      depth: index + 1,
    }));

  it.each([
    { quiet: 2, sameRootTree: true, verdict: "caution" },
    { quiet: 16, sameRootTree: true, verdict: "caution" },
    // Every surface reads 16 levels up, and two trees is the safe answer past them.
    { quiet: 17, sameRootTree: false, verdict: "hold" },
  ])("answer sameRootTree $sameRootTree, as seorak fleet does, with $quiet quiet parents between", (tree) => {
    append(
      start("top", 10, "claude-code", REPO_A),
      ...quietChain("top", tree.quiet),
      { ...start("worker", 2, "claude-code", REPO_A), parentSessionId: `quiet-${tree.quiet}` },
      call("top", "edit", minutes(5), { fileId: FILE_1 }),
      call("worker", "edit", minutes(6), { fileId: FILE_1 }),
    );
    const { cli, query } = preflights();
    expect(cli).toMatchObject({
      verdict: tree.verdict,
      collisions: [{ sameRootTree: tree.sameRootTree }],
    });
    expect(cli).toEqual(query);
    expect(buildCliFleet({ directory, nowMs: NOW_MS }).collisions).toMatchObject([
      { sameRootTree: tree.sameRootTree },
    ]);
  });

  it("keep a worker with its own lead, as seorak fleet does, when both are far below the top", () => {
    append(
      start("top", 10, "claude-code", REPO_A),
      ...quietChain("top", 19),
      { ...start("lead", 2, "claude-code", REPO_A), parentSessionId: "quiet-19" },
      { ...start("worker", 1.5, "claude-code", REPO_A), parentSessionId: "lead" },
      call("lead", "edit", minutes(5), { fileId: FILE_1 }),
      call("worker", "edit", minutes(6), { fileId: FILE_1 }),
    );
    const { cli, query } = preflights();
    expect(cli).toMatchObject({ verdict: "caution", collisions: [{ sameRootTree: true }] });
    expect(cli).toEqual(query);
    expect(buildCliFleet({ directory, nowMs: NOW_MS }).collisions).toMatchObject([
      { sameRootTree: true },
    ]);
  });

  it("the CLI answers from one instant when a session names its parent and edits as it reads", () => {
    append(
      start("lead", 2, "claude-code", REPO_A),
      start("worker", 1.5, "claude-code", REPO_A),
      call("lead", "edit", minutes(5), { fileId: FILE_1 }),
      call("worker", "read", minutes(6), { toolName: "Read" }),
    );
    const read = () => buildCliPreflight({ repoId: null, directory, nowMs: NOW_MS });
    const before = read();
    expect(before).toMatchObject({ verdict: "caution", collisions: [] });
    const resumed: SessionEvent[] = [
      {
        ...start("worker", minutes(4), "claude-code", REPO_A),
        eventId: "worker-resumed", parentSessionId: "lead", depth: 1,
      },
      call("worker", "edit", minutes(3), { fileId: FILE_1 }),
    ];

    // Half read, the edit is there and the parent is not: two agents that must wait.
    expect(readWhileCommitting(resumed, read, "kind = 'tool.call'")).toEqual(before);
    expect(read()).toMatchObject({ verdict: "caution", collisions: [{ sameRootTree: true }] });
  });

  it("count the usable window of a quota reading whose other window is malformed", () => {
    const resetsAt = daysAgo(-1);
    append(start("run", 1, "codex", REPO_A));
    appendUnchecked({
      kind: "agent.quota",
      eventId: "quota",
      sessionId: "run",
      at: daysAgo(minutes(1)),
      tool: "codex",
      windows: [
        { windowMinutes: 300, usedPercent: 140, resetsAt },
        { windowMinutes: 10_080, usedPercent: 96, resetsAt },
      ],
    });
    const { cli, query } = preflights();
    expect(cli).toMatchObject({
      verdict: "hold",
      blockingReasons: ["quota_exhausted"],
      quotaHeadroom: [{ window: "weekly", usedPercent: 96, remainingUpperBoundPercent: 4 }],
    });
    expect(cli).toEqual(query);
  });

  it("leave out a receipt whose repository is not a hash", () => {
    append(
      start("hashed", 0.9, "claude-code", REPO_A),
      integrity("hashed", 0.5, REPO_A, "clean"),
      start("named", 0.9, "claude-code", REPO_A),
    );
    appendUnchecked({ ...integrity("named", 0.5, "client-repo", "stale_verification") });
    const { cli, query } = preflights();
    expect(cli).toMatchObject({
      verdict: "proceed",
      recentVerification: { checkedSessionCount: 1, cleanCount: 1, staleVerificationCount: 0 },
    });
    expect(cli).toEqual(query);
  });

  it("differ on a machine that stored no reading: only the CLI samples it", () => {
    vi.stubEnv("SEORAK_MACHINE", "1");
    append(start("run", 1, "claude-code", REPO_A));
    const { cli, query } = preflights();
    expect(cli.machine).toMatchObject({ observed: true, latestLoad1m: expect.any(Number) });
    expect(query.machine).toMatchObject({ observed: false, latestLoad1m: null });
  });

  it("differ in which repository's collisions come first: the newest for the CLI, the most files for the private query", () => {
    const pair = (repoId: string, files: string[], ago: number): SessionEvent[] =>
      [`${repoId[0]}1`, `${repoId[0]}2`].flatMap((sessionId) => [
        start(sessionId, 0.5, "claude-code", repoId),
        ...files.map((fileId) => call(sessionId, `edit-${fileId[0]}`, minutes(ago), { fileId })),
      ]);
    append(...pair(REPO_A, [FILE_1], 5), ...pair(REPO_B, [FILE_1, FILE_2], 10));
    const { cli, query } = preflights();
    expect(cli.collisions.map((group) => group.overlappingFileCount)).toEqual([1, 2]);
    expect(query.collisions.map((group) => group.overlappingFileCount)).toEqual([2, 1]);
  });
});
