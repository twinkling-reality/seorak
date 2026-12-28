// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { emptyIntegrityReading, resolveCapabilities } from '@seorak/types';

import {
  DiffHygieneSummaryList,
  IntegrityOverviewStrip,
  RunVerificationSummaryGrid,
  VerificationReceiptsTable,
} from '../bodies/IntegrityWidgets.js';
import { LiveFleetPanel } from '../../views/OverviewView/LiveFleetPanel.js';
import {
  buildAgentsVerificationYield,
  buildRescueParagraph,
} from '../../views/AgentsView/verdict/rescues.js';
import { buildBaselineIntegrity } from '../../lib/demo/baseline/integrity.js';

const NOW = Date.parse('2026-12-01T18:00:00.000Z');

function renderClientHtml(element: React.ReactElement): string {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  const html = container.innerHTML;
  act(() => {
    root.unmount();
  });
  container.remove();
  return html;
}

describe('IntegrityWidgets', () => {
  it('withholds IntegrityOverviewStrip on emptyIntegrityReading()', () => {
    const html = renderToStaticMarkup(
      <IntegrityOverviewStrip integrity={emptyIntegrityReading()} />,
    );
    expect(html).toBe('');
  });

  it('renders Run Verification posture, clean rate, stale checks, collisions, and rescues', () => {
    const integrity = buildBaselineIntegrity(NOW);
    const html = renderToStaticMarkup(<IntegrityOverviewStrip integrity={integrity} />);

    expect(html).toContain('72%');
    expect(html).toContain('13 of 18 evaluated runs');
    expect(html).toContain('2 stale checks');
    expect(html).toContain('active file collisions');
    expect(html).toContain('1 independent collision, 1 subagent tree overlap');
    expect(html).toContain('2 cross-agent rescues');
    expect(html).toContain('Inspect receipts');
    expect(html).toContain('Open fleet view');
    expect(html).not.toContain('·');
    expect(html).not.toContain('—');
  });

  it('renders RunVerificationSummaryGrid and DiffHygieneSummaryList across empty and populated states', () => {
    const empty = emptyIntegrityReading();
    const emptyHtml = renderToStaticMarkup(
      <>
        <RunVerificationSummaryGrid integrity={empty} />
        <DiffHygieneSummaryList hygieneTotals={empty.hygieneTotals} />
      </>,
    );
    expect(emptyHtml).toContain('--');
    expect(emptyHtml).toContain(
      'Diff hygiene counts fill in once local git working-tree diffs are inspected at session end.',
    );

    const populated = buildBaselineIntegrity(NOW);
    const populatedHtml = renderToStaticMarkup(
      <>
        <RunVerificationSummaryGrid integrity={populated} />
        <DiffHygieneSummaryList hygieneTotals={populated.hygieneTotals} />
      </>,
    );
    expect(populatedHtml).toContain('4 unverified edits after check');
    expect(populatedHtml).toContain('Test cases deleted');
    expect(populatedHtml).toContain('Test skips added');
    expect(populatedHtml).toContain('Suppressions added');
    expect(populatedHtml).toContain('Edit thrash files');
    expect(populatedHtml).toContain('Assertions weakened');
    expect(populatedHtml).toContain('Gate/config files modified');
    expect(populatedHtml).toContain('Empty catches added');
  });

  it('renders VerificationReceiptsTable status pills, check kinds, and Rescued after callouts', () => {
    const integrity = buildBaselineIntegrity(NOW);
    const html = renderToStaticMarkup(
      <VerificationReceiptsTable rows={integrity.recentReceipts} />,
    );

    expect(html).toContain('Clean');
    expect(html).toContain('Stale check');
    expect(html).toContain('Hygiene note');
    expect(html).toContain('Unverified');
    expect(html).toContain('Rescued after Cursor (2 files)');
    expect(html).toContain('Rescued after Codex (1 file)');
    expect(html).toContain('3 unverified edits after check');
    expect(html).toContain('typecheck');
    expect(html).toContain('Antigravity');
    expect(html).toContain('Gemini CLI');
    expect(html).toContain('OpenCode');
  });
});

