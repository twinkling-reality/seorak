import { describe, expect, it } from 'vitest';
import type { ReplaySession, SessionSummary } from '../../../lib/apiSchemas.js';
import {
  buildRunTreeRows,
  buildWaterfallModel,
  classifyToolSpanKind,
  collectSwarmSessionIds,
  fillForSpanKind,
} from '../runsWaterfallModel.js';
import type { SessionLane } from '../replayTransforms.js';

function makeSession(overrides: Partial<SessionSummary> & { sessionId: string }): SessionSummary {
  return {
    project: 'seorak',
    repoId: 'repo-seorak',
    agent: 'claude-code',
    status: 'ended',
    startedAt: '2026-12-16T10:00:00.000Z',
    lastEventAt: '2026-12-16T10:10:00.000Z',
    elapsedSeconds: 600,
    toolCallCount: 6,
    tokens: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, total: 1500 },
    costUsd: 0.42,
    burnRateUsdPerMin: 0.042,
    ...overrides,
  };
}

function makeReplay(overrides: Partial<ReplaySession> & { sessionId: string }): ReplaySession {
  return {
    agent: 'claude-code',
    startedAt: '2026-12-16T10:00:00.000Z',
    endedAt: '2026-12-16T10:10:00.000Z',
    keyframes: [
      { kind: 'session-start', at: '2026-12-16T10:00:00.000Z', seq: 1, label: 'Session started' },
      { kind: 'session-start', at: '2026-12-16T10:00:00.000Z', seq: 2, label: 'Session started' },
      { kind: 'first-error', at: '2026-12-16T10:02:00.000Z', seq: 5, label: 'First error', detail: 'Bash' },
    ],
    activity: [],
    moments: [
      { at: '2026-12-16T10:00:10.000Z', seq: 3, kind: 'tool.call', toolName: 'Read', costUsd: 0.02, costMeasured: true },
      { at: '2026-12-16T10:01:00.000Z', seq: 4, kind: 'tool.call', toolName: 'Edit', fileCategory: 'source', fileLanguage: 'typescript', costUsd: 0.12, costMeasured: true },
      { at: '2026-12-16T10:02:00.000Z', seq: 5, kind: 'tool.call', toolName: 'Bash', errored: true, costUsd: 0.04, costMeasured: true },
      { at: '2026-12-16T10:02:15.000Z', seq: 6, kind: 'tool.call', toolName: 'Bash', verificationKind: 'test', verificationPassed: true, costUsd: 0.05, costMeasured: true },
      { at: '2026-12-16T10:07:30.000Z', seq: 7, kind: 'tool.call', toolName: 'Edit', costUsd: 0.1, costMeasured: true },
    ],
    totals: { costUsd: 0.33, tokensTotal: 1500, toolCallCount: 5, promptCount: 0 },
    ...overrides,
  };
}

