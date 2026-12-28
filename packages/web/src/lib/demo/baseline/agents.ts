// Per-agent demo rollups and series (DEMO ONLY).
import type {
  SessionSummary,
  AgentRollup,
  AgentDailyPoint,
  AgentHourPoint,
  AgentModelRollup,
  AgentOutcomeRollup,
} from '@seorak/types';
import { CAPABILITY_REGISTRY, resolveCapabilities } from '@seorak/types';
import { wobble, hash, buildDaySpine, weekdayWeight } from '../rng.js';
import { buildByModel } from './usage.js';

const CODEX_DEMO_MODELS: ReadonlyArray<Omit<AgentModelRollup, 'agent'>> = [
  { model: 'gpt-5.5', calls: 96, tokensTotal: 1_820_000, costUsd: 13.58 },
  { model: 'gpt-5.4-mini', calls: 31, tokensTotal: 240_000, costUsd: 0.28 },
];

const ANTIGRAVITY_DEMO_MODELS: ReadonlyArray<Omit<AgentModelRollup, 'agent'>> = [
  { model: 'gemini-4-argon', calls: 84, tokensTotal: 1_140_000, costUsd: 6.84 },
  { model: 'gemini-3.8-flash', calls: 42, tokensTotal: 520_000, costUsd: 0.62 },
];

const GEMINI_CLI_DEMO_MODELS: ReadonlyArray<Omit<AgentModelRollup, 'agent'>> = [
  { model: 'gemini-3.1-pro', calls: 48, tokensTotal: 690_000, costUsd: 2.94 },
  { model: 'gemini-2.5-flash', calls: 29, tokensTotal: 310_000, costUsd: 0.34 },
];

const OPENCODE_DEMO_MODELS: ReadonlyArray<Omit<AgentModelRollup, 'agent'>> = [
  { model: 'claude-sonnet-4-6', calls: 37, tokensTotal: 410_000, costUsd: 2.15 },
];

const sumModelsCost = (rows: ReadonlyArray<Omit<AgentModelRollup, 'agent'>>) =>
  Math.round(rows.reduce((s, m) => s + (m.costUsd ?? 0), 0) * 100) / 100;
const sumModelsTokens = (rows: ReadonlyArray<Omit<AgentModelRollup, 'agent'>>) =>
  rows.reduce((s, m) => s + m.tokensTotal, 0);

export const CODEX_DEMO_COST = sumModelsCost(CODEX_DEMO_MODELS);
export const ANTIGRAVITY_DEMO_COST = sumModelsCost(ANTIGRAVITY_DEMO_MODELS);
export const GEMINI_CLI_DEMO_COST = sumModelsCost(GEMINI_CLI_DEMO_MODELS);
export const OPENCODE_DEMO_COST = sumModelsCost(OPENCODE_DEMO_MODELS);

/** Combined window spend across non-Claude priced adapters; Cursor contributes null (0 to sum). */
export const NON_CLAUDE_DEMO_COST =
  Math.round(
    (CODEX_DEMO_COST + ANTIGRAVITY_DEMO_COST + GEMINI_CLI_DEMO_COST + OPENCODE_DEMO_COST) * 100,
  ) / 100;

/**
 * Staggered adapter record depths (days) so the When record rail demonstrates
 * honest unwatched stretches across tools without predating firstSeenAt.
 */
const RECORD_DAYS: Readonly<Record<string, number>> = {
  'claude-code': 38,
  cursor: 21,
  antigravity: 14,
  'gemini-cli': 11,
  codex: 6,
  opencode: 5,
};

