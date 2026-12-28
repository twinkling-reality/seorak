/**
 * What one overview fold shares between its passes: the window bounds, the
 * per-session readers, the accumulators and the lookups that key an event.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  type AgentId,
  NON_REPO_PROJECT_ID,
  NON_REPO_PROJECT_LABEL,
  type RepoMomentum,
  type UsagePlace,
} from "@seorak/types";
import { calendarPeriod, dateIn } from "../../day-calendar.ts";
import { LandedCommits, commitsReportedBefore } from "../../landed-commits.ts";
import { IntegrityWindowAccumulator } from "../../local-integrity-projection.ts";
import { MachineWindowAccumulator } from "../../local-machine-projection.ts";
import { loadRepoIdentityLedger, neverRepoIdsIn } from "../../repo-identity.ts";
import {
  emptyTokens,
  newAggregate,
  newPrior,
  type Aggregate,
  type FilesInPlayAcc,
  type PriorAcc,
  type TokenAcc,
} from "../accumulators.ts";
import { liveSessionsOn } from "../live.ts";
import {
  emptySessionPerformanceState,
  foldSessionPerformanceEvent,
  type SessionPerformanceState,
} from "../performance.ts";
import { runningTotalReader, type RunningTotal } from "../running-total.ts";
import {
  KEY_SEP,
  MS_PER_DAY,
  measuredSessionIdsOn,
  residentSessionsOn,
  sessionMetaReader,
  startDeclarationsReader,
  streamEvents,
  type LocalOverviewOptions,
} from "../shared.ts";
import { projectFoldOn } from "../../project-fold.ts";
import { usageReading } from "../../usage-counting.ts";
import { PartialMarks } from "../../usage-partial.ts";

/** Everything the overview folds share, built once before the first event. */
export function overviewFoldContext(
  database: DatabaseSync,
  options: LocalOverviewOptions,
) {
  const nowMs = options.nowMs ?? Date.now();
  const rangeDays = options.rangeDays;
  const period =
    options.period === "calendar"
      ? calendarPeriod(nowMs, rangeDays, options.timeZone ?? "UTC")
      : null;
  const windowStart = period?.start ?? new Date(nowMs - rangeDays * MS_PER_DAY).toISOString();
  const windowEnd = new Date(nowMs).toISOString();
  const priorStart =
    period?.prior.start ?? new Date(nowMs - 2 * rangeDays * MS_PER_DAY).toISOString();
  const priorEnd = period?.prior.end ?? windowStart;
  const runs = options.runs ?? null;
  const counts = (sessionId: string): boolean => runs === null || runs.has(sessionId);
  const dayOf = dateIn(options.timeZone);

  const usage = usageReading(database);
  const startDeclsFor = startDeclarationsReader(database);
  const projects = projectFoldOn(database, options.merges);
  const meta = sessionMetaReader(database, startDeclsFor, projects);
  // Absent option → read the ledger. A ledger that is missing or unusable
  // resolves to an empty set, so the failure mode is showing every directory as
  // its own project (today's behaviour) rather than hiding a real one.
  const neverRepo = options.neverRepoIds ?? neverRepoIdsIn(loadRepoIdentityLedger().ledger);
  const global = newAggregate();
  const repos = new Map<string, Aggregate>();
  const repoLabels = new Map<string, string>();
  const globalPrior = newPrior();
  const repoPrior = new Map<string, PriorAcc>();
  const momentum = new Map<string, RepoMomentum>();
  const momentumHistory = new Map<string, { at: string; active: boolean }[]>();
  const filesInPlay = new Map<string, FilesInPlayAcc>();
  /** In-window `session.tokens` deltas per session  -  see the resident pass. */
  const carrierTokens = new Map<string, TokenAcc>();
  /** Window-accurate measured cost per session (per-call + session carrier). */
  const windowCostBySession = new Map<string, number>();
  /** Sessions with tokens of the window on a model that has no price, or with a call whose
   *  usage could not be read. */
  const partlyPricedSessions = new Set<string>();
  /** Sessions with tokens of the window that have no price and make no other cost a part: they
   *  name no model, or are of an agent whose running total is what counts. */
  const unpricedUsageSessions = new Set<string>();
  /** Reads the window's session.delta rows, each as the commits it adds. */
  const landedCommits = new LandedCommits(commitsReportedBefore(database, windowStart));
  /** When the newest left-out usage of the window was used, for each session that has any.
   *  What such a session cost there is unknown, so `windowCostBySession` does not hold it
   *  once the window is folded. */
  const costLeftOut = new Map<string, string>();
  /** What each row of the answer goes without. */
  const partial = new PartialMarks();
  /** The same of the period before. */
  const priorPartial = new PartialMarks();
  /** Sessions that a left-out snapshot proves to have worked: its amount is wrong, not its existence. */
  const provenByLeftOutSnapshot = new Set<string>();
  /** Sessions with at least one `session.start` inside `[windowStart, windowEnd)`. */
  const inWindowStartCandidates = new Set<string>();
  const machineAcc = new MachineWindowAccumulator();
  const integrityAcc = new IntegrityWindowAccumulator();

  // The live sessions first: `filesInPlay` and the active/stuck counts are about
  // sessions that have not ended, which the projected session rows already know.
  // A session that has waited for the developer longer than the live horizon is on
  // the board only, so it joins `live` in the snapshot and none of these.
  const live = liveSessionsOn(database, nowMs, startDeclsFor)
    .filter((row) => counts(row.sessionId))
    .map(projects.inProject);

  /**
   * Which sessions the window HOLDS  -  read ONCE up front because both the
   * straddling performance scan and the resident pass in `resident.ts` read the exact same
   * rows (`SELECT * FROM local_session ...`).
   *
   * One that went on after `windowEnd`, while this fold was on its way here, is still of
   * the window. One whose newest event is `windowEnd` itself is of none, because the
   * window is half open.
   */
  const residentRows = residentSessionsOn(database, usage, windowStart, windowEnd)
    .filter((row) => counts(row.sessionId))
    .map(projects.labelled);
  /** When the running total of each session last grew in the window. */
  const grewAt = new Map<string, string>();
  const residentSessionIds = new Set(residentRows.map((row) => row.sessionId));
  /** The calls of each session in the window, and what they used as far as it counts and could be read. */
  const callsOfSession = new Map(
    residentRows.map((row) => [row.sessionId, { calls: 0, tokens: emptyTokens(), isPartial: false }]),
  );
  startDeclsFor.prefetch(residentSessionIds);
  const straddlingSessionIds = residentRows
    .filter((row) => row.startedAt < windowStart)
    .map((row) => row.sessionId);

  const perfBySession = new Map<string, SessionPerformanceState>();
  const perfStateFor = (sessionId: string): SessionPerformanceState => {
    let st = perfBySession.get(sessionId);
    if (!st) {
      st = emptySessionPerformanceState();
      perfBySession.set(sessionId, st);
    }
    return st;
  };
  if (straddlingSessionIds.length > 0) {
    for (let i = 0; i < straddlingSessionIds.length; i += 400) {
      const chunk = straddlingSessionIds.slice(i, i + 400);
      const placeholders = chunk.map(() => "?").join(", ");
      const sql = `SELECT payload_json FROM local_event
        WHERE session_id IN (${placeholders})
          AND kind IN ('session.start', 'session.prompt', 'tool.call', 'session.notification', 'session.turn', 'session.compact', 'session.end')
          AND at < ?
        ORDER BY at, local_seq`;
      for (const event of streamEvents(database, usage, sql, ...chunk, windowStart)) {
        foldSessionPerformanceEvent(perfStateFor(event.sessionId), event, usage.leftOut(event));
      }
    }
  }

  /** Window-wide exploration counters, one object so every fold adds to the same four. */
  const explorationTotals = { readCalls: 0, editCalls: 0, priorReadCalls: 0, priorEditCalls: 0 };
  const explorationDaily = new Map<string, { readCalls: number; editCalls: number }>();
  const explorationByRepo = new Map<string, { readCalls: number; editCalls: number }>();
  const priorExplorationByRepo = new Map<string, { readCalls: number; editCalls: number }>();
  const sessionEditCalls = new Map<string, number>();
  const sessionFilesTouched = new Map<string, Set<string>>();

  /**
   * Which sessions MEASURED WORK, across BOTH windows.
   *
   * `usage.totals.sessions` counted every session that opened, and a
   * `session.start` with no `tool.call` between it and its `session.end` is an
   * ordinary shape rather than an anomaly: Claude Desktop spawns short-lived
   * Claude Code processes, and on one machine 93% of a day's sessions had it.
   * A count that includes them answers "how many processes started", which is
   * not the question any surface asks of it, and the Compare delta divides one
   * such count by another.
   *
   * BOTH LEGS of `sessionMeasuredWork` (@seorak/types), which is the rule the
   * worker applies to the same question: `tool_call_count > 0`, OR the carrier
   * priced it. The carrier leg is not optional  -  Codex reports money at SESSION
   * scope, so a carrier-priced session with no tool call is real spend, and
   * dropping it would put `cost.sessionsWithCost` above `usage.totals.sessions`,
   * an invariant a web surface renders as a sentence.
   *
   * Built HERE, before either event loop, because the current window's
   * `session.start` rows are counted as they stream past and a set completed
   * later would arrive after the rows it decides. Bounded below at `priorStart`
   * and NOT above: a session whose start falls in either window has
   * `last_event_at >= priorStart` by construction, while its LAST event can be
   * any later instant  -  including one at or past `windowEnd`  -  so an upper bound
   * would drop live sessions rather than narrow the set. An id neither window
   * ever sees costs a set entry and nothing else.
   */
  const measuredSessionIds = measuredSessionIdsOn(database, usage, priorStart, windowEnd);

  /** Cumulative `session.tokens` reconciliation state, per (window, session). */
  const snapshotApplied = new Map<string, RunningTotal>();
  const totalBefore = runningTotalReader(database, usage);

  function appliedFor(
    sessionId: string,
    boundary: string,
  ): RunningTotal {
    const key = `${boundary}${KEY_SEP}${sessionId}`;
    const hit = snapshotApplied.get(key);
    if (hit) return hit;
    const seeded = totalBefore(sessionId, boundary);
    snapshotApplied.set(key, seeded);
    return seeded;
  }

  /**
   * Map an identity onto the project it counts in: the one it is merged into, and one
   * that was never a git repo onto the single non-repo row.
   *
   * Done HERE, at the one point every event is keyed, so the existing
   * accumulators merge those projects for free  -  sessions, tokens, lines and
   * trends all aggregate through the same code paths a real repo uses. Folding
   * afterwards would mean hand-merging a dozen accumulator shapes and getting
   * one of them subtly wrong.
   */
  function canonicalRepoId(repoId: string): string {
    const project = projects.idOf(repoId);
    return neverRepo.has(project) ? NON_REPO_PROJECT_ID : project;
  }

  /** Where the usage of a session belongs in the marks. */
  function placeOf({ repoId, agent }: { repoId: string; agent: AgentId }): UsagePlace {
    return { agent, ...(repoId === "" ? {} : { repoId: canonicalRepoId(repoId) }) };
  }

  function aggregatesFor(rawRepoId: string, project: string): Aggregate[] {
    if (rawRepoId === "") return [global];
    const repoId = canonicalRepoId(rawRepoId);
    let repo = repos.get(repoId);
    if (!repo) {
      repo = newAggregate();
      repos.set(repoId, repo);
    }
    // The fold's label is fixed. Taking the event's label would name the whole
    // row after whichever stray directory was seen last.
    if (repoId === NON_REPO_PROJECT_ID) repoLabels.set(repoId, NON_REPO_PROJECT_LABEL);
    else if (project !== "") repoLabels.set(repoId, project);
    return [global, repo];
  }

  function priorsFor(rawRepoId: string): PriorAcc[] {
    if (rawRepoId === "") return [globalPrior];
    // Same canonicalisation as the current window, or the delta pills would
    // compare a folded row against an unfolded prior and report a false swing.
    const repoId = canonicalRepoId(rawRepoId);
    let prior = repoPrior.get(repoId);
    if (!prior) {
      prior = newPrior();
      repoPrior.set(repoId, prior);
    }
    return [globalPrior, prior];
  }

  return {
    nowMs,
    rangeDays,
    windowStart,
    windowEnd,
    priorStart,
    priorEnd,
    period,
    counts,
    dayOf,
    database,
    usage,
    startDeclsFor,
    projects,
    meta,
    global,
    repos,
    repoLabels,
    globalPrior,
    repoPrior,
    momentum,
    momentumHistory,
    filesInPlay,
    carrierTokens,
    grewAt,
    windowCostBySession,
    partlyPricedSessions,
    unpricedUsageSessions,
    landedCommits,
    costLeftOut,
    partial,
    priorPartial,
    callsOfSession,
    provenByLeftOutSnapshot,
    inWindowStartCandidates,
    machineAcc,
    integrityAcc,
    live,
    residentRows,
    residentSessionIds,
    perfBySession,
    perfStateFor,
    explorationTotals,
    explorationDaily,
    explorationByRepo,
    priorExplorationByRepo,
    sessionEditCalls,
    sessionFilesTouched,
    measuredSessionIds,
    appliedFor,
    canonicalRepoId,
    aggregatesFor,
    placeOf,
    priorsFor,
  };
}

export type OverviewFoldContext = ReturnType<typeof overviewFoldContext>;
