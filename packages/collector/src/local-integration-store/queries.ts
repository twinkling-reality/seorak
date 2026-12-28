/**
 * Cursor-paged session reads, live-session queries, project repository reads,
 * observed-window reads, and content-free query audit logging for local
 * private integrations.
 */
import type { DatabaseSync } from "node:sqlite";
import type {
  ExternalCursor,
  ExternalProjectRef,
  ExternalSessionRef,
} from "@seorak/types";
import { readLocalSessionMachineStartsIn } from "../local-machine-store.ts";
import { newestOfWindow } from "../local-readings/time.ts";
import type { EvidenceDates } from "../local-store/event-time.ts";
import { insideDates } from "../local-store/run-dates.ts";
import {
  DISPLAYABLE_SESSION_SQL,
  mapLocalSessionRow,
  openLocalHistory,
  readLocalSessionLaunchersIn,
  type LocalSessionRow,
} from "../local-store.ts";
import { readLocalDeclaredCapabilitiesIn } from "./capabilities.ts";
import {
  CURSOR_PATTERN,
  InvalidLocalIntegrationCursorError,
  LOCAL_INTEGRATION_AUDIT_ROWS_PER_CREDENTIAL,
  LOCAL_INTEGRATION_CURSOR_LIMIT,
  LOCAL_INTEGRATION_CURSOR_TTL_MS,
  LocalIntegrationCursorCapacityError,
  LocalIntegrationPageChangedError,
  advanceIntegrationClock,
  assertLocalIntegrationPersonalAuthority,
  canonicalTimestamp,
  randomHex,
  sha256,
  transaction,
  type LocalIntegrationPrincipal,
  type LocalIntegrationReadBoundary,
  type LocalIntegrationReadScope,
  type LocalIntegrationSessionPage,
} from "./types.ts";
import {
  ensureLocalIntegrationProjectRefIn,
  ensureLocalIntegrationSessionRefIn,
} from "./refs.ts";
import { NO_USAGE_SHOWN, usageReading } from "../usage-counting.ts";


interface CursorRow {
  credential_id: string;
  projection_epoch: number;
  last_event_at: string;
  session_id: string;
  repo_id: string | null;
  requested_since: string;
  requested_until: string;
  confidential_since: string | null;
  confidential_until: string | null;
  total_matched: number;
}

function cursorFor(
  database: DatabaseSync,
  cursor: string,
  boundary: LocalIntegrationReadBoundary,
  now: string,
): CursorRow {
  database
    .prepare("DELETE FROM local_integration_cursor WHERE expires_at <= ?")
    .run(now);
  if (!CURSOR_PATTERN.test(cursor))
    throw new InvalidLocalIntegrationCursorError();
  const row = database
    .prepare(
      `SELECT credential_id, projection_epoch, last_event_at, session_id,
              repo_id, requested_since, requested_until,
              confidential_since, confidential_until, total_matched
         FROM local_integration_cursor
        WHERE cursor_hash = ? AND credential_id = ? AND expires_at > ?`,
    )
    .get(sha256(cursor), boundary.credentialId, now) as CursorRow | undefined;
  if (
    !row ||
    row.repo_id !== boundary.repoId ||
    row.confidential_since !== boundary.confidentialSince ||
    row.confidential_until !== boundary.confidentialUntil
  ) {
    throw new InvalidLocalIntegrationCursorError();
  }
  if (
    row.confidential_until !== null &&
    row.confidential_until >= row.requested_until &&
    row.confidential_until < now
  ) {
    throw new InvalidLocalIntegrationCursorError();
  }
  const pinned = {
    ...boundary,
    requestedSince: row.requested_since,
    requestedUntil: row.requested_until,
  };
  if (collectionEpoch(database, pinned, now) !== Number(row.projection_epoch)) {
    throw new LocalIntegrationPageChangedError();
  }
  return row;
}

/**
 * What a cursor holds still while its pages are read. The stored epoch moves with every
 * write to any session, so to a credential limited to a project or to dates it would tell
 * when other work goes on. Such a cursor holds the number and the times of the sessions
 * that the credential may see, as one number. The worker's half is in
 * `integrationQueryRefs.ts`.
 */
