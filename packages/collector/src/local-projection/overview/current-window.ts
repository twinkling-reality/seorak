/**
 * The current window of the overview fold: one function for each event kind.
 */
import {
  canRateToolOutcomes,
  isCountedOnce,
  isUsageUnread,
  priceModelUsage,
  pricesPerCall,
  type SessionEvent,
  type UsagePlace,
} from "@seorak/types";
import { checkResult } from "../../integrity/receipt.ts";
import { asIntegrityFileCategory } from "../../local-integrity-projection.ts";
import {
  addTokens,
  agentBucket,
  agentDailyBucket,
  agentDayKey,
  billable,
  daily,
  emptyTokens,
  measuredTokens,
  mergeAgentModel,
  mergeModel,
  noteCallWrites,
  priceToolCall,
  collapseSurvivalBySession,
  recordSurvival,
  survivalKey,
  type Aggregate,
  type ModelAcc,
  type PricedCall,
} from "../accumulators.ts";
import {
  foldSessionPerformanceEvent,
  isExecutionEditTool,
  isExplorationReadTool,
} from "../performance.ts";
import type { PartialMarks } from "../../usage-partial.ts";
import { addAgentDailyTokens } from "../overview-rollups.ts";
import {
  CURRENT_WINDOW_SQL,
  KEY_SEP,
  bump,
  dowOf,
  hourOf,
  streamEvents,
  type SessionMeta,
} from "../shared.ts";
import type { OverviewFoldContext } from "./context.ts";

type EventOfKind<K extends SessionEvent["kind"]> = Extract<SessionEvent, { kind: K }>;

/**
 * One `session.start` row of the current window. A session has one for each time it is
 * resumed or compacted. It counts once in the hours, at the first of them.
 */
function foldSessionStart(
  ctx: OverviewFoldContext,
  event: EventOfKind<"session.start">,
  session: SessionMeta,
  targets: Aggregate[],
  day: string,
): void {
  const { inWindowStartCandidates, measuredSessionIds } = ctx;

  const isFirst = !inWindowStartCandidates.has(event.sessionId);
  inWindowStartCandidates.add(event.sessionId);
  // The WHOLE branch, not `sessionsStarted` alone: this one block feeds
  // the delta leg, the daily series, the day/hour heatmap and the
  // per-agent day, and a surface that showed three of the four moving
  // would be reporting the same sessions in two counts at once.
  if (!measuredSessionIds.has(event.sessionId)) return;
  for (const target of targets) {
    target.sessionsStarted.add(event.sessionId);
    daily(target, day).sessions.add(event.sessionId);
    if (isFirst) {
      const key = `${dowOf(event.at)}:${hourOf(event.at)}`;
      const bucket = target.hourly.get(key);
      if (bucket) bucket.sessions += 1;
      else {
        target.hourly.set(key, {
          dow: dowOf(event.at),
          hour: hourOf(event.at),
          sessions: 1,
        });
      }
    }
    agentBucket(target, session, event.at);
    agentDailyBucket(target, session.agent, day).sessions.add(event.sessionId);
  }
}

/** One `session.end` row of the current window. */
function foldSessionEnd(
  ctx: OverviewFoldContext,
  event: EventOfKind<"session.end">,
  targets: Aggregate[],
  day: string,
): void {
  const { measuredSessionIds } = ctx;

  // The measureless sessions DO end, and with a reason. Counting them here
  // while the session count beside them refuses them would let the ring
  // report the exit code of processes nobody ran as the way work finishes:
  // on one real machine "other" led the distribution for that reason alone.
  if (!measuredSessionIds.has(event.sessionId)) return;
  for (const target of targets) {
    target.endReasons.set(event.sessionId, event.reason);
    let byDay = target.endReasonsByDay.get(day);
    if (!byDay) {
      byDay = new Map();
      target.endReasonsByDay.set(day, byDay);
    }
    bump(byDay, event.reason);
    const hour = hourOf(event.at);
    let byHour = target.endReasonsByHour.get(hour);
    if (!byHour) {
      byHour = new Map();
      target.endReasonsByHour.set(hour, byHour);
    }
    bump(byHour, event.reason);
  }
}

