// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { emptyPerformanceSnapshot } from '@seorak/types';
import { performanceSnapshotSchema } from '../overview/performance.js';
import { createEmptyOverview, overviewSnapshotSchema } from '../overview/snapshot.js';
import { replaySessionSchema } from '../replay.js';
import { createBaselineOverview } from '../../demo/baseline/overview.js';
import { scopeToProject } from '../../../views/ProjectView/useProjectData.js';

describe('performanceSnapshotSchema and Replay wire contract', () => {
  it('round-trips both the canonical empty snapshot and populated demo snapshot', () => {
    const empty = emptyPerformanceSnapshot();
    expect(performanceSnapshotSchema.parse(empty)).toEqual(empty);

    const emptyOverview = createEmptyOverview(30);
    expect(overviewSnapshotSchema.parse(emptyOverview).performance).toEqual(empty);

    const demo = createBaselineOverview(30);
    const parsed = overviewSnapshotSchema.parse(demo);
    expect(parsed.performance).toEqual(demo.performance);
  });

  it('reads the answer of a worker that does not send the landing cost yet', () => {
    const { landing: _landing, ...older } = createBaselineOverview(7).performance;
    expect(performanceSnapshotSchema.parse(older).landing).toEqual(
      emptyPerformanceSnapshot().landing,
    );
  });

  it('reads the answer of a worker that does not send the waits by kind yet', () => {
    const demo = createBaselineOverview(7).performance;
    const { waits: _waits, ...older } = demo.autonomy;
    expect(performanceSnapshotSchema.parse({ ...demo, autonomy: older }).autonomy.waits).toEqual(
      emptyPerformanceSnapshot().autonomy.waits,
    );
  });

  it('reads the answer of a worker that does not send the recovery of checks yet', () => {
    const demo = createBaselineOverview(7).performance;
    const { recovery: _recovery, ...older } = demo.verificationLoops;
    expect(
      performanceSnapshotSchema.parse({ ...demo, verificationLoops: older }).verificationLoops
        .recovery,
    ).toBeNull();
  });

  it('rejects fabricated context-depth band, undoKind, and verificationKind values', () => {
    const base = createBaselineOverview(7).performance;

    const badBand = structuredClone(base);
    (badBand.contextDepth.bands[0] as unknown as { band: string }).band = '500k_plus';
    expect(() => performanceSnapshotSchema.parse(badBand)).toThrow();

    const badUndo = structuredClone(base);
    (badUndo.verificationLoops.undo.byKind[0] as unknown as { kind: string }).kind = 'force-push';
    expect(() => performanceSnapshotSchema.parse(badUndo)).toThrow();

    const badVerify = structuredClone(base);
    (badVerify.verificationLoops.byKind[0] as unknown as { kind: string }).kind = 'deploy';
    expect(() => performanceSnapshotSchema.parse(badVerify)).toThrow();
  });

  it('validates Replay durationMs, session.compact moment, and session-compact keyframe', () => {
    const replay = replaySessionSchema.parse({
      sessionId: 'sess-1',
      agent: 'claude-code',
      startedAt: '2026-06-10T10:00:00.000Z',
      endedAt: '2026-06-10T10:15:00.000Z',
      keyframes: [
        {
          kind: 'session-start',
          at: '2026-06-10T10:00:00.000Z',
          seq: 0,
          label: 'Session started',
        },
        {
          kind: 'session-compact',
          at: '2026-06-10T10:08:00.000Z',
          seq: 5,
          label: 'Context compacted',
          detail: 'auto',
        },
      ],
      activity: [],
      moments: [
        {
          at: '2026-06-10T10:02:00.000Z',
          seq: 1,
          kind: 'tool.call',
          toolName: 'Bash',
          durationMs: 1_450,
          errored: false,
        },
        {
          at: '2026-06-10T10:08:00.000Z',
          seq: 5,
          kind: 'session.compact',
          compactTrigger: 'auto',
        },
      ],
      totals: {
        costUsd: 0.42,
        tokensTotal: 12_000,
        toolCallCount: 1,
        promptCount: 1,
      },
    });

    expect(replay.moments[0]?.durationMs).toBe(1_450);
    expect(replay.moments[1]?.kind).toBe('session.compact');
    expect(replay.moments[1]?.compactTrigger).toBe('auto');
    expect(replay.keyframes[1]?.kind).toBe('session-compact');

    // Invalid compaction trigger fails strict parse.
    expect(() =>
      replaySessionSchema.parse({
        ...replay,
        moments: [
          {
            at: '2026-06-10T10:08:00.000Z',
            seq: 5,
            kind: 'session.compact',
            compactTrigger: 'invalid-trigger',
          },
        ],
      }),
    ).toThrow();
  });

  it('scopeToProject narrows performance stats to one repo without cross-repo leaks', () => {
    const demo = createBaselineOverview(30);
    const repoId = 'repo-seorak';
    const rollup = demo.usage.projects.find((p) => p.repoId === repoId) ?? null;
    const scoped = scopeToProject(demo, repoId, [], rollup);

    // Per-repo autonomy and exploration are promoted from repo-seorak only.
    expect(scoped.performance.autonomy.byProject.map((p) => p.repoId)).toEqual([repoId]);
    expect(scoped.performance.autonomy.overall.sessionsObserved).toBe(
      demo.performance.autonomy.byProject.find((p) => p.repoId === repoId)!.sessionsObserved,
    );
    expect(scoped.performance.exploration.byProject.map((p) => p.repoId)).toEqual([repoId]);
    expect(scoped.performance.exploration.readCalls).toBe(
      demo.performance.exploration.byProject.find((p) => p.repoId === repoId)!.readCalls,
    );

    // Global-only facets remain honest-empty under single-repo scope.
    expect(scoped.performance.contextDepth.totalTurns).toBe(0);
    expect(scoped.performance.autonomy.timeSplit).toBeNull();
    expect(scoped.performance.autonomy.byAgent).toEqual([]);
    expect(scoped.performance.verificationLoops.resolvedCycles).toBe(0);
    expect(scoped.performance.fleet.treeCount).toBe(0);
  });
});
