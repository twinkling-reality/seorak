/**
 * Managed compact-sync persistence against the local history database.
 *
 * Schema ownership stays in `local-store.ts` (sync tables, archive checkpoints,
 * dirty flags). This module owns the candidate / backlog / rebaseline / pending
 * batch write path that `compact-sync.ts` drives over HTTP. Coverage bounds
 * (`localHistoryFrom` / `localHistoryThrough`) live here because they answer
 * managed-copy reach questions, not raw append.
 *
 * Same sibling-store shape as `local-integration-store.ts`: open the shared
 * history database through `openLocalHistory`, never import the worker.
 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  COMPACT_SYNC_LIMITS,
  type CompactSyncHourMachine,
} from "@seorak/types";
import {
  buildCompactSyncHourMachineIn,
  readLocalSessionMachineStartsIn,
} from "./local-machine-store.ts";
import { openLocalHistory } from "./local-store/schema.ts";
import {
  LOCAL_SESSION_SYNC_CADENCE_MS,
  mapLocalSessionRow,
  type LocalHourRow,
  type LocalSessionRow,
  type LocalTransitionRow,
} from "./local-store/types.ts";
import { AS_STORED } from "./usage-counting.ts";

export interface LocalSyncCandidate {
  batchId: string;
  sessions: LocalSessionRow[];
  hours: LocalHourRow[];
  hourSessionCounts: Array<{
    bucket: string;
    sessionsStarted: number;
    sessionsEnded: number;
  }>;
  transitions: LocalTransitionRow[];
  archives: Array<{
    sessionId: string;
    contentDigest: string;
    eventCount: number;
    firstLocalSequence: number;
    lastLocalSequence: number;
    jsonl: string;
  }>;
  sessionMachineStarts?: Record<string, boolean>;
  hourMachines?: Record<string, CompactSyncHourMachine>;
}

/** Rows of a candidate by the key each is stored under. */
export interface LocalSyncRows {
  sessions: string[];
  hours: string[];
  transitions: string[];
  archives: string[];
}

export interface LocalManagedSyncState {
  mode: "inactive" | "compact-v1";
  installationId: string | null;
  nextSequence: number;
  previousBatchSha256: string | null;
  pendingBatchJson: string | null;
  pendingCandidateJson: string | null;
  cachedEntitlementJson: string | null;
  entitlementExpiresAt: string | null;
  /** Newest local instant a receipt has covered. Null before the first one. */
  synchronizedThrough: string | null;
  lastAcceptedAt: string | null;
  lastAttemptAt: string | null;
  lastErrorReason: string | null;
  lastErrorAt: string | null;
  lastErrorRetriable: boolean | null;
  /** Highest rebaseline epoch this installation has acknowledged. */
  baselineEpoch: number;
  cachedDataPlaneJson: string | null;
  cachedDataPlaneAt: string | null;
}

/**
 * What the local record still owes the managed copy.
 *
 * This is the authoritative backlog, and it is authoritative for a structural
 * reason rather than a convenient one: dirtiness lives in the local projection
 * tables, so the machine holding the raw history is the only party that can
 * count what has not been sent. A remote answer would be a guess.
 */
export interface LocalManagedBacklog {
  sessions: number;
  hours: number;
  archives: number;
  /** Oldest local instant not yet acknowledged, or null when nothing is due. */
  pendingFrom: string | null;
}

function transaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the operation failure. Closing the connection releases locks.
    }
    throw error;
  }
}

function mapHour(row: Record<string, unknown>): LocalHourRow {
  return {
    bucket: String(row.bucket),
    sessionId: String(row.session_id),
    revision: Number(row.revision),
    agent: String(row.agent),
    eventCount: Number(row.event_count),
    toolCallCount: Number(row.tool_call_count),
    erroredToolCallCount: Number(row.errored_tool_call_count),
    promptCount: Number(row.prompt_count),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    cacheReadTokens: Number(row.cache_read_tokens),
    cacheWriteTokens: Number(row.cache_write_tokens),
    costUsd: Number(row.cost_known) === 1 ? Number(row.cost_usd) : null,
  };
}

const LOCAL_ARCHIVE_RAW_CHUNK_BYTES = 400 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A session owes an archive part when it has ended, or when nothing came for a day: Codex,
 * OpenCode and Antigravity report no end. What comes after that goes into a later part.
 * A last event more than a day ahead is from a clock that was ahead. Then the time at which the
 * session was stored tells whether it is quiet.
 */
const ARCHIVE_IS_DUE = `archive_synced = 0
  AND (ended_at IS NOT NULL
    OR julianday(last_event_at) <= julianday(:quietSince)
    OR (julianday(last_event_at) > julianday(:dayAhead)
      AND next_sync_at_ms NOT BETWEEN :quietSinceMs AND :quietSinceMs + ${DAY_MS} + 2 * ${LOCAL_SESSION_SYNC_CADENCE_MS}))`;

function quietSince(nowMs: number): { quietSince: string; quietSinceMs: number; dayAhead: string } {
  return {
    quietSince: new Date(nowMs - DAY_MS).toISOString(),
    quietSinceMs: nowMs - DAY_MS,
    dayAhead: new Date(nowMs + DAY_MS).toISOString(),
  };
}