describe('runsWaterfallModel', () => {
  it('classifies span kinds and fill styles cleanly', () => {
    expect(fillForSpanKind(classifyToolSpanKind({ at: '', seq: 1, kind: 'tool.call', toolName: 'Edit' }))).toBe('solid');
    expect(fillForSpanKind(classifyToolSpanKind({ at: '', seq: 2, kind: 'tool.call', toolName: 'Read' }))).toBe('translucent');
    expect(fillForSpanKind(classifyToolSpanKind({ at: '', seq: 3, kind: 'session.notification', notificationType: 'permission_prompt' }))).toBe('hatched');
  });

  it('groups swarm parent and children in DFS order and collects the full tree', () => {
    const parent = makeSession({ sessionId: 'root-1', startedAt: '2026-12-16T10:00:00.000Z', lastEventAt: '2026-12-16T10:10:00.000Z' });
    const child = makeSession({
      sessionId: 'child-1',
      agent: 'codex',
      parentSessionId: 'root-1',
      rootSessionId: 'root-1',
      depth: 1,
      startedAt: '2026-12-16T10:03:00.000Z',
      lastEventAt: '2026-12-16T10:08:00.000Z',
    });
    const standalone = makeSession({ sessionId: 'solo-2', startedAt: '2026-12-16T09:00:00.000Z', lastEventAt: '2026-12-16T09:05:00.000Z' });

    const rows = buildRunTreeRows([standalone, child, parent]);
    expect(rows.map((r) => [r.session.sessionId, r.depth])).toEqual([
      ['root-1', 0],
      ['child-1', 1],
      ['solo-2', 0],
    ]);

    expect(collectSwarmSessionIds('child-1', [standalone, child, parent])).toEqual([
      'root-1',
      'child-1',
    ]);
  });

  it('builds branching edges, hatched waiting gaps, slowest tag, retry count, and deduplicated start markers', () => {
    const parentSession = makeSession({ sessionId: 'root-1' });
    const childSession = makeSession({
      sessionId: 'child-1',
      agent: 'codex',
      parentSessionId: 'root-1',
      depth: 1,
      startedAt: '2026-12-16T10:03:00.000Z',
      lastEventAt: '2026-12-16T10:08:00.000Z',
    });

    const lanes: SessionLane[] = [
      { sessionId: 'root-1', session: parentSession, replay: makeReplay({ sessionId: 'root-1', spawnedSessionIds: ['child-1'] }), index: 0 },
      {
        sessionId: 'child-1',
        session: childSession,
        replay: makeReplay({
          sessionId: 'child-1',
          agent: 'codex',
          parentSessionId: 'root-1',
          startedAt: '2026-12-16T10:03:00.000Z',
          endedAt: '2026-12-16T10:08:00.000Z',
          keyframes: [{ kind: 'session-start', at: '2026-12-16T10:03:00.000Z', seq: 1, label: 'Session started' }],
          moments: [
            { at: '2026-12-16T10:03:10.000Z', seq: 2, kind: 'tool.call', toolName: 'ApplyPatch', costUsd: 0.1 },
          ],
        }),
        index: 1,
      },
    ];

    const model = buildWaterfallModel(lanes);
    expect(model.tracks).toHaveLength(2);
    expect(model.edges).toHaveLength(1);
    expect(model.edges[0]).toMatchObject({ fromTrackIndex: 0, toTrackIndex: 1, childSessionId: 'child-1' });

    const rootTrack = model.tracks[0]!;
    expect(rootTrack.markers.filter((m) => m.kind === 'session-start')).toHaveLength(1);
    expect(rootTrack.errorCount).toBe(1);
    expect(rootTrack.retryCount).toBe(1);
    expect(rootTrack.spans.some((s) => s.fill === 'hatched')).toBe(true);
    expect(rootTrack.spans.some((s) => s.isSlowest)).toBe(true);
    // Global slowest appears at most once across the entire swarm
    const slowestCount = model.tracks.reduce(
      (sum, t) => sum + t.spans.filter((s) => s.isSlowest).length,
      0,
    );
    expect(slowestCount).toBe(1);
    expect(model.globalSlowestSpanId).toBe(rootTrack.slowestSpanId);
    expect(model.toolBreakdown[0]).toMatchObject({ key: 'Edit', count: 2 });
    expect(model.fileBreakdown[0]).toMatchObject({ key: 'typescript', count: 1 });
  });

  it('compresses multi-hour swarm-wide idle gaps without inflating individual tool spans', () => {
    const startIso = '2026-12-16T00:00:00.000Z';
    const lateIso = '2026-12-16T20:00:00.000Z';
    const endIso = '2026-12-16T20:10:00.000Z';

    const rootSession = makeSession({
      sessionId: 'long-root',
      startedAt: startIso,
      lastEventAt: endIso,
      elapsedSeconds: 20 * 3600 + 600,
    });
    const childSession = makeSession({
      sessionId: 'long-child',
      parentSessionId: 'long-root',
      depth: 1,
      startedAt: '2026-12-16T00:02:00.000Z',
      lastEventAt: '2026-12-16T00:06:00.000Z',
      elapsedSeconds: 240,
    });

    const lanes: SessionLane[] = [
      {
        sessionId: 'long-root',
        session: rootSession,
        replay: makeReplay({
          sessionId: 'long-root',
          startedAt: startIso,
          endedAt: endIso,
          keyframes: [],
          moments: [
            { at: '2026-12-16T00:00:10.000Z', seq: 1, kind: 'tool.call', toolName: 'Read' },
            { at: '2026-12-16T00:00:14.000Z', seq: 2, kind: 'tool.call', toolName: 'Edit' },
            { at: lateIso, seq: 3, kind: 'tool.call', toolName: 'Bash', verificationKind: 'test', verificationPassed: true },
            { at: '2026-12-16T20:00:25.000Z', seq: 4, kind: 'tool.call', toolName: 'Edit' },
          ],
        }),
        index: 0,
      },
      {
        sessionId: 'long-child',
        session: childSession,
        replay: makeReplay({
          sessionId: 'long-child',
          parentSessionId: 'long-root',
          startedAt: '2026-12-16T00:02:00.000Z',
          endedAt: '2026-12-16T00:06:00.000Z',
          keyframes: [],
          moments: [
            { at: '2026-12-16T00:02:10.000Z', seq: 1, kind: 'tool.call', toolName: 'Grep' },
            { at: '2026-12-16T00:02:18.000Z', seq: 2, kind: 'tool.call', toolName: 'Edit' },
          ],
        }),
        index: 1,
      },
    ];

    const model = buildWaterfallModel(lanes);
    // Individual active spans must NOT be inflated to 10-59m on a 20h run
    const activeSpans = model.tracks.flatMap((t) =>
      t.spans.filter((s) => s.kind !== 'waiting' && s.source === 'moment'),
    );
    expect(Math.max(...activeSpans.map((s) => s.durationMs))).toBeLessThanOrEqual(60_000);

    // Overnight idle gap is detected and compressed cleanly
    expect(model.compressed.hasSignificantIdle).toBe(true);
    expect(model.compressed.gaps.length).toBeGreaterThanOrEqual(1);
    const gap = model.compressed.gaps[0]!;
    expect(gap.durationMs).toBeGreaterThan(18 * 3600 * 1000);
    // Compressed cut band stays tiny while active work gets most of the horizontal width
    expect(gap.xEndPct - gap.xStartPct).toBeLessThan(5);
    // Monotonic round-trip
    const midActiveMs = 15_000;
    const pct = model.compressed.msToPct(midActiveMs);
    expect(Math.abs(model.compressed.pctToMs(pct) - midActiveMs)).toBeLessThan(500);
    // Only one global slowest span across both tracks
    const allSlowest = model.tracks.flatMap((t) => t.spans.filter((s) => s.isSlowest));
    expect(allSlowest).toHaveLength(1);
    expect(model.minimapBuckets.some((b) => b.intensity > 0)).toBe(true);
  });
});