export function buildByAgent(
  live: SessionSummary[],
  windowSessions: number,
  windowCost: number,
  claudeWindowCalls?: number,
): AgentRollup[] {
  const nowMs = Date.now();
  const agents = new Map<string, AgentRollup>();
  for (const s of live) {
    const existing = agents.get(s.agent);
    if (existing) {
      existing.sessions += 1;
      existing.activeSessions += s.status === 'ended' ? 0 : 1;
      existing.toolCalls += s.toolCallCount;
      existing.tokensTotal += s.tokens.total;
      if (s.costUsd != null) {
        existing.costUsd = (existing.costUsd ?? 0) + s.costUsd;
      }
      if (s.lastEventAt > existing.lastEventAt) existing.lastEventAt = s.lastEventAt;
    } else {
      agents.set(s.agent, {
        agent: s.agent,
        sessions: 1,
        activeSessions: s.status === 'ended' ? 0 : 1,
        toolCalls: s.toolCallCount,
        tokensTotal: s.tokens.total,
        costUsd: s.costUsd,
        lines: null,
        lastEventAt: s.lastEventAt,
        capabilities: resolveCapabilities(s.agent),
        erroredPresent: false,
      });
    }
  }

  for (const agentId of Object.keys(CAPABILITY_REGISTRY)) {
    if (!agents.has(agentId)) {
      agents.set(agentId, {
        agent: agentId,
        sessions: 2,
        activeSessions: 0,
        toolCalls: 36,
        tokensTotal: 0,
        costUsd: null,
        lines: null,
        lastEventAt: new Date(nowMs - 3_600_000).toISOString(),
        capabilities: { ...CAPABILITY_REGISTRY[agentId]! },
        erroredPresent: false,
      });
    }
  }

  const codex = agents.get('codex')!;
  codex.sessions = Math.max(codex.sessions, 4);
  codex.toolCalls = Math.max(codex.toolCalls, 127);
  codex.tokensTotal = sumModelsTokens(CODEX_DEMO_MODELS);
  codex.costUsd = CODEX_DEMO_COST;
  codex.lines = {
    added: Math.max(40, Math.round(codex.toolCalls * 1.8)),
    removed: Math.max(8, Math.round(codex.toolCalls * 0.4)),
  };
  codex.capabilities = { ...CAPABILITY_REGISTRY.codex! };
  codex.firstSeenAt = new Date(nowMs - RECORD_DAYS.codex! * 86_400_000).toISOString();
  codex.erroredPresent = true;
  codex.errorRate = errorLeg(codex.toolCalls, 0.44, 0.036);

  const antigravity = agents.get('antigravity')!;
  antigravity.sessions = Math.max(antigravity.sessions, 5);
  antigravity.toolCalls = Math.max(antigravity.toolCalls, 126);
  antigravity.tokensTotal = sumModelsTokens(ANTIGRAVITY_DEMO_MODELS);
  antigravity.costUsd = ANTIGRAVITY_DEMO_COST;
  antigravity.lines = { added: 310, removed: 74 };
  antigravity.capabilities = { ...CAPABILITY_REGISTRY.antigravity! };
  antigravity.firstSeenAt = new Date(nowMs - RECORD_DAYS.antigravity! * 86_400_000).toISOString();
  antigravity.erroredPresent = true;
  antigravity.errorRate = errorLeg(antigravity.toolCalls, 1, 0.04);

  const cursor = agents.get('cursor')!;
  cursor.sessions = Math.max(cursor.sessions, 4);
  cursor.toolCalls = Math.max(cursor.toolCalls, 94);
  // Cursor exposes zero token or dollar figures locally; keep costUsd null and tokens 0.
  cursor.tokensTotal = 0;
  cursor.costUsd = null;
  cursor.lines = { added: 248, removed: 62 };
  cursor.capabilities = { ...CAPABILITY_REGISTRY.cursor! };
  cursor.firstSeenAt = new Date(nowMs - RECORD_DAYS.cursor! * 86_400_000).toISOString();
  cursor.erroredPresent = true;
  cursor.errorRate = errorLeg(cursor.toolCalls, 1, 0.064);

  const gemini = agents.get('gemini-cli')!;
  gemini.sessions = Math.max(gemini.sessions, 3);
  gemini.toolCalls = Math.max(gemini.toolCalls, 77);
  gemini.tokensTotal = sumModelsTokens(GEMINI_CLI_DEMO_MODELS);
  gemini.costUsd = GEMINI_CLI_DEMO_COST;
  gemini.lines = { added: 194, removed: 46 };
  gemini.capabilities = { ...CAPABILITY_REGISTRY['gemini-cli']! };
  gemini.firstSeenAt = new Date(nowMs - RECORD_DAYS['gemini-cli']! * 86_400_000).toISOString();
  gemini.erroredPresent = true;
  gemini.errorRate = errorLeg(gemini.toolCalls, 1, 0.039);

  const opencode = agents.get('opencode')!;
  opencode.sessions = Math.max(opencode.sessions, 3);
  opencode.toolCalls = Math.max(opencode.toolCalls, 37);
  opencode.tokensTotal = sumModelsTokens(OPENCODE_DEMO_MODELS);
  opencode.costUsd = OPENCODE_DEMO_COST;
  opencode.lines = { added: 112, removed: 29 };
  opencode.capabilities = { ...CAPABILITY_REGISTRY.opencode! };
  opencode.firstSeenAt = new Date(nowMs - RECORD_DAYS.opencode! * 86_400_000).toISOString();
  opencode.erroredPresent = true;
  opencode.errorRate = errorLeg(opencode.toolCalls, 1, 0.054);

  const nonClaudeSessions =
    codex.sessions + antigravity.sessions + cursor.sessions + gemini.sessions + opencode.sessions;
  const claude = agents.get('claude-code')!;
  claude.sessions = Math.max(claude.sessions, windowSessions - nonClaudeSessions);
  const claudeCost = Math.round((windowCost - NON_CLAUDE_DEMO_COST) * 100) / 100;
  claude.costUsd = claudeCost;
  if (claudeWindowCalls !== undefined) {
    claude.tokensTotal = buildByModel(claudeWindowCalls, claudeCost).reduce(
      (s, m) => s + m.tokensTotal,
      0,
    );
  }
  claude.lines = {
    added: Math.round(claude.sessions * 42),
    removed: Math.round(claude.sessions * 11),
  };
  claude.capabilities = { ...CAPABILITY_REGISTRY['claude-code']! };
  claude.erroredPresent = true;
  claude.errorRate = errorLeg(claude.toolCalls, 1, 0.052);
  claude.firstSeenAt = new Date(nowMs - RECORD_DAYS['claude-code']! * 86_400_000).toISOString();

  return [...agents.values()].sort((a, b) => b.toolCalls - a.toolCalls);
}