function archiveForSession(
  database: DatabaseSync,
  sessionId: string,
): LocalSyncCandidate["archives"][number] | null {
  const checkpoint = database
    .prepare(
      "SELECT last_local_sequence FROM local_archive_checkpoint WHERE session_id = ?",
    )
    .get(sessionId) as { last_local_sequence?: unknown } | undefined;
  const rows = database
    .prepare(
      `SELECT local_seq, payload_json
         FROM local_event
        WHERE session_id = ? AND local_seq > ?
        ORDER BY local_seq`,
    )
    .all(sessionId, Number(checkpoint?.last_local_sequence ?? 0)) as Array<{
    local_seq?: unknown;
    payload_json?: unknown;
  }>;
  if (rows.length === 0) return null;
  const selected: typeof rows = [];
  let bytes = 0;
  for (const row of rows) {
    const lineBytes = Buffer.byteLength(String(row.payload_json)) + 1;
    if (
      selected.length > 0 &&
      bytes + lineBytes > LOCAL_ARCHIVE_RAW_CHUNK_BYTES
    )
      break;
    selected.push(row);
    bytes += lineBytes;
  }
  const jsonl = `${selected.map((row) => String(row.payload_json)).join("\n")}\n`;
  return {
    sessionId,
    contentDigest: createHash("sha256").update(jsonl).digest("hex"),
    eventCount: selected.length,
    firstLocalSequence: Number(selected[0]!.local_seq),
    lastLocalSequence: Number(selected.at(-1)!.local_seq),
    jsonl,
  };
}

