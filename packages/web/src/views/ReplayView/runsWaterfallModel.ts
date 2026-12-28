// Pure data model for the Runs Investigator branching swarm DAG and trace waterfall.
// Strictly content-free (ADR 010): builds typed spans from ReplaySession moments,
// activity buckets, and keyframes using tool names, file categories/languages,
// verification enums, undo kinds, timings, and measured costs only.

import { REPLAY_SESSION_REQUEST_MAX, type RunVerificationReceipt } from '@seorak/types';
import type {
  Keyframe,
  ReplayMoment,
  ReplaySession,
  SessionSummary,
} from '../../lib/apiSchemas.js';
import { getAgentDisplay } from '../../lib/agentLabels.js';
import {
  buildReplayTimeline,
  sessionOffsetMs,
  type ReplayTimeline,
} from './replayTimeline.js';
import type { SessionLane } from './replayTransforms.js';

export type SpanKind = 'edit' | 'tool' | 'verify' | 'waiting' | 'prompt';
export type SpanFill = 'solid' | 'translucent' | 'hatched';

export interface WaterfallSpan {
  id: string;
  sessionId: string;
  agent: string;
  agentColorVar: string;
  kind: SpanKind;
  fill: SpanFill;
  source: 'moment' | 'activity' | 'gap' | 'lifecycle';
  label: string;
  at: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  measuredDurationMs?: number;
  compactTrigger?: string;
  errored: boolean;
  isSlowest: boolean;
  isRetry: boolean;
  toolName?: string;
  costUsd?: number;
  costMeasured?: boolean;
  tokensTotal?: number;
  toolCallCount?: number;
  verificationKind?: string;
  verificationPassed?: boolean;
  fileCategory?: string;
  fileLanguage?: string;
  undoKind?: string;
  notificationType?: string;
}

export interface WaterfallMarker {
  id: string;
  sessionId: string;
  at: string;
  elapsedMs: number;
  kind: Keyframe['kind'] | 'error';
  label: string;
  detail: string | null;
  tone: 'error' | 'warn' | 'ok' | 'neutral';
}

export interface WaterfallTrack {
  sessionId: string;
  parentSessionId: string | null;
  parentTrackIndex: number | null;
  depth: number;
  agent: string;
  agentLabel: string;
  agentColorVar: string;
  project: string;
  repoId: string;
  status: string;
  startedAt: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  spans: WaterfallSpan[];
  markers: WaterfallMarker[];
  slowestSpanId: string | null;
  errorCount: number;
  retryCount: number;
  totalCostUsd: number | null;
  toolCallCount: number;
  tokensTotal: number;
  integrity: RunVerificationReceipt | null;
  hasHygieneWarning: boolean;
  isLoading: boolean;
  error: string | null;
}

export interface WaterfallBranchEdge {
  id: string;
  fromTrackIndex: number;
  toTrackIndex: number;
  atMs: number;
  agentColorVar: string;
  childSessionId: string;
}

export interface CompressedIdleGap {
  id: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  xStartPct: number;
  xEndPct: number;
}

export interface CompressedTimeline {
  gaps: CompressedIdleGap[];
  activeDurationMs: number;
  idleDurationMs: number;
  hasSignificantIdle: boolean;
  msToPct: (ms: number) => number;
  pctToMs: (pct: number) => number;
}

export interface MinimapBucket {
  startMs: number;
  endMs: number;
  midMs: number;
  intensity: number;
  toolCalls: number;
  errorCount: number;
  activeTracks: number;
}

export interface BreakdownBucket {
  key: string;
  label: string;
  count: number;
}

export interface WaterfallModel {
  timeline: ReplayTimeline;
  tracks: WaterfallTrack[];
  edges: WaterfallBranchEdge[];
  totalSpanMs: number;
  totalSpans: number;
  totalErrors: number;
  totalRetries: number;
  globalSlowestSpanId: string | null;
  compressed: CompressedTimeline;
  minimapBuckets: MinimapBucket[];
  toolBreakdown: BreakdownBucket[];
  fileBreakdown: BreakdownBucket[];
  events: WaterfallEventRow[];
}

export interface WaterfallEventRow {
  id: string;
  sessionId: string;
  agent: string;
  agentLabel: string;
  agentColorVar: string;
  at: string;
  elapsedMs: number;
  kind: SpanKind | 'keyframe';
  tone: 'error' | 'warn' | 'ok' | 'neutral';
  title: string;
  detail: string | null;
  spanId: string | null;
}

export interface RunTreeRow {
  session: SessionSummary;
  depth: number;
  parentSessionId: string | null;
  treeRootId: string;
  childCount: number;
}

const EDIT_TOOLS = new Set([
  'Edit',
  'Write',
  'MultiEdit',
  'ApplyPatch',
  'NotebookEdit',
]);

const MINIMAP_BUCKET_COUNT = 96;

