import type {
  PeriodDelta,
  SessionHygieneFacts,
  SessionSummary,
} from '@seorak/types';
import type { Intervention, OverviewSnapshot, ProjectRollup } from '../../../lib/apiSchemas.js';
import type { StatTabDef } from '../../../components/StatTabs/StatTabs.js';
import type { AnnotatedStripSegment } from '../../../widgets/bodies/atoms/AnnotatedStrip.js';
import type { ContextMapTile, ContextTileTone } from '../../../components/viz/living/ContextMapGrid.js';
import {
  STRIP_TAIL_FILL,
  vizSeqColor,
} from '../../../widgets/bodies/atoms/shareStripRamp.js';
import { count } from '../../../lib/voice/index.js';
import { fmtCount, formatCost } from '../../../widgets/utils.js';

export const DETAIL_TABS = ['receipts', 'codebase', 'tools', 'machine'] as const;
export type DrillTab = (typeof DETAIL_TABS)[number];
export type CadenceMetric = 'sessions' | 'spend';

export const MAP_TONES: ReadonlyArray<ContextTileTone> = [
  'sky',
  'lavender',
  'emerald',
  'amber',
  'rose',
  'aqua',
];

export function cleanLabel(raw: string | null | undefined): string {
  const s = (raw ?? '').replace(/"+$/, '').trim();
  return s || 'Unknown file';
}

export function formatSecondsCompact(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

export function hygieneFlagCount(h: SessionHygieneFacts): number {
  return (
    h.testFilesDeleted +
    h.testCasesDeleted +
    h.skipsAdded +
    h.suppressionsAdded +
    h.editThrashFiles +
    (h.assertionsWeakened ?? 0) +
    (h.gateFilesModified ?? 0) +
    (h.emptyCatchesAdded ?? 0)
  );
}

export function hygieneFlagLabels(h: SessionHygieneFacts): string[] {
  const out: string[] = [];
  if (h.testFilesDeleted > 0) out.push(`${count(h.testFilesDeleted, 'test file')} deleted`);
  if (h.testCasesDeleted > 0) out.push(`${count(h.testCasesDeleted, 'test case')} deleted`);
  if (h.skipsAdded > 0) out.push(`${count(h.skipsAdded, 'skip')} added`);
  if (h.suppressionsAdded > 0) out.push(`${count(h.suppressionsAdded, 'suppression')} added`);
  if (h.editThrashFiles > 0) out.push(count(h.editThrashFiles, 'thrash file'));
  if ((h.assertionsWeakened ?? 0) > 0) out.push(`${count(h.assertionsWeakened!, 'assertion')} weakened`);
  if ((h.gateFilesModified ?? 0) > 0) out.push(`${count(h.gateFilesModified!, 'gate file')} edited`);
  if ((h.emptyCatchesAdded ?? 0) > 0) out.push(count(h.emptyCatchesAdded!, 'empty catch', 'empty catches'));
  return out;
}

export function formatDeltaPct(delta: PeriodDelta | null | undefined): {
  text: string;
  tone: 'up' | 'down' | 'flat';
} | null {
  if (!delta || delta.previous == null || delta.previous === 0) return null;
  const pct = Math.round(((delta.current - delta.previous) / delta.previous) * 100);
  if (pct === 0) return { text: '0%', tone: 'flat' };
  return {
    text: `${pct > 0 ? '+' : ''}${pct}%`,
    tone: pct > 0 ? 'up' : 'down',
  };
}

export function orderLiveHierarchy(sessions: SessionSummary[]): Array<{
  session: SessionSummary;
  depth: number;
}> {
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  const children = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];

  for (const s of sessions) {
    const parentId = s.parentSessionId;
    if (parentId && byId.has(parentId) && parentId !== s.sessionId) {
      const bucket = children.get(parentId) ?? [];
      bucket.push(s);
      children.set(parentId, bucket);
    } else {
      roots.push(s);
    }
  }

  const out: Array<{ session: SessionSummary; depth: number }> = [];
  const visited = new Set<string>();
  const walk = (node: SessionSummary, depth: number) => {
    if (visited.has(node.sessionId)) return;
    visited.add(node.sessionId);
    out.push({ session: node, depth });
    const kids = children.get(node.sessionId) ?? [];
    for (const kid of kids) walk(kid, depth + 1);
  };
  for (const root of roots) walk(root, root.depth ?? 0);
  for (const s of sessions) {
    if (!visited.has(s.sessionId)) walk(s, s.depth ?? 0);
  }
  return out;
}

export function primarySurvivalRate(overview: OverviewSnapshot): {
  rate: number | null;
  caption: string;
} {
  const ls = overview.outcomes.lineSurvival;
  if (!ls || ls.rate == null) {
    return { rate: null, caption: 'Awaiting matured commits' };
  }
  return {
    rate: ls.rate,
    caption: `${fmtCount(ls.linesSurviving)} of ${fmtCount(ls.linesAuthored)} lines (${fmtCount(ls.sessionsRated)} runs)`,
  };
}

export function buildToolStripSegments(
  byTool: OverviewSnapshot['tools']['byTool'],
): AnnotatedStripSegment[] {
  if (byTool.length === 0) return [];
  const head = byTool.slice(0, 4);
  const tail = byTool.slice(4);
  const segs: AnnotatedStripSegment[] = head.map((t, idx) => ({
    key: t.tool,
    label: t.tool,
    value: t.calls,
    color: vizSeqColor(idx),
  }));
  if (tail.length > 0) {
    segs.push({
      key: '__other_tools__',
      label: `+${tail.length} more`,
      value: tail.reduce((s, t) => s + t.calls, 0),
      color: STRIP_TAIL_FILL,
    });
  }
  return segs;
}

export function buildWorkMapTiles(
  repoId: string | null,
  activeProjects: ProjectRollup[],
  byTool: OverviewSnapshot['tools']['byTool'],
  onNavigateProject: (projectRepoId: string) => void,
): ContextMapTile[] {
  if (!repoId) {
    const withRuns = activeProjects
      .filter((p) => p.sessions > 0)
      .sort((a, b) => b.sessions - a.sessions);
    if (withRuns.length < 2) return [];
    const head = withRuns.slice(0, 7);
    const tail = withRuns.slice(7);
    const tiles: ContextMapTile[] = head.map((p, idx) => ({
      id: p.repoId,
      label: p.project,
      value: p.sessions,
      valueText: count(p.sessions, 'run'),
      sublabel: p.costUsd != null && p.costUsd > 0 ? formatCost(p.costUsd) : undefined,
      tone: MAP_TONES[idx % MAP_TONES.length]!,
      live: p.activeSessions > 0,
      onClick: () => onNavigateProject(p.repoId),
    }));
    if (tail.length > 0) {
      const tailSessions = tail.reduce((s, p) => s + p.sessions, 0);
      tiles.push({
        id: '__other_projects__',
        label: `+${count(tail.length, 'other repo')}`,
        value: tailSessions,
        valueText: count(tailSessions, 'run'),
        tone: 'hatched',
      });
    }
    return tiles;
  }

  const tools = byTool.filter((t) => t.calls > 0);
  if (tools.length < 2) return [];
  const head = tools.slice(0, 6);
  const tail = tools.slice(6);
  const tiles: ContextMapTile[] = head.map((t, idx) => ({
    id: `tool-${t.tool}`,
    label: t.tool,
    value: t.calls,
    valueText: `${fmtCount(t.calls)} calls`,
    tone: MAP_TONES[idx % MAP_TONES.length]!,
  }));
  if (tail.length > 0) {
    const tailCalls = tail.reduce((s, t) => s + t.calls, 0);
    tiles.push({
      id: '__other_tools_map__',
      label: `+${tail.length} more tools`,
      value: tailCalls,
      valueText: `${fmtCount(tailCalls)} calls`,
      tone: 'hatched',
    });
  }
  return tiles;
}

export interface GroupedIntervention {
  label: string;
  count: number;
  latestAt: string;
  latest: Intervention;
}

export function selectPrimaryAlert(sortedInterventions: Intervention[]): Intervention | null {
  if (sortedInterventions.length === 0) return null;
  const memoryAlert = sortedInterventions.find((item) => item.kind === 'machine_memory');
  if (memoryAlert) return memoryAlert;
  return sortedInterventions.find((item) => !item.held) ?? sortedInterventions[0] ?? null;
}

export function groupInterventions(sortedInterventions: Intervention[]): GroupedIntervention[] {
  const counts = new Map<string, GroupedIntervention>();
  for (const item of sortedInterventions) {
    const prev = counts.get(item.signalLabel);
    if (prev) {
      prev.count += 1;
    } else {
      counts.set(item.signalLabel, {
        label: item.signalLabel,
        count: 1,
        latestAt: item.triggeredAt,
        latest: item,
      });
    }
  }
  return [...counts.values()].slice(0, 5);
}

export function buildDetailTabs(
  receiptCount: number,
  fileCount: number,
  toolCount: number,
  machineCount: number,
): ReadonlyArray<StatTabDef<DrillTab>> {
  return [
    {
      id: 'receipts',
      label: 'Receipts',
      value: 'Receipts',
      delta: receiptCount > 0 ? { text: fmtCount(receiptCount) } : undefined,
    },
    {
      id: 'codebase',
      label: 'Codebase',
      value: 'Codebase',
      delta: fileCount > 0 ? { text: fmtCount(fileCount) } : undefined,
    },
    {
      id: 'tools',
      label: 'Tools and Models',
      value: 'Tools and Models',
      delta: toolCount > 0 ? { text: fmtCount(toolCount) } : undefined,
    },
    {
      id: 'machine',
      label: 'Machine Load',
      value: 'Machine Load',
      delta: machineCount > 0 ? { text: fmtCount(machineCount) } : undefined,
    },
  ];
}
