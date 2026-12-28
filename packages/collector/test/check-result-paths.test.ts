/**
 * check-result-paths.test.ts: the same command line that ends the same way is stored
 * with the same kind and the same result, whichever way Seorak learns of it: from a hook,
 * or from the log of Codex, Antigravity or OpenCode.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent, ToolCallEvent } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  initialAntigravityFileState,
  parseAntigravityTranscriptLine,
  settleAntigravityCalls,
} from "../src/adapters/antigravity.ts";
import { parseClaudeCodeHook } from "../src/adapters/claude-code.ts";
import { initialCodexFileState, parseRolloutLine } from "../src/adapters/codex.ts";
import { parseCursorHook } from "../src/adapters/cursor.ts";
import { parseGeminiCliHook } from "../src/adapters/gemini-cli.ts";
import { checkResult } from "../src/command-line/check-result.ts";
import { heldCheckResult, holdCheck, readHeldCheck } from "../src/command-line/held-check.ts";
import { assertEmitSafe } from "../src/emit.ts";
import { initialOpenCodeSessionState, parseOpenCodeMessageRow } from "../src/adapters/opencode.ts";
import { toToolCall } from "../src/hooks.ts";

const AT = "2026-12-01T10:00:00.000Z";
const SESSION = "019f4ccd-0cea-7492-a137-e55d0be08fee";
/** An exit code, or null when the agent tells none. */
type Code = number | null;

let sandbox: string;
const savedDir = process.env.SEORAK_DIR;
beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-check-paths-"));
  process.env.SEORAK_DIR = sandbox;
});
afterAll(() => {
  if (savedDir === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = savedDir;
  rmSync(sandbox, { recursive: true, force: true });
});

const onlyCall = (events: readonly (SessionEvent | undefined)[]): ToolCallEvent => {
  const calls = events.filter((event): event is ToolCallEvent => event?.kind === "tool.call");
  expect(calls).toHaveLength(1);
  return calls[0]!;
};

/** The daemon can stop while the call is held, and nothing of the command may be saved. */
function saved<State>(state: State, command: string): State {
  const text = JSON.stringify(state);
  for (const word of command.split(/[^\w./]+/).filter((part) => part.length > 5)) {
    expect(text).not.toContain(word);
  }
  return JSON.parse(text) as State;
}

function viaHook(command: string, code: Code): ToolCallEvent {
  return onlyCall([
    toToolCall({
      agent: "gemini-cli",
      sessionId: SESSION,
      toolName: "Bash",
      verificationCommand: command,
      commandEnd: code ?? "unknown",
      ...(code === null ? {} : { errored: code !== 0 }),
    } as Parameters<typeof toToolCall>[0]),
  ]);
}

function viaCodex(command: string, code: Code, script = false): ToolCallEvent {
  let state = initialCodexFileState();
  let offset = 0;
  const read = (type: string, payload: object): SessionEvent[] =>
    parseRolloutLine(JSON.stringify({ timestamp: AT, type, payload }), (offset += 100), "rollout", state);
  read("session_meta", { id: SESSION, cwd: "/tmp/repo", cli_version: "0.180.0" });
  if (script) {
    return onlyCall(
      read("event_msg", {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          id: "exec-1",
          command: ["/bin/bash", "-lc", command],
          exit_code: code ?? -1,
        },
      }),
    );
  }
  read("response_item", {
    type: "function_call",
    name: "exec_command",
    call_id: "c",
    arguments: JSON.stringify({ cmd: command }),
  });
  state = saved(state, command);
  return onlyCall(
    read("response_item", {
      type: "function_call_output",
      call_id: "c",
      output: `${code === null ? "" : `Process exited with code ${code}\n`}Output:\n`,
    }),
  );
}

function viaAntigravity(
  command: string,
  code: Code,
  content: unknown = code === null ? "The command went on." : `Command exited with code ${code}.`,
): ToolCallEvent {
  let state = initialAntigravityFileState();
  const read = (row: object, offset: number): SessionEvent[] =>
    parseAntigravityTranscriptLine(JSON.stringify({ created_at: AT, ...row }), offset, SESSION, state).events;
  read({ type: "USER_INPUT" }, 0);
  read(
    {
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
    },
    100,
  );
  state = saved(state, command);
  return onlyCall(
    read(
      {
        type: "GENERIC",
        status: "DONE",
        content,
      },
      200,
    ),
  );
}

