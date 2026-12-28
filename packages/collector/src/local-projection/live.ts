/**
 * Live session board, bounded session page, single-session summary, and
 * in-window active file touch helpers over local SQLite history.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  ABANDONED_THRESHOLD_MS,
  IDLE_THRESHOLD_MS,
  SESSION_PAGE_DEFAULT_LIMIT,
  SESSION_PAGE_MAX_LIMIT,
  STUCK_THRESHOLD_MS,
  WAITING_ABANDONED_THRESHOLD_MS,
  partialField,
  sessionToSummary,
  type AccountRef,
  type SessionCapabilities,
  type SessionState,
  type SessionStatus,
  type SessionSummary,
  type SessionPage,
  type UsageCountedSince,
  type UsagePartial,
  type WithUsageCounting,
} from "@seorak/types";
import { withReadSnapshot } from "../local-readings/history.ts";
import {
  DISPLAYABLE_SESSION_SQL,
  listLocalSessionPageOn,
  mapLocalSessionRow,
  openLocalHistory,
  readLocalSessionAccountsIn,
  type LocalSessionRow,
} from "../local-store.ts";
import {
  parseStoredEvent,
  startDeclarationsReader,
  streamEvents,
  type LocalProjectReadOptions,
  type StartDeclarations,
  type StartDeclarationsReader,
} from "./shared.ts";
import { projectFoldOn } from "../project-fold.ts";
import { LeftOutUsage, NO_USAGE_SHOWN, usageReading } from "../usage-counting.ts";


/* -------------------------------------------------------------------------- */
/* Live board and session pages                                                */
/* -------------------------------------------------------------------------- */

/**
 * Silence thresholds, not judgements. Past ABANDONED a session is not live at
 * all (session.ts)  -  the hosted cron reaps it to "ended", and reading a
 * months-old row as permanently "stuck" would leave it accusing an agent of
 * being wedged. Codex matters most here: it writes no end record, ever.
 */
export function statusFromSilence(
  endedAt: string | null,
  lastEventAt: string,
  nowMs: number,
): SessionStatus {
  const silenceMs = nowMs - Date.parse(lastEventAt);
  if (endedAt !== null || silenceMs >= ABANDONED_THRESHOLD_MS) return "ended";
  if (silenceMs >= STUCK_THRESHOLD_MS) return "stuck";
  if (silenceMs >= IDLE_THRESHOLD_MS) return "idle";
  return "active";
}

/**
 * The status the live board, the session list and the session page show. A session
 * that waits for the developer (`needs-you`, which no session with an end reads) is
 * not dead when it falls silent: it reads `stuck` until
 * `WAITING_ABANDONED_THRESHOLD_MS`. Whatever counts work reads `statusFromSilence`,
 * which closes it like any other session.
 */
function boardStatus(row: LocalSessionRow, nowMs: number): SessionStatus {
  const status = statusFromSilence(row.endedAt, row.lastEventAt, nowMs);
  const waits =
    row.status === "needs-you" &&
    nowMs - Date.parse(row.lastEventAt) < WAITING_ABANDONED_THRESHOLD_MS;
  return status === "ended" && waits ? "stuck" : status;
}

/**
 * Project a local session row into the SHARED view-model.
 *
 * `sessionToSummary` is the publish-safe projection the worker already uses
 * (types/src/projections.ts). Reaching for it rather than hand-rolling the same
 * arithmetic is what keeps Free and Pro reporting the same elapsed span, the
 * same burn rate, and  -  the one that matters  -  the same honest-null cost: an
 * agent that cannot price its work reads null here, never a fabricated $0.
 *
 * `modelTokens` is deliberately not supplied. `local_session.cost_usd` already
 * carries the collector's own priced figure (including the Codex
 * `session.tokens` carrier), and re-deriving a per-model breakdown would mean
 * scanning every event of every listed session. Only a session that was stored
 * with a model without a price is priced anew (`usage-counting.ts`); one stored
 * at a price that was corrected since keeps it. The window aggregates in this
 * module DO reprice from `models[]`.
 */
