// Deterministic synthetic machine readings, DEMO ONLY.
// Live /overview ships emptyMachineReading() until machine.load and
// machine.command events arrive from the collector.
//
// Every aggregate here is derived from the listed episodes and commands plus a
// small per-day background, so the fixture cannot disagree with itself: a
// project's heavy-command count is the commands it lists, agent core time sums
// to the logged project core time, and time past cores is the episodes' sum.
import {
  MACHINE_OVERVIEW_LIMITS,
  type AgentId,
  type HeavyCommandRun,
  type MachineAgentUsage,
  type MachineHardwareSummary,
  type MachineLoadHour,
  type MachineProjectUsage,
  type MachineReadingSnapshot,
  type MachineSaturationEpisode,
} from '@seorak/types';

const GIB = 1024 ** 3;
const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

export const DEMO_DEVICE_KEY = 'demo-m5-max';

/** Apple silicon has no SMT, so logical and physical cores match. */
export const DEMO_HARDWARE: MachineHardwareSummary = {
  chip: 'Apple M5 Max',
  physicalCores: 18,
  cpuCores: 18,
  memoryBytes: 64 * GIB,
};

const PROJECT_LABELS: Record<string, string> = {
  'repo-seorak': 'seorak',
  'repo-mobile-surfaces': 'mobile-surfaces',
  'repo-feather': 'feather',
};

interface EpisodeSeed {
  startMs: number;
  minutes: number;
  avgLoad: number;
  peakLoad: number;
  peakSwapGb: number;
  repoIds: string[];
  agents: AgentId[];
}

interface CommandSeed {
  id: string;
  command: string;
  startMs: number;
  minutes: number;
  avgCores: number;
  peakCores: number;
  peakMemoryGb: number;
  load1mAtStart: number;
  repoId: string | null;
  sessionId: string | null;
  agent: AgentId | null;
}

/** Background core-seconds per sampled day, outside any heavy command. */
interface BackgroundRate {
  repoId: string;
  loggedPerDay: number;
  unloggedPerDay: number;
  /** Share of the logged background per agent; sums to 1. */
  agents: Partial<Record<AgentId, number>>;
  peakCores: number;
  peakMemoryGb: number;
}

