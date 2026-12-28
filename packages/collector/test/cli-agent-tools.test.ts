import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { SessionEvent } from "@seorak/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/cli.ts";
import {
  blockingReasonsForReceipt,
  buildCliFleet,
  buildCliPreflight,
  buildCliScoreboard,
  buildCliVerify,
  cmdEmit,
  formatFleetLines,
  inspectUnifiedDiffHygiene,
} from "../src/cli-agent-tools.ts";
import { repoIdentity } from "../src/git.ts";
import { appendLocalEvent, appendLocalEvents, openLocalHistory } from "../src/local-store.ts";
import { localHistoryDatabasePath } from "../src/paths.ts";
import { FIXTURE_PRICED_MODEL, FIXTURE_UNPRICED_MODEL } from "./support/local-history-fixture.ts";

const REPO_A = "a".repeat(64);
const REPO_B = "b".repeat(64);
const FILE_1 = "1".repeat(64);
const FILE_2 = "2".repeat(64);

const sandboxes: string[] = [];

function sandbox(): string {
  const path = mkdtempSync(join(tmpdir(), "seorak-cli-agent-tools-"));
  sandboxes.push(path);
  return path;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const path of sandboxes.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

function startEvent(
  sessionId: string,
  at: string,
  options: {
    agent?: string;
    repoId?: string;
    repoLabel?: string;
    parentSessionId?: string;
    rootSessionId?: string;
    depth?: number;
  } = {},
): SessionEvent {
  return {
    kind: "session.start",
    eventId: `${sessionId}-start`,
    sessionId,
    at,
    repoId: options.repoId ?? REPO_A,
    repoLabel: options.repoLabel ?? "alpha-repo",
    agent: options.agent ?? "claude-code",
    agentVersion: "1.0.0",
    ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
    ...(options.rootSessionId ? { rootSessionId: options.rootSessionId } : {}),
    ...(options.depth !== undefined ? { depth: options.depth } : {}),
    capabilities: {
      hasTokens: true,
      hasCacheTokens: true,
      cost: "estimated",
      toolResult: "both",
      endReason: true,
      duration: "measured",
      verification: "both",
      costScope: options.agent === "codex" ? "session" : "call",
      usageWindow: options.agent === "codex" ? "ratio" : "count",
    },
  };
}

const HOUR_MS = 3_600_000;

/**
 * A machine.load reading taken at `atMs` on an 8-core machine at load 10.2, so
 * preflight reads it as saturated. The bucket is the UTC hour that holds the
 * reading, as the machine daemon stamps it. The schema rejects a bucket later
 * than `at`, so a bucket taken from any later instant would make the reading
 * vanish whenever that instant is in the next hour.
 */
function saturatedMachineLoad(atMs: number): SessionEvent {
  const at = new Date(atMs).toISOString();
  return {
    kind: "machine.load",
    eventId: "cli-machine-1",
    sessionId: "machine:cli-device",
    at,
    deviceId: "cli-device",
    bucket: new Date(Math.floor(atMs / HOUR_MS) * HOUR_MS).toISOString(),
    hardware: {
      chip: "Test Silicon",
      physicalCores: 8,
      logicalCores: 8,
      memoryBytes: 17_179_869_184,
      platform: "darwin",
      arch: "arm64",
    },
    latestLoad1m: 10.2,
    latestSwapUsedBytes: 1_048_576,
    observedSeconds: 120,
    saturatedSeconds: 30,
    peakLoad1m: 11.0,
    peakAt: at,
    peakSwapBytes: 1_048_576,
    unattributedCoreSeconds: 5,
    byProject: [],
    byAgent: [],
    saturationWindows: [],
  };
}

describe("cli-agent-tools subcommands", () => {
  it("classifies unified diff hygiene counts without retaining paths or code", () => {
    const sampleDiff = [
      "diff --git a/test/auth.spec.ts b/test/auth.spec.ts",
      "deleted file mode 100644",
      "--- a/test/auth.spec.ts",
      "+++ /dev/null",
      "@@ -1,4 +0,0 @@",
      "-  it('rejects expired tokens', () => {",
      "-    expect(true).toBe(true);",
      "-  });",
      "diff --git a/src/service.ts b/src/service.ts",
      "--- a/src/service.ts",
      "+++ b/src/service.ts",
      "@@ -10,2 +10,5 @@",
      "+  // @ts-expect-error temporary workaround",
      "+  // eslint-disable-next-line no-explicit-any",
      "+  it.skip('skips flaky check', () => {});",
    ].join("\n");

    const hygiene = inspectUnifiedDiffHygiene(sampleDiff);
    expect(hygiene).toEqual({
      diffInspected: true,
      testFilesDeleted: 1,
      testCasesDeleted: 1,
      skipsAdded: 1,
      suppressionsAdded: 2,
      assertionsWeakened: 0,
      gateFilesModified: 0,
      emptyCatchesAdded: 0,
    });

    const v2Reasons = blockingReasonsForReceipt({
      status: "hygiene_warning",
      editCalls: 1,
      verifiedKinds: ["test"],
      verificationRunsTotal: 1,
      verificationRunsPassed: 1,
      lastVerificationPassed: true,
      unverifiedEditsAfterCheck: 0,
      hygiene: {
        diffInspected: true,
        testFilesDeleted: 0,
        testCasesDeleted: 0,
        skipsAdded: 0,
        suppressionsAdded: 0,
        editThrashFiles: 0,
        assertionsWeakened: 2,
        gateFilesModified: 1,
        emptyCatchesAdded: 1,
      },
    });
    expect(v2Reasons).toEqual([
      "assertions_weakened",
      "gate_files_modified",
      "empty_catches_added",
    ]);
  });

  it("computes preflight, verify, scoreboard, and fleet from local history and supports --json", async () => {
    const dir = sandbox();
    const nonGitCwd = sandbox();
    const nowMs = Date.now();
    const ago = (ms: number) => new Date(nowMs - ms).toISOString();

    const events: SessionEvent[] = [
      saturatedMachineLoad(nowMs - 30_000),
      startEvent("root-s", ago(120_000), { agent: "claude-code", repoId: REPO_A }),
      {
        kind: "tool.call",
        eventId: "root-edit-1",
        sessionId: "root-s",
        at: ago(15_000),
        toolName: "Edit",
        errored: false,
        fileId: FILE_1,
        fileLabel: "router.ts",
        fileCategory: "source",
        linesAdded: 10,
        linesRemoved: 2,
        inputTokens: 300,
        outputTokens: 60,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        models: [
          {
            model: "claude-opus-4-5",
            inputTokens: 300,
            outputTokens: 60,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0,
          },
        ],
      },
      {
        kind: "tool.call",
        eventId: "root-test-1",
        sessionId: "root-s",
        at: ago(10_000),
        toolName: "Bash",
        errored: false,
        verificationKind: "test",
        verificationPassed: true,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
      {
        kind: "tool.call",
        eventId: "root-edit-after-test",
        sessionId: "root-s",
        at: ago(5_000),
        toolName: "Edit",
        errored: false,
        fileId: FILE_2,
        linesAdded: 3,
        linesRemoved: 0,
        inputTokens: 50,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
      startEvent("child-s", ago(90_000), {
        agent: "codex",
        repoId: REPO_A,
        parentSessionId: "root-s",
        rootSessionId: "root-s",
        depth: 1,
      }),
      {
        kind: "tool.call",
        eventId: "child-edit-1",
        sessionId: "child-s",
        at: ago(8_000),
        toolName: "ApplyPatch",
        errored: false,
        fileId: FILE_1,
        linesAdded: 4,
        linesRemoved: 1,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
      startEvent("other-repo-s", ago(80_000), {
        agent: "gemini-cli",
        repoId: REPO_B,
        repoLabel: "beta-repo",
      }),
      {
        kind: "tool.call",
        eventId: "other-repo-check",
        sessionId: "other-repo-s",
        at: ago(12_000),
        toolName: "Bash",
        errored: false,
        verificationKind: "typecheck",
        verificationPassed: true,
        inputTokens: 80,
        outputTokens: 15,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
    ];
    for (const event of events) appendLocalEvent(event, dir);

    const preflight = buildCliPreflight({ cwd: nonGitCwd, directory: dir, nowMs });
    expect(preflight.status).toBe("congested");
    expect(preflight.verdict).toBe("hold");
    expect(preflight.blockingReasons).toEqual(["machine_saturated"]);
    expect(preflight.cautionReasons).toEqual([
      "same_tree_file_collision",
      "concurrent_active_sessions",
    ]);
    expect(preflight.resources.observed).toBe(false);
    expect(preflight.recommendation).toBe("caution_machine_full");
    expect(preflight.activeSessions).toHaveLength(3);
    expect(preflight.activeSubagents).toBe(1);
    expect(preflight.activeFileCollisions).toBe(1);
    expect(preflight.collisions[0]).toMatchObject({
      repoLabel: "alpha-repo",
      overlappingFileCount: 1,
      sameRootTree: true,
    });

    const verifiedRoot = buildCliVerify({
      sessionId: "root-s",
      cwd: nonGitCwd,
      directory: dir,
      nowMs,
    });
    expect(verifiedRoot).not.toBeNull();
    expect(verifiedRoot!.status).toBe("stale_verification");
    expect(verifiedRoot!.readyToFinish).toBe(false);
    expect(verifiedRoot!.blockingReasons).toContain("stale_verification_after_edit");
    expect(verifiedRoot!.handoff.verdict).toBe("blocked");
    expect(verifiedRoot!.advisoryReasons).toContain("diff_not_inspected");
    expect(verifiedRoot!.resources.observed).toBe(false);

    const verifiedClean = buildCliVerify({
      sessionId: "other-repo-s",
      cwd: nonGitCwd,
      directory: dir,
      nowMs,
    });
    expect(verifiedClean?.readyToFinish).toBe(true);
    expect(verifiedClean?.blockingReasons).toEqual([]);
    expect(verifiedClean?.advisoryReasons).toEqual([]);
    expect(verifiedClean?.handoff).toEqual({
      verdict: "ready",
      blockingReasons: [],
      advisoryReasons: [],
    });

    const scoreboard = buildCliScoreboard({
      rangeDays: 30,
      all: true,
      cwd: nonGitCwd,
      directory: dir,
      nowMs,
    });
    expect(scoreboard.verificationKindsObserved.map((v) => v.kind)).toEqual([
      "test",
      "typecheck",
    ]);
    expect(scoreboard.reworkHotspotCount).toBe(1);
    expect(scoreboard.byAgent.length).toBeGreaterThanOrEqual(2);

    const fleet = buildCliFleet({ directory: dir, nowMs });
    expect(fleet.activeCount).toBe(3);
    expect(fleet.subagentCount).toBe(1);
    expect(fleet.trees).toHaveLength(1);
    expect(fleet.trees[0]).toMatchObject({
      rootSessionId: "root-s",
      totalNodes: 2,
      activeNodes: 2,
      maxDepth: 1,
    });
    expect(fleet.collisions).toHaveLength(1);
    expect(fleet.collisions[0]).toMatchObject({
      fileLabel: "router.ts",
      sameRootTree: true,
    });

    // Exercise top-level `run(...)` CLI integration for --json and human modes.
    const prevDir = process.env.SEORAK_DIR;
    process.env.SEORAK_DIR = dir;
    try {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      await expect(
        run(["preflight", "--cwd", nonGitCwd, "--json"]),
      ).resolves.toBe(0);
      expect(JSON.parse(log.mock.calls.flat().join("\n"))).toMatchObject({
        status: "congested",
        recommendation: "caution_machine_full",
      });

      log.mockClear();
      await expect(
        run(["verify", "--session", "root-s", "--cwd", nonGitCwd, "--json"]),
      ).resolves.toBe(0);
      expect(JSON.parse(log.mock.calls.flat().join("\n"))).toMatchObject({
        sessionId: "root-s",
        readyToFinish: false,
      });

      log.mockClear();
      await expect(
        run(["scoreboard", "--days", "30", "--all", "--json"]),
      ).resolves.toBe(0);
      expect(JSON.parse(log.mock.calls.flat().join("\n"))).toMatchObject({
        rangeDays: 30,
        reworkHotspotCount: 1,
      });

      log.mockClear();
      await expect(run(["fleet", "--json"])).resolves.toBe(0);
      expect(JSON.parse(log.mock.calls.flat().join("\n"))).toMatchObject({
        activeCount: 3,
        subagentCount: 1,
      });
    } finally {
      if (prevDir === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = prevDir;
    }
  });

  it("prints one survival rung per session and counts a zero-call session measured before the window", async () => {
    const dir = sandbox();
    const nowMs = Date.now();
    const daysAgo = (days: number) => new Date(nowMs - days * 24 * HOUR_MS).toISOString();
    const survival = (
      rung: "3d" | "7d" | "30d",
      days: number,
      linesSurviving: number,
    ): SessionEvent => ({
      kind: "session.linesurvival",
      eventId: `graded-${rung}`,
      sessionId: "graded",
      at: daysAgo(days),
      repoId: REPO_A,
      gitContext: "clean",
      rung,
      fate: "retained",
      commitsChecked: 3,
      linesAuthored: 100,
      linesSurviving,
    });
    const events: SessionEvent[] = [
      startEvent("graded", daysAgo(36)),
      {
        kind: "tool.call",
        eventId: "graded-resumed",
        sessionId: "graded",
        at: daysAgo(2),
        toolName: "Read",
        errored: false,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
      survival("3d", 29, 90),
      survival("7d", 28, 80),
      survival("30d", 5, 40),
      startEvent("quiet", daysAgo(60), { agent: "codex" }),
      {
        kind: "session.tokens",
        eventId: "quiet-tokens",
        sessionId: "quiet",
        at: daysAgo(59),
        models: [
          {
            model: "gpt-5-codex",
            inputTokens: 500,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        ],
      },
      {
        kind: "session.notification",
        eventId: "quiet-notified",
        sessionId: "quiet",
        at: daysAgo(1),
        notificationType: "idle_prompt",
      },
    ];
    expect(appendLocalEvents(events, dir)).toBe(events.length);

    const prevDir = process.env.SEORAK_DIR;
    process.env.SEORAK_DIR = dir;
    try {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      await expect(run(["scoreboard", "--days", "30", "--all"])).resolves.toBe(0);
      const printed = log.mock.calls.flat().join("\n");
      expect(printed).toContain("  claude-code: 1 sessions, ship n/a, survival 40%,");
      expect(printed).toContain("  codex: 1 sessions, ship n/a, survival n/a,");
    } finally {
      if (prevDir === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = prevDir;
    }
  });

  it("scopes the scoreboard to the repository it runs in unless --all is given", () => {
    const dir = sandbox();
    const cwd = sandbox();
    execFileSync("git", ["init", "--quiet"], { cwd });
    const repo = repoIdentity(cwd);
    if (repo === null) throw new Error("the sandbox is not a repository");
    const nowMs = Date.now();
    const events = [
      { sessionId: "here", agent: "claude-code", repoId: repo.repoId },
      { sessionId: "elsewhere", agent: "gemini-cli", repoId: REPO_B },
    ].flatMap(({ sessionId, agent, repoId }): SessionEvent[] => [
      startEvent(sessionId, new Date(nowMs - 120_000).toISOString(), { agent, repoId }),
      {
        kind: "tool.call",
        eventId: `${sessionId}-check`,
        sessionId,
        at: new Date(nowMs - 60_000).toISOString(),
        toolName: "Bash",
        errored: false,
        verificationKind: "test",
        verificationPassed: true,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
    ]);
    expect(appendLocalEvents(events, dir)).toBe(events.length);

    const here = buildCliScoreboard({ cwd, directory: dir, nowMs });
    expect(here.scope).toBe(repo.repoLabel);
    expect(here.byAgent.map((row) => row.agent)).toEqual(["claude-code"]);
    expect(here.verificationKindsObserved).toEqual([
      { kind: "test", runs: 1, passed: 1, passRate: 1 },
    ]);

    const everywhere = buildCliScoreboard({ all: true, cwd, directory: dir, nowMs });
    expect(everywhere.scope).toBe("portfolio");
    expect(everywhere.byAgent.map((row) => row.agent)).toEqual(["claude-code", "gemini-cli"]);
  });

  it("answers an empty scoreboard, and creates no history, on a machine that captured nothing", () => {
    const dir = sandbox();
    expect(buildCliScoreboard({ all: true, directory: dir })).toEqual({
      rangeDays: 30,
      scope: "portfolio",
      verificationKindsObserved: [],
      reworkHotspotCount: 0,
      topReworkFilesCount: 0,
      staleVerificationSessions: 0,
      integrity: {
        sessionsEvaluated: 0,
        cleanCount: 0,
        staleVerificationCount: 0,
        hygieneWarningCount: 0,
        unverifiedCount: 0,
        rescueCount: 0,
      },
      byAgent: [],
      byModel: [],
    });
    expect(existsSync(localHistoryDatabasePath(dir))).toBe(false);
  });

  it("inspects the working tree only when no stored receipt still holds, and a given diff always", () => {
    const dir = sandbox();
    const cwd = sandbox();
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
        { cwd, env: { ...process.env, GIT_COMMITTER_DATE: "2026-12-01T09:00:00Z" } },
      );
    git("init", "--quiet");
    writeFileSync(join(cwd, "auth.test.ts"), "it('expires', () => {});\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "base");
    writeFileSync(join(cwd, "auth.test.ts"), "it.skip('expires', () => {});\n");
    const repo = repoIdentity(cwd);
    if (repo === null) throw new Error("the sandbox is not a repository");

    const nowMs = Date.now();
    const ago = (ms: number) => new Date(nowMs - ms).toISOString();
    const check = (suffix: string, at: string): SessionEvent => ({
      kind: "tool.call",
      eventId: `run-${suffix}`,
      sessionId: "run",
      at,
      toolName: "Bash",
      errored: false,
      verificationKind: "test",
      verificationPassed: true,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
    });
    const verify = (diffText?: string) =>
      buildCliVerify({
        sessionId: "run",
        cwd,
        directory: dir,
        nowMs,
        ...(diffText === undefined ? {} : { diffText }),
      })?.receipt;

    appendLocalEvents(
      [startEvent("run", ago(60_000), { repoId: repo.repoId }), check("check", ago(50_000))],
      dir,
    );
    expect(verify()).toMatchObject({
      status: "hygiene_warning",
      hygiene: { diffInspected: true, skipsAdded: 1 },
    });

    const stored = {
      status: "clean",
      editCalls: 7,
      verifiedKinds: ["test"],
      verificationRunsTotal: 1,
      verificationRunsPassed: 1,
      lastVerificationPassed: true,
      unverifiedEditsAfterCheck: 0,
      hygiene: {
        diffInspected: true,
        testFilesDeleted: 0,
        testCasesDeleted: 0,
        skipsAdded: 0,
        suppressionsAdded: 0,
        editThrashFiles: 0,
        assertionsWeakened: 0,
        gateFilesModified: 0,
        emptyCatchesAdded: 0,
      },
    } satisfies NonNullable<ReturnType<typeof verify>>;
    appendLocalEvents(
      [
        {
          kind: "session.integrity",
          eventId: "run-receipt",
          sessionId: "run",
          at: ago(40_000),
          repoId: repo.repoId,
          repoLabel: repo.repoLabel,
          receipt: stored,
        },
      ],
      dir,
    );
    expect(verify()).toEqual(stored);
    expect(verify("")).toMatchObject({ editCalls: 0, hygiene: { skipsAdded: 0 } });

    appendLocalEvents([check("later-check", ago(30_000))], dir);
    expect(verify()).toMatchObject({
      status: "hygiene_warning",
      hygiene: { diffInspected: true, skipsAdded: 1 },
    });
  });

  it("reads a saturated reading from the previous hour when preflight runs in the first seconds of the next", () => {
    const dir = sandbox();
    // Ten seconds past a UTC hour, so the 30 s old reading sits in the hour before.
    const nowMs = Date.UTC(2026, 10, 20, 10, 0, 10);
    appendLocalEvent(saturatedMachineLoad(nowMs - 30_000), dir, nowMs);

    const preflight = buildCliPreflight({ cwd: sandbox(), directory: dir, nowMs });
    expect(preflight.machine).toEqual({
      observed: true,
      latestLoad1m: 10.2,
      logicalCores: 8,
      saturated: true,
      swapUsedBytes: 1_048_576,
    });
    expect(preflight.status).toBe("congested");
    expect(preflight.recommendation).toBe("caution_machine_full");
  });

  it("validates and emits events via --local, loopback HTTP /v1/ingest, and offline fallback while blocking unsafe keys", async () => {
    const dir = sandbox();
    const prevDir = process.env.SEORAK_DIR;
    const prevHome = process.env.HOME;
    process.env.SEORAK_DIR = dir;
    process.env.HOME = dir;

    const validStart: SessionEvent = startEvent(
      "emit-session-1",
      new Date().toISOString(),
      { agent: "salidium" },
    );

    try {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const err = vi.spyOn(console, "error").mockImplementation(() => {});

      // 1. Block un-allowlisted raw content before touching disk or network.
      const unsafePayload = JSON.stringify({
        ...validStart,
        promptText: "secret user prompt",
      });
      await expect(
        cmdEmit([], { event: unsafePayload, local: true, json: true }),
      ).resolves.toBe(1);
      expect(JSON.parse(log.mock.calls.flat().join("\n"))).toMatchObject({
        ok: false,
      });

      // 2. Append locally when --local is passed.
      log.mockClear();
      const filePath = join(dir, "batch.json");
      writeFileSync(filePath, JSON.stringify([validStart]), "utf8");
      await expect(
        run(["emit", "--file", filePath, "--local", "--json"]),
      ).resolves.toBe(0);
      expect(JSON.parse(log.mock.calls.flat().join("\n"))).toMatchObject({
        ok: true,
        mode: "local",
        accepted: 1,
      });

      const db = openLocalHistory(dir);
      try {
        const row = db
          .prepare("SELECT agent FROM local_session WHERE session_id = ?")
          .get("emit-session-1") as { agent?: string } | undefined;
        expect(row?.agent).toBe("salidium");
      } finally {
        db.close();
      }

      // 3. POST to loopback /v1/ingest when --url points to a live loopback server.
      const receivedBatches: unknown[] = [];
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          receivedBatches.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ accepted: 1 }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      try {
        log.mockClear();
        await expect(
          cmdEmit(
            [],
            {
              stdin: true,
              url: `http://127.0.0.1:${port}/v1/ingest`,
              json: true,
            },
            { readStdin: () => JSON.stringify(validStart) },
          ),
        ).resolves.toBe(0);
        expect(JSON.parse(log.mock.calls.flat().join("\n"))).toMatchObject({
          ok: true,
          mode: "http",
          accepted: 1,
        });
        expect(receivedBatches).toHaveLength(1);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }

      // 4. Refuse non-loopback --url to prevent external exfiltration.
      err.mockClear();
      await expect(
        run([
          "emit",
          "--file",
          filePath,
          "--url",
          "https://example.invalid/v1/ingest",
        ]),
      ).resolves.toBe(1);
      expect(err.mock.calls.flat().join("\n")).toContain("non-loopback");
    } finally {
      if (prevDir === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = prevDir;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("supports --version, seorak open --print, bare summary, fleet waiting time, and verify --strict", async () => {
    const dir = sandbox();
    const prevDir = process.env.SEORAK_DIR;
    const prevHome = process.env.HOME;
    process.env.SEORAK_DIR = dir;
    process.env.HOME = dir;
    const nowMs = Date.now();
    const startedAt = new Date(nowMs - 5 * 60_000).toISOString();
    const waitingAt = new Date(nowMs - 2 * 60_000).toISOString();

    const seedEvents: SessionEvent[] = [
      startEvent("wait-sess", startedAt, { agent: "claude-code" }),
      {
        kind: "tool.call",
        eventId: "wait-sess-edit",
        sessionId: "wait-sess",
        at: new Date(nowMs - 3 * 60_000).toISOString(),
        toolName: "Edit",
        errored: false,
        fileId: FILE_1,
        fileCategory: "source",
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.02,
      },
      {
        kind: "session.notification",
        eventId: "wait-sess-notif",
        sessionId: "wait-sess",
        at: waitingAt,
        notificationType: "permission_prompt",
      },
    ];
    for (const ev of seedEvents) appendLocalEvent(ev, dir);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      // --version
      await expect(run(["--version"])).resolves.toBe(0);
      expect(log.mock.calls.flat().join("\n")).toMatch(/^seorak \d+\.\d+\.\d+/);

      // seorak open --print
      log.mockClear();
      await expect(run(["open", "--print"])).resolves.toBe(0);
      expect(log.mock.calls.flat().join("\n").trim()).toBe("http://127.0.0.1:4317/dashboard");

      // bare seorak one-shot summary
      log.mockClear();
      await expect(run([])).resolves.toBe(0);
      const summaryOut = log.mock.calls.flat().join("\n");
      expect(summaryOut).toContain("http://127.0.0.1:4317/dashboard");
      expect(summaryOut).toContain("waiting on you for 2m");

      // fleet awaitingInput wait duration
      const fleet = buildCliFleet({ directory: dir, nowMs });
      expect(fleet.awaitingInputCount).toBe(1);
      expect(fleet.activeSessions[0]?.awaitingInput).toBe(true);
      expect(fleet.activeSessions[0]?.waitingSeconds).toBe(120);
      expect(formatFleetLines(fleet).join("\n")).toContain("waiting on you for 2m");

      // verify --strict exits nonzero for unverified edits
      log.mockClear();
      await expect(
        run(["verify", "--session", "wait-sess", "--strict", "--json"]),
      ).resolves.toBe(1);
    } finally {
      if (prevDir === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = prevDir;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  const PART = "$0.05 est. (partial: some model usage was unpriced)";
  it.each([
    ["every model has a price", [[FIXTURE_PRICED_MODEL], [FIXTURE_PRICED_MODEL]], "$0.10 est.", "$0.10 estimated"],
    ["a session has no price", [[FIXTURE_PRICED_MODEL], [FIXTURE_UNPRICED_MODEL]], PART, "$0.05 estimated (partial: some usage was unpriced)"],
    // The price table lists this one as a model without a published price.
    ["one model of a session has no price", [[FIXTURE_PRICED_MODEL, "composer-2.5"]], PART, "$0.05 estimated (partial: some usage was unpriced)"],
    ["no model has a price", [[FIXTURE_UNPRICED_MODEL]], "unpriced", "unpriced"],
  ])("marks a cost in the summary as partial only when it is: %s", async (_case, sessions, period, history) => {
    const dir = sandbox();
    vi.stubEnv("SEORAK_DIR", dir);
    vi.stubEnv("HOME", dir);
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const usage = { inputTokens: 10_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
    appendLocalEvents(
      sessions.flatMap((models, index): SessionEvent[] => [
        startEvent(`s${index}`, at(5)),
        ...models.map((model, call): SessionEvent => ({
          kind: "tool.call",
          eventId: `s${index}-call-${call}`,
          sessionId: `s${index}`,
          at: at(4),
          toolName: "Read",
          errored: false,
          ...usage,
          models: [{ model, ...usage }],
        })),
      ]),
      dir,
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(run(["--days", "7"])).resolves.toBe(0);
    const lines = log.mock.calls.flat();
    expect(lines).toContain(`  last 7d: ${sessions.length} sessions, ${period}`);
    expect(lines).toContain(`  history: ${sessions.length} sessions, ${sessions.flat().length} tool calls, ${history}`);

    log.mockClear();
    await expect(run(["--days", "7", "--json"])).resolves.toBe(0);
    const { window } = JSON.parse(log.mock.calls.flat().join("\n"));
    expect(window.costPartial).toBe(period === "$0.10 est." ? undefined : true);
  });

  it("marks the cost of an agent in the scoreboard as partial only when a model of its own has no price", async () => {
    const dir = sandbox();
    vi.stubEnv("SEORAK_DIR", dir);
    vi.stubEnv("HOME", dir);
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const usage = { inputTokens: 10_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
    const session = (sessionId: string, agent: string, models: string[]): SessionEvent[] => [
      { ...startEvent(sessionId, at(5)), agent } as SessionEvent,
      {
        kind: "tool.call",
        eventId: `${sessionId}-call`,
        sessionId,
        at: at(4),
        toolName: "Read",
        errored: false,
        ...usage,
        models: models.map((model) => ({ model, ...usage })),
      },
    ];
    appendLocalEvents(
      [
        ...session("whole", "claude-code", [FIXTURE_PRICED_MODEL]),
        ...session("part", "gemini-cli", [FIXTURE_PRICED_MODEL, FIXTURE_UNPRICED_MODEL]),
        ...session("none", "opencode", [FIXTURE_UNPRICED_MODEL]),
      ],
      dir,
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(run(["scoreboard", "--days", "7", "--all"])).resolves.toBe(0);
    const costs = log.mock.calls.flat().flatMap((line) => /^  ([a-z-]+): \d+ sessions.*, (cost .*)$/.exec(String(line))?.slice(1).join(" ") ?? []);
    expect(costs.sort()).toEqual([
      "claude-code cost $0.05",
      "gemini-cli cost $0.05 (partial: some model usage was unpriced)",
      "opencode cost unpriced",
    ]);
  });
});
