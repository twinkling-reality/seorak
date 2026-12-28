/**
 * Shared constants, streaming helpers, session metadata readers, and bucket
 * utilities for local SQLite projections.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  resolveCapabilities,
  type AgentId,
  type OverviewSnapshot,
  type UsageCountedSince,
  type WithDayList,
  type WithUsageCounting,
  type PeriodDelta,
  type ProjectMerges,
  type ResolvedSessionCapabilities,
  type SessionCapabilities,
  type SessionEvent,
} from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { asOfWindowEnd, newestOfWindow } from "../local-readings/time.ts";
import {
  DISPLAYABLE_SESSION_SQL,
  MEASURED_SESSION_SQL,
  mapLocalSessionRow,
  type LocalSessionRow,
} from "../local-store.ts";
import { storedTime } from "../local-store/event-time.ts";
import type { ProjectFold } from "../project-fold.ts";
import { NO_USAGE_SHOWN, type UsageReading } from "../usage-counting.ts";


/**
 * THE MANIFEST. Every top-level `OverviewSnapshot` field, classified.
 *
 * This exists because the prose above is a promise, and a promise in a comment
 * rots silently. `test/local-projection-parity.test.ts` reads THIS, not the
 * comment: it walks the keys of a real built snapshot and fails when a field is
 * in neither list, so a field added to the shared contract cannot arrive
 * unclassified. The plane's declared surfaces derive from it too, so the
 * descriptor, the code, and the documentation cannot drift apart.
 *
 * `measured` means local capture backs it. `honest-empty` means the derivation
 * belongs to the worker and this plane emits the contract's documented empty
 * value rather than a zero-filled count.
 */
export const LOCAL_OVERVIEW_MANIFEST = {
  measured: [
    "generatedAt",
    "rangeDays",
    "maxRangeDays",
    "live",
    "usage",
    "codebase",
    "outcomes",
    "activity",
    "tools",
    "machine",
    "integrity",
    "performance",
    "thresholds",
  ],
  honestEmpty: [
    // Usage headroom rides `agent.quota`; no reading is derived locally yet.
    "usageAllowances",
    // OPTIONAL and absent: absent means unknown on this contract, and this
    // plane evaluates no watch applicability. Present in neither the built
    // snapshot nor the measured list, which is why the parity test checks the
    // type's own key set rather than only the object's.
    "notificationAvailability",
  ],
} as const;

/**
 * Nested fields the manifest classifies below the top level, because their
 * PARENT is measured but they individually are not. The parity test asserts
 * each one still holds its documented empty value, so "we left this out" stays
 * a decision under test rather than a regression nobody notices.
 */
export const LOCAL_OVERVIEW_HONEST_EMPTY_FIELDS = [
  // A repo temperature needs the repo's own trailing baseline. `quiet` is the
  // one verdict a single snapshot answers on its own.
  "usage.portfolio.repos[].baseline",
] as const;

export const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** Composite map keys join on NUL, which no agent, model, day, or id contains. */
export const KEY_SEP = "\u0000";
/**
 * Top-N caps mirroring the worker's bounded aggregate rows.
 *
 * They said that and did not do it: all five were 40, against the worker's
 * 20/12/20/50/24, so the same events produced a different NUMBER OF ROWS on the
 * two planes. `FilesInPlay.files` names the cap in the contract itself ("Hottest-
 * first, capped server-side; `distinctFiles` is the uncapped count"), and the
 * caps are what a surface actually renders: `FilesPanel.tsx` draws the whole
 * array it is handed as a treemap on the stated grounds that then "every touched
 * file is on the map (no cap, no residue)", and `LiveWidgets.tsx` puts the rows
 * past its own top-4 into a tail whose LABEL count is real. So a truncation the
 * two planes disagree about is a different picture, not a different budget.
 *
 * The worker's numbers are the shipped contract and are therefore the ones that
 * are right here; whether 12 directories is the correct cap for either plane is
 * a product decision with its own justification to write. Each is pinned against
 * its worker counterpart in `local-projection-parity.test.ts`, because this
 * gate is private and does not travel with the package.
 */
