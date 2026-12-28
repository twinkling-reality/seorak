import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { CAPABILITY_REGISTRY, type SessionEvent, type ToolCallEvent } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  antigravityEventId,
  buildAntigravitySessionIntegrity,
  extractSpawnedConversationIds,
  initialAntigravityFileState,
  parseAntigravityTranscriptLine,
} from "../src/adapters/antigravity.ts";
import { pollAntigravityOnce, type AntigravityTailState } from "../src/antigravity-tailer.ts";
import { assertEmitSafe } from "../src/emit.ts";
import { deriveRunVerificationReceiptFromToolCalls } from "../src/local-readings/verification.ts";
import { stoppedAtLook, stoppedOnce } from "./support/stop-signal.ts";

const openedPaths = vi.hoisted(() => [] as string[]);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      openedPaths.push(String(args[0]));
      return actual.openSync(...args);
    },
  };
});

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

/** `at` is when git thinks it is: a tailed session starts from where HEAD was then. */
function runGit(cwd: string, args: string[], at = "2026-12-01T08:00:00Z"): void {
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
    { cwd, env: { ...isolatedGitEnv(), GIT_COMMITTER_DATE: at }, stdio: "ignore" },
  );
}

describe("Google Antigravity passive tailer", () => {
  let sandbox: string;
  let antigravityRoot: string;
  let stateDir: string;
  let repoDir: string;
  const savedEnv = {
    dir: process.env.SEORAK_DIR,
    momentum: process.env.SEORAK_MOMENTUM,
    antigravity: process.env.SEORAK_ANTIGRAVITY,
  };

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "seorak-antigravity-"));
    antigravityRoot = join(sandbox, "antigravity-root");
    stateDir = join(sandbox, "seorak-state");
    repoDir = join(sandbox, "repo-alpha");
    mkdirSync(antigravityRoot, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    runGit(repoDir, ["init", "-b", "main"]);
    writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
    runGit(repoDir, ["add", "app.ts"]);
    runGit(repoDir, ["commit", "-m", "initial"]);

    process.env.SEORAK_DIR = stateDir;
    process.env.SEORAK_MOMENTUM = "1";
    delete process.env.SEORAK_ANTIGRAVITY;
  });

  afterEach(() => {
    if (savedEnv.dir === undefined) delete process.env.SEORAK_DIR;
    else process.env.SEORAK_DIR = savedEnv.dir;
    if (savedEnv.momentum === undefined) delete process.env.SEORAK_MOMENTUM;
    else process.env.SEORAK_MOMENTUM = savedEnv.momentum;
    if (savedEnv.antigravity === undefined) delete process.env.SEORAK_ANTIGRAVITY;
    else process.env.SEORAK_ANTIGRAVITY = savedEnv.antigravity;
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

  function transcriptPath(conversationId: string, root: string = antigravityRoot): string {
    const dir = join(
      root,
      "brain",
      conversationId,
      ".system_generated",
      "logs",
    );
    mkdirSync(dir, { recursive: true });
    return join(dir, "transcript.jsonl");
  }

  const jsonl = (rows: object[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

  function tailState(): AntigravityTailState {
    return JSON.parse(readFileSync(join(stateDir, "antigravity-tail.json"), "utf8")) as AntigravityTailState;
  }

  /** A `conversation_summaries.db` that ties one conversation to `repoDir`. */
  function writeSummary(root: string, conversationId: string): string {
    const path = join(root, "conversation_summaries.db");
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        status TEXT
      );
    `);
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, NULL, 0, 'IDLE')").run(
      conversationId,
      JSON.stringify([pathToFileURL(repoDir).href]),
    );
    db.close();
    return path;
  }

  it("reads conversation_summaries.db strictly read-only, maps lineage + per-step cache-exclusive tokens + tools, holds RUNNING at EOF, and emits 30m idle delta + integrity", async () => {
    const rootId = "11111111-1111-4111-8111-111111111111";
    const childId = "22222222-2222-4222-8222-222222222222";
    const grandChildId = "33333333-3333-4333-8333-333333333333";

    const summaryDbPath = join(antigravityRoot, "conversation_summaries.db");
    const db = new DatabaseSync(summaryDbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        status TEXT,
        last_modified_time INTEGER
      );
    `);
    const insertSummary = db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)",
    );
    const repoUri = pathToFileURL(repoDir).href;
    insertSummary.run(
      rootId,
      JSON.stringify([repoUri]),
      null,
      0,
      "CASCADE_RUN_STATUS_IDLE",
      Date.parse("2026-12-01T10:00:00.000Z"),
    );
    insertSummary.run(
      childId,
      JSON.stringify([repoUri]),
      rootId,
      1,
      "CASCADE_RUN_STATUS_RUNNING",
      Date.parse("2026-12-01T10:01:00.000Z"),
    );
    db.close();

    const file = transcriptPath(childId);
    const initialRows = [
      {
        type: "USER_INPUT",
        step_index: 0,
        created_at: "2026-12-01T10:00:00.000Z",
        content: "secret user prompt that must never ship",
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-12-01T10:00:10.000Z",
        model: "models/gemini-2.5-pro",
        input_tokens: 1000,
        output_tokens: 250,
        cache_read_tokens: 4000,
        tool_calls: [
          {
            name: "edit_file",
            args: {
              Path: join(repoDir, "app.ts"),
              Target: "export const v = 1;",
              Replacement: "export const v = 2;\nexport const extra = true;",
            },
          },
          {
            name: "run_command",
            args: { CommandLine: "npm test" },
          },
        ],
      },
      {
        type: "GENERIC",
        step_index: 2,
        created_at: "2026-12-01T10:00:12.000Z",
        status: "DONE",
        content: "Made 1 replacement",
      },
      {
        type: "GENERIC",
        step_index: 3,
        created_at: "2026-12-01T10:00:13.000Z",
        status: "RUNNING",
        content: "",
      },
    ];
    writeFileSync(
      file,
      initialRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    // First sweep: stops BEFORE the RUNNING GENERIC row. The edit waits with the command:
    // until both results are there, the one that came could be either's.
    const count1 = await pollAntigravityOnce({
      antigravityDirs: [antigravityRoot],
      collectorDirectory: stateDir,
      activatedAt: "2026-01-01T00:00:00.000Z",
      nowIso: "2026-12-01T10:00:15.000Z",
    });
    expect(count1).toBe(3); // session.start + session.prompt + session.tokens
    const eventsAfter1 = readLoggedEvents();
    expect(eventsAfter1.map((e) => e.kind)).toEqual([
      "session.start",
      "session.prompt",
      "session.tokens",
    ]);

    const start = eventsAfter1[0]!;
    expect(start.kind).toBe("session.start");
    if (start.kind === "session.start") {
      expect(start.agent).toBe("antigravity");
      expect(start.capabilities).toEqual(CAPABILITY_REGISTRY.antigravity);
      expect(start.parentSessionId).toBe(rootId);
      expect(start.rootSessionId).toBe(rootId);
      expect(start.depth).toBe(1);
      expect(start.repoLabel).toBe("repo-alpha");
    }

    // Per-step cache-exclusive: inputTokens MUST remain 1000 (NOT 1000 - 4000)!
    const tok1 = eventsAfter1[2]!;
    expect(tok1.kind).toBe("session.tokens");
    if (tok1.kind === "session.tokens") {
      expect(tok1.models).toEqual([
        {
          model: "gemini-2.5-pro",
          inputTokens: 1000,
          outputTokens: 250,
          cacheReadTokens: 4000,
          cacheWriteTokens: 0,
        },
      ]);
    }

    // Complete the held GENERIC row + add a second step with invoke_subagent + MCP +Read/Grep/Glob/Write.
    const completedRows = [
      ...initialRows.slice(0, 3),
      {
        type: "GENERIC",
        step_index: 3,
        created_at: "2026-12-01T10:00:20.000Z",
        status: "DONE",
        content: "Command exited with code 0.\nAll tests passed.",
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 4,
        created_at: "2026-12-01T10:01:00.000Z",
        model: "gemini-2.5-pro",
        input_tokens: 600,
        output_tokens: 150,
        cache_read_tokens: 5000,
        tool_calls: [
          { name: "invoke_subagent", args: { Role: "Verifier", TypeName: "research" } },
          { name: "call_mcp_tool", args: { ServerName: "s", ToolName: "t" } },
          { name: "grep_search", args: { Query: "foo" } },
        ],
      },
      {
        type: "GENERIC",
        step_index: 5,
        created_at: "2026-12-01T10:01:05.000Z",
        status: "DONE",
        content: JSON.stringify({ conversationId: grandChildId }),
      },
      {
        type: "GENERIC",
        step_index: 6,
        created_at: "2026-12-01T10:01:06.000Z",
        status: "ERROR",
        content: "MCP failed",
      },
      {
        type: "GENERIC",
        step_index: 7,
        created_at: "2026-12-01T10:01:07.000Z",
        status: "DONE",
        content: "matched 2 lines",
      },
    ];
    writeFileSync(
      file,
      completedRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    // Land a commit in repoDir so inferred session.delta measures real git movement.
    writeFileSync(
      join(repoDir, "app.ts"),
      "export const v = 2;\nexport const extra = true;\n",
      "utf8",
    );
    runGit(repoDir, ["add", "app.ts"]);
    runGit(repoDir, ["commit", "-m", "apply antigravity edit"], "2026-12-01T10:01:08Z");

    // Sweep before 30m idle: emits Bash, Task, mcp, Grep, and accumulated session.tokens (NO idle events yet).
    const count2 = await pollAntigravityOnce({
      antigravityDirs: [antigravityRoot],
      collectorDirectory: stateDir,
      nowIso: "2026-12-01T10:15:00.000Z",
    });
    expect(count2).toBe(6);

    const eventsAfter2 = readLoggedEvents();
    const editCall = eventsAfter2.find((e) => e.kind === "tool.call" && e.toolName === "Edit");
    expect(editCall).toMatchObject({
      errored: false,
      linesAdded: 2,
      linesRemoved: 1,
      fileId: expect.stringMatching(/^[0-9a-f]{64}$/),
    });

    const bashCall = eventsAfter2.find(
      (e) => e.kind === "tool.call" && e.toolName === "Bash",
    );
    expect(bashCall).toBeDefined();
    if (bashCall?.kind === "tool.call") {
      // Nothing says which of the two rows is the command's, and only one has an exit code.
      expect(bashCall.verificationKind).toBe("test");
      expect(bashCall).not.toHaveProperty("errored");
      expect(bashCall).not.toHaveProperty("verificationPassed");
    }

    const taskCall = eventsAfter2.find(
      (e) => e.kind === "tool.call" && e.toolName === "Task",
    );
    expect(taskCall).toBeDefined();
    if (taskCall?.kind === "tool.call") {
      expect(taskCall.spawnedSessionId).toBe(grandChildId);
    }

    const mcpCall = eventsAfter2.find(
      (e) => e.kind === "tool.call" && e.toolName === "mcp",
    );
    expect(mcpCall).toBeDefined();
    if (mcpCall?.kind === "tool.call") {
      // One of three calls that ran side by side failed. The transcript does not say which.
      expect(mcpCall).not.toHaveProperty("errored");
    }

    const latestTokens = eventsAfter2
      .filter((e) => e.kind === "session.tokens")
      .at(-1);
    expect(latestTokens?.kind).toBe("session.tokens");
    if (latestTokens?.kind === "session.tokens") {
      expect(latestTokens.models).toEqual([
        {
          model: "gemini-2.5-pro",
          inputTokens: 1600,
          outputTokens: 400,
          cacheReadTokens: 9000,
          cacheWriteTokens: 0,
        },
      ]);
    }

    // Sweep >= 30m after 10:01:07Z -> emits deterministic session.delta + session.integrity!
    const count3 = await pollAntigravityOnce({
      antigravityDirs: [antigravityRoot],
      collectorDirectory: stateDir,
      nowIso: "2026-12-01T10:35:00.000Z",
    });
    expect(count3).toBe(2);

    const eventsAfter3 = readLoggedEvents();
    const delta = eventsAfter3.find((e) => e.kind === "session.delta");
    const integrity = eventsAfter3.find((e) => e.kind === "session.integrity");
    expect(delta).toBeDefined();
    if (delta?.kind === "session.delta") {
      expect(delta.commitsLanded).toBe(1);
      expect(delta.headMoved).toBe(true);
    }
    expect(integrity).toBeDefined();
    if (integrity?.kind === "session.integrity") {
      // The test ran beside the edit, so neither its result nor their order is known.
      expect(integrity.receipt.status).toBe("unverified");
      expect(integrity.receipt.editCalls).toBe(1);
      expect(integrity.receipt.verificationRunsTotal).toBe(1);
      expect(integrity.receipt.verificationRunsPassed).toBe(0);
    }

    // Subsequent sweep at EOF emits 0 (idempotent inferredEndOffset).
    const count4 = await pollAntigravityOnce({
      antigravityDirs: [antigravityRoot],
      collectorDirectory: stateDir,
      nowIso: "2026-12-01T10:45:00.000Z",
    });
    expect(count4).toBe(0);

    // Every emitted event passes shared protocol validation + allowlist and contains zero raw paths/prompts.
    const serialized = JSON.stringify(eventsAfter3);
    expect(serialized).not.toContain(repoDir);
    expect(serialized).not.toContain("secret user prompt");
    for (const ev of eventsAfter3) {
      expect(parseSessionEvent(ev)).not.toBeNull();
      expect(() => assertEmitSafe(ev)).not.toThrow();
    }
  });

  it("re-tails with identical deterministic UUIDv5 eventIds when watermark is wiped and works without conversation_summaries.db", async () => {
    const convId = "44444444-4444-4444-8444-444444444444";
    const file = transcriptPath(convId);
    appendFileSync(
      file,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 0,
        created_at: "2026-12-01T11:00:00.000Z",
        content: "hello",
      }) + "\n",
      "utf8",
    );

    await pollAntigravityOnce({
      antigravityDirs: [antigravityRoot],
      collectorDirectory: stateDir,
      activatedAt: "2026-01-01T00:00:00.000Z",
      nowIso: "2026-12-01T11:01:00.000Z",
    });
    const firstIds = readLoggedEvents().map((e) => e.eventId);
    expect(firstIds).toHaveLength(2);

    rmSync(join(stateDir, "antigravity-tail.json"), { force: true });
    await pollAntigravityOnce({
      antigravityDirs: [antigravityRoot],
      collectorDirectory: stateDir,
      activatedAt: "2026-01-01T00:00:00.000Z",
      nowIso: "2026-12-01T11:02:00.000Z",
    });
    const allIds = readLoggedEvents().map((e) => e.eventId);
    expect(allIds).toHaveLength(4);
    expect(allIds.slice(2)).toEqual(firstIds);
  });

  it("extracts swarm and run_workflow multi-child lineage and propagates parentSessionId/rootSessionId/depth without conversation_summaries.db", async () => {
    // Intentionally name the coordinator starting with 'z-' and children with 'a-'/'b-'
    // to verify timestamp/parent ordering works regardless of alphabetical conversation IDs.
    const coordId = "z0000000-0000-4000-8000-000000000001";
    const workerAId = "a0000000-0000-4000-8000-000000000002";
    const workerBId = "b0000000-0000-4000-8000-000000000003";
    const workflowLeafId = "c0000000-0000-4000-8000-000000000004";
    const workflowLeaf2Id = "d0000000-0000-4000-8000-000000000005";

    const coordFile = transcriptPath(coordId);
    const workerAFile = transcriptPath(workerAId);
    const workerBFile = transcriptPath(workerBId);
    const leafFile = transcriptPath(workflowLeafId);

    const coordRows = [
      {
        type: "USER_INPUT",
        step_index: 0,
        created_at: "2026-12-01T12:00:00.000Z",
        content: "Launch swarm",
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-12-01T12:00:05.000Z",
        model: "gemini-2.5-pro",
        input_tokens: 500,
        output_tokens: 100,
        cache_read_tokens: 0,
        tool_calls: [
          {
            name: "edit_file",
            args: {
              Path: join(repoDir, "app.ts"),
              Target: "export const v = 1;",
              Replacement: "export const v = 2;",
            },
          },
          {
            name: "swarm",
            args: { action: "add", name: "worker", n: 2, brief: "Handle slices" },
          },
        ],
      },
      {
        type: "GENERIC",
        step_index: 2,
        created_at: "2026-12-01T12:00:06.000Z",
        status: "DONE",
        content: "Edited",
      },
      {
        type: "GENERIC",
        step_index: 3,
        created_at: "2026-12-01T12:00:07.000Z",
        status: "DONE",
        content: {
          workers: [
            { name: "worker-1", conversationId: workerAId },
            { name: "worker-2", conversationId: workerBId },
            { name: "self", conversationId: coordId },
          ],
        },
      },
    ];
    writeFileSync(
      coordFile,
      coordRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const workerARows = [
      {
        type: "USER_INPUT",
        step_index: 0,
        created_at: "2026-12-01T12:00:10.000Z",
        content: "Worker A starts workflow",
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-12-01T12:00:12.000Z",
        model: "gemini-2.5-pro",
        input_tokens: 400,
        output_tokens: 80,
        cache_read_tokens: 0,
        tool_calls: [
          {
            name: "run_workflow",
            args: { Description: "Parallel fan-out" },
          },
        ],
      },
      {
        type: "GENERIC",
        step_index: 2,
        created_at: "2026-12-01T12:00:15.000Z",
        status: "DONE",
        content: `Spawned [leaf-1](conversation://${workflowLeafId}) and [leaf-2](conversation://${workflowLeaf2Id})`,
      },
    ];
    writeFileSync(
      workerAFile,
      workerARows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const workerBRows = [
      {
        type: "USER_INPUT",
        step_index: 0,
        created_at: "2026-12-01T12:00:11.000Z",
        content: "Worker B running",
      },
    ];
    writeFileSync(
      workerBFile,
      workerBRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    const leafRows = [
      {
        type: "USER_INPUT",
        step_index: 0,
        created_at: "2026-12-01T12:00:20.000Z",
        content: "Workflow leaf running",
      },
    ];
    writeFileSync(
      leafFile,
      leafRows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );

    await pollAntigravityOnce({
      antigravityDirs: [antigravityRoot],
      collectorDirectory: stateDir,
      activatedAt: "2026-01-01T00:00:00.000Z",
      nowIso: "2026-12-01T12:05:00.000Z",
    });

    const logged = readLoggedEvents();
    for (const ev of logged) {
      expect(parseSessionEvent(ev)).not.toBeNull();
      expect(() => assertEmitSafe(ev)).not.toThrow();
    }

    const swarmCall = logged.find(
      (e) => e.kind === "tool.call" && e.sessionId === coordId && e.toolName === "Task",
    );
    expect(swarmCall).toBeDefined();
    if (swarmCall?.kind === "tool.call") {
      expect(swarmCall.spawnedSessionId).toBe(workerAId);
      expect(swarmCall.spawnedSessionIds).toEqual([workerAId, workerBId]);
    }

    const workflowCall = logged.find(
      (e) => e.kind === "tool.call" && e.sessionId === workerAId && e.toolName === "Task",
    );
    expect(workflowCall).toBeDefined();
    if (workflowCall?.kind === "tool.call") {
      expect(workflowCall.spawnedSessionId).toBe(workflowLeafId);
      expect(workflowCall.spawnedSessionIds).toEqual([workflowLeafId, workflowLeaf2Id]);
    }

    const workerAStart = logged.find(
      (e) => e.kind === "session.start" && e.sessionId === workerAId,
    );
    expect(workerAStart).toBeDefined();
    if (workerAStart?.kind === "session.start") {
      expect(workerAStart.parentSessionId).toBe(coordId);
      expect(workerAStart.rootSessionId).toBe(coordId);
      expect(workerAStart.depth).toBe(1);
    }

    const workerBStart = logged.find(
      (e) => e.kind === "session.start" && e.sessionId === workerBId,
    );
    expect(workerBStart).toBeDefined();
    if (workerBStart?.kind === "session.start") {
      expect(workerBStart.parentSessionId).toBe(coordId);
      expect(workerBStart.rootSessionId).toBe(coordId);
      expect(workerBStart.depth).toBe(1);
    }

    const leafStart = logged.find(
      (e) => e.kind === "session.start" && e.sessionId === workflowLeafId,
    );
    expect(leafStart).toBeDefined();
    if (leafStart?.kind === "session.start") {
      expect(leafStart.parentSessionId).toBe(workerAId);
      expect(leafStart.rootSessionId).toBe(coordId);
      expect(leafStart.depth).toBe(2);
    }
  });

  it("ignores non-spawning swarm actions (status, kill, model, models, title) so inferredParents is never corrupted", async () => {
    const coordId = "10000000-0000-4000-8000-000000000001";
    const workerId = "20000000-0000-4000-8000-000000000002";

    // Unit-level check for all non-spawning swarm actions.
    for (const action of ["status", "kill", "model", "models", "title"]) {
      const state = initialAntigravityFileState();
      parseAntigravityTranscriptLine(
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-01T13:00:00.000Z",
          tool_calls: [{ name: "swarm", args: { action } }],
        }),
        0,
        workerId,
        state,
      );
      const { events } = parseAntigravityTranscriptLine(
        JSON.stringify({
          type: "GENERIC",
          step_index: 2,
          created_at: "2026-12-01T13:00:01.000Z",
          status: "DONE",
          content: {
            members: [
              { name: "coordinator", conversationId: coordId },
              { name: "worker-1", conversationId: workerId },
            ],
          },
        }),
        200,
        workerId,
        state,
      );
      const toolCall = events.find((e) => e.kind === "tool.call");
      expect(toolCall, `action=${action}`).toBeDefined();
      if (toolCall?.kind === "tool.call") {
        expect(toolCall.toolName).toBe("Task");
        expect(toolCall.spawnedSessionId).toBeUndefined();
        expect(toolCall.spawnedSessionIds).toBeUndefined();
      }
    }

    // Tailer-level check: worker calls swarm(status) referencing coordId; coordId must NOT get parentSessionId=workerId.
    const workerFile = transcriptPath(workerId);
    writeFileSync(
      workerFile,
      [
        {
          type: "USER_INPUT",
          step_index: 0,
          created_at: "2026-12-01T13:00:00.000Z",
          content: "Check swarm status",
        },
        {
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-01T13:00:01.000Z",
          tool_calls: [{ name: "swarm", args: { action: "status" } }],
        },
        {
          type: "GENERIC",
          step_index: 2,
          created_at: "2026-12-01T13:00:02.000Z",
          status: "DONE",
          content: `coordinator: conversation://${coordId}`,
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    const coordFile = transcriptPath(coordId);
    writeFileSync(
      coordFile,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 0,
        created_at: "2026-12-01T13:00:05.000Z",
        content: "Coordinator active",
      }) + "\n",
      "utf8",
    );

    await pollAntigravityOnce({
      antigravityDirs: [antigravityRoot],
      collectorDirectory: stateDir,
      activatedAt: "2026-01-01T00:00:00.000Z",
      nowIso: "2026-12-01T13:01:00.000Z",
    });

    const logged = readLoggedEvents();
    const coordStart = logged.find(
      (e) => e.kind === "session.start" && e.sessionId === coordId,
    );
    expect(coordStart).toBeDefined();
    if (coordStart?.kind === "session.start") {
      expect(coordStart.parentSessionId).toBeUndefined();
      expect(coordStart.rootSessionId).toBeUndefined();
      expect(coordStart.depth).toBeUndefined();
    }
    const persisted = JSON.parse(
      readFileSync(join(stateDir, "antigravity-tail.json"), "utf8"),
    ) as { inferredParents?: Record<string, string> };
    expect(persisted.inferredParents?.[coordId]).toBeUndefined();
  });

  it("extracts conversation:// links from plain-text row.result values", () => {
    const parentId = "30000000-0000-4000-8000-000000000001";
    const childId = "30000000-0000-4000-8000-000000000002";

    expect(
      extractSpawnedConversationIds(
        { result: `Launched child agent at conversation://${childId} successfully.` },
        parentId,
      ),
    ).toEqual([childId]);
  });

  it("tails an already-started parent GENERIC spawn before a newly discovered child emits session.start on Tick 2", async () => {
    const parentId = "z9000000-0000-4000-8000-000000000001";
    const childId = "a9000000-0000-4000-8000-000000000002";

    const parentFile = transcriptPath(parentId);
    writeFileSync(
      parentFile,
      [
        {
          type: "USER_INPUT",
          step_index: 0,
          created_at: "2026-12-01T14:00:00.000Z",
          content: "Parent starts",
        },
        {
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-01T14:05:05.000Z",
          tool_calls: [{ name: "swarm", args: { action: "add", name: "worker" } }],
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );

    // Tick 1: parent emits session.start and advances lastActivityAt to 14:05:05.
    await pollAntigravityOnce({
      antigravityDirs: [antigravityRoot],
      collectorDirectory: stateDir,
      activatedAt: "2026-01-01T00:00:00.000Z",
      nowIso: "2026-12-01T14:05:05.000Z",
    });

    // Tick 2: parent receives GENERIC spawn result, and child transcript appears with
    // an earlier first timestamp (14:05:04 < parent's 14:05:05) and alphabetically earlier ID.
    appendFileSync(
      parentFile,
      JSON.stringify({
        type: "GENERIC",
        step_index: 2,
        created_at: "2026-12-01T14:05:06.000Z",
        status: "DONE",
        content: { workers: [{ name: "worker-1", conversationId: childId }] },
      }) + "\n",
      "utf8",
    );

    const childFile = transcriptPath(childId);
    writeFileSync(
      childFile,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 0,
        created_at: "2026-12-01T14:05:04.000Z",
        content: "Child starts",
      }) + "\n",
      "utf8",
    );

    await pollAntigravityOnce({
      antigravityDirs: [antigravityRoot],
      collectorDirectory: stateDir,
      activatedAt: "2026-01-01T00:00:00.000Z",
      nowIso: "2026-12-01T14:05:10.000Z",
    });

    const logged = readLoggedEvents();
    const childStart = logged.find(
      (e) => e.kind === "session.start" && e.sessionId === childId,
    );
    expect(childStart).toBeDefined();
    if (childStart?.kind === "session.start") {
      expect(childStart.parentSessionId).toBe(parentId);
      expect(childStart.rootSessionId).toBe(parentId);
      expect(childStart.depth).toBe(1);
    }
  });

  it("prunes stale inferredParents and inferredCwds for vanished transcripts while keeping ancestor chains of surviving transcripts", async () => {
    const grandId = "50000000-0000-4000-8000-000000000001";
    const parentId = "50000000-0000-4000-8000-000000000002";
    const childId = "50000000-0000-4000-8000-000000000003";
    const vanishedParentId = "60000000-0000-4000-8000-000000000001";
    const vanishedChildId = "60000000-0000-4000-8000-000000000002";

    const summaryDbPath = join(antigravityRoot, "conversation_summaries.db");
    const db = new DatabaseSync(summaryDbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        status TEXT
      );
    `);
    const repoUri = pathToFileURL(repoDir).href;
    const ins = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)");
    ins.run(grandId, JSON.stringify([repoUri]), null, 0, "IDLE");
    ins.run(vanishedParentId, JSON.stringify([repoUri]), null, 0, "IDLE");
    db.close();

    writeFileSync(
      transcriptPath(grandId),
      [
        { type: "USER_INPUT", step_index: 0, created_at: "2026-12-01T15:00:00.000Z" },
        {
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-01T15:00:01.000Z",
          tool_calls: [{ name: "invoke_subagent", args: {} }],
        },
        {
          type: "GENERIC",
          step_index: 2,
          created_at: "2026-12-01T15:00:02.000Z",
          status: "DONE",
          content: { conversationId: parentId },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      transcriptPath(parentId),
      [
        { type: "USER_INPUT", step_index: 0, created_at: "2026-12-01T15:00:03.000Z" },
        {
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-01T15:00:04.000Z",
          tool_calls: [{ name: "invoke_subagent", args: {} }],
        },
        {
          type: "GENERIC",
          step_index: 2,
          created_at: "2026-12-01T15:00:05.000Z",
          status: "DONE",
          content: { conversationId: childId },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      transcriptPath(childId),
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 0,
        created_at: "2026-12-01T15:00:06.000Z",
      }) + "\n",
      "utf8",
    );
    writeFileSync(
      transcriptPath(vanishedParentId),
      [
        { type: "USER_INPUT", step_index: 0, created_at: "2026-12-01T15:00:00.000Z" },
        {
          type: "PLANNER_RESPONSE",
          step_index: 1,
          created_at: "2026-12-01T15:00:01.000Z",
          tool_calls: [{ name: "invoke_subagent", args: {} }],
        },
        {
          type: "GENERIC",
          step_index: 2,
          created_at: "2026-12-01T15:00:02.000Z",
          status: "DONE",
          content: { conversationId: vanishedChildId },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      transcriptPath(vanishedChildId),
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 0,
        created_at: "2026-12-01T15:00:03.000Z",
      }) + "\n",
      "utf8",
    );

    await pollAntigravityOnce({
      antigravityDirs: [antigravityRoot],
      collectorDirectory: stateDir,
      activatedAt: "2026-01-01T00:00:00.000Z",
      nowIso: "2026-12-01T15:01:00.000Z",
    });

    // Remove grandId, parentId, vanishedParentId, and vanishedChildId; leave only childId on disk.
    for (const removedId of [grandId, parentId, vanishedParentId, vanishedChildId]) {
      rmSync(join(antigravityRoot, "brain", removedId), { recursive: true, force: true });
    }

    for (const nowIso of ["2026-12-01T15:02:00.000Z", "2026-12-08T15:02:00.000Z"]) {
      await pollAntigravityOnce({
        antigravityDirs: [antigravityRoot],
        collectorDirectory: stateDir,
        activatedAt: "2026-01-01T00:00:00.000Z",
        nowIso,
      });
    }

    const persisted = JSON.parse(
      readFileSync(join(stateDir, "antigravity-tail.json"), "utf8"),
    ) as {
      inferredParents?: Record<string, string>;
      inferredCwds?: Record<string, string>;
    };

    // Surviving childId and its ancestor chain (parentId, grandId) are retained.
    expect(persisted.inferredParents?.[childId]).toBe(parentId);
    expect(persisted.inferredParents?.[parentId]).toBe(grandId);
    expect(persisted.inferredCwds?.[grandId]).toBe(repoDir);
    expect(persisted.inferredCwds?.[parentId]).toBe(repoDir);
    expect(persisted.inferredCwds?.[childId]).toBe(repoDir);

    // Vanished tree entries are pruned.
    expect(persisted.inferredParents?.[vanishedChildId]).toBeUndefined();
    expect(persisted.inferredCwds?.[vanishedParentId]).toBeUndefined();
    expect(persisted.inferredCwds?.[vanishedChildId]).toBeUndefined();
  });

  it.each<[string, (root: string) => void, (root: string) => void]>([
    [
      "is missing",
      (root) => renameSync(root, `${root}-away`),
      (root) => renameSync(`${root}-away`, root),
    ],
    [
      "has no brain folder",
      (root) => renameSync(join(root, "brain"), join(root, "brain-away")),
      (root) => renameSync(join(root, "brain-away"), join(root, "brain")),
    ],
    [
      "cannot be searched",
      (root) => chmodSync(root, 0o000),
      (root) => chmodSync(root, 0o700),
    ],
  ])("keeps the cursors of a root that %s and prunes only the root it can list", async (_why, hide, restore) => {
    const otherRoot = join(sandbox, "antigravity-cli");
    const keptId = "70000000-0000-4000-8000-000000000001";
    const keptFile = transcriptPath(keptId, otherRoot);
    const deletedFile = transcriptPath("70000000-0000-4000-8000-000000000002");
    const tick = async (nowIso: string, antigravityDirs = [antigravityRoot, otherRoot]) =>
      await pollAntigravityOnce({ antigravityDirs, collectorDirectory: stateDir, nowIso });
    writeFileSync(keptFile, jsonl([{ type: "USER_INPUT", created_at: "2026-12-01T16:00:00.000Z" }]));
    writeFileSync(deletedFile, jsonl([{ type: "USER_INPUT", created_at: "2026-12-01T16:00:00.000Z" }]));
    await tick("2026-12-01T16:01:00.000Z");
    const cursor = tailState().files[keptFile];
    expect(cursor?.startEmitted).toBe(true);

    hide(otherRoot);
    rmSync(deletedFile);
    try {
      await tick("2026-12-01T16:02:00.000Z");
    } finally {
      restore(otherRoot);
    }
    expect(tailState().files[keptFile]).toEqual(cursor);
    expect(tailState().files[deletedFile]).toMatchObject({ goneSince: "2026-12-01T16:02:00.000Z" });

    // Back again, it is tailed from its cursor: only the new row is captured.
    appendFileSync(keptFile, jsonl([{ type: "USER_INPUT", created_at: "2026-12-01T16:02:30.000Z" }]));
    await tick("2026-12-01T16:03:00.000Z");
    expect(
      readLoggedEvents()
        .filter((e) => e.sessionId === keptId)
        .map((e) => `${e.kind} ${e.at}`),
    ).toEqual([
      "session.start 2026-12-01T16:00:00.000Z",
      "session.prompt 2026-12-01T16:00:00.000Z",
      "session.prompt 2026-12-01T16:02:30.000Z",
    ]);

    // A root taken out of the setting is not a failed listing.
    await tick("2026-12-01T16:04:00.000Z", [antigravityRoot]);
    expect(Object.keys(tailState().files)).toEqual([deletedFile]);
    await tick("2026-12-08T16:02:00.000Z", [antigravityRoot]);
    expect(tailState().files).toEqual({});
  });

  it("keeps the lineage of the conversations in a root it cannot list", async () => {
    const otherRoot = join(sandbox, "antigravity-cli");
    const [deletedId, orphanId, parentId, childId] = [1, 2, 3, 4].map(
      (n) => `71000000-0000-4000-8000-00000000000${n}`,
    ) as [string, string, string, string];
    const tick = async (nowIso: string) =>
      await pollAntigravityOnce({
        antigravityDirs: [antigravityRoot, otherRoot],
        collectorDirectory: stateDir,
        nowIso,
      });
    const prompt = (at: string) => ({ type: "USER_INPUT", created_at: at });
    const spawn = (at: string, spawnedId: string) => [
      {
        type: "PLANNER_RESPONSE",
        created_at: at,
        tool_calls: [{ name: "invoke_subagent", args: {} }],
      },
      { type: "GENERIC", created_at: at, status: "DONE", content: { conversationId: spawnedId } },
    ];
    const lineage = () => {
      const { inferredParents, inferredCwds } = tailState();
      return { inferredParents, inferredCwds };
    };

    // One conversation outlives the parent that spawned it.
    const deletedFile = transcriptPath(deletedId, otherRoot);
    writeFileSync(
      deletedFile,
      jsonl([prompt("2026-12-01T17:00:00.000Z"), ...spawn("2026-12-01T17:00:01.000Z", orphanId)]),
    );
    writeFileSync(
      transcriptPath(orphanId, otherRoot),
      jsonl([prompt("2026-12-01T17:00:02.000Z")]),
    );
    await tick("2026-12-01T17:00:03.000Z");
    rmSync(deletedFile);

    // Another has just spawned a child that has no transcript yet.
    const summaries = writeSummary(otherRoot, parentId);
    writeFileSync(
      transcriptPath(parentId, otherRoot),
      jsonl([prompt("2026-12-01T17:00:04.000Z"), ...spawn("2026-12-01T17:00:05.000Z", childId)]),
    );
    await tick("2026-12-01T17:00:06.000Z");
    const known = lineage();
    expect(known).toEqual({
      inferredParents: { [orphanId]: deletedId, [childId]: parentId },
      inferredCwds: { [parentId]: repoDir },
    });

    renameSync(otherRoot, `${otherRoot}-away`);
    await tick("2026-12-01T17:00:09.000Z");
    expect(lineage()).toEqual(known);

    // The root returns with the child but without its summaries, so the child can
    // only take its parent and its repository from what was kept.
    renameSync(`${otherRoot}-away`, otherRoot);
    rmSync(summaries);
    writeFileSync(
      transcriptPath(childId, otherRoot),
      jsonl([prompt("2026-12-01T17:00:10.000Z")]),
    );
    await tick("2026-12-01T17:00:12.000Z");
    expect(
      readLoggedEvents().find((e) => e.kind === "session.start" && e.sessionId === childId),
    ).toMatchObject({ parentSessionId: parentId, depth: 1, repoLabel: "repo-alpha" });
  });

  it("reads on after a cut without a second capture of the rows that are left", async () => {
    const id = "72000000-0000-4000-8000-000000000001";
    const file = transcriptPath(id);
    const row = (minute: number) => ({
      type: "USER_INPUT",
      created_at: `2026-12-01T18:0${minute}:00.000Z`,
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const sweepWith = async (minutes: number[]): Promise<{ logged: number; prompts: string[] }> => {
      writeFileSync(file, jsonl(minutes.map(row)));
      error.mockClear();
      await pollAntigravityOnce({
        antigravityDirs: [antigravityRoot],
        collectorDirectory: stateDir,
        nowIso: "2026-12-01T18:10:00.000Z",
      });
      const prompts = readLoggedEvents().filter((e) => e.kind === "session.prompt");
      expect(new Set(prompts.map((e) => e.eventId)).size).toBe(prompts.length);
      return { logged: error.mock.calls.length, prompts: prompts.map((e) => e.at.slice(14, 16)) };
    };
    expect(await sweepWith([1, 2, 3, 4])).toEqual({ logged: 0, prompts: ["01", "02", "03", "04"] });

    // Cut, and carried on with below the old cursor, a little on every tick.
    const kept = ["01", "02", "03", "04"];
    expect(await sweepWith([1])).toEqual({ logged: 1, prompts: kept });
    expect(await sweepWith([1])).toEqual({ logged: 0, prompts: kept });
    expect(await sweepWith([1, 5])).toEqual({ logged: 0, prompts: [...kept, "05"] });
    expect(await sweepWith([1, 5, 6])).toEqual({ logged: 0, prompts: [...kept, "05", "06"] });

    // Cut and grown past the old cursor between two ticks: only the rows tell.
    expect(await sweepWith([5, 6, 7, 8])).toEqual({
      logged: 1,
      prompts: [...kept, "05", "06", "07", "08"],
    });
    error.mockRestore();
  });

  it("logs a transcript with no line boundary in reach once, until it can be read", async () => {
    const id = "73000000-0000-4000-8000-000000000001";
    const file = transcriptPath(id);
    const row = { type: "USER_INPUT", created_at: "2026-12-01T19:00:00.000Z" };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const sweep = async (): Promise<string[]> => {
      error.mockClear();
      await pollAntigravityOnce({
        antigravityDirs: [antigravityRoot],
        collectorDirectory: stateDir,
        nowIso: "2026-12-01T19:01:00.000Z",
      });
      return error.mock.calls.map((call) => String(call[0]));
    };
    writeFileSync(file, jsonl([row]));
    await sweep();
    const cursor = tailState().files[file]!.offset;

    // A hole reads as zeros, so it stands in for one line past the read cap.
    const readCap = 64 * 1024 * 1024;
    const stuck = [
      `[seorak/collector] antigravity tail: no line boundary within ${readCap} bytes of ${id}, leaving cursor put`,
    ];
    truncateSync(file, cursor + readCap + 1);
    expect(await sweep()).toEqual(stuck);
    expect(await sweep()).toEqual([]);
    expect(tailState().files[file]!.offset).toBe(cursor);

    writeFileSync(file, jsonl([row, row]));
    expect(await sweep()).toEqual([]);
    expect(tailState().files[file]!.offset).toBe(cursor * 2);
    truncateSync(file, cursor * 2 + readCap + 1);
    expect(await sweep()).toEqual(stuck);
  });

  it("logs a reset once it is saved, with the number of idle transcripts it classified historical", async () => {
    const file = transcriptPath("74000000-0000-4000-8000-000000000001");
    writeFileSync(file, jsonl([{ type: "USER_INPUT", created_at: "2026-12-01T10:00:00.000Z" }]));
    const idleSince = new Date("2026-12-01T10:00:00.000Z");
    utimesSync(file, idleSince, idleSince);
    const statePath = join(stateDir, "antigravity-tail.json");
    writeFileSync(statePath, "{corrupt", "utf8");
    const twoTicks = async (): Promise<void> => {
      for (const nowIso of ["2026-12-01T20:00:00.000Z", "2026-12-01T20:00:05.000Z"]) {
        await pollAntigravityOnce({
          antigravityDirs: [antigravityRoot],
          collectorDirectory: stateDir,
          activatedAt: nowIso,
          nowIso,
        });
      }
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    // A folder in the way of the temporary file makes every save fail.
    mkdirSync(`${statePath}.tmp`);
    await twoTicks();
    expect(warn).not.toHaveBeenCalled();

    rmSync(`${statePath}.tmp`, { recursive: true });
    await twoTicks();
    expect(warn.mock.calls).toEqual([
      ["[seorak/collector] antigravity tail: state reset, 1 idle file(s) classified historical"],
    ]);
  });

  it("leaves the transcripts it has not reached to the next poll when it is stopped", async () => {
    const files = [1, 2, 3].map((n) => transcriptPath(`77000000-0000-4000-8000-00000000000${n}`));
    const row = (at: string) => jsonl([{ type: "USER_INPUT", created_at: at }]);
    for (const file of files) writeFileSync(file, row("2026-12-01T10:00:00.000Z"));
    const poll = (signal?: AbortSignal) =>
      pollAntigravityOnce({ antigravityDirs: [antigravityRoot], collectorDirectory: stateDir, ...(signal ? { signal } : {}) });
    const started = () =>
      readLoggedEvents().filter((event) => event.kind === "session.start").length;

    await poll(stoppedOnce(() => started() === 2));
    expect(started()).toBe(2);
    await poll();
    expect(started()).toBe(3);

    // A stop before the first of them keeps every cursor, or all would be read again.
    const cursors = tailState().files;
    for (const file of files) appendFileSync(file, row("2026-12-01T10:01:00.000Z"));
    const before = readLoggedEvents().length;
    await poll(AbortSignal.abort());
    expect(readLoggedEvents()).toHaveLength(before);
    expect(tailState().files).toEqual(cursors);
    await poll();
    const ids = readLoggedEvents().map((event) => event.eventId);
    expect(ids.length).toBeGreaterThan(before);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("still leaves out what was idle before a first poll that was stopped, also when it is resumed", async () => {
    const [live, old] = ["78", "79"].map((n) => transcriptPath(`${n}000000-0000-4000-8000-000000000001`));
    const row = jsonl([{ type: "USER_INPUT", created_at: "2026-12-01T10:00:00.000Z" }]);
    const activatedAt = "2026-12-01T12:00:00.000Z";
    for (const file of [live!, old!]) writeFileSync(file, row);
    utimesSync(live!, new Date(activatedAt), new Date(activatedAt));
    utimesSync(old!, new Date("2026-11-01T10:00:00.000Z"), new Date("2026-11-01T10:00:00.000Z"));
    const poll = (signal: AbortSignal) =>
      pollAntigravityOnce({
        antigravityDirs: [antigravityRoot], collectorDirectory: stateDir, activatedAt, nowIso: activatedAt, signal,
      });
    await poll(stoppedAtLook(1));
    expect(tailState().files[live!]?.skip).toBe(false);
    expect(tailState().files[old!]?.skip).toBe(true);
    expect(readLoggedEvents()).toEqual([]);
  });

  it("opens a skipped transcript when it is first seen and never again", async () => {
    const file = transcriptPath("75000000-0000-4000-8000-000000000001");
    writeFileSync(file, jsonl([{ type: "USER_INPUT", created_at: "2026-12-01T10:00:00.000Z" }]));
    const idleSince = new Date("2026-12-01T10:00:00.000Z");
    utimesSync(file, idleSince, idleSince);
    const openedBy = async (nowIso: string): Promise<string[]> => {
      openedPaths.length = 0;
      await pollAntigravityOnce({
        antigravityDirs: [antigravityRoot],
        collectorDirectory: stateDir,
        activatedAt: "2026-12-01T12:00:00.000Z",
        nowIso,
      });
      return openedPaths;
    };
    expect(await openedBy("2026-12-01T12:00:00.000Z")).toContain(file);
    expect(tailState().files[file]?.skip).toBe(true);
    expect(await openedBy("2026-12-01T12:00:05.000Z")).not.toContain(file);
  });

  describe("a conversation killed during a tool call", () => {
    const id = "76000000-0000-4000-8000-000000000001";
    const finished = [
      { type: "USER_INPUT", created_at: "2026-12-01T10:00:00.000Z" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-01T10:00:10.000Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "npm test" } },
          { name: "grep_search", args: {} },
        ],
      },
    ];
    // Two calls were running, the later one from 10:05.
    const running = ["2026-12-01T10:00:11.000Z", "2026-12-01T10:05:00.000Z"].map((at) => ({
      type: "GENERIC",
      created_at: at,
      status: "RUNNING",
    }));
    const held = Buffer.byteLength(jsonl(finished));
    let file: string;
    let poll: typeof pollAntigravityOnce;

    beforeEach(() => {
      poll = pollAntigravityOnce;
      file = transcriptPath(id);
      writeSummary(antigravityRoot, id);
    });

    /** The events that one tick at `nowIso` captures. */
    async function tick(nowIso: string): Promise<SessionEvent[]> {
      const before = readLoggedEvents().length;
      await poll({ antigravityDirs: [antigravityRoot], collectorDirectory: stateDir, nowIso });
      return readLoggedEvents().slice(before);
    }

    const kinds = (events: SessionEvent[]): string[] => events.map((e) => e.kind);

    const inferredEnd = (offset: number): string[] => [
      `session.delta ${antigravityEventId(id, `delta:${offset}`)}`,
      `session.integrity ${antigravityEventId(id, `integrity:${offset}`)}`,
    ];

    const withIds = (events: SessionEvent[]): string[] =>
      events.map((e) => `${e.kind} ${e.eventId}`);

    it("gets its idle events once, 30 minutes after the newest call began, and stays held", async () => {
      writeFileSync(file, jsonl([...finished, ...running]));
      expect(kinds(await tick("2026-12-01T10:05:05.000Z"))).toEqual([
        "session.start",
        "session.prompt",
      ]);
      expect(await tick("2026-12-01T10:34:59.999Z")).toEqual([]);
      expect(withIds(await tick("2026-12-01T10:35:00.000Z"))).toEqual(inferredEnd(held));
      expect(tailState().files[file]).toMatchObject({ offset: held, inferredEndOffset: held });

      expect(await tick("2026-12-01T10:35:30.000Z")).toEqual([]);
      vi.resetModules();
      ({ pollAntigravityOnce: poll } = await import("../src/antigravity-tailer.ts"));
      expect(await tick("2026-12-01T12:00:00.000Z")).toEqual([]);
    });

    it("keeps its receipt on its own day when the held calls are let go", async () => {
      writeFileSync(file, jsonl([...finished, ...running]));
      await tick("2026-12-01T10:05:05.000Z");
      await tick("2026-12-01T10:35:00.000Z");
      const released = await tick("2026-12-02T10:05:00.000Z");
      expect(kinds(released)).toEqual(["tool.call", "tool.call", "session.integrity"]);
      expect(released.at(-1)?.at).toBe("2026-12-01T11:05:00.001Z");
    });

    it("is still tailed when the calls finish after all, and can go idle again", async () => {
      writeFileSync(file, jsonl([...finished, ...running]));
      await tick("2026-12-01T10:05:05.000Z");
      expect(withIds(await tick("2026-12-01T10:35:00.000Z"))).toEqual(inferredEnd(held));

      const done = running.map((row) => ({
        ...row,
        created_at: "2026-12-01T10:36:00.000Z",
        status: "DONE",
        content: "Command exited with code 0.",
      }));
      writeFileSync(file, jsonl([...finished, ...done]));
      expect(kinds(await tick("2026-12-01T10:36:05.000Z"))).toEqual(["tool.call", "tool.call"]);
      const { size } = statSync(file);
      expect(tailState().files[file]?.offset).toBe(size);
      expect(await tick("2026-12-01T11:05:59.999Z")).toEqual([]);
      expect(withIds(await tick("2026-12-01T11:06:00.000Z"))).toEqual(inferredEnd(size));
    });

    it.each([
      ["prompt", "USER_INPUT", ["session.prompt"]],
      ["response", "PLANNER_RESPONSE", []],
    ])("is still tailed when a %s follows calls that never finished", async (_name, type, own) => {
      writeFileSync(file, jsonl([...finished, ...running]));
      await tick("2026-12-01T10:05:05.000Z");
      expect(withIds(await tick("2026-12-01T10:35:00.000Z"))).toEqual(inferredEnd(held));

      appendFileSync(file, jsonl([{ type, created_at: "2026-12-01T11:00:00.000Z" }]));
      const resumed = await tick("2026-12-01T11:00:05.000Z");
      expect(kinds(resumed)).toEqual(["tool.call", "tool.call", ...own]);
      for (const call of resumed.slice(0, 2)) expect(call).not.toHaveProperty("errored");
      const { size } = statSync(file);
      expect(withIds(await tick("2026-12-01T11:30:00.000Z"))).toEqual(inferredEnd(size));
    });

    it("is credited with no commits when it is found an hour or more after the newest call began", async () => {
      const foundAt = async (nowIso: string): Promise<string[]> => {
        rmSync(stateDir, { recursive: true, force: true });
        mkdirSync(stateDir);
        await tick("2026-12-01T10:05:05.000Z");
        return withIds(await tick(nowIso));
      };
      writeFileSync(file, jsonl([...finished, ...running]));
      expect(await foundAt("2026-12-01T11:04:59.999Z")).toEqual(inferredEnd(held));
      expect(await foundAt("2026-12-01T11:05:00.000Z")).toEqual(inferredEnd(held).slice(1));
      expect(await tick("2026-12-01T11:05:30.000Z")).toEqual([]);

      // Half a row was being written when it was killed.
      writeFileSync(file, `${jsonl(finished)}{"type"`);
      const killed = new Date("2026-12-01T10:05:00.000Z");
      utimesSync(file, killed, killed);
      expect(await foundAt("2026-12-01T11:05:00.000Z")).toEqual(inferredEnd(held).slice(1));

      // One that was not killed is measured whenever it is found, as it always was.
      writeFileSync(file, jsonl(finished));
      expect(await foundAt("2026-12-01T14:00:00.000Z")).toEqual(inferredEnd(held));
    });

    it("is not kept from its end by a row with a year that no event can carry", async () => {
      const farAway = { type: "USER_INPUT", created_at: "+010000-01-01T00:00:00.000Z" };
      writeFileSync(file, jsonl([...finished, farAway, ...running]));
      const events = await tick("2026-12-01T10:05:05.000Z");
      expect(events.filter((event) => event.kind === "session.prompt").at(-1)?.at).toBe(
        "2026-12-01T10:00:10.000Z", // that of the row before it
      );
      expect(kinds(await tick("2026-12-01T12:00:00.000Z"))).toContain("session.integrity");
    });
  });

  describe("the result of a run_command call", () => {
    const at = "2026-12-01T10:00:00.000Z";
    const edit = { name: "edit_file", args: { Path: "/work/app.ts", Target: "a", Replacement: "b" } };
    const check = { name: "run_command", args: { CommandLine: "npm test" } };

    const run = (calls: object[], results: object[]) => runSteps([[calls, results]]);

    /** For each step a planner row that asks for its calls, then a row for each result. */
    function runSteps(steps: [calls: object[], results: object[]][]) {
      const state = initialAntigravityFileState();
      const id = "77000000-0000-4000-8000-000000000001";
      const rows = steps.flatMap(([calls, results]) => [
        { type: "PLANNER_RESPONSE", created_at: at, tool_calls: calls },
        ...results.map((row) => ({ type: "GENERIC", created_at: at, ...row })),
      ]);
      const events = rows.flatMap(
        (row, i) => parseAntigravityTranscriptLine(JSON.stringify(row), i, id, state).events,
      );
      for (const event of events) {
        expect(parseSessionEvent(event)).not.toBeNull();
        expect(() => assertEmitSafe(event)).not.toThrow();
      }
      return {
        calls: events.filter((e): e is ToolCallEvent => e.kind === "tool.call"),
        receipt: buildAntigravitySessionIntegrity(id, 1, at, state, { repoId: "r", repoLabel: "r" })!.receipt,
      };
    }

    it.each([
      ["DONE with text but no exit code", { status: "DONE", content: "Still running in the background" }],
      ["DONE with no text", { status: "DONE" }],
      ["no status and no exit code", { content: "ok" }],
    ])("is unknown for %s, and the edit before it stays unverified", (_name, result) => {
      const { calls, receipt } = runSteps([
        [[edit], [{ status: "DONE" }]],
        [[check], [result]],
      ]);
      expect(calls[1]).toMatchObject({ toolName: "Bash", verificationKind: "test" });
      expect(calls[1]).not.toHaveProperty("errored");
      expect(calls[1]).not.toHaveProperty("verificationPassed");
      expect(receipt).toMatchObject({
        status: "unverified",
        editCalls: 1,
        verificationRunsPassed: 0,
        lastVerificationPassed: null,
      });
      expect(deriveRunVerificationReceiptFromToolCalls(calls, "antigravity")).toMatchObject({
        status: "unverified",
        verificationRunsPassed: 0,
      });
    });

    it("leaves the last known result standing when a later check is unknown", () => {
      const passed = { status: "DONE", content: "Command exited with code 0." };
      const { receipt } = runSteps([
        [[edit], [{ status: "DONE" }]],
        [[check], [passed]],
        [[check], [{ status: "DONE" }]],
      ]);
      expect(receipt).toMatchObject({ status: "clean", verificationRunsPassed: 1 });
    });

    it.each([
      ["exit code 0", { status: "DONE", content: "Command exited with code 0." }, false],
      ["exit code 2", { status: "DONE", content: "Command exited with code 2." }, true],
      ["a FAILED status beside exit code 0", { status: "FAILED", content: "Command exited with code 0." }, true],
    ])("is known for %s", (_name, result, errored) => {
      const { calls } = run([check], [result]);
      expect(calls[0]).toMatchObject({ errored, verificationPassed: !errored });
    });

    it("is open after an ERROR status without an exit code, which is an error of the tool", () => {
      const failed = { status: "ERROR", content: "timed out" };
      const { calls } = runSteps([
        [[check], [failed]],
        [[{ name: "run_command", args: { CommandLine: "ls" } }], [failed]],
      ]);
      expect(calls[0]).toMatchObject({ verificationKind: "test" });
      expect(calls[0]).not.toHaveProperty("errored");
      expect(calls[0]).not.toHaveProperty("verificationPassed");
      expect(calls[1]).toMatchObject({ errored: true });
    });

    it("does not vouch for an edit whose response still lacks a result", () => {
      const done = { status: "DONE", content: "Command exited with code 0." };
      const { calls, receipt } = runSteps([
        [[check], [done]],
        [[edit, check], [done]],
      ]);
      expect(calls).toHaveLength(1);
      expect(receipt).toMatchObject({ status: "stale_verification", editCalls: 1 });
    });

    it.each<[command: string, codes: [number, number], holds: object]>([
      ["npm ci && npm test", [127, 1], { errored: true, unresolvedKinds: ["test"] }],
      ["npm ci && npm test", [1, 127], { errored: true, unresolvedKinds: ["test"] }],
      ["mypy src && npm run lint && git push", [1, 2], { errored: true, unresolvedKinds: ["typecheck"] }],
      ["mypy src && npm run lint && git push", [2, 1], { errored: true, unresolvedKinds: ["typecheck"] }],
      ["npm test; npm run build; npm run lint; ls", [0, 0], { verificationKind: "test", unresolvedKinds: ["build", "lint"] }],
      // One of the two was cut off.
      ["npm ci && npm run lint && npm test", [137, 1], { errored: true, unresolvedKinds: ["test", "lint"] }],
    ])("keeps of %s what holds whichever of the codes %j is its own", (command, codes, holds) => {
      const ended = (code: number) => ({ status: "DONE", content: `Command exited with code ${code}.` });
      const line = (CommandLine: string) => ({ name: "run_command", args: { CommandLine } });
      const { calls } = run([line(command), line("ls src")], codes.map(ended));
      expect(calls).toMatchObject([holds, { errored: codes[0] !== 0 }]);
      expect(calls[1]).not.toHaveProperty("unresolvedKinds");
    });

    it("does not touch the other tools, whose status is their result", () => {
      const { calls } = runSteps([
        [[edit], [{ status: "DONE" }]],
        [[edit], [{ status: "ERROR" }]],
      ]);
      expect(calls.map((call) => call.errored)).toEqual([false, true]);
    });
  });
});
