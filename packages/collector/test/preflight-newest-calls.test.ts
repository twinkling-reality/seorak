/**
 * The newest calls of the active sessions, which a preflight looks for shared files in.
 * Which rows and in which order is judged against one plain query. How they are found
 * is judged by SQLite's own plan: a run of 200,000 calls held a preflight for 400 ms.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readNewestCallsOn } from "../src/local-readings/preflight-parts.ts";
import { openLocalHistory, type LocalSessionRow } from "../src/local-store.ts";
import { EVENT_TIME_SQL } from "../src/local-store/event-time.ts";

const UNTIL = Date.parse("2026-12-15T18:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const LIMIT = 20;

let directory: string;
let database: DatabaseSync;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "seorak-newest-calls-"));
  database = openLocalHistory(directory);
});
afterEach(() => {
  vi.restoreAllMocks();
  database.close();
  rmSync(directory, { recursive: true, force: true });
});

/** The same instant as an older build stored it, with the offset an agent gave. */
function withOffset(ms: number, hours: number): string {
  const local = new Date(ms + hours * HOUR_MS).toISOString().slice(0, 19);
  return `${local}${hours < 0 ? "-" : "+"}${String(Math.abs(hours)).padStart(2, "0")}:00`;
}

function store(
  sessionId: string,
  hoursAgo: readonly number[],
  spell = (ms: number, _index: number) => new Date(ms).toISOString(),
): LocalSessionRow {
  const insert = database.prepare(
    `INSERT INTO local_event (event_id, session_id, kind, at, payload_json, captured_at)
     VALUES (?, ?, 'tool.call', ?, ?, ?)`,
  );
  hoursAgo.forEach((hours, index) => {
    const at = spell(UNTIL - hours * HOUR_MS, index);
    const eventId = `${sessionId}-${index}`;
    insert.run(eventId, sessionId, at, JSON.stringify({ eventId }), at);
  });
  return { sessionId, toolCallCount: hoursAgo.length } as LocalSessionRow;
}

const until = new Date(UNTIL).toISOString();
const newest = (sessions: readonly LocalSessionRow[]) =>
  readNewestCallsOn(database, sessions, until, LIMIT).map((row) => row.payload_json);

function plainly(sessions: readonly LocalSessionRow[]): string[] {
  const ids = sessions.map((row) => row.sessionId);
  return database
    .prepare(
      `SELECT payload_json FROM local_event
        WHERE session_id IN (${ids.map(() => "?").join(", ")}) AND ${EVENT_TIME_SQL} <= ?
        ORDER BY ${EVENT_TIME_SQL} DESC, local_seq DESC LIMIT ?`,
    )
    .all(...ids, until, LIMIT)
    .map((row) => String((row as { payload_json: string }).payload_json));
}

/** How SQLite finds the rows of each statement that `read` runs. */
function plansOf(read: () => unknown): string[] {
  const statements: string[] = [];
  const { prepare } = DatabaseSync.prototype;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
    function (this: DatabaseSync, sql: string) {
      statements.push(sql);
      return prepare.call(this, sql);
    },
  );
  read();
  spy.mockRestore();
  return statements.map((sql) =>
    database
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...Array<string>(sql.replace(/'[^']*'/g, "").split("?").length - 1).fill("0"))
      .map((row) => String((row as { detail: string }).detail))
      .join("; "),
  );
}

it("reads the same calls in the same order as one plain query", () => {
  let seed = 7;
  const offsets = [0, 0, 0, -14, 14, 9];
  const random = (below: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % below;
  };
  for (let round = 0; round < 60; round += 1) {
    // Few distinct instants, so many calls tie, and some are dated after the read.
    const sessions = ["a", "b", "c"].map((name) =>
      store(
        `${round}-${name}`,
        Array.from({ length: random(60) }, () => random(4) * (random(3) > 0 ? 1 : 24) - 1),
        round % 2 === 0 ? undefined : (ms) => withOffset(ms, offsets[random(6)]!),
      ),
    );
    const active = sessions.slice(0, 2);
    expect(newest(active)).toEqual(plainly(active));
  }
});

it("walks back from the newest call when the last day holds enough of them", () => {
  const long = store("long", Array.from({ length: 200 }, (_, index) => index / 10));
  const plans = plansOf(() => newest([long]));

  expect(plans).toHaveLength(2);
  expect(plans[0]).toMatch(/COVERING INDEX idx_local_event_at \(at>\? AND at<\?\)/);
  expect(plans[1]).toContain("idx_local_event_at");
  expect(plans[1]).not.toContain("TEMP B-TREE");
  expect(newest([long])).toEqual(plainly([long]));
});

it.each([
  ["most calls are weeks old", [...Array<number>(100).fill(24 * 85), 1, 2]],
  ["most calls are dated after the read", [...Array<number>(100).fill(-5), 1, 2]],
])("never walks past one day when %s", (_, hoursAgo) => {
  const resumed = store("resumed", hoursAgo);
  const plans = plansOf(() => newest([resumed]));

  expect(plans).toHaveLength(3);
  expect(plans[1]).toMatch(/idx_local_event_at \(at>\? AND at<\?\)/);
  expect(plans[2]).toContain("idx_local_event_session_seq");
  expect(newest([resumed])).toEqual(plainly([resumed]));
});

it("goes straight to the sessions when they hold fewer calls than it wants", () => {
  const short = store("short", [1, 2, 3]);
  expect(plansOf(() => newest([short]))).toHaveLength(1);
  expect(newest([short])).toEqual(plainly([short]));
});

it("sorts every call when an older build stored a time of the last day in another spelling", () => {
  const recent = Array.from({ length: 40 }, (_, index) => index / 10);
  const plain = store("plain", recent);
  // Its text is of the day after, and its instant among the newest.
  const old = store("old", [0.05, 0.15], (ms) => withOffset(ms, 14));

  expect(newest([plain, old])).toEqual(plainly([plain, old]));
  expect(newest([plain, old]).join()).toContain("old-1");
});
