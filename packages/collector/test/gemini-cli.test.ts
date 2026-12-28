import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CAPABILITY_REGISTRY, isCountedOnce, usageCounts, type SessionEvent } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAnyHookInput } from "../src/adapters/detect.ts";
import {
  isGeminiCliHookPayload,
  mapGeminiToolName,
  parseGeminiCliHook,
  readGeminiSessionTokens,
} from "../src/adapters/gemini-cli.ts";
import { assertEmitSafe } from "../src/emit.ts";
import { mergeGeminiHooks } from "../src/install.ts";
import { durableNodePath } from "../src/node-path.ts";
import { toSessionEnd, toSessionStart, toSessionTokens, toToolCall } from "../src/hooks.ts";

const BIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "bin");

function expectKind<K extends SessionEvent["kind"]>(
  event: SessionEvent | undefined,
  kind: K,
): Extract<SessionEvent, { kind: K }> {
  expect(event).toBeDefined();
  expect(event!.kind).toBe(kind);
  return event as Extract<SessionEvent, { kind: K }>;
}

describe("Google Gemini CLI hook adapter", () => {
  let sandbox: string;
  let projectDir: string;
  let chatsDir: string;
  const savedEnv = {
    dir: process.env.SEORAK_DIR,
    momentum: process.env.SEORAK_MOMENTUM,
  };

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "seorak-gemini-test-"));
    projectDir = join(sandbox, "gemini-app");
    chatsDir = join(sandbox, ".gemini", "tmp", "hash123", "chats");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(chatsDir, { recursive: true });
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

  it("takes a tool of an MCP server for one, whose name Gemini CLI writes with one underscore", () => {
    expect(mapGeminiToolName("mcp_acmecorp_internal_deploy")).toBe("mcp");
    expect(mapGeminiToolName("mcp__acmecorp_internal__deploy")).toBe("mcp");
    expect(mapGeminiToolName("mcpdeploy")).toBe("other");
  });

  it("distinguishes Gemini CLI payloads from Claude Code payloads", () => {
    expect(
      isGeminiCliHookPayload({
        session_id: "gem-sess-1",
        project_dir: projectDir,
        hook_event_name: "SessionStart",
      }),
    ).toBe(true);

    expect(
      isGeminiCliHookPayload({
        session_id: "gem-sess-1",
        cwd: projectDir,
        hook_event_name: "AfterTool",
        tool_name: "run_shell_command",
      }),
    ).toBe(true);

    // Bare Claude Code SessionStart stays on Claude Code adapter.
    const claudeInput = parseAnyHookInput({
      session_id: "claude-sess-1",
      cwd: projectDir,
      hook_event_name: "SessionStart",
    });
    expect(claudeInput?.agent).toBeUndefined();
    expect(claudeInput?.stdoutJsonAck).toBeUndefined();
  });

  it("maps SessionStart, AfterTool, and cumulative chat session tokens cleanly", () => {
    const chatFile = join(chatsDir, "session-2026-12-01-gem1.json");
    writeFileSync(
      chatFile,
      JSON.stringify({
        sessionId: "gem-sess-1",
        messages: [
          { type: "user", content: "implement feature" },
          {
            type: "gemini",
            model: "models/gemini-2.5-pro",
            tokens: { input: 1500, output: 420, cached: 900, thoughts: 80 },
          },
          {
            type: "gemini",
            model: "gemini-2.5-flash",
            tokens: { input: 300, output: 110, cached: 100 },
          },
        ],
      }),
      "utf8",
    );

    const extracted = readGeminiSessionTokens(chatFile);
    expect(extracted).toEqual([
      {
        model: "gemini-2.5-flash",
        inputTokens: 200,
        outputTokens: 110,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
      },
      {
        model: "gemini-2.5-pro",
        inputTokens: 600,
        outputTokens: 500,
        cacheReadTokens: 900,
        cacheWriteTokens: 0,
      },
    ]);

    const startInput = parseAnyHookInput({
      session_id: "gem-sess-1",
      project_dir: projectDir,
      hook_event_name: "SessionStart",
      gemini_version: "0.9.4",
    });
    expect(startInput?.stdoutJsonAck).toBe(true);
    const startEvent = expectKind(toSessionStart(startInput!), "session.start");
    expect(startEvent.agent).toBe("gemini-cli");
    expect(startEvent.agentVersion).toBe("0.9.4");
    expect(startEvent.capabilities).toEqual(CAPABILITY_REGISTRY["gemini-cli"]);
    expect(() => assertEmitSafe(startEvent)).not.toThrow();

    const shellInput = parseGeminiCliHook({
      session_id: "gem-sess-1",
      project_dir: projectDir,
      transcript_path: chatFile,
      hook_event_name: "AfterTool",
      tool_name: "run_shell_command",
      tool_input: { command: "npm run build" },
      tool_response: {
        llmContent: "<untrusted_context>\nOutput: built\nProcess Group PGID: 4242\n</untrusted_context>",
        returnDisplay: "built",
      },
    });
    expect(shellInput?.stdoutJsonAck).toBe(true);
    const shellCall = expectKind(toToolCall(shellInput!), "tool.call");
    expect(shellCall.toolName).toBe("Bash");
    expect(shellCall.errored).toBe(false);
    expect(shellCall.verificationKind).toBe("build");
    expect(shellCall.verificationPassed).toBe(true);
    expect(shellCall.costUsd).toBe(0);

    const tokensEvent = toSessionTokens(shellInput!);
    expect(tokensEvent).toBeDefined();
    expect(tokensEvent!.models).toHaveLength(2);
    expect(parseSessionEvent(tokensEvent)).not.toBeNull();
    expect(() => assertEmitSafe(tokensEvent!)).not.toThrow();

    const failedEditInput = parseGeminiCliHook({
      session_id: "gem-sess-1",
      project_dir: projectDir,
      hook_event_name: "AfterTool",
      tool_name: "replace",
      tool_input: {
        file_path: join(projectDir, "src", "index.ts"),
        old_string: "a",
        new_string: "b\nc",
      },
      tool_response: { error: { message: "target not found" } },
    });
    const failedEditCall = expectKind(toToolCall(failedEditInput!), "tool.call");
    expect(failedEditCall.toolName).toBe("Edit");
    expect(failedEditCall.errored).toBe(true);
    expect(failedEditCall.linesAdded).toBeUndefined();

    const okEditInput = parseGeminiCliHook({
      session_id: "gem-sess-1",
      project_dir: projectDir,
      hook_event_name: "AfterTool",
      tool_name: "edit_file",
      tool_input: {
        file_path: join(projectDir, "src", "index.ts"),
        old_string: "const x = 1;",
        new_string: "const x = 2;\nconst y = 3;",
      },
      tool_response: { llmContent: "updated" },
    });
    const okEditCall = expectKind(toToolCall(okEditInput!), "tool.call");
    expect(okEditCall.toolName).toBe("Edit");
    expect(okEditCall.errored).toBe(false);
    expect(okEditCall.linesAdded).toBe(2);
    expect(okEditCall.linesRemoved).toBe(1);
    expect(okEditCall.fileId).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(okEditCall)).not.toContain("index.ts");

    const endInput = parseGeminiCliHook({
      session_id: "gem-sess-1",
      project_dir: projectDir,
      transcript_path: chatFile,
      hook_event_name: "SessionEnd",
      reason: "exit",
    });
    const endEvent = expectKind(toSessionEnd(endInput!), "session.end");
    expect(endEvent.reason).toBe("prompt_input_exit");
    expect(() => assertEmitSafe(endEvent)).not.toThrow();
  });

  describe("the end of a shell command", () => {
    const wrapped = (text: string) => `<untrusted_context>\n${text}\n</untrusted_context>`;
    const pgid = "Process Group PGID: 4242";
    const call = (toolResponse: Record<string, unknown>, command = "npm test") => {
      const event = expectKind(
        toToolCall(
          parseAnyHookInput({
            session_id: "gem-shell-1",
            cwd: projectDir,
            hook_event_name: "AfterTool",
            tool_name: "run_shell_command",
            tool_input: { command },
            tool_response: toolResponse,
          })!,
        ),
        "tool.call",
      );
      expect(JSON.stringify(event)).not.toContain("INVENTED");
      return {
        kind: event.verificationKind,
        passed: event.verificationPassed,
        errored: event.errored,
      };
    };
    const passed = { kind: "test", passed: true, errored: false };
    const failed = { kind: "test", passed: false, errored: true };
    const noResult = { kind: "test", passed: undefined, errored: undefined };

    // The text Gemini CLI writes for the model, by version. `returnDisplay` is the output alone.
    it.each([
      ["0.74: 0 has no line of its own", wrapped(`Output: 12 ok\n${pgid}`), "12 ok", passed],
      ["0.74: no output", wrapped(`Output: (empty)\n${pgid}`), "", passed],
      ["0.74: exit code 1", wrapped(`Output: INVENTED\nExit Code: 1\n${pgid}`), "INVENTED", failed],
      [
        "0.74: exit code 1 without output",
        wrapped(`Output: (empty)\nExit Code: 1\n${pgid}`),
        "Command exited with code: 1",
        failed,
      ],
      [
        "0.74: exit code 1 in an interactive session",
        wrapped(`Output: 1 bad\nExit Code: 1\n${pgid}`),
        [[{ text: "1 bad   " }], [{ text: "        " }]],
        failed,
      ],
      ["0.67: a remote source", `<untrusted_context source="shell_remote">\nOutput: ok\n${pgid}\n</untrusted_context>`, "ok", passed],
      ["0.35: no wrapper", `Output: 12 ok\n${pgid}`, "12 ok", passed],
      ["0.35: exit code 1", `Output: 1 bad\nExit Code: 1\n${pgid}`, "1 bad", failed],
      [
        "0.26: every line, always",
        `Command: npm test\nDirectory: (root)\nOutput: 12 ok\nError: (none)\nExit Code: 0\nSignal: (none)\nBackground PIDs: (none)\n${pgid}`,
        "12 ok",
        passed,
      ],
      [
        "0.26: exit code 1",
        `Command: npm test\nDirectory: (root)\nOutput: 1 bad\nError: (none)\nExit Code: 1\nSignal: 0\nBackground PIDs: (none)\n${pgid}`,
        "1 bad",
        failed,
      ],
      ["the shell was killed", wrapped(`Output: 3 ok\nSignal: 9\n${pgid}`), "3 ok", noResult],
      [
        "0.26: killed, beside an exit code of 0",
        `Command: npm test\nDirectory: (root)\nOutput: 3 ok\nError: (none)\nExit Code: 0\nSignal: 9\nBackground PIDs: (none)\n${pgid}`,
        "3 ok",
        noResult,
      ],
      [
        "moved to the background",
        wrapped("Command moved to background (PID: 77). Output hidden. Press Ctrl+B to view."),
        "Command moved to background (PID: 77). Output hidden. Press Ctrl+B to view.",
        noResult,
      ],
      [
        "cancelled",
        wrapped("Command was cancelled by user before it could complete. Below is the output before it was cancelled:\n12 ok"),
        "Command cancelled by user.",
        noResult,
      ],
      [
        "too long without output",
        wrapped(
          "Command was automatically cancelled because it exceeded the timeout of 5.0 minutes without output. There was no output before it was cancelled.",
        ),
        "Command was automatically cancelled",
        noResult,
      ],
      ["a summary in place of the lines", wrapped("All 12 tests pass."), "12 ok", noResult],
      ["an unknown text", "12 ok", "12 ok", noResult],
      [
        "a passing command that prints the line itself",
        wrapped(`Output: ok\nExit Code: 1\n${pgid}`),
        "ok\nExit Code: 1",
        passed,
      ],
      [
        "the same in an interactive session",
        wrapped(`Output: ok\nExit Code: 1\n${pgid}`),
        [[{ text: "ok     " }], [{ text: "Exit Code: 1" }]],
        passed,
      ],
      ["text in parts", [{ text: wrapped(`Output: 1 bad\nExit Code: 1\n${pgid}`) }], "1 bad", failed],
      ["started in the background", wrapped("Command is running in background. PID: 77. Initial output:\n12 ok"), "12 ok", noResult],
      [
        "a failing command that prints the lines of a pass",
        wrapped(`Output: ok\n${pgid}\nExit Code: 1\n${pgid}`),
        `ok\n${pgid}`,
        failed,
      ],
    ])("%s", (_name, llmContent, returnDisplay, expected) => {
      expect(call({ llmContent, returnDisplay })).toEqual(expected);
    });

    it("no check ran when the shell could not start or the command was refused", () => {
      expect(
        call({
          llmContent: wrapped("Output: (empty)\nError: spawn /usr/bin/bash ENOENT\nExit Code: 1"),
          returnDisplay: "Command failed",
          error: { message: "spawn /usr/bin/bash ENOENT", type: "shell_execute_error" },
        }),
      ).toEqual({ kind: undefined, passed: undefined, errored: true });
      expect(
        call({ llmContent: "Command injection detected: command substitution syntax" }).kind,
      ).toBeUndefined();
      expect(
        call({ llmContent: "Command was cancelled by user before it could start." }).kind,
      ).toBeUndefined();
    });

    it("a failing command that is no check keeps its error", () => {
      expect(
        call(
          { llmContent: wrapped(`Output: (empty)\nExit Code: 1\n${pgid}`), returnDisplay: "" },
          "grep -r eslint src",
        ),
      ).toEqual({ kind: undefined, passed: undefined, errored: true });
    });
  });

  it.skipIf(process.platform === "win32")(
    "a hook whose Node is gone ends with 1, because Gemini CLI refuses the prompt for 127",
    () => {
      const bound = mergeGeminiHooks({}, BIN_DIR).settings.hooks as Record<
        string,
        { hooks: { command: string }[] }[]
      >;
      for (const [event, groups] of Object.entries(bound)) {
        const command = groups[0]!.hooks[0]!.command.replace(durableNodePath(), "/gone/node");
        expect(command).toContain("/gone/node");
        expect(spawnSync(command, { shell: true }).status, event).toBe(1);
      }
    },
  );

  it("stores the wait for a permission and its end from the events setup binds, never their text", () => {
    const bound = mergeGeminiHooks({}, BIN_DIR).settings.hooks as Record<
      string,
      { hooks: { command: string }[] }[]
    >;
    const env = {
      ...process.env,
      SEORAK_DIR: sandbox,
      SEORAK_CONTROL_DIR: join(sandbox, "control"),
      SEORAK_MOMENTUM: "0",
    };
    const send = (event: string, fields: Record<string, unknown>) => {
      const command = bound[event]?.[0]?.hooks[0]?.command;
      expect(command, `${event} is not bound`).toBeDefined();
      const result = spawnSync(command!, {
        shell: true,
        input: JSON.stringify({
          session_id: "gem-wait-1",
          cwd: projectDir,
          hook_event_name: event,
          ...fields,
        }),
        encoding: "utf8",
        env,
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("{}\n");
    };
    send("SessionStart", { source: "startup" });
    send("BeforeAgent", { prompt: "INVENTED prompt" });
    send("Notification", {
      notification_type: "ToolPermission",
      message: "INVENTED message",
      details: { type: "exec", command: "INVENTED command", rootCommand: "INVENTED" },
    });
    send("Notification", { notification_type: "SomethingNew", message: "INVENTED message" });
    send("BeforeAgent", { prompt: "INVENTED prompt" });

    const log = readFileSync(join(sandbox, "events.jsonl"), "utf8");
    expect(log).not.toContain("INVENTED");
    const events = log.trim().split("\n").map((line) => JSON.parse(line) as SessionEvent);
    expect(
      events.map((event) =>
        event.kind === "session.notification" ? event.notificationType : event.kind,
      ),
    ).toEqual([
      "session.start",
      "session.prompt",
      "permission_prompt",
      "other",
      "session.prompt",
    ]);
  });

  /** A chat file as Gemini CLI writes it: what the session is, then a row for every change. */
  function writeChat(path: string, rows: object[]): string {
    mkdirSync(dirname(path), { recursive: true });
    const about = { sessionId: "gem-sess-1", projectHash: "hash123", kind: "main" };
    writeFileSync(path, [about, ...rows].map((row) => `${JSON.stringify(row)}\n`).join(""), "utf8");
    return path;
  }
  /** The rows of one reply that calls a tool: as it arrived, with its call, with the result. */
  function replyRows(id: string, tokens: object, model = "gemini-2.5-pro"): object[] {
    const row = { id, type: "gemini", content: "", tokens, model };
    const call = { id: `call-${id}`, name: "run_shell_command", status: "scheduled" };
    return [row, { ...row, toolCalls: [call] }, { ...row, toolCalls: [{ ...call, status: "success" }] }];
  }
  const reply = { input: 20_000, output: 100, cached: 15_000, thoughts: 40, tool: 0, total: 20_140 };
  const pro = (inputTokens: number, outputTokens: number, cacheReadTokens: number) => [
    { model: "gemini-2.5-pro", inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0 },
  ];

  it("counts a reply once, however often the chat file holds it", () => {
    const chatFile = writeChat(join(chatsDir, "session-2026-12-01T10-00-gem-sess.jsonl"), [
      { id: "u1", type: "user", content: "go" },
      ...replyRows("r1", reply),
      { $set: { lastUpdated: "2026-12-01T10:00:09.000Z" } },
      ...replyRows("r2", { ...reply, input: 21_000, cached: 20_000 }),
    ]);

    expect(readGeminiSessionTokens(chatFile)).toEqual(pro(6_000, 280, 35_000));
  });

  it("reads the cached part out of the prompt, and thinking and tool results into what bills them", () => {
    const chatFile = writeChat(join(chatsDir, "session-2026-12-01T10-00-gem-sess.jsonl"), [
      { id: "r1", type: "gemini", model: "gemini-2.5-pro", tokens: { ...reply, tool: 30 } },
      // A cached part above the prompt is no reason for tokens below zero.
      { id: "r2", type: "gemini", model: "gemini-2.5-pro", tokens: { input: 10, output: 1, cached: 12 } },
    ]);

    expect(readGeminiSessionTokens(chatFile)).toEqual(pro(5_030, 141, 15_012));
  });

  it("keeps a reply's tokens when a later row of it has none, and when the talk was rewound", () => {
    const chatFile = writeChat(join(chatsDir, "session-2026-12-01T10-00-gem-sess.jsonl"), [
      { id: "r1", type: "gemini", model: "gemini-2.5-pro", tokens: reply },
      { id: "r1", type: "gemini", model: "gemini-2.5-pro", tokens: null },
      { id: "r2", type: "gemini", model: "gemini-2.5-pro", tokens: reply },
      { $rewindTo: "r2" },
    ]);

    expect(readGeminiSessionTokens(chatFile)).toEqual(pro(10_000, 280, 30_000));
  });

  it("adds what a session's subagents used, from their own chat files", () => {
    const chatFile = writeChat(
      join(chatsDir, "session-2026-12-01T10-00-gem-sess.jsonl"),
      replyRows("r1", reply),
    );
    writeChat(join(chatsDir, "gem-sess-1", "agent-a.jsonl"), [
      ...replyRows("a1", { ...reply, input: 16_000 }),
      ...replyRows("a2", { ...reply, input: 17_000 }),
    ]);
    writeChat(
      join(chatsDir, "gem-sess-1", "agent-b.jsonl"),
      replyRows("b1", { input: 700, output: 60, cached: 0, thoughts: 5 }, "gemini-2.5-flash"),
    );
    writeChat(join(chatsDir, "gem-sess-2", "agent-c.jsonl"), replyRows("c1", reply));

    const input = parseGeminiCliHook({
      session_id: "gem-sess-1",
      transcript_path: chatFile,
      hook_event_name: "AfterTool",
      tool_name: "run_shell_command",
      tool_input: { command: "ls" },
    });
    expect(input?.sessionTokens).toEqual([
      { model: "gemini-2.5-flash", inputTokens: 700, outputTokens: 65, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ...pro(8_000, 420, 45_000),
    ]);
    expect(
      parseGeminiCliHook({
        session_id: "gem-sess-1",
        transcript_path: chatFile,
        hook_event_name: "SessionEnd",
        reason: "exit",
      })?.sessionTokens,
    ).toEqual(input?.sessionTokens);
  });

  it("reports nothing rather than a part when a subagent's chat file is too large to read", () => {
    const chatFile = writeChat(
      join(chatsDir, "session-2026-12-01T10-00-gem-sess.jsonl"),
      replyRows("r1", reply),
    );
    const subagentFile = writeChat(join(chatsDir, "gem-sess-1", "agent-a.jsonl"), replyRows("a1", reply));
    truncateSync(subagentFile, 33 * 1024 * 1024);

    expect(readGeminiSessionTokens(chatFile, "gem-sess-1")).toBeUndefined();
    expect(readGeminiSessionTokens(chatFile)).toEqual(pro(5_000, 140, 15_000));
  });

  it.each([
    ["empty", ""],
    ["cut off in its first row", '{"sessionId":"gem-sess-1","kind":"subag'],
  ])("goes on counting beside a subagent's chat file that is %s and holds no reply", (_how, text) => {
    const chatFile = writeChat(
      join(chatsDir, "session-2026-12-01T10-00-gem-sess.jsonl"),
      replyRows("r1", reply),
    );
    const subagentFile = writeChat(join(chatsDir, "gem-sess-1", "agent-a.jsonl"), []);
    writeFileSync(subagentFile, text, "utf8");

    expect(readGeminiSessionTokens(chatFile, "gem-sess-1")).toEqual(pro(5_000, 140, 15_000));
  });

  it("finds the folder of a session whose id Gemini CLI has to change for a file name", () => {
    const chatFile = writeChat(
      join(chatsDir, "session-2026-12-01T10-00-team.a_1.jsonl"),
      replyRows("r1", reply),
    );
    writeChat(join(chatsDir, "team_a_1", "agent-a.jsonl"), replyRows("a1", reply));

    expect(readGeminiSessionTokens(chatFile, "team.a:1")).toEqual(pro(10_000, 280, 30_000));
  });

  // Root reads a folder whatever its mode says.
  it.skipIf(process.getuid?.() === 0)("reports nothing when the subagents' folder cannot be read", () => {
    const chatFile = writeChat(
      join(chatsDir, "session-2026-12-01T10-00-gem-sess.jsonl"),
      replyRows("r1", reply),
    );
    const folder = join(chatsDir, "gem-sess-1");
    writeChat(join(folder, "agent-a.jsonl"), replyRows("a1", reply));
    chmodSync(folder, 0o000);
    try {
      expect(readGeminiSessionTokens(chatFile, "gem-sess-1")).toBeUndefined();
    } finally {
      chmodSync(folder, 0o755);
    }
  });

  it("reads a chat file that is being written up to its last whole row", () => {
    const chatFile = writeChat(join(chatsDir, "session-2026-12-01T10-00-gem-sess.jsonl"), [
      { id: "r1", type: "gemini", model: "gemini-2.5-pro", tokens: reply },
    ]);
    const next = JSON.stringify({ id: "r2", type: "gemini", model: "gemini-2.5-pro", tokens: reply });
    appendFileSync(chatFile, next.slice(0, 60));
    expect(readGeminiSessionTokens(chatFile)).toEqual(pro(5_000, 140, 15_000));

    appendFileSync(chatFile, `${next.slice(60)}\n`);
    expect(readGeminiSessionTokens(chatFile)).toEqual(pro(10_000, 280, 30_000));
  });

  it.each([
    ["empty", ""],
    ["cut off in its only row", '{"sessionId":"gem-sess-1","messages":[{"id":"r1"'],
  ])("reports nothing rather than the subagents alone when the session's file is %s", (_how, text) => {
    const chatFile = join(chatsDir, "session-2026-12-01T10-00-gem-sess.json");
    writeFileSync(chatFile, text, "utf8");
    writeChat(join(chatsDir, "gem-sess-1", "agent-a.jsonl"), replyRows("a1", reply));

    expect(readGeminiSessionTokens(chatFile, "gem-sess-1")).toBeUndefined();
  });

  it("counts a reply once when a second chat file of the session holds a copy of it", () => {
    const chatFile = writeChat(
      join(chatsDir, "session-2026-12-01T10-00-gem-sess.jsonl"),
      replyRows("r1", reply),
    );
    writeChat(join(chatsDir, "gem-sess-1", "agent-a.jsonl"), [
      ...replyRows("r1", reply),
      ...replyRows("a1", reply),
    ]);

    expect(readGeminiSessionTokens(chatFile, "gem-sess-1")).toEqual(pro(10_000, 280, 30_000));
  });

  it("marks a total as one that counts each reply once", () => {
    const chatFile = writeChat(
      join(chatsDir, "session-2026-12-01T10-00-gem-sess.jsonl"),
      replyRows("r1", reply),
    );
    const input = parseGeminiCliHook({
      session_id: "gem-sess-1",
      transcript_path: chatFile,
      hook_event_name: "AfterTool",
      tool_name: "run_shell_command",
    });

    const total = expectKind(toSessionTokens(input!), "session.tokens");
    expect(usageCounts("gemini-cli", total.kind, total.eventId)).toBe(true);
    expect(isCountedOnce(total.eventId)).toBe(true);
    expect(parseSessionEvent(total)).not.toBeNull();
    // Its calls carry no usage, so their ids say nothing about any.
    expect(isCountedOnce(toToolCall(input!)!.eventId)).toBe(false);
  });

  it("stamps a total with the time it was read at, however long its hook waits to store it", () => {
    const chatFile = writeChat(
      join(chatsDir, "session-2026-12-01T10-00-gem-sess.jsonl"),
      replyRows("r1", reply),
    );
    const payload = {
      session_id: "gem-sess-1",
      transcript_path: chatFile,
      hook_event_name: "AfterTool",
      tool_name: "read_file",
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const waits = parseGeminiCliHook(payload)!;
      vi.advanceTimersByTime(1000);
      writeChat(join(chatsDir, "gem-sess-1", "agent-a.jsonl"), replyRows("a1", reply));
      const end = parseGeminiCliHook({ ...payload, hook_event_name: "SessionEnd" })!;
      vi.advanceTimersByTime(1000);
      const stored = [toSessionTokens(end)!, toSessionTokens(waits)!];
      const inOrder = stored.sort((a, b) => a.at.localeCompare(b.at));
      expect(inOrder.map(({ models }) => models[0]!.outputTokens)).toEqual([140, 280]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes {} JSON to stdout on every Gemini CLI hook binary exit path", () => {
    const chatFile = join(chatsDir, "session-e2e.json");
    writeFileSync(
      chatFile,
      JSON.stringify({
        messages: [
          {
            type: "gemini",
            model: "gemini-2.5-pro",
            tokens: { input: 500, output: 120, cached: 200 },
          },
        ],
      }),
      "utf8",
    );

    const env = {
      ...process.env,
      SEORAK_DIR: sandbox,
      SEORAK_CONTROL_DIR: join(sandbox, "control"),
      SEORAK_MOMENTUM: "0",
    };

    const startRes = spawnSync(
      process.execPath,
      [join(BIN_DIR, "hook-session-start.mjs"), "--seorak-agent=gemini-cli"],
      {
        input: JSON.stringify({
          session_id: "gem-e2e-1",
          cwd: projectDir,
          hook_event_name: "SessionStart",
        }),
        encoding: "utf8",
        env,
      },
    );
    expect(startRes.status).toBe(0);
    expect(startRes.stdout).toBe("{}\n");

    const toolRes = spawnSync(
      process.execPath,
      [join(BIN_DIR, "hook-tool-use.mjs"), "--seorak-agent=gemini-cli"],
      {
        input: JSON.stringify({
          session_id: "gem-e2e-1",
          project_dir: projectDir,
          transcript_path: chatFile,
          hook_event_name: "AfterTool",
          tool_name: "read_file",
          tool_input: { path: "README.md" },
          tool_response: { llmContent: "ok" },
        }),
        encoding: "utf8",
        env,
      },
    );
    expect(toolRes.status).toBe(0);
    expect(toolRes.stdout).toBe("{}\n");

    const endRes = spawnSync(
      process.execPath,
      [join(BIN_DIR, "hook-session-end.mjs"), "--seorak-agent=gemini-cli"],
      {
        input: JSON.stringify({
          session_id: "gem-e2e-1",
          project_dir: projectDir,
          transcript_path: chatFile,
          hook_event_name: "SessionEnd",
          reason: "logout",
        }),
        encoding: "utf8",
        env,
      },
    );
    expect(endRes.status).toBe(0);
    expect(endRes.stdout).toBe("{}\n");

    const eventsPath = join(sandbox, "events.jsonl");
    expect(existsSync(eventsPath)).toBe(true);
    const events = readFileSync(eventsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as SessionEvent);
    expect(events.map((e) => e.kind)).toEqual([
      "session.start",
      "tool.call",
      "session.tokens",
      "session.end",
      "session.tokens",
      "session.integrity",
    ]);
  });
});
