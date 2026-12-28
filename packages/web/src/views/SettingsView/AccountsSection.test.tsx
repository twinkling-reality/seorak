// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalAccountDiscoveryResult, LocalAccountsSnapshot } from '@seorak/types';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mockDiscover = vi.fn();
const mockConnect = vi.fn();
const mockConnectBatch = vi.fn();
const mockConnectAll = vi.fn();
const mockUpdate = vi.fn();
const mockDisconnect = vi.fn();
const mockRefresh = vi.fn();

vi.mock('../../lib/accountsApi.js', () => ({
  fetchLocalAccounts: vi.fn(),
  discoverLocalAccountsApi: (...args: unknown[]) => mockDiscover(...args),
  connectAccountProfile: (...args: unknown[]) => mockConnect(...args),
  connectAccountProfilesBatch: (...args: unknown[]) => mockConnectBatch(...args),
  connectAllDiscoveredAccountsApi: (...args: unknown[]) => mockConnectAll(...args),
  updateAccountProfileApi: (...args: unknown[]) => mockUpdate(...args),
  disconnectAccountProfile: (...args: unknown[]) => mockDisconnect(...args),
  refreshAccountQuotasApi: (...args: unknown[]) => mockRefresh(...args),
}));

import AccountsSection from './AccountsSection.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  vi.clearAllMocks();
});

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

const SNAPSHOT_ONE: LocalAccountsSnapshot = {
  generatedAt: '2026-12-19T12:00:00.000Z',
  quotaPollingAvailable: true,
  accounts: [
    {
      accountRef: 'acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      agent: 'claude-code',
      label: 'Claude 20x #1',
      configDir: '/Users/dev/.claude',
      launchCommand: 'claude',
      isDefault: true,
      hookStatus: 'partial',
      hooksBound: 5,
      hooksExpected: 8,
      quotaPollingEnabled: false,
      quotaPollStatus: 'disabled',
      quotaPollError: null,
      lastPolledAt: null,
      nextPollAfter: null,
      activeSessionCount: 1,
      captured5hTokens: 100_000,
      captured7dTokens: 500_000,
      captured5hCostUsd: 0.4,
      captured7dCostUsd: 2.0,
      windows: { rolling5h: null, weekly: null },
      lastActivityAt: '2026-12-19T11:58:00.000Z',
      addedAt: '2026-12-10T10:00:00.000Z',
    },
  ],
  mostHeadroom: null,
  unidentifiedWindows: [],
};

describe('AccountsSection', () => {
  it('scans local profiles, connects all discovered accounts, toggles polling, and repairs hooks', async () => {
    const discovery: LocalAccountDiscoveryResult = {
      discoveredAt: '2026-12-19T12:00:00.000Z',
      candidates: [
        {
          accountRef: 'acct_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          agent: 'claude-code',
          suggestedLabel: 'Claude Code 2',
          configDir: '/Users/dev/.claude-2',
          launchCommand: 'CLAUDE_CONFIG_DIR=~/.claude-2 claude',
          source: 'sibling-dir',
          alreadyConnected: false,
          hookStatus: 'missing',
          hasCredentialsFile: true,
        },
        {
          accountRef: 'acct_cccccccccccccccccccccccccccccccc',
          agent: 'codex',
          suggestedLabel: 'Codex Default',
          configDir: '/Users/dev/.codex',
          launchCommand: 'codex',
          source: 'default-dir',
          alreadyConnected: false,
          hookStatus: 'not-applicable',
          hasCredentialsFile: true,
        },
      ],
    };
    mockDiscover.mockResolvedValue({ ok: true, data: discovery });
    mockConnectBatch.mockResolvedValue({
      ok: true,
      data: {
        connected: [
          {
            accountRef: 'acct_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            label: 'Claude Code 2',
            agent: 'claude-code',
          },
          {
            accountRef: 'acct_cccccccccccccccccccccccccccccccc',
            label: 'Codex Default',
            agent: 'codex',
          },
        ],
        errors: [],
        snapshot: SNAPSHOT_ONE,
      },
    });
    mockUpdate.mockResolvedValue({
      ok: true,
      data: {
        snapshot: {
          ...SNAPSHOT_ONE,
          accounts: [
            {
              ...SNAPSHOT_ONE.accounts[0]!,
              hookStatus: 'bound',
              hooksBound: 8,
              quotaPollingEnabled: true,
              quotaPollStatus: 'ok',
            },
          ],
        },
      },
    });

    const view = render(<AccountsSection initialSnapshot={SNAPSHOT_ONE} />);
    cleanups.push(view.unmount);

    expect(view.container.textContent).toContain('Local-only profile registry');
    expect(view.container.textContent).toContain('Claude 20x #1');
    expect(view.container.textContent).toContain('5/8 hooks partial');

    // Click Scan local profiles
    const scanBtn = Array.from(view.container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Scan Local Profiles',
    );
    expect(scanBtn).toBeDefined();
    await act(async () => {
      scanBtn!.click();
    });
    expect(mockDiscover).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain('Claude Code 2');
    expect(view.container.textContent).toContain('Codex Default');

    // Click Connect all discovered (2)
    const connectAllBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Connect All Discovered (2)'),
    );
    expect(connectAllBtn).toBeDefined();
    await act(async () => {
      connectAllBtn!.click();
    });
    expect(mockConnectBatch).toHaveBeenCalledTimes(1);

    // Click Repair hooks
    const repairBtn = Array.from(view.container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Repair Hooks',
    );
    expect(repairBtn).toBeDefined();
    await act(async () => {
      repairBtn!.click();
    });
    expect(mockUpdate).toHaveBeenCalledWith('acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', {
      repairHooks: true,
    });
  });

  it('offers 1-click Connect all and renders clear local-only quota diagnostics', async () => {
    const diagSnapshot: LocalAccountsSnapshot = {
      ...SNAPSHOT_ONE,
      accounts: [
        {
          ...SNAPSHOT_ONE.accounts[0]!,
          accountHint: 'Alex (al***x@example.com)',
          quotaPollingEnabled: true,
          quotaPollStatus: 'error',
          quotaPollError: 'keychain_denied',
          quotaPollDiagnostic:
            'macOS Keychain access was denied or locked. Unlock Keychain or allow access to Claude Code credentials, then refresh.',
        },
      ],
    };
    mockConnectAll.mockResolvedValue({
      ok: true,
      data: {
        connected: [
          {
            accountRef: 'acct_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            label: 'Claude Code #2',
            agent: 'claude-code',
          },
        ],
        repaired: [],
        errors: [],
        discovered: { discoveredAt: '2026-12-19T12:00:00.000Z', candidates: [] },
        snapshot: diagSnapshot,
      },
    });

    const view = render(<AccountsSection initialSnapshot={diagSnapshot} />);
    cleanups.push(view.unmount);

    expect(view.container.textContent).toContain('Alex (al***x@example.com)');
    expect(view.container.textContent).toContain('macOS Keychain access was denied or locked');

    const connectAllBtn = Array.from(view.container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Connect All',
    );
    expect(connectAllBtn).toBeDefined();
    await act(async () => {
      connectAllBtn!.click();
    });
    expect(mockConnectAll).toHaveBeenCalledWith({
      quotaPollingEnabled: false,
      repairHooks: true,
    });
  });
});
