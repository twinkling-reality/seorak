/**
 * Which runs a clean rate divides: the overview, its rows per repository, the
 * agent trees, the scoreboard, and what `seorak scoreboard` prints (ADR 010).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveCapabilities,
  type RunVerificationReceipt,
  type SessionCapabilities,
  type SessionEvent,
  type ToolResultCapability,
} from "@seorak/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cmdScoreboard } from "../src/cli-tools/scoreboard.ts";
import { detectActiveContention } from "../src/integrity/contention.ts";
import { countsInCleanRate, showsPassingChecks } from "../src/integrity/receipt.ts";
import { buildLocalOverview } from "../src/local-projection.ts";
import { buildCliScoreboard } from "../src/local-readings/cli-scoreboard.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";

const REPO = "a".repeat(64);
const OTHER_REPO = "b".repeat(64);
const nowMs = Date.now();
const at = (minutesAgo: number) => new Date(nowMs - minutesAgo * 60_000).toISOString();
const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-clean-rate-"));
  dirs.push(dir);
  return dir;
}

function receipt(overrides: Partial<RunVerificationReceipt>): RunVerificationReceipt {
  return {
    status: "clean",
    editCalls: 0,
    verifiedKinds: [],
    verificationRunsTotal: 0,
    verificationRunsPassed: 0,
    lastVerificationPassed: null,
    unverifiedEditsAfterCheck: 0,
    hygiene: {
      diffInspected: true,
      testFilesDeleted: 0,
      testCasesDeleted: 0,
      skipsAdded: 1,
      suppressionsAdded: 0,
      editThrashFiles: 0,
      assertionsWeakened: 0,
      gateFilesModified: 0,
      emptyCatchesAdded: 0,
    },
    ...overrides,
  };
}

const PASSED = receipt({
  editCalls: 2,
  verifiedKinds: ["test"],
  verificationRunsTotal: 1,
  verificationRunsPassed: 1,
  lastVerificationPassed: true,
});
const FAILED = receipt({
  status: "unverified",
  editCalls: 2,
  verificationRunsTotal: 1,
  lastVerificationPassed: false,
});
const UNCHECKED = receipt({ status: "unverified", editCalls: 2 });
const UNKNOWN_RESULT = receipt({ status: "unverified", editCalls: 2, verificationRunsTotal: 2 });
const READ_ONLY = receipt({});

function declaring(verification: ToolResultCapability): SessionCapabilities {
  return { ...resolveCapabilities("claude-code"), verification };
}

function run(
  sessionId: string,
  stored: RunVerificationReceipt,
  options: {
    agent?: string;
    capabilities?: SessionCapabilities;
    repoId?: string;
    parent?: string;
    rescuedFromAgent?: string;
  } = {},
): SessionEvent[] {
  const repoId = options.repoId ?? REPO;
  const repoLabel = repoId === REPO ? "seorak" : "other";
  return [
    {
      kind: "session.start",
      eventId: `${sessionId}-start`,
      sessionId,
      at: at(20),
      repoId,
      repoLabel,
      agent: options.agent ?? "claude-code",
      agentVersion: "1.0.0",
      ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
      ...(options.parent === undefined
        ? {}
        : { parentSessionId: options.parent, rootSessionId: options.parent, depth: 1 }),
    },
    {
      kind: "tool.call",
      eventId: `${sessionId}-read`,
      sessionId,
      at: at(10),
      toolName: "Read",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
    },
    {
      kind: "session.integrity",
      eventId: `${sessionId}-integrity`,
      sessionId,
      at: at(5),
      repoId,
      repoLabel,
      receipt: stored,
      ...(options.rescuedFromAgent === undefined
        ? {}
        : {
            rescuedFromSessionId: "a-session-elsewhere",
            rescuedFromAgent: options.rescuedFromAgent,
            rescuedFilesCount: 1,
          }),
    },
  ];
}

function stored(events: SessionEvent[]): string {
  const dir = sandbox();
  expect(appendLocalEvents(events, dir)).toBe(events.length);
  return dir;
}

function liveTrees(dir: string) {
  const database = openLocalHistory(dir);
  try {
    return detectActiveContention(database, { nowMs }).subagentTrees;
  } finally {
    database.close();
  }
}

/** One run per row of the rule. Three count: one clean, two unverified. */
const EVERY_ROW: SessionEvent[] = [
  ...run("passed", PASSED),
  ...run("failed", FAILED, { parent: "passed" }),
  ...run("unchecked", UNCHECKED, { parent: "passed" }),
  ...run("unknown-result", UNKNOWN_RESULT, { parent: "passed", rescuedFromAgent: "cursor" }),
  ...run("read-only", READ_ONLY, { parent: "passed" }),
  ...run("codex-edits", UNCHECKED, { agent: "codex", parent: "passed" }),
];

