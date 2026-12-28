/**
 * The spans a reading is measured with. One copy, so two answers cannot call the
 * same reading fresh and stale.
 */
export const DAY_MS = 24 * 60 * 60 * 1_000;
export const FRESHNESS_MS = 5 * 60_000;

/**
 * How far past a window's end a session's newest event may be for the session to be of
 * the window. A read fixes its instant, hands its fold to a worker, and the rows are
 * read there a moment later. A session that stored an event in between went on, it did
 * not leave the window. Of a time further ahead, nothing here can be the cause.
 */
const HANDOVER_MS = 60_000;

/** The latest newest event of a session of the window that ends at `until`. */
export function newestOfWindow(until: string): string {
  return new Date(Date.parse(until) + HANDOVER_MS).toISOString();
}

/** A session of the window that ends at `until`, or null; its newest event is at most `until`. */
export function asOfWindowEnd<T extends { startedAt: string; lastEventAt: string }>(
  session: T,
  until: string,
): T | null {
  if (session.lastEventAt <= until) return session;
  return session.startedAt <= until && session.lastEventAt <= newestOfWindow(until)
    ? { ...session, lastEventAt: until }
    : null;
}
