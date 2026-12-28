import { useCallback, useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import {
  ACCOUNT_QUOTA_CAPABILITIES,
  type AccountProfileAgent,
  type AccountQuotaWindowReading,
  type LocalAccountHeadroomHint,
  type LocalAccountProfileStatus,
  type LocalAccountsSnapshot,
} from '@seorak/types';
import OutlineActionButton from '../../components/controls/OutlineActionButton.js';
import SegmentedControl from '../../components/SegmentedControl/SegmentedControl.js';
import glassTrigger from '../../components/controls/glassTrigger.module.css';
import supCount from '../../components/controls/supCount.module.css';
import glass from '../../components/surface/glass.module.css';
import {
  fetchLocalAccounts,
  refreshAccountQuotasApi,
} from '../../lib/accountsApi.js';
import { navigateToSettings } from '../../lib/router.js';
import { count } from '../../lib/voice/index.js';
import styles from './AccountsQuotaStrip.module.css';

interface AccountsQuotaStripProps {
  /** Optional injected snapshot for deterministic rendering in tests. */
  initialSnapshot?: LocalAccountsSnapshot;
  /** Optional active account scope filter (when 2+ profiles exist). */
  selectedAccountRef?: string | null;
  /** Toggle account scope filter on Overview (tell-only, no leaderboard). */
  onSelectAccount?: (account: { accountRef: string; label: string } | null) => void;
}

function agentDisplayName(agent: AccountProfileAgent): string {
  switch (agent) {
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'gemini-cli':
      return 'Gemini CLI';
    case 'cursor':
      return 'Cursor';
    case 'antigravity':
      return 'Antigravity';
    case 'opencode':
      return 'OpenCode';
  }
}

function formatResetShort(resetsAt: string, nowMs: number): string {
  const diffMs = Date.parse(resetsAt) - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'now';
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${Math.max(1, minutes)}m`;
}

function formatTokensCompact(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(1)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(0)}k`;
  return String(tokens);
}

function honestEmptyReason(account: LocalAccountProfileStatus): string {
  const cap = ACCOUNT_QUOTA_CAPABILITIES[account.agent];
  if (cap.supportsOptInQuotaPolling) {
    if (!account.quotaPollingEnabled) return 'Quota polling off';
    if (account.quotaPollError === 'keychain_denied') return 'Keychain access denied';
    if (account.quotaPollStatus === 'reauth-required') return 'CLI login expired';
    if (account.quotaPollStatus === 'rate-limited') return 'Rate limited';
    if (account.quotaPollStatus === 'unavailable') return 'No CLI login';
    if (account.quotaPollStatus === 'error') return 'Probe unavailable';
    return 'Waiting for poll';
  }
  if (cap.supportsPassiveQuota) {
    return 'No active window';
  }
  return 'No provider ratio';
}

function WindowCell({
  label,
  reading,
  nowMs,
  fallbackText,
  fallbackTitle,
}: {
  label: string;
  reading: AccountQuotaWindowReading | null;
  nowMs: number;
  fallbackText: string;
  fallbackTitle?: string | undefined;
}) {
  if (!reading) {
    return (
      <td className={styles.windowCell}>
        <span className={styles.honestEmptyText} title={fallbackTitle}>
          {fallbackText}
        </span>
      </td>
    );
  }
  const pct = Math.max(0, Math.min(100, Math.round(reading.usedPercent)));
  const isBlocked = reading.usedPercent >= 95;
  const isCaution = !isBlocked && reading.usedPercent >= 85;
  const resetText = formatResetShort(reading.resetsAt, nowMs);

  return (
    <td className={styles.windowCell}>
      <span className={styles.windowGroup}>
        <span
          className={clsx(
            styles.pctValue,
            isBlocked && styles.pctBlocked,
            isCaution && styles.pctCaution,
          )}
        >
          {pct}%
        </span>
        <span
          className={styles.microTrack}
          role="progressbar"
          aria-label={`${label} utilization`}
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span
            className={clsx(
              styles.microFill,
              isBlocked && styles.microFillBlocked,
              isCaution && styles.microFillCaution,
            )}
            style={{ width: `${pct}%` }}
          />
        </span>
        <span
          className={styles.resetTime}
          title={`Resets in ${resetText}${reading.freshness === 'stale' ? ' (cached)' : ''}`}
        >
          {resetText}
        </span>
      </span>
    </td>
  );
}

export default function AccountsQuotaStrip({
  initialSnapshot,
  selectedAccountRef = null,
  onSelectAccount,
}: AccountsQuotaStripProps) {
  const [snapshot, setSnapshot] = useState<LocalAccountsSnapshot | null>(
    initialSnapshot ?? null,
  );
  const [unavailable, setUnavailable] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [agentFilter, setAgentFilter] = useState<AccountProfileAgent | 'all'>('all');
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (initialSnapshot) {
      setSnapshot(initialSnapshot);
      return;
    }
    const controller = new AbortController();
    fetchLocalAccounts(controller.signal)
      .then((res) => {
        if (res.status === 'ready') {
          setSnapshot(res.data);
          setUnavailable(false);
        } else if (res.status === 'unavailable') {
          setUnavailable(true);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [initialSnapshot]);

  // Keep reset countdowns fresh every minute without network traffic.
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const copyCommand = useCallback((id: string, command: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(command).catch(() => {});
    }
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((current) => (current === id ? null : current));
    }, 1800);
  }, []);

  const handleRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const res = await refreshAccountQuotasApi();
      if (res.ok && res.data.snapshot) {
        setSnapshot(res.data.snapshot);
        setNowMs(Date.now());
      } else if (!res.ok) {
        setRefreshError(res.error);
      }
    } finally {
      setRefreshing(false);
    }
  }, [refreshing]);

  const openAccountsSettings = useCallback(() => {
    navigateToSettings('accounts');
  }, []);

  const availableAgents = useMemo(() => {
    const list = snapshot?.accounts ?? [];
    const seen = new Set<AccountProfileAgent>();
    const out: AccountProfileAgent[] = [];
    for (const item of list) {
      if (!seen.has(item.agent)) {
        seen.add(item.agent);
        out.push(item.agent);
      }
    }
    return out;
  }, [snapshot]);

  const effectiveAgentFilter: AccountProfileAgent | 'all' =
    agentFilter !== 'all' && availableAgents.includes(agentFilter)
      ? agentFilter
      : 'all';

  if (unavailable || !snapshot) return null;

  const { accounts, mostHeadroom, mostHeadroomByAgent, efficiency7d } = snapshot;

  const allHeadroomHints: LocalAccountHeadroomHint[] =
    Array.isArray(mostHeadroomByAgent) && mostHeadroomByAgent.length > 0
      ? mostHeadroomByAgent
      : mostHeadroom
        ? [mostHeadroom]
        : [];

  const visibleAccounts =
    effectiveAgentFilter === 'all'
      ? accounts
      : accounts.filter((a) => a.agent === effectiveAgentFilter);

  const visibleHeadroomHints =
    effectiveAgentFilter === 'all'
      ? allHeadroomHints
      : allHeadroomHints.filter((h) => h.agent === effectiveAgentFilter);

  const countByAgent = new Map<AccountProfileAgent, number>();
  for (const acc of accounts) {
    countByAgent.set(acc.agent, (countByAgent.get(acc.agent) ?? 0) + 1);
  }
  const headroomWinnerRefs = new Set(
    allHeadroomHints
      .filter(
        (hint) =>
          (countByAgent.get(hint.agent) ?? 0) >= 2 || allHeadroomHints.length === 1,
      )
      .map((hint) => hint.accountRef),
  );

  const efficiencyItems: string[] = [];
  if (efficiency7d) {
    if (efficiency7d.totalMonthlyPlanUsd !== null && efficiency7d.totalMonthlyPlanUsd > 0) {
      efficiencyItems.push(
        `$${Math.round(efficiency7d.totalMonthlyPlanUsd).toLocaleString()}/mo across ${count(efficiency7d.pricedProfileCount, 'plan')}`,
      );
    }
    if (efficiency7d.underutilizedProfileCount > 0) {
      efficiencyItems.push(
        `${count(efficiency7d.underutilizedProfileCount, 'account')} under 30% weekly peak`,
      );
    }
    if (efficiency7d.capHitCount7d > 0) {
      efficiencyItems.push(`${count(efficiency7d.capHitCount7d, 'cap hit')} in 7d`);
    }
    if (efficiency7d.midTaskSwitchCount7d > 0) {
      efficiencyItems.push(
        `${count(efficiency7d.midTaskSwitchCount7d, 'limit-driven switch')} in 7d`,
      );
    }
  }

  return (
    <section
      className={styles.section}
      aria-label="Connected AI accounts and quota headroom"
    >
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <h2 className={styles.title}>
            Accounts
            {accounts.length > 0 ? (
              <sup className={supCount.supCount}>{accounts.length}</sup>
            ) : null}
          </h2>
        </div>
        <div className={styles.headerActions}>
          {accounts.some(
            (a) =>
              ACCOUNT_QUOTA_CAPABILITIES[a.agent].supportsOptInQuotaPolling &&
              a.quotaPollingEnabled,
          ) ? (
            <button
              type="button"
              className={styles.textAction}
              onClick={() => void handleRefresh()}
              disabled={refreshing}
            >
              {refreshing ? 'Refreshing...' : 'Refresh Quotas'}
            </button>
          ) : null}
          <button
            type="button"
            className={styles.textAction}
            onClick={openAccountsSettings}
          >
            {accounts.length > 0 ? 'Manage Accounts' : 'Connect Accounts'}
          </button>
        </div>
      </div>

      {accounts.length === 0 ? (
        <div className={styles.emptyState}>
          <p className={styles.emptyCopy}>
            Connect local Claude, Codex, Antigravity, Gemini, Cursor, or OpenCode profiles to track quota headroom and session activity side by side.
          </p>
          <OutlineActionButton size="sm" onClick={openAccountsSettings}>
            Scan Local Profiles
          </OutlineActionButton>
        </div>
      ) : (
        <>
          {availableAgents.length >= 2 ? (
            <SegmentedControl<AccountProfileAgent | 'all'>
              value={effectiveAgentFilter}
              onChange={setAgentFilter}
              role="tablist"
              size="sm"
              ariaLabel="Filter accounts by agent"
              className={styles.agentFilterBar}
              options={[
                { value: 'all', label: `All (${accounts.length})` },
                ...availableAgents.map((agent) => ({
                  value: agent,
                  label: `${agentDisplayName(agent)} (${countByAgent.get(agent) ?? 0})`,
                })),
              ]}
            />
          ) : null}

          {visibleHeadroomHints.length > 0 ? (
            <div className={styles.headroomList} role="status">
              {visibleHeadroomHints.map((hint) => {
                const copyKey = `headroom:${hint.agent}`;
                const showAgentScope = visibleHeadroomHints.length > 1;
                return (
                  <div key={hint.agent} className={styles.headroomRow}>
                    <div className={styles.headroomCopy}>
                      <span className={styles.headroomKicker}>
                        {showAgentScope
                          ? `Most Headroom (${agentDisplayName(hint.agent)})`
                          : 'Most Headroom Right Now'}
                      </span>
                      <span className={styles.headroomName}>{hint.label}</span>
                      <span className={styles.headroomDetail}>
                        {Math.round(hint.remainingUpperBoundPercent)}% remaining on{' '}
                        {hint.limitingWindow === 'rolling-5h' ? '5h' : '7d'}
                      </span>
                    </div>
                    {hint.launchCommand ? (
                      <button
                        type="button"
                        className={clsx(
                          glassTrigger.glassTrigger,
                          glass.sheet,
                          glass.rim,
                          styles.launchTrigger,
                        )}
                        onClick={() =>
                          copyCommand(copyKey, hint.launchCommand ?? '')
                        }
                        title={`Copy launch command: ${hint.launchCommand}`}
                      >
                        <code className={styles.launchCode}>
                          {hint.launchCommand}
                        </code>
                        <span className={styles.launchCopyWord}>
                          {copiedId === copyKey ? 'Copied' : 'Copy'}
                        </span>
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          <div className={styles.tableScroll}>
            <table className={styles.dataTable}>
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Live</th>
                  <th className={styles.windowColHead}>5h Window</th>
                  <th className={styles.windowColHead}>7d Window</th>
                  <th className={styles.actionCol} />
                </tr>
              </thead>
              <tbody>
                {visibleAccounts.map((account) => {
                  const cap = ACCOUNT_QUOTA_CAPABILITIES[account.agent];
                  const isBest = headroomWinnerRefs.has(account.accountRef);
                  const hasAnyWindow =
                    account.windows.rolling5h !== null || account.windows.weekly !== null;
                  const passive5h = cap.hasTokens
                    ? `${formatTokensCompact(account.captured5hTokens)} tok`
                    : null;
                  const passive7d = cap.hasTokens
                    ? `${formatTokensCompact(account.captured7dTokens)} tok`
                    : null;
                  const empty5h = hasAnyWindow
                    ? (passive5h ?? '--')
                    : passive5h
                      ? `${honestEmptyReason(account)}, ${passive5h}`
                      : honestEmptyReason(account);
                  const empty7d = hasAnyWindow ? '--' : (passive7d ?? '--');
                  const emptyTitle =
                    !hasAnyWindow && account.quotaPollDiagnostic
                      ? account.quotaPollDiagnostic
                      : undefined;

                  const isSelected = selectedAccountRef === account.accountRef;
                  const canFilter = accounts.length >= 2 && typeof onSelectAccount === 'function';

                  return (
                    <tr
                      key={account.accountRef}
                      className={clsx(styles.row, isSelected && styles.rowSelected)}
                    >
                      <td>
                        <div className={styles.accountCell}>
                          <span className={styles.accountTop}>
                            {canFilter ? (
                              <button
                                type="button"
                                className={styles.accountFilterBtn}
                                aria-pressed={isSelected}
                                onClick={() =>
                                  onSelectAccount(
                                    isSelected
                                      ? null
                                      : { accountRef: account.accountRef, label: account.label },
                                  )
                                }
                                title={
                                  isSelected
                                    ? 'Clear account filter'
                                    : `Filter live sessions to ${account.label}`
                                }
                              >
                                {account.label}
                              </button>
                            ) : (
                              <span className={styles.accountName} title={account.label}>
                                {account.label}
                              </span>
                            )}
                            {isBest ? (
                              <span className={styles.bestWord}>Most Headroom</span>
                            ) : null}
                          </span>
                          <span className={styles.agentSub}>
                            {agentDisplayName(account.agent)}
                            {hasAnyWindow && passive5h ? `, ${passive5h} in 5h` : ''}
                          </span>
                        </div>
                      </td>
                      <td>
                        {account.activeSessionCount > 0 ? (
                          <span className={styles.liveWord}>
                            {account.activeSessionCount} active
                          </span>
                        ) : (
                          <span className={styles.idleWord}>--</span>
                        )}
                      </td>
                      <WindowCell
                        label="5h"
                        reading={account.windows.rolling5h}
                        nowMs={nowMs}
                        fallbackText={empty5h}
                        fallbackTitle={emptyTitle}
                      />
                      <WindowCell
                        label="7d"
                        reading={account.windows.weekly}
                        nowMs={nowMs}
                        fallbackText={empty7d}
                        fallbackTitle={emptyTitle}
                      />
                      <td className={styles.actionCol}>
                        {account.launchCommand ? (
                          <button
                            type="button"
                            className={styles.rowCopyAction}
                            onClick={() =>
                              copyCommand(account.accountRef, account.launchCommand ?? '')
                            }
                            title={`Copy: ${account.launchCommand}`}
                          >
                            {copiedId === account.accountRef ? 'Copied' : 'Copy Launch'}
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {refreshError ? (
            <p className={styles.efficiencyFoot} role="alert">
              Quota refresh failed: {refreshError}
            </p>
          ) : null}

          {efficiencyItems.length > 0 ? (
            <p className={styles.efficiencyFoot} role="note">
              {efficiencyItems.join(' / ')}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