export function classifyToolSpanKind(moment: ReplayMoment): SpanKind {
  if (moment.kind === 'session.notification') return 'waiting';
  if (moment.kind === 'session.prompt') return 'prompt';
  if (moment.verificationKind) return 'verify';
  if (moment.toolName && EDIT_TOOLS.has(moment.toolName)) return 'edit';
  return 'tool';
}

export function fillForSpanKind(kind: SpanKind): SpanFill {
  switch (kind) {
    case 'edit':
      return 'solid';
    case 'waiting':
      return 'hatched';
    case 'tool':
    case 'verify':
    case 'prompt':
      return 'translucent';
  }
}

export function hasNonZeroHygiene(receipt: RunVerificationReceipt | null | undefined): boolean {
  const h = receipt?.hygiene;
  if (!h) return false;
  return (
    h.testFilesDeleted > 0 ||
    h.testCasesDeleted > 0 ||
    h.skipsAdded > 0 ||
    h.suppressionsAdded > 0 ||
    h.editThrashFiles > 0 ||
    h.assertionsWeakened > 0 ||
    h.gateFilesModified > 0 ||
    h.emptyCatchesAdded > 0
  );
}

/**
 * Group sessions into DFS-ordered swarm trees so spawned child runs sit right
 * under their parent with explicit tree depth.
 */
export function buildRunTreeRows(sessions: SessionSummary[]): RunTreeRow[] {
  const byId = new Map<string, SessionSummary>();
  for (const s of sessions) byId.set(s.sessionId, s);

  const childrenByParent = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];

  for (const s of sessions) {
    const pid = s.parentSessionId && byId.has(s.parentSessionId) ? s.parentSessionId : null;
    if (pid) {
      const list = childrenByParent.get(pid) ?? [];
      list.push(s);
      childrenByParent.set(pid, list);
    } else {
      roots.push(s);
    }
  }

  roots.sort((a, b) => Date.parse(b.lastEventAt) - Date.parse(a.lastEventAt));
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  }

  const rows: RunTreeRow[] = [];
  const visited = new Set<string>();

  function visit(session: SessionSummary, depth: number, rootId: string) {
    if (visited.has(session.sessionId)) return;
    visited.add(session.sessionId);
    const kids = childrenByParent.get(session.sessionId) ?? [];
    rows.push({
      session,
      depth,
      parentSessionId:
        session.parentSessionId && byId.has(session.parentSessionId)
          ? session.parentSessionId
          : null,
      treeRootId: rootId,
      childCount: kids.length,
    });
    for (const child of kids) {
      visit(child, Math.min(depth + 1, 6), rootId);
    }
  }

  for (const root of roots) {
    visit(root, 0, root.sessionId);
  }
  for (const s of sessions) {
    if (!visited.has(s.sessionId)) {
      visit(s, 0, s.sessionId);
    }
  }
  return rows;
}

/**
 * Collect the complete swarm tree session IDs around one focused session
 * (walking up to root, then DFS through children, plus any spawnedSessionIds
 * declared on an already-loaded ReplaySession).
 */
export function collectSwarmSessionIds(
  focusedSessionId: string,
  sessions: SessionSummary[],
  loadedReplay?: ReplaySession | null,
): string[] {
  const byId = new Map<string, SessionSummary>();
  for (const s of sessions) byId.set(s.sessionId, s);

  const childrenByParent = new Map<string, string[]>();
  for (const s of sessions) {
    if (s.parentSessionId && byId.has(s.parentSessionId)) {
      const list = childrenByParent.get(s.parentSessionId) ?? [];
      list.push(s.sessionId);
      childrenByParent.set(s.parentSessionId, list);
    }
  }

  if (loadedReplay?.spawnedSessionIds?.length) {
    const existing = childrenByParent.get(loadedReplay.sessionId) ?? [];
    for (const childId of loadedReplay.spawnedSessionIds) {
      if (!existing.includes(childId)) existing.push(childId);
    }
    childrenByParent.set(loadedReplay.sessionId, existing);
  }

  // Walk up to root
  let rootId = focusedSessionId;
  const seenUp = new Set<string>([rootId]);
  while (true) {
    const current = byId.get(rootId);
    const parentId =
      current?.parentSessionId ??
      (rootId === loadedReplay?.sessionId ? loadedReplay.parentSessionId ?? undefined : undefined);
    if (!parentId || seenUp.has(parentId) || !byId.has(parentId)) break;
    seenUp.add(parentId);
    rootId = parentId;
  }

  const ordered: string[] = [];
  const visited = new Set<string>();
  function dfs(id: string) {
    if (visited.has(id) || ordered.length >= REPLAY_SESSION_REQUEST_MAX) return;
    visited.add(id);
    ordered.push(id);
    const kids = childrenByParent.get(id) ?? [];
    kids.sort((a, b) => {
      const sa = byId.get(a);
      const sb = byId.get(b);
      return Date.parse(sa?.startedAt ?? '') - Date.parse(sb?.startedAt ?? '');
    });
    for (const childId of kids) dfs(childId);
  }

  dfs(rootId);
  if (!visited.has(focusedSessionId)) {
    ordered.unshift(focusedSessionId);
  }
  return ordered.slice(0, REPLAY_SESSION_REQUEST_MAX);
}

