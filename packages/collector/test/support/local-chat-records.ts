/**
 * The histories the chat golden asks its questions of, each as the read adapters
 * a plane would hand the chat for it.
 *
 * `busy` is a full week, `light` is two runs in one project, and `fresh` is a
 * machine that has captured nothing, with the readings the real builders return
 * over an empty history. `gaps` and `edges` are the busy week with its optional
 * readings missing and with its numbers on the border of a rule. Lists are out
 * of order and longer than any answer quotes, so an answer that stops sorting or
 * cutting them moves. Rows carry only the fields an answer reads.
 *
 * Everything is frozen, because the plane answers from the overview it has
 * cached: an intent that sorted a list in place would reorder the dashboard's
 * copy too.
 */
import { emptySessionHygieneFacts } from "../../src/integrity/receipt.ts";
import {
  DEFAULT_THRESHOLDS,
  SIGNAL_CATALOG,
  coerceNotificationSettings,
  emptyMachineReading,
  emptyPerformanceSnapshot,
  type AgentOutcomeRollup,
  type AgentRollup,
  type CapacityReading,
  type DeveloperModelSnapshot,
  type FootprintReading,
  type HeavyCommandRun,
  type Intervention,
  type LayerTotals,
  type LeakFinding,
  type LineSurvivalRollup,
  type LocalAccountProfileStatus,
  type LocalAccountsSnapshot,
  type MachineDeviceReading,
  type ModelRollup,
  type NotificationSettings,
  type OverviewSnapshot,
  type ProjectRollup,
  type ReplaySession,
  type ResourceRow,
  type RunVerificationReceipt,
  type RunVerificationStatus,
  type VerificationCheckKind,
  type SessionSummary,
} from "@seorak/types";
import type { LocalChatReadAdapters } from "../../src/local-chat.ts";
import { LocalReplayTooLargeError } from "../../src/local-projection.ts";

export const NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");
const minutesAgo = (minutes: number): string => new Date(NOW_MS - minutes * 60_000).toISOString();

/** What one adapter answers when it has something to say. */
type Reading<Name extends keyof LocalChatReadAdapters> = NonNullable<
  Awaited<ReturnType<Extract<LocalChatReadAdapters[Name], (...args: never[]) => unknown>>>
>;

/** One history, as plain readings. */
interface Readings {
  overview: OverviewSnapshot;
  /** The projects of the record that the overview has nothing on. */
  idle?: string[];
  model: DeveloperModelSnapshot;
  live: SessionSummary[];
  /** Newest first, as the session page returns them. */
  sessions: SessionSummary[];
  replays: ReplaySession[];
  /** The runs with more events than the plane replays. */
  tooLong: string[];
  receipts: Reading<"getVerify">[];
  interventions: Intervention[];
  watches: NotificationSettings;
  accounts: LocalAccountsSnapshot;
  preflight: Reading<"getPreflight"> | null;
  scoreboard: Reading<"getScoreboard">;
  footprint: FootprintReading | null;
  capacity: CapacityReading | null;
  leaks: LeakFinding[] | null;
  resources: ResourceRow[];
}

/* -------------------------------------------------------------------------- */
/* Runs                                                                        */
/* -------------------------------------------------------------------------- */

function run(
  sessionId: string,
  project: string,
  agent: string,
  rest: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    sessionId,
    project,
    repoId: `repo-${project}`,
    agent,
    status: "active",
    startedAt: minutesAgo(90),
    lastEventAt: minutesAgo(2),
    elapsedSeconds: 5_280,
    toolCallCount: 18,
    tokens: { input: 90_000, output: 15_000, cacheRead: 200_000, cacheWrite: 10_000, total: 105_000 },
    costUsd: 1.4,
    burnRateUsdPerMin: 0.1,
    ...rest,
  };
}

const ended = { status: "ended", endedAt: minutesAgo(2) } as const;

function receipt(
  status: RunVerificationStatus,
  unverifiedEditsAfterCheck: number,
  verifiedKinds: VerificationCheckKind[] = status === "unverified" ? [] : ["test"],
  lastVerificationPassed: boolean | null = status === "unverified" ? null : true,
) {
  return {
    status,
    unverifiedEditsAfterCheck,
    verifiedKinds,
    lastVerificationPassed,
    hygiene: { ...emptySessionHygieneFacts(0), diffInspected: true },
  } as RunVerificationReceipt;
}

