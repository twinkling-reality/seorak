/**
 * Which runs are wholly inside the dates a reader is limited to: the one rule that every
 * private read asks, for one run, for a page of them and for the runs of a fold.
 *
 * A run that crosses a date is refused, not cut to it, because nearly all that is said
 * about a run is a sum over the whole of it (ADR 002).
 */
import type { DatabaseSync } from "node:sqlite";
import { RUN_KINDS_AFTER_SQL, RUN_KINDS_BEFORE_SQL } from "@seorak/types";
import { EVENT_TIME_SQL, OFFSET_REACH_MS, storedTimeSql, type EvidenceDates } from "./event-time.ts";

const hourOf = (ms: number): string => new Date(ms).toISOString().slice(0, 13);

/**
 * SQL conditions on a row of `local_session`, and what they bind; none for a reader
 * without dates. The row holds the run's start and its last sign of life, but an event
 * stored late moves neither. So the events are asked as well, and only for a run with an
 * hour close to a date or past it: no index finds the events of a run by their time.
 */
export function insideDates(
  { since, until }: EvidenceDates,
  now: string,
): { conditions: string[]; values: string[] } {
  const conditions: string[] = [];
  const values: string[] = [];
  if (since !== null) {
    conditions.push(
      `${storedTimeSql("started_at")} >= ?`,
      noEvent("<=", RUN_KINDS_BEFORE_SQL, "<"),
    );
    values.push(since, hourOf(Date.parse(since) + OFFSET_REACH_MS), since);
  }
  if (until !== null) {
    conditions.push(
      `${storedTimeSql("last_event_at")} <= ?`,
      noEvent(">=", RUN_KINDS_AFTER_SQL, ">"),
    );
    values.push(until, hourOf(Date.parse(until) - OFFSET_REACH_MS), until);
    // One that is still open can go on past a date that is over.
    if (until < now) conditions.push("ended_at IS NOT NULL");
  }
  return { conditions, values };
}

function noEvent(hours: "<=" | ">=", kinds: string, op: "<" | ">"): string {
  return `NOT (
    EXISTS (SELECT 1 FROM local_hour
             WHERE local_hour.session_id = local_session.session_id AND bucket ${hours} ?)
    AND EXISTS (SELECT 1 FROM local_event
                 WHERE local_event.session_id = local_session.session_id
                   AND kind IN (${kinds}) AND ${EVENT_TIME_SQL} ${op} ?))`;
}

/** Every stored run inside the dates, for a fold that has to leave the others out. Null for
 *  a reader without dates, who may be told of them all. */
export function runsInsideOn(
  database: DatabaseSync,
  dates: EvidenceDates,
  now: string,
): ReadonlySet<string> | null {
  const { conditions, values } = insideDates(dates, now);
  if (conditions.length === 0) return null;
  const rows = database
    .prepare(`SELECT session_id FROM local_session WHERE ${conditions.join(" AND ")}`)
    .all(...values) as Array<{ session_id: string }>;
  return new Set(rows.map((row) => row.session_id));
}

/** Whether one stored run is inside the dates. */
export function isRunInsideOn(
  database: DatabaseSync,
  sessionId: string,
  dates: EvidenceDates,
  now: string,
): boolean {
  const { conditions, values } = insideDates(dates, now);
  if (conditions.length === 0) return true;
  return (
    database
      .prepare(
        `SELECT 1 FROM local_session WHERE session_id = ? AND ${conditions.join(" AND ")}`,
      )
      .get(sessionId, ...values) !== undefined
  );
}
