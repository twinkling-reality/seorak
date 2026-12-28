/**
 * What each session's agent said it can report. It stands apart from the other session
 * reads because the session-end hook loads it, and must not load the stores they need.
 */
import type { DatabaseSync } from "node:sqlite";
import type { SessionCapabilities } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";

/**
 * The capabilities each session declared on its FIRST retained `session.start`.
 * A session absent from the map declared none, or its start could not be parsed;
 * either way it cannot authorize a reporting claim.
 */
export function readLocalDeclaredCapabilitiesIn(
  database: DatabaseSync,
  sessionIds: readonly string[],
): Map<string, SessionCapabilities | undefined> {
  const declaredBySession = new Map<string, SessionCapabilities | undefined>();
  if (sessionIds.length === 0) return declaredBySession;
  const placeholders = sessionIds.map(() => "?").join(", ");
  const starts = database
    .prepare(
      `SELECT event.session_id, event.payload_json
         FROM local_event AS event
        WHERE event.kind = 'session.start'
          AND event.session_id IN (${placeholders})
          AND event.local_seq = (
            SELECT MIN(first.local_seq)
              FROM local_event AS first
             WHERE first.session_id = event.session_id
               AND first.kind = 'session.start'
          )`,
    )
    .all(...sessionIds) as Array<{
      session_id?: unknown;
      payload_json?: unknown;
    }>;
  for (const start of starts) {
    try {
      const event = parseSessionEvent(JSON.parse(String(start.payload_json)));
      if (event?.kind === "session.start") {
        declaredBySession.set(String(start.session_id), event.capabilities);
      }
    } catch {
      // A malformed retained start cannot authorize a reporting claim.
    }
  }
  return declaredBySession;
}