/** Usage up to this event is missing from every sum it belongs to. */
function noteLeftOut(
  ctx: OverviewFoldContext,
  event: SessionEvent,
  session: SessionMeta,
  targets: Aggregate[],
  day: string,
): void {
  const known = ctx.costLeftOut.get(event.sessionId);
  if (known === undefined || event.at > known) ctx.costLeftOut.set(event.sessionId, event.at);
  ctx.partial.note({ ...ctx.placeOf(session), day }, { leftOutSince: event.at });
  for (const target of targets) {
    target.usageLeftOut = true;
    target.leftOut.note(session.agent, event.sessionId, event.at);
    daily(target, day).usageLeftOut = true;
    target.agentDaysLeftOut.add(agentDayKey(session.agent, day));
    // The agent was at work then, whatever it used.
    agentBucket(target, session, event.at);
  }
}

/**
 * Whether the start of a session never arrived. Nobody knows what agent ran it, nor whether
 * it was to be priced. So its tokens stand in the period and in their day, marked as without
 * a price there, and only its models have one.
 */
export function isLost(ctx: OverviewFoldContext, sessionId: string, { agent }: SessionMeta): boolean {
  return agent === "unknown" && !ctx.residentSessionIds.has(sessionId);
}

/** What the sums go without of a call, noted at its place in the marks of its period. */
export function markCall(
  marks: PartialMarks,
  event: EventOfKind<"tool.call">,
  { tokens, byModel, measured }: PricedCall,
  place: UsagePlace,
  { isLost, pricesCall }: { isLost: boolean; pricesCall: boolean },
): void {
  if (isUsageUnread(event.eventId)) marks.note(place, { unreadCalls: 1 });
  const used = measuredTokens(tokens);
  if (isLost && used > 0) marks.note({ day: place.day }, { unpricedTokens: used });
  if (!pricesCall) return;
  if (byModel.size === 0 && !measured && used > 0) marks.note(place, { unpricedTokens: used });
  for (const [model, { priced, tokens }] of byModel) {
    const unpricedTokens = priced ? 0 : measuredTokens(tokens);
    if (unpricedTokens > 0) marks.note({ ...place, model }, { unpricedTokens });
  }
}

