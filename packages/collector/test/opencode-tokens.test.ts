/**
 * opencode-tokens.test.ts: what a session used, from the replies in OpenCode's database.
 * Each reply counts once, in the session it was made for.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isCountedOnce, usageCounts, type SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { opencodeEventId } from "../src/adapters/opencode.ts";
import { pollOpenCodeOnce } from "../src/opencode-tailer.ts";

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const SESSION = "ses_opencode_replies";
const MODEL = { id: "claude-sonnet-4-5", providerID: "anthropic" };

/** What a reply used, as OpenCode writes it: reasoning stands beside output. */
const tokens = (input: number, output: number, reasoning = 0, read = 0, write = 0) => ({
  input,
  output,
  reasoning,
  cache: { read, write },
});
const bash = (command: string, status = "completed") => ({
  type: "tool",
  tool: "bash",
  state: { status, input: { command }, ...(status === "completed" ? { metadata: { exit: 0 } } : {}) },
});

describe("the tokens of an OpenCode session", () => {
  let sandbox: string;
  let db: DatabaseSync;
  const saved = { dir: process.env.SEORAK_DIR, momentum: process.env.SEORAK_MOMENTUM };

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "seorak-opencode-tokens-"));
    process.env.SEORAK_DIR = sandbox;
    process.env.SEORAK_MOMENTUM = "0";
    db = new DatabaseSync(join(sandbox, "opencode.db"));
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, directory TEXT, version TEXT, parent_id TEXT, fork_session_id TEXT,
        time_created INTEGER, time_updated INTEGER, time_idle INTEGER, idle_outcome TEXT
      );
      CREATE TABLE session_message (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, data TEXT,
        time_created INTEGER, PRIMARY KEY (session_id, seq)
      );
    `);
  });

  afterEach(() => {
    db.close();
    if (saved.dir === undefined) delete process.env.SEORAK_DIR;
    else process.env.SEORAK_DIR = saved.dir;
    if (saved.momentum === undefined) delete process.env.SEORAK_MOMENTUM;
    else process.env.SEORAK_MOMENTUM = saved.momentum;
    rmSync(sandbox, { recursive: true, force: true });
  });

  function addSession(id: string, createdMs: number, forkOf: string | null = null): void {
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, '2.6.7', NULL, ?, ?, ?, NULL, NULL)").run(
      id,
      sandbox,
      forkOf,
      createdMs,
      createdMs,
    );
  }
  function setIdle(atMs: number): void {
    db.prepare("UPDATE session_v2 SET time_idle = ?, idle_outcome = 'succeeded'").run(atMs);
  }
  /** Writes a row, or writes it again: OpenCode keeps one row for a reply and fills it in. */
  function put(session: string, seq: number, type: string, atMs: number, data: object): void {
    db.prepare("INSERT OR REPLACE INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      session,
      seq,
      type,
      JSON.stringify(data),
      atMs,
    );
  }
  const running = (atMs: number, content: object[] = []) => ({
    time: { created: atMs },
    model: MODEL,
    content,
  });
  const complete = (atMs: number, used: object, content: object[] = []) => ({
    time: { created: atMs, completed: atMs + 5_000 },
    model: MODEL,
    content,
    tokens: used,
  });

  function poll(nowMs: number, poller = pollOpenCodeOnce): Promise<number> {
    return poller({
      dbPath: join(sandbox, "opencode.db"),
      collectorDirectory: sandbox,
      nowMs,
    });
  }
  function events(session = SESSION): SessionEvent[] {
    const path = join(sandbox, "events.jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as SessionEvent)
      .filter((event) => event.sessionId === session);
  }
  /** The session's newest total: input, output, cache read, cache write. */
  function total(session = SESSION): number[] | undefined {
    const last = events(session)
      .filter((event) => event.kind === "session.tokens")
      .at(-1);
    return last?.models.length === 1
      ? last.models.map((m) => [m.inputTokens, m.outputTokens, m.cacheReadTokens, m.cacheWriteTokens])[0]
      : undefined;
  }
  const calls = () => events().filter((event) => event.kind === "tool.call").length;

  it("counts a reply that was still running at the last poll, once it is complete", async () => {
    addSession(SESSION, T0);
    put(SESSION, 1, "user", T0, { text: "go" });
    put(SESSION, 2, "assistant", T0 + 1_000, running(T0 + 1_000));
    await poll(T0 + 2_000);
    expect(events().map((event) => event.kind)).toEqual(["session.start", "session.prompt"]);

    put(SESSION, 2, "assistant", T0 + 1_000, complete(T0 + 1_000, tokens(500, 60, 40, 9_000, 100)));
    await poll(T0 + 30_000);
    await poll(T0 + 60_000);
    expect(total()).toEqual([500, 100, 9_000, 100]);
  });

  it("waits for a running reply also after an earlier prompt had finished", async () => {
    addSession(SESSION, T0);
    put(SESSION, 1, "assistant", T0, complete(T0, tokens(500, 60)));
    put(SESSION, 2, "idle", T0 + 5_000, { outcome: "succeeded" });
    // OpenCode leaves the idle time in place when the session goes on.
    setIdle(T0 + 5_000);
    put(SESSION, 3, "user", T0 + MINUTE, { text: "go on" });
    put(SESSION, 4, "assistant", T0 + MINUTE, running(T0 + MINUTE, [bash("ls", "running")]));
    await poll(T0 + MINUTE + 2_000);

    put(SESSION, 4, "assistant", T0 + MINUTE, complete(T0 + MINUTE, tokens(700, 80), [bash("ls")]));
    await poll(T0 + 2 * MINUTE);
    expect(total()).toEqual([1_200, 140, 0, 0]);
    expect(calls()).toBe(1);
  });

  it("counts a compaction, which gets its tokens when it ends", async () => {
    addSession(SESSION, T0);
    put(SESSION, 1, "assistant", T0, complete(T0, tokens(500, 60)));
    put(SESSION, 2, "compaction", T0 + 6_000, { time: { created: T0 + 6_000 }, status: "running" });
    await poll(T0 + 7_000);
    expect(total()).toEqual([500, 60, 0, 0]);

    put(SESSION, 2, "compaction", T0 + 6_000, {
      time: { created: T0 + 6_000 },
      status: "completed",
      model: MODEL,
      summary: "private",
      tokens: tokens(200, 300, 50, 8_000),
    });
    await poll(T0 + MINUTE);
    expect(total()).toEqual([700, 410, 8_000, 0]);
  });

  it("leaves the rows a fork copied from its parent to the parent", async () => {
    const fork = `${SESSION}_fork`;
    addSession(SESSION, T0);
    addSession(fork, T0 + MINUTE, SESSION);
    for (const session of [SESSION, fork]) {
      put(session, 1, "user", T0 + 1_000, { text: "go" });
      put(session, 2, "assistant", T0 + 2_000, complete(T0 + 2_000, tokens(500, 60), [bash("ls")]));
    }
    // The parent goes on after the fork, and so does the fork.
    put(SESSION, 3, "assistant", T0 + 2 * MINUTE, complete(T0 + 2 * MINUTE, tokens(30, 3)));
    put(fork, 3, "user", T0 + 3 * MINUTE, { text: "another way" });
    put(fork, 4, "assistant", T0 + 3 * MINUTE, complete(T0 + 3 * MINUTE, tokens(7, 1), [bash("ls")]));

    await poll(T0 + 4 * MINUTE);
    expect(total(SESSION)).toEqual([530, 63, 0, 0]);
    expect(total(fork)).toEqual([7, 1, 0, 0]);
    expect(events(fork).map((event) => event.kind).sort()).toEqual([
      "session.prompt",
      "session.start",
      "session.tokens",
      "tool.call",
    ]);
  });

  it("marks a total as one that counts each reply once, and leaves every other id as it was", async () => {
    addSession(SESSION, T0);
    put(SESSION, 1, "user", T0, { text: "go" });
    put(SESSION, 2, "assistant", T0 + 1_000, complete(T0 + 1_000, tokens(500, 60), [bash("ls")]));
    await poll(T0 + MINUTE);

    expect(Object.fromEntries(events().map((event) => [event.kind, event.eventId]))).toEqual({
      "session.start": opencodeEventId(SESSION, "start"),
      "session.prompt": opencodeEventId(SESSION, "prompt:1"),
      "tool.call": opencodeEventId(SESSION, "tool:2:0"),
      "session.tokens": `u2-${opencodeEventId(SESSION, "tokens:2")}`,
    });
  });

  describe("a session that an older Seorak began to read", () => {
    const statePath = () => join(sandbox, "opencode-tail.json");
    const readState = () => JSON.parse(readFileSync(statePath(), "utf8"));
    /** The state as an older Seorak saves it: without the word that its total is right. */
    function olderState(session: string, inputTokens: number): void {
      const state = readState();
      const entry = state.sessions[session];
      delete entry.countedOnce;
      entry.tokensByModel = {
        [MODEL.id]: { inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
      writeFileSync(statePath(), JSON.stringify(state), "utf8");
    }
    const marks = (session = SESSION) =>
      events(session)
        .filter((event) => event.kind === "session.tokens")
        .map((event) => isCountedOnce(event.eventId));

    it("gets its total anew from its rows, with the reply that was lost", async () => {
      addSession(SESSION, T0);
      put(SESSION, 1, "assistant", T0, complete(T0, tokens(500, 60)));
      await poll(T0 + 10_000);
      olderState(SESSION, 0);
      const before = events().length;

      await poll(T0 + 20_000);
      expect(events()).toHaveLength(before);

      put(SESSION, 2, "assistant", T0 + MINUTE, complete(T0 + MINUTE, tokens(700, 80)));
      await poll(T0 + 2 * MINUTE);
      expect(total()).toEqual([1_200, 140, 0, 0]);
      expect(marks()).toEqual([true, true]);
      // An older Seorak must go on reading this file, and it asks for this version.
      expect(readState().version).toBe(1);
    });

    it("gives a fork its own replies only, though its copied rows were read", async () => {
      const fork = `${SESSION}_fork`;
      addSession(fork, T0 + MINUTE, SESSION);
      put(fork, 1, "assistant", T0, complete(T0, tokens(500, 60)));
      put(fork, 2, "assistant", T0 + 2 * MINUTE, complete(T0 + 2 * MINUTE, tokens(7, 1)));
      await poll(T0 + 3 * MINUTE);
      olderState(fork, 507);

      put(fork, 3, "assistant", T0 + 4 * MINUTE, complete(T0 + 4 * MINUTE, tokens(30, 3)));
      await poll(T0 + 5 * MINUTE);
      expect(total(fork)).toEqual([37, 4, 0, 0]);
      expect(marks(fork)).toEqual([true, true]);
    });

    it.each([
      ["a session", null, [true, true, false, false]], // its first two rows are in two quarters
      ["a fork", `${SESSION}_parent`, [true, false, false]],
    ])("keeps the total of %s without the mark when rows behind it are gone", async (_what, parent, marked) => {
      addSession(SESSION, T0, parent);
      put(SESSION, 1, "assistant", T0 - MINUTE, complete(T0 - MINUTE, tokens(500, 60)));
      put(SESSION, 2, "assistant", T0, complete(T0, tokens(400, 60)));
      await poll(T0 + 10_000);
      olderState(SESSION, 900);
      db.prepare("DELETE FROM session_message WHERE seq = 1").run();

      for (const seq of [3, 4]) {
        const at = T0 + seq * MINUTE;
        put(SESSION, seq, "assistant", at, complete(at, tokens(100, 10)));
        await poll(at + 10_000);
      }
      const last = events().at(-1)!;
      expect(usageCounts("opencode", last.kind, last.eventId)).toBe(false);
      expect(total()).toEqual([1_100, 20, 0, 0]);
      expect(marks()).toEqual(marked);
    });

    /** How many polls count the session's rows anew, each poll with one more reply to read. */
    async function recounts(seqs: number[], poller = pollOpenCodeOnce): Promise<number> {
      const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
      try {
        for (const seq of seqs) {
          const at = T0 + seq * MINUTE;
          put(SESSION, seq, "assistant", at, complete(at, tokens(100, 10)));
          await poll(at + 10_000, poller);
        }
        return prepare.mock.calls.filter(([sql]) => sql.includes("json_remove")).length;
      } finally {
        prepare.mockRestore();
      }
    }
    async function readByOlderSeorak(): Promise<void> {
      addSession(SESSION, T0);
      put(SESSION, 1, "assistant", T0, complete(T0, tokens(500, 60)));
      put(SESSION, 2, "assistant", T0, complete(T0, tokens(400, 60)));
      await poll(T0 + 10_000);
      olderState(SESSION, 900);
    }

    it("is counted anew once, also when rows behind its total are gone and after a restart", async () => {
      await readByOlderSeorak();
      db.prepare("DELETE FROM session_message WHERE seq = 1").run();

      expect(await recounts([3, 4, 5])).toBe(1);
      vi.resetModules();
      const restarted = await import("../src/opencode-tailer.ts");
      expect(await recounts([6, 7], restarted.pollOpenCodeOnce)).toBe(0);
      expect(total()).toEqual([1_400, 50, 0, 0]);
      expect(marks().slice(1)).toEqual([false, false, false, false, false]);
    });

    it("is counted anew at the next poll when its rows could not be read", async () => {
      await readByOlderSeorak();
      const { prepare } = DatabaseSync.prototype;
      const failing = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
        if (sql.includes("json_remove")) throw new Error("database is locked");
        return prepare.call(this, sql);
      });
      put(SESSION, 3, "assistant", T0 + MINUTE, complete(T0 + MINUTE, tokens(100, 10)));
      await poll(T0 + MINUTE + 10_000);
      failing.mockRestore();
      expect(marks()).toEqual([true, false]);

      expect(await recounts([4, 5])).toBe(1);
      expect(total()).toEqual([1_200, 150, 0, 0]);
      expect(marks()).toEqual([true, false, true, true]);
    });

    it("keeps that rows are gone when a reply is given up", async () => {
      const DAY = 24 * 60 * MINUTE;
      await readByOlderSeorak();
      db.prepare("DELETE FROM session_message WHERE seq = 1").run();
      put(SESSION, 3, "assistant", T0 + MINUTE, complete(T0 + MINUTE, tokens(100, 10)));
      put(SESSION, 4, "assistant", T0 + 2 * MINUTE, running(T0 + 2 * MINUTE));
      await poll(T0 + DAY + 3 * MINUTE);

      // It completes after all, with more than the rows that are gone had.
      put(SESSION, 4, "assistant", T0 + 2 * MINUTE, complete(T0 + 2 * MINUTE, tokens(9_000, 900)));
      const at = T0 + DAY + 50 * MINUTE;
      put(SESSION, 5, "assistant", at, complete(at, tokens(100, 10)));
      await poll(at + 10_000);
      expect(marks()).toEqual([true, false, false]);
    });
  });

  it("keeps the mark of a right total when rows behind it are gone", async () => {
    addSession(SESSION, T0);
    put(SESSION, 1, "assistant", T0, complete(T0, tokens(500, 60)));
    await poll(T0 + 10_000);
    db.prepare("DELETE FROM session_message WHERE seq = 1").run();
    put(SESSION, 2, "assistant", T0 + MINUTE, complete(T0 + MINUTE, tokens(100, 10)));
    await poll(T0 + 2 * MINUTE);

    expect(total()).toEqual([600, 70, 0, 0]);
    const last = events().at(-1)!;
    expect(usageCounts("opencode", last.kind, last.eventId)).toBe(true);
  });

  it("counts a reply that completes after it was given up, with the next one", async () => {
    const DAY = 24 * 60 * MINUTE;
    addSession(SESSION, T0);
    put(SESSION, 1, "assistant", T0, running(T0, [bash("ls"), bash("sleep 9999", "running")]));
    await poll(T0 + DAY + MINUTE);
    expect(calls()).toBe(2);
    expect(total()).toBeUndefined();

    put(SESSION, 1, "assistant", T0, complete(T0, tokens(500, 60), [bash("ls"), bash("sleep 9999")]));
    put(SESSION, 2, "assistant", T0 + DAY + 50 * MINUTE, complete(T0 + DAY + 50 * MINUTE, tokens(700, 80)));
    await poll(T0 + DAY + 51 * MINUTE);
    expect(total()).toEqual([1_200, 140, 0, 0]);
  });
});
