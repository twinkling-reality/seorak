/**
 * integrity.ts — publish-safe wire shapes and constants for deterministic run
 * verification receipts, diff-hygiene facts, live cross-session contention,
 * subagent execution trees, and cross-agent rescue attribution (ADR 010).
 *
 * Pure contract definitions and zero-argument empty factories only; evaluation
 * and git/event-stream derivation live in `packages/collector` and
 * `packages/worker` (`npm run types-boundary:check`).
 */
import type { AgentId } from "./agent.ts";

export const RUN_VERIFICATION_STATUSES = [
  "clean",
  "stale_verification",
  "hygiene_warning",
  "unverified",
] as const;

export type RunVerificationStatus = (typeof RUN_VERIFICATION_STATUSES)[number];

/** Strongest first. A pass of one kind never stands in for a kind before it. */
export const VERIFICATION_CHECK_KINDS = [
  "test",
  "build",
  "typecheck",
  "lint",
] as const;

export type VerificationCheckKind = (typeof VERIFICATION_CHECK_KINDS)[number];

export const INTEGRITY_EVENT_LIMITS = {
  recentReceiptsInOverview: 50,
  activeCollisionsInOverview: 50,
  concurrentReposInOverview: 50,
  subagentTreesInOverview: 50,
  maxTreeSessionIds: 128,
  maxCollisionSessionIds: 64,
  maxSpawnedSessionIds: 64,
} as const;

/**
 * Deterministic, content-free hygiene counts computed on-machine from git
 * working-tree / session diffs and single-file edit-oscillation tracking.
 *
 * No file paths, diff hunks, test names, or code fragments ever travel here.
 * `diffInspected` distinguishes a measured zero from an environment where no
 * git diff was observable (for example, event-order-only replay).
 */
export interface SessionHygieneFacts {
  diffInspected: boolean;
  testFilesDeleted: number;
  testCasesDeleted: number;
  skipsAdded: number;
  suppressionsAdded: number;
  editThrashFiles: number;
  assertionsWeakened: number;
  gateFilesModified: number;
  emptyCatchesAdded: number;
}

/**
 * Structured Run Verification Receipt for one session (`session.integrity`,
 * `OverviewSnapshot.integrity`, and MCP `verify_run`).
 */
export interface RunVerificationReceipt {
  status: RunVerificationStatus;
  editCalls: number;
  /** The kinds whose last known outcome is a pass. */
  verifiedKinds: VerificationCheckKind[];
  verificationRunsTotal: number;
  verificationRunsPassed: number;
  /** False while the last known outcome of any kind is a failure, true when at least one
   *  is known and none is a failure, null when no outcome is known. */
  lastVerificationPassed: boolean | null;
  /** Edit-family tool calls that the last pass of the strongest kind that passed in the run
   *  did not see: made after it or while it ran, also when that kind failed later. 0 when
   *  nothing passed. */
  unverifiedEditsAfterCheck: number;
  hygiene: SessionHygieneFacts;
}

/**
 * Two or more open sessions that modified the same salted `fileId`. One that waits for
 * the developer is among them for its first 30 minutes: its edits are still in the tree.
 */
export interface ActiveFileCollision {
  fileId: string;
  /** Basename only when `fileLabels` opt-in is enabled; otherwise null. */
  label: string | null;
  category:
    | "source"
    | "test"
    | "config"
    | "styles"
    | "docs"
    | "data"
    | "other"
    | null;
  repoId: string;
  project: string;
  sessionIds: string[];
  agents: AgentId[];
  /** True when all colliding sessions belong to one shared `rootSessionId` DAG. */
  sameRootTree: boolean;
}

/**
 * A repository with two or more sessions at work at once: heard from in the last 30
 * minutes, not ended and not waiting for the developer. `activeSessions` and `agents`
 * leave a waiting session out. `overlappingFiles` counts files, so its edits stay in.
 */
export interface ConcurrentRepoActivity {
  repoId: string;
  project: string;
  activeSessions: number;
  agents: AgentId[];
  overlappingFiles: number;
}

/**
 * Multi-agent parent -> child execution tree summary anchored at `rootSessionId`.
 */