function replay(sessionId: string, agent: string, rest: Partial<ReplaySession> = {}): ReplaySession {
  return {
    sessionId,
    agent,
    endedAt: minutesAgo(2),
    totals: { costUsd: 2.25, tokensTotal: 640, toolCallCount: 31, measured: { costUsd: true } },
    ...rest,
  } as ReplaySession;
}

function verified(
  sessionId: string,
  repoLabel: string,
  readyToFinish: boolean,
  receipt: RunVerificationReceipt,
): Reading<"getVerify"> {
  return { sessionId, repoLabel, readyToFinish, status: receipt.status, receipt } as Reading<"getVerify">;
}

/** An alert. One about the whole machine names no run and no repo. */
function fire(
  signalLabel: string,
  body: string,
  minutes: number,
  about: Partial<Intervention>,
): Intervention {
  return {
    signalLabel,
    body,
    triggeredAt: minutesAgo(minutes),
    project: "This machine",
    repoId: "",
    sessionId: "",
    ...about,
  } as Intervention;
}

/* -------------------------------------------------------------------------- */
/* The window                                                                  */
/* -------------------------------------------------------------------------- */

function survival(rate: number | null, linesSurviving = 0, linesAuthored = 0, sessionsRated = 0) {
  return { rate, linesSurviving, linesAuthored, sessionsRated } as LineSurvivalRollup;
}

function project(
  name: string,
  sessions: number,
  costUsd: number | null,
  rest: Partial<ProjectRollup> = {},
): ProjectRollup {
  return {
    project: name,
    repoId: `repo-${name}`,
    sessions,
    costUsd,
    shipRate: null,
    lineSurvival: null,
    dailyTrends: [],
    byAgent: [],
    byModel: [],
    byTool: [],
    agentOutcomes: [],
    ...rest,
  } as ProjectRollup;
}

function agent(id: string, sessions: number, costUsd: number | null, added: number | null) {
  const lines = added === null ? null : { added, removed: added / 4 };
  return { agent: id, sessions, costUsd, lines, tokensTotal: sessions * 40_000 } as AgentRollup;
}

function agentOutcome(id: string, survivalRate: number | null) {
  return { agent: id, survivalRate } as AgentOutcomeRollup;
}

function model(name: string, costUsd: number | null, tokensTotal: number) {
  return { model: name, costUsd, tokensTotal } as ModelRollup;
}

function machine(chip: string | null, observedSeconds: number, saturatedSeconds: number) {
  return {
    hardware: { chip, cpuCores: 12 },
    saturation: { observedSeconds, saturatedSeconds },
  } as MachineDeviceReading;
}

function heavyCommand(command: string, peakCores: number, project: string | null) {
  return { command, peakCores, project } as HeavyCommandRun;
}

/** Each rescue is the agent that made it and the agent whose work it saved. */
function integrity(
  sessionsEvaluated: number,
  cleanCount: number,
  staleVerificationCount: number,
  hygieneWarningCount: number,
  rescues: Array<[agent: string, rescuedFromAgent: string]>,
) {
  return {
    sessionsEvaluated,
    cleanCount,
    staleVerificationCount,
    hygieneWarningCount,
    unverifiedCount: sessionsEvaluated - cleanCount - staleVerificationCount - hygieneWarningCount,
    recentReceipts: rescues.map(([agent, rescuedFromAgent]) => ({ agent, rescuedFromAgent })),
    rescues: {
      totalCount: rescues.length,
      byAgent: [...new Set(rescues.flat())].map((agent) => ({
        agent,
        rescuesPerformed: rescues.filter(([by]) => by === agent).length,
        rescuesNeeded: rescues.filter(([, from]) => from === agent).length,
      })),
    },
  } as OverviewSnapshot["integrity"];
}