/** `FILE_HEAT_LIMIT`, worker/src/eventlog/codebase.ts. */
export const FILE_HEAT_LIMIT = 20;
/** `DIR_HEAT_LIMIT`, worker/src/eventlog/codebase.ts. */
export const DIR_HEAT_LIMIT = 12;
/** `FILE_REWORK_LIMIT`, worker/src/eventlog/codebase.ts. */
export const REWORK_LIMIT = 20;
/** `FILES_IN_PLAY_LIMIT`, worker/src/eventlog/codebase.ts  -  deliberately the
 *  LOOSEST of the five, because this list is a drill meant to be complete. */
export const FILES_IN_PLAY_LIMIT = 50;
/** `SESSION_OUTCOME_CAP`, worker/src/overview.ts. */
export const OUTCOME_ROW_LIMIT = 24;

export interface LocalReadOptions {
  directory?: string;
  nowMs?: number;
}

export interface LocalProjectReadOptions extends LocalReadOptions {
  /** The merges of the owner to fold projects by. Absent folds none, as every private read
   *  needs it. */
  merges?: ProjectMerges;
}

export interface LocalOverviewOptions extends LocalProjectReadOptions {
  rangeDays: number;
  /**
   * Identities that were never a git repo, folded onto `NON_REPO_PROJECT_ID`.
   * Injected so this projection stays a pure function of (database, options)
   * and the classifier can be tested without a ledger on disk. Omitted means
   * READ THE LEDGER; an explicitly empty set means fold nothing.
   */
  neverRepoIds?: ReadonlySet<string>;
  /**
   * repoIds the owner archived. Stamped onto the rollup rather than dropped, so
   * Settings can still name the project it is offering to restore.
   */
  archivedRepoIds?: ReadonlySet<string>;
  /** The only sessions to count, for a reader that is limited to dates. Null or absent
   *  counts them all. */
  runs?: ReadonlySet<string> | null;
  /** The zone to cut the days in, as `zoneNamed` names it. Absent cuts them at midnight UTC,
   *  and lists none. */
  timeZone?: string;
  period?: "calendar";
}

export interface LocalPeriodTokens {
  inputTokens: number;
  outputTokens: number;
}

export interface LocalOverviewProjection {
  snapshot: WithDayList<WithUsageCounting<OverviewSnapshot>>;
  periodTokens: LocalPeriodTokens | null;
  periodTokensByRepo: Map<string, LocalPeriodTokens | null>;
  /** What was left out of each repository, by its canonical id. The entry of the whole
   *  answer is on the snapshot, and says when other repositories were worked in. */
  usageCountedSinceByRepo: Map<string, UsageCountedSince[]>;
}

export interface LocalSessionPageOptions extends LocalProjectReadOptions {
  cursor?: string | null;
  limit?: number;
  /** One project, with everything that is merged into it. */
  repoId?: string | null;
  accountRef?: string | null;
}

export interface LocalDeveloperModelOptions extends LocalProjectReadOptions {
  rangeDays: number;
  /** null or absent takes every repo; a value slices to one project. */
  repoId?: string | null;
}

/** The earliest `session.start` seen for a session, plus what it declared. */

/* -------------------------------------------------------------------------- */
/* Event streaming                                                            */
/* -------------------------------------------------------------------------- */

const ISO_FAST_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function isFiniteNonNeg(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Whether every entry names its model and counts its tokens, as the folds price it. */
function hasReadableModels(models: unknown): boolean {
  if (!Array.isArray(models)) return false;
  for (const entry of models) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof entry.model !== "string" ||
      !isFiniteNonNeg(entry.inputTokens) ||
      !isFiniteNonNeg(entry.outputTokens) ||
      !isFiniteNonNeg(entry.cacheReadTokens) ||
      !isFiniteNonNeg(entry.cacheWriteTokens) ||
      !isFiniteNonNeg(entry.cacheWrite1hTokens ?? 0)
    ) {
      return false;
    }
  }
  return true;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isObjectList = (value: unknown): boolean => Array.isArray(value) && value.every(isObject);

/**
 * Fast structural reader for rows already validated by `parseSessionEvent` on
 * ingest (`appendLocalEvents`) and checked by SQLite `CHECK (json_valid(...))`.
 *
 * Avoids running the 16-branch strict Zod `discriminatedUnion` over hundreds of
 * thousands of stored rows during 7d/30d/90d window projections, while falling
 * back to `parseSessionEvent` for `session.integrity` (tiny row count, carries
 * Zod `.default(0)` fields) and for any row that fails a fast structural check
 * so corrupt/unusual rows behave identically to full Zod validation.
 *
 * The event comes back with its time in the stored spelling, because the payload
 * keeps it as given and every fold compares, buckets and slices it as text. Its
 * usage is what the caller's reading lets it show.
 */
