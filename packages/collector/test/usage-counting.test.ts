import { cpSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEvent } from "@seorak/types";
import {
  appendLocalEvents,
  listLocalSessionPage,
  listLocalSessions,
  openLocalHistory,
  type LocalSessionRow,
} from "../src/local-store.ts";
import {
  AS_STORED,
  LeftOutUsage,
  NO_USAGE_SHOWN,
  countedSum,
  usageReading,
} from "../src/usage-counting.ts";
import { call, newId, oldHashedId, oldId, snapshot, start, unreadId } from "./support/usage-events.ts";

const REPO = "a".repeat(64);
const at = (minute: number): string => new Date(Date.UTC(2026, 7, 2, 10, minute)).toISOString();

const directories: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function historyOf(...events: SessionEvent[]): string {
  const directory = mkdtempSync(join(tmpdir(), "seorak-usage-counting-"));
  directories.push(directory);
  appendLocalEvents(events, directory);
  return directory;
}
function open(directory: string): DatabaseSync {
  const database = openLocalHistory(directory);
  databases.push(database);
  return database;
}
/** The one session of this history as a reading made now shows it. */
function sessionOf(directory: string): LocalSessionRow {
  const row = storedRow(directory);
  return usageReading(open(directory)).session(row);
}
/** The row straight from its columns, whatever the store's own list shows. */
function storedRow(directory: string): LocalSessionRow {
  const [row] = listLocalSessions({ directory });
  const raw = open(directory)
    .prepare("SELECT input_tokens, cost_usd FROM local_session")
    .get() as { input_tokens: number; cost_usd: number };
  const { usageCountedSince: _since, ...rest } = row!;
  return { ...rest, inputTokens: raw.input_tokens, costUsd: raw.cost_usd };
}
const since = (directory: string): string | undefined =>
  sessionOf(directory).usageCountedSince?.[0]?.since;

describe("the reading of an event", () => {
  it("takes the usage out of an old call and keeps everything else", () => {
    const old = call("s", oldId(1), at(1), 100, { errored: true, linesAdded: 4 });
    const usage = usageReading(open(historyOf(start("s", at(0), REPO), old)));
    const read = usage.read(old);
    const { models: _models, ...rest } = old;
    expect(read).toEqual({ ...rest, inputTokens: 0 });
    expect(usage.leftOut(read)).toBe(true);
    expect(usage.carriedUsage(read)).toBe(true);
    expect(old.inputTokens).toBe(100);
  });

  it("gives a marked call back as it is", () => {
    const right = call("s", newId(1), at(1), 100);
    const usage = usageReading(open(historyOf(start("s", at(0), REPO), right)));
    expect(usage.read(right)).toBe(right);
    expect(usage.leftOut(right)).toBe(false);
  });

  it("counts an old call without usage as left out, because an old hook stored 0 for a subagent", () => {
    const old = call("s", oldId(1), at(1), 0, { models: undefined });
    const usage = usageReading(open(historyOf(start("s", at(0), REPO), old)));
    const read = usage.read(old);
    expect(usage.leftOut(read)).toBe(true);
    expect(usage.carriedUsage(read)).toBe(false);
  });

  it("reports a session without a known agent only where there was usage to leave out", () => {
    const empty = call("s", oldId(1), at(1), 0, { models: undefined });
    const used = call("s", oldId(2), at(2), 100);
    const usage = usageReading(open(historyOf(empty, used)));
    expect(usage.leftOut(usage.read(empty))).toBe(false);
    expect(usage.leftOut(usage.read(used))).toBe(true);
  });

  it("takes tokens without a model and without a price for usage too", () => {
    const used = call("s", oldId(1), at(1), 100, { models: undefined });
    const usage = usageReading(open(historyOf(used)));
    expect(usage.leftOut(usage.read(used))).toBe(true);
  });

  it("leaves Codex and Antigravity alone, whatever their ids look like", () => {
    for (const agent of ["codex", "antigravity", "cursor", "my-agent"]) {
      const events = [
        call("s", oldId(1), at(1), 100),
        snapshot("s", oldId(2), at(2), 100),
        snapshot("s", oldHashedId(3), at(3), 200),
      ];
      const directory = historyOf(start("s", at(0), REPO, agent), ...events);
      const usage = usageReading(open(directory));
      for (const event of events) expect(usage.read(event)).toBe(event);
      expect(sessionOf(directory)).toEqual(storedRow(directory));
    }
  });

  it("knows an old snapshot of OpenCode that a marked one replaced", () => {
    const old = snapshot("s", oldHashedId(1), at(1), 500);
    const alone = snapshot("s", oldHashedId(2), at(2), 600);
    const marked = snapshot("s", `u2-${oldHashedId(1)}`, at(1), 100);
    const usage = usageReading(open(historyOf(start("s", at(0), REPO, "opencode"), old, alone, marked)));
    const read = usage.read(old);
    expect(usage.replaced(read)).toBe(true);
    expect(usage.leftOut(read)).toBe(false);
    expect(usage.leftOut(usage.read(alone))).toBe(true);
  });

  it("does not know one that was stored after the reading was made, whose rows lack it", () => {
    const old = snapshot("s", oldHashedId(1), at(1), 500);
    const directory = historyOf(start("s", at(0), REPO, "opencode"), old);
    const [before, database] = [usageReading(open(directory)), open(directory)];
    appendLocalEvents([snapshot("s", `u2-${oldHashedId(1)}`, at(1), 100)], directory);
    expect(before.leftOut(before.read(old))).toBe(true);
    const after = usageReading(database);
    expect(after.replaced(after.read(old))).toBe(true);
  });

  it("hands the record on unchanged, or gives no usage at all, when asked to", () => {
    const right = call("s", newId(1), at(1), 100);
    const old = call("s", oldId(1), at(1), 100);
    expect(AS_STORED.read(old)).toBe(old);
    expect(NO_USAGE_SHOWN.read(right)).toMatchObject({ inputTokens: 0, costUsd: 0 });
    expect(NO_USAGE_SHOWN.read(right).models).toBeUndefined();
    const row = storedRow(historyOf(start("s", at(0), REPO), old));
    expect(AS_STORED.session(row)).toBe(row);
    expect(row.inputTokens).toBe(100);
    expect(NO_USAGE_SHOWN.session(row)).toMatchObject({ inputTokens: 0, costUsd: null });
  });
});

