/**
 * The repository scoreboard over one window of local history: verification
 * runs, rework, rescues, integrity, survival, and cost, per agent and model.
 *
 * Asked for one repository, it counts the sessions that belong to it, with their calls
 * and tokens, and the commits, checks and verdicts that name it, whichever repository
 * their session went on to. The project cards file them the same way.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  VERIFICATION_CHECK_KINDS,
  isUsageUnread,
  partialField,
  priceModelUsage,
  type ModelTokenUsage,
  pricesPerCall,
  resolveCapabilities,
  type PrivateRepoScoreboard,
  type PrivateScoreboardAgentRow,
  type PrivateScoreboardModelRow,
  type PrivateScoreboardVerificationRow,
  type ResolvedSessionCapabilities,
  type RunVerificationStatus,
  type UsagePartial,
  type VerificationCheckKind,
  type WithUsageCounting,
} from "@seorak/types";
import { checkResult, countsInCleanRate } from "../integrity/receipt.ts";
import {
  LandedCommits,
  LandedTally,
  commitsReportedBefore,
  sessionsCountedFromFirstStart,
} from "../landed-commits.ts";
import { readLocalDeclaredCapabilitiesIn } from "../local-integration-store.ts";
import { survivalRungRank } from "../local-projection/accumulators.ts";
import { RunningTotal } from "../local-projection/running-total.ts";
import {
  DISPLAYABLE_SESSION_SQL,
  mapLocalSessionRow,
  type LocalSessionRow,
} from "../local-store.ts";
import { isNewerByAtAndId } from "./row-order.ts";
import { asOfWindowEnd } from "./time.ts";
import {
  LeftOutUsage,
  parseStoredEventStrictly,
  usageReading,
  type UsageReading,
} from "../usage-counting.ts";
import { addPartial } from "../usage-partial.ts";

const SCOREBOARD_SURVIVAL_COMMIT_FLOOR = 3;

interface ScoreboardTokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

function emptyScoreboardTokens(): ScoreboardTokenTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

const allTokens = (tokens: ScoreboardTokenTotals): number =>
  tokens.inputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;

function hasAnyMeasuredTokens(tokens: ScoreboardTokenTotals): boolean {
  return (
    tokens.inputTokens > 0 ||
    tokens.outputTokens > 0 ||
    tokens.cacheReadTokens > 0 ||
    tokens.cacheWriteTokens > 0
  );
}

/**
 * SQLite binds a bounded number of values per statement, so an id list that
 * grows with the history is read in parts. A session is never split across two
 * parts, so its own rows still arrive oldest first.
 */
const ID_CHUNK_SIZE = 400;

function idChunks(ids: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK_SIZE) {
    chunks.push(ids.slice(i, i + ID_CHUNK_SIZE));
  }
  return chunks;
}

type ScoreboardCarrierRow = { session_id: string; payload_json: string };
type ScoreboardEventRow = ScoreboardCarrierRow & { kind: string; at: string };

export interface ScoreboardRows {
  since: string;
  until: string;
  repoId: string | null;
  /** The only sessions that count, for a reader limited to dates. Null when all of them do. */
  runs: ReadonlySet<string> | null;
  /** Every session in scope whose last event is at or after `since`. */
  residentRows: readonly LocalSessionRow[];
  /** The residents, and any other session with an event in the window. One that belongs to
   *  another repository may have commits, checks and verdicts in the one asked for. */
  sessionById: ReadonlyMap<string, LocalSessionRow>;
  /** One entry per session in `sessionById`. */
  capabilitiesBySession: ReadonlyMap<string, ResolvedSessionCapabilities>;
  /** The window's events, oldest first. */
  eventRows: readonly ScoreboardEventRow[];
  /** Carriers from before `since` for sessions that straddle it, oldest first per session. */
  baselineRows: readonly ScoreboardCarrierRow[];
  /** Every carrier, in or out of the window, of a resident with no tool call. */
  zeroCallCarrierRows: readonly ScoreboardCarrierRow[];
  /** The commits that a session had reported before `since`, by session. */
  commitsBefore: ReadonlyMap<string, number>;
  /** What of the usage in those rows may be shown. */
  usage: UsageReading;
}

