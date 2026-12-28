import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { SessionEvent } from "@seorak/types";
import { afterEach, describe, expect, it } from "vitest";
import { readCaptureFailure } from "../src/capture-failure.ts";
import {
  acquireCollectorLifecycleLock,
  activateCollectorState,
  beginCollectorPurge,
  claimCollectorState,
  hookCaptureLeaseStatus,
  purgeCollectorStateDirectory,
  resolveCollectorLifecyclePaths,
} from "../src/collector-lifecycle.ts";
import { withEventLogLock } from "../src/event-log.ts";
import { openLocalHistory } from "../src/local-store/schema.ts";
import { resolveEventLogPathContext } from "../src/paths.ts";

const collectorRoot = new URL("..", import.meta.url);
const sandboxes: string[] = [];

function hookControlDir(sandbox: string): string {
  const control = `${sandbox}-control`;
  if (!sandboxes.includes(control)) sandboxes.push(control);
  return control;
}

function runHook(bin: string, input: string | object): string {
  const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-dispatch-"));
  sandboxes.push(sandbox);
  const control = hookControlDir(sandbox);
  execFileSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--no-warnings=ExperimentalWarning",
      new URL(`./bin/${bin}`, collectorRoot).pathname,
    ],
    {
      input: typeof input === "string" ? input : JSON.stringify(input),
      env: {
        ...process.env,
        SEORAK_DIR: sandbox,
        SEORAK_CONTROL_DIR: control,
        SEORAK_MOMENTUM: "0",
      },
    },
  );
  return sandbox;
}

function executeHook(
  sandbox: string,
  bin: string,
  input: string | object,
  extraEnv: NodeJS.ProcessEnv = {},
): void {
  const control = extraEnv.SEORAK_CONTROL_DIR ?? hookControlDir(sandbox);
  execFileSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--no-warnings=ExperimentalWarning",
      new URL(`./bin/${bin}`, collectorRoot).pathname,
    ],
    {
      input: typeof input === "string" ? input : JSON.stringify(input),
      env: {
        ...process.env,
        SEORAK_DIR: sandbox,
        SEORAK_CONTROL_DIR: control,
        SEORAK_MOMENTUM: "0",
        ...extraEnv,
      },
    },
  );
}

/** A promised payload keeps the hook waiting for its input until it resolves. */
function executeHookAsync(
  sandbox: string,
  bin: string,
  input: string | object | Promise<string>,
): Promise<void> {
  const control = hookControlDir(sandbox);
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings=ExperimentalWarning",
        new URL(`./bin/${bin}`, collectorRoot).pathname,
      ],
      {
        env: {
          ...process.env,
          SEORAK_DIR: sandbox,
          SEORAK_CONTROL_DIR: control,
          SEORAK_MOMENTUM: "0",
        },
        stdio: ["pipe", "ignore", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-2_000);
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`hook exited ${String(code)}: ${stderr}`));
    });
    if (input instanceof Promise) {
      void input.then((payload) => child.stdin.end(payload));
    } else {
      child.stdin.end(
        typeof input === "string" ? input : JSON.stringify(input),
      );
    }
  });
}

afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

