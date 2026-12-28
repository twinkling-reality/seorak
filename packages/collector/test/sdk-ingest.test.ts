import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { INTEGRATION_API_VERSION, usageCounts, type OverviewSnapshot, type SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SeorakIngestClient,
  SeorakIngestError,
  readOrCreateRepoSalt,
  registerLocalRepo,
  resolveRepoIdentity,
  safeLabel,
  saltedFileId,
  saltedRepoId,
  sanitizeModelId,
  sanitizeToolName,
  sessionEnd,
  sessionIntegrity,
  sessionPrompt,
  sessionStart,
  sessionTokens,
  sessionTurn,
  toolCall,
  type ToolCallModelUsage,
} from "../sdk/seorak-ingest.ts";
import { checkEmittable } from "../src/append.ts";
import { run } from "../src/cli.ts";
import { fileIdentityForPath } from "../src/file-id.ts";
import { repoIdentity } from "../src/git.ts";
import { issueLocalIntegrationCredential } from "../src/local-integration-management.ts";
import { LOCAL_INTEGRATION_REQUESTS_PER_MINUTE } from "../src/local-integration-store.ts";
import { startLocalPlane, type StartedLocalPlane } from "../src/local-plane.ts";
import { openLocalHistory } from "../src/local-store.ts";
import { freePort } from "./support/free-port.ts";

const SDK_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "sdk");

function initTempGitRepo(repoDir: string): void {
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "engine.ts"), "export const v = 1;\n", "utf8");
  writeFileSync(join(repoDir, "src", "worker.py"), "VALUE = 1\n", "utf8");

  const cleanEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
  ]) {
    delete cleanEnv[key];
  }

  const runGit = (args: string[]) => {
    const res = spawnSync("git", args, {
      cwd: repoDir,
      env: cleanEnv,
      encoding: "utf8",
    });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    }
  };

  runGit(["init", "-b", "main"]);
  runGit(["config", "user.name", "Test Dev"]);
  runGit(["config", "user.email", "dev@example.test"]);
  runGit(["add", "."]);
  runGit(["commit", "-m", "initial commit"]);
}

