/**
 * landed-commits.ts - what sessions landed, read from their `session.delta` rows.
 *
 * A session can store several of these rows, and `countsFromFirstStart` (@seorak/types)
 * says which of them hold the commits of the rows before them. `LandedCommits` turns
 * every row into the commits it adds, and a `LandedTally` adds those up per session.
 * Every reader counts with these two, so that a session and its commits count once, in
 * the window and the project of the row that first reported them.
 *
 * Mirrors `packages/worker/src/eventlog/landedCommits.ts` rule for rule.
 */
import type { DatabaseSync } from "node:sqlite";
import { countsFromFirstStart, type SessionDeltaEvent } from "@seorak/types";

export type LandedRow = Pick<SessionDeltaEvent, "eventId" | "sessionId" | "at" | "commitsLanded">;

/** Reads the rows of any number of sessions, those of one session oldest first. */
export class LandedCommits {
  /** The most commits that a session has reported so far. */
  readonly #reported = new Map<string, number>();
  readonly #reportedBefore: (sessionId: string) => number;

  /** `reportedBefore` answers the most commits that a session's rows before the window
   *  have reported. It is asked once, and only for a session that counts from its first
   *  start. */
  constructor(reportedBefore: (sessionId: string) => number = () => 0) {
    this.#reportedBefore = reportedBefore;
  }

  /**
   * The commits that this row adds, or null when it does not know them. A count from the
   * first start that is lower than an earlier one takes nothing back, because HEAD was on
   * another branch, or commits were squashed or reset. What landed since cannot be told.
   */
  addedBy(row: LandedRow): number | null {
    if (row.commitsLanded === undefined) return null;
    if (!countsFromFirstStart(row.eventId)) return row.commitsLanded;
    const reported =
      this.#reported.get(row.sessionId) ?? this.#reportedBefore(row.sessionId);
    this.#reported.set(row.sessionId, Math.max(reported, row.commitsLanded));
    return row.commitsLanded < reported ? null : row.commitsLanded - reported;
  }
}

/** The commits of one window, project or agent, per session. */
export class LandedTally {
  readonly #bySession = new Map<string, { commits: number; unknown: boolean }>();

  /** `added` is what `LandedCommits` read from `row`. */
  add(row: LandedRow, added: number | null): void {
    const session = this.#bySession.get(row.sessionId) ?? { commits: 0, unknown: false };
    this.#bySession.set(row.sessionId, session);
    if (added === null) {
      session.unknown = true;
      return;
    }
    session.commits += added;
    // It counts from the first start, so it knows what the rows before it did not.
    if (countsFromFirstStart(row.eventId)) session.unknown = false;
  }

  /**
   * The commits a session landed, or null when that cannot be told. A stretch without a
   * count may have landed some, so it takes a zero away but not the commits that are known.
   */
  commitsOf(sessionId: string): number | null {
    const session = this.#bySession.get(sessionId);
    if (session === undefined) return null;
    if (session.commits > 0) return session.commits;
    return session.unknown ? null : 0;
  }

  /** Every session whose commits are known, with 1 or 0 for whether it shipped. */
  shipping(): Map<string, { shipped: number; determinable: number }> {
    const sessions = new Map<string, { shipped: number; determinable: number }>();
    for (const sessionId of this.#bySession.keys()) {
      const commits = this.commitsOf(sessionId);
      if (commits !== null) sessions.set(sessionId, { shipped: commits > 0 ? 1 : 0, determinable: 1 });
    }
    return sessions;
  }

  /** `commits` is null, never 0, when no session's commits are known. */
  totals(): { shipped: number; determinable: number; commits: number | null } {
    let shipped = 0;
    let determinable = 0;
    let commits = 0;
    for (const sessionId of this.#bySession.keys()) {
      const landed = this.commitsOf(sessionId);
      if (landed === null) continue;
      determinable += 1;
      commits += landed;
      if (landed > 0) shipped += 1;
    }
    return { shipped, determinable, commits: determinable === 0 ? null : commits };
  }
}

/** The sessions with a delta among `rows` that counts from the first start. */
export function sessionsCountedFromFirstStart(
  rows: Iterable<{ session_id: string; kind: string; payload_json: string }>,
): Set<string> {
  const sessions = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "session.delta" || sessions.has(row.session_id)) continue;
    try {
      const { eventId } = JSON.parse(row.payload_json) as { eventId?: unknown };
      if (typeof eventId === "string" && countsFromFirstStart(eventId)) sessions.add(row.session_id);
    } catch {
      // The folds skip a row that cannot be read as well.
    }
  }
  return sessions;
}

/** The commits that one session landed, from its rows in any order: all of them, or those
 *  of some dates with `reportedBefore` for the rows before them. */
export function commitsLandedIn(
  rows: readonly LandedRow[],
  reportedBefore?: (sessionId: string) => number,
): number | null {
  const landed = new LandedCommits(reportedBefore);
  const tally = new LandedTally();
  for (const row of [...rows].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    tally.add(row, landed.addedBy(row));
  }
  return rows.length === 0 ? null : tally.commitsOf(rows[0]!.sessionId);
}

/**
 * What `LandedCommits` asks for sessions that ended before `before` too: the highest count
 * that is stored before it, or 0. The list of kinds repeats the condition of
 * idx_local_event_session_kind_at: SQLite takes a partial index only then, and reads the
 * whole session otherwise.
 */
export function commitsReportedBefore(
  database: DatabaseSync,
  before: string,
): (sessionId: string) => number {
  const statement = database.prepare(
    `SELECT payload_json FROM local_event
      WHERE session_id = ? AND kind = 'session.delta' AND at < ?
        AND kind IN ('session.delta', 'session.end', 'session.integrity', 'session.linesurvival')`,
  ) as unknown as {
    iterate(sessionId: string, before: string): Iterable<{ payload_json: string }>;
  };
  return (sessionId) => {
    let highest = 0;
    for (const { payload_json } of statement.iterate(sessionId, before)) {
      try {
        const { commitsLanded } = JSON.parse(payload_json) as { commitsLanded?: unknown };
        if (typeof commitsLanded === "number") highest = Math.max(highest, commitsLanded);
      } catch {
        // Every reader skips a row that cannot be read.
      }
    }
    return highest;
  };
}
