import type { IntegrityReadingSnapshot, SessionIntegrityRow } from '@seorak/types';

import type { AgentRollup } from '../../../lib/apiSchemas.js';
import { formatAgentLabel } from '../../../lib/agentLabels.js';
import { count, fmtCount } from '../../../lib/voice/index.js';

import { blank, text, type MatrixRow } from './cells.js';
import { rankAgents } from './metrics.js';
import { mark, note, t, type AgentsNarrativeSegment, type AgentsNote } from './notes.js';

export interface RescueHandoffSummary {
  sessionId: string;
  repoId: string;
  project: string;
  rescuerAgent: string;
  rescuedFromAgent: string;
  rescuedFilesCount: number;
}

export interface AgentsVerificationYield {
  hasData: boolean;
  agents: Array<{ id: string; label: string }>;
  rows: MatrixRow[];
  handoffs: RescueHandoffSummary[];
  disclosures: string[];
}

function filterReceipts(
  receipts: readonly SessionIntegrityRow[],
  scopedRepoIds?: ReadonlySet<string> | null,
): SessionIntegrityRow[] {
  if (!scopedRepoIds) return [...receipts];
  return receipts.filter((r) => scopedRepoIds.has(r.repoId));
}

export function buildAgentsVerificationYield(
  byAgent: AgentRollup[],
  integrity: IntegrityReadingSnapshot | undefined,
  scopedRepoIds?: ReadonlySet<string> | null,
): AgentsVerificationYield {
  if (!integrity || byAgent.length === 0) {
    return { hasData: false, agents: [], rows: [], handoffs: [], disclosures: [] };
  }

  const order = rankAgents(byAgent).map((a) => a.agent);
  const agents = order.map((id) => ({ id, label: formatAgentLabel(id) }));
  const receipts = filterReceipts(integrity.recentReceipts, scopedRepoIds);
  const isScoped = Boolean(scopedRepoIds);

  const anyReceipts = receipts.length > 0;
  const anyRescues = isScoped
    ? receipts.some((r) => r.rescuedFromAgent !== null)
    : integrity.rescues.totalCount > 0 || receipts.some((r) => r.rescuedFromAgent !== null);

  if (!anyReceipts && !anyRescues) {
    return { hasData: false, agents: [], rows: [], handoffs: [], disclosures: [] };
  }

  const rescueByAgent = new Map(integrity.rescues.byAgent.map((r) => [r.agent, r]));

  const rows: MatrixRow[] = [
    {
      id: 'clean-runs',
      label: 'Clean verified runs',
      hint: 'Recent evaluated sessions for this agent that passed a check with zero unverified edits afterward and zero diff-hygiene warnings.',
      cells: agents.map(({ id }) => {
        const mine = receipts.filter((r) => r.agent === id);
        if (mine.length === 0) return blank('no receipts yet');
        const clean = mine.filter((r) => r.receipt.status === 'clean').length;
        const pct = Math.round((clean / mine.length) * 100);
        return text(`${fmtCount(clean)} of ${fmtCount(mine.length)} (${pct}%)`);
      }),
    },
    {
      id: 'stale-runs',
      label: 'Edits after check',
      hint: 'Evaluated sessions where edit calls happened strictly after the last passing test, typecheck, build, or lint command.',
      cells: agents.map(({ id }) => {
        const mine = receipts.filter((r) => r.agent === id);
        if (mine.length === 0) return blank('no receipts yet');
        const staleRuns = mine.filter((r) => r.receipt.status === 'stale_verification');
        if (staleRuns.length === 0) return text('0 runs');
        const edits = staleRuns.reduce((s, r) => s + r.receipt.unverifiedEditsAfterCheck, 0);
        return text(`${count(staleRuns.length, 'run')} (${count(edits, 'edit')})`);
      }),
    },
    {
      id: 'rescues-performed',
      label: 'Rescues performed',
      hint: 'Runs where this agent modified and verified or shipped files touched shortly beforehand by an errored, reverted, or unverified run.',
      cells: agents.map(({ id }) => {
        if (!isScoped) {
          const rollup = rescueByAgent.get(id);
          if (!rollup || rollup.rescuesPerformed === 0) {
            return anyRescues ? text('0') : blank('none recorded');
          }
          return text(
            `${count(rollup.rescuesPerformed, 'run')} (${count(rollup.rescuedFiles, 'file')})`,
          );
        }
        const performed = receipts.filter(
          (r) => r.agent === id && r.rescuedFromAgent !== null,
        );
        if (performed.length === 0) return anyRescues ? text('0') : blank('none recorded');
        const files = performed.reduce((s, r) => s + r.rescuedFilesCount, 0);
        return text(`${count(performed.length, 'run')} (${count(files, 'file')})`);
      }),
    },
    {
      id: 'rescues-needed',
      label: 'Stabilized by follow-up',
      hint: 'Runs of this agent whose touched files were stabilized shortly after by another agent run in the same repository.',
      cells: agents.map(({ id }) => {
        if (!isScoped) {
          const rollup = rescueByAgent.get(id);
          if (!rollup || rollup.rescuesNeeded === 0) {
            return anyRescues ? text('0') : blank('none recorded');
          }
          return text(count(rollup.rescuesNeeded, 'run'));
        }
        const needed = receipts.filter((r) => r.rescuedFromAgent === id).length;
        if (needed === 0) return anyRescues ? text('0') : blank('none recorded');
        return text(count(needed, 'run'));
      }),
    },
  ];

  const handoffs: RescueHandoffSummary[] = receipts
    .filter((r): r is SessionIntegrityRow & { rescuedFromAgent: string } => Boolean(r.rescuedFromAgent))
    .slice(0, 6)
    .map((r) => ({
      sessionId: r.sessionId,
      repoId: r.repoId,
      project: r.project,
      rescuerAgent: r.agent,
      rescuedFromAgent: r.rescuedFromAgent,
      rescuedFilesCount: r.rescuedFilesCount,
    }));

  const disclosures: string[] = [];
  if (anyReceipts) {
    disclosures.push(
      `Receipt rates above cover the ${count(receipts.length, 'most recent evaluated session')} carried in the overview snapshot.`,
    );
  }
  if (anyRescues) {
    disclosures.push(
      'Cross-agent rescues record file-overlap stabilization order from local git and tool-call timestamps, never an intent judgment.',
    );
  }

  return { hasData: true, agents, rows, handoffs, disclosures };
}

