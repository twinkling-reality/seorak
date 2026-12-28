// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ActionSendResult,
  FootprintAvailability,
  FootprintRead,
  ResourceList,
} from '../../../lib/footprint/footprintClient.js';
import {
  RESOURCE_READ_LIMITS,
  type FootprintReading,
  type LeakFinding,
  type ResourceActionRequest,
} from '@seorak/types';
import {
  FIXTURE_FOOTPRINT,
  FIXTURE_LEAKS,
  FIXTURE_RESOURCES,
} from '../../../lib/footprint/footprintFixtures.js';
import { formatRelativeTime } from '../../../lib/relativeTime.js';
import { lastOutcomeWords, UNREADABLE_OUTCOME_WORDS } from '../footprintCopy.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  availability: 'served' as FootprintAvailability,
  footprint: null as unknown,
  resources: null as unknown,
  leaks: null as unknown,
  send: null as ActionSendResult | null,
}));

const readFootprint = vi.fn(async () => h.footprint as FootprintRead<FootprintReading>);
const readResources = vi.fn(async () => h.resources as FootprintRead<ResourceList>);
const readLeaks = vi.fn(async () => h.leaks as FootprintRead<LeakFinding[]>);
const sendAction = vi.fn(async (_request: ResourceActionRequest) => h.send as ActionSendResult);

let FootprintView: typeof import('../FootprintView.js').default;

beforeAll(async () => {
  vi.doMock('../../../lib/footprint/footprintClient.js', async (original) => ({
    ...(await original<typeof import('../../../lib/footprint/footprintClient.js')>()),
    footprintAvailability: () => h.availability,
    readFootprint,
    readResources,
    readLeaks,
    sendAction,
  }));
  FootprintView = (await import('../FootprintView.js')).default;
});

beforeEach(() => {
  h.availability = 'served';
  h.footprint = { kind: 'ok', data: FIXTURE_FOOTPRINT };
  h.resources = { kind: 'ok', data: { rows: FIXTURE_RESOURCES, truncated: false } };
  h.leaks = { kind: 'ok', data: FIXTURE_LEAKS };
  h.send = {
    kind: 'queued',
    queued: {
      requestRef: `req_${'e'.repeat(32)}`,
      queuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    },
  };
});

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.clearAllMocks();
  document.body.replaceChildren();
});

async function render(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<FootprintView />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return container;
}

function text(el: Element | null | undefined): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function rowFor(container: HTMLElement, label: string): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>('[data-resource-row]')].find((el) =>
    text(el.querySelector('[data-cell="label"]')).startsWith(label),
  );
  if (!row) throw new Error(`no row for ${label}`);
  return row;
}

describe('FootprintView, unavailable', () => {
  it('says a remote plane does not serve the footprint, and never names the machine', async () => {
    h.availability = 'not_served';
    h.footprint = { kind: 'unavailable' };
    h.resources = { kind: 'unavailable' };
    h.leaks = { kind: 'unavailable' };
    const container = await render();
    expect(text(container)).toContain("The footprint is read only through Seorak's local plane");
    expect(text(container)).toContain(
      "This page is reading Seorak through a remote plane, which does not serve the footprint. Open Seorak's local dashboard on the Mac the footprint describes to see and fix it.",
    );
    expect(text(container)).not.toMatch(/your Mac/);
    expect(container.querySelector('[data-resource-row]')).toBeNull();
    expect(container.querySelector('[data-footprint-summary]')).toBeNull();
  });

  it('reads with the availability it read at mount', async () => {
    await render();
    expect(readFootprint).toHaveBeenCalledWith(expect.any(AbortSignal), 'served');
    expect(readResources).toHaveBeenCalledWith(expect.any(AbortSignal), 'served');
    expect(readLeaks).toHaveBeenCalledWith(expect.any(AbortSignal), 'served');
  });

  it('says this Seorak does not read the footprint where a local plane leaves it out', async () => {
    h.availability = 'not_served_local';
    h.footprint = { kind: 'unavailable' };
    h.resources = { kind: 'unavailable' };
    h.leaks = { kind: 'unavailable' };
    const container = await render();
    expect(text(container)).toContain('This version of Seorak does not read the footprint');
    expect(text(container)).toContain(
      'Seorak on your Mac answered, but does not list the footprint among what it reads. Update Seorak to see it here.',
    );
    expect(text(container)).not.toContain('not your Mac');
    expect(text(container)).not.toContain('Open Seorak on your Mac to see and fix this');
    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(container.querySelector('[data-resource-row]')).toBeNull();
    expect(container.querySelector('[data-footprint-summary]')).toBeNull();
  });

  it('says it could not tell which plane this is when no plane described itself', async () => {
    h.availability = 'unknown';
    h.footprint = { kind: 'unavailable' };
    h.resources = { kind: 'unavailable' };
    h.leaks = { kind: 'unavailable' };
    const container = await render();
    expect(text(container)).toContain('Could not tell which plane this is');
    expect(text(container)).toContain(
      'The footprint is read only from Seorak on your Mac, and this page could not confirm where it is reading from, so it read nothing. Reload the page to check again.',
    );
    expect(text(container)).not.toContain('not your Mac');
    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(container.querySelector('[data-resource-row]')).toBeNull();
  });
});

