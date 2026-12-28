// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Intervention } from '@seorak/types';

vi.mock('../../../lib/stores/auth.js', () => ({
  useAuthStore: (selector: (state: { user: { handle: string; color: string } | null }) => unknown) =>
    selector({ user: { handle: 'alex', color: 'cyan' } }),
}));

vi.mock('../../../components/LiveFreshness/LiveFreshness.js', () => ({
  default: () => null,
}));

vi.mock('../../../chat/ChatTrigger.js', () => ({
  default: () => null,
}));

import CockpitView from '../CockpitView.js';
import { createEmptyOverview } from '../../../lib/apiSchemas.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function renderCockpit(interventions: Intervention[]) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const overview = createEmptyOverview(7);

  const renderWith = (nextInterventions: Intervention[]) => {
    act(() => {
      root.render(
        <CockpitView
          repoId={null}
          title="Overview"
          overview={overview}
          liveSessions={[]}
          interventions={nextInterventions}
          rangeDays={7}
          allowedRanges={[7, 30, 90]}
          onRangeChange={() => {}}
          isStale={false}
        />,
      );
    });
  };

  renderWith(interventions);
  return {
    container,
    rerender: renderWith,
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

afterEach(() => {
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '/dashboard');
});

describe('CockpitView intervention alert banner and Footprint routing', () => {
  it('renders machine_memory alert banner with direct link to /dashboard/footprint and zero stop actions', () => {
    window.history.replaceState(null, '', '/dashboard');
    const memoryFire: Intervention = {
      kind: 'machine_memory',
      sessionId: '',
      project: 'This machine',
      repoId: '',
      triggeredAt: new Date(Date.now() - 60_000).toISOString(),
      signalLabel: 'Memory pressure',
      body: 'macOS memory pressure hit critical with 2.4 GiB available. 2 idle sessions holding 3.6 GiB.',
      deepLink: 'seorak://footprint',
      interruptionLevel: 'active',
    };

    const { container, unmount } = renderCockpit([memoryFire]);
    const banner = container.querySelector('[data-testid="overview-intervention-banner"]');
    expect(banner).not.toBeNull();
    const bannerText = banner?.textContent ?? '';
    expect(bannerText).toContain('Memory pressure');
    expect(bannerText).toContain(
      'macOS memory pressure hit critical with 2.4 GiB available. 2 idle sessions holding 3.6 GiB.',
    );
    // Copy and ADR 008/011 safety invariants: zero em dashes, zero "signal", zero Stop buttons.
    expect(bannerText).not.toContain('\u2014');
    expect(bannerText).not.toMatch(/\bsignals?\b/i);
    expect(bannerText).not.toMatch(/\bstop\b/i);

    const link = banner?.querySelector('a[href="/dashboard/footprint"]') as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link?.textContent).toContain('Open Footprint');

    const pushSpy = vi.spyOn(window.history, 'pushState');
    act(() => {
      link?.click();
    });
    expect(pushSpy.mock.calls[0]?.[2]).toBe('/dashboard/footprint');

    // Also verify the Recent alerts chip inside Receipts links directly to /dashboard/footprint.
    const chipLink = container.querySelector(
      'a[href="/dashboard/footprint"]:not([data-testid="overview-intervention-banner"] a)',
    ) as HTMLAnchorElement | null;
    expect(chipLink).not.toBeNull();
    expect(chipLink?.textContent).toContain('Memory pressure');
    act(() => {
      chipLink?.click();
    });
    expect(window.location.pathname).toBe('/dashboard/footprint');

    pushSpy.mockRestore();
    unmount();
  });

  it('dismisses the current fire and reappears if a newer machine_memory fire arrives', () => {
    const first: Intervention = {
      kind: 'machine_memory',
      sessionId: '',
      project: 'This machine',
      repoId: '',
      triggeredAt: '2026-12-19T14:00:00.000Z',
      signalLabel: 'Memory pressure',
      body: 'Available memory dropped to 3.1 GiB, below the 4 GiB reserve.',
      deepLink: 'seorak://footprint',
      interruptionLevel: 'active',
    };
    const { container, rerender, unmount } = renderCockpit([first]);
    expect(container.querySelector('[data-testid="overview-intervention-banner"]')).not.toBeNull();

    const dismiss = container.querySelector(
      'button[aria-label="Dismiss alert banner"]',
    ) as HTMLButtonElement | null;
    expect(dismiss).not.toBeNull();
    act(() => {
      dismiss?.click();
    });
    expect(container.querySelector('[data-testid="overview-intervention-banner"]')).toBeNull();

    const second: Intervention = {
      ...first,
      triggeredAt: '2026-12-19T14:40:00.000Z',
      body: 'Swap grew by 340 MiB/min over the last 10 minutes with 6.2 GiB available.',
    };
    rerender([second, first]);
    const banner = container.querySelector('[data-testid="overview-intervention-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('Swap grew by 340 MiB/min');

    unmount();
  });

  it('does not render the alert banner when /interventions is empty', () => {
    const { container, unmount } = renderCockpit([]);
    expect(container.querySelector('[data-testid="overview-intervention-banner"]')).toBeNull();
    unmount();
  });
});
