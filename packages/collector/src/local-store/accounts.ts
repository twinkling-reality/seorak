/**
 * Multi-account local session attribution in `history.sqlite`, and how many sessions
 * each account has. What they used is `local-readings/account-activity.ts`.
 */
import type { DatabaseSync, StatementResultingChanges } from "node:sqlite";
import { ACCOUNT_REF_PATTERN, type AccountRef } from "@seorak/types";
import { openLocalHistory } from "./schema.ts";
import { DISPLAYABLE_SESSION_SQL, transaction } from "./types.ts";


export interface LocalAccountSessions {
  /** Heard from in the last 30 minutes, not ended and not waiting for the developer. */
  activeSessionCount: number;
  /** The same, but one that waits counts too: its next answer spends quota within seconds. */
  hasOpenSession: boolean;
  lastActivityAt: string | null;
  sessionCount5h: number;
  sessionCount7d: number;
}

const ACTIVE_SESSION_SILENCE_MS = 30 * 60 * 1000;
export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/** Record a session's opaque salted `accountRef` into `local_session_account`. */
export function recordLocalSessionAccount(
  sessionId: string,
  accountRef: string,
  directory?: string,
  recordedAt: string = new Date().toISOString(),
): boolean {
  if (
    !sessionId ||
    sessionId.length > 256 ||
    !ACCOUNT_REF_PATTERN.test(accountRef)
  ) {
    return false;
  }
  const database = openLocalHistory(directory);
  try {
    const result = database
      .prepare(
        `INSERT INTO local_session_account (session_id, account_ref, recorded_at)
         VALUES (?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET
           account_ref = excluded.account_ref,
           recorded_at = excluded.recorded_at`,
      )
      .run(sessionId, accountRef, recordedAt) as StatementResultingChanges;
    return Number(result.changes) >= 1;
  } finally {
    database.close();
  }
}

/**
 * Record multiple `(sessionId, accountRef)` bindings in a single transaction,
 * preserving any existing attribution (`INSERT OR IGNORE`).
 */
export function recordLocalSessionAccountsIfMissing(
  entries: ReadonlyArray<{ sessionId: string; accountRef: string; recordedAt?: string }>,
  directory?: string,
  defaultRecordedAt: string = new Date().toISOString(),
): number {
  const valid = entries.filter(
    (entry) =>
      entry.sessionId.length > 0 &&
      entry.sessionId.length <= 256 &&
      ACCOUNT_REF_PATTERN.test(entry.accountRef),
  );
  if (valid.length === 0) return 0;
  const database = openLocalHistory(directory);
  try {
    return transaction(database, () => {
      const stmt = database.prepare(
        `INSERT OR IGNORE INTO local_session_account (session_id, account_ref, recorded_at)
         VALUES (?, ?, ?)`,
      );
      let written = 0;
      for (const entry of valid) {
        const result = stmt.run(
          entry.sessionId,
          entry.accountRef,
          entry.recordedAt ?? defaultRecordedAt,
        ) as StatementResultingChanges;
        if (Number(result.changes) >= 1) written += 1;
      }
      return written;
    });
  } finally {
    database.close();
  }
}

/** Read session -> accountRef mappings from an already-open local history DB. */
export function readLocalSessionAccountsIn(
  database: DatabaseSync,
  sessionIds?: readonly string[],
): Map<string, AccountRef> {
  const out = new Map<string, AccountRef>();
  if (sessionIds !== undefined && sessionIds.length === 0) return out;
  const collect = (rows: Array<{ session_id?: unknown; account_ref?: unknown }>) => {
    for (const row of rows) {
      if (
        typeof row.session_id === "string" &&
        typeof row.account_ref === "string" &&
        ACCOUNT_REF_PATTERN.test(row.account_ref)
      ) {
        out.set(row.session_id, row.account_ref as AccountRef);
      }
    }
  };
  if (sessionIds === undefined) {
    collect(
      database
        .prepare("SELECT session_id, account_ref FROM local_session_account")
        .all() as Array<{ session_id?: unknown; account_ref?: unknown }>,
    );
    return out;
  }
  const CHUNK = 500;
  for (let i = 0; i < sessionIds.length; i += CHUNK) {
    const slice = sessionIds.slice(i, i + CHUNK);
    collect(
      database
        .prepare(
          `SELECT session_id, account_ref FROM local_session_account
            WHERE session_id IN (${slice.map(() => "?").join(", ")})`,
        )
        .all(...slice) as Array<{ session_id?: unknown; account_ref?: unknown }>,
    );
  }
  return out;
}

/**
 * How many sessions each opaque `accountRef` has now and had in the trailing 5h / 7d,
 * and when it last did something. Read-only on an open DB.
 */
export function readLocalAccountSessionsIn(
  database: DatabaseSync,
  nowMs: number = Date.now(),
): Map<AccountRef, LocalAccountSessions> {
  const out = new Map<AccountRef, LocalAccountSessions>();
  const activeCutoffIso = new Date(nowMs - ACTIVE_SESSION_SILENCE_MS).toISOString();
  const sessionRows = database
    .prepare(
      `SELECT a.account_ref AS account_ref,
              SUM(CASE WHEN s.ended_at IS NULL AND s.awaiting_input = 0 AND s.last_event_at >= ? THEN 1 ELSE 0 END) AS active_count,
              MAX(s.ended_at IS NULL AND s.last_event_at >= ?) AS has_open,
              SUM(CASE WHEN s.last_event_at >= ? THEN 1 ELSE 0 END) AS count_5h,
              SUM(CASE WHEN s.last_event_at >= ? THEN 1 ELSE 0 END) AS count_7d,
              MAX(s.last_event_at) AS last_activity_at
         FROM local_session_account a
         JOIN local_session s ON s.session_id = a.session_id
        GROUP BY a.account_ref`,
    )
    .all(
      activeCutoffIso,
      activeCutoffIso,
      new Date(nowMs - FIVE_HOURS_MS).toISOString(),
      new Date(nowMs - SEVEN_DAYS_MS).toISOString(),
    ) as Array<Record<string, unknown>>;

  for (const row of sessionRows) {
    const ref = row.account_ref;
    if (typeof ref !== "string" || !ACCOUNT_REF_PATTERN.test(ref)) continue;
    out.set(ref as AccountRef, {
      activeSessionCount: Number(row.active_count ?? 0),
      hasOpenSession: Number(row.has_open ?? 0) === 1,
      sessionCount5h: Number(row.count_5h ?? 0),
      sessionCount7d: Number(row.count_7d ?? 0),
      lastActivityAt: typeof row.last_activity_at === "string" ? row.last_activity_at : null,
    });
  }
  return out;
}
