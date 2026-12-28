import { describe, expect, it } from 'vitest';
import { CAPABILITY_REGISTRY } from '@seorak/types';

import { DEMO_SCENARIO_IDS, DEMO_SCENARIOS, getDemoData } from '../scenarios.js';

function liveCostByRepo(id: 'healthy' | 'high-cost', repoId: string): number {
  return getDemoData(id).overview.live
    .filter((s) => s.repoId === repoId)
    .reduce((sum, s) => sum + (s.costUsd ?? 0), 0);
}

describe('demo scenarios', () => {
  it('marks compare and replay as covered demo surfaces', () => {
    for (const id of DEMO_SCENARIO_IDS) {
      expect(DEMO_SCENARIOS[id].views, `${id} missing Compare coverage`).toContain('compare');
      expect(DEMO_SCENARIOS[id].views, `${id} missing Replay coverage`).toContain('replay');
    }
  });

  it('builds range-aware snapshots for scenarios that use the baseline fixture', () => {
    const seven = getDemoData('healthy', 7).overview;
    const ninety = getDemoData('healthy', 90).overview;

    expect(seven.rangeDays).toBe(7);
    expect(seven.usage.dailyTrends).toHaveLength(7);
    expect(ninety.rangeDays).toBe(90);
    expect(ninety.usage.dailyTrends).toHaveLength(90);
  });

  it('keeps project rollups aligned with the one-session scenario live board', () => {
    const solo = getDemoData('solo-cc').overview;

    expect(solo.live).toHaveLength(1);
    expect(solo.usage.projects).toHaveLength(1);
    // Window can include history; live active count stays 1.
    expect(solo.usage.projects[0]?.activeSessions).toBe(1);
    expect(solo.usage.projects[0]?.sessions).toBeGreaterThanOrEqual(1);
    expect(solo.usage.projects[0]?.repoId).toBe(solo.live[0]?.repoId);
  });

  it('keeps high-cost project rollups above healthy at the same range', () => {
    const high = getDemoData('high-cost').overview;
    const healthy = getDemoData('healthy').overview;
    const repoId = 'repo-seorak';
    const highRollup = high.usage.projects.find((p) => p.repoId === repoId);
    const healthyRollup = healthy.usage.projects.find((p) => p.repoId === repoId);

    expect(highRollup?.costUsd ?? 0).toBeGreaterThan(healthyRollup?.costUsd ?? 0);
    expect(highRollup?.costUsd ?? 0).toBeGreaterThan(liveCostByRepo('high-cost', repoId));
  });

  it('healthy multi-agent: Codex prices in aggregates, Cursor stays null, solo-cc stays Claude-only', () => {
    const healthy = getDemoData('healthy').overview;
    const solo = getDemoData('solo-cc').overview;

    expect(healthy.tools.byAgent).toHaveLength(Object.keys(CAPABILITY_REGISTRY).length);
    const codexLive = healthy.live.find((s) => s.agent === 'codex');
    expect(codexLive).toBeDefined();
    expect(codexLive!.costUsd).toBeNull();
    expect(codexLive!.tokens.total).toBe(0);
    const cursorLive = healthy.live.find((s) => s.agent === 'cursor');
    expect(cursorLive).toBeDefined();
    expect(cursorLive!.costUsd).toBeNull();
    expect(cursorLive!.tokens.total).toBe(0);
    const codexAgent = healthy.tools.byAgent.find((a) => a.agent === 'codex');
    expect(codexAgent?.costUsd ?? 0).toBeGreaterThan(0);
    const cursorAgent = healthy.tools.byAgent.find((a) => a.agent === 'cursor');
    expect(cursorAgent?.costUsd).toBeNull();
    expect(solo.live).toHaveLength(1);
    expect(solo.live[0]?.agent).toBe('claude-code');
    expect(solo.tools.byAgent).toHaveLength(1);
  });

  it('healthy scenario claims the throughline dimensions', () => {
    const healthy = DEMO_SCENARIOS.healthy;
    expect(healthy.dimensions).toEqual(
      expect.arrayContaining(['live-presence', 'intervention', 'introspection', 'honesty']),
    );
    expect(healthy.views).toContain('model');
  });

  it('overnight-machine scenario exercises 18-core M5 Max saturation, swap, logged/unlogged split, and schema validity', () => {
    const overnight = getDemoData('overnight-machine', 7).overview;
    const dev = overnight.machine.machines[0]!;
    expect(dev.hardware.chip).toBe('Apple M5 Max');
    expect(dev.hardware.cpuCores).toBe(18);
    expect(dev.saturation.saturatedSeconds).toBeGreaterThan(0);
    expect(dev.saturation.peakLoad1m).toBeGreaterThan(60);
    expect(dev.hours.length).toBeGreaterThan(0);
    expect(overnight.machine.heavyCommands.some((c) => c.sessionId !== null)).toBe(true);
    expect(overnight.machine.heavyCommands.some((c) => c.sessionId === null)).toBe(true);
  });

  it.each(['healthy', 'overnight-machine'] as const)(
    '%s machine fixture agrees with itself at every range',
    (id) => {
      for (const range of [7, 30, 90] as const) {
        const m = getDemoData(id, range).overview.machine;
        const dev = m.machines[0]!;
        const cores = dev.hardware.cpuCores;
        expect(dev.saturation.saturatedSeconds).toBe(
          dev.windows.reduce((s, w) => s + w.durationSeconds, 0),
        );
        for (const h of dev.hours) {
          expect(h.cpuCores).toBe(cores);
          expect(h.saturatedSeconds).toBeLessThanOrEqual(h.observedSeconds);
        }
        for (const p of m.byProject) {
          expect(p.heavyCommandCount).toBe(m.heavyCommands.filter((c) => c.repoId === p.repoId).length);
          expect(p.saturatedSeconds).toBeLessThanOrEqual(dev.saturation.saturatedSeconds);
        }
        const logged = m.byProject.reduce((s, p) => s + p.loggedCoreSeconds, 0);
        const byAgent = m.byAgent.reduce((s, a) => s + a.coreSeconds, 0);
        expect(Math.abs(logged - byAgent)).toBeLessThanOrEqual(m.byAgent.length);
        for (const c of m.heavyCommands) {
          expect(c.deviceKey).toBe(dev.deviceKey);
          expect(c.startedIntoFullMachine).toBe((c.load1mAtStart ?? 0) >= cores && c.avgCores >= 2);
          if (c.agent !== null) expect(c.sessionId).not.toBeNull();
          if (c.endedAt) {
            expect(c.durationSeconds).toBe((Date.parse(c.endedAt) - Date.parse(c.startedAt)) / 1000);
          }
          const inEpisode = dev.windows.some(
            (w) => Date.parse(c.startedAt) >= Date.parse(w.startedAt) && Date.parse(c.startedAt) <= Date.parse(w.endedAt),
          );
          if (inEpisode) expect(c.load1mAtStart!).toBeGreaterThan(cores);
        }
        for (const w of dev.windows) {
          expect(w.cpuCores).toBe(cores);
          expect(w.durationSeconds).toBe((Date.parse(w.endedAt) - Date.parse(w.startedAt)) / 1000);
          expect(w.avgLoad1m).toBeGreaterThan(cores);
          expect(w.peakLoad1m).toBeGreaterThanOrEqual(w.avgLoad1m);
        }
      }
    },
  );

  it('places the overnight episodes in a night that has already happened', () => {
    const m = getDemoData('overnight-machine', 7).overview.machine;
    const longest = [...m.machines[0]!.windows].sort((a, b) => b.durationSeconds - a.durationSeconds)[0]!;
    const start = new Date(longest.startedAt);
    expect(Date.parse(longest.endedAt)).toBeLessThan(Date.now());
    expect([22, 23, 0, 1, 2, 3, 4, 5]).toContain(start.getHours());
  });
});