function viaOpenCode(command: string, code: Code): ToolCallEvent {
  const state = initialOpenCodeSessionState(SESSION);
  const tool = {
    type: "tool",
    tool: "bash",
    state: {
      status: "completed",
      input: { command },
      metadata: code === null ? {} : { exit: code },
    },
  };
  return onlyCall(
    parseOpenCodeMessageRow(
      { seq: 1, type: "assistant", time_created: Date.parse(AT), data: JSON.stringify({ content: [tool] }) } as never,
      { sessionId: SESSION, createdAt: AT } as never,
      state,
    ).events,
  );
}

const PATHS: [string, (command: string, code: Code) => ToolCallEvent][] = [
  ["a hook", viaHook],
  ["Codex", viaCodex],
  ["a script of Codex", (command, code) => viaCodex(command, code, true)],
  ["Antigravity", (command, code) => viaAntigravity(command, code)],
  ["OpenCode", viaOpenCode],
];

/** `test+` passed, `test-` failed, `test?` ran without a known result, `ok` and `error`
 *  are calls without a check, and `none` one that tells nothing. */
const LINES: [command: string, code: Code, stored: string][] = [
  ["npm test", 0, "test+"],
  ["npm test", 1, "test-"],
  ["npm test", null, "test?"],
  ["npm test", 124, "test?"],
  ["npm test", 127, "error"],
  ["npm test", -1, "test?"],
  ["npm test | tail -20", 0, "test?"],
  ["npm test | tail -20", null, "test?"],
  ["npm test; echo done", 0, "test?"],
  ["npm test || true", 0, "test?"],
  ["set -o pipefail; npm test | tail -20", 0, "test+"],
  ["npm ci && npm test", 0, "test+"],
  ["npm ci && npm test", 1, "error"],
  ["npm ci && npm test", null, "none"],
  ["npm run lint && npm test", 0, "test+"],
  ["npm run lint && npm test", 1, "test-"],
  ["npm run lint && npm test", null, "lint?"],
  ["npx mypy src", 1, "typecheck-"],
  ["npx mypy src", 2, "error"],
  ["npx jest -t name", 0, "test?"],
  ["npx jest -t name", 1, "test-"],
  ["git status", 0, "ok"],
  ["git status", 1, "error"],
  ["git status", null, "none"],
];

function stored(call: ToolCallEvent): string {
  if (call.verificationKind === undefined) {
    expect(call.verificationPassed).toBeUndefined();
    return call.errored === undefined ? "none" : call.errored ? "error" : "ok";
  }
  // One result, said twice: the receipt reads either field.
  expect(call.verificationPassed).toBe(call.errored === undefined ? undefined : !call.errored);
  const mark = call.errored === undefined ? "?" : call.errored ? "-" : "+";
  return `${call.verificationKind}${mark}`;
}

describe.each(PATHS)("a command that %s reports", (_, via) => {
  it.each(LINES)("%s, ended with %s, is stored as %s", (command, code, expected) => {
    expect(stored(via(command, code))).toBe(expected);
  });
});

/** A command that ended with 0, as the hook of each agent tells it. */
const hookOf = (
  parse: (raw: unknown) => Parameters<typeof toToolCall>[0] | undefined,
  event: object,
) => (command: string): ToolCallEvent =>
  onlyCall([
    toToolCall(
      parse({ session_id: SESSION, cwd: sandbox, tool_input: { command }, ...event })!,
    ),
  ]);
const viaClaudeCode = hookOf(parseClaudeCodeHook, {
  hook_event_name: "PostToolUse",
  tool_name: "Bash",
  tool_response: { stdout: "INVENTED", stderr: "", interrupted: false },
});
const viaCursor = hookOf(parseCursorHook, {
  hook_event_name: "postToolUse",
  conversation_id: SESSION,
  cursor_version: "3.29.9",
  tool_name: "Shell",
  tool_output: JSON.stringify({ output: "INVENTED", exitCode: 0 }),
});
const viaGemini = hookOf(parseGeminiCliHook, {
  hook_event_name: "AfterTool",
  tool_name: "run_shell_command",
  tool_response: { llmContent: "Output: INVENTED\nProcess Group PGID: 4242" },
});

