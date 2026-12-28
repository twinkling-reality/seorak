import { describe, expect, it } from 'vitest';
import { buildDemoInterventions } from '../interventions.js';
import { createBaselineOverview } from '../baseline.js';
import { createEmptyOverviewDemo } from '../empty.js';

describe('buildDemoInterventions', () => {
  it('returns [] when there are no live sessions (honest-empty)', () => {
    expect(buildDemoInterventions(createEmptyOverviewDemo())).toEqual([]);
  });

  it('derives fired interventions from the baseline live sessions', () => {
    const fired = buildDemoInterventions(createBaselineOverview());
    expect(fired.length).toBeGreaterThanOrEqual(3);

    const stuck = fired.find((f) => f.kind === 'stuck_loop');
    expect(stuck).toBeDefined();
    expect(stuck?.sessionId).toBeTruthy();
    expect(stuck?.deepLink.startsWith('seorak://session/')).toBe(true);

    const cold = fired.find((f) => f.kind === 'went_cold');
    expect(cold).toBeDefined();
    expect(cold?.sessionId).not.toBe(stuck?.sessionId);

    const spike = fired.find((f) => f.kind === 'cost_spike');
    expect(spike).toBeDefined();
    expect(spike?.sessionId).not.toBe(stuck?.sessionId);
    expect(spike?.sessionId).not.toBe(cold?.sessionId);

    const fullMachine = fired.filter((f) => f.kind === 'full_machine');
    expect(fullMachine.length).toBeGreaterThan(0);
    expect(fullMachine[0]?.signalLabel).toBe('Machine already full');
    // At most one machine-full nudge per project and command per 24 hours.
    const seenByProjectAndCommand = new Map<string, number>();
    for (const f of [...fullMachine].reverse()) {
      const cmdMatch = /^Started ([a-z0-9._:-]+) at /.exec(f.body);
      expect(cmdMatch).not.toBeNull();
      const key = `${f.repoId}:${cmdMatch![1]}`;
      const atMs = Date.parse(f.triggeredAt);
      const prev = seenByProjectAndCommand.get(key);
      if (prev !== undefined) {
        expect(atMs - prev).toBeGreaterThanOrEqual(24 * 60 * 60_000);
      }
      seenByProjectAndCommand.set(key, atMs);
      expect(f.body).toMatch(
        /^Started [a-z0-9._:-]+ at [\d.]+ cores while about [\d.]+ threads were running or waiting on an? \d+-core machine\.$/,
      );
    }
  });
});
