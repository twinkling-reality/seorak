/**
 * local-projection/performance.ts - pure streaming per-session fold and window
 * reducer for Seorak's six compounding agentic performance stats:
 *   1. Context-Depth Inflection and Cache-Expiry Tax
 *   2. Autonomy Span and Human-Wait Friction
 *   3. Exploration-to-Execution Ratio and Orientation Cost
 *   4. Verification Loop Depth and Outcome-Conditioned Undo Rate
 *   5. Subagent / Fleet Fan-Out Economics
 *   6. Landing Cost
 *
 * Mirrors `packages/worker/src/eventlog/performance.ts` (the fold of a session) and
 * `performanceSnapshot.ts` beside it (the window) rule for rule so
 * `projection-parity:check` compares two independent implementations of one
 * specification without importing worker code into the open collector package.
 */
import {
  CACHE_EXPIRY_GAP_MS,
  CACHE_EXPIRY_HOUR_GAP_MS,
  CONTEXT_DEPTH_BANDS,
  CONTEXT_DEPTH_RATE_FLOOR,
  EXECUTION_EDIT_TOOLS,
  EXPLORATION_READ_TOOLS,
  NON_REPO_PROJECT_ID,
  NON_REPO_PROJECT_LABEL,
  VERIFICATION_CHECK_KINDS,
  canMeasureCacheReuse,
  canRateToolOutcomes,
  emptyAutonomySlice,
  emptyFleetCohort,
  isCountedOnce,
  priceModelUsage,
  pricesPerCall,
  subagentKeyOf,
  type AgentAutonomySlice,
  type AgentId,
  type AutonomySlice,
  type CacheExpiryTax,
  type CompletePerformanceSnapshot,
  type ContextDepthBandId,
  type ContextDepthBandStat,
  type ExplorationDailyPoint,
  type FleetCohortStats,
  type LineSurvivalFate,
  type ProjectAutonomySlice,
  type ProjectExplorationStat,
  type ResolvedSessionCapabilities,
  type SessionEvent,
  type ToolCallEvent,
  type UndoKind,
  type UndoKindBreakdown,
  type VerificationCheckKind,
  type VerificationKindCycleStat,
} from "@seorak/types";
import { checkResult } from "../integrity/receipt.ts";
import {
  buildCheckRecovery,
  foldCheckRecovery,
  type CheckRecoverySessionInput,
  type CheckRecoveryState,
} from "./check-recovery.ts";
import { buildLandingPerformance } from "./landing-cost.ts";
import { byName } from "./performance-math.ts";
import { buildHumanWaits, foldSessionTime, type SessionTimeState } from "./wait-kinds.ts";

const READ_TOOL_SET: ReadonlySet<string> = new Set(EXPLORATION_READ_TOOLS);
const EDIT_TOOL_SET: ReadonlySet<string> = new Set(EXECUTION_EDIT_TOOLS);
const MAX_VERIFY_CYCLES_PER_KIND = 500;
const MAX_SUBAGENT_TURNS = 32;

export function isExplorationReadTool(toolName: string): boolean {
  return READ_TOOL_SET.has(toolName);
}

export function isExecutionEditTool(toolName: string): boolean {
  return EDIT_TOOL_SET.has(toolName);
}

export interface PerformanceModelTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of `cacheWrite` that is kept for one hour, when there is any. */
  cacheWrite1h?: number;
}

export interface SessionContextBandAcc {
  turns: number;
  errored: number;
  erroredReturned: number;
  verificationPassed: number;
  verificationRuns: number;
  edits: number;
  models: Record<string, PerformanceModelTokens>;
  legacyCostUsd: number;
  legacyCostRows: number;
}

export interface SessionPerformanceState extends SessionTimeState, CheckRecoveryState {
  v: 1;
  lastAt: string;
  bands: Partial<Record<ContextDepthBandId, SessionContextBandAcc>>;
  lastCacheTurnMs: number | null;
  cacheEligibleTurns: number;
  cacheExpiryCount: number;
  cacheExpiryWriteTokens: number;
  cacheExpiryModels: Record<string, number>;
  /** The part of `cacheExpiryModels` that was written for one hour. */
  cacheExpiryModels1h?: Record<string, number>;
  /** The main agent wrote to the cache for one hour when it last did. */
  lastCacheWriteWasHour?: true;
  compactionCount: number;
  promptCount: number;
  sawEdit: boolean;
  callsBeforeFirstEdit: number;
  tokensBeforeFirstEdit: number;
  sawPerCallTokens: boolean;
  verifyPending: Partial<
    Record<VerificationCheckKind, { failIterations: number; awaitingEdit: boolean }>
  >;
  verifyCyclesByKind: Partial<Record<VerificationCheckKind, number[]>>;
  verifyFirstTryByKind: Partial<Record<VerificationCheckKind, number>>;
  undoTotalCalls: number;
  undoByKind: Partial<Record<UndoKind, number>>;
  /** The band of the main agent's last turn, which its further calls join. */
  lastTurnBand?: ContextDepthBandId;
  /** The last turn of each subagent, the one seen last at the end. */
  subagentTurns?: SubagentTurn[];
  /** The usage of a call before the first edit was left out. */
  tokensBeforeFirstEditUnknown?: true;
}

/** Stored per session, hence short. A list, because an object would not keep keys of
 *  digits alone in the order they were seen. */
type SubagentTurn = [
  key: string,
  atMs: number | null,
  band: ContextDepthBandId,
  /** It wrote to the cache for one hour when it last did. */
  wroteForHour?: true,
];

/** The last turn of an agent, as far as its cache goes. */
interface CacheTurn {
  atMs: number | null;
  wroteForHour: boolean;
}

