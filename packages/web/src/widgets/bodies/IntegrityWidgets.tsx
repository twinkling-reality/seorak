import type { CSSProperties } from 'react';
import clsx from 'clsx';
import type {
  IntegrityReadingSnapshot,
  RunVerificationStatus,
  SessionHygieneFacts,
  SessionIntegrityRow,
  VerificationCheckKind,
} from '@seorak/types';

import { EntityTable, type EntityColumn } from '../../components/viz/index.js';
import {
  ProjectIdentity,
  projectSquircleKey,
} from '../../components/ProjectSquircle/ProjectSquircle.js';
import { formatAgentLabel, getAgentDisplay } from '../../lib/agentLabels.js';
import { navigateToDetail, navigateToReplay, setQueryParams } from '../../lib/router.js';
import { count, fmtCount, plural } from '../../lib/voice/index.js';

import styles from './IntegrityWidgets.module.css';

export const STATUS_PILL_META: Record<
  RunVerificationStatus,
  { label: string; className: string }
> = {
  clean: { label: 'Clean', className: styles.statusClean },
  stale_verification: { label: 'Stale check', className: styles.statusStale },
  hygiene_warning: { label: 'Hygiene note', className: styles.statusHygiene },
  unverified: { label: 'Unverified', className: styles.statusUnverified },
};

const CHECK_KIND_ORDER: readonly VerificationCheckKind[] = [
  'test',
  'typecheck',
  'build',
  'lint',
];

export function cleanVerificationRate(integrity: IntegrityReadingSnapshot): number | null {
  if (integrity.sessionsEvaluated <= 0) return null;
  return integrity.cleanCount / integrity.sessionsEvaluated;
}

export function hasIntegrityOverviewData(integrity: IntegrityReadingSnapshot): boolean {
  return (
    integrity.sessionsEvaluated > 0 ||
    integrity.rescues.totalCount > 0 ||
    integrity.contention.activeFileCollisions.length > 0 ||
    integrity.contention.subagentTrees.length > 0
  );
}

export function summarizeSessionHygiene(hygiene: SessionHygieneFacts): string[] {
  if (!hygiene.diffInspected) return [];
  const items: string[] = [];
  if (hygiene.testFilesDeleted > 0) {
    items.push(count(hygiene.testFilesDeleted, 'test file deleted', 'test files deleted'));
  }
  if (hygiene.testCasesDeleted > 0) {
    items.push(count(hygiene.testCasesDeleted, 'test case removed', 'test cases removed'));
  }
  if (hygiene.skipsAdded > 0) {
    items.push(count(hygiene.skipsAdded, 'skip added', 'skips added'));
  }
  if (hygiene.suppressionsAdded > 0) {
    items.push(count(hygiene.suppressionsAdded, 'suppression added', 'suppressions added'));
  }
  if (hygiene.editThrashFiles > 0) {
    items.push(count(hygiene.editThrashFiles, 'file thrashed', 'files thrashed'));
  }
  if (hygiene.assertionsWeakened > 0) {
    items.push(
      count(hygiene.assertionsWeakened, 'assertion weakened', 'assertions weakened'),
    );
  }
  if (hygiene.gateFilesModified > 0) {
    items.push(
      count(hygiene.gateFilesModified, 'gate/config file modified', 'gate/config files modified'),
    );
  }
  if (hygiene.emptyCatchesAdded > 0) {
    items.push(
      count(hygiene.emptyCatchesAdded, 'empty catch added', 'empty catches added'),
    );
  }
  return items;
}

export function AgentMonogramLabel({ agentId }: { agentId: string }) {
  const meta = getAgentDisplay(agentId);
  return (
    <span
      className={styles.agentCell}
      style={{ '--agent-hue': meta.color } as CSSProperties}
      title={meta.label}
    >
      <span className={styles.agentMonogram} aria-hidden="true">
        {meta.monogram}
      </span>
      <span>{meta.label}</span>
    </span>
  );
}

export function VerificationStatusPill({ status }: { status: RunVerificationStatus }) {
  const meta = STATUS_PILL_META[status];
  return <span className={clsx(styles.statusPill, meta.className)}>{meta.label}</span>;
}

/**
 * Overview strip mounted above the widget grid when run-verification receipts
 * or live fleet contention are present.
 */