export function buildLocalSyncCandidate(
  options: {
    nowMs?: number;
    limit?: number;
    directory?: string;
    /** Rows to leave out, so that those behind them still find a place. */
    without?: LocalSyncRows;
    withoutArchives?: boolean;
  } = {},
): LocalSyncCandidate | null {
  const without = (kind: keyof LocalSyncRows): string => JSON.stringify(options.without?.[kind] ?? []);
  const nowMs = options.nowMs ?? Date.now();
  const sessionLimit = Math.max(
    1,
    Math.min(
      COMPACT_SYNC_LIMITS.sessionsPerBatch,
      options.limit ?? COMPACT_SYNC_LIMITS.sessionsPerBatch,
    ),
  );
  const hourLimit = Math.max(
    1,
    Math.min(
      COMPACT_SYNC_LIMITS.hoursPerBatch,
      options.limit ?? COMPACT_SYNC_LIMITS.hoursPerBatch,
    ),
  );
  const transitionLimit = Math.max(
    1,
    Math.min(
      COMPACT_SYNC_LIMITS.transitionsPerBatch,
      options.limit ?? COMPACT_SYNC_LIMITS.transitionsPerBatch,
    ),
  );
  const database = openLocalHistory(options.directory);
  try {
    const sessions = database
      .prepare(
        `
        SELECT * FROM local_session
         WHERE dirty = 1
           -- No wait is longer than the cadence, so a time long after it is from a clock that was ahead.
           AND (next_sync_at_ms <= :now OR next_sync_at_ms > :now + 2 * ${LOCAL_SESSION_SYNC_CADENCE_MS})
           AND session_id NOT IN (SELECT value FROM json_each(:without))
         ORDER BY next_sync_at_ms, session_id
         LIMIT :limit
      `,
      )
      .all({ now: nowMs, without: without("sessions"), limit: sessionLimit })
      .map((row) => mapLocalSessionRow(row as Record<string, unknown>, AS_STORED));
    const nowHourBucket = new Date(nowMs).toISOString().slice(0, 13);
    // An hour more than a day ahead is from a clock that was ahead, and is not waited for. The
    // cell gives such an hour up when it holds the hour of receipt, so a nearer one waits.
    const dayAheadBucket = new Date(nowMs + DAY_MS).toISOString().slice(0, 13);
    const dueBuckets = database
      .prepare(
        `
        SELECT bucket FROM (
          SELECT DISTINCT bucket FROM local_hour
           WHERE dirty = 1
             AND (
               bucket < ? OR bucket > ?
               OR (bucket = ? AND EXISTS (
                 SELECT 1 FROM local_session AS session
                  WHERE session.session_id = local_hour.session_id
                    AND session.ended_at IS NOT NULL
               ))
             )
          UNION
          SELECT bucket FROM local_machine_hour_state
           WHERE dirty = 1 AND (bucket < ? OR bucket > ?)
        )
        WHERE bucket NOT IN (SELECT value FROM json_each(?))
        ORDER BY bucket
      `,
      )
      .all(nowHourBucket, dayAheadBucket, nowHourBucket, nowHourBucket, dayAheadBucket, without("hours"))
      .map((row) => String((row as { bucket?: unknown }).bucket));
    const hasSessionRows = database.prepare("SELECT 1 FROM local_hour WHERE bucket = ? LIMIT 1");
    const dirtyBuckets: string[] = [];
    const hourMachinesObj: Record<string, CompactSyncHourMachine> = {};
    for (const bucket of dueBuckets) {
      if (dirtyBuckets.length === hourLimit) break;
      const machine = buildCompactSyncHourMachineIn(database, bucket);
      // A damaged machine hour has nothing to send, and must not take the place of one that has.
      if (machine === undefined && hasSessionRows.get(bucket) === undefined) continue;
      if (machine !== undefined) hourMachinesObj[bucket] = machine;
      dirtyBuckets.push(bucket);
    }
    const hours =
      dirtyBuckets.length === 0
        ? []
        : database
            .prepare(
              `SELECT * FROM local_hour
              WHERE bucket IN (${dirtyBuckets.map(() => "?").join(", ")})
              ORDER BY bucket, session_id`,
            )
            .all(...dirtyBuckets)
            .map((row) => mapHour(row as Record<string, unknown>));
    const countSessionBucketStmt =
      dirtyBuckets.length > 0
        ? database.prepare(
            `
          SELECT
            SUM(CASE WHEN substr(started_at, 1, 13) = ? THEN 1 ELSE 0 END) AS started,
            SUM(CASE WHEN ended_at IS NOT NULL AND substr(ended_at, 1, 13) = ?
                     THEN 1 ELSE 0 END) AS ended
            FROM local_session
           WHERE substr(started_at, 1, 13) = ?
              OR (ended_at IS NOT NULL AND substr(ended_at, 1, 13) = ?)
        `,
          )
        : null;
    const hourSessionCounts = dirtyBuckets.map((bucket) => {
      const row = countSessionBucketStmt!.get(
        bucket,
        bucket,
        bucket,
        bucket,
      ) as { started?: unknown; ended?: unknown } | undefined;
      return {
        bucket,
        sessionsStarted: Number(row?.started ?? 0),
        sessionsEnded: Number(row?.ended ?? 0),
      };
    });
    const transitions = database
      .prepare(
        `
        SELECT event_id, session_id, at, transition
          FROM local_transition
         WHERE synced = 0
           AND event_id NOT IN (SELECT value FROM json_each(?))
         ORDER BY at, event_id
         LIMIT ?
      `,
      )
      .all(without("transitions"), transitionLimit)
      .map((row) => ({
        eventId: String((row as Record<string, unknown>).event_id),
        sessionId: String((row as Record<string, unknown>).session_id),
        at: String((row as Record<string, unknown>).at),
        transition: String(
          (row as Record<string, unknown>).transition,
        ) as LocalTransitionRow["transition"],
      }));
    const archiveSessions = database
      .prepare(
        `
        SELECT session_id
          FROM local_session
         WHERE ${ARCHIVE_IS_DUE}
           AND session_id NOT IN (SELECT value FROM json_each(:without))
         ORDER BY COALESCE(ended_at, last_event_at), session_id
         LIMIT 2
      `,
      )
      .all({ ...quietSince(nowMs), without: without("archives") })
      .map((row) => String((row as { session_id?: unknown }).session_id));
    const archives = (options.withoutArchives === true ? [] : archiveSessions).flatMap((sessionId) => {
      const archive = archiveForSession(database, sessionId);
      return archive === null ? [] : [archive];
    });
    const sessionStartsMap = readLocalSessionMachineStartsIn(
      database,
      sessions.map((session) => session.sessionId),
    );
    const sessionMachineStarts =
      sessionStartsMap.size > 0
        ? Object.fromEntries(sessionStartsMap.entries())
        : undefined;
    const hourMachines =
      Object.keys(hourMachinesObj).length > 0 ? hourMachinesObj : undefined;
    if (
      sessions.length === 0 &&
      hours.length === 0 &&
      hourMachines === undefined &&
      transitions.length === 0 &&
      archives.length === 0
    ) {
      return null;
    }
    const canonical = JSON.stringify({
      sessions,
      hours,
      hourSessionCounts,
      transitions,
      archives: archives.map(({ sessionId, contentDigest, eventCount }) => ({
        sessionId,
        contentDigest,
        eventCount,
      })),
      ...(sessionMachineStarts !== undefined ? { sessionMachineStarts } : {}),
      ...(hourMachines !== undefined ? { hourMachines } : {}),
    });
    return {
      batchId: createHash("sha256").update(canonical).digest("hex"),
      sessions,
      hours,
      hourSessionCounts,
      transitions,
      archives,
      ...(sessionMachineStarts !== undefined ? { sessionMachineStarts } : {}),
      ...(hourMachines !== undefined ? { hourMachines } : {}),
    };
  } finally {
    database.close();
  }
}

export function acknowledgeLocalSyncCandidate(
  candidate: LocalSyncCandidate,
  directory?: string,
): void {
  const database = openLocalHistory(directory);
  try {
    transaction(database, () => {
      const now = new Date().toISOString();
      acknowledgeCandidateOnDatabase(database, candidate);
      database
        .prepare(
          `
          UPDATE local_sync_state
             SET mode = 'compact-v1',
                 activated_at = COALESCE(activated_at, ?)
           WHERE scope = 'managed'
        `,
        )
        .run(now);
      recordCandidateCoverage(database, candidate, now);
    });
  } finally {
    database.close();
  }
}

