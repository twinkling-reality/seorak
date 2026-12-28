import { describe, expect, it } from 'vitest';
import {
  MACHINE_OVERVIEW_LIMITS,
  type HeavyCommandRun,
  type MachineLoadHour,
  type MachineSaturationEpisode,
} from '@seorak/types';

import {
  buildHourSlots,
  buildMachineSpans,
  gapRuns,
  hourlyRecordStart,
  pickMachineSpan,
  spanEndFor,
  spanStartFor,
} from './machineSpans.js';

const local = (d: number, h: number, m = 0) => new Date(2026, 5, d, h, m).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

function win(startMs: number, endMs: number): MachineSaturationEpisode {
  return {
    startedAt: iso(startMs),
    endedAt: iso(endMs),
    durationSeconds: (endMs - startMs) / 1000,
    peakLoad1m: 60,
    avgLoad1m: 40,
    peakSwapBytes: null,
    repoIds: [],
    agents: [],
    cpuCores: 18,
  };
}

function cmd(id: string, startMs: number, endMs: number | null): HeavyCommandRun {
  return {
    commandRunId: id,
    deviceKey: 'dev-1',
    command: 'node:vitest',
    startedAt: iso(startMs),
    endedAt: endMs === null ? null : iso(endMs),
    durationSeconds: 600,
    avgCores: 4,
    peakCores: 6,
    peakMemoryBytes: null,
    cpuCores: 18,
    load1mAtStart: null,
    startedIntoFullMachine: false,
    ranDuringSaturation: false,
    repoId: null,
    project: null,
    sessionId: null,
    agent: null,
  };
}

function hourRow(hourMs: number, over: Partial<MachineLoadHour> = {}): MachineLoadHour {
  return {
    hour: iso(Math.floor(hourMs / 3_600_000) * 3_600_000),
    cpuCores: 18,
    observedSeconds: 3_600,
    saturatedSeconds: 0,
    peakLoad1m: 9,
    peakSwapBytes: 0,
    ...over,
  };
}

describe('span boundaries', () => {
  it('anchors a span at local noon so a night is never cut at midnight', () => {
    expect(spanStartFor(local(14, 2))).toBe(local(13, 12));
    expect(spanStartFor(local(13, 23))).toBe(local(13, 12));
    expect(spanStartFor(local(13, 12))).toBe(local(13, 12));
    expect(spanEndFor(local(13, 12))).toBe(local(14, 12));
  });
});

describe('buildMachineSpans', () => {
  it('lists only spans holding evidence, newest first, and never invents a quiet day', () => {
    const spans = buildMachineSpans(
      [win(local(13, 23, 10), local(14, 2, 5))],
      [cmd('a', local(11, 15), local(11, 15, 20))],
      local(14, 16),
      [hourRow(local(12, 16), { observedSeconds: 1_800 })],
    );
    expect(spans.map((s) => s.key)).toEqual(['2026-06-13', '2026-06-12', '2026-06-11']);
    expect(spans[0]!.label).toBe('Jun 13 to 14');
    expect(spans[0]!.windows).toHaveLength(1);
    expect(spans[1]!.sampledSeconds).toBe(1_800);
    expect(spans[2]!.windows).toHaveLength(0);
    expect(spans[2]!.commands.map((c) => c.commandRunId)).toEqual(['a']);
  });

  it('puts an episode across noon in both spans it touches', () => {
    const spans = buildMachineSpans([win(local(14, 11), local(14, 13))], [], local(15, 0));
    expect(spans.map((s) => s.key)).toEqual(['2026-06-14', '2026-06-13']);
    expect(spans.every((s) => s.windows.length === 1)).toBe(true);
  });

  it('runs a still-running command up to now', () => {
    const spans = buildMachineSpans([], [cmd('live', local(14, 11, 30), null)], local(14, 12, 30));
    expect(spans.map((s) => s.key)).toEqual(['2026-06-14', '2026-06-13']);
  });
});

describe('buildHourSlots and gapRuns', () => {
  it('distinguishes sampled, partly-sampled, not-sampled, not-kept, and future hours', () => {
    const t0 = Date.parse('2026-06-14T12:00:00.000Z');
    const h = (n: number) => t0 + n * 3_600_000;
    const slots = buildHourSlots(
      h(0),
      h(5),
      h(4),
      [
        hourRow(h(1), { observedSeconds: 3_600, peakLoad1m: 12 }),
        hourRow(h(2), { observedSeconds: 600, peakLoad1m: 15 }),
      ],
      h(1),
    );
    expect(slots.map((s) => s.state)).toEqual([
      'not-kept',
      'sampled',
      'partly-sampled',
      'not-sampled',
      'future',
    ]);
    expect(gapRuns(slots)).toEqual([
      { startMs: h(0), endMs: h(1), state: 'not-kept' },
      { startMs: h(3), endMs: h(4), state: 'not-sampled' },
    ]);
  });

  it('reports hourlyRecordStart only when the hourly array hit its cap', () => {
    const t0 = Date.parse('2026-06-01T00:00:00.000Z');
    expect(hourlyRecordStart([hourRow(t0)])).toBeNull();
    const full = Array.from({ length: MACHINE_OVERVIEW_LIMITS.hours }, (_, i) =>
      hourRow(t0 + i * 3_600_000),
    );
    expect(hourlyRecordStart(full)).toBe(t0);
  });
});

describe('pickMachineSpan', () => {
  const spans = buildMachineSpans(
    [win(local(12, 23), local(13, 1))],
    [cmd('a', local(14, 15), local(14, 15, 10))],
    local(14, 18),
  );

  it('defaults to the newest span with an episode past cores', () => {
    expect(pickMachineSpan(spans, null)?.key).toBe('2026-06-12');
  });

  it('honours a requested span and falls back when it is gone', () => {
    expect(pickMachineSpan(spans, '2026-06-14')?.key).toBe('2026-06-14');
    expect(pickMachineSpan(spans, '2020-01-01')?.key).toBe('2026-06-12');
    expect(pickMachineSpan([], null)).toBeNull();
  });
});
