import { describe, expect, it } from 'vitest';
import {
  cleanLabel,
  formatDeltaPct,
  formatSecondsCompact,
  groupInterventions,
  orderLiveHierarchy,
  selectPrimaryAlert,
} from '../cockpit/cockpitHelpers.js';

describe('cockpitHelpers', () => {
  it('cleans trailing quotes and falls back on empty file labels', () => {
    expect(cleanLabel('src/app.ts"')).toBe('src/app.ts');
    expect(cleanLabel('   ')).toBe('Unknown file');
    expect(cleanLabel(null)).toBe('Unknown file');
  });

  it('formats compact durations across seconds, minutes, and hours', () => {
    expect(formatSecondsCompact(-1)).toBe('--');
    expect(formatSecondsCompact(42)).toBe('42s');
    expect(formatSecondsCompact(185)).toBe('3m');
    expect(formatSecondsCompact(3600)).toBe('1h');
    expect(formatSecondsCompact(3660)).toBe('1h 1m');
  });

  it('computes period deltas safely and ignores zero previous baselines', () => {
    expect(formatDeltaPct({ current: 10, previous: 0 })).toBeNull();
    expect(formatDeltaPct({ current: 12, previous: 10 })).toEqual({
      text: '+20%',
      tone: 'up',
    });
    expect(formatDeltaPct({ current: 8, previous: 10 })).toEqual({
      text: '-20%',
      tone: 'down',
    });
    expect(formatDeltaPct({ current: 10, previous: 10 })).toEqual({
      text: '0%',
      tone: 'flat',
    });
  });

  it('orders parent/child live sessions depth-first without losing orphans', () => {
    const mk = (sessionId: string, parentSessionId?: string) =>
      ({
        sessionId,
        parentSessionId,
        depth: parentSessionId ? 1 : 0,
      }) as Parameters<typeof orderLiveHierarchy>[0][number];
    const ordered = orderLiveHierarchy([
      mk('child-a', 'root-1'),
      mk('root-1'),
      mk('root-2'),
      mk('orphan', 'missing-parent'),
    ]);
    expect(ordered.map((r) => [r.session.sessionId, r.depth])).toEqual([
      ['root-1', 0],
      ['child-a', 1],
      ['root-2', 0],
      ['orphan', 1],
    ]);
  });

  it('prioritizes machine_memory alerts and groups repeated alerts by label', () => {
    const base = {
      sessionId: 's1',
      repoId: 'r1',
      body: 'msg',
      held: false,
      deepLink: 'seorak://overview',
    };
    const list = [
      { ...base, kind: 'stuck_loop', signalLabel: 'Stuck loop', triggeredAt: '2026-01-02T00:00:00Z' },
      { ...base, kind: 'stuck_loop', signalLabel: 'Stuck loop', triggeredAt: '2026-01-01T00:00:00Z' },
      { ...base, kind: 'machine_memory', signalLabel: 'Memory pressure', triggeredAt: '2026-01-01T12:00:00Z' },
    ] as Parameters<typeof selectPrimaryAlert>[0];
    expect(selectPrimaryAlert(list)?.kind).toBe('machine_memory');
    const grouped = groupInterventions(list);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({ label: 'Stuck loop', count: 2 });
  });
});