export function readLocalManagedSyncState(
  directory?: string,
): LocalManagedSyncState {
  const database = openLocalHistory(directory);
  try {
    const row = database
      .prepare("SELECT * FROM local_sync_state WHERE scope = 'managed'")
      .get() as Record<string, unknown>;
    return {
      mode: row.mode === "compact-v1" ? "compact-v1" : "inactive",
      installationId:
        typeof row.installation_id === "string" ? row.installation_id : null,
      nextSequence: Number(row.next_sequence ?? 1),
      previousBatchSha256:
        typeof row.previous_batch_sha256 === "string"
          ? row.previous_batch_sha256
          : null,
      pendingBatchJson:
        typeof row.pending_batch_json === "string"
          ? row.pending_batch_json
          : null,
      pendingCandidateJson:
        typeof row.pending_candidate_json === "string"
          ? row.pending_candidate_json
          : null,
      cachedEntitlementJson:
        typeof row.cached_entitlement_json === "string"
          ? row.cached_entitlement_json
          : null,
      entitlementExpiresAt:
        typeof row.entitlement_expires_at === "string"
          ? row.entitlement_expires_at
          : null,
      synchronizedThrough:
        typeof row.synchronized_through === "string"
          ? row.synchronized_through
          : null,
      lastAcceptedAt:
        typeof row.last_accepted_at === "string" ? row.last_accepted_at : null,
      lastAttemptAt:
        typeof row.last_attempt_at === "string" ? row.last_attempt_at : null,
      lastErrorReason:
        typeof row.last_error_reason === "string"
          ? row.last_error_reason
          : null,
      lastErrorAt:
        typeof row.last_error_at === "string" ? row.last_error_at : null,
      lastErrorRetriable:
        row.last_error_retriable === null ||
        row.last_error_retriable === undefined
          ? null
          : Number(row.last_error_retriable) === 1,
      baselineEpoch: Number(row.baseline_epoch ?? 0),
      cachedDataPlaneJson:
        typeof row.cached_data_plane_json === "string"
          ? row.cached_data_plane_json
          : null,
      cachedDataPlaneAt:
        typeof row.cached_data_plane_at === "string"
          ? row.cached_data_plane_at
          : null,
    };
  } finally {
    database.close();
  }
}

/**
 * Count what is still owed, and find the oldest instant that owes it.
 *
 * A dirty session or hour is one whose revision the managed copy has not
 * acknowledged; an unsynced archive is a session whose raw chunk is due and has not
 * been accepted. All three are counted from the same snapshot so a surface never
 * shows an empty backlog beside a pending instant.
 */
export function readLocalManagedBacklog(
  directory?: string,
  nowMs: number = Date.now(),
): LocalManagedBacklog {
  const database = openLocalHistory(directory);
  try {
    const counts = database
      .prepare(
        `
        SELECT
          (SELECT COUNT(*) FROM local_session WHERE dirty = 1) AS sessions,
          (SELECT COUNT(*) FROM local_hour WHERE dirty = 1) AS hours,
          (SELECT COUNT(*) FROM local_session WHERE ${ARCHIVE_IS_DUE}) AS archives,
          (SELECT MIN(started_at) FROM local_session
            WHERE dirty = 1 OR (${ARCHIVE_IS_DUE}))
            AS pending_session_from,
          (SELECT MIN(bucket) FROM local_hour WHERE dirty = 1) AS pending_hour_from
      `,
      )
      .get(quietSince(nowMs)) as Record<string, unknown>;
    const sessionFrom = toStrictIso(counts.pending_session_from);
    const hourFrom =
      typeof counts.pending_hour_from === "string"
        ? `${counts.pending_hour_from}:00:00.000Z`
        : null;
    // Both sides are strict UTC by the time they are compared, so this is a
    // chronological comparison and not a lexicographic accident.
    const pendingFrom =
      sessionFrom === null
        ? hourFrom
        : hourFrom === null
          ? sessionFrom
          : Date.parse(sessionFrom) <= Date.parse(hourFrom)
            ? sessionFrom
            : hourFrom;
    return {
      sessions: Number(counts.sessions ?? 0),
      hours: Number(counts.hours ?? 0),
      archives: Number(counts.archives ?? 0),
      pendingFrom,
    };
  } finally {
    database.close();
  }
}

/**
 * Normalize a stored instant to the strict UTC form the shared parsers demand.
 *
 * WHY THIS IS NEEDED. `event-validation.ts` accepts `z.iso.datetime({ offset:
 * true })`, and an older build stored the time as given, so a stored `at` may
 * legitimately read `2026-08-01T10:00:00+02:00`.
 * Every parser in `@seorak/types/data-plane` instead requires
 * `new Date(value).toISOString() === value`, which that form fails. Handing one
 * through unchanged makes a `RebaselineAcknowledgement` or a
 * `ManagedSyncCoverage` unparseable, and both fail SILENTLY: the handshake
 * simply never completes and the coverage read is discarded, with nothing
 * saying why. Normalizing at this boundary removes that whole class.
 *
 * Seorak's own hooks always write `Z` (`nowIso` in `hook-events/envelope.ts`),
 * and `storedTime` now spells every appended time so, which leaves the rows an
 * older build stored from an imported log or a third-party adapter. It is cheap enough to do unconditionally rather than to rely on that.
 *
 * A malformed value returns null rather than a guess, because a fabricated
 * instant is worse than an absent one.
 */
function toStrictIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * The oldest instant local history reaches, or null when it holds nothing.
 *
 * `MIN` over TEXT is a lexicographic comparison, which equals chronological
 * order for the one spelling `storedTime` keeps. Rows an older build stored
 * with mixed UTC offsets can be ordered wrongly and name an instant later than
 * the true oldest.
 *
 * THE ERROR HAS ONE DIRECTION, AND IT IS THE SAFE ONE. `MIN` returns some row's
 * ACTUAL stored value, and the chronologically earliest value is by definition
 * no later than every value in the set. So whichever row the lexicographic
 * comparison picks, its instant is always at or after the true earliest, never
 * before it. This answers "how far back can a rebuild reach", so erring later
 * UNDERSTATES the reach: it promises less than will actually be rebuilt. That is
 * the opposite of the overclaim a remembered `acknowledged_history_from` would
 * have produced, which is why this value is the one worth serving.
 *
 * Before the first event is stored, the machine hour that is still running is all
 * there is, and its last sample is likewise no earlier than its first.
 *
 * Left bounded rather than exact because closing it means scanning every event
 * row to answer a one-line UI claim, and the bound already rules out the only
 * dangerous direction. `managed-coverage.test.ts` pins it.
 */
export function localHistoryFrom(directory?: string): string | null {
  const database = openLocalHistory(directory);
  try {
    const row = database
      .prepare(
        `SELECT COALESCE(
           (SELECT MIN(at) FROM local_event),
           (SELECT MIN(updated_at) FROM local_machine_hour_state)
         ) AS first_at`,
      )
      .get() as { first_at?: unknown } | undefined;
    return toStrictIso(row?.first_at);
  } finally {
    database.close();
  }
}

/**
 * The newest instant up to `nowMs` that local history reaches, or null when it
 * holds nothing. What a clock that ran ahead wrote is passed over, or it would be
 * the answer until that instant comes. The running machine hour counts: it is
 * served, and its row is stored when it ends.
 *
 * The mirror of `localHistoryFrom`, and it inherits the same lexicographic
 * caveat with the same safe direction. `MAX` over TEXT returns some row's ACTUAL
 * stored value, and the chronologically latest value is by definition no earlier
 * than every value in the set, so rows an older build stored with mixed
 * offsets can make this land at or BEFORE the true newest, never after it.
 *
 * This answers "how far does what this plane serves actually reach", so erring
 * earlier UNDERSTATES the coverage: it claims less of the record than is really
 * there. That is the direction a completeness claim must err in, which is why
 * `selfHostedDataPlaneStatus` can build `synchronizedThrough` from it.
 */
export function localHistoryThrough(directory?: string, nowMs = Date.now()): string | null {
  const database = openLocalHistory(directory);
  try {
    const row = database
      .prepare(
        `SELECT MAX(at) AS last_at FROM (
           SELECT MAX(at) AS at FROM local_event WHERE at <= ?1
           UNION ALL
           SELECT MAX(updated_at) FROM local_machine_hour_state WHERE updated_at <= ?1
         )`,
      )
      .get(new Date(nowMs).toISOString()) as { last_at?: unknown } | undefined;
    return toStrictIso(row?.last_at);
  } finally {
    database.close();
  }
}

/** Record that an upload was attempted. Separate from the result so a surface
 *  can tell "we have not tried since" from "we tried and it failed". */
export function recordLocalSyncAttempt(at: string, directory?: string): void {
  const database = openLocalHistory(directory);
  try {
    database
      .prepare(
        "UPDATE local_sync_state SET last_attempt_at = ? WHERE scope = 'managed'",
      )
      .run(at);
  } finally {
    database.close();
  }
}

export function recordLocalSyncError(
  input: { reason: string; at: string; retriable: boolean },
  directory?: string,
): void {
  const database = openLocalHistory(directory);
  try {
    database
      .prepare(
        `
        UPDATE local_sync_state
           SET last_error_reason = ?, last_error_at = ?, last_error_retriable = ?
         WHERE scope = 'managed'
      `,
      )
      .run(input.reason, input.at, input.retriable ? 1 : 0);
  } finally {
    database.close();
  }
}

/** Drop the record of a fault on the way to the cell, once the cell has answered again. */
export function clearLocalTransportError(directory?: string): void {
  const database = openLocalHistory(directory);
  try {
    database
      .prepare(
        `UPDATE local_sync_state
            SET last_error_reason = NULL, last_error_at = NULL, last_error_retriable = NULL
          WHERE scope = 'managed' AND last_error_reason IN ('network', 'service-unavailable')`,
      )
      .run();
  } finally {
    database.close();
  }
}

export function cacheLocalDataPlaneStatus(
  statusJson: string,
  at: string,
  directory?: string,
): void {
  const database = openLocalHistory(directory);
  try {
    database
      .prepare(
        `
        UPDATE local_sync_state
           SET cached_data_plane_json = ?, cached_data_plane_at = ?
         WHERE scope = 'managed'
      `,
      )
      .run(statusJson, at);
  } finally {
    database.close();
  }
}

export function readLocalBaselineEpoch(directory?: string): number {
  const database = openLocalHistory(directory);
  try {
    const row = database
      .prepare(
        "SELECT baseline_epoch FROM local_sync_state WHERE scope = 'managed'",
      )
      .get() as { baseline_epoch?: unknown } | undefined;
    return Number(row?.baseline_epoch ?? 0);
  } finally {
    database.close();
  }
}

export interface LocalRebaselineResult {
  /** False when the directive was replayed, reordered, or already applied. */
  applied: boolean;
  baselineEpoch: number;
  /** Honest-null when local history no longer reaches back at all. */
  localHistoryFrom: string | null;
  /** Rows this installation can now resend. */
  resendable: { sessions: number; hours: number; archives: number };
}

