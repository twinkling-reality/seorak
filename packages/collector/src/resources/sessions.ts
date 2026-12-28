/**
 * The resource ledger's read-only view of history.sqlite (ADR 011 decision
 * 3): which sessions exist and when they last acted or ended, which host
 * process each recorded (`local_session_pid`), and which heavy commands ran
 * when (`machine.command`). Attribution and owner state read these and
 * nothing else from the history.
 *
 * Opened read-only with a short busy timeout, only at the history version it
 * was written for, and closed after each use. It never writes, never upgrades,
 * and never waits on a busy history: any failure is null or empty, and the
 * ledger then knows less, never something false. Every read is bounded.
 * `recentSessions` is null, never empty, when it cannot read or is past its
 * cap: the reclaim runner reads an empty list as no session acting now.
 * `hostBindingsFor` and `boundSessionIds` are null the same way, and
 * `readFailed` says whether any read so far has failed, so an empty answer that
 * was a failed read is never taken for no session. A stored time counts as read
 * `Date.parse` read it as the same instant (`instantOf`): one they do not is
 * null in `recentSessions` when the row is selected, that is when SQLite cannot
 * read it or reads it within the window, and a failed read in `sessions`.
 */
import { existsSync } from "node:fs";
import { DatabaseSync } from "../sqlite.ts";
import { parseSessionEvent } from "@seorak/types/event-validation";
import type { CapacitySessionHostBinding } from "../capacity-processes.ts";
import { localHistoryDatabasePath } from "../paths.ts";

/** The history version these reads were written for; any other is not read. */
export const HISTORY_SCHEMA_VERSION_READ = 19;

const BUSY_TIMEOUT_MS = 250;
const IDS_PER_QUERY = 500;
/** Command rows `commands` reads at most, newest first. */
export const COMMAND_ROWS_MAX = 10_000;
/** Sessions `recentSessions` reads at most; past it the answer is null. */
export const RECENT_SESSIONS_MAX = 1_000;
/** Bindings `hostBindingsFor` reads at most; past it the answer is null. */
export const HOST_BINDINGS_FOR_MAX = 10_000;

export interface SessionView {
  sessionId: string;
  agent: string;
  repoId: string;
  lastEventAtMs: number;
  endedAtMs: number | null;
}

/** One heavy command run (`machine.command`), once per run. */
export interface CommandWindow {
  commandRunId: string;
  /** The process descriptor, such as `node:vitest`. */
  command: string;
  repoId: string | null;
  repoLabel: string | null;
  /** The session the command was joined to, if any. */
  sessionId: string | null;
  agent: string | null;
  startedAtMs: number;
  /** Null while it was still running when last reported. */
  endedAtMs: number | null;
}

export interface SessionSource {
  /**
   * The subset of `ids` that have a recorded host in `local_session_pid`,
   * however old the session. Null when the history cannot be read or is closed.
   */
  boundSessionIds(ids: readonly string[]): Set<string> | null;
  /** The named sessions the history holds; ids it does not hold are absent. */
  sessions(ids: readonly string[]): Map<string, SessionView>;
  /** Command runs reported between the two times, once per run. */
  commands(sinceMs: number, untilMs: number): CommandWindow[];
  close(): void;
}

/** The history as the reclaim runner reads it: the ledger's reads, and one agent's recent sessions. */
export interface HistorySessions extends SessionSource {
  /**
   * One agent's sessions whose last event is at or after `sinceMs`, newest
   * first. Null when the history cannot be read, or when more than
   * `RECENT_SESSIONS_MAX` are read.
   */
  recentSessions(agent: string, sinceMs: number): SessionView[] | null;
  /**
   * The recorded host of every session whose host had one of `pids`, however
   * long ago the session last acted. Null when the history cannot be read,
   * or when more than `HOST_BINDINGS_FOR_MAX` are read.
   */
  hostBindingsFor(pids: readonly number[]): CapacitySessionHostBinding[] | null;
  /**
   * Whether any read of this reader has failed, a read asked after it was
   * closed included, or `sessions` has met a stored time it cannot trust.
   */
  readFailed(): boolean;
}

const msOf = (value: unknown): number | null => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

/** SQL: the instant SQLite reads a stored time as, in whole milliseconds since the epoch, or null when it cannot read it. */
const sqliteMs = (column: string) => `CAST(round((julianday(${column}) - 2440587.5) * 86400000.0) AS INTEGER)`;

/**
 * How far apart, in milliseconds, SQLite and `Date.parse` may read one stored
 * time. SQLite keeps whole milliseconds and rounds finer digits to the nearest
 * one, while `Date.parse` cuts them off, so a time with more digits reads one
 * millisecond apart at most, and no time either reads alike is further apart.
 */
export const TIME_AGREEMENT_MS = 1;