const FRESH_OVERVIEW: OverviewSnapshot = {
  generatedAt: minutesAgo(0),
  rangeDays: 7,
  maxRangeDays: 90,
  live: [],
  usage: {
    totals: { sessions: 0, toolCalls: 0, sessionsDelta: { current: 0, previous: null } },
    cost: { totalUsd: null, sessionsWithCost: 0, delta: null },
    lines: null,
    dailyTrends: [],
    projects: [],
    momentum: [],
    portfolio: { windowDays: 0, reposTotal: 0, reposMoved: 0, reposQuiet: 0, repos: [] },
    cacheReuseRatio: null,
    costPerEdit: null,
  },
  outcomes: {
    endReasons: [],
    activeCount: 0,
    endedCount: 0,
    stuckness: { rate: null, stuckCount: 0, inFlight: 0, stuckSessionIds: [] },
    endReasonsByDay: [],
    oneShotRate: null,
    shipRate: null,
    lineSurvival: survival(null),
    bySession: [],
  },
  activity: { hourlyDistribution: [], agentHourly: [], endReasonsByHour: [] },
  tools: {
    byTool: [],
    callStats: { totalCalls: 0, errorRate: null },
    byModel: [],
    byAgent: [],
    agentDaily: [],
    agentModels: [],
    agentOutcomes: [],
    agentOutcomesUnusable: 0,
    verification: [],
  },
  codebase: { files: [], directories: [], rework: [], commitStats: null, filesInPlay: null },
  machine: emptyMachineReading(),
  integrity: integrity(0, 0, 0, 0, []),
  performance: emptyPerformanceSnapshot(),
  thresholds: { ...DEFAULT_THRESHOLDS },
  usageAllowances: [],
};

/** Another overview with some of its readings changed. */
function overview(from: OverviewSnapshot, change: (next: OverviewSnapshot) => void): OverviewSnapshot {
  const next = structuredClone(from);
  change(next);
  return next;
}

const BUSY_OVERVIEW = overview(FRESH_OVERVIEW, (o) => {
  o.usage.totals = { sessions: 30, toolCalls: 410, sessionsDelta: { current: 30, previous: 21 } };
  o.usage.cost = {
    totalUsd: 158.5,
    sessionsWithCost: 18,
    delta: { current: 158.5, previous: 120 },
  };
  // The three models without a price, a part of them yesterday.
  o.usage.partial = { unpricedTokens: 2_040_900 };
  o.usage.dailyTrends = [
    { day: "2026-12-19", sessions: 7, costUsd: 9.5, tokensTotal: 88_000, partial: { unpricedTokens: 40_900 } },
    { day: "2026-12-20", sessions: 3, costUsd: 4.25, tokensTotal: 145_000 },
  ];
  o.usage.projects = [
    project("atlas", 5, 5, {
      shipRate: 0.6,
      costDelta: { current: 5, previous: 2 },
      tokensTotal: 310_000,
      dailyTrends: [{ day: "2026-12-20", sessions: 2, costUsd: 1.75, tokensTotal: 90_000 }],
      byAgent: [agent("codex", 3, 4, 90), agent("claude-code", 2, 1, null)],
      agentOutcomes: [],
      byModel: [model("gpt-5.1-codex", 4, 210_000), model("claude-opus-4-5", 1, 100_000)],
      byTool: [{ tool: "Edit", calls: 12, sessions: 4 }],
    }),
    project("retired", 4, 1, { archived: true }),
    project("harbor", 1, 140, { shipRate: 1, lineSurvival: survival(0.5, 40, 80, 1) }),
    project("notes", 11, null, { lineSurvival: survival(null) }),
    project("seorak", 7, 12.5, { shipRate: 0.78, lineSurvival: survival(0.84, 420, 500, 6) }),
    // Matching a one-letter name would claim every question with "a" in it.
    project("a", 2, 0),
  ];
  o.usage.cacheReuseRatio = 0.72;
  o.outcomes.activeCount = 4;
  o.outcomes.endedCount = 26;
  o.outcomes.stuckness = {
    rate: 0.5,
    stuckCount: 2,
    inFlight: 4,
    stuckSessionIds: ["run-stuck", "run-child"],
  };
  o.outcomes.oneShotRate = 0.64;
  o.outcomes.shipRate = 0.71;
  o.outcomes.lineSurvival = survival(0.82, 492, 600, 8);
  o.tools.byTool = [
    { tool: "Edit", calls: 96, sessions: 21 },
    { tool: "Bash", calls: 184, sessions: 25 },
    { tool: "Read", calls: 1, sessions: 1 },
  ];
  o.tools.byAgent = [
    agent("gemini-cli", 2, 1.5, 40),
    agent("codex", 6, 24, 200),
    agent("copilot-cli", 1, null, null),
    agent("claude-code", 16, 133, 640),
    agent("cursor", 5, null, null),
  ];
  o.tools.agentOutcomes = [agentOutcome("codex", null), agentOutcome("claude-code", 0.84)];
  o.tools.byModel = [
    model("gpt-5.1-codex", 24, 260_000),
    model("in-house-small", null, 900),
    model("claude-opus-4-5", 134.5, 1_240_000),
    model("in-house-medium", null, 40_000),
    model("in-house-large", null, 2_000_000),
  ];
  o.machine.machines = [machine("Apple M4 Pro", 40_000, 9_000)];
  o.machine.heavyCommands = [heavyCommand("vitest", 6.25, "seorak"), heavyCommand("tsc", 9.5, "atlas")];
  o.integrity = integrity(12, 7, 3, 2, [
    ["claude-code", "codex"],
    ["codex", "cursor"],
  ]);
  o.performance.autonomy.overall.medianActiveMinutesPerPrompt = 4.25;
  o.performance.exploration.readsPerEdit = 2.375;
  o.performance.fleet.treeCount = 2;
  o.performance.fleet.childSessions = 5;
  o.performance.landing = {
    landed: { runs: 9, pricedRuns: 9, costUsd: 90, medianCostUsd: 8.5 },
    notLanded: { runs: 6, pricedRuns: 6, costUsd: 45, medianCostUsd: 6.25 },
    undetermined: { runs: 3, pricedRuns: 1, costUsd: 2, medianCostUsd: null },
    costPerLandedRun: 15,
  };
  o.performance.autonomy.waits = {
    sessionsObserved: 16,
    approval: { count: 12, totalMs: 600_000, medianMs: 35_000, overLimit: 0, droppedCount: 0 },
    idlePrompt: { count: 3, totalMs: 900_000, medianMs: null, overLimit: 2, droppedCount: 0 },
    turnEnd: { count: 20, totalMs: 420_000, medianMs: 18_000, overLimit: 0, droppedCount: 0 },
  };
  o.performance.verificationLoops.recovery = {
    sessionsObserved: 12,
    loops: 7,
    passedWithoutEdit: 2,
    unresolved: 1,
    medianActiveMsToGreen: 240_000,
    medianCallsToGreen: 4,
    pricedLoops: 7,
    medianCostUsd: 0.62,
    droppedCount: 0,
    byKind: [],
  };
});