export function parseStoredEvent(rawPayload: unknown, usage: UsageReading): SessionEvent | null {
  const event = readStoredEvent(rawPayload);
  return event === null ? null : usage.read(event);
}

function readStoredEvent(rawPayload: unknown): SessionEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(rawPayload));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const kind = obj.kind;
  if (
    typeof kind !== "string" ||
    typeof obj.eventId !== "string" ||
    obj.eventId.length === 0 ||
    typeof obj.sessionId !== "string" ||
    obj.sessionId.length === 0 ||
    typeof obj.at !== "string" ||
    !ISO_FAST_PREFIX.test(obj.at)
  ) {
    return parseSessionEvent(parsed);
  }
  obj.at = storedTime(obj.at);

  switch (kind) {
    case "tool.call":
      if (
        typeof obj.toolName === "string" &&
        obj.toolName.length > 0 &&
        (obj.models === undefined || hasReadableModels(obj.models))
      ) {
        return obj as unknown as SessionEvent;
      }
      return parseSessionEvent(parsed);
    case "session.start":
      if (
        typeof obj.repoId === "string" &&
        typeof obj.repoLabel === "string" &&
        typeof obj.agent === "string" &&
        obj.agent.length > 0
      ) {
        return obj as unknown as SessionEvent;
      }
      return parseSessionEvent(parsed);
    case "session.end":
      if (typeof obj.reason === "string" && obj.reason.length > 0) {
        return obj as unknown as SessionEvent;
      }
      return parseSessionEvent(parsed);
    case "session.tokens":
      if (hasReadableModels(obj.models)) {
        return obj as unknown as SessionEvent;
      }
      return parseSessionEvent(parsed);
    case "session.delta":
      if (typeof obj.repoId === "string" && isFiniteNonNeg(obj.commitsSinceStart)) {
        return obj as unknown as SessionEvent;
      }
      return parseSessionEvent(parsed);
    case "session.linesurvival":
      if (
        typeof obj.repoId === "string" &&
        typeof obj.rung === "string" &&
        Array.isArray(obj.commits)
      ) {
        return obj as unknown as SessionEvent;
      }
      return parseSessionEvent(parsed);
    case "session.prompt":
    case "session.turn":
    case "session.compact":
    case "session.notification":
    case "session.permission":
    case "git.momentum":
    case "machine.command":
    case "agent.quota":
      return obj as unknown as SessionEvent;
    case "machine.load":
      if (
        typeof obj.bucket === "string" &&
        isObject(obj.hardware) &&
        isObjectList(obj.byProject) &&
        isObjectList(obj.byAgent) &&
        isObjectList(obj.saturationWindows)
      ) {
        return obj as unknown as SessionEvent;
      }
      return parseSessionEvent(parsed);
    case "session.integrity":
    default:
      return parseSessionEvent(parsed);
  }
}

/**
 * Stream matching rows rather than materializing them.
 *
 * A 90-day window over a permanent local history is the case that matters:
 * `.all()` would hold every payload in memory at once, and this database only
 * grows. `StatementSync.iterate` has been available since Node 22.13, below
 * this package's declared 22.18 engine floor, but the pinned `@types/node`
 * predates it  -  hence the narrow cast rather than a runtime fallback for a
 * platform the package does not support.
 */
export function streamRows(
  database: DatabaseSync,
  sql: string,
  ...params: Array<string | number>
): Iterable<{ payload_json?: unknown }> {
  const statement = database.prepare(sql) as unknown as {
    iterate(...values: Array<string | number>): Iterable<{ payload_json?: unknown }>;
  };
  return statement.iterate(...params);
}

export function* streamEvents(
  database: DatabaseSync,
  usage: UsageReading,
  sql: string,
  ...params: Array<string | number>
): Generator<SessionEvent> {
  for (const row of streamRows(database, sql, ...params)) {
    const event = parseStoredEvent(row.payload_json, usage);
    if (event !== null) yield event;
  }
}

export const WINDOW_SQL = `
  SELECT payload_json FROM local_event
   WHERE at >= ? AND at < ?
   ORDER BY at, local_seq
`;

