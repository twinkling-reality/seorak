/**
 * opencode-replies.test.ts: replies as OpenCode 2.0.18, 2.4.6 and 2.6.7 write them. The
 * rows are shaped like the ones those versions stored in a run against a local model.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionEvent, ToolCallEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { opencodeEventId } from "../src/adapters/opencode.ts";
import { pollOpenCodeOnce } from "../src/opencode-tailer.ts";
import { makeRepo } from "./support/temp-repos.ts";

const ms = (minute: number, second = 0): number => Date.UTC(2026, 11, 1, 9, minute, second);
const iso = (minute: number, second = 0): string => new Date(ms(minute, second)).toISOString();

let sandbox: string;
let repo: string;
let db: DatabaseSync;
const saved = { ...process.env };

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-replies-"));
  repo = makeRepo(sandbox, "repo");
  process.env.SEORAK_DIR = join(sandbox, "state");
  process.env.SEORAK_MOMENTUM = "1";
  mkdirSync(process.env.SEORAK_DIR);
  db = new DatabaseSync(join(sandbox, "opencode.db"));
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, directory TEXT, version TEXT, parent_id TEXT, fork_session_id TEXT,
      time_created INTEGER, time_updated INTEGER, time_idle INTEGER, idle_outcome TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT
    );
  `);
});

afterEach(() => {
  db.close();
  for (const name of ["SEORAK_DIR", "SEORAK_MOMENTUM"]) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  vi.restoreAllMocks();
  rmSync(sandbox, { recursive: true, force: true });
});

const poll = (nowIso: string): Promise<number> =>
  pollOpenCodeOnce({
    dbPath: join(sandbox, "opencode.db"),
    collectorDirectory: process.env.SEORAK_DIR!,
    nowIso,
  });

function stored(): SessionEvent[] {
  const log = join(process.env.SEORAK_DIR!, "events.jsonl");
  return existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map((row) => JSON.parse(row) as SessionEvent)
    : [];
}
const kinds = (kind: SessionEvent["kind"]) => stored().filter((event) => event.kind === kind);
const calls = () => kinds("tool.call") as ToolCallEvent[];

function session(id: string, fields: { idle?: number; created?: number; fork?: string } = {}): void {
  const created = fields.created ?? ms(0);
  db.prepare("INSERT INTO session_v2 VALUES (?, ?, '2.6.7', NULL, ?, ?, ?, ?, NULL)").run(
    id, repo, fields.fork ?? null, created, created, fields.idle ?? null,
  );
}
function message(sessionId: string, seq: number, type: string, at: number, data: object): string {
  const id = `msg_${sessionId}_${seq}`;
  db.prepare("INSERT OR REPLACE INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run(
    id, sessionId, type, seq, at, JSON.stringify(data),
  );
  return id;
}
const shell = (status: string, metadata: object = {}, command = "npm test") => ({
  type: "tool",
  id: "call_1",
  name: "shell",
  state: { status, input: { command }, metadata },
  time: { created: ms(1), ran: ms(1, 1), completed: ms(1, 4) },
});

const edit = (status = "completed") => ({
  type: "tool",
  name: "edit",
  state: { status, input: { path: "a.txt", oldString: "a", newString: "b" } },
});
/** Set what OpenCode notes about session A. */
const note = (field: "time_updated" | "time_idle", at: number): void =>
  db.exec(`UPDATE session_v2 SET ${field} = ${at} WHERE id = '${A}'`);

const A = "ses_a0000000000000000000000001";
const B = "ses_b0000000000000000000000001";