export function localSessionRowToSummary(
  row: LocalSessionRow,
  nowMs: number,
  currentTool: string | null,
  capabilities?: SessionCapabilities,
  startLineage?: {
    parentSessionId?: string;
    rootSessionId?: string;
    depth?: number;
  },
  accountRef?: AccountRef,
): WithUsageCounting<SessionSummary> {
  const parentSessionId =
    startLineage?.parentSessionId ?? (row.parentSessionId ?? undefined);
  const rootSessionId =
    startLineage?.rootSessionId ?? (row.rootSessionId ?? undefined);
  const depth = startLineage?.depth ?? row.depth;
  // The dollars of a row hold those of its running total, so above 0 they are measured
  // also for an agent whose calls bring none.
  const costScope = (row.costUsd ?? 0) > 0 ? { costScope: "call" as const } : {};
  const state: SessionState = {
    sessionId: row.sessionId,
    startedAt: row.startedAt,
    lastEventAt: row.lastEventAt,
    ...(row.endedAt !== null ? { endedAt: row.endedAt } : {}),
    repoId: row.repoId,
    repoLabel: row.repoLabel,
    agent: row.agent,
    ...(capabilities ? { capabilities: { ...capabilities, ...costScope } } : {}),
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    ...(rootSessionId !== undefined ? { rootSessionId } : {}),
    ...(depth !== undefined ? { depth } : {}),
    toolCallCount: row.toolCallCount,
    totalInputTokens: row.inputTokens,
    totalOutputTokens: row.outputTokens,
    totalCacheReadTokens: row.cacheReadTokens,
    totalCacheWriteTokens: row.cacheWriteTokens,
    totalCostUsd: row.costUsd ?? 0,
    ...(currentTool !== null ? { currentTool } : {}),
    ...(row.status === "needs-you" ? { awaitingInput: true } : {}),
    status: statusFromSilence(row.endedAt, row.lastEventAt, nowMs),
  };
  const summary = sessionToSummary(state);
  const partial = capabilities?.cost === "none" ? withoutPrices(row.partial) : row.partial;
  const withCost = {
    ...(row.costUsd !== null ? summary : { ...summary, costUsd: null, burnRateUsdPerMin: null }),
    ...partialField(partial),
    ...(row.usageCountedSince !== undefined
      ? { usageCountedSince: row.usageCountedSince }
      : {}),
  };
  return accountRef !== undefined ? { ...withCost, accountRef } : withCost;
}

/** The mark for an agent that states no cost, from which no price can be missing. */
function withoutPrices(partial: UsagePartial | undefined): UsagePartial | undefined {
  if (partial === undefined) return undefined;
  const { unpricedTokens: _unpricedTokens, ...rest } = partial;
  return Object.keys(rest).length === 0 ? undefined : rest;
}

/** One stored session as the live board, the session list and the session page show it. */
export function boardSummary(
  row: LocalSessionRow,
  nowMs: number,
  currentTool: string | null,
  decls?: StartDeclarations,
  accountRef?: AccountRef,
): WithUsageCounting<SessionSummary> {
  return {
    ...localSessionRowToSummary(row, nowMs, currentTool, decls?.capabilities, decls, accountRef),
    status: boardStatus(row, nowMs),
  };
}

export function currentToolFor(
  database: DatabaseSync,
  sessionId: string,
): string | null {
  const row = database
    .prepare(
      `SELECT payload_json FROM local_event
        WHERE session_id = ? AND kind = 'tool.call'
        ORDER BY local_seq DESC LIMIT 1`,
    )
    .get(sessionId) as { payload_json?: unknown } | undefined;
  if (row === undefined) return null;
  const event = parseStoredEvent(row.payload_json, NO_USAGE_SHOWN);
  return event !== null && event.kind === "tool.call" ? event.toolName : null;
}