describe('FootprintView, a local plane that answers a read with an error', () => {
  it('says Seorak on the Mac answered a status without a reading', async () => {
    h.footprint = { kind: 'error', status: 501 };
    const container = await render();
    expect(text(container)).toContain('Seorak on your Mac answered HTTP 501 without a reading. Nothing was changed.');
    expect(text(container)).not.toContain('did not answer');
  });

  it('says Seorak on the Mac did not answer when no status came', async () => {
    h.footprint = { kind: 'error', status: null };
    const container = await render();
    expect(text(container)).toContain('Seorak on your Mac did not answer the read. Nothing was changed.');
    expect(text(container)).toContain('No answer');
  });

  it('reads an unavailable footprint on a served plane as a failed read with a retry', async () => {
    h.footprint = { kind: 'unavailable' };
    const container = await render();
    expect(text(container)).toContain('Could not read the footprint');
    expect(text(container)).not.toContain('remote plane');
    expect([...container.querySelectorAll('button')].some((b) => text(b) === 'Try Again')).toBe(true);
  });

  it.each([404, 405, 501])('offers a retry for a %i on the footprint, never "not your Mac"', async (status) => {
    h.footprint = { kind: 'error', status };
    const container = await render();
    expect(text(container)).toContain('Could not read the footprint');
    expect(text(container)).toContain(`HTTP ${status}`);
    expect(text(container)).not.toContain('not your Mac');
    expect(text(container)).not.toContain('Open Seorak on your Mac');
    expect([...container.querySelectorAll('button')].some((b) => text(b) === 'Try Again')).toBe(true);
  });

  it.each([
    ['an error', { kind: 'error', status: 501 }],
    ['unavailable', { kind: 'unavailable' }],
  ] as const)('reads a list or leaks answer of %s as a failed read with a retry', async (_case, read) => {
    h.resources = read;
    h.leaks = read;
    const container = await render();
    expect(text(container)).toContain('Could not read the list.');
    expect(text(container)).toContain('Could not read the leaks.');
    expect(text(container)).not.toMatch(/does not list|does not report/);
    expect([...container.querySelectorAll('button')].filter((b) => text(b) === 'Try Again')).toHaveLength(2);
  });
});

// Before the first scan, and while the scanner is off, the plane answers
// /footprint with observedAt null and empty lists, and /resources and /leaks
// empty. observedAt is the one thing that says whether anything was measured.
const UNSCANNED: FootprintReading = {
  ...FIXTURE_FOOTPRINT,
  observedAt: null,
  volume: null,
  projects: [],
  machine: { layers: [] },
  drained: [],
  capacity: null,
};

function section(container: HTMLElement, label: 'Items' | 'Leaks'): Element | null {
  return container.querySelector(`section[aria-label="${label}"]`);
}

describe('FootprintView, before the first scan', () => {
  function expectNotMeasured(container: HTMLElement): void {
    expect(text(container.querySelector('[data-footprint-summary]'))).toContain('Not measured yet');
    expect(text(section(container, 'Items'))).toContain('Not measured yet');
    expect(text(section(container, 'Leaks'))).toContain('Not measured yet');
    // No filter, no counts, no column header, no rows, no findings, no buttons.
    expect(container.querySelector('[aria-label="Show"]')).toBeNull();
    expect(container.querySelector('[role="columnheader"]')).toBeNull();
    expect(container.querySelector('[data-resource-row]')).toBeNull();
    expect(container.querySelector('[data-leak]')).toBeNull();
    expect(container.querySelector('[data-summary-project]')).toBeNull();
    expect(container.querySelector('[data-summary-machine]')).toBeNull();
    expect(container.querySelector('[data-footprint-drained]')).toBeNull();
    // Nothing reads as a measured empty.
    const all = text(container);
    for (const measuredEmpty of [
      '0 B',
      '0 MB',
      'Nothing is recorded',
      'Nothing is reclaimable',
      'Nothing needs your review',
      'Nothing here is protected',
      'No leaks',
      'The last scan found',
    ]) {
      expect(all).not.toContain(measuredEmpty);
    }
    expect(all).not.toMatch(/(^|[^\d.])0([^\d.]|$)/);
  }

  it('says not measured yet in the summary, the list and the leaks', async () => {
    h.footprint = { kind: 'ok', data: UNSCANNED };
    h.resources = { kind: 'ok', data: { rows: [], truncated: false } };
    h.leaks = { kind: 'ok', data: [] };
    const container = await render();
    expectNotMeasured(container);
    expect(text(container)).toContain('Free space on this volume was not measured.');
  });

  it('shows no rows or findings while nothing was measured, even when the plane sends some', async () => {
    h.footprint = {
      kind: 'ok',
      data: { ...FIXTURE_FOOTPRINT, observedAt: null, volume: null },
    };
    h.resources = { kind: 'ok', data: { rows: FIXTURE_RESOURCES, truncated: false } };
    h.leaks = { kind: 'ok', data: FIXTURE_LEAKS };
    const container = await render();
    expectNotMeasured(container);
    const buttons = [...container.querySelectorAll('button')].map((b) => text(b)).join(' | ');
    expect(buttons).not.toMatch(/clean up|move to trash|remove worktree|clear lock|stop|auto clean|fix at source|change config|disable restarter/i);
  });

  it('keeps the measured wording when a scan ran and found nothing', async () => {
    h.footprint = { kind: 'ok', data: { ...UNSCANNED, observedAt: new Date().toISOString() } };
    h.resources = { kind: 'ok', data: { rows: [], truncated: false } };
    h.leaks = { kind: 'ok', data: [] };
    const container = await render();
    expect(text(container.querySelector('[data-footprint-summary]'))).toContain(
      'The last scan found nothing agent work left on this machine.',
    );
    expect(container.querySelector('[aria-label="Show"]')).not.toBeNull();
    expect(text(section(container, 'Items'))).toContain('The last scan found nothing.');
    expect(text(section(container, 'Items'))).not.toContain('Nothing is recorded yet');
    expect(text(section(container, 'Leaks'))).toContain('No leak findings.');
    expect(text(section(container, 'Leaks'))).not.toMatch(/No leaks found|in the last 7 days\./);
    expect(text(container)).not.toContain('Not measured yet');
  });
});