/** One `tool.call` row of the current window. */
function foldToolCall(
  ctx: OverviewFoldContext,
  event: EventOfKind<"tool.call">,
  session: SessionMeta,
  targets: Aggregate[],
  day: string,
): void {
  const {
    windowCostBySession,
    partlyPricedSessions,
    unpricedUsageSessions,
    callsOfSession,
    integrityAcc,
    residentSessionIds,
    explorationTotals,
    explorationDaily,
    explorationByRepo,
    sessionEditCalls,
    sessionFilesTouched,
    canonicalRepoId,
    usage,
  } = ctx;

  if (isExplorationReadTool(event.toolName)) {
    explorationTotals.readCalls += 1;
    const d = explorationDaily.get(day) ?? { readCalls: 0, editCalls: 0 };
    d.readCalls += 1;
    explorationDaily.set(day, d);
    if (session.repoId !== "") {
      const cid = canonicalRepoId(session.repoId);
      const r = explorationByRepo.get(cid) ?? { readCalls: 0, editCalls: 0 };
      r.readCalls += 1;
      explorationByRepo.set(cid, r);
    }
  }
  if (isExecutionEditTool(event.toolName)) {
    explorationTotals.editCalls += 1;
    sessionEditCalls.set(
      event.sessionId,
      (sessionEditCalls.get(event.sessionId) ?? 0) + 1,
    );
    const d = explorationDaily.get(day) ?? { readCalls: 0, editCalls: 0 };
    d.editCalls += 1;
    explorationDaily.set(day, d);
    if (session.repoId !== "") {
      const cid = canonicalRepoId(session.repoId);
      const r = explorationByRepo.get(cid) ?? { readCalls: 0, editCalls: 0 };
      r.editCalls += 1;
      explorationByRepo.set(cid, r);
    }
  }
  if (event.fileId !== undefined) {
    let touched = sessionFilesTouched.get(event.sessionId);
    if (!touched) {
      touched = new Set<string>();
      sessionFilesTouched.set(event.sessionId, touched);
    }
    touched.add(event.fileId);
    integrityAcc.addFileTouch({
      sessionId: event.sessionId,
      fileId: event.fileId,
      label: event.fileLabel ?? null,
      labelAt: event.fileLabel !== undefined ? event.at : "",
      category: asIntegrityFileCategory(event.fileCategory),
      categoryAt: event.fileCategory !== undefined ? event.at : "",
      lastAt: event.at,
    });
  }
  const leftOut = usage.leftOut(event);
  if (leftOut) noteLeftOut(ctx, event, session, targets, day);
  if (isUsageUnread(event.eventId)) {
    for (const target of targets) {
      target.costPartial = true;
      daily(target, day).usageLeftOut = true;
      target.agentDaysLeftOut.add(agentDayKey(session.agent, day));
    }
    // Nobody knows what it cost, so the cost beside it is a part too.
    if (pricesPerCall(session.capabilities)) {
      partlyPricedSessions.add(event.sessionId);
      for (const target of targets) target.perCallUnread = true;
    }
  }
  const priced = priceToolCall(event, usage);
  const ofSession = callsOfSession.get(event.sessionId);
  if (ofSession !== undefined) {
    ofSession.calls += 1;
    ofSession.isPartial ||= isUsageUnread(event.eventId);
    addTokens(ofSession.tokens, priced.tokens);
  }
  const perCall = session.capabilities.costScope === "call";
  /** The worker's `pricedRowsOf` gate, stated once here: a row may back a
   *  DOLLAR only when its tool prices per call. `perCall` above is the
   *  weaker token/model test and deliberately stays as it is. */
  const pricesCall = pricesPerCall(session.capabilities);
  const lost = isLost(ctx, event.sessionId, session);
  markCall(ctx.partial, event, priced, { ...ctx.placeOf(session), day }, { isLost: lost, pricesCall });
  if (pricesCall && priced.measured) {
    windowCostBySession.set(
      event.sessionId,
      (windowCostBySession.get(event.sessionId) ?? 0) + priced.costUsd,
    );
    noteCallWrites(targets, session.agent, event);
  }
  if (!event.models?.length && !priced.measured && measuredTokens(priced.tokens) > 0) {
    unpricedUsageSessions.add(event.sessionId);
  }
  for (const [model, usage] of priced.byModel) {
    const unpricedTokens = usage.priced ? 0 : measuredTokens(usage.tokens);
    if (unpricedTokens === 0) continue;
    // Beside a running total they are in that already, which says itself what has no price.
    (perCall ? partlyPricedSessions : unpricedUsageSessions).add(event.sessionId);
  }
  for (const target of targets) {
    target.toolCalls += 1;
    const tool = target.byTool.get(event.toolName) ?? {
      calls: 0,
      sessions: new Set<string>(),
    };
    tool.calls += 1;
    tool.sessions.add(event.sessionId);
    target.byTool.set(event.toolName, tool);

    const agent = agentBucket(target, session, event.at);
    agent.calls += 1;
    const hourKey = `${session.agent}${KEY_SEP}${hourOf(event.at)}`;
    const hourBucket = target.agentHourly.get(hourKey) ?? {
      agent: session.agent,
      hour: hourOf(event.at),
      calls: 0,
    };
    hourBucket.calls += 1;
    target.agentHourly.set(hourKey, hourBucket);

    if (typeof event.errored === "boolean") {
      agent.erroredPresent = true;
      if (canRateToolOutcomes(session.capabilities)) {
        target.returned += 1;
        agent.returned += 1;
        if (event.errored) {
          target.errored += 1;
          agent.errored += 1;
        }
      } else agent.oneSided += 1;
    }

    if (typeof event.linesAdded === "number" || typeof event.linesRemoved === "number") {
      target.linesAdded += event.linesAdded ?? 0;
      target.linesRemoved += event.linesRemoved ?? 0;
      target.linesMeasured = true;
      agent.linesAdded += event.linesAdded ?? 0;
      agent.linesRemoved += event.linesRemoved ?? 0;
      agent.linesMeasured = true;
      const agentDay = agentDailyBucket(target, session.agent, day);
      agentDay.linesAdded += event.linesAdded ?? 0;
      agentDay.linesRemoved += event.linesRemoved ?? 0;
      agentDay.linesMeasured = true;
    }

    if (event.fileId !== undefined || typeof event.linesAdded === "number") {
      // `editCalls` is a COUNT and reads every row; the cost-per-edit
      // denominator beside it is a RATE leg and reads only rows whose
      // dollars live on the call (multi-tool.md Appendix A).
      target.editCalls += 1;
      if (pricesCall) target.pricedEditCalls += 1;
    }

    if (event.fileId !== undefined) {
      const file = target.files.get(event.fileId) ?? {
        label: event.fileLabel ?? null,
        edits: 0,
        linesAdded: 0,
        linesRemoved: 0,
        sessions: new Set<string>(),
        projects: new Map(),
      };
      if (file.label === null && event.fileLabel !== undefined) {
        file.label = event.fileLabel;
      }
      file.edits += 1;
      file.linesAdded += event.linesAdded ?? 0;
      file.linesRemoved += event.linesRemoved ?? 0;
      file.sessions.add(event.sessionId);
      if (session.repoId !== "") {
        const split = file.projects.get(session.repoId) ?? {
          project: session.project,
          edits: 0,
          sessions: new Set<string>(),
        };
        split.edits += 1;
        split.sessions.add(event.sessionId);
        file.projects.set(session.repoId, split);
      }
      target.files.set(event.fileId, file);
    }

    if (event.dirId !== undefined) {
      target.dirEditsTotal += 1;
      const dir = target.dirs.get(event.dirId) ?? {
        label: event.dirLabel ?? null,
        edits: 0,
        projects: new Map(),
      };
      if (dir.label === null && event.dirLabel !== undefined) {
        dir.label = event.dirLabel;
      }
      dir.edits += 1;
      if (session.repoId !== "") {
        const split = dir.projects.get(session.repoId) ?? {
          project: session.project,
          edits: 0,
          sessions: new Set<string>(),
        };
        split.edits += 1;
        split.sessions.add(event.sessionId);
        dir.projects.set(session.repoId, split);
      }
      target.dirs.set(event.dirId, dir);
    }

    // A rate needs both legs. A tool that can observe only one is gated
    // out entirely rather than pinned at a fabricated 0% or 100%.
    if (
      event.verificationKind !== undefined &&
      session.capabilities.verification === "both"
    ) {
      const run = target.verification.get(event.verificationKind) ?? {
        runs: 0,
        passed: 0,
      };
      const passed = checkResult(event);
      if (passed !== null) {
        run.runs += 1;
        if (passed) run.passed += 1;
        target.verification.set(event.verificationKind, run);
      }
    }

    if (pricesCall && priced.measured) {
      target.costUsd += priced.costUsd;
      target.perCallCostUsd += priced.costUsd;
      target.perCallCostMeasured = true;
      target.sessionsWithCost.add(event.sessionId);
      // A `tool.call` inside the window makes its session resident by
      // construction, so this gate can only ever be true here. It is
      // written anyway so the headline's rule lives in one place rather
      // than being true on one leg by accident and enforced on the other.
      // A call that holds no usage prices at $0 without measuring any cost, so
      // it leaves its session out of the headline and the rollups below it.
      if (priced.costUsd > 0 && residentSessionIds.has(event.sessionId)) {
        target.residentCostUsd += priced.costUsd;
        target.residentSessionsWithCost.add(event.sessionId);
        agent.costUsd += priced.costUsd;
        agent.costMeasured = true;
      }
      const bucket = daily(target, day);
      bucket.costUsd += priced.costUsd;
      bucket.costMeasured = true;
    }
    if (perCall && !leftOut) {
      const namesModel = event.models !== undefined && event.models.length > 0;
      if (namesModel || measuredTokens(priced.tokens) > 0) {
        // Of tokens that name no model only the price is unknown.
        target.tokenCarrierSeen = true;
        if (!lost) addAgentDailyTokens(agentDailyBucket(target, session.agent, day), billable(priced.tokens));
      } else if (!isCountedOnce(event.eventId)) {
        // A marked call without a model is measured: another call brings its reply.
        target.tokensComplete = false;
      }
      addTokens(target.tokens, priced.tokens);
      addTokens(agent.tokens, priced.tokens);
      addTokens(daily(target, day).tokens, priced.tokens);
      for (const [model, usage] of priced.byModel) {
        mergeModel(target.byModel, model, usage);
        if (!lost) mergeAgentModel(target.agentModels, session.agent, model, usage);
      }
      for (const [model, tokens] of priced.unpriced) {
        bump(target.unpricedTokens, model, tokens);
      }
    }
  }
}

