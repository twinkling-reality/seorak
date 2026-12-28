import { axisTicks } from '../../../components/viz/time/timeWindow.js';
import {
  STRIP_TAIL_FILL,
  vizSeqColor,
} from '../../../widgets/bodies/atoms/shareStripRamp.js';
import type { AnnotatedStripSegment } from '../../../widgets/bodies/atoms/AnnotatedStrip.js';
import { formatTimelineAxis } from '../replayTimeline.js';
import type {
  BreakdownBucket,
  WaterfallModel,
  WaterfallSpan,
  WaterfallTrack,
} from '../runsWaterfallModel.js';

export const TRACK_HEIGHT = 56;
export const COLLAPSED_CHILD_LIMIT = 6;
export const MIN_WINDOW_PCT = 0.6; // Allows up to ~160x arbitrary zoom via minimap brush

export type ScaleMode = 'active' | 'wall';
export type DragMode = 'brush' | 'move' | 'resize-left' | 'resize-right';

export const SIGNIFICANT_MILESTONES = new Set([
  'first-error',
  'verification-failed',
  'peak-burn',
  'biggest-commit',
  'session-compact',
]);

export interface RulerTick {
  key: string;
  elapsedMs: number;
  leftPct: number;
  label: string;
}

export interface IdleCutPlacement {
  gap: WaterfallModel['compressed']['gaps'][number];
  midView: number;
}

export interface MinimapGeometry {
  lineD: string;
  areaD: string;
  errorXs: number[];
  concD: string;
}

export interface HighlightedEdge {
  id: string;
  fromIdx: number;
  toIdx: number;
  atMs: number;
}

export function formatCompactCount(n: number): string {
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString();
}

export function formatMsShort(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const sec = ms / 1_000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const min = Math.floor(sec / 60);
  if (min >= 60) {
    const hrs = Math.floor(min / 60);
    const remMin = min % 60;
    return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
  }
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

export function formatWallStamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--';
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  }).format(date);
}

export function spanKindLabel(kind: WaterfallSpan['kind']): string {
  switch (kind) {
    case 'edit':
      return 'Edit';
    case 'verify':
      return 'Verification';
    case 'waiting':
      return 'Waiting / idle';
    case 'prompt':
      return 'Human prompt';
    default:
      return 'Tool call';
  }
}

export function buildStripSegments(
  buckets: BreakdownBucket[],
  maxNamed = 5,
): AnnotatedStripSegment[] {
  if (buckets.length === 0) return [];
  const head = buckets.slice(0, maxNamed);
  const tail = buckets.slice(maxNamed);
  const segs: AnnotatedStripSegment[] = head.map((b, i) => ({
    key: b.key,
    label: b.label,
    value: b.count,
    color: vizSeqColor(i),
  }));
  if (tail.length > 0) {
    const tailCount = tail.reduce((sum, b) => sum + b.count, 0);
    segs.push({
      key: '__other__',
      label: `+${tail.length} more`,
      value: tailCount,
      color: STRIP_TAIL_FILL,
    });
  }
  return segs;
}

export function selectVisibleTracks(
  tracks: WaterfallTrack[],
  showAllTracks: boolean,
  focusedSessionId: string | null,
): { visibleTracks: WaterfallTrack[]; hiddenTrackCount: number } {
  if (showAllTracks || tracks.length <= COLLAPSED_CHILD_LIMIT + 1) {
    return { visibleTracks: tracks, hiddenTrackCount: 0 };
  }
  const root = tracks[0]!;
  const children = tracks.slice(1);
  const ranked = [...children].sort((a, b) => {
    const aFocus = a.sessionId === focusedSessionId ? 1 : 0;
    const bFocus = b.sessionId === focusedSessionId ? 1 : 0;
    if (aFocus !== bFocus) return bFocus - aFocus;
    if (a.errorCount !== b.errorCount) return b.errorCount - a.errorCount;
    if (a.toolCallCount !== b.toolCallCount) return b.toolCallCount - a.toolCallCount;
    return b.durationMs - a.durationMs;
  });
  const keepIds = new Set(ranked.slice(0, COLLAPSED_CHILD_LIMIT).map((t) => t.sessionId));
  const orderedChildren = children.filter((t) => keepIds.has(t.sessionId));
  return {
    visibleTracks: [root, ...orderedChildren],
    hiddenTrackCount: Math.max(0, children.length - orderedChildren.length),
  };
}

export function computeVisibleIdleCuts(
  effectiveMode: ScaleMode,
  gaps: WaterfallModel['compressed']['gaps'],
  viewPctForGlobal: (gPct: number) => number,
  rulerWidth: number,
): IdleCutPlacement[] {
  if (effectiveMode !== 'active') return [];
  const minCutGapPct = Math.max(10, (68 / Math.max(240, rulerWidth)) * 100);
  const placed: IdleCutPlacement[] = [];
  for (const gap of gaps) {
    const midView = viewPctForGlobal((gap.xStartPct + gap.xEndPct) / 2);
    if (midView < 5 || midView > 95) continue;
    if (placed.some((p) => Math.abs(p.midView - midView) < minCutGapPct)) continue;
    placed.push({ gap, midView });
  }
  return placed;
}