/**
 * Raised instead of truncating the live board.
 *
 * Mirrors the worker's `SessionMaterializationTooLargeError` and the local
 * outcome refusal: a partial board is a wrong answer wearing a right one's
 * shape, and this product's rule is honest-empty or honest-refusal, never a
 * silent subset. The caller renders the refusal; it does not get half a board.
 */
export class LocalLiveMaterializationTooLargeError extends Error {
  // Assigned in the body, not as constructor PARAMETER PROPERTIES, for the
  // reason spelled out on LocalSessionOutcomeTooLargeError: the collector runs
  // under `node --experimental-strip-types`, which erases annotations without
  // evaluating them and rejects that form at runtime. `tsc --noEmit` and vitest
  // both transpile, so both pass; only spawning the real daemon catches it.
  readonly projectedRows: number;
  readonly rowBudget: number;

  constructor(projectedRows: number, rowBudget: number) {
    super(
      `live board holds ${projectedRows} sessions, over the ${rowBudget} materialization budget`,
    );
    this.name = "LocalLiveMaterializationTooLargeError";
    this.projectedRows = projectedRows;
    this.rowBudget = rowBudget;
  }
}

/** Which sessions a list holds: the end of its SQL, and the times that SQL binds. */
export interface SessionList {
  sqlTail: string;
  horizons: string[];
}

/** The instant `silenceMs` ago, spelled as the stored times are. */
function horizon(nowMs: number, silenceMs: number): string {
  return new Date(nowMs - silenceMs).toISOString();
}

function liveList(nowMs: number): SessionList {
  return {
    sqlTail: `FROM local_session
        WHERE ended_at IS NULL AND last_event_at > ?
          AND ${DISPLAYABLE_SESSION_SQL}`,
    horizons: [horizon(nowMs, ABANDONED_THRESHOLD_MS)],
  };
}

/** The sessions that only wait for the developer; see `waitingSessionsOn`. */
export function waitingList(nowMs: number): SessionList {
  return {
    sqlTail: `FROM local_session
        WHERE ended_at IS NULL AND awaiting_input = 1
          AND last_event_at <= ? AND last_event_at > ?
          AND ${DISPLAYABLE_SESSION_SQL}`,
    horizons: [
      horizon(nowMs, ABANDONED_THRESHOLD_MS),
      horizon(nowMs, WAITING_ABANDONED_THRESHOLD_MS),
    ],
  };
}

/**
 * Sessions that have not ended AND are still inside the live horizon. A session
 * silent past `ABANDONED_THRESHOLD_MS` is not live (session.ts), so leaving it
 * on the board would show a dead session as in flight forever.
 */
export function liveSessionsOn(
  database: DatabaseSync,
  nowMs: number,
  sharedStartDecls?: StartDeclarationsReader,
): Array<WithUsageCounting<SessionSummary>> {
  return summariesOn(database, nowMs, liveList(nowMs), sharedStartDecls);
}

/**
 * The sessions the live board shows after those: they fell silent at a prompt longer
 * ago than the live horizon, and still wait for the developer. They do no work, so
 * nothing that counts it may read them. No session is in both lists, and each here is
 * older than any there, so the two together are the board, newest first.
 */
export function waitingSessionsOn(
  database: DatabaseSync,
  nowMs: number,
  sharedStartDecls?: StartDeclarationsReader,
): Array<WithUsageCounting<SessionSummary>> {
  return summariesOn(database, nowMs, waitingList(nowMs), sharedStartDecls);
}

function countOn(database: DatabaseSync, list: SessionList): number {
  const counted = database
    .prepare(`SELECT COUNT(*) AS n ${list.sqlTail}`)
    .get(...list.horizons) as { n: unknown };
  return Number(counted.n);
}

