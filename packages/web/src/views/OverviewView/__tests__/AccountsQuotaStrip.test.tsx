// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalAccountsSnapshot } from '@seorak/types';
import AccountsQuotaStrip from '../AccountsQuotaStrip.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function render(ui: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(ui);
  });
  return {
    container,
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function buildFixtureSnapshot(): LocalAccountsSnapshot {
  const now = Date.now();
  const iso = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  const observed = iso(-2);

  return {
    generatedAt: new Date(now).toISOString(),
    quotaPollingAvailable: true,
    accounts: [
      {
        accountRef: 'acct_11111111111111111111111111111111',
        agent: 'claude-code',
        label: 'Claude 20x #1',
        configDir: '~/.claude',
        launchCommand: 'claude',
        isDefault: true,
        hookStatus: 'bound',
        hooksBound: 8,
        hooksExpected: 8,
        quotaPollingEnabled: true,
        quotaPollStatus: 'ok',
        quotaPollError: null,
        lastPolledAt: observed,
        nextPollAfter: iso(3),
        activeSessionCount: 2,
        captured5hTokens: 2_500_000,
        captured7dTokens: 15_000_000,
        captured5hCostUsd: 10.5,
        captured7dCostUsd: 62.0,
        windows: {
          rolling5h: {
            window: 'rolling-5h',
            usedPercent: 89,
            remainingUpperBoundPercent: 11,
            resetsAt: iso(95),
            observedAt: observed,
            freshness: 'fresh',
            source: 'provider-reported',
          },
          weekly: {
            window: 'weekly',
            usedPercent: 60,
            remainingUpperBoundPercent: 40,
            resetsAt: iso(3 * 24 * 60),
            observedAt: observed,
            freshness: 'fresh',
            source: 'provider-reported',
          },
        },
        lastActivityAt: iso(-1),
        addedAt: iso(-10 * 24 * 60),
      },
      {
        accountRef: 'acct_22222222222222222222222222222222',
        agent: 'claude-code',
        label: 'Claude 20x #2',
        configDir: '~/.claude-2',
        launchCommand: 'CLAUDE_CONFIG_DIR=~/.claude-2 claude',
        isDefault: false,
        hookStatus: 'bound',
        hooksBound: 8,
        hooksExpected: 8,
        quotaPollingEnabled: true,
        quotaPollStatus: 'ok',
        quotaPollError: null,
        lastPolledAt: observed,
        nextPollAfter: iso(3),
        activeSessionCount: 0,
        captured5hTokens: 300_000,
        captured7dTokens: 4_000_000,
        captured5hCostUsd: 1.2,
        captured7dCostUsd: 14.0,
        windows: {
          rolling5h: {
            window: 'rolling-5h',
            usedPercent: 10,
            remainingUpperBoundPercent: 90,
            resetsAt: iso(240),
            observedAt: observed,
            freshness: 'fresh',
            source: 'provider-reported',
          },
          weekly: {
            window: 'weekly',
            usedPercent: 15,
            remainingUpperBoundPercent: 85,
            resetsAt: iso(5 * 24 * 60),
            observedAt: observed,
            freshness: 'fresh',
            source: 'provider-reported',
          },
        },
        lastActivityAt: iso(-40),
        addedAt: iso(-10 * 24 * 60),
      },
      {
        accountRef: 'acct_33333333333333333333333333333333',
        agent: 'claude-code',
        label: 'Claude 20x #3',
        configDir: '~/.claude-3',
        launchCommand: 'CLAUDE_CONFIG_DIR=~/.claude-3 claude',
        isDefault: false,
        hookStatus: 'bound',
        hooksBound: 8,
        hooksExpected: 8,
        quotaPollingEnabled: false,
        quotaPollStatus: 'disabled',
        quotaPollError: null,
        lastPolledAt: null,
        nextPollAfter: null,
        activeSessionCount: 0,
        captured5hTokens: 1_200_000,
        captured7dTokens: 8_500_000,
        captured5hCostUsd: 4.1,
        captured7dCostUsd: 29.0,
        windows: {
          rolling5h: null,
          weekly: null,
        },
        lastActivityAt: iso(-60),
        addedAt: iso(-8 * 24 * 60),
      },
    ],
    mostHeadroom: {
      accountRef: 'acct_22222222222222222222222222222222',
      agent: 'claude-code',
      label: 'Claude 20x #2',
      launchCommand: 'CLAUDE_CONFIG_DIR=~/.claude-2 claude',
      limitingWindow: 'weekly',
      remainingUpperBoundPercent: 85,
      usedPercent: 15,
      resetsAt: iso(5 * 24 * 60),
      observedAt: observed,
    },
    unidentifiedWindows: [],
  };
}

describe('AccountsQuotaStrip', () => {
  it('renders connected accounts, 5h/7d gauges, honest-empty state, and tell-only headroom copy button', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const view = render(<AccountsQuotaStrip initialSnapshot={buildFixtureSnapshot()} />);
    cleanups.push(view.unmount);

    const text = view.container.textContent ?? '';
    expect(text).toContain('Claude 20x #1');
    expect(text).toContain('Claude 20x #2');
    expect(text).toContain('Claude 20x #3');
    expect(text).toContain('2 active');
    expect(text).toContain('89%');
    expect(text).toContain('Quota polling off');
    expect(text).toContain('1.2M tok');
    expect(text).toContain('Most Headroom Right Now');
    expect(text).toContain('CLAUDE_CONFIG_DIR=~/.claude-2 claude');

    // Clicking the headroom launch command copies the tell-only CLI prefix (ADR 008).
    const headroomBtn = view.container.querySelector(
      'button[title*="CLAUDE_CONFIG_DIR=~/.claude-2 claude"]',
    ) as HTMLButtonElement | null;
    expect(headroomBtn).not.toBeNull();
    act(() => {
      headroomBtn!.click();
    });
    expect(writeText).toHaveBeenCalledWith('CLAUDE_CONFIG_DIR=~/.claude-2 claude');
  });

  it('renders an honest onboarding prompt when zero accounts are connected', () => {
    const emptySnapshot: LocalAccountsSnapshot = {
      generatedAt: new Date().toISOString(),
      quotaPollingAvailable: true,
      accounts: [],
      mostHeadroom: null,
      unidentifiedWindows: [],
    };
    const view = render(<AccountsQuotaStrip initialSnapshot={emptySnapshot} />);
    cleanups.push(view.unmount);

    expect(view.container.textContent).toContain('Scan Local Profiles');
  });

  it('renders separate per-agent headroom hints, filters by agent, and avoids fabricated tokens for Cursor', () => {
    const base = buildFixtureSnapshot();
    const observed = base.generatedAt;
    const multiSnapshot: LocalAccountsSnapshot = {
      ...base,
      accounts: [
        ...base.accounts,
        {
          accountRef: 'acct_44444444444444444444444444444444',
          agent: 'codex',
          label: 'Codex Default',
          configDir: '~/.codex',
          launchCommand: 'codex',
          isDefault: true,
          hookStatus: 'not-applicable',
          hooksBound: 0,
          hooksExpected: 0,
          quotaPollingEnabled: false,
          quotaPollStatus: 'ok',
          quotaPollError: null,
          lastPolledAt: null,
          nextPollAfter: null,
          activeSessionCount: 1,
          captured5hTokens: 450_000,
          captured7dTokens: 2_100_000,
          captured5hCostUsd: 1.5,
          captured7dCostUsd: 7.2,
          windows: {
            rolling5h: {
              window: 'rolling-5h',
              usedPercent: 25,
              remainingUpperBoundPercent: 75,
              resetsAt: new Date(Date.now() + 180 * 60_000).toISOString(),
              observedAt: observed,
              freshness: 'fresh',
              source: 'provider-reported',
            },
            weekly: null,
          },
          lastActivityAt: observed,
          addedAt: observed,
        },
        {
          accountRef: 'acct_55555555555555555555555555555555',
          agent: 'cursor',
          label: 'Cursor Default',
          configDir: '~/.cursor',
          launchCommand: 'cursor .',
          isDefault: true,
          hookStatus: 'bound',
          hooksBound: 7,
          hooksExpected: 7,
          quotaPollingEnabled: false,
          quotaPollStatus: 'unavailable',
          quotaPollError: null,
          lastPolledAt: null,
          nextPollAfter: null,
          activeSessionCount: 1,
          captured5hTokens: 0,
          captured7dTokens: 0,
          captured5hCostUsd: null,
          captured7dCostUsd: null,
          windows: { rolling5h: null, weekly: null },
          lastActivityAt: observed,
          addedAt: observed,
        },
      ],
      mostHeadroomByAgent: [
        base.mostHeadroom!,
        {
          accountRef: 'acct_44444444444444444444444444444444',
          agent: 'codex',
          label: 'Codex Default',
          launchCommand: 'codex',
          limitingWindow: 'rolling-5h',
          remainingUpperBoundPercent: 75,
          usedPercent: 25,
          resetsAt: new Date(Date.now() + 180 * 60_000).toISOString(),
          observedAt: observed,
        },
      ],
    };

    const view = render(<AccountsQuotaStrip initialSnapshot={multiSnapshot} />);
    cleanups.push(view.unmount);

    const text = view.container.textContent ?? '';
    expect(text).toContain('Most Headroom (Claude Code)');
    expect(text).toContain('Most Headroom (Codex)');
    expect(text).toContain('Cursor Default');
    // Cursor has hasTokens=false so it must never fabricate "0 tok".
    expect(text).not.toContain('No provider ratio, 0 tok');

    // Filter down to Codex tab only.
    const codexTab = Array.from(view.container.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes('Codex'),
    ) as HTMLButtonElement | undefined;
    expect(codexTab).toBeDefined();
    act(() => {
      codexTab!.click();
    });
    const filteredText = view.container.textContent ?? '';
    expect(filteredText).toContain('Codex Default');
    expect(filteredText).not.toContain('Claude 20x #1');
  });
});
