/**
 * performance.ts - publish-safe wire shapes and constants for Seorak's six
 * compounding agentic performance stats:
 *   1. Context-Depth Inflection and Cache-Expiry Tax
 *   2. Autonomy Span and Human-Wait Friction
 *   3. Exploration-to-Execution Ratio and Orientation Cost
 *   4. Verification Loop Depth and Outcome-Conditioned Undo Rate
 *   5. Subagent / Fleet Fan-Out Economics
 *   6. Cost of Runs That Landed a Commit
 *
 * Pure contract definitions and zero-argument empty factories only; all
 * reduction and evaluation live in `packages/collector` and `packages/worker`
 * (`npm run types-boundary:check`).
 */
import type { AgentId } from "./agent.ts";
import type { UndoKind } from "./events.ts";
import type { VerificationCheckKind } from "./integrity.ts";
import type { PeriodDelta } from "./primitives.ts";

/** Active context depth bands by per-turn `cacheReadTokens`. */
export const CONTEXT_DEPTH_BANDS = [
  "lt_30k",
  "30k_80k",
  "80k_150k",
  "150k_plus",
] as const;

export type ContextDepthBandId = (typeof CONTEXT_DEPTH_BANDS)[number];

/** Minimum observed denominator before a context-depth band renders a rate.
 *  Below this floor, raw counts still travel and rates remain null. */
export const CONTEXT_DEPTH_RATE_FLOOR = 5;

/** Fewest observations behind a median or a rate of landing cost, waits and
 *  recovery. Below it the counts and totals still travel and the median or rate is
 *  null. */
export const PERFORMANCE_SAMPLE_FLOOR = 5;

/** Mid-session gap threshold (5 minutes) after which a cacheWriteTokens spike
 *  counts as a cache-expiry cold prefill (excluding a session's initial turn). */
export const CACHE_EXPIRY_GAP_MS = 5 * 60 * 1000;

/** The same after a turn that wrote to the cache for one hour. */
export const CACHE_EXPIRY_HOUR_GAP_MS = 60 * 60 * 1000;

/** Wall-clock gap thresholds for session time splitting. Gaps <= 5 min count
 *  as agent working; gaps between 5 min and 30 min without a pending human
 *  wait count as idle; gaps > 30 min are excluded as parked/abandoned breaks. */
export const SESSION_ACTIVE_GAP_MS = 5 * 60 * 1000;
export const SESSION_MAX_CONTINUOUS_GAP_MS = 30 * 60 * 1000;

/** Sanitized read-family tool names for exploration-to-execution accounting. */
export const EXPLORATION_READ_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "WebSearch",
  "WebFetch",
] as const;

/** Sanitized edit-family tool names for exploration-to-execution accounting. */
export const EXECUTION_EDIT_TOOLS = [
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "ApplyPatch",
] as const;

export interface ContextDepthBandStat {
  band: ContextDepthBandId;
  /** Per-call cache-capable turns falling in this active context depth band. */
  turns: number;
  /** errored / erroredReturned; null below CONTEXT_DEPTH_RATE_FLOOR or when
   *  the adapter cannot observe both tool outcome legs. */
  errorRate: number | null;
  errored: number;
  erroredReturned: number;
  /** verificationPassed / verificationRuns; null below CONTEXT_DEPTH_RATE_FLOOR
   *  or when the adapter cannot observe both verification legs. */
  verificationPassRate: number | null;
  verificationPassed: number;
  verificationRuns: number;
  /** pricedCostUsd / pricedEdits; null when pricedEdits === 0 or no cost was priced. */
  costPerEdit: number | null;
  pricedCostUsd: number | null;
  pricedEdits: number;
}

export interface CacheExpiryTax {
  /** Count of mid-session cacheWriteTokens spikes after a gap longer than the cache is kept:
   *  an hour after a turn that wrote for one, else 5m (initial turn excluded). */
  expiryCount: number;
  /** Distinct sessions that experienced at least one mid-session expiry spike. */
  sessionsAffected: number;
  /** Total cache-capable non-initial turns evaluated across the window (denominator). */
  eligibleTurns: number;
  /** Total cacheWriteTokens incurred on mid-session expiry spikes. */
  cacheWriteTokens: number;
  /** Estimated USD cost of those cold-prefill cache writes; null when no spike
   *  could be priced or expiryCount === 0. */
  estimatedCostUsd: number | null;
}

