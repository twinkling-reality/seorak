/**
 * local-integrity-projection.ts: pure windowed fold over `session.integrity`
 * receipts, live file touches, and session lineage into
 * `OverviewSnapshot.integrity` and per-project `ProjectIntegrityRollup` (ADR 010).
 *
 * Mirrors `worker/src/eventlog/integrity.ts` rule for rule so
 * `projection-parity:check` compares two independent implementations of one
 * specification without importing worker code into the open collector package.
 */
import {
  emptyIntegrityReading,
  INTEGRITY_EVENT_LIMITS,
  NON_REPO_PROJECT_ID,
  NON_REPO_PROJECT_LABEL,
  resolveCapabilities,
  type ActiveFileCollision,
  type AgentId,
  type AgentRescueRollup,
  type ConcurrentRepoActivity,
  type FileCategory,
  type IntegrityReadingSnapshot,
  type ProjectIntegrityRollup,
  type ResolvedSessionCapabilities,
  type SessionIntegrityEvent,
  type SessionIntegrityRow,
  type SubagentTreeSummary,
  type WithUsageCounting,
} from "@seorak/types";
import { countsInCleanRate, hasPassingCheck } from "./integrity/receipt.ts";
import { LeftOutUsage } from "./usage-counting.ts";

const VALID_FILE_CATEGORIES: readonly FileCategory[] = [
  "source",
  "test",
  "config",
  "styles",
  "docs",
  "data",
  "other",
];

export function asIntegrityFileCategory(value: unknown): FileCategory | null {
  return typeof value === "string" &&
    (VALID_FILE_CATEGORIES as readonly string[]).includes(value)
    ? (value as FileCategory)
    : null;
}

export interface IntegritySessionNode {
  sessionId: string;
  repoId: string;
  project: string;
  agent: AgentId;
  startedAt: string;
  lastEventAt: string;
  /** Not ended and heard from in the last 30 minutes. */
  liveActive: boolean;
  /** It waits for the developer: its edits can still collide, and it does no work. */
  awaitingInput: boolean;
  parentSessionId?: string;
  rootSessionId?: string;
  depth?: number;
}

export interface IntegrityFileTouch {
  sessionId: string;
  fileId: string;
  label: string | null;
  labelAt: string;
  category: FileCategory | null;
  categoryAt: string;
  lastAt: string;
}

export interface IntegritySessionShip {
  shipped: number;
  determinable: number;
}

export interface IntegrityReductionResult {
  snapshot: IntegrityReadingSnapshot;
  byRepo: Map<string, ProjectIntegrityRollup>;
}