interface FixtureSeed {
  nowMs: number;
  rangeDays: number;
  sampledHoursPerDay: number;
  live: { load1m: number; swapGb: number };
  episodes: EpisodeSeed[];
  commands: CommandSeed[];
  background: BackgroundRate[];
  outsideRepoPerDay: number;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function inWindow(ms: number, nowMs: number, rangeDays: number): boolean {
  return ms <= nowMs && ms >= nowMs - rangeDays * DAY_MS;
}

function buildDemoHours(
  nowMs: number,
  rangeDays: number,
  sampledHoursPerDay: number,
  cores: number,
  live: { load1m: number; swapGb: number },
  windows: readonly MachineSaturationEpisode[],
  commands: readonly HeavyCommandRun[],
): { hours: MachineLoadHour[]; totalObservedSeconds: number } {
  const startHour = Math.floor((nowMs - rangeDays * DAY_MS) / HOUR_MS) * HOUR_MS;
  const endHour = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const targetShare = Math.min(24, Math.max(1, Math.round(sampledHoursPerDay)));
  const allHours: MachineLoadHour[] = [];
  let totalObservedSeconds = 0;

  for (let hStart = startHour; hStart <= endHour; hStart += HOUR_MS) {
    const hEnd = Math.min(hStart + HOUR_MS, nowMs);
    const elapsedSec = Math.max(0, Math.round((hEnd - hStart) / 1000));
    if (elapsedSec <= 0) continue;

    let satSeconds = 0;
    let epPeak: number | null = null;
    let epSwap: number | null = null;
    for (const w of windows) {
      const ws = Date.parse(w.startedAt);
      const we = Date.parse(w.endedAt);
      if (ws < hEnd && we > hStart) {
        satSeconds += Math.max(0, Math.round((Math.min(we, hEnd) - Math.max(ws, hStart)) / 1000));
        epPeak = epPeak === null ? w.peakLoad1m : Math.max(epPeak, w.peakLoad1m);
        if (w.peakSwapBytes !== null) {
          epSwap = epSwap === null ? w.peakSwapBytes : Math.max(epSwap, w.peakSwapBytes);
        }
      }
    }
    const hasCommand = commands.some((c) => {
      const cs = Date.parse(c.startedAt);
      const ce = c.endedAt ? Date.parse(c.endedAt) : nowMs;
      return cs < hEnd && ce > hStart;
    });

    const isCurrentHour = hStart === endHour;
    const utcHour = new Date(hStart).getUTCHours();
    const routineSample = ((utcHour + 9) % 24) < targetShare;
    if (!isCurrentHour && satSeconds === 0 && !hasCommand && !routineSample) {
      continue;
    }

    const observedSeconds = Math.max(satSeconds, elapsedSec);
    const calmPeak = Math.min(
      cores - 1.2,
      Math.round((4.4 + ((utcHour * 7) % 11) * 0.9) * 10) / 10,
    );
    const peakLoad1m =
      epPeak !== null
        ? epPeak
        : isCurrentHour
          ? Math.max(calmPeak, live.load1m)
          : calmPeak;
    const peakSwapBytes =
      epSwap !== null
        ? epSwap
        : Math.round(live.swapGb * (isCurrentHour ? 1 : 0.45) * GIB);

    totalObservedSeconds += observedSeconds;
    allHours.push({
      hour: iso(hStart),
      cpuCores: cores,
      observedSeconds,
      saturatedSeconds: Math.min(observedSeconds, satSeconds),
      peakLoad1m,
      peakSwapBytes,
    });
  }

  return {
    hours: allHours.slice(-MACHINE_OVERVIEW_LIMITS.hours),
    totalObservedSeconds,
  };
}

function buildFixture(seed: FixtureSeed): MachineReadingSnapshot {
  const { nowMs, rangeDays } = seed;
  const cores = DEMO_HARDWARE.cpuCores;

  const windows: MachineSaturationEpisode[] = seed.episodes
    .filter((e) => inWindow(e.startMs, nowMs, rangeDays))
    .map((e) => ({
      startedAt: iso(e.startMs),
      endedAt: iso(e.startMs + e.minutes * MIN_MS),
      durationSeconds: e.minutes * 60,
      peakLoad1m: e.peakLoad,
      avgLoad1m: e.avgLoad,
      peakSwapBytes: Math.round(e.peakSwapGb * GIB),
      repoIds: [...e.repoIds].sort(),
      agents: [...e.agents].sort(),
      cpuCores: cores,
    }))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));

  const episodeAt = (ms: number) =>
    windows.some((w) => ms >= Date.parse(w.startedAt) && ms <= Date.parse(w.endedAt));
  const overlapsEpisode = (s: number, e: number) =>
    windows.some((w) => s < Date.parse(w.endedAt) && e > Date.parse(w.startedAt));

  const heavyCommands: HeavyCommandRun[] = seed.commands
    .filter((c) => inWindow(c.startMs, nowMs, rangeDays))
    .map((c) => {
      const endMs = c.startMs + c.minutes * MIN_MS;
      const running = endMs > nowMs;
      return {
        commandRunId: c.id,
        deviceKey: DEMO_DEVICE_KEY,
        command: c.command,
        startedAt: iso(c.startMs),
        endedAt: running ? null : iso(endMs),
        durationSeconds: Math.round(((running ? nowMs : endMs) - c.startMs) / 1000),
        avgCores: c.avgCores,
        peakCores: c.peakCores,
        peakMemoryBytes: Math.round(c.peakMemoryGb * GIB),
        cpuCores: cores,
        load1mAtStart: c.load1mAtStart,
        startedIntoFullMachine: c.load1mAtStart >= cores && c.avgCores >= 2,
        ranDuringSaturation: episodeAt(c.startMs) || overlapsEpisode(c.startMs, endMs),
        repoId: c.repoId,
        project: c.repoId ? (PROJECT_LABELS[c.repoId] ?? null) : null,
        sessionId: c.sessionId,
        agent: c.sessionId ? c.agent : null,
      };
    })
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));

  const sampledDays = Math.min(rangeDays, 7 + Math.max(0, rangeDays - 7) * 0.6);

  const projectAcc = new Map<string, MachineProjectUsage>();
  const agentAcc = new Map<AgentId, MachineAgentUsage>();
  const agentRow = (agent: AgentId) => {
    let row = agentAcc.get(agent);
    if (!row) {
      row = { agent, coreSeconds: 0, peakCores: 0, heavyCommandCount: 0, startedIntoFullMachineCount: 0 };
      agentAcc.set(agent, row);
    }
    return row;
  };

  for (const bg of seed.background) {
    const logged = Math.round(bg.loggedPerDay * sampledDays);
    projectAcc.set(bg.repoId, {
      repoId: bg.repoId,
      project: PROJECT_LABELS[bg.repoId] ?? bg.repoId,
      loggedCoreSeconds: logged,
      unloggedCoreSeconds: Math.round(bg.unloggedPerDay * sampledDays),
      peakCores: bg.peakCores,
      peakMemoryBytes: Math.round(bg.peakMemoryGb * GIB),
      saturatedSeconds: windows
        .filter((w) => w.repoIds.includes(bg.repoId))
        .reduce((s, w) => s + w.durationSeconds, 0),
      heavyCommandCount: 0,
    });
    for (const [agent, share] of Object.entries(bg.agents) as Array<[AgentId, number]>) {
      const row = agentRow(agent);
      row.coreSeconds += Math.round(logged * share);
      row.peakCores = Math.max(row.peakCores, bg.peakCores);
    }
  }

  for (const c of heavyCommands) {
    const coreSeconds = Math.round(c.avgCores * c.durationSeconds);
    if (c.repoId) {
      const p = projectAcc.get(c.repoId);
      if (p) {
        if (c.sessionId) p.loggedCoreSeconds += coreSeconds;
        else p.unloggedCoreSeconds += coreSeconds;
        p.peakCores = Math.max(p.peakCores, c.peakCores);
        p.peakMemoryBytes = Math.max(p.peakMemoryBytes ?? 0, c.peakMemoryBytes ?? 0);
        p.heavyCommandCount += 1;
      }
    }
    if (c.agent) {
      const row = agentRow(c.agent);
      row.coreSeconds += c.repoId ? coreSeconds : 0;
      row.peakCores = Math.max(row.peakCores, c.peakCores);
      row.heavyCommandCount += 1;
      if (c.startedIntoFullMachine) row.startedIntoFullMachineCount += 1;
    }
  }

  const outsideCommandSeconds = heavyCommands
    .filter((c) => c.repoId === null)
    .reduce((s, c) => s + Math.round(c.avgCores * c.durationSeconds), 0);

  const peakWindow = windows.reduce<MachineSaturationEpisode | null>(
    (best, w) => (best === null || w.peakLoad1m > best.peakLoad1m ? w : best),
    null,
  );
  const saturatedSeconds = windows.reduce((s, w) => s + w.durationSeconds, 0);
  const { hours, totalObservedSeconds } = buildDemoHours(
    nowMs,
    rangeDays,
    seed.sampledHoursPerDay,
    cores,
    seed.live,
    windows,
    heavyCommands,
  );
  const hourPeak = hours.reduce<number | null>(
    (best, h) => (h.peakLoad1m === null ? best : best === null ? h.peakLoad1m : Math.max(best, h.peakLoad1m)),
    null,
  );

  return {
    machines: [
      {
        deviceKey: DEMO_DEVICE_KEY,
        hardware: DEMO_HARDWARE,
        live: {
          observedAt: iso(nowMs - 6_000),
          load1m: seed.live.load1m,
          swapUsedBytes: Math.round(seed.live.swapGb * GIB),
          saturated: seed.live.load1m > cores,
        },
        saturation: {
          observedSeconds: Math.max(totalObservedSeconds, saturatedSeconds),
          saturatedSeconds,
          peakLoad1m: peakWindow?.peakLoad1m ?? hourPeak ?? Math.min(cores, seed.live.load1m),
          peakAt: peakWindow
            ? iso(Date.parse(peakWindow.startedAt) + peakWindow.durationSeconds * 400)
            : iso(nowMs - 6_000),
          peakSwapBytes: windows.reduce(
            (m, w) => Math.max(m, w.peakSwapBytes ?? 0),
            Math.round(seed.live.swapGb * GIB),
          ),
        },
        windows,
        hours,
      },
    ],
    byProject: [...projectAcc.values()].sort(
      (a, b) => b.loggedCoreSeconds + b.unloggedCoreSeconds - (a.loggedCoreSeconds + a.unloggedCoreSeconds),
    ),
    byAgent: [...agentAcc.values()].sort((a, b) => b.coreSeconds - a.coreSeconds),
    unattributedCoreSeconds: Math.round(seed.outsideRepoPerDay * sampledDays) + outsideCommandSeconds,
    heavyCommands,
  };
}

