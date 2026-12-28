/**
 * An edit that another agent of the run made while a check ran: the check did not see it,
 * so its pass leaves it open. A hook tells of a call when it has ended, so the beginning of
 * a check follows from its duration, and what that leaves in doubt stays covered.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { parseClaudeCodeHook } from "../src/adapters/claude-code.ts";
import { parseCursorHook } from "../src/adapters/cursor.ts";
import { parseGeminiCliHook } from "../src/adapters/gemini-cli.ts";
import { toToolCall } from "../src/hooks.ts";
import { computeRunVerificationReceipt } from "../src/integrity/receipt.ts";

const NOON = Date.parse("2026-12-01T12:00:00.000Z");
const FILE = "/tmp/invented/a.ts";
let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "edit-during-check-"));
  vi.stubEnv("SEORAK_DIR", folder);
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

/** Builds the event of a hook that fires this many seconds after noon. */
function at(seconds: number, input: Parameters<typeof toToolCall>[0] | undefined): SessionEvent {
  vi.setSystemTime(NOON + seconds * 1000);
  return toToolCall(input!)!;
}

const claude = (fields: object) =>
  parseClaudeCodeHook({
    session_id: "edit-during-check",
    hook_event_name: "PostToolUse",
    permission_mode: "default",
    ...fields,
  });
const claudeEdit = (fields: object = { duration_ms: 3 }) =>
  claude({
    tool_name: "Edit",
    tool_input: { file_path: FILE, old_string: "a", new_string: "b" },
    tool_response: {},
    ...fields,
  });
const claudeTest = (fields: object) =>
  claude({
    tool_name: "Bash",
    tool_input: { command: "npm test" },
    tool_response: { stdout: "", stderr: "", interrupted: false },
    ...fields,
  });

const cursor = (fields: object) =>
  parseCursorHook({ conversation_id: "edit-during-check", workspace_roots: ["/tmp/invented"], ...fields });
const cursorEdit = () =>
  cursor({
    hook_event_name: "afterFileEdit",
    file_path: FILE,
    edits: [{ old_string: "a", new_string: "b" }],
  });
const cursorTest = (duration: number) =>
  cursor({
    hook_event_name: "postToolUse",
    tool_name: "Shell",
    tool_input: { command: "npm test" },
    tool_output: JSON.stringify({ output: "12 ok", exitCode: 0 }),
    duration,
  });

const receipt = (agent: string, events: SessionEvent[]) => {
  const { status, unverifiedEditsAfterCheck } = computeRunVerificationReceipt(events, undefined, {
    preserveSameTimestampOrder: true,
    agent,
  });
  return [status, unverifiedEditsAfterCheck];
};