describe('FootprintView, summary', () => {
  it('shows the volume free', async () => {
    const container = await render();
    const summary = container.querySelector('[data-footprint-summary]');
    expect(text(summary)).toContain('free of');
  });

  it('groups private bytes per project and for the machine', async () => {
    const container = await render();
    const summary = container.querySelector('[data-footprint-summary]')!;
    const projects = [...summary.querySelectorAll('[data-summary-project]')].map((el) =>
      el.getAttribute('data-summary-project'),
    );
    expect(projects).toEqual(['seorak', 'workbench']);
    expect(summary.querySelectorAll('[data-summary-machine]').length).toBe(
      FIXTURE_FOOTPRINT.machine.layers.length,
    );
  });

  it('reads a partly measured layer as a floor and an unmeasured one as not measured', async () => {
    const container = await render();
    const seorakWater = container.querySelector(
      '[data-summary-project="seorak"] [data-layer="water"]',
    );
    expect(text(seorakWater)).toContain('at least');
    expect(text(seorakWater)).toContain('1 not measured');
    const workbenchWater = container.querySelector(
      '[data-summary-project="workbench"] [data-layer="water"]',
    );
    expect(text(workbenchWater)).toContain('not measured');
    expect(text(workbenchWater)).not.toMatch(/\b0 (MB|GB)\b/);
  });

  it('reports what was freed in the last day', async () => {
    const container = await render();
    expect(text(container.querySelector('[data-footprint-drained]'))).toContain('Freed');
  });
});

describe('FootprintView, list', () => {
  it('lists every row with its label, source, size, state, owner and activity', async () => {
    const container = await render();
    expect(container.querySelectorAll('[data-resource-row]').length).toBe(FIXTURE_RESOURCES.length);
    const row = rowFor(container, 'node_modules');
    expect(text(row.querySelector('[data-cell="source"]'))).toBe('seorak, npm');
    expect(text(row.querySelector('[data-cell="size"]'))).toMatch(/GB$/);
    expect(text(row.querySelector('[data-cell="state"]'))).toContain('Reclaimable');
    expect(text(row.querySelector('[data-cell="state"]'))).toContain('Restores from the lockfile');
    expect(text(row.querySelector('[data-cell="owner"]'))).toBe('Claude Code, ended');
    expect(text(row.querySelector('[data-cell="activity"]'))).toMatch(/ago$/);
  });

  it('lists every needs-review reason in plain words', async () => {
    const container = await render();
    const state = text(rowFor(container, '.codex/worktrees/reads-actions').querySelector('[data-cell="state"]'));
    expect(state).toContain('Needs your review');
    expect(state).toContain('Has commits not merged');
    expect(state).toContain('Has commits on no remote');
    expect(state).toContain('Has uncommitted changes');
  });

  it('shows why a protected row is protected', async () => {
    const container = await render();
    const state = text(rowFor(container, 'Antigravity brain folders').querySelector('[data-cell="state"]'));
    expect(state).toContain('Protected');
    expect(state).toContain('Its app manages it');
  });

  it('shows an unmeasured size as not measured', async () => {
    const container = await render();
    expect(text(rowFor(container, 'vitest-*').querySelector('[data-cell="size"]'))).toBe('not measured');
  });

  it('shows a pending row as queued', async () => {
    const container = await render();
    expect(text(rowFor(container, 'packages/web/dist-dashboard'))).toContain('Queued');
  });

  it('filters by state', async () => {
    const container = await render();
    const filter = [...container.querySelectorAll('button')].find((b) => text(b).startsWith('Protected'))!;
    await act(async () => filter.click());
    const rows = container.querySelectorAll('[data-resource-row]');
    expect(rows.length).toBe(FIXTURE_RESOURCES.filter((r) => r.state === 'protected').length);
  });

  it('says when the list stopped short', async () => {
    h.resources = { kind: 'ok', data: { rows: FIXTURE_RESOURCES, truncated: true } };
    const container = await render();
    expect(text(container)).toContain(`first ${FIXTURE_RESOURCES.length}`);
  });
});