/**
 * The instant a stored time stands for: what `Date.parse` reads it as, when
 * SQLite reads it within `TIME_AGREEMENT_MS` of that. Null when either cannot
 * read it, or they read it further apart: a time with no zone, for one, is UTC
 * to SQLite and local time to `Date.parse`, and trusting either would be a
 * guess. Compared as integer milliseconds, so `julianday`'s floating point
 * error cannot tip a time over the line.
 */
const instantOf = (value: unknown, sqliteValue: unknown): number | null => {
  const ms = msOf(value);
  if (ms === null || typeof sqliteValue !== "number" || !Number.isSafeInteger(sqliteValue)) return null;
  return Math.abs(ms - sqliteValue) <= TIME_AGREEMENT_MS ? ms : null;
};

/** Open the history read-only; null when it is missing, busy, unreadable, or not version 17. */
export function openHistorySessions(directory?: string): HistorySessions | null {
  let database: DatabaseSync;
  try {
    const path = localHistoryDatabasePath(directory);
    if (!existsSync(path)) return null;
    // `readOnly` is a runtime option the bundled Node typings predate (as in store.ts).
    database = new DatabaseSync(path, { readOnly: true } as unknown as ConstructorParameters<typeof DatabaseSync>[1]);
  } catch {
    return null;
  }
  try {
    database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const version = Number(
      (database.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined)?.user_version,
    );
    if (version !== HISTORY_SCHEMA_VERSION_READ) {
      database.close();
      return null;
    }
  } catch {
    try {
      database.close();
    } catch {
      // Already unusable.
    }
    return null;
  }

  let open = true;
  let failed = false;
  const guarded = <T>(fallback: T, read: () => T): T => {
    if (!open) {
      failed = true;
      return fallback;
    }
    try {
      return read();
    } catch {
      failed = true;
      return fallback;
    }
  };
  const binding = (row: { session_id: unknown; pid: unknown; process_started_at_ms: unknown }): CapacitySessionHostBinding | null => {
    const pid = Number(row.pid);
    const startedAtMs = Number(row.process_started_at_ms);
    if (typeof row.session_id !== "string" || !Number.isSafeInteger(pid) || !Number.isFinite(startedAtMs)) return null;
    return { sessionId: row.session_id, pid, startedAtMs };
  };

  return {
    boundSessionIds(ids) {
      return guarded<Set<string> | null>(null, () => {
        const unique = [...new Set(ids)];
        const out = new Set<string>();
        if (unique.length === 0) return out;
        // One snapshot across every chunk so concurrent writes cannot tear across queries.
        database.exec("BEGIN");
        try {
          for (let start = 0; start < unique.length; start += IDS_PER_QUERY) {
            const chunk = unique.slice(start, start + IDS_PER_QUERY);
            const rows = database
              .prepare(
                `SELECT DISTINCT session_id FROM local_session_pid WHERE session_id IN (${chunk.map(() => "?").join(", ")})`,
              )
              .all(...chunk) as Array<{ session_id: unknown }>;
            for (const row of rows) {
              if (typeof row.session_id === "string") out.add(row.session_id);
            }
          }
        } finally {
          database.exec("ROLLBACK");
        }
        return out;
      });
    },

    hostBindingsFor(pids) {
      return guarded<CapacitySessionHostBinding[] | null>(null, () => {
        const unique = [...new Set(pids)].filter((pid) => Number.isSafeInteger(pid));
        const out: CapacitySessionHostBinding[] = [];
        let read = 0;
        // One snapshot for every chunk, so a binding moved from one pid to another between two queries is still read once.
        database.exec("BEGIN");
        try {
          for (let start = 0; start < unique.length; start += IDS_PER_QUERY) {
            const chunk = unique.slice(start, start + IDS_PER_QUERY);
            const rows = database
              .prepare(
                `SELECT session_id, pid, process_started_at_ms
                   FROM local_session_pid WHERE pid IN (${chunk.map(() => "?").join(", ")})
                  LIMIT ?`,
              )
              .all(...chunk, HOST_BINDINGS_FOR_MAX - read + 1) as Array<{ session_id: unknown; pid: unknown; process_started_at_ms: unknown }>;
            read += rows.length;
            if (read > HOST_BINDINGS_FOR_MAX) return null;
            for (const row of rows) {
              const found = binding(row);
              if (found !== null) out.push(found);
            }
          }
        } finally {
          database.exec("ROLLBACK");
        }
        return out;
      });
    },

    sessions(ids) {
      return guarded(new Map<string, SessionView>(), () => {
        const out = new Map<string, SessionView>();
        const unique = [...new Set(ids)];
        for (let start = 0; start < unique.length; start += IDS_PER_QUERY) {
          const chunk = unique.slice(start, start + IDS_PER_QUERY);
          const rows = database
            .prepare(
              `SELECT session_id, agent, repo_id, last_event_at, ended_at,
                      ${sqliteMs("last_event_at")} AS last_event_sqlite_ms, ${sqliteMs("ended_at")} AS ended_sqlite_ms
                 FROM local_session WHERE session_id IN (${chunk.map(() => "?").join(", ")})`,
            )
            .all(...chunk) as Array<Record<string, unknown>>;
          for (const row of rows) {
            if (typeof row.session_id !== "string") continue;
            // A session whose times cannot be trusted is left out, and the read counts as failed: left out alone, it
            // would read as a session the history does not hold.
            const lastEventAtMs = instantOf(row.last_event_at, row.last_event_sqlite_ms);
            const endedAtMs = row.ended_at === null ? null : instantOf(row.ended_at, row.ended_sqlite_ms);
            if (lastEventAtMs === null || (row.ended_at !== null && endedAtMs === null)) {
              failed = true;
              continue;
            }
            out.set(row.session_id, {
              sessionId: row.session_id,
              agent: String(row.agent),
              repoId: String(row.repo_id),
              lastEventAtMs,
              endedAtMs,
            });
          }
        }
        return out;
      });
    },

    recentSessions(agent, sinceMs) {
      return guarded<SessionView[] | null>(null, () => {
        // Stored times compare as the instants they stand for, never as text, since a row an older build wrote may keep
        // another offset; a second's slack, then the exact cut on the parsed time. A time SQLite cannot read is selected
        // too, so that it answers null. One SQLite and `Date.parse` read further apart than TIME_AGREEMENT_MS answers null
        // when the row is selected, that is when SQLite reads it within the window: a row SQLite reads as older is not.
        const rows = database
          .prepare(
            `SELECT session_id, agent, repo_id, last_event_at, ended_at,
                    ${sqliteMs("last_event_at")} AS last_event_sqlite_ms, ${sqliteMs("ended_at")} AS ended_sqlite_ms
               FROM local_session
              WHERE agent = ? AND (julianday(last_event_at) IS NULL OR julianday(last_event_at) >= julianday(?))
              ORDER BY julianday(last_event_at) DESC, session_id
              LIMIT ?`,
          )
          .all(agent, new Date(sinceMs - 1_000).toISOString(), RECENT_SESSIONS_MAX + 1) as Array<Record<string, unknown>>;
        if (rows.length > RECENT_SESSIONS_MAX) return null;
        const out: SessionView[] = [];
        for (const row of rows) {
          const lastEventAtMs = instantOf(row.last_event_at, row.last_event_sqlite_ms);
          const endedAtMs = row.ended_at === null ? null : instantOf(row.ended_at, row.ended_sqlite_ms);
          if (lastEventAtMs === null || (row.ended_at !== null && endedAtMs === null)) return null;
          if (typeof row.session_id !== "string" || lastEventAtMs < sinceMs) continue;
          out.push({ sessionId: row.session_id, agent: String(row.agent), repoId: String(row.repo_id), lastEventAtMs, endedAtMs });
        }
        return out;
      });
    },

    commands(sinceMs, untilMs) {
      return guarded<CommandWindow[]>([], () => {
        // The IN term repeats the partial index's own filter, so the index serves the read. The
        // equality keeps machine.load rows from using up the limit.
        const rows = database
          .prepare(
            `SELECT payload_json FROM local_event
              WHERE kind IN ('machine.load', 'machine.command') AND kind = 'machine.command'
                AND at >= ? AND at <= ?
              ORDER BY at DESC, local_seq DESC
              LIMIT ?`,
          )
          .all(new Date(sinceMs).toISOString(), new Date(untilMs).toISOString(), COMMAND_ROWS_MAX) as Array<{
          payload_json: unknown;
        }>;
        const runs = new Map<string, CommandWindow>();
        for (const row of rows) {
          let event: ReturnType<typeof parseSessionEvent> = null;
          try {
            event = parseSessionEvent(JSON.parse(String(row.payload_json)));
          } catch {
            event = null;
          }
          if (event === null || event.kind !== "machine.command") continue;
          const startedAtMs = msOf(event.startedAt);
          if (startedAtMs === null) continue;
          const window: CommandWindow = {
            commandRunId: event.commandRunId,
            command: event.command,
            repoId: event.repoId,
            repoLabel: event.repoLabel,
            sessionId: event.joinedSessionId,
            agent: event.agent,
            startedAtMs,
            endedAtMs: msOf(event.endedAt),
          };
          // Newest report first; an ended report beats a running one.
          const seen = runs.get(window.commandRunId);
          if (seen === undefined || (seen.endedAtMs === null && window.endedAtMs !== null)) {
            runs.set(window.commandRunId, window);
          }
        }
        return [...runs.values()];
      });
    },

    readFailed() {
      return failed;
    },

    close() {
      if (!open) return;
      open = false;
      try {
        database.close();
      } catch {
        // Already closed.
      }
    },
  };
}
