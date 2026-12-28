import { describe, expect, it } from 'vitest';
import {
  emptyMachineReading,
  type HeavyCommandRun,
  type MachineDeviceReading,
  type MachineReadingSnapshot,
} from '@seorak/types';

import {
  CORE_TIME_FLOOR_NOTE,
  articleForNumber,
  commandCoreSeconds,
  commandsOnDevice,
  computeMachineAttributionTotals,
  coreDenominator,
  formatCommandAttribution,
  formatCores,
  formatCoreTime,
  formatDeviceName,
  formatEpisodeRange,
  formatGigabytes,
  formatHardwareLabel,
  formatPeakThreadsPhrase,
  formatWallSeconds,
  formatWallSecondsLong,
  hasLoadSamples,
  hasMachineData,
  machineDeviceLabels,
  pickMachineDevice,
} from './machineFormat.js';

const GIB = 1024 ** 3;

const M5 = {
  chip: 'Apple M5 Max',
  physicalCores: 18,
  cpuCores: 18,
  memoryBytes: 64 * GIB,
};

function device(over: Partial<MachineDeviceReading> = {}): MachineDeviceReading {
  return {
    deviceKey: 'dev-1',
    hardware: M5,
    live: null,
    saturation: {
      observedSeconds: 3_600,
      saturatedSeconds: 0,
      peakLoad1m: 8,
      peakAt: '2026-06-14T02:00:00.000Z',
      peakSwapBytes: 0,
    },
    windows: [],
    hours: [],
    ...over,
  };
}

function reading(over: Partial<MachineReadingSnapshot> = {}): MachineReadingSnapshot {
  return { ...emptyMachineReading(), ...over };
}

function command(over: Partial<HeavyCommandRun> = {}): HeavyCommandRun {
  return {
    commandRunId: 'c1',
    deviceKey: 'dev-1',
    command: 'node:vitest',
    startedAt: '2026-06-14T02:10:00.000Z',
    endedAt: '2026-06-14T02:30:00.000Z',
    durationSeconds: 1_200,
    avgCores: 6,
    peakCores: 9,
    peakMemoryBytes: null,
    cpuCores: 18,
    load1mAtStart: 30,
    startedIntoFullMachine: true,
    ranDuringSaturation: true,
    repoId: 'r1',
    project: 'seorak',
    sessionId: 's1',
    agent: 'claude-code',
    ...over,
  };
}

describe('machine reading presence and per-computer selection', () => {
  it('treats the honest-empty snapshot as no data and no load samples', () => {
    expect(hasMachineData(emptyMachineReading())).toBe(false);
    expect(hasLoadSamples(pickMachineDevice(emptyMachineReading()))).toBe(false);
  });

  it('does not count a zero-second load summary as sampled', () => {
    const dev = device({
      saturation: { observedSeconds: 0, saturatedSeconds: 0, peakLoad1m: null, peakAt: null, peakSwapBytes: null },
    });
    const m = reading({ machines: [dev] });
    expect(hasMachineData(m)).toBe(true);
    expect(hasLoadSamples(dev)).toBe(false);
  });

  it('picks the requested computer or falls back to the newest reporting computer', () => {
    const devA = device({ deviceKey: 'dev-a' });
    const devB = device({
      deviceKey: 'dev-b',
      hardware: { chip: 'AMD Ryzen 9 7950X', physicalCores: 16, cpuCores: 32, memoryBytes: 64 * GIB },
    });
    const m = reading({ machines: [devA, devB] });
    expect(pickMachineDevice(m)?.deviceKey).toBe('dev-a');
    expect(pickMachineDevice(m, 'dev-b')?.deviceKey).toBe('dev-b');
    expect(pickMachineDevice(m, 'missing')?.deviceKey).toBe('dev-a');
    expect(commandsOnDevice([command({ deviceKey: 'dev-a' }), command({ commandRunId: 'c2', deviceKey: 'dev-b' })], 'dev-b').map((c) => c.commandRunId)).toEqual(['c2']);
  });
});

