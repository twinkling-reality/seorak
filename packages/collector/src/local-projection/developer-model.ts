/**
 * Developer model (rhythm, project focus, work-type mix, accrual, and
 * conditional outcomes) projection over local SQLite history.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  OVERVIEW_RANGE_DAYS,
  WIDEST_OVERVIEW_RANGE_DAYS,
  canRateToolOutcomes,
  isOverviewRangeDays,
  type DeveloperModelSnapshot,
  type HourBucket,
  type LineSurvivalStartHourBucket,
  type ProjectFocusEntry,
  type SessionEndReason,
  type ShipStartHourBucket,
  type VerificationRollup,
  type WithUsageCounting,
} from "@seorak/types";
import { checkResult } from "../integrity/receipt.ts";
import type { LocalSessionRow } from "../local-store.ts";
import {
  billable,
  collapseSurvivalBySession,
  mergeModel,
  priceToolCall,
  ratedSurvivalEntries,
  recordSurvival,
  survivalAcc,
  survivalKey,
  type ModelAcc,
  type SurvivalAcc,
} from "./accumulators.ts";
import { LandedCommits, LandedTally, commitsReportedBefore } from "../landed-commits.ts";
import { liveSessionsOn } from "./live.ts";
import { endReasonCounts, lineSurvival } from "./overview-rollups.ts";
import {
  MS_PER_DAY,
  bump,
  dowOf,
  hourOf,
  measuredSessionIdsOn,
  newestFirst,
  ratio,
  residentSessionsOn,
  sessionMetaReader,
  streamEvents,
  type LocalDeveloperModelOptions,
} from "./shared.ts";
import { projectFoldOn } from "../project-fold.ts";
import { recordedBefore } from "../local-readings/record-start.ts";
import { LeftOutUsage, NO_USAGE_SHOWN, countedSum, usageReading } from "../usage-counting.ts";


interface StartRecord {
  at: string;
  workType: string | null;
}

const START_SQL = `
  SELECT payload_json FROM local_event
   WHERE kind = 'session.start' AND at >= ? AND at < ?
   ORDER BY at, local_seq
`;

const SURVIVAL_SQL = `
  SELECT payload_json FROM local_event
   WHERE kind = 'session.linesurvival' AND at >= ? AND at < ?
   ORDER BY at, local_seq
`;

const PORTRAIT_WINDOW_SQL = `
  SELECT payload_json FROM local_event
   WHERE kind IN ('tool.call', 'session.end', 'session.delta')
     AND at >= ? AND at < ?
   ORDER BY at, local_seq
`;

/**
 * buildLocalDeveloperModel  -  the period portrait, derived from local history.
 *
 * A deliberate second implementation of the worker's `buildDeveloperModel`, for
 * the same reason the overview above is one: the collector may not import the
 * worker. The rules that decide a NUMBER are mirrored exactly rather than
 * re-invented, because the two answers have to agree over the same log:
 *
 *   - session cadence counts the EARLIEST `session.start` per session. Claude
 *     Code's hook fires again on resume, clear and compact, so counting rows
 *     would count resumptions and let one session unlock a whole paragraph;
 *   - its project is the one of its NEWEST start, off the session row, so a
 *     session resumed in another repository moves there with all it did;
 *   - the conditional cut is anchored to the session's START hour, never the
 *     survival check's  -  the claim is about when the developer sat down, and the
 *     sweep runs days later on the daemon's own schedule;
 *   - it reads the WIDENED start rows for that anchor, so a check inside the
 *     window whose session started just before it is attributed rather than
 *     silently dropped;
 *   - rates over tool outcomes read only rows whose session can observe BOTH
 *     legs (`canRateToolOutcomes`), while counts read every row;
 *   - the survival split is on the CHECK's own `at`, which is what keeps this
 *     window's headline identical to the one the overview already shows.
 *
 * WHAT IS HONEST-EMPTY. `identity`, `conditional`, and `accrual` are OPTIONAL on
 * the contract and are omitted, never zero-filled, when the window measured
 * nothing to put in them. `accrual` in particular is absent whenever the prior
 * window holds no session start: a quiet fortnight and a window from before
 * capture existed are indistinguishable from the log, so there is no honest
 * baseline to compare against.
 *
 * NO ROW BUDGET AND NO ETAG, matching the rest of this plane. Both exist to
 * protect a hosted read budget that a local sqlite file does not have.
 *
 * PROJECT MERGES are folded as the overview folds them (`project-fold.ts`), so the
 * portrait of a merged project covers the same sessions as its card.
 */