/** One run yesterday, priced in part, and one today that has no price yet. */
const LIGHT_OVERVIEW = overview(FRESH_OVERVIEW, (o) => {
  o.usage.totals = { sessions: 2, toolCalls: 24, sessionsDelta: { current: 2, previous: 1 } };
  o.usage.cost = {
    totalUsd: 3,
    sessionsWithCost: 1,
    costPartial: true,
    delta: { current: 3, previous: 4 },
  };
  o.usage.dailyTrends = [
    { day: "2026-12-19", sessions: 1, costUsd: 3, tokensTotal: 52_000 },
    { day: "2026-12-20", sessions: 1, costUsd: null, tokensTotal: 0 },
  ];
  o.usage.projects = [project("notes", 2, 3)];
  o.outcomes.activeCount = 1;
  o.outcomes.endedCount = 1;
  o.outcomes.stuckness = { rate: 0, stuckCount: 0, inFlight: 1, stuckSessionIds: [] };
  o.tools.byAgent = [agent("claude-code", 2, 3, null)];
  o.tools.byModel = [model("claude-sonnet-4-5", 3, 52_000)];
  o.machine.machines = [machine(null, 0, 0)];
  o.machine.heavyCommands = [heavyCommand("cargo", 3, null)];
});

function developerModel(
  change: (next: DeveloperModelSnapshot) => void = () => {},
): DeveloperModelSnapshot {
  const next: DeveloperModelSnapshot = {
    scope: { rangeDays: 30, maxRangeDays: 90, repoId: null, generatedAt: minutesAgo(0) },
    focus: { projectFocus: [] },
    outcomes: {
      shipRate: null,
      lineSurvival: survival(null),
      stuckness: { rate: null, stuckCount: 0, inFlight: 0, stuckSessionIds: [] },
      endReasons: [],
      shipped: 0,
      shipDeterminable: 0,
    },
    activity: { hourlyDistribution: [], endReasonsByHour: [] },
    tools: {
      byTool: [],
      byModel: [],
      callStats: { errorRate: null, erroredCalls: 0, callsWithResult: 0 },
      verification: [],
    },
  };
  change(next);
  return next;
}

