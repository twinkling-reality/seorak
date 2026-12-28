/**
 * Streaming accumulators and per-call/per-model pricing helpers for local
 * overview projections.
 */
import {
  cacheWritesCompare,
  isCountedOnce,
  isUsageUnread,
  noCacheWriteTimes,
  noteCacheWriteTimes,
  priceModelUsage,
  pricesPerCall,
  type AgentId,
  type CacheWriteTimes,
  type HourBucket,
  type LineSurvivalCommit,
  type LineSurvivalFate,
  type OverviewSnapshot,
  type ResolvedSessionCapabilities,
  type SessionEndReason,
  type SessionEvent,
  type SessionOutcomeRow,
  type ToolCallEvent,
  type UnpricedModel,
  type VerificationRollup,
} from "@seorak/types";
import { LandedTally } from "../landed-commits.ts";
import { IntegrityWindowAccumulator } from "../local-integrity-projection.ts";
import { MachineWindowAccumulator } from "../local-machine-projection.ts";
import { LeftOutUsage, countedSum, type UsageReading } from "../usage-counting.ts";
import { KEY_SEP, periodDelta, type SessionMeta } from "./shared.ts";


/* -------------------------------------------------------------------------- */
/* Accumulators                                                                */
/* -------------------------------------------------------------------------- */