const BACKGROUND: BackgroundRate[] = [
  {
    repoId: 'repo-seorak',
    loggedPerDay: 7_200,
    unloggedPerDay: 1_400,
    agents: { 'claude-code': 0.7, codex: 0.3 },
    peakCores: 4.2,
    peakMemoryGb: 3.1,
  },
  {
    repoId: 'repo-mobile-surfaces',
    loggedPerDay: 3_600,
    unloggedPerDay: 1_100,
    agents: { 'claude-code': 1 },
    peakCores: 3.4,
    peakMemoryGb: 2.6,
  },
  {
    repoId: 'repo-feather',
    loggedPerDay: 1_800,
    unloggedPerDay: 400,
    agents: { 'claude-code': 1 },
    peakCores: 2.2,
    peakMemoryGb: 1.4,
  },
];

/** The most recent local 22:00 whose night has fully passed (ten hours on). */
export function lastNightStart(nowMs: number): number {
  const d = new Date(nowMs);
  const anchor = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 22);
  while (anchor.getTime() + 10 * HOUR_MS > nowMs) anchor.setDate(anchor.getDate() - 1);
  return anchor.getTime();
}

/**
 * Default demo: an afternoon where one test run, a headless browser, and an
 * Xcode build pushed the machine past its cores for a quarter of an hour,
 * joined to the live demo sessions so Replay opens. Older evenings fill wider
 * ranges.
 */