function errorLeg(
  toolCalls: number,
  coverage: number,
  errorShare: number,
): AgentRollup['errorRate'] {
  const returned = Math.round(toolCalls * coverage);
  const errored = Math.round(returned * errorShare);
  return {
    rate: returned === 0 ? null : errored / returned,
    errored,
    returned,
    calls: toolCalls,
  };
}

/**
 * Per-agent OUTCOMES from git (DEMO ONLY) - reconciles against global outcomes.lineSurvival:
 *   global      24 sessions rated, 3,100 authored, 2,574 surviving, 62 commits
 *   claude-code 10 sessions,       1,180 authored, 1,010 surviving, 28 commits
 *   antigravity  4 sessions,         560 authored,   482 surviving, 11 commits
 *   codex        3 sessions,         520 authored,   402 surviving,  9 commits
 *   cursor       3 sessions,         510 authored,   388 surviving,  6 commits (cost: null)
 *   gemini-cli   2 sessions,         190 authored,   158 surviving,  4 commits (under 500-line floor)
 *   unusable     2 sessions,         140 authored,   134 surviving,  4 commits -> agentOutcomesUnusable
 */
export function buildAgentOutcomes(): AgentOutcomeRollup[] {
  return [
    {
      agent: 'claude-code',
      linesAuthored: 1180,
      linesSurviving: 1010,
      survivalRate: 1010 / 1180,
      commits: 28,
      sessionsRated: 10,
      ratedCostUsd: 40.4,
      costPerSurvivingLine: 40.4 / 1010,
      unreachableSessions: 2,
      unknownSessions: 0,
      filesGoneFromTip: 7,
      coverage: {
        linesInCommits: 1880,
        linesAuthored: 1180,
        linesOtherAgents: 140,
        linesContested: 0,
        linesUnattributed: 560,
      },
    },
    {
      agent: 'antigravity',
      linesAuthored: 560,
      linesSurviving: 482,
      survivalRate: 482 / 560,
      commits: 11,
      sessionsRated: 4,
      ratedCostUsd: ANTIGRAVITY_DEMO_COST,
      costPerSurvivingLine: ANTIGRAVITY_DEMO_COST / 482,
      unreachableSessions: 0,
      unknownSessions: 0,
      filesGoneFromTip: 1,
      coverage: {
        linesInCommits: 830,
        linesAuthored: 560,
        linesOtherAgents: 60,
        linesContested: 0,
        linesUnattributed: 210,
      },
    },
    {
      agent: 'codex',
      linesAuthored: 520,
      linesSurviving: 402,
      survivalRate: 402 / 520,
      commits: 9,
      sessionsRated: 3,
      ratedCostUsd: CODEX_DEMO_COST,
      costPerSurvivingLine: CODEX_DEMO_COST / 402,
      unreachableSessions: 0,
      unknownSessions: 0,
      filesGoneFromTip: 1,
      coverage: {
        linesInCommits: 760,
        linesAuthored: 520,
        linesOtherAgents: 90,
        linesContested: 0,
        linesUnattributed: 150,
      },
    },
    {
      agent: 'cursor',
      linesAuthored: 510,
      linesSurviving: 388,
      survivalRate: 388 / 510,
      commits: 6,
      sessionsRated: 3,
      ratedCostUsd: null,
      costPerSurvivingLine: null,
      unreachableSessions: 0,
      unknownSessions: 0,
      filesGoneFromTip: 1,
      coverage: {
        linesInCommits: 720,
        linesAuthored: 510,
        linesOtherAgents: 50,
        linesContested: 0,
        linesUnattributed: 160,
      },
    },
    {
      agent: 'gemini-cli',
      linesAuthored: 190,
      linesSurviving: 158,
      survivalRate: null,
      commits: 4,
      sessionsRated: 2,
      ratedCostUsd: GEMINI_CLI_DEMO_COST,
      costPerSurvivingLine: GEMINI_CLI_DEMO_COST / 158,
      unreachableSessions: 0,
      unknownSessions: 0,
      filesGoneFromTip: 0,
      coverage: {
        linesInCommits: 270,
        linesAuthored: 190,
        linesOtherAgents: 20,
        linesContested: 0,
        linesUnattributed: 60,
      },
    },
  ];
}