export function emptySessionPerformanceState(): SessionPerformanceState {
  return {
    v: 1,
    lastAt: "",
    lastEventMs: null,
    bands: {},
    lastCacheTurnMs: null,
    cacheEligibleTurns: 0,
    cacheExpiryCount: 0,
    cacheExpiryWriteTokens: 0,
    cacheExpiryModels: byName(),
    compactionCount: 0,
    promptCount: 0,
    toolCallCount: 0,
    agentWorkingMs: 0,
    waitingOnHumanMs: 0,
    waitTransitions: 0,
    idleMs: 0,
    pendingWaitKind: "none",
    pendingWaitAtMs: null,
    sawEdit: false,
    callsBeforeFirstEdit: 0,
    tokensBeforeFirstEdit: 0,
    sawPerCallTokens: false,
    verifyPending: {},
    verifyCyclesByKind: {},
    verifyFirstTryByKind: {},
    undoTotalCalls: 0,
    undoByKind: {},
  };
}

function bandForCacheRead(cacheReadTokens: number): ContextDepthBandId {
  if (cacheReadTokens < 30_000) return "lt_30k";
  if (cacheReadTokens < 80_000) return "30k_80k";
  if (cacheReadTokens < 150_000) return "80k_150k";
  return "150k_plus";
}

function ensureBand(
  state: SessionPerformanceState,
  bandId: ContextDepthBandId,
): SessionContextBandAcc {
  let band = state.bands[bandId];
  if (!band) {
    band = {
      turns: 0,
      errored: 0,
      erroredReturned: 0,
      verificationPassed: 0,
      verificationRuns: 0,
      edits: 0,
      models: byName(),
      legacyCostUsd: 0,
      legacyCostRows: 0,
    };
    state.bands[bandId] = band;
  }
  return band;
}

function isInteractiveTimelineKind(kind: SessionEvent["kind"]): boolean {
  return (
    kind === "session.start" ||
    kind === "session.prompt" ||
    kind === "tool.call" ||
    kind === "session.notification" ||
    kind === "session.turn" ||
    kind === "session.compact" ||
    kind === "session.end"
  );
}

/** What one call adds to the band of the turn it belongs to. */
function addCallToBand(band: SessionContextBandAcc, event: ToolCallEvent): void {
  if (typeof event.errored === "boolean") {
    band.erroredReturned += 1;
    if (event.errored) band.errored += 1;
  }
  const checkPassed = checkResult(event);
  if (checkPassed !== null) {
    band.verificationRuns += 1;
    if (checkPassed) band.verificationPassed += 1;
  }
  if (EDIT_TOOL_SET.has(event.toolName)) {
    band.edits += 1;
  }
  if (event.models !== undefined && event.models.length > 0) {
    for (const m of event.models) {
      const prev = band.models[m.model] ?? {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      };
      prev.input += m.inputTokens;
      prev.output += m.outputTokens;
      prev.cacheRead += m.cacheReadTokens;
      prev.cacheWrite += m.cacheWriteTokens;
      if (m.cacheWrite1hTokens) prev.cacheWrite1h = (prev.cacheWrite1h ?? 0) + m.cacheWrite1hTokens;
      band.models[m.model] = prev;
    }
  } else if (event.costUsd > 0) {
    band.legacyCostUsd += event.costUsd;
    band.legacyCostRows += 1;
  }
}

/** Counts a cache that expired since `last`, the last turn of the same agent, and answers
 *  what that agent's last turn is now. A read starts the time of the cache anew, so a turn
 *  that wrote nothing leaves it as long as it was. */
function foldCacheTurn(
  state: SessionPerformanceState,
  event: ToolCallEvent,
  atMs: number,
  last: CacheTurn,
): CacheTurn {
  const oneHourTokens = (event.models ?? []).reduce((sum, m) => sum + (m.cacheWrite1hTokens ?? 0), 0);
  if (last.atMs !== null) {
    state.cacheEligibleTurns += 1;
    if (
      Number.isFinite(atMs) &&
      atMs - last.atMs > (last.wroteForHour ? CACHE_EXPIRY_HOUR_GAP_MS : CACHE_EXPIRY_GAP_MS) &&
      event.cacheWriteTokens > 0
    ) {
      state.cacheExpiryCount += 1;
      state.cacheExpiryWriteTokens += event.cacheWriteTokens;
      for (const m of event.models ?? []) {
        if (m.cacheWriteTokens > 0) {
          state.cacheExpiryModels[m.model] =
            (state.cacheExpiryModels[m.model] ?? 0) + m.cacheWriteTokens;
        }
        if (m.cacheWrite1hTokens) {
          const oneHour = (state.cacheExpiryModels1h ??= byName());
          oneHour[m.model] = (oneHour[m.model] ?? 0) + m.cacheWrite1hTokens;
        }
      }
    }
  }
  return {
    atMs: !Number.isFinite(atMs) ? last.atMs : last.atMs === null ? atMs : Math.max(last.atMs, atMs),
    wroteForHour: event.cacheWriteTokens > 0 ? oneHourTokens > 0 : last.wroteForHour,
  };
}

/**
 * One model reply is one turn. When replies are counted once, only the first call of a
 * reply brings its context. The calls after it join that turn of the same agent, with
 * their edits, errors, checks and late output.
 */
function foldContextDepth(
  state: SessionPerformanceState,
  event: ToolCallEvent,
  atMs: number,
  callAllTokens: number,
  usageLeftOut: boolean,
): void {
  if (usageLeftOut) {
    // Which agent made the call is unknown, and so is the context it left behind.
    state.lastCacheTurnMs = null;
    delete state.lastCacheWriteWasHour;
    delete state.lastTurnBand;
    delete state.subagentTurns;
    return;
  }

  const countedOnce = isCountedOnce(event.eventId);
  const opensTurn = countedOnce
    ? event.inputTokens + event.cacheReadTokens + event.cacheWriteTokens > 0
    : callAllTokens > 0;
  if (!opensTurn && !countedOnce) return;

  const subagentKey = subagentKeyOf(event.eventId);
  let lastBand = state.lastTurnBand;
  let lastTurn: CacheTurn = {
    atMs: state.lastCacheTurnMs,
    wroteForHour: state.lastCacheWriteWasHour === true,
  };
  if (subagentKey !== undefined) {
    const last = state.subagentTurns?.find(([key]) => key === subagentKey);
    lastTurn = { atMs: last?.[1] ?? null, wroteForHour: last?.[3] === true };
    lastBand = last?.[2];
  }

  if (opensTurn) {
    lastBand = bandForCacheRead(event.cacheReadTokens);
    ensureBand(state, lastBand).turns += 1;
    lastTurn = foldCacheTurn(state, event, atMs, lastTurn);
  }
  if (lastBand === undefined) return;
  addCallToBand(ensureBand(state, lastBand), event);

  if (subagentKey !== undefined) {
    const others = (state.subagentTurns ?? []).filter(([key]) => key !== subagentKey);
    state.subagentTurns = [
      ...others.slice(1 - MAX_SUBAGENT_TURNS),
      lastTurn.wroteForHour
        ? [subagentKey, lastTurn.atMs, lastBand, true]
        : [subagentKey, lastTurn.atMs, lastBand],
    ];
  } else {
    state.lastCacheTurnMs = lastTurn.atMs;
    if (lastTurn.wroteForHour) state.lastCacheWriteWasHour = true;
    else delete state.lastCacheWriteWasHour;
    if (countedOnce) state.lastTurnBand = lastBand;
  }
}