export function IntegrityOverviewStrip({
  integrity,
}: {
  integrity: IntegrityReadingSnapshot;
}) {
  if (!hasIntegrityOverviewData(integrity)) return null;

  const rate = cleanVerificationRate(integrity);
  const collisions = integrity.contention.activeFileCollisions;
  const trees = integrity.contention.subagentTrees;
  const independentCollisions = collisions.filter((c) => !c.sameRootTree).length;
  const treeCollisions = collisions.length - independentCollisions;

  const verificationDetailParts: string[] = [];
  if (integrity.staleVerificationCount > 0) {
    verificationDetailParts.push(
      `${count(integrity.staleVerificationCount, 'stale check')} (${count(
        integrity.totalUnverifiedEditsAfterCheck,
        'unverified edit',
      )} after check)`,
    );
  }
  if (integrity.hygieneWarningCount > 0) {
    verificationDetailParts.push(count(integrity.hygieneWarningCount, 'hygiene note'));
  }
  if (integrity.unverifiedCount > 0) {
    verificationDetailParts.push(`${fmtCount(integrity.unverifiedCount)} unverified`);
  }
  if (integrity.rescues.totalCount > 0) {
    verificationDetailParts.push(count(integrity.rescues.totalCount, 'cross-agent rescue'));
  }

  return (
    <aside className={styles.overviewStrip} aria-label="Run verification and fleet contention">
      {integrity.sessionsEvaluated > 0 && (
        <div className={styles.stripSection}>
          <div className={styles.stripHead}>
            <span className={styles.eyebrow}>Run verification</span>
            <button
              type="button"
              className={styles.drillLink}
              onClick={() => navigateToDetail('outcomes', 'verification', 'receipts')}
            >
              Inspect receipts
            </button>
          </div>
          <p className={styles.stripPrimary}>
            <span className={styles.stripStrong}>
              {rate !== null ? `${Math.round(rate * 100)}%` : '--'}
            </span>{' '}
            clean ({fmtCount(integrity.cleanCount)} of{' '}
            {count(integrity.sessionsEvaluated, 'evaluated run')})
          </p>
          {verificationDetailParts.length > 0 && (
            <p className={styles.stripMeta}>{verificationDetailParts.join(', ')}</p>
          )}
        </div>
      )}

      {(collisions.length > 0 || trees.length > 0) && (
        <div className={styles.stripSection}>
          <div className={styles.stripHead}>
            <span className={styles.eyebrow}>Live fleet</span>
            <button
              type="button"
              className={styles.drillLink}
              onClick={() => setQueryParams({ live: '', 'live-tab': 'fleet' })}
            >
              Open fleet view
            </button>
          </div>
          <p className={styles.stripPrimary}>
            {collisions.length > 0 ? (
              <>
                <span className={styles.stripStrong}>{fmtCount(collisions.length)}</span> active{' '}
                {plural(collisions.length, 'file collision')}
              </>
            ) : (
              <>
                <span className={styles.stripStrong}>{fmtCount(trees.length)}</span> active{' '}
                {plural(trees.length, 'subagent tree')}
              </>
            )}
          </p>
          <p className={styles.stripMeta}>
            {[
              independentCollisions > 0
                ? `${count(independentCollisions, 'independent collision')}`
                : null,
              treeCollisions > 0 ? `${count(treeCollisions, 'subagent tree overlap')}` : null,
              trees.length > 0
                ? `${count(trees.length, 'subagent tree')} (up to depth ${Math.max(
                    ...trees.map((t) => t.maxDepth),
                  )})`
                : null,
            ]
              .filter(Boolean)
              .join(', ')}
          </p>
        </div>
      )}
    </aside>
  );
}

/**
 * Summary stat cards for Run Verification posture.
 */
export function RunVerificationSummaryGrid({
  integrity,
}: {
  integrity: IntegrityReadingSnapshot;
}) {
  const rate = cleanVerificationRate(integrity);
  return (
    <div className={styles.summaryGrid} role="group" aria-label="Run verification counts">
      <div className={styles.statBox}>
        <span className={styles.statLabel}>Clean rate</span>
        <span className={styles.statValue}>
          {rate !== null ? `${Math.round(rate * 100)}%` : '--'}
        </span>
        <span className={styles.statSub}>
          {fmtCount(integrity.cleanCount)} of {count(integrity.sessionsEvaluated, 'run')}
        </span>
      </div>
      <div className={styles.statBox}>
        <span className={styles.statLabel}>Stale checks</span>
        <span className={styles.statValue}>{fmtCount(integrity.staleVerificationCount)}</span>
        <span className={styles.statSub}>
          {count(integrity.totalUnverifiedEditsAfterCheck, 'unverified edit')} after check
        </span>
      </div>
      <div className={styles.statBox}>
        <span className={styles.statLabel}>Hygiene notes</span>
        <span className={styles.statValue}>{fmtCount(integrity.hygieneWarningCount)}</span>
        <span className={styles.statSub}>
          across {count(integrity.hygieneTotals.diffInspectedSessions, 'inspected diff')}
        </span>
      </div>
      <div className={styles.statBox}>
        <span className={styles.statLabel}>Unverified runs</span>
        <span className={styles.statValue}>{fmtCount(integrity.unverifiedCount)}</span>
        <span className={styles.statSub}>edited without a passing check</span>
      </div>
    </div>
  );
}

/**
 * Window-wide on-machine diff hygiene readout.
 */
