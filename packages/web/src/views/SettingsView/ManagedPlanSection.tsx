import { useCallback, useEffect, useState } from 'react';
import type { DataPlaneStatus } from '@seorak/types/data-plane';
import { DetailSection } from '../../components/DetailView/index.js';
import { fetchHistoryReach } from '../../lib/api.js';
import { probeDataPlane } from '../../lib/dataPlane.js';
import { isDemoActive } from '../../lib/demoMode.js';
import {
  completenessSummary,
  coverageSummary,
  formatExactInstant,
  lifecycleSummary,
  operatorSummary,
  planLabel,
  unavailableSurfacesSummary,
  type LocalHistoryReach,
} from './managedPlanCopy.js';
import styles from './SettingsView.module.css';

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; status: DataPlaneStatus }
  | { kind: 'unavailable' };

const LOCAL_EXPORT_CMD = 'seorak local export --output ~/seorak-export.json';
const LOCAL_REACH_CMD = 'seorak local history-reach';
const RECOVERY_DOWNLOAD_CMD = 'seorak recovery download --output ~/seorak-recovery';

/**
 * Which plane this dashboard is reading, how much of the local record a remote
 * copy actually holds, and the exact dates a managed plan ends and its
 * copy is removed.
 *
 * A deployment that does not answer `GET /data-plane` renders as unavailable
 * rather than as "no plan": an unknown authority is not a claim that there is
 * nothing hosted.
 */
export default function ManagedPlanSection({ className }: { className?: string }) {
  const [state, setState] = useState<State>(() =>
    isDemoActive() ? { kind: 'unavailable' } : { kind: 'loading' },
  );
  const [reach, setReach] = useState<LocalHistoryReach>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (isDemoActive()) return;
    let cancelled = false;
    void probeDataPlane().then((status) => {
      if (cancelled) return;
      setState(status ? { kind: 'ready', status } : { kind: 'unavailable' });
      if (status?.descriptor.authority === 'local') {
        void fetchHistoryReach().then((res) => {
          if (!cancelled && res) {
            setReach({ localHistoryFrom: res.localHistoryFrom });
          }
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const copyCommand = useCallback((key: string, cmd: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(cmd).catch(() => {});
    }
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((cur) => (cur === key ? null : cur));
    }, 1800);
  }, []);

  if (state.kind === 'loading') {
    return (
      <DetailSection label="Plan" className={className}>
        <span className={styles.notifyEmpty}>Checking where this dashboard is reading…</span>
      </DetailSection>
    );
  }

  if (state.kind === 'unavailable') {
    return (
      <DetailSection label="Plan" className={className}>
        <span className={styles.settingsUnavailable}>
          This deployment does not report which data plane it serves, so no plan or
          sync claim can be made here.
        </span>
      </DetailSection>
    );
  }

  const { status } = state;
  const missingSurfaces = unavailableSurfacesSummary(status);
  const reachFormatted =
    reach.localHistoryFrom !== undefined
      ? formatExactInstant(reach.localHistoryFrom)
      : null;
  const isLocal = status.descriptor.authority === 'local';

  return (
    <DetailSection label="Plan" className={className}>
      <div className={styles.deliveryHealth} data-testid="managed-plan">
        <div>
          <span className={styles.deliveryHealthLabel}>{planLabel(status)}</span>
          <span>{operatorSummary(status)}</span>
        </div>
        <div>
          <span className={styles.deliveryHealthLabel}>What You Are Reading</span>
          <span>{completenessSummary(status)}</span>
        </div>
        {isLocal ? (
          <div data-testid="local-history-lifecycle">
            <span className={styles.deliveryHealthLabel}>Local History and Export</span>
            <div className={styles.localHistoryBody}>
              <span>
                {reachFormatted
                  ? `Local SQLite history reaches back to ${reachFormatted} UTC. Export a portable copy any time from your terminal.`
                  : reach.localHistoryFrom === null
                    ? 'No local sessions stored yet. Export a portable copy any time from your terminal once capture begins.'
                    : 'Export a portable JSON copy of your local SQLite history any time from your terminal.'}
              </span>
              <div className={styles.commandList}>
                <button
                  type="button"
                  className={styles.commandChip}
                  onClick={() => copyCommand('export', LOCAL_EXPORT_CMD)}
                  title={`Copy: ${LOCAL_EXPORT_CMD}`}
                >
                  <code>{LOCAL_EXPORT_CMD}</code>
                  <span>{copiedKey === 'export' ? 'Copied' : 'Copy'}</span>
                </button>
                <button
                  type="button"
                  className={styles.commandChip}
                  onClick={() => copyCommand('reach', LOCAL_REACH_CMD)}
                  title={`Copy: ${LOCAL_REACH_CMD}`}
                >
                  <code>{LOCAL_REACH_CMD}</code>
                  <span>{copiedKey === 'reach' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>
          </div>
        ) : null}
        {status.coverage ? (
          <div data-testid="managed-plan-coverage">
            <span className={styles.deliveryHealthLabel}>Managed Copy</span>
            <span>{coverageSummary(status.coverage).join(' ')}</span>
          </div>
        ) : null}
        {status.lifecycle ? (
          <div data-testid="managed-plan-lifecycle">
            <span className={styles.deliveryHealthLabel}>Subscription</span>
            <div className={styles.localHistoryBody}>
              <span>{lifecycleSummary(status.lifecycle, reach).join(' ')}</span>
              {status.lifecycle.recoveryExportAvailable ? (
                <div className={styles.commandList}>
                  <button
                    type="button"
                    className={styles.commandChip}
                    onClick={() => copyCommand('recovery', RECOVERY_DOWNLOAD_CMD)}
                    title={`Copy: ${RECOVERY_DOWNLOAD_CMD}`}
                  >
                    <code>{RECOVERY_DOWNLOAD_CMD}</code>
                    <span>{copiedKey === 'recovery' ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
        {missingSurfaces ? (
          <span className={styles.settingsUnavailable} data-testid="managed-plan-surfaces">
            {missingSurfaces}
          </span>
        ) : null}
        {status.rebaseline?.required ? (
          <span className={styles.notifyEmpty}>
            The managed side has asked for a fresh copy. Your computer resends from its
            own history, and nothing local is removed to do it.
          </span>
        ) : null}
      </div>
    </DetailSection>
  );
}
