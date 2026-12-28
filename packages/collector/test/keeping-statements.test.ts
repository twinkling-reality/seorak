/** keeping-statements.test.ts: a statement that is compiled once belongs to one open history. */
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { appendLocalEvents, insertEvent, projectEvent } from "../src/local-store/events.ts";
import { keepingStatements, transaction, type Preparing } from "../src/local-store/types.ts";
import { openLocalHistory } from "../src/local-store.ts";

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seorak-kept-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const call = (id: string): SessionEvent => ({
  kind: "tool.call",
  eventId: id,
  sessionId: "s1",
  at: "2026-09-09T12:00:00.000Z",
  toolName: "other",
  inputTokens: 1,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
});

type History = ReturnType<typeof openLocalHistory>;

/** One for each opening, as whoever opens a history makes it. */
const keptBy = new Map<History, Preparing>();
afterEach(() => keptBy.clear());

function store(database: History, id: string): void {
  const kept = keptBy.get(database) ?? keepingStatements(database);
  keptBy.set(database, kept);
  transaction(database, () => {
    if (insertEvent(kept, call(id), JSON.stringify(call(id)))) projectEvent(kept, call(id));
  });
}

function stored(database: History): { events: string[]; calls: number } {
  const events = database.prepare("SELECT event_id FROM local_event ORDER BY local_seq").all() as { event_id: string }[];
  const session = database.prepare("SELECT tool_call_count AS calls FROM local_session").get() as
    | { calls: number }
    | undefined;
  return { events: events.map((row) => row.event_id), calls: session?.calls ?? 0 };
}

describe("statements kept with an open history", () => {
  it("compiles no text twice for one history, and shares none between two", () => {
    const one = openLocalHistory(dir);
    const other = openLocalHistory(dir);
    store(one, "a");
    const compiled = vi.spyOn(one, "prepare");
    store(one, "b");
    store(one, "c");
    expect(compiled).not.toHaveBeenCalled();
    store(other, "d");
    expect(stored(one)).toEqual({ events: ["a", "b", "c", "d"], calls: 4 });
    one.close();
    store(other, "e");
    expect(stored(other).calls).toBe(5);
    other.close();
  });

  it("lets go of a history that was closed", async () => {
    const opened: WeakRef<object>[] = [];
    for (let turn = 0; turn < 20; turn += 1) {
      appendLocalEvents([call(`e${turn}`)], dir, undefined, undefined, (database) => {
        opened.push(new WeakRef(database));
      });
    }
    // The first collection frees the statements, a later one the database they held. And a
    // reference is kept until the turn that made it is over.
    for (let round = 0; round < 3; round += 1) {
      await delay(0);
      collectGarbage();
    }
    // The last ones can still be on the stack.
    expect(opened.filter((reference) => reference.deref() !== undefined).length).toBeLessThan(3);
  });

  it("goes on with the same statement after a write that failed", () => {
    const database = openLocalHistory(dir);
    store(database, "a");
    database.exec(`CREATE TEMP TRIGGER full BEFORE INSERT ON main.local_event WHEN new.event_id = 'bad'
                     BEGIN SELECT RAISE(ABORT, 'disk is full'); END`);
    expect(() => store(database, "bad")).toThrow(/disk is full/);
    expect(stored(database)).toEqual({ events: ["a"], calls: 1 });
    store(database, "b");
    expect(stored(database)).toEqual({ events: ["a", "b"], calls: 2 });
    database.close();
  });

  it("goes on after another connection held the write lock", () => {
    const database = openLocalHistory(dir, 1);
    const other = openLocalHistory(dir);
    store(database, "a");
    other.exec("BEGIN IMMEDIATE");
    expect(() => insertEvent(database, call("b"), JSON.stringify(call("b")))).toThrow(/locked/i);
    other.exec("COMMIT");
    store(database, "b");
    expect(stored(database)).toEqual({ events: ["a", "b"], calls: 2 });
    other.close();
    database.close();
  });

  it("writes to the new file when a history was closed, moved away and opened again", () => {
    const old = openLocalHistory(dir);
    store(old, "a");
    old.close();
    expect(() => store(old, "b")).toThrow();
    renameSync(join(dir, "history.sqlite"), join(dir, "aside.sqlite"));
    const fresh = openLocalHistory(dir);
    store(fresh, "c");
    expect(stored(fresh)).toEqual({ events: ["c"], calls: 1 });
    fresh.close();
  });
});
