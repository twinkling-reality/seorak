// Seorak demo scenario registry. Each scenario returns ONLY an
// OverviewSnapshot — no global/rank/team/memory/conversation/reports fixtures.
//
// The live sessions board is an explicit demo fixture; the current-state
// aggregates (totals, cost, projects, active/ended counts, callStats.totalCalls)
// are DERIVED from those sessions.
//
// Synthetic data, DEMO ONLY: the baseline/healthy scenarios (and the
// solo-cc/high-cost variants spread from them) INTENTIONALLY populate every
// event-log / deep-capture field (dailyTrends, hourlyDistribution, byTool,
// endReasons, stuckness, oneShotRate, byModel, errorRate) with deterministic
// synthetic data via createBaselineOverview, so ?demo can exercise each
// widget's populated state. This is the one sanctioned place for fabrication.
// The never-synthetic rule applies to the LIVE path only — the worker /overview
// endpoint and useOverview must ship honest empties (empty arrays / null) for
// every one of those fields, never zero-filled and never synthetic. Demo
// richness never leaks into the live path. The empty/no-live-sessions scenarios
// here model that honest empty state.

import { emptyMachineReading, resolveCapabilities, type DeveloperModelSnapshot } from '@seorak/types';

import type { OverviewSnapshot } from '../apiSchemas.js';
import { createEmptyDeveloperModel } from '../schemas/developer-model.js';
import {
  createBaselineOverview,
  buildDemoProjects,
  buildOvernightMachine,
} from './baseline.js';
import { createBaselineDeveloperModel } from './developerModel.js';
import { createEmptyOverviewDemo } from './empty.js';

import {
  DEFAULT_SCENARIO,
  DEMO_SCENARIO_IDS,
  isDemoScenarioId,
  type DemoScenarioId,
} from './meta.js';
export { DEFAULT_SCENARIO, DEMO_SCENARIO_IDS, isDemoScenarioId, type DemoScenarioId };

/** Catalog grouping in the switcher / browse table. */
export type DemoCategory = 'baseline' | 'empty-states' | 'coverage' | 'outcomes';

/**
 * Product pillars a scenario exercises. Prefer these over widget jargon when
 * picking or filtering scenarios — insight / intervention / introspection map
 * to the vision jobs; honesty covers capability-shaped multi-tool.
 */
export type DemoDimension =
  | 'live-presence'
  | 'cost'
  | 'capture-depth'
  | 'intervention'
  | 'introspection'
  | 'honesty';

export type DemoView = 'overview' | 'tools' | 'project' | 'compare' | 'replay' | 'model';

export interface DemoData {
  overview: OverviewSnapshot;
  developerModel?: DeveloperModelSnapshot;
}

export interface DemoScenario {
  id: DemoScenarioId;
  label: string;
  category: DemoCategory;
  dimensions: DemoDimension[];
  views: DemoView[];
  summary: string;
  whatToCheck: string;
  build: (rangeDays?: number) => DemoData;
}

// ── Scenario builders ───────────────────────────────────────────────

function normalizeModelRange(rangeDays?: number): 7 | 30 | 90 {
  if (rangeDays === 7 || rangeDays === 90) return rangeDays;
  return 30;
}

function healthy(rangeDays?: number): DemoData {
  const range = normalizeModelRange(rangeDays);
  return {
    overview: createBaselineOverview(range),
    developerModel: createBaselineDeveloperModel(range),
  };
}

function empty(rangeDays?: number): DemoData {
  const range = normalizeModelRange(rangeDays);
  return {
    overview: createEmptyOverviewDemo(range),
    developerModel: createEmptyDeveloperModel(range),
  };
}

