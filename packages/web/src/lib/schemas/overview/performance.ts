// Zod schemas for OverviewSnapshot.performance (six compounding agentic
// performance stats). Closed unions are derived directly from @seorak/types
// so union-parity:check stays locked to the shared wire contract.
import { z } from 'zod';
import {
  CONTEXT_DEPTH_BANDS,
  UNDO_KINDS,
  VERIFICATION_CHECK_KINDS,
  emptyHumanWaitPerformance,
  emptyLandingPerformance,
  type PerformanceSnapshot,
} from '@seorak/types';
import { periodDeltaSchema } from './projects.js';

export const contextDepthBandStatSchema = z.object({
  band: z.enum(CONTEXT_DEPTH_BANDS),
  turns: z.number(),
  errorRate: z.number().nullable(),
  errored: z.number(),
  erroredReturned: z.number(),
  verificationPassRate: z.number().nullable(),
  verificationPassed: z.number(),
  verificationRuns: z.number(),
  costPerEdit: z.number().nullable(),
  pricedCostUsd: z.number().nullable(),
  pricedEdits: z.number(),
});

export const cacheExpiryTaxSchema = z.object({
  expiryCount: z.number(),
  sessionsAffected: z.number(),
  eligibleTurns: z.number(),
  cacheWriteTokens: z.number(),
  estimatedCostUsd: z.number().nullable(),
});

export const contextDepthPerformanceSchema = z.object({
  bands: z.array(contextDepthBandStatSchema),
  totalTurns: z.number(),
  cacheExpiry: cacheExpiryTaxSchema.nullable(),
  compactionCount: z.number(),
});

export const autonomySliceSchema = z.object({
  medianCallsPerPrompt: z.number().nullable(),
  medianActiveMinutesPerPrompt: z.number().nullable(),
  sessionsObserved: z.number(),
  promptsTotal: z.number(),
  toolCallsTotal: z.number(),
});

export const agentAutonomySliceSchema = autonomySliceSchema.extend({
  agent: z.string(),
});

export const projectAutonomySliceSchema = autonomySliceSchema.extend({
  repoId: z.string(),
  project: z.string(),
});

export const sessionTimeSplitSchema = z.object({
  agentWorkingMs: z.number(),
  waitingOnHumanMs: z.number().nullable(),
  idleMs: z.number(),
  sessionsMeasured: z.number(),
  waitTransitions: z.number(),
});

export const humanWaitStatSchema = z.object({
  count: z.number(),
  totalMs: z.number(),
  medianMs: z.number().nullable(),
  overLimit: z.number(),
  droppedCount: z.number(),
});

export const humanWaitPerformanceSchema = z.object({
  sessionsObserved: z.number(),
  approval: humanWaitStatSchema.nullable(),
  idlePrompt: humanWaitStatSchema.nullable(),
  turnEnd: humanWaitStatSchema.nullable(),
});

export const autonomyPerformanceSchema = z.object({
  overall: autonomySliceSchema,
  byAgent: z.array(agentAutonomySliceSchema),
  byProject: z.array(projectAutonomySliceSchema),
  timeSplit: sessionTimeSplitSchema.nullable(),
  // A worker of an earlier version does not send this member.
  waits: humanWaitPerformanceSchema.default(emptyHumanWaitPerformance),
});

export const explorationDailyPointSchema = z.object({
  day: z.string(),
  readCalls: z.number(),
  editCalls: z.number(),
  readsPerEdit: z.number().nullable(),
});

export const projectExplorationStatSchema = z.object({
  repoId: z.string(),
  project: z.string(),
  readCalls: z.number(),
  editCalls: z.number(),
  readsPerEdit: z.number().nullable(),
  readsPerEditDelta: periodDeltaSchema.nullable(),
  medianCallsToFirstEdit: z.number().nullable(),
  medianTokensToFirstEdit: z.number().nullable(),
  sessionsWithEdit: z.number(),
  sessionsWithTokensToFirstEdit: z.number(),
});

export const explorationPerformanceSchema = z.object({
  readCalls: z.number(),
  editCalls: z.number(),
  readsPerEdit: z.number().nullable(),
  readsPerEditDelta: periodDeltaSchema.nullable(),
  medianCallsToFirstEdit: z.number().nullable(),
  medianTokensToFirstEdit: z.number().nullable(),
  sessionsWithEdit: z.number(),
  sessionsWithTokensToFirstEdit: z.number(),
  daily: z.array(explorationDailyPointSchema),
  byProject: z.array(projectExplorationStatSchema),
});