/** Prior-window overview leg: reads only the three kinds the prior loop consumes. */
export const PRIOR_WINDOW_SQL = `
  SELECT payload_json FROM local_event
   WHERE kind IN ('session.start', 'tool.call', 'session.tokens')
     AND at >= ? AND at < ?
   ORDER BY at, local_seq
`;

/** Current-window overview leg: skips machine rows that `MACHINE_SQL` scans separately. */
export const CURRENT_WINDOW_SQL = `
  SELECT payload_json FROM local_event
   WHERE kind NOT IN ('machine.load', 'machine.command')
     AND at >= ? AND at < ?
   ORDER BY at, local_seq
`;

/** The machine observer's rows from the window's first hour on. A load row
 *  belongs to the window by its hour, so the row stored for it can sit just
 *  before the window's first instant; the worker binds the same hour key. */
export const MACHINE_SQL = `
  SELECT payload_json FROM local_event
   WHERE kind IN ('machine.load', 'machine.command') AND at >= ? AND at < ?
   ORDER BY at, local_seq
`;

/** The carrier rows alone, for the measured-session set below. Read separately
 *  from `WINDOW_SQL` because that set must be COMPLETE before the first
 *  `session.start` is counted, and the carrier only reaches `carrierTokens`
 *  partway through the window loop that does the counting. */
export const TOKENS_SQL = `
  SELECT payload_json FROM local_event
   WHERE kind = 'session.tokens' AND at >= ? AND at < ?
   ORDER BY at, local_seq
`;

/**
 * The sessions in `[priorStart, windowEnd)` that MEASURED something.
 *
 * BOTH LEGS of `sessionMeasuredWork` (@seorak/types), which is the rule the
 * worker applies to the same question: `tool_call_count > 0`, OR the carrier
 * priced it. The carrier leg is not optional, because Codex reports money at
 * SESSION scope, so a carrier-priced session with no tool call is real spend.
 *
 * ONE builder, read by both the overview and the developer model, because the
 * two answer the same question about the same sessions and a second copy of the
 * rule is how the engines drifted apart the first time. The portrait needs it as
 * much as the count does: rhythm, focus and accrual are all distributions over
 * `session.start` rows, so a portrait built without this reads out when an agent
 * process launched rather than when the developer worked.
 *
 * Bounded below at `priorStart` and NOT above: a session whose start falls in
 * either window has `last_event_at >= priorStart` by construction, while its
 * LAST event can be any later instant, so an upper bound would drop live
 * sessions rather than narrow the set. An id neither window sees costs a set
 * entry and nothing else.
 */
export function measuredSessionIdsOn(
  database: DatabaseSync,
  usage: UsageReading,
  priorStart: string,
  windowEnd: string,
): Set<string> {
  const ids = new Set(
    (
      database
        .prepare(
          `SELECT session_id FROM local_session
            WHERE last_event_at >= ? AND ${MEASURED_SESSION_SQL}`,
        )
        .all(priorStart) as Array<Record<string, unknown>>
    ).map((raw) => String(raw.session_id)),
  );
  for (const event of streamEvents(database, usage, TOKENS_SQL, priorStart, windowEnd)) {
    if (event.kind !== "session.tokens") continue;
    // A carrier snapshot reporting nothing is not a measurement. Tested on the
    // cumulative figures rather than the row's mere existence, so this set and
    // the resident pass's `carried !== undefined` agree about the same session:
    // a session-costed tool that emitted an empty snapshot would otherwise be
    // counted in `sessionsDelta` and not in the headline beside it.
    // The snapshot as stored decides: a wrong amount still proves that work was done.
    if (usage.carriedUsage(event)) ids.add(event.sessionId);
  }
  return ids;
}

/** Sorts by time, the newest first, and what has the same time by its id, as the worker does. */
export function newestFirst<T>(at: (row: T) => string, id: (row: T) => string) {
  return (a: T, b: T): number =>
    at(a) !== at(b) ? (at(a) < at(b) ? 1 : -1) : id(a) === id(b) ? 0 : id(a) < id(b) ? -1 : 1;
}

/** The sessions whose newest event is in the window: those the project cards count and,
 *  of them, the measured ones the project focus does. */