export interface ContextDepthPerformance {
  /** Always ordered by CONTEXT_DEPTH_BANDS; empty [] when no per-call
   *  cache-capable token rows were observed in the window. */
  bands: ContextDepthBandStat[];
  /** Total turns across all bands. */
  totalTurns: number;
  /** Mid-session cache-expiry tax; null when no per-call cache-capable turns exist. */
  cacheExpiry: CacheExpiryTax | null;
  /** Observed explicit `session.compact` events across window sessions. */
  compactionCount: number;
}

export interface AutonomySlice {
  /** Median tool calls per human prompt across prompt-observed sessions; null
   *  when sessionsObserved === 0. */
  medianCallsPerPrompt: number | null;
  /** Median active working minutes per human prompt across prompt-observed
   *  sessions; null when sessionsObserved === 0. */
  medianActiveMinutesPerPrompt: number | null;
  /** Prompt-observed sessions with >= 1 prompt and >= 1 tool call (denominator). */
  sessionsObserved: number;
  /** Total human prompts observed across those sessions. */
  promptsTotal: number;
  /** Total tool calls observed across those sessions. */
  toolCallsTotal: number;
}

export interface AgentAutonomySlice extends AutonomySlice {
  agent: AgentId;
}

export interface ProjectAutonomySlice extends AutonomySlice {
  repoId: string;
  project: string;
}

export interface SessionTimeSplit {
  /** Cumulative agent-working time (ms) across measured inter-event spans. */
  agentWorkingMs: number;
  /** Cumulative human-wait time (ms), from a completed turn or a notification to
   *  the answer: the next prompt, the start of an approved call (its end
   *  when no usable duration was reported), or the next turn.
   *  A wait over SESSION_MAX_CONTINUOUS_GAP_MS is left out whole, it is not capped.
   *  Null when waitTransitions === 0. */
  waitingOnHumanMs: number | null;
  /** Cumulative idle time (ms) for 5m..30m inter-event gaps without a pending wait. */
  idleMs: number;
  /** Distinct sessions contributing >= 1 measured wall-clock span. */
  sessionsMeasured: number;
  /** Observed human-wait transitions (explicit denominator for waitingOnHumanMs). */
  waitTransitions: number;
}

/** Waits for the person of one kind. Waits over SESSION_MAX_CONTINUOUS_GAP_MS are
 *  counted in `overLimit` and in nothing else. */
export interface HumanWaitStat {
  count: number;
  totalMs: number;
  /** Null when count < PERFORMANCE_SAMPLE_FLOOR. */
  medianMs: number | null;
  overLimit: number;
  /** Waits that count and totalMs include and medianMs does not, because a session
   *  keeps a limited number of single waits. */
  droppedCount: number;
}

/**
 * The waits of `SessionTimeSplit` by what the session waited for. Each kind is null
 * when no session in the window could have reported it: neither is its agent in
 * WAITS_REPORTED_BY with that kind, nor did the session send one. A session without
 * any turn or notification shows nothing about its waits.
 * A session that a hosted plane stored before it told the kinds apart is in
 * `SessionTimeSplit` and not here, so the kinds can add up to less than that.
 */
export interface HumanWaitPerformance {
  /** Sessions that reported a turn or a notification. Not each of them has to report
   *  every kind below. */
  sessionsObserved: number;
  /** For the permission to run a call. A lower bound: Claude Code sends the
   *  notification about six seconds after it shows the question. */
  approval: HumanWaitStat | null;
  /** For the next prompt, confirmed by an idle notification. */
  idlePrompt: HumanWaitStat | null;
  /** For the next prompt, which came before any notification. */
  turnEnd: HumanWaitStat | null;
}

export interface AutonomyPerformance {
  overall: AutonomySlice;
  byAgent: AgentAutonomySlice[];
  byProject: ProjectAutonomySlice[];
  /** Wall-clock split across sessions with >= 2 ordered events; null when none measured. */
  timeSplit: SessionTimeSplit | null;
  /** Absent only from a worker of an earlier version. */
  waits?: HumanWaitPerformance;
}

export interface ExplorationDailyPoint {
  /** ISO date YYYY-MM-DD: in UTC, or in the zone that the answer's `dayList` names. */
  day: string;
  readCalls: number;
  editCalls: number;
  /** readCalls / editCalls; null when editCalls === 0. */
  readsPerEdit: number | null;
}

