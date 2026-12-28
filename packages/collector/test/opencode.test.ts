import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CAPABILITY_REGISTRY, type SessionEvent, type ToolCallEvent } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addOrUpdateAccountProfile } from "../src/accounts-registry.ts";
import {
  buildOpenCodeSessionIntegrity,
  initialOpenCodeSessionState,
  parseOpenCodeMessageRow,
  type OpenCodeSessionMeta,
} from "../src/adapters/opencode.ts";
import { assertEmitSafe } from "../src/emit.ts";
import { deriveRunVerificationReceiptFromToolCalls } from "../src/local-readings/verification.ts";
import { openLocalHistory, readLocalSessionAccountsIn } from "../src/local-store.ts";
import { pollOpenCodeOnce, type OpenCodeTailState } from "../src/opencode-tailer.ts";
import { stoppedOnce } from "./support/stop-signal.ts";

function isolatedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_") && key !== "GIT_CONFIG_NOSYSTEM" && key !== "GIT_ATTR_NOSYSTEM") {
      delete env[key];
    }
  }
  return env;
}

function runGit(cwd: string, args: string[]): void {
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, env: isolatedGitEnv(), stdio: "ignore" },
  );
}

describe("OpenCode 2.0+ passive SQLite tailer", () => {
  let sandbox: string;
  let stateDir: string;
  let repoDir: string;
  let dbPath: string;
  const savedEnv = {
    dir: process.env.SEORAK_DIR,
    momentum: process.env.SEORAK_MOMENTUM,
    opencode: process.env.SEORAK_OPENCODE,
    database: process.env.SEORAK_OPENCODE_DB,
  };

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "seorak-opencode-"));
    stateDir = join(sandbox, "seorak-state");
    repoDir = join(sandbox, "opencode-project");
    dbPath = join(sandbox, "opencode.db");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    runGit(repoDir, ["init", "-b", "main"]);
    writeFileSync(join(repoDir, "lib.ts"), "export const x = 10;\n", "utf8");
    runGit(repoDir, ["add", "lib.ts"]);
    runGit(repoDir, ["commit", "-m", "init"]);

    process.env.SEORAK_DIR = stateDir;
    process.env.SEORAK_MOMENTUM = "1";
    delete process.env.SEORAK_OPENCODE;
  });

  afterEach(() => {
    if (savedEnv.dir === undefined) delete process.env.SEORAK_DIR;
    else process.env.SEORAK_DIR = savedEnv.dir;
    if (savedEnv.momentum === undefined) delete process.env.SEORAK_MOMENTUM;
    else process.env.SEORAK_MOMENTUM = savedEnv.momentum;
    if (savedEnv.opencode === undefined) delete process.env.SEORAK_OPENCODE;
    else process.env.SEORAK_OPENCODE = savedEnv.opencode;
    if (savedEnv.database === undefined) delete process.env.SEORAK_OPENCODE_DB;
    else process.env.SEORAK_OPENCODE_DB = savedEnv.database;
    vi.restoreAllMocks();
    rmSync(sandbox, { recursive: true, force: true });
  });

  function readLoggedEvents(): SessionEvent[] {
    const p = join(stateDir, "events.jsonl");
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .trim()
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as SessionEvent);
  }

  function createSchema(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        directory TEXT,
        version TEXT,
        parent_id TEXT,
        fork_session_id TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        time_idle INTEGER,
        idle_outcome TEXT
      );
      CREATE TABLE session_message (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        data TEXT,
        time_created INTEGER,
        PRIMARY KEY (session_id, seq)
      );
    `);
  }

  function insertSession(db: DatabaseSync, id: string, createdMs: number, updatedMs: number): void {
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, NULL, NULL, ?, ?, NULL, NULL)").run(
      id,
      repoDir,
      "2.1.0",
      createdMs,
      updatedMs,
    );
  }

  function tailState(): OpenCodeTailState {
    return JSON.parse(readFileSync(join(stateDir, "opencode-tail.json"), "utf8")) as OpenCodeTailState;
  }

  it("tails session_v2 + session_message read-only, tracks lineage, tokens, tool calls, and emits 30m idle delta + stale_verification integrity", async () => {
    const rootId = "ses_opencode_root_01";
    const childId = "ses_opencode_child_02";
    const spawnedId = "ses_opencode_sub_03";

    const db = new DatabaseSync(dbPath);
    createSchema(db);
    const t0 = Date.parse("2026-12-01T12:00:00.000Z");

    db.prepare(
      "INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(rootId, repoDir, "2.1.0", null, null, t0, t0 + 1000, null, null);
    db.prepare(
      "INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(childId, repoDir, "2.1.0", rootId, null, t0 + 2000, t0 + 20_000, null, null);

    const insertMsg = db.prepare(
      "INSERT INTO session_message VALUES (?, ?, ?, ?, ?)",
    );
    insertMsg.run(
      childId,
      1,
      "user",
      JSON.stringify({ text: "confidential prompt content" }),
      t0 + 3000,
    );
    insertMsg.run(
      childId,
      2,
      "assistant",
      JSON.stringify({
        modelID: "anthropic/claude-sonnet-4-5",
        tokens: {
          input: 800,
          output: 200,
          cache: { read: 1200, write: 300 },
        },
        content: [
          {
            type: "tool",
            tool: "edit",
            state: {
              status: "completed",
              input: {
                filePath: "lib.ts",
                oldString: "export const x = 10;",
                newString: "export const x = 20;\nexport const y = 30;",
              },
            },
          },
          {
            type: "tool",
            tool: "bash",
            state: {
              status: "completed",
              input: { command: "pytest -q" },
              metadata: { exit: 0 },
            },
          },
          {
            type: "tool",
            tool: "task",
            state: {
              status: "completed",
              input: { description: "subtask" },
              metadata: { sessionId: spawnedId },
            },
          },
        ],
      }),
      t0 + 10_000,
    );
    // Unverified edit AFTER passing test -> stale_verification!
    insertMsg.run(
      childId,
      3,
      "assistant",
      JSON.stringify({
        modelID: "google/gemini-2.5-pro",
        tokens: {
          input: 400,
          output: 90,
          cache: { read: 500, write: 0 },
        },
        content: [
          {
            type: "tool",
            tool: "write",
            state: {
              status: "completed",
              input: {
                filePath: "extra.ts",
                content: "export const z = 1;\nexport const w = 2;\n",
              },
            },
          },
        ],
      }),
      t0 + 15_000,
    );
    db.close();

    const emitted1 = await pollOpenCodeOnce({
      dbPath,
      collectorDirectory: stateDir,
      activatedAt: "2026-01-01T00:00:00.000Z",
      nowIso: "2026-12-01T12:01:00.000Z",
    });
    expect(emitted1).toBeGreaterThanOrEqual(7);

    const events1 = readLoggedEvents();
    const childStart = events1.find(
      (e) => e.kind === "session.start" && e.sessionId === childId,
    );
    expect(childStart).toBeDefined();
    if (childStart?.kind === "session.start") {
      expect(childStart.agent).toBe("opencode");
      expect(childStart.agentVersion).toBe("2.1.0");
      expect(childStart.capabilities).toEqual(CAPABILITY_REGISTRY.opencode);
      expect(childStart.parentSessionId).toBe(rootId);
      expect(childStart.rootSessionId).toBe(rootId);
      expect(childStart.depth).toBe(1);
    }

    const childTokens = events1
      .filter((e) => e.kind === "session.tokens" && e.sessionId === childId)
      .at(-1);
    expect(childTokens?.kind).toBe("session.tokens");
    if (childTokens?.kind === "session.tokens") {
      expect(childTokens.models).toEqual([
        {
          model: "claude-sonnet-4-5",
          inputTokens: 800,
          outputTokens: 200,
          cacheReadTokens: 1200,
          cacheWriteTokens: 300,
        },
        {
          model: "gemini-2.5-pro",
          inputTokens: 400,
          outputTokens: 90,
          cacheReadTokens: 500,
          cacheWriteTokens: 0,
        },
      ]);
    }

    const taskCall = events1.find(
      (e) =>
        e.kind === "tool.call" &&
        e.sessionId === childId &&
        e.toolName === "Task",
    );
    expect(taskCall?.kind).toBe("tool.call");
    if (taskCall?.kind === "tool.call") {
      expect(taskCall.spawnedSessionId).toBe(spawnedId);
    }

    // Mark childId idle in session_v2 and advance clock >= 30m past time_idle.
    const dbUpdate = new DatabaseSync(dbPath);
    dbUpdate
      .prepare("UPDATE session_v2 SET time_idle = ?, idle_outcome = ? WHERE id = ?")
      .run(t0 + 20_000, "completed", childId);
    dbUpdate.close();

    writeFileSync(join(repoDir, "extra.ts"), "export const z = 1;\n", "utf8");

    const emittedIdle = await pollOpenCodeOnce({
      dbPath,
      collectorDirectory: stateDir,
      nowIso: "2026-12-01T12:35:00.000Z",
    });
    // session.delta + session.integrity, for childId and for its parent, which was killed:
    // it has been quiet as long and never got a `time_idle`.
    expect(emittedIdle).toBe(4);

    const allEvents = readLoggedEvents();
    const integrity = allEvents.find(
      (e) => e.kind === "session.integrity" && e.sessionId === childId,
    );
    expect(integrity?.kind).toBe("session.integrity");
    if (integrity?.kind === "session.integrity") {
      expect(integrity.receipt.status).toBe("stale_verification");
      expect(integrity.receipt.editCalls).toBe(2);
      expect(integrity.receipt.unverifiedEditsAfterCheck).toBe(1);
      expect(integrity.receipt.verifiedKinds).toEqual(["test"]);
    }

    // Re-sweep is idempotent.
    expect(
      await pollOpenCodeOnce({
        dbPath,
        collectorDirectory: stateDir,
        nowIso: "2026-12-01T12:40:00.000Z",
      }),
    ).toBe(0);

    const rawSerialized = JSON.stringify(allEvents);
    expect(rawSerialized).not.toContain("confidential prompt content");
    expect(rawSerialized).not.toContain(repoDir);
    for (const ev of allEvents) {
      expect(parseSessionEvent(ev)).not.toBeNull();
      expect(() => assertEmitSafe(ev)).not.toThrow();
    }
  });

  it("attributes OpenCode sessions to a connected opencode profile accountRef", async () => {
    const profile = addOrUpdateAccountProfile({
      agent: "opencode",
      configDir: dirname(dbPath),
      label: "OpenCode Default",
      installHooks: false,
      directory: stateDir,
    });

    const db = new DatabaseSync(dbPath);
    createSchema(db);
    const t0 = Date.parse("2026-12-01T12:00:00.000Z");
    db.prepare(
      `INSERT INTO session_v2 (id, directory, version, parent_id, fork_session_id, time_created, time_updated, time_idle, idle_outcome)
       VALUES (?, ?, ?, NULL, NULL, ?, ?, NULL, NULL)`,
    ).run("ses_opencode_acct_01", repoDir, "2.0.1", t0, t0);
    db.close();

    const emitted = await pollOpenCodeOnce({
      dbPath,
      collectorDirectory: stateDir,
      nowIso: "2026-12-01T12:01:00.000Z",
    });
    expect(emitted).toBe(1);

    const startEvent = readLoggedEvents().find(
      (e) => e.kind === "session.start" && e.sessionId === "ses_opencode_acct_01",
    );
    expect(startEvent?.kind).toBe("session.start");
    if (startEvent?.kind === "session.start") {
      expect(startEvent.accountRef).toBe(profile.profile.accountRef);
    }

    const localDb = openLocalHistory(stateDir);
    try {
      const mapping = readLocalSessionAccountsIn(localDb, ["ses_opencode_acct_01"]);
      expect(mapping.get("ses_opencode_acct_01")).toBe(profile.profile.accountRef);
    } finally {
      localDb.close();
    }
  });

  it("keeps the activation of a first tick whose database read failed", async () => {
    // No dbPath option, so a missing state file activates at the tick's own time.
    process.env.SEORAK_OPENCODE_DB = dbPath;
    const sessionId = "ses_opencode_locked_01";
    const t0 = Date.parse("2026-12-01T12:00:00.000Z");
    const writer = new DatabaseSync(dbPath);
    createSchema(writer);
    insertSession(writer, sessionId, t0 + 60_000, t0 + 10 * 60_000);

    // A writer that holds the database makes every read fail.
    writer.exec("BEGIN EXCLUSIVE");
    for (const nowIso of [
      "2026-12-01T12:00:00.000Z",
      "2026-12-01T12:30:00.000Z",
      "2026-12-01T13:30:00.000Z",
    ]) {
      expect(await pollOpenCodeOnce({ collectorDirectory: stateDir, nowIso })).toBe(0);
    }
    writer.exec("COMMIT");
    writer.close();

    // The session began after the first tick, so it is not history, however long
    // the database took to become readable.
    await pollOpenCodeOnce({ collectorDirectory: stateDir, nowIso: "2026-12-01T14:00:00.000Z" });
    expect(
      readLoggedEvents()
        .filter((e) => e.kind === "session.start")
        .map((e) => e.sessionId),
    ).toEqual([sessionId]);
    expect(tailState().activatedAt).toBe("2026-12-01T12:00:00.000Z");
  });

  it("logs a failing database read once, and again only after a read that worked", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failures = () =>
      error.mock.calls.filter((call) => String(call[0]).includes("database read failed")).length;
    const tick = async () => await pollOpenCodeOnce({ dbPath, collectorDirectory: stateDir });
    const writer = new DatabaseSync(dbPath);
    createSchema(writer);

    writer.exec("BEGIN EXCLUSIVE");
    await tick();
    await tick();
    expect(failures()).toBe(1);

    writer.exec("COMMIT");
    await tick();
    expect(failures()).toBe(1);

    writer.exec("BEGIN EXCLUSIVE");
    await tick();
    await tick();
    expect(failures()).toBe(2);
    writer.exec("COMMIT");
    writer.close();
  });

  it("leaves the sessions it has not reached to the next poll when it is stopped", async () => {
    const db = new DatabaseSync(dbPath);
    createSchema(db);
    const at = Date.parse("2026-12-01T12:00:00.000Z");
    for (const id of ["ses_one", "ses_two", "ses_three"]) insertSession(db, id, at, at);
    db.close();
    const poll = (signal?: AbortSignal) =>
      pollOpenCodeOnce({ dbPath, collectorDirectory: stateDir, nowMs: at, ...(signal && { signal }) });
    const started = () =>
      readLoggedEvents()
        .filter((event) => event.kind === "session.start")
        .map((event) => event.sessionId)
        .sort();

    await poll(stoppedOnce(() => started().length === 2));
    expect(started()).toHaveLength(2);
    await poll();
    expect(started()).toEqual(["ses_one", "ses_three", "ses_two"]);
  });

  it("saves a skipped session once and then leaves the state file alone", async () => {
    const statePath = join(stateDir, "opencode-tail.json");
    const sessionId = "ses_opencode_old_01";
    const activatedAt = "2026-12-01T12:00:00.000Z";
    const tick = async (nowIso: string) =>
      await pollOpenCodeOnce({ dbPath, collectorDirectory: stateDir, activatedAt, nowIso });
    const db = new DatabaseSync(dbPath);
    createSchema(db);
    await tick("2026-12-01T12:00:00.000Z");

    // An import can add a session that ended long before the activation. This
    // tick is not a reset, so only the new entry gives it a reason to save.
    const longAgo = Date.parse("2026-11-20T12:00:00.000Z");
    insertSession(db, sessionId, longAgo, longAgo);
    db.close();
    await tick("2026-12-01T12:01:00.000Z");
    expect(tailState().sessions[sessionId]?.skip).toBe(true);

    const untouched = new Date("2026-12-01T00:00:00.000Z");
    utimesSync(statePath, untouched, untouched);
    await tick("2026-12-01T12:02:00.000Z");
    expect(statSync(statePath).mtime).toEqual(untouched);
  });

  describe("the result of a shell block", () => {
    const at = "2026-12-01T12:00:00.000Z";
    const edit = {
      tool: "write",
      state: { status: "completed", input: { filePath: "/work/a.ts", content: "a" } },
    };
    const check = (state: object) => ({
      tool: "bash",
      state: { input: { command: "pytest -q" }, ...state },
    });

    /** One assistant message that carries these tool blocks. */
    function run(blocks: object[]) {
      const id = "ses_opencode_results";
      const state = initialOpenCodeSessionState(id);
      const meta: OpenCodeSessionMeta = {
        sessionId: id,
        directory: "/work",
        agentVersion: "2.1.0",
        createdAt: at,
        updatedAt: null,
        idleAt: null,
      };
      const data = { content: blocks.map((block) => ({ type: "tool", ...block })) };
      const { events } = parseOpenCodeMessageRow(
        { seq: 1, type: "assistant", data, time_created: at },
        meta,
        state,
      );
      for (const event of events) {
        expect(parseSessionEvent(event)).not.toBeNull();
        expect(() => assertEmitSafe(event)).not.toThrow();
      }
      return {
        calls: events.filter((e): e is ToolCallEvent => e.kind === "tool.call"),
        receipt: buildOpenCodeSessionIntegrity(id, 1, at, state, { repoId: "r", repoLabel: "r" })!.receipt,
      };
    }

    it.each([
      ["no metadata", { status: "completed" }],
      ["metadata without an exit code", { status: "completed", metadata: { output: "x" } }],
      ["an exit code of null", { status: "completed", metadata: { exit: null } }],
      ["an error status, which 2.6.7 gives a command that was interrupted or never began", {
        status: "error",
        metadata: { interrupted: true },
      }],
    ])("is unknown for a block with %s, and the edit before it stays unverified", (_name, state) => {
      const { calls, receipt } = run([edit, check(state)]);
      expect(calls[1]).toMatchObject({ toolName: "Bash", verificationKind: "test" });
      expect(calls[1]).not.toHaveProperty("errored");
      expect(calls[1]).not.toHaveProperty("verificationPassed");
      expect(receipt).toMatchObject({
        status: "unverified",
        editCalls: 1,
        verificationRunsPassed: 0,
        lastVerificationPassed: null,
      });
      expect(deriveRunVerificationReceiptFromToolCalls(calls, "opencode")).toMatchObject({
        status: "unverified",
        verificationRunsPassed: 0,
      });
    });

    it.each([
      ["exit code 0", { status: "completed", metadata: { exit: 0 } }, false],
      ["exit code 1", { status: "completed", metadata: { exit: 1 } }, true],
      ["an error status beside exit code 0", { status: "error", metadata: { exit: 0 } }, true],
    ])("is known for %s", (_name, state, errored) => {
      const { calls } = run([check(state)]);
      expect(calls[0]).toMatchObject({ errored, verificationPassed: !errored });
    });

    it("does not touch the other tools, whose status is their result", () => {
      const { calls } = run([edit, { ...edit, state: { ...edit.state, status: "error" } }]);
      expect(calls.map((call) => call.errored)).toEqual([false, true]);
    });

    it("is a failure for an error in the metadata, and for a command that is no check", () => {
      const { calls } = run([
        { ...edit, state: { ...edit.state, metadata: { error: true } } },
        { tool: "bash", state: { status: "error", input: { command: "ls" } } },
      ]);
      expect(calls.map((call) => call.errored)).toEqual([true, true]);
    });

    it.each([
      [1000, 3500, 2500],
      [0, 86_400_000, 86_400_000],
      [0, 86_400_001, undefined],
      [3500, 1000, undefined],
    ])("lasts from %s to %s as the state of an older row says", (start, end, durationMs) => {
      const { calls } = run([check({ status: "completed", time: { start, end } })]);
      expect(calls[0]!.durationMs).toBe(durationMs);
    });

    it.each(["edit", "patch"])("has the file that the metadata of a call to %s names", (tool) => {
      const metadata = { files: [{ file: "a.ts", additions: 1, deletions: 0 }] };
      const { calls } = run([edit, { tool, state: { status: "completed", input: {}, metadata } }]);
      expect(calls[1]!.fileId).toMatch(/^[0-9a-f]{64}$/);
      expect(calls[1]!.fileId).toBe(calls[0]!.fileId);
    });

    it("names the session that a task went on with", () => {
      const input = { sessionID: "ses_opencode_child" };
      const { calls } = run([{ tool: "task", state: { status: "completed", input } }]);
      expect(calls[0]!.spawnedSessionId).toBe(input.sessionID);
    });
  });
});