describe("installed hook dispatch", () => {
  it("emits a valid Claude SessionStart under Claude authority", () => {
    const sandbox = runHook("hook-session-start.mjs", {
      hook_event_name: "SessionStart",
      session_id: "session-1",
      cwd: "/tmp/seorak-hook-non-repo",
      source: "startup",
    });
    const events = readFileSync(join(sandbox, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "session.start",
      sessionId: "session-1",
      agent: "claude-code",
    });
  });

  it("emits how each Claude turn ended from Stop and StopFailure, and nothing about why", () => {
    for (const [payload, outcome] of [
      [{ hook_event_name: "Stop", session_id: "session-1", stop_hook_active: false }, "completed"],
      [{
        hook_event_name: "StopFailure",
        session_id: "session-1",
        error: "rate_limit",
        error_details: "SENTINEL_ERROR_DETAILS",
        last_assistant_message: "SENTINEL_LAST_MESSAGE",
      }, "failed"],
    ] as const) {
      const sandbox = runHook("hook-turn-end.mjs", payload);
      const log = readFileSync(join(sandbox, "events.jsonl"), "utf8");
      expect(log).not.toContain("SENTINEL");
      expect(log).not.toContain("rate_limit");
      const events = log.trim().split("\n").map((line) => JSON.parse(line));
      expect(events).toHaveLength(1);
      expect(Object.keys(events[0]).sort()).toEqual(
        ["at", "eventId", "kind", "outcome", "sessionId"],
      );
      expect(events[0]).toMatchObject({ kind: "session.turn", sessionId: "session-1", outcome });
    }
  });

  it("stores the call that follows a rate limit, with its tokens", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-rate-limit-"));
    sandboxes.push(sandbox);
    const transcript = join(sandbox, "transcript.jsonl");
    const assistantRow = (uuid: string, model: string, usage: Record<string, number>) =>
      `${JSON.stringify({ type: "assistant", uuid, message: { model, usage } })}\n`;
    writeFileSync(
      transcript,
      assistantRow("a1", "<synthetic>", { input_tokens: 0, output_tokens: 0 }) +
        assistantRow("a2", "claude-sonnet-4-6", { input_tokens: 1_000, output_tokens: 200 }),
    );

    executeHook(sandbox, "hook-tool-use.mjs", {
      hook_event_name: "PostToolUse",
      session_id: "session-1",
      tool_name: "Read",
      transcript_path: transcript,
    });

    const paths = resolveEventLogPathContext(sandbox);
    expect(readCaptureFailure(paths)).toEqual({ kind: "missing" });
    const events = readFileSync(paths.events, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(events).toMatchObject([
      {
        kind: "tool.call",
        inputTokens: 1_000,
        outputTokens: 200,
        models: [{ model: "claude-sonnet-4-6", inputTokens: 1_000, outputTokens: 200 }],
      },
    ]);
  });

  it.each([
    ["hook-session-start.mjs", {}],
    [
      "hook-session-start.mjs",
      {
        hook_event_name: "PostToolUse",
        session_id: "session-1",
        tool_name: "Bash",
      },
    ],
    [
      "hook-session-end.mjs",
      { hook_event_name: "SessionStart", session_id: "session-1" },
    ],
    [
      "hook-tool-use.mjs",
      {
        hook_event_name: "FutureHook",
        session_id: "session-1",
        tool_name: "Bash",
      },
    ],
    ["hook-turn-end.mjs", { hook_event_name: "SessionEnd", session_id: "session-1" }],
  ])("%s drops input that names no event it captures", (bin, input) => {
    const sandbox = runHook(bin, input);
    expect(existsSync(join(sandbox, "events.jsonl"))).toBe(false);
    expect(readCaptureFailure(resolveEventLogPathContext(sandbox))).toEqual({
      kind: "missing",
    });
  });

  const lockedOut = (sandbox: string, bin: string, input: object): Promise<void> =>
    withEventLogLock(resolveEventLogPathContext(sandbox), async () => executeHook(sandbox, bin, input));

  it("keeps the events of a hook that waited in vain for the event log, and their lines come later", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-contention-"));
    sandboxes.push(sandbox);
    const paths = resolveEventLogPathContext(sandbox);
    const prompt = (session_id: string) => ({ hook_event_name: "UserPromptSubmit", session_id });
    executeHook(sandbox, "hook-user-prompt.mjs", prompt("before"));

    writeFileSync(join(sandbox, "package.json"), "{}");
    writeFileSync(join(sandbox, "package-lock.json"), "{}");
    const start = { hook_event_name: "SessionStart", session_id: "waited", cwd: sandbox };
    await lockedOut(sandbox, "hook-session-start.mjs", start);
    const logged = () =>
      readFileSync(paths.events, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as SessionEvent)
        .map(({ kind, sessionId }) => `${sessionId} ${kind}`);
    expect(logged()).toEqual(["before session.prompt"]);
    expect(readCaptureFailure(paths)).toEqual({ kind: "missing" });

    executeHook(sandbox, "hook-user-prompt.mjs", prompt("after"));
    expect(logged()).toEqual([
      "before session.prompt",
      "waited session.start",
      "waited repo.toolchain",
      "after session.prompt",
    ]);
  });

  it("leaves a content-free capture gap when the history is locked too, and does not wait as long again", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-contention-"));
    sandboxes.push(sandbox);
    const paths = resolveEventLogPathContext(sandbox);
    const history = openLocalHistory(sandbox);
    history.exec("BEGIN IMMEDIATE");
    const begun = performance.now();
    try {
      await lockedOut(sandbox, "hook-user-prompt.mjs", {
        hook_event_name: "UserPromptSubmit",
        session_id: "session-private",
        prompt: "must never reach failure evidence",
      });
    } finally {
      history.close();
    }
    // Five seconds for the log and one for the history. The rest is the start of the process.
    expect(performance.now() - begun).toBeLessThan(9_000);

    expect(existsSync(paths.events)).toBe(false);
    expect(readCaptureFailure(paths)).toEqual({
      kind: "current",
      snapshot: {
        schemaVersion: 1,
        reason: "event-log-lock-timeout",
        recordedAt: expect.any(String),
      },
    });
    const evidence = readFileSync(paths.captureFailure, "utf8");
    expect(evidence).not.toContain("session-private");
    expect(evidence).not.toContain("must never");
  });

  it("stores its event when a killed hook left a lock that names nobody", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-unsigned-lock-"));
    sandboxes.push(sandbox);
    const paths = resolveEventLogPathContext(sandbox);
    mkdirSync(paths.lock, { mode: 0o700 });

    executeHook(sandbox, "hook-user-prompt.mjs", {
      hook_event_name: "UserPromptSubmit",
      session_id: "session-1",
    });

    expect(readFileSync(paths.events, "utf8").trim().split("\n")).toHaveLength(1);
    expect(readCaptureFailure(paths)).toEqual({ kind: "missing" });
    expect(existsSync(paths.lock)).toBe(false);
  });

  it(
    "serializes real concurrent hook processes without torn records",
    async () => {
      const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-processes-"));
      sandboxes.push(sandbox);
      const paths = resolveEventLogPathContext(sandbox);
      const count = 16;

      const results = await Promise.allSettled(
        Array.from({ length: count }, (_, index) =>
          executeHookAsync(sandbox, "hook-user-prompt.mjs", {
            hook_event_name: "UserPromptSubmit",
            session_id: `session-${index}`,
          }),
        ),
      );
      expect(results).toEqual(
        Array.from({ length: count }, () => ({
          status: "fulfilled",
          value: undefined,
        })),
      );

      const events = readFileSync(paths.events, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { sessionId: string });
      expect(events).toHaveLength(count);
      expect(new Set(events.map((event) => event.sessionId)).size).toBe(count);
      expect(readCaptureFailure(paths)).toEqual({ kind: "missing" });
    },
  );

  it("loses no event while a lifecycle command holds its lock", async () => {
    // `seorak login` holds this lock for as long as the developer takes to
    // approve a device. Here it is held for as long as the hooks run.
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-login-"));
    sandboxes.push(sandbox);
    const release = acquireCollectorLifecycleLock(
      resolveCollectorLifecyclePaths(sandbox, {
        controlDir: hookControlDir(sandbox),
      }),
    );
    const payloads = {
      "hook-session-start.mjs": {
        hook_event_name: "SessionStart",
        cwd: "/tmp/seorak-hook-non-repo",
        source: "startup",
      },
      "hook-user-prompt.mjs": { hook_event_name: "UserPromptSubmit" },
      "hook-tool-use.mjs": { hook_event_name: "PostToolUse", tool_name: "Bash" },
      "hook-notification.mjs": {
        hook_event_name: "Notification",
        notification_type: "permission_prompt",
      },
      "hook-turn-end.mjs": { hook_event_name: "Stop", stop_hook_active: false },
      "hook-session-end.mjs": { hook_event_name: "SessionEnd", reason: "clear" },
    };
    try {
      await Promise.all(
        Object.entries(payloads).map(([bin, payload]) =>
          executeHookAsync(sandbox, bin, { session_id: "session-1", ...payload }),
        ),
      );
    } finally {
      release();
    }

    const paths = resolveEventLogPathContext(sandbox);
    const kinds = existsSync(paths.events)
      ? readFileSync(paths.events, "utf8")
          .trim()
          .split("\n")
          .map((line) => (JSON.parse(line) as { kind: string }).kind)
          // A second event the end hook derives, not one an agent sent.
          .filter((kind) => kind !== "session.integrity")
      : [];
    expect(kinds.sort()).toEqual([
      "session.end",
      "session.notification",
      "session.prompt",
      "session.start",
      "session.turn",
      "tool.call",
    ]);
    expect(readCaptureFailure(paths)).toEqual({ kind: "missing" });
  });

  it("asks for one file sync and no directory sync", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-fsync-"));
    const log = `${sandbox}-fsync.log`;
    sandboxes.push(sandbox, log);
    const counter = new URL("./test/support/count-fsync.mjs", collectorRoot).href;
    executeHook(
      sandbox,
      "hook-user-prompt.mjs",
      { hook_event_name: "UserPromptSubmit", session_id: "session-1" },
      { NODE_OPTIONS: `--import=${counter}`, SEORAK_FSYNC_LOG: log },
    );
    expect(existsSync(join(sandbox, "events.jsonl"))).toBe(true);
    expect(readFileSync(log, "utf8")).toBe("file\n");
  });

  it.each([
    ["records the gap", true],
    ["creates no state directory to record it in", false],
  ])("fails when it cannot publish a lease, and %s", (_label, stateExists) => {
    const root = mkdtempSync(join(tmpdir(), "seorak-hook-lease-failure-"));
    sandboxes.push(root);
    const state = join(root, "state");
    const control = join(root, "control");
    if (stateExists) mkdirSync(state);
    mkdirSync(control);
    const lifecycle = resolveCollectorLifecyclePaths(state, { controlDir: control });
    writeFileSync(lifecycle.hookLeases, "not a directory", "utf8");

    expect(() =>
      executeHook(
        state,
        "hook-user-prompt.mjs",
        { hook_event_name: "UserPromptSubmit", session_id: "session-1" },
        { SEORAK_CONTROL_DIR: control },
      ),
    ).toThrow();

    const paths = resolveEventLogPathContext(state);
    expect(existsSync(paths.events)).toBe(false);
    expect(existsSync(state)).toBe(stateExists);
    expect(readCaptureFailure(paths)).toEqual(
      stateExists
        ? {
            kind: "current",
            snapshot: {
              schemaVersion: 1,
              reason: "hook-lease-failed",
              recordedAt: expect.any(String),
            },
          }
        : { kind: "missing" },
    );
  });

  it.each([
    ["written", "events.jsonl", "hook-user-prompt.mjs", () => ({ hook_event_name: "UserPromptSubmit" })],
    [
      "derived",
      "session-cursors.sqlite",
      "hook-tool-use.mjs",
      (sandbox: string) => {
        const transcriptPath = join(sandbox, "transcript.jsonl");
        writeFileSync(transcriptPath, "\n");
        return {
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          transcript_path: transcriptPath,
        };
      },
    ],
  ])("records the gap when an event cannot be %s, and still fails", (_label, blocked, bin, buildPayload) => {
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-failure-"));
    sandboxes.push(sandbox);
    const paths = resolveEventLogPathContext(sandbox);
    mkdirSync(join(sandbox, blocked));

    expect(() =>
      executeHook(sandbox, bin, { session_id: "session-1", ...buildPayload(sandbox) }),
    ).toThrow();
    expect(readCaptureFailure(paths)).toMatchObject({
      kind: "current",
      snapshot: { reason: "hook-failed" },
    });
  });

  it.each<[string, string, string | object]>([
    ["nothing", "hook-user-prompt.mjs", ""],
    ["a blank line", "hook-session-end.mjs", "\n"],
    [
      "a payload cut short",
      "hook-user-prompt.mjs",
      '{"hook_event_name":"UserPromptSubmit","session_id":"session-1","prompt":"SENTINEL',
    ],
    ["no session id", "hook-session-start.mjs", { hook_event_name: "SessionStart" }],
    ["no session id", "hook-user-prompt.mjs", { hook_event_name: "UserPromptSubmit" }],
    [
      "no session id",
      "hook-tool-use.mjs",
      { hook_event_name: "PostToolUse", tool_name: "Bash" },
    ],
    [
      "no session id",
      "hook-notification.mjs",
      { hook_event_name: "Notification", notification_type: "idle_prompt" },
    ],
    ["no session id", "hook-turn-end.mjs", { hook_event_name: "Stop" }],
    ["no session id", "hook-session-end.mjs", { hook_event_name: "SessionEnd" }],
    [
      "an unusable session id",
      "hook-session-start.mjs",
      { hook_event_name: "SessionStart", session_id: "SENTINEL/1" },
    ],
    [
      "an unusable session id",
      "hook-tool-use.mjs",
      {
        hook_event_name: "PostToolUseFailure",
        session_id: "SENTINEL/1",
        tool_name: "Bash",
      },
    ],
    [
      "no tool name from Claude",
      "hook-tool-use.mjs",
      { hook_event_name: "PostToolUse", session_id: "session-1" },
    ],
    [
      "no tool name from Gemini",
      "hook-tool-use.mjs",
      { hook_event_name: "AfterTool", session_id: "session-1" },
    ],
    [
      "no tool name from Cursor",
      "hook-tool-use.mjs",
      { hook_event_name: "postToolUse", conversation_id: "session-1" },
    ],
  ])("records the gap and fails when given %s (%s), and quotes none of it", (_given, bin, input) => {
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-unusable-"));
    sandboxes.push(sandbox);
    let stderr = "";
    try {
      executeHook(sandbox, bin, input);
    } catch (error) {
      stderr = String((error as { stderr: Buffer }).stderr);
    }
    expect(stderr).toContain("Error: hook input ");
    expect(stderr).not.toContain("SENTINEL");
    const paths = resolveEventLogPathContext(sandbox);
    expect(existsSync(paths.events)).toBe(false);
    expect(readCaptureFailure(paths)).toMatchObject({
      kind: "current",
      snapshot: { reason: "hook-failed" },
    });
  });

  it("leaves a missing state directory missing when it fails during a purge", async () => {
    const root = mkdtempSync(join(tmpdir(), "seorak-hook-no-state-"));
    sandboxes.push(root);
    const state = join(root, "state");
    const environment = {
      homeDir: join(root, "home"),
      controlDir: hookControlDir(state),
    };
    const lifecycle = resolveCollectorLifecyclePaths(state, environment);
    activateCollectorState(lifecycle);

    let send!: (payload: string) => void;
    const hook = executeHookAsync(
      state,
      "hook-user-prompt.mjs",
      new Promise<string>((resolve) => {
        send = resolve;
      }),
    );
    const failed = expect(hook).rejects.toThrow(/hook input is not JSON/);
    while (hookCaptureLeaseStatus(lifecycle) !== "live") await delay(5);
    // This purge finds no directory, so one that appears later is not its own to
    // delete, and it could never finish.
    beginCollectorPurge(lifecycle);
    send("{");
    await failed;

    expect(existsSync(state)).toBe(false);
    purgeCollectorStateDirectory(lifecycle, environment);
  });

  it("keeps non-timeout filesystem failures explicit", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-fs-failure-"));
    sandboxes.push(sandbox);
    const notDirectory = join(sandbox, "state-file");
    writeFileSync(notDirectory, "not a directory", "utf8");

    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings=ExperimentalWarning",
        new URL("./bin/hook-user-prompt.mjs", collectorRoot).pathname,
      ],
      {
        input: JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: "session-1",
        }),
        env: {
          ...process.env,
          SEORAK_DIR: notDirectory,
          SEORAK_CONTROL_DIR: hookControlDir(sandbox),
          SEORAK_MOMENTUM: "0",
        },
      },
    );

    expect(result.status).not.toBe(0);
  });

  it("makes a stale installed hook a no-op after local capture is revoked", () => {
    const sandbox = mkdtempSync(join(tmpdir(), "seorak-hook-purged-"));
    const control = mkdtempSync(join(tmpdir(), "seorak-hook-control-"));
    sandboxes.push(sandbox, control);
    const lifecycle = resolveCollectorLifecyclePaths(sandbox, {
      controlDir: control,
    });
    claimCollectorState(lifecycle, { controlDir: control });
    activateCollectorState(lifecycle);
    beginCollectorPurge(lifecycle);

    executeHook(
      sandbox,
      "hook-user-prompt.mjs",
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "session-after-purge",
      },
      { SEORAK_CONTROL_DIR: control },
    );

    expect(existsSync(join(sandbox, "events.jsonl"))).toBe(false);
  });

  it("exits SessionStart before derivation can recreate any purged state", () => {
    const sandboxRoot = mkdtempSync(join(tmpdir(), "seorak-hook-purged-start-"));
    sandboxes.push(sandboxRoot);
    const state = join(sandboxRoot, "state");
    const control = join(sandboxRoot, "control");
    const lifecycle = resolveCollectorLifecyclePaths(state, {
      controlDir: control,
    });
    beginCollectorPurge(lifecycle);
    expect(existsSync(state)).toBe(false);

    executeHook(
      state,
      "hook-session-start.mjs",
      {
        hook_event_name: "SessionStart",
        session_id: "session-after-purge",
        cwd: process.cwd(),
        source: "startup",
      },
      { SEORAK_CONTROL_DIR: control },
    );

    expect(existsSync(state)).toBe(false);
  });
});
