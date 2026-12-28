// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyOverview } from '../../lib/schemas/common.js';
import type { OverviewSnapshot, ProjectRollup } from '../../lib/apiSchemas.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  overview: null as OverviewSnapshot | null,
  navigate: vi.fn(),
  navigateToCompare: vi.fn(),
  navigateToReplay: vi.fn(),
  navigateToSettings: vi.fn(),
  setQueryParam: vi.fn(),
  setOverviewRange: vi.fn(),
  forceRefresh: vi.fn(),
  setTheme: vi.fn(),
}));

vi.mock('../../lib/stores/polling.js', () => ({
  usePollingStore: <T,>(
    selector: (s: { overviewData: OverviewSnapshot | null; liveSessions: null }) => T,
  ): T => selector({ overviewData: mocks.overview, liveSessions: null }),
  setOverviewRange: mocks.setOverviewRange,
  forceRefresh: mocks.forceRefresh,
}));

vi.mock('zustand/react/shallow', () => ({
  useShallow: <T,>(selector: T): T => selector,
}));

vi.mock('../../lib/router.js', () => ({
  navigate: mocks.navigate,
  navigateToCompare: mocks.navigateToCompare,
  navigateToReplay: mocks.navigateToReplay,
  navigateToSettings: mocks.navigateToSettings,
  setQueryParam: mocks.setQueryParam,
}));

vi.mock('../../hooks/useOverview.js', () => ({
  useAllowedRanges: () => [7, 30, 90] as const,
}));

vi.mock('../../lib/useTheme.js', () => ({
  useTheme: () => ({ resolved: 'light', theme: 'light', setTheme: mocks.setTheme }),
}));

import { CommandPaletteProvider } from './CommandPaletteProvider.js';
import CommandPalette from './CommandPalette.js';

function makeProject(project: string, repoId: string): ProjectRollup {
  return {
    project,
    repoId,
    sessions: 4,
    sessionsDelta: null,
    activeSessions: 0,
    toolCalls: 12,
    tokensTotal: 1000,
    costUsd: 1.5,
    lastEventAt: '2026-07-05T00:00:00.000Z',
    errorRate: null,
    cacheReuseRatio: null,
    shipRate: null,
    oneShotRate: null,
    costDelta: null,
    endReasons: [],
    stuckness: { rate: null, stuckCount: 0, inFlight: 0, stuckSessionIds: [] },
    byTool: [],
    byModel: [],
    byAgent: [],
    hourlyDistribution: [],
    lineSurvival: null,
    endReasonsByHour: [],
    codebaseFiles: [],
    codebaseDirectories: [],
    codebaseRework: [],
    verification: [],
    agentOutcomes: [],
    agentOutcomesUnusable: 0,
    agentModels: [],
    agentDaily: [],
    dailyTrends: [],
    agentHourly: [],
    cacheReadTokens: 0,
    cacheInputTokens: 0,
  };
}

function mountPalette() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <CommandPaletteProvider>
        <CommandPalette />
      </CommandPaletteProvider>,
    );
  });
  return {
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

afterEach(() => {
  mocks.overview = null;
  mocks.navigate.mockClear();
  mocks.navigateToCompare.mockClear();
  mocks.navigateToReplay.mockClear();
  mocks.setQueryParam.mockClear();
  mocks.setOverviewRange.mockClear();
  mocks.forceRefresh.mockClear();
  mocks.setTheme.mockClear();
  document.body.innerHTML = '';
});

describe('CommandPalette', () => {
  it('opens immediately on Cmd+P and closes on Escape', () => {
    const { unmount } = mountPalette();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', metaKey: true }));
    });
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    const dialog = document.querySelector('[role="dialog"]')!;
    act(() => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    unmount();
  });

  it('filters projects and jumps directly by stable repoId on click', () => {
    const ov = createEmptyOverview(7);
    ov.usage.projects = [makeProject('seorak', 'repo-seorak')];
    mocks.overview = ov;

    const { unmount } = mountPalette();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true }));
    });

    const option = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (btn) => btn.textContent?.includes('seorak'),
    );
    expect(option).toBeDefined();

    act(() => {
      option!.click();
    });

    expect(mocks.navigate).toHaveBeenCalledWith('project', 'repo-seorak');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    unmount();
  });
});
