import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ABANDONED_THRESHOLD_MS,
  NON_REPO_PROJECT_ID,
  type SessionDeltaEvent,
  type SessionEvent,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { assertEmitSafe } from "../src/emit.ts";
import {
  RESCUE_LOOKBACK_WINDOW_MS,
  deriveSessionIntegrityEvent,
  detectActiveContention,
  detectCrossAgentRescue,
} from "../src/integrity/index.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";

let sandboxSeorakDir: string;
let savedSeorakDir: string | undefined;

beforeAll(() => {
  savedSeorakDir = process.env.SEORAK_DIR;
  sandboxSeorakDir = mkdtempSync(join(tmpdir(), "seorak-contention-dir-"));
  process.env.SEORAK_DIR = sandboxSeorakDir;
});

afterAll(() => {
  if (savedSeorakDir === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = savedSeorakDir;
  rmSync(sandboxSeorakDir, { recursive: true, force: true });
});

const REPO_A = "a".repeat(64);
const REPO_B = "b".repeat(64);
const FILE_1 = "1".repeat(64);
const FILE_2 = "2".repeat(64);
const FILE_3 = "3".repeat(64);

const BASE_NOW_MS = Date.parse("2026-12-01T15:00:00.000Z");

const scratchDirs: string[] = [];

function makeStoreDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-integrity-db-"));
  scratchDirs.push(dir);
  return dir;
}