export interface ProjectExplorationStat {
  repoId: string;
  project: string;
  readCalls: number;
  editCalls: number;
  /** readCalls / editCalls; null when editCalls === 0. */
  readsPerEdit: number | null;
  /** Period-over-period readsPerEdit delta; null when current readsPerEdit is null. */
  readsPerEditDelta: PeriodDelta | null;
  /** Median tool calls before a session's first edit call; null when sessionsWithEdit === 0. */
  medianCallsToFirstEdit: number | null;
  /** Median total tokens before a session's first edit call across per-call token
   *  sessions; null when sessionsWithTokensToFirstEdit === 0. */
  medianTokensToFirstEdit: number | null;
  sessionsWithEdit: number;
  sessionsWithTokensToFirstEdit: number;
}

export interface ExplorationPerformance {
  readCalls: number;
  editCalls: number;
  /** Global readCalls / editCalls; null when editCalls === 0. */
  readsPerEdit: number | null;
  /** Period-over-period readsPerEdit delta vs prior window; null when current is null. */
  readsPerEditDelta: PeriodDelta | null;
  medianCallsToFirstEdit: number | null;
  medianTokensToFirstEdit: number | null;
  sessionsWithEdit: number;
  sessionsWithTokensToFirstEdit: number;
  daily: ExplorationDailyPoint[];
  byProject: ProjectExplorationStat[];
}

export interface VerificationKindCycleStat {
  kind: VerificationCheckKind;
  /** Median fail -> edit -> pass iterations before green; null when resolvedCycles === 0. */
  medianCycles: number | null;
  /** Resolved fail -> edit -> pass recovery loops (denominator). */
  resolvedCycles: number;
  /** Total fail -> edit iterations across resolved recovery loops. */
  totalFailIterations: number;
  /** Passing verification runs with zero preceding failures in the current sequence. */
  firstTryPasses: number;
}

export interface UndoKindBreakdown {
  kind: UndoKind;
  calls: number;
  sessions: number;
}

export interface OutcomeConditionedUndoStat {
  /** sessionsWithUndo / sessionsTotal; null when sessionsTotal === 0. */
  sessionRate: number | null;
  sessionsWithUndo: number;
  sessionsTotal: number;
  undoCalls: number;
  byKind: UndoKindBreakdown[];
  undoSessionsShipped: number;
  undoSessionsShipDeterminable: number;
  undoSessionsShipRate: number | null;
  cleanSessionsShipped: number;
  cleanSessionsShipDeterminable: number;
  cleanSessionsShipRate: number | null;
  undoSessionsRetained: number;
  undoSessionsOverwritten: number;
}

/**
 * Getting back to a passing check: from the first failing run of a check to the next
 * passing run of the same kind. A pass of another kind does not end it. Two kinds can
 * be open at the same time, so the loops of two kinds may share calls.
 */
export interface CheckRecoveryStat {
  /** Times that a check began to fail and the same kind later passed. More failures
   *  before that pass belong to the same loop. */
  loops: number;
  /** Loops in which no edit tool ran between the failure and the pass. A file that a
   *  shell command changed, or that you changed, does not count as an edit. */
  passedWithoutEdit: number;
  /** Times that a check began to fail and the same kind has not passed so far. In no
   *  other number here. */
  unresolved: number;
  /** Time the agent worked in a loop, without waits and idle gaps. Null when fewer
   *  than PERFORMANCE_SAMPLE_FLOOR loops are kept. */
  medianActiveMsToGreen: number | null;
  /** Calls after the failing one, the passing one included. Null as above. */
  medianCallsToGreen: number | null;
  /** Loops whose calls carried tokens of known price, from agents that report the
   *  cost of a call. */
  pricedLoops: number;
  /** Null when pricedLoops < PERFORMANCE_SAMPLE_FLOOR. */
  medianCostUsd: number | null;
  /** Loops that only `loops` and `passedWithoutEdit` include, because a session keeps
   *  a limited number of single loops. */
  droppedCount: number;
}

export interface CheckRecoveryKindStat extends CheckRecoveryStat {
  kind: VerificationCheckKind;
  /** List-price cost of the priced loops; null when pricedLoops === 0. There is no
   *  total over all kinds, because a call can belong to loops of two kinds. */
  costUsd: number | null;
}