describe("the tool calls of a reply", () => {
  /** Where each version keeps the blocks of a reply. */
  const LAYOUTS: Record<string, (blocks: object[]) => void> = {
    "in the row (2.0.18)": (blocks) => {
      message(A, 2, "assistant", ms(1), { time: { created: ms(1), completed: ms(2) }, content: blocks });
    },
    "in session_part (2.4.6 and 2.6.7)": (blocks) => {
      db.exec(`CREATE TABLE session_part (
        message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT,
        time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY (message_id, ordinal)
      )`);
      const id = message(A, 2, "assistant", ms(1), {
        time: { created: ms(1), completed: ms(2) },
        content: [],
      });
      blocks.forEach((block, ordinal) => {
        db.prepare("INSERT INTO session_part VALUES (?, ?, ?, 'tool', 'c', ?, ?, ?)").run(
          id, A, ordinal + 5, ms(1), ms(1), JSON.stringify(block), // the first ones can be gone
        );
      });
    },
  };

  it.each(Object.keys(LAYOUTS))("are read %s", async (layout) => {
    session(A);
    message(A, 1, "user", ms(0), {});
    LAYOUTS[layout]!([
      { type: "text", text: "MARKER" },
      shell("completed", { exit: 1 }),
      {
        type: "tool",
        name: "edit",
        state: {
          status: "completed",
          input: { path: "a.txt", oldString: "a", newString: "b" },
          metadata: { files: [{ file: "a.txt", status: "modified", additions: 1, deletions: 1 }] },
        },
      },
      { type: "tool", name: "task", state: { status: "completed", input: {}, metadata: { sessionID: B } } },
      {
        type: "tool",
        name: "execute",
        state: {
          status: "completed",
          input: { code: "MARKER" },
          metadata: {
            toolCalls: [
              { tool: "shell", status: "completed", input: { command: "npm test" } },
              { tool: "edit", status: "error", input: { path: "a.txt" } },
            ],
          },
        },
      },
    ]);
    await poll(iso(2, 5));
    await poll(iso(2, 10));
    expect(calls().map((call) => [call.toolName, call.errored])).toEqual([
      ["Bash", true],
      ["Edit", false],
      ["Task", false],
      ["Bash", undefined],
      ["Edit", true],
    ]);
    expect(calls()[0]).toMatchObject({ verificationKind: "test", verificationPassed: false, durationMs: 3000 });
    expect(calls()[1]!.fileId).toMatch(/^[0-9a-f]{64}$/);
    expect(calls()[2]!.spawnedSessionId).toBe(B);
    expect(new Set(calls().map((call) => call.eventId)).size).toBe(5);
    const key = layout.startsWith("in the row") ? 1 : 6;
    expect(calls()[0]!.eventId).toBe(opencodeEventId(A, `tool:2:${key}`));
    expect(JSON.stringify(stored())).not.toContain("MARKER");
  });

  it.each([
    ["the command was killed", shell("completed", { killed: true })],
    ["the command was killed by a signal", shell("completed", { signal: "SIGKILL" })],
    ["the command runs in the background", shell("completed", { status: "running", shellID: "sh_1" })],
    ["the command timed out", shell("completed", { timeout: true })],
    ["the command still runs in a finished reply", shell("running")],
    ["an edit still runs in a finished reply", edit("running")],
  ])("have no known result when %s", async (_name, block) => {
    session(A);
    LAYOUTS["in the row (2.0.18)"]!([block]);
    await poll(iso(2, 5));
    expect(calls()).toHaveLength(1);
    expect(calls()[0]).not.toHaveProperty("errored");
    expect(calls()[0]).not.toHaveProperty("verificationPassed");
  });
});

describe("a time that no event can carry", () => {
  it.each([
    ["above 2^53, which no number holds", "9007199254740993"],
    ["of a year with five digits", "253402300800000"],
  ])("%s does not stop the other sessions", async (_name, time) => {
    session(A);
    message(A, 1, "user", ms(0), {});
    session(B);
    message(B, 1, "user", ms(0), {});
    message(B, 2, "user", ms(1), {});
    db.exec(`UPDATE session_v2 SET time_idle = ${time} WHERE id = '${B}'`);
    db.exec(`UPDATE session_message SET time_created = ${time} WHERE session_id = '${B}' AND seq = 2`);
    await poll(iso(1, 5));
    await poll(iso(1, 10));
    const prompts = stored().filter((event) => event.kind === "session.prompt");
    expect(prompts.map((event) => [event.sessionId, event.at])).toEqual([
      [A, iso(0)],
      [B, iso(0)],
      [B, iso(0)], // dated like the row before it
    ]);
  });
});

describe("calls of one reply that ran side by side", () => {
  const timed = (block: object, ran: number, completed: number) => ({
    ...block,
    time: { created: ms(1), ran: ms(1, ran), completed: ms(1, completed) },
  });
  const nested = { tool: "edit", status: "completed", input: { path: "a.txt" } };
  const script = {
    type: "tool",
    name: "execute",
    state: { status: "completed", input: {}, metadata: { toolCalls: [nested] } },
  };
  const test = shell("completed", { exit: 0 });

  it.each([
    ["the edit ended after the check", [timed(edit(), 3, 9), timed(test, 3, 5)], "stale_verification"],
    ["the edit ended while the check ran", [timed(edit(), 3, 4), timed(test, 3, 5)], "stale_verification"],
    ["the check began when the edit ended", [timed(edit(), 3, 4), timed(test, 4, 5)], "stale_verification"],
    ["the check began after the edit", [timed(edit(), 3, 4), timed(test, 5, 9)], "clean"],
    ["a script that edits ended after the check", [timed(script, 3, 9), timed(test, 4, 5)], "stale_verification"],
  ])("count as they took effect when %s", async (_name, blocks, status) => {
    session(A);
    message(A, 2, "assistant", ms(1), { time: { created: ms(1), completed: ms(2) }, content: blocks });
    await poll(iso(2, 5));
    await poll(iso(40));
    const receipts = stored().filter((event) => event.kind === "session.integrity");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ receipt: { status } });
  });
});