describe("Zero-Dep TypeScript & Python POST /v1/ingest Emitter SDKs + Repo Registration", () => {
  let sandbox: string;
  let stateDir: string;
  let repoDir: string;
  let plane: StartedLocalPlane | null = null;
  let baseUrl: string;

  const savedDir = process.env.SEORAK_DIR;
  const savedControlDir = process.env.SEORAK_CONTROL_DIR;
  const savedCapture = process.env.SEORAK_CAPTURE;

  beforeEach(async () => {
    sandbox = mkdtempSync(join(tmpdir(), "seorak-sdk-ingest-"));
    stateDir = join(sandbox, "collector");
    repoDir = join(sandbox, "salidium-demo-repo");
    mkdirSync(stateDir, { recursive: true });

    process.env.SEORAK_DIR = stateDir;
    process.env.SEORAK_CONTROL_DIR = join(sandbox, "control");
    delete process.env.SEORAK_CAPTURE;

    initTempGitRepo(repoDir);

    const port = await freePort();
    plane = await startLocalPlane({
      port,
      directory: stateDir,
      assetsDirectory: null,
    });
    baseUrl = plane.url;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (plane !== null) {
      await plane.close();
      plane = null;
    }
    if (savedDir === undefined) delete process.env.SEORAK_DIR;
    else process.env.SEORAK_DIR = savedDir;
    if (savedControlDir === undefined) delete process.env.SEORAK_CONTROL_DIR;
    else process.env.SEORAK_CONTROL_DIR = savedControlDir;
    if (savedCapture === undefined) delete process.env.SEORAK_CAPTURE;
    else process.env.SEORAK_CAPTURE = savedCapture;
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("produces identical salted repoId/fileId across TS SDK, Python SDK, and Seorak collector, and sanitizes models/tools/labels", () => {
    const salt = readOrCreateRepoSalt({ stateDir });
    expect(salt).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(join(stateDir, "repo-salt")).mode & 0o777).toBe(0o600);

    const enginePath = join(repoDir, "src", "engine.ts");
    const tsRepoId = saltedRepoId(repoDir, { stateDir });
    const collectorRepo = repoIdentity(repoDir)!;
    expect(tsRepoId).toBe(collectorRepo.repoId);

    const tsFileId = saltedFileId(enginePath, { stateDir });
    const collectorFile = fileIdentityForPath(
      // Resolve symlinked /var -> /private/var on macOS just like real hook inputs
      resolveRepoIdentity(repoDir, { stateDir }).toplevel! + "/src/engine.ts",
      false,
    );
    expect(tsFileId).toBe(collectorFile.fileId);

    expect(sanitizeModelId("ollama/qwen3:32b-a3b")).toBe("ollama-qwen3-32b-a3b");
    expect(sanitizeModelId("anthropic/claude-sonnet-4-5")).toBe("anthropic-claude-sonnet-4-5");
    expect(sanitizeToolName("Edit")).toBe("Edit");
    expect(sanitizeToolName("mcp__internal_corp__deploy")).toBe("mcp");
    expect(sanitizeToolName("custom_secret_runner")).toBe("other");
    expect(sanitizeToolName("Agent")).toBe("Task"); // the launcher of subagents, by its name today
    expect(sanitizeToolName("mcp_internal_deploy")).toBe("mcp"); // as Gemini CLI writes it
    expect(sanitizeToolName("mcpanel")).toBe("other");
    expect(safeLabel("/secret/parent/dir/salidium-demo-repo/")).toBe("salidium-demo-repo");

    // Client-side rejection of `srkx_` and `srmcp_` read credentials in TS SDK.
    expect(
      () =>
        new SeorakIngestClient({
          url: `${baseUrl}/v1/ingest`,
          bearerToken: "srkx_0123456789abcdef0123456789abcdef_" + "a".repeat(64),
        }),
    ).toThrow(SeorakIngestError);
    expect(
      () =>
        new SeorakIngestClient({
          url: `${baseUrl}/v1/ingest`,
          bearerToken: "Bearer srmcp_read_only_oauth_token",
        }),
    ).toThrow(SeorakIngestError);
  });

  it("gives an event without an id one that is not taken for an older Seorak's, and keeps the caller's", () => {
    const used = { model: "claude-sonnet-4-5", inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const pyRun = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `import json, sys
sys.path.insert(0, sys.argv[1])
from seorak_ingest import session_tokens, tool_call
used = [{"model": "claude-sonnet-4-5", "inputTokens": 5, "outputTokens": 1, "cacheReadTokens": 0, "cacheWriteTokens": 0}]
print(json.dumps([
    tool_call(session_id="s", tool_name="Bash"),
    session_tokens(session_id="s", models=used),
    session_tokens(session_id="s", models=used, event_id="mine-1"),
]))`,
        SDK_DIR,
      ],
      { encoding: "utf8" },
    );
    expect(pyRun.stderr).toBe("");
    for (const [call, tokens, own] of [
      [
        toolCall({ sessionId: "s", toolName: "Bash" }),
        sessionTokens({ sessionId: "s", models: [used] }),
        sessionTokens({ sessionId: "s", models: [used], eventId: "mine-1" }),
      ],
      JSON.parse(pyRun.stdout),
    ]) {
      for (const event of [call, tokens]) {
        expect(event.eventId).toMatch(/^ext-[0-9a-f-]{36}$/);
        for (const agent of ["claude-code", "gemini-cli", "opencode", "unknown"]) {
          expect(usageCounts(agent, event.kind, event.eventId)).toBe(true);
        }
      }
      expect(own.eventId).toBe("mine-1");
    }
  });

  it("names in both SDKs the part of the cache writes that is kept for one hour, and no more than them", () => {
    const wrote = (cacheWriteTokens: number, more: { cacheWrite1hTokens?: unknown } = {}) => ({
      model: "claude-opus-4-8",
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens,
      ...more,
      costUsd: 0,
    });
    const refusal = "cacheWrite1hTokens is a part of cacheWriteTokens and cannot be more";
    const cases = [wrote(500, { cacheWrite1hTokens: 300 }), wrote(500, { cacheWrite1hTokens: 0 }), wrote(500)];
    const noCounts = [-1, 300.7, true, "300", []].map((cacheWrite1hTokens) => wrote(500, { cacheWrite1hTokens }));
    const noCount = /^models\.cacheWrite1hTokens must be a non-negative/;
    const pyRun = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `import json, sys
sys.path.insert(0, sys.argv[1])
from seorak_ingest import SeorakIngestError, tool_call
answers = []
for item in json.loads(sys.argv[2]):
    try:
        answers.append(tool_call(session_id="s", tool_name="Bash", models=[item])["models"][0])
    except SeorakIngestError as error:
        answers.append(str(error))
print(json.dumps(answers))`,
        SDK_DIR,
        JSON.stringify([...cases, wrote(500, { cacheWrite1hTokens: 501 }), ...noCounts]),
      ],
      { encoding: "utf8" },
    );
    expect(pyRun.stderr).toBe("");
    const python = JSON.parse(pyRun.stdout);
    expect(python.slice(0, 4)).toEqual([...cases, refusal]);
    expect(python.slice(4)).toEqual(noCounts.map(() => expect.stringMatching(noCount)));

    const build = (item: ReturnType<typeof wrote>) =>
      toolCall({ sessionId: "s", toolName: "Bash", models: [item as ToolCallModelUsage] });
    for (const item of cases) {
      const event = build(item);
      expect(event.models).toEqual([item]);
      expect(() => checkEmittable(event as SessionEvent)).not.toThrow();
    }
    expect(() => build(wrote(500, { cacheWrite1hTokens: 501 }))).toThrow(refusal);
    for (const item of noCounts) expect(() => build(item)).toThrow(noCount);
  });

  it("emits complete TS SDK + Python 3 SDK multi-agent DAGs to live POST /v1/ingest and surfaces them on GET /overview and GET /api/v1/preflight", async () => {
    const repo = resolveRepoIdentity(repoDir, { stateDir });
    const regResult = registerLocalRepo(repoDir, { stateDir });
    expect(regResult?.registered).toBe(true);
    expect(existsSync(join(stateDir, "repos.json"))).toBe(true);

    const nowMs = Date.now();
    const iso = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();

    const capabilities = {
      hasTokens: true,
      hasCacheTokens: true,
      cost: "estimated" as const,
      toolResult: "both" as const,
      endReason: true,
      duration: "measured" as const,
      verification: "both" as const,
      costScope: "session" as const,
      usageWindow: "count" as const,
    };

    // 1. Emit Salidium TypeScript parent + spawned subagent DAG via `seorak-ingest.ts`!
    const tsClient = new SeorakIngestClient({
      url: `${baseUrl}/v1/ingest`,
      deviceId: "salidium-ts-node",
    });

    const tsParentId = "salidium-ts-root-001";
    const tsWorkerId = "salidium-ts-worker-001";

    tsClient.enqueue([
      sessionStart({
        sessionId: tsParentId,
        repoId: repo.repoId,
        repoLabel: repo.repoLabel,
        agent: "salidium",
        agentVersion: "2.1.0",
        capabilities,
        depth: 0,
        at: iso(-25_000),
      }),
      sessionPrompt({
        sessionId: tsParentId,
        at: iso(-24_000),
      }),
      toolCall({
        sessionId: tsParentId,
        toolName: "Task",
        errored: false,
        spawnedSessionId: tsWorkerId,
        at: iso(-23_000),
      }),
      sessionStart({
        sessionId: tsWorkerId,
        repoId: repo.repoId,
        repoLabel: repo.repoLabel,
        agent: "salidium-worker",
        agentVersion: "2.1.0",
        capabilities,
        parentSessionId: tsParentId,
        rootSessionId: tsParentId,
        depth: 1,
        at: iso(-22_000),
      }),
      toolCall({
        sessionId: tsWorkerId,
        toolName: "Edit",
        errored: false,
        filePath: join(repoDir, "src", "engine.ts"),
        saltOptions: { stateDir },
        linesAdded: 28,
        linesRemoved: 6,
        at: iso(-20_000),
      }),
      toolCall({
        sessionId: tsWorkerId,
        toolName: "Bash",
        errored: false,
        verificationKind: "test",
        verificationPassed: true,
        alsoPassedKinds: ["lint", "lint"],
        unresolvedKinds: ["build", "build"],
        at: iso(-18_000),
      }),
      sessionTokens({
        sessionId: tsWorkerId,
        models: [
          {
            model: "claude-sonnet-4-5",
            inputTokens: 6_400,
            outputTokens: 1_200,
            cacheReadTokens: 15_000,
            cacheWriteTokens: 0,
          },
        ],
        at: iso(-17_000),
      }),
      sessionIntegrity({
        sessionId: tsWorkerId,
        repoId: repo.repoId,
        repoLabel: repo.repoLabel,
        receipt: {
          status: "clean",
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
          },
        },
        at: iso(-16_000),
      }),
      sessionTurn({
        sessionId: tsWorkerId,
        outcome: "completed",
        at: iso(-15_500),
      }),
      sessionEnd({
        sessionId: tsWorkerId,
        reason: "clear",
        at: iso(-15_000),
      }),
      sessionTurn({
        sessionId: tsParentId,
        outcome: "completed",
        at: iso(-14_500),
      }),
    ]);

    const tsFlush = await tsClient.flush();
    expect(tsFlush).toEqual({ accepted: 11, batches: 1 });

    // 2. Spawn `python3` executing `packages/collector/sdk/seorak_ingest.py` against
    //    the SAME live `POST /v1/ingest` server!
    const pyScript = `
import json
import sys
sys.path.insert(0, ${JSON.stringify(SDK_DIR)})

import seorak_ingest as sdk

state_dir = ${JSON.stringify(stateDir)}
repo_dir = ${JSON.stringify(repoDir)}
engine_file = ${JSON.stringify(join(repoDir, "src", "engine.ts"))}
worker_py = ${JSON.stringify(join(repoDir, "src", "worker.py"))}
ingest_url = ${JSON.stringify(`${baseUrl}/v1/ingest`)}

# Verify client-side refusal of srkx_ and srmcp_ tokens
rejected_srkx = False
try:
    sdk.SeorakIngestClient(url=ingest_url, bearer_token="srkx_" + "0" * 32 + "_" + "f" * 64)
except sdk.SeorakIngestError:
    rejected_srkx = True
assert rejected_srkx, "expected SeorakIngestError for srkx_ token"

# Verify model & tool sanitization
assert sdk.sanitize_model_id("ollama/qwen3:32b") == "ollama-qwen3-32b"
assert sdk.sanitize_tool_name("mcp__corp__secret") == "mcp"
assert sdk.sanitize_tool_name("bespoke_internal_tool") == "other"
assert sdk.sanitize_tool_name("Agent") == "Task", sdk.sanitize_tool_name("Agent")
assert sdk.sanitize_tool_name("mcp_corp_secret") == "mcp"
assert sdk.sanitize_tool_name("mcpanel") == "other"

repo = sdk.resolve_repo_identity(repo_dir, state_dir=state_dir)
file_id_engine = sdk.salted_file_id(engine_file, state_dir=state_dir)
sdk.register_local_repo(repo_dir, state_dir=state_dir)

caps = {
    "hasTokens": True,
    "hasCacheTokens": True,
    "cost": "estimated",
    "toolResult": "both",
    "endReason": True,
    "duration": "measured",
    "verification": "both",
    "costScope": "session",
    "usageWindow": "count",
}

parent_id = "salidium-py-root-002"
sub_id = "salidium-py-worker-002"

events = [
    sdk.session_start(
        session_id=parent_id,
        repo_id=repo.repo_id,
        repo_label=repo.repo_label,
        agent="salidium-py",
        agent_version="1.2.0",
        capabilities=caps,
        depth=0,
        at=${JSON.stringify(iso(-12_000))},
    ),
    sdk.session_prompt(
        session_id=parent_id,
        at=${JSON.stringify(iso(-11_500))},
    ),
    sdk.tool_call(
        session_id=parent_id,
        tool_name="Task",
        errored=False,
        spawned_session_id=sub_id,
        at=${JSON.stringify(iso(-11_000))},
    ),
    sdk.session_start(
        session_id=sub_id,
        repo_id=repo.repo_id,
        repo_label=repo.repo_label,
        agent="salidium-py-worker",
        agent_version="1.2.0",
        capabilities=caps,
        parent_session_id=parent_id,
        root_session_id=parent_id,
        depth=1,
        at=${JSON.stringify(iso(-10_500))},
    ),
    sdk.tool_call(
        session_id=sub_id,
        tool_name="Edit",
        errored=False,
        file_path=worker_py,
        state_dir=state_dir,
        lines_added=19,
        lines_removed=3,
        at=${JSON.stringify(iso(-9_500))},
    ),
    sdk.tool_call(
        session_id=sub_id,
        tool_name="Bash",
        errored=False,
        verification_kind="typecheck",
        verification_passed=True,
        also_passed_kinds=["lint", "lint"],
        unresolved_kinds=["build", "build"],
        at=${JSON.stringify(iso(-8_500))},
    ),
    sdk.session_tokens(
        session_id=sub_id,
        models=[{
            "model": "google/gemini-2.5:pro",
            "inputTokens": 4800,
            "outputTokens": 920,
            "cacheReadTokens": 2000,
            "cacheWriteTokens": 0,
        }],
        at=${JSON.stringify(iso(-8_000))},
    ),
    sdk.session_integrity(
        session_id=sub_id,
        repo_id=repo.repo_id,
        repo_label=repo.repo_label,
        receipt={
            "status": "clean",
            "editCalls": 1,
            "verifiedKinds": ["typecheck"],
            "verificationRunsTotal": 1,
            "verificationRunsPassed": 1,
            "lastVerificationPassed": True,
            "unverifiedEditsAfterCheck": 0,
            "hygiene": {
                "diffInspected": True,
                "testFilesDeleted": 0,
                "testCasesDeleted": 0,
                "skipsAdded": 0,
                "suppressionsAdded": 0,
                "editThrashFiles": 0,
            },
        },
        at=${JSON.stringify(iso(-7_500))},
    ),
    sdk.session_turn(
        session_id=sub_id,
        outcome="completed",
        at=${JSON.stringify(iso(-7_000))},
    ),
    sdk.session_end(
        session_id=sub_id,
        reason="clear",
        at=${JSON.stringify(iso(-6_500))},
    ),
]

client = sdk.SeorakIngestClient(url=ingest_url, device_id="salidium-py-node")
res = client.send(events)
print(json.dumps({
    "accepted": res.accepted,
    "batches": res.batches,
    "repoId": repo.repo_id,
    "fileIdEngine": file_id_engine,
}))
`;

    const execFileAsync = promisify(execFile);
    const pyRun = await execFileAsync("python3", ["-B", "-c", pyScript], {
      encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    const pyOut = JSON.parse(pyRun.stdout.trim()) as {
      accepted: number;
      batches: number;
      repoId: string;
      fileIdEngine: string;
    };
    expect(pyOut.accepted).toBe(10);
    expect(pyOut.batches).toBe(1);
    expect(pyOut.repoId).toBe(repo.repoId);
    expect(pyOut.fileIdEngine).toBe(
      saltedFileId(join(repoDir, "src", "engine.ts"), { stateDir }),
    );

    // 3. Verify `history.sqlite` holds all 21 events and 4 sessions!
    const db = openLocalHistory(stateDir);
    try {
      const evCount = db
        .prepare("SELECT COUNT(*) AS count FROM local_event")
        .get() as { count: number };
      expect(Number(evCount.count)).toBe(21);
      const sessCount = db
        .prepare("SELECT COUNT(*) AS count FROM local_session")
        .get() as { count: number };
      expect(Number(sessCount.count)).toBe(4);
    } finally {
      db.close();
    }

    // 4. Verify `GET /overview?days=7`: sessions, tokens, subagent trees, and verification receipts!
    const overviewRes = await fetch(`${baseUrl}/overview?days=7`);
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as OverviewSnapshot;

    expect(overview.usage.totals.sessions).toBe(4);
    expect(overview.usage.totals.toolCalls).toBe(6);
    const modelMap = new Map(
      overview.tools.byModel.map((m) => [m.model, m]),
    );
    expect(modelMap.get("claude-sonnet-4-5")?.tokensTotal).toBe(6_400 + 1_200);
    expect(modelMap.get("google-gemini-2.5-pro")?.tokensTotal).toBe(4_800 + 920);
    expect(overview.integrity.sessionsEvaluated).toBe(2);
    expect(overview.integrity.cleanCount).toBe(2);
    expect(
      overview.integrity.recentReceipts.map((r) => r.sessionId).sort(),
    ).toEqual(["salidium-py-worker-002", "salidium-ts-worker-001"]);

    const rootTreeIds = overview.integrity.contention.subagentTrees
      .map((t) => t.rootSessionId)
      .sort();
    expect(rootTreeIds).toEqual(["salidium-py-root-002", "salidium-ts-root-001"]);

    // 5. Issue a scoped `/api/v1` credential (`sessions:read`) and verify `GET /api/v1/preflight`!
    const apiCred = issueLocalIntegrationCredential(
      baseUrl,
      {
        apiVersion: INTEGRATION_API_VERSION,
        audience: `${baseUrl}/api/v1`,
        scopes: ["sessions:read"],
        expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
        rateLimit: {
          requestsPerMinute: LOCAL_INTEGRATION_REQUESTS_PER_MINUTE,
          burst: LOCAL_INTEGRATION_REQUESTS_PER_MINUTE,
        },
      },
      { directory: stateDir },
    );

    const preflightRes = await fetch(`${baseUrl}/api/v1/preflight`, {
      headers: {
        authorization: `Bearer ${apiCred.secret}`,
      },
    });
    expect(preflightRes.status).toBe(200);
    const preflightDto = (await preflightRes.json()) as {
      availability: { state: string };
      preflight: {
        status: string;
        activeSessions: Array<{ agent: string }>;
        recentVerification: {
          checkedSessionCount: number;
          cleanCount: number;
        };
      };
    };
    expect(preflightDto.availability.state).toBe("available");
    expect(
      preflightDto.preflight.activeSessions.map((s) => s.agent).sort(),
    ).toEqual(["salidium", "salidium-py"]);
    expect(preflightDto.preflight.recentVerification.checkedSessionCount).toBe(2);
    expect(preflightDto.preflight.recentVerification.cleanCount).toBe(2);
    // Both SDKs drop a kind that was given twice, and the ledger keeps the fields.
    const keptKinds = readFileSync(join(stateDir, "events.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.includes("alsoPassedKinds"))
      .map((line) => JSON.parse(line) as { alsoPassedKinds: string[]; unresolvedKinds: string[] })
      .map(({ alsoPassedKinds, unresolvedKinds }) => [alsoPassedKinds, unresolvedKinds]);
    expect(keptKinds).toEqual([[["lint"], ["build"]], [["lint"], ["build"]]]);

    // Close out the two parent orchestrator sessions via TS SDK (`sessionEnd`) and
    // test `seorak emit --cwd <otherRepo>` repository registration!
    const secondRepoDir = join(sandbox, "cli-emit-registered-repo");
    initTempGitRepo(secondRepoDir);
    const secondRepo = resolveRepoIdentity(secondRepoDir, { stateDir });

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const emitCode = await run([
      "emit",
      "--cwd",
      secondRepoDir,
      "--url",
      `${baseUrl}/v1/ingest`,
      "--event",
      JSON.stringify(
        sessionEnd({
          sessionId: tsParentId,
          reason: "clear",
          at: iso(-1_000),
        }),
      ),
      "--json",
    ]);
    expect(emitCode).toBe(0);

    const registryRaw = JSON.parse(
      readFileSync(join(stateDir, "repos.json"), "utf8"),
    ) as Record<string, { repoLabel: string }>;
    expect(registryRaw[secondRepo.repoId]?.repoLabel).toBe("cli-emit-registered-repo");
  });

  it("partitions batches cleanly when event count exceeds maxBatchEvents", async () => {
    const client = new SeorakIngestClient({
      url: `${baseUrl}/v1/ingest`,
      maxBatchEvents: 3,
    });
    const batch = Array.from({ length: 7 }, (_, i) =>
      sessionPrompt({
        sessionId: "batch-test-session",
        eventId: `batch-prompt-${i}`,
      }),
    );
    const result = await client.send(batch);
    expect(result).toEqual({ accepted: 7, batches: 3 });
  });
});
