// Run Receipt & Handoff Rail for the Runs Investigator.
// Fetches first-party GET /sessions/:id/verify on loopback (falling back to
// ReplaySession.integrity on remote planes) and links directly to session
// footprint on /dashboard/footprint?session=<id>.

import { useEffect, useState } from 'react';
import type { RunVerificationReceipt } from '@seorak/types';
import {
  fetchSessionVerify,
  formatReadinessReason,
  type FirstPartySessionVerify,
  type LoopbackReadResult,
} from '../../lib/loopbackReads.js';
import { navigateToFootprint } from '../../lib/router.js';
import styles from './ReplayView.module.css';

interface RunReceiptRailProps {
  sessionId: string | null;
  fallbackReceipt: RunVerificationReceipt | null;
  projectLabel: string;
}

const HYGIENE_FIELDS: Array<{
  key:
    | 'testFilesDeleted'
    | 'testCasesDeleted'
    | 'skipsAdded'
    | 'suppressionsAdded'
    | 'editThrashFiles'
    | 'assertionsWeakened'
    | 'gateFilesModified'
    | 'emptyCatchesAdded';
  label: string;
  tier: 'v1' | 'v2';
}> = [
  { key: 'testFilesDeleted', label: 'Test Files Deleted', tier: 'v1' },
  { key: 'testCasesDeleted', label: 'Test Cases Deleted', tier: 'v1' },
  { key: 'skipsAdded', label: 'Skips Added', tier: 'v1' },
  { key: 'suppressionsAdded', label: 'Suppressions Added', tier: 'v1' },
  { key: 'editThrashFiles', label: 'Edit Thrash Files', tier: 'v1' },
  { key: 'assertionsWeakened', label: 'Assertions Weakened', tier: 'v2' },
  { key: 'gateFilesModified', label: 'Gate Files Modified', tier: 'v2' },
  { key: 'emptyCatchesAdded', label: 'Empty Catches Added', tier: 'v2' },
];

function verdictLabel(verdict: 'ready' | 'caution' | 'blocked'): string {
  if (verdict === 'ready') return 'Ready to Hand Off';
  if (verdict === 'blocked') return 'Blocked';
  return 'Needs Attention';
}

function receiptStatusLabel(status: RunVerificationReceipt['status']): string {
  switch (status) {
    case 'clean':
      return 'Clean';
    case 'stale_verification':
      return 'Stale Check';
    case 'hygiene_warning':
      return 'Hygiene Warning';
    case 'unverified':
      return 'Unverified';
    default:
      return status;
  }
}

function deriveFallbackVerdict(
  receipt: RunVerificationReceipt,
): { verdict: 'ready' | 'caution' | 'blocked'; blocking: string[]; advisory: string[] } {
  const blocking: string[] = [];
  const advisory: string[] = [];
  if (receipt.lastVerificationPassed === false) blocking.push('verification_failed');
  if (receipt.status === 'hygiene_warning') advisory.push('hygiene_warning');
  if (receipt.status === 'stale_verification') advisory.push('stale_verification');
  if (receipt.status === 'unverified') advisory.push('unverified');
  if (receipt.unverifiedEditsAfterCheck > 0) advisory.push('unverified_edits');
  const verdict = blocking.length > 0 ? 'blocked' : advisory.length > 0 ? 'caution' : 'ready';
  return { verdict, blocking, advisory };
}

