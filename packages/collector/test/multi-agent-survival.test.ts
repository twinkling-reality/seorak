import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "@seorak/types";
import {
  initialAntigravityFileState,
  parseAntigravityTranscriptLine,
} from "../src/adapters/antigravity.ts";
import { parseClaudeCodeHook } from "../src/adapters/claude-code.ts";
import { initialCodexFileState, parseRolloutLine } from "../src/adapters/codex.ts";
import { parseCursorHook } from "../src/adapters/cursor.ts";
import { parseGeminiCliHook } from "../src/adapters/gemini-cli.ts";
import {
  openCodeSessionStart,
  initialOpenCodeSessionState,
  parseOpenCodeMessageRow,
} from "../src/adapters/opencode.ts";
import { pollAntigravityOnce } from "../src/antigravity-tailer.ts";
import { appendEvent } from "../src/append.ts";
import { resetCaptureSettingsCache } from "../src/capture-settings.ts";
import { emptyWatchState, saveWatchState } from "../src/commit-watcher.ts";
import { canonicalizeFilePath, fileIdentityForPath } from "../src/file-id.ts";
import { finishSteps, repoIdentityOrCwd } from "../src/git.ts";
import {
  registerSessionStartRepo,
  toSessionStart,
  toToolCall,
} from "../src/hooks.ts";
import { resetLedgerCache, syncLedger } from "../src/ledger.ts";
import {
  authorizeLocalIntegrationCredential,
  createLocalIntegrationCredential,
} from "../src/local-integration-store.ts";
import {
  queryLocalPrivateOutcome,
  queryLocalPrivateRepoScoreboard,
  queryLocalPrivateSessions,
} from "../src/local-private-queries.ts";
import {
  buildLocalOverview,
  buildLocalSessionOutcome,
} from "../src/local-projection.ts";
import { loadRegistry } from "../src/registry.ts";
import {
  markPendingEmitted,
  pendingFromAttribution,
  recordAttributionPending,
  sweepAttributedSurvival,
} from "../src/survival.ts";
import { sweepCommitAttribution } from "./support/commit-attribution.ts";

function isolatedGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    ...extra,
  };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("GIT_") &&
      key !== "GIT_CONFIG_NOSYSTEM" &&
      key !== "GIT_ATTR_NOSYSTEM" &&
      !(key in extra)
    ) {
      delete env[key];
    }
  }
  return env;
}

function runGit(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): string {
  return execFileSync(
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
    { cwd, env: isolatedGitEnv(extraEnv), encoding: "utf8" },
  ).trim();
}

/**
 * A blame budget no sweep in this file can spend.
 *
 * The production sweep stops STARTING records once its main-thread budget
 * (SEORAK_SURVIVAL_BLAME_BUDGET_MS, 2s by default) is gone and leaves the rest
 * pending for the next sweep. That is a latency bound, and survival.test.ts pins
 * it. This file asserts what ONE sweep grades, so on the default budget its counts
 * depend on how fast the machine blames. Measured 2026-12-06: the seven-session
 * sweep below costs about 0.8s idle and 2.1s under competing load, and at 2.1s the
 * seventh record was deferred and the test saw 6 sessions instead of 7. No git
 * call timed out; the slowest single call took 68ms against a 2s ceiling.
 */
const NO_BLAME_BUDGET_MS = String(Number.MAX_SAFE_INTEGER);

function makeBlock(prefix: string, round: number, count: number): string {
  return Array.from(
    { length: count },
    (_, idx) => `export const ${prefix}_r${round}_${idx + 1} = ${idx + 1};`,
  ).join("\n");
}