/**
 * Honest fixed-ceiling idle threshold so long multi-hour runs never inflate
 * single tool calls to 10-59 minutes.
 */
function idleThresholdForSpan(totalSpanMs: number): number {
  if (totalSpanMs >= 3_600_000) return 120_000; // 2m on multi-hour runs
  if (totalSpanMs >= 600_000) return 75_000; // 1m 15s on 10m-60m runs
  return 25_000; // 25s on short runs
}

/**
 * Cap duration attributed to a single moment immediately preceding a long idle gap.
 */
function preIdleCallCapMs(waitGapThresholdMs: number): number {
  return Math.min(15_000, Math.round(waitGapThresholdMs * 0.2));
}

/**
 * Coalesce high-density runs (> 140 spans on one track) into crisp work-burst
 * spans without ever hiding errored, retry, verify, prompt, or waiting spans.
 */
function coalesceDenseSpans(spans: WaterfallSpan[], totalSpanMs: number): WaterfallSpan[] {
  const nonGapCount = spans.filter((s) => s.source === 'moment').length;
  if (nonGapCount <= 140) return spans;

  const mergeGapMs = Math.max(4_000, Math.min(20_000, Math.round(totalSpanMs * 0.0012)));
  const maxBurstDurMs = Math.max(45_000, Math.min(180_000, Math.round(totalSpanMs * 0.012)));
  const result: WaterfallSpan[] = [];

  for (const sp of spans) {
    const prev = result[result.length - 1];
    const canMerge =
      prev &&
      prev.source === 'moment' &&
      sp.source === 'moment' &&
      prev.kind === sp.kind &&
      (prev.kind === 'tool' || prev.kind === 'edit') &&
      !prev.errored &&
      !sp.errored &&
      !prev.isRetry &&
      !sp.isRetry &&
      sp.startMs - prev.endMs <= mergeGapMs &&
      sp.endMs - prev.startMs <= maxBurstDurMs;

    if (canMerge) {
      const nextCount = (prev.toolCallCount ?? 1) + (sp.toolCallCount ?? 1);
      const nextCost =
        prev.costUsd != null || sp.costUsd != null
          ? (prev.costUsd ?? 0) + (sp.costUsd ?? 0)
          : undefined;
      const baseTool = prev.toolName ?? prev.label;
      prev.endMs = Math.max(prev.endMs, sp.endMs);
      prev.durationMs = Math.max(0, prev.endMs - prev.startMs);
      prev.toolCallCount = nextCount;
      prev.costUsd = nextCost;
      prev.costMeasured = prev.costMeasured || sp.costMeasured;
      prev.label = `${baseTool} (${nextCount} calls)`;
    } else {
      result.push({ ...sp, toolCallCount: sp.toolCallCount ?? (sp.source === 'moment' ? 1 : undefined) });
    }
  }
  return result;
}