export interface CheckRecoveryPerformance extends CheckRecoveryStat {
  /** Sessions that ran a check, of agents that report passes and failures. */
  sessionsObserved: number;
  /** Kinds that failed at least once, in the order of VERIFICATION_CHECK_KINDS. */
  byKind: CheckRecoveryKindStat[];
}

export interface VerificationLoopPerformance {
  /** Global median fail -> edit -> pass iterations before green; null when resolvedCycles === 0. */
  medianCyclesToGreen: number | null;
  /** Maximum resolved edit-to-green cycle count observed; null when resolvedCycles === 0. */
  maxCyclesToGreen: number | null;
  resolvedCycles: number;
  firstTryPasses: number;
  byKind: VerificationKindCycleStat[];
  undo: OutcomeConditionedUndoStat;
  /** Null when no session of an agent that reports passes and failures ran a check.
   *  A session that a hosted plane stored before it measured this is left out.
   *  Absent only from a worker of an earlier version. */
  recovery?: CheckRecoveryPerformance | null;
}

export interface FleetCohortStats {
  sessions: number;
  /** Root trees for treeCohort, or solo sessions for soloCohort. */
  units: number;
  /** Total billable (input + output) tokens; null when unmeasured. */
  tokensTotal: number | null;
  /** Measured cost USD; null when sessionsWithCost === 0. */
  costUsd: number | null;
  sessionsWithCost: number;
  editCalls: number;
  shipped: number;
  shipDeterminable: number;
  shipRate: number | null;
}

export interface SubagentFleetEconomics {
  treeCount: number;
  childSessions: number;
  rootSessions: number;
  /** Mean child sessions per tree (childSessions / treeCount); null when treeCount === 0. */
  meanFanOut: number | null;
  /** Mean max-depth across trees; null when treeCount === 0. */
  meanMaxDepth: number | null;
  /** Deepest observed depth across trees; null when treeCount === 0. */
  maxDepth: number | null;
  /** childTokens / treeTokens; null when treeTokens === 0. */
  childTokenShare: number | null;
  childTokens: number;
  treeTokens: number;
  /** childCostUsd / treeCostUsd; null when treeCostUsd === null or <= 0. */
  childCostShare: number | null;
  childCostUsd: number | null;
  treeCostUsd: number | null;
  /** childEdits / treeEdits; null when treeEdits === 0. */
  childEditShare: number | null;
  childEdits: number;
  treeEdits: number;
  /** childShipped / treeShipped; null when treeShipped === 0. */
  childShippedShare: number | null;
  childShipped: number;
  treeShipped: number;
  /** Multi-agent trees where >= 2 sessions in the same tree edited the same fileId. */
  treesWithCollisions: number;
  /** Distinct (tree, fileId) collisions across multi-agent trees. */
  treeCollisionCount: number;
  /** treesWithCollisions / treeCount; null when treeCount === 0. */
  collisionIncidenceRate: number | null;
  treeCohort: FleetCohortStats;
  soloCohort: FleetCohortStats;
}

/** What a group of runs cost inside the window. */
export interface LandingCostLeg {
  runs: number;
  /** Runs in which every session reported tokens and all of them have a price, as far
   *  as the calls name their models. Only these are summed. */
  pricedRuns: number;
  /** List-price cost of the priced runs; null when pricedRuns === 0. */
  costUsd: number | null;
  /** Null when pricedRuns < PERFORMANCE_SAMPLE_FLOOR. */
  medianCostUsd: number | null;
}

/**
 * What runs cost, split by whether a commit landed while they ran. It says that a
 * commit landed during the run and not who made it: a commit by the developer or
 * by another agent in the same repository counts as well.
 *
 * A run is a root session with its subagent sessions, as far as they did measured
 * work in the window. Money spent before the window is not included, so a run that
 * reaches across the start of the window costs less here than it did.
 */
export interface LandingPerformance {
  /** At least one session of the run landed a commit in the window. */
  landed: LandingCostLeg;
  /** The commits of at least one session in the window are known, and no session is
   *  known to have landed one. A run can still be useful without one. */
  notLanded: LandingCostLeg;
  /** No session of the run could tell whether a commit landed in the window. */
  undetermined: LandingCostLeg;
  /** (landed.costUsd + notLanded.costUsd) / landed.runs. Null when landed.runs <
   *  PERFORMANCE_SAMPLE_FLOOR or any landed or notLanded run has no price. */
  costPerLandedRun: number | null;
}