function collectionEpoch(
  database: DatabaseSync,
  boundary: LocalIntegrationReadBoundary,
  now: string,
): number {
  const { repoId, confidentialSince, confidentialUntil } = boundary;
  if (repoId === null && confidentialSince === null && confidentialUntil === null) {
    const epoch = database
      .prepare(
        "SELECT value FROM local_integration_projection_epoch WHERE singleton = 1",
      )
      .get() as { value?: unknown } | undefined;
    return Number(epoch?.value ?? 0);
  }
  const { conditions, values } = boundaryConditions(boundary, now);
  const seen = database
    .prepare(
      `SELECT COUNT(*) AS sessions, MAX(last_event_at) AS newest,
              SUM(CAST(ROUND((julianday(last_event_at) - julianday(?)) * 86400000) AS INTEGER)) AS spread
         FROM local_session WHERE ${conditions.join(" AND ")}`,
    )
    .get(boundary.requestedSince, ...values) as Record<"sessions" | "newest" | "spread", unknown>;
  return Number.parseInt(
    sha256(`${seen.sessions} ${seen.newest} ${seen.spread}`).slice(0, 12), 16);
}

function createCursorIn(
  database: DatabaseSync,
  boundary: LocalIntegrationReadBoundary,
  last: LocalSessionRow,
  totalMatched: number,
  nowMs: number,
): ExternalCursor {
  const cursor = `cur_${randomHex(16)}_${randomHex(32)}` as ExternalCursor;
  const now = canonicalTimestamp(nowMs, "cursor time");
  database
    .prepare("DELETE FROM local_integration_cursor WHERE expires_at <= ?")
    .run(now);
  const live = database
    .prepare("SELECT COUNT(*) AS count FROM local_integration_cursor")
    .get() as { count?: unknown } | undefined;
  if (Number(live?.count ?? 0) >= LOCAL_INTEGRATION_CURSOR_LIMIT) {
    throw new LocalIntegrationCursorCapacityError();
  }
  database
    .prepare(
      `INSERT INTO local_integration_cursor (
         cursor_hash, credential_id, projection_epoch, last_event_at,
         session_id, repo_id, requested_since, requested_until,
         confidential_since, confidential_until, total_matched, created_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sha256(cursor),
      boundary.credentialId,
      collectionEpoch(database, boundary, now),
      last.lastEventAt,
      last.sessionId,
      boundary.repoId,
      boundary.requestedSince,
      boundary.requestedUntil,
      boundary.confidentialSince,
      boundary.confidentialUntil,
      totalMatched,
      now,
      canonicalTimestamp(
        nowMs + LOCAL_INTEGRATION_CURSOR_TTL_MS,
        "cursor expiry",
      ),
    );
  return cursor;
}

const datesOf = (boundary: LocalIntegrationReadScope): EvidenceDates => ({
  since: boundary.confidentialSince,
  until: boundary.confidentialUntil,
});

/**
 * The sessions a boundary admits, as SQL conditions. One definition for the
 * session page, its count, and the live read, so a restriction means the same
 * thing on each.
 */
function boundaryConditions(
  boundary: LocalIntegrationReadBoundary,
  now: string,
): { conditions: string[]; values: Array<string | number> } {
  const conditions = [
    DISPLAYABLE_SESSION_SQL,
    "last_event_at >= ?",
    "last_event_at <= ?",
  ];
  const values: Array<string | number> = [
    boundary.requestedSince,
    boundary.requestedUntil,
  ];
  if (boundary.repoId !== null) {
    conditions.push("repo_id = ?");
    values.push(boundary.repoId);
  }
  const inside = insideDates(datesOf(boundary), now);
  conditions.push(...inside.conditions);
  values.push(...inside.values);
  return { conditions, values };
}

function countAdmitted(
  database: DatabaseSync,
  admitted: { conditions: string[]; values: Array<string | number> },
): number {
  return Number(
    (
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM local_session
            WHERE ${admitted.conditions.join(" AND ")}`,
        )
        .get(...admitted.values) as { count?: unknown } | undefined
    )?.count ?? 0,
  );
}