/**
 * What one scoreboard is folded from, read on the caller's connection. The caller
 * owns the transaction, so every row comes from one instant.
 */
export function readScoreboardRowsOn(
  database: DatabaseSync,
  { since, until, repoId, runs = null }: Pick<ScoreboardRows, "since" | "until" | "repoId"> &
    Partial<Pick<ScoreboardRows, "runs">>,
): ScoreboardRows {
  const counts = (raw: { session_id?: unknown }): boolean =>
    runs === null || runs.has(raw.session_id as string);
  const sessionConditions = [DISPLAYABLE_SESSION_SQL, "last_event_at >= ?"];
  const sessionValues: Array<string | number> = [since];
  if (repoId !== null) {
    sessionConditions.push("repo_id = ?");
    sessionValues.push(repoId);
  }
  const residents = database
    .prepare(
      `SELECT * FROM local_session
        WHERE ${sessionConditions.join(" AND ")}`,
    )
    .all(...sessionValues) as Array<Record<string, unknown>>;
  const usage = usageReading(database);
  const residentRows = residents.filter(counts).map((raw) => {
    const row = mapLocalSessionRow(raw, usage);
    return asOfWindowEnd(row, until) ?? row;
  });

  const sessionById = new Map<string, LocalSessionRow>();
  for (const row of residentRows) sessionById.set(row.sessionId, row);

  const eventRows = (database
    .prepare(
      `SELECT session_id, kind, at, payload_json FROM local_event
        WHERE kind IN (
          'tool.call',
          'session.tokens',
          'session.delta',
          'session.linesurvival',
          'session.integrity'
        )
          AND at >= ? AND at <= ?
        ORDER BY at ASC, local_seq ASC`,
    )
    .all(since, until) as ScoreboardEventRow[]).filter(counts);

  const missingSessionIds = new Set<string>();
  for (const raw of eventRows) {
    if (!sessionById.has(raw.session_id)) {
      missingSessionIds.add(raw.session_id);
    }
  }
  for (const ids of idChunks([...missingSessionIds])) {
    const placeholders = ids.map(() => "?").join(", ");
    const extraRows = (
      database
        .prepare(
          `SELECT * FROM local_session
            WHERE ${DISPLAYABLE_SESSION_SQL} AND session_id IN (${placeholders})`,
        )
        .all(...ids) as Array<Record<string, unknown>>
    ).map((row) => mapLocalSessionRow(row, usage));
    for (const row of extraRows) sessionById.set(row.sessionId, row);
  }

  const declaredBySession = new Map(
    idChunks([...sessionById.keys()]).flatMap((ids) => [
      ...readLocalDeclaredCapabilitiesIn(database, ids),
    ]),
  );
  const capabilitiesBySession = new Map(
    [...sessionById.values()].map((row) => [
      row.sessionId,
      resolveCapabilities(row.agent, declaredBySession.get(row.sessionId)),
    ]),
  );

  // Pre-window baseline for straddling session-costed token carriers.
  const straddlingCarrierIds = new Set<string>();
  for (const raw of eventRows) {
    if (raw.kind !== "session.tokens") continue;
    const session = sessionById.get(raw.session_id);
    const caps = capabilitiesBySession.get(raw.session_id);
    if (
      session !== undefined &&
      (repoId === null || session.repoId === repoId) &&
      caps?.costScope === "session" &&
      session.startedAt < since
    ) {
      straddlingCarrierIds.add(raw.session_id);
    }
  }
  const baselineRows = idChunks([...straddlingCarrierIds]).flatMap(
    (ids) =>
      database
        .prepare(
          `SELECT session_id, payload_json FROM local_event
            WHERE kind = 'session.tokens'
              AND session_id IN (${ids.map(() => "?").join(", ")})
              AND at < ?
            ORDER BY at ASC, local_seq ASC`,
        )
        .all(...ids, since) as ScoreboardCarrierRow[],
  );

  const reportedBefore = commitsReportedBefore(database, since);
  const commitsBefore = new Map(
    [...sessionsCountedFromFirstStart(eventRows)].map((sessionId) => [
      sessionId,
      reportedBefore(sessionId),
    ]),
  );

  const zeroCallResidentIds = residentRows
    .filter(
      (row) =>
        row.lastEventAt <= until &&
        row.agent !== "unknown" &&
        row.toolCallCount === 0,
    )
    .map((row) => row.sessionId);
  const zeroCallCarrierRows = idChunks(zeroCallResidentIds).flatMap(
    (ids) =>
      database
        .prepare(
          `SELECT session_id, payload_json FROM local_event
            WHERE kind = 'session.tokens'
              AND session_id IN (${ids.map(() => "?").join(", ")})`,
        )
        .all(...ids) as ScoreboardCarrierRow[],
  );

  return {
    since,
    until,
    repoId,
    runs,
    residentRows,
    sessionById,
    capabilitiesBySession,
    eventRows,
    baselineRows,
    zeroCallCarrierRows,
    commitsBefore,
    usage,
  };
}

