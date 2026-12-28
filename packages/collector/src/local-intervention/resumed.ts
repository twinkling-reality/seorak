/**
 * resumed.ts: when a session went on after its end, and whether it is at work.
 *
 * Mirrors `packages/worker/src/sessionReducer.ts` rule for rule. The worker keeps both
 * readings in the session's state, this plane takes them from the event log, and
 * `scripts/check-watch-parity.test.mjs` holds the two together.
 */
import type { DatabaseSync } from "node:sqlite";
import { ABANDONED_THRESHOLD_MS, type SessionSummary } from "@seorak/types";
import { EVENT_TIME_SQL } from "../local-store/event-time.ts";

// The list repeats the condition of idx_local_event_session_kind_at. SQLite takes a partial
// index only then, and reads the whole session otherwise.
const HAS_ENDED_SQL = `
  SELECT 1 FROM local_event
   WHERE session_id = ? AND kind = 'session.end'
     AND kind IN ('session.delta', 'session.end', 'session.integrity', 'session.linesurvival')
   LIMIT 1
`;

const LIVENESS_SQL = `
  SELECT kind, at, captured_at FROM local_event
   WHERE session_id = ?
     AND kind IN ('session.start', 'tool.call', 'session.end',
                  'session.notification', 'session.turn')
   ORDER BY local_seq
`;

// Newest arrival first, so that a session at work answers with its last few rows.
const HAS_CALL_SINCE_SQL = `
  SELECT 1 FROM local_event
   WHERE session_id = ? AND kind = 'tool.call' AND ${EVENT_TIME_SQL} >= ?
   ORDER BY local_seq DESC
   LIMIT 1
`;

const TURN_AND_PROMPT_SQL = `
  SELECT (SELECT ended_at FROM local_session_turn WHERE session_id = :session) AS turn_ended_at,
         (SELECT prompted_at FROM local_session_prompt WHERE session_id = :session) AS prompted_at
`;

/** When a session went on after the last end it reported. */
export interface Resumed {
  at: string;
}

/**
 * The time of the new start or the tool call that opened a session again after its last
 * end, or null for one that never went on. Reads the reports in the order they arrived,
 * as `projectEvent` took them in, because a late one opens nothing. Only a session that
 * has ended before pays for that read.
 */
export function resumedOn(database: DatabaseSync, sessionId: string): Resumed | null {
  if (database.prepare(HAS_ENDED_SQL).get(sessionId) === undefined) return null;
  let resumedAt: string | null = null;
  let endedMs: number | null = null;
  let newestMs = Number.NEGATIVE_INFINITY;
  let [firstStartMs, newestStartMs] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  let newestCallOrEndMs = Number.NEGATIVE_INFINITY;
  const statement = database.prepare(LIVENESS_SQL) as unknown as {
    iterate(sessionId: string): Iterable<{ kind: string; at: string; captured_at: string }>;
  };
  for (const { kind, at, captured_at } of statement.iterate(sessionId)) {
    const atMs = Date.parse(at);
    // A time the clock had not reached yet was written before it was set back.
    const isNewest = atMs >= newestMs || newestMs > Date.parse(captured_at);
    if (kind === "session.end") {
      // An end that arrives late says nothing about a session that started again, finished
      // a tool call or ended after it.
      const startedAgain = newestStartMs > firstStartMs && newestStartMs > atMs;
      if (isNewest || !(startedAgain || newestCallOrEndMs > atMs)) endedMs = atMs;
    } else if (endedMs !== null && isNewest && (kind === "session.start" || kind === "tool.call")) {
      resumedAt = at;
      endedMs = null;
    }
    if (kind === "session.start") {
      firstStartMs = Math.min(firstStartMs, atMs);
      newestStartMs = Math.max(newestStartMs, atMs);
    } else if (kind === "tool.call" || kind === "session.end") {
      newestCallOrEndMs = Math.max(newestCallOrEndMs, atMs);
    }
    newestMs = Math.max(newestMs, atMs);
  }
  return resumedAt === null ? null : { at: resumedAt };
}

/**
 * Whether a session is at work, or was at most 30 minutes before its newest report. A
 * later start and an idle reminder open a closed session too, but nothing has happened
 * in it then, so no watch may read its old numbers as news. After an end that it
 * reported, only what came since then counts. A report from before this computer's clock
 * was set back can be dated ahead of `nowMs`, and hides no work either.
 */
export function showsNewWork(
  database: DatabaseSync,
  summary: SessionSummary,
  resumed: Resumed | null,
  nowMs: number,
): boolean {
  if (summary.awaitingInput === true) return true;
  const sinceMs = Math.max(
    Date.parse(resumed?.at ?? summary.startedAt),
    Math.min(Date.parse(summary.lastEventAt), nowMs) - ABANDONED_THRESHOLD_MS + 1,
  );
  const isRecent = (at: unknown): boolean => typeof at === "string" && Date.parse(at) >= sinceMs;
  if (resumed === null && isRecent(summary.startedAt)) return true;
  const row = database.prepare(TURN_AND_PROMPT_SQL).get({ session: summary.sessionId }) as
    | { turn_ended_at: unknown; prompted_at: unknown }
    | undefined;
  return (
    isRecent(row?.turn_ended_at) ||
    isRecent(row?.prompted_at) ||
    database
      .prepare(HAS_CALL_SINCE_SQL)
      .get(summary.sessionId, new Date(sinceMs).toISOString()) !== undefined
  );
}

/** The summary for `long_session`, which counts from when the session went on. */
export function sinceResumed(summary: SessionSummary, resumed: Resumed | null): SessionSummary {
  if (resumed === null) return summary;
  const elapsedMs = Date.parse(summary.lastEventAt) - Date.parse(resumed.at);
  return { ...summary, elapsedSeconds: Math.max(0, Math.floor(elapsedMs / 1000)) };
}
