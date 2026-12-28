import clsx from 'clsx';
import {
  ACCOUNT_QUOTA_CAPABILITIES,
  type DiscoveredAccountCandidate,
} from '@seorak/types';
import OutlineActionButton from '../../../components/controls/OutlineActionButton.js';
import Toggle from '../../../components/controls/Toggle.js';
import { AGENT_LABELS, SOURCE_LABELS } from './accountsConstants.js';
import styles from '../AccountsSection.module.css';

interface AccountDiscoverPanelProps {
  accountsCount: number;
  candidates: DiscoveredAccountCandidate[] | null;
  discovering: boolean;
  busyKey: string | null;
  enablePollingOnConnect: boolean;
  onToggleEnablePolling: () => void;
  onDiscover: () => void;
  onConnectAll: () => void;
  onConnectCandidate: (candidate: DiscoveredAccountCandidate) => void;
}

export function AccountDiscoverPanel({
  accountsCount,
  candidates,
  discovering,
  busyKey,
  enablePollingOnConnect,
  onToggleEnablePolling,
  onDiscover,
  onConnectAll,
  onConnectCandidate,
}: AccountDiscoverPanelProps) {
  const unconnectedCandidates = (candidates ?? []).filter((c) => !c.alreadyConnected);
  const orderedCandidates =
    candidates === null
      ? null
      : [...candidates].sort((a, b) => Number(a.alreadyConnected) - Number(b.alreadyConnected));

  return (
    <section
      className={clsx(styles.section, styles.sectionFirst)}
      aria-label="Discover local AI profiles"
    >
      <div className={styles.sectionHeader}>
        <div className={styles.sectionHeadingGroup}>
          <h3 className={styles.sectionTitle}>Discover Local Profiles</h3>
          <p className={styles.sectionDesc}>
            Scan ~/.claude*, ~/.codex*, ~/.gemini*, ~/.cursor*, ~/.local/share/opencode*,
            and shell aliases without reading any token or credential files.
          </p>
        </div>
        <div className={styles.sectionActions}>
          <OutlineActionButton
            size="sm"
            onClick={onDiscover}
            disabled={discovering}
          >
            {discovering ? 'Scanning...' : 'Scan Local Profiles'}
          </OutlineActionButton>
          {candidates === null || unconnectedCandidates.length > 0 ? (
            <OutlineActionButton
              size="sm"
              onClick={onConnectAll}
              disabled={busyKey !== null}
            >
              {busyKey === 'connect-all'
                ? 'Connecting...'
                : candidates !== null
                  ? `Connect All Discovered (${unconnectedCandidates.length})`
                  : 'Connect All'}
            </OutlineActionButton>
          ) : null}
        </div>
      </div>

      {(candidates === null && accountsCount === 0) ||
      unconnectedCandidates.some(
        (c) => ACCOUNT_QUOTA_CAPABILITIES[c.agent].supportsOptInQuotaPolling,
      ) ? (
        <button
          type="button"
          role="switch"
          aria-checked={enablePollingOnConnect}
          className={styles.toggleRow}
          onClick={onToggleEnablePolling}
        >
          <span>
            <span className={styles.toggleLabel}>
              Enable cached 5h and 7d quota polling for discovered Claude profiles
            </span>
            <span className={styles.toggleMeta}>
              Opt-in. Off by default; reads local CLI credentials ephemerally in memory only.
            </span>
          </span>
          <Toggle on={enablePollingOnConnect} />
        </button>
      ) : null}

      {orderedCandidates !== null ? (
        orderedCandidates.length === 0 ? (
          <p className={styles.sectionDesc}>
            No local profile directories were detected. Add one manually below.
          </p>
        ) : (
          <ul className={styles.list}>
            {orderedCandidates.map((candidate) => (
              <li key={candidate.accountRef} className={styles.item}>
                <div className={styles.itemHeader}>
                  <div className={styles.itemIdentity}>
                    <span className={styles.profileName}>
                      {candidate.suggestedLabel}
                    </span>
                    <div className={styles.metaLine}>
                      <span>{AGENT_LABELS[candidate.agent]}</span>
                      {candidate.accountHint ? (
                        <span title="Transient local-only account hint (never stored or synced)">
                          {candidate.accountHint}
                        </span>
                      ) : null}
                      <span>{SOURCE_LABELS[candidate.source]}</span>
                      <span>{candidate.configDir}</span>
                      {candidate.alreadyConnected ? (
                        <span className={styles.metaClean}>Connected</span>
                      ) : null}
                    </div>
                  </div>
                  {!candidate.alreadyConnected ? (
                    <OutlineActionButton
                      size="sm"
                      onClick={() => onConnectCandidate(candidate)}
                      disabled={busyKey !== null}
                    >
                      {busyKey === `connect:${candidate.accountRef}`
                        ? 'Connecting...'
                        : 'Connect'}
                    </OutlineActionButton>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )
      ) : null}
    </section>
  );
}
