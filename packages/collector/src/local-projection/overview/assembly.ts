/**
 * Assembly of the overview snapshot from the finished folds.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_THRESHOLDS,
  WIDEST_OVERVIEW_RANGE_DAYS,
  withPartialMarks,
  type OverviewSnapshot,
  type PeriodDelta,
  type ProjectRollup,
  type DayList,
  type UsageCountedSince,
  type WithDayList,
  type WithUsageCounting,
} from "@seorak/types";
import { localDays } from "../../day-calendar.ts";
import { emptyProjectIntegrityRollup } from "../../local-integrity-projection.ts";
import { newestMachineEvents } from "../../local-machine-projection.ts";
import { readMachineHourEventsIn } from "../../local-machine-store.ts";
import {
  collapseSurvivalBySession,
  costSnapshot,
  newPrior,
  type Aggregate,
} from "../accumulators.ts";
import { waitingSessionsOn } from "../live.ts";
import {
  agentDailyPoints,
  agentHourly,
  agentModelRollups,
  agentRollups,
  dailyTrends,
  dirHeat,
  endReasonCounts,
  endReasonsByHour,
  endedReasonCounts,
  fileHeat,
  fileRework,
  lineSurvival,
  localAgentOutcomesFrom,
  modelRollups,
  outcomeRows,
  portfolio,
  projectRollup,
  toolRollups,
  verificationRollups,
} from "../overview-rollups.ts";
import {
  DIR_HEAT_LIMIT,
  FILE_HEAT_LIMIT,
  FILES_IN_PLAY_LIMIT,
  MACHINE_SQL,
  newestFirst,
  REWORK_LIMIT,
  parseStoredEvent,
  periodDelta,
  ratio,
  streamRows,
  type LocalOverviewOptions,
  type LocalOverviewProjection,
  type LocalPeriodTokens,
} from "../shared.ts";
import { recordedBefore } from "../../local-readings/record-start.ts";
import { LeftOutUsage, countedSum } from "../../usage-counting.ts";
import type { OverviewFoldContext } from "./context.ts";
import type { SessionInputs } from "./session-inputs.ts";

/** Reads the finished accumulators into the snapshot and the private token legs. */
export function assembleOverview(
  ctx: OverviewFoldContext,
  inputs: SessionInputs,
  options: LocalOverviewOptions,
): LocalOverviewProjection {
  const {
    nowMs,
    rangeDays,
    windowStart,
    priorStart,
    period,
    windowEnd,
    database,
    usage,
    startDeclsFor,
    global,
    repos,
    repoLabels,
    globalPrior,
    repoPrior,
    momentum,
    momentumHistory,
    filesInPlay,
    windowCostBySession,
    costLeftOut,
    partlyPricedSessions,
    machineAcc,
    live,
    projects: projectFold,
    canonicalRepoId,
  } = ctx;
  const {
    integrityResult,
    oneShot,
    survivalSessionAgent,
    priceableAgents,
    globalAgentOutcomes,
    performance,
  } = inputs;

  const landed = global.landed.totals();
  const archived = options.archivedRepoIds;
  // Both windows, because a repository can be silent in this one and still have lost
  // its comparison. A credential of one repository reads its own entry and no other,
  // so this stands before the cards note what their checks go without.
  const usageCountedSinceByRepo = new Map<string, UsageCountedSince[]>();
  for (const repoId of new Set([...repos.keys(), ...repoPrior.keys()])) {
    const { usageCountedSince } = (repos.get(repoId)?.leftOut ?? new LeftOutUsage()).field(
      repoPrior.get(repoId)?.leftOut,
    );
    if (usageCountedSince !== undefined) usageCountedSinceByRepo.set(repoId, usageCountedSince);
  }
  // A check stays in the project of its lines when its session moves to another one.
  const noteChecks = ({ leftOut, survival }: Aggregate): LeftOutUsage => {
    for (const { sessionId } of survival.entries.values()) {
      const since = costLeftOut.get(sessionId);
      if (since !== undefined) leftOut.note(survivalSessionAgent.get(sessionId) ?? "unknown", sessionId, since);
    }
    return leftOut;
  };
  const projects: ProjectRollup[] = [...repos.entries()]
    // No card for the project of a session that had only a check of its work in another one.
    .filter(([, { resident, workAt }]) => resident.sessions.size > 0 || workAt !== "")
    .map(([repoId, aggregate]) => {
      const repoSurvivalEntries = collapseSurvivalBySession(aggregate.survival);
      const repoAgentOutcomes = localAgentOutcomesFrom(
        repoSurvivalEntries,
        survivalSessionAgent,
        windowCostBySession,
        costLeftOut,
        partlyPricedSessions,
        (agent) => priceableAgents.has(agent),
      );
      const repoOneShots = oneShot.oneShotsByRepo.get(repoId) ?? 0;
      const repoOneShotDeterminable =
        oneShot.oneShotDeterminableByRepo.get(repoId) ?? 0;
      const prior = repoPrior.get(repoId) ?? newPrior();
      const rollup: WithUsageCounting<ProjectRollup> = {
        ...projectRollup(
          repoId,
          repoLabels.get(repoId) ?? "",
          aggregate,
          prior,
          integrityResult.byRepo.get(repoId) ?? emptyProjectIntegrityRollup(),
          {
            oneShots: repoOneShots,
            oneShotDeterminable: repoOneShotDeterminable,
            agentOutcomes: repoAgentOutcomes.byAgent,
            agentOutcomesUnusable: repoAgentOutcomes.unusable,
          },
        ),
        ...noteChecks(aggregate).field(prior.leftOut),
      };
      return archived?.has(repoId) ? { ...rollup, archived: true } : rollup;
    })
    .sort(newestFirst(({ lastEventAt }) => lastEventAt, ({ repoId }) => repoId));

  const momentumRows = [...momentum.values()].sort((a, b) =>
    a.repoLabel < b.repoLabel ? -1 : 1,
  );

  const snapshot: WithDayList<WithUsageCounting<OverviewSnapshot>> = {
    generatedAt: windowEnd,
    rangeDays,
    // A local plane holds the complete raw record, so no plan narrows its
    // windows. It advertises the widest window the read path supports.
    maxRangeDays: WIDEST_OVERVIEW_RANGE_DAYS,
    live: [...live, ...waitingSessionsOn(database, nowMs, startDeclsFor).map(projectFold.inProject)],
    usage: {
      totals: {
        sessions: global.resident.sessions.size,
        toolCalls: global.resident.toolCalls,
        sessionsDelta: periodDelta(
          global.sessionsStarted.size,
          globalPrior.sessionsStarted.size > 0
            ? globalPrior.sessionsStarted.size
            : null,
        ),
      },
      cost: costSnapshot(global, globalPrior),
      lines: global.linesMeasured
        ? {
            added: global.linesAdded,
            removed: global.linesRemoved,
            delta: periodDelta(
              global.linesAdded,
              globalPrior.linesMeasured ? globalPrior.linesAdded : null,
            ),
          }
        : null,
      dailyTrends: dailyTrends(global),
      projects,
      momentum: momentumRows,
      portfolio: portfolio(momentumRows, momentumHistory, nowMs),
      cacheReuseRatio: ratio(
        global.resident.cacheRead,
        global.resident.cacheRead + global.resident.cacheInput,
      ),
      // BOTH legs gated to per-call-priced work. `costUsd` beside it carries the
      // session carrier's dollars too, and the denominator cannot see a
      // session-costed tool's edits at all  -  dividing one by the other blended
      // Claude+Codex money by Claude-only edits and read 3x the worker's answer
      // on the shared fixture. The worker states the same rule at its own
      // `leg.costPerEdit`: "a cross-tool blend wearing a ratio's face".
      costPerEdit:
        // Nor by edits whose cost was left out or not read.
        global.perCallCostMeasured &&
        global.pricedEditCalls > 0 &&
        !global.leftOut.any &&
        !global.perCallUnread
          ? global.perCallCostUsd / global.pricedEditCalls
          : null,
    },
    codebase: {
      files: fileHeat(global, FILE_HEAT_LIMIT, true),
      directories: dirHeat(global, DIR_HEAT_LIMIT, true),
      rework: fileRework(global, REWORK_LIMIT, true),
      commitStats:
        momentumRows.length === 0
          ? null
          : {
              // The WIDEST sweep window these summed counts reach across, not
              // whichever repo happened to sort first. `momentumRows` is ordered
              // by repo BASENAME, so reading `[0]` made this number a function
              // of what the directory is called: two repos sweeping 7 and 14 days
              // reported 7, and `GitPanel.tsx` renders it as the span the summed
              // commits and files cover ("N commits touched M files over ...").
              windowDays: Math.max(...momentumRows.map((row) => row.windowDays)),
              commits: momentumRows.reduce((sum, row) => sum + row.commits, 0),
              filesTouched: momentumRows.reduce(
                (sum, row) => sum + row.filesTouched,
                0,
              ),
              linesAdded: momentumRows.reduce((sum, row) => sum + row.linesAdded, 0),
              linesDeleted: momentumRows.reduce(
                (sum, row) => sum + row.linesDeleted,
                0,
              ),
              generatedLinesExcluded: momentumRows.reduce(
                (sum, row) => sum + row.generatedLinesExcluded,
                0,
              ),
              commitsFromSessions: landed.commits,
            },
      filesInPlay:
        filesInPlay.size === 0
          ? null
          : {
              distinctFiles: filesInPlay.size,
              files: [...filesInPlay.entries()]
                .sort((a, b) => b[1].edits - a[1].edits)
                .slice(0, FILES_IN_PLAY_LIMIT)
                .map(([fileId, entry]) => ({
                  fileId,
                  label: entry.label,
                  category: entry.category as never,
                  edits: entry.edits,
                  lastEditedAt: entry.lastEditedAt,
                  projects: [...entry.projects.entries()].map(([repoId, split]) => ({
                    repoId,
                    project: split.project,
                    edits: split.edits,
                    sessions: split.sessions.size,
                  })),
                })),
            },
    },
    outcomes: {
      endReasons: endedReasonCounts(global),
      // These two PARTITION `usage.totals.sessions`  -  a session the window holds
      // is in exactly one of them. `endedCount` therefore counts every resident
      // session that has stopped, including one that went silent past the
      // abandoned horizon without a `session.end`; `endReasons` above still
      // omits it, which is what `SessionEndReasonsWidget` renders as "N ended
      // without a recorded reason" (`endedCount > Σ reasons`).
      activeCount: global.resident.active,
      endedCount: global.resident.ended,
      stuckness: {
        rate: ratio(global.stuckSessionIds.length, global.inFlight),
        stuckCount: global.stuckSessionIds.length,
        inFlight: global.inFlight,
        stuckSessionIds: [...global.stuckSessionIds],
      },
      endReasonsByDay: [...global.endReasonsByDay.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([day, reasons]) => ({ day, reasons: endReasonCounts(reasons) })),
      oneShotRate: oneShot.global,
      shipRate: ratio(landed.shipped, landed.determinable),
      lineSurvival: lineSurvival(global.survival),
      bySession: outcomeRows(global),
    },
    activity: {
      hourlyDistribution: [...global.hourly.values()].sort(
        (a, b) => a.dow - b.dow || a.hour - b.hour,
      ),
      agentHourly: agentHourly(global),
      endReasonsByHour: endReasonsByHour(global),
    },
    tools: {
      byTool: toolRollups(global),
      callStats: {
        totalCalls: global.resident.toolCalls,
        errorRate: ratio(global.errored, global.returned),
      },
      byModel: modelRollups(global),
      byAgent: agentRollups(global),
      agentDaily: agentDailyPoints(global),
      agentModels: agentModelRollups(global),
      agentOutcomes: globalAgentOutcomes.byAgent,
      agentOutcomesUnusable: globalAgentOutcomes.unusable,
      verification: verificationRollups(global),
    },
    machine: (() => {
      for (const event of newestMachineEvents(
        () => streamRows(database, MACHINE_SQL, windowStart.slice(0, 13), windowEnd),
        (payload) => parseStoredEvent(payload, usage),
        windowEnd,
      )) {
        machineAcc.add(event);
      }
      // The running hour, and one that ended before its row was stored. Read after the rows, so an
      // hour closed in between is in one of the two.
      const sinceBucket = windowStart.slice(0, 13);
      for (const event of readMachineHourEventsIn(database, { sinceBucket, untilIso: windowEnd })) {
        machineAcc.add(event);
      }
      return machineAcc.build({
        sinceIso: windowStart,
        untilIso: windowEnd,
        nowMs,
        projectLabels: repoLabels,
        canonicalRepoId,
      });
    })(),
    integrity: integrityResult.snapshot,
    performance,
    // Published watch threshold defaults rendered alongside the snapshot; active
    // watch evaluations are served on the dedicated local interventions surface.
    thresholds: DEFAULT_THRESHOLDS,
    // Usage headroom rides `agent.quota`; no reading is derived locally yet, so
    // the contract's honest-empty array stands.
    usageAllowances: [],
    ...global.leftOut.field(globalPrior.leftOut),
    ...(options.timeZone === undefined && period === null
      ? {}
      : { dayList: dayListOf(windowStart, windowEnd, options.timeZone ?? "UTC") }),
    ...(period === null ? {} : { period: { kind: "calendar" as const, ...period } }),
  };
  // `notificationAvailability` is OPTIONAL and absent means unknown, which is
  // exactly true here: the local plane does not evaluate watch applicability.
  const periodTokens = periodTokensOf(global);
  const periodTokensByRepo = new Map<string, LocalPeriodTokens | null>(
    [...repos.entries()].map(([repoId, aggregate]) => [
      repoId,
      periodTokensOf(aggregate),
    ]),
  );
  return {
    snapshot: withPartialMarks(
      recordedBefore(database, priorStart) ? snapshot : withoutPriorPeriod(snapshot),
      ctx.partial,
      ctx.priorPartial,
    ),
    periodTokens,
    periodTokensByRepo,
    usageCountedSinceByRepo,
  };
}