function buildSpansForLane(
  lane: SessionLane,
  offsetMs: number,
  trackStartMs: number,
  trackEndMs: number,
  totalSpanMs: number,
  agentColorVar: string,
): {
  spans: WaterfallSpan[];
  rawMomentSpans: WaterfallSpan[];
  errorCount: number;
  retryCount: number;
} {
  const replay = lane.replay;
  const agent = replay?.agent ?? lane.session?.agent ?? 'unknown';
  const sessionStartWall = Date.parse(replay?.startedAt ?? lane.session?.startedAt ?? '');
  const waitGapThresholdMs = idleThresholdForSpan(totalSpanMs);
  const preIdleCap = preIdleCallCapMs(waitGapThresholdMs);
  const rawSpans: WaterfallSpan[] = [];
  let errorCount = 0;
  let retryCount = 0;

  if (replay && replay.moments.length > 0 && Number.isFinite(sessionStartWall)) {
    const sorted = [...replay.moments].sort(
      (a, b) => a.seq - b.seq || Date.parse(a.at) - Date.parse(b.at),
    );
    let prevEndMs = trackStartMs;
    let prevToolName: string | undefined;
    let prevErrored = false;

    for (let i = 0; i < sorted.length; i++) {
      const moment = sorted[i]!;
      const atWall = Date.parse(moment.at);
      if (!Number.isFinite(atWall)) continue;
      const startMs = Math.max(trackStartMs, offsetMs + Math.max(0, atWall - sessionStartWall));
      const next = sorted[i + 1];
      const nextWall = next ? Date.parse(next.at) : NaN;
      const nextStartMs = Number.isFinite(nextWall)
        ? offsetMs + Math.max(0, nextWall - sessionStartWall)
        : trackEndMs;

      // Insert a hatched waiting gap when there is a real pause before this moment
      if (startMs - prevEndMs >= waitGapThresholdMs) {
        const gapDuration = startMs - prevEndMs;
        rawSpans.push({
          id: `${lane.sessionId}-gap-${i}`,
          sessionId: lane.sessionId,
          agent,
          agentColorVar,
          kind: 'waiting',
          fill: 'hatched',
          source: 'gap',
          label: 'Idle / waiting',
          at: new Date(sessionStartWall + Math.max(0, prevEndMs - offsetMs)).toISOString(),
          startMs: prevEndMs,
          endMs: startMs,
          durationMs: gapDuration,
          errored: false,
          isSlowest: false,
          isRetry: false,
        });
      }

      const kind = classifyToolSpanKind(moment);
      const rawDur = Math.max(0, nextStartMs - startMs);
      // Honest active duration: never fabricate 10-59m spans across idle pauses.
      let activeDur: number;
      if (kind === 'waiting') {
        activeDur = Math.max(1_000, rawDur);
      } else if (rawDur >= waitGapThresholdMs) {
        activeDur = preIdleCap;
      } else {
        activeDur = Math.max(250, rawDur);
      }
      const endMs = Math.min(Math.max(trackEndMs, startMs + 250), startMs + activeDur);
      const errored = moment.errored === true || moment.verificationPassed === false;
      const isRetry =
        moment.kind === 'tool.call' &&
        Boolean(moment.toolName) &&
        prevToolName === moment.toolName &&
        prevErrored;

      if (errored) errorCount += 1;
      if (isRetry) retryCount += 1;

      const label =
        moment.kind === 'session.compact'
          ? moment.compactTrigger
            ? `Context compacted (${moment.compactTrigger})`
            : 'Context compacted'
          : moment.kind === 'session.notification'
            ? moment.notificationType === 'permission_prompt'
              ? 'Waiting on input'
              : moment.notificationType ?? 'Notification'
            : moment.kind === 'session.prompt'
              ? 'Human steering prompt'
              : moment.verificationKind
                ? `Verify (${moment.verificationKind})`
                : moment.toolName ?? 'Tool call';

      const measuredDurationMs =
        typeof moment.durationMs === 'number' && moment.durationMs > 0
          ? moment.durationMs
          : undefined;

      rawSpans.push({
        id: `${lane.sessionId}-m-${moment.seq}-${i}`,
        sessionId: lane.sessionId,
        agent,
        agentColorVar,
        kind,
        fill: fillForSpanKind(kind),
        source: 'moment',
        label,
        at: moment.at,
        startMs,
        endMs,
        durationMs: measuredDurationMs ?? Math.max(0, endMs - startMs),
        measuredDurationMs,
        compactTrigger: moment.compactTrigger,
        errored,
        isSlowest: false,
        isRetry,
        toolName: moment.toolName,
        toolCallCount: 1,
        costUsd: moment.costUsd,
        costMeasured: moment.costMeasured,
        verificationKind: moment.verificationKind,
        verificationPassed: moment.verificationPassed,
        fileCategory: moment.fileCategory,
        fileLanguage: moment.fileLanguage,
        undoKind: moment.undoKind,
        notificationType: moment.notificationType,
      });

      prevEndMs = Math.max(prevEndMs, endMs);
      if (moment.kind === 'tool.call') {
        prevToolName = moment.toolName;
        prevErrored = errored;
      }
    }

    // Trailing idle tail if the last moment ended well before trackEndMs
    if (trackEndMs - prevEndMs >= waitGapThresholdMs) {
      rawSpans.push({
        id: `${lane.sessionId}-gap-tail`,
        sessionId: lane.sessionId,
        agent,
        agentColorVar,
        kind: 'waiting',
        fill: 'hatched',
        source: 'gap',
        label: 'Idle / waiting',
        at: new Date(sessionStartWall + Math.max(0, prevEndMs - offsetMs)).toISOString(),
        startMs: prevEndMs,
        endMs: trackEndMs,
        durationMs: trackEndMs - prevEndMs,
        errored: false,
        isSlowest: false,
        isRetry: false,
      });
    }
  } else if (replay && replay.activity.length > 0 && Number.isFinite(sessionStartWall)) {
    for (let i = 0; i < replay.activity.length; i++) {
      const bucket = replay.activity[i]!;
      const atWall = Date.parse(bucket.at);
      if (!Number.isFinite(atWall)) continue;
      const startMs = offsetMs + Math.max(0, atWall - sessionStartWall);
      const endMs = startMs + Math.max(1_000, bucket.bucketMs);
      const active = bucket.toolCallCount > 0 || bucket.costUsd > 0 || bucket.tokensTotal > 0;
      const kind: SpanKind = active ? (bucket.costUsd > 0 ? 'edit' : 'tool') : 'waiting';
      rawSpans.push({
        id: `${lane.sessionId}-b-${i}`,
        sessionId: lane.sessionId,
        agent,
        agentColorVar,
        kind,
        fill: fillForSpanKind(kind),
        source: active ? 'activity' : 'gap',
        label: active ? `${bucket.toolCallCount} tool calls` : 'Idle window',
        at: bucket.at,
        startMs,
        endMs,
        durationMs: bucket.bucketMs,
        errored: false,
        isSlowest: false,
        isRetry: false,
        costUsd: bucket.costUsd,
        costMeasured: replay.totals.measured?.costUsd ?? bucket.costUsd > 0,
        tokensTotal: bucket.tokensTotal,
        toolCallCount: bucket.toolCallCount,
      });
    }
  } else {
    rawSpans.push({
      id: `${lane.sessionId}-life`,
      sessionId: lane.sessionId,
      agent,
      agentColorVar,
      kind: 'tool',
      fill: 'translucent',
      source: 'lifecycle',
      label: lane.isLoading ? 'Loading trace...' : 'Session span',
      at: replay?.startedAt ?? lane.session?.startedAt ?? new Date().toISOString(),
      startMs: trackStartMs,
      endMs: Math.max(trackStartMs + 1_000, trackEndMs),
      durationMs: Math.max(0, trackEndMs - trackStartMs),
      errored: false,
      isSlowest: false,
      isRetry: false,
    });
  }

  const spans = coalesceDenseSpans(rawSpans, totalSpanMs);
  return { spans, rawMomentSpans: rawSpans, errorCount, retryCount };
}

