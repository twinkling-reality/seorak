import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import {
  DEFAULT_THRESHOLDS,
  SESSION_MATERIALIZATION_MAX_ROWS,
  emptyIntegrityReading,
  emptyMachineReading,
  emptyPerformanceSnapshot,
  type AgentOutcomeRollup,
  type AgentRollup,
  type ChatResponse,
  type LocalChatConfigPatch,
  type LineSurvivalRollup,
  type ProjectRollup,
  type OverviewSnapshot,
  type DeveloperModelSnapshot,
  type SessionEvent,
  type SessionSummary,
} from "@seorak/types";
import { createCliChatAdapters } from "../src/cli-tools/chat.ts";
import { readLocalChatConfig, readLocalChatConfigView, type LocalChatConfigRecord } from "../src/local-chat-config.ts";
import { writeLocalChatConfig } from "../src/local-plane.ts";
import { localChatConfigPath } from "../src/paths.ts";
import { answerLocalChat, type LocalChatReadAdapters } from "../src/local-chat.ts";
import { createLocalPlaneServer, SESSION_REPLAY_MAX_ROWS } from "../src/local-plane.ts";
import { appendLocalEvents } from "../src/local-store.ts";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "seorak-chat-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const survival = (
  rate: number,
  linesAuthored: number,
  linesSurviving: number,
  commitsChecked: number,
  sessionsRated: number,
): LineSurvivalRollup => ({
  rate, linesAuthored, linesSurviving, commitsChecked, sessionsRated,
  retained: sessionsRated, overwritten: 0, unreachable: 0, unknown: 0,
});

/** The rows carry only the fields an answer reads. */
const project = (row: Partial<ProjectRollup>) => row as ProjectRollup;

function sampleOverview(rangeDays: 7 | 30 | 90 = 7): OverviewSnapshot {
  return {
    generatedAt: "2026-12-20T12:00:00.000Z",
    rangeDays,
    maxRangeDays: 90,
    live: [],
    usage: {
      totals: {
        sessions: 14,
        toolCalls: 210,
        sessionsDelta: { current: 14, previous: 10 },
      },
      cost: {
        totalUsd: 18.5,
        sessionsWithCost: 12,
        delta: { current: 18.5, previous: 12.0 },
      },
      lines: { added: 840, removed: 210, delta: null },
      dailyTrends: [
        { day: "2026-12-20", sessions: 3, costUsd: 4.25, tokensTotal: 145_000 },
      ],
      projects: [
        project({
          repoId: "repo_alpha",
          project: "seorak",
          byModel: [],
          sessions: 9,
          costUsd: 13.5,
          lastEventAt: "2026-12-20T11:30:00.000Z",
          shipRate: 0.78,
          shipped: 7,
          shipDeterminable: 9,
          lineSurvival: survival(0.84, 500, 420, 7, 6),
        }),
        project({
          repoId: "repo_beta",
          project: "atlas",
          byModel: [],
          sessions: 5,
          costUsd: 5.0,
          lastEventAt: "2026-12-19T18:00:00.000Z",
          shipRate: 0.6,
          shipped: 3,
          shipDeterminable: 5,
          lineSurvival: null,
        }),
      ],
      momentum: [],
      portfolio: { windowDays: 30, reposTotal: 2, reposMoved: 2, reposQuiet: 0, repos: [] },
      cacheReuseRatio: 0.72,
      costPerEdit: 0.14,
    },
    outcomes: {
      activeCount: 1,
      endedCount: 13,
      shipRate: 0.71,
      lineSurvival: survival(0.82, 600, 492, 10, 8),
      stuckness: { rate: 0, stuckCount: 0, inFlight: 1, stuckSessionIds: [] },
      oneShotRate: 0.64,
      endReasons: [],
      endReasonsByDay: [],
      bySession: [],
    },
    activity: {
      hourlyDistribution: [{ dow: 1, hour: 15, sessions: 6 }],
      agentHourly: [],
      endReasonsByHour: [],
    },
    tools: {
      byTool: [{ tool: "Edit", calls: 80, sessions: 12 }],
      callStats: { totalCalls: 210, errorRate: 0.05 },
      byModel: [
        {
          model: "claude-sonnet-4-5",
          calls: 210,
          costUsd: 14.0,
          tokensTotal: 320_000,
        },
      ],
      byAgent: [
        {
          agent: "claude-code",
          sessions: 10,
          costUsd: 14.0,
          lines: { added: 640, removed: 150 },
        } as AgentRollup,
        {
          agent: "codex",
          sessions: 4,
          costUsd: 4.5,
          lines: { added: 200, removed: 60 },
        } as AgentRollup,
      ],
      agentDaily: [],
      agentModels: [],
      agentOutcomes: [
        {
          agent: "claude-code",
          sessionsRated: 6,
          commits: 7,
          linesAuthored: 500,
          linesSurviving: 420,
          survivalRate: 0.84,
          costPerSurvivingLine: 0.03,
        } as AgentOutcomeRollup,
      ],
      agentOutcomesUnusable: 0,
      verification: [],
    },
    codebase: { files: [], directories: [], rework: [], commitStats: null, filesInPlay: null },
    machine: emptyMachineReading(),
    integrity: emptyIntegrityReading(),
    performance: emptyPerformanceSnapshot(),
    thresholds: DEFAULT_THRESHOLDS,
    usageAllowances: [],
  };
}