// Solo on Claude Code: ONE session, ONE repo — every series clipped to that
// claim so Overview / Agents / Model / Project never keep baseline ghosts.
function soloCC(rangeDays?: number): DemoData {
  const range = normalizeModelRange(rangeDays);
  const base = createBaselineOverview(range);
  const one = base.live.filter((s) => s.agent === 'claude-code').slice(0, 1);
  const session = one[0];
  if (!session) {
    return { overview: createEmptyOverviewDemo(range), developerModel: createEmptyDeveloperModel(range) };
  }
  const toolCalls = session.toolCallCount;
  const costUsd = session.costUsd;
  const projects = buildDemoProjects(one, range);
  const day = base.usage.dailyTrends[base.usage.dailyTrends.length - 1]?.day;
  const overview = {
    ...base,
    live: one,
    usage: {
      ...base.usage,
      totals: { sessions: 1, toolCalls, sessionsDelta: null },
      cost: {
        totalUsd: costUsd,
        sessionsWithCost: costUsd != null && costUsd > 0 ? 1 : 0,
        delta: null,
      },
      lines: {
        added: 180,
        removed: 40,
        delta: null,
      },
      dailyTrends: base.usage.dailyTrends.map((d, i, arr) =>
        i === arr.length - 1
          ? { day: d.day, sessions: 1, costUsd }
          : { day: d.day, sessions: 0, costUsd: null },
      ),
      projects,
      momentum: base.usage.momentum.filter((m) => m.repoId === session.repoId),
      portfolio: {
        windowDays: 7,
        reposTotal: 1,
        reposMoved: 1,
        reposQuiet: 0,
        repos: base.usage.portfolio.repos.filter((r) => r.repoId === session.repoId),
      },
      cacheReuseRatio: 0.55,
      costPerEdit: costUsd == null ? null : Math.round((costUsd / Math.max(1, toolCalls * 0.35)) * 100) / 100,
    },
    outcomes: {
      ...base.outcomes,
      activeCount: session.status !== 'ended' ? 1 : 0,
      endedCount: session.status === 'ended' ? 1 : 0,
      stuckness: { rate: null, stuckCount: 0, inFlight: 0, stuckSessionIds: [] },
      endReasons: [],
      endReasonsByDay: [],
      oneShotRate: null,
      shipRate: projects[0]?.shipRate ?? null,
      lineSurvival: projects[0]?.lineSurvival ?? base.outcomes.lineSurvival,
      bySession: [],
    },
    activity: {
      hourlyDistribution: [],
      agentHourly: [],
      endReasonsByHour: [],
    },
    codebase: {
      files: projects[0]?.codebaseFiles ?? [],
      directories: projects[0]?.codebaseDirectories ?? [],
      rework: projects[0]?.codebaseRework ?? [],
      commitStats: {
        windowDays: 7,
        commits: projects[0]?.commitsFromSessions ?? 1,
        filesTouched: projects[0]?.codebaseFiles.length ?? 1,
        linesAdded: 180,
        linesDeleted: 40,
        generatedLinesExcluded: 0,
        commitsFromSessions: projects[0]?.commitsFromSessions ?? 1,
      },
      filesInPlay: (() => {
        const files = (base.codebase.filesInPlay?.files ?? [])
          .map((f) => ({
            ...f,
            projects: f.projects.filter((p) => p.repoId === session.repoId),
          }))
          .filter((f) => f.projects.length > 0);
        return { distinctFiles: files.length, files };
      })(),
    },
    tools: {
      byTool: (projects[0]?.byTool ?? []).slice(0, 5),
      callStats: { totalCalls: toolCalls, errorRate: null },
      byModel: (projects[0]?.byModel ?? []).slice(0, 3),
      byAgent: [
        {
          agent: session.agent,
          sessions: 1,
          activeSessions: session.status === 'ended' ? 0 : 1,
          toolCalls,
          tokensTotal: session.tokens.total,
          costUsd,
          lines: { added: 180, removed: 40 },
          lastEventAt: session.lastEventAt,
          capabilities: resolveCapabilities('claude-code'),
          erroredPresent: false,
        },
      ],
      agentOutcomes: base.tools.agentOutcomes.filter((o) => o.agent === 'claude-code'),
      agentOutcomesUnusable: 0,
      agentDaily: day
        ? [{
          agent: 'claude-code',
          day,
          sessions: 1,
          lines: { added: 180, removed: 40 },
          tokensTotal: session.tokens.total,
        }]
        : [],
      agentModels: (projects[0]?.byModel ?? []).slice(0, 3).map((m) => ({
        agent: 'claude-code' as const,
        model: m.model,
        calls: m.calls,
        tokensTotal: m.tokensTotal,
        costUsd: m.costUsd,
      })),
      verification: projects[0]?.verification ?? [],
    },
    machine: {
      machines: base.machine.machines.slice(0, 1).map((m) => {
        const hourStartMs = Math.floor(Date.parse(session.lastEventAt) / 3_600_000) * 3_600_000;
        return {
          deviceKey: m.deviceKey,
          hardware: m.hardware,
          live: {
            observedAt: session.lastEventAt,
            load1m: 6.2,
            swapUsedBytes: 0,
            saturated: false,
          },
          saturation: {
            observedSeconds: 3_600,
            saturatedSeconds: 0,
            peakLoad1m: 8.4,
            peakAt: session.lastEventAt,
            peakSwapBytes: 0,
          },
          windows: [],
          hours: [
            {
              hour: new Date(hourStartMs).toISOString(),
              cpuCores: m.hardware.cpuCores,
              observedSeconds: 3_600,
              saturatedSeconds: 0,
              peakLoad1m: 8.4,
              peakSwapBytes: 0,
            },
          ],
        };
      }),
      byProject: base.machine.byProject
        .filter((p) => p.repoId === session.repoId)
        .map((p) => ({
          ...p,
          loggedCoreSeconds: 1_800,
          unloggedCoreSeconds: 0,
          peakCores: 4.2,
          peakMemoryBytes: 2_147_483_648,
          saturatedSeconds: 0,
          heavyCommandCount: 0,
        })),
      byAgent: [
        {
          agent: session.agent,
          coreSeconds: 1_800,
          peakCores: 4.2,
          heavyCommandCount: 0,
          startedIntoFullMachineCount: 0,
        },
      ],
      unattributedCoreSeconds: 1_100,
      heavyCommands: [],
    },
  };

  return {
    overview,
    developerModel: createBaselineDeveloperModel(range, overview),
  };
}

