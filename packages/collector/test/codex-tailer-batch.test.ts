/**
 * codex-tailer-batch.test.ts: the per-row contracts of sweepCodexRollouts,
 * pinned at the boundaries a batched commit moves them to.
 *
 *   - a held tool call whose release row fails to append is NOT lost, even when
 *     the tick persists state for another reason (the adapter state is rolled
 *     back with the cursor);
 *   - a row whose event the shared protocol refuses stops the tail BEFORE that
 *     row, and the tail resumes past it once the event is accepted;
 *   - an allowlist refusal drops only that event and the row still advances;
 *   - a duplicate meta row inside one tick does not re-emit the start.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@seorak/types";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sweepCodexRollouts, type CodexTailState } from "../src/codex-tailer.ts";
import { codexTailStatePath, eventsLogPath } from "../src/paths.ts";
import { stoppedAtLook, stoppedOnce } from "./support/stop-signal.ts";

const control = vi.hoisted(() => ({
  refuseKind: null as string | null,
  leakKind: null as string | null,
}));

vi.mock("@seorak/types/event-validation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@seorak/types/event-validation")>();
  return {
    ...actual,
    parseSessionEvent: (value: unknown) =>
      (value as { kind?: unknown } | null)?.kind === control.refuseKind
        ? null
        : actual.parseSessionEvent(value),
  };
});

vi.mock("../src/emit.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/emit.ts")>();
  return {
    ...actual,
    assertEmitSafe: (event: SessionEvent) => {
      if (event.kind === control.leakKind) {
        throw new actual.EmitAllowlistError(`emit blocked: test refusal of ${event.kind}`);
      }
      actual.assertEmitSafe(event);
    },
  };
});

let sandbox: string;
let codexRoot: string;
const saved = {
  dir: process.env.SEORAK_DIR,
  codexDir: process.env.SEORAK_CODEX_DIR,
  momentum: process.env.SEORAK_MOMENTUM,
};

beforeAll(() => {
  process.env.SEORAK_MOMENTUM = "0";
});

afterAll(() => {
  for (const [key, env] of [
    ["dir", "SEORAK_DIR"],
    ["codexDir", "SEORAK_CODEX_DIR"],
    ["momentum", "SEORAK_MOMENTUM"],
  ] as const) {
    const v = saved[key];
    if (v === undefined) delete process.env[env];
    else process.env[env] = v;
  }
});

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-codexbatch-"));
  codexRoot = join(sandbox, "codex-sessions");
  process.env.SEORAK_DIR = sandbox;
  process.env.SEORAK_CODEX_DIR = codexRoot;
  mkdirSync(join(codexRoot, "2026", "07", "10"), { recursive: true });
  control.refuseKind = null;
  control.leakKind = null;
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

const FILE = "rollout-2026-07-10T12-12-14-019f4ccd-0cea-7492-a137-e55d0be08fee.jsonl";
const OTHER = "rollout-2026-07-10T13-00-00-019f4ccd-0cea-7492-a137-000000000000.jsonl";
const SESSION = "019f4ccd-0cea-7492-a137-e55d0be08fee";
const AT = "2026-07-10T12:12:14.512Z";
const ACTIVATED_LONG_AGO = "2020-01-01T00:00:00.000Z";

const rolloutPath = (name = FILE) => join(codexRoot, "2026", "07", "10", name);
const line = (type: string, payload: Record<string, unknown>): string =>
  JSON.stringify({ timestamp: AT, type, payload });
const metaLine = (): string =>
  line("session_meta", { id: SESSION, cwd: "/tmp/seorak-tail-test-cwd", cli_version: "0.142.5" });
const execLine = (callId: string): string =>
  line("response_item", { type: "function_call", name: "exec_command", call_id: callId, arguments: "{}" });
const execResultLine = (callId: string): string =>
  line("response_item", {
    type: "function_call_output",
    call_id: callId,
    output: "Chunk ID: abc\nWall time: 0.1 seconds\nProcess exited with code 0\nOriginal token count: 3\nOutput:\nok",
  });
const promptLine = (): string => line("event_msg", { type: "user_message", message: "hi" });
const patchLine = (): string =>
  line("event_msg", {
    type: "patch_apply_end",
    call_id: "p",
    success: true,
    changes: { "/tmp/seorak-tail-test-cwd/a.ts": { type: "update", unified_diff: "+b\n-a" } },
  });

function loggedEvents(): SessionEvent[] {
  if (!existsSync(eventsLogPath())) return [];
  return readFileSync(eventsLogPath(), "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as SessionEvent);
}

function tailState(): CodexTailState {
  return JSON.parse(readFileSync(codexTailStatePath(), "utf8")) as CodexTailState;
}

function offsetOfRow(rows: string[], index: number): number {
  return rows.slice(0, index).reduce((sum, row) => sum + Buffer.byteLength(row) + 1, 0);
}

describe("held calls survive a failed append", () => {
  it("re-emits the tool call when its release row failed in a tick that persisted state", async () => {
    writeFileSync(rolloutPath(), [metaLine(), execLine("a")].join("\n") + "\n");
    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    expect(Object.keys(tailState().files[rolloutPath()]!.pendingCalls)).toEqual(["a"]);

    // The release row arrives while appends fail, and a second rollout appears
    // in the same tick, so the tick persists state regardless of the failure.
    appendFileSync(rolloutPath(), [execResultLine("a"), promptLine()].join("\n") + "\n");
    writeFileSync(rolloutPath(OTHER), "");
    rmSync(eventsLogPath());
    mkdirSync(eventsLogPath());
    try {
      expect(await sweepCodexRollouts(ACTIVATED_LONG_AGO)).toBe(0);
    } finally {
      rmSync(eventsLogPath(), { recursive: true, force: true });
    }

    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    expect(loggedEvents().filter((e) => e.kind === "tool.call")).toHaveLength(1);
    expect(tailState().files[rolloutPath()]!.pendingCalls).toEqual({});
  });
});

describe("a stop between two rollouts", () => {
  it("leaves the rollouts it has not reached to the next tick, and reads each once", async () => {
    const files = [FILE, OTHER, FILE.replace("12-12-14", "14-00-00")];
    const id = (at: number) => SESSION.replace(/^.{8}/, String(at).padStart(8, "0"));
    files.forEach((name, at) => writeFileSync(rolloutPath(name), `${metaLine().replace(SESSION, id(at))}\n`));
    await sweepCodexRollouts(ACTIVATED_LONG_AGO, stoppedOnce(() => loggedEvents().length === 2));
    expect(loggedEvents()).toHaveLength(2);
    expect(Object.values(tailState().files).map((file) => file.startEmitted)).toEqual([true, true, false]);

    await sweepCodexRollouts(ACTIVATED_LONG_AGO, AbortSignal.abort());
    expect(loggedEvents()).toHaveLength(2);
    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    expect(loggedEvents().map((event) => event.sessionId).sort()).toEqual([id(0), id(1), id(2)]);
  });

  it("still leaves out what was idle before the first tick, also when it is resumed later", async () => {
    writeFileSync(rolloutPath(), `${metaLine()}\n`);
    writeFileSync(rolloutPath(OTHER), `${metaLine().replace(SESSION, "old")}\n`);
    const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    utimesSync(rolloutPath(OTHER), longAgo, longAgo);
    const now = () => new Date().toISOString();
    await sweepCodexRollouts(now(), stoppedAtLook(2));
    appendFileSync(rolloutPath(OTHER), `${promptLine()}\n`);
    await sweepCodexRollouts(now());
    expect(new Set(loggedEvents().map((event) => event.sessionId))).toEqual(new Set([SESSION]));
  });
});

describe("a protocol refusal stops the tail before the refused row", () => {
  it("holds the cursor at that row across ticks and resumes once it is accepted", async () => {
    const rows = [
      metaLine(),
      execLine("a"),
      execResultLine("a"),
      promptLine(),
      execLine("b"),
      execResultLine("b"),
    ];
    writeFileSync(rolloutPath(), rows.join("\n") + "\n");
    control.refuseKind = "session.prompt";

    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    expect(loggedEvents().map((e) => e.kind)).toEqual(["session.start", "tool.call"]);
    expect(tailState().files[rolloutPath()]!.offset).toBe(offsetOfRow(rows, 3));

    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    expect(loggedEvents()).toHaveLength(2);
    expect(tailState().files[rolloutPath()]!.offset).toBe(offsetOfRow(rows, 3));

    control.refuseKind = null;
    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    expect(loggedEvents().map((e) => e.kind)).toEqual([
      "session.start",
      "tool.call",
      "session.prompt",
      "tool.call",
    ]);
    expect(new Set(loggedEvents().map((e) => e.eventId)).size).toBe(4);
    expect(tailState().files[rolloutPath()]!.offset).toBe(offsetOfRow(rows, rows.length));
  });

  it("counts an edit once, however often its row was refused before", async () => {
    writeFileSync(rolloutPath(), [metaLine(), patchLine()].join("\n") + "\n");
    control.refuseKind = "tool.call";
    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    expect(tailState().files[rolloutPath()]!.receipt?.editCalls).toBe(0);

    control.refuseKind = null;
    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    expect(tailState().files[rolloutPath()]!.receipt?.editCalls).toBe(1);
  });
});

describe("an allowlist refusal drops only that event", () => {
  it("advances past the row and keeps every other event", async () => {
    const rows = [metaLine(), promptLine(), execLine("a"), execResultLine("a")];
    writeFileSync(rolloutPath(), rows.join("\n") + "\n");
    control.leakKind = "session.prompt";
    vi.spyOn(console, "error").mockImplementation(() => {});

    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    expect(loggedEvents().map((e) => e.kind)).toEqual(["session.start", "tool.call"]);
    expect(tailState().files[rolloutPath()]!.offset).toBe(offsetOfRow(rows, rows.length));
  });
});

describe("the start is owed once", () => {
  it("a duplicate meta row in the same tick does not re-emit the start", async () => {
    writeFileSync(
      rolloutPath(),
      [metaLine(), promptLine(), metaLine(), execLine("a"), execResultLine("a")].join("\n") + "\n",
    );
    await sweepCodexRollouts(ACTIVATED_LONG_AGO);
    expect(loggedEvents().filter((e) => e.kind === "session.start")).toHaveLength(1);
    expect(tailState().files[rolloutPath()]!.startEmitted).toBe(true);
  });
});
