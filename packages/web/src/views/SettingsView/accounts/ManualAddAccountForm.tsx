import { useState, type FormEvent } from 'react';
import {
  ACCOUNT_PROFILE_AGENTS,
  ACCOUNT_QUOTA_CAPABILITIES,
  type AccountProfileAgent,
} from '@seorak/types';
import OutlineActionButton from '../../../components/controls/OutlineActionButton.js';
import Toggle from '../../../components/controls/Toggle.js';
import { AGENT_LABELS, DEFAULT_PATH_HINT } from './accountsConstants.js';
import styles from '../AccountsSection.module.css';

interface ManualAddAccountFormProps {
  busyKey: string | null;
  onAddProfile: (input: {
    agent: AccountProfileAgent;
    configDir: string;
    label: string;
    enablePolling: boolean;
  }) => Promise<boolean>;
}

export function ManualAddAccountForm({
  busyKey,
  onAddProfile,
}: ManualAddAccountFormProps) {
  const [newAgent, setNewAgent] = useState<AccountProfileAgent>('claude-code');
  const [newLabel, setNewLabel] = useState('');
  const [newConfigDir, setNewConfigDir] = useState('');
  const [newEnablePolling, setNewEnablePolling] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const ok = await onAddProfile({
      agent: newAgent,
      configDir: newConfigDir,
      label: newLabel,
      enablePolling: newEnablePolling,
    });
    if (ok) {
      setNewLabel('');
      setNewConfigDir('');
      setNewEnablePolling(false);
    }
  };

  return (
    <section className={styles.section} aria-label="Add profile manually">
      <div className={styles.sectionHeadingGroup}>
        <h3 className={styles.sectionTitle}>Add Profile Manually</h3>
        <p className={styles.sectionDesc}>
          Register a custom config directory such as ~/.claude-work or ~/.codex-personal.
        </p>
      </div>
      <form className={styles.form} onSubmit={(e) => void handleSubmit(e)}>
        <div className={styles.formGrid}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Agent</span>
            <select
              className={styles.chipSelect}
              value={newAgent}
              onChange={(e) => setNewAgent(e.target.value as AccountProfileAgent)}
            >
              {ACCOUNT_PROFILE_AGENTS.map((agent) => (
                <option key={agent} value={agent}>
                  {AGENT_LABELS[agent]}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Label</span>
            <input
              type="text"
              className={styles.chipInput}
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              placeholder="Claude 20x #2"
              maxLength={48}
            />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Config Folder</span>
            <input
              type="text"
              className={styles.chipInput}
              value={newConfigDir}
              onChange={(e) => setNewConfigDir(e.target.value)}
              placeholder={DEFAULT_PATH_HINT[newAgent]}
            />
          </label>
        </div>
        {ACCOUNT_QUOTA_CAPABILITIES[newAgent].supportsOptInQuotaPolling ? (
          <button
            type="button"
            role="switch"
            aria-checked={newEnablePolling}
            className={styles.toggleRow}
            onClick={() => setNewEnablePolling((v) => !v)}
          >
            <span className={styles.toggleLabel}>
              Enable cached 5h and 7d quota polling for this profile
            </span>
            <Toggle on={newEnablePolling} />
          </button>
        ) : null}
        <div className={styles.formFooter}>
          <OutlineActionButton
            type="submit"
            size="sm"
            disabled={busyKey !== null}
          >
            {busyKey === 'manual-add' ? 'Adding...' : 'Add Profile'}
          </OutlineActionButton>
        </div>
      </form>
    </section>
  );
}