// History without a live board: window widgets stay populated; live hero is empty.
function noLiveSessions(rangeDays?: number): DemoData {
  const range = normalizeModelRange(rangeDays);
  const base = createBaselineOverview(range);
  const overview = {
    ...base,
    live: [],
    outcomes: {
      ...base.outcomes,
      activeCount: 0,
      stuckness: { rate: null, stuckCount: 0, inFlight: 0, stuckSessionIds: [] },
    },
    usage: {
      ...base.usage,
      projects: base.usage.projects.map((p) => ({ ...p, activeSessions: 0 })),
    },
    tools: {
      ...base.tools,
      byAgent: base.tools.byAgent.map((a) => ({ ...a, activeSessions: 0 })),
    },
    codebase: {
      ...base.codebase,
      filesInPlay: { files: [], distinctFiles: 0 },
    },
    machine: {
      ...base.machine,
      machines: base.machine.machines.map((m) => ({ ...m, live: null })),
    },
  };
  return {
    overview,
    developerModel: createBaselineDeveloperModel(range, overview),
  };
}

function scaleUsd(n: number | null | undefined, scale: number): number | null {
  if (n == null) return null;
  return Math.round(n * scale * 100) / 100;
}

// High cost: scale EVERY dollar-derived field (live, window, outcomes, Model)
// so Overview / Agents / Model stay one story at 7/30/90.
function highCost(rangeDays?: number): DemoData {
  const range = normalizeModelRange(rangeDays);
  const base = createBaselineOverview(range);
  const scale = 3.2;
  const pricey = base.live.map((s) =>
    s.costUsd == null
      ? s
      : {
          ...s,
          costUsd: scaleUsd(s.costUsd, scale)!,
          burnRateUsdPerMin: scaleUsd(s.burnRateUsdPerMin, scale),
        },
  );
  const priceyAgents = base.tools.byAgent.map((a) =>
    a.costUsd == null ? a : { ...a, costUsd: scaleUsd(a.costUsd, scale) },
  );
  // The headline is the SUM of the scaled agent rows, never an independently
  // scaled copy: per-row cent rounding drifts a penny apart on some window
  // totals, and byAgent must sum exactly to the headline above it.
  const totalUsd =
    base.usage.cost.totalUsd == null
      ? null
      : Math.round(priceyAgents.reduce((s, a) => s + (a.costUsd ?? 0), 0) * 100) / 100;
  const overview = {
    ...base,
    live: pricey,
    usage: {
      ...base.usage,
      cost: {
        totalUsd,
        sessionsWithCost: base.usage.cost.sessionsWithCost,
        delta: base.usage.cost.delta
          ? {
              current: totalUsd ?? 0,
              previous: scaleUsd(base.usage.cost.delta.previous, scale),
            }
          : null,
      },
      dailyTrends: base.usage.dailyTrends.map((d) =>
        d.costUsd == null ? d : { ...d, costUsd: scaleUsd(d.costUsd, scale) },
      ),
      projects: buildDemoProjects(pricey, range),
      costPerEdit: scaleUsd(base.usage.costPerEdit, scale),
    },
    tools: {
      ...base.tools,
      byAgent: priceyAgents,
      agentModels: base.tools.agentModels.map((m) =>
        m.costUsd == null ? m : { ...m, costUsd: scaleUsd(m.costUsd, scale) },
      ),
      byModel: base.tools.byModel.map((m) =>
        m.costUsd == null ? m : { ...m, costUsd: scaleUsd(m.costUsd, scale) },
      ),
      agentOutcomes: base.tools.agentOutcomes.map((o) => ({
        ...o,
        ratedCostUsd: scaleUsd(o.ratedCostUsd, scale),
        costPerSurvivingLine:
          o.costPerSurvivingLine == null || o.ratedCostUsd == null
            ? null
            : (scaleUsd(o.ratedCostUsd, scale)! / Math.max(1, o.linesSurviving)),
      })),
    },
  };
  return {
    overview,
    developerModel: createBaselineDeveloperModel(range, overview),
  };
}