/** One `session.tokens` row of the current window. */
function foldSessionTokens(
  ctx: OverviewFoldContext,
  event: EventOfKind<"session.tokens">,
  session: SessionMeta,
  targets: Aggregate[],
  day: string,
): void {
  const {
    windowStart,
    carrierTokens,
    windowCostBySession,
    partlyPricedSessions,
    provenByLeftOutSnapshot,
    residentSessionIds,
    appliedFor,
    usage,
  } = ctx;

  if (usage.leftOut(event) && usage.carriedUsage(event)) {
    provenByLeftOutSnapshot.add(event.sessionId);
  }
  const lost = isLost(ctx, event.sessionId, session);
  if (session.capabilities.costScope !== "session" && !lost) {
    if (usage.leftOut(event)) noteLeftOut(ctx, event, session, targets, day);
    return;
  }
  const { growth, leftOut } = appliedFor(event.sessionId, windowStart).advance(event, usage);
  if (leftOut) {
    noteLeftOut(ctx, event, session, targets, day);
    // Also the first right snapshot after a wrong one, whose growth is not known.
    if (usage.carriedUsage(event)) provenByLeftOutSnapshot.add(event.sessionId);
  }
  if (usage.leftOut(event) || usage.replaced(event)) return;
  for (const target of targets) {
    if (event.models.length > 0) target.tokenCarrierSeen = true;
    else target.tokensComplete = false;
  }
  const deltas = growth.filter(({ tokens }) => measuredTokens(tokens) > 0);
  if (deltas.length === 0) return;
  // THE CARRIER'S PRESENCE IS THE MEASUREMENT. A session-costed tool's own
  // rows carry schema zeros, so its real tokens are these deltas and its
  // running totals are the artifact  -  `resident.ts` reads this
  // map first for exactly that reason, and treats a session that appears
  // in it as able to report a cache split whatever it declared.
  const carried = carrierTokens.get(event.sessionId) ?? emptyTokens();
  for (const { tokens } of deltas) addTokens(carried, tokens);
  carrierTokens.set(event.sessionId, carried);
  ctx.grewAt.set(event.sessionId, event.at);
  let sessionCarrierDeltaCost = 0;
  let sessionCarrierPriced = false;
  if (lost) {
    for (const { tokens } of deltas) ctx.partial.note({ day }, { unpricedTokens: measuredTokens(tokens) });
  }
  for (const { model, tokens } of lost ? [] : deltas) {
    const checkPrice = priceModelUsage(model, {
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      cacheReadTokens: tokens.cacheRead,
      cacheWriteTokens: tokens.cacheWrite,
    });
    if (checkPrice.priced) {
      sessionCarrierDeltaCost += checkPrice.costUsd;
      sessionCarrierPriced = true;
    } else {
      partlyPricedSessions.add(event.sessionId);
      ctx.partial.note(
        { ...ctx.placeOf(session), day, model },
        { unpricedTokens: measuredTokens(tokens) },
      );
    }
  }
  if (sessionCarrierPriced) {
    windowCostBySession.set(
      event.sessionId,
      (windowCostBySession.get(event.sessionId) ?? 0) + sessionCarrierDeltaCost,
    );
  }
  for (const target of targets) {
    const agent = agentBucket(target, session, event.at);
    const bucket = daily(target, day);
    const agentDay = lost ? undefined : agentDailyBucket(target, session.agent, day);
    for (const { model, tokens } of deltas) {
      const price = priceModelUsage(model, {
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        cacheReadTokens: tokens.cacheRead,
        cacheWriteTokens: tokens.cacheWrite,
      });
      addTokens(target.tokens, tokens);
      addTokens(agent.tokens, tokens);
      addTokens(bucket.tokens, tokens);
      if (agentDay) addAgentDailyTokens(agentDay, billable(tokens));
      // A carrier snapshot is NOT a call, so it contributes tokens and
      // never a count. `ModelRollup.calls` is a MODEL-ITEM count (a
      // tool.call spanning two models counts toward both), and a
      // session-costed tool's `tool.call` rows carry no `models[]` at
      // all, so a carrier-only model has zero model-items in the window.
      // Counting each snapshot delta as a call fabricated one: it read
      // `calls: 2` for a Codex model the hosted plane reports at a
      // measured `0`. Same rule as the worker's `byModelFromBuckets`.
      const usage: ModelAcc = {
        calls: 0,
        tokens,
        costUsd: price.priced ? price.costUsd : 0,
        priced: price.priced,
      };
      mergeModel(target.byModel, model, usage);
      if (!lost) mergeAgentModel(target.agentModels, session.agent, model, usage);
      if (price.priced && !lost) {
        target.costUsd += price.costUsd;
        target.sessionsWithCost.add(event.sessionId);
        // A total that grew here makes its session one of the window, see `grownSessions`.
        if (price.costUsd > 0) {
          target.residentCostUsd += price.costUsd;
          target.residentSessionsWithCost.add(event.sessionId);
          agent.costUsd += price.costUsd;
          agent.costMeasured = true;
        }
        bucket.costUsd += price.costUsd;
        bucket.costMeasured = true;
      } else if (!price.priced && price.unpriced === "unknown-model") {
        const hole = measuredTokens(tokens);
        if (hole > 0) bump(target.unpricedTokens, model, hole);
      }
    }
  }
}