const BUSY_MODEL = developerModel((m) => {
  m.focus.projectFocus = [
    { repoId: "repo-atlas", project: "atlas", sessions: 9, share: 0.25 },
    { repoId: "repo-seorak", project: "seorak", sessions: 27, share: 0.75 },
  ];
  m.outcomes.shipRate = 0.71;
  m.outcomes.lineSurvival = survival(0.82, 492, 600, 8);
  // The peak hour is spread over two days, and neither of its cells is the largest.
  m.activity.hourlyDistribution = [
    { dow: 2, hour: 15, sessions: 12 },
    { dow: 1, hour: 9, sessions: 8 },
    { dow: 5, hour: 23, sessions: 9 },
    { dow: 3, hour: 9, sessions: 7 },
  ];
  // The best part of the day has just enough runs to be rated. At night every run
  // shipped, but they are one too few.
  m.conditional = {
    shipByStartHour: [
      { hour: 9, shipped: 6, determinable: 12 },
      { hour: 13, shipped: 1, determinable: 2 },
      { hour: 15, shipped: 3, determinable: 3 },
      { hour: 18, shipped: 2, determinable: 8 },
      { hour: 23, shipped: 4, determinable: 4 },
    ],
  };
});

/* -------------------------------------------------------------------------- */
/* The machine and the accounts                                                */
/* -------------------------------------------------------------------------- */

const quota = (usedPercent: number | null) =>
  usedPercent === null ? null : { usedPercent, remainingUpperBoundPercent: 100 - usedPercent };

function account(
  label: string,
  agent: string,
  fiveHour: number | null,
  weekly: number | null,
  quotaPollDiagnostic: string | null = null,
): LocalAccountProfileStatus {
  return {
    label,
    agent,
    windows: { rolling5h: quota(fiveHour), weekly: quota(weekly) },
    quotaPollDiagnostic,
  } as LocalAccountProfileStatus;
}

function accounts(
  profiles: LocalAccountProfileStatus[],
  mostHeadroom: { label: string; remainingUpperBoundPercent: number } | null = null,
): LocalAccountsSnapshot {
  return { accounts: profiles, mostHeadroom } as LocalAccountsSnapshot;
}

function preflight(
  verdict: Reading<"getPreflight">["verdict"],
  activeSessions: string[],
  activeFileCollisions: number,
  reasons: Partial<Pick<Reading<"getPreflight">, "blockingReasons" | "cautionReasons">> = {},
): Reading<"getPreflight"> {
  return {
    verdict,
    blockingReasons: [],
    cautionReasons: [],
    ...reasons,
    repoLabel: null,
    activeSessions: activeSessions.map((sessionId) => ({ sessionId })),
    activeFileCollisions,
  } as unknown as Reading<"getPreflight">;
}

function capacity(
  verdict: CapacityReading["verdict"],
  binding: CapacityReading["binding"],
  availableBytes: number | null,
) {
  return { verdict, binding, memory: { availableBytes } } as CapacityReading;
}

function layer(items: number, privateBytes: number | null, safeBytes: number | null) {
  return { items, privateBytes, safeBytes } as LayerTotals;
}

function footprint(
  observedAt: string | null,
  layers: Array<Record<"sediment" | "surface" | "water", LayerTotals>> = [],
  machineLayers: LayerTotals[] = [],
): FootprintReading {
  return {
    observedAt,
    projects: layers.map((reclaimable) => ({
      // Source is not reclaimable, so an answer that counted it would jump.
      layers: { bedrock: layer(1_000, 1_000_000_000, null), ...reclaimable },
    })),
    machine: { layers: machineLayers.map((totals) => ({ totals })) },
  } as FootprintReading;
}

function leak(pattern: string) {
  return { pattern } as LeakFinding;
}

function resource(kind: ResourceRow["kind"], state: ResourceRow["state"]) {
  return { kind, state } as ResourceRow;
}

function scoreboard(rescueCount: number) {
  return { integrity: { rescueCount } } as Reading<"getScoreboard">;
}

