/**
 * History counts, deterministic keyset session paging, and raw event replay
 * reads over `history.sqlite`.
 */
import { ACCOUNT_REF_PATTERN, type SessionEvent } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { EVENT_TIME_SQL } from "./event-time.ts";
import { openLocalHistory } from "./schema.ts";
import {
  DISPLAYABLE_SESSION_SQL,
  mapSession,
  type LocalHistoryCounts,
  type LocalSessionRow,
} from "./types.ts";
import { usageReading } from "../usage-counting.ts";


export function localHistoryCounts(directory?: string): LocalHistoryCounts {
  const database = openLocalHistory(directory);
  try {
    const scalar = (sql: string): number =>
      Number(
        (database.prepare(sql).get() as { count?: unknown } | undefined)
          ?.count ?? 0,
      );
    const sessionCounts = database
      .prepare(
        `SELECT COUNT(*) AS sessions,
                COALESCE(SUM(CASE WHEN ended_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS completed
           FROM local_session
          WHERE ${DISPLAYABLE_SESSION_SQL}`,
      )
      .get() as { sessions?: unknown; completed?: unknown } | undefined;
    return {
      events: scalar("SELECT COUNT(*) AS count FROM local_event"),
      // The two USER-FACING session counts refuse the manufactured rows the
      // daemon sweep opens; the sync-pending counts below deliberately do not,
      // because they describe work the delivery path still owes.
      sessions: Number(sessionCounts?.sessions ?? 0),
      completedSessions: Number(sessionCounts?.completed ?? 0),
      pendingSessions: scalar(
        "SELECT COUNT(*) AS count FROM local_session WHERE dirty = 1",
      ),
      pendingTransitions: scalar(
        "SELECT COUNT(*) AS count FROM local_transition WHERE synced = 0",
      ),
      pendingHours: scalar(
        "SELECT COUNT(*) AS count FROM local_hour WHERE dirty = 1",
      ),
    };
  } finally {
    database.close();
  }
}

/**
 * The keyset a local session page resumes from. Opaque to callers, and
 * deliberately carrying only the `(last_event_at, session_id)` pair the
 * ordering already exposes  -  a cursor is not a place to smuggle state.
 */
/**
 * NUL joins the two halves because no timestamp or session id can contain it,
 * and it is written as an ESCAPE rather than a literal: a raw NUL byte in the
 * source makes this whole file binary to `grep` and `file`, which silently
 * hides every symbol in it from anyone auditing the module.
 */
const CURSOR_SEPARATOR = "\u0000";

export function encodeLocalSessionCursor(
  lastEventAt: string,
  sessionId: string,
): string {
  return Buffer.from(
    `${lastEventAt}${CURSOR_SEPARATOR}${sessionId}`,
    "utf8",
  ).toString("base64url");
}

export function decodeLocalSessionCursor(
  cursor: string | null | undefined,
): { lastEventAt: string; sessionId: string } | null {
  if (!cursor) return null;
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  const separator = decoded.indexOf(CURSOR_SEPARATOR);
  if (separator <= 0) return null;
  return {
    lastEventAt: decoded.slice(0, separator),
    sessionId: decoded.slice(separator + 1),
  };
}

export interface LocalSessionQuery {
  limit?: number;
  /** Resume point from a previous page. Omit for the first page. */
  cursor?: string | null;
  /** Only the sessions of these repositories. */
  repoIds?: readonly string[] | null;
  accountRef?: string | null;
  directory?: string;
}

/**
 * One bounded, deterministic page of local sessions, newest activity first.
 *
 * It used to take a `limit` capped at 500 and offer no way to ask for the next
 * page, which quietly contradicted the promise that a user can read the
 * COMPLETE local history their device holds (docs/specs/pricing.md). The cap is
 * still here  -  an unbounded read of years of history is not a kindness  -  but it
 * is now a page size rather than a ceiling, and `nextCursor` is the rest.
 */
export function listLocalSessionPageOn(
  database: ReturnType<typeof openLocalHistory>,
  options: Omit<LocalSessionQuery, "directory"> = {},
): {
  sessions: LocalSessionRow[];
  nextCursor: string | null;
} {
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  const conditions = [DISPLAYABLE_SESSION_SQL];
  const params: Array<string | number> = [];
  if (options.repoIds) {
    conditions.push(`repo_id IN (${options.repoIds.map(() => "?").join(", ")})`);
    params.push(...options.repoIds);
  }
  if (options.accountRef && ACCOUNT_REF_PATTERN.test(options.accountRef)) {
    conditions.push(
      "EXISTS (SELECT 1 FROM local_session_account a WHERE a.session_id = local_session.session_id AND a.account_ref = ?)",
    );
    params.push(options.accountRef);
  }
  const from = decodeLocalSessionCursor(options.cursor);
  if (from !== null) {
    conditions.push(
      "(last_event_at < ? OR (last_event_at = ? AND session_id > ?))",
    );
    params.push(from.lastEventAt, from.lastEventAt, from.sessionId);
  }
  const rows = database
    .prepare(
      `SELECT * FROM local_session
        WHERE ${conditions.join(" AND ")}
        ORDER BY last_event_at DESC, session_id
        LIMIT ?`,
    )
    .all(...params, limit + 1) as Array<Record<string, unknown>>;
  const page = rows.slice(0, limit);
  const usage = usageReading(database);
  const last = page.at(-1);
  return {
    sessions: page.map((row) => mapSession(row, usage)),
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeLocalSessionCursor(
            String(last.last_event_at),
            String(last.session_id),
          )
        : null,
  };
}

export function listLocalSessionPage(options: LocalSessionQuery = {}): {
  sessions: LocalSessionRow[];
  nextCursor: string | null;
} {
  const database = openLocalHistory(options.directory);
  try {
    return listLocalSessionPageOn(database, options);
  } finally {
    database.close();
  }
}

/** The first page only. Kept for the report and the terminal, which want a
 *  recent slice rather than a traversal. */
export function listLocalSessions(
  options: { limit?: number; directory?: string } = {},
): LocalSessionRow[] {
  return listLocalSessionPage(options).sessions;
}

export function replayLocalSession(
  sessionId: string,
  directory?: string,
): SessionEvent[] {
  const database = openLocalHistory(directory);
  try {
    return database
      .prepare(
        `SELECT payload_json FROM local_event WHERE session_id = ? ORDER BY ${EVENT_TIME_SQL}, local_seq`,
      )
      .all(sessionId)
      .flatMap((row) => {
        try {
          const event = parseSessionEvent(
            JSON.parse(
              String((row as { payload_json?: unknown }).payload_json),
            ),
          );
          return event === null ? [] : [event];
        } catch {
          return [];
        }
      });
  } finally {
    database.close();
  }
}