/** Nothing counts as sent any more. What is on this computer stays as it is. */
const SEND_EVERYTHING_AGAIN = `
  DELETE FROM local_archive_checkpoint;
  UPDATE local_session
     SET synced_revision = 0,
         dirty = 1,
         archive_synced = 0,
         archive_digest = NULL,
         next_sync_at_ms = 0;
  UPDATE local_hour SET synced_revision = 0, dirty = 1;
  UPDATE local_machine_hour_state SET dirty = 1;
  UPDATE local_transition SET synced = 0;
`;

/**
 * Go on from where the cell stands in the chain of this installation: after its newest
 * batch, or at sequence 1 when it holds none. Nothing is deleted on either side. A cell that is
 * behind, or at a lower baseline, lost batches, as after a restore of its database, so
 * everything is due again.
 *
 * Does nothing when the chain is no longer at `expectedNext`: somebody else has moved it.
 */
export function continueManagedChain(
  newest: { sequence: number; batchSha256: string } | null,
  expectedNext: number,
  baselineEpoch: number,
  directory?: string,
): boolean {
  const database = openLocalHistory(directory);
  try {
    return transaction(database, () => {
      const held = newest?.sequence ?? 0;
      const known = database
        .prepare("SELECT baseline_epoch FROM local_sync_state WHERE scope = 'managed'")
        .get() as { baseline_epoch?: unknown } | undefined;
      const setBack = held < expectedNext || baselineEpoch < Number(known?.baseline_epoch ?? 0);
      const moved = database
        .prepare(
          `UPDATE local_sync_state
              SET next_sequence = ?, previous_batch_sha256 = ?, baseline_epoch = ?,
                  pending_batch_json = NULL, pending_candidate_json = NULL
            WHERE scope = 'managed' AND next_sequence = ?`,
        )
        .run(held + 1, newest?.batchSha256 ?? null, baselineEpoch, expectedNext);
      if (Number(moved.changes) === 0) return false;
      if (setBack) database.exec(SEND_EVERYTHING_AGAIN);
      return true;
    });
  } finally {
    database.close();
  }
}

/**
 * Rebuild the managed copy from authoritative local history.
 *
 * Every acknowledged projection and archive checkpoint is reset in ONE
 * transaction, and the epoch moves in that same transaction. That is what lets
 * the managed side distinguish a collector that genuinely restarted from one
 * that merely saw the directive: there is no interleaving in which the epoch has
 * advanced but the checkpoints have not.
 *
 * A lower or equal epoch is inert. This is the guard that makes a replayed or
 * reordered directive harmless rather than a silent discard of a healthy install
 * chain, so it is checked INSIDE the transaction against the durable value.
 *
 * Nothing local is deleted. `local_event` is untouched, which is why the answer
 * to "can you reconstruct it?" is a count rather than a hope.
 */
export function applyLocalRebaseline(
  baselineEpoch: number,
  directory?: string,
  now: string = new Date().toISOString(),
): LocalRebaselineResult {
  const database = openLocalHistory(directory);
  try {
    return transaction(database, () => {
      const current = Number(
        (
          database
            .prepare(
              "SELECT baseline_epoch FROM local_sync_state WHERE scope = 'managed'",
            )
            .get() as { baseline_epoch?: unknown } | undefined
        )?.baseline_epoch ?? 0,
      );
      const first = database
        .prepare("SELECT MIN(at) AS first_at FROM local_event")
        .get() as { first_at?: unknown } | undefined;
      // Normalized for the same reason `localHistoryFrom` is: this value goes
      // straight into a `RebaselineAcknowledgement`, whose parser demands strict
      // UTC and whose rejection is silent.
      const history = toStrictIso(first?.first_at);
      if (!Number.isSafeInteger(baselineEpoch) || baselineEpoch <= current) {
        const counts = database
          .prepare(
            `
            SELECT
              (SELECT COUNT(*) FROM local_session WHERE dirty = 1) AS sessions,
              (SELECT COUNT(*) FROM local_hour WHERE dirty = 1) AS hours,
              (SELECT COUNT(*) FROM local_session WHERE ${ARCHIVE_IS_DUE}) AS archives
          `,
          )
          .get(quietSince(Date.parse(now))) as Record<string, unknown>;
        return {
          applied: false,
          baselineEpoch: current,
          localHistoryFrom: history,
          resendable: {
            sessions: Number(counts.sessions ?? 0),
            hours: Number(counts.hours ?? 0),
            archives: Number(counts.archives ?? 0),
          },
        };
      }
      database.exec(SEND_EVERYTHING_AGAIN);
      database
        .prepare(
          `
          UPDATE local_sync_state
             SET baseline_epoch = ?,
                 next_sequence = 1,
                 previous_batch_sha256 = NULL,
                 pending_batch_json = NULL,
                 pending_candidate_json = NULL,
                 synchronized_through = NULL,
                 last_accepted_at = NULL,
                 last_error_reason = NULL,
                 last_error_at = NULL,
                 last_error_retriable = NULL,
                 activated_at = COALESCE(activated_at, ?)
           WHERE scope = 'managed'
        `,
        )
        .run(baselineEpoch, now);
      const counts = database
        .prepare(
          `
          SELECT
            (SELECT COUNT(*) FROM local_session) AS sessions,
            (SELECT COUNT(*) FROM local_hour) AS hours,
            (SELECT COUNT(*) FROM local_session WHERE ${ARCHIVE_IS_DUE}) AS archives
        `,
        )
        .get(quietSince(Date.parse(now))) as Record<string, unknown>;
      return {
        applied: true,
        baselineEpoch,
        localHistoryFrom: history,
        resendable: {
          sessions: Number(counts.sessions ?? 0),
          hours: Number(counts.hours ?? 0),
          archives: Number(counts.archives ?? 0),
        },
      };
    });
  } finally {
    database.close();
  }
}