/* -------------------------------------------------------------------------- */
/* The histories                                                               */
/* -------------------------------------------------------------------------- */

const FRESH: Readings = {
  overview: FRESH_OVERVIEW,
  model: developerModel(),
  live: [],
  sessions: [],
  replays: [],
  tooLong: [],
  receipts: [],
  interventions: [],
  watches: coerceNotificationSettings(undefined),
  accounts: accounts([]),
  preflight: preflight("proceed", [], 0),
  scoreboard: scoreboard(0),
  footprint: null,
  capacity: null,
  leaks: null,
  resources: [],
};

const LIGHT_RUN = run("run-only", "notes", "claude-code", { costUsd: null });

const LIGHT: Readings = {
  ...FRESH,
  overview: LIGHT_OVERVIEW,
  model: developerModel((m) => {
    m.activity.hourlyDistribution = [{ dow: 1, hour: 9, sessions: 2 }];
  }),
  live: [LIGHT_RUN],
  sessions: [LIGHT_RUN],
  interventions: [
    fire("Memory pressure", "Available memory dropped to 1.9 GiB, below the 4 GiB reserve.", 40, {
      held: true,
    }),
  ],
  accounts: accounts([
    account("Personal", "claude-code", 88.4, null),
    account("Shared", "codex", null, 31),
    account("Even", "claude-code", 50, 50),
  ]),
  preflight: preflight("caution", ["run-only"], 0, { cautionReasons: ["quota_low"] }),
  footprint: footprint(minutesAgo(10), [
    { sediment: layer(1, 4_000, null), surface: layer(0, null, null), water: layer(0, null, null) },
  ]),
  capacity: capacity("go", null, null),
  leaks: [leak("tmp-*")],
  resources: [resource("cache", "safe")],
};

const BUSY: Readings = {
  overview: BUSY_OVERVIEW,
  model: BUSY_MODEL,
  live: [
    run("run-ended", "harbor", "gemini-cli", ended),
    run("run-waiting", "seorak", "claude-code", { awaitingInput: true }),
    run("run-stuck", "atlas", "codex", { status: "stuck" }),
    run("run-child", "seorak", "claude-code", { status: "stuck", parentSessionId: "run-waiting" }),
    run("run-idle", "notes", "cursor", { status: "idle", awaitingInput: true }),
  ],
  sessions: [
    run("run-latest", "seorak", "claude-code", { ...ended, elapsedSeconds: 7_200 }),
    run("run-atlas", "atlas", "codex", { ...ended, elapsedSeconds: 840 }),
    run("run-long-ago", "long-ago", "codex", { ...ended, elapsedSeconds: 60 }),
    run("run-empty", "atlas", "gemini-cli", {
      ...ended,
      toolCallCount: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: 0,
    }),
    run("run-ready", "seorak", "claude-code", ended),
    run("run-stale", "seorak", "claude-code", { elapsedSeconds: 2_400 }),
    run("run-unpriced", "notes", "cursor", {
      elapsedSeconds: 45,
      toolCallCount: 1,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: null,
    }),
    run("run-long", "seorak", "claude-code", {
      ...ended,
      elapsedSeconds: 41_400,
      toolCallCount: 11_260,
      costUsd: 74.5,
    }),
  ],
  replays: [
    replay("run-ready", "claude-code", { integrity: receipt("clean", 0) }),
    replay("run-stale", "claude-code", { integrity: receipt("stale_verification", 1) }),
    // Two runs the session list no longer has: one priced, one with nothing measured.
    replay("run-unlisted-priced", "codex"),
    replay("run-unlisted-bare", "gemini-cli", {
      endedAt: null,
      totals: { costUsd: 0, tokensTotal: 0, toolCallCount: 1, promptCount: 0 },
    }),
  ],
  tooLong: ["run-long", "run-unlisted-long"],
  receipts: [
    verified("run-ready", "seorak", true, receipt("clean", 0)),
    verified("run-stale", "seorak", false, receipt("stale_verification", 1)),
    verified("run-unlisted-bare", "harbor", false, receipt("unverified", 3, [], false)),
    verified("run-long", "seorak", false, receipt("stale_verification", 2, ["test", "lint"])),
    verified("run-unlisted-long", "harbor", false, receipt("unverified", 3)),
  ],
  interventions: [
    fire("Cost spike", "Estimated cost is adding up. $5.40 so far, past the $5.00 mark.", 300, {
      project: "atlas",
      repoId: "repo-atlas",
      sessionId: "run-atlas",
    }),
    fire("Stuck loop", "Looks like a loop, ran Edit 5 times in a row.", 15, {
      project: "seorak",
      repoId: "repo-seorak",
      sessionId: "run-waiting",
    }),
    fire("Long session", "Running long, 88 minutes in.", 90, {
      project: "seorak",
      repoId: "repo-seorak",
      sessionId: "run-waiting",
      held: true,
    }),
  ],
  watches: coerceNotificationSettings({
    signals: {
      cost_spike: { enabled: true, thresholds: { costSpikeUsd: 6.5 } },
      long_session: { enabled: false },
      daily_cost_cap: { enabled: true, thresholds: { dailyCostCapUsd: 25 } },
    },
    perProject: {
      "repo-seorak": { overrides: { cost_spike: { thresholds: { costSpikeUsd: 12 } } } },
      "repo-notes": { muted: true },
    },
  }),
  accounts: accounts(
    [
      account("Work", "claude-code", 42, 18),
      account("Team", "codex", 10, 63),
      account("Side", "gemini-cli", null, null, "sign in again"),
      account("Lab", "opencode", null, null),
      account("Spare", "antigravity", null, null),
    ],
    { label: "Work", remainingUpperBoundPercent: 58 },
  ),
  preflight: preflight("hold", ["run-waiting", "run-stuck", "run-child", "run-idle"], 2, {
    blockingReasons: ["independent_file_collision", "disk_low"],
    cautionReasons: ["quota_low", "concurrent_active_sessions", "stale_git_lock"],
  }),
  scoreboard: scoreboard(3),
  footprint: footprint(
    minutesAgo(10),
    [
      {
        sediment: layer(3, 6_000_000_000, 4_000_000_000),
        surface: layer(2, 900_000_000, null),
        water: layer(1, null, 0),
      },
      {
        sediment: layer(4, 2_000_000_000, 1_500_000_000),
        surface: layer(0, 0, 0),
        water: layer(0, 0, 0),
      },
    ],
    [layer(5, 3_000_000_000, 2_500_000_000)],
  ),
  capacity: capacity("go_reduced", "memory", 6.2 * 1024 ** 3),
  leaks: [leak("vitest-*"), leak("esbuild-*")],
  resources: [resource("worktree", "needs_review"), resource("cache", "safe")],
};