function summariesOn(
  database: DatabaseSync,
  nowMs: number,
  list: SessionList,
  sharedStartDecls?: StartDeclarationsReader,
): Array<WithUsageCounting<SessionSummary>> {
  const startDeclsFor = sharedStartDecls ?? startDeclarationsReader(database);
  const rawRows = database
    .prepare(
      `SELECT * ${list.sqlTail}
        ORDER BY last_event_at DESC, session_id`,
    )
    .all(...list.horizons);
  const usage = usageReading(database);
  const mappedRows = rawRows.map((raw) => mapLocalSessionRow(raw as Record<string, unknown>, usage));
  startDeclsFor.prefetch(mappedRows.map((row) => row.sessionId));
  const accountBySession = readLocalSessionAccountsIn(
    database,
    mappedRows.map((row) => row.sessionId),
  );
  return mappedRows.map((row) =>
    boardSummary(
      row,
      nowMs,
      currentToolFor(database, row.sessionId),
      startDeclsFor(row.sessionId),
      accountBySession.get(row.sessionId),
    ),
  );
}

/**
 * The live board: the live sessions, then those that have waited for the developer
 * longer. The plane passes a `rowBudget` because `/live` is polled every 8s and this
 * read is not sort-bound but MATERIALISATION-bound: it returns every session of the
 * board and then runs two more statements and two JSON parses per session, so its
 * cost is the rows it builds, whichever list holds them. Measured on a synthetic
 * 45,005-session board (2026-09-09) it was 240ms with an index and 240ms without,
 * which is why an index is not the answer and a bound is. A reader that is not on a
 * request path passes none and gets the true set.
 *
 * The counts run first and are cheap on the v7 index, so a board over budget
 * costs two aggregates rather than the fan-out it refuses. All of it reads one
 * snapshot: a session that is answered between the two lists would be in neither.
 */
export function buildLocalLive(
  options: LocalProjectReadOptions & { rowBudget?: number | null } = {},
): WithUsageCounting<{
  generatedAt: string;
  live: Array<WithUsageCounting<SessionSummary>>;
}> {
  const nowMs = options.nowMs ?? Date.now();
  const rowBudget = options.rowBudget ?? null;
  const database = openLocalHistory(options.directory);
  try {
    const live = withReadSnapshot(database, () => {
      if (rowBudget !== null) {
        const projected =
          countOn(database, liveList(nowMs)) + countOn(database, waitingList(nowMs));
        if (projected > rowBudget) {
          throw new LocalLiveMaterializationTooLargeError(projected, rowBudget);
        }
      }
      const startDeclsFor = startDeclarationsReader(database);
      return [
        ...liveSessionsOn(database, nowMs, startDeclsFor),
        ...waitingSessionsOn(database, nowMs, startDeclsFor),
      ].map(projectFoldOn(database, options.merges).inProject);
    });
    return { generatedAt: new Date(nowMs).toISOString(), live, ...leftOutOf(live) };
  } finally {
    database.close();
  }
}

export interface FileInPlay {
  fileId: string;
  label: string | null;
  category: string | null;
  edits: number;
  at: string;
}

/**
 * Files a still-running session has edited IN THE WINDOW, from its own tool.call
 * rows.
 *
 * The window bound is load-bearing and used not to be there. Every other member
 * of `CodebaseSnapshot` is scoped to the window  -  the type says so once for all
 * of them ("honest-empty until IN-WINDOW rows carry the signal") and again per
 * member ("files edited in 2+ distinct sessions IN THE WINDOW")  -  and the
 * worker reads this one off the same windowed file grain the others read. An
 * unbounded scan answered a different question in the one direction that
 * misleads: a session in flight since before the window listed a file it last
 * touched days ago under a widget that says "in play right now", and inflated
 * `distinctFiles` past what its siblings on the same panel could account for.
 */
export function filesInPlayFor(
  database: DatabaseSync,
  session: SessionSummary,
  windowStart: string,
): FileInPlay[] {
  const files = new Map<string, FileInPlay>();
  for (const event of streamEvents(
    database,
    NO_USAGE_SHOWN,
    `SELECT payload_json FROM local_event
      WHERE session_id = ? AND kind = 'tool.call' AND at >= ?
      ORDER BY local_seq`,
    session.sessionId,
    windowStart,
  )) {
    if (event.kind !== "tool.call" || event.fileId === undefined) continue;
    const existing = files.get(event.fileId);
    if (existing) {
      existing.edits += 1;
      existing.at = event.at;
      if (existing.label === null && event.fileLabel !== undefined) {
        existing.label = event.fileLabel;
      }
      if (existing.category === null && event.fileCategory !== undefined) {
        existing.category = event.fileCategory;
      }
      continue;
    }
    files.set(event.fileId, {
      fileId: event.fileId,
      label: event.fileLabel ?? null,
      category: event.fileCategory ?? null,
      edits: 1,
      at: event.at,
    });
  }
  return [...files.values()];
}