/** Bounded keyset page with stored opaque references and cursor state. */
export function listLocalIntegrationSessionPage(
  boundary: LocalIntegrationReadBoundary,
  options: {
    limit: number;
    cursor: ExternalCursor | null;
    directory?: string;
    nowMs?: number;
  },
): LocalIntegrationSessionPage {
  if (
    !Number.isSafeInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > 100
  ) {
    throw new RangeError("integration page limit invalid");
  }
  const proposedNowMs = options.nowMs ?? Date.now();
  const database = openLocalHistory(options.directory);
  try {
    // Commit the monotonic authority clock independently. Cursor refusal rolls
    // back the page snapshot, but must not roll back time and resurrect an
    // expired cursor on the caller's next request.
    transaction(database, () =>
      advanceIntegrationClock(database, proposedNowMs),
    );
    return transaction(database, () => {
      assertLocalIntegrationPersonalAuthority(database);
      const nowMs = advanceIntegrationClock(database, proposedNowMs);
      const now = canonicalTimestamp(nowMs, "query time");
      const cursor =
        options.cursor === null
          ? null
          : cursorFor(database, options.cursor, boundary, now);
      const effectiveBoundary: LocalIntegrationReadBoundary =
        cursor === null
          ? boundary
          : {
              ...boundary,
              requestedSince: cursor.requested_since,
              requestedUntil: cursor.requested_until,
            };
      const admitted = boundaryConditions(effectiveBoundary, now);
      const conditions = [...admitted.conditions];
      const values = [...admitted.values];
      if (cursor !== null) {
        conditions.push(
          "(last_event_at < ? OR (last_event_at = ? AND session_id > ?))",
        );
        values.push(
          cursor.last_event_at,
          cursor.last_event_at,
          cursor.session_id,
        );
      }
      const totalMatched =
        cursor?.total_matched ?? countAdmitted(database, admitted);
      const raw = database
        .prepare(
          `SELECT * FROM local_session
          WHERE ${conditions.join(" AND ")}
          ORDER BY last_event_at DESC, session_id ASC
          LIMIT ?`,
        )
        .all(...values, options.limit + 1) as Array<Record<string, unknown>>;
      const usage = usageReading(database);
      const selected = raw
        .slice(0, options.limit)
        .map((row) => mapLocalSessionRow(row, usage));
      const declaredBySession = readLocalDeclaredCapabilitiesIn(
        database,
        selected.map((session) => session.sessionId),
      );
      const launchers = readLocalSessionLaunchersIn(
        database,
        selected.map((session) => session.sessionId),
      );
      const machineStarts = readLocalSessionMachineStartsIn(
        database,
        selected.map((session) => session.sessionId),
      );
      const rows = selected.map((session) => {
        return {
          sessionRef: ensureLocalIntegrationSessionRefIn(database, session.sessionId, now),
          projectRef: ensureLocalIntegrationProjectRefIn(database, session.repoId, now),
          session,
          declaredCapabilities: declaredBySession.get(session.sessionId),
          launcher: launchers.get(session.sessionId) ?? null,
          startedIntoFullMachine: machineStarts.get(session.sessionId) ?? null,
        };
      });
      return {
        rows,
        boundary: effectiveBoundary,
        totalMatched,
        queryTime: now,
        nextCursor:
          raw.length > options.limit && selected.length > 0
            ? createCursorIn(
                database,
                effectiveBoundary,
                selected.at(-1)!,
                totalMatched,
                nowMs,
              )
            : null,
      };
    });
  } finally {
    database.close();
  }
}

export interface LocalIntegrationLiveRows {
  rows: Array<{
    sessionRef: ExternalSessionRef;
    projectRef: ExternalProjectRef;
    session: LocalSessionRow;
    /** The newest turn end the session reported, or null when none was. */
    turn: { outcome: "completed" | "failed"; endedAt: string } | null;
    /** When the newest prompt the session reported was submitted, or null. */
    promptedAt: string | null;
  }>;
  totalMatched: number;
  /** Monotonic authority time used by the read transaction. */
  queryTime: string;
}

/**
 * The newest sessions a boundary admits, at most `limit`, with their external
 * references, for the live read. The count and the rows come from one
 * transaction. No cursor is issued; a larger board is the caller's
 * `result-limit`.
 */