describe("the total of a session", () => {
  it("is taken away by one left-out call, up to the newest one", () => {
    const directory = historyOf(
      start("s", at(0), REPO),
      call("s", oldId(1), at(1), 100),
      call("s", oldId(2), at(2), 100),
      call("s", newId(3), at(3), 100),
    );
    expect(sessionOf(directory)).toMatchObject({
      inputTokens: 0,
      costUsd: null,
      toolCallCount: 3,
      usageCountedSince: [{ agent: "claude-code", since: at(2), sessions: 1 }],
    });
  });

  it("stays as stored when every call counts", () => {
    const directory = historyOf(start("s", at(0), REPO), call("s", newId(1), at(1), 100));
    expect(sessionOf(directory)).toEqual(storedRow(directory));
    expect(sessionOf(directory).inputTokens).toBe(100);
  });

  it("is taken away by an old snapshot without usage too, because its 0 is as wrong as any other number", () => {
    const directory = historyOf(start("s", at(0), REPO, "gemini-cli"), snapshot("s", oldId(1), at(1), 0));
    expect(since(directory)).toBe(at(1));
  });

  it("notices what an old hook adds after the session was read", () => {
    const directory = historyOf(start("s", at(0), REPO), call("s", newId(1), at(1), 100));
    expect(since(directory)).toBeUndefined();
    appendLocalEvents([call("s", oldId(2), at(2), 100)], directory);
    expect(since(directory)).toBe(at(2));
    appendLocalEvents([call("s", newId(3), at(3), 100)], directory);
    expect(since(directory)).toBe(at(2));
  });

  it("does not come back with the right snapshot that ends a gap found before", () => {
    const directory = historyOf(
      start("s", at(0), REPO, "gemini-cli"),
      snapshot("s", oldId(1), at(1), 900),
    );
    expect(since(directory)).toBe(at(1));
    appendLocalEvents([snapshot("s", newId(2), at(2), 300)], directory);
    expect(since(directory)).toBe(at(2));
  });

  it("counts each unread call once, of every session, also one stored while an answer is made", () => {
    const directory = historyOf(
      start("s", at(0), REPO),
      call("s", unreadId(1), at(1), 0, { models: undefined }),
      start("other", at(0), REPO),
      call("other", newId(2), at(1), 100),
    );
    const rows = new Map(listLocalSessions({ directory }).map((row) => [row.sessionId, row]));
    const unread = (usage = usageReading(open(directory))) =>
      ["s", "other"].map((id) => usage.session(rows.get(id)!).partial?.unreadCalls ?? 0);
    expect(unread()).toEqual([1, 0]);
    appendLocalEvents([call("s", newId(5), at(1), 100)], directory);
    const during = usageReading(open(directory));
    during.session(rows.get("s")!);
    appendLocalEvents(
      ["s", "other"].map((id, index) => call(id, unreadId(3 + index), at(2), 0, { models: undefined })),
      directory,
    );
    expect(unread(during)).toEqual([1, 0]);
    expect(unread()).toEqual([2, 1]);
    expect(unread()).toEqual([2, 1]);
  });

  describe("in an answer about many sessions", () => {
    const MANY = 1_100;
    const id = (n: number): string => `s${String(n).padStart(4, "0")}`;
    /** One session a minute, each with a start whose id is bare, as the hooks of today write it. */
    const sessions = (usage: (n: number) => SessionEvent): SessionEvent[] =>
      Array.from({ length: MANY }, (_, n) => [
        { ...start(id(n), at(n), REPO, n % 2 === 0 ? "claude-code" : "gemini-cli"), eventId: oldId(9_000 + n) },
        ...["a", "b", "c", "d"].map((turn): SessionEvent => ({
          kind: "session.turn",
          eventId: `${id(n)}-${turn}`,
          sessionId: id(n),
          at: at(n),
          outcome: "completed",
        })),
        usage(n),
      ]).flat();
    /** Which sessions have usage left out, and how many of them were asked on their own. The
     *  rows are of a copy, because the store's own list would answer first. */
    function read(directory: string, page = MANY): { leftOut: string[]; asked: number } {
      const copy = historyOf();
      cpSync(directory, copy, { recursive: true });
      const rows: LocalSessionRow[] = [];
      for (let cursor: string | null = null; ; ) {
        const listed = listLocalSessionPage({ directory: copy, limit: 500, cursor });
        rows.push(...listed.sessions);
        if ((cursor = listed.nextCursor) === null) break;
      }
      const database = open(directory);
      const prepare = database.prepare.bind(database);
      const asked = new Set<unknown>();
      database.prepare = (sql: string) => {
        const statement = prepare(sql);
        if (!sql.includes("session_id = ? AND local_seq > ? AND kind = ")) return statement;
        for (const way of ["get", "all"] as const) {
          const run = statement[way].bind(statement) as (...values: unknown[]) => never;
          statement[way] = (...values: unknown[]) => (asked.add(values[0]), run(...values));
        }
        return statement;
      };
      const readings = rows.map((_, n) => n % page === 0 ? usageReading(database) : null);
      const leftOut = rows
        .filter((row, n) => readings[n - (n % page)]!.session(row).usageCountedSince !== undefined)
        .map(({ sessionId }) => sessionId);
      return { leftOut: leftOut.sort(), asked: asked.size };
    }
    const usageOf = (n: number, eventId: string): SessionEvent =>
      n % 2 === 0 ? call(id(n), eventId, at(n), 100) : snapshot(id(n), eventId, at(n), 100);

    it("is asked of a thousand and then once of the whole history", () => {
      const directory = historyOf(...sessions((n) => usageOf(n, newId(n))));
      expect(read(directory)).toEqual({ leftOut: [], asked: 1_000 });
    });

    it("is asked once too when the answer comes in pages", () => {
      const directory = historyOf(...sessions((n) => usageOf(n, newId(n))));
      expect(read(directory, 500)).toEqual({ leftOut: [], asked: 1_000 });
    });

    it("still finds each session with usage counted the old way, also what is added later", () => {
      const old = [0, 1, 150, 1_099];
      const directory = historyOf(
        ...sessions((n) => usageOf(n, old.includes(n) ? oldId(n) : newId(n))),
      );
      expect(read(directory).leftOut).toEqual(old.map(id));
      appendLocalEvents([usageOf(2, oldId(20_000)), usageOf(3, oldId(20_001))], directory);
      expect(read(directory).leftOut).toEqual([0, 1, 2, 3, 150, 1_099].map(id));
    });

    it("is asked of each when much of the history has bare ids, which costs less then", () => {
      const directory = historyOf(...sessions((n) => usageOf(n, oldId(n))));
      expect(read(directory)).toEqual({ leftOut: Array.from({ length: MANY }, (_, n) => id(n)), asked: MANY });
    });
  });

  it("is asked again when the session gets its agent", () => {
    const directory = historyOf(call("s", oldId(1), at(1), 0, { models: undefined }));
    expect(usageReading(open(directory)).session(unlisted(directory)).usageCountedSince).toBeUndefined();
    appendLocalEvents([start("s", at(2), REPO)], directory);
    expect(since(directory)).toBe(at(1));
  });

  it("forgets what it learned when an older history is put back", () => {
    const directory = historyOf(start("s", at(0), REPO), call("s", oldId(1), at(1), 100));
    expect(since(directory)).toBe(at(1));
    const database = open(directory);
    database.exec("DELETE FROM local_event WHERE kind = 'tool.call'");
    expect(since(directory)).toBeUndefined();
  });

  it("forgets what it learned when another history as long takes the place of this one", () => {
    const directory = historyOf(start("s", at(0), REPO), call("s", oldId(1), at(1), 100));
    const other = historyOf(start("s", at(0), REPO), call("s", newId(1), at(1), 100));
    expect(since(directory)).toBe(at(1));
    rmSync(directory, { recursive: true });
    renameSync(other, directory);
    expect(since(directory)).toBeUndefined();
  });

  it("is known only from the first right snapshot after a wrong one", () => {
    const directory = historyOf(
      start("s", at(0), REPO, "gemini-cli"),
      snapshot("s", newId(1), at(1), 100),
      snapshot("s", oldId(2), at(2), 900),
      snapshot("s", newId(3), at(3), 300),
      snapshot("s", newId(4), at(4), 400),
    );
    expect(since(directory)).toBe(at(3));
  });

  it("comes back when every old snapshot of OpenCode was replaced", () => {
    const directory = historyOf(
      start("s", at(0), REPO, "opencode"),
      snapshot("s", oldHashedId(1), at(1), 500),
    );
    expect(since(directory)).toBe(at(1));
    appendLocalEvents([snapshot("s", `u2-${oldHashedId(1)}`, at(1), 100)], directory);
    expect(since(directory)).toBeUndefined();
  });
});