describe("a reply that is not finished", () => {
  it("counts in the receipt with what it did, so that no check before it vouches for it", async () => {
    session(A);
    const done = { created: ms(1), completed: ms(2) };
    message(A, 2, "assistant", ms(1), { time: done, content: [shell("completed", { exit: 0 })] });
    message(A, 3, "assistant", ms(3), {
      time: { created: ms(3) },
      content: [
        edit(),
        shell("running", {}, "sleep 100"),
      ],
    });
    await poll(iso(3, 5));
    await poll(iso(40));
    expect(calls()).toHaveLength(1);
    const receipt = { status: "stale_verification", editCalls: 1 };
    expect(kinds("session.integrity")).toMatchObject([{ receipt }]);

    // It ends after all, and its edit still counts once.
    message(A, 3, "assistant", ms(3), {
      time: { created: ms(3), completed: ms(41) },
      content: [edit(), shell("completed", { exit: 0 }, "sleep 100")],
    });
    await poll(iso(41, 5));
    await poll(iso(80));
    expect(kinds("session.integrity")).toMatchObject([{ receipt }, { receipt }]);
  });

  const unfinished = (blocks: object[]) =>
    message(A, 2, "assistant", ms(1), { time: { created: ms(1) }, content: blocks });

  it("is waited for, also before its first block is written", async () => {
    session(A, { idle: ms(0) }); // the end of the turn before
    message(A, 1, "user", ms(0), {});
    unfinished([]);
    await poll(iso(1, 5));
    unfinished([shell("running")]);
    await poll(iso(1, 10));
    for (const status of ["pending", "running"]) {
      message(A, 2, "assistant", ms(1), { content: [shell(status)] }); // a row that has no time
      await poll(iso(1, 15));
    }
    expect(calls()).toEqual([]);
    message(A, 2, "assistant", ms(1), {
      time: { created: ms(1), completed: ms(2) },
      content: [shell("completed", { exit: 0 })],
    });
    await poll(iso(2, 5));
    expect(calls()).toMatchObject([{ errored: false, verificationPassed: true }]);
  });

  it("does not keep a killed session from going idle, and its call is stored after a day", async () => {
    session(A);
    message(A, 1, "user", ms(0), {});
    unfinished([shell("running")]);
    await poll(iso(1, 5));
    await poll(iso(30, 59));
    expect(kinds("session.integrity")).toHaveLength(0);
    await poll(iso(31));
    await poll(iso(32));
    expect(kinds("session.integrity")).toHaveLength(1);
    note("time_updated", ms(60)); // OpenCode still wrote to it
    await poll(iso(24 * 60 + 1));
    expect(calls()).toEqual([]);

    await poll(iso(25 * 60));
    await poll(iso(25 * 60 + 1));
    expect(calls()).toMatchObject([{ toolName: "Bash", verificationKind: "test" }]);
    expect(calls()[0]).not.toHaveProperty("errored");
    const receipts = kinds("session.integrity").map((event) => event.at);
    expect(receipts).toEqual([iso(31), new Date(ms(60 + 60) + 1).toISOString()]);
  });

  it("has its receipt on its own day when it is found killed a week later", async () => {
    session(A);
    unfinished([shell("running")]);
    await poll(iso(7 * 24 * 60));
    await poll(iso(7 * 24 * 60 + 1));
    const days = kinds("session.integrity").map((event) => event.at.slice(0, 10));
    expect(new Set(days)).toEqual(new Set(["2026-12-01"]));
  });

  it("gives no commit of a later day to a killed session that is found late", async () => {
    session(A);
    message(A, 1, "user", ms(0), {});
    await poll(iso(0, 30));
    unfinished([shell("running")]);
    await poll(iso(1, 5));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    git("commit", "-q", "--allow-empty", "-m", "of a later day");
    await poll(iso(3 * 24 * 60));
    expect(kinds("session.integrity")).toHaveLength(1);
    expect(kinds("session.delta")).toEqual([]);
  });

  it("is read as it is once the session went on without it", async () => {
    session(A);
    unfinished([shell("running")]);
    message(A, 3, "user", ms(5), {});
    message(A, 4, "assistant", ms(6), {
      time: { created: ms(6), completed: ms(6, 5) },
      content: [shell("completed", { exit: 0 }, "ls")],
    });
    await poll(iso(7));
    expect(calls().map((call) => call.errored)).toEqual([undefined, false]);
  });

  it.each([
    ["by a row", () => void message(A, 3, "idle", ms(5), {})],
    ["by its idle time", () => note("time_idle", ms(5))],
  ])("is read as it is once the session went idle, %s", async (_name, goIdle) => {
    session(A);
    unfinished([shell("running")]);
    goIdle();
    await poll(iso(7));
    expect(calls()).toHaveLength(1);
  });
});