export const verificationKindCycleStatSchema = z.object({
  kind: z.enum(VERIFICATION_CHECK_KINDS),
  medianCycles: z.number().nullable(),
  resolvedCycles: z.number(),
  totalFailIterations: z.number(),
  firstTryPasses: z.number(),
});

export const undoKindBreakdownSchema = z.object({
  kind: z.enum(UNDO_KINDS),
  calls: z.number(),
  sessions: z.number(),
});

export const outcomeConditionedUndoStatSchema = z.object({
  sessionRate: z.number().nullable(),
  sessionsWithUndo: z.number(),
  sessionsTotal: z.number(),
  undoCalls: z.number(),
  byKind: z.array(undoKindBreakdownSchema),
  undoSessionsShipped: z.number(),
  undoSessionsShipDeterminable: z.number(),
  undoSessionsShipRate: z.number().nullable(),
  cleanSessionsShipped: z.number(),
  cleanSessionsShipDeterminable: z.number(),
  cleanSessionsShipRate: z.number().nullable(),
  undoSessionsRetained: z.number(),
  undoSessionsOverwritten: z.number(),
});

export const checkRecoveryStatSchema = z.object({
  loops: z.number(),
  passedWithoutEdit: z.number(),
  unresolved: z.number(),
  medianActiveMsToGreen: z.number().nullable(),
  medianCallsToGreen: z.number().nullable(),
  pricedLoops: z.number(),
  medianCostUsd: z.number().nullable(),
  droppedCount: z.number(),
});

export const checkRecoveryPerformanceSchema = checkRecoveryStatSchema.extend({
  sessionsObserved: z.number(),
  byKind: z.array(
    checkRecoveryStatSchema.extend({
      kind: z.enum(VERIFICATION_CHECK_KINDS),
      costUsd: z.number().nullable(),
    }),
  ),
});

export const verificationLoopPerformanceSchema = z.object({
  medianCyclesToGreen: z.number().nullable(),
  maxCyclesToGreen: z.number().nullable(),
  resolvedCycles: z.number(),
  firstTryPasses: z.number(),
  byKind: z.array(verificationKindCycleStatSchema),
  undo: outcomeConditionedUndoStatSchema,
  // A worker of an earlier version does not send this member.
  recovery: checkRecoveryPerformanceSchema.nullable().default(null),
});

export const fleetCohortStatsSchema = z.object({
  sessions: z.number(),
  units: z.number(),
  tokensTotal: z.number().nullable(),
  costUsd: z.number().nullable(),
  sessionsWithCost: z.number(),
  editCalls: z.number(),
  shipped: z.number(),
  shipDeterminable: z.number(),
  shipRate: z.number().nullable(),
});

export const subagentFleetEconomicsSchema = z.object({
  treeCount: z.number(),
  childSessions: z.number(),
  rootSessions: z.number(),
  meanFanOut: z.number().nullable(),
  meanMaxDepth: z.number().nullable(),
  maxDepth: z.number().nullable(),
  childTokenShare: z.number().nullable(),
  childTokens: z.number(),
  treeTokens: z.number(),
  childCostShare: z.number().nullable(),
  childCostUsd: z.number().nullable(),
  treeCostUsd: z.number().nullable(),
  childEditShare: z.number().nullable(),
  childEdits: z.number(),
  treeEdits: z.number(),
  childShippedShare: z.number().nullable(),
  childShipped: z.number(),
  treeShipped: z.number(),
  treesWithCollisions: z.number(),
  treeCollisionCount: z.number(),
  collisionIncidenceRate: z.number().nullable(),
  treeCohort: fleetCohortStatsSchema,
  soloCohort: fleetCohortStatsSchema,
});

export const landingCostLegSchema = z.object({
  runs: z.number(),
  pricedRuns: z.number(),
  costUsd: z.number().nullable(),
  medianCostUsd: z.number().nullable(),
});

export const landingPerformanceSchema = z.object({
  landed: landingCostLegSchema,
  notLanded: landingCostLegSchema,
  undetermined: landingCostLegSchema,
  costPerLandedRun: z.number().nullable(),
});

export const performanceSnapshotSchema: z.ZodType<PerformanceSnapshot> = z.object({
  contextDepth: contextDepthPerformanceSchema,
  autonomy: autonomyPerformanceSchema,
  exploration: explorationPerformanceSchema,
  verificationLoops: verificationLoopPerformanceSchema,
  fleet: subagentFleetEconomicsSchema,
  // A worker of an earlier version does not send this member.
  landing: landingPerformanceSchema.default(emptyLandingPerformance),
}) as unknown as z.ZodType<PerformanceSnapshot>;