export function DiffHygieneSummaryList({
  hygieneTotals,
}: {
  hygieneTotals: IntegrityReadingSnapshot['hygieneTotals'];
}) {
  if (hygieneTotals.diffInspectedSessions === 0) {
    return (
      <span className={styles.empty}>
        Diff hygiene counts fill in once local git working-tree diffs are inspected at session end.
      </span>
    );
  }

  const rows = [
    { label: 'Test files deleted', value: hygieneTotals.testFilesDeleted },
    { label: 'Test cases deleted', value: hygieneTotals.testCasesDeleted },
    { label: 'Test skips added', value: hygieneTotals.skipsAdded },
    { label: 'Suppressions added', value: hygieneTotals.suppressionsAdded },
    { label: 'Edit thrash files', value: hygieneTotals.editThrashFiles },
    { label: 'Assertions weakened', value: hygieneTotals.assertionsWeakened },
    { label: 'Gate/config files modified', value: hygieneTotals.gateFilesModified },
    { label: 'Empty catches added', value: hygieneTotals.emptyCatchesAdded },
  ];

  return (
    <ul className={styles.hygieneGrid} aria-label="Diff hygiene counts">
      {rows.map((row) => (
        <li key={row.label} className={styles.hygieneItem}>
          <span className={styles.hygieneName}>{row.label}</span>
          <span className={styles.hygieneCount}>{fmtCount(row.value)}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Per-session Run Verification Receipts table.
 */
export function VerificationReceiptsTable({
  rows,
  rangeDays,
}: {
  rows: SessionIntegrityRow[];
  rangeDays?: 1 | 7 | 30 | 90;
}) {
  if (rows.length === 0) {
    return (
      <span className={styles.empty}>
        Run verification receipts fill in as sessions edit files and run checks.
      </span>
    );
  }

  const columns: EntityColumn<SessionIntegrityRow>[] = [
    {
      key: 'project',
      header: 'Project',
      width: 'minmax(120px, 1fr)',
      render: (row) => (
        <ProjectIdentity
          projectKey={projectSquircleKey(row.repoId, row.project)}
          label={row.project || '--'}
          title={row.project}
        />
      ),
    },
    {
      key: 'agent',
      header: 'Agent',
      width: 'minmax(125px, 0.95fr)',
      render: (row) => <AgentMonogramLabel agentId={row.agent} />,
    },
    {
      key: 'status',
      header: 'Receipt',
      width: 'minmax(110px, 0.8fr)',
      render: (row) => <VerificationStatusPill status={row.receipt.status} />,
    },
    {
      key: 'checks',
      header: 'Verified checks',
      width: 'minmax(140px, 1.1fr)',
      render: (row) => {
        const ordered = CHECK_KIND_ORDER.filter((k) => row.receipt.verifiedKinds.includes(k));
        if (ordered.length === 0) {
          return <span className={styles.mutedNote}>none passed</span>;
        }
        return (
          <span className={styles.checksWrap}>
            {ordered.map((kind) => (
              <span key={kind} className={styles.checkTag}>
                {kind}
              </span>
            ))}
          </span>
        );
      },
    },
    {
      key: 'notes',
      header: 'Notes & rescues',
      width: 'minmax(180px, 1.4fr)',
      render: (row) => {
        const hygieneBits = summarizeSessionHygiene(row.receipt.hygiene);
        const staleCount = row.receipt.unverifiedEditsAfterCheck;
        return (
          <div className={styles.notesCell}>
            {row.rescuedFromAgent ? (
              <span className={styles.rescueBadge}>
                Rescued after {formatAgentLabel(row.rescuedFromAgent)}
                {row.rescuedFilesCount > 0 ? ` (${count(row.rescuedFilesCount, 'file')})` : ''}
              </span>
            ) : null}
            {staleCount > 0 ? (
              <span className={styles.mutedNote}>
                {count(staleCount, 'unverified edit')} after check
              </span>
            ) : null}
            {hygieneBits.length > 0 ? (
              <span className={styles.mutedNote}>{hygieneBits.join(', ')}</span>
            ) : null}
            {!row.rescuedFromAgent && staleCount === 0 && hygieneBits.length === 0 ? (
              <span className={styles.mutedNote}>
                {count(row.receipt.editCalls, 'edit')},{' '}
                {fmtCount(row.receipt.verificationRunsPassed)} of{' '}
                {count(row.receipt.verificationRunsTotal, 'check')} passed
              </span>
            ) : null}
          </div>
        );
      },
    },
  ];

  return (
    <EntityTable
      columns={columns}
      rows={rows}
      rowKey={(row) => row.sessionId}
      onRowClick={(row) => navigateToReplay(row.sessionId, row.repoId, rangeDays ?? 7)}
      rowLabel={(row) =>
        `Open replay for ${row.project || 'this session'}, ${formatAgentLabel(row.agent)}`
      }
      actionLabel="Replay"
      ariaLabel="Per-session run verification receipts"
    />
  );
}

export default IntegrityOverviewStrip;