function sampleModel(rangeDays: 7 | 30 | 90 = 30): DeveloperModelSnapshot {
  return {
    scope: {
      rangeDays,
      maxRangeDays: 90,
      repoId: null,
      generatedAt: "2026-12-20T12:00:00.000Z",
    },
    focus: {
      projectFocus: [{ repoId: "repo_alpha", project: "seorak", sessions: 9, share: 0.64 }],
    },
    outcomes: {
      shipRate: 0.71,
      shipped: 10,
      shipDeterminable: 14,
      lineSurvival: survival(0.82, 600, 492, 10, 8),
      stuckness: { rate: 0, stuckCount: 0, inFlight: 1, stuckSessionIds: [] },
      endReasons: [],
    },
    activity: {
      hourlyDistribution: [{ dow: 1, hour: 15, sessions: 6 }],
      endReasonsByHour: [],
    },
    tools: {
      byTool: [],
      byModel: [],
      callStats: { errorRate: 0.05, erroredCalls: 4, callsWithResult: 80 },
      verification: [],
    },
    conditional: {
      shipByStartHour: [{ hour: 15, shipped: 5, determinable: 6 }],
    },
  };
}

const sampleLive: SessionSummary[] = [
  {
    sessionId: "sess-live-1",
    project: "seorak",
    repoId: "repo_alpha",
    agent: "claude-code",
    status: "active",
    startedAt: "2026-12-20T11:45:00.000Z",
    lastEventAt: "2026-12-20T11:59:00.000Z",
    elapsedSeconds: 840,
    toolCallCount: 18,
    awaitingInput: true,
    tokens: { input: 90_000, output: 15_000, cacheRead: 200_000, cacheWrite: 10_000, total: 105_000 },
    costUsd: 1.4,
    burnRateUsdPerMin: 0.1,
  },
];