export function buildLocalDeveloperModelOn(
  database: DatabaseSync,
  options: LocalDeveloperModelOptions,
): WithUsageCounting<DeveloperModelSnapshot> {
  const nowMs = options.nowMs ?? Date.now();
  const rangeDays = isOverviewRangeDays(options.rangeDays)
    ? options.rangeDays
    : OVERVIEW_RANGE_DAYS[0];
  const windowStartMs = nowMs - rangeDays * MS_PER_DAY;
  const windowStart = new Date(windowStartMs).toISOString();
  const windowEnd = new Date(nowMs).toISOString();
  const priorStart = new Date(nowMs - 2 * rangeDays * MS_PER_DAY).toISOString();
  const projects = projectFoldOn(database, options.merges);
  const scopeRepoId =
    options.repoId !== undefined && options.repoId !== null && options.repoId !== ""
      ? projects.idOf(options.repoId)
      : null;

  const usage = usageReading(database);
  const leftOut = new LeftOutUsage();
  const meta = sessionMetaReader(database, undefined, projects);

  // ── the widened start scan: one record per session, the earliest ──────────
  const starts = new Map<string, StartRecord>();
  // The portrait is a set of distributions over these rows: rhythm is when they
  // land, and accrual compares two windows of them.
  // A session that measured nothing is an agent process starting, not a person
  // showing up to work, so counting it would put "evening developer" and
  // "Tuesdays are steadiest" on top of whenever something launched an agent.
  // The same set the count uses, from the same builder, for the same reason.
  const measuredSessionIds = measuredSessionIdsOn(database, usage, priorStart, windowEnd);
  for (const event of streamEvents(database, usage, START_SQL, priorStart, windowEnd)) {
    if (event.kind !== "session.start") continue;
    if (!measuredSessionIds.has(event.sessionId)) continue;
    const existing = starts.get(event.sessionId);
    if (existing !== undefined && existing.at <= event.at) continue;
    starts.set(event.sessionId, { at: event.at, workType: event.branchWorkType ?? null });
  }

  function inScope(sessionId: string): boolean {
    return scopeRepoId === null || meta(sessionId).repoId === scopeRepoId;
  }

  const currentStarts = [...starts.entries()].filter(
    ([, record]) => record.at >= windowStart,
  );
  const priorStarts = [...starts.entries()].filter(
    ([, record]) => record.at < windowStart,
  );

  // Focus counts the sessions the project cards do: those whose newest event is in the
  // window, also when they started before it. Newest first, so that is the order of a tie.
  const resident = residentSessionsOn(database, NO_USAGE_SHOWN, priorStart, windowEnd)
    .map(projects.labelled)
    .filter((row) => scopeRepoId === null || row.repoId === scopeRepoId)
    .sort(newestFirst(({ lastEventAt }) => lastEventAt, ({ repoId }) => repoId));
  // A running total from before the window does not say that something was done in it.
  const measuredInWindow = measuredSessionIdsOn(database, usage, windowStart, windowEnd);

  // ── the current window: tools, end reasons, ship ──────────────────────────
  const byTool = new Map<string, { calls: number; sessions: Set<string> }>();
  const byModel = new Map<string, ModelAcc>();
  const verification = new Map<
    VerificationRollup["kind"],
    { runs: number; passed: number }
  >();
  /** The reason of each session's newest end event, by session id. */
  const newestReasons = new Map<string, SessionEndReason>();
  const endReasonsByHour = new Map<number, Map<SessionEndReason, number>>();
  const landedCommits = new LandedCommits(commitsReportedBefore(database, windowStart));
  const landed = new LandedTally();
  const languageCalls = new Map<string, number>();
  let erroredCalls = 0;
  let callsWithResult = 0;

  for (const event of streamEvents(
    database,
    usage,
    PORTRAIT_WINDOW_SQL,
    windowStart,
    windowEnd,
  )) {
    switch (event.kind) {
      case "tool.call": {
        if (!inScope(event.sessionId)) break;
        const tool = byTool.get(event.toolName) ?? {
          calls: 0,
          sessions: new Set<string>(),
        };
        tool.calls += 1;
        tool.sessions.add(event.sessionId);
        byTool.set(event.toolName, tool);

        // A left-out call named the wrong models or none, so it is in no model's row.
        // Everything else about it is in the portrait.
        if (usage.leftOut(event)) {
          leftOut.note(meta(event.sessionId).agent, event.sessionId, event.at);
        }
        const priced = priceToolCall(event, usage);
        for (const [model, used] of priced.byModel) {
          mergeModel(byModel, model, used);
        }
        if (event.fileLanguage !== undefined) {
          bump(languageCalls, event.fileLanguage);
        }

        // COUNTS read every row above. The rate and the verification runs below
        // read only a session whose tool reports BOTH legs of a result, or of a
        // check: one that reports only failures rates 100% and one that reports only
        // successes rates 0%, and both are fabrications wearing a measurement's face.
        const { capabilities } = meta(event.sessionId);
        if (typeof event.errored === "boolean" && canRateToolOutcomes(capabilities)) {
          callsWithResult += 1;
          if (event.errored) erroredCalls += 1;
        }
        const checkPassed = checkResult(event);
        if (
          event.verificationKind !== undefined &&
          checkPassed !== null &&
          capabilities.verification === "both"
        ) {
          const run = verification.get(event.verificationKind) ?? {
            runs: 0,
            passed: 0,
          };
          run.runs += 1;
          if (checkPassed) run.passed += 1;
          verification.set(event.verificationKind, run);
        }
        break;
      }

      case "session.end": {
        if (!inScope(event.sessionId)) break;
        // Only a session that measured work, as the overview and the hosted portrait count.
        if (!measuredSessionIds.has(event.sessionId)) break;
        newestReasons.set(event.sessionId, event.reason);
        const hour = hourOf(event.at);
        let byHour = endReasonsByHour.get(hour);
        if (!byHour) {
          byHour = new Map();
          endReasonsByHour.set(hour, byHour);
        }
        bump(byHour, event.reason);
        break;
      }

      case "session.delta": {
        // Scoped on the delta row's OWN repo, the way the ship rate is scoped
        // hosted-side: a commit stays with the repository it was made in, also
        // when the session moved to another one.
        const added = landedCommits.addedBy(event);
        if (scopeRepoId !== null && projects.idOf(event.repoId) !== scopeRepoId) break;
        landed.add(event, added);
        break;
      }

      default:
        break;
    }
  }

  // ── the widened survival scan, split on the CHECK's own instant ───────────
  //
  // Deduped ONCE over the WIDENED scan and split afterwards, not deduped per
  // window. A re-emitted check supersedes the version it grew from wherever that
  // version landed, so a re-emit inside the current window empties the prior
  // window's leg rather than leaving a superseded copy to be counted there. A later rung
  // is another check: each window counts the furthest one it holds itself, so the current
  // one says what the project card says.
  //
  // A project is asked for after that, by the repository on the check: the lines are in
  // it, and stay there when the session moves to another one, as its commits do.
  const widenedSurvival = survivalAcc();
  for (const event of streamEvents(database, usage, SURVIVAL_SQL, priorStart, windowEnd)) {
    if (event.kind !== "session.linesurvival") continue;
    recordSurvival(widenedSurvival, projects.labelled(event));
  }
  const survivalOf = (isInWindow: (at: string) => boolean): SurvivalAcc => {
    const checks = survivalAcc();
    for (const [key, entry] of widenedSurvival.entries) {
      if (isInWindow(entry.at)) checks.entries.set(key, entry);
    }
    const scoped = survivalAcc();
    for (const entry of collapseSurvivalBySession(checks)) {
      if (scopeRepoId === null || entry.repoId === scopeRepoId) {
        scoped.entries.set(survivalKey(entry), entry);
      }
    }
    return scoped;
  };
  const currentSurvival = survivalOf((at) => at >= windowStart);
  const priorSurvival = survivalOf((at) => at < windowStart);

  // The conditional cut reads the CURRENT window's rated checks only, bucketed
  // by the hour the session started. An entry whose session has no known start
  // is DROPPED rather than pooled: filing work under an hour it may not have
  // happened in is the fabrication this facet exists to avoid.
  const survivalByHour = new Map<number, LineSurvivalStartHourBucket>();
  const ratedSessionsByHour = new Map<number, Set<string>>();
  for (const entry of ratedSurvivalEntries(currentSurvival)) {
    const start = starts.get(entry.sessionId);
    if (start === undefined) continue;
    const hour = hourOf(start.at);
    const bucket = survivalByHour.get(hour) ?? {
      hour,
      linesAuthored: 0,
      linesSurviving: 0,
      commitsChecked: 0,
      sessionsRated: 0,
    };
    bucket.linesAuthored += entry.linesAuthored;
    bucket.linesSurviving += entry.linesSurviving;
    bucket.commitsChecked += entry.commitsChecked;
    survivalByHour.set(hour, bucket);
    const seen = ratedSessionsByHour.get(hour) ?? new Set<string>();
    seen.add(entry.sessionId);
    ratedSessionsByHour.set(hour, seen);
  }
  for (const [hour, seen] of ratedSessionsByHour) {
    const bucket = survivalByHour.get(hour);
    if (bucket) bucket.sessionsRated = seen.size;
  }

  // ── live legs: stuckness belongs to sessions in flight, not to the window ──
  const live = liveSessionsOn(database, nowMs).filter((session) =>
    scopeRepoId === null ? true : projects.idOf(session.repoId) === scopeRepoId,
  );
  const stuckSessionIds = live
    .filter((session) => session.status === "stuck")
    .map((session) => session.sessionId);

  // One reason per session that has ended, so one that went on after it has none.
  const ended = new Set(
    resident.filter((row) => row.endedAt !== null).map((row) => row.sessionId),
  );
  const endReasons = new Map<SessionEndReason, number>();
  for (const [sessionId, reason] of newestReasons) {
    if (ended.has(sessionId)) bump(endReasons, reason);
  }

  const { shipped, determinable: shipDeterminable } = landed.totals();

  const shipByStartHour = new Map<number, ShipStartHourBucket>();
  for (const [sessionId, ship] of landed.shipping()) {
    const start = starts.get(sessionId);
    if (start === undefined) continue;
    const hour = hourOf(start.at);
    const bucket = shipByStartHour.get(hour) ?? { hour, shipped: 0, determinable: 0 };
    bucket.shipped += ship.shipped;
    bucket.determinable += ship.determinable;
    shipByStartHour.set(hour, bucket);
  }

  const lineSurvivalByStartHour = [...survivalByHour.values()].sort(
    (a, b) => a.hour - b.hour,
  );
  const shipHours = [...shipByStartHour.values()].sort((a, b) => a.hour - b.hour);
  const conditional =
    lineSurvivalByStartHour.length > 0 || shipHours.length > 0
      ? {
          ...(lineSurvivalByStartHour.length > 0 ? { lineSurvivalByStartHour } : {}),
          ...(shipHours.length > 0 ? { shipByStartHour: shipHours } : {}),
        }
      : undefined;

  const fileLanguageMix = [...languageCalls.entries()]
    .map(([language, calls]) => ({ language, calls }))
    .sort((a, b) => b.calls - a.calls || (a.language < b.language ? -1 : 1));
  const scopedCurrentStarts = currentStarts.filter(([sessionId]) =>
    inScope(sessionId),
  );
  const branchWorkTypeMix = workTypeMix(scopedCurrentStarts);
  const identity =
    fileLanguageMix.length > 0 || branchWorkTypeMix.length > 0
      ? {
          ...(fileLanguageMix.length > 0 ? { fileLanguageMix } : {}),
          ...(branchWorkTypeMix.length > 0 ? { branchWorkTypeMix } : {}),
        }
      : undefined;

  const scopedPriorStarts = priorStarts.filter(([sessionId]) => inScope(sessionId));
  const startedBefore = new Set(scopedPriorStarts.map(([sessionId]) => sessionId));

  // ── accrual: the same portrait one window earlier ─────────────────────────
  const priorBranchMix = workTypeMix(scopedPriorStarts);
  const accrual =
    // The first part of a period from before the record would read as the whole of it.
    scopedPriorStarts.length === 0 || !recordedBefore(database, priorStart)
      ? undefined
      : {
          sessions: scopedPriorStarts.length,
          hourlyDistribution: hourBuckets(scopedPriorStarts),
          // Also the sessions that went on into this window: they were worked on then too.
          projectFocus: projectFocus(
            resident.filter(
              (row) => row.lastEventAt < windowStart || startedBefore.has(row.sessionId),
            ),
            measuredSessionIds,
          ),
          ...(priorBranchMix.length > 0 ? { branchWorkTypeMix: priorBranchMix } : {}),
          lineSurvival: lineSurvival(priorSurvival),
        };

  return {
    scope: {
      rangeDays,
      // A local plane holds the complete raw record, so no plan narrows it.
      maxRangeDays: WIDEST_OVERVIEW_RANGE_DAYS,
      repoId: scopeRepoId,
      generatedAt: windowEnd,
    },
    focus: {
      projectFocus: projectFocus(
        resident.filter((row) => row.lastEventAt >= windowStart),
        measuredInWindow,
      ),
    },
    outcomes: {
      shipRate: ratio(shipped, shipDeterminable),
      lineSurvival: lineSurvival(currentSurvival),
      stuckness: {
        rate: ratio(stuckSessionIds.length, live.length),
        stuckCount: stuckSessionIds.length,
        inFlight: live.length,
        stuckSessionIds,
      },
      endReasons: endReasonCounts(endReasons),
      shipped,
      shipDeterminable,
    },
    activity: {
      hourlyDistribution: hourBuckets(scopedCurrentStarts),
      endReasonsByHour: [...endReasonsByHour.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([hour, reasons]) => ({ hour, reasons: endReasonCounts(reasons) })),
    },
    tools: {
      byTool: [...byTool.entries()]
        .map(([tool, value]) => ({
          tool,
          calls: value.calls,
          sessions: value.sessions.size,
        }))
        .sort((a, b) => b.calls - a.calls),
      byModel: [...byModel.entries()]
        .map(([model, value]) => ({
          model,
          calls: value.calls,
          tokensTotal: billable(value.tokens),
          costUsd: value.priced ? countedSum(value.costUsd, leftOut.any) : null,
        }))
        .sort((a, b) => b.tokensTotal - a.tokensTotal),
      callStats: {
        errorRate: ratio(erroredCalls, callsWithResult),
        erroredCalls,
        callsWithResult,
      },
      // The pass RATE is stripped by the contract, and the runs still ride the
      // capability gate above: `3 of 3 passed` states the same thing a 100%
      // would, without ever printing a percentage.
      verification: [...verification.entries()]
        .map(([kind, value]) => ({ kind, runs: value.runs, passed: value.passed }))
        .sort((a, b) => b.runs - a.runs),
    },
    ...(identity ? { identity } : {}),
    ...(conditional ? { conditional } : {}),
    ...(accrual ? { accrual } : {}),
    ...leftOut.field(),
  };
}