/** A session without a start is on no list, so its row is read by hand. */
function unlisted(directory: string): LocalSessionRow {
  const row = open(directory).prepare("SELECT session_id, agent FROM local_session").get() as {
    session_id: string;
    agent: string;
  };
  return { sessionId: row.session_id, agent: row.agent } as LocalSessionRow;
}

describe("what an answer left out", () => {
  it("has no field when nothing was", () => {
    expect(new LeftOutUsage().field()).toEqual({});
  });

  it("gives each agent its newest time and the sessions of the period only", () => {
    const leftOut = new LeftOutUsage();
    leftOut.note("gemini-cli", "g", at(1));
    leftOut.note("claude-code", "a", at(5));
    leftOut.note("claude-code", "a", at(4));
    leftOut.note("claude-code", "b", at(3));
    expect(leftOut.field()).toEqual({
      usageCountedSince: [
        { agent: "claude-code", since: at(5), sessions: 2 },
        { agent: "gemini-cli", since: at(1), sessions: 1 },
      ],
    });
  });

  it("counts no session for usage that only the comparison misses", () => {
    const leftOut = new LeftOutUsage();
    const compared = new LeftOutUsage();
    leftOut.note("claude-code", "a", at(5));
    compared.note("claude-code", "b", at(2));
    compared.note("gemini-cli", "g", at(3));
    expect(leftOut.field(compared).usageCountedSince).toEqual([
      { agent: "claude-code", since: at(5), sessions: 1 },
      { agent: "gemini-cli", since: at(3), sessions: 0 },
    ]);
  });

  it("does not call a 0 beside left-out usage a measurement", () => {
    expect(countedSum(0, true)).toBeNull();
    expect(countedSum(0, false)).toBe(0);
    expect(countedSum(3, true)).toBe(3);
  });
});