describe("set -e in a command that ended with 0", () => {
  // The line that each program was seen to start, with <command> for what the model asked:
  //   Claude Code      eval '<command>' < /dev/null && pwd -P >| <file>
  //   Codex 0.180.0    bash -c '<command>'
  //   OpenCode 1.19.6  bash -c '<command>', and the same with zsh
  //   Gemini 0.74.1    bash -c '..; ( trap .. EXIT; <command> ); __code=$?; exit $__code'
  // In front of a `&&` a shell goes on behind a failure. Nobody could show the line of
  // Cursor or Antigravity, so there a pass has to hold both ways.
  it.each([
    ["Claude Code", viaClaudeCode, "test?"],
    ["Codex", (command: string) => viaCodex(command, 0), "test+"],
    ["OpenCode", (command: string) => viaOpenCode(command, 0), "test+"],
    ["Gemini CLI", viaGemini, "test+"],
    ["Cursor", viaCursor, "test?"],
    ["Antigravity", (command: string) => viaAntigravity(command, 0), "test?"],
  ])("%s", (_, via, resting) => {
    expect(stored(via("set -e; npm test; echo done"))).toBe(resting);
    expect(stored(via("set -euo pipefail\nnpm run lint\nnpm test\nnpm run build"))).toBe(resting);
    expect(stored(via("(set -e; npm test; echo done)"))).toBe(resting);
    // These do not rest on it.
    expect(stored(via("set -e; npm test"))).toBe("test+");
    expect(stored(via("set -e; npm test || exit 1; echo done"))).toBe("test+");
    expect(stored(via("bash -c 'set -e; npm test; echo done'"))).toBe("test+");
    expect(stored(via("set -eo pipefail; npm test 2>&1 | tail -20"))).toBe("test+");
  });

  it("names no other kind that rests on it", () => {
    const script = "set -e\nnpm run lint\nnpm test";
    expect(viaCodex(script, 0).alsoPassedKinds).toEqual(["lint"]);
    for (const via of [viaClaudeCode, viaCursor, (line: string) => viaAntigravity(line, 0)]) {
      expect(stored(via(script))).toBe("test+");
      expect(via(script).alsoPassedKinds).toBeUndefined();
    }
  });

  it("says a failure of Cursor and Antigravity that is one both ways", () => {
    expect(stored(viaAntigravity("set -e; npm test; echo done", 1))).toBe("test-");
    expect(stored(viaAntigravity("set -e; npm run lint; npm test", 1))).toBe("test-");
  });
});

describe.each(PATHS)("the other kinds a line proves or leaves open, as %s reports it", (_, via) => {
  type Kinds = string[] | undefined;
  it.each<[command: string, code: Code, own: string, passed: Kinds, open: Kinds]>([
    ["npm run lint && npm test", 0, "test+", ["lint"], undefined],
    ["npm run lint && npm run build && npm test", 0, "test+", ["build", "lint"], undefined],
    ["npm run lint && npm test | tail -5", 0, "test?", ["lint"], undefined],
    ["npm run lint && npm test", 1, "test-", undefined, undefined],
    ["npm run lint && npm test", null, "lint?", undefined, ["test"]],
    ["npm run lint; npm test", 0, "test+", undefined, ["lint"]],
    ["npm run lint || npm test", 0, "lint?", undefined, undefined],
    ["npm test", 0, "test+", undefined, undefined],
    ["npm test && git push", 1, "error", undefined, ["test"]],
    ["npm ci && npm test", 1, "error", undefined, ["test"]],
    ["npm ci && npm test", null, "none", undefined, ["test"]],
    ["npm ci && pytest", 5, "error", undefined, undefined],
    ["mypy src; make lint", 2, "lint-", undefined, ["typecheck"]],
    ["npm test; gh pr create --fill", 127, "error", undefined, ["test"]],
  ])("%s, ended with %s", (command, code, own, passed, open) => {
    const call = via(command, code);
    expect(stored(call)).toBe(own);
    expect(call.alsoPassedKinds).toEqual(passed);
    expect(call.unresolvedKinds).toEqual(open);
    assertEmitSafe(call);
    expect(parseSessionEvent(JSON.parse(JSON.stringify(call)))).not.toBeNull();
  });
});

