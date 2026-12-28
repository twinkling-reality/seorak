import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseClaudeCodeHook } from "../src/adapters/claude-code.ts";
import { assertEmitSafe } from "../src/emit.ts";
import { toToolCall } from "../src/hook-events/tool-call.ts";

/** The payloads Claude Code 2.0.73, 2.1.219 and 2.1.358 send for a Bash call, with invented text. */
function stored(event: "PostToolUse" | "PostToolUseFailure", command: string, fields: object) {
  const call = toToolCall(
    parseClaudeCodeHook({
      session_id: "claude-bash-end-1",
      hook_event_name: event,
      permission_mode: "default",
      tool_name: "Bash",
      tool_input: { command, description: "INVENTED" },
      ...fields,
    })!,
  ) as unknown as Record<string, unknown>;
  expect(JSON.stringify(call)).not.toContain("INVENTED");
  expect(() => assertEmitSafe(call as never)).not.toThrow();
  return { kind: call.verificationKind, passed: call.verificationPassed, errored: call.errored };
}

const response = (fields: object = {}) => ({
  tool_response: {
    stdout: "INVENTED",
    stderr: "",
    interrupted: false,
    isImage: false,
    ...fields,
  },
});
const nothingFound = response({ returnCodeInterpretation: "INVENTED" });
const failure = (error: string) => ({ error, is_interrupt: false });

const passed = { kind: "test", passed: true, errored: false };
const failed = { kind: "test", passed: false, errored: true };
const noResult = { kind: "test", passed: undefined, errored: undefined };
const noCheck = { kind: undefined, passed: undefined };

describe("the duration of a Claude Code call", () => {
  // The transcript says when a call began, and that is asked when the hook gives no duration.
  const folder = mkdtempSync(join(tmpdir(), "seorak-duration-"));
  const transcript = join(folder, "transcript.jsonl");
  const timestamp = new Date(Date.now() - 5_000).toISOString();
  const content = [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }];
  writeFileSync(
    transcript,
    `${JSON.stringify({ type: "assistant", timestamp, message: { id: "m", role: "assistant", content } })}\n`,
  );
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  const duration = (tool_name: string, tool_response: object, fields: object) => {
    const call = toToolCall(
      parseClaudeCodeHook({
        session_id: "claude-bash-end-1",
        hook_event_name: "PostToolUse",
        tool_name,
        tool_input: { command: "npm run dev" },
        tool_response,
        tool_use_id: "toolu_1",
        transcript_path: transcript,
        ...fields,
      })!,
    );
    return (call as { durationMs?: number }).durationMs;
  };
  const inBackground = { backgroundTaskId: "b1" };
  it.each([
    ["a command that ended", "Bash", {}, 1_200],
    ["a command that was interrupted", "Bash", { interrupted: true }, 1_200],
    ["a command that runs in the background", "Bash", inBackground, undefined],
    ["one that went on there after its time", "Bash", { ...inBackground, timedOutAfterMs: 1_200 }, undefined],
    ["an agent that ended", "Agent", { status: "completed" }, 1_200],
    ["an agent that runs in the background", "Agent", { status: "async_launched", isAsync: true }, undefined],
  ])("%s", (_name, tool, response, expected) => {
    expect(duration(tool, response, { duration_ms: 1_200 })).toBe(expected);
    const fromTranscript = duration(tool, response, {});
    if (expected === undefined) expect(fromTranscript).toBeUndefined();
    else expect(fromTranscript).toBeGreaterThanOrEqual(5_000);
  });
});

describe("how a Bash command of Claude Code ended", () => {
  it.each([
    ["ended with 0", "npm test", response(), passed],
    ["runs in the background", "npm test", response({ backgroundTaskId: "b1" }), noResult],
    [
      "went on in the background after its time",
      "npm test",
      response({ backgroundTaskId: "b1", timedOutAfterMs: 120_000 }),
      noResult,
    ],
    [
      "was sent to the background by a key",
      "npm test",
      response({ backgroundTaskId: "b1", backgroundedByUser: true }),
      noResult,
    ],
    ["was interrupted", "npm test", response({ interrupted: true }), noResult],
    [
      "ended with 1 of the last program, after a check whose end nobody saw",
      "npm test | grep INVENTED",
      nothingFound,
      { ...noCheck, errored: false },
    ],
    [
      "ended with 1 after a check that must have failed first",
      "npm test || grep INVENTED out.log",
      nothingFound,
      failed,
    ],
    [
      "a dev server that runs in the background is a call that did not fail",
      "npm run dev",
      response({ backgroundTaskId: "b1" }),
      { ...noCheck, errored: false },
    ],
    [
      "a search without a match is no failure",
      "grep eslint package.json",
      nothingFound,
      { ...noCheck, errored: false },
    ],
  ])("PostToolUse: %s", (_name, command, fields, expected) => {
    expect(stored("PostToolUse", command, fields)).toEqual(expected);
  });

  it.each([
    ["a check that failed", "npm test", "Exit code 1\nINVENTED", failed],
    ["a time limit", "npm test", "Exit code 143\nCommand timed out after 2m 0s\nINVENTED", noResult],
    ["killed", "npm test", "Exit code 137\n[Request interrupted by user for tool use]", noResult],
    [
      "a program that is not there",
      "npm test",
      "Exit code 127\nINVENTED: command not found",
      { ...noCheck, errored: true },
    ],
    ["the code is read at the start only", "npm test", "INVENTED\nExit code 127", failed],
    ["a failure without a code", "npm test", "INVENTED", failed],
  ])("PostToolUseFailure: %s", (_name, command, error, expected) => {
    expect(stored("PostToolUseFailure", command, failure(error))).toEqual(expected);
  });
});

describe("set -e in a Bash command of Claude Code", () => {
  // Claude Code runs `eval '<command>' < /dev/null && pwd -P`, and in front of a `&&` bash and
  // zsh go on behind a failure.
  it.each([
    ["set -e\nnpm test\necho done", noResult],
    ["set -euo pipefail\nnpm run lint\nnpm test\nnpm run build", noResult],
    ["(set -e; npm test; echo done)", noResult],
    ["set -eo pipefail; npm test 2>&1 | tail -20", passed],
    ["set -e\nnpm run lint\nnpm test", passed],
    ["bash -c 'set -e; npm test; echo done'", passed],
    ["set -e; npm test || exit 1; echo done", passed],
  ])("%j that ended with 0", (command, result) => {
    expect(stored("PostToolUse", command, response())).toEqual(result);
  });
});
