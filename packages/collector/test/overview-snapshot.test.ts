/**
 * One overview answers for one instant, and so does one developer model. Hooks keep storing
 * events while they fold, and an event that lands between two reads of one belongs to every
 * number of it or to none.
 */
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { SessionEvent } from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import { buildLocalDeveloperModelOn, buildLocalOverviewOn } from "../src/local-projection.ts";
import { appendLocalEvents, openLocalHistory } from "../src/local-store.ts";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const root = mkdtempSync(join(tmpdir(), "seorak-overview-snapshot-"));
const open: DatabaseSync[] = [];

afterEach(() => {
  for (const database of open.splice(0)) database.close();
  rmSync(root, { recursive: true, force: true });
});

const event = (kind: string, eventId: string, minutesAgo: number, fields: object = {}): SessionEvent =>
  ({ kind, eventId, sessionId: "waits", at: at(minutesAgo), ...fields }) as SessionEvent;

const call = (eventId: string, minutesAgo: number): SessionEvent =>
  event("tool.call", eventId, minutesAgo, {
    toolName: "Edit",
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.5,
    errored: false,
    fileId: "f".repeat(64),
    fileLabel: "a.ts",
    fileCategory: "source",
    linesAdded: 3,
    linesRemoved: 1,
  });

/** A session that has waited five hours for its developer. */
const WAITING = [
  event("session.start", "start", 400, {
    repoId: "a".repeat(64), repoLabel: "alpha", agent: "claude-code", agentVersion: "1.0.0",
  }),
  call("edit", 390),
  event("session.notification", "asks", 300, { notificationType: "permission_prompt" }),
];
/** The developer answers, and it works again. */
const ANSWERED = [event("session.prompt", "answer", 3), call("edit-again", 2)];

/** The history, which runs `between` before its read number `turn`. It counts its reads. */
function interrupted(database: DatabaseSync, turn: number, between: () => void) {
  const reads = { count: 0 };
  const step = () => {
    if (reads.count === turn) between();
    reads.count += 1;
  };
  const bound = (target: object, key: PropertyKey) => {
    const value: unknown = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const watched = new Proxy(database, {
    get: (target, key) =>
      key !== "prepare"
        ? bound(target, key)
        : (sql: string) =>
            new Proxy(target.prepare(sql), {
              get: (statement, name) => {
                const member = bound(statement, name);
                if (name !== "all" && name !== "get" && name !== "iterate") return member;
                return (...args: unknown[]) => {
                  step();
                  return (member as (...given: unknown[]) => unknown)(...args);
                };
              },
            }),
  });
  return { watched, reads };
}

const OPTIONS = { nowMs: NOW, rangeDays: 7 };
const OVERVIEW = {
  name: "the overview",
  read: (database: DatabaseSync) => buildLocalOverviewOn(database, { ...OPTIONS, neverRepoIds: new Set<string>() }),
  /** How many calls it counts, and what else the answer changes. */
  says: ({ usage, live }: ReturnType<typeof buildLocalOverviewOn>) =>
    [usage.totals.toolCalls, live.map((session) => session.awaitingInput === true)],
  before: [1, [true]],
  after: [2, [false]],
};
const DEVELOPER_MODEL = {
  name: "the developer model",
  read: (database: DatabaseSync) => buildLocalDeveloperModelOn(database, OPTIONS),
  says: ({ tools, outcomes }: ReturnType<typeof buildLocalDeveloperModelOn>) =>
    [tools.byTool.map((tool) => tool.calls), outcomes.stuckness.inFlight],
  before: [[1], 0],
  after: [[2], 1],
};
type Fold = { name: string; read: (database: DatabaseSync) => unknown; says: (value: never) => unknown; before: unknown; after: unknown };

describe.each<Fold>([OVERVIEW, DEVELOPER_MODEL])("$name, while an answer to a waiting session is stored", (fold) => {
  it("is the one from before the answer or the one from after it, whichever read it comes before", () => {
    const seed = join(root, "seed");
    appendLocalEvents(WAITING, seed, NOW);
    let copies = 0;
    const answeredAt = (turn: number) => {
      const directory = join(root, String((copies += 1)));
      cpSync(seed, directory, { recursive: true });
      const database = openLocalHistory(directory);
      open.push(database);
      const { watched, reads } = interrupted(database, turn, () => appendLocalEvents(ANSWERED, directory, NOW));
      const value = fold.read(watched);
      return { value, reads: reads.count, later: () => fold.read(database) };
    };

    const { value: before, reads } = answeredAt(-1);
    const after = answeredAt(0).later();
    expect([fold.says(before as never), fold.says(after as never)]).toEqual([fold.before, fold.after]);
    expect(reads).toBeGreaterThan(5);

    const torn: number[] = [];
    for (let turn = 0; turn < reads; turn += 1) {
      const { value, later } = answeredAt(turn);
      const text = JSON.stringify(value);
      if (text !== JSON.stringify(before) && text !== JSON.stringify(after)) torn.push(turn);
      // The connection is free again, so the next one has the answer in it.
      expect(later()).toEqual(after);
    }
    expect(torn).toEqual([]);
  });

  it("holds no transaction where SQLite refused WAL, or no hook could store until it ends", () => {
    const directory = join(root, "refused");
    appendLocalEvents(WAITING, directory, NOW);
    const database = openLocalHistory(directory);
    open.push(database);
    const transactions = (mode: string) => {
      const executed: string[] = [];
      const refused = new Proxy(database, {
        get: (target, key) => {
          if (key === "exec") return (sql: string) => (executed.push(sql), target.exec(sql));
          if (key !== "prepare") return Reflect.get(target, key, target);
          return (sql: string) =>
            sql === "PRAGMA journal_mode" ? { get: () => ({ journal_mode: mode }) } : target.prepare(sql);
        },
      });
      expect(fold.says(fold.read(refused) as never)).toEqual(fold.before);
      return executed;
    };
    expect(transactions("wal")).toEqual(["BEGIN DEFERRED", "COMMIT"]);
    expect(transactions("delete")).toEqual([]);
  });
});