describe("runs a clean rate divides", () => {
  it.each([
    ["a check passed", PASSED, "both", true],
    ["a check failed", FAILED, "both", true],
    ["edits and no check, from an agent that reports checks", UNCHECKED, "both", true],
    ["checks without a known result", UNKNOWN_RESULT, "both", false],
    ["no edit and no check", READ_ONLY, "both", false],
    ["edits, from an agent that cannot report checks", UNCHECKED, "none", false],
    ["a known result the agent only declared it could not report", PASSED, "none", true],
    ["a pass, from an agent that reports passes only", PASSED, "passes-only", false],
    ["a failure, from an agent that reports failures only", FAILED, "failures-only", false],
    ["edits and no check, from an agent that reports passes only", UNCHECKED, "passes-only", false],
  ] as const)("%s", (_name, stored, verification, counted) => {
    expect(countsInCleanRate(stored, verification)).toBe(counted);
  });

  it("keeps the overview's counts adding up and every receipt in its list", () => {
    const snapshot = buildLocalOverview({ directory: stored(EVERY_ROW), rangeDays: 7, nowMs });
    const counts = {
      sessionsEvaluated: 3,
      cleanCount: 1,
      staleVerificationCount: 0,
      hygieneWarningCount: 0,
      unverifiedCount: 2,
    };
    expect(snapshot.integrity).toMatchObject(counts);
    expect(snapshot.usage.projects.map((project) => project.integrity)).toEqual([
      { ...counts, rescueCount: 1 },
    ]);
    // What a run left behind does not depend on whether it could be verified.
    expect(snapshot.integrity.hygieneTotals).toMatchObject({
      diffInspectedSessions: 6,
      skipsAdded: 6,
    });
    expect(snapshot.integrity.rescues.totalCount).toBe(1);
    expect(snapshot.integrity.recentReceipts.map((row) => row.sessionId).sort()).toEqual([
      "codex-edits",
      "failed",
      "passed",
      "read-only",
      "unchecked",
      "unknown-result",
    ]);
    expect(snapshot.integrity.contention.subagentTrees).toHaveLength(1);
    expect(snapshot.integrity.contention.subagentTrees[0]).toMatchObject({
      totalNodes: 6,
      evaluatedNodes: 3,
      cleanNodes: 1,
      cleanRate: 1 / 3,
      verifiedNodes: 1,
      verifiedRate: 1 / 3,
    });
  });

  it("reads the live agent tree by the same runs", () => {
    const subagentTrees = liveTrees(stored(EVERY_ROW));
    expect(subagentTrees).toHaveLength(1);
    expect(subagentTrees[0]).toMatchObject({
      totalNodes: 6,
      evaluatedNodes: 3,
      cleanNodes: 1,
      cleanRate: 1 / 3,
      verifiedNodes: 1,
      verifiedRate: 1 / 3,
    });
  });

  it("counts the scoreboard's runs per agent and in total", () => {
    const board = buildCliScoreboard({ all: true, directory: stored(EVERY_ROW), nowMs });
    expect(board.integrity).toEqual({
      sessionsEvaluated: 3,
      cleanCount: 1,
      staleVerificationCount: 0,
      hygieneWarningCount: 0,
      unverifiedCount: 2,
      rescueCount: 1,
    });
    // The codex run stays in the list of agents, with nothing to rate it by.
    expect(
      board.byAgent.map(({ agent, sessions, cleanRunCount, evaluatedRunCount }) => ({
        agent,
        sessions,
        cleanRunCount,
        evaluatedRunCount,
      })),
    ).toEqual([
      { agent: "claude-code", sessions: 5, cleanRunCount: 1, evaluatedRunCount: 3 },
      { agent: "codex", sessions: 1, cleanRunCount: 0, evaluatedRunCount: 0 },
      { agent: "cursor", sessions: 0, cleanRunCount: 0, evaluatedRunCount: 0 },
    ]);
  });

  it("goes by what a session declared, not by its agent's name", () => {
    const dir = stored([
      ...run("codex-that-reports", UNCHECKED, {
        agent: "codex",
        capabilities: declaring("both"),
      }),
      ...run("claude-that-cannot", UNCHECKED, {
        capabilities: declaring("none"),
        parent: "codex-that-reports",
      }),
      ...run("one-sided", PASSED, {
        capabilities: declaring("passes-only"),
        parent: "codex-that-reports",
      }),
    ]);
    const { integrity } = buildLocalOverview({ directory: dir, rangeDays: 7, nowMs });
    expect(integrity).toMatchObject({ sessionsEvaluated: 1, cleanCount: 0, unverifiedCount: 1 });
    expect(integrity.contention.subagentTrees[0]).toMatchObject({
      evaluatedNodes: 1,
      verifiedNodes: 0,
      verifiedRate: 0,
    });
    const subagentTrees = liveTrees(dir);
    expect(subagentTrees[0]).toMatchObject({ evaluatedNodes: 1, verifiedNodes: 0 });
    expect(buildCliScoreboard({ all: true, directory: dir, nowMs }).integrity).toMatchObject({
      sessionsEvaluated: 1,
      unverifiedCount: 1,
    });
  });

  it("has no rate for a period in which nothing could be verified, and never 0 percent", () => {
    const dir = stored([
      ...run("read-only", READ_ONLY),
      ...run("codex-edits", UNCHECKED, { agent: "codex", parent: "read-only" }),
      ...run("elsewhere", PASSED, { repoId: OTHER_REPO }),
    ]);
    const snapshot = buildLocalOverview({ directory: dir, rangeDays: 7, nowMs });
    expect(
      snapshot.usage.projects.find((project) => project.repoId === REPO)!.integrity,
    ).toMatchObject({ sessionsEvaluated: 0, cleanCount: 0, unverifiedCount: 0 });
    expect(snapshot.integrity.contention.subagentTrees[0]).toMatchObject({
      evaluatedNodes: 0,
      cleanRate: null,
      verifiedRate: null,
    });

    vi.stubEnv("SEORAK_DIR", dir);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    expect(cmdScoreboard([], { all: true })).toBe(0);
    const row = (agent: string) => lines.find((line) => line.startsWith(`  ${agent}:`));
    expect(row("claude-code")).toContain("clean 1/1,");
    expect(row("codex")).toContain("clean n/a,");
  });
});

describe("showsPassingChecks", () => {
  it.each([
    ["both", true],
    ["passes-only", true],
    ["failures-only", false],
    ["none", false],
  ] as const)("%s: %s", (verification, shown) => {
    expect(showsPassingChecks(verification)).toBe(shown);
  });
});