export interface SubagentTreeSummary {
  rootSessionId: string;
  repoId: string;
  project: string;
  rootAgent: AgentId;
  totalNodes: number;
  /** Sessions of the tree at work now, so not one that waits for the developer. */
  activeNodes: number;
  maxDepth: number;
  /** Maximum direct children spawned by any single parent node in the tree. */
  fanOut: number;
  /** Colliding files / distinct files touched by members of this tree; null when
   *  no files were touched or fewer than two tree members touched files. */
  siblingCollisionRate: number | null;
  /** Sum of measured windowed cost across tree members; null when no member has
   *  known measured cost (never fabricated $0.00). */
  totalCostUsd: number | null;
  /** Tree members with a session.integrity receipt in the window that could be
   *  verified (ADR 010 section 3). */
  evaluatedNodes: number;
  /** Evaluated tree members whose latest receipt status is clean. */
  cleanNodes: number;
  /** cleanNodes / evaluatedNodes, or null when evaluatedNodes === 0. */
  cleanRate: number | null;
  /** Evaluated tree members that passed verification with zero stale post-check edits. */
  verifiedNodes: number;
  /** verifiedNodes / evaluatedNodes, or null when evaluatedNodes === 0. */
  verifiedRate: number | null;
  /** Tree members of which it is known whether they landed a commit. */
  shipDeterminableNodes: number;
  /** Determinable tree members that landed at least one commit. */
  shippedNodes: number;
  /** shippedNodes / shipDeterminableNodes, or null when shipDeterminableNodes === 0. */
  shipRate: number | null;
  agents: AgentId[];
  sessionIds: string[];
}

/**
 * Per-agent cross-session rescue attribution over the selected window.
 */
export interface AgentRescueRollup {
  agent: AgentId;
  /** Runs where this agent modified and verified/shipped files touched shortly
   *  prior by an errored, reverted, or unverified session. */
  rescuesPerformed: number;
  /** Runs of this agent whose files were stabilized shortly after by another run. */
  rescuesNeeded: number;
  rescuedFiles: number;
}

/**
 * One session's latest-wins integrity receipt row for the dashboard and terminal.
 */
export interface SessionIntegrityRow {
  sessionId: string;
  repoId: string;
  project: string;
  agent: AgentId;
  at: string;
  receipt: RunVerificationReceipt;
  rescuedFromAgent: AgentId | null;
  rescuedFilesCount: number;
}

/**
 * Per-repository integrity summary carried on `ProjectRollup.integrity`.
 */
export interface ProjectIntegrityRollup {
  /** Runs that could be verified: the sum of the four status counts, and what a
   *  clean rate divides by (ADR 010 section 3). 0 means there is no rate. */
  sessionsEvaluated: number;
  cleanCount: number;
  staleVerificationCount: number;
  hygieneWarningCount: number;
  unverifiedCount: number;
  rescueCount: number;
}

/**
 * Windowed run-verification, hygiene, rescue, contention, and subagent-tree
 * projection carried on `OverviewSnapshot.integrity`.
 */
export interface IntegrityReadingSnapshot {
  /** As on `ProjectIntegrityRollup`. The totals, the lists, and the rescues below
   *  also cover the runs that could not be verified. */
  sessionsEvaluated: number;
  cleanCount: number;
  staleVerificationCount: number;
  hygieneWarningCount: number;
  unverifiedCount: number;
  totalUnverifiedEditsAfterCheck: number;
  hygieneTotals: {
    diffInspectedSessions: number;
    testFilesDeleted: number;
    testCasesDeleted: number;
    skipsAdded: number;
    suppressionsAdded: number;
    editThrashFiles: number;
    assertionsWeakened: number;
    gateFilesModified: number;
    emptyCatchesAdded: number;
  };
  recentReceipts: SessionIntegrityRow[];
  rescues: {
    totalCount: number;
    byAgent: AgentRescueRollup[];
  };
  contention: {
    activeFileCollisions: ActiveFileCollision[];
    concurrentRepos: ConcurrentRepoActivity[];
    subagentTrees: SubagentTreeSummary[];
  };
}

export function emptyIntegrityReading(): IntegrityReadingSnapshot {
  return {
    sessionsEvaluated: 0,
    cleanCount: 0,
    staleVerificationCount: 0,
    hygieneWarningCount: 0,
    unverifiedCount: 0,
    totalUnverifiedEditsAfterCheck: 0,
    hygieneTotals: {
      diffInspectedSessions: 0,
      testFilesDeleted: 0,
      testCasesDeleted: 0,
      skipsAdded: 0,
      suppressionsAdded: 0,
      editThrashFiles: 0,
      assertionsWeakened: 0,
      gateFilesModified: 0,
      emptyCatchesAdded: 0,
    },
    recentReceipts: [],
    rescues: {
      totalCount: 0,
      byAgent: [],
    },
    contention: {
      activeFileCollisions: [],
      concurrentRepos: [],
      subagentTrees: [],
    },
  };
}