/** One `git.momentum` row of the current window. */
function foldGitMomentum(
  ctx: OverviewFoldContext,
  event: EventOfKind<"git.momentum">,
  session: SessionMeta,
): void {
  const { repoLabels, momentum, momentumHistory } = ctx;

  momentum.set(event.repoId, {
    repoId: event.repoId,
    repoLabel: event.repoLabel,
    gitContext: event.gitContext,
    windowDays: event.windowDays,
    commits: event.commits,
    filesTouched: event.filesTouched,
    linesAdded: event.linesAdded,
    linesDeleted: event.linesDeleted,
    netLines: event.linesAdded - event.linesDeleted,
    generatedLinesExcluded: event.generatedLinesExcluded,
  });
  const history = momentumHistory.get(event.repoId) ?? [];
  history.push({
    at: event.at,
    active: event.commits > 0 || event.filesTouched > 0,
  });
  momentumHistory.set(event.repoId, history);
  if (session.repoId === "" && event.repoId !== "") {
    repoLabels.set(event.repoId, event.repoLabel);
  }
}

/** One `session.delta` row of the current window. */
function foldSessionDelta(
  ctx: OverviewFoldContext,
  event: EventOfKind<"session.delta">,
): void {
  const { landedCommits, aggregatesFor } = ctx;

  const added = landedCommits.addedBy(event);
  for (const target of aggregatesFor(event.repoId, event.repoLabel)) {
    target.landed.add(event, added);
    if (added !== null && event.at > target.workAt) target.workAt = event.at;
  }
}