export function cacheLocalEntitlement(
  entitlementJson: string,
  expiresAt: string,
  directory?: string,
): void {
  const database = openLocalHistory(directory);
  try {
    database
      .prepare(
        `
        UPDATE local_sync_state
           SET cached_entitlement_json = ?, entitlement_expires_at = ?
         WHERE scope = 'managed'
      `,
      )
      .run(entitlementJson, expiresAt);
  } finally {
    database.close();
  }
}

export function persistPendingCompactSync(
  input: {
    installationId: string;
    batchJson: string;
    candidateJson: string;
  },
  directory?: string,
): void {
  const database = openLocalHistory(directory);
  try {
    transaction(database, () => {
      const state = database
        .prepare(
          "SELECT installation_id, pending_batch_json FROM local_sync_state WHERE scope = 'managed'",
        )
        .get() as { installation_id?: unknown; pending_batch_json?: unknown };
      if (typeof state.pending_batch_json === "string") {
        if (state.pending_batch_json !== input.batchJson) {
          throw new Error("a different compact sync batch is already pending");
        }
        return;
      }
      if (
        typeof state.installation_id === "string" &&
        state.installation_id !== input.installationId
      ) {
        throw new Error("compact sync installation identity changed");
      }
      database
        .prepare(
          `
          UPDATE local_sync_state
             SET installation_id = COALESCE(installation_id, ?),
                 pending_batch_json = ?, pending_candidate_json = ?
           WHERE scope = 'managed'
        `,
        )
        .run(input.installationId, input.batchJson, input.candidateJson);
    });
  } finally {
    database.close();
  }
}

/** Forget the pending batch, whose rows stay due, unless it changed meanwhile. */
export function dropPendingCompactSync(pendingJson: string, directory?: string): boolean {
  const database = openLocalHistory(directory);
  try {
    const result = database
      .prepare(
        `UPDATE local_sync_state SET pending_batch_json = NULL, pending_candidate_json = NULL
          WHERE scope = 'managed' AND pending_batch_json = ?`,
      )
      .run(pendingJson);
    return Number(result.changes) === 1;
  } finally {
    database.close();
  }
}

/** Swap the pending batch for another over the same candidate, unless it changed meanwhile. */
export function replacePendingCompactSync(
  pendingJson: string,
  batchJson: string,
  directory?: string,
): boolean {
  const database = openLocalHistory(directory);
  try {
    const result = database
      .prepare(
        `UPDATE local_sync_state SET pending_batch_json = ?
          WHERE scope = 'managed' AND pending_batch_json = ?`,
      )
      .run(batchJson, pendingJson);
    return Number(result.changes) === 1;
  } finally {
    database.close();
  }
}

/**
 * The newest local instant this candidate covered.
 *
 * Sessions carry their own last event instant; an hour bucket covers everything
 * up to the end of that hour, so its close is the instant it acknowledges. A
 * candidate carrying only archives or transitions covers no new instant, which
 * is why this returns null rather than reaching for "now".
 */
function candidateCoversThrough(candidate: LocalSyncCandidate): string | null {
  let covered: string | null = null;
  for (const session of candidate.sessions) {
    if (covered === null || session.lastEventAt > covered) {
      covered = session.lastEventAt;
    }
  }
  for (const hour of candidate.hours) {
    const close = `${hour.bucket}:59:59.999Z`;
    if (covered === null || close > covered) covered = close;
  }
  for (const bucket of Object.keys(candidate.hourMachines ?? {})) {
    const close = `${bucket}:59:59.999Z`;
    if (covered === null || close > covered) covered = close;
  }
  return covered;
}

function recordCandidateCoverage(
  database: DatabaseSync,
  candidate: LocalSyncCandidate,
  now: string,
): void {
  const covered = candidateCoversThrough(candidate);
  database
    .prepare(
      `
      UPDATE local_sync_state
         SET synchronized_through = CASE
               WHEN ?1 IS NULL THEN synchronized_through
               WHEN synchronized_through IS NULL OR ?1 > synchronized_through THEN ?1
               ELSE synchronized_through
             END,
             last_accepted_at = ?2,
             last_error_reason = NULL,
             last_error_at = NULL,
             last_error_retriable = NULL
       WHERE scope = 'managed'
    `,
    )
    .run(covered, now);
}