export function residentSessionsOn(
  database: DatabaseSync,
  usage: UsageReading,
  windowStart: string,
  windowEnd: string,
): LocalSessionRow[] {
  return database
    .prepare(
      `SELECT * FROM local_session
        WHERE last_event_at >= ? AND last_event_at <= ? AND last_event_at <> ?
          AND ${DISPLAYABLE_SESSION_SQL}`,
    )
    .all(windowStart, newestOfWindow(windowEnd), windowEnd)
    .flatMap(
      (raw) =>
        asOfWindowEnd(mapLocalSessionRow(raw as Record<string, unknown>, usage), windowEnd) ?? [],
    );
}

/* -------------------------------------------------------------------------- */
/* Session metadata                                                            */
/* -------------------------------------------------------------------------- */

export interface SessionMeta {
  agent: AgentId;
  repoId: string;
  project: string;
  /** The registry-resolved contract the aggregates gate on. */
  capabilities: ResolvedSessionCapabilities;
  /** What the adapter actually DECLARED, or undefined when it declared nothing.
   *  `sessionToSummary` distinguishes the two: absent is unknown, and resolving
   *  it to the registry default before handing it over would turn "we do not
   *  know" into a claim. */
  declaredCapabilities: SessionCapabilities | undefined;
  startedAt: string | null;
  endedAt: string | null;
}

/** Memoized `sessionId -> meta`. The agent and repo come from the projected
 *  session row; the declared capability set only exists on the `session.start`
 *  payload, so it is read from the raw log and resolved through the shared
 *  registry exactly as the worker resolves a stored row. */
/**
 * What the adapter DECLARED at `session.start`, cached per session.
 *
 * Split out of `sessionMetaReader` because three of that reader's callers want
 * only this field, and the full reader charges them a `local_session` lookup to
 * reach a value that does not come from `local_session` at all. On the live
 * board and the session page the row is ALREADY IN HAND: both select it with
 * `SELECT *` and then re-read it once per session anyway.
 *
 * Measured on the author's 345,764-row history on 2026-09-09. The figure that
 * is realised on a request is the SESSION PAGE: a 200-row page went from 5.7 ms
 * to 4.4 ms median. The live board's own saving is smaller than it looks,
 * because `liveSessionsOn`'s horizon is 30 minutes of silence and on this
 * machine that holds four sessions, so the board answers in well under a
 * millisecond either way. The scaling figure, over the 1,003 unended sessions of
 * a 90-day horizon, is 12.3 ms for the three-statement fan-out against 8.0 ms
 * for the two-statement one: a third of the work was re-reading rows the caller
 * was already holding, and that third is what grows with density.
 *
 * The cache is probed with `has` rather than `get`, because `undefined` is a
 * real answer here and means "declared nothing", and treating it as a miss would
 * re-run the scan for that session every time. It is not a hot path today: every
 * displayable session on this machine has a `session.start`, so the undefined
 * branch is currently unreachable from all three callers. The probe is there so
 * a history that has lost start rows degrades to one scan per session rather
 * than one per lookup.
 */
export interface StartDeclarations {
  capabilities?: SessionCapabilities;
  parentSessionId?: string;
  rootSessionId?: string;
  depth?: number;
}

export interface StartDeclarationsReader {
  (sessionId: string): StartDeclarations | undefined;
  prefetch(sessionIds: Iterable<string>): void;
}

function extractStartDeclarations(rawPayload: unknown): StartDeclarations | undefined {
  const declared = parseStoredEvent(rawPayload, NO_USAGE_SHOWN);
  if (declared === null || declared.kind !== "session.start") return undefined;
  return {
    ...(declared.capabilities !== undefined
      ? { capabilities: declared.capabilities }
      : {}),
    ...(declared.parentSessionId !== undefined
      ? { parentSessionId: declared.parentSessionId }
      : {}),
    ...(declared.rootSessionId !== undefined
      ? { rootSessionId: declared.rootSessionId }
      : {}),
    ...(declared.depth !== undefined ? { depth: declared.depth } : {}),
  };
}