export function listLocalIntegrationLiveRows(
  boundary: LocalIntegrationReadBoundary,
  options: { limit: number; directory?: string; nowMs?: number },
): LocalIntegrationLiveRows {
  if (
    !Number.isSafeInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > 100
  ) {
    throw new RangeError("integration live read limit invalid");
  }
  const proposedNowMs = options.nowMs ?? Date.now();
  const database = openLocalHistory(options.directory);
  try {
    // The same clock discipline as a session page: time advances on its own
    // commit, so a failed read can never roll authority time back.
    transaction(database, () =>
      advanceIntegrationClock(database, proposedNowMs),
    );
    return transaction(database, () => {
      assertLocalIntegrationPersonalAuthority(database);
      const nowMs = advanceIntegrationClock(database, proposedNowMs);
      const now = canonicalTimestamp(nowMs, "query time");
      const admitted = boundaryConditions(boundary, now);
      const totalMatched = countAdmitted(database, admitted);
      const sessions = (
        database
          .prepare(
            `SELECT * FROM local_session
              WHERE ${admitted.conditions.join(" AND ")}
              ORDER BY last_event_at DESC, session_id ASC
              LIMIT ?`,
          )
          .all(...admitted.values, options.limit) as Array<Record<string, unknown>>
      ).map((row) => mapLocalSessionRow(row, NO_USAGE_SHOWN));
      const turns = new Map<string, { outcome: "completed" | "failed"; endedAt: string }>();
      if (sessions.length > 0) {
        for (const row of database
          .prepare(
            `SELECT session_id, outcome, ended_at FROM local_session_turn
              WHERE session_id IN (${sessions.map(() => "?").join(", ")})`,
          )
          .all(...sessions.map((session) => session.sessionId)) as Array<{
            session_id: string;
            outcome: "completed" | "failed";
            ended_at: string;
          }>) {
          turns.set(row.session_id, { outcome: row.outcome, endedAt: row.ended_at });
        }
      }
      const prompts = new Map<string, string>();
      if (sessions.length > 0) {
        for (const row of database
          .prepare(
            `SELECT session_id, prompted_at FROM local_session_prompt
              WHERE session_id IN (${sessions.map(() => "?").join(", ")})`,
          )
          .all(...sessions.map((session) => session.sessionId)) as Array<{
            session_id: string;
            prompted_at: string;
          }>) {
          prompts.set(row.session_id, row.prompted_at);
        }
      }
      return {
        rows: sessions.map((session) => ({
          sessionRef: ensureLocalIntegrationSessionRefIn(database, session.sessionId, now),
          projectRef: ensureLocalIntegrationProjectRefIn(database, session.repoId, now),
          session,
          turn: turns.get(session.sessionId) ?? null,
          promptedAt: prompts.get(session.sessionId) ?? null,
        })),
        totalMatched,
        queryTime: now,
      };
    });
  } finally {
    database.close();
  }
}

export interface LocalIntegrationProjectRepositories {
  rows: Array<{ projectRef: ExternalProjectRef; githubRepository: string | null }>;
  totalMatched: number;
  /** The newest listed project's latest activity, or null when none is listed. */
  newestAt: string | null;
  /** Monotonic authority time used by the read transaction. */
  queryTime: string;
}

/**
 * The projects a boundary admits sessions for, newest activity first, at most
 * `limit`, each with the GitHub name its newest admitted session carried. One
 * statement lists the page, picks each name, and counts every project, so the
 * three describe the same rows: a name comes only from a session the boundary
 * admits, so a date restriction bounds names exactly as it bounds sessions.
 */
export function listLocalIntegrationProjectRepositories(
  boundary: LocalIntegrationReadBoundary,
  options: { limit: number; directory?: string; nowMs?: number },
): LocalIntegrationProjectRepositories {
  if (
    !Number.isSafeInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > 100
  ) {
    throw new RangeError("integration projects read limit invalid");
  }
  const proposedNowMs = options.nowMs ?? Date.now();
  const database = openLocalHistory(options.directory);
  try {
    transaction(database, () =>
      advanceIntegrationClock(database, proposedNowMs),
    );
    return transaction(database, () => {
      assertLocalIntegrationPersonalAuthority(database);
      const nowMs = advanceIntegrationClock(database, proposedNowMs);
      const now = canonicalTimestamp(nowMs, "query time");
      const admitted = boundaryConditions(boundary, now);
      const listed = database
        .prepare(
          `WITH admitted AS (
             SELECT session_id, repo_id, last_event_at FROM local_session
              WHERE ${admitted.conditions.join(" AND ")}
           ),
           projects AS (
             SELECT repo_id, MAX(last_event_at) AS latest FROM admitted GROUP BY repo_id
           ),
           named AS (
             SELECT admitted.repo_id, repository.github_repository,
                    ROW_NUMBER() OVER (
                      PARTITION BY admitted.repo_id
                      ORDER BY admitted.last_event_at DESC, admitted.session_id ASC
                    ) AS rank
               FROM admitted
               JOIN local_session_github_repository AS repository
                 ON repository.session_id = admitted.session_id
           )
           SELECT projects.repo_id, projects.latest, named.github_repository,
                  COUNT(*) OVER () AS matched
             FROM projects
             LEFT JOIN named ON named.repo_id = projects.repo_id AND named.rank = 1
            ORDER BY projects.latest DESC, projects.repo_id ASC
            LIMIT ?`,
        )
        .all(...admitted.values, options.limit) as Array<{
          repo_id: string;
          latest: string;
          github_repository: string | null;
          matched: number;
        }>;
      return {
        rows: listed.map((row) => ({
          projectRef: ensureLocalIntegrationProjectRefIn(database, row.repo_id, now),
          githubRepository: row.github_repository,
        })),
        totalMatched: Number(listed[0]?.matched ?? 0),
        newestAt: listed[0]?.latest ?? null,
        queryTime: now,
      };
    });
  } finally {
    database.close();
  }
}

