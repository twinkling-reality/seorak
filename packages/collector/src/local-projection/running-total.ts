/**
 * A session's running token total, read as growth.
 *
 * A `session.tokens` event carries the session's whole total so far, per model.
 * What a window or a moment used is what that total grew by.
 */
import type { DatabaseSync } from "node:sqlite";
import type { SessionTokensEvent } from "@seorak/types";
import { EVENT_TIME_SQL, OFFSET_REACH_MS } from "../local-store/event-time.ts";
import {
  advanceTotals,
  type ModelGrowth,
  type TokenCounts,
} from "../local-store/total-growth.ts";
import type { UsageReading } from "../usage-counting.ts";
import { parseStoredEvent } from "./shared.ts";

export interface TotalStep {
  growth: ModelGrowth[];
  /** Usage up to this snapshot is missing from the growth. */
  leftOut: boolean;
}

export class RunningTotal {
  readonly #last = new Map<string, TokenCounts>();
  #lastIsKnown = true;

  /**
   * What each model of this snapshot grew by since the last one. Never below 0.
   *
   * Growth is known only between two snapshots that count. The first one that counts
   * after one that does not is where counting starts again, so it adds nothing: what
   * it grew by holds the wrong total before it.
   */
  advance(event: SessionTokensEvent, usage: UsageReading): TotalStep {
    if (usage.replaced(event)) return { growth: [], leftOut: false };
    if (usage.leftOut(event)) {
      this.#lastIsKnown = false;
      this.#last.clear();
      return { growth: [], leftOut: true };
    }
    const growth = advanceTotals(this.#last, event.models);
    if (this.#lastIsKnown) return { growth, leftOut: false };
    this.#lastIsKnown = true;
    return { growth: [], leftOut: true };
  }
}

/**
 * The total at the start of some dates, read from every snapshot before them, because one
 * need not name each model. It is for a single session: the overview asks for many, and
 * takes the last snapshot only.
 */
export function runningTotalBefore(
  database: DatabaseSync,
  usage: UsageReading,
  sessionId: string,
  start: string,
): RunningTotal {
  const total = new RunningTotal();
  const before = database
    .prepare(
      `SELECT payload_json FROM local_event
        WHERE session_id = ? AND kind = 'session.tokens' AND ${EVENT_TIME_SQL} < ?
        ORDER BY ${EVENT_TIME_SQL}, local_seq`,
    )
    .all(sessionId, start) as Array<{ payload_json?: unknown }>;
  for (const row of before) {
    const event = parseStoredEvent(row.payload_json, usage);
    if (event?.kind === "session.tokens") total.advance(event, usage);
  }
  return total;
}

/**
 * What a session had used at the start of a period. A session that goes on across that
 * start already reported a total that must not be counted again, so its last snapshot
 * before it makes the growth inside exact.
 */
export function runningTotalReader(
  database: DatabaseSync,
  usage: UsageReading,
): (sessionId: string, start: string) => RunningTotal {
  // The text of a time bounds its instant, so the index leaves out what came later.
  const snapshotBefore = database.prepare(
    `SELECT payload_json FROM local_event
      WHERE session_id = ? AND kind = 'session.tokens' AND at < ? AND ${EVENT_TIME_SQL} < ?
      ORDER BY ${EVENT_TIME_SQL} DESC, local_seq DESC LIMIT 1 OFFSET ?`,
  );
  return (sessionId, start) => {
    const total = new RunningTotal();
    const reach = Date.parse(start) + OFFSET_REACH_MS;
    // '~' sorts after every time, for a start that an older build stored and nothing can read.
    const textBefore = Number.isFinite(reach) ? new Date(reach).toISOString() : "~";
    for (let back = 0; ; back += 1) {
      const row = snapshotBefore.get(sessionId, textBefore, start, back) as
        | { payload_json?: unknown }
        | undefined;
      if (row === undefined) return total;
      const event = parseStoredEvent(row.payload_json, usage);
      if (event !== null && usage.replaced(event)) continue;
      if (event !== null && event.kind === "session.tokens") total.advance(event, usage);
      return total;
    }
  };
}