describe('coreDenominator and device labels', () => {
  it('reads each computer against its own cores', () => {
    expect(coreDenominator(device())).toBe(18);
    expect(coreDenominator(null)).toBeNull();
  });

  it('labels computers without middots or raw device ids and numbers identical hardware', () => {
    expect(formatDeviceName(M5)).toBe('Apple M5 Max, 18 cores');
    expect(formatDeviceName({ ...M5, chip: null })).toBe('18-core computer');
    const labels = machineDeviceLabels([
      device({ deviceKey: 'secret-id-1' }),
      device({ deviceKey: 'secret-id-2' }),
    ]);
    expect(labels.get('secret-id-1')).toBe('Apple M5 Max, 18 cores');
    expect(labels.get('secret-id-2')).toBe('Apple M5 Max, 18 cores, computer 2');
  });
});

describe('formatters', () => {
  it('formats sizes, wall time, and core time without inventing values', () => {
    expect(formatGigabytes(null)).toBe('--');
    expect(formatGigabytes(29.8 * GIB)).toBe('29.8 GB');
    expect(formatWallSeconds(9_300)).toBe('2h 35m');
    expect(formatWallSecondsLong(9_300)).toBe('2 hours 35 minutes');
    expect(formatCoreTime(38_400)).toBe('10.7 core-hr');
    expect(formatCoreTime(null)).toBe('--');
    expect(formatCores(1)).toBe('1 core');
    expect(formatCores(8.24)).toBe('8.2 cores');
    expect(CORE_TIME_FLOOR_NOTE).toContain('15-second samples');
  });

  it('picks the spoken article for a core count', () => {
    expect(articleForNumber(18)).toBe('an');
    expect(articleForNumber(8)).toBe('an');
    expect(articleForNumber(11)).toBe('an');
    expect(articleForNumber(10)).toBe('a');
    expect(articleForNumber(16)).toBe('a');
    expect(articleForNumber(118)).toBe('a');
  });

  it('names the hardware or says it was not read', () => {
    expect(formatHardwareLabel(M5)).toBe('18-core Apple M5 Max, 64 GB memory');
    expect(formatHardwareLabel(null)).toBe('Machine profile not read');
  });

  it('says load as threads running or waiting against one computer core count', () => {
    expect(formatPeakThreadsPhrase(84.6, M5)).toBe(
      'about 85 threads running or waiting on an 18-core Apple M5 Max',
    );
    expect(formatPeakThreadsPhrase(12.2, { ...M5, chip: null, cpuCores: 16 })).toBe(
      'up to 12 threads on 16 cores',
    );
    expect(formatPeakThreadsPhrase(84.6, null)).toBeNull();
  });

  it('marks a still-running command instead of inventing an end', () => {
    expect(formatEpisodeRange('2026-06-14T02:10:00.000Z', null)).toMatch(/still running$/);
  });
});

describe('attribution', () => {
  it('names unlogged work as unlogged and never guesses an agent', () => {
    expect(formatCommandAttribution(command())).toBe('seorak, Claude Code session');
    expect(formatCommandAttribution(command({ sessionId: null, agent: null }))).toBe('seorak, no logged session');
    expect(formatCommandAttribution(command({ repoId: null, project: null, sessionId: null, agent: null }))).toBe(
      'Outside a tracked repo, no logged session',
    );
  });

  it('measures a command as average cores held for its duration', () => {
    expect(commandCoreSeconds(command())).toBe(7_200);
  });

  it('keeps logged, unlogged-in-repo, and outside-repo core time apart, and outside null when unmeasured', () => {
    const totals = computeMachineAttributionTotals(
      reading({
        byProject: [
          { repoId: 'a', project: 'a', loggedCoreSeconds: 100, unloggedCoreSeconds: 20, peakCores: 1, peakMemoryBytes: null, saturatedSeconds: 0, heavyCommandCount: 0 },
          { repoId: 'b', project: 'b', loggedCoreSeconds: 50, unloggedCoreSeconds: 5, peakCores: 1, peakMemoryBytes: null, saturatedSeconds: 0, heavyCommandCount: 0 },
        ],
      }),
    );
    expect(totals).toEqual({ loggedCoreSeconds: 150, repoUnloggedCoreSeconds: 25, outsideRepoCoreSeconds: null });
  });
});