export function buildBaselineMachine(nowMs: number, rangeDays: number): MachineReadingSnapshot {
  const ago = (min: number) => nowMs - min * MIN_MS;
  const night = lastNightStart(nowMs);
  const evening = (daysBack: number, hour: number, minute = 0) =>
    night - daysBack * DAY_MS - (22 - hour) * HOUR_MS + minute * MIN_MS;

  return buildFixture({
    nowMs,
    rangeDays,
    sampledHoursPerDay: 9.5,
    live: { load1m: 11.4, swapGb: 2.4 },
    episodes: [
      { startMs: ago(38), minutes: 17, avgLoad: 23.8, peakLoad: 34.2, peakSwapGb: 6.2, repoIds: ['repo-seorak', 'repo-mobile-surfaces'], agents: ['claude-code'] },
      { startMs: evening(2, 19, 40), minutes: 26, avgLoad: 21.4, peakLoad: 27.9, peakSwapGb: 4.1, repoIds: ['repo-feather'], agents: ['claude-code'] },
      { startMs: evening(5, 16, 10), minutes: 12, avgLoad: 19.6, peakLoad: 24.3, peakSwapGb: 3.0, repoIds: ['repo-seorak'], agents: ['codex'] },
      { startMs: evening(12, 21, 5), minutes: 41, avgLoad: 26.2, peakLoad: 38.7, peakSwapGb: 7.4, repoIds: ['repo-seorak', 'repo-feather'], agents: ['claude-code', 'codex'] },
      { startMs: evening(40, 18, 30), minutes: 22, avgLoad: 22.0, peakLoad: 29.5, peakSwapGb: 5.2, repoIds: ['repo-mobile-surfaces'], agents: ['claude-code'] },
    ],
    commands: [
      { id: 'demo-cmd-vitest', command: 'node:vitest', startMs: ago(36), minutes: 14, avgCores: 6.8, peakCores: 10.4, peakMemoryGb: 6.8, load1mAtStart: 21.6, repoId: 'repo-seorak', sessionId: 'sess-1', agent: 'claude-code' },
      { id: 'demo-cmd-chrome', command: 'chrome-headless', startMs: ago(33), minutes: 9, avgCores: 3.1, peakCores: 4.6, peakMemoryGb: 4.1, load1mAtStart: 24.8, repoId: null, sessionId: null, agent: null },
      { id: 'demo-cmd-xcode', command: 'xcodebuild', startMs: ago(28), minutes: 8, avgCores: 7.4, peakCores: 11.2, peakMemoryGb: 7.9, load1mAtStart: 26.4, repoId: 'repo-mobile-surfaces', sessionId: 'sess-4', agent: 'claude-code' },
      { id: 'demo-cmd-tsc', command: 'node:tsc', startMs: ago(19), minutes: 6, avgCores: 4.2, peakCores: 6.8, peakMemoryGb: 3.6, load1mAtStart: 16.2, repoId: 'repo-seorak', sessionId: 'sess-6', agent: 'codex' },
      { id: 'demo-cmd-pytest-feather', command: 'python3:pytest', startMs: evening(2, 19, 42), minutes: 21, avgCores: 5.6, peakCores: 8.8, peakMemoryGb: 4.4, load1mAtStart: 19.8, repoId: 'repo-feather', sessionId: 'demo-ended-feather', agent: 'claude-code' },
      { id: 'demo-cmd-cargo', command: 'cargo:build', startMs: evening(5, 16, 12), minutes: 9, avgCores: 9.2, peakCores: 14.0, peakMemoryGb: 5.0, load1mAtStart: 18.4, repoId: 'repo-seorak', sessionId: null, agent: null },
    ],
    background: BACKGROUND,
    outsideRepoPerDay: 4_300,
  });
}