describe("the end of a session", () => {
  it.each([
    ["its last row", () => {}, 50],
    ["the last write to it", () => note("time_updated", ms(25)), 55],
    ["its idle time", () => note("time_idle", ms(25)), 55],
  ])("comes 30 minutes after %s, whichever is newest", async (_name, change, end) => {
    session(A, { idle: ms(1) });
    message(A, 1, "user", ms(0), {});
    message(A, 2, "user", ms(20), {});
    change();
    await poll(iso(20, 5));
    await poll(iso(32));
    await poll(iso(end - 1, 59));
    expect(kinds("session.integrity")).toHaveLength(0);
    await poll(iso(end));
    expect(kinds("session.integrity")).toHaveLength(1);
  });

  it.each([
    ["during a reply", ms(0), [[1, "user"], [2, "assistant"]]],
    ["before it went idle", undefined, [[1, "user"]]],
  ] as const)("credits no commits when it is found late after a kill %s", async (_name, idle, rows) => {
    session(A, idle === undefined ? {} : { idle });
    for (const [seq, type] of rows) message(A, seq, type, ms(seq - 1), { time: { created: ms(seq - 1) } });
    await poll(iso(0, 5));
    await poll(iso(62));
    expect(kinds("session.integrity")).toHaveLength(1);
    expect(kinds("session.delta")).toHaveLength(0);
  });
});

describe("a fork", () => {
  it("does not count the rows again that it copied from the original", async () => {
    session(A);
    message(A, 1, "user", ms(0), {});
    message(A, 2, "assistant", ms(1), {
      time: { created: ms(1), completed: ms(2) },
      content: [shell("completed", { exit: 0 })],
    });
    session(B, { created: ms(5), fork: A });
    message(B, 1, "user", ms(0), {});
    message(B, 2, "assistant", ms(1), {
      time: { created: ms(1), completed: ms(2) },
      content: [shell("completed", { exit: 0 })],
    });
    message(B, 3, "user", ms(6), {});
    await poll(iso(6, 5));
    expect(calls().map((call) => call.sessionId)).toEqual([A]);
    expect(kinds("session.prompt").map((event) => [event.sessionId, event.at])).toEqual([
      [A, iso(0)],
      [B, iso(6)],
    ]);
  });

  it("is read on behind more copied rows than one poll reads", async () => {
    session(B, { created: ms(5), fork: A });
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
      INSERT INTO session_message SELECT 'copy' || i, '${B}', 'user', i, ${ms(0)}, '{}' FROM n`);
    message(B, 501, "user", ms(5), {}); // asked as the fork was made
    await poll(iso(5, 5));
    await poll(iso(5, 10));
    expect(kinds("session.prompt").map((event) => event.at)).toEqual([iso(5)]);
  });
});

describe("a receipt that is earned again", () => {
  it("has the calls of a reply left unfinished, and none that a fork copied", async () => {
    const done = { created: ms(1), completed: ms(2) };
    session(A);
    message(A, 1, "assistant", ms(1), { time: { created: ms(1) }, content: [edit(), shell("running")] });
    message(A, 2, "assistant", ms(2), { time: done, content: [] });
    session(B, { created: ms(5), fork: A });
    message(B, 1, "assistant", ms(1), { time: done, content: [edit()] });
    message(B, 2, "assistant", ms(6), { time: done, content: [shell("completed", { exit: 0 })] });
    await poll(iso(6, 5));
    const path = join(process.env.SEORAK_DIR!, "opencode-tail.json");
    const state = JSON.parse(readFileSync(path, "utf8")) as { sessions: Record<string, { receipt?: unknown }> };
    for (const entry of Object.values(state.sessions)) delete entry.receipt; // as an older build left it
    writeFileSync(path, JSON.stringify(state));
    await poll(iso(50));
    expect(kinds("session.integrity")).toMatchObject([
      { sessionId: A, receipt: { editCalls: 1, verificationRunsTotal: 1 } },
      { sessionId: B, receipt: { editCalls: 0, verificationRunsTotal: 1 } },
    ]);
  });
});