function markerTone(kind: Keyframe['kind']): WaterfallMarker['tone'] {
  if (kind === 'first-error' || kind === 'verification-failed') return 'error';
  if (kind === 'peak-burn' || kind === 'session-compact') return 'warn';
  if (kind === 'biggest-commit') return 'ok';
  return 'neutral';
}

/**
 * Piecewise-linear active-time compressor. Detects swarm-wide pauses where zero
 * tracks have active non-waiting work and folds each idle break into a compact
 * visual cut band so active bursts & short child subagents remain legible.
 */
export function buildCompressedTimeline(
  tracks: WaterfallTrack[],
  totalSpanMs: number,
): CompressedTimeline {
  const linearMsToPct = (ms: number) => (totalSpanMs <= 0 ? 0 : (ms / totalSpanMs) * 100);
  const linearPctToMs = (pct: number) => (pct / 100) * totalSpanMs;

  const fallback: CompressedTimeline = {
    gaps: [],
    activeDurationMs: totalSpanMs,
    idleDurationMs: 0,
    hasSignificantIdle: false,
    msToPct: linearMsToPct,
    pctToMs: linearPctToMs,
  };

  if (totalSpanMs < 180_000 || tracks.length === 0) return fallback;

  const hasDetailedSpans = tracks.some((t) =>
    t.spans.some((s) => s.source === 'moment' || s.source === 'activity'),
  );
  if (!hasDetailedSpans) return fallback;

  // Pad each active span slightly so closely spaced work bursts stay continuous
  const activePadMs = Math.max(15_000, Math.min(60_000, Math.round(totalSpanMs * 0.004)));
  const rawIntervals: Array<[number, number]> = [];
  for (const track of tracks) {
    for (const sp of track.spans) {
      if (sp.kind === 'waiting' || sp.source === 'lifecycle') continue;
      const a = Math.max(0, sp.startMs - activePadMs);
      const b = Math.min(totalSpanMs, sp.endMs + activePadMs);
      if (b > a) rawIntervals.push([a, b]);
    }
  }

  if (rawIntervals.length === 0) return fallback;

  rawIntervals.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of rawIntervals) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }

  const gapMinMs = Math.max(120_000, Math.round(totalSpanMs * 0.04));
  const candidateGaps: Array<{ startMs: number; endMs: number; durationMs: number }> = [];

  if (merged[0]![0] >= gapMinMs) {
    candidateGaps.push({ startMs: 0, endMs: merged[0]![0], durationMs: merged[0]![0] });
  }
  for (let i = 0; i < merged.length - 1; i++) {
    const startMs = merged[i]![1];
    const endMs = merged[i + 1]![0];
    if (endMs - startMs >= gapMinMs) {
      candidateGaps.push({ startMs, endMs, durationMs: endMs - startMs });
    }
  }
  const lastEnd = merged[merged.length - 1]![1];
  if (totalSpanMs - lastEnd >= gapMinMs) {
    candidateGaps.push({ startMs: lastEnd, endMs: totalSpanMs, durationMs: totalSpanMs - lastEnd });
  }

  if (candidateGaps.length === 0) return fallback;

  const idleDurationMs = candidateGaps.reduce((sum, g) => sum + g.durationMs, 0);
  const activeDurationMs = Math.max(1_000, totalSpanMs - idleDurationMs);
  // Only activate compression if at least 20% of the wall span is dead idle time
  if (idleDurationMs / totalSpanMs < 0.2) return fallback;

  // Allocate fixed cut width per idle gap (at most 18% total across all gaps)
  const cutWidthPct = Math.min(2.6, 18 / candidateGaps.length);
  const totalCutPct = cutWidthPct * candidateGaps.length;
  const activeBudgetPct = 100 - totalCutPct;

  type Segment = {
    startMs: number;
    endMs: number;
    xStartPct: number;
    xEndPct: number;
    isGap: boolean;
  };
  const segments: Segment[] = [];
  const gaps: CompressedIdleGap[] = [];

  let cursorMs = 0;
  let cursorPct = 0;

  for (let i = 0; i < candidateGaps.length; i++) {
    const g = candidateGaps[i]!;
    if (g.startMs > cursorMs) {
      const segDur = g.startMs - cursorMs;
      const segPct = (segDur / activeDurationMs) * activeBudgetPct;
      segments.push({
        startMs: cursorMs,
        endMs: g.startMs,
        xStartPct: cursorPct,
        xEndPct: cursorPct + segPct,
        isGap: false,
      });
      cursorPct += segPct;
    }
    const gapEndPct = cursorPct + cutWidthPct;
    segments.push({
      startMs: g.startMs,
      endMs: g.endMs,
      xStartPct: cursorPct,
      xEndPct: gapEndPct,
      isGap: true,
    });
    gaps.push({
      id: `idle-gap-${i}`,
      startMs: g.startMs,
      endMs: g.endMs,
      durationMs: g.durationMs,
      xStartPct: cursorPct,
      xEndPct: gapEndPct,
    });
    cursorPct = gapEndPct;
    cursorMs = g.endMs;
  }

  if (cursorMs < totalSpanMs) {
    segments.push({
      startMs: cursorMs,
      endMs: totalSpanMs,
      xStartPct: cursorPct,
      xEndPct: 100,
      isGap: false,
    });
  } else if (segments.length > 0) {
    segments[segments.length - 1]!.xEndPct = 100;
    if (gaps.length > 0 && segments[segments.length - 1]!.isGap) {
      gaps[gaps.length - 1]!.xEndPct = 100;
    }
  }

  const msToPct = (ms: number): number => {
    const clamped = Math.max(0, Math.min(totalSpanMs, ms));
    for (const seg of segments) {
      if (clamped <= seg.endMs || seg === segments[segments.length - 1]) {
        const span = seg.endMs - seg.startMs;
        if (span <= 0) return seg.xStartPct;
        const t = Math.max(0, Math.min(1, (clamped - seg.startMs) / span));
        return seg.xStartPct + t * (seg.xEndPct - seg.xStartPct);
      }
    }
    return 100;
  };

  const pctToMs = (pct: number): number => {
    const clamped = Math.max(0, Math.min(100, pct));
    for (const seg of segments) {
      if (clamped <= seg.xEndPct || seg === segments[segments.length - 1]) {
        const spanPct = seg.xEndPct - seg.xStartPct;
        if (spanPct <= 0) return seg.startMs;
        const t = Math.max(0, Math.min(1, (clamped - seg.xStartPct) / spanPct));
        return seg.startMs + t * (seg.endMs - seg.startMs);
      }
    }
    return totalSpanMs;
  };

  return {
    gaps,
    activeDurationMs,
    idleDurationMs,
    hasSignificantIdle: true,
    msToPct,
    pctToMs,
  };
}

