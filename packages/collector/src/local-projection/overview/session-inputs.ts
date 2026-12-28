/**
 * Session-derived inputs of the overview: integrity, one-shot rates, agent
 * outcomes and the performance snapshot.
 */
import {
  ABANDONED_THRESHOLD_MS,
  NON_REPO_PROJECT_ID,
  NON_REPO_PROJECT_LABEL,
  type AgentId,
  type ResolvedSessionCapabilities,
} from "@seorak/types";
import { countedSum } from "../../usage-counting.ts";
import type { IntegritySessionNode } from "../../local-integrity-projection.ts";
import { collapseSurvivalBySession } from "../accumulators.ts";
import {
  buildPerformanceSnapshot,
  type PerformanceSessionInput,
} from "../performance.ts";
import {
  computeLocalOneShotRates,
  localAgentOutcomesFrom,
  resolveLocalSurvivalSessionAgents,
} from "../overview-rollups.ts";
import type { OverviewFoldContext } from "./context.ts";
import type { ResidentAgentCapabilities } from "./resident.ts";

/** The rollups that need every pass finished before they can be read. */
export function deriveSessionInputs(
  ctx: OverviewFoldContext,
  residentAgentCapabilities: ResidentAgentCapabilities,
) {
  const {
    nowMs,
    windowStart,
    windowEnd,
    database,
    startDeclsFor,
    meta,
    global,
    repoLabels,
    carrierTokens,
    windowCostBySession,
    callsOfSession,
    partlyPricedSessions,
    costLeftOut,
    provenByLeftOutSnapshot,
    inWindowStartCandidates,
    integrityAcc,
    live,
    residentRows,
    perfBySession,
    explorationTotals,
    explorationDaily,
    explorationByRepo,
    priorExplorationByRepo,
    sessionEditCalls,
    sessionFilesTouched,
    canonicalRepoId,
  } = ctx;

  const integritySessionNodesById = new Map<string, IntegritySessionNode>();
  const integritySessionAgents = new Map<string, AgentId>();
  for (const row of residentRows) {
    const startDecl = startDeclsFor(row.sessionId);
    const parentSessionId =
      startDecl?.parentSessionId ?? (row.parentSessionId ?? undefined);
    const rootSessionId =
      startDecl?.rootSessionId ?? (row.rootSessionId ?? undefined);
    const depth = startDecl?.depth ?? row.depth;
    integritySessionAgents.set(row.sessionId, row.agent);
    integritySessionNodesById.set(row.sessionId, {
      sessionId: row.sessionId,
      repoId: row.repoId,
      project: row.repoLabel,
      agent: row.agent,
      startedAt: row.startedAt,
      lastEventAt: row.lastEventAt,
      liveActive:
        row.endedAt === null &&
        nowMs - Date.parse(row.lastEventAt) < ABANDONED_THRESHOLD_MS,
      awaitingInput: row.status === "needs-you",
      ...(parentSessionId !== undefined ? { parentSessionId } : {}),
      ...(rootSessionId !== undefined ? { rootSessionId } : {}),
      ...(depth !== undefined ? { depth } : {}),
    });
  }
  for (const liveSummary of live) {
    integritySessionAgents.set(liveSummary.sessionId, liveSummary.agent);
    if (!integritySessionNodesById.has(liveSummary.sessionId)) {
      integritySessionNodesById.set(liveSummary.sessionId, {
        sessionId: liveSummary.sessionId,
        repoId: liveSummary.repoId,
        project: liveSummary.project,
        agent: liveSummary.agent,
        startedAt: liveSummary.startedAt,
        lastEventAt: liveSummary.lastEventAt,
        liveActive:
          liveSummary.status !== "ended" &&
          nowMs - Date.parse(liveSummary.lastEventAt) < ABANDONED_THRESHOLD_MS,
        awaitingInput: liveSummary.awaitingInput === true,
        ...(liveSummary.parentSessionId !== undefined
          ? { parentSessionId: liveSummary.parentSessionId }
          : {}),
        ...(liveSummary.rootSessionId !== undefined
          ? { rootSessionId: liveSummary.rootSessionId }
          : {}),
        ...(liveSummary.depth !== undefined ? { depth: liveSummary.depth } : {}),
      });
    }
  }
  const integrityCapabilities = new Map<string, ResolvedSessionCapabilities>();
  for (const sid of integrityAcc.sessionIds()) {
    integrityCapabilities.set(sid, meta(sid).capabilities);
    if (!integritySessionAgents.has(sid)) {
      integritySessionAgents.set(sid, meta(sid).agent);
    }
  }
  for (const node of integritySessionNodesById.values()) {
    if (node.rootSessionId && !integritySessionAgents.has(node.rootSessionId)) {
      integritySessionAgents.set(node.rootSessionId, meta(node.rootSessionId).agent);
    }
  }
  const integrityResult = integrityAcc.build({
    sinceIso: windowStart,
    untilIso: windowEnd,
    sessions: [...integritySessionNodesById.values()],
    sessionAgent: integritySessionAgents,
    capabilitiesBySession: integrityCapabilities,
    projectLabels: repoLabels,
    costBySession: windowCostBySession,
    shipBySession: global.landed.shipping(),
    costLeftOut,
    canonicalRepoId,
  });

  const oneShot = computeLocalOneShotRates(
    database,
    inWindowStartCandidates,
    windowStart,
    windowEnd,
    canonicalRepoId,
    meta,
  );
  const globalSurvivalEntries = collapseSurvivalBySession(global.survival);
  const survivalSessionAgent = resolveLocalSurvivalSessionAgents(
    database,
    globalSurvivalEntries,
    meta,
  );
  const priceableAgents = new Set(
    [...residentAgentCapabilities.entries()]
      .filter(([, entry]) => entry.capabilities.cost !== "none")
      .map(([agent]) => agent),
  );
  const globalAgentOutcomes = localAgentOutcomesFrom(
    globalSurvivalEntries,
    survivalSessionAgent,
    windowCostBySession,
    costLeftOut,
    partlyPricedSessions,
    (agent) => priceableAgents.has(agent),
  );

  const survivalFateBySession = new Map(
    globalSurvivalEntries.map((entry) => [entry.sessionId, entry.fate]),
  );
  const performanceSessions: PerformanceSessionInput[] = residentRows.map((row) => {
    const session = meta(row.sessionId);
    const carried = carrierTokens.get(row.sessionId);
    const startDecl = startDeclsFor(row.sessionId);
    const parentSessionId =
      startDecl?.parentSessionId ?? (row.parentSessionId ?? undefined);
    const rootSessionId =
      startDecl?.rootSessionId ?? (row.rootSessionId ?? undefined);
    const depth = startDecl?.depth ?? row.depth;
    const cid = row.repoId === "" ? "" : canonicalRepoId(row.repoId);
    const project =
      cid === NON_REPO_PROJECT_ID ? NON_REPO_PROJECT_LABEL : row.repoLabel;
    // The row itself is of the whole life of the session, and so is what it lacks. What was
    // used in the window is known, whatever was wrong before it.
    const usageLeftOut = costLeftOut.has(row.sessionId);
    const { tokens: inWindow, isPartial } = callsOfSession.get(row.sessionId)!;
    // A running total holds what a call used that could not be read. The calls themselves do not.
    const tokensPartial = carried === undefined && isPartial;
    const billableTokens = usageLeftOut
      ? null
      : carried !== undefined
        ? carried.input + carried.output
        : session.capabilities.hasTokens && session.capabilities.costScope !== "session"
          ? countedSum(inWindow.input + inWindow.output, tokensPartial)
          : null;
    return {
      sessionId: row.sessionId,
      repoId: cid,
      project,
      agent: row.agent,
      capabilities: session.capabilities,
      measuredWork:
        row.toolCallCount > 0 ||
        carried !== undefined ||
        provenByLeftOutSnapshot.has(row.sessionId),
      billableTokens,
      costUsd: windowCostBySession.get(row.sessionId),
      costPartial: partlyPricedSessions.has(row.sessionId),
      tokensPartial,
      usageLeftOut,
      editCalls: sessionEditCalls.get(row.sessionId) ?? 0,
      ...(parentSessionId !== undefined ? { parentSessionId } : {}),
      ...(rootSessionId !== undefined ? { rootSessionId } : {}),
      ...(depth !== undefined ? { depth } : {}),
      stats: perfBySession.get(row.sessionId),
    };
  });
  const performance = buildPerformanceSnapshot({
    sessions: performanceSessions,
    exploration: {
      readCalls: explorationTotals.readCalls,
      editCalls: explorationTotals.editCalls,
      priorReadCalls: explorationTotals.priorReadCalls,
      priorEditCalls: explorationTotals.priorEditCalls,
      daily: explorationDaily,
      byRepo: explorationByRepo,
      priorByRepo: priorExplorationByRepo,
    },
    projectLabels: repoLabels,
    shipBySession: global.landed.shipping(),
    survivalFateBySession,
    filesBySession: sessionFilesTouched,
  });

  return {
    integrityResult,
    oneShot,
    survivalSessionAgent,
    priceableAgents,
    globalAgentOutcomes,
    performance,
  };
}

export type SessionInputs = ReturnType<typeof deriveSessionInputs>;