export interface LocalSessionPageOptions extends LocalProjectReadOptions {
  cursor?: string | null;
  limit?: number;
  repoId?: string | null;
  accountRef?: string | null;
}

export type LocalSessionPage = WithUsageCounting<
  SessionPage & { sessions: Array<WithUsageCounting<SessionSummary>> }
>;

/** What was left out of a list of sessions, for the answer that holds the list. */
function leftOutOf(
  sessions: ReadonlyArray<WithUsageCounting<{ sessionId: string }>>,
): { usageCountedSince?: UsageCountedSince[] } {
  const leftOut = new LeftOutUsage();
  for (const session of sessions) leftOut.noteSession(session);
  return leftOut.field();
}

/**
 * One bounded, deterministic keyset page over local session history, newest
 * activity first. The keyset itself lives in local-store.ts so the CLI
 * traversal and this route cannot page differently over the same table.
 */
export function buildLocalSessionPage(
  options: LocalSessionPageOptions = {},
): LocalSessionPage {
  const nowMs = options.nowMs ?? Date.now();
  const database = openLocalHistory(options.directory);
  try {
    return withReadSnapshot(database, () => {
      const projects = projectFoldOn(database, options.merges);
      const page = listLocalSessionPageOn(database, {
        limit: Math.max(1, Math.min(SESSION_PAGE_MAX_LIMIT, options.limit ?? SESSION_PAGE_DEFAULT_LIMIT)),
        cursor: options.cursor ?? null,
        repoIds: options.repoId ? projects.membersOf(options.repoId) : null,
        accountRef: options.accountRef ?? null,
      });
      const startDeclsFor = startDeclarationsReader(database);
      const sessionIds = page.sessions.map((row) => row.sessionId);
      startDeclsFor.prefetch(sessionIds);
      const accountBySession = readLocalSessionAccountsIn(database, sessionIds);
      return {
        // `currentTool` is deliberately null on a page: it is a LIVE glance, and
        // reading the latest tool.call for every row of a 200-row page would be
        // 200 scans to decorate history that has already stopped moving.
        sessions: page.sessions.map((row) =>
          boardSummary(
            projects.labelled(row),
            nowMs,
            null,
            startDeclsFor(row.sessionId),
            accountBySession.get(row.sessionId),
          ),
        ),
        nextCursor: page.nextCursor,
        ...leftOutOf(page.sessions),
      };
    });
  } finally {
    database.close();
  }
}

export function buildLocalSessionSummary(
  sessionId: string,
  options: LocalProjectReadOptions = {},
): WithUsageCounting<SessionSummary> | null {
  const nowMs = options.nowMs ?? Date.now();
  const database = openLocalHistory(options.directory);
  try {
    return withReadSnapshot(database, () => {
      const raw = database
        .prepare(
          `SELECT * FROM local_session
            WHERE session_id = ? AND ${DISPLAYABLE_SESSION_SQL}`,
        )
        .get(sessionId) as Record<string, unknown> | undefined;
      if (raw === undefined) return null;
      const row = projectFoldOn(database, options.merges).labelled(
        mapLocalSessionRow(raw, usageReading(database)),
      );
      const decls = startDeclarationsReader(database)(sessionId);
      const accountRef = readLocalSessionAccountsIn(database, [sessionId]).get(sessionId);
      return boardSummary(
        row,
        nowMs,
        row.endedAt === null ? currentToolFor(database, sessionId) : null,
        decls,
        accountRef,
      );
    });
  } finally {
    database.close();
  }
}
