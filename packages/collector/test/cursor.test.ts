import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CAPABILITY_REGISTRY, type SessionEvent } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isCursorHookPayload, parseCursorHook } from "../src/adapters/cursor.ts";
import { parseAnyHookInput } from "../src/adapters/detect.ts";
import { assertEmitSafe } from "../src/emit.ts";
import { toSessionEnd, toSessionStart, toToolCall } from "../src/hooks.ts";

const BIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "bin");

function expectKind<K extends SessionEvent["kind"]>(
  event: SessionEvent | undefined,
  kind: K,
): Extract<SessionEvent, { kind: K }> {
  expect(event).toBeDefined();
  expect(event!.kind).toBe(kind);
  return event as Extract<SessionEvent, { kind: K }>;
}

describe("Cursor 1.7+ hook adapter", () => {
  let sandbox: string;
  let workspaceDir: string;
  const savedEnv = {
    dir: process.env.SEORAK_DIR,
    momentum: process.env.SEORAK_MOMENTUM,
  };

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "seorak-cursor-test-"));
    workspaceDir = join(sandbox, "demo-project");
    process.env.SEORAK_DIR = sandbox;
    process.env.SEORAK_MOMENTUM = "0";
  });

  afterEach(() => {
    if (savedEnv.dir === undefined) delete process.env.SEORAK_DIR;
    else process.env.SEORAK_DIR = savedEnv.dir;
    if (savedEnv.momentum === undefined) delete process.env.SEORAK_MOMENTUM;
    else process.env.SEORAK_MOMENTUM = savedEnv.momentum;
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("detects Cursor payloads without misclassifying Claude Code hooks", () => {
    expect(
      isCursorHookPayload({
        cursor_version: "1.7.12",
        conversation_id: "conv-cursor-001",
        workspace_roots: [workspaceDir],
        hook_event_name: "sessionStart",
      }),
    ).toBe(true);

    expect(
      isCursorHookPayload({
        session_id: "claude-sess-1",
        cwd: workspaceDir,
        hook_event_name: "SessionStart",
      }),
    ).toBe(false);
  });

  it("maps sessionStart with Cursor zero-token/zero-cost capabilities and subagent lineage", () => {
    const input = parseAnyHookInput({
      cursor_version: "1.7.12",
      conversation_id: "cursor-child-42",
      parent_conversation_id: "cursor-parent-10",
      root_conversation_id: "cursor-root-01",
      depth: 2,
      workspace_roots: [workspaceDir],
      hook_event_name: "sessionStart",
    });
    expect(input).toBeDefined();
    expect(input!.agent).toBe("cursor");
    expect(input!.agentVersion).toBe("1.7.12");
    expect(input!.sessionId).toBe("cursor-child-42");
    expect(input!.parentSessionId).toBe("cursor-parent-10");
    expect(input!.rootSessionId).toBe("cursor-root-01");
    expect(input!.depth).toBe(2);

    const start = expectKind(toSessionStart(input!), "session.start");
    expect(start.agent).toBe("cursor");
    expect(start.agentVersion).toBe("1.7.12");
    expect(start.capabilities).toEqual(CAPABILITY_REGISTRY.cursor);
    expect(start.capabilities?.hasTokens).toBe(false);
    expect(start.capabilities?.cost).toBe("none");
    expect(start.parentSessionId).toBe("cursor-parent-10");
    expect(start.rootSessionId).toBe("cursor-root-01");
    expect(start.depth).toBe(2);
    expect(start.repoLabel).toBe("demo-project");
    expect(JSON.stringify(start)).not.toContain(sandbox);
    expect(parseSessionEvent(start)).not.toBeNull();
    expect(() => assertEmitSafe(start)).not.toThrow();
  });

  it("maps afterFileEdit edits to line deltas, salted file identity, and zero cost/tokens", () => {
    const raw = {
      cursor_version: "1.7.12",
      conversation_id: "cursor-edit-01",
      workspace_roots: [workspaceDir],
      hook_event_name: "afterFileEdit",
      file_path: join(workspaceDir, "src", "feature.ts"),
      edits: [
        {
          old_string: "const a = 1;\nconst b = 2;",
          new_string: "const a = 1;\nconst b = 3;\nconst c = 4;",
        },
      ],
    };
    const input = parseAnyHookInput(raw);
    expect(input).toBeDefined();
    expect(input!.phase).toBe("toolUse");
    expect(input!.toolName).toBe("Edit");
    expect(input!.errored).toBe(false);
    expect(input!.editLines).toEqual({ added: 2, removed: 1 });
    expect(input!.file?.fileId).toMatch(/^[0-9a-f]{64}$/);
    expect(input!.file?.fileLanguage).toBe("typescript");

    const call = expectKind(toToolCall(input!), "tool.call");
    expect(call.toolName).toBe("Edit");
    expect(call.errored).toBe(false);
    expect(call.linesAdded).toBe(2);
    expect(call.linesRemoved).toBe(1);
    expect(call.inputTokens).toBe(0);
    expect(call.outputTokens).toBe(0);
    expect(call.cacheReadTokens).toBe(0);
    expect(call.cacheWriteTokens).toBe(0);
    expect(call.costUsd).toBe(0);
    const serialized = JSON.stringify(call);
    expect(serialized).not.toContain("feature.ts");
    expect(serialized).not.toContain("const c = 4");
    expect(parseSessionEvent(call)).not.toBeNull();
    expect(() => assertEmitSafe(call)).not.toThrow();
  });

  describe("the end of a shell command", () => {
    const post = (event: string, fields: Record<string, unknown>) => {
      const input = parseCursorHook({
        cursor_version: "3.29.9",
        conversation_id: "cursor-shell-01",
        workspace_roots: [workspaceDir],
        hook_event_name: event,
        tool_name: "Shell",
        tool_input: { command: "npm test", cwd: "", timeout: 30_000 },
        tool_use_id: "call-1",
        duration: 1_200.5,
        ...fields,
      });
      const call = expectKind(toToolCall(input!), "tool.call");
      expect(call.toolName).toBe("Bash");
      expect(JSON.stringify(call)).not.toContain("INVENTED");
      expect(() => assertEmitSafe(call)).not.toThrow();
      return {
        kind: call.verificationKind,
        passed: call.verificationPassed,
        errored: call.errored,
        alsoPassed: call.alsoPassedKinds,
        unresolved: call.unresolvedKinds,
      };
    };
    const output = (value: Record<string, unknown>) => ({ tool_output: JSON.stringify(value) });
    const passed = { kind: "test", passed: true, errored: false };
    const failed = { kind: "test", passed: false, errored: true };
    const noResult = { kind: "test", passed: undefined, errored: undefined };
    const noCheck = { kind: undefined, passed: undefined, errored: true };

    it.each([
      ["exit code 0", output({ output: "12 ok", exitCode: 0 }), passed],
      ["exit code 1, before the middle of 2026", output({ output: "INVENTED", exitCode: 1 }), failed],
      ["started in the background", output({ shell_id: 7, pid: 77 }), noResult],
      [
        "outlived its time, told as 0",
        { ...output({ output: "collecting", exitCode: 0 }), duration: 30_004.5 },
        noResult,
      ],
      ["silent 0, which a declined command also gave", output({ output: "", exitCode: 0 }), { ...noCheck, errored: false }],
      [
        "silent 0 of a line that hides the result",
        { tool_input: { command: "npm test > out.txt; true" }, ...output({ output: "", exitCode: 0 }) },
        noResult,
      ],
      [
        "silent 0 of a line that proves the lint and hides the tests",
        { tool_input: { command: "npm run lint && npm test | tail" }, ...output({ output: "", exitCode: 0 }) },
        noResult,
      ],
      [
        "silent 0 of a line that proves the tests and hides the lint",
        { tool_input: { command: "npm test && npm run lint | tail" }, ...output({ output: "", exitCode: 0 }) },
        { ...noCheck, errored: false, unresolved: ["lint"] },
      ],
      ["an output that is no JSON", { tool_output: "12 ok" }, noResult],
      ["no output at all", {}, noResult],
      ["command not found", output({ output: "INVENTED", exitCode: 127 }), noCheck],
    ])("postToolUse: %s", (_name, fields, expected) => {
      expect(post("postToolUse", fields)).toEqual(expected);
    });

    it.each([
      ["a failure", { failure_type: "error", error_message: "INVENTED" }, failed],
      [
        "a failure without output",
        { failure_type: "error", error_message: "Command failed with exit code 1" },
        failed,
      ],
      [
        "the code of a program that is not there",
        { failure_type: "error", error_message: "Command failed with exit code 127" },
        noCheck,
      ],
      [
        "interrupted",
        { failure_type: "error", is_interrupt: true, error_message: "Command was aborted" },
        noResult,
      ],
      ["timed out", { failure_type: "timeout", error_message: "Command timed out" }, noResult],
      ["denied by a hook", { failure_type: "permission_denied", duration: 0 }, noCheck],
      ["declined", { failure_type: "error", error_message: "Command rejected" }, noCheck],
      ["not on the list", { failure_type: "error", error_message: "Command is not allowed" }, noCheck],
      ["blocked", { failure_type: "error", error_message: "Command blocked: access to x" }, noCheck],
      ["denied by a rule", { failure_type: "error", error_message: "Denied: this command" }, noCheck],
      ["not found", { failure_type: "error", error_message: "bash: line 1: pytest: command not found" }, noCheck],
      ["not found in zsh", { failure_type: "error", error_message: "x\nzsh:1: command not found: pytest" }, noCheck],
      ["no folder", { failure_type: "error", error_message: "bash: line 1: cd: a: No such file or directory" }, noCheck],
      [
        "another program of the line not found",
        {
          tool_input: { command: "npm test; gh pr create" },
          failure_type: "error",
          error_message: "INVENTED\nzsh:1: command not found: gh",
        },
        { ...noCheck, unresolved: ["test"] },
      ],
      [
        "not found, and out of time",
        { failure_type: "timeout", error_message: "bash: line 1: pytest: command not found" },
        noCheck,
      ],
      ["not started", { failure_type: "error", error_message: "Failed to spawn command" }, noCheck],
      ["refused at once", { failure_type: "error", error_message: "INVENTED", duration: 0 }, noCheck],
    ])("postToolUseFailure: %s", (_name, fields, expected) => {
      expect(post("postToolUseFailure", { is_interrupt: false, ...fields })).toEqual(expected);
    });

    it("an undo counts only when the command ran", () => {
      const undo = (event: string, fields: object) =>
        toToolCall(
          parseCursorHook(
            {
              cursor_version: "3.29.9",
              conversation_id: "cursor-undo-1",
              workspace_roots: [workspaceDir],
              hook_event_name: event,
              tool_name: "Shell",
              tool_input: { command: "git reset --hard" },
              ...fields,
            },
            "toolUse",
          )!,
        );
      expect(undo("postToolUse", output({ output: "", exitCode: 0 }))).toMatchObject({ undoKind: "reset-hard" });
      for (const error_message of ["Command rejected", "zsh:1: command not found: git"]) {
        expect(undo("postToolUseFailure", { failure_type: "error", error_message })).not.toHaveProperty("undoKind");
      }
    });

    it("stores how long a command took, and nothing for one that went on in the background", () => {
      const duration = (fields: object) => {
        const input = parseCursorHook({
          conversation_id: "cursor-shell-01",
          workspace_roots: [workspaceDir],
          hook_event_name: "postToolUse",
          tool_name: "Shell",
          tool_input: { command: "npm test", timeout: 30_000 },
          duration: 1_200,
          ...fields,
        });
        return expectKind(toToolCall(input!), "tool.call").durationMs;
      };
      expect(duration(output({ output: "12 ok", exitCode: 0 }))).toBe(1_200);
      expect(duration(output({ shell_id: 7, pid: 77 }))).toBeUndefined();
      expect(
        duration({ ...output({ output: "collecting", exitCode: 0 }), duration: 30_004.5 }),
      ).toBeUndefined();
    });

    it("a command in the background that is no check did not fail", () => {
      const fields = { tool_input: { command: "npm run dev" }, ...output({ shell_id: 1, pid: 2 }) };
      expect(post("postToolUse", fields)).toEqual({ ...noCheck, errored: false });
    });

    it("a silent command that is no check still counts as one that did not fail", () => {
      const fields = { tool_input: { command: "mkdir out" }, ...output({ output: "", exitCode: 0 }) };
      expect(post("postToolUse", fields)).toEqual({ ...noCheck, errored: false });
    });
  });

  it("stores a call that Cursor sends twice once, from the event that has its result", () => {
    const parse = (event: string, fields: Record<string, unknown>) => {
      const input = parseCursorHook(
        {
          cursor_version: "3.29.9",
          conversation_id: "cursor-parent-1",
          workspace_roots: [workspaceDir],
          hook_event_name: event,
          ...fields,
        },
        "toolUse",
      );
      return input && expectKind(toToolCall(input), "tool.call");
    };
    const path = join(workspaceDir, "a.ts");
    expect(parse("afterShellExecution", { command: "npm test", output: "", duration: 5 })).toBeUndefined();

    expect(parse("subagentStart", { subagent_id: "call-9", tool_call_id: "call-9" })).toBeUndefined();
    const task = parse("postToolUse", {
      tool_name: "Task",
      tool_use_id: "call-9",
      tool_input: { prompt: "INVENTED" },
      tool_output: JSON.stringify({ status: "success", agentId: "cursor-child-9", isBackground: false }),
    });
    expect(task).toMatchObject({ toolName: "Task", errored: false, spawnedSessionId: "cursor-child-9" });
    expect(parseSessionEvent(task)).not.toBeNull();
    expect(JSON.stringify(task)).not.toContain("INVENTED");

    const write = { tool_name: "Write", tool_input: { file_path: path, content: "a\nb\nc\n" } };
    expect(parse("postToolUse", write)).toBeUndefined();
    expect(
      parse("afterFileEdit", { file_path: path, edits: [{ old_string: "b", new_string: "c" }] }),
    ).toMatchObject({ toolName: "Edit", linesAdded: 1, linesRemoved: 1 });
    // These two come without an afterFileEdit.
    expect(parse("postToolUseFailure", { ...write, failure_type: "error" })).toMatchObject({
      toolName: "Write",
      errored: true,
    });
    const deleted = parse("postToolUse", { tool_name: "Delete", tool_input: { file_path: path } });
    expect(deleted).toMatchObject({ toolName: "Write", errored: false });
    expect(deleted!.fileId).toMatch(/^[0-9a-f]{64}$/);
  });

  it("maps sessionEnd with a normalized endReason", () => {
    const endInput = parseCursorHook({
      cursor_version: "1.7.12",
      conversation_id: "cursor-parent-1",
      workspace_roots: [workspaceDir],
      hook_event_name: "sessionEnd",
      reason: "completed",
    });
    const endEvent = expectKind(toSessionEnd(endInput!), "session.end");
    expect(endEvent.reason).toBe("other");
    expect(parseSessionEvent(endEvent)).not.toBeNull();
    expect(() => assertEmitSafe(endEvent)).not.toThrow();
  });

  it("runs installed hook binaries end-to-end with Cursor JSON on stdin", () => {
    const env = {
      ...process.env,
      SEORAK_DIR: sandbox,
      SEORAK_CONTROL_DIR: join(sandbox, "control"),
      SEORAK_MOMENTUM: "0",
    };

    const startRes = spawnSync(
      process.execPath,
      [join(BIN_DIR, "hook-session-start.mjs"), "--seorak-agent=cursor"],
      {
        input: JSON.stringify({
          cursor_version: "1.7.12",
          conversation_id: "cursor-e2e-1",
          workspace_roots: [workspaceDir],
          hook_event_name: "sessionStart",
        }),
        encoding: "utf8",
        env,
      },
    );
    expect(startRes.status).toBe(0);
    expect(startRes.stdout).toBe("");

    // Both events of one shell command, as a setup of an earlier version still binds them.
    const command = "vitest run";
    for (const fields of [
      { hook_event_name: "afterShellExecution", command, output: "12 ok", duration: 900.5 },
      {
        hook_event_name: "postToolUse",
        tool_name: "Shell",
        tool_input: { command, cwd: "" },
        tool_output: JSON.stringify({ output: "12 ok", exitCode: 0 }),
        duration: 900.5,
      },
    ]) {
      const toolRes = spawnSync(
        process.execPath,
        [join(BIN_DIR, "hook-tool-use.mjs"), "--seorak-agent=cursor"],
        {
          input: JSON.stringify({
            cursor_version: "3.29.9",
            conversation_id: "cursor-e2e-1",
            workspace_roots: [workspaceDir],
            ...fields,
          }),
          encoding: "utf8",
          env,
        },
      );
      expect(toolRes.status).toBe(0);
    }

    const eventsPath = join(sandbox, "events.jsonl");
    expect(existsSync(eventsPath)).toBe(true);
    const events = readFileSync(eventsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as SessionEvent);
    expect(events.map((e) => e.kind)).toEqual(["session.start", "tool.call"]);
    if (events[0]!.kind === "session.start") {
      expect(events[0]!.agent).toBe("cursor");
    }
  });
});