/**
 * The overview of a window whose period before began before the record did. A change against
 * a part of a period would tell when recording began, not what was done.
 */
function withoutPriorPeriod(
  overview: WithDayList<WithUsageCounting<OverviewSnapshot>>,
): WithDayList<WithUsageCounting<OverviewSnapshot>> {
  const { cost, totals, lines, projects } = overview.usage;
  const { exploration } = overview.performance;
  return {
    ...overview,
    usage: {
      ...overview.usage,
      cost: { ...cost, delta: withoutPrevious(cost.delta) },
      totals: { ...totals, sessionsDelta: withoutPrevious(totals.sessionsDelta) },
      lines: lines && { ...lines, delta: withoutPrevious(lines.delta) },
      projects: projects.map((project) => ({
        ...project,
        costDelta: withoutPrevious(project.costDelta),
        sessionsDelta: withoutPrevious(project.sessionsDelta),
        ...(project.lines && { lines: { ...project.lines, priorAdded: null } }),
      })),
    },
    performance: {
      ...overview.performance,
      exploration: {
        ...exploration,
        readsPerEditDelta: withoutPrevious(exploration.readsPerEditDelta),
        byProject: exploration.byProject.map((row) => ({
          ...row,
          readsPerEditDelta: withoutPrevious(row.readsPerEditDelta),
        })),
      },
    },
  };
}

/** Every day of the period in `timeZone`, for a reader that must not work them out again. */
function dayListOf(from: string, until: string, timeZone: string): DayList {
  const days = localDays(Date.parse(from), Date.parse(until), timeZone);
  return { timeZone, days: days.map(({ date, start }) => ({ day: date, start })) };
}

function withoutPrevious(delta: PeriodDelta | null): PeriodDelta | null {
  return delta && { ...delta, previous: null };
}

function periodTokensOf(aggregate: Aggregate): LocalPeriodTokens | null {
  if (!aggregate.tokenCarrierSeen || !aggregate.tokensComplete) return null;
  const { input, output } = aggregate.tokens;
  return countedSum(input + output, aggregate.usageLeftOut) === null
    ? null
    : { inputTokens: input, outputTokens: output };
}
