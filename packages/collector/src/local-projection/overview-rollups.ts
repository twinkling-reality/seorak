/**
 * Pure rollup builders translating local overview accumulators into
 * OverviewSnapshot wire collections.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  AGENT_SURVIVAL_FLOOR,
  type AgentCoverage,
  type AgentDailyPoint,
  type AgentHourPoint,
  type AgentId,
  type AgentModelRollup,
  type AgentOutcomeRollup,
  type AgentRollup,
  type DailyPoint,
  type DirHeat,
  type EndReasonCount,
  type FileHeat,
  type FileRework,
  type HourlyEndReasons,
  type LineSurvivalCommit,
  type LineSurvivalFate,
  type LineSurvivalRollup,
  type ModelRollup,
  type OverviewSnapshot,
  type ProjectIntegrityRollup,
  type ProjectRollup,
  type RepoMomentum,
  type RepoTemperature,
  type SessionEndReason,
  type SessionOutcomeRow,
  type SessionSummary,
  type ToolCallRollup,
  type VerificationRollup,
} from "@seorak/types";
import { emptyProjectIntegrityRollup } from "../local-integrity-projection.ts";
import {
  billable,
  collapseSurvivalBySession,
  costSnapshot,
  highestSurvivalForSession,
  measuredTokens,
  ratedSurvivalEntries,
  type AgentAcc,
  type AgentDailyAcc,
  type Aggregate,
  type ModelAcc,
  type PriorAcc,
  type SurvivalAcc,
  type SurvivalEntry,
} from "./accumulators.ts";
import {
  DIR_HEAT_LIMIT,
  FILE_HEAT_LIMIT,
  FILES_IN_PLAY_LIMIT,
  KEY_SEP,
  MS_PER_DAY,
  newestFirst,
  OUTCOME_ROW_LIMIT,
  REWORK_LIMIT,
  bump,
  periodDelta,
  ratio,
  type SessionMeta,
} from "./shared.ts";
import { countedSum } from "../usage-counting.ts";


/* -------------------------------------------------------------------------- */
/* Projections from an aggregate                                               */
/* -------------------------------------------------------------------------- */

