// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const freshnessState = {
  generatedAt: '2026-12-20T18:00:00.000Z',
  status: 'ok' as 'ok' | 'stale' | 'error' | 'idle',
};

vi.mock('../../hooks/useOverview.js', () => ({
  useLiveFreshness: () => freshnessState,
}));

vi.mock('../../lib/relativeTime.js', () => ({
  formatRelativeTime: () => 'just now',
}));

import LiveFreshness from './LiveFreshness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function render(node: React.ReactNode) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  return {
    container,
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('LiveFreshness (dot-free Ambient Instrument readout)', () => {
  it('renders a quiet dot-free live readout when healthy', () => {
    freshnessState.generatedAt = '2026-12-20T18:00:00.000Z';
    freshnessState.status = 'ok';
    const view = render(<LiveFreshness />);
    const el = view.container.querySelector('[data-testid="live-freshness"]');
    expect(el).not.toBeNull();
    expect(el?.getAttribute('data-status')).toBe('live');
    expect(el?.textContent).toContain('Live');
    expect(el?.textContent).toContain('Updated just now');
    // Zero pulsing dot element
    expect(view.container.querySelector('[class*="dot"]')).toBeNull();
    view.unmount();
  });

  it('renders a degraded reconnecting readout when stale or errored', () => {
    freshnessState.generatedAt = '2026-12-20T18:00:00.000Z';
    freshnessState.status = 'stale';
    const view = render(<LiveFreshness />);
    const el = view.container.querySelector('[data-testid="live-freshness"]');
    expect(el?.getAttribute('data-status')).toBe('degraded');
    expect(el?.textContent).toContain('Reconnecting');
    expect(el?.textContent).toContain('Updated just now');
    view.unmount();
  });

  it('renders nothing when generatedAt is empty', () => {
    freshnessState.generatedAt = '';
    const view = render(<LiveFreshness />);
    expect(view.container.textContent).toBe('');
    view.unmount();
  });
});