// Last night's unattended runs on an 18-core, 64 GB Apple M5 Max: about 85
// threads running or waiting at the peak and about 30 GB of swap, with Claude
// Code and Codex test suites joined to their sessions beside an unlogged local
// model server and headless browser.
function overnightMachine(rangeDays?: number): DemoData {
  const range = normalizeModelRange(rangeDays);
  const base = createBaselineOverview(range);
  const overview = {
    ...base,
    machine: buildOvernightMachine(Date.now(), range),
  };
  return {
    overview,
    developerModel: createBaselineDeveloperModel(range, overview),
  };
}

// Sessions and history, but the machine observer has sent nothing yet: the
// machine card and reading must say so instead of drawing a calm machine.
function noMachineReadings(rangeDays?: number): DemoData {
  const range = normalizeModelRange(rangeDays);
  const base = createBaselineOverview(range);
  const overview = { ...base, machine: emptyMachineReading() };
  return { overview, developerModel: createBaselineDeveloperModel(range, overview) };
}

// Heavy commands were seen, but no load was sampled and the machine profile
// could not be read: nothing may be said in cores, and nothing called calm.
function machineUnsampled(rangeDays?: number): DemoData {
  const range = normalizeModelRange(rangeDays);
  const base = createBaselineOverview(range);
  const overview = {
    ...base,
    machine: {
      ...emptyMachineReading(),
      heavyCommands: base.machine.heavyCommands.map((c) => ({
        ...c,
        load1mAtStart: null,
        startedIntoFullMachine: false,
        ranDuringSaturation: false,
      })),
    },
  };
  return { overview, developerModel: createBaselineDeveloperModel(range, overview) };
}

// ── Registry ────────────────────────────────────────────────────────