const GAPS: Readings = {
  ...BUSY,
  overview: overview(BUSY_OVERVIEW, (o) => {
    o.usage.cost.delta = { current: 158.5, previous: null };
    o.usage.dailyTrends = [{ day: "2026-12-20", sessions: 3, costUsd: 4.25 }];
    // The most expensive project and the most active one were archived.
    for (const p of o.usage.projects) {
      if (p.project === "harbor" || p.project === "notes") p.archived = true;
    }
  }),
  model: developerModel((m) => {
    m.focus.projectFocus = [{ repoId: "repo-seorak", project: "seorak", sessions: 3, share: null }];
    m.activity.hourlyDistribution = [{ dow: 1, hour: 9, sessions: 3 }];
  }),
  preflight: null,
  footprint: footprint(null),
};

const EDGES: Readings = {
  ...BUSY,
  // Two weeks of models that cost nothing: a level spend, and no percentage of zero.
  overview: overview(BUSY_OVERVIEW, (o) => {
    o.usage.cost.totalUsd = 0;
    o.usage.cost.delta = { current: 0, previous: 0 };
    for (const p of o.usage.projects) p.costUsd = 0;
    // One of each, so the words must be singular.
    o.outcomes.stuckness = { rate: 0.25, stuckCount: 1, inFlight: 4, stuckSessionIds: ["run-stuck"] };
    o.integrity = integrity(12, 8, 3, 1, []);
    // Names that hold another project's name.
    o.usage.projects.push(project("atlas.dev", 3, 0), project("notes app", 6, 0));
    // Two repos with one name, and one of them only opened a session.
    o.usage.projects.push(project("web", 4, 0), project("web", 0, null, { repoId: "repo-web-2" }));
  }),
  // One run short of enough to rate the only hour it has.
  model: developerModel((m) => {
    m.activity.hourlyDistribution = [{ dow: 1, hour: 2, sessions: 4 }];
    m.conditional = { shipByStartHour: [{ hour: 2, shipped: 3, determinable: 4 }] };
  }),
  sessions: [
    ...BUSY.sessions,
    run("run-atlas-dev", "atlas.dev", "codex", ended),
    run("run-notes-app", "notes app", "cursor", ended),
    run("run-web", "web", "cursor", { ...ended, lastEventAt: minutesAgo(30) }),
    run("run-web-2", "web", "codex", { ...ended, repoId: "repo-web-2" }),
  ],
  // Fired from a run outside any repo.
  interventions: [
    fire(
      "Machine already full",
      "Started vitest at 6.2 cores while about 19.4 threads were running or waiting on a 12-core machine.",
      5,
      { sessionId: "run-waiting" },
    ),
  ],
  // Every watch that has a threshold is off.
  watches: coerceNotificationSettings({
    signals: Object.fromEntries(
      Object.values(SIGNAL_CATALOG)
        .filter(({ thresholds }) => thresholds.length > 0)
        .map(({ id }) => [id, { enabled: false }]),
    ),
  }),
  // The scan ran and found nothing.
  leaks: [],
};

