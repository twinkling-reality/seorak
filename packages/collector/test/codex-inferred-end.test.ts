import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent, SettingsDocument } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractCodexSessionLineage } from "../src/adapters/codex.ts";
import { codexEventId, codexRolloutEventId } from "../src/codex-event-id.ts";
import { sweepCodexRollouts } from "../src/codex-tailer.ts";
import { assertEmitSafe } from "../src/emit.ts";
import { sweepLocalInterventions } from "../src/local-intervention.ts";
import { codexTailStatePath, eventsLogPath } from "../src/paths.ts";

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

describe("Codex multi-file patch attribution and 30m inferred idle session completion", () => {
  let sandbox: string;
  let stateDir: string;
  let codexDir: string;
  let repoDir: string;
  const savedEnv = {
    dir: process.env.SEORAK_DIR,
    codexDir: process.env.SEORAK_CODEX_DIR,
    momentum: process.env.SEORAK_MOMENTUM,
  };

  const FILE = "rollout-2026-12-01T09-00-00-019f4ccd-0cea-7492-a137-e55d0be08fee.jsonl";
  const SESSION = "019f4ccd-0cea-7492-a137-e55d0be08fee";

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "seorak-codex-idle-"));
    stateDir = join(sandbox, "state");
    codexDir = join(sandbox, "codex-sessions");
    repoDir = join(sandbox, "codex-repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(codexDir, "2026", "12", "01"), { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    runGit(repoDir, ["init", "-b", "main"]);
    writeFileSync(join(repoDir, "a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(repoDir, "b.ts"), "export const b = 1;\n", "utf8");
    runGit(repoDir, ["add", "a.ts", "b.ts"]);
    runGit(repoDir, ["commit", "-m", "initial"]);

    process.env.SEORAK_DIR = stateDir;
    process.env.SEORAK_CODEX_DIR = codexDir;
    process.env.SEORAK_MOMENTUM = "1";
  });

  afterEach(() => {
    if (savedEnv.dir === undefined) delete process.env.SEORAK_DIR;
    else process.env.SEORAK_DIR = savedEnv.dir;
    if (savedEnv.codexDir === undefined) delete process.env.SEORAK_CODEX_DIR;
    else process.env.SEORAK_CODEX_DIR = savedEnv.codexDir;
    if (savedEnv.momentum === undefined) delete process.env.SEORAK_MOMENTUM;
    else process.env.SEORAK_MOMENTUM = savedEnv.momentum;
    rmSync(sandbox, { recursive: true, force: true });
  });

  const rolloutPath = () => join(codexDir, "2026", "12", "01", FILE);

  function readLoggedEvents(): SessionEvent[] {
    if (!existsSync(eventsLogPath())) return [];
    return readFileSync(eventsLogPath(), "utf8")
      .trim()
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as SessionEvent);
  }

  const row = (timestamp: string, type: string, payload: Record<string, unknown>): string =>
    JSON.stringify({ timestamp, type, payload });

  it("extracts parent, root, and depth lineage from Codex session_meta payloads", () => {
    expect(
      extractCodexSessionLineage({
        id: SESSION,
        parent_thread_id: "019f4ccd-parent-0001",
        root_thread_id: "019f4ccd-root-0000",
        depth: 2,
      }),
    ).toEqual({
      parentSessionId: "019f4ccd-parent-0001",
      rootSessionId: "019f4ccd-root-0000",
      depth: 2,
    });
  });

  it("emits deterministic per-file ApplyPatch events, waits <30m, emits session.delta + session.integrity at >=30m, and re-fires if resumed", async () => {
    const t0 = "2026-12-01T09:00:00.000Z";
    const t1 = "2026-12-01T09:01:00.000Z";
    const t2 = "2026-12-01T09:02:00.000Z";
    const t3 = "2026-12-01T09:02:05.000Z";

    const meta = row(t0, "session_meta", {
      id: SESSION,
      cwd: repoDir,
      cli_version: "0.142.5",
    });
    const patch = row(t1, "event_msg", {
      type: "patch_apply_end",
      call_id: "patch-1",
      turn_id: "turn-1",
      success: true,
      status: "completed",
      stdout: "",
      stderr: "",
      changes: {
        [join(repoDir, "b.ts")]: {
          type: "update",
          unified_diff: "+export const b = 2;\n-export const b = 1;",
          move_path: null,
        },
        [join(repoDir, "a.ts")]: {
          type: "update",
          unified_diff: "+export const a = 2;\n+export const a2 = 3;\n-export const a = 1;",
          move_path: null,
        },
      },
    });
    const shellCall = row(t2, "response_item", {
      type: "function_call",
      name: "exec_command",
      call_id: "exec-1",
      arguments: JSON.stringify({ cmd: "npm test" }),
    });
    const shellOut = row(t3, "response_item", {
      type: "function_call_output",
      call_id: "exec-1",
      output:
        "Chunk ID: 1\nWall time: 0.2 seconds\nProcess exited with code 0\nOriginal token count: 10\nOutput:\nPASS",
    });

    const initialLines = [meta, patch, shellCall, shellOut];
    writeFileSync(rolloutPath(), meta + "\n", "utf8");
    const patchOffset = Buffer.byteLength(meta + "\n", "utf8");

    // Seed activation before t0.
    writeFileSync(
      codexTailStatePath(),
      JSON.stringify({ version: 1, activatedAt: "2026-01-01T00:00:00.000Z", files: {} }),
      "utf8",
    );

    // The tick right after the session began emits session.start and knows where HEAD was.
    expect(await sweepCodexRollouts("2026-12-01T09:00:10.000Z")).toBe(1);
    appendFileSync(rolloutPath(), initialLines.slice(1).join("\n") + "\n", "utf8");

    // Tick 1 at 09:10 (< 30m after 09:02:05): emits 2 ApplyPatch + 1 Shell = 3 events.
    expect(await sweepCodexRollouts("2026-12-01T09:10:00.000Z")).toBe(3);
    const eventsAfterLive = readLoggedEvents();
    expect(eventsAfterLive.map((e) => e.kind)).toEqual([
      "session.start",
      "tool.call",
      "tool.call",
      "tool.call",
    ]);

    const start = eventsAfterLive[0]!;
    expect(start.kind).toBe("session.start");

    const p0 = eventsAfterLive[1]!;
    const p1 = eventsAfterLive[2]!;
    expect(p0.eventId).toBe(codexEventId(SESSION, `${FILE}:${patchOffset}:patch:0`));
    expect(p1.eventId).toBe(codexEventId(SESSION, `${FILE}:${patchOffset}:patch:1`));
    if (p0.kind === "tool.call" && p1.kind === "tool.call") {
      expect(p0.linesAdded).toBe(2);
      expect(p0.linesRemoved).toBe(1);
      expect(p1.linesAdded).toBe(1);
      expect(p1.linesRemoved).toBe(1);
      expect(p0.fileId).toMatch(/^[0-9a-f]{64}$/);
      expect(p1.fileId).toMatch(/^[0-9a-f]{64}$/);
    }

    // Land a git commit in repoDir before the session goes 30m idle.
    writeFileSync(join(repoDir, "a.ts"), "export const a = 2;\nexport const a2 = 3;\n", "utf8");
    writeFileSync(join(repoDir, "b.ts"), "export const b = 2;\n", "utf8");
    runGit(repoDir, ["add", "a.ts", "b.ts"]);
    runGit(repoDir, ["commit", "-m", "land codex multi-file patch"], "2026-12-01T09:03:00Z");

    // Tick 2 at 09:33:00 (>= 30m after 09:02:05): emits session.delta + session.integrity!
    expect(await sweepCodexRollouts("2026-12-01T09:33:00.000Z")).toBe(2);
    const eventsAfterIdle = readLoggedEvents();
    const delta = eventsAfterIdle.find((e) => e.kind === "session.delta");
    const integrity = eventsAfterIdle.find((e) => e.kind === "session.integrity");
    expect(delta).toBeDefined();
    if (delta?.kind === "session.delta") {
      expect(delta.commitsLanded).toBe(1);
      expect(delta.headMoved).toBe(true);
    }
    expect(integrity).toBeDefined();
    if (integrity?.kind === "session.integrity") {
      expect(integrity.receipt.status).toBe("clean");
      expect(integrity.receipt.editCalls).toBe(2);
      expect(integrity.receipt.verifiedKinds).toEqual(["test"]);
      expect(integrity.receipt.unverifiedEditsAfterCheck).toBe(0);
    }

    // Tick 3 at 09:40:00 with no new rollout lines: emits nothing (idempotent).
    expect(await sweepCodexRollouts("2026-12-01T09:40:00.000Z")).toBe(0);

    // Resume session at 10:00:00 with a single-file patch (no test after it!), then idle >= 30m!
    const singlePatchOffset = Buffer.byteLength(initialLines.join("\n") + "\n", "utf8");
    const resumedPatch = row("2026-12-01T10:00:00.000Z", "event_msg", {
      type: "patch_apply_end",
      call_id: "patch-2",
      turn_id: "turn-2",
      success: true,
      status: "completed",
      stdout: "",
      stderr: "",
      changes: {
        [join(repoDir, "a.ts")]: {
          type: "update",
          unified_diff: "+export const afterTest = true;",
          move_path: null,
        },
      },
    });
    appendFileSync(rolloutPath(), resumedPatch + "\n", "utf8");

    expect(await sweepCodexRollouts("2026-12-01T10:05:00.000Z")).toBe(1);
    const singlePatchEvent = readLoggedEvents().at(-1)!;
    // Single-file patch preserves exact codexRolloutEventId!
    expect(singlePatchEvent.eventId).toBe(
      codexRolloutEventId(SESSION, FILE, singlePatchOffset),
    );

    expect(await sweepCodexRollouts("2026-12-01T10:35:00.000Z")).toBe(2);
    const secondIntegrity = readLoggedEvents()
      .filter((e) => e.kind === "session.integrity")
      .at(-1);
    expect(secondIntegrity?.kind).toBe("session.integrity");
    if (secondIntegrity?.kind === "session.integrity") {
      expect(secondIntegrity.receipt.status).toBe("stale_verification");
      expect(secondIntegrity.receipt.unverifiedEditsAfterCheck).toBe(1);
    }

    for (const ev of readLoggedEvents()) {
      expect(parseSessionEvent(ev)).not.toBeNull();
      expect(() => assertEmitSafe(ev)).not.toThrow();
    }
  });

  it("rings for unchecked edits once when a session is killed during a check", async () => {
    const at = (minute: number): string => new Date(Date.UTC(2026, 11, 1, 9, minute)).toISOString();
    const patch = (minute: number, id: string): string[] => [
      row(at(minute), "response_item", { type: "custom_tool_call", name: "apply_patch", call_id: id, input: "x" }),
      row(at(minute), "event_msg", {
        type: "patch_apply_end",
        call_id: id,
        success: true,
        changes: { [join(repoDir, "a.ts")]: { type: "update", unified_diff: "+b\n-a" } },
      }),
    ];
    const check = (minute: number, id: string): string =>
      row(at(minute), "response_item", {
        type: "function_call", name: "exec_command", call_id: id, arguments: '{"cmd":"npm test"}',
      });
    const rows = [
      row(at(0), "session_meta", { id: SESSION, cwd: repoDir, cli_version: "0.148.0" }),
      ...patch(1, "a"),
      check(2, "b"),
      row(at(2), "response_item", {
        type: "function_call_output", call_id: "b", output: "Process exited with code 0\nOutput:\n",
      }),
      ...patch(3, "c"),
      check(4, "d"),
    ];
    writeFileSync(rolloutPath(), `${rows.join("\n")}\n`, "utf8");

    const rings: string[] = [];
    for (const minute of [5, 34, 35, 24 * 60 + 4, 24 * 60 + 6]) {
      await sweepCodexRollouts(at(minute));
      const fired = sweepLocalInterventions(
        {} as SettingsDocument,
        { nowMs: Date.parse(at(minute)), directory: stateDir },
      );
      rings.push(...fired.filter((fire) => fire.kind === "stale_verification").map(() => at(minute)));
    }
    expect(rings).toEqual([at(5)]);
    const receipts = readLoggedEvents().filter((event) => event.kind === "session.integrity");
    expect(receipts.map((event) => event.at)).toEqual([at(34), "2026-12-01T10:04:00.001Z"]);
  });
});
