/**
 * Work on both sides of midnight for five days, with the clock of the zone changing on one
 * of them: calls that count, that an older version counted and that could not be read,
 * running totals, starts and ends.
 */
import type { SessionEvent } from "@seorak/types";
import { REPO_A, REPO_B } from "./local-history-fixture.ts";
import { call, newId, oldId, snapshot, start, unreadId } from "./usage-events.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** `midnights` are the starts of the days in the zone, `nowMs` is after the last of them.
 *  With `isApart` no session with calls works on both sides of a midnight. */
export function midnightFixture(
  midnights: readonly string[],
  nowMs: number,
  { isApart = false } = {},
): SessionEvent[] {
  const events: SessionEvent[] = [];
  let id = 50_000;
  let total = 0;
  const totals = "night-codex";
  const first = Date.parse(midnights[0]!);
  events.push(start(totals, new Date(first - 2 * HOUR).toISOString(), REPO_B, "codex"));
  for (const [night, midnight] of midnights.entries()) {
    const at = (minutes: number): string => new Date(Date.parse(midnight) + minutes * MINUTE).toISOString();
    for (const [side, repoId] of [["before", REPO_A], ["after", REPO_B]] as const) {
      const sessionId = `night-${night}-${side}`;
      events.push(start(sessionId, at(side === "before" ? -3 : 3), repoId));
      // Up to an hour and a quarter away, so that every zone splits an hour or fills one.
      for (const minutes of [-75, -46, -31, -16, -1, 0, 1, 14, 29, 44, 61]) {
        if (Date.parse(at(minutes)) >= nowMs) continue;
        if (isApart && minutes < 0 !== (side === "before")) continue;
        id += 1;
        events.push(
          call(sessionId, newId(id), at(minutes), 1_000 * (id % 97), {
            toolName: id % 3 === 0 ? "Read" : "Edit",
            linesAdded: id % 7,
            linesRemoved: id % 5,
          }),
        );
      }
      if (night % 2 === 0) events.push(call(sessionId, oldId((id += 1)), at(side === "before" ? -5 : 5), 9_000));
      else events.push(call(sessionId, unreadId((id += 1)), at(side === "before" ? -5 : 5), 0, { models: undefined }));
      events.push({
        kind: "session.end",
        eventId: `${sessionId}-end`,
        sessionId,
        at: at(side === "before" ? -1 : 62),
        reason: "clear",
      });
    }
    for (const minutes of [-20, -1, 0, 20]) {
      total += 10_000 + night;
      events.push(snapshot(totals, `${totals}-${night}-${minutes}`, at(minutes), total));
    }
  }
  return events.filter((event) => Date.parse(event.at) < nowMs);
}