export function endReasonCounts(map: Map<SessionEndReason, number>): EndReasonCount[] {
  return [...map.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

/** One reason per session `resident.ended` counts, so a session that is open again has none. */
export function endedReasonCounts(aggregate: Aggregate): EndReasonCount[] {
  const counts = new Map<SessionEndReason, number>();
  for (const [sessionId, reason] of aggregate.endReasons) {
    if (aggregate.outcomeRows.has(sessionId)) bump(counts, reason);
  }
  return endReasonCounts(counts);
}

export function endReasonsByHour(aggregate: Aggregate): HourlyEndReasons[] {
  return [...aggregate.endReasonsByHour.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([hour, reasons]) => ({ hour, reasons: endReasonCounts(reasons) }));
}

export function dailyTrends(aggregate: Aggregate): DailyPoint[] {
  return [...aggregate.daily.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([day, bucket]) => {
      const tokensTotal = countedSum(billable(bucket.tokens), bucket.usageLeftOut);
      return {
        day,
        sessions: bucket.sessions.size,
        costUsd: bucket.costMeasured ? countedSum(bucket.costUsd, bucket.usageLeftOut) : null,
        // The dashboard and the phone take a day without this figure, and none that is null.
        ...(tokensTotal !== null ? { tokensTotal } : {}),
      };
    });
}

export function toolRollups(aggregate: Aggregate): ToolCallRollup[] {
  return [...aggregate.byTool.entries()]
    .map(([tool, value]) => ({
      tool,
      calls: value.calls,
      sessions: value.sessions.size,
    }))
    .sort((a, b) => b.calls - a.calls);
}

export function modelRollups(aggregate: Aggregate): ModelRollup[] {
  return [...aggregate.byModel.entries()]
    // A model that carried zero of all four legs across the window was never
    // actually used  -  see `measuredTokens`. An unpriced REAL model still
    // surfaces, with the honest-null cost beside it.
    .filter(([, value]) => measuredTokens(value.tokens) > 0)
    .map(([model, value]) => ({
      model,
      calls: value.calls,
      tokensTotal: billable(value.tokens),
      costUsd: value.priced ? value.costUsd : null,
    }))
    .sort((a, b) => b.tokensTotal - a.tokensTotal);
}

export function agentModelRollups(aggregate: Aggregate): AgentModelRollup[] {
  return [...aggregate.agentModels.values()]
    // Same zero-usage drop as `modelRollups`: this is that rollup one level finer,
    // so a model absent from the global split must be absent here too.
    .filter((value) => measuredTokens(value.tokens) > 0)
    .map((value) => ({
      agent: value.agent,
      model: value.model,
      calls: value.calls,
      tokensTotal: billable(value.tokens),
      costUsd: value.priced ? value.costUsd : null,
    }))
    .sort((a, b) => b.tokensTotal - a.tokensTotal);
}

export function agentRollups(aggregate: Aggregate): AgentRollup[] {
  return [...aggregate.byAgent.entries()]
    // A running total can be all that a period holds of a session that made no call in it,
    // also one that was left out, whose mark needs a row to stand on. Sessions whose start
    // never arrived name no agent.
    .filter(
      ([agent, { resident, calls, costMeasured, linesMeasured }]) =>
        resident.sessions.size > 0 ||
        (agent !== "unknown" && (calls > 0 || costMeasured || linesMeasured || aggregate.leftOut.has(agent))),
    )
    .map(([agent, value]) => ({
      agent,
      // The resident legs, like the repo rollup and the headline: `Σ
      // byAgent.toolCalls` is `tools.callStats.totalCalls`, not a windowed
      // subset of it.
      sessions: value.resident.sessions.size,
      activeSessions: value.resident.active,
      toolCalls: value.resident.toolCalls,
      tokensTotal: value.resident.tokensTotal,
      costUsd: value.costMeasured ? value.costUsd : null,
      lines: value.linesMeasured
        ? { added: value.linesAdded, removed: value.linesRemoved }
        : null,
      lastEventAt: value.lastEventAt,
      ...(value.firstSeenAt !== null ? { firstSeenAt: value.firstSeenAt } : {}),
      capabilities: value.capabilities,
      erroredPresent: value.erroredPresent,
      ...(value.calls > value.oneSided
        ? {
            errorRate: {
              rate: ratio(value.errored, value.returned),
              errored: value.errored,
              returned: value.returned,
              calls: value.calls - value.oneSided,
            },
          }
        : {}),
    }))
    .sort((a, b) => b.toolCalls - a.toolCalls);
}

export function agentDailyPoints(aggregate: Aggregate): AgentDailyPoint[] {
  return [...aggregate.agentDaily.entries()]
    .map(([key, value]) => ({
      agent: value.agent,
      day: value.day,
      sessions: value.sessions.size,
      lines: value.linesMeasured
        ? { added: value.linesAdded, removed: value.linesRemoved }
        : null,
      tokensTotal:
        value.tokens === null ? null : countedSum(value.tokens, aggregate.agentDaysLeftOut.has(key)),
    }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.agent < b.agent ? -1 : 1));
}

export function addAgentDailyTokens(bucket: AgentDailyAcc, tokens: number): void {
  bucket.tokens = (bucket.tokens ?? 0) + tokens;
}

export function agentHourly(aggregate: Aggregate): AgentHourPoint[] {
  return [...aggregate.agentHourly.values()]
    .map((value) => ({ agent: value.agent, hour: value.hour, calls: value.calls }))
    .sort((a, b) => a.hour - b.hour || (a.agent < b.agent ? -1 : 1));
}

export function verificationRollups(aggregate: Aggregate): VerificationRollup[] {
  return [...aggregate.verification.entries()]
    .map(([kind, value]) => ({
      kind: kind as VerificationRollup["kind"],
      passRate: ratio(value.passed, value.runs),
      runs: value.runs,
      passed: value.passed,
    }))
    .sort((a, b) => b.runs - a.runs);
}

export function fileHeat(
  aggregate: Aggregate,
  limit: number,
  withProjects: boolean,
): FileHeat[] {
  return [...aggregate.files.entries()]
    .sort((a, b) => b[1].edits - a[1].edits)
    .slice(0, limit)
    .map(([fileId, value]) => ({
      fileId,
      label: value.label,
      edits: value.edits,
      linesAdded: value.linesAdded,
      linesRemoved: value.linesRemoved,
      sessions: value.sessions.size,
      ...(withProjects && value.projects.size > 0
        ? {
            projects: [...value.projects.entries()].map(([repoId, split]) => ({
              repoId,
              project: split.project,
              edits: split.edits,
              sessions: split.sessions.size,
            })),
          }
        : {}),
    }));
}

export function dirHeat(
  aggregate: Aggregate,
  limit: number,
  withProjects: boolean,
): DirHeat[] {
  const total = aggregate.dirEditsTotal;
  return [...aggregate.dirs.entries()]
    .sort((a, b) => b[1].edits - a[1].edits)
    .slice(0, limit)
    .map(([dirId, value]) => ({
      dirId,
      label: value.label,
      edits: value.edits,
      share: total > 0 ? value.edits / total : 0,
      ...(withProjects && value.projects.size > 0
        ? {
            projects: [...value.projects.entries()].map(([repoId, split]) => ({
              repoId,
              project: split.project,
              edits: split.edits,
              sessions: split.sessions.size,
            })),
          }
        : {}),
    }));
}

export function fileRework(
  aggregate: Aggregate,
  limit: number,
  withProjects: boolean,
): FileRework[] {
  return [...aggregate.files.entries()]
    .filter(([, value]) => value.sessions.size >= 2)
    .sort((a, b) => b[1].sessions.size - a[1].sessions.size || b[1].edits - a[1].edits)
    .slice(0, limit)
    .map(([fileId, value]) => ({
      fileId,
      label: value.label,
      sessions: value.sessions.size,
      edits: value.edits,
      ...(withProjects && value.projects.size > 0
        ? {
            projects: [...value.projects.entries()].map(([repoId, split]) => ({
              repoId,
              project: split.project,
              edits: split.edits,
              sessions: split.sessions.size,
            })),
          }
        : {}),
    }));
}

/** The >=3-commit floor keeps n=1 from rendering a swingy 0%/100% headline. */
export const SURVIVAL_COMMIT_FLOOR = 3;

/**
 * The fate split over the DEDUPED checks. Lines and commits are summed over the
 * RATED fates only; the rewrite family (`unreachable`/`unknown`) is carried as
 * counts and never enters the rate, because it is a fate the check could not
 * rate rather than a fate of zero surviving lines.
 */
export function lineSurvival(acc: SurvivalAcc): LineSurvivalRollup {
  let linesAuthored = 0;
  let linesSurviving = 0;
  let commitsChecked = 0;
  const fates: Record<LineSurvivalFate, number> = {
    retained: 0,
    overwritten: 0,
    unreachable: 0,
    unknown: 0,
  };
  const ratedSessions = new Set<string>();
  for (const entry of collapseSurvivalBySession(acc)) {
    fates[entry.fate] += 1;
    if (entry.fate !== "retained" && entry.fate !== "overwritten") continue;
    linesAuthored += entry.linesAuthored;
    linesSurviving += entry.linesSurviving;
    commitsChecked += entry.commitsChecked;
    ratedSessions.add(entry.sessionId);
  }
  return {
    rate:
      commitsChecked >= SURVIVAL_COMMIT_FLOOR && linesAuthored > 0
        ? linesSurviving / linesAuthored
        : null,
    linesAuthored,
    linesSurviving,
    commitsChecked,
    sessionsRated: ratedSessions.size,
    retained: fates.retained,
    overwritten: fates.overwritten,
    unreachable: fates.unreachable,
    unknown: fates.unknown,
  };
}

export function computeLocalOneShotRates(
  database: DatabaseSync,
  candidateSessionIds: ReadonlySet<string>,
  windowStart: string,
  windowEnd: string,
  canonicalRepoId: (repoId: string) => string,
  meta: (sessionId: string) => SessionMeta,
): {
  global: number | null;
  oneShotsByRepo: Map<string, number>;
  oneShotDeterminableByRepo: Map<string, number>;
} {
  let determinableGlobal = 0;
  let oneShotsGlobal = 0;
  const oneShotsByRepo = new Map<string, number>();
  const oneShotDeterminableByRepo = new Map<string, number>();

  if (candidateSessionIds.size === 0) {
    return { global: null, oneShotsByRepo, oneShotDeterminableByRepo };
  }

  interface OneShotSessionAcc {
    minStartedAt: string | null;
    hasExplicitEnd: boolean;
    namedRuns: number;
    previousTool: string | null;
    distinctTools: Set<string>;
  }

  const finalizeSession = (sessionId: string, acc: OneShotSessionAcc): void => {
    if (
      acc.minStartedAt === null ||
      acc.minStartedAt < windowStart ||
      acc.minStartedAt >= windowEnd ||
      !acc.hasExplicitEnd ||
      acc.namedRuns === 0
    ) {
      return;
    }

    determinableGlobal += 1;
    const oneShot = acc.distinctTools.size === acc.namedRuns;
    if (oneShot) oneShotsGlobal += 1;

    // The project of the session's newest start, as on its project card.
    const sessionRepoId = meta(sessionId).repoId;
    if (sessionRepoId !== "") {
      const repoId = canonicalRepoId(sessionRepoId);
      oneShotDeterminableByRepo.set(
        repoId,
        (oneShotDeterminableByRepo.get(repoId) ?? 0) + 1,
      );
      if (oneShot) {
        oneShotsByRepo.set(repoId, (oneShotsByRepo.get(repoId) ?? 0) + 1);
      }
    }
  };

  const candidates = [...candidateSessionIds];
  for (let i = 0; i < candidates.length; i += 400) {
    const chunk = candidates.slice(i, i + 400);
    const placeholders = chunk.map(() => "?").join(", ");
    const stmt = database.prepare(
      `SELECT session_id, kind, at, payload_json FROM local_event
        WHERE session_id IN (${placeholders})
          AND kind IN ('session.start', 'session.end', 'tool.call')
        ORDER BY session_id ASC, at ASC, local_seq ASC`,
    ) as unknown as {
      iterate(...values: string[]): Iterable<{
        session_id?: unknown;
        kind?: unknown;
        at?: unknown;
        payload_json?: unknown;
      }>;
    };

    let currentSessionId: string | null = null;
    let acc: OneShotSessionAcc | null = null;

    for (const raw of stmt.iterate(...chunk)) {
      const sid = String(raw.session_id);
      if (sid !== currentSessionId) {
        if (acc !== null) finalizeSession(currentSessionId!, acc);
        currentSessionId = sid;
        acc = {
          minStartedAt: null,
          hasExplicitEnd: false,
          namedRuns: 0,
          previousTool: null,
          distinctTools: new Set<string>(),
        };
      }
      const kind = String(raw.kind);
      const rowAt = String(raw.at);
      if (kind === "session.end") {
        acc!.hasExplicitEnd = true;
        continue;
      }

      let payload: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(String(raw.payload_json));
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = null;
      }

      if (kind === "session.start") {
        if (acc!.minStartedAt === null || rowAt < acc!.minStartedAt) {
          acc!.minStartedAt = rowAt;
        }
      } else if (kind === "tool.call") {
        const toolName = payload !== null ? payload.toolName : undefined;
        if (typeof toolName === "string" && toolName.length > 0) {
          acc!.distinctTools.add(toolName);
          if (acc!.previousTool === null || toolName !== acc!.previousTool) {
            acc!.namedRuns += 1;
            acc!.previousTool = toolName;
          }
        }
      }
    }
    if (acc !== null) finalizeSession(currentSessionId!, acc);
  }

  return {
    global: determinableGlobal === 0 ? null : oneShotsGlobal / determinableGlobal,
    oneShotsByRepo,
    oneShotDeterminableByRepo,
  };
}

export function resolveLocalSurvivalSessionAgents(
  database: DatabaseSync,
  entries: readonly SurvivalEntry[],
  meta: (sessionId: string) => SessionMeta,
): Map<string, string> {
  const sessionAgent = new Map<string, string>();
  if (entries.length === 0) return sessionAgent;

  const uniqueSessionIds = [...new Set(entries.map((entry) => entry.sessionId))];
  const resolvedFromStarts = new Map<string, string>();

  for (let i = 0; i < uniqueSessionIds.length; i += 400) {
    const chunk = uniqueSessionIds.slice(i, i + 400);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = database
      .prepare(
        `SELECT session_id, payload_json FROM local_event
          WHERE session_id IN (${placeholders}) AND kind = 'session.start'
          ORDER BY session_id ASC, at ASC, local_seq ASC`,
      )
      .all(...chunk) as Array<{ session_id?: unknown; payload_json?: unknown }>;
    for (const raw of rows) {
      const sid = String(raw.session_id);
      try {
        const parsed = JSON.parse(String(raw.payload_json)) as {
          kind?: unknown;
          agent?: unknown;
        };
        if (parsed.kind === "session.start") {
          resolvedFromStarts.set(
            sid,
            typeof parsed.agent === "string" && parsed.agent.length > 0
              ? parsed.agent
              : "claude-code",
          );
        }
      } catch {
        // Skip corrupt row.
      }
    }
  }

  for (const sid of uniqueSessionIds) {
    let resolved = resolvedFromStarts.get(sid);
    if (resolved === undefined) {
      const fallback = meta(sid).agent;
      if (fallback !== "unknown" && fallback !== "") {
        resolved = fallback;
      }
    }
    if (resolved !== undefined && resolved !== "unknown") {
      sessionAgent.set(sid, resolved);
    }
  }
  return sessionAgent;
}

export function localAgentOutcomesFrom(
  entries: readonly SurvivalEntry[],
  sessionAgent: ReadonlyMap<string, string>,
  costBySession: ReadonlyMap<string, number>,
  costLeftOut: ReadonlyMap<string, string>,
  partlyPriced: ReadonlySet<string>,
  agentCanPriceWork: (agent: string) => boolean,
): { byAgent: AgentOutcomeRollup[]; unusable: number } {
  interface Acc {
    linesAuthored: number;
    linesSurviving: number;
    sessionsRated: number;
    unreachableSessions: number;
    unknownSessions: number;
    filesGoneFromTip: number;
    ratedCostUsd: number;
    sawCost: boolean;
    costLeftOut: boolean;
    partlyPriced: boolean;
    commitIds: Set<string>;
  }

  interface CommitFacts {
    added: number;
    contested: number;
    authoredByAgent: Map<string, number>;
  }

  const byAgentAcc = new Map<string, Acc>();
  const commits = new Map<string, CommitFacts>();
  let unusable = 0;

  for (const entry of entries) {
    const agent = sessionAgent.get(entry.sessionId);
    if (agent === undefined || entry.commits === undefined) {
      if (entry.fate === "retained" || entry.fate === "overwritten") unusable += 1;
      continue;
    }

    let acc = byAgentAcc.get(agent);
    if (acc === undefined) {
      acc = {
        linesAuthored: 0,
        linesSurviving: 0,
        sessionsRated: 0,
        unreachableSessions: 0,
        unknownSessions: 0,
        filesGoneFromTip: 0,
        ratedCostUsd: 0,
        sawCost: false,
        costLeftOut: false,
        partlyPriced: false,
        commitIds: new Set(),
      };
      byAgentAcc.set(agent, acc);
    }

    if (entry.fate === "unreachable") {
      acc.unreachableSessions += 1;
      continue;
    }
    if (entry.fate !== "retained" && entry.fate !== "overwritten") {
      acc.unknownSessions += 1;
      continue;
    }

    acc.sessionsRated += 1;
    acc.linesAuthored += entry.linesAuthored;
    acc.linesSurviving += entry.linesSurviving;
    acc.filesGoneFromTip += entry.filesGoneFromTip ?? 0;

    if (costLeftOut.has(entry.sessionId)) acc.costLeftOut = true;
    if (partlyPriced.has(entry.sessionId)) acc.partlyPriced = true;
    const cost = costBySession.get(entry.sessionId);
    if (cost !== undefined && cost > 0) {
      acc.ratedCostUsd += cost;
      acc.sawCost = true;
    }

    for (const commit of entry.commits) {
      acc.commitIds.add(commit.id);
      let facts = commits.get(commit.id);
      if (facts === undefined) {
        facts = {
          added: commit.added,
          contested: commit.contested,
          authoredByAgent: new Map(),
        };
        commits.set(commit.id, facts);
      }
      const prior = facts.authoredByAgent.get(agent) ?? 0;
      facts.authoredByAgent.set(agent, prior + commit.authored);
    }
  }

  const byAgent: AgentOutcomeRollup[] = [];
  for (const [agent, acc] of byAgentAcc) {
    const coverage: AgentCoverage = {
      linesInCommits: 0,
      linesAuthored: 0,
      linesOtherAgents: 0,
      linesContested: 0,
      linesUnattributed: 0,
    };
    for (const id of acc.commitIds) {
      const facts = commits.get(id);
      if (facts === undefined) continue;
      let mine = 0;
      let theirs = 0;
      for (const [who, lines] of facts.authoredByAgent) {
        if (who === agent) mine += lines;
        else theirs += lines;
      }
      coverage.linesInCommits += facts.added;
      coverage.linesAuthored += mine;
      coverage.linesOtherAgents += theirs;
      coverage.linesContested += facts.contested;
    }
    coverage.linesUnattributed = Math.max(
      0,
      coverage.linesInCommits -
        coverage.linesAuthored -
        coverage.linesOtherAgents -
        coverage.linesContested,
    );

    const commitCount = acc.commitIds.size;
    const rateable =
      acc.linesAuthored >= AGENT_SURVIVAL_FLOOR.lines &&
      commitCount >= AGENT_SURVIVAL_FLOOR.commits &&
      acc.linesAuthored > 0;

    const ratedCostUsd =
      agentCanPriceWork(agent) && acc.sawCost && !acc.costLeftOut ? acc.ratedCostUsd : null;
    const costPerSurvivingLine =
      ratedCostUsd !== null && !acc.partlyPriced && acc.linesSurviving > 0
        ? ratedCostUsd / acc.linesSurviving
        : null;

    byAgent.push({
      agent,
      linesAuthored: acc.linesAuthored,
      linesSurviving: acc.linesSurviving,
      survivalRate: rateable ? acc.linesSurviving / acc.linesAuthored : null,
      commits: commitCount,
      sessionsRated: acc.sessionsRated,
      ratedCostUsd,
      costPerSurvivingLine,
      unreachableSessions: acc.unreachableSessions,
      unknownSessions: acc.unknownSessions,
      filesGoneFromTip: acc.filesGoneFromTip,
      coverage,
    });
  }

  byAgent.sort(
    (a, b) => b.linesSurviving - a.linesSurviving || a.agent.localeCompare(b.agent),
  );
  return { byAgent, unusable };
}

export function outcomeRows(aggregate: Aggregate): SessionOutcomeRow[] {
  return [...aggregate.outcomeRows.values()]
    .sort(newestFirst(({ endedAt }) => endedAt, ({ sessionId }) => sessionId))
    .slice(0, OUTCOME_ROW_LIMIT);
}

export function projectRollup(
  repoId: string,
  project: string,
  aggregate: Aggregate,
  prior: PriorAcc,
  integrity: ProjectIntegrityRollup,
  closedOutcomes: {
    oneShots: number;
    oneShotDeterminable: number;
    agentOutcomes: AgentOutcomeRollup[];
    agentOutcomesUnusable: number;
  },
): ProjectRollup {
  const cost = costSnapshot(aggregate, prior);
  const landed = aggregate.landed.totals();
  return {
    project,
    repoId,
    integrity,
    sessions: aggregate.resident.sessions.size,
    sessionsDelta: periodDelta(
      aggregate.sessionsStarted.size,
      prior.sessionsStarted.size > 0 ? prior.sessionsStarted.size : null,
    ),
    activeSessions: aggregate.resident.active,
    toolCalls: aggregate.resident.toolCalls,
    tokensTotal: aggregate.resident.tokensTotal,
    costUsd: cost.totalUsd,
    lastEventAt:
      aggregate.resident.sessions.size === 0 ? aggregate.workAt : aggregate.lastEventAt,
    errorRate: ratio(aggregate.errored, aggregate.returned),
    cacheReuseRatio: ratio(
      aggregate.resident.cacheRead,
      aggregate.resident.cacheRead + aggregate.resident.cacheInput,
    ),
    shipRate: ratio(landed.shipped, landed.determinable),
    oneShotRate: ratio(closedOutcomes.oneShots, closedOutcomes.oneShotDeterminable),
    costDelta: cost.delta,
    endReasons: endedReasonCounts(aggregate),
    stuckness: {
      rate: ratio(aggregate.stuckSessionIds.length, aggregate.inFlight),
      stuckCount: aggregate.stuckSessionIds.length,
      inFlight: aggregate.inFlight,
      stuckSessionIds: [...aggregate.stuckSessionIds],
    },
    byTool: toolRollups(aggregate),
    byModel: modelRollups(aggregate),
    byAgent: agentRollups(aggregate),
    hourlyDistribution: [...aggregate.hourly.values()].sort(
      (a, b) => a.dow - b.dow || a.hour - b.hour,
    ),
    lineSurvival:
      aggregate.survival.entries.size > 0 ? lineSurvival(aggregate.survival) : null,
    endReasonsByHour: endReasonsByHour(aggregate),
    codebaseFiles: fileHeat(aggregate, FILE_HEAT_LIMIT, false),
    codebaseDirectories: dirHeat(aggregate, DIR_HEAT_LIMIT, false),
    codebaseRework: fileRework(aggregate, REWORK_LIMIT, false),
    verification: verificationRollups(aggregate),
    agentOutcomes: closedOutcomes.agentOutcomes,
    agentOutcomesUnusable: closedOutcomes.agentOutcomesUnusable,
    agentModels: agentModelRollups(aggregate),
    agentDaily: agentDailyPoints(aggregate),
    agentHourly: agentHourly(aggregate),
    dailyTrends: dailyTrends(aggregate),
    cacheReadTokens: aggregate.resident.cacheRead,
    cacheInputTokens: aggregate.resident.cacheInput,
    ...(landed.determinable > 0
      ? { shipped: landed.shipped, shipDeterminable: landed.determinable }
      : {}),
    oneShots: closedOutcomes.oneShots,
    oneShotDeterminable: closedOutcomes.oneShotDeterminable,
    ...(aggregate.returned > 0
      ? { toolErrors: aggregate.errored, toolCallsReturned: aggregate.returned }
      : {}),
    // It is what a cost is divided by, so it is stated only where every edit has its cost.
    ...(aggregate.leftOut.any ? {} : { editCalls: aggregate.editCalls }),
    dirEditsTotal: aggregate.dirEditsTotal,
    ...(landed.commits !== null
      ? { commitsFromSessions: landed.commits }
      : {}),
    ...(aggregate.linesMeasured
      ? {
          lines: {
            added: aggregate.linesAdded,
            removed: aggregate.linesRemoved,
            priorAdded: prior.linesMeasured ? prior.linesAdded : null,
          },
        }
      : {}),
  };
}

/**
 * Cross-repo breadth from the LATEST momentum snapshot per repo. `quiet` is the
 * one temperature a snapshot answers on its own; every other verdict needs the
 * repo's trailing baseline, which is a worker derivation, so it stays `null`
 * (the contract's "history too thin to judge" value) rather than a fabricated
 * "steady".
 */
export function portfolio(
  rows: RepoMomentum[],
  history: Map<string, { at: string; active: boolean }[]>,
  nowMs: number,
): OverviewSnapshot["usage"]["portfolio"] {
  const repos: RepoTemperature[] = rows.map((row) => {
    const active = row.commits > 0 || row.filesTouched > 0;
    const snapshots = history.get(row.repoId) ?? [];
    const lastActive = [...snapshots].reverse().find((entry) => entry.active);
    return {
      repoId: row.repoId,
      repoLabel: row.repoLabel,
      gitContext: row.gitContext,
      temperature: active ? null : "quiet",
      quietDays:
        active || lastActive === undefined
          ? null
          : Math.floor((nowMs - Date.parse(lastActive.at)) / MS_PER_DAY),
      commits: row.commits,
      filesTouched: row.filesTouched,
      netLines: row.netLines,
      generatedLinesExcluded: row.generatedLinesExcluded,
      baseline: null,
    };
  });
  // Most files-touched first, so quiet repos sink. The ORDER is the contract
  // here, not a presentation detail: `MomentumWidgets.tsx` caps the table at the
  // first five rows and re-sorts nothing, on the stated grounds that "the server
  // sorts repos by files touched with quiet repos sinking, so the fold hides the
  // tail". Emitting the scan order instead put a repo with zero commits above a
  // repo with 21 files touched, which on a portfolio of more than five repos
  // hides the active ones inside the fold. Found by the parity gate against the
  // worker's `portfolioMomentumFromRows`.
  repos.sort((a, b) => b.filesTouched - a.filesTouched);
  const moved = repos.filter((repo) => repo.temperature !== "quiet").length;
  // The window of the GLOBALLY-LATEST snapshot, which is the same deterministic
  // rule `portfolioMomentumFromRows` states. `rows` is ordered by repo BASENAME,
  // so reading `[0]` made the breadth window a function of what a directory is
  // called: with repos sweeping 14 and 7 days it reported the alphabetically
  // first one. 0 when nothing qualifies  -  never a fabricated 7.
  let latestAt = "";
  let windowDays = 0;
  for (const row of rows) {
    const snapshots = history.get(row.repoId) ?? [];
    const latest = snapshots[snapshots.length - 1];
    if (latest === undefined || row.windowDays <= 0) continue;
    if (latest.at > latestAt) {
      latestAt = latest.at;
      windowDays = row.windowDays;
    }
  }
  return {
    windowDays,
    reposTotal: repos.length,
    reposMoved: moved,
    reposQuiet: repos.length - moved,
    repos,
  };
}

