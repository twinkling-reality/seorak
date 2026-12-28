/**
 * The one spelling the local history keeps an event's time in, and how a stored
 * time in any other spelling is read.
 */

/** A four-digit year, 24 characters, `Z`: what `toISOString()` writes for every year a producer can mean. */
const STORED_TIME_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * An event's time as the history stores it: UTC, three fraction digits and `Z`.
 * The shared schema also takes an offset, no fraction, or a longer one, and as text
 * those sort apart from the instant they name. In one spelling text order is instant
 * order, for every reader and every index.
 *
 * It is the parse and the spelling the owner cell applies when it receives the same
 * event (`packages/worker/src/eventIngest.ts`), so both planes order one session the
 * same way: digits past the millisecond are cut, not rounded, and two events inside
 * one millisecond keep the order they arrived in. Only the cell moves a time that is
 * still to come back to the arrival.
 *
 * A time that has no such spelling, such as one an offset moves out of the years 0000
 * to 9999, comes back as given, because a time column cannot be empty.
 */
export function storedTime(at: string): string {
  if (STORED_TIME_SHAPE.test(at)) return at;
  // Cut before the parse: V8 reads `.0999999999`, ten digits that begin with 0, as `.999`.
  const parsed = Date.parse(at.replace(/(\.\d{3})\d+/, "$1"));
  if (!Number.isFinite(parsed)) return at;
  const stored = new Date(parsed).toISOString();
  return STORED_TIME_SHAPE.test(stored) ? stored : at;
}

/** The instant an event's time names, in whole milliseconds; NaN when it names none. */
export function eventTimeMs(at: string): number {
  return Date.parse(storedTime(at));
}

/**
 * SQL for `local_event.at` as `storedTime` spells it. An older build stored the time
 * as the event gave it, so a read that takes the rows of ONE session orders and
 * compares by this instead of by `at`, and an old row takes its place among them.
 *
 * No index holds it. A per-session read finds its rows by `session_id` and sorts them
 * anyway, so that costs it nothing; a read over a period needs its index on `at` and
 * compares the column itself.
 *
 * SQLite reads no offset past 14:59, so an old row with one keeps its text here.
 */
export const EVENT_TIME_SQL = storedTimeSql("at");

/** The same for any other column that holds an event's time, such as a session's start. */
export function storedTimeSql(column: string): string {
  return `(CASE
  WHEN ${column} GLOB '????-??-??T??:??:??.???Z' THEN ${column}
  WHEN ${column} GLOB '*Z' THEN COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', substr(${column}, 1, MIN(23, length(${column}) - 1)) || 'Z'), ${column})
  ELSE COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', substr(${column}, 1, MIN(23, length(${column}) - 6)) || substr(${column}, -6)), ${column})
END)`;
}

/** The most that a time's text and its instant are apart in `EVENT_TIME_SQL`. */
export const OFFSET_REACH_MS = 15 * 60 * 60_000;

/**
 * The dates a reader is limited to, in the stored spelling; null on a side that has none.
 * Never the session row's own times: an event stored late can be dated before them.
 */
export interface EvidenceDates {
  since: string | null;
  until: string | null;
}

/** SQL for a row within those dates: binds `since`, then `until`. Every stored time sorts between '' and '~'. */
export const WITHIN_DATES_SQL = `(${EVENT_TIME_SQL} BETWEEN COALESCE(?, '') AND COALESCE(?, '~'))`;