function sampleAdapters(): LocalChatReadAdapters {
  return {
    getOverview: (days) => sampleOverview(days),
    getProjectNames: () => [
      { repoId: "repo_alpha", project: "seorak" },
      { repoId: "repo_beta", project: "atlas" },
    ],
    getDeveloperModel: (days) => sampleModel(days),
    getLive: () => sampleLive,
    getInterventions: () => [],
    getSessions: () => sampleLive,
    getSessionSummary: () => sampleLive[0]!,
    getAccounts: () => ({
      generatedAt: "2026-12-20T12:00:00.000Z",
      quotaPollingAvailable: true,
      accounts: [
        {
          accountRef: "acct_" + "a".repeat(32),
          agent: "claude-code",
          label: "Work",
          configDir: "~/.claude-work",
          launchCommand: "CLAUDE_CONFIG_DIR=~/.claude-work claude",
          isDefault: true,
          hookStatus: "bound",
          hooksBound: 5,
          hooksExpected: 5,
          quotaPollingEnabled: true,
          quotaPollStatus: "ok",
          quotaPollError: null,
          lastPolledAt: "2026-12-20T11:55:00.000Z",
          nextPollAfter: "2026-12-20T12:00:00.000Z",
          activeSessionCount: 1,
          captured5hTokens: 100_000,
          captured7dTokens: 400_000,
          captured5hCostUsd: 2.0,
          captured7dCostUsd: 14.0,
          windows: {
            rolling5h: {
              window: "rolling-5h",
              usedPercent: 42,
              remainingUpperBoundPercent: 58,
              resetsAt: "2026-12-20T15:00:00.000Z",
              observedAt: "2026-12-20T11:55:00.000Z",
              freshness: "fresh",
              source: "provider-reported",
            },
            weekly: null,
          },
          lastActivityAt: "2026-12-20T11:55:00.000Z",
          addedAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      mostHeadroom: {
        accountRef: "acct_" + "a".repeat(32),
        agent: "claude-code",
        label: "Work",
        launchCommand: "CLAUDE_CONFIG_DIR=~/.claude-work claude",
        limitingWindow: "rolling-5h",
        remainingUpperBoundPercent: 58,
        usedPercent: 42,
        resetsAt: "2026-12-20T15:00:00.000Z",
        observedAt: "2026-12-20T11:55:00.000Z",
      },
      unidentifiedWindows: [],
    }),
  };
}

describe("local-chat-config", () => {
  it("defaults to deterministic, masks API keys, sets mode 0600, and validates endpoints", () => {
    const dir = tempDir();
    expect(readLocalChatConfigView(dir)).toEqual({
      provider: "deterministic",
      endpoint: null,
      model: null,
      hasApiKey: false,
      keyHint: null,
    });

    const saved = writeLocalChatConfig(
      { provider: "openai", model: "gpt-4o-mini", apiKey: "sk-test-secret-9876" },
      dir,
    );
    expect(saved.provider).toBe("openai");
    expect(saved.hasApiKey).toBe(true);
    expect(saved.keyHint).toBe("...9876");
    expect(JSON.stringify(saved)).not.toContain("sk-test-secret");
    expect(statSync(localChatConfigPath(dir)).mode & 0o777).toBe(0o600);

    expect(() =>
      writeLocalChatConfig({ provider: "ollama", endpoint: "http://example.com:11434" }, dir),
    ).toThrow(/localhost|127\.0\.0\.1/);
    expect(() =>
      writeLocalChatConfig(
        { provider: "openai-compatible", endpoint: "http://169.254.169.254/v1" },
        dir,
      ),
    ).toThrow(/not permitted/);
  });

  it("keeps a key for the place it was saved for, and gives it to no other", () => {
    const dir = tempDir();
    const save = (patch: LocalChatConfigPatch) => writeLocalChatConfig(patch, dir).keyHint;
    const PROXY = "https://proxy.example/v1";
    expect(save({ provider: "openai", apiKey: "sk-of-openai-1111" })).toBe("...1111");
    expect(save({ provider: "anthropic", endpoint: null })).toBeNull();
    expect(readLocalChatConfig(dir).apiKey).toBeNull();
    expect(save({ provider: "openai-compatible", endpoint: PROXY })).toBeNull();
    expect(save({ provider: "ollama", endpoint: null })).toBeNull();
    // Another model, and a while without one.
    expect(save({ provider: "openai", endpoint: null, model: "gpt-6-sol" })).toBe("...1111");
    expect(save({ provider: "deterministic" })).toBe("...1111");
    expect(save({ provider: "anthropic" })).toBeNull();
    expect(save({ provider: "openai" })).toBe("...1111");
    // A new key takes the place of the old one, also on another path of its host.
    expect(save({ provider: "openai-compatible", endpoint: PROXY, apiKey: "key-of-proxy-2222" })).toBe("...2222");
    expect(save({ endpoint: "https://proxy.example/v2" })).toBe("...2222");
    expect(save({ provider: "openai", endpoint: null })).toBeNull();
  });

  it("takes the key of an older file for the one of its endpoint", () => {
    const dir = tempDir();
    writeFileSync(localChatConfigPath(dir), JSON.stringify({ provider: "openai", endpoint: "https://api.openai.com/v1", model: "gpt-4o", apiKey: "sk-older-3333" }));
    expect(readLocalChatConfigView(dir).keyHint).toBe("...3333");
    expect(writeLocalChatConfig({ provider: "anthropic", endpoint: null }, dir).hasApiKey).toBe(false);
    expect(writeLocalChatConfig({ provider: "openai", endpoint: null }, dir).keyHint).toBe("...3333");
    // Without an endpoint nobody knows whose it is.
    writeFileSync(localChatConfigPath(dir), JSON.stringify({ provider: "deterministic", apiKey: "sk-older-4444" }));
    expect(readLocalChatConfigView(dir).keyHint).toBe("...4444");
    expect(writeLocalChatConfig({ provider: "anthropic" }, dir).hasApiKey).toBe(false);
    expect(readLocalChatConfig(dir).apiKey).toBeNull();
  });
});

describe("local-chat Layer A + Layer B", () => {
  const nowMs = Date.parse("2026-12-20T12:00:00.000Z");

  it("handles repo-vs-repo comparison with clickable compare and project citations", async () => {
    const res = await answerLocalChat(
      { message: "Compare seorak vs atlas over 30d" },
      { nowMs, adapters: sampleAdapters(), allowModelSynthesis: false },
    );
    expect(res.mode).toBe("deterministic");
    expect(res.message.content).toContain("seorak");
    expect(res.message.content).toContain("atlas");
    expect(res.message.content).toContain("$13.50");
    expect(res.message.citations?.some((c) => c.route === "compare" && c.compareRepoId === "repo_beta")).toBe(
      true,
    );
  });

  it("refuses agent control requests per ADR 008 and stays observe-only", async () => {
    const res = await answerLocalChat(
      { message: "Please kill my claude session right now" },
      { nowMs, adapters: sampleAdapters(), allowModelSynthesis: false },
    );
    expect(res.message.content.toLowerCase()).toContain("observe-only");
    expect(res.message.citations?.[0]?.signalId).toBe("live-sessions");
  });

  it("grounds account quota headroom and developer model queries accurately", async () => {
    const acctRes = await answerLocalChat(
      { message: "How much quota headroom do my accounts have?" },
      { nowMs, adapters: sampleAdapters(), allowModelSynthesis: false },
    );
    expect(acctRes.message.content).toContain("Work");
    expect(acctRes.message.content).toContain("42% used");
    expect(acctRes.groundedSources).toContain("/accounts");

    const modelRes = await answerLocalChat(
      { message: "When do I ship best in my developer model?" },
      { nowMs, adapters: sampleAdapters(), allowModelSynthesis: false },
    );
    expect(modelRes.message.content).toContain("Afternoon (UTC)");
    expect(modelRes.message.content).toContain("83%");
    expect(modelRes.groundedSources).toContain("/developer-model?days=30");
  });

  it("synthesizes through Layer B Ollama and degrades transparently on provider failure", async () => {
    const reply = "Estimated spend is $18.50 over 7 days, led by seorak.";
    const okFetch = vi.fn<typeof fetch>(async () => Response.json({ message: { content: reply } }));

    const okRes = await answerLocalChat(
      { message: "What did I spend this week?" },
      {
        nowMs,
        adapters: { ...sampleAdapters(), fetchImpl: okFetch },
        configOverride: {
          provider: "ollama",
          endpoint: "http://127.0.0.1:11434",
          model: "llama3.2",
          apiKey: null,
        },
      },
    );
    expect(okRes.mode).toBe("local-model");
    expect(okRes.message.content).toBe(reply);
    expect(okRes.message.citations?.length).toBeGreaterThan(0);
    const [url, init] = okFetch.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:11434/api/chat");
    const sent = JSON.parse(String(init!.body));
    expect(sent.model).toBe("llama3.2");
    expect(sent.messages.at(-1).content).toContain("Question: What did I spend this week?");
    expect(sent.messages.at(-1).content).toContain("Estimated spend over the last 7 days is $18.50");

    const failFetch: typeof fetch = async () => {
      throw new Error("connection refused");
    };

    const fallbackRes = await answerLocalChat(
      { message: "What did I spend this week?" },
      {
        nowMs,
        adapters: { ...sampleAdapters(), fetchImpl: failFetch },
        configOverride: {
          provider: "ollama",
          endpoint: "http://127.0.0.1:11434",
          model: "llama3.2",
          apiKey: null,
        },
      },
    );
    expect(fallbackRes.mode).toBe("deterministic");
    expect(fallbackRes.fallbackNote).toContain("connection refused");
    expect(fallbackRes.message.content).toContain("$18.50");
  });

  /** One question with this provider, and what was sent to it. */
  const askWith = async (config: Partial<LocalChatConfigRecord>, reply: () => Response) => {
    const sent: Record<string, unknown>[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init!.body)));
      return reply();
    }) as unknown as typeof fetch;
    const answer = await answerLocalChat(
      { message: "What did I spend this week?" },
      {
        nowMs,
        adapters: { ...sampleAdapters(), fetchImpl },
        configOverride: { provider: "openai", endpoint: null, model: null, apiKey: "sk-test", ...config },
      },
    );
    return { answer, sent: sent[0]! };
  };
  const openAiReply = () => Response.json({ choices: [{ message: { content: "Fine." } }] });

  it("sends each provider only what its newer models take", async () => {
    const byDefault = await askWith({}, openAiReply);
    expect(byDefault.answer.mode).toBe("byok");
    expect(byDefault.sent).toMatchObject({ model: "gpt-6-luna", max_completion_tokens: 1200, reasoning_effort: "none" });
    const named = await askWith({ model: "gpt-5.5" }, openAiReply);
    const direct = await askWith({ provider: "openai-compatible", endpoint: "https://api.openai.com/v1", model: "gpt-5.5" }, openAiReply);
    const regional = await askWith({ provider: "openai-compatible", endpoint: "https://eu.api.openai.com/v1", model: "gpt-5.5" }, openAiReply);
    for (const { sent } of [byDefault, named, direct, regional]) {
      expect(sent).not.toHaveProperty("max_tokens");
      expect(sent).not.toHaveProperty("temperature");
      expect(sent).toHaveProperty("max_completion_tokens", 1200);
    }
    // Not every model takes this effort, so only the default is asked with it.
    expect(named.sent).not.toHaveProperty("reasoning_effort");

    const claude = await askWith({ provider: "anthropic" }, () => Response.json({ content: [{ type: "text", text: "Fine." }] }));
    expect(claude.answer.mode).toBe("byok");
    expect(claude.sent).toHaveProperty("max_tokens", 1200);
    expect(claude.sent).not.toHaveProperty("temperature");

    // Many local servers know only the older name.
    const own = await askWith({ provider: "openai-compatible", endpoint: "http://127.0.0.1:1234/v1" }, openAiReply);
    expect(own.sent).toMatchObject({ max_tokens: 1200, temperature: 0.1 });
    expect(own.sent).not.toHaveProperty("max_completion_tokens");
  });

  it("says that the provider refused the model and where it is set, and calls an outage an outage", async () => {
    const reasons = "The key, the model, a setting sent with it or a spend limit can be the reason.";
    const where = "The model is set under Model in the dashboard's chat";
    for (const [provider, model, status, said] of [
      ["openai", "gpt-4o-mini", 404, `OpenAI found no model "gpt-4o-mini" (HTTP 404). ${where}, and an empty name there takes gpt-6-luna.`],
      ["openai", null, 404, `OpenAI found no model "gpt-6-luna" (HTTP 404). ${where}.`],
      ["openai", null, 401, `OpenAI refused the request to the model "gpt-6-luna" (HTTP 401). ${reasons} ${where}.`],
      ["anthropic", null, 400, `Anthropic refused the request to the model "claude-haiku-4-5-20251001" (HTTP 400). ${reasons} ${where}.`],
      ["ollama", null, 404, `Ollama found no model "llama3.2" (HTTP 404). ${where}, and Ollama has to pull it first.`],
      ["openai-compatible", "a\u001b[31m\nb", 404, `The provider found no model "a\\u001b[31m\\nb" (HTTP 404). ${where}, beside the endpoint.`],
    ] as const) {
      const { answer } = await askWith({ provider, model }, () => new Response("{}", { status }));
      expect(answer.mode).toBe("deterministic");
      expect(answer.message.content).toContain("$18.50");
      expect(answer.fallbackNote).toBe(`${said} Answered directly from local stats.`);
    }
    const { answer } = await askWith({}, () => new Response("{}", { status: 503 }));
    expect(answer.fallbackNote).toBe("Model unavailable (OpenAI returned HTTP 503); answered directly from local stats.");
  });

  it("serves POST /chat and GET/PUT /chat/config over the loopback plane", async () => {
    const dir = tempDir();
    const server = createLocalPlaneServer({ directory: dir, assetsDirectory: null });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const base = `http://127.0.0.1:${port}`;
      const cfgGet = await fetch(`${base}/chat/config`);
      expect(cfgGet.status).toBe(200);
      expect(await cfgGet.json()).toMatchObject({ provider: "deterministic", hasApiKey: false });

      const cfgPut = await fetch(`${base}/chat/config`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "ollama", model: "qwen2.5:7b" }),
      });
      expect(cfgPut.status).toBe(200);
      expect(await cfgPut.json()).toMatchObject({
        provider: "ollama",
        endpoint: "http://127.0.0.1:11434",
        model: "qwen2.5:7b",
      });

      await fetch(`${base}/chat/config`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "deterministic" }),
      });

      const chatRes = await fetch(`${base}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "What is running right now?" }),
      });
      expect(chatRes.status).toBe(200);
      const body = (await chatRes.json()) as { mode?: string; message?: { content?: string } };
      expect(body.mode).toBe("deterministic");
      expect(body.message?.content).toContain("Nothing is running");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("answers with the thresholds the owner set, in the terminal and over the plane", async () => {
    const dir = tempDir();
    const server = createLocalPlaneServer({ directory: dir, assetsDirectory: null });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const send = (method: string, path: string, body: unknown) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      const signals = { cost_spike: { enabled: true, thresholds: { costSpikeUsd: 12 } } };
      expect((await send("PUT", "/settings", { notifications: { signals } })).status).toBe(200);
      const message = "What are my alert thresholds?";
      const plane = (await (await send("POST", "/chat", { message })).json()) as ChatResponse;
      const terminal = await answerLocalChat(
        { message },
        { directory: dir, adapters: createCliChatAdapters({ directory: dir }) },
      );
      expect(plane.message.content).toContain("Cost spike at $12, High burn rate at $0.50/min,");
      expect(terminal.message.content).toBe(plane.message.content);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("finds the last run of a project that no period of the overview holds any more", async () => {
    const dir = tempDir();
    const start = (repoLabel: string, repo: string, daysAgo: number): SessionEvent => ({
      kind: "session.start",
      sessionId: `run-${repoLabel}`,
      eventId: `start-${repoLabel}`,
      at: new Date(nowMs - daysAgo * 86_400_000).toISOString(),
      repoId: repo.repeat(64),
      repoLabel,
      agent: "claude-code",
      agentVersion: "1.0.0",
    });
    appendLocalEvents([start("long-ago", "b", 120), start("seorak", "a", 1)], dir, nowMs);
    const server = createLocalPlaneServer({
      directory: dir,
      assetsDirectory: null,
      integrationNow: () => new Date(nowMs),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const message = "Show my latest run in long-ago";
      const res = await fetch(`http://127.0.0.1:${port}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message }),
      });
      const plane = (await res.json()) as ChatResponse;
      const terminal = await answerLocalChat(
        { message },
        { directory: dir, nowMs, adapters: createCliChatAdapters({ directory: dir, nowMs }) },
      );
      expect(plane.message.content).toContain("Session in long-ago (claude-code,");
      expect(terminal.message.content).toBe(plane.message.content);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("answers about a run that is too long for the plane to replay", async () => {
    const dir = tempDir();
    const session = { sessionId: "long-run", at: new Date(nowMs - 3_600_000).toISOString() };
    const call = (index: number): SessionEvent => ({
      ...session,
      kind: "tool.call",
      eventId: `call-${index}`,
      toolName: "Read",
      errored: false,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      // One passing check, and one edit after everything else.
      ...(index === 1 ? { toolName: "Bash", verificationKind: "test", verificationPassed: true } : {}),
      ...(index === SESSION_REPLAY_MAX_ROWS ? { toolName: "Edit" } : {}),
    });
    appendLocalEvents(
      [
        {
          ...session,
          kind: "session.start",
          eventId: "long-run-start",
          repoId: "a".repeat(64),
          repoLabel: "seorak",
          agent: "claude-code",
          agentVersion: "1.0.0",
        },
        ...Array.from({ length: SESSION_REPLAY_MAX_ROWS }, (_, index) => call(index + 1)),
      ],
      dir,
      nowMs,
    );
    const server = createLocalPlaneServer({ directory: dir, assetsDirectory: null });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const ask = async (message: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message, context: { sessionId: session.sessionId } }),
      });
      const { message: answer } = (await res.json()) as Partial<ChatResponse>;
      return { status: res.status, content: answer?.content };
    };
    try {
      expect(await ask("Verify this run")).toEqual({
        status: 200,
        content: expect.stringMatching(
          /stale verification \(needs attention; 1 edit that the last passing test did not see\)\. .* over 10,000 events/,
        ),
      });
      expect(await ask("What did this run cost?")).toEqual({
        status: 200,
        content: expect.stringMatching(/10000 tool calls.*\. .* over 10,000 events/),
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("says that leaks are not measured when there is no ledger of them", async () => {
    const directory = tempDir();
    appendLocalEvents([], directory);
    const { message } = await answerLocalChat(
      { message: "Do I have any leaks?" },
      { adapters: createCliChatAdapters({ directory }), directory },
    );
    expect(message.content).toContain("Leaks have not been measured yet.");
  });

  it("counts more running sessions than the plane reads one by one", async () => {
    const dir = tempDir();
    const at = new Date(nowMs - 60_000).toISOString();
    const running = SESSION_MATERIALIZATION_MAX_ROWS + 1;
    // The plane dates its overview itself, so both reads get the same time here.
    vi.spyOn(Date, "now").mockReturnValue(nowMs);
    appendLocalEvents(
      Array.from(
        { length: running },
        (_, index): SessionEvent => ({
          kind: "session.start",
          sessionId: `run-${index}`,
          eventId: `run-${index}-start`,
          at,
          repoId: "a".repeat(64),
          repoLabel: "seorak",
          agent: "claude-code",
          agentVersion: "1.0.0",
        }),
      ),
      dir,
      nowMs,
    );
    const server = createLocalPlaneServer({
      directory: dir,
      assetsDirectory: null,
      integrationNow: () => new Date(nowMs),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const ask = async (message: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message }),
      });
      const { message: answer } = (await res.json()) as Partial<ChatResponse>;
      return { status: res.status, content: answer?.content };
    };
    try {
      const answers = [
        ["What is running right now?", `${running} sessions running or waiting on you right now. That is too many`],
        ["Stop my claude session", `Right now ${running} sessions are running or waiting on you. You can`],
        // The recap has them from the overview, which read them all.
        ["Give me a 7d recap", `(0 ended, 0 not ended). ${running} sessions running right now.`],
      ] as const;
      for (const [message, content] of answers) {
        expect(await ask(message)).toEqual({
          status: 200,
          content: expect.stringContaining(content),
        });
      }
      // None of them did anything yet, so no project is the most active one.
      expect((await ask("Give me a 7d recap")).content).not.toContain("Most active project");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
