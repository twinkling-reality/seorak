import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import { buildCompactSyncBatch } from "../src/compact-sync.ts";
import {
  buildLocalLive,
  buildLocalOverview,
  buildLocalSessionPage,
  buildLocalSessionSummary,
} from "../src/local-projection.ts";
import { appendLocalEvent } from "../src/local-store.ts";
import { buildLocalSyncCandidate } from "../src/local-sync-store.ts";
import {
  FIXTURE_FILE_ONE,
  FIXTURE_NOW,
  REPO_A,
  REPO_B,
  REPO_C,
  integrityFixture,
  liveFixture,
  localHistoryFixture,
} from "./support/local-history-fixture.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-local-integrity-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("collector local integrity projection, subagent lineage, and compact sync", () => {
  it("projects receipts, hygiene, rescues, active collisions, concurrent repos, subagent trees, and per-project rollups", () => {
    const dir = createTempDir();
    for (const event of [
      ...localHistoryFixture(),
      ...liveFixture(),
      ...integrityFixture(),
    ]) {
      appendLocalEvent(event, dir, FIXTURE_NOW);
    }

    const snap = buildLocalOverview({
      directory: dir,
      rangeDays: 7,
      nowMs: FIXTURE_NOW,
    });

    expect(snap.integrity.sessionsEvaluated).toBe(5);
    expect(snap.integrity.cleanCount).toBe(2);
    expect(snap.integrity.staleVerificationCount).toBe(1);
    expect(snap.integrity.hygieneWarningCount).toBe(1);
    expect(snap.integrity.unverifiedCount).toBe(1);
    expect(snap.integrity.totalUnverifiedEditsAfterCheck).toBe(3);
    expect(snap.integrity.hygieneTotals).toEqual({
      diffInspectedSessions: 4,
      testFilesDeleted: 1,
      testCasesDeleted: 3,
      skipsAdded: 3,
      suppressionsAdded: 1,
      editThrashFiles: 1,
      assertionsWeakened: 2,
      gateFilesModified: 1,
      emptyCatchesAdded: 1,
    });

    expect(snap.integrity.rescues).toEqual({
      totalCount: 2,
      byAgent: [
        {
          agent: "claude-code",
          rescuesPerformed: 1,
          rescuesNeeded: 1,
          rescuedFiles: 2,
        },
        {
          agent: "antigravity",
          rescuesPerformed: 1,
          rescuesNeeded: 0,
          rescuedFiles: 1,
        },
        {
          agent: "codex",
          rescuesPerformed: 0,
          rescuesNeeded: 1,
          rescuedFiles: 0,
        },
      ],
    });

    expect(snap.integrity.contention.activeFileCollisions).toEqual([
      {
        fileId: FIXTURE_FILE_ONE,
        label: "local-plane.ts",
        category: "source",
        repoId: REPO_A,
        project: "seorak",
        sessionIds: ["ag-sub-1", "live-session"],
        agents: ["antigravity", "claude-code"],
        sameRootTree: false,
      },
      {
        fileId: "4".repeat(64),
        label: "orchestrator.ts",
        category: "source",
        repoId: REPO_A,
        project: "seorak",
        sessionIds: ["ag-root-session", "ag-sub-1"],
        agents: ["antigravity"],
        sameRootTree: true,
      },
    ]);

    expect(snap.integrity.contention.concurrentRepos).toEqual([
      {
        repoId: REPO_A,
        project: "seorak",
        activeSessions: 3,
        agents: ["antigravity", "claude-code"],
        overlappingFiles: 2,
      },
    ]);

    expect(snap.integrity.contention.subagentTrees).toHaveLength(1);
    expect(snap.integrity.contention.subagentTrees[0]).toMatchObject({
      rootSessionId: "ag-root-session",
      repoId: REPO_A,
      project: "seorak",
      rootAgent: "antigravity",
      totalNodes: 3,
      activeNodes: 2,
      maxDepth: 2,
      fanOut: 1,
      siblingCollisionRate: 1 / 3,
      evaluatedNodes: 1,
      cleanNodes: 1,
      cleanRate: 1,
      verifiedNodes: 1,
      verifiedRate: 1,
      shipDeterminableNodes: 0,
      shippedNodes: 0,
      shipRate: null,
      agents: ["antigravity"],
      sessionIds: ["ag-root-session", "ag-sub-2", "ag-sub-1"],
    });
    expect(snap.integrity.contention.subagentTrees[0]!.totalCostUsd).toBeGreaterThan(0);

    const repoA = snap.usage.projects.find((p) => p.repoId === REPO_A);
    const repoB = snap.usage.projects.find((p) => p.repoId === REPO_B);
    const repoC = snap.usage.projects.find((p) => p.repoId === REPO_C);
    expect(repoA?.integrity).toEqual({
      sessionsEvaluated: 3,
      cleanCount: 2,
      staleVerificationCount: 0,
      hygieneWarningCount: 0,
      unverifiedCount: 1,
      rescueCount: 2,
    });
    expect(repoB?.integrity).toEqual({
      sessionsEvaluated: 1,
      cleanCount: 0,
      staleVerificationCount: 1,
      hygieneWarningCount: 0,
      unverifiedCount: 0,
      rescueCount: 0,
    });
    expect(repoC?.integrity).toEqual({
      sessionsEvaluated: 1,
      cleanCount: 0,
      staleVerificationCount: 0,
      hygieneWarningCount: 1,
      unverifiedCount: 0,
      rescueCount: 0,
    });
  });

  it("carries subagent lineage through live board, session page, session summary, and compact sync batches with integrityStatus", () => {
    const dir = createTempDir();
    for (const event of integrityFixture()) {
      appendLocalEvent(event, dir, FIXTURE_NOW);
    }

    const live = buildLocalLive({ directory: dir, nowMs: FIXTURE_NOW });
    expect(
      live.live.find((s) => s.sessionId === "ag-root-session"),
    ).toMatchObject({
      sessionId: "ag-root-session",
      depth: 0,
    });
    expect(live.live.find((s) => s.sessionId === "ag-sub-1")).toMatchObject({
      sessionId: "ag-sub-1",
      parentSessionId: "ag-root-session",
      rootSessionId: "ag-root-session",
      depth: 1,
    });

    const page = buildLocalSessionPage({ directory: dir, nowMs: FIXTURE_NOW });
    expect(page.sessions.find((s) => s.sessionId === "ag-sub-2")).toMatchObject({
      sessionId: "ag-sub-2",
      parentSessionId: "ag-sub-1",
      rootSessionId: "ag-root-session",
      depth: 2,
    });

    const summary = buildLocalSessionSummary("ag-sub-2", {
      directory: dir,
      nowMs: FIXTURE_NOW,
    });
    expect(summary).toMatchObject({
      sessionId: "ag-sub-2",
      parentSessionId: "ag-sub-1",
      rootSessionId: "ag-root-session",
      depth: 2,
    });

    const candidate = buildLocalSyncCandidate({
      directory: dir,
      nowMs: FIXTURE_NOW + 10 * 60_000,
    });
    expect(candidate).not.toBeNull();

    const batch = buildCompactSyncBatch(candidate!, {
      installationId: "install-local-1",
      sequence: 1,
      previousBatchSha256: null,
      createdAt: new Date(FIXTURE_NOW).toISOString(),
      directory: dir,
    });

    expect(
      batch.sessions.find((s) => s.streamId === "ag-root-session"),
    ).toMatchObject({
      streamId: "ag-root-session",
      depth: 0,
    });
    expect(batch.sessions.find((s) => s.streamId === "ag-sub-1")).toMatchObject({
      streamId: "ag-sub-1",
      parentSessionId: "ag-root-session",
      rootSessionId: "ag-root-session",
      depth: 1,
    });
    expect(batch.sessions.find((s) => s.streamId === "ag-sub-2")).toMatchObject({
      streamId: "ag-sub-2",
      parentSessionId: "ag-sub-1",
      rootSessionId: "ag-root-session",
      depth: 2,
      integrityStatus: "clean",
    });
  });

  it("computes swarm-tree fan-out, sibling collision rate, honest-empty cost, and clean/verified/ship yield", () => {
    const dir = createTempDir();
    const FILE_A = "a".repeat(64);
    const FILE_B = "b".repeat(64);
    const FILE_C = "c".repeat(64);
    const at = (minsAgo: number) => new Date(FIXTURE_NOW - minsAgo * 60_000).toISOString();

    // Tree 1: priced swarm with fan-out 3, sibling overlap on FILE_A (1/3), mixed clean/verified/ship yield
    const swarmEvents: SessionEvent[] = [
      {
        kind: "session.start",
        eventId: "sw-root-start",
        sessionId: "sw-root",
        at: at(20),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "antigravity",
        agentVersion: "2.0.0",
        depth: 0,
      },
      {
        kind: "session.tokens",
        eventId: "sw-root-tok",
        sessionId: "sw-root",
        at: at(19),
        models: [
          {
            model: "gemini-3.1-pro",
            inputTokens: 10_000,
            outputTokens: 2_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        ],
      },
      {
        kind: "session.start",
        eventId: "sw-w1-start",
        sessionId: "sw-w1",
        at: at(18),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "antigravity",
        agentVersion: "2.0.0",
        parentSessionId: "sw-root",
        rootSessionId: "sw-root",
        depth: 1,
      },
      {
        kind: "tool.call",
        eventId: "sw-w1-edit-a",
        sessionId: "sw-w1",
        at: at(17),
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_A,
      },
      {
        kind: "tool.call",
        eventId: "sw-w1-edit-b",
        sessionId: "sw-w1",
        at: at(16),
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_B,
      },
      {
        kind: "session.delta",
        eventId: "sw-w1-delta",
        sessionId: "sw-w1",
        at: at(15),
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
        at: at(15),
        repoId: REPO_A,
        repoLabel: "seorak",
        receipt: {
          status: "clean",
          editCalls: 2,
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
        at: at(18),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "antigravity",
        agentVersion: "2.0.0",
        parentSessionId: "sw-root",
        rootSessionId: "sw-root",
        depth: 1,
      },
      {
        kind: "tool.call",
        eventId: "sw-w2-edit-a",
        sessionId: "sw-w2",
        at: at(16),
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_A,
      },
      {
        kind: "tool.call",
        eventId: "sw-w2-edit-c",
        sessionId: "sw-w2",
        at: at(15),
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_C,
      },
      {
        kind: "session.delta",
        eventId: "sw-w2-delta",
        sessionId: "sw-w2",
        at: at(14),
        repoId: REPO_A,
        repoLabel: "seorak",
        gitContext: "clean",
        startGitContext: "clean",
        commitsLanded: 0,
        headMoved: false,
        filesTouchedUncommitted: 1,
        linesAddedUncommitted: 4,
        linesDeletedUncommitted: 1,
        generatedLinesExcludedUncommitted: 0,
      },
      {
        kind: "session.integrity",
        eventId: "sw-w2-int",
        sessionId: "sw-w2",
        at: at(14),
        repoId: REPO_A,
        repoLabel: "seorak",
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
            testFilesDeleted: 0,
            testCasesDeleted: 0,
            skipsAdded: 0,
            suppressionsAdded: 0,
            editThrashFiles: 0,
            assertionsWeakened: 1,
            gateFilesModified: 0,
            emptyCatchesAdded: 0,
          },
        },
      },
      {
        kind: "session.start",
        eventId: "sw-w3-start",
        sessionId: "sw-w3",
        at: at(18),
        repoId: REPO_A,
        repoLabel: "seorak",
        agent: "antigravity",
        agentVersion: "2.0.0",
        parentSessionId: "sw-root",
        rootSessionId: "sw-root",
        depth: 1,
      },
      // Tree 2: unpriced (Cursor) tree with only 1 file-touching node -> honest-empty null cost & collision
      {
        kind: "session.start",
        eventId: "cur-root-start",
        sessionId: "cur-root",
        at: at(10),
        repoId: REPO_B,
        repoLabel: "atlas",
        agent: "cursor",
        agentVersion: "1.0.0",
        depth: 0,
      },
      {
        kind: "session.start",
        eventId: "cur-child-start",
        sessionId: "cur-child",
        at: at(9),
        repoId: REPO_B,
        repoLabel: "atlas",
        agent: "cursor",
        agentVersion: "1.0.0",
        parentSessionId: "cur-root",
        rootSessionId: "cur-root",
        depth: 1,
      },
      {
        kind: "tool.call",
        eventId: "cur-child-edit",
        sessionId: "cur-child",
        at: at(8),
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        fileId: FILE_B,
      },
    ];

    for (const ev of swarmEvents) {
      appendLocalEvent(ev, dir, FIXTURE_NOW);
    }

    const snap = buildLocalOverview({
      directory: dir,
      rangeDays: 7,
      nowMs: FIXTURE_NOW,
    });

    const swTree = snap.integrity.contention.subagentTrees.find(
      (t) => t.rootSessionId === "sw-root",
    );
    expect(swTree).toBeDefined();
    expect(swTree).toMatchObject({
      rootSessionId: "sw-root",
      totalNodes: 4,
      maxDepth: 1,
      fanOut: 3,
      siblingCollisionRate: 1 / 3,
      evaluatedNodes: 2,
      cleanNodes: 1,
      cleanRate: 0.5,
      verifiedNodes: 2,
      verifiedRate: 1,
      shipDeterminableNodes: 2,
      shippedNodes: 1,
      shipRate: 0.5,
    });
    expect(swTree!.totalCostUsd).toBeGreaterThan(0);

    const curTree = snap.integrity.contention.subagentTrees.find(
      (t) => t.rootSessionId === "cur-root",
    );
    expect(curTree).toBeDefined();
    expect(curTree).toMatchObject({
      rootSessionId: "cur-root",
      totalNodes: 2,
      fanOut: 1,
      siblingCollisionRate: null,
      totalCostUsd: null,
      evaluatedNodes: 0,
      cleanNodes: 0,
      cleanRate: null,
      verifiedNodes: 0,
      verifiedRate: null,
      shipDeterminableNodes: 0,
      shippedNodes: 0,
      shipRate: null,
    });
  });
});