function buildMinimapBuckets(
  lanes: SessionLane[],
  tracks: WaterfallTrack[],
  timeline: ReplayTimeline,
  totalSpanMs: number,
): MinimapBucket[] {
  const count = MINIMAP_BUCKET_COUNT;
  const bucketWidth = Math.max(1, totalSpanMs / count);
  const buckets: MinimapBucket[] = Array.from({ length: count }, (_, idx) => {
    const startMs = idx * bucketWidth;
    const endMs = (idx + 1) * bucketWidth;
    return {
      startMs,
      endMs,
      midMs: (startMs + endMs) / 2,
      intensity: 0,
      toolCalls: 0,
      errorCount: 0,
      activeTracks: 0,
    };
  });

  // Track concurrency per bucket
  for (const track of tracks) {
    const first = Math.max(0, Math.min(count - 1, Math.floor(track.startMs / bucketWidth)));
    const last = Math.max(0, Math.min(count - 1, Math.floor(track.endMs / bucketWidth)));
    for (let idx = first; idx <= last; idx++) {
      buckets[idx]!.activeTracks += 1;
    }
    for (const sp of track.spans) {
      if (sp.kind === 'waiting' || sp.source === 'lifecycle') continue;
      const bStart = Math.max(0, Math.min(count - 1, Math.floor(sp.startMs / bucketWidth)));
      const bEnd = Math.max(bStart, Math.min(count - 1, Math.floor(sp.endMs / bucketWidth)));
      const calls = sp.toolCallCount ?? 1;
      const spread = Math.max(1, bEnd - bStart + 1);
      for (let idx = bStart; idx <= bEnd; idx++) {
        buckets[idx]!.toolCalls += calls / spread;
      }
      if (sp.errored) {
        buckets[bStart]!.errorCount += 1;
      }
    }
  }

  // Enrich with replay.activity[] buckets when tracks have sparse moments
  for (const lane of lanes) {
    const replay = lane.replay;
    if (!replay || replay.activity.length === 0) continue;
    const sessionStartWall = Date.parse(replay.startedAt);
    if (!Number.isFinite(sessionStartWall)) continue;
    const offsetMs = sessionOffsetMs(timeline, lane.sessionId);
    for (const ab of replay.activity) {
      const atWall = Date.parse(ab.at);
      if (!Number.isFinite(atWall)) continue;
      const sMs = offsetMs + Math.max(0, atWall - sessionStartWall);
      const idx = Math.max(0, Math.min(count - 1, Math.floor(sMs / bucketWidth)));
      if (ab.toolCallCount > 0) {
        buckets[idx]!.toolCalls = Math.max(buckets[idx]!.toolCalls, ab.toolCallCount);
      }
    }
  }

  let maxCalls = 0;
  for (const b of buckets) {
    if (b.toolCalls > maxCalls) maxCalls = b.toolCalls;
  }
  if (maxCalls > 0) {
    for (const b of buckets) {
      // Square-root easing keeps modest tool bursts visible alongside giant spikes
      b.intensity = Math.min(1, Math.sqrt(b.toolCalls / maxCalls));
    }
  }

  return buckets;
}

