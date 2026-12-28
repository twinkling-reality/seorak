import { useState } from 'react';
import clsx from 'clsx';
import {
  ACCOUNT_QUOTA_CAPABILITIES,
  type LocalAccountsSnapshot,
} from '@seorak/types';
import OutlineActionButton from '../../../components/controls/OutlineActionButton.js';
import glassTrigger from '../../../components/controls/glassTrigger.module.css';
import supCount from '../../../components/controls/supCount.module.css';
import Toggle from '../../../components/controls/Toggle.js';
import glass from '../../../components/surface/glass.module.css';
import { AGENT_LABELS, formatHookStatus } from './accountsConstants.js';
import styles from '../AccountsSection.module.css';

interface ConnectedAccountsPanelProps {
  accounts: LocalAccountsSnapshot['accounts'];
  loading: boolean;
  busyKey: string | null;
  copiedId: string | null;
  stripHooksOnRemove: boolean;
  onToggleStripHooks: () => void;
  onCopyCommand: (id: string, command: string) => void;
  onRefreshAll: () => void;
  onRefreshOne: (accountRef: string, label: string) => void;
  onSaveRename: (accountRef: string, label: string) => Promise<boolean>;
  onSaveMonthlyCost: (accountRef: string, cost: string) => Promise<boolean>;
  onTogglePolling: (accountRef: string, nextEnabled: boolean) => void;
  onRepairHooks: (accountRef: string) => void;
  onDisconnect: (accountRef: string, label: string) => void;
}