/**
 * Overnight demo: work set up at about 22:00 and left alone. Two test suites,
 * an Xcode build, a local model server, and a headless browser held the machine
 * past its 18 cores for most of three hours, then once more before dawn.
 */
export function buildOvernightMachine(nowMs: number, rangeDays: number): MachineReadingSnapshot {
  const night = lastNightStart(nowMs);
  const at = (hoursAfter22: number, minute = 0) => night + hoursAfter22 * HOUR_MS + minute * MIN_MS;
  const nightsBack = (n: number, hoursAfter22: number, minute = 0) => at(hoursAfter22, minute) - n * DAY_MS;

  return buildFixture({
    nowMs,
    rangeDays,
    sampledHoursPerDay: 14,
    live: { load1m: 12.2, swapGb: 3.1 },
    episodes: [
      { startMs: at(1, 10), minutes: 175, avgLoad: 58.2, peakLoad: 84.6, peakSwapGb: 29.8, repoIds: ['repo-seorak', 'repo-mobile-surfaces'], agents: ['claude-code', 'codex'] },
      { startMs: at(5, 20), minutes: 55, avgLoad: 41.0, peakLoad: 64.2, peakSwapGb: 26.1, repoIds: ['repo-feather'], agents: ['claude-code'] },
      { startMs: nightsBack(2, 3, 0), minutes: 40, avgLoad: 26.4, peakLoad: 38.1, peakSwapGb: 9.6, repoIds: ['repo-seorak'], agents: ['claude-code'] },
    ],
    commands: [
      { id: 'night-cmd-tsc', command: 'node:tsc', startMs: at(-1, 10), minutes: 12, avgCores: 4.2, peakCores: 6.8, peakMemoryGb: 3.4, load1mAtStart: 9.6, repoId: 'repo-seorak', sessionId: 'night-codex-1', agent: 'codex' },
      { id: 'night-cmd-pytest', command: 'python3:pytest', startMs: at(1, 25), minutes: 42, avgCores: 9.4, peakCores: 14.2, peakMemoryGb: 14.6, load1mAtStart: 46.8, repoId: 'repo-seorak', sessionId: 'night-cc-1', agent: 'claude-code' },
      { id: 'night-cmd-vitest', command: 'node:vitest', startMs: at(1, 50), minutes: 36, avgCores: 7.2, peakCores: 10.6, peakMemoryGb: 9.8, load1mAtStart: 58.4, repoId: 'repo-seorak', sessionId: 'night-codex-1', agent: 'codex' },
      { id: 'night-cmd-ollama', command: 'ollama', startMs: at(2, 10), minutes: 78, avgCores: 5.8, peakCores: 8.4, peakMemoryGb: 18.2, load1mAtStart: 64.0, repoId: null, sessionId: null, agent: null },
      { id: 'night-cmd-xcode', command: 'xcodebuild', startMs: at(2, 40), minutes: 42, avgCores: 8.1, peakCores: 12.2, peakMemoryGb: 12.4, load1mAtStart: 71.2, repoId: 'repo-mobile-surfaces', sessionId: 'night-cc-2', agent: 'claude-code' },
      { id: 'night-cmd-chrome', command: 'chrome-headless', startMs: at(3, 5), minutes: 42, avgCores: 3.6, peakCores: 5.4, peakMemoryGb: 5.8, load1mAtStart: 78.6, repoId: 'repo-seorak', sessionId: null, agent: null },
      { id: 'night-cmd-vitest-feather', command: 'node:vitest', startMs: at(5, 30), minutes: 22, avgCores: 6.1, peakCores: 9.0, peakMemoryGb: 5.2, load1mAtStart: 40.2, repoId: 'repo-feather', sessionId: 'night-cc-3', agent: 'claude-code' },
      { id: 'night-cmd-pytest-older', command: 'python3:pytest', startMs: nightsBack(2, 3, 4), minutes: 31, avgCores: 8.8, peakCores: 13.1, peakMemoryGb: 11.0, load1mAtStart: 27.5, repoId: 'repo-seorak', sessionId: 'night-cc-older', agent: 'claude-code' },
    ],
    background: BACKGROUND,
    outsideRepoPerDay: 6_100,
  });
}