/** Project names that are ordinary words, hold each other, or hold an agent, and three that are idle. */
const NAMES: Readings = {
  ...BUSY,
  overview: overview(BUSY_OVERVIEW, (o) => {
    o.usage.projects.push(
      project("next", 3, 4),
      project("cost", 1, 0.5),
      project("claude-tools", 4, 6),
      project("test", 2, 1),
      project("today-app", 2, 3),
      project("claude", 1, 2),
      project("c++", 1, 1),
    );
  }),
  sessions: [...BUSY.sessions, run("run-next", "next", "codex", ended), run("run-test", "test", "codex", ended)],
  idle: ["next.js", "tests", "web app", "verify"],
};

/* -------------------------------------------------------------------------- */
/* The planes that serve them                                                  */
/* -------------------------------------------------------------------------- */

function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(frozen);
  }
  return value;
}

/** What a self-hosted plane answers. It keeps the machine and the accounts to itself. */
function remotePlane(readings: Readings): LocalChatReadAdapters {
  const r = frozen(readings);
  return {
    // The overview carries the board that `/live` answers with.
    getOverview: () => ({ ...r.overview, live: r.live }),
    getProjectNames: () => [
      ...r.overview.usage.projects,
      ...(r.idle ?? []).map((name) => ({ project: name, repoId: `repo-${name}` })),
    ],
    getDeveloperModel: () => r.model,
    getLive: () => r.live,
    getInterventions: () => r.interventions,
    getWatchSettings: () => r.watches,
    getSessions: ({ limit, repoId } = {}) =>
      r.sessions.filter((s) => !repoId || s.repoId === repoId).slice(0, limit),
    getSessionSummary: (sessionId) => r.sessions.find((s) => s.sessionId === sessionId) ?? null,
    getReplay: (sessionId) => {
      if (r.tooLong.includes(sessionId)) throw new LocalReplayTooLargeError(10_001, 10_000);
      return r.replays.find((s) => s.sessionId === sessionId) ?? null;
    },
  };
}

/** What the plane on the developer's own machine answers. */
function loopbackPlane(readings: Readings): LocalChatReadAdapters {
  const r = frozen(readings);
  return {
    ...remotePlane(r),
    getVerify: (sessionId) => r.receipts.find((s) => s.sessionId === sessionId) ?? null,
    getAccounts: () => r.accounts,
    getPreflight: (repoId) =>
      r.preflight && { ...r.preflight, repoLabel: repoId?.replace("repo-", "") ?? null },
    getScoreboard: () => r.scoreboard,
    getFootprint: () => r.footprint,
    getCapacity: () => r.capacity,
    getLeaks: () => r.leaks,
    getResources: () => r.resources,
  };
}

export const RECORDS = {
  busy: loopbackPlane(BUSY),
  light: loopbackPlane(LIGHT),
  fresh: loopbackPlane(FRESH),
  gaps: loopbackPlane(GAPS),
  edges: loopbackPlane(EDGES),
  names: loopbackPlane(NAMES),
  "self-hosted": remotePlane(BUSY),
} satisfies Record<string, LocalChatReadAdapters>;