export function ConnectedAccountsPanel({
  accounts,
  loading,
  busyKey,
  copiedId,
  stripHooksOnRemove,
  onToggleStripHooks,
  onCopyCommand,
  onRefreshAll,
  onRefreshOne,
  onSaveRename,
  onSaveMonthlyCost,
  onTogglePolling,
  onRepairHooks,
  onDisconnect,
}: ConnectedAccountsPanelProps) {
  const [editingRef, setEditingRef] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');
  const [editingCostRef, setEditingCostRef] = useState<string | null>(null);
  const [editingCostValue, setEditingCostValue] = useState('');
  const [confirmDisconnectRef, setConfirmDisconnectRef] = useState<string | null>(null);

  const submitRename = async (accountRef: string) => {
    const ok = await onSaveRename(accountRef, editingLabel);
    if (ok) setEditingRef(null);
  };

  const submitMonthlyCost = async (accountRef: string) => {
    const ok = await onSaveMonthlyCost(accountRef, editingCostValue);
    if (ok) setEditingCostRef(null);
  };

  const requestDisconnect = (accountRef: string, label: string) => {
    if (stripHooksOnRemove && confirmDisconnectRef !== accountRef) {
      setConfirmDisconnectRef(accountRef);
      return;
    }
    setConfirmDisconnectRef(null);
    onDisconnect(accountRef, label);
  };

  return (
    <section className={styles.section} aria-label="Connected accounts">
      <div className={styles.sectionHeader}>
        <div className={styles.sectionHeadingGroup}>
          <h3 className={styles.sectionTitle}>
            Connected Accounts
            {accounts.length > 0 ? (
              <sup className={supCount.supCount}>{accounts.length}</sup>
            ) : null}
          </h3>
          <p className={styles.sectionDesc}>
            Manage labels, hook bindings, copyable launch prefixes, and opt-in cached quota
            polling.
          </p>
        </div>
        {accounts.some(
          (a) =>
            ACCOUNT_QUOTA_CAPABILITIES[a.agent].supportsOptInQuotaPolling &&
            a.quotaPollingEnabled,
        ) ? (
          <div className={styles.sectionActions}>
            <OutlineActionButton
              size="sm"
              onClick={onRefreshAll}
              disabled={busyKey !== null}
            >
              {busyKey === 'refresh-all' ? 'Refreshing...' : 'Refresh quotas'}
            </OutlineActionButton>
          </div>
        ) : null}
      </div>

      {loading ? (
        <p className={styles.sectionDesc}>Loading connected profiles...</p>
      ) : accounts.length === 0 ? (
        <p className={styles.sectionDesc}>
          No accounts connected yet. Scan local profiles above or add a folder below.
        </p>
      ) : (
        <>
          <ul className={styles.list}>
            {accounts.map((account) => {
              const isEditing = editingRef === account.accountRef;
              const needsRepair =
                account.hookStatus === 'missing' || account.hookStatus === 'partial';
              const hookText = formatHookStatus(account);

              return (
                <li key={account.accountRef} className={styles.item}>
                  <div className={styles.itemHeader}>
                    <div className={styles.itemIdentity}>
                      {isEditing ? (
                        <div className={styles.renameRow}>
                          <span className={styles.renameInputWrap}>
                            <input
                              type="text"
                              className={styles.renameInput}
                              value={editingLabel}
                              maxLength={48}
                              aria-label="Account label"
                              onChange={(e) => setEditingLabel(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  void submitRename(account.accountRef);
                                } else if (e.key === 'Escape') {
                                  setEditingRef(null);
                                }
                              }}
                              autoFocus
                            />
                          </span>
                          <button
                            type="button"
                            className={styles.textAction}
                            onClick={() => void submitRename(account.accountRef)}
                            disabled={busyKey !== null}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            className={styles.textAction}
                            onClick={() => setEditingRef(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <span className={styles.profileName}>{account.label}</span>
                      )}

                      <div className={styles.metaLine}>
                        <span>{AGENT_LABELS[account.agent]}</span>
                        {account.accountHint ? (
                          <span title="Transient local-only account hint (never stored or synced)">
                            {account.accountHint}
                          </span>
                        ) : null}
                        <span>{account.configDir}</span>
                        <span
                          className={clsx(
                            account.hookStatus === 'bound' && styles.metaClean,
                            account.hookStatus === 'partial' && styles.metaCaution,
                            account.hookStatus === 'missing' && styles.metaBlocked,
                          )}
                        >
                          {hookText}
                        </span>
                        {account.activeSessionCount > 0 ? (
                          <span className={styles.metaLive}>
                            {account.activeSessionCount} active
                          </span>
                        ) : null}
                        {typeof account.monthlyCostUsd === 'number' ? (
                          <span>${account.monthlyCostUsd}/mo</span>
                        ) : null}
                        {typeof account.weeklyPeakUsedPercent === 'number' ? (
                          <span>7d peak {Math.round(account.weeklyPeakUsedPercent)}%</span>
                        ) : null}
                      </div>
                    </div>

                    {!isEditing ? (
                      <div className={styles.rowActions}>
                        <button
                          type="button"
                          className={styles.textAction}
                          onClick={() => {
                            setEditingRef(account.accountRef);
                            setEditingLabel(account.label);
                          }}
                          disabled={busyKey !== null}
                        >
                          Rename
                        </button>
                        <button
                          type="button"
                          className={styles.textAction}
                          onClick={() => {
                            setEditingCostRef(account.accountRef);
                            setEditingCostValue(
                              typeof account.monthlyCostUsd === 'number'
                                ? String(account.monthlyCostUsd)
                                : '',
                            );
                          }}
                          disabled={busyKey !== null}
                        >
                          {typeof account.monthlyCostUsd === 'number' ? 'Plan Cost' : 'Set Plan Cost'}
                        </button>
                        {ACCOUNT_QUOTA_CAPABILITIES[account.agent].supportsOptInQuotaPolling &&
                        account.quotaPollingEnabled ? (
                          <button
                            type="button"
                            className={styles.textAction}
                            onClick={() => onRefreshOne(account.accountRef, account.label)}
                            disabled={busyKey !== null}
                          >
                            {busyKey === `refresh:${account.accountRef}`
                              ? 'Checking...'
                              : 'Refresh Quota'}
                          </button>
                        ) : null}
                        {needsRepair ? (
                          <button
                            type="button"
                            className={styles.textAction}
                            onClick={() => onRepairHooks(account.accountRef)}
                            disabled={busyKey !== null}
                          >
                            Repair Hooks
                          </button>
                        ) : null}
                        {confirmDisconnectRef === account.accountRef ? (
                          <>
                            <button
                              type="button"
                              className={clsx(styles.textAction, styles.textActionDanger)}
                              onClick={() => requestDisconnect(account.accountRef, account.label)}
                              disabled={busyKey !== null}
                            >
                              Confirm Remove Hooks
                            </button>
                            <button
                              type="button"
                              className={styles.textAction}
                              onClick={() => setConfirmDisconnectRef(null)}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className={clsx(styles.textAction, styles.textActionDanger)}
                            onClick={() => requestDisconnect(account.accountRef, account.label)}
                            disabled={busyKey !== null}
                          >
                            Disconnect
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>

                  {editingCostRef === account.accountRef ? (
                    <div className={styles.renameRow}>
                      <span className={styles.renameInputWrap}>
                        <input
                          type="number"
                          min={0}
                          max={10000}
                          step="1"
                          className={styles.renameInput}
                          value={editingCostValue}
                          placeholder="Monthly plan USD (e.g. 200)"
                          aria-label="Monthly plan cost in USD"
                          onChange={(e) => setEditingCostValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              void submitMonthlyCost(account.accountRef);
                            } else if (e.key === 'Escape') {
                              setEditingCostRef(null);
                            }
                          }}
                          autoFocus
                        />
                      </span>
                      <button
                        type="button"
                        className={styles.textAction}
                        onClick={() => void submitMonthlyCost(account.accountRef)}
                        disabled={busyKey !== null}
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        className={styles.textAction}
                        onClick={() => setEditingCostRef(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : null}

                  {account.launchCommand ? (
                    <div className={styles.launchLine}>
                      <button
                        type="button"
                        className={clsx(
                          glassTrigger.glassTrigger,
                          glass.sheet,
                          glass.rim,
                          styles.launchTrigger,
                        )}
                        onClick={() =>
                          onCopyCommand(account.accountRef, account.launchCommand ?? '')
                        }
                        title={`Copy launch command: ${account.launchCommand}`}
                      >
                        <code className={styles.launchCode}>{account.launchCommand}</code>
                        <span className={styles.launchCopyWord}>
                          {copiedId === account.accountRef ? 'Copied' : 'Copy'}
                        </span>
                      </button>
                    </div>
                  ) : null}

                  {ACCOUNT_QUOTA_CAPABILITIES[account.agent].supportsOptInQuotaPolling ? (
                    <>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={account.quotaPollingEnabled}
                        className={styles.toggleRow}
                        onClick={() =>
                          onTogglePolling(account.accountRef, !account.quotaPollingEnabled)
                        }
                        disabled={busyKey !== null}
                      >
                        <span>
                          <span className={styles.toggleLabel}>
                            Cached 5h and 7d quota polling
                          </span>
                          <span
                            className={clsx(
                              styles.toggleMeta,
                              account.quotaPollingEnabled &&
                                (account.quotaPollStatus === 'reauth-required' ||
                                  account.quotaPollStatus === 'rate-limited' ||
                                  account.quotaPollStatus === 'unavailable') &&
                                styles.toggleMetaCaution,
                              account.quotaPollingEnabled &&
                                account.quotaPollStatus === 'error' &&
                                styles.toggleMetaBlocked,
                            )}
                          >
                            {account.quotaPollingEnabled
                              ? account.quotaPollDiagnostic ??
                                `Status: ${account.quotaPollStatus}, 5m active / 15m idle, token read ephemerally in memory only`
                              : 'Off. Passive session and token capture stays active.'}
                          </span>
                        </span>
                        <Toggle on={account.quotaPollingEnabled} />
                      </button>
                      {account.quotaPollingEnabled &&
                      (account.quotaPollStatus === 'reauth-required' ||
                        account.quotaPollStatus === 'unavailable') ? (
                        <div className={styles.diagnosticRow}>
                          <span className={styles.diagnosticHint}>
                            {account.quotaPollError === 'keychain_denied'
                              ? 'Grant macOS Keychain access to Claude Code credentials, then click Refresh Quota.'
                              : 'Run CLI login for this profile, then click Refresh Quota:'}
                          </span>
                          {account.quotaPollError !== 'keychain_denied' ? (
                            <button
                              type="button"
                              className={styles.textAction}
                              onClick={() => {
                                const cmd = account.launchCommand
                                  ? `${account.launchCommand} /login`
                                  : 'claude /login';
                                onCopyCommand(`reauth:${account.accountRef}`, cmd);
                              }}
                            >
                              {copiedId === `reauth:${account.accountRef}`
                                ? 'Copied login command'
                                : 'Copy login command'}
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </li>
              );
            })}
          </ul>

          <div className={styles.toggleFooter}>
            <button
              type="button"
              role="switch"
              aria-checked={stripHooksOnRemove}
              className={styles.toggleRow}
              onClick={onToggleStripHooks}
            >
              <span>
                <span className={styles.toggleLabel}>
                  Remove Seorak hooks when disconnecting a profile
                </span>
                <span className={styles.toggleMeta}>
                  When off, disconnecting forgets the profile in Seorak and leaves its
                  settings.json untouched.
                </span>
              </span>
              <Toggle on={stripHooksOnRemove} />
            </button>
          </div>
        </>
      )}
    </section>
  );
}