export interface TokenAcc {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export function emptyTokens(): TokenAcc {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

export function addTokens(target: TokenAcc, delta: TokenAcc): void {
  target.input += delta.input;
  target.output += delta.output;
  target.cacheRead += delta.cacheRead;
  target.cacheWrite += delta.cacheWrite;
}

export interface ModelAcc {
  calls: number;
  tokens: TokenAcc;
  costUsd: number;
  priced: boolean;
}

export function modelAcc(): ModelAcc {
  return { calls: 0, tokens: emptyTokens(), costUsd: 0, priced: false };
}

export interface DailyAcc {
  sessions: Set<string>;
  costUsd: number;
  costMeasured: boolean;
  tokens: TokenAcc;
  /** Usage of this day was left out or not read, so a 0 above measured nothing. */
  usageLeftOut: boolean;
}

export interface AgentDailyAcc {
  agent: AgentId;
  day: string;
  sessions: Set<string>;
  linesAdded: number;
  linesRemoved: number;
  linesMeasured: boolean;
  /** Input+output tokens measured that day. Absent means unmeasured, not zero. */
  tokens: number | null;
}

export interface AgentAcc {
  /** Sessions/calls/tokens for this agent's RESIDENT sessions  -  the same
   *  question the global scalars ask, one level finer, so `Σ byAgent.toolCalls`
   *  equals `tools.callStats.totalCalls`. */
  resident: ResidentAcc;
  tokens: TokenAcc;
  costUsd: number;
  costMeasured: boolean;
  linesAdded: number;
  linesRemoved: number;
  linesMeasured: boolean;
  lastEventAt: string;
  firstSeenAt: string | null;
  capabilities: ResolvedSessionCapabilities;
  erroredPresent: boolean;
  errored: number;
  returned: number;
  /** Calls with a result whose agent reports only one side of results. */
  oneSided: number;
  calls: number;
}

export interface FileAcc {
  label: string | null;
  edits: number;
  linesAdded: number;
  linesRemoved: number;
  sessions: Set<string>;
  projects: Map<string, { project: string; edits: number; sessions: Set<string> }>;
}

export interface DirAcc {
  label: string | null;
  edits: number;
  projects: Map<string, { project: string; edits: number; sessions: Set<string> }>;
}

export interface FilesInPlayAcc {
  label: string | null;
  category: string | null;
  edits: number;
  lastEditedAt: string;
  projects: Map<string, { project: string; edits: number; sessions: Set<string> }>;
}

export interface SurvivalEntry {
  eventId: string;
  at: string;
  sessionId: string;
  /** Where the checked lines are, which is not where the session went on when it moved. */
  repoId: string;
  repoLabel?: string;
  rung: string;
  fate: LineSurvivalFate;
  linesAuthored: number;
  linesSurviving: number;
  commitsChecked: number;
  commits?: LineSurvivalCommit[];
  filesGoneFromTip?: number;
}

/** Survival checks keyed `sessionId\0rung`, so a re-emitted check REPLACES the
 *  version it supersedes instead of being summed on top of it. */
export interface SurvivalAcc {
  entries: Map<string, SurvivalEntry>;
}

export function survivalAcc(): SurvivalAcc {
  return { entries: new Map() };
}

export function survivalRungRank(rung: string): number {
  switch (rung) {
    case "30d":
      return 3;
    case "7d":
      return 2;
    case "3d":
      return 1;
    default:
      return 0;
  }
}

export function isNewerSurvivalEntry(
  a: { at: string; eventId: string },
  b: { at: string; eventId: string },
): boolean {
  return a.at > b.at || (a.at === b.at && a.eventId > b.eventId);
}

export const survivalKey = ({ sessionId, rung }: { sessionId: string; rung: string }): string =>
  `${sessionId}${KEY_SEP}${rung}`;

/**
 * Record one survival check, LATEST WINS per `(sessionId, rung)`.
 */
export function recordSurvival(
  acc: SurvivalAcc,
  event: Extract<SessionEvent, { kind: "session.linesurvival" }>,
): void {
  const key = survivalKey(event);
  const existing = acc.entries.get(key);
  if (
    existing !== undefined &&
    !isNewerSurvivalEntry({ at: event.at, eventId: event.eventId }, existing)
  ) {
    return;
  }
  acc.entries.set(key, {
    eventId: event.eventId,
    at: event.at,
    sessionId: event.sessionId,
    repoId: event.repoId,
    ...(event.repoLabel === undefined ? {} : { repoLabel: event.repoLabel }),
    rung: event.rung,
    fate: event.fate,
    linesAuthored: event.linesAuthored,
    linesSurviving: event.linesSurviving,
    commitsChecked: event.commitsChecked,
    ...(Array.isArray(event.commits) ? { commits: event.commits } : {}),
    ...(typeof event.filesGoneFromTip === "number"
      ? { filesGoneFromTip: event.filesGoneFromTip }
      : {}),
  });
}

/**
 * Collapse `(sessionId, rung)` entries to the single highest-matured rung per
 * session (`30d > 7d > 3d`) so a session with multiple matured horizons in one
 * window is counted once at its furthest matured horizon.
 */
export function collapseSurvivalBySession(acc: SurvivalAcc): SurvivalEntry[] {
  const bySession = new Map<string, SurvivalEntry>();
  for (const entry of acc.entries.values()) {
    const existing = bySession.get(entry.sessionId);
    if (existing === undefined) {
      bySession.set(entry.sessionId, entry);
      continue;
    }
    const nextRank = survivalRungRank(entry.rung);
    const prevRank = survivalRungRank(existing.rung);
    if (
      nextRank > prevRank ||
      (nextRank === prevRank && isNewerSurvivalEntry(entry, existing))
    ) {
      bySession.set(entry.sessionId, entry);
    }
  }
  return [...bySession.values()];
}

export function highestSurvivalForSession(
  acc: SurvivalAcc,
  sessionId: string,
): SurvivalEntry | undefined {
  return (
    acc.entries.get(`${sessionId}${KEY_SEP}30d`) ??
    acc.entries.get(`${sessionId}${KEY_SEP}7d`) ??
    acc.entries.get(`${sessionId}${KEY_SEP}3d`)
  );
}

/** Rated (retained|overwritten) collapsed entries. */
export function ratedSurvivalEntries(acc: SurvivalAcc): SurvivalEntry[] {
  return collapseSurvivalBySession(acc).filter(
    (entry) => entry.fate === "retained" || entry.fate === "overwritten",
  );
}

/**
 * One aggregate shape used for BOTH the window total and each repo slice.
 * `ProjectRollup` mirrors the global snapshot field for field, so projecting
 * them from one accumulator is what keeps a repo row and the headline from
 * drifting apart.
 */
/**
 * The legs a RESIDENT-SESSION scalar is summed from, kept apart from the
 * event-stream accumulators beside them because they answer a different
 * question.
 *
 * Which sessions they sum is `usage.totals.sessions`: those with an event in the window,
 * also one that began before it. What they sum of each is the calls and tokens of the
 * window only, so that a rate over them has one period above and below.
 */
export interface ResidentAcc {
  sessions: Set<string>;
  /** Non-ended, and its complement  -  together they partition `sessions`, which
   *  is what `outcomes.activeCount` + `endedCount` promise the reader. */
  active: number;
  ended: number;
  toolCalls: number;
  /** input + output, the billable definition, from the carrier when the session
   *  has one and from its calls otherwise. */
  tokensTotal: number;
  /** Cache-reuse legs, gated: a session whose tool cannot report a cache split
   *  contributes to NEITHER, because 0 in the numerator and real input in the
   *  denominator fabricates 0% reuse. */
  cacheRead: number;
  cacheInput: number;
}

export function newResident(): ResidentAcc {
  return {
    sessions: new Set(),
    active: 0,
    ended: 0,
    toolCalls: 0,
    tokensTotal: 0,
    cacheRead: 0,
    cacheInput: 0,
  };
}

export interface Aggregate {
  sessionsStarted: Set<string>;
  resident: ResidentAcc;
  inFlight: number;
  stuckSessionIds: string[];
  toolCalls: number;
  tokens: TokenAcc;
  tokenCarrierSeen: boolean;
  tokensComplete: boolean;
  cacheWrites: CacheWriteTimes;
  costUsd: number;
  /** Every session the WINDOW measured money for. Backs `cost.delta`, whose two
   *  legs are both event-log windows. */
  sessionsWithCost: Set<string>;
  /** The subset of those the window also HOLDS. Backs the cost HEADLINE, which
   *  the contract ties to the per-repo and per-agent tiles beside it. */
  residentSessionsWithCost: Set<string>;
  residentCostUsd: number;
  unpricedTokens: Map<string, number>;
  /**
   * `usage.cost.costPartial`  -  TRUE ONLY when a session that COULD price its
   * work yielded no price at all and was therefore dropped from `totalUsd`.
   *
   * NOT "some model went unpriced", which is what this used to mean and is a
   * different fact with its own field. `CostPanel.tsx` reads the two as separate
   * disjuncts  -  `cost.costPartial === true || byModel.some(m => m.tokensTotal > 0
   * && m.costUsd == null)`  -  so folding the second into the first makes the
   * second dead and makes this flag say something the contract does not
   * ("a session ... was excluded from `totalUsd`"). `compilePeriodComparison.ts`
   * reads it alone, with no second disjunct to correct it.
   */
  costPartial: boolean;
  /** Usage of the window's own events that was left out. */
  usageLeftOut: boolean;
  /** The same, and the sessions the window holds that have no total. Backs the field
   *  `usageCountedSince`, because their tokens are summed over their whole life. */
  leftOut: LeftOutUsage;
  lastEventAt: string;
  /** The same, but a commit or a check counts in the project it names. Empty when the
   *  project holds nothing of the window, and the time of one that has no session. */
  workAt: string;
  errored: number;
  returned: number;
  linesAdded: number;
  linesRemoved: number;
  linesMeasured: boolean;
  /** Edits whose usage counts. A project's cost is divided by it, so an edit without
   *  its dollars must not be in it. */
  editCalls: number;
  /** The `editCalls` subset a COST may divide: edit-family calls on sessions
   *  that price PER CALL. See `costPerEdit` for why the rate needs its own pair. */
  pricedEditCalls: number;
  /** Per-call priced dollars ONLY  -  `costUsd` above also carries the session
   *  carrier's money, which belongs to the headline and not to this ratio. */
  perCallCostUsd: number;
  /** Whether any per-call priced row was MEASURED. A measured $0 is a real
   *  answer; no measured row at all is honest-empty. */
  perCallCostMeasured: boolean;
  /** Whether the usage of a per-call priced row could not be read. */
  perCallUnread: boolean;
  dirEditsTotal: number;
  byTool: Map<string, { calls: number; sessions: Set<string> }>;
  byModel: Map<string, ModelAcc>;
  byAgent: Map<string, AgentAcc>;
  agentModels: Map<string, ModelAcc & { agent: AgentId; model: string }>;
  agentDaily: Map<string, AgentDailyAcc>;
  /** The keys of `agentDaily` for which some usage was left out or not read. */
  agentDaysLeftOut: Set<string>;
  agentHourly: Map<string, { agent: AgentId; hour: number; calls: number }>;
  hourly: Map<string, HourBucket>;
  /** The reason of each session's newest end event, by session id. */
  endReasons: Map<string, SessionEndReason>;
  endReasonsByDay: Map<string, Map<SessionEndReason, number>>;
  endReasonsByHour: Map<number, Map<SessionEndReason, number>>;
  daily: Map<string, DailyAcc>;
  files: Map<string, FileAcc>;
  dirs: Map<string, DirAcc>;
  verification: Map<VerificationRollup["kind"], { runs: number; passed: number }>;
  survival: SurvivalAcc;
  /** The commits of the sessions that ended in the window. */
  landed: LandedTally;
  outcomeRows: Map<string, SessionOutcomeRow>;
}

export function newAggregate(): Aggregate {
  return {
    sessionsStarted: new Set(),
    resident: newResident(),
    inFlight: 0,
    stuckSessionIds: [],
    toolCalls: 0,
    tokens: emptyTokens(),
    tokenCarrierSeen: false,
    tokensComplete: true,
    cacheWrites: noCacheWriteTimes(),
    costUsd: 0,
    sessionsWithCost: new Set(),
    residentSessionsWithCost: new Set(),
    residentCostUsd: 0,
    unpricedTokens: new Map(),
    costPartial: false,
    usageLeftOut: false,
    leftOut: new LeftOutUsage(),
    lastEventAt: "",
    workAt: "",
    errored: 0,
    returned: 0,
    linesAdded: 0,
    linesRemoved: 0,
    linesMeasured: false,
    editCalls: 0,
    pricedEditCalls: 0,
    perCallCostUsd: 0,
    perCallCostMeasured: false,
    perCallUnread: false,
    dirEditsTotal: 0,
    byTool: new Map(),
    byModel: new Map(),
    byAgent: new Map(),
    agentModels: new Map(),
    agentDaily: new Map(),
    agentDaysLeftOut: new Set(),
    agentHourly: new Map(),
    hourly: new Map(),
    endReasons: new Map(),
    endReasonsByDay: new Map(),
    endReasonsByHour: new Map(),
    daily: new Map(),
    files: new Map(),
    dirs: new Map(),
    verification: new Map(),
    survival: survivalAcc(),
    landed: new LandedTally(),
    outcomeRows: new Map(),
  };
}

export interface PriorAcc {
  sessionsStarted: Set<string>;
  cacheWrites: CacheWriteTimes;
  costUsd: number;
  costMeasured: boolean;
  linesAdded: number;
  linesMeasured: boolean;
  leftOut: LeftOutUsage;
}

export function newPrior(): PriorAcc {
  return {
    sessionsStarted: new Set(),
    cacheWrites: noCacheWriteTimes(),
    costUsd: 0,
    costMeasured: false,
    linesAdded: 0,
    linesMeasured: false,
    leftOut: new LeftOutUsage(),
  };
}


export function daily(aggregate: Aggregate, day: string): DailyAcc {
  let bucket = aggregate.daily.get(day);
  if (!bucket) {
    bucket = {
      sessions: new Set(),
      costUsd: 0,
      costMeasured: false,
      tokens: emptyTokens(),
      usageLeftOut: false,
    };
    aggregate.daily.set(day, bucket);
  }
  return bucket;
}

export function agentBucket(
  aggregate: Aggregate,
  meta: SessionMeta,
  at: string,
): AgentAcc {
  let bucket = aggregate.byAgent.get(meta.agent);
  if (!bucket) {
    bucket = {
      resident: newResident(),
      tokens: emptyTokens(),
      costUsd: 0,
      costMeasured: false,
      linesAdded: 0,
      linesRemoved: 0,
      linesMeasured: false,
      lastEventAt: at,
      firstSeenAt: null,
      capabilities: meta.capabilities,
      erroredPresent: false,
      errored: 0,
      returned: 0,
      oneSided: 0,
      calls: 0,
    };
    aggregate.byAgent.set(meta.agent, bucket);
  }
  if (at > bucket.lastEventAt) bucket.lastEventAt = at;
  return bucket;
}

export const agentDayKey = (agent: AgentId, day: string): string => `${agent}${KEY_SEP}${day}`;

export function agentDailyBucket(
  aggregate: Aggregate,
  agent: AgentId,
  day: string,
): AgentDailyAcc {
  const key = agentDayKey(agent, day);
  let bucket = aggregate.agentDaily.get(key);
  if (!bucket) {
    bucket = {
      agent,
      day,
      sessions: new Set(),
      linesAdded: 0,
      linesRemoved: 0,
      linesMeasured: false,
      tokens: null,
    };
    aggregate.agentDaily.set(key, bucket);
  }
  return bucket;
}

/** The billable throughput figure, the same input + output definition
 *  `SessionSummary.tokens.total` carries. */
export function billable(tokens: TokenAcc): number {
  return tokens.input + tokens.output;
}

/**
 * EVERY token leg, which is a different question from `billable` beside it and
 * has two readers that both need it.
 *
 * `UnpricedModel.tokensTotal` is "tokens this model burned in the window with no
 * price applied  -  THE SIZE OF THE HOLE", and a cache read is money a price row
 * would have charged for; reading it as billable under-reported the gap by every
 * cache token the model touched, which is the wrong direction for the one list
 * whose job is to make missing spend visible.
 *
 * The same sum decides whether a model was USED AT ALL. A model row that carried
 * zero of all four legs is a synthetic assistant turn, not work: naming it in a
 * per-model rollup or a pricing-gap list is noise, not honesty, and it trains the
 * reader to ignore the entries that are real.
 */
export function measuredTokens(tokens: TokenAcc): number {
  return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
}


/* -------------------------------------------------------------------------- */
/* Cost                                                                        */
/* -------------------------------------------------------------------------- */

export interface PricedCall {
  costUsd: number;
  measured: boolean;
  someUnpriced: boolean;
  tokens: TokenAcc;
  byModel: Map<string, ModelAcc>;
  unpriced: Map<string, number>;
}

/**
 * Price one `tool.call`. When the row carries its per-model breakdown the price
 * is recomputed from tokens (the same authority move the worker makes, so a
 * price-table fix reprices history); otherwise the collector's own advisory
 * `costUsd` stands, and a row with tokens but no price is honestly unmeasured
 * rather than a silent $0. So is a row whose usage was left out or could not be
 * read: it reads 0 tokens, and nothing measured that 0.
 */
export function priceToolCall(event: ToolCallEvent, usage: UsageReading): PricedCall {
  const byModel = new Map<string, ModelAcc>();
  const unpriced = new Map<string, number>();
  const tokens: TokenAcc = {
    input: event.inputTokens,
    output: event.outputTokens,
    cacheRead: event.cacheReadTokens,
    cacheWrite: event.cacheWriteTokens,
  };
  if (event.models !== undefined && event.models.length > 0) {
    let costUsd = 0;
    let measured = false;
    let someUnpriced = false;
    for (const model of event.models) {
      const price = priceModelUsage(model.model, model);
      const usage: ModelAcc = {
        calls: 1,
        tokens: {
          input: model.inputTokens,
          output: model.outputTokens,
          cacheRead: model.cacheReadTokens,
          cacheWrite: model.cacheWriteTokens,
        },
        costUsd: price.priced ? price.costUsd : 0,
        priced: price.priced,
      };
      mergeModel(byModel, model.model, usage);
      if (price.priced) {
        costUsd += price.costUsd;
        measured = true;
      } else {
        someUnpriced = true;
        // Only a STALE TABLE is an action. A family we know about and cannot
        // price is permanently honest-empty and is not named here.
        if (price.unpriced === "unknown-model") {
          const hole = measuredTokens(usage.tokens);
          // A model that burned nothing is not a pricing gap. Claude Code stamps
          // `"model":"<synthetic>"` on its synthetic assistant turns with every
          // count 0: it matches no price stem, but there is no spend to miss and
          // no row anyone should add for it. Naming it would be a false alarm in
          // the one list that must only ever raise true ones.
          if (hole > 0) {
            unpriced.set(model.model, (unpriced.get(model.model) ?? 0) + hole);
          }
        }
      }
    }
    return { costUsd, measured, someUnpriced, tokens, byModel, unpriced };
  }
  const totalTokens =
    event.inputTokens + event.outputTokens + event.cacheReadTokens + event.cacheWriteTokens;
  // A call that counts each reply once and names no model waits for its reply, which a
  // later call brings. It has no dollars to carry, as `foldToolCallRows` of the worker says.
  const awaitsReply = event.costUsd === 0 && totalTokens === 0 && isCountedOnce(event.eventId);
  const measured =
    event.costUsd > 0 ||
    (totalTokens === 0 &&
      !awaitsReply &&
      !usage.leftOut(event) &&
      !isUsageUnread(event.eventId));
  return {
    costUsd: event.costUsd,
    measured,
    someUnpriced: !measured && !awaitsReply,
    tokens,
    byModel,
    unpriced,
  };
}

/** Notes in every target what the cache writes of a priced call say of their time. */
export function noteCallWrites(
  targets: readonly { cacheWrites: CacheWriteTimes }[],
  agent: AgentId,
  { models = [] }: ToolCallEvent,
): void {
  for (const { model, cacheWriteTokens, cacheWrite1hTokens } of models) {
    const writes = {
      hourCostsMore: priceModelUsage(model, { cacheWrite1hTokens: 1 }).costUsd > 0,
      oneHour: cacheWrite1hTokens ?? 0,
      unsaid: cacheWrite1hTokens === undefined ? cacheWriteTokens : 0,
    };
    for (const { cacheWrites } of targets) noteCacheWriteTimes(cacheWrites, agent, writes);
  }
}

export function mergeModel(
  target: Map<string, ModelAcc>,
  model: string,
  usage: ModelAcc,
): void {
  const existing = target.get(model) ?? modelAcc();
  existing.calls += usage.calls;
  addTokens(existing.tokens, usage.tokens);
  existing.costUsd += usage.costUsd;
  existing.priced = existing.priced || usage.priced;
  target.set(model, existing);
}

export function mergeAgentModel(
  target: Map<string, ModelAcc & { agent: AgentId; model: string }>,
  agent: AgentId,
  model: string,
  usage: ModelAcc,
): void {
  const key = `${agent}${KEY_SEP}${model}`;
  const existing = target.get(key) ?? { ...modelAcc(), agent, model };
  existing.calls += usage.calls;
  addTokens(existing.tokens, usage.tokens);
  existing.costUsd += usage.costUsd;
  existing.priced = existing.priced || usage.priced;
  target.set(key, existing);
}

export function costSnapshot(
  aggregate: Aggregate,
  prior: PriorAcc,
): OverviewSnapshot["usage"]["cost"] {
  // Two windows, two null gates. The HEADLINE is honest-empty when no session
  // the window HOLDS measured money; the DELTA is honest-empty when the window's
  // rows measured none. A session whose only in-window row is a cumulative
  // carrier makes those different questions.
  const { usageLeftOut } = aggregate;
  const windowUsd =
    aggregate.sessionsWithCost.size > 0 ? countedSum(aggregate.costUsd, usageLeftOut) : null;
  const residentUsd =
    aggregate.residentSessionsWithCost.size > 0
      ? aggregate.residentCostUsd
      : null;
  // Two windows compare only when both hold all their usage, and price it alike.
  const comparable =
    prior.costMeasured &&
    !usageLeftOut &&
    !prior.leftOut.any &&
    cacheWritesCompare(aggregate.cacheWrites, prior.cacheWrites);
  const unpricedModels: UnpricedModel[] = [...aggregate.unpricedTokens.entries()]
    .map(([model, tokensTotal]) => ({ model, tokensTotal }))
    .sort((a, b) => b.tokensTotal - a.tokensTotal);
  return {
    totalUsd: residentUsd,
    sessionsWithCost: aggregate.residentSessionsWithCost.size,
    ...(aggregate.costPartial || usageLeftOut ? { costPartial: true } : {}),
    ...(unpricedModels.length > 0 ? { unpricedModels } : {}),
    delta: windowUsd === null ? null : periodDelta(windowUsd, comparable ? prior.costUsd : null),
  };
}