describe("saved state that names other kinds", () => {
  const read = (zero: unknown) => heldCheckResult(readHeldCheck({ zero }, undefined), 0);

  it.each(["npm run lint; npm test", "npm ci && npm test", "mypy src; make lint", "npm test; ./deploy.sh"])(
    "says of %s what the line itself says, whatever its end",
    (line) => {
      const saved = readHeldCheck(JSON.parse(JSON.stringify(holdCheck(line))), undefined);
      for (const end of [0, 1, 2, 127, "failed", "unknown"] as const) {
        expect(heldCheckResult(saved, end), `ended with ${end}`).toEqual(checkResult(line, end));
      }
    },
  );

  it("keeps each other kind once, in the order of the kinds", () => {
    expect(read({ kind: "test", passed: true, alsoPassed: ["lint", "build", "lint"] })).toEqual({
      kind: "test",
      passed: true,
      alsoPassed: ["build", "lint"],
    });
  });

  it.each([undefined, null, "lint", [], ["test"], ["deploy", 7], { 0: "lint" }])(
    "names nothing for %j",
    (alsoPassed) => {
      expect(read({ kind: "test", passed: true, alsoPassed })).toEqual({ kind: "test", passed: true });
    },
  );

  it("leaves the kind of the call itself out of those without a result", () => {
    expect(read({ kind: "test", passed: true, unresolved: ["test", "lint", 7, "lint"] })).toEqual({
      kind: "test",
      passed: true,
      unresolved: ["lint"],
    });
  });

  it("reads no pass from what an end other than 0 says", () => {
    const pass = { kind: "test", passed: true };
    const held = readHeldCheck({ failed: pass, unknown: pass, codes: { 2: pass } }, undefined);
    expect([1, 2, "unknown" as const].map((end) => heldCheckResult(held, end)?.passed)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    const others = readHeldCheck({ unknown: { ...pass, alsoPassed: ["lint"] } }, undefined);
    expect(heldCheckResult(others, "unknown")).toEqual({ kind: "test" });
    expect(readHeldCheck("text", "test")).toBeUndefined();
  });

  it.each([{ codes: {} }, { codes: [1] }, { codes: { 2: { kind: "test" } } }, {}])(
    "holds no check when it says nothing of one: %j",
    (check) => expect(readHeldCheck(check, undefined)).toBeUndefined(),
  );

  it("names nothing beside a failure", () => {
    expect(read({ kind: "test", passed: false, alsoPassed: ["lint"] })).toEqual({
      kind: "test",
      passed: false,
    });
  });
});

describe("the exit code of a command in Antigravity", () => {
  it.each([
    ["Command exited with code 0.\n\nCommand output:\nCommand exited with code 1.\n", "test+"],
    ["The command exited with code 1.\n\nCommand output:\nok\n", "test-"],
    ["Created At: 2026-12-01T10:00:00Z\nCompleted At: 2026-12-01T10:00:01Z\n\n\t\tThe command exited with code 0.\n", "test+"],
    ["The command failed with exit code: 2\nOutput:\n", "test-"],
    [{ output: "Command exited with code 0." }, "test+"],
  ])("is read from the head of the result: %j", (content, expected) => {
    expect(stored(viaAntigravity("npm test", null, content))).toBe(expected);
  });

  it.each([
    "Still running.\nCommand exited with code 0.",
    "Command output:\nCommand exited with code 0.\n",
    "retry: Command exited with code 0.",
    "Created At: now, Command exited with code 0.",
    "Command exited with code 0 after 3 retries",
    "The command failed with exit code: 0",
    { note: "Command exited with code 0." },
  ])("is not taken from what a command printed: %j", (content) => {
    expect(stored(viaAntigravity("npm test", null, content))).toBe("test?");
  });
});

describe("a long result of a command in Antigravity", () => {
  it("is read without going over its blank lines again and again", () => {
    const began = performance.now();
    viaAntigravity("npm test", null, `Created At: 1${"\n \n".repeat(100_000)}`);
    expect(performance.now() - began).toBeLessThan(2_000);
  });
});

describe("the shell that Codex starts a command with", () => {
  const LINE = "npm test &> out.txt";
  const requested = (args: object) => {
    const state = initialCodexFileState();
    let offset = 0;
    const read = (type: string, payload: object): SessionEvent[] =>
      parseRolloutLine(JSON.stringify({ timestamp: AT, type, payload }), (offset += 100), "rollout", state);
    read("session_meta", { id: SESSION, cwd: "/tmp/repo", cli_version: "0.180.0" });
    read("response_item", { type: "function_call", name: "exec_command", call_id: "c", arguments: JSON.stringify(args) });
    return stored(
      onlyCall(
        read("response_item", {
          type: "function_call_output",
          call_id: "c",
          output: "Process exited with code 0\nOutput:\n",
        }),
      ),
    );
  };
  const finished = (...command: string[]) => {
    const state = initialCodexFileState();
    const read = (type: string, payload: object, offset: number): SessionEvent[] =>
      parseRolloutLine(JSON.stringify({ timestamp: AT, type, payload }), offset, "rollout", state);
    read("session_meta", { id: SESSION, cwd: "/tmp/repo", cli_version: "0.180.0" }, 0);
    const item = { type: "CommandExecution", id: "exec-1", command, exit_code: 0 };
    return stored(onlyCall(read("event_msg", { type: "item_completed", item }, 100)));
  };

  it("is read the way that shell reads the line", () => {
    // Another `sh` than bash starts the tests in the background, and ends with 0.
    expect(requested({ cmd: LINE, shell: "/bin/sh" })).toBe("ok");
    expect(requested({ cmd: LINE, shell: "/bin/bash" })).toBe("test+");
    expect(requested({ cmd: LINE })).toBe("test+");
    expect(finished("/bin/sh", "-c", LINE)).toBe("ok");
    expect(finished("/bin/zsh", "-lc", LINE)).toBe("test+");
    expect(finished("/bin/sh", "-c", "npm test")).toBe("test+");
  });

  it("is a shell", () => {
    expect(finished("python3", "-c", "npm test")).toBe("ok");
  });
});

describe("a script of Codex that runs several commands", () => {
  it("stores each command with what its own exit code proves", () => {
    const state = initialCodexFileState();
    let offset = 0;
    const read = (type: string, payload: object): SessionEvent[] =>
      parseRolloutLine(JSON.stringify({ timestamp: AT, type, payload }), (offset += 100), "rollout", state);
    read("session_meta", { id: SESSION, cwd: "/tmp/repo", cli_version: "0.180.0" });
    read("response_item", { type: "custom_tool_call", name: "exec", call_id: "s", input: "Promise.all" });
    const ran = [
      ["npm run lint && npm test", 1],
      ["npm test | tail -5", 0],
      ["npm run build", 0],
      ["npm ci && npm test", 1],
    ].flatMap(([command, exit_code], index) =>
      read("event_msg", {
        type: "item_completed",
        item: { type: "CommandExecution", id: `exec-${index}`, command: ["/bin/bash", "-lc", command], exit_code },
      }),
    );
    // The script itself says `Script completed` whatever its commands did, and is no call.
    const script = read("response_item", {
      type: "custom_tool_call_output",
      call_id: "s",
      output: [{ type: "input_text", text: "Script completed\nWall time 1.0 seconds\nOutput:\n" }],
    });
    expect(script).toEqual([]);
    expect(ran.map((call) => stored(call as ToolCallEvent))).toEqual(["test-", "test?", "build+", "error"]);
  });
});

describe("a held call of an older build, which says only what kind of check it is", () => {
  it.each([
    // It may have been `npm test | tail`, of which 0 proves nothing.
    [0, "test?"],
    [1, "test-"],
  ] as const)("says no pass in Antigravity when it ends with %s", async (code, expected) => {
    const { rehydratePendingToolCalls } = await import("../src/antigravity-tailer.ts");
    const state = initialAntigravityFileState();
    state.startEmitted = true;
    state.pendingToolCalls = rehydratePendingToolCalls([
      { plannerOffset: 1, callIndex: 0, batchSize: 1, at: AT, rawTool: "run_command", toolName: "Bash", verificationKind: "test" },
    ]);
    state.callResults = [{ at: AT, statusErrored: false, commandEnd: code }];
    expect(stored(onlyCall(settleAntigravityCalls(SESSION, state)))).toBe(expected);
  });
});

describe("a check in Codex that can only end without a result", () => {
  it("still keeps back an edit made while it runs", () => {
    const state = initialCodexFileState();
    const read = (type: string, second: number, payload: object): SessionEvent[] =>
      parseRolloutLine(
        JSON.stringify({ timestamp: `2026-12-01T10:00:0${second}.000Z`, type, payload }),
        second * 100,
        "rollout",
        state,
      );
    read("session_meta", 0, { id: SESSION, cwd: "/tmp/repo", cli_version: "0.180.0" });
    read("response_item", 1, {
      type: "function_call",
      name: "exec_command",
      call_id: "c",
      arguments: JSON.stringify({ cmd: "npm test | tail -5" }),
    });
    read("event_msg", 2, {
      type: "patch_apply_end",
      call_id: "p",
      success: true,
      changes: { "/tmp/repo/a.ts": { type: "add", content: "a" } },
    });
    expect(state.waitingCalls).toHaveLength(1);
    read("response_item", 3, {
      type: "function_call_output",
      call_id: "c",
      output: "Process exited with code 0\nOutput:\n",
    });
    expect(state.waitingCalls).toHaveLength(0);
    expect(state.receipt).toMatchObject({ editCalls: 1, verificationRunsTotal: 1, verificationRunsPassed: 0 });
  });
});