function acknowledgeCandidateOnDatabase(
  database: DatabaseSync,
  candidate: LocalSyncCandidate,
): void {
  if (candidate.sessions.length > 0) {
    const updateSession = database.prepare(
      `
      UPDATE local_session
         SET synced_revision = MAX(synced_revision, ?),
             dirty = CASE WHEN revision <= ? THEN 0 ELSE 1 END
       WHERE session_id = ?
    `,
    );
    for (const session of candidate.sessions) {
      updateSession.run(session.revision, session.revision, session.sessionId);
    }
  }
  if (candidate.hours.length > 0) {
    const updateHour = database.prepare(
      `
      UPDATE local_hour
         SET synced_revision = MAX(synced_revision, ?),
             dirty = CASE WHEN revision <= ? THEN 0 ELSE 1 END
       WHERE bucket = ? AND session_id = ?
    `,
    );
    for (const hour of candidate.hours) {
      updateHour.run(hour.revision, hour.revision, hour.bucket, hour.sessionId);
    }
  }
  const ackBuckets = new Set<string>([
    ...candidate.hours.map((hour) => hour.bucket),
    ...Object.keys(candidate.hourMachines ?? {}),
  ]);
  if (ackBuckets.size > 0) {
    const updateMachineHour = database.prepare(
      "UPDATE local_machine_hour_state SET dirty = 0 WHERE bucket = ?",
    );
    for (const bucket of ackBuckets) {
      // An hour that changed after the batch was built stays unsent.
      const sent = JSON.stringify(candidate.hourMachines?.[bucket]);
      if (JSON.stringify(buildCompactSyncHourMachineIn(database, bucket)) === sent) {
        updateMachineHour.run(bucket);
      }
    }
  }
  if (candidate.transitions.length > 0) {
    const updateTransition = database.prepare(
      "UPDATE local_transition SET synced = 1 WHERE event_id = ?",
    );
    for (const transition of candidate.transitions) {
      updateTransition.run(transition.eventId);
    }
  }
  if (candidate.archives.length > 0) {
    const upsertArchiveCheckpoint = database.prepare(
      `
      INSERT INTO local_archive_checkpoint (
        session_id, last_local_sequence, updated_at
      ) VALUES (?, ?, ?)
      ON CONFLICT (session_id) DO UPDATE SET
        last_local_sequence = MAX(
          local_archive_checkpoint.last_local_sequence,
          excluded.last_local_sequence
        ),
        updated_at = excluded.updated_at
    `,
    );
    const updateSessionArchive = database.prepare(
      `
      UPDATE local_session
         SET archive_digest = ?,
             archive_synced = CASE WHEN NOT EXISTS (
               SELECT 1 FROM local_event
                WHERE session_id = ? AND local_seq > ?
             ) THEN 1 ELSE 0 END
       WHERE session_id = ?
    `,
    );
    const updatedAt = new Date().toISOString();
    for (const archive of candidate.archives) {
      upsertArchiveCheckpoint.run(
        archive.sessionId,
        archive.lastLocalSequence,
        updatedAt,
      );
      updateSessionArchive.run(
        archive.contentDigest,
        archive.sessionId,
        archive.lastLocalSequence,
        archive.sessionId,
      );
    }
  }
}

/**
 * Make the newest hour that was sent due again. An installation that missed a baseline
 * and has nothing new asks with it whether the cell still holds its chain. False when
 * none was sent.
 */
export function resendNewestHour(directory?: string): boolean {
  const database = openLocalHistory(directory);
  try {
    const result = database
      .prepare("UPDATE local_hour SET dirty = 1 WHERE bucket = (SELECT MAX(bucket) FROM local_hour WHERE dirty = 0)")
      .run();
    return Number(result.changes) > 0;
  } finally {
    database.close();
  }
}

export function acknowledgePendingCompactSync(
  input: {
    batchId: string;
    batchSha256: string;
    candidate: LocalSyncCandidate;
    /** The baseline the cell had named before it took the batch: the chain belongs to it. */
    baselineEpoch: number;
  },
  directory?: string,
): void {
  const database = openLocalHistory(directory);
  try {
    transaction(database, () => {
      const state = database
        .prepare(
          "SELECT pending_batch_json FROM local_sync_state WHERE scope = 'managed'",
        )
        .get() as { pending_batch_json?: unknown };
      if (typeof state.pending_batch_json !== "string") {
        throw new Error("compact sync acknowledgement has no pending batch");
      }
      const pending = JSON.parse(state.pending_batch_json) as {
        batchId?: unknown;
        batchSha256?: unknown;
      };
      if (
        pending.batchId !== input.batchId ||
        pending.batchSha256 !== input.batchSha256
      ) {
        throw new Error(
          "compact sync acknowledgement does not match pending batch",
        );
      }
      const now = new Date().toISOString();
      acknowledgeCandidateOnDatabase(database, input.candidate);
      database
        .prepare(
          `
          UPDATE local_sync_state
             SET mode = 'compact-v1',
                 activated_at = COALESCE(activated_at, ?),
                 next_sequence = next_sequence + 1,
                 previous_batch_sha256 = ?,
                 pending_batch_json = NULL,
                 pending_candidate_json = NULL,
                 baseline_epoch = MAX(baseline_epoch, ?)
           WHERE scope = 'managed'
        `,
        )
        .run(now, input.batchSha256, input.baselineEpoch);
      // Coverage advances in the same transaction as the checkpoints it
      // describes, so a surface can never read a synchronized-through instant
      // for rows that are still dirty.
      recordCandidateCoverage(database, input.candidate, now);
    });
  } finally {
    database.close();
  }
}

export function compactSyncActivated(directory?: string): boolean {
  const database = openLocalHistory(directory);
  try {
    const row = database
      .prepare("SELECT mode FROM local_sync_state WHERE scope = 'managed'")
      .get() as { mode?: unknown } | undefined;
    return row?.mode === "compact-v1";
  } finally {
    database.close();
  }
}