describe('LiveFleetPanel', () => {
  it('renders honest empty state when no active fleet contention or DAGs exist', () => {
    const html = renderClientHtml(
      <LiveFleetPanel
        contention={emptyIntegrityReading().contention}
        onOpenReplay={vi.fn()}
      />,
    );
    expect(html).toContain(
      'No active file collisions, multi-session repo overlaps, or subagent trees right now.',
    );
  });

  it('distinguishes independent collisions from same-tree subagent overlaps and renders DAG trees', () => {
    const integrity = buildBaselineIntegrity(NOW);
    const html = renderClientHtml(
      <LiveFleetPanel contention={integrity.contention} onOpenReplay={vi.fn()} />,
    );

    expect(html).toContain('overview.ts');
    expect(html).toContain('router.ts');
    expect(html).toContain('Antigravity');
    expect(html).toContain('seorak');
    expect(html).not.toContain('·');
    expect(html).not.toContain('—');

    window.history.replaceState({}, '', '?q=subagent-trees');
    try {
      const treesHtml = renderClientHtml(
        <LiveFleetPanel contention={integrity.contention} onOpenReplay={vi.fn()} />,
      );
      expect(treesHtml).toContain('fan-out 2');
      expect(treesHtml).toContain('25%');
      expect(treesHtml).toContain('$3.40');
      expect(treesHtml).toContain('100% clean, 100% shipped');
      expect(treesHtml).not.toContain('\u00b7');
      expect(treesHtml).not.toContain('\u2014');
    } finally {
      window.history.replaceState({}, '', '/');
    }
  });
});

describe('Agents verification yield & rescues', () => {
  const byAgent = [
    {
      agent: 'claude-code',
      sessions: 10,
      activeSessions: 1,
      toolCalls: 200,
      tokensTotal: 500_000,
      costUsd: 12.4,
      lines: null,
      lastEventAt: '2026-12-01T17:55:00.000Z',
      capabilities: resolveCapabilities('claude-code'),
      erroredPresent: false,
    },
    {
      agent: 'antigravity',
      sessions: 5,
      activeSessions: 2,
      toolCalls: 120,
      tokensTotal: 300_000,
      costUsd: 6.2,
      lines: null,
      lastEventAt: '2026-12-01T17:52:00.000Z',
      capabilities: resolveCapabilities('antigravity'),
      erroredPresent: false,
    },
    {
      agent: 'cursor',
      sessions: 4,
      activeSessions: 1,
      toolCalls: 80,
      tokensTotal: 0,
      costUsd: null,
      lines: null,
      lastEventAt: '2026-12-01T17:50:00.000Z',
      capabilities: resolveCapabilities('cursor'),
      erroredPresent: false,
    },
  ];

  it('returns empty yield and null rescue paragraph when integrity is empty', () => {
    expect(buildAgentsVerificationYield(byAgent, emptyIntegrityReading()).hasData).toBe(false);
    expect(buildRescueParagraph(emptyIntegrityReading())).toBeNull();
  });

  it('aggregates per-agent clean rates, rescues performed/needed, and rescue handoff prose', () => {
    const integrity = buildBaselineIntegrity(NOW);
    const yieldReading = buildAgentsVerificationYield(byAgent, integrity);
    expect(yieldReading.hasData).toBe(true);
    expect(yieldReading.handoffs).toHaveLength(2);
    expect(yieldReading.handoffs[0]?.rescuerAgent).toBe('claude-code');
    expect(yieldReading.handoffs[0]?.rescuedFromAgent).toBe('cursor');

    const rescuesRow = yieldReading.rows.find((r) => r.id === 'rescues-performed')!;
    expect(rescuesRow.cells[0]).toEqual({ text: '1 run (2 files)', empty: false });

    const paragraph = buildRescueParagraph(integrity);
    expect(paragraph).not.toBeNull();
    const plain = paragraph!.segments
      .map((s) =>
        s.type === 'text' ? s.text : s.type === 'agent' ? s.agentId : s.term,
      )
      .join('');
    expect(plain).toContain('2 cross-agent rescues');
    expect(plain).toContain('claude-code');
    expect(plain).toContain('cursor');
    expect(plain).not.toContain('·');
    expect(plain).not.toContain('—');
  });
});