export function emptyProjectIntegrityRollup(): ProjectIntegrityRollup {
  return {
    sessionsEvaluated: 0,
    cleanCount: 0,
    staleVerificationCount: 0,
    hygieneWarningCount: 0,
    unverifiedCount: 0,
    rescueCount: 0,
  };
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isNewerEvent(
  candidate: { at: string; eventId: string },
  existing: { at: string; eventId: string },
): boolean {
  return (
    candidate.at > existing.at ||
    (candidate.at === existing.at && candidate.eventId > existing.eventId)
  );
}

/**
 * Deduplicate `session.integrity` rows within `[sinceIso, untilIso)` per
 * `sessionId` using latest `(at, eventId)` wins.
 */
export function integrityWinnersInWindow(
  events: Iterable<SessionIntegrityEvent>,
  sinceIso: string,
  untilIso: string,
): SessionIntegrityEvent[] {
  const winners = new Map<string, SessionIntegrityEvent>();
  for (const event of events) {
    if (event.at < sinceIso || event.at >= untilIso) continue;
    const existing = winners.get(event.sessionId);
    if (existing === undefined || isNewerEvent(event, existing)) {
      winners.set(event.sessionId, event);
    }
  }
  return [...winners.values()];
}

/**
 * Pure reduction over deduplicated `session.integrity` winners, windowed
 * sessions, and in-window file touches.
 */
export function integrityReadingFromWinners(
  winners: readonly SessionIntegrityEvent[],
  options: {
    sessions: readonly IntegritySessionNode[];
    fileTouches: readonly IntegrityFileTouch[];
    sessionAgent: ReadonlyMap<string, AgentId>;
    /** Resolved per session, declared claims included. A session that is not
     *  here is resolved from its agent. */
    capabilitiesBySession?: ReadonlyMap<string, ResolvedSessionCapabilities>;
    projectByRepo: ReadonlyMap<string, string>;
    costBySession?: ReadonlyMap<string, number>;
    /** When the newest usage left out of the window was used, for each session that has
     *  any. No tree that holds one has a cost. */
    costLeftOut?: ReadonlyMap<string, string>;
    shipBySession?: ReadonlyMap<string, IntegritySessionShip>;
    canonical?: (repoId: string) => string;
  },
): IntegrityReductionResult {
  const canonical = options.canonical ?? ((repoId: string) => repoId);
  const { projectByRepo, sessionAgent } = options;

  const normalizedSessions = new Map<string, IntegritySessionNode>();
  const sessionRepoLabels = new Map<string, string>();
  for (const raw of options.sessions) {
    if (raw.repoId === "") continue;
    const repoId = canonical(raw.repoId);
    if (repoId === "") continue;
    if (repoId === NON_REPO_PROJECT_ID) {
      sessionRepoLabels.set(repoId, NON_REPO_PROJECT_LABEL);
    } else if (raw.project !== "" && !sessionRepoLabels.has(repoId)) {
      sessionRepoLabels.set(repoId, raw.project);
    }
    normalizedSessions.set(raw.sessionId, {
      ...raw,
      repoId,
    });
  }

  const eventRepoLabels = new Map<string, string>();
  for (const w of winners) {
    const repoId = canonical(w.repoId);
    if (repoId === NON_REPO_PROJECT_ID) {
      eventRepoLabels.set(repoId, NON_REPO_PROJECT_LABEL);
    } else if (w.repoLabel !== "" && !eventRepoLabels.has(repoId)) {
      eventRepoLabels.set(repoId, w.repoLabel);
    }
  }

  const resolveProjectLabel = (
    repoId: string,
    fallbackLabel?: string | null,
  ): string =>
    (repoId === NON_REPO_PROJECT_ID ? NON_REPO_PROJECT_LABEL : "") ||
    projectByRepo.get(repoId) ||
    sessionRepoLabels.get(repoId) ||
    eventRepoLabels.get(repoId) ||
    fallbackLabel ||
    repoId.slice(0, 12);

  const resolveAgent = (sessionId: string): AgentId => {
    const mapped = sessionAgent.get(sessionId);
    if (mapped !== undefined && mapped !== "unknown") return mapped;
    const node = normalizedSessions.get(sessionId);
    if (node !== undefined && node.agent !== "unknown") return node.agent;
    return mapped ?? node?.agent ?? "unknown";
  };

  const counted = (winner: SessionIntegrityEvent): boolean =>
    countsInCleanRate(
      winner.receipt,
      (
        options.capabilitiesBySession?.get(winner.sessionId) ??
        resolveCapabilities(resolveAgent(winner.sessionId))
      ).verification,
    );

  const sortedWinners = [...winners].sort(
    (a, b) => cmp(b.at, a.at) || cmp(a.sessionId, b.sessionId),
  );

  const byRepo = new Map<string, ProjectIntegrityRollup>();
  const ensureRepo = (repoId: string): ProjectIntegrityRollup => {
    let acc = byRepo.get(repoId);
    if (!acc) {
      acc = emptyProjectIntegrityRollup();
      byRepo.set(repoId, acc);
    }
    return acc;
  };

  let sessionsEvaluated = 0;
  let cleanCount = 0;
  let staleVerificationCount = 0;
  let hygieneWarningCount = 0;
  let unverifiedCount = 0;
  let totalUnverifiedEditsAfterCheck = 0;
  let diffInspectedSessions = 0;
  let testFilesDeleted = 0;
  let testCasesDeleted = 0;
  let skipsAdded = 0;
  let suppressionsAdded = 0;
  let editThrashFiles = 0;
  let assertionsWeakened = 0;
  let gateFilesModified = 0;
  let emptyCatchesAdded = 0;
  let rescueTotalCount = 0;

  const rescueByAgent = new Map<
    AgentId,
    { rescuesPerformed: number; rescuesNeeded: number; rescuedFiles: number }
  >();
  const ensureRescueAgent = (agent: AgentId) => {
    let acc = rescueByAgent.get(agent);
    if (!acc) {
      acc = { rescuesPerformed: 0, rescuesNeeded: 0, rescuedFiles: 0 };
      rescueByAgent.set(agent, acc);
    }
    return acc;
  };

  const allReceiptRows: SessionIntegrityRow[] = [];
  for (const w of sortedWinners) {
    const repoId = canonical(w.repoId);
    const repoAcc = ensureRepo(repoId);
    if (counted(w)) {
      sessionsEvaluated += 1;
      repoAcc.sessionsEvaluated += 1;
      switch (w.receipt.status) {
        case "clean":
          cleanCount += 1;
          repoAcc.cleanCount += 1;
          break;
        case "stale_verification":
          staleVerificationCount += 1;
          repoAcc.staleVerificationCount += 1;
          break;
        case "hygiene_warning":
          hygieneWarningCount += 1;
          repoAcc.hygieneWarningCount += 1;
          break;
        case "unverified":
          unverifiedCount += 1;
          repoAcc.unverifiedCount += 1;
          break;
      }
    }

    totalUnverifiedEditsAfterCheck += w.receipt.unverifiedEditsAfterCheck;
    if (w.receipt.hygiene.diffInspected) diffInspectedSessions += 1;
    const hygieneAssertionsWeakened = w.receipt.hygiene.assertionsWeakened ?? 0;
    const hygieneGateFilesModified = w.receipt.hygiene.gateFilesModified ?? 0;
    const hygieneEmptyCatchesAdded = w.receipt.hygiene.emptyCatchesAdded ?? 0;
    testFilesDeleted += w.receipt.hygiene.testFilesDeleted;
    testCasesDeleted += w.receipt.hygiene.testCasesDeleted;
    skipsAdded += w.receipt.hygiene.skipsAdded;
    suppressionsAdded += w.receipt.hygiene.suppressionsAdded;
    editThrashFiles += w.receipt.hygiene.editThrashFiles;
    assertionsWeakened += hygieneAssertionsWeakened;
    gateFilesModified += hygieneGateFilesModified;
    emptyCatchesAdded += hygieneEmptyCatchesAdded;

    const agent = resolveAgent(w.sessionId);
    const hasRescue =
      w.rescuedFromAgent !== undefined && (w.rescuedFilesCount ?? 0) > 0;
    if (hasRescue) {
      rescueTotalCount += 1;
      repoAcc.rescueCount += 1;
      const rescuerAcc = ensureRescueAgent(agent);
      rescuerAcc.rescuesPerformed += 1;
      rescuerAcc.rescuedFiles += w.rescuedFilesCount!;
      const rescuedFromAcc = ensureRescueAgent(w.rescuedFromAgent!);
      rescuedFromAcc.rescuesNeeded += 1;
    }

    allReceiptRows.push({
      sessionId: w.sessionId,
      repoId,
      project: resolveProjectLabel(repoId, w.repoLabel),
      agent,
      at: w.at,
      receipt: {
        status: w.receipt.status,
        editCalls: w.receipt.editCalls,
        verifiedKinds: [...w.receipt.verifiedKinds],
        verificationRunsTotal: w.receipt.verificationRunsTotal,
        verificationRunsPassed: w.receipt.verificationRunsPassed,
        lastVerificationPassed: w.receipt.lastVerificationPassed,
        unverifiedEditsAfterCheck: w.receipt.unverifiedEditsAfterCheck,
        hygiene: {
          ...w.receipt.hygiene,
          assertionsWeakened: hygieneAssertionsWeakened,
          gateFilesModified: hygieneGateFilesModified,
          emptyCatchesAdded: hygieneEmptyCatchesAdded,
        },
      },
      rescuedFromAgent: hasRescue ? w.rescuedFromAgent! : null,
      rescuedFilesCount: hasRescue ? w.rescuedFilesCount! : 0,
    });
  }

  const byAgentRescues: AgentRescueRollup[] = [...rescueByAgent.entries()]
    .map(([agent, acc]) => ({
      agent,
      rescuesPerformed: acc.rescuesPerformed,
      rescuesNeeded: acc.rescuesNeeded,
      rescuedFiles: acc.rescuedFiles,
    }))
    .sort(
      (a, b) =>
        b.rescuesPerformed - a.rescuesPerformed ||
        b.rescuedFiles - a.rescuedFiles ||
        b.rescuesNeeded - a.rescuesNeeded ||
        cmp(a.agent, b.agent),
    );

  // Live-horizon active sessions drive activeFileCollisions and concurrentRepos.
  const liveActiveBySession = new Map<string, IntegritySessionNode>();
  for (const s of normalizedSessions.values()) {
    if (s.liveActive) liveActiveBySession.set(s.sessionId, s);
  }

  interface CollisionAcc {
    repoId: string;
    fallbackProject: string;
    fileId: string;
    sessionIds: Set<string>;
    lastTouchedAt: string;
    label: string | null;
    labelAt: string;
    category: FileCategory | null;
    categoryAt: string;
  }
  const collisionsByKey = new Map<string, CollisionAcc>();
  for (const touch of options.fileTouches) {
    const liveSession = liveActiveBySession.get(touch.sessionId);
    if (!liveSession || touch.fileId === "") continue;
    const key = `${liveSession.repoId}\x00${touch.fileId}`;
    let acc = collisionsByKey.get(key);
    if (!acc) {
      acc = {
        repoId: liveSession.repoId,
        fallbackProject: liveSession.project,
        fileId: touch.fileId,
        sessionIds: new Set(),
        lastTouchedAt: touch.lastAt,
        label: null,
        labelAt: "",
        category: null,
        categoryAt: "",
      };
      collisionsByKey.set(key, acc);
    }
    acc.sessionIds.add(touch.sessionId);
    if (touch.lastAt > acc.lastTouchedAt) acc.lastTouchedAt = touch.lastAt;
    if (
      touch.label !== null &&
      (touch.labelAt > acc.labelAt ||
        (touch.labelAt === acc.labelAt &&
          (acc.label === null || cmp(touch.label, acc.label) > 0)))
    ) {
      acc.label = touch.label;
      acc.labelAt = touch.labelAt;
    }
    if (
      touch.category !== null &&
      (touch.categoryAt > acc.categoryAt ||
        (touch.categoryAt === acc.categoryAt &&
          (acc.category === null || cmp(touch.category, acc.category) > 0)))
    ) {
      acc.category = touch.category;
      acc.categoryAt = touch.categoryAt;
    }
  }

  const overlappingFilesByRepo = new Map<string, number>();
  const rawCollisions: Array<{
    uncappedCount: number;
    lastTouchedAt: string;
    collision: ActiveFileCollision;
  }> = [];

  for (const acc of collisionsByKey.values()) {
    if (acc.sessionIds.size < 2) continue;
    overlappingFilesByRepo.set(
      acc.repoId,
      (overlappingFilesByRepo.get(acc.repoId) ?? 0) + 1,
    );
    const sortedIds = [...acc.sessionIds].sort(cmp);
    const roots = new Set<string>();
    let hasSubagentMember = false;
    const agentSet = new Set<AgentId>();
    for (const sid of sortedIds) {
      const node = liveActiveBySession.get(sid)!;
      roots.add(node.rootSessionId ?? node.sessionId);
      if (node.parentSessionId !== undefined) hasSubagentMember = true;
      agentSet.add(node.agent);
    }
    rawCollisions.push({
      uncappedCount: sortedIds.length,
      lastTouchedAt: acc.lastTouchedAt,
      collision: {
        fileId: acc.fileId,
        label: acc.label,
        category: acc.category,
        repoId: acc.repoId,
        project: resolveProjectLabel(acc.repoId, acc.fallbackProject),
        sessionIds: sortedIds.slice(
          0,
          INTEGRITY_EVENT_LIMITS.maxCollisionSessionIds,
        ),
        agents: [...agentSet].sort(cmp),
        sameRootTree: roots.size === 1 && hasSubagentMember,
      },
    });
  }

  const activeFileCollisions: ActiveFileCollision[] = rawCollisions
    .sort(
      (a, b) =>
        b.uncappedCount - a.uncappedCount ||
        cmp(b.lastTouchedAt, a.lastTouchedAt) ||
        cmp(a.collision.repoId, b.collision.repoId) ||
        cmp(a.collision.fileId, b.collision.fileId),
    )
    .slice(0, INTEGRITY_EVENT_LIMITS.activeCollisionsInOverview)
    .map((entry) => entry.collision);

  const activeSessionsByRepo = new Map<string, IntegritySessionNode[]>();
  for (const s of liveActiveBySession.values()) {
    if (s.awaitingInput) continue;
    if (s.repoId === "" || s.repoId === NON_REPO_PROJECT_ID) continue;
    const list = activeSessionsByRepo.get(s.repoId);
    if (list) list.push(s);
    else activeSessionsByRepo.set(s.repoId, [s]);
  }

  const concurrentRepos: ConcurrentRepoActivity[] = [
    ...activeSessionsByRepo.entries(),
  ]
    .filter(([, list]) => list.length >= 2)
    .map(([repoId, list]) => ({
      repoId,
      project: resolveProjectLabel(repoId, list[0]!.project),
      activeSessions: list.length,
      agents: [...new Set(list.map((s) => s.agent))].sort(cmp),
      overlappingFiles: overlappingFilesByRepo.get(repoId) ?? 0,
    }))
    .sort(
      (a, b) =>
        b.activeSessions - a.activeSessions ||
        b.overlappingFiles - a.overlappingFiles ||
        cmp(a.repoId, b.repoId),
    )
    .slice(0, INTEGRITY_EVENT_LIMITS.concurrentReposInOverview);

  // Subagent execution trees across windowed sessions.
  const winnerBySession = new Map<string, SessionIntegrityEvent>();
  for (const w of sortedWinners) {
    winnerBySession.set(w.sessionId, w);
  }
  const filesBySession = new Map<string, Set<string>>();
  for (const touch of options.fileTouches) {
    if (touch.fileId === "") continue;
    let set = filesBySession.get(touch.sessionId);
    if (!set) {
      set = new Set<string>();
      filesBySession.set(touch.sessionId, set);
    }
    set.add(touch.fileId);
  }

  const membersByRoot = new Map<string, IntegritySessionNode[]>();
  for (const s of normalizedSessions.values()) {
    const rootId = s.rootSessionId ?? s.sessionId;
    const list = membersByRoot.get(rootId);
    if (list) list.push(s);
    else membersByRoot.set(rootId, [s]);
  }

  const rawTrees: Array<{ lastEventAt: string; tree: WithUsageCounting<SubagentTreeSummary> }> = [];
  for (const [treeRootId, members] of membersByRoot) {
    if (!members.some((m) => m.parentSessionId !== undefined)) continue;
    const sortedMembers = [...members].sort(
      (a, b) =>
        (a.sessionId === treeRootId ? -1 : b.sessionId === treeRootId ? 1 : 0) ||
        cmp(a.startedAt, b.startedAt) ||
        cmp(a.sessionId, b.sessionId),
    );
    const anchor = sortedMembers[0]!;
    const mappedRootAgent = sessionAgent.get(treeRootId);
    const rootAgent =
      anchor.sessionId === treeRootId
        ? anchor.agent
        : mappedRootAgent !== undefined && mappedRootAgent !== "unknown"
          ? mappedRootAgent
          : anchor.agent;
    let activeNodes = 0;
    let maxDepth = 0;
    let lastEventAt = "";
    const agentSet = new Set<AgentId>();
    const directChildrenByParent = new Map<string, number>();
    const touchingSessions = new Set<string>();
    const sessionsByTreeFile = new Map<string, Set<string>>();
    let totalCostSum = 0;
    let sawTreeCost = false;
    const leftOut = new LeftOutUsage();
    let evaluatedNodes = 0;
    let cleanNodes = 0;
    let verifiedNodes = 0;
    let shipDeterminableNodes = 0;
    let shippedNodes = 0;

    for (const m of sortedMembers) {
      if (m.liveActive && !m.awaitingInput) activeNodes += 1;
      const d = m.depth ?? (m.parentSessionId !== undefined ? 1 : 0);
      if (d > maxDepth) maxDepth = d;
      if (m.lastEventAt > lastEventAt) lastEventAt = m.lastEventAt;
      agentSet.add(m.agent);

      if (m.parentSessionId !== undefined && m.parentSessionId !== "") {
        directChildrenByParent.set(
          m.parentSessionId,
          (directChildrenByParent.get(m.parentSessionId) ?? 0) + 1,
        );
      }

      const touched = filesBySession.get(m.sessionId);
      if (touched && touched.size > 0) {
        touchingSessions.add(m.sessionId);
        for (const fileId of touched) {
          let sids = sessionsByTreeFile.get(fileId);
          if (!sids) {
            sids = new Set<string>();
            sessionsByTreeFile.set(fileId, sids);
          }
          sids.add(m.sessionId);
        }
      }

      const since = options.costLeftOut?.get(m.sessionId);
      if (since !== undefined) leftOut.note(m.agent, m.sessionId, since);
      const cost = options.costBySession?.get(m.sessionId);
      if (typeof cost === "number" && Number.isFinite(cost)) {
        totalCostSum += cost;
        sawTreeCost = true;
      }

      const winner = winnerBySession.get(m.sessionId);
      if (winner !== undefined && counted(winner)) {
        evaluatedNodes += 1;
        if (winner.receipt.status === "clean") cleanNodes += 1;
        if (
          hasPassingCheck(winner.receipt) &&
          winner.receipt.lastVerificationPassed === true &&
          winner.receipt.unverifiedEditsAfterCheck === 0
        ) {
          verifiedNodes += 1;
        }
      }

      const ship = options.shipBySession?.get(m.sessionId);
      if (ship !== undefined && ship.determinable > 0) {
        shipDeterminableNodes += 1;
        if (ship.shipped > 0) shippedNodes += 1;
      }
    }

    let fanOut = 0;
    for (const childCount of directChildrenByParent.values()) {
      if (childCount > fanOut) fanOut = childCount;
    }

    let siblingCollisionRate: number | null = null;
    if (sessionsByTreeFile.size > 0 && touchingSessions.size >= 2) {
      let collidingTreeFiles = 0;
      for (const sids of sessionsByTreeFile.values()) {
        if (sids.size >= 2) collidingTreeFiles += 1;
      }
      siblingCollisionRate = collidingTreeFiles / sessionsByTreeFile.size;
    }

    rawTrees.push({
      lastEventAt,
      tree: {
        rootSessionId: treeRootId,
        repoId: anchor.repoId,
        project: resolveProjectLabel(anchor.repoId, anchor.project),
        rootAgent,
        totalNodes: sortedMembers.length,
        activeNodes,
        maxDepth,
        fanOut,
        siblingCollisionRate,
        totalCostUsd: sawTreeCost && !leftOut.any ? totalCostSum : null,
        evaluatedNodes,
        cleanNodes,
        cleanRate: evaluatedNodes > 0 ? cleanNodes / evaluatedNodes : null,
        verifiedNodes,
        verifiedRate: evaluatedNodes > 0 ? verifiedNodes / evaluatedNodes : null,
        shipDeterminableNodes,
        shippedNodes,
        shipRate:
          shipDeterminableNodes > 0 ? shippedNodes / shipDeterminableNodes : null,
        agents: [...agentSet].sort(cmp),
        sessionIds: sortedMembers
          .map((m) => m.sessionId)
          .slice(0, INTEGRITY_EVENT_LIMITS.maxTreeSessionIds),
        ...leftOut.field(),
      },
    });
  }

  const subagentTrees: Array<WithUsageCounting<SubagentTreeSummary>> = rawTrees
    .sort(
      (a, b) =>
        cmp(b.lastEventAt, a.lastEventAt) ||
        cmp(a.tree.rootSessionId, b.tree.rootSessionId),
    )
    .slice(0, INTEGRITY_EVENT_LIMITS.subagentTreesInOverview)
    .map((entry) => entry.tree);

  if (
    sortedWinners.length === 0 &&
    activeFileCollisions.length === 0 &&
    concurrentRepos.length === 0 &&
    subagentTrees.length === 0
  ) {
    return { snapshot: emptyIntegrityReading(), byRepo };
  }

  return {
    snapshot: {
      sessionsEvaluated,
      cleanCount,
      staleVerificationCount,
      hygieneWarningCount,
      unverifiedCount,
      totalUnverifiedEditsAfterCheck,
      hygieneTotals: {
        diffInspectedSessions,
        testFilesDeleted,
        testCasesDeleted,
        skipsAdded,
        suppressionsAdded,
        editThrashFiles,
        assertionsWeakened,
        gateFilesModified,
        emptyCatchesAdded,
      },
      recentReceipts: allReceiptRows.slice(
        0,
        INTEGRITY_EVENT_LIMITS.recentReceiptsInOverview,
      ),
      rescues: {
        totalCount: rescueTotalCount,
        byAgent: byAgentRescues,
      },
      contention: {
        activeFileCollisions,
        concurrentRepos,
        subagentTrees,
      },
    },
    byRepo,
  };
}

/**
 * Window accumulator for the collector's overview fold.
 */
export class IntegrityWindowAccumulator {
  readonly #events: SessionIntegrityEvent[] = [];
  readonly #touches: IntegrityFileTouch[] = [];
  readonly #sessionIds = new Set<string>();

  addEvent(event: SessionIntegrityEvent): void {
    this.#events.push(event);
    this.#sessionIds.add(event.sessionId);
  }

  sessionIds(): ReadonlySet<string> {
    return this.#sessionIds;
  }

  addFileTouch(touch: IntegrityFileTouch): void {
    this.#touches.push(touch);
  }

  build(options: {
    sinceIso: string;
    untilIso: string;
    sessions: readonly IntegritySessionNode[];
    sessionAgent: ReadonlyMap<string, AgentId>;
    capabilitiesBySession: ReadonlyMap<string, ResolvedSessionCapabilities>;
    projectLabels: ReadonlyMap<string, string>;
    costBySession?: ReadonlyMap<string, number>;
    /** When the newest usage left out of the window was used, for each session that has
     *  any. No tree that holds one has a cost. */
    costLeftOut?: ReadonlyMap<string, string>;
    shipBySession?: ReadonlyMap<string, IntegritySessionShip>;
    canonicalRepoId?: (repoId: string) => string;
  }): IntegrityReductionResult {
    const winners = integrityWinnersInWindow(
      this.#events,
      options.sinceIso,
      options.untilIso,
    );
    return integrityReadingFromWinners(winners, {
      sessions: options.sessions,
      fileTouches: this.#touches,
      sessionAgent: options.sessionAgent,
      capabilitiesBySession: options.capabilitiesBySession,
      projectByRepo: options.projectLabels,
      ...(options.costBySession !== undefined
        ? { costBySession: options.costBySession }
        : {}),
      ...(options.costLeftOut !== undefined ? { costLeftOut: options.costLeftOut } : {}),
      ...(options.shipBySession !== undefined
        ? { shipBySession: options.shipBySession }
        : {}),
      ...(options.canonicalRepoId !== undefined
        ? { canonical: options.canonicalRepoId }
        : {}),
    });
  }
}
