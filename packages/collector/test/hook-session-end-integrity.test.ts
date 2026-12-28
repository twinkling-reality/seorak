import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentId, SessionDeltaEvent, SessionEvent } from "@seorak/types";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAnyHookInput } from "../src/adapters/detect.ts";
import { appendEvents } from "../src/append.ts";
import { assertEmitSafe } from "../src/emit.ts";
import {
  recordSessionStartGit,
  toSessionDelta,
  toSessionEnd,
  toSessionIntegrity,
  toSessionStart,
  toToolCall,
} from "../src/hooks.ts";
import { forgetSessionStartGit, readSessionStartGit } from "../src/git.ts";
import { commitsLandedIn } from "../src/landed-commits.ts";
import { resolveEventLogPathContext } from "../src/paths.ts";

let sandboxRoot: string;
let savedSeorakDir: string | undefined;

beforeAll(() => {
  savedSeorakDir = process.env.SEORAK_DIR;
  sandboxRoot = mkdtempSync(join(tmpdir(), "seorak-hook-end-integrity-"));
  process.env.SEORAK_DIR = join(sandboxRoot, "seorak-state");
});

afterAll(() => {
  if (savedSeorakDir === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = savedSeorakDir;
  rmSync(sandboxRoot, { recursive: true, force: true });
});

function isolatedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test Author",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test Author",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: isolatedGitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("hook session-end integrity & cross-agent rescue seam", () => {
  it("emits stale_verification with working-tree diff hygiene and detects cross-agent rescue", async () => {
    const repoDir = join(sandboxRoot, "sample-repo");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    runGit(repoDir, ["init", "-b", "main"]);
    writeFileSync(
      join(repoDir, "src", "math.test.ts"),
      'import { it, expect } from "vitest";\nit("adds", () => { expect(1 + 1).toBe(2); });\n',
      "utf8",
    );
    writeFileSync(
      join(repoDir, "src", "math.ts"),
      "export const add = (a: number, b: number) => a + b;\n",
      "utf8",
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "initial"]);

    const paths = resolveEventLogPathContext(process.env.SEORAK_DIR);

    // Session A (cursor): edits math.ts, passes test, then edits math.ts again + adds @ts-ignore without re-testing -> stale_verification!
    const sessionA = "sess-cursor-stale-0001";
    recordSessionStartGit({ phase: "start", sessionId: sessionA, cwd: repoDir, agent: "cursor" });
    const startA = toSessionStart({
      phase: "start",
      sessionId: sessionA,
      cwd: repoDir,
      agent: "cursor",
      agentVersion: "3.32.4",
    })!;
    const editA1 = toToolCall(
      parseAnyHookInput(
        {
          hook_event_name: "afterFileEdit",
          conversation_id: sessionA,
          workspace_roots: [repoDir],
          cursor_version: "3.32.4",
          file_path: join(repoDir, "src", "math.ts"),
          edits: [{ old_string: "a + b;", new_string: "a + b + 0;" }],
        },
        "toolUse",
      )!,
    )!;
    const checkA = toToolCall(
      parseAnyHookInput(
        {
          hook_event_name: "postToolUse",
          conversation_id: sessionA,
          workspace_roots: [repoDir],
          cursor_version: "3.32.4",
          tool_name: "Shell",
          tool_input: { command: "npx vitest run" },
          tool_output: JSON.stringify({ output: "1 passed", exitCode: 0 }),
        },
        "toolUse",
      )!,
    )!;
    const editA2 = toToolCall(
      parseAnyHookInput(
        {
          hook_event_name: "afterFileEdit",
          conversation_id: sessionA,
          workspace_roots: [repoDir],
          cursor_version: "3.32.4",
          file_path: join(repoDir, "src", "math.ts"),
          edits: [{ old_string: "a + b + 0;", new_string: "a + b + 1;" }],
        },
        "toolUse",
      )!,
    )!;
    const endA = toSessionEnd({
      phase: "end",
      sessionId: sessionA,
      cwd: repoDir,
      agent: "cursor",
    })!;
    await appendEvents([startA, editA1, checkA, editA2, endA], paths);

    writeFileSync(
      join(repoDir, "src", "math.ts"),
      "// @ts-ignore\nexport const add = (a: number, b: number) => a + b + 1;\n",
      "utf8",
    );

    const startOfA = readSessionStartGit(sessionA);
    const baseShaA = startOfA!.startSha;
    expect(baseShaA).toMatch(/^[0-9a-f]{40}$/);
    const deltaA = toSessionDelta({ phase: "end", sessionId: sessionA, cwd: repoDir, agent: "cursor" }, startOfA);
    expect(deltaA).toBeDefined();
    await appendEvents([deltaA!], paths);

    const integrityA = toSessionIntegrity(
      { phase: "end", sessionId: sessionA, cwd: repoDir, agent: "cursor" },
      { baseSha: baseShaA, ...(deltaA !== undefined ? { delta: deltaA } : {}) },
    );
    expect(integrityA).toBeDefined();
    assertEmitSafe(integrityA!);
    expect(integrityA!.receipt.status).toBe("stale_verification");
    expect(integrityA!.receipt.unverifiedEditsAfterCheck).toBe(1);
    expect(integrityA!.receipt.hygiene.diffInspected).toBe(true);
    expect(integrityA!.receipt.hygiene.suppressionsAdded).toBe(1);
    await appendEvents([integrityA!], paths);

    // Session B (gemini-cli): removes @ts-ignore on math.ts, runs vitest (pass), commits -> clean + rescues cursor!
    const sessionB = "sess-gemini-rescue-0002";
    recordSessionStartGit({ phase: "start", sessionId: sessionB, cwd: repoDir, agent: "gemini-cli" });
    const startB = toSessionStart({
      phase: "start",
      sessionId: sessionB,
      cwd: repoDir,
      agent: "gemini-cli",
      agentVersion: "0.31.0",
    })!;
    writeFileSync(
      join(repoDir, "src", "math.ts"),
      "export const add = (a: number, b: number): number => a + b;\n",
      "utf8",
    );
    const editB = toToolCall(
      parseAnyHookInput(
        {
          hook_event_name: "AfterTool",
          session_id: sessionB,
          project_dir: repoDir,
          tool_name: "replace",
          tool_input: {
            file_path: join(repoDir, "src", "math.ts"),
            old_string: "// @ts-ignore\nexport const add = (a: number, b: number) => a + b + 1;",
            new_string: "export const add = (a: number, b: number): number => a + b;",
          },
          tool_response: {},
        },
        "toolUse",
      )!,
    )!;
    const checkB = toToolCall(
      parseAnyHookInput(
        {
          hook_event_name: "AfterTool",
          session_id: sessionB,
          project_dir: repoDir,
          tool_name: "run_shell_command",
          tool_input: { command: "npm test" },
          tool_response: {
            llmContent: "<untrusted_context>\nOutput: 1 passed\nProcess Group PGID: 4242\n</untrusted_context>",
            returnDisplay: "1 passed",
          },
        },
        "toolUse",
      )!,
    )!;
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "fix math cleanly"]);
    const endB = toSessionEnd({
      phase: "end",
      sessionId: sessionB,
      cwd: repoDir,
      agent: "gemini-cli",
    })!;
    await appendEvents([startB, editB, checkB, endB], paths);

    const startOfB = readSessionStartGit(sessionB);
    const deltaB = toSessionDelta({
      phase: "end",
      sessionId: sessionB,
      cwd: repoDir,
      agent: "gemini-cli",
    }, startOfB);
    await appendEvents([deltaB!], paths);

    const integrityB = toSessionIntegrity(
      { phase: "end", sessionId: sessionB, cwd: repoDir, agent: "gemini-cli" },
      { baseSha: startOfB!.startSha, ...(deltaB !== undefined ? { delta: deltaB } : {}) },
    );
    expect(integrityB).toBeDefined();
    assertEmitSafe(integrityB!);
    expect(integrityB!.receipt.status).toBe("clean");
    expect(integrityB!.rescuedFromAgent).toBe("cursor");
    expect(integrityB!.rescuedFromSessionId).toBe(sessionA);
    expect(integrityB!.rescuedFilesCount).toBe(1);
  });

  it("knows the commits of the end it is told of, beside those of an earlier end", async () => {
    const repoId = "a".repeat(64);
    const fileId = "f".repeat(64);
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const start = (sessionId: string, minutes: number, agent: AgentId): SessionEvent => ({
      kind: "session.start", eventId: `${sessionId}-start`, sessionId, at: ago(minutes),
      repoId, repoLabel: "sample", agent, agentVersion: "1.0.0",
    });
    const edit = (sessionId: string, minutes: number): SessionEvent => ({
      kind: "tool.call", eventId: `${sessionId}-edit`, sessionId, at: ago(minutes),
      toolName: "Edit", fileId, linesAdded: 1, linesRemoved: 1, errored: false,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0,
    });
    const delta = (minutes: number, commitsLanded: number): SessionDeltaEvent => ({
      kind: "session.delta", eventId: `rescuer-delta-${minutes}`, sessionId: "rescuer-0002", at: ago(minutes),
      repoId, repoLabel: "sample", gitContext: "clean", startGitContext: "clean",
      commitsLanded, headMoved: commitsLanded > 0, filesTouchedUncommitted: 0,
      linesAddedUncommitted: 0, linesDeletedUncommitted: 0, generatedLinesExcludedUncommitted: 0,
    });
    await appendEvents(
      [
        start("undone-0001", 60, "cursor"),
        { ...edit("undone-0001", 55), undoKind: "restore" } as SessionEvent,
        start("rescuer-0002", 40, "gemini-cli"),
        edit("rescuer-0002", 35),
        delta(30, 0),
      ],
      resolveEventLogPathContext(process.env.SEORAK_DIR),
    );
    const rescued = (end: SessionDeltaEvent) =>
      toSessionIntegrity(
        { phase: "end", sessionId: "rescuer-0002", cwd: sandboxRoot, agent: "gemini-cli" },
        { delta: end },
      )!.rescuedFromSessionId;
    expect(rescued(delta(1, 0))).toBeUndefined();
    expect(rescued(delta(1, 1))).toBe("undone-0001");
  });

  it("throws when it cannot read the history, so that the hook reports the lost receipt", () => {
    const unreadable = join(sandboxRoot, "unreadable-state");
    mkdirSync(join(unreadable, "history.sqlite"), { recursive: true });
    const saved = process.env.SEORAK_DIR;
    process.env.SEORAK_DIR = unreadable;
    try {
      expect(() =>
        toSessionIntegrity({ phase: "end", sessionId: "session-1", cwd: sandboxRoot }),
      ).toThrow(/not a regular file/);
    } finally {
      process.env.SEORAK_DIR = saved;
    }
  });

  it("counts a session's commits from its start through a compaction", () => {
    const repoDir = join(sandboxRoot, "compacted-repo");
    mkdirSync(repoDir);
    runGit(repoDir, ["init", "-b", "main"]);
    let edits = 0;
    const commit = () => {
      writeFileSync(join(repoDir, "math.ts"), `export const n = ${++edits};\n`, "utf8");
      runGit(repoDir, ["add", "."]);
      runGit(repoDir, ["commit", "-m", `edit ${edits}`]);
    };
    const started = (sessionId: string, source: string) =>
      recordSessionStartGit(
        parseAnyHookInput(
          { hook_event_name: "SessionStart", session_id: sessionId, cwd: repoDir, source },
          "start",
        )!,
      );
    const end = (sessionId: string) => {
      const start = readSessionStartGit(sessionId);
      const delta = toSessionDelta({ phase: "end", sessionId, cwd: repoDir }, start)!;
      if (start) forgetSessionStartGit(sessionId, start);
      return delta;
    };
    const commitsAtEnd = (sessionId: string) => end(sessionId).commitsLanded;
    commit();

    started("sess-compacted-0003", "startup");
    commit();
    commit();
    started("sess-compacted-0003", "compact");
    expect(commitsAtEnd("sess-compacted-0003")).toBe(2);

    // Every other source begins a new stretch.
    started("sess-resumed-0004", "startup");
    commit();
    started("sess-resumed-0004", "resume");
    commit();
    expect(commitsAtEnd("sess-resumed-0004")).toBe(1);

    // A session whose start was never seen stays unknown.
    started("sess-late-0005", "compact");
    commit();
    expect(commitsAtEnd("sess-late-0005")).toBeUndefined();

    // Two ends of one start are one row, and those of two starts add up.
    started("sess-twice-0006", "startup");
    commit();
    commit();
    const start = readSessionStartGit("sess-twice-0006");
    const [first, again] = [1, 2].map(() => toSessionDelta({ phase: "end", sessionId: "sess-twice-0006", cwd: repoDir }, start)!);
    expect(again!.eventId).toBe(first!.eventId);
    const other = toSessionDelta({ phase: "end", sessionId: "sess-other-0007", cwd: repoDir }, start)!;
    expect(other.eventId).not.toBe(first!.eventId);
    started("sess-twice-0006", "resume");
    forgetSessionStartGit("sess-twice-0006", start!);
    commit();
    const second = end("sess-twice-0006");
    expect(second.commitsLanded).toBe(1);
    expect(commitsLandedIn([first!, second])).toBe(3);
  });
});