function isoBefore(msBeforeNow: number): string {
  return new Date(BASE_NOW_MS - msBeforeNow).toISOString();
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("detectActiveContention (live collisions, concurrent repos, subagent DAGs)", () => {
  it("detects independent cross-session file collisions (sameRootTree: false) and concurrent repos", () => {
    const dir = makeStoreDir();
    const events: SessionEvent[] = [
      // Active session 1 (claude-code) in REPO_A
      {
        kind: "session.start",
        eventId: "s1-start",
        sessionId: "sess-alpha",
        at: isoBefore(5 * 60_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      {
        kind: "tool.call",
        eventId: "s1-edit-1",
        sessionId: "sess-alpha",
        at: isoBefore(4 * 60_000),
        toolName: "Edit",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_1,
        fileCategory: "source",
        fileLabel: "router.ts",
      },
      // Active session 2 (codex) in REPO_A editing the SAME FILE_1 + FILE_2
      {
        kind: "session.start",
        eventId: "s2-start",
        sessionId: "sess-beta",
        at: isoBefore(3 * 60_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "codex",
        agentVersion: "0.144.0",
      },
      {
        kind: "tool.call",
        eventId: "s2-edit-1",
        sessionId: "sess-beta",
        at: isoBefore(2 * 60_000),
        toolName: "ApplyPatch",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        fileId: FILE_1,
        fileCategory: "source",
      },
      {
        kind: "tool.call",
        eventId: "s2-edit-2",
        sessionId: "sess-beta",
        at: isoBefore(1 * 60_000),
        toolName: "ApplyPatch",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        fileId: FILE_2,
        fileCategory: "test",
      },
      // Ended session 3 in REPO_A editing FILE_2 (must NOT count as active collision!)
      {
        kind: "session.start",
        eventId: "s3-start",
        sessionId: "sess-ended",
        at: isoBefore(10 * 60_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      {
        kind: "tool.call",
        eventId: "s3-edit",
        sessionId: "sess-ended",
        at: isoBefore(9 * 60_000),
        toolName: "Edit",
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_2,
      },
      {
        kind: "session.end",
        eventId: "s3-end",
        sessionId: "sess-ended",
        at: isoBefore(8 * 60_000),
        reason: "clear",
      },
      // Abandoned session 4 (silent past ABANDONED_THRESHOLD_MS) editing FILE_2 (must NOT count!)
      {
        kind: "session.start",
        eventId: "s4-start",
        sessionId: "sess-abandoned",
        at: isoBefore(ABANDONED_THRESHOLD_MS + 120_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "codex",
        agentVersion: "0.144.0",
      },
      {
        kind: "tool.call",
        eventId: "s4-edit",
        sessionId: "sess-abandoned",
        at: isoBefore(ABANDONED_THRESHOLD_MS + 60_000),
        toolName: "ApplyPatch",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        fileId: FILE_2,
      },
    ];

    appendLocalEvents(events, dir, BASE_NOW_MS);
    const db = openLocalHistory(dir);
    try {
      const contention = detectActiveContention(db, { nowMs: BASE_NOW_MS });

      expect(contention.activeFileCollisions).toEqual([
        {
          fileId: FILE_1,
          label: "router.ts",
          category: "source",
          repoId: REPO_A,
          project: "seorak",
          sessionIds: ["sess-alpha", "sess-beta"],
          agents: ["claude-code", "codex"],
          sameRootTree: false,
        },
      ]);

      expect(contention.concurrentRepos).toEqual([
        {
          repoId: REPO_A,
          project: "seorak",
          activeSessions: 2,
          agents: ["claude-code", "codex"],
          overlappingFiles: 1,
        },
      ]);

      expect(contention.subagentTrees).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("distinguishes coordinated subagent DAG collisions (sameRootTree: true) and summarizes multi-depth trees", () => {
    const dir = makeStoreDir();
    const events: SessionEvent[] = [
      // Root orchestrator (depth 0, active)
      {
        kind: "session.start",
        eventId: "root-start",
        sessionId: "tree-root",
        at: isoBefore(6 * 60_000),
        repoId: REPO_B,
        repoLabel: "atlas",
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      {
        kind: "tool.call",
        eventId: "root-edit",
        sessionId: "tree-root",
        at: isoBefore(5 * 60_000),
        toolName: "Edit",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_3,
        fileCategory: "source",
        spawnedSessionId: "tree-child-1",
      },
      // Child 1 (depth 1, already completed!)
      {
        kind: "session.start",
        eventId: "c1-start",
        sessionId: "tree-child-1",
        at: isoBefore(4 * 60_000),
        repoId: REPO_B,
        repoLabel: "atlas",
        agent: "claude-code",
        agentVersion: "1.0.0",
        parentSessionId: "tree-root",
        rootSessionId: "tree-root",
        depth: 1,
      },
      {
        kind: "session.end",
        eventId: "c1-end",
        sessionId: "tree-child-1",
        at: isoBefore(3 * 60_000),
        reason: "clear",
      },
      // Grandchild 2 (depth 2, active, editing FILE_3 alongside root!)
      {
        kind: "session.start",
        eventId: "gc-start",
        sessionId: "tree-grandchild-2",
        at: isoBefore(2 * 60_000),
        repoId: REPO_B,
        repoLabel: "atlas",
        agent: "codex",
        agentVersion: "0.144.0",
        parentSessionId: "tree-child-1",
        rootSessionId: "tree-root",
        depth: 2,
      },
      {
        kind: "tool.call",
        eventId: "gc-edit",
        sessionId: "tree-grandchild-2",
        at: isoBefore(1 * 60_000),
        toolName: "Write",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_3,
        fileCategory: "source",
      },
    ];

    appendLocalEvents(events, dir, BASE_NOW_MS);
    const db = openLocalHistory(dir);
    try {
      const contention = detectActiveContention(db, {
        repoId: REPO_B,
        nowMs: BASE_NOW_MS,
      });

      expect(contention.activeFileCollisions).toHaveLength(1);
      expect(contention.activeFileCollisions[0]).toMatchObject({
        fileId: FILE_3,
        repoId: REPO_B,
        project: "atlas",
        sessionIds: ["tree-grandchild-2", "tree-root"],
        agents: ["claude-code", "codex"],
        sameRootTree: true,
      });

      expect(contention.subagentTrees).toEqual([
        {
          rootSessionId: "tree-root",
          repoId: REPO_B,
          project: "atlas",
          rootAgent: "claude-code",
          totalNodes: 3,
          activeNodes: 2,
          maxDepth: 2,
          fanOut: 1,
          siblingCollisionRate: 1,
          totalCostUsd: null,
          evaluatedNodes: 0,
          cleanNodes: 0,
          cleanRate: null,
          verifiedNodes: 0,
          verifiedRate: null,
          shipDeterminableNodes: 0,
          shippedNodes: 0,
          shipRate: null,
          agents: ["claude-code", "codex"],
          sessionIds: ["tree-root", "tree-child-1", "tree-grandchild-2"],
        },
      ]);

      // Filtering by another repo returns empty
      const otherRepo = detectActiveContention(db, {
        repoId: REPO_A,
        nowMs: BASE_NOW_MS,
      });
      expect(otherRepo.activeFileCollisions).toEqual([]);
      expect(otherRepo.concurrentRepos).toEqual([]);
      expect(otherRepo.subagentTrees).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("infers multi-worker lineage from spawnedSessionIds and rolls up fan-out, collision rate, cost, and clean/verified/ship yield", () => {
    const dir = makeStoreDir();
    const events: SessionEvent[] = [
      {
        kind: "session.start",
        eventId: "sw-root-start",
        sessionId: "sw-root",
        at: isoBefore(8 * 60_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "antigravity",
        agentVersion: "2.0.0",
      },
      {
        kind: "tool.call",
        eventId: "sw-spawn-call",
        sessionId: "sw-root",
        at: isoBefore(7 * 60_000),
        toolName: "Task",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        spawnedSessionId: "sw-w1",
        spawnedSessionIds: ["sw-w1", "sw-w2"],
      },
      {
        kind: "session.tokens",
        eventId: "sw-root-tok",
        sessionId: "sw-root",
        at: isoBefore(6 * 60_000),
        models: [
          {
            model: "gemini-3.1-pro",
            inputTokens: 4_000,
            outputTokens: 1_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        ],
      },
      // Worker 1 & Worker 2 omit explicit parentSessionId so contention.ts MUST infer via spawnedSessionIds.
      {
        kind: "session.start",
        eventId: "sw-w1-start",
        sessionId: "sw-w1",
        at: isoBefore(6 * 60_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "antigravity",
        agentVersion: "2.0.0",
      },
      {
        kind: "tool.call",
        eventId: "sw-w1-edit-1",
        sessionId: "sw-w1",
        at: isoBefore(5 * 60_000),
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_1,
      },
      {
        kind: "session.delta",
        eventId: "sw-w1-delta",
        sessionId: "sw-w1",
        at: isoBefore(4 * 60_000),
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
        kind: "session.integrity",
        eventId: "sw-w1-int",
        sessionId: "sw-w1",
        at: isoBefore(4 * 60_000),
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
      },
      {
        kind: "session.start",
        eventId: "sw-w2-start",
        sessionId: "sw-w2",
        at: isoBefore(6 * 60_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "antigravity",
        agentVersion: "2.0.0",
      },
      {
        kind: "tool.call",
        eventId: "sw-w2-edit-1",
        sessionId: "sw-w2",
        at: isoBefore(4 * 60_000),
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_1,
      },
      {
        kind: "tool.call",
        eventId: "sw-w2-edit-2",
        sessionId: "sw-w2",
        at: isoBefore(3 * 60_000),
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_2,
      },
      // It landed nothing when it ended last, and nobody knows what it landed before that.
      ...[undefined, 0].map((commitsLanded, index): SessionEvent => ({
        kind: "session.delta",
        eventId: `sw-w2-delta-${index}`,
        sessionId: "sw-w2",
        at: isoBefore((3 - index) * 60_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        gitContext: "clean",
        startGitContext: "clean",
        ...(commitsLanded === undefined ? {} : { commitsLanded }),
        headMoved: false,
        filesTouchedUncommitted: 0,
        linesAddedUncommitted: 0,
        linesDeletedUncommitted: 0,
        generatedLinesExcludedUncommitted: 0,
      })),
    ];

    appendLocalEvents(events, dir, BASE_NOW_MS);
    const db = openLocalHistory(dir);
    try {
      const contention = detectActiveContention(db, {
        repoId: REPO_A,
        nowMs: BASE_NOW_MS,
      });
      expect(contention.activeFileCollisions).toHaveLength(1);
      expect(contention.activeFileCollisions[0]!.sameRootTree).toBe(true);
      expect(contention.subagentTrees).toHaveLength(1);
      expect(contention.subagentTrees[0]).toMatchObject({
        rootSessionId: "sw-root",
        totalNodes: 3,
        activeNodes: 3,
        maxDepth: 1,
        fanOut: 2,
        siblingCollisionRate: 0.5,
        evaluatedNodes: 1,
        cleanNodes: 1,
        cleanRate: 1,
        verifiedNodes: 1,
        verifiedRate: 1,
        shipDeterminableNodes: 1,
        shippedNodes: 1,
        shipRate: 1,
      });
      expect(contention.subagentTrees[0]!.totalCostUsd).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });
});

describe("detectCrossAgentRescue and deriveSessionIntegrityEvent", () => {
  it("attributes rescue when an agent stabilizes files left failing or unverified by a prior session", () => {
    const dir = makeStoreDir();
    const priorEvents: SessionEvent[] = [
      // Prior session A (codex): edits FILE_1 & FILE_2, fails test check, leaves 0 commits
      {
        kind: "session.start",
        eventId: "a-start",
        sessionId: "sess-troubled-codex",
        at: isoBefore(2 * 3_600_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "codex",
        agentVersion: "0.144.0",
      },
      {
        kind: "tool.call",
        eventId: "a-edit-1",
        sessionId: "sess-troubled-codex",
        at: isoBefore(2 * 3_600_000 - 60_000),
        toolName: "ApplyPatch",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        fileId: FILE_1,
        linesAdded: 25,
        linesRemoved: 5,
      },
      {
        kind: "tool.call",
        eventId: "a-edit-2",
        sessionId: "sess-troubled-codex",
        at: isoBefore(2 * 3_600_000 - 120_000),
        toolName: "ApplyPatch",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        fileId: FILE_2,
        linesAdded: 10,
        linesRemoved: 2,
      },
      {
        kind: "tool.call",
        eventId: "a-test-fail",
        sessionId: "sess-troubled-codex",
        at: isoBefore(2 * 3_600_000 - 180_000),
        toolName: "Shell",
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
        kind: "session.delta",
        eventId: "a-delta",
        sessionId: "sess-troubled-codex",
        at: isoBefore(2 * 3_600_000 - 240_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        gitContext: "dirty-at-start",
        startGitContext: "clean",
        commitsLanded: 0,
        headMoved: false,
        filesTouchedUncommitted: 2,
        linesAddedUncommitted: 35,
        linesDeletedUncommitted: 7,
        generatedLinesExcludedUncommitted: 0,
      },
    ];

    appendLocalEvents(priorEvents, dir, BASE_NOW_MS);

    // Rescuing session B (claude-code): edits FILE_1 & FILE_2, passes tests
    const rescueSessionEvents: SessionEvent[] = [
      {
        kind: "session.start",
        eventId: "b-start",
        sessionId: "sess-rescuer-claude",
        at: isoBefore(15 * 60_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      {
        kind: "tool.call",
        eventId: "b-edit-1",
        sessionId: "sess-rescuer-claude",
        at: isoBefore(12 * 60_000),
        toolName: "Edit",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_1,
      },
      {
        kind: "tool.call",
        eventId: "b-edit-2",
        sessionId: "sess-rescuer-claude",
        at: isoBefore(11 * 60_000),
        toolName: "Edit",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_2,
      },
      {
        kind: "tool.call",
        eventId: "b-verify-pass",
        sessionId: "sess-rescuer-claude",
        at: isoBefore(10 * 60_000),
        toolName: "Bash",
        inputTokens: 20,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        verificationKind: "test",
        verificationPassed: true,
      },
    ];

    const db = openLocalHistory(dir);
    try {
      const integrityEvent = deriveSessionIntegrityEvent({
        sessionId: "sess-rescuer-claude",
        agent: "claude-code",
        repoId: REPO_A,
        repoLabel: "seorak",
        events: rescueSessionEvents,
        db,
        at: new Date(BASE_NOW_MS).toISOString(),
        eventId: "integrity-rescue-1",
      });

      expect(() => assertEmitSafe(integrityEvent)).not.toThrow();
      expect(parseSessionEvent(integrityEvent)).toEqual(integrityEvent);
      expect(integrityEvent.receipt.status).toBe("clean");
      expect(integrityEvent.rescuedFromSessionId).toBe("sess-troubled-codex");
      expect(integrityEvent.rescuedFromAgent).toBe("codex");
      expect(integrityEvent.rescuedFilesCount).toBe(2);

      // Appends into history.sqlite cleanly
      db.close();
      expect(appendLocalEvents([integrityEvent], dir, BASE_NOW_MS)).toBe(1);
    } finally {
      try {
        db.close();
      } catch {
        // already closed above
      }
    }
  });

  it("rates neither side of a rescue by a lint that passed after the tests failed", () => {
    const at = (minute: number): string => isoBefore((60 - minute) * 60_000);
    const run = (sessionId: string, startMinute: number, checks: Array<[string, boolean]>) => {
      const call = (index: number, fields: object): SessionEvent =>
        ({
          kind: "tool.call",
          eventId: `${sessionId}-${index}`,
          sessionId,
          at: at(startMinute + index),
          toolName: "Bash",
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0,
          ...fields,
        }) as SessionEvent;
      return [
        {
          kind: "session.start",
          eventId: `${sessionId}-start`,
          sessionId,
          at: at(startMinute),
          repoId: REPO_A,
          repoLabel: "seorak",
          agent: sessionId.startsWith("a") ? "cursor" : "claude-code",
          agentVersion: "1.0.0",
        } as SessionEvent,
        call(1, { toolName: "Edit", errored: false, fileId: FILE_1 }),
        ...checks.map(([verificationKind, passed], index) =>
          call(index + 2, { verificationKind, errored: !passed, verificationPassed: passed }),
        ),
      ];
    };
    const passed: Array<[string, boolean]> = [["test", true]];
    const failedTestThenLint: Array<[string, boolean]> = [["test", false], ["lint", true]];
    const dir = makeStoreDir();
    appendLocalEvents(run("a-troubled", 0, failedTestThenLint), dir, BASE_NOW_MS);
    const db = openLocalHistory(dir);
    try {
      const rescue = (sessionId: string, checks: Array<[string, boolean]>, commitsLanded = 0) => {
        const delta: SessionDeltaEvent = {
          kind: "session.delta",
          eventId: `${sessionId}-delta`,
          sessionId,
          at: at(58),
          repoId: REPO_A,
          repoLabel: "seorak",
          gitContext: "clean",
          startGitContext: "clean",
          commitsLanded,
          headMoved: commitsLanded > 0,
          filesTouchedUncommitted: 0,
          linesAddedUncommitted: 0,
          linesDeletedUncommitted: 0,
          generatedLinesExcludedUncommitted: 0,
        };
        return deriveSessionIntegrityEvent({
          sessionId,
          agent: "claude-code",
          repoId: REPO_A,
          repoLabel: "seorak",
          events: [...run(sessionId, 40, checks), delta],
          db,
          at: at(59),
        }).rescuedFromSessionId;
      };
      expect(rescue("b-verified", passed)).toBe("a-troubled");
      expect(rescue("b-failing", failedTestThenLint)).toBeUndefined();
      // A commit ships work that no check speaks for, but not work that a check calls broken.
      expect(rescue("b-unchecked", [], 1)).toBe("a-troubled");
      expect(rescue("b-failing", failedTestThenLint, 1)).toBeUndefined();
      expect(rescue("b-failing", [...failedTestThenLint, ...passed], 1)).toBe("a-troubled");
    } finally {
      db.close();
    }

    // A run that stopped long ago is no trouble once a check of it had passed.
    const quiet = makeStoreDir();
    appendLocalEvents(run("a-stopped", 0, passed), quiet, BASE_NOW_MS);
    const quietDb = openLocalHistory(quiet);
    try {
      const { rescuedFromSessionId } = deriveSessionIntegrityEvent({
        sessionId: "b-verified",
        agent: "claude-code",
        repoId: REPO_A,
        repoLabel: "seorak",
        events: run("b-verified", 40, passed),
        db: quietDb,
        at: at(59),
      });
      expect(rescuedFromSessionId).toBeUndefined();
    } finally {
      quietDb.close();
    }
  });

  describe("a prior run that passed its tests and committed", () => {
    const base = { sessionId: "prior", repoId: REPO_A, repoLabel: "atlas" };
    const at = (minute: number): string => isoBefore((60 - minute) * 60_000);
    const call = (id: string, minute: number, fields: object) => ({
      kind: "tool.call",
      eventId: id,
      sessionId: "prior",
      at: at(minute),
      toolName: "Bash",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      errored: false,
      ...fields,
    });
    /** With a `tail`, the id is one of a tailer, whose rows count from the first start. */
    const delta = (minute: number, commitsLanded?: number, tail?: string) => ({
      kind: "session.delta",
      eventId: tail?.repeat(64) ?? `delta-${minute}`,
      ...base,
      at: at(minute),
      gitContext: "clean",
      startGitContext: "clean",
      ...(commitsLanded === undefined ? {} : { commitsLanded }),
      headMoved: (commitsLanded ?? 0) > 0,
      filesTouchedUncommitted: 0,
      linesAddedUncommitted: 0,
      linesDeletedUncommitted: 0,
      generatedLinesExcludedUncommitted: 0,
    });
    const turn = (minute: number, outcome: string) => ({
      kind: "session.turn",
      eventId: `turn-${minute}`,
      sessionId: "prior",
      at: at(minute),
      outcome,
    });
    const integrity = (minute: number, status: string) => ({
      kind: "session.integrity",
      eventId: `integrity-${minute}`,
      ...base,
      at: at(minute),
      receipt: {
        status,
        editCalls: 1,
        verifiedKinds: ["test"],
        verificationRunsTotal: 1,
        verificationRunsPassed: 1,
        lastVerificationPassed: true,
        unverifiedEditsAfterCheck: 0,
        hygiene: {
          diffInspected: false,
          testFilesDeleted: 0,
          testCasesDeleted: 0,
          skipsAdded: 0,
          suppressionsAdded: 0,
          editThrashFiles: 0,
        },
      },
    });

    /** Without an `endReason` the run was left open, and it passed no check. */
    const rescuedAfter = (extra: object[], endReason: string | null = "other"): boolean => {
      const dir = makeStoreDir();
      const check = call("test", 2, { verificationKind: "test", verificationPassed: true });
      const end = { kind: "session.end", eventId: "end", sessionId: "prior", at: at(30), reason: "other" };
      const events = [
        { kind: "session.start", eventId: "start", ...base, at: at(0), agent: "codex", agentVersion: "1" },
        call("edit", 1, { toolName: "ApplyPatch", fileId: FILE_1, linesAdded: 3, linesRemoved: 1 }),
        ...(endReason === null ? extra : [check, ...extra, end]),
      ] as SessionEvent[];
      for (const event of events) expect(parseSessionEvent(event), event.eventId).not.toBeNull();
      appendLocalEvents(events, dir, BASE_NOW_MS);
      const db = openLocalHistory(dir);
      try {
        db.prepare(
          "UPDATE local_event SET payload_json = json_set(payload_json, '$.reason', ?) WHERE kind = 'session.end'",
        ).run(endReason);
        const match = detectCrossAgentRescue(db, {
          sessionId: "new-sess",
          agent: "claude-code",
          repoId: REPO_A,
          editedFileIds: new Set([FILE_1]),
          verificationPassed: true,
          startedAtMs: BASE_NOW_MS,
        });
        return match !== null;
      } finally {
        db.close();
      }
    };

    // Without a passing check, only a session that committed can have rescued anything.
    it.each<[string, boolean, object[]]>([
      ["committed before its last stretch", true, [delta(41, 2), delta(42, 0)]],
      ["never committed", false, [delta(41, 0), delta(42, 0)]],
      ["does not know its commits", false, [delta(41)]],
    ])("a rescuer that %s: rescued %s", (_what, rescued, deltas) => {
      const dir = makeStoreDir();
      const ofRescuer = (event: object) =>
        ({ ...event, sessionId: "rescuer" }) as unknown as SessionEvent;
      appendLocalEvents(
        [
          { kind: "session.start", eventId: "start", ...base, at: at(0), agent: "codex", agentVersion: "1" },
          call("edit", 1, { toolName: "ApplyPatch", fileId: FILE_1, linesAdded: 3, linesRemoved: 1 }),
          call("undo", 3, { undoKind: "restore" }),
        ] as SessionEvent[],
        dir,
        BASE_NOW_MS,
      );
      const db = openLocalHistory(dir);
      try {
        const event = deriveSessionIntegrityEvent({
          sessionId: "rescuer",
          agent: "claude-code",
          repoId: REPO_A,
          events: [call("own-edit", 40, { toolName: "Edit", fileId: FILE_1 }), ...deltas].map(ofRescuer),
          db,
          at: at(43),
        });
        expect(event.rescuedFromSessionId).toBe(rescued ? "prior" : undefined);
      } finally {
        db.close();
      }
    });

    // The newest event of a kind speaks, by its time, whatever order they are stored in.
    it.each<[string, boolean, object[], string?]>([
      ["was not in trouble", false, []],
      ["undid work", true, [call("undo", 3, { undoKind: "restore" })]],
      ["ended as abandoned", true, [], "abandoned"],
      ["failed its last turn", true, [turn(5, "failed"), turn(4, "completed")]],
      ["failed an earlier turn", false, [turn(5, "completed"), turn(4, "failed")]],
      ["shipped nothing of its edits", true, [delta(5, 0), delta(4, 0)]],
      ["shipped its edits at last", false, [delta(5, 1), delta(4, 0)]],
      ["shipped its edits before a last question", false, [delta(5, 0), delta(4, 1)]],
      ["shipped its edits, then ended on another branch", false, [delta(5, 0, "b"), delta(4, 1, "a")]],
      ["does not know all of its commits", false, [delta(5, 0), delta(4)]],
      ["has a stale newest receipt", true, [integrity(5, "stale_verification"), integrity(4, "clean")]],
      ["has a clean newest receipt", false, [integrity(5, "clean"), integrity(4, "stale_verification")]],
    ])("%s: rescued %s", (_what, rescued, extra, endReason) => {
      expect(rescuedAfter(extra, endReason)).toBe(rescued);
    });

    it.each<[string, boolean, object[]]>([
      ["never ended", true, []],
      ["ended without a commit", true, [delta(5, 0)]],
      ["ended with a commit", false, [delta(5, 1)]],
      ["ended without a count of its commits", false, [delta(5)]],
    ])("%s, went on and was left open: rescued %s", (_what, rescued, deltas) => {
      expect(rescuedAfter(deltas, null)).toBe(rescued);
    });
  });

  it("prefers cross-agent over same-agent, excludes same subagent DAG, >24h old, clean prior runs, and non-repos", () => {
    const dir = makeStoreDir();
    const events: SessionEvent[] = [
      // 1. Clean prior session on FILE_1 (must NOT be treated as troubled)
      {
        kind: "session.start",
        eventId: "clean-start",
        sessionId: "sess-clean",
        at: isoBefore(30 * 60_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "codex",
        agentVersion: "0.144.0",
      },
      {
        kind: "tool.call",
        eventId: "clean-edit",
        sessionId: "sess-clean",
        at: isoBefore(29 * 60_000),
        toolName: "ApplyPatch",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        fileId: FILE_1,
      },
      {
        kind: "tool.call",
        eventId: "clean-pass",
        sessionId: "sess-clean",
        at: isoBefore(28 * 60_000),
        toolName: "Shell",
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
        kind: "session.end",
        eventId: "clean-end",
        sessionId: "sess-clean",
        at: isoBefore(27 * 60_000),
        reason: "clear",
      },

      // 2. Troubled session OLDER than 24h on FILE_2 (must be excluded by lookback bound)
      {
        kind: "session.start",
        eventId: "old-start",
        sessionId: "sess-too-old",
        at: isoBefore(RESCUE_LOOKBACK_WINDOW_MS + 600_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "codex",
        agentVersion: "0.144.0",
      },
      {
        kind: "tool.call",
        eventId: "old-edit",
        sessionId: "sess-too-old",
        at: isoBefore(RESCUE_LOOKBACK_WINDOW_MS + 300_000),
        toolName: "ApplyPatch",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        fileId: FILE_2,
      },
      {
        kind: "tool.call",
        eventId: "old-undo",
        sessionId: "sess-too-old",
        at: isoBefore(RESCUE_LOOKBACK_WINDOW_MS + 120_000),
        toolName: "Shell",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        undoKind: "reset-hard",
      },

      // 3. Same-tree sibling subagent with failed check on FILE_3 (must be excluded by same rootSessionId)
      {
        kind: "session.start",
        eventId: "sib-1-start",
        sessionId: "swarm-sib-1",
        at: isoBefore(20 * 60_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "codex",
        agentVersion: "0.144.0",
        parentSessionId: "swarm-root",
        rootSessionId: "swarm-root",
        depth: 1,
      },
      {
        kind: "tool.call",
        eventId: "sib-1-edit",
        sessionId: "swarm-sib-1",
        at: isoBefore(19 * 60_000),
        toolName: "ApplyPatch",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        fileId: FILE_3,
      },
      {
        kind: "tool.call",
        eventId: "sib-1-fail",
        sessionId: "swarm-sib-1",
        at: isoBefore(18 * 60_000),
        toolName: "Shell",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: true,
        verificationKind: "test",
      },
      {
        kind: "session.start",
        eventId: "sib-2-start",
        sessionId: "swarm-sib-2",
        at: isoBefore(15 * 60_000),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "claude-code",
        agentVersion: "1.0.0",
        parentSessionId: "swarm-root",
        rootSessionId: "swarm-root",
        depth: 1,
      },

      // 4. Same-agent troubled session (claude-code, 2 overlapping files) vs Cross-agent troubled session (codex, 1 overlapping file)
      {
        kind: "session.start",
        eventId: "same-agent-start",
        sessionId: "sess-same-agent-trouble",
        at: isoBefore(50 * 60_000),
        repoId: REPO_B,
        repoLabel: "atlas",
        agent: "claude-code",
        agentVersion: "1.0.0",
      },
      {
        kind: "tool.call",
        eventId: "same-agent-e1",
        sessionId: "sess-same-agent-trouble",
        at: isoBefore(49 * 60_000),
        toolName: "Edit",
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_1,
      },
      {
        kind: "tool.call",
        eventId: "same-agent-e2",
        sessionId: "sess-same-agent-trouble",
        at: isoBefore(48 * 60_000),
        toolName: "Edit",
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_2,
      },
      {
        kind: "tool.call",
        eventId: "same-agent-undo",
        sessionId: "sess-same-agent-trouble",
        at: isoBefore(47 * 60_000),
        toolName: "Bash",
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        undoKind: "restore",
      },

      {
        kind: "session.start",
        eventId: "cross-agent-start",
        sessionId: "sess-cross-agent-trouble",
        at: isoBefore(60 * 60_000),
        repoId: REPO_B,
        repoLabel: "atlas",
        agent: "codex",
        agentVersion: "0.144.0",
      },
      {
        kind: "tool.call",
        eventId: "cross-agent-e1",
        sessionId: "sess-cross-agent-trouble",
        at: isoBefore(59 * 60_000),
        toolName: "ApplyPatch",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        fileId: FILE_1,
      },
      {
        kind: "session.integrity",
        eventId: "cross-agent-integrity",
        sessionId: "sess-cross-agent-trouble",
        at: isoBefore(58 * 60_000),
        repoId: REPO_B,
        repoLabel: "atlas",
        receipt: {
          status: "unverified",
          editCalls: 1,
          verifiedKinds: [],
          verificationRunsTotal: 0,
          verificationRunsPassed: 0,
          lastVerificationPassed: null,
          unverifiedEditsAfterCheck: 0,
          hygiene: {
            diffInspected: false,
            testFilesDeleted: 0,
            testCasesDeleted: 0,
            skipsAdded: 0,
            suppressionsAdded: 0,
            assertionsWeakened: 0,
            gateFilesModified: 0,
            emptyCatchesAdded: 0,
            editThrashFiles: 0,
          },
        },
      },
    ];

    appendLocalEvents(events, dir, BASE_NOW_MS);
    const db = openLocalHistory(dir);
    try {
      // Clean prior on FILE_1 -> null
      expect(
        detectCrossAgentRescue(db, {
          sessionId: "new-sess",
          agent: "claude-code",
          repoId: REPO_A,
          editedFileIds: new Set([FILE_1]),
          verificationPassed: true,
          startedAtMs: BASE_NOW_MS,
        }),
      ).toBeNull();

      // >24h old prior on FILE_2 -> null
      expect(
        detectCrossAgentRescue(db, {
          sessionId: "new-sess",
          agent: "claude-code",
          repoId: REPO_A,
          editedFileIds: new Set([FILE_2]),
          verificationPassed: true,
          startedAtMs: BASE_NOW_MS,
        }),
      ).toBeNull();

      // Same subagent tree sibling on FILE_3 -> null
      expect(
        detectCrossAgentRescue(db, {
          sessionId: "swarm-sib-2",
          agent: "claude-code",
          repoId: REPO_A,
          editedFileIds: new Set([FILE_3]),
          verificationPassed: true,
          startedAtMs: BASE_NOW_MS,
        }),
      ).toBeNull();

      // Current session neither verified nor committed -> null
      expect(
        detectCrossAgentRescue(db, {
          sessionId: "unverified-rescuer",
          agent: "claude-code",
          repoId: REPO_B,
          editedFileIds: new Set([FILE_1, FILE_2]),
          verificationPassed: false,
          committedCount: 0,
          startedAtMs: BASE_NOW_MS,
        }),
      ).toBeNull();

      // Non-repo ids -> null
      for (const badRepo of [null, "__non_repo__", NON_REPO_PROJECT_ID]) {
        expect(
          detectCrossAgentRescue(db, {
            sessionId: "rescuer",
            agent: "claude-code",
            repoId: badRepo,
            editedFileIds: new Set([FILE_1]),
            verificationPassed: true,
            startedAtMs: BASE_NOW_MS,
          }),
        ).toBeNull();
      }

      // Cross-agent preference beats same-agent candidate even with fewer overlapping files
      const preferred = detectCrossAgentRescue(db, {
        sessionId: "rescuer-claude",
        agent: "claude-code",
        repoId: REPO_B,
        editedFileIds: new Set([FILE_1, FILE_2]),
        verificationPassed: false,
        committedCount: 1,
        startedAtMs: BASE_NOW_MS,
      });
      expect(preferred).toEqual({
        rescuedFromSessionId: "sess-cross-agent-trouble",
        rescuedFromAgent: "codex",
        rescuedFilesCount: 1,
      });
    } finally {
      db.close();
    }
  });
});