describe('FootprintView, leaks', () => {
  function withPullRequest(url: string): LeakFinding[] {
    const [first, ...rest] = FIXTURE_LEAKS;
    return [{ ...first!, fix: { pullRequestUrl: url, startedAt: new Date().toISOString() } }, ...rest];
  }

  it('links a draft pull request only over https', async () => {
    h.leaks = { kind: 'ok', data: withPullRequest('https://github.com/example/repo/pull/7') };
    const container = await render();
    const link = container.querySelector<HTMLAnchorElement>('[data-leak] a');
    expect(link?.getAttribute('href')).toBe('https://github.com/example/repo/pull/7');
  });

  it.each(['javascript:alert(1)', 'http://github.com/example/repo/pull/7', 'data:text/html,x', 'not a url', '//github.com/x'])(
    'draws no link for %s',
    async (url) => {
      h.leaks = { kind: 'ok', data: withPullRequest(url) };
      const container = await render();
      expect(container.querySelector('[data-leak] a')).toBeNull();
    },
  );

  it('shows each leak finding beside the list', async () => {
    const container = await render();
    const leaks = container.querySelectorAll('[data-leak]');
    expect(leaks.length).toBe(FIXTURE_LEAKS.length);
    expect(text(leaks[0])).toContain('seorak-compact-sync-*');
    expect(text(leaks[0])).toContain('node:vitest');
    expect(text(leaks[1])).toContain('Fix in progress');
  });
});

describe('FootprintView, the project cap', () => {
  const MAX = RESOURCE_READ_LIMITS.footprintProjectsMax;
  function projects(n: number): FootprintReading['projects'] {
    const [first] = FIXTURE_FOOTPRINT.projects;
    return Array.from({ length: n }, (_, i) => ({ ...first!, projectRef: `prj_cap_${i}`, project: `project-${i}` }));
  }
  it.each([MAX, MAX + 1])('says how many projects it shows at %i, and that others may not be listed', async (n) => {
    h.footprint = { kind: 'ok', data: { ...FIXTURE_FOOTPRINT, projects: projects(n) } };
    const container = await render();
    const summary = text(container.querySelector('[data-footprint-summary]'));
    expect(summary).toContain(`Showing ${n} projects, the most Seorak reads at once. Others may not be listed.`);
    expect(summary).not.toContain('largest');
  });

  it('says nothing about a cap below it', async () => {
    h.footprint = { kind: 'ok', data: { ...FIXTURE_FOOTPRINT, projects: projects(MAX - 1) } };
    const container = await render();
    expect(text(container)).not.toContain('the most Seorak reads at once');
  });
});

describe('FootprintView, failures', () => {
  it('offers a retry when the footprint read fails', async () => {
    h.footprint = { kind: 'error', status: 500 };
    const container = await render();
    expect(text(container)).toContain('Could not read the footprint');
    const retry = [...container.querySelectorAll('button')].find((b) => text(b) === 'Try Again')!;
    h.footprint = { kind: 'ok', data: FIXTURE_FOOTPRINT };
    await act(async () => retry.click());
    await act(async () => Promise.resolve());
    expect(container.querySelector('[data-footprint-summary]')).not.toBeNull();
  });

  it('keeps the summary when only the list fails', async () => {
    h.resources = { kind: 'error', status: 500 };
    const container = await render();
    expect(container.querySelector('[data-footprint-summary]')).not.toBeNull();
    expect(text(container)).toContain('Could not read the list');
  });
});

function buttons(el: Element): HTMLButtonElement[] {
  return [...el.querySelectorAll<HTMLButtonElement>('button')];
}

function button(el: Element, label: string): HTMLButtonElement | undefined {
  return buttons(el).find((b) => text(b) === label);
}