export default function RunReceiptRail({
  sessionId,
  fallbackReceipt,
  projectLabel,
}: RunReceiptRailProps) {
  const [state, setState] = useState<LoopbackReadResult<FirstPartySessionVerify> | null>(null);
  const [loading, setLoading] = useState(false);
  const [showAllHygiene, setShowAllHygiene] = useState(false);

  useEffect(() => {
    setShowAllHygiene(false);
    if (!sessionId) {
      setState(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    fetchSessionVerify(sessionId, controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        setState(result);
        setLoading(false);
      }
    });
    return () => controller.abort();
  }, [sessionId]);

  if (!sessionId) return null;

  const verify = state?.status === 'ready' ? state.data : null;
  const receipt = verify?.receipt ?? fallbackReceipt;
  const fallbackDerived = receipt ? deriveFallbackVerdict(receipt) : null;
  const verdict = verify?.handoff.verdict ?? fallbackDerived?.verdict ?? null;
  const blockingReasons = verify?.handoff.blockingReasons ?? fallbackDerived?.blocking ?? [];
  const advisoryReasons = verify?.handoff.advisoryReasons ?? fallbackDerived?.advisory ?? [];
  const hygiene = receipt?.hygiene;

  return (
    <section className={styles.receiptRail} aria-label="Run verification receipt and handoff">
      <div className={styles.receiptHeader}>
        <div className={styles.receiptTitleGroup}>
          <span className={styles.sectionEyebrow}>Verification and Handoff</span>
          {verdict ? (
            <span
              className={`${styles.verdictBadge} ${
                verdict === 'ready'
                  ? styles.toneOk
                  : verdict === 'blocked'
                    ? styles.toneErr
                    : styles.toneWarn
              }`}
            >
              {verdictLabel(verdict)}
            </span>
          ) : loading ? (
            <span className={styles.mutedMeta}>Checking receipt...</span>
          ) : (
            <span className={styles.mutedMeta}>Not available on this plane</span>
          )}
          {receipt ? (
            <span className={styles.statusChip}>{receiptStatusLabel(receipt.status)}</span>
          ) : null}
        </div>

        <button
          type="button"
          className={styles.linkAction}
          onClick={() => navigateToFootprint({ sessionId })}
          title={`Inspect disk artifacts attributed to this run in ${projectLabel}`}
        >
          Session Footprint
        </button>
      </div>

      {!receipt ? (
        <p className={styles.receiptUnavailable}>
          {state?.status === 'error'
            ? state.message
            : 'Run verification receipts are computed locally on the loopback collector. Connect locally or open a recorded run with a receipt.'}
        </p>
      ) : (
        <div className={styles.receiptBody}>
          <div className={styles.receiptStats}>
            <div className={styles.receiptStat}>
              <span className={styles.receiptStatLabel}>Edits</span>
              <span className={styles.receiptStatValue}>{receipt.editCalls}</span>
            </div>
            <div className={styles.receiptStat}>
              <span className={styles.receiptStatLabel}>Checks Passed</span>
              <span className={styles.receiptStatValue}>
                {receipt.verificationRunsPassed} / {receipt.verificationRunsTotal}
              </span>
            </div>
            <div className={styles.receiptStat}>
              <span className={styles.receiptStatLabel}>Unverified Edits</span>
              <span
                className={`${styles.receiptStatValue} ${
                  receipt.unverifiedEditsAfterCheck > 0 ? styles.valueWarn : ''
                }`}
              >
                {receipt.unverifiedEditsAfterCheck}
              </span>
            </div>
            <div className={styles.receiptStat}>
              <span className={styles.receiptStatLabel}>Verified Kinds</span>
              <span className={styles.receiptStatValue}>
                {receipt.verifiedKinds.length > 0 ? receipt.verifiedKinds.join(', ') : 'None'}
              </span>
            </div>
          </div>

          {blockingReasons.length > 0 || advisoryReasons.length > 0 ? (
            <ul className={styles.reasonList}>
              {blockingReasons.map((code) => (
                <li key={`b-${code}`} className={`${styles.reasonItem} ${styles.reasonBlock}`}>
                  <span className={styles.reasonTag}>Blocking</span>
                  <span>{formatReadinessReason(code)}</span>
                </li>
              ))}
              {advisoryReasons.map((code) => (
                <li key={`a-${code}`} className={`${styles.reasonItem} ${styles.reasonWarn}`}>
                  <span className={styles.reasonTag}>Caution</span>
                  <span>{formatReadinessReason(code)}</span>
                </li>
              ))}
            </ul>
          ) : null}

          {(() => {
            const entries = HYGIENE_FIELDS.map(({ key, label }) => {
              const raw = hygiene ? hygiene[key] : 0;
              return { key, label, val: typeof raw === 'number' ? raw : 0 };
            });
            const flagged = entries.filter((item) => item.val > 0);
            const displayed = showAllHygiene ? entries : flagged;
            return (
              <div className={styles.hygieneBlock}>
                <div className={styles.hygieneHeader}>
                  <span className={styles.hygieneTitle}>Diff Hygiene</span>
                  <div className={styles.hygieneHeaderMeta}>
                    <span className={styles.mutedMeta}>
                      {hygiene?.diffInspected
                        ? flagged.length === 0
                          ? `All ${entries.length} checks clear`
                          : `${flagged.length} of ${entries.length} flagged`
                        : 'No git diff inspected'}
                    </span>
                    <button
                      type="button"
                      className={styles.hygieneToggleBtn}
                      onClick={() => setShowAllHygiene((v) => !v)}
                    >
                      {showAllHygiene ? 'Show Less' : `Show All ${entries.length}`}
                    </button>
                  </div>
                </div>
                {displayed.length > 0 ? (
                  <div className={styles.hygieneGrid}>
                    {displayed.map(({ key, label, val }) => (
                      <div
                        key={key}
                        className={`${styles.hygieneCell} ${val > 0 ? styles.hygieneFlagged : ''}`}
                      >
                        <span className={styles.hygieneLabel}>{label}</span>
                        <span className={styles.hygieneCount}>{val}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })()}
        </div>
      )}
    </section>
  );
}