describe("Multi-agent 3d / 7d / 30d git survival + attribution & registration closure", () => {
  let sandbox: string;
  let stateDir: string;
  let realRepoDir: string;
  let symlinkRepoDir: string;
  const savedEnv = {
    dir: process.env.SEORAK_DIR,
    momentum: process.env.SEORAK_MOMENTUM,
    ageDays: process.env.SEORAK_SURVIVAL_AGE_DAYS,
    blameBudget: process.env.SEORAK_SURVIVAL_BLAME_BUDGET_MS,
  };

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "seorak-multi-survival-"));
    stateDir = join(sandbox, "seorak-state");
    realRepoDir = join(sandbox, "real-workspace", "acme-repo");
    symlinkRepoDir = join(sandbox, "symlink-workspace-repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(sandbox, "real-workspace"), { recursive: true });
    mkdirSync(realRepoDir, { recursive: true });
    symlinkSync(realRepoDir, symlinkRepoDir);

    process.env.SEORAK_DIR = stateDir;
    process.env.SEORAK_MOMENTUM = "1";
    delete process.env.SEORAK_SURVIVAL_AGE_DAYS;
    process.env.SEORAK_SURVIVAL_BLAME_BUDGET_MS = NO_BLAME_BUDGET_MS;
    resetCaptureSettingsCache();
    resetLedgerCache();

    runGit(realRepoDir, ["init", "-b", "main"]);
    mkdirSync(join(realRepoDir, "src"), { recursive: true });
    for (const rel of [
      "src/claude.ts",
      "src/codex.ts",
      "src/antigravity.ts",
      "src/gemini.ts",
      "src/cursor.ts",
      "src/opencode-a.ts",
      "src/opencode-b.ts",
      "src/salidium.ts",
    ]) {
      writeFileSync(join(realRepoDir, rel), "// base\n", "utf8");
    }
    const baseDateIso = new Date(
      Math.floor(Date.now() / 1000) * 1000 - 3 * 86_400_000,
    ).toISOString();
    runGit(realRepoDir, ["add", "-A"]);
    runGit(realRepoDir, ["commit", "-m", "base"], {
      GIT_AUTHOR_DATE: baseDateIso,
      GIT_COMMITTER_DATE: baseDateIso,
    });
  });

  afterEach(() => {
    if (savedEnv.dir === undefined) delete process.env.SEORAK_DIR;
    else process.env.SEORAK_DIR = savedEnv.dir;
    if (savedEnv.momentum === undefined) delete process.env.SEORAK_MOMENTUM;
    else process.env.SEORAK_MOMENTUM = savedEnv.momentum;
    if (savedEnv.ageDays === undefined) delete process.env.SEORAK_SURVIVAL_AGE_DAYS;
    else process.env.SEORAK_SURVIVAL_AGE_DAYS = savedEnv.ageDays;
    if (savedEnv.blameBudget === undefined) delete process.env.SEORAK_SURVIVAL_BLAME_BUDGET_MS;
    else process.env.SEORAK_SURVIVAL_BLAME_BUDGET_MS = savedEnv.blameBudget;
    resetCaptureSettingsCache();
    resetLedgerCache();
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("canonicalizes symlinked paths, including not-yet-created or deleted leaf files", () => {
    const viaSymlinkExisting = fileIdentityForPath(
      join(symlinkRepoDir, "src/claude.ts"),
      true,
    );
    const viaRealExisting = fileIdentityForPath(
      join(realRepoDir, "src/claude.ts"),
      true,
    );
    expect(viaSymlinkExisting.fileId).toBe(viaRealExisting.fileId);
    expect(viaSymlinkExisting.dirId).toBe(viaRealExisting.dirId);

    const viaSymlinkMissing = fileIdentityForPath(
      join(symlinkRepoDir, "src/new-subdir/future.ts"),
      true,
    );
    const viaRealMissing = fileIdentityForPath(
      join(realRepoDir, "src/new-subdir/future.ts"),
      true,
    );
    expect(canonicalizeFilePath(join(symlinkRepoDir, "src/new-subdir/future.ts"))).toBe(
      canonicalizeFilePath(join(realRepoDir, "src/new-subdir/future.ts")),
    );
    expect(viaSymlinkMissing.fileId).toBe(viaRealMissing.fileId);
    expect(viaSymlinkMissing.dirId).toBe(viaRealMissing.dirId);
    expect(viaSymlinkMissing.fileLabel).toBe("future.ts");
    expect(viaSymlinkMissing.dirLabel).toBe("new-subdir");
  });

  it("registers repos from raw Gemini project_dir, Cursor workspace_roots, and Antigravity empty-cwd edits", async () => {
    registerSessionStartRepo({ project_dir: symlinkRepoDir });
    expect(Object.keys(loadRegistry())).toHaveLength(1);

    const cursorRepo = join(sandbox, "cursor-repo");
    mkdirSync(cursorRepo, { recursive: true });
    runGit(cursorRepo, ["init", "-b", "main"]);
    registerSessionStartRepo({
      workspace_roots: [pathToFileURL(cursorRepo).href],
    });
    expect(Object.keys(loadRegistry())).toHaveLength(2);

    const agRepo = join(sandbox, "ag-empty-cwd-repo");
    mkdirSync(join(agRepo, "pkg"), { recursive: true });
    runGit(agRepo, ["init", "-b", "main"]);
    const agTarget = join(agRepo, "pkg", "mod.ts");
    writeFileSync(agTarget, "export const a = 1;\n", "utf8");

    const logs = join(sandbox, "antigravity", "brain", "ag-empty-cwd-01", ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const edit = {
      type: "PLANNER_RESPONSE",
      created_at: "2026-06-02T10:00:00.000Z",
      tool_calls: [
        {
          name: "edit_file",
          args: {
            Path: agTarget,
            Target: "export const a = 1;",
            Replacement: "export const a = 2;",
          },
        },
      ],
    };
    writeFileSync(join(logs, "transcript.jsonl"), `${JSON.stringify(edit)}\n`, "utf8");
    await pollAntigravityOnce({
      antigravityDirs: [join(sandbox, "antigravity")],
      nowIso: "2026-06-02T10:01:00.000Z",
    });
    expect(Object.keys(loadRegistry())).toHaveLength(3);
  });

  it("splits multi-file OpenCode ApplyPatch into per-file attributed tool.call events", () => {
    const meta = {
      sessionId: "ses_opencode_multipatch",
      directory: symlinkRepoDir,
      agentVersion: "2.1.0",
      createdAt: "2026-06-02T10:00:00.000Z",
      updatedAt: null,
      idleAt: null,
    };
    const state = initialOpenCodeSessionState(meta.sessionId);
    finishSteps(openCodeSessionStart(meta, state));

    const parsed = parseOpenCodeMessageRow(
      {
        seq: 1,
        type: "assistant",
        time_created: "2026-06-02T10:01:00.000Z",
        data: {
          content: [
            {
              type: "tool",
              tool: "apply_patch",
              state: {
                status: "completed",
                input: {
                  patchText: [
                    "*** Begin Patch",
                    "*** Update File: src/opencode-a.ts",
                    "@@ -1 +1,3 @@",
                    "-// base",
                    "+export const oa1 = 1;",
                    "+export const oa2 = 2;",
                    "+export const oa3 = 3;",
                    "*** Update File: src/opencode-b.ts",
                    "@@ -1 +1,2 @@",
                    "-// base",
                    "+export const ob1 = 10;",
                    "+export const ob2 = 20;",
                    "*** End Patch",
                  ].join("\n"),
                },
              },
            },
          ],
        },
      },
      meta,
      state,
    );

    const calls = parsed.events.filter(
      (e): e is Extract<SessionEvent, { kind: "tool.call" }> => e.kind === "tool.call",
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]!.eventId).not.toBe(calls[1]!.eventId);
    expect(calls[0]!.fileId).toBe(
      fileIdentityForPath(join(realRepoDir, "src/opencode-a.ts"), false).fileId,
    );
    expect(calls[0]!.linesAdded).toBe(3);
    expect(calls[0]!.linesRemoved).toBe(1);
    expect(calls[1]!.fileId).toBe(
      fileIdentityForPath(join(realRepoDir, "src/opencode-b.ts"), false).fileId,
    );
    expect(calls[1]!.linesAdded).toBe(2);
    expect(calls[1]!.linesRemoved).toBe(1);
  });

  it("grades all seven matured sessions in one sweep however slowly each blame runs", async () => {
    // A clock that charges a full second per record is a machine far slower than
    // any loaded run measured. On the default budget it defers every record after
    // the second, which is the 7-becomes-6 failure made deterministic.
    // NO_BLAME_BUDGET_MS is what keeps the count at 7.
    const sha = runGit(realRepoDir, ["rev-parse", "HEAD"]);
    const committedAtMs = Number(runGit(realRepoDir, ["log", "-1", "--format=%ct"])) * 1000;
    const files = [
      "src/claude.ts",
      "src/codex.ts",
      "src/antigravity.ts",
      "src/gemini.ts",
      "src/cursor.ts",
      "src/opencode-a.ts",
      "src/salidium.ts",
    ];
    const sessionIds = files.map((_, idx) => `sess-slow-0${idx + 1}`);
    files.forEach((path, idx) => {
      recordAttributionPending({
        version: 2,
        sessionId: sessionIds[idx]!,
        agent: "claude-code",
        repoId: "repo-slow-blame",
        repoLabel: "repo",
        toplevel: realRepoDir,
        branch: "main",
        // The base commit adds one `// base` line to each of its eight files.
        commits: [{ sha, added: 8, contested: 0, files: [{ path, added: 1 }] }],
        lastCommitAt: committedAtMs,
      });
    });

    let clockMs = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (clockMs += 1_000));
    let swept: Awaited<ReturnType<typeof sweepAttributedSurvival>>;
    try {
      swept = await sweepAttributedSurvival(
        new Date(committedAtMs + 3 * 86_400_000 + 60_000).toISOString(),
      );
    } finally {
      clock.mockRestore();
    }

    expect(swept.map((s) => s.event.sessionId).sort()).toEqual(sessionIds);
    expect(swept.every((s) => s.event.rung === "3d")).toBe(true);
    expect(swept.every((s) => s.event.fate === "retained")).toBe(true);
    expect(swept.every((s) => s.event.linesSurviving === 1)).toBe(true);
  });

  it("attributes real git commits across all 6 agents + open-ingest (salidium), sweeps 3d/7d/30d rungs, and collapses read paths without inflation", async () => {
    const recordEvent = async (event: SessionEvent) => {
      await appendEvent(event);
    };

    const dayZeroMs = Math.floor(Date.now() / 1000) * 1000 - 2 * 86_400_000;
    const tStart = new Date(dayZeroMs).toISOString();
    const repoIdent = repoIdentityOrCwd(symlinkRepoDir);

    // 1. claude-code session start
    const claudeStartIn = parseClaudeCodeHook({
      hook_event_name: "SessionStart",
      session_id: "sess-claude-01",
      cwd: symlinkRepoDir,
    })!;
    registerSessionStartRepo(claudeStartIn);
    await recordEvent({ ...toSessionStart(claudeStartIn)!, at: tStart });

    // 2. codex session start
    const codexState = initialCodexFileState();
    const codexStartEvs = parseRolloutLine(
      JSON.stringify({
        timestamp: tStart,
        type: "session_meta",
        payload: {
          id: "sess-codex-02",
          cwd: symlinkRepoDir,
          cli_version: "0.144.3",
        },
      }),
      0,
      "rollout-codex.jsonl",
      codexState,
    );
    codexState.startEmitted = true;
    for (const ev of codexStartEvs) await recordEvent(ev);

    // 3. antigravity state (empty metadata cwd)
    const agState = initialAntigravityFileState();

    // 4. gemini-cli session start (project_dir registration)
    const geminiStartRaw = {
      hook_event_name: "SessionStart",
      session_id: "sess-gemini-04",
      project_dir: symlinkRepoDir,
      gemini_version: "0.9.0",
    };
    registerSessionStartRepo(geminiStartRaw);
    await recordEvent({
      ...toSessionStart(parseGeminiCliHook(geminiStartRaw, "start")!)!,
      at: tStart,
    });

    // 5. cursor session start (workspace_roots registration)
    const cursorStartRaw = {
      hook_event_name: "sessionStart",
      conversation_id: "sess-cursor-05",
      cursor_version: "1.7.2",
      workspace_roots: [symlinkRepoDir],
    };
    registerSessionStartRepo(cursorStartRaw);
    await recordEvent({
      ...toSessionStart(parseCursorHook(cursorStartRaw, "start")!)!,
      at: tStart,
    });

    // 6. opencode session start
    const ocMeta = {
      sessionId: "sess-opencode-06",
      directory: symlinkRepoDir,
      agentVersion: "2.1.0",
      createdAt: tStart,
      updatedAt: null,
      idleAt: null,
    };
    const ocState = initialOpenCodeSessionState(ocMeta.sessionId);
    await recordEvent(finishSteps(openCodeSessionStart(ocMeta, ocState))!);

    // 7. Open-ingest orchestrator (`salidium`) session start
    await recordEvent({
      kind: "session.start",
      eventId: "salidium-start-07",
      sessionId: "sess-salidium-07",
      at: tStart,
      repoId: repoIdent.repoId,
      repoLabel: repoIdent.repoLabel,
      agent: "salidium",
      agentVersion: "1.0.0",
      capabilities: {
        hasTokens: false,
        hasCacheTokens: false,
        cost: "none",
        toolResult: "both",
        endReason: true,
        duration: "measured",
        verification: "both",
        costScope: "call",
        usageWindow: "none",
      },
    });

    const accumulated: Record<string, string[]> = {
      "src/claude.ts": [],
      "src/codex.ts": [],
      "src/antigravity.ts": [],
      "src/gemini.ts": [],
      "src/cursor.ts": [],
      "src/opencode-a.ts": [],
      "src/opencode-b.ts": [],
      "src/salidium.ts": [],
    };
    const landedShas: string[] = [];

    // Run 3 edit + commit rounds (200 lines per file per round -> 600 lines across 3 commits per agent,
    // 1200 lines across 3 commits for OpenCode multi-file ApplyPatch), clearing AGENT_SURVIVAL_FLOOR!
    for (const round of [1, 2, 3]) {
      const tEdit = new Date(dayZeroMs + round * 3_600_000).toISOString();
      const tCommit = new Date(dayZeroMs + round * 3_600_000 + 300_000).toISOString();

      // 1. claude-code relative path via input.cwd
      const claudeBlock = makeBlock("claude", round, 200);
      const claudeEditIn = parseClaudeCodeHook({
        hook_event_name: "PostToolUse",
        session_id: "sess-claude-01",
        cwd: symlinkRepoDir,
        tool_name: "Edit",
        tool_input: {
          file_path: "src/claude.ts",
          old_string: "// base",
          new_string: claudeBlock,
        },
      })!;
      await recordEvent({
        ...toToolCall(claudeEditIn)!,
        eventId: `claude-call-${round}`,
        at: tEdit,
      });

      // 2. codex relative path in patch_apply_end
      const codexBlock = makeBlock("codex", round, 200);
      const codexPatchEvs = parseRolloutLine(
        JSON.stringify({
          timestamp: tEdit,
          type: "event_msg",
          payload: {
            type: "patch_apply_end",
            success: true,
            changes: {
              "src/codex.ts": {
                type: "update",
                unified_diff: `@@ -1 +1,200 @@\n${codexBlock
                  .split("\n")
                  .map((l) => `+${l}`)
                  .join("\n")}\n`,
              },
            },
          },
        }),
        round * 100,
        "rollout-codex.jsonl",
        codexState,
      );
      for (const ev of codexPatchEvs) await recordEvent(ev);

      // 3. antigravity empty-cwd edit
      const agBlock = makeBlock("ag", round, 200);
      const agPlan = parseAntigravityTranscriptLine(
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: tEdit,
          version: "2.0.0",
          tool_calls: [
            {
              name: "edit_file",
              args: {
                Path: join(symlinkRepoDir, "src/antigravity.ts"),
                Target: "// base",
                Replacement: agBlock,
              },
            },
          ],
        }),
        round * 200,
        "sess-antigravity-03",
        agState,
        undefined,
      );
      agState.startEmitted = true;
      const agDone = parseAntigravityTranscriptLine(
        JSON.stringify({
          type: "GENERIC",
          status: "DONE",
          created_at: tEdit,
          content: "Made 1 replacement",
        }),
        round * 200 + 50,
        "sess-antigravity-03",
        agState,
        undefined,
      );
      for (const ev of [...agPlan.events, ...agDone.events]) {
        const normalized =
          ev.kind === "session.start"
            ? { ...ev, repoId: repoIdent.repoId, repoLabel: repoIdent.repoLabel }
            : ev;
        await recordEvent(normalized);
      }

      // 4. gemini-cli relative path via project_dir
      const gemBlock = makeBlock("gem", round, 200);
      const geminiToolIn = parseGeminiCliHook(
        {
          hook_event_name: "AfterTool",
          session_id: "sess-gemini-04",
          project_dir: symlinkRepoDir,
          tool_name: "edit_file",
          tool_input: {
            file_path: "src/gemini.ts",
            old_string: "// base",
            new_string: gemBlock,
          },
          tool_response: { success: true },
        },
        "toolUse",
      )!;
      await recordEvent({
        ...toToolCall(geminiToolIn)!,
        eventId: `gemini-call-${round}`,
        at: tEdit,
      });

      // 5. cursor relative path via workspace_roots
      const curBlock = makeBlock("cur", round, 200);
      const cursorEditIn = parseCursorHook(
        {
          hook_event_name: "afterFileEdit",
          conversation_id: "sess-cursor-05",
          cursor_version: "1.7.2",
          workspace_roots: [symlinkRepoDir],
          file_path: "src/cursor.ts",
          edits: [
            {
              old_string: "// base",
              new_string: curBlock,
            },
          ],
        },
        "toolUse",
      )!;
      await recordEvent({
        ...toToolCall(cursorEditIn)!,
        eventId: `cursor-call-${round}`,
        at: tEdit,
      });

      // 6. opencode multi-file ApplyPatch touching BOTH opencode-a.ts and opencode-b.ts
      const ocaBlock = makeBlock("oca", round, 200);
      const ocbBlock = makeBlock("ocb", round, 200);
      const ocRow = parseOpenCodeMessageRow(
        {
          seq: round,
          type: "assistant",
          time_created: tEdit,
          data: {
            content: [
              {
                type: "tool",
                tool: "apply_patch",
                state: {
                  status: "completed",
                  input: {
                    patchText: [
                      "*** Begin Patch",
                      "*** Update File: src/opencode-a.ts",
                      "@@ -1 +1,200 @@",
                      ...ocaBlock.split("\n").map((l) => `+${l}`),
                      "*** Update File: src/opencode-b.ts",
                      "@@ -1 +1,200 @@",
                      ...ocbBlock.split("\n").map((l) => `+${l}`),
                      "*** End Patch",
                    ].join("\n"),
                  },
                },
              },
            ],
          },
        },
        ocMeta,
        ocState,
      );
      for (const ev of ocRow.events) await recordEvent(ev);

      // 7. salidium open-ingest edit
      const salBlock = makeBlock("sal", round, 200);
      const salidiumFile = fileIdentityForPath(join(symlinkRepoDir, "src/salidium.ts"), false);
      await recordEvent({
        kind: "tool.call",
        eventId: `salidium-edit-${round}`,
        sessionId: "sess-salidium-07",
        at: tEdit,
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        linesAdded: 200,
        linesRemoved: 0,
        fileId: salidiumFile.fileId,
        dirId: salidiumFile.dirId,
        ...(salidiumFile.fileCategory !== undefined ? { fileCategory: salidiumFile.fileCategory } : {}),
      });

      accumulated["src/claude.ts"]!.push(claudeBlock);
      accumulated["src/codex.ts"]!.push(codexBlock);
      accumulated["src/antigravity.ts"]!.push(agBlock);
      accumulated["src/gemini.ts"]!.push(gemBlock);
      accumulated["src/cursor.ts"]!.push(curBlock);
      accumulated["src/opencode-a.ts"]!.push(ocaBlock);
      accumulated["src/opencode-b.ts"]!.push(ocbBlock);
      accumulated["src/salidium.ts"]!.push(salBlock);

      for (const [rel, blocks] of Object.entries(accumulated)) {
        writeFileSync(join(realRepoDir, rel), `${blocks.join("\n")}\n`, "utf8");
      }
      runGit(realRepoDir, ["add", "-A"]);
      const sha = runGit(realRepoDir, ["commit", "-m", `secret-multi-agent-commit-${round}`], {
        GIT_AUTHOR_DATE: tCommit,
        GIT_COMMITTER_DATE: tCommit,
      });
      landedShas.push(sha);
    }

    const lastCommitMs = dayZeroMs + 3 * 3_600_000 + 300_000;
    const watcherMs = lastCommitMs + 3_600_000;

    // Fold file-touch ledger from events.jsonl and run the real commit watcher!
    const folded = await syncLedger(watcherMs);
    const { state: nextState, results: attributed } = await sweepCommitAttribution(
      folded,
      watcherMs,
      emptyWatchState(),
    );
    saveWatchState(nextState);
    expect(attributed).toHaveLength(1);
    for (const session of attributed[0]!.sessions) {
      recordAttributionPending(pendingFromAttribution(attributed[0]!, session));
    }

    const expectedSessions = [
      "sess-claude-01",
      "sess-codex-02",
      "sess-antigravity-03",
      "sess-gemini-04",
      "sess-cursor-05",
      "sess-opencode-06",
      "sess-salidium-07",
    ];
    expect(attributed[0]!.sessions.map((s) => s.sessionId).sort()).toEqual(
      [...expectedSessions].sort(),
    );
    const ocAttributed = attributed[0]!.sessions.find(
      (s) => s.sessionId === "sess-opencode-06",
    );
    expect(ocAttributed?.commits).toHaveLength(3);
    expect(ocAttributed?.commits[0]?.files).toHaveLength(2);

    // Sweep at +3d, +7d, and +30d past lastCommitMs!
    const DAY_MS = 86_400_000;
    for (const [daysAhead, expectedRung] of [
      [3, "3d"],
      [7, "7d"],
      [30, "30d"],
    ] as const) {
      const horizonIso = new Date(lastCommitMs + daysAhead * DAY_MS + 60_000).toISOString();
      const swept = await sweepAttributedSurvival(horizonIso);
      expect(swept).toHaveLength(7);
      expect(swept.every((s) => s.event.rung === expectedRung)).toBe(true);
      expect(swept.map((s) => s.event.sessionId).sort()).toEqual(
        [...expectedSessions].sort(),
      );

      for (const item of swept) {
        const serialized = JSON.stringify(item.event);
        for (const sha of landedShas) {
          expect(serialized).not.toContain(sha);
        }
        expect(serialized).not.toContain("acme-repo");
        expect(serialized).not.toContain("secret-multi-agent-commit");
        expect(serialized).not.toContain("src/");
        await recordEvent(item.event);
        markPendingEmitted(item.pendingPath, item.event.rung, item.event.eventId);
      }
      // Immediate re-sweep at same horizon emits nothing (idempotent cursor state).
      expect(await sweepAttributedSurvival(horizonIso)).toHaveLength(0);
    }

    // Verify read-path collapse across local overview, local sessionOutcome, and local private repo_scoreboard!
    const nowMs = lastCommitMs + 31 * DAY_MS;
    const overview90d = buildLocalOverview({
      directory: stateDir,
      rangeDays: 90,
      nowMs,
    });
    // 7 sessions x 3 rungs = 21 session.linesurvival rows in the 90d window,
    // collapsed to 7 sessions (6 agents x 600 lines + opencode x 1200 lines = 4800 lines total, NOT 14400!).
    expect(overview90d.outcomes.lineSurvival.sessionsRated).toBe(7);
    expect(overview90d.outcomes.lineSurvival.linesAuthored).toBe(4800);
    expect(overview90d.outcomes.lineSurvival.linesSurviving).toBe(4800);
    expect(overview90d.tools.agentOutcomes).toHaveLength(7);
    expect(overview90d.tools.agentOutcomesUnusable).toBe(0);
    expect(overview90d.tools.agentOutcomes[0]?.agent).toBe("opencode");
    expect(overview90d.tools.agentOutcomes[0]?.linesAuthored).toBe(1200);
    expect(overview90d.tools.agentOutcomes[0]?.linesSurviving).toBe(1200);

    for (const unpricedAgent of ["cursor", "salidium"]) {
      const row = overview90d.tools.agentOutcomes.find((a) => a.agent === unpricedAgent);
      expect(row).toBeDefined();
      expect(row!.ratedCostUsd).toBeNull();
      expect(row!.costPerSurvivingLine).toBeNull();
    }

    const ocOutcome = buildLocalSessionOutcome("sess-opencode-06", {
      directory: stateDir,
      nowMs,
    });
    expect(ocOutcome?.lineSurvival?.rung).toBe("30d");
    expect(ocOutcome?.lineSurvival?.linesAuthored).toBe(1200);
    expect(ocOutcome?.lineSurvival?.linesSurviving).toBe(1200);

    // Private integration queries (`repo_scoreboard` & `get_session_outcome`) also collapse to 30d without 3x inflation!
    const apiAudience = "http://127.0.0.1:4318/api/v1";
    const created = createLocalIntegrationCredential({
      directory: stateDir,
      audience: apiAudience,
      scopes: ["period:read", "sessions:read", "replay:read"],
      expiresAt: new Date(nowMs + 86_400_000).toISOString(),
      nowMs,
    });
    const authPeriod = authorizeLocalIntegrationCredential(
      `Bearer ${created.token}`,
      {
        directory: stateDir,
        audience: apiAudience,
        scope: "period:read",
        routeClass: "aggregate",
        nowMs,
      },
    );
    expect(authPeriod.ok).toBe(true);
    if (!authPeriod.ok) throw new Error(authPeriod.reason);

    const scoreboard = await queryLocalPrivateRepoScoreboard(
      authPeriod.principal,
      { rangeDays: 90 },
      { directory: stateDir, now: new Date(nowMs) },
    );
    expect(scoreboard.scoreboard).not.toBeNull();
    const totalScoreboardAuthored = scoreboard.scoreboard!.byAgent.reduce(
      (sum, row) => sum + row.linesAuthored,
      0,
    );
    expect(totalScoreboardAuthored).toBe(4800);

    const authSessions = authorizeLocalIntegrationCredential(
      `Bearer ${created.token}`,
      {
        directory: stateDir,
        audience: apiAudience,
        scope: "sessions:read",
        routeClass: "read",
        nowMs,
      },
    );
    expect(authSessions.ok).toBe(true);
    if (!authSessions.ok) throw new Error(authSessions.reason);

    const listed = queryLocalPrivateSessions(authSessions.principal, {
      directory: stateDir,
      limit: 20,
      cursor: null,
      now: new Date(nowMs),
    });
    expect(listed.items.length).toBe(7);
    const privOutcome = await queryLocalPrivateOutcome(
      authSessions.principal,
      listed.items[0]!.sessionRef,
      { directory: stateDir, now: new Date(nowMs) },
    );
    expect(privOutcome.outcome?.lineSurvival?.rung).toBe("30d");
  });
});