export function computeRulerTicks({
  effectiveMode,
  winStartPct,
  winEndPct,
  winSpanPct,
  msForGlobalPct,
  fracForMs,
  timeline,
  gaps,
  visibleIdleCuts,
  rulerWidth,
}: {
  effectiveMode: ScaleMode;
  winStartPct: number;
  winEndPct: number;
  winSpanPct: number;
  msForGlobalPct: (pct: number) => number;
  fracForMs: (ms: number) => number;
  timeline: WaterfallModel['timeline'];
  gaps: WaterfallModel['compressed']['gaps'];
  visibleIdleCuts: IdleCutPlacement[];
  rulerWidth: number;
}): RulerTick[] {
  const raw: RulerTick[] =
    effectiveMode === 'wall'
      ? axisTicks({ startMs: msForGlobalPct(winStartPct), endMs: msForGlobalPct(winEndPct) }, 6).map(
          (t) => ({
            key: `w-${t.elapsedMs}`,
            elapsedMs: t.elapsedMs,
            leftPct: fracForMs(t.elapsedMs),
            label: formatTimelineAxis(timeline, t.elapsedMs),
          }),
        )
      : (() => {
          const items: RulerTick[] = [];
          const steps = 5;
          for (let i = 0; i <= steps; i++) {
            const viewPct = (i / steps) * 100;
            const gPct = winStartPct + (i / steps) * winSpanPct;
            const inGap = gaps.some(
              (g) => gPct > g.xStartPct - 1.2 && gPct < g.xEndPct + 1.2,
            );
            if (inGap && i > 0 && i < steps) continue;
            const ms = Math.round(msForGlobalPct(gPct));
            items.push({
              key: `a-${i}-${ms}`,
              elapsedMs: ms,
              leftPct: viewPct,
              label: formatTimelineAxis(timeline, ms),
            });
          }
          return items;
        })();

  const widthPx = Math.max(240, rulerWidth);
  const tickBox = (leftPct: number, label: string) => {
    const estW = label.length * 7 + 8;
    const x = (Math.max(0, Math.min(100, leftPct)) / 100) * widthPx;
    if (leftPct <= 5) return { left: x + 4, right: x + 4 + estW };
    if (leftPct >= 92) return { left: x - 4 - estW, right: x - 4 };
    return { left: x - estW / 2, right: x + estW / 2 };
  };

  const cutBoxes = visibleIdleCuts.map((c) => {
    const pillW = formatMsShort(c.gap.durationMs).length * 7 + 16;
    const cx = (c.midView / 100) * widthPx;
    return { left: cx - pillW / 2 - 6, right: cx + pillW / 2 + 6 };
  });

  const filtered: RulerTick[] = [];
  let prevRight = -Infinity;
  for (const tick of raw) {
    if (tick.leftPct < -1 || tick.leftPct > 101) continue;
    const box = tickBox(tick.leftPct, tick.label);
    const isEdge = tick.leftPct <= 5 || tick.leftPct >= 92;
    if (!isEdge && cutBoxes.some((cut) => box.left < cut.right && box.right > cut.left)) {
      continue;
    }
    if (box.left < prevRight + 14) {
      if (tick.leftPct >= 92 && filtered.length > 1) {
        filtered.pop();
        filtered.push(tick);
        prevRight = box.right;
      }
      continue;
    }
    filtered.push(tick);
    prevRight = box.right;
  }
  return filtered;
}

export function computeMinimapGeometry(
  minimapBuckets: WaterfallModel['minimapBuckets'],
  globalPctForMs: (ms: number) => number,
): MinimapGeometry {
  const W = 1000;
  const H = 52;
  const pts = minimapBuckets.map((b) => {
    const x = Math.max(0, Math.min(W, globalPctForMs(b.midMs) * 10));
    const y = H - Math.max(2, b.intensity * (H - 7));
    return { x, y, errorCount: b.errorCount, activeTracks: b.activeTracks };
  });
  if (pts.length === 0) {
    return { lineD: '', areaD: '', errorXs: [], concD: '' };
  }
  const lineParts = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`);
  const lineD = lineParts.join(' ');
  const areaD = `${lineD} L ${pts[pts.length - 1]!.x.toFixed(1)} ${H} L ${pts[0]!.x.toFixed(1)} ${H} Z`;
  const errorXs = pts.filter((p) => p.errorCount > 0).map((p) => p.x);

  const maxTracks = Math.max(1, ...pts.map((p) => p.activeTracks));
  const CH = 14;
  const cLine = pts
    .map((p, i) => {
      const y = CH - (p.activeTracks / maxTracks) * (CH - 2);
      return `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(' ');
  const concD = `${cLine} L ${pts[pts.length - 1]!.x.toFixed(1)} ${CH} L ${pts[0]!.x.toFixed(1)} ${CH} Z`;

  return { lineD, areaD, errorXs, concD };
}

export function resolveHighlightedEdge(
  hoveredTrackId: string | null,
  focusedSessionId: string | null,
  visibleIndexById: Map<string, number>,
  edges: WaterfallModel['edges'],
  tracks: WaterfallTrack[],
): HighlightedEdge | null {
  const targetId =
    hoveredTrackId && visibleIndexById.has(hoveredTrackId)
      ? hoveredTrackId
      : focusedSessionId && visibleIndexById.has(focusedSessionId)
        ? focusedSessionId
        : null;
  if (!targetId) return null;
  const edge = edges.find((e) => e.childSessionId === targetId);
  if (!edge) return null;
  const childTrack = tracks[edge.toTrackIndex];
  const parentTrack = tracks[edge.fromTrackIndex];
  if (!childTrack || !parentTrack) return null;
  const fromIdx = visibleIndexById.get(parentTrack.sessionId);
  const toIdx = visibleIndexById.get(childTrack.sessionId);
  if (fromIdx == null || toIdx == null) return null;
  return {
    id: edge.id,
    fromIdx,
    toIdx,
    atMs: edge.atMs,
  };
}