/**
 * The displayable session an agent's own identity names, or null. Both halves
 * must match: a native id recorded under a different agent is not this session.
 * The native id is a lookup key here and goes nowhere else (ADR 007).
 */
export function readLocalIntegrationSessionByNativeIn(
  database: DatabaseSync,
  agent: string,
  nativeSessionId: string,
): LocalSessionRow | null {
  const row = database
    .prepare(
      `SELECT * FROM local_session
        WHERE session_id = ? AND agent = ? AND ${DISPLAYABLE_SESSION_SQL}`,
    )
    .get(nativeSessionId, agent) as Record<string, unknown> | undefined;
  return row ? mapLocalSessionRow(row, usageReading(database)) : null;
}

export function readLocalIntegrationSession(
  sessionId: string,
  directory?: string,
): LocalSessionRow | null {
  const database = openLocalHistory(directory);
  try {
    return readLocalIntegrationSessionIn(database, sessionId);
  } finally {
    database.close();
  }
}

export function readLocalIntegrationSessionIn(
  database: DatabaseSync,
  sessionId: string,
): LocalSessionRow | null {
  const row = database
    .prepare(
      `SELECT * FROM local_session
        WHERE session_id = ? AND ${DISPLAYABLE_SESSION_SQL}`,
    )
    .get(sessionId) as Record<string, unknown> | undefined;
  return row ? mapLocalSessionRow(row, usageReading(database)) : null;
}

export function localIntegrationObservedWindow(
  boundary: LocalIntegrationReadBoundary,
  options: { directory?: string; nowMs?: number } = {},
): { count: number; first: string | null; last: string | null } {
  const database = openLocalHistory(options.directory);
  try {
    return localIntegrationObservedWindowIn(
      database,
      boundary,
      options.nowMs ?? Date.now(),
    );
  } finally {
    database.close();
  }
}

export function localIntegrationObservedWindowIn(
  database: DatabaseSync,
  boundary: LocalIntegrationReadScope,
  nowMs: number,
): { count: number; first: string | null; last: string | null } {
  const until = boundary.requestedUntil;
  const conditions = [
    DISPLAYABLE_SESSION_SQL,
    "last_event_at >= ?",
    "(last_event_at <= ? OR (last_event_at <= ? AND started_at <= ?))",
  ];
  const values: string[] = [boundary.requestedSince, until, newestOfWindow(until), until];
  if (boundary.repoId !== null) {
    conditions.push("repo_id = ?");
    values.push(boundary.repoId);
  }
  const inside = insideDates(datesOf(boundary), canonicalTimestamp(nowMs, "query time"));
  conditions.push(...inside.conditions);
  values.push(...inside.values);
  const row = database
    .prepare(
      `SELECT COUNT(*) AS count, MIN(last_event_at) AS first,
              MAX(last_event_at) AS last
         FROM local_session
        WHERE ${conditions.join(" AND ")}`,
    )
    .get(...values) as
    { count?: unknown; first?: unknown; last?: unknown } | undefined;
  return {
    count: Number(row?.count ?? 0),
    first:
      row?.first === null || row?.first === undefined
        ? null
        : String(row.first),
    last:
      row?.last === null || row?.last === undefined
        ? null
        : [String(row.last), until].sort()[0]!,
  };
}

export function recordLocalIntegrationQueryAudit(
  principal: LocalIntegrationPrincipal,
  entry: {
    operation:
      | "period_summary"
      | "usage_limits"
      | "list_sessions"
      | "get_session_outcome"
      | "replay_lens"
      | "resolve_session"
      | "preflight"
      | "verify_run"
      | "repo_scoreboard"
      | "live_sessions"
      | "list_projects"
      | "capacity_check"
      | "machine_footprint"
      | "list_resources"
      | "session_footprint"
      | "leak_report";
    result:
      | "ok"
      | "unavailable"
      | "refused"
      | "protocol_error"
      | "internal_error"
      | "oversized";
    httpStatus: number;
    returnedCount: number | null;
    responseBytes: number | null;
    directory?: string;
    nowMs?: number;
  },
): void {
  const database = openLocalHistory(entry.directory);
  try {
    transaction(database, () => {
      const at = canonicalTimestamp(
        advanceIntegrationClock(database, entry.nowMs ?? Date.now()),
        "audit time",
      );
      database
        .prepare(
          `INSERT INTO local_integration_query_audit (
           credential_id, operation, result, http_status,
           returned_count, response_bytes, at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          principal.credentialId,
          entry.operation,
          entry.result,
          entry.httpStatus,
          entry.returnedCount,
          entry.responseBytes,
          at,
        );
    });
  } finally {
    database.close();
  }
}