/** A check of this kind passed: the edits its open failure took are one cycle. */
function endCycle(state: SessionPerformanceState, kind: VerificationCheckKind): void {
  const pending = state.verifyPending[kind];
  if (pending === undefined) return;
  if (pending.failIterations > 0) {
    const cycles = (state.verifyCyclesByKind[kind] ??= []);
    if (cycles.length < MAX_VERIFY_CYCLES_PER_KIND) cycles.push(pending.failIterations);
  }
  delete state.verifyPending[kind];
}

/**
 * Fold one ordered event into a session's streaming performance accumulator.
 * Caller streams events in `(at, seq)` order for the session.
 *
 * `usageLeftOut` says that an older version counted the usage of this event, so that it
 * may not be shown. Whether the event still carries that usage makes no difference.
 */
export function foldSessionPerformanceEvent(
  state: SessionPerformanceState,
  event: SessionEvent,
  usageLeftOut = false,
): void {
  if (event.at > state.lastAt) state.lastAt = event.at;
  const atMs = Date.parse(event.at);

  if (isInteractiveTimelineKind(event.kind) && Number.isFinite(atMs)) {
    foldSessionTime(state, event, atMs);
  }

  if (event.kind === "session.prompt") {
    state.promptCount += 1;
    return;
  }

  if (event.kind === "session.compact") {
    state.compactionCount += 1;
    return;
  }

  if (event.kind !== "tool.call") return;

  state.toolCallCount += 1;
  const isEdit = EDIT_TOOL_SET.has(event.toolName);
  const callAllTokens =
    event.inputTokens +
    event.outputTokens +
    event.cacheReadTokens +
    event.cacheWriteTokens;

  if (
    !usageLeftOut &&
    (callAllTokens > 0 || (event.models !== undefined && event.models.length > 0))
  ) {
    state.sawPerCallTokens = true;
  }

  if (!state.sawEdit) {
    if (isEdit) {
      state.sawEdit = true;
    } else {
      state.callsBeforeFirstEdit += 1;
      if (usageLeftOut) state.tokensBeforeFirstEditUnknown = true;
      else state.tokensBeforeFirstEdit += callAllTokens;
    }
  }

  const checkPassed = checkResult(event);
  foldContextDepth(state, event, atMs, callAllTokens, usageLeftOut);

  if (isEdit) {
    for (const kind of VERIFICATION_CHECK_KINDS) {
      const pending = state.verifyPending[kind];
      if (pending !== undefined && pending.awaitingEdit) {
        pending.failIterations += 1;
        pending.awaitingEdit = false;
      }
    }
  }

  if (event.verificationKind !== undefined && checkPassed !== null) {
    const kind = event.verificationKind;
    const pending = state.verifyPending[kind];
    if (!checkPassed) {
      if (pending === undefined) {
        state.verifyPending[kind] = { failIterations: 0, awaitingEdit: true };
      } else {
        pending.awaitingEdit = true;
      }
    } else if (pending !== undefined) {
      endCycle(state, kind);
    } else {
      state.verifyFirstTryByKind[kind] = (state.verifyFirstTryByKind[kind] ?? 0) + 1;
    }
  }
  // They are no runs of their own, so without an open failure they are no first try either.
  for (const kind of event.alsoPassedKinds ?? []) endCycle(state, kind);

  foldCheckRecovery(state, event, isEdit, usageLeftOut);

  if (event.undoKind !== undefined) {
    state.undoTotalCalls += 1;
    state.undoByKind[event.undoKind] =
      (state.undoByKind[event.undoKind] ?? 0) + 1;
  }
}

export interface PerformanceSessionInput {
  sessionId: string;
  repoId: string;
  project: string;
  agent: AgentId;
  capabilities: ResolvedSessionCapabilities;
  /** True when this session measured work (toolCallCount > 0 or carried tokens). */
  measuredWork: boolean;
  /** Billable (input + output) resident tokens, or null if tokens are unmeasured. */
  billableTokens: number | null;
  /** Window-measured cost USD, or undefined if unpriced. */
  costUsd: number | undefined;
  /** Some tokens of the window have no price, so `costUsd` is less than it cost. */
  costPartial?: boolean;
  /** Some call of the window has usage that could not be read, so `billableTokens` lacks it. */
  tokensPartial?: boolean;
  /** Usage of this session was left out, so its tree has no share to state. */
  usageLeftOut?: boolean;
  /** Edit-family tool call count in window for this session. */
  editCalls: number;
  /** Lineage metadata matching integrity tree grouping. */
  parentSessionId?: string;
  rootSessionId?: string;
  depth?: number;
  /** Per-session sequential stats (absent when session had no folded events). */
  stats: SessionPerformanceState | undefined;
}

export interface ExplorationWindowCounts {
  readCalls: number;
  editCalls: number;
  priorReadCalls: number;
  priorEditCalls: number;
  daily: ReadonlyMap<string, { readCalls: number; editCalls: number }>;
  byRepo: ReadonlyMap<string, { readCalls: number; editCalls: number }>;
  priorByRepo: ReadonlyMap<string, { readCalls: number; editCalls: number }>;
}