export function buildAgentModels(claudeCalls: number, claudeCost: number): AgentModelRollup[] {
  const claude = buildByModel(claudeCalls, claudeCost).map((m) => ({
    agent: 'claude-code',
    model: m.model,
    calls: m.calls,
    tokensTotal: m.tokensTotal,
    costUsd: m.costUsd,
  }));
  return [
    ...claude,
    ...CODEX_DEMO_MODELS.map((m) => ({ agent: 'codex', ...m })),
    ...ANTIGRAVITY_DEMO_MODELS.map((m) => ({ agent: 'antigravity', ...m })),
    ...GEMINI_CLI_DEMO_MODELS.map((m) => ({ agent: 'gemini-cli', ...m })),
    ...OPENCODE_DEMO_MODELS.map((m) => ({ agent: 'opencode', ...m })),
  ];
}

export function buildAgentDaily(periodDays: number): AgentDailyPoint[] {
  const out: AgentDailyPoint[] = [];
  const watchedFrom: Record<string, number> = {};
  for (const [agent, days] of Object.entries(RECORD_DAYS)) {
    watchedFrom[agent] = Math.max(0, periodDays - days);
  }

  buildDaySpine(periodDays).forEach((day, i) => {
    const weight = weekdayWeight(day);
    const total = Math.round(wobble(i * 3 + 11, 6, 3) * weight);
    if (total === 0) return;

    let remaining = total;
    const take = (agent: string, threshold: number, seedOffset: number, maxPerDay = 1): number => {
      if (remaining <= 0 || i < (watchedFrom[agent] ?? periodDays)) return 0;
      if (hash(i * 7 + seedOffset) <= threshold) return 0;
      const n = Math.min(remaining, 1 + (maxPerDay > 1 ? Math.round(hash(i * 11 + seedOffset)) : 0));
      remaining -= n;
      return n;
    };

    const codexSessions = take('codex', 0.52, 3, 2);
    const antigravitySessions = take('antigravity', 0.56, 9, 1);
    const cursorSessions = take('cursor', 0.62, 15, 1);
    const geminiSessions = take('gemini-cli', 0.68, 21, 1);
    const opencodeSessions = take('opencode', 0.72, 27, 1);
    const claudeSessions = i >= (watchedFrom['claude-code'] ?? 0) ? remaining : 0;

    if (claudeSessions > 0) {
      out.push({
        agent: 'claude-code',
        day,
        sessions: claudeSessions,
        lines: {
          added: claudeSessions * wobble(i * 13 + 17, 180, 90, 20),
          removed: claudeSessions * wobble(i * 17 + 23, 45, 25, 4),
        },
        tokensTotal: claudeSessions * wobble(i * 29 + 41, 40_000, 18_000, 1_000),
      });
    }
    if (codexSessions > 0) {
      out.push({
        agent: 'codex',
        day,
        sessions: codexSessions,
        lines: {
          added: codexSessions * wobble(i * 19 + 29, 110, 60, 12),
          removed: codexSessions * wobble(i * 23 + 31, 26, 14, 2),
        },
        tokensTotal: codexSessions * wobble(i * 31 + 43, 28_000, 12_000, 800),
      });
    }
    if (antigravitySessions > 0) {
      out.push({
        agent: 'antigravity',
        day,
        sessions: antigravitySessions,
        lines: {
          added: antigravitySessions * wobble(i * 37 + 19, 140, 65, 16),
          removed: antigravitySessions * wobble(i * 41 + 23, 32, 16, 4),
        },
        tokensTotal: antigravitySessions * wobble(i * 43 + 47, 34_000, 14_000, 1_000),
      });
    }
    if (cursorSessions > 0) {
      out.push({
        agent: 'cursor',
        day,
        sessions: cursorSessions,
        lines: {
          added: cursorSessions * wobble(i * 47 + 13, 95, 45, 10),
          removed: cursorSessions * wobble(i * 53 + 17, 24, 12, 3),
        },
        tokensTotal: 0,
      });
    }
    if (geminiSessions > 0) {
      out.push({
        agent: 'gemini-cli',
        day,
        sessions: geminiSessions,
        lines: {
          added: geminiSessions * wobble(i * 59 + 11, 105, 50, 12),
          removed: geminiSessions * wobble(i * 61 + 19, 25, 12, 3),
        },
        tokensTotal: geminiSessions * wobble(i * 67 + 29, 26_000, 10_000, 800),
      });
    }
    if (opencodeSessions > 0) {
      out.push({
        agent: 'opencode',
        day,
        sessions: opencodeSessions,
        lines: {
          added: opencodeSessions * wobble(i * 71 + 7, 85, 40, 10),
          removed: opencodeSessions * wobble(i * 73 + 13, 20, 10, 2),
        },
        tokensTotal: opencodeSessions * wobble(i * 79 + 31, 22_000, 9_000, 600),
      });
    }
  });
  return out;
}

