import type { LocalAccountsSnapshot } from '@seorak/types';
import Banner from '../../components/Banner/Banner.js';
import { AccountDiscoverPanel } from './accounts/AccountDiscoverPanel.js';
import { ConnectedAccountsPanel } from './accounts/ConnectedAccountsPanel.js';
import { ManualAddAccountForm } from './accounts/ManualAddAccountForm.js';
import { useAccountsController } from './accounts/useAccountsController.js';
import styles from './AccountsSection.module.css';

interface AccountsSectionProps {
  /** Optional initial snapshot for deterministic tests. */
  initialSnapshot?: LocalAccountsSnapshot;
}

export default function AccountsSection({ initialSnapshot }: AccountsSectionProps) {
  const ctrl = useAccountsController(initialSnapshot);

  return (
    <div className={styles.panel}>
      <div className={styles.intro}>
        <p className={styles.copy}>
          <strong>Local-only profile registry.</strong> Seorak keeps only opaque salted account
          IDs, custom labels, and local folder paths on this machine. OAuth tokens, refresh
          tokens, API keys, and provider emails are never stored, logged, emitted, or synced.
          Seorak observes and never switches or stops running sessions.
        </p>
        {ctrl.feedback ? (
          <Banner
            variant={ctrl.feedback.isError ? 'error' : 'info'}
            compact
            onDismiss={() => ctrl.setFeedback(null)}
          >
            {ctrl.feedback.text}
          </Banner>
        ) : null}
      </div>

      <AccountDiscoverPanel
        accountsCount={ctrl.accounts.length}
        candidates={ctrl.candidates}
        discovering={ctrl.discovering}
        busyKey={ctrl.busyKey}
        enablePollingOnConnect={ctrl.enablePollingOnConnect}
        onToggleEnablePolling={() => ctrl.setEnablePollingOnConnect((v) => !v)}
        onDiscover={() => void ctrl.handleDiscover()}
        onConnectAll={() => void ctrl.handleConnectAll()}
        onConnectCandidate={(c) => void ctrl.handleConnectCandidate(c)}
      />

      <ConnectedAccountsPanel
        accounts={ctrl.accounts}
        loading={ctrl.loading}
        busyKey={ctrl.busyKey}
        copiedId={ctrl.copiedId}
        stripHooksOnRemove={ctrl.stripHooksOnRemove}
        onToggleStripHooks={() => ctrl.setStripHooksOnRemove((v) => !v)}
        onCopyCommand={ctrl.copyCommand}
        onRefreshAll={() => void ctrl.handleRefreshAll()}
        onRefreshOne={(ref, label) => void ctrl.handleRefreshOne(ref, label)}
        onSaveRename={ctrl.handleSaveRename}
        onSaveMonthlyCost={ctrl.handleSaveMonthlyCost}
        onTogglePolling={(ref, next) => void ctrl.handleTogglePolling(ref, next)}
        onRepairHooks={(ref) => void ctrl.handleRepairHooks(ref)}
        onDisconnect={(ref, label) => void ctrl.handleDisconnect(ref, label)}
      />

      <ManualAddAccountForm
        busyKey={ctrl.busyKey}
        onAddProfile={ctrl.handleManualAdd}
      />
    </div>
  );
}