export function startDeclarationsReader(
  database: DatabaseSync,
): StartDeclarationsReader {
  const cache = new Map<string, StartDeclarations | undefined>();
  const startRow = database.prepare(
    "SELECT payload_json FROM local_event WHERE session_id = ? AND kind = 'session.start' ORDER BY local_seq LIMIT 1",
  );
  const reader = ((sessionId: string): StartDeclarations | undefined => {
    if (cache.has(sessionId)) return cache.get(sessionId);
    const startPayload = startRow.get(sessionId) as
      | { payload_json?: unknown }
      | undefined;
    const result =
      startPayload !== undefined
        ? extractStartDeclarations(startPayload.payload_json)
        : undefined;
    cache.set(sessionId, result);
    return result;
  }) as StartDeclarationsReader;

  reader.prefetch = (sessionIds: Iterable<string>): void => {
    const missing: string[] = [];
    for (const id of sessionIds) {
      if (!cache.has(id)) {
        cache.set(id, undefined);
        missing.push(id);
      }
    }
    if (missing.length === 0) return;
    for (let i = 0; i < missing.length; i += 400) {
      const chunk = missing.slice(i, i + 400);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = database
        .prepare(
          `SELECT session_id, payload_json FROM local_event
            WHERE session_id IN (${placeholders}) AND kind = 'session.start'
            ORDER BY session_id, local_seq ASC`,
        )
        .all(...chunk) as Array<{ session_id?: unknown; payload_json?: unknown }>;
      const seen = new Set<string>();
      for (const row of rows) {
        const sid = String(row.session_id);
        if (seen.has(sid)) continue;
        seen.add(sid);
        cache.set(sid, extractStartDeclarations(row.payload_json));
      }
    }
  };

  return reader;
}

export function declaredCapabilitiesReader(
  database: DatabaseSync,
  sharedStartDecls?: StartDeclarationsReader,
): (sessionId: string) => SessionCapabilities | undefined {
  const declsFor = sharedStartDecls ?? startDeclarationsReader(database);
  return (sessionId: string): SessionCapabilities | undefined =>
    declsFor(sessionId)?.capabilities;
}

export function sessionMetaReader(
  database: DatabaseSync,
  sharedStartDecls?: StartDeclarationsReader,
  projects?: ProjectFold,
): (sessionId: string) => SessionMeta {
  const cache = new Map<string, SessionMeta>();
  const sessionRow = database.prepare(
    "SELECT agent, repo_id, repo_label, started_at, ended_at FROM local_session WHERE session_id = ?",
  );
  // Reuse the caller's startDeclarationsReader when provided so overview,
  // liveSessionsOn, and meta never run duplicate session.start lookups.
  const declaredFor = declaredCapabilitiesReader(database, sharedStartDecls);
  return (sessionId: string): SessionMeta => {
    const hit = cache.get(sessionId);
    if (hit) return hit;
    const row = sessionRow.get(sessionId) as Record<string, unknown> | undefined;
    const agent = typeof row?.agent === "string" ? row.agent : "unknown";
    const declaredCapabilities = declaredFor(sessionId);
    const stored: SessionMeta = {
      agent,
      repoId: typeof row?.repo_id === "string" ? row.repo_id : "",
      project: typeof row?.repo_label === "string" ? row.repo_label : "",
      capabilities: resolveCapabilities(agent, declaredCapabilities),
      declaredCapabilities,
      startedAt: typeof row?.started_at === "string" ? row.started_at : null,
      endedAt: typeof row?.ended_at === "string" ? row.ended_at : null,
    };
    const meta = projects?.inProject(stored) ?? stored;
    cache.set(sessionId, meta);
    return meta;
  };
}

/**
 * One session's resolved reporting contract, for callers outside this module.
 *
 * The intervention engine needs it to answer "can this agent supply the evidence
 * this signal is built on?", and it must get the SAME answer the projections do
 *  -  what the adapter declared, resolved through the shared registry  -  rather
 * than resolving the agent's default and quietly ignoring the declaration.
 */
export function localSessionCapabilities(
  database: DatabaseSync,
  sessionId: string,
): ResolvedSessionCapabilities {
  return sessionMetaReader(database)(sessionId).capabilities;
}

/* -------------------------------------------------------------------------- */
/* Small derivations                                                           */
/* -------------------------------------------------------------------------- */

export function hourOf(at: string): number {
  return Number(at.slice(11, 13));
}

export function dowOf(at: string): number {
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) ? new Date(parsed).getUTCDay() : 0;
}

export function bump<K>(map: Map<K, number>, key: K, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by);
}


export function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

export function periodDelta(current: number, previous: number | null): PeriodDelta {
  return { current, previous };
}