export interface BuildPerformanceOptions {
  sessions: readonly PerformanceSessionInput[];
  exploration: ExplorationWindowCounts;
  projectLabels: ReadonlyMap<string, string>;
  shipBySession: ReadonlyMap<string, { shipped: number; determinable: number }>;
  survivalFateBySession: ReadonlyMap<string, LineSurvivalFate>;
  filesBySession: ReadonlyMap<string, ReadonlySet<string>>;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface AutonomyGroupAcc {
  callsPerPrompt: number[];
  activeMinutesPerPrompt: number[];
  promptsTotal: number;
  toolCallsTotal: number;
}

function newAutonomyGroup(): AutonomyGroupAcc {
  return {
    callsPerPrompt: [],
    activeMinutesPerPrompt: [],
    promptsTotal: 0,
    toolCallsTotal: 0,
  };
}

function finalizeAutonomySlice(acc: AutonomyGroupAcc): AutonomySlice {
  const sessionsObserved = acc.callsPerPrompt.length;
  if (sessionsObserved === 0) return emptyAutonomySlice();
  return {
    medianCallsPerPrompt: median(acc.callsPerPrompt),
    medianActiveMinutesPerPrompt: median(acc.activeMinutesPerPrompt),
    sessionsObserved,
    promptsTotal: acc.promptsTotal,
    toolCallsTotal: acc.toolCallsTotal,
  };
}

/**
 * Pure reducer building `PerformanceSnapshot` from windowed session metadata,
 * per-session performance states, exploration counts, and ship/survival/file maps.
 */
export function buildPerformanceSnapshot(
  options: BuildPerformanceOptions,
): CompletePerformanceSnapshot {
  const {
    sessions,
    exploration,
    projectLabels,
    shipBySession,
    survivalFateBySession,
    filesBySession,
  } = options;

  const sessionLabels = new Map<string, string>();
  for (const s of sessions) {
    if (s.repoId === "") continue;
    if (s.repoId === NON_REPO_PROJECT_ID) {
      sessionLabels.set(s.repoId, NON_REPO_PROJECT_LABEL);
    } else if (s.project !== "" && !sessionLabels.has(s.repoId)) {
      sessionLabels.set(s.repoId, s.project);
    }
  }

  const resolveProjectLabel = (repoId: string): string =>
    (repoId === NON_REPO_PROJECT_ID ? NON_REPO_PROJECT_LABEL : "") ||
    projectLabels.get(repoId) ||
    sessionLabels.get(repoId) ||
    repoId.slice(0, 12);

  // ── 1. Context-Depth Inflection & Cache-Expiry Tax ─────────────────────────
  interface BandAggregate {
    turns: number;
    errored: number;
    erroredReturned: number;
    verificationPassed: number;
    verificationRuns: number;
    pricedEdits: number;
    models: Map<string, Required<PerformanceModelTokens>>;
    legacyCostUsd: number;
    legacyCostRows: number;
  }

  const bandAggs = new Map<ContextDepthBandId, BandAggregate>();
  for (const bandId of CONTEXT_DEPTH_BANDS) {
    bandAggs.set(bandId, {
      turns: 0,
      errored: 0,
      erroredReturned: 0,
      verificationPassed: 0,
      verificationRuns: 0,
      pricedEdits: 0,
      models: new Map(),
      legacyCostUsd: 0,
      legacyCostRows: 0,
    });
  }

  let contextTotalTurns = 0;
  let cacheExpiryCount = 0;
  let cacheExpirySessions = 0;
  let cacheEligibleTurns = 0;
  let cacheExpiryWriteTokens = 0;
  const cacheExpiryModels = new Map<string, number>();
  const cacheExpiryModels1h = new Map<string, number>();
  let compactionCount = 0;

  // ── 2. Autonomy Span & Session Time Split ──────────────────────────────────
  const overallAutonomy = newAutonomyGroup();
  const agentAutonomy = new Map<AgentId, AutonomyGroupAcc>();
  const projectAutonomy = new Map<string, AutonomyGroupAcc>();
  let agentWorkingMsTotal = 0;
  let waitingOnHumanMsTotal = 0;
  let idleMsTotal = 0;
  let sessionsMeasuredTime = 0;
  let waitTransitionsTotal = 0;

  // ── 3b. Orientation Cost (Calls & Tokens to First Edit) ────────────────────
  const overallCallsToFirstEdit: number[] = [];
  const overallTokensToFirstEdit: number[] = [];
  const projectCallsToFirstEdit = new Map<string, number[]>();
  const projectTokensToFirstEdit = new Map<string, number[]>();

  // ── 4. Verification Loop Depth & Outcome-Conditioned Undo ──────────────────
  const allVerifyCycles: number[] = [];
  const verifyCyclesByKind = new Map<VerificationCheckKind, number[]>();
  const verifyFirstTryByKind = new Map<VerificationCheckKind, number>();
  let totalFirstTryPasses = 0;
  const recoverySessions: CheckRecoverySessionInput[] = [];

  let undoSessionsTotal = 0;
  let sessionsWithUndo = 0;
  let undoCallsTotal = 0;
  const undoKindTotals = new Map<UndoKind, { calls: number; sessions: number }>();
  let undoSessionsShipped = 0;
  let undoSessionsShipDeterminable = 0;
  let cleanSessionsShipped = 0;
  let cleanSessionsShipDeterminable = 0;
  let undoSessionsRetained = 0;
  let undoSessionsOverwritten = 0;

  for (const s of sessions) {
    const st = s.stats;
    if (st !== undefined) {
      compactionCount += st.compactionCount;

      // Stat 1: Context depth + cache expiry (per-call cache-capable adapters).
      if (canMeasureCacheReuse(s.capabilities) && s.capabilities.costScope === "call") {
        const canRateErr = canRateToolOutcomes(s.capabilities);
        const canRateVer = s.capabilities.verification === "both";
        const canPriceCall = pricesPerCall(s.capabilities);

        for (const bandId of CONTEXT_DEPTH_BANDS) {
          const src = st.bands[bandId];
          if (!src || src.turns === 0) continue;
          const dst = bandAggs.get(bandId)!;
          dst.turns += src.turns;
          contextTotalTurns += src.turns;
          if (canRateErr) {
            dst.errored += src.errored;
            dst.erroredReturned += src.erroredReturned;
          }
          if (canRateVer) {
            dst.verificationPassed += src.verificationPassed;
            dst.verificationRuns += src.verificationRuns;
          }
          if (canPriceCall) {
            dst.pricedEdits += src.edits;
            dst.legacyCostUsd += src.legacyCostUsd;
            dst.legacyCostRows += src.legacyCostRows;
            for (const [model, usage] of Object.entries(src.models)) {
              const prev = dst.models.get(model) ?? {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                cacheWrite1h: 0,
              };
              prev.input += usage.input;
              prev.output += usage.output;
              prev.cacheRead += usage.cacheRead;
              prev.cacheWrite += usage.cacheWrite;
              prev.cacheWrite1h += usage.cacheWrite1h ?? 0;
              dst.models.set(model, prev);
            }
          }
        }

        cacheEligibleTurns += st.cacheEligibleTurns;
        if (st.cacheExpiryCount > 0) {
          cacheExpiryCount += st.cacheExpiryCount;
          cacheExpirySessions += 1;
          cacheExpiryWriteTokens += st.cacheExpiryWriteTokens;
          for (const [model, tokens] of Object.entries(st.cacheExpiryModels)) {
            cacheExpiryModels.set(
              model,
              (cacheExpiryModels.get(model) ?? 0) + tokens,
            );
          }
          for (const [model, tokens] of Object.entries(st.cacheExpiryModels1h ?? {})) {
            cacheExpiryModels1h.set(model, (cacheExpiryModels1h.get(model) ?? 0) + tokens);
          }
        }
      }

      // Stat 2: Autonomy span (gated strictly on prompt-observed sessions).
      if (st.promptCount >= 1 && st.toolCallCount >= 1) {
        const callsPerPrompt = st.toolCallCount / st.promptCount;
        const activeMinutesPerPrompt = st.agentWorkingMs / 60_000 / st.promptCount;

        const pushAutonomy = (acc: AutonomyGroupAcc) => {
          acc.callsPerPrompt.push(callsPerPrompt);
          acc.activeMinutesPerPrompt.push(activeMinutesPerPrompt);
          acc.promptsTotal += st.promptCount;
          acc.toolCallsTotal += st.toolCallCount;
        };

        pushAutonomy(overallAutonomy);

        let aAcc = agentAutonomy.get(s.agent);
        if (!aAcc) {
          aAcc = newAutonomyGroup();
          agentAutonomy.set(s.agent, aAcc);
        }
        pushAutonomy(aAcc);

        if (s.repoId !== "") {
          let pAcc = projectAutonomy.get(s.repoId);
          if (!pAcc) {
            pAcc = newAutonomyGroup();
            projectAutonomy.set(s.repoId, pAcc);
          }
          pushAutonomy(pAcc);
        }
      }

      // Stat 2: Wall-clock time split.
      if (
        st.agentWorkingMs > 0 ||
        st.waitingOnHumanMs > 0 ||
        st.idleMs > 0 ||
        st.waitTransitions > 0
      ) {
        sessionsMeasuredTime += 1;
        agentWorkingMsTotal += st.agentWorkingMs;
        waitingOnHumanMsTotal += st.waitingOnHumanMs;
        idleMsTotal += st.idleMs;
        waitTransitionsTotal += st.waitTransitions;
      }

      // Stat 3b: Orientation cost (calls & tokens to first edit).
      if (st.sawEdit) {
        overallCallsToFirstEdit.push(st.callsBeforeFirstEdit);
        if (s.repoId !== "") {
          const list = projectCallsToFirstEdit.get(s.repoId) ?? [];
          list.push(st.callsBeforeFirstEdit);
          projectCallsToFirstEdit.set(s.repoId, list);
        }
        if (
          s.capabilities.hasTokens &&
          s.capabilities.costScope === "call" &&
          st.sawPerCallTokens &&
          st.tokensBeforeFirstEditUnknown !== true
        ) {
          overallTokensToFirstEdit.push(st.tokensBeforeFirstEdit);
          if (s.repoId !== "") {
            const list = projectTokensToFirstEdit.get(s.repoId) ?? [];
            list.push(st.tokensBeforeFirstEdit);
            projectTokensToFirstEdit.set(s.repoId, list);
          }
        }
      }

      // Stat 4a: Edit-to-green verification cycles (strictly both-legs gated).
      if (s.capabilities.verification === "both") {
        recoverySessions.push({
          recovery: st.recovery,
          pricesCalls: pricesPerCall(s.capabilities),
        });
        for (const kind of VERIFICATION_CHECK_KINDS) {
          const cycles = st.verifyCyclesByKind[kind];
          if (cycles && cycles.length > 0) {
            const dst = verifyCyclesByKind.get(kind) ?? [];
            for (const c of cycles) {
              dst.push(c);
              allVerifyCycles.push(c);
            }
            verifyCyclesByKind.set(kind, dst);
          }
          const firstTry = st.verifyFirstTryByKind[kind] ?? 0;
          if (firstTry > 0) {
            verifyFirstTryByKind.set(
              kind,
              (verifyFirstTryByKind.get(kind) ?? 0) + firstTry,
            );
            totalFirstTryPasses += firstTry;
          }
        }
      }
    }

    // Stat 4b: Outcome-conditioned undo rate (over measured sessions).
    if (s.measuredWork) {
      undoSessionsTotal += 1;
      const undoCalls = st?.undoTotalCalls ?? 0;
      const hasUndo = undoCalls > 0;
      const ship = shipBySession.get(s.sessionId);

      if (hasUndo) {
        sessionsWithUndo += 1;
        undoCallsTotal += undoCalls;
        if (st !== undefined) {
          for (const [kind, count] of Object.entries(st.undoByKind) as Array<
            [UndoKind, number | undefined]
          >) {
            if (!count || count <= 0) continue;
            const entry = undoKindTotals.get(kind) ?? { calls: 0, sessions: 0 };
            entry.calls += count;
            entry.sessions += 1;
            undoKindTotals.set(kind, entry);
          }
        }
        if (ship !== undefined && ship.determinable > 0) {
          undoSessionsShipDeterminable += 1;
          if (ship.shipped > 0) undoSessionsShipped += 1;
        }
        const fate = survivalFateBySession.get(s.sessionId);
        if (fate === "retained") undoSessionsRetained += 1;
        else if (fate === "overwritten") undoSessionsOverwritten += 1;
      } else {
        if (ship !== undefined && ship.determinable > 0) {
          cleanSessionsShipDeterminable += 1;
          if (ship.shipped > 0) cleanSessionsShipped += 1;
        }
      }
    }
  }

  // Finalize Stat 1.
  const contextBands: ContextDepthBandStat[] = [];
  if (contextTotalTurns > 0) {
    for (const bandId of CONTEXT_DEPTH_BANDS) {
      const agg = bandAggs.get(bandId)!;
      let costSum = agg.legacyCostRows > 0 ? agg.legacyCostUsd : 0;
      let hasPriced = agg.legacyCostRows > 0;
      for (const [model, usage] of agg.models) {
        const priced = priceModelUsage(model, {
          inputTokens: usage.input,
          outputTokens: usage.output,
          cacheReadTokens: usage.cacheRead,
          cacheWriteTokens: usage.cacheWrite,
          cacheWrite1hTokens: usage.cacheWrite1h,
        });
        if (priced.priced) {
          costSum += priced.costUsd;
          hasPriced = true;
        }
      }
      const pricedCostUsd = hasPriced ? costSum : null;
      contextBands.push({
        band: bandId,
        turns: agg.turns,
        errorRate:
          agg.erroredReturned >= CONTEXT_DEPTH_RATE_FLOOR
            ? agg.errored / agg.erroredReturned
            : null,
        errored: agg.errored,
        erroredReturned: agg.erroredReturned,
        verificationPassRate:
          agg.verificationRuns >= CONTEXT_DEPTH_RATE_FLOOR
            ? agg.verificationPassed / agg.verificationRuns
            : null,
        verificationPassed: agg.verificationPassed,
        verificationRuns: agg.verificationRuns,
        costPerEdit:
          agg.turns >= CONTEXT_DEPTH_RATE_FLOOR &&
          pricedCostUsd !== null &&
          agg.pricedEdits > 0
            ? pricedCostUsd / agg.pricedEdits
            : null,
        pricedCostUsd,
        pricedEdits: agg.pricedEdits,
      });
    }
  }

  let cacheExpiry: CacheExpiryTax | null = null;
  if (contextTotalTurns > 0) {
    let expiryCost = 0;
    let expiryPriced = false;
    if (cacheExpiryCount > 0) {
      for (const [model, writeTokens] of cacheExpiryModels) {
        const priced = priceModelUsage(model, {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: writeTokens,
          cacheWrite1hTokens: cacheExpiryModels1h.get(model) ?? 0,
        });
        if (priced.priced) {
          expiryCost += priced.costUsd;
          expiryPriced = true;
        }
      }
    }
    cacheExpiry = {
      expiryCount: cacheExpiryCount,
      sessionsAffected: cacheExpirySessions,
      eligibleTurns: cacheEligibleTurns,
      cacheWriteTokens: cacheExpiryWriteTokens,
      estimatedCostUsd:
        cacheExpiryCount > 0 && expiryPriced ? expiryCost : null,
    };
  }

  // Finalize Stat 2.
  const autonomyByAgent: AgentAutonomySlice[] = [...agentAutonomy.entries()]
    .map(([agent, acc]) => ({
      agent,
      ...finalizeAutonomySlice(acc),
    }))
    .sort(
      (a, b) =>
        b.promptsTotal - a.promptsTotal ||
        b.toolCallsTotal - a.toolCallsTotal ||
        cmp(a.agent, b.agent),
    );

  const autonomyByProject: ProjectAutonomySlice[] = [...projectAutonomy.entries()]
    .map(([repoId, acc]) => ({
      repoId,
      project: resolveProjectLabel(repoId),
      ...finalizeAutonomySlice(acc),
    }))
    .sort(
      (a, b) =>
        b.promptsTotal - a.promptsTotal ||
        b.toolCallsTotal - a.toolCallsTotal ||
        cmp(a.repoId, b.repoId),
    );

  const timeSplit =
    sessionsMeasuredTime > 0
      ? {
          agentWorkingMs: agentWorkingMsTotal,
          waitingOnHumanMs:
            waitTransitionsTotal > 0 ? waitingOnHumanMsTotal : null,
          idleMs: idleMsTotal,
          sessionsMeasured: sessionsMeasuredTime,
          waitTransitions: waitTransitionsTotal,
        }
      : null;

  // Finalize Stat 3.
  const overallReadsPerEdit = ratio(
    exploration.readCalls,
    exploration.editCalls,
  );
  const priorOverallReadsPerEdit = ratio(
    exploration.priorReadCalls,
    exploration.priorEditCalls,
  );

  const explorationDaily: ExplorationDailyPoint[] = [...exploration.daily.entries()]
    .filter(([, v]) => v.readCalls > 0 || v.editCalls > 0)
    .sort((a, b) => cmp(a[0], b[0]))
    .map(([day, v]) => ({
      day,
      readCalls: v.readCalls,
      editCalls: v.editCalls,
      readsPerEdit: ratio(v.readCalls, v.editCalls),
    }));

  const explorationRepoIds = new Set<string>([
    ...exploration.byRepo.keys(),
    ...projectCallsToFirstEdit.keys(),
  ]);
  const explorationByProject: ProjectExplorationStat[] = [...explorationRepoIds]
    .map((repoId) => {
      const counts = exploration.byRepo.get(repoId) ?? {
        readCalls: 0,
        editCalls: 0,
      };
      const priorCounts = exploration.priorByRepo.get(repoId) ?? {
        readCalls: 0,
        editCalls: 0,
      };
      const callsList = projectCallsToFirstEdit.get(repoId) ?? [];
      const tokensList = projectTokensToFirstEdit.get(repoId) ?? [];
      const readsPerEdit = ratio(counts.readCalls, counts.editCalls);
      const priorReadsPerEdit = ratio(
        priorCounts.readCalls,
        priorCounts.editCalls,
      );
      return {
        repoId,
        project: resolveProjectLabel(repoId),
        readCalls: counts.readCalls,
        editCalls: counts.editCalls,
        readsPerEdit,
        readsPerEditDelta:
          readsPerEdit !== null
            ? { current: readsPerEdit, previous: priorReadsPerEdit }
            : null,
        medianCallsToFirstEdit: median(callsList),
        medianTokensToFirstEdit: median(tokensList),
        sessionsWithEdit: callsList.length,
        sessionsWithTokensToFirstEdit: tokensList.length,
      };
    })
    .filter(
      (row) =>
        row.readCalls > 0 || row.editCalls > 0 || row.sessionsWithEdit > 0,
    )
    .sort(
      (a, b) =>
        b.editCalls - a.editCalls ||
        b.readCalls - a.readCalls ||
        cmp(a.repoId, b.repoId),
    );

  // Finalize Stat 4.
  const verifyByKind: VerificationKindCycleStat[] = [];
  for (const kind of VERIFICATION_CHECK_KINDS) {
    const cycles = verifyCyclesByKind.get(kind) ?? [];
    const firstTry = verifyFirstTryByKind.get(kind) ?? 0;
    if (cycles.length === 0 && firstTry === 0) continue;
    verifyByKind.push({
      kind,
      medianCycles: median(cycles),
      resolvedCycles: cycles.length,
      totalFailIterations: cycles.reduce((sum, n) => sum + n, 0),
      firstTryPasses: firstTry,
    });
  }

  const undoByKind: UndoKindBreakdown[] = [...undoKindTotals.entries()]
    .map(([kind, v]) => ({
      kind,
      calls: v.calls,
      sessions: v.sessions,
    }))
    .sort(
      (a, b) =>
        b.calls - a.calls ||
        b.sessions - a.sessions ||
        cmp(a.kind, b.kind),
    );

  // ── 5. Subagent / Fleet Fan-Out Economics ──────────────────────────────────
  const membersByRoot = new Map<string, PerformanceSessionInput[]>();
  for (const s of sessions) {
    const rootId = s.rootSessionId ?? s.sessionId;
    const list = membersByRoot.get(rootId);
    if (list) list.push(s);
    else membersByRoot.set(rootId, [s]);
  }

  interface CohortAcc {
    sessions: number;
    units: number;
    tokensSum: number;
    tokensMeasured: boolean;
    costSum: number;
    sessionsWithCost: number;
    editCalls: number;
    shipped: number;
    shipDeterminable: number;
  }

  const newCohort = (): CohortAcc => ({
    sessions: 0,
    units: 0,
    tokensSum: 0,
    tokensMeasured: false,
    costSum: 0,
    sessionsWithCost: 0,
    editCalls: 0,
    shipped: 0,
    shipDeterminable: 0,
  });

  const finalizeCohort = (acc: CohortAcc): FleetCohortStats => {
    if (acc.sessions === 0) return emptyFleetCohort();
    return {
      sessions: acc.sessions,
      units: acc.units,
      tokensTotal: acc.tokensMeasured ? acc.tokensSum : null,
      costUsd: acc.sessionsWithCost > 0 ? acc.costSum : null,
      sessionsWithCost: acc.sessionsWithCost,
      editCalls: acc.editCalls,
      shipped: acc.shipped,
      shipDeterminable: acc.shipDeterminable,
      shipRate: ratio(acc.shipped, acc.shipDeterminable),
    };
  };

  const treeCohortAcc = newCohort();
  const soloCohortAcc = newCohort();
  let treeCount = 0;
  let childSessions = 0;
  let rootSessions = 0;
  let sumMaxDepth = 0;
  let globalMaxDepth = 0;
  let childTokens = 0;
  let treeTokens = 0;
  let childCostSum = 0;
  let sawChildCost = false;
  let treeCostSum = 0;
  let sawTreeCost = false;
  let childEdits = 0;
  let treeEdits = 0;
  let childShipped = 0;
  let treeShipped = 0;
  let treesWithCollisions = 0;
  let treeCollisionCount = 0;

  for (const [, members] of membersByRoot) {
    const isMultiAgentTree = members.some(
      (m) => m.parentSessionId !== undefined && m.parentSessionId !== "",
    );

    if (!isMultiAgentTree) {
      for (const m of members) {
        if (!m.measuredWork) continue;
        soloCohortAcc.sessions += 1;
        soloCohortAcc.units += 1;
        if (m.billableTokens !== null) {
          soloCohortAcc.tokensSum += m.billableTokens;
          soloCohortAcc.tokensMeasured = true;
        }
        if (typeof m.costUsd === "number" && Number.isFinite(m.costUsd)) {
          soloCohortAcc.costSum += m.costUsd;
          soloCohortAcc.sessionsWithCost += 1;
        }
        soloCohortAcc.editCalls += m.editCalls;
        const ship = shipBySession.get(m.sessionId);
        if (ship !== undefined && ship.determinable > 0) {
          soloCohortAcc.shipDeterminable += 1;
          if (ship.shipped > 0) soloCohortAcc.shipped += 1;
        }
      }
      continue;
    }

    treeCount += 1;
    treeCohortAcc.units += 1;
    let treeMaxDepth = 0;
    // A share needs the whole tree: a parent without its tokens would make its children all of it.
    const sharesUsage = !members.some((m) => m.usageLeftOut === true);
    const sharesTokens = sharesUsage && !members.some((m) => m.tokensPartial === true);
    const sharesCost = sharesUsage && !members.some((m) => m.costPartial === true);
    const sessionsByTreeFile = new Map<string, Set<string>>();

    for (const m of members) {
      const isChild =
        m.parentSessionId !== undefined && m.parentSessionId !== "";
      if (isChild) childSessions += 1;
      else rootSessions += 1;

      const d = m.depth ?? (isChild ? 1 : 0);
      if (d > treeMaxDepth) treeMaxDepth = d;

      treeCohortAcc.sessions += 1;
      if (m.billableTokens !== null) {
        treeCohortAcc.tokensSum += m.billableTokens;
        treeCohortAcc.tokensMeasured = true;
        if (sharesTokens) {
          treeTokens += m.billableTokens;
          if (isChild) childTokens += m.billableTokens;
        }
      }
      if (typeof m.costUsd === "number" && Number.isFinite(m.costUsd)) {
        treeCohortAcc.costSum += m.costUsd;
        treeCohortAcc.sessionsWithCost += 1;
        if (sharesCost) {
          treeCostSum += m.costUsd;
          sawTreeCost = true;
          if (isChild) {
            childCostSum += m.costUsd;
            sawChildCost = true;
          }
        }
      }
      treeCohortAcc.editCalls += m.editCalls;
      treeEdits += m.editCalls;
      if (isChild) childEdits += m.editCalls;

      const ship = shipBySession.get(m.sessionId);
      if (ship !== undefined && ship.determinable > 0) {
        treeCohortAcc.shipDeterminable += 1;
        if (ship.shipped > 0) {
          treeCohortAcc.shipped += 1;
          treeShipped += 1;
          if (isChild) childShipped += 1;
        }
      }

      const touched = filesBySession.get(m.sessionId);
      if (touched && touched.size > 0) {
        for (const fileId of touched) {
          let sids = sessionsByTreeFile.get(fileId);
          if (!sids) {
            sids = new Set<string>();
            sessionsByTreeFile.set(fileId, sids);
          }
          sids.add(m.sessionId);
        }
      }
    }

    sumMaxDepth += treeMaxDepth;
    if (treeMaxDepth > globalMaxDepth) globalMaxDepth = treeMaxDepth;

    let collidingFiles = 0;
    for (const sids of sessionsByTreeFile.values()) {
      if (sids.size >= 2) collidingFiles += 1;
    }
    if (collidingFiles > 0) {
      treesWithCollisions += 1;
      treeCollisionCount += collidingFiles;
    }
  }

  const treeCostUsd = sawTreeCost ? treeCostSum : null;
  const childCostUsd = sawChildCost ? childCostSum : null;

  return {
    contextDepth: {
      bands: contextBands,
      totalTurns: contextTotalTurns,
      cacheExpiry,
      compactionCount,
    },
    autonomy: {
      overall: finalizeAutonomySlice(overallAutonomy),
      byAgent: autonomyByAgent,
      byProject: autonomyByProject,
      timeSplit,
      waits: buildHumanWaits(sessions),
    },
    exploration: {
      readCalls: exploration.readCalls,
      editCalls: exploration.editCalls,
      readsPerEdit: overallReadsPerEdit,
      readsPerEditDelta:
        overallReadsPerEdit !== null
          ? { current: overallReadsPerEdit, previous: priorOverallReadsPerEdit }
          : null,
      medianCallsToFirstEdit: median(overallCallsToFirstEdit),
      medianTokensToFirstEdit: median(overallTokensToFirstEdit),
      sessionsWithEdit: overallCallsToFirstEdit.length,
      sessionsWithTokensToFirstEdit: overallTokensToFirstEdit.length,
      daily: explorationDaily,
      byProject: explorationByProject,
    },
    verificationLoops: {
      medianCyclesToGreen: median(allVerifyCycles),
      maxCyclesToGreen:
        allVerifyCycles.length > 0 ? Math.max(...allVerifyCycles) : null,
      resolvedCycles: allVerifyCycles.length,
      firstTryPasses: totalFirstTryPasses,
      byKind: verifyByKind,
      recovery: buildCheckRecovery(recoverySessions),
      undo: {
        sessionRate: ratio(sessionsWithUndo, undoSessionsTotal),
        sessionsWithUndo,
        sessionsTotal: undoSessionsTotal,
        undoCalls: undoCallsTotal,
        byKind: undoByKind,
        undoSessionsShipped,
        undoSessionsShipDeterminable,
        undoSessionsShipRate: ratio(
          undoSessionsShipped,
          undoSessionsShipDeterminable,
        ),
        cleanSessionsShipped,
        cleanSessionsShipDeterminable,
        cleanSessionsShipRate: ratio(
          cleanSessionsShipped,
          cleanSessionsShipDeterminable,
        ),
        undoSessionsRetained,
        undoSessionsOverwritten,
      },
    },
    fleet: {
      treeCount,
      childSessions,
      rootSessions,
      meanFanOut: treeCount > 0 ? childSessions / treeCount : null,
      meanMaxDepth: treeCount > 0 ? sumMaxDepth / treeCount : null,
      maxDepth: treeCount > 0 ? globalMaxDepth : null,
      childTokenShare: treeTokens > 0 ? childTokens / treeTokens : null,
      childTokens,
      treeTokens,
      childCostShare:
        treeCostUsd !== null && treeCostUsd > 0 && childCostUsd !== null
          ? childCostUsd / treeCostUsd
          : null,
      childCostUsd,
      treeCostUsd,
      childEditShare: treeEdits > 0 ? childEdits / treeEdits : null,
      childEdits,
      treeEdits,
      childShippedShare: treeShipped > 0 ? childShipped / treeShipped : null,
      childShipped,
      treeShipped,
      treesWithCollisions,
      treeCollisionCount,
      collisionIncidenceRate:
        treeCount > 0 ? treesWithCollisions / treeCount : null,
      treeCohort: finalizeCohort(treeCohortAcc),
      soloCohort: finalizeCohort(soloCohortAcc),
    },
    landing: buildLandingPerformance(sessions, shipBySession),
  };
}
