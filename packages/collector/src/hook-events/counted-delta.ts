/**
 * Which commits since a session's start a stored `session.delta` holds already.
 */
import { existsSync } from "node:fs";
import { commitsWithEarlier, type RecordedSessionStart, saltedHash, uncountedIn } from "../git.ts";
import { openLocalHistory } from "../local-store/schema.ts";
import { localHistoryDatabasePath } from "../paths.ts";

/**
 * The one id of every delta that counts from this start. Both planes ignore an id they
 * know, so a second end cannot add the same commits again. It is a UUID of version 8:
 * `countsFromFirstStart` takes the shapes of a plain hash for rows that hold the commits
 * of the rows before them.
 */
function countedDeltaId(sessionId: string, recordedAtMs: number, nth: number): string {
  const from = nth === 0 ? "" : `\0${nth}`;
  const hash = saltedHash(`session.delta\0${sessionId}\0${recordedAtMs}${from}`);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/**
 * The delta that holds what no other has counted from this start yet, with what the session
 * committed from the starts before it that no end has used up. An end that was killed can have
 * stored one before the session went on. Where nothing is left it is that one again. Null when
 * git does not say what is left.
 */
export function uncountedOf(
  sessionId: string,
  start: RecordedSessionStart,
  { cwd, repoId, commitsLanded }: { cwd: string; repoId: string; commitsLanded: number },
): { eventId: string; commitsLanded: number } | null {
  const { recordedAtMs } = start;
  const sinceStart = { eventId: countedDeltaId(sessionId, recordedAtMs, 0), commitsLanded };
  if (!existsSync(localHistoryDatabasePath())) return sinceStart;
  const db = openLocalHistory();
  try {
    const stored = db.prepare(
      "SELECT json_extract(payload_json, '$.commitsLanded') AS count FROM local_event WHERE event_id = ?",
    );
    const countsFrom = (at: number): number[] => {
      const counts: number[] = [];
      for (;;) {
        const row = stored.get(countedDeltaId(sessionId, at, counts.length));
        if (row === undefined) return counts;
        counts.push((row as { count: number }).count);
      }
    };
    const sum = (counts: number[]) => counts.reduce((total, count) => total + count, 0);
    const counted = countsFrom(recordedAtMs);
    const landed = commitsWithEarlier(cwd, start, repoId, commitsLanded);
    if (landed === null) return null;
    // A start can come upon the commits of an earlier one, and its delta can hold them, so all
    // are compared with all.
    // A reset or a squash can leave fewer than are on record.
    const left = Math.max(
      0,
      uncountedIn(start, repoId).reduce(
        (total, earlier) => total - sum(countsFrom(earlier.recordedAtMs)),
        landed - sum(counted),
      ),
    );
    const again = counted.at(-1);
    return again !== undefined && left <= 0
      ? { eventId: countedDeltaId(sessionId, recordedAtMs, counted.length - 1), commitsLanded: again }
      : { eventId: countedDeltaId(sessionId, recordedAtMs, counted.length), commitsLanded: left };
  } finally {
    db.close();
  }
}
