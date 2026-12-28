import { describe, expect, it } from 'vitest';
import {
  buildStripSegments,
  formatCompactCount,
  formatMsShort,
  selectVisibleTracks,
  spanKindLabel,
} from '../waterfall/waterfallHelpers.js';
import type { WaterfallTrack } from '../runsWaterfallModel.js';

describe('waterfallHelpers', () => {
  it('formats compact counts and short millisecond durations', () => {
    expect(formatCompactCount(420)).toBe('420');
    expect(formatCompactCount(12_500)).toBe('12.5k');
    expect(formatMsShort(450)).toBe('450ms');
    expect(formatMsShort(3_400)).toBe('3.4s');
    expect(formatMsShort(125_000)).toBe('2m 5s');
    expect(formatMsShort(3_720_000)).toBe('1h 2m');
  });

  it('maps span kinds and collapses long breakdown tails into +N more', () => {
    expect(spanKindLabel('edit')).toBe('Edit');
    expect(spanKindLabel('verify')).toBe('Verification');
    expect(spanKindLabel('waiting')).toBe('Waiting / idle');
    const segs = buildStripSegments(
      [
        { key: 'a', label: 'Read', count: 10 },
        { key: 'b', label: 'Edit', count: 6 },
        { key: 'c', label: 'Bash', count: 4 },
        { key: 'd', label: 'Grep', count: 2 },
      ],
      2,
    );
    expect(segs).toHaveLength(3);
    expect(segs[2]).toMatchObject({ key: '__other__', label: '+2 more', value: 6 });
  });

  it('keeps root plus top 6 prioritized child tracks when collapsed', () => {
    const mkTrack = (id: string, depth: number, errorCount = 0, toolCallCount = 1): WaterfallTrack =>
      ({
        sessionId: id,
        depth,
        errorCount,
        toolCallCount,
        durationMs: 1_000,
      }) as WaterfallTrack;
    const tracks = [
      mkTrack('root', 0),
      mkTrack('c1', 1, 0, 1),
      mkTrack('c2', 1, 2, 1),
      mkTrack('c3', 1, 0, 10),
      mkTrack('c4', 1, 0, 9),
      mkTrack('c5', 1, 0, 8),
      mkTrack('c6', 1, 0, 7),
      mkTrack('c7', 1, 0, 6),
      mkTrack('c8', 1, 0, 5),
    ];
    const collapsed = selectVisibleTracks(tracks, false, 'c1');
    expect(collapsed.visibleTracks).toHaveLength(7);
    expect(collapsed.hiddenTrackCount).toBe(2);
    expect(collapsed.visibleTracks.map((t) => t.sessionId)).toContain('root');
    expect(collapsed.visibleTracks.map((t) => t.sessionId)).toContain('c1');
    expect(collapsed.visibleTracks.map((t) => t.sessionId)).toContain('c2');
  });
});