const STARTS_OF_SESSION_SQL = `
  SELECT payload_json FROM local_event
   WHERE session_id = ? AND kind = 'session.start'
   ORDER BY at, local_seq
`;

/** Each session's one check that counts, in the project its lines are in. As a commit, it
 *  stays there when the session moves to another one. */
function fileLineSurvival(ctx: OverviewFoldContext): void {
  const { aggregatesFor, database, global, meta, repoLabels, usage } = ctx;
  for (const entry of collapseSurvivalBySession(global.survival)) {
    const session = meta(entry.sessionId);
    let project = session.repoId === entry.repoId ? session.project : (entry.repoLabel ?? "");
    if (project === "" && !repoLabels.has(entry.repoId)) {
      for (const event of streamEvents(database, usage, STARTS_OF_SESSION_SQL, entry.sessionId)) {
        if (event.kind === "session.start" && event.repoId === entry.repoId) project = event.repoLabel;
      }
    }
    for (const target of aggregatesFor(entry.repoId, project)) {
      if (target === global) continue;
      target.survival.entries.set(survivalKey(entry), entry);
      if (entry.at > target.workAt) target.workAt = entry.at;
    }
  }
}

/** Every row of the current window, in stored order, handed to its kind. */
export function foldCurrentWindow(ctx: OverviewFoldContext): void {
  const {
    windowStart,
    windowEnd,
    counts,
    dayOf,
    database,
    meta,
    integrityAcc,
    residentSessionIds,
    perfStateFor,
    aggregatesFor,
    projects,
    usage,
  } = ctx;

  // ── current window ────────────────────────────────────────────────────────
  for (const event of streamEvents(database, usage, CURRENT_WINDOW_SQL, windowStart, windowEnd)) {
    if (!counts(event.sessionId)) continue;
    const isResident = residentSessionIds.has(event.sessionId);
    if (isResident) {
      foldSessionPerformanceEvent(perfStateFor(event.sessionId), event, usage.leftOut(event));
    }
    if (event.kind === "session.integrity") {
      integrityAcc.addEvent(event);
      continue;
    }
    const session = meta(event.sessionId);
    const targets = aggregatesFor(session.repoId, session.project);
    const day = dayOf(event.at);
    for (const target of targets) {
      if (event.at > target.lastEventAt) target.lastEventAt = event.at;
      // A commit or a check gives its time to the project it names. A question alone, or a
      // total that is sent again, brings no project to the window.
      const isFiledByRepo = event.kind === "session.delta" || event.kind === "session.linesurvival";
      if (!isFiledByRepo && isResident && event.at > target.workAt) target.workAt = event.at;
    }

    switch (event.kind) {
      case "session.start":
        foldSessionStart(ctx, event, session, targets, day);
        break;
      case "session.end":
        foldSessionEnd(ctx, event, targets, day);
        break;
      case "tool.call":
        foldToolCall(ctx, event, session, targets, day);
        break;
      case "session.tokens":
        foldSessionTokens(ctx, event, session, targets, day);
        break;
      case "git.momentum":
        foldGitMomentum(ctx, projects.labelled(event), session);
        break;
      case "session.delta":
        foldSessionDelta(ctx, projects.labelled(event));
        break;
      case "session.linesurvival":
        recordSurvival(ctx.global.survival, projects.labelled(event));
        break;
      default:
        break;
    }
  }
  fileLineSurvival(ctx);
  forgetUnknownCosts(ctx);
}

/** A session with left-out usage has no cost of the window: what counted of it stays in
 *  the sums, and nothing may take that part for the whole session. */
function forgetUnknownCosts(ctx: OverviewFoldContext): void {
  for (const sessionId of ctx.costLeftOut.keys()) {
    if ((ctx.windowCostBySession.get(sessionId) ?? 0) === 0) {
      for (const target of [ctx.global, ...ctx.repos.values()]) {
        target.sessionsWithCost.delete(sessionId);
        target.residentSessionsWithCost.delete(sessionId);
      }
    }
    ctx.windowCostBySession.delete(sessionId);
  }
}