/** Every press goes out with the availability the view read at mount. */
function expectSent(request: unknown): void {
  expect(sendAction).toHaveBeenCalledWith(request, 'served');
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('FootprintView, actions', () => {
  it('shows the fix and prevent buttons a row names, and none where a field is null', async () => {
    const container = await render();
    const safe = rowFor(container, 'node_modules');
    expect(button(safe, 'Clean Up')).toBeDefined();
    expect(button(safe, 'Auto Clean')).toBeDefined();
    const live = [...container.querySelectorAll<HTMLElement>('[data-resource-row]')].find((el) =>
      text(el.querySelector('[data-cell="owner"]')).endsWith('live'),
    )!;
    expect(buttons(live.querySelector('[data-cell="actions"]')!)).toHaveLength(0);
    const preventOnly = rowFor(container, 'Playwright MCP server');
    expect(buttons(preventOnly).map(text)).toEqual(['Change Config']);
    expect(button(safe, 'Clean Up')!.title).toBe('');
  });

  it("labels a clean the tool's own prune carries out as that tool's prune, and says when its effect shows", async () => {
    // A uv cache as a collector serves it once uv's own prune is offered (ADR 011 A2).
    const pruning = FIXTURE_RESOURCES.map((r) =>
      r.label === 'uv cache'
        ? { ...r, state: 'safe' as const, reasons: ['refetches_from_registry' as const], fix: 'clean' as const, fixVia: 'tool_prune' as const }
        : r,
    );
    h.resources = { kind: 'ok', data: { rows: pruning, truncated: false } };
    const container = await render();
    expect(buttons(rowFor(container, 'uv cache')).map(text)).toEqual(['Prune with uv']);
    expect(button(rowFor(container, 'uv cache'), 'Prune with uv')!.title).toMatch(/within a day/);
    expect(button(rowFor(container, 'node_modules'), 'Clean Up')!.title).toBe('');
  });

  it('offers nothing on a protected row', async () => {
    const container = await render();
    for (const row of container.querySelectorAll('[data-state="protected"]')) {
      expect(buttons(row)).toHaveLength(0);
    }
  });

  it('disables the buttons of a pending row and says queued', async () => {
    const container = await render();
    const pending = rowFor(container, 'packages/web/dist-dashboard');
    expect(text(pending)).toContain('Queued');
    expect(buttons(pending).length).toBeGreaterThan(0);
    expect(buttons(pending).every((b) => b.disabled)).toBe(true);
  });

  it('sends a safe fix in one press and shows it queued', async () => {
    const container = await render();
    const safe = rowFor(container, 'node_modules');
    const target = FIXTURE_RESOURCES.find((r) => r.label === 'node_modules' && r.project === 'seorak')!;
    await act(async () => button(safe, 'Clean Up')!.click());
    await settle();
    expect(sendAction).toHaveBeenCalledTimes(1);
    expectSent({
      action: 'clean',
      resourceRef: target.resourceRef,
      fingerprint: target.fingerprint,
      acknowledged: [],
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const after = rowFor(container, 'node_modules');
    expect(text(after)).toContain('Queued');
    expect(buttons(after).every((b) => b.disabled)).toBe(true);
  });

  it('opens the confirm dialog for a needs-review item and sends only after every reason is ticked', async () => {
    const container = await render();
    const review = rowFor(container, '.codex/worktrees/reads-actions');
    const target = FIXTURE_RESOURCES.find((r) => r.label === '.codex/worktrees/reads-actions')!;
    await act(async () => button(review, 'Move to Trash')!.click());
    expect(sendAction).not.toHaveBeenCalled();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    const boxes = [...dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes).toHaveLength(target.reasons.length);
    for (const box of boxes) await act(async () => box.click());
    await act(async () => button(dialog, 'Move to Trash')!.click());
    await settle();
    expectSent({
      action: 'trash',
      resourceRef: target.resourceRef,
      fingerprint: target.fingerprint,
      acknowledged: target.reasons,
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(text(rowFor(container, '.codex/worktrees/reads-actions'))).toContain('Queued');
  });

  it('sends nothing when the dialog is cancelled', async () => {
    const container = await render();
    await act(async () => button(rowFor(container, '.codex/worktrees/reads-actions'), 'Move to Trash')!.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => button(dialog, 'Cancel')!.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(sendAction).not.toHaveBeenCalled();
  });

  it('sends a safe prevent in one press', async () => {
    const container = await render();
    await act(async () => button(rowFor(container, 'node_modules'), 'Auto Clean')!.click());
    await settle();
    expectSent(expect.objectContaining({ action: 'auto', acknowledged: [] }));
  });

  it('offers no Fix at Source on a finding the plane offers no Prevent for, even an open one', async () => {
    h.leaks = { kind: 'ok', data: FIXTURE_LEAKS.map((leak) => ({ ...leak, prevent: null })) };
    const container = await render();
    const leaks = [...container.querySelectorAll<HTMLElement>('[data-leak]')];
    expect(leaks.length).toBe(FIXTURE_LEAKS.length);
    for (const leak of leaks) expect(button(leak, 'Fix at Source')).toBeUndefined();
  });

  it('sends Fix at Source for a finding the plane offers it on, and offers none on one it does not', async () => {
    const container = await render();
    const [open, pending] = [...container.querySelectorAll<HTMLElement>('[data-leak]')];
    expect(button(pending!, 'Fix at Source')).toBeUndefined();
    await act(async () => button(open!, 'Fix at Source')!.click());
    await settle();
    expectSent({
      action: 'fix_at_source',
      leakRef: FIXTURE_LEAKS[0]!.leakRef,
      fingerprint: FIXTURE_LEAKS[0]!.fingerprint,
      acknowledged: [],
    });
    expect(text(container.querySelector('[data-leak]'))).toContain('Queued');
  });

  it.each([
    ['stale', 'changed since it was read'],
    ['already_pending', 'A request for this item is already queued. Nothing new was queued.'],
    ['unreadable', "Seorak's answer could not be read here"],
    ['failed', 'No answer came from Seorak'],
  ] as const)('reads again after a %s refusal and says why', async (reason, words) => {
    h.send = { kind: 'refused', reason, status: reason === 'unreadable' ? 202 : reason === 'failed' ? null : 409 };
    const container = await render();
    expect(readResources).toHaveBeenCalledTimes(1);
    await act(async () => button(rowFor(container, 'node_modules'), 'Clean Up')!.click());
    await settle();
    expect(text(container)).toContain(words);
    expect(readResources).toHaveBeenCalledTimes(2);
    expect(text(rowFor(container, 'node_modules'))).not.toContain('Queued');
  });

  describe('after a press whose outcome the plane must say', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // The fixtures hold a row the plane already shows pending; these start from none.
    const SETTLED = FIXTURE_RESOURCES.map((r) => ({ ...r, pending: null }));
    const settledRead = () => ({ kind: 'ok', data: { rows: SETTLED, truncated: false } });

    async function tick(ms: number): Promise<void> {
      await act(async () => {
        vi.advanceTimersByTime(ms);
      });
      await settle();
    }

    it.each([
      ['failed', null],
      ['unreadable', 202],
      ['already_pending', 409],
    ] as const)('reads again every few seconds after %s while the plane shows the item pending', async (reason, status) => {
      h.send = { kind: 'refused', reason, status };
      h.resources = settledRead();
      const container = await render();
      const target = FIXTURE_RESOURCES.find((r) => r.label === 'node_modules' && r.project === 'seorak')!;
      const pendingRows = SETTLED.map((r) =>
        r.resourceRef === target.resourceRef
          ? { ...r, pending: { requestRef: `req_${'d'.repeat(32)}`, queuedAt: new Date().toISOString() } }
          : r,
      );
      h.resources = { kind: 'ok', data: { rows: pendingRows, truncated: false } };
      await act(async () => button(rowFor(container, 'node_modules'), 'Clean Up')!.click());
      await settle();
      expect(readResources).toHaveBeenCalledTimes(2);
      expect(text(rowFor(container, 'node_modules'))).toContain('Queued');
      await tick(5_000);
      expect(readResources).toHaveBeenCalledTimes(3);
      // Once the plane shows it drained, the reading stops.
      h.resources = settledRead();
      await tick(5_000);
      expect(readResources).toHaveBeenCalledTimes(4);
      await tick(15_000);
      expect(readResources).toHaveBeenCalledTimes(4);
    });

    it('stops after the re-read when nothing is pending', async () => {
      h.send = { kind: 'refused', reason: 'failed', status: null };
      h.resources = settledRead();
      const container = await render();
      await act(async () => button(rowFor(container, 'node_modules'), 'Clean Up')!.click());
      await settle();
      expect(readResources).toHaveBeenCalledTimes(2);
      await tick(15_000);
      expect(readResources).toHaveBeenCalledTimes(2);
    });
  });

  it('ignores a read that a newer one superseded, even when it answers last', async () => {
    const container = await render();
    const all = container.querySelectorAll('[data-resource-row]').length;
    let answerOld!: (value: unknown) => void;
    h.resources = new Promise((resolve) => {
      answerOld = resolve;
    });
    sendAction.mockImplementationOnce(async () => ({ kind: 'refused', reason: 'stale', status: 409 }));
    await act(async () => button(rowFor(container, 'seorak-compact-sync-*'), 'Clean Up')!.click());
    await settle();
    // A newer read supersedes it and answers first.
    h.resources = { kind: 'ok', data: { rows: FIXTURE_RESOURCES, truncated: false } };
    sendAction.mockImplementationOnce(async () => ({ kind: 'refused', reason: 'stale', status: 409 }));
    await act(async () => button(rowFor(container, 'node_modules'), 'Clean Up')!.click());
    await settle();
    expect(readResources).toHaveBeenCalledTimes(3);
    // The superseded read answers last, with one row: it must not replace the newer answer.
    await act(async () => answerOld({ kind: 'ok', data: { rows: FIXTURE_RESOURCES.slice(0, 1), truncated: false } }));
    await settle();
    expect(container.querySelectorAll('[data-resource-row]')).toHaveLength(all);
  });

  it('keeps Queued through a read that was already under way when the press was queued', async () => {
    const container = await render();
    // A refused press starts a second read, which is still under way...
    let answer!: (value: unknown) => void;
    h.resources = new Promise((resolve) => {
      answer = resolve;
    });
    sendAction.mockImplementationOnce(async () => ({ kind: 'refused', reason: 'stale', status: 409 }));
    await act(async () => button(rowFor(container, 'seorak-compact-sync-*'), 'Clean Up')!.click());
    await settle();
    expect(readResources).toHaveBeenCalledTimes(2);
    // ...when another press is queued.
    await act(async () => button(rowFor(container, 'node_modules'), 'Clean Up')!.click());
    await settle();
    expect(text(rowFor(container, 'node_modules'))).toContain('Queued');
    // The read that started before the queue answers without the request: Queued stays.
    await act(async () => answer({ kind: 'ok', data: { rows: FIXTURE_RESOURCES, truncated: false } }));
    await settle();
    expect(text(rowFor(container, 'node_modules'))).toContain('Queued');
    // A read that started after the queue speaks for it.
    h.resources = { kind: 'ok', data: { rows: FIXTURE_RESOURCES, truncated: false } };
    sendAction.mockImplementationOnce(async () => ({ kind: 'refused', reason: 'stale', status: 409 }));
    await act(async () => button(rowFor(container, 'seorak-compact-sync-*'), 'Clean Up')!.click());
    await settle();
    expect(readResources).toHaveBeenCalledTimes(3);
    expect(text(rowFor(container, 'node_modules'))).not.toContain('Queued');
  });

  it.each([
    ['forbidden', 'refused the request from this page'],
    ['unavailable', 'This plane does not take fixes. Nothing was queued.'],
    ['invalid', 'Nothing was queued'],
    ['busy', 'could not take the request right now'],
    ['refused', 'Seorak answered without queuing the request. Nothing was queued.'],
  ] as const)('says what a %s refusal means and queues nothing', async (reason, words) => {
    h.send = { kind: 'refused', reason, status: null };
    const container = await render();
    await act(async () => button(rowFor(container, 'node_modules'), 'Clean Up')!.click());
    await settle();
    expect(text(container)).toContain(words);
    expect(text(rowFor(container, 'node_modules'))).not.toContain('Queued');
    expect(button(rowFor(container, 'node_modules'), 'Clean Up')!.disabled).toBe(false);
  });

  it('says plainly when nothing can act on the item now, with no queued state and no re-read', async () => {
    h.send = { kind: 'refused', reason: 'not_offered', status: 409 };
    const container = await render();
    const reads = () => [readFootprint, readResources, readLeaks].map((read) => read.mock.calls.length);
    const before = reads();
    await act(async () => button(rowFor(container, 'node_modules'), 'Clean Up')!.click());
    await settle();
    expect(text(container)).toContain('Seorak cannot do this for this item now, so nothing was queued.');
    expect(text(container)).not.toContain('changed since it was read');
    expect(reads()).toEqual(before);
    const row = rowFor(container, 'node_modules');
    expect(text(row)).not.toContain('Queued');
    expect(button(row, 'Clean Up')!.disabled).toBe(false);
    expect(button(row, 'Auto Clean')!.disabled).toBe(false);
  });
});

const count = (n: number): string => n.toLocaleString();

describe('FootprintView, temp groups and machine kinds', () => {
  it("shows a group row's floor with its entry counts, what is reclaimable, and the fix it names", async () => {
    const container = await render();
    const row = rowFor(container, '$TMP/live-git-*');
    // The floor in the size column; the counts and what is reclaimable under the label.
    expect(text(row.querySelector('[data-cell="size"]'))).toMatch(/^at least [\d.]+ (GB|MB)$/);
    expect(text(row.querySelector('[data-cell="group"]'))).toBe(
      `${count(31_511)} entries, ${count(15_577)} measured, ${count(12_040)} reclaimable (16.1 GB)`,
    );
    expect(row.querySelector('[data-cell="label"]')!.parentElement).toBe(
      row.querySelector('[data-cell="group"]')!.parentElement,
    );
    expect(buttons(row).map((b) => text(b))).toEqual(['Clean Up']);
  });

  it('says none reclaimable on a group whose members are all held back, with the reason beside it', async () => {
    const container = await render();
    const row = rowFor(container, '$TMP/pytest-*');
    expect(text(row.querySelector('[data-cell="group"]'))).toBe('46 entries, 46 measured, none reclaimable');
    expect(text(row.querySelector('[data-cell="state"]'))).toContain('Changed recently');
    expect(buttons(row)).toHaveLength(0);
  });

  it('says nothing about what is reclaimable where the count was not established', async () => {
    const container = await render();
    const row = rowFor(container, '$TMP/audit-*');
    expect(text(row.querySelector('[data-cell="group"]'))).toBe(`${count(2_204)} entries, ${count(1_930)} measured`);
    expect(text(row.querySelector('[data-cell="state"]'))).toContain('A check could not run');
    expect(text(row)).not.toContain('reclaimable');
    expect(buttons(row)).toHaveLength(0);
    expect(text(rowFor(container, 'other temp entries').querySelector('[data-cell="group"]'))).toBe(
      '812 entries, 812 measured',
    );
  });

  it('offers nothing on other temp entries', async () => {
    const container = await render();
    expect(buttons(rowFor(container, 'other temp entries'))).toHaveLength(0);
  });

  it('draws no group line on a row that is not a group', async () => {
    const container = await render();
    expect(rowFor(container, 'pnpm store').querySelector('[data-cell="group"]')).toBeNull();
  });

  it.each([
    ['a field it does not know', { members: 3, measuredMembers: 1, eligible: 1, eligibleBytes: 10, oldestBornAt: 1 }],
    ['none eligible yet bytes above 0', { members: 3, measuredMembers: 1, eligible: 0, eligibleBytes: 10 }],
  ])('shows a group it cannot read with no buttons, and says so: %s', async (_label, group) => {
    h.resources = {
      kind: 'ok',
      data: {
        rows: FIXTURE_RESOURCES.map((r) =>
          r.label === '$TMP/live-git-*' ? ({ ...r, group } as unknown as typeof r) : r,
        ),
        truncated: false,
      },
    };
    const container = await render();
    const row = rowFor(container, '$TMP/live-git-*');
    expect(buttons(row)).toHaveLength(0);
    expect(text(row.querySelector('[data-cell="group"]'))).toBe('Entry counts not readable here');
  });

  it('names the machine temp files layer as a floor with its unmeasured count', async () => {
    const container = await render();
    const layer = container.querySelector('[data-summary-machine="test-harness-temp_dir"]');
    expect(text(layer)).toContain('temp files');
    expect(text(layer)).toContain('at least');
    expect(text(layer)).toContain('1 not measured');
  });

  it('names an unknown machine kind by its plain name', async () => {
    h.footprint = {
      kind: 'ok',
      data: {
        ...FIXTURE_FOOTPRINT,
        machine: {
          layers: [
            ...FIXTURE_FOOTPRINT.machine.layers,
            { tool: 'unknown', kind: 'gpu_shader_cache', totals: FIXTURE_FOOTPRINT.machine.layers[0]!.totals },
          ],
        },
      } as unknown as FootprintReading,
    };
    const container = await render();
    expect(text(container.querySelector('[data-summary-machine="unknown-gpu_shader_cache"]'))).toContain(
      'gpu shader cache',
    );
  });
});

describe("FootprintView, a row's last outcome", () => {
  const LOCK = FIXTURE_RESOURCES.find((row) => row.label === '.claude/worktrees/old-fix')!;
  const withLock = (overrides: object) => {
    h.resources = {
      kind: 'ok',
      data: { rows: FIXTURE_RESOURCES.map((row) => (row === LOCK ? { ...row, ...overrides } : row)), truncated: false },
    };
  };

  it('says how the last fix request ended and when, in the words seorak reclaim plan says, never a code', async () => {
    expect(LOCK.lastOutcome).toMatchObject({ outcome: 'skipped', left: ['git_running'] });
    const container = await render();
    const line = rowFor(container, '.claude/worktrees/old-fix').querySelector('[data-cell="last-outcome"]');
    expect(text(line)).toBe(`Last outcome ${formatRelativeTime(LOCK.lastOutcome!.at)}: ${lastOutcomeWords(LOCK)}`);
    expect(text(line)).toContain(
      'Skipped. A git process was running, so the lock was left in place. Git runs often while an agent runs its tests; run this again when none is.',
    );
    expect(text(line)).not.toMatch(/_/);
  });

  it('draws no outcome line for a row with none recorded, so every such row reads as before', async () => {
    const container = await render();
    const byRef = new Map(FIXTURE_RESOURCES.map((row) => [row.resourceRef, row]));
    const drawn = [...container.querySelectorAll<HTMLElement>('[data-resource-row]')];
    expect(drawn.length).toBeGreaterThan(0);
    for (const el of drawn) {
      const row = byRef.get(el.dataset.resourceRow!)!;
      const line = el.querySelector('[data-cell="last-outcome"]');
      if (row.lastOutcome === null) expect(line, row.label).toBeNull();
      else expect(line, row.label).not.toBeNull();
    }
  });

  it('says Queued instead while a newer request is queued for the row', async () => {
    withLock({ pending: { requestRef: `req_${'f'.repeat(32)}`, queuedAt: new Date().toISOString() } });
    const container = await render();
    const row = rowFor(container, '.claude/worktrees/old-fix');
    expect(text(row)).toContain('Queued');
    expect(row.querySelector('[data-cell="last-outcome"]')).toBeNull();
  });

  it('says an outcome it has no words for as such, and still lists the row and the page', async () => {
    withLock({ lastOutcome: { at: new Date().toISOString(), outcome: 'paused', reason: null, left: [] } });
    const container = await render();
    const line = rowFor(container, '.claude/worktrees/old-fix').querySelector('[data-cell="last-outcome"]');
    expect(text(line)).toBe(`Last outcome: ${UNREADABLE_OUTCOME_WORDS}`);
    expect(container.querySelectorAll('[data-resource-row]').length).toBe(FIXTURE_RESOURCES.length);
  });

  it('places the demo done outcome on a built-fix temp group row and never on the unbuilt pnpm store row', async () => {
    const group = FIXTURE_RESOURCES.find((row) => row.label === '$TMP/live-git-*')!;
    const pnpm = FIXTURE_RESOURCES.find((row) => row.label === 'pnpm store')!;
    expect(pnpm.lastOutcome).toBeNull();
    expect(group.lastOutcome).toMatchObject({ outcome: 'done', reason: null, left: [] });
    const container = await render();
    expect(rowFor(container, 'pnpm store').querySelector('[data-cell="last-outcome"]')).toBeNull();
    const groupLine = rowFor(container, '$TMP/live-git-*').querySelector('[data-cell="last-outcome"]');
    expect(text(groupLine)).toBe(`Last outcome ${formatRelativeTime(group.lastOutcome!.at)}: Done.`);
  });
});