/**
 * The scoreboard those rows add up to. Reads no clock, and no row the answer is made of.
 * Its usage reading looks up whether a miscounted snapshot was stored again, so keep the
 * history open.
 */
export function foldScoreboard({
  since,
  until,
  repoId,
  runs,
  residentRows,
  sessionById,
  capabilitiesBySession,
  eventRows,
  baselineRows,
  zeroCallCarrierRows,
  commitsBefore,
  usage,
}: ScoreboardRows): WithUsageCounting<PrivateRepoScoreboard> {
  const leftOut = new LeftOutUsage();
  const runningTotals = new Map<string, RunningTotal>();
  const runningTotalOf = (sessionId: string): RunningTotal => {
    let total = runningTotals.get(sessionId);
    if (!total) {
      total = new RunningTotal();
      runningTotals.set(sessionId, total);
    }
    return total;
  };
  for (const raw of baselineRows) {
    const parsed = parseStoredEventStrictly(raw.payload_json, usage);
    if (parsed?.kind !== "session.tokens") continue;
    runningTotalOf(raw.session_id).advance(parsed, usage);
  }

  interface ScoreboardAgentAcc {
    sessions: number;
    toolCalls: number;
    costUsd: number;
    costMeasured: boolean;
    linesAuthored: number;
    linesSurviving: number;
    commitsChecked: number;
    cleanRunCount: number;
    evaluatedRunCount: number;
    rescuesPerformed: number;
    rescuesNeeded: number;
  }

  interface ScoreboardModelAcc {
    agent: string;
    model: string;
    calls: number;
    tokens: ScoreboardTokenTotals;
    costUsd: number;
    priced: boolean;
  }

  const byAgentAcc = new Map<string, ScoreboardAgentAcc>();
  const ensureAgent = (agent: string): ScoreboardAgentAcc => {
    let acc = byAgentAcc.get(agent);
    if (!acc) {
      acc = {
        sessions: 0,
        toolCalls: 0,
        costUsd: 0,
        costMeasured: false,
        linesAuthored: 0,
        linesSurviving: 0,
        commitsChecked: 0,
        cleanRunCount: 0,
        evaluatedRunCount: 0,
        rescuesPerformed: 0,
        rescuesNeeded: 0,
      };
      byAgentAcc.set(agent, acc);
    }
    return acc;
  };

  const landedCommits = new LandedCommits((sessionId) => commitsBefore.get(sessionId) ?? 0);
  const landedByAgent = new Map<string, LandedTally>();

  const byModelAcc = new Map<string, ScoreboardModelAcc>();
  const recordModelUsage = (
    agent: string,
    model: string,
    calls: number,
    tokens: ModelTokenUsage,
  ): { costUsd: number; priced: boolean } => {
    const priced = priceModelUsage(model, tokens);
    const key = `${agent}\0${model}`;
    let acc = byModelAcc.get(key);
    if (!acc) {
      acc = {
        agent,
        model,
        calls: 0,
        tokens: emptyScoreboardTokens(),
        costUsd: 0,
        priced: false,
      };
      byModelAcc.set(key, acc);
    }
    acc.calls += calls;
    acc.tokens.inputTokens += tokens.inputTokens;
    acc.tokens.outputTokens += tokens.outputTokens;
    acc.tokens.cacheReadTokens += tokens.cacheReadTokens;
    acc.tokens.cacheWriteTokens += tokens.cacheWriteTokens;
    if (priced.priced) {
      acc.costUsd += priced.costUsd;
      acc.priced = true;
    }
    return priced;
  };

  /** What the cost of each session goes without. */
  const partialBySession = new Map<string, UsagePartial>();
  /** The sessions from before the window whose running total grew in it. */
  const grown = new Map<string, LocalSessionRow>();
  const verificationAcc = new Map<
    VerificationCheckKind,
    { runs: number; passed: number }
  >();
  const fileSessions = new Map<string, Set<string>>();
  const toolCallsBySession = new Map<string, number>();
  const measuredCarrierSessions = new Set<string>();
  const survivalBySessionRung = new Map<
    string,
    {
      at: string;
      eventId: string;
      sessionId: string;
      repoId: string;
      rung: string;
      fate: "retained" | "overwritten" | "unreachable" | "unknown";
      linesAuthored: number;
      linesSurviving: number;
      commitsChecked: number;
    }
  >();
  const integrityBySession = new Map<
    string,
    {
      at: string;
      eventId: string;
      sessionId: string;
      repoId: string;
      status: RunVerificationStatus;
      counted: boolean;
      rescuedFromAgent: string | null;
    }
  >();

  for (const raw of eventRows) {
    const session = sessionById.get(raw.session_id);
    if (!session) continue;
    const caps = capabilitiesBySession.get(raw.session_id)!;
    const isElsewhere = repoId !== null && session.repoId !== repoId;
    if (isElsewhere && (raw.kind === "tool.call" || raw.kind === "session.tokens")) continue;
    const parsed = parseStoredEventStrictly(raw.payload_json, usage);
    if (parsed === null || parsed.kind !== raw.kind) continue;
    const inResidentWindow = session.lastEventAt >= since && session.lastEventAt <= until;
    const goesWithout = (partial: UsagePartial): void => {
      const sum = addPartial(partialBySession.get(session.sessionId), partial);
      if (sum) partialBySession.set(session.sessionId, sum);
    };
    const noteLeftOut = () => {
      leftOut.note(session.agent, session.sessionId, raw.at);
      goesWithout({ leftOutSince: raw.at });
    };
    if (usage.leftOut(parsed)) noteLeftOut();

    switch (parsed.kind) {
      case "tool.call": {
        toolCallsBySession.set(
          session.sessionId,
          (toolCallsBySession.get(session.sessionId) ?? 0) + 1,
        );
        if (typeof parsed.fileId === "string" && parsed.fileId.length > 0) {
          const fileKey = `${session.repoId}\0${parsed.fileId}`;
          let set = fileSessions.get(fileKey);
          if (!set) {
            set = new Set();
            fileSessions.set(fileKey, set);
          }
          set.add(session.sessionId);
        }
        const checkPassed = checkResult(parsed);
        if (
          parsed.verificationKind !== undefined &&
          caps.verification === "both" &&
          checkPassed !== null
        ) {
          const v = verificationAcc.get(parsed.verificationKind) ?? {
            runs: 0,
            passed: 0,
          };
          v.runs += 1;
          if (checkPassed) v.passed += 1;
          verificationAcc.set(parsed.verificationKind, v);
        }
        if (isUsageUnread(parsed.eventId)) goesWithout({ unreadCalls: 1 });
        if (pricesPerCall(caps) && parsed.models && parsed.models.length > 0) {
          for (const m of parsed.models) {
            const priced = recordModelUsage(session.agent, m.model, 1, m);
            if (!priced.priced) goesWithout({ unpricedTokens: allTokens(m) });
            if (
              inResidentWindow &&
              session.agent !== "unknown" &&
              priced.priced &&
              hasAnyMeasuredTokens(m)
            ) {
              const agentAcc = ensureAgent(session.agent);
              agentAcc.costUsd += priced.costUsd;
              agentAcc.costMeasured = true;
            }
          }
        } else if (pricesPerCall(caps) && parsed.costUsd === 0) {
          goesWithout({ unpricedTokens: allTokens(parsed) });
        }
        break;
      }

      case "session.tokens": {
        if (usage.carriedUsage(parsed)) measuredCarrierSessions.add(session.sessionId);
        if (caps.costScope !== "session") break;
        const step = runningTotalOf(session.sessionId).advance(parsed, usage);
        if (step.leftOut) noteLeftOut();
        for (const { model, tokens } of step.growth) {
          const delta: ScoreboardTokenTotals = {
            inputTokens: tokens.input,
            outputTokens: tokens.output,
            cacheReadTokens: tokens.cacheRead,
            cacheWriteTokens: tokens.cacheWrite,
          };
          if (!hasAnyMeasuredTokens(delta)) continue;
          const isOlder = session.lastEventAt < since;
          if (isOlder) grown.set(session.sessionId, session);
          const priced = recordModelUsage(session.agent, model, 0, delta);
          if (!priced.priced) goesWithout({ unpricedTokens: allTokens(delta) });
          if ((inResidentWindow || isOlder) && session.agent !== "unknown" && priced.priced) {
            const agentAcc = ensureAgent(session.agent);
            agentAcc.costUsd += priced.costUsd;
            agentAcc.costMeasured = true;
          }
        }
        break;
      }

      case "session.delta": {
        const added = landedCommits.addedBy(parsed);
        if (
          repoId !== null &&
          parsed.repoId !== repoId
        ) {
          break;
        }
        if (session.agent === "unknown") break;
        // A row without a count lists no agent that nothing else in the window names.
        if (added !== null) ensureAgent(session.agent);
        const landed = landedByAgent.get(session.agent) ?? new LandedTally();
        landedByAgent.set(session.agent, landed);
        landed.add(parsed, added);
        break;
      }

      case "session.linesurvival": {
        const key = `${parsed.sessionId}\0${parsed.rung}`;
        const existing = survivalBySessionRung.get(key);
        if (
          existing === undefined ||
          isNewerByAtAndId(
            { at: raw.at, eventId: parsed.eventId },
            { at: existing.at, eventId: existing.eventId },
          )
        ) {
          survivalBySessionRung.set(key, {
            at: raw.at,
            eventId: parsed.eventId,
            sessionId: parsed.sessionId,
            repoId: parsed.repoId,
            rung: parsed.rung,
            fate: parsed.fate,
            linesAuthored: parsed.linesAuthored,
            linesSurviving: parsed.linesSurviving,
            commitsChecked: parsed.commitsChecked,
          });
        }
        break;
      }

      case "session.integrity": {
        const existing = integrityBySession.get(parsed.sessionId);
        if (
          existing === undefined ||
          isNewerByAtAndId(
            { at: raw.at, eventId: parsed.eventId },
            { at: existing.at, eventId: existing.eventId },
          )
        ) {
          const { rescuedFromSessionId } = parsed;
          const rescuedFromAgent =
            // A run that does not count was not rescued either: a rescue tells of both.
            (runs === null || (rescuedFromSessionId !== undefined && runs.has(rescuedFromSessionId))) &&
            typeof parsed.rescuedFromAgent === "string" &&
            parsed.rescuedFromAgent.length > 0 &&
            (parsed.rescuedFilesCount === undefined || parsed.rescuedFilesCount > 0)
              ? parsed.rescuedFromAgent
              : null;
          integrityBySession.set(parsed.sessionId, {
            at: raw.at,
            eventId: parsed.eventId,
            sessionId: parsed.sessionId,
            repoId: parsed.repoId,
            status: parsed.receipt.status,
            counted: countsInCleanRate(parsed.receipt, caps.verification),
            rescuedFromAgent,
          });
        }
        break;
      }

      default:
        break;
    }
  }

  // Resident session counts and toolCall totals per agent.
  for (const raw of zeroCallCarrierRows) {
    // One carrier that measured something settles it, so the rest go unparsed.
    if (measuredCarrierSessions.has(raw.session_id)) continue;
    const parsed = parseStoredEventStrictly(raw.payload_json, usage);
    if (parsed?.kind === "session.tokens" && usage.carriedUsage(parsed)) {
      measuredCarrierSessions.add(raw.session_id);
    }
  }
  const partialByAgent = new Map<string, UsagePartial>();
  for (const row of [...residentRows, ...grown.values()]) {
    if (row.lastEventAt > until) continue;
    if (row.agent === "unknown") continue;
    const partial = addPartial(partialByAgent.get(row.agent), partialBySession.get(row.sessionId));
    if (partial) partialByAgent.set(row.agent, partial);
    const measured =
      row.toolCallCount > 0 || measuredCarrierSessions.has(row.sessionId);
    if (!measured) continue;
    const agentAcc = ensureAgent(row.agent);
    agentAcc.sessions += 1;
    // The calls of the window, where `row.toolCallCount` is of the session's whole life.
    agentAcc.toolCalls += toolCallsBySession.get(row.sessionId) ?? 0;
  }

  const highestSurvivalBySession = new Map<
    string,
    (typeof survivalBySessionRung extends Map<string, infer V> ? V : never)
  >();
  for (const entry of survivalBySessionRung.values()) {
    const existing = highestSurvivalBySession.get(entry.sessionId);
    if (existing === undefined) {
      highestSurvivalBySession.set(entry.sessionId, entry);
      continue;
    }
    const nextRank = survivalRungRank(entry.rung);
    const prevRank = survivalRungRank(existing.rung);
    if (
      nextRank > prevRank ||
      (nextRank === prevRank &&
        isNewerByAtAndId(
          { at: entry.at, eventId: entry.eventId },
          { at: existing.at, eventId: existing.eventId },
        ))
    ) {
      highestSurvivalBySession.set(entry.sessionId, entry);
    }
  }

  // One check and one verdict count for a session, whatever repository is asked for.
  const inScope = (entry: { repoId: string }): boolean =>
    repoId === null || entry.repoId === repoId;
  for (const entry of highestSurvivalBySession.values()) {
    if (!inScope(entry)) continue;
    if (entry.fate !== "retained" && entry.fate !== "overwritten") continue;
    const session = sessionById.get(entry.sessionId);
    if (!session || session.agent === "unknown") continue;
    const agentAcc = ensureAgent(session.agent);
    agentAcc.linesAuthored += entry.linesAuthored;
    agentAcc.linesSurviving += entry.linesSurviving;
    agentAcc.commitsChecked += entry.commitsChecked;
  }

  const integrity = {
    sessionsEvaluated: 0,
    cleanCount: 0,
    staleVerificationCount: 0,
    hygieneWarningCount: 0,
    unverifiedCount: 0,
    rescueCount: 0,
  };
  for (const entry of integrityBySession.values()) {
    if (!inScope(entry)) continue;
    if (entry.counted) {
      integrity.sessionsEvaluated += 1;
      if (entry.status === "clean") integrity.cleanCount += 1;
      else if (entry.status === "stale_verification") {
        integrity.staleVerificationCount += 1;
      } else if (entry.status === "hygiene_warning") {
        integrity.hygieneWarningCount += 1;
      } else if (entry.status === "unverified") {
        integrity.unverifiedCount += 1;
      }
    }
    const session = sessionById.get(entry.sessionId);
    if (session && session.agent !== "unknown") {
      const agentAcc = ensureAgent(session.agent);
      if (entry.counted) {
        agentAcc.evaluatedRunCount += 1;
        if (entry.status === "clean") agentAcc.cleanRunCount += 1;
      }
    }
    if (entry.rescuedFromAgent !== null) {
      integrity.rescueCount += 1;
      if (session && session.agent !== "unknown") {
        ensureAgent(session.agent).rescuesPerformed += 1;
      }
      if (entry.rescuedFromAgent !== "unknown") {
        ensureAgent(entry.rescuedFromAgent).rescuesNeeded += 1;
      }
    }
  }

  let reworkHotspotCount = 0;
  for (const sessions of fileSessions.values()) {
    if (sessions.size >= 2) reworkHotspotCount += 1;
  }

  const verificationKindsObserved: PrivateScoreboardVerificationRow[] = [
    ...verificationAcc.entries(),
  ]
    .filter(([, value]) => value.runs > 0)
    .map(([kind, value]) => ({
      kind,
      runs: value.runs,
      passed: value.passed,
      passRate: value.runs === 0 ? null : value.passed / value.runs,
    }))
    .sort(
      (a, b) =>
        b.runs - a.runs ||
        VERIFICATION_CHECK_KINDS.indexOf(a.kind) -
          VERIFICATION_CHECK_KINDS.indexOf(b.kind),
    );

  const byAgent: PrivateScoreboardAgentRow[] = [...byAgentAcc.entries()]
    .map(([agent, acc]) => {
      const landed = (landedByAgent.get(agent) ?? new LandedTally()).totals();
      return {
        agent,
        sessions: acc.sessions,
        toolCalls: acc.toolCalls,
        costUsd: acc.costMeasured ? acc.costUsd : null,
        ...partialField(partialByAgent.get(agent)),
        shippedSessions: landed.determinable > 0 ? landed.shipped : null,
        shipDeterminableSessions: landed.determinable > 0 ? landed.determinable : null,
        shipRate: landed.determinable > 0 ? landed.shipped / landed.determinable : null,
        linesAuthored: acc.linesAuthored,
        linesSurviving: acc.linesSurviving,
        survivalRate:
          acc.commitsChecked >= SCOREBOARD_SURVIVAL_COMMIT_FLOOR &&
          acc.linesAuthored > 0
            ? acc.linesSurviving / acc.linesAuthored
            : null,
        cleanRunCount: acc.cleanRunCount,
        evaluatedRunCount: acc.evaluatedRunCount,
        rescuesPerformed: acc.rescuesPerformed,
        rescuesNeeded: acc.rescuesNeeded,
      };
    })
    .sort(
      (a, b) =>
        b.sessions - a.sessions ||
        b.toolCalls - a.toolCalls ||
        a.agent.localeCompare(b.agent),
    );

  const byModel: PrivateScoreboardModelRow[] = [...byModelAcc.values()]
    .filter((acc) => hasAnyMeasuredTokens(acc.tokens))
    .map((acc) => ({
      agent: acc.agent,
      model: acc.model,
      calls: acc.calls,
      tokensTotal: acc.tokens.inputTokens + acc.tokens.outputTokens,
      costUsd: acc.priced ? acc.costUsd : null,
      ...(acc.priced ? {} : { partial: { unpricedTokens: allTokens(acc.tokens) } }),
    }))
    .sort(
      (a, b) =>
        b.tokensTotal - a.tokensTotal ||
        a.agent.localeCompare(b.agent) ||
        a.model.localeCompare(b.model),
    );

  return {
    verificationKindsObserved,
    reworkHotspotCount,
    integrity,
    byAgent,
    byModel,
    ...leftOut.field(),
  };
}
