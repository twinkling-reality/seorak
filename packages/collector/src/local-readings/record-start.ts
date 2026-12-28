import type { DatabaseSync } from "node:sqlite";
import { TRANSCRIPT_READ_AGENTS } from "@seorak/types";

/** When an event of `local_event AS event` proves that there was a record. */
const PROVEN_AT = `CASE WHEN (SELECT agent FROM local_session WHERE session_id = event.session_id)
       IN (${TRANSCRIPT_READ_AGENTS.map((agent) => `'${agent}'`).join(", ")})
  THEN MAX(event.at, event.captured_at) ELSE event.at END`;

/**
 * When recording began: the first moment that the oldest event, a session's start or an
 * hour of the machine proves. A history that was stored again has the hours of its machine
 * at their own time. No event proves a moment before its own, so only starts from before the
 * other two are read, and of those the oldest hundred: a first look at the transcripts finds
 * fewer that are open, and where more were stored again there is no telling from them.
 * Hosted: `RECORD_START_SQL`.
 */
export function recordStart(database: DatabaseSync): string | null {
  const row = database
    .prepare(
      `WITH bound AS MATERIALIZED (SELECT MIN(at) AS at FROM (
         SELECT * FROM (SELECT ${PROVEN_AT} AS at FROM local_event AS event ORDER BY event.at LIMIT 1)
         UNION ALL SELECT * FROM (
           SELECT at FROM local_event WHERE kind = 'machine.load' ORDER BY at LIMIT 1)))
       SELECT MIN(at) AS at FROM (
         SELECT at FROM bound
         UNION ALL SELECT ${PROVEN_AT} FROM (
           SELECT at, captured_at, session_id FROM local_event
            WHERE kind = 'session.start' AND at < (SELECT at FROM bound) ORDER BY at LIMIT 100) AS event)`,
    )
    .get() as { at: string | null };
  return row.at;
}

/** Whether recording had begun at `at`. */
export function recordedBefore(database: DatabaseSync, at: string): boolean {
  const start = recordStart(database);
  return start !== null && start <= at;
}