/** UTC (day-of-week, hour) session-start buckets. The hour is kept rather than
 *  collapsed to a weekday precisely so a reader off UTC can shift it back. */
function hourBuckets(entries: Array<[string, StartRecord]>): HourBucket[] {
  const buckets = new Map<string, HourBucket>();
  for (const [, record] of entries) {
    const dow = dowOf(record.at);
    const hour = hourOf(record.at);
    const key = `${dow}:${hour}`;
    const existing = buckets.get(key);
    if (existing) existing.sessions += 1;
    else buckets.set(key, { dow, hour, sessions: 1 });
  }
  return [...buckets.values()].sort((a, b) => a.dow - b.dow || a.hour - b.hour);
}

/** Session share per repo. `share` is null only when nothing was counted at all,
 *  never a zero-filled slice of an empty window. */
function projectFocus(sessions: LocalSessionRow[], measured: ReadonlySet<string>): ProjectFocusEntry[] {
  const byRepo = new Map<string, { project: string; sessions: number }>();
  for (const { sessionId, repoId, repoLabel } of sessions) {
    if (repoId === "") continue;
    const bucket = byRepo.get(repoId) ?? { project: repoLabel, sessions: 0 };
    if (bucket.project === "") bucket.project = repoLabel;
    if (measured.has(sessionId)) bucket.sessions += 1;
    byRepo.set(repoId, bucket);
  }
  const total = [...byRepo.values()].reduce((sum, value) => sum + value.sessions, 0);
  return [...byRepo.entries()]
    .filter(([, value]) => value.sessions > 0)
    .map(([repoId, value]) => ({
      repoId,
      project: value.project,
      sessions: value.sessions,
      share: total === 0 ? null : value.sessions / total,
    }))
    .sort((a, b) => b.sessions - a.sessions);
}

/** Branch work-type mix. A session whose start declared none is not counted:
 *  git capture may be off or HEAD detached, which is unknown, not "other". */
function workTypeMix(
  entries: Array<[string, StartRecord]>,
): Array<{ workType: string; sessions: number }> {
  const counts = new Map<string, number>();
  for (const [, record] of entries) {
    if (record.workType === null) continue;
    bump(counts, record.workType);
  }
  return [...counts.entries()]
    .map(([workType, sessions]) => ({ workType, sessions }))
    .sort((a, b) => b.sessions - a.sessions || (a.workType < b.workType ? -1 : 1));
}