export const DEMO_SCENARIOS: Record<DemoScenarioId, DemoScenario> = {
  healthy: {
    id: 'healthy',
    label: 'Working right now',
    category: 'baseline',
    dimensions: ['live-presence', 'intervention', 'introspection', 'honesty'],
    views: ['overview', 'tools', 'project', 'compare', 'replay', 'model'],
    summary:
      'Multi-repo live board with stuck and idle sessions worth a look, dual-agent honesty (Claude + priced Codex), and a populated Model portrait.',
    whatToCheck:
      'Live answers whether to look now; Interventions shows stuck_loop + went_cold; Agents matrix prices both tools; Model is populated.',
    build: healthy,
  },
  empty: {
    id: 'empty',
    label: 'Empty account',
    category: 'empty-states',
    dimensions: ['live-presence', 'cost', 'capture-depth', 'introspection'],
    views: ['overview', 'tools', 'project', 'compare', 'replay'],
    summary: 'A new account with zero activity yet.',
    whatToCheck: 'Every widget shows a real empty state, never a fake zero or ghost shape.',
    build: empty,
  },
  'solo-cc': {
    id: 'solo-cc',
    label: 'Solo, one session',
    category: 'coverage',
    dimensions: ['live-presence'],
    views: ['overview', 'project', 'compare', 'replay', 'model'],
    summary: 'One session on Claude Code in one repo.',
    whatToCheck: 'Live board shows a single row; cost and tool-call totals reflect that one session.',
    build: soloCC,
  },
  'no-live-sessions': {
    id: 'no-live-sessions',
    label: 'No sessions running',
    category: 'empty-states',
    dimensions: ['live-presence'],
    views: ['overview', 'tools', 'project', 'compare', 'replay', 'model'],
    summary: 'No sessions are running right now; the window still has history.',
    whatToCheck: 'Live-sessions hero is empty while cost/trends/Model stay populated.',
    build: noLiveSessions,
  },
  'high-cost': {
    id: 'high-cost',
    label: 'High cost period',
    category: 'outcomes',
    dimensions: ['cost', 'intervention'],
    views: ['overview', 'tools', 'project', 'compare', 'replay', 'model'],
    summary: 'Window spend is elevated 3.2x across live, trends, Agents, and Model.',
    whatToCheck: 'Cost headline, sparklines, byAgent, and Model tools all scale together.',
    build: highCost,
  },
  'overnight-machine': {
    id: 'overnight-machine',
    label: 'Overnight machine load',
    category: 'outcomes',
    dimensions: ['intervention', 'honesty'],
    views: ['overview', 'project', 'compare', 'replay'],
    summary:
      'Example night of unattended runs on an 18-core, 64 GB Apple M5 Max: about 85 threads running or waiting at the peak and 29.8 GB of swap.',
    whatToCheck:
      'Machine card, Summary, and Activity Machine: last night drawn against 18 cores, logged and unlogged work kept apart, commands that ran while full, the machine-full nudge, and no control to act on a process.',
    build: overnightMachine,
  },
  'no-machine-readings': {
    id: 'no-machine-readings',
    label: 'No machine readings yet',
    category: 'empty-states',
    dimensions: ['honesty'],
    views: ['overview', 'project', 'compare', 'replay'],
    summary: 'Sessions and history are present, but the machine observer has sent nothing yet.',
    whatToCheck:
      'Machine card and Activity Machine say there are no readings and what fills them, with no calm-machine claim and no zero core time.',
    build: noMachineReadings,
  },
  'machine-unsampled': {
    id: 'machine-unsampled',
    label: 'Commands seen, load not sampled',
    category: 'empty-states',
    dimensions: ['honesty'],
    views: ['overview', 'project', 'compare', 'replay'],
    summary: 'Heavy commands were seen, but no load was sampled and the machine profile was not read.',
    whatToCheck:
      'Activity Machine says it cannot tell when the machine was full, states nothing in cores, and still lists the commands.',
    build: machineUnsampled,
  },
};

export const DEMO_CATEGORY_ORDER: DemoCategory[] = [
  'baseline',
  'coverage',
  'outcomes',
  'empty-states',
];

export const DEMO_CATEGORY_LABELS: Record<DemoCategory, string> = {
  baseline: 'Baseline',
  coverage: 'Coverage',
  outcomes: 'Outcomes',
  'empty-states': 'Empty states',
};

export const DEMO_DIMENSION_LABELS: Record<DemoDimension, string> = {
  'live-presence': 'Live presence',
  cost: 'Cost',
  'capture-depth': 'Capture depth',
  intervention: 'Intervention',
  introspection: 'Introspection',
  honesty: 'Honesty',
};

export const DEMO_VIEW_LABELS: Record<DemoView, string> = {
  overview: 'Overview',
  tools: 'Tools',
  project: 'Project',
  compare: 'Compare',
  replay: 'Replay',
  model: 'Model',
};

export function getDemoData(id?: string | null, rangeDays?: number): DemoData {
  if (isDemoScenarioId(id)) return DEMO_SCENARIOS[id].build(rangeDays);
  return DEMO_SCENARIOS[DEFAULT_SCENARIO].build(rangeDays);
}