export function buildAgentHourly(): AgentHourPoint[] {
  const out: AgentHourPoint[] = [];
  for (let hour = 0; hour < 24; hour++) {
    const workHump = Math.max(0, 1 - Math.abs(hour - 14) / 9);
    const claude = Math.round(wobble(hour + 300, 90, 45) * workHump);
    if (claude > 0) out.push({ agent: 'claude-code', hour, calls: claude });

    const afternoonHump = Math.max(0, 1 - Math.abs(hour - 16) / 5);
    const antigravity = Math.round(wobble(hour + 340, 32, 14) * afternoonHump);
    if (antigravity > 0) out.push({ agent: 'antigravity', hour, calls: antigravity });

    const cursor = Math.round(wobble(hour + 360, 24, 12) * workHump);
    if (cursor > 0) out.push({ agent: 'cursor', hour, calls: cursor });

    const gemini = Math.round(wobble(hour + 380, 20, 10) * afternoonHump);
    if (gemini > 0) out.push({ agent: 'gemini-cli', hour, calls: gemini });

    const lateHump = Math.max(0, 1 - Math.abs(hour - 21) / 3);
    const codex = Math.round(wobble(hour + 400, 40, 18) * lateHump);
    if (codex > 0) out.push({ agent: 'codex', hour, calls: codex });

    const opencode = Math.round(wobble(hour + 420, 16, 8) * lateHump);
    if (opencode > 0) out.push({ agent: 'opencode', hour, calls: opencode });
  }
  return out.sort((a, b) => a.agent.localeCompare(b.agent) || a.hour - b.hour);
}