function buildBreakdowns(lanes: SessionLane[]): {
  toolBreakdown: BreakdownBucket[];
  fileBreakdown: BreakdownBucket[];
} {
  const toolCounts = new Map<string, number>();
  const fileCounts = new Map<string, number>();

  for (const lane of lanes) {
    const moments = lane.replay?.moments;
    if (!moments) continue;
    for (const m of moments) {
      if (m.toolName) {
        toolCounts.set(m.toolName, (toolCounts.get(m.toolName) ?? 0) + 1);
      }
      const fileKey = m.fileLanguage || m.fileCategory;
      if (fileKey) {
        fileCounts.set(fileKey, (fileCounts.get(fileKey) ?? 0) + 1);
      }
    }
  }

  const toRanked = (map: Map<string, number>): BreakdownBucket[] =>
    [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([key, count]) => ({
        key,
        label: key,
        count,
      }));

  return {
    toolBreakdown: toRanked(toolCounts),
    fileBreakdown: toRanked(fileCounts),
  };
}

export function buildWaterfallModel(lanes: SessionLane[]): WaterfallModel {
  const timeline = buildReplayTimeline(lanes);
  const totalSpanMs = Math.max(1_000, timeline.spanMs);
  const trackIndexById = new Map<string, number>();
  lanes.forEach((lane, index) => trackIndexById.set(lane.sessionId, index));

  const tracks: WaterfallTrack[] = [];
  const edges: WaterfallBranchEdge[] = [];
  const events: WaterfallEventRow[] = [];
  let totalSpans = 0;
  let totalErrors = 0;
  let totalRetries = 0;

  for (let i = 0; i < lanes.length; i++) {
    const lane = lanes[i]!;
    const replay = lane.replay;
    const session = lane.session;
    const agent = replay?.agent ?? session?.agent ?? 'unknown';
    const agentDisplay = getAgentDisplay(agent);
    const parentSessionId = replay?.parentSessionId ?? session?.parentSessionId ?? null;
    const parentTrackIndex =
      parentSessionId && trackIndexById.has(parentSessionId)
        ? (trackIndexById.get(parentSessionId) ?? null)
        : null;
    const depth =
      session?.depth ??
      (parentTrackIndex != null ? (tracks[parentTrackIndex]?.depth ?? 0) + 1 : 0);

    const spanBounds = timeline.sessionSpans.get(lane.sessionId);
    const offsetMs = sessionOffsetMs(timeline, lane.sessionId);
    const startMs = spanBounds?.startMs ?? offsetMs;
    const endMs = spanBounds?.endMs ?? startMs;
    const sessionStartWall = Date.parse(replay?.startedAt ?? session?.startedAt ?? '');

    const { spans, rawMomentSpans, errorCount, retryCount } = buildSpansForLane(
      lane,
      offsetMs,
      startMs,
      endMs,
      totalSpanMs,
      agentDisplay.colorVar,
    );

    totalSpans += spans.length;
    totalErrors += errorCount;
    totalRetries += retryCount;

    // Deduplicate keyframes (avoid repeated "Session started" entries)
    const markers: WaterfallMarker[] = [];
    const seenStart = new Set<string>();
    for (let k = 0; k < (replay?.keyframes.length ?? 0); k++) {
      const kf = replay!.keyframes[k]!;
      if (kf.kind === 'session-start') {
        const key = `${lane.sessionId}:start`;
        if (seenStart.has(key)) continue;
        seenStart.add(key);
      }
      const wall = Date.parse(kf.at);
      const elapsedMs =
        Number.isFinite(wall) && Number.isFinite(sessionStartWall)
          ? offsetMs + Math.max(0, wall - sessionStartWall)
          : startMs;
      const tone = markerTone(kf.kind);
      markers.push({
        id: `${lane.sessionId}-kf-${kf.kind}-${kf.seq}-${k}`,
        sessionId: lane.sessionId,
        at: kf.at,
        elapsedMs,
        kind: kf.kind,
        label: kf.label,
        detail: kf.detail ?? null,
        tone,
      });

      events.push({
        id: `${lane.sessionId}-ev-kf-${kf.seq}-${k}`,
        sessionId: lane.sessionId,
        agent,
        agentLabel: agentDisplay.label,
        agentColorVar: agentDisplay.colorVar,
        at: kf.at,
        elapsedMs,
        kind: 'keyframe',
        tone,
        title: kf.label,
        detail: kf.detail ?? null,
        spanId: null,
      });
    }

    // Build full-fidelity event rows from uncoalesced spans so Trace stream never drops events
    const spanIdSet = new Set(spans.map((s) => s.id));
    for (const sp of rawMomentSpans) {
      if (sp.source === 'gap' || sp.source === 'lifecycle') continue;
      events.push({
        id: `${sp.id}-ev`,
        sessionId: lane.sessionId,
        agent,
        agentLabel: agentDisplay.label,
        agentColorVar: agentDisplay.colorVar,
        at: sp.at,
        elapsedMs: sp.startMs,
        kind: sp.kind,
        tone: sp.errored ? 'error' : sp.kind === 'verify' ? 'ok' : 'neutral',
        title: sp.label,
        detail: [
          sp.measuredDurationMs != null
            ? sp.measuredDurationMs >= 1_000
              ? `exec ${(sp.measuredDurationMs / 1_000).toFixed(1)}s`
              : `exec ${Math.round(sp.measuredDurationMs)}ms`
            : null,
          sp.fileCategory ? `file: ${sp.fileCategory}` : null,
          sp.fileLanguage ? sp.fileLanguage : null,
          sp.undoKind ? `undo: ${sp.undoKind}` : null,
          sp.errored ? 'failed' : null,
        ]
          .filter(Boolean)
          .join(', ') || null,
        spanId: spanIdSet.has(sp.id) ? sp.id : null,
      });
    }

    const integrity = replay?.integrity ?? null;
    const totalCostUsd =
      session?.costUsd !== undefined
        ? session.costUsd
        : replay?.totals.measured?.costUsd === false
          ? null
          : (replay?.totals.costUsd ?? null);

    tracks.push({
      sessionId: lane.sessionId,
      parentSessionId,
      parentTrackIndex,
      depth,
      agent,
      agentLabel: agentDisplay.label,
      agentColorVar: agentDisplay.colorVar,
      project: session?.project || session?.repoId || lane.sessionId,
      repoId: session?.repoId || session?.project || lane.sessionId,
      status: session?.status ?? (replay?.endedAt ? 'ended' : 'active'),
      startedAt: replay?.startedAt ?? session?.startedAt ?? '',
      startMs,
      endMs,
      durationMs: Math.max(0, endMs - startMs),
      spans,
      markers,
      slowestSpanId: null,
      errorCount,
      retryCount,
      totalCostUsd,
      toolCallCount: replay?.totals.toolCallCount ?? session?.toolCallCount ?? 0,
      tokensTotal: replay?.totals.tokensTotal ?? session?.tokens.total ?? 0,
      integrity,
      hasHygieneWarning: hasNonZeroHygiene(integrity),
      isLoading: lane.isLoading ?? false,
      error: lane.error ?? null,
    });

    if (parentTrackIndex != null) {
      edges.push({
        id: `${parentSessionId}->${lane.sessionId}`,
        fromTrackIndex: parentTrackIndex,
        toTrackIndex: i,
        atMs: startMs,
        agentColorVar: agentDisplay.colorVar,
        childSessionId: lane.sessionId,
      });
    }
  }

  // Tag ONLY the single longest active span globally across the swarm (not 32x per track)
  let globalBest: { span: WaterfallSpan; track: WaterfallTrack } | null = null;
  let activeSpanCount = 0;
  for (const track of tracks) {
    for (const sp of track.spans) {
      if (sp.kind === 'waiting' || sp.source === 'lifecycle') continue;
      activeSpanCount += 1;
      if (!globalBest || sp.durationMs > globalBest.span.durationMs) {
        globalBest = { span: sp, track };
      }
    }
  }
  let globalSlowestSpanId: string | null = null;
  if (activeSpanCount >= 2 && globalBest && globalBest.span.durationMs > 0) {
    globalBest.span.isSlowest = true;
    globalBest.track.slowestSpanId = globalBest.span.id;
    globalSlowestSpanId = globalBest.span.id;
  }

  events.sort((a, b) => a.elapsedMs - b.elapsedMs);

  const compressed = buildCompressedTimeline(tracks, totalSpanMs);
  const minimapBuckets = buildMinimapBuckets(lanes, tracks, timeline, totalSpanMs);
  const { toolBreakdown, fileBreakdown } = buildBreakdowns(lanes);

  return {
    timeline,
    tracks,
    edges,
    totalSpanMs,
    totalSpans,
    totalErrors,
    totalRetries,
    globalSlowestSpanId,
    compressed,
    minimapBuckets,
    toolBreakdown,
    fileBreakdown,
    events,
  };
}