describe("an edit made while a check runs", () => {
  it("stays open after the check of a Claude Code run passes", () => {
    const events = [at(3, claudeEdit()), at(4, claudeEdit()), at(5, claudeTest({ duration_ms: 5000 }))];
    expect(receipt("claude-code", events)).toEqual(["stale_verification", 2]);
  });

  it("stays open after the check of a Cursor run passes", () => {
    const events = [at(3, cursorEdit()), at(5, cursorTest(5000))];
    expect(receipt("cursor", events)).toEqual(["stale_verification", 1]);
  });

  it("is covered when it was made before the check began", () => {
    expect(
      receipt("claude-code", [at(1, claudeEdit()), at(9, claudeTest({ duration_ms: 5000 }))]),
    ).toEqual(["clean", 0]);
    expect(receipt("cursor", [at(1, cursorEdit()), at(9, cursorTest(5000))])).toEqual(["clean", 0]);
  });

  it("is covered when only the lateness of its hook puts it after the beginning", () => {
    expect(receipt("cursor", [at(4.6, cursorEdit()), at(9, cursorTest(5000))])).toEqual(["clean", 0]);
  });

  it("is covered by a check of Gemini CLI, which tells no duration", () => {
    const gemini = (tool_name: string, tool_input: object) =>
      parseGeminiCliHook({
        session_id: "edit-during-check",
        hook_event_name: "AfterTool",
        tool_name,
        tool_input,
        tool_response: {
          llmContent: "Command: npm test\nDirectory: (root)\nOutput: 12 ok\nError: (none)\nExit Code: 0\nSignal: (none)\nBackground PIDs: (none)\nProcess Group PGID: 4242",
          returnDisplay: "12 ok",
        },
      });
    const events = [
      at(3, gemini("replace", { file_path: FILE, old_string: "a", new_string: "b" })),
      at(5, gemini("run_shell_command", { command: "npm test" })),
    ];
    expect(events).toMatchObject([{ toolName: "Edit" }, { verificationKind: "test", verificationPassed: true }]);
    expect(receipt("gemini-cli", events)).toEqual(["clean", 0]);
  });

  it("is covered when the duration was counted from the reply that also asked for it", () => {
    const transcript = join(folder, "session.jsonl");
    const content = ["a", "b", "c"].map((id) => ({ type: "tool_use", id }));
    // One row for each call, as Claude Code writes them.
    writeFileSync(
      transcript,
      content
        .map((block, index) => {
          const timestamp = new Date(NOON + index * 100).toISOString();
          return `${JSON.stringify({ type: "assistant", uuid: `u${index}`, timestamp, message: { content: [block] } })}\n`;
        })
        .join(""),
    );
    const from = (tool_use_id: string) => ({ transcript_path: transcript, tool_use_id });
    const events = [
      at(4, claudeEdit(from("a"))),
      at(8, claudeEdit(from("b"))),
      at(12, claudeTest(from("c"))),
    ];
    expect(events.at(-1)).toMatchObject({ verificationPassed: true, durationMs: 11_800 });
    expect(receipt("claude-code", events)).toEqual(["clean", 0]);
  });

  it.each(["the check", "the edit"])("is covered when no duration was sent and a subagent made %s", (call) => {
    const main = join(folder, "session.jsonl");
    mkdirSync(join(folder, "session", "subagents"), { recursive: true });
    const row = (seconds: number, id: string) => {
      const timestamp = new Date(NOON + seconds * 1000).toISOString();
      const content = [{ type: "tool_use", id }];
      return `${JSON.stringify({ type: "assistant", uuid: id, timestamp, message: { content } })}\n`;
    };
    const subagent = join(folder, "session", "subagents", "agent-a1.jsonl");
    const [editor, tester] = call === "the check" ? [main, subagent] : [subagent, main];
    const from = (path: string, tool_use_id: string) => ({
      transcript_path: main,
      tool_use_id,
      ...(path === subagent ? { agent_id: "a1", agent_type: "general-purpose" } : {}),
    });
    // The reply with the check also asks for a long call in front of it, so the check itself
    // began when the edit was made, and nothing that the hooks tell says so.
    writeFileSync(tester, row(0, "test"));
    writeFileSync(editor, row(4, "edit"));
    const events = [at(5, claudeEdit(from(editor, "edit"))), at(12, claudeTest(from(tester, "test")))];
    expect(receipt("claude-code", events)).toEqual(["clean", 0]);
  });

  it("is covered once another check of its kind began after it and passed", () => {
    const events = [
      at(3, claudeEdit()),
      at(6, claudeTest({ duration_ms: 2000 })),
      at(9, claudeTest({ duration_ms: 9000 })),
    ];
    expect(receipt("claude-code", events)).toEqual(["clean", 0]);
  });

  it("is left to the order of the calls for an agent whose calls carry their beginning", () => {
    const events = [at(3, claudeEdit()), at(5, claudeTest({ duration_ms: 5000 }))];
    for (const agent of ["codex", "opencode", "antigravity", "invented-agent", "constructor"]) {
      expect(receipt(agent, events)).toEqual(["clean", 0]);
    }
  });
});
