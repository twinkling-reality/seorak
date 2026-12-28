// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { createEmptyOverview } from '../../../lib/schemas/overview/snapshot.js';
import { createBaselineOverview } from '../../../lib/demo/baseline/overview.js';
import { ContextDepthPanel } from '../UsageDetailView/panels/ContextDepthPanel.js';
import { AutonomyPanel } from '../ActivityDetailView/panels/AutonomyPanel.js';
import { ExplorationPanel } from '../CodebaseDetailView/panels/ExplorationPanel.js';
import { VerificationPanel } from '../OutcomesDetailView/panels/VerificationPanel.js';
import { FleetEconomicsSection } from '../../AgentsView/FleetEconomicsSection.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];

function render(ui: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(ui);
  });
  const cleanup = () => {
    act(() => root.unmount());
    container.remove();
  };
  cleanups.push(cleanup);
  return { container };
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  window.history.replaceState({}, '', '/');
});

describe('Compounding agentic performance panels', () => {
  it('renders honest-empty states without fabricated zeros on empty snapshots', () => {
    const empty = createEmptyOverview(30);

    const cd = render(<ContextDepthPanel overview={empty} />);
    expect(cd.container.textContent).toContain('Context-depth stats appear');
    expect(cd.container.textContent).not.toContain('0%');

    const au = render(<AutonomyPanel overview={empty} />);
    expect(au.container.textContent).toContain('Autonomy span and session time split appear');

    const ex = render(<ExplorationPanel overview={empty} />);
    expect(ex.container.textContent).toContain('Exploration ratio and orientation cost appear');

    const vr = render(<VerificationPanel overview={empty} />);
    expect(vr.container.textContent).toContain('Run verification receipts');

    const fl = render(
      <FleetEconomicsSection
        fleet={empty.performance.fleet}
        autonomy={empty.performance.autonomy}
        rangeDays={30}
      />,
    );
    expect(fl.container.textContent).toContain('No multi-agent subagent trees recorded');
    expect(fl.container.textContent).not.toContain('0%');
  });

  it('renders populated stats with explicit denominators and zero em dashes', () => {
    const demo = createBaselineOverview(30);

    const cd = render(<ContextDepthPanel overview={demo} />);
    const cdText = cd.container.textContent ?? '';
    expect(cdText).toContain('500');
    expect(cdText).toContain('11/44'); // 150k+ error denominator
    expect(cdText).not.toContain('\u2014');

    // Switch to cache-expiry question via URL query param
    window.history.replaceState({}, '', '/?q=cache-expiry');
    const cdExp = render(<ContextDepthPanel overview={demo} />);
    expect(cdExp.container.textContent).toContain('14'); // cache expiry spikes
    expect(cdExp.container.textContent).toContain('468 turns');
    expect(cdExp.container.textContent).not.toContain('\u2014');

    window.history.replaceState({}, '', '/');
    const au = render(<AutonomyPanel overview={demo} />);
    const auText = au.container.textContent ?? '';
    expect(auText).toContain('12.5');
    expect(auText).toContain('Claude Code');
    expect(auText).not.toContain('\u2014');

    window.history.replaceState({}, '', '/?q=time-split');
    const auSplit = render(<AutonomyPanel overview={demo} />);
    const splitText = auSplit.container.textContent ?? '';
    expect(splitText).toContain('Agent working');
    expect(splitText).toContain('Waiting on you');
    expect(splitText).toContain('41 transitions');
    expect(splitText).not.toContain('\u2014');

    window.history.replaceState({}, '', '/');
    const ex = render(<ExplorationPanel overview={demo} />);
    const exText = ex.container.textContent ?? '';
    expect(exText).toContain('438');
    expect(exText).toContain('192');
    expect(exText).not.toContain('\u2014');

    window.history.replaceState({}, '', '/?q=repo-legibility');
    const exRepo = render(<ExplorationPanel overview={demo} />);
    expect(exRepo.container.textContent).toContain('mobile-surfaces');
    expect(exRepo.container.textContent).not.toContain('\u2014');

    window.history.replaceState({}, '', '/?q=edit-to-green');
    const vrCycles = render(<VerificationPanel overview={demo} />);
    expect(vrCycles.container.textContent).toContain('edit-to-green');
    expect(vrCycles.container.textContent).toContain('19 resolved loops');
    expect(vrCycles.container.textContent).not.toContain('\u2014');

    window.history.replaceState({}, '', '/?q=undo-outcomes');
    const vrUndo = render(<VerificationPanel overview={demo} />);
    const undoText = vrUndo.container.textContent ?? '';
    expect(undoText).toContain('3/4'); // undo ship rate denominator
    expect(undoText).toContain('15/20'); // clean ship rate denominator
    expect(undoText).toContain('never graded as negative');
    expect(undoText).not.toContain('\u2014');

    const fl = render(
      <FleetEconomicsSection
        fleet={demo.performance.fleet}
        autonomy={demo.performance.autonomy}
        rangeDays={30}
      />,
    );
    const flText = fl.container.textContent ?? '';
    expect(flText).toContain('2.8x'); // 11 / 4 mean fan-out
    expect(flText).toContain('1/4 trees');
    expect(flText).toContain('52 / 78 edits');
    expect(flText).toContain('Multi-Agent Trees');
    expect(flText).toContain('Solo Sessions');
    expect(flText).not.toContain('\u2014');
  });

  it('keeps band rates at honest -- when observed calls are below the 5-turn floor', () => {
    const snap = createEmptyOverview(7);
    snap.performance.contextDepth.totalTurns = 3;
    snap.performance.contextDepth.bands = [
      {
        band: 'lt_30k',
        turns: 3,
        errorRate: null,
        errored: 1,
        erroredReturned: 3,
        verificationPassRate: null,
        verificationPassed: 0,
        verificationRuns: 0,
        costPerEdit: null,
        pricedCostUsd: 0.4,
        pricedEdits: 1,
      },
      {
        band: '30k_80k',
        turns: 0,
        errorRate: null,
        errored: 0,
        erroredReturned: 0,
        verificationPassRate: null,
        verificationPassed: 0,
        verificationRuns: 0,
        costPerEdit: null,
        pricedCostUsd: null,
        pricedEdits: 0,
      },
      {
        band: '80k_150k',
        turns: 0,
        errorRate: null,
        errored: 0,
        erroredReturned: 0,
        verificationPassRate: null,
        verificationPassed: 0,
        verificationRuns: 0,
        costPerEdit: null,
        pricedCostUsd: null,
        pricedEdits: 0,
      },
      {
        band: '150k_plus',
        turns: 0,
        errorRate: null,
        errored: 0,
        erroredReturned: 0,
        verificationPassRate: null,
        verificationPassed: 0,
        verificationRuns: 0,
        costPerEdit: null,
        pricedCostUsd: null,
        pricedEdits: 0,
      },
    ];

    const cd = render(<ContextDepthPanel overview={snap} />);
    const text = cd.container.textContent ?? '';
    expect(text).toContain('5-turn floor');
    expect(text).toContain('1/3');
    expect(text).toContain('--');
  });
});