export interface PerformanceSnapshot {
  contextDepth: ContextDepthPerformance;
  autonomy: AutonomyPerformance;
  exploration: ExplorationPerformance;
  verificationLoops: VerificationLoopPerformance;
  fleet: SubagentFleetEconomics;
  /** Absent only from a worker of an earlier version. */
  landing?: LandingPerformance;
}

/** What a plane of this version builds: no member is absent. */
export interface CompletePerformanceSnapshot extends PerformanceSnapshot {
  autonomy: Required<AutonomyPerformance>;
  verificationLoops: Required<VerificationLoopPerformance>;
  landing: LandingPerformance;
}

export function emptyAutonomySlice(): AutonomySlice {
  return {
    medianCallsPerPrompt: null,
    medianActiveMinutesPerPrompt: null,
    sessionsObserved: 0,
    promptsTotal: 0,
    toolCallsTotal: 0,
  };
}

export function emptyFleetCohort(): FleetCohortStats {
  return {
    sessions: 0,
    units: 0,
    tokensTotal: null,
    costUsd: null,
    sessionsWithCost: 0,
    editCalls: 0,
    shipped: 0,
    shipDeterminable: 0,
    shipRate: null,
  };
}

export function emptyHumanWaitPerformance(): HumanWaitPerformance {
  return { sessionsObserved: 0, approval: null, idlePrompt: null, turnEnd: null };
}

export function emptyLandingCostLeg(): LandingCostLeg {
  return { runs: 0, pricedRuns: 0, costUsd: null, medianCostUsd: null };
}

export function emptyLandingPerformance(): LandingPerformance {
  return {
    landed: emptyLandingCostLeg(),
    notLanded: emptyLandingCostLeg(),
    undetermined: emptyLandingCostLeg(),
    costPerLandedRun: null,
  };
}

export function emptyPerformanceSnapshot(): CompletePerformanceSnapshot {
  return {
    contextDepth: {
      bands: [],
      totalTurns: 0,
      cacheExpiry: null,
      compactionCount: 0,
    },
    autonomy: {
      overall: emptyAutonomySlice(),
      byAgent: [],
      byProject: [],
      timeSplit: null,
      waits: emptyHumanWaitPerformance(),
    },
    exploration: {
      readCalls: 0,
      editCalls: 0,
      readsPerEdit: null,
      readsPerEditDelta: null,
      medianCallsToFirstEdit: null,
      medianTokensToFirstEdit: null,
      sessionsWithEdit: 0,
      sessionsWithTokensToFirstEdit: 0,
      daily: [],
      byProject: [],
    },
    verificationLoops: {
      medianCyclesToGreen: null,
      maxCyclesToGreen: null,
      resolvedCycles: 0,
      firstTryPasses: 0,
      byKind: [],
      recovery: null,
      undo: {
        sessionRate: null,
        sessionsWithUndo: 0,
        sessionsTotal: 0,
        undoCalls: 0,
        byKind: [],
        undoSessionsShipped: 0,
        undoSessionsShipDeterminable: 0,
        undoSessionsShipRate: null,
        cleanSessionsShipped: 0,
        cleanSessionsShipDeterminable: 0,
        cleanSessionsShipRate: null,
        undoSessionsRetained: 0,
        undoSessionsOverwritten: 0,
      },
    },
    fleet: {
      treeCount: 0,
      childSessions: 0,
      rootSessions: 0,
      meanFanOut: null,
      meanMaxDepth: null,
      maxDepth: null,
      childTokenShare: null,
      childTokens: 0,
      treeTokens: 0,
      childCostShare: null,
      childCostUsd: null,
      treeCostUsd: null,
      childEditShare: null,
      childEdits: 0,
      treeEdits: 0,
      childShippedShare: null,
      childShipped: 0,
      treeShipped: 0,
      treesWithCollisions: 0,
      treeCollisionCount: 0,
      collisionIncidenceRate: null,
      treeCohort: emptyFleetCohort(),
      soloCohort: emptyFleetCohort(),
    },
    landing: emptyLandingPerformance(),
  };
}