export function buildRescueParagraph(
  integrity: IntegrityReadingSnapshot | undefined,
  scopedRepoIds?: ReadonlySet<string> | null,
): { segments: AgentsNarrativeSegment[]; note: AgentsNote } | null {
  if (!integrity) return null;
  const receipts = filterReceipts(integrity.recentReceipts, scopedRepoIds);
  const rescueRows = receipts.filter(
    (r): r is SessionIntegrityRow & { rescuedFromAgent: string } => Boolean(r.rescuedFromAgent),
  );
  const isScoped = Boolean(scopedRepoIds);
  const totalRescues = isScoped ? rescueRows.length : integrity.rescues.totalCount;

  if (totalRescues <= 0) return null;

  const topRescuer = !isScoped
    ? [...integrity.rescues.byAgent].sort(
        (a, b) => b.rescuesPerformed - a.rescuesPerformed || b.rescuedFiles - a.rescuedFiles,
      )[0]
    : null;

  const citations: string[] = !isScoped
    ? integrity.rescues.byAgent
        .filter((r) => r.rescuesPerformed > 0 || r.rescuesNeeded > 0)
        .map(
          (r) =>
            `${formatAgentLabel(r.agent)}: ${count(r.rescuesPerformed, 'rescue')} performed (${count(r.rescuedFiles, 'file')}), ${count(r.rescuesNeeded, 'run')} stabilized later`,
        )
    : rescueRows.map(
        (r) =>
          `${formatAgentLabel(r.agent)} stabilized ${count(r.rescuedFilesCount, 'file')} in ${r.project} after ${formatAgentLabel(r.rescuedFromAgent)}`,
      );

  const rescueNote: AgentsNote = {
    id: 'rescues',
    section: 'outcomes',
    label: 'Cross-agent rescues',
    detail:
      'Recorded when one session modifies and verifies or commits files touched shortly prior by an errored, reverted, or unverified run in the same repo.',
    cites: ['rescues-performed', 'rescues-needed', 'clean-runs'],
    citations,
  };

  if (rescueRows.length > 0) {
    const lead = rescueRows[0]!;
    return {
      segments: [
        t(' Across runs, Seorak recorded '),
        note('rescues', count(totalRescues, 'cross-agent rescue')),
        t(', led by '),
        mark(lead.agent),
        t(' stabilizing files after '),
        mark(lead.rescuedFromAgent),
        t('.'),
      ],
      note: rescueNote,
    };
  }

  if (topRescuer && topRescuer.rescuesPerformed > 0) {
    return {
      segments: [
        t(' Across runs, Seorak recorded '),
        note('rescues', count(totalRescues, 'cross-agent rescue')),
        t(', with '),
        mark(topRescuer.agent),
        t(` stabilizing ${count(topRescuer.rescuedFiles, 'file')}.`),
      ],
      note: rescueNote,
    };
  }

  return null;
}
