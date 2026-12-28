import type { ReactNode } from 'react';
import clsx from 'clsx';
import type { Intervention, OverviewSnapshot } from '../../../lib/apiSchemas.js';
import { navigate, navigateToReplay } from '../../../lib/router.js';
import { getAgentDisplay } from '../../../lib/agentLabels.js';
import { formatRelativeTime } from '../../../lib/relativeTime.js';
import { count } from '../../../lib/voice/index.js';
import ProjectSquircle, { projectSquircleKey } from '../../../components/ProjectSquircle/ProjectSquircle.js';
import type { RangeDays } from '../overview-utils.js';
import {
  cleanLabel,
  hygieneFlagCount,
  hygieneFlagLabels,
  type GroupedIntervention,
} from './cockpitHelpers.js';
import styles from '../CockpitView.module.css';

interface CockpitReceiptsTabProps {
  repoId: string | null;
  integrity: OverviewSnapshot['integrity'];
  groupedInterventions: GroupedIntervention[];
  rangeDays: RangeDays;
  onOpenIntervention: (alert: Intervention) => void;
}

export function CockpitReceiptsTab({
  repoId,
  integrity,
  groupedInterventions,
  rangeDays,
  onOpenIntervention,
}: CockpitReceiptsTabProps): ReactNode {
  const recentReceipts = integrity.recentReceipts.slice(0, 12);

  return (
    <div className={styles.drillBody}>
      {integrity.contention.activeFileCollisions.length > 0 ? (
        <div className={styles.collisionAlert}>
          <strong>
            {count(integrity.contention.activeFileCollisions.length, 'active file collision')}
          </strong>
          <span>
            {integrity.contention.activeFileCollisions
              .slice(0, 3)
              .map((c) => `${c.project} (${cleanLabel(c.label ?? 'shared file')})`)
              .join(', ')}
          </span>
        </div>
      ) : null}

      {groupedInterventions.length > 0 ? (
        <div className={styles.interventionsStrip}>
          <span className={styles.subHeader}>Recent Alerts</span>
          <div className={styles.interventionPills}>
            {groupedInterventions.map((item) => {
              const isFootprint =
                item.latest.kind === 'machine_memory' ||
                item.latest.deepLink === 'seorak://footprint';
              const title = formatRelativeTime(item.latestAt)
                ? `Latest ${formatRelativeTime(item.latestAt)}`
                : undefined;
              const text =
                item.count > 1 ? `${item.label} (${item.count})` : item.label;
              return isFootprint ? (
                <a
                  key={item.label}
                  href="/dashboard/footprint"
                  className={styles.interventionChipLink}
                  title={title}
                  onClick={(e) => {
                    if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                      e.preventDefault();
                      navigate('footprint');
                    }
                  }}
                >
                  {text}
                </a>
              ) : (
                <button
                  key={item.label}
                  type="button"
                  className={styles.interventionChipLink}
                  title={title}
                  onClick={() => onOpenIntervention(item.latest)}
                >
                  {text}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {recentReceipts.length === 0 ? (
        <div className={styles.emptyPanel}>
          <p>No run verification receipts recorded in the last {rangeDays} days.</p>
        </div>
      ) : (
        <div className={styles.tableScroll}>
          <table className={styles.dataTable}>
            <thead>
              <tr>
                <th>Status</th>
                <th>Agent</th>
                {!repoId ? <th>Project</th> : null}
                <th className={styles.numCol}>Checks</th>
                <th className={clsx(styles.numCol, styles.hideNarrowCol)}>
                  Edits After Check
                </th>
                <th>Diff Hygiene</th>
                <th className={styles.actionCol} />
              </tr>
            </thead>
            <tbody>
              {recentReceipts.map((row) => {
                const agentMeta = getAgentDisplay(row.agent);
                const flags = hygieneFlagLabels(row.receipt.hygiene);
                const statusTone =
                  row.receipt.status === 'clean'
                    ? styles.stateClean
                    : row.receipt.status === 'hygiene_warning'
                      ? styles.stateBlocked
                      : styles.stateCaution;
                const statusText =
                  row.receipt.status === 'clean'
                    ? 'Clean'
                    : row.receipt.status === 'stale_verification'
                      ? 'Stale Check'
                      : row.receipt.status === 'hygiene_warning'
                        ? 'Hygiene Warning'
                        : 'Unverified';
                return (
                  <tr
                    key={row.sessionId}
                    className={styles.clickableRow}
                    onClick={() =>
                      navigateToReplay(row.sessionId, row.repoId, rangeDays)
                    }
                  >
                    <td>
                      <span className={clsx(styles.statusWord, statusTone)}>
                        {statusText}
                      </span>
                    </td>
                    <td>
                      <span className={styles.agentTag}>
                        <span className={styles.agentLabel}>{agentMeta.shortLabel}</span>
                        {row.rescuedFromAgent ? (
                          <span className={styles.mutedInline}>
                            rescued {getAgentDisplay(row.rescuedFromAgent).shortLabel}
                          </span>
                        ) : null}
                      </span>
                    </td>
                    {!repoId ? (
                      <td>
                        <span className={styles.projectInline}>
                          <ProjectSquircle
                            projectKey={projectSquircleKey(row.repoId, row.project)}
                            label={row.project}
                            size="xs"
                          />
                          <span className={styles.projectLabel}>{row.project}</span>
                        </span>
                      </td>
                    ) : null}
                    <td className={styles.numCol}>
                      {row.receipt.verificationRunsTotal > 0
                        ? `${row.receipt.verificationRunsPassed}/${row.receipt.verificationRunsTotal}`
                        : '--'}
                    </td>
                    <td
                      className={clsx(
                        styles.numCol,
                        styles.hideNarrowCol,
                        row.receipt.unverifiedEditsAfterCheck > 0 && styles.toneCaution,
                      )}
                    >
                      {row.receipt.unverifiedEditsAfterCheck}
                    </td>
                    <td>
                      <span className={flags.length > 0 ? styles.toneCaution : styles.mutedInline}>
                        {flags.length > 0
                          ? flags.slice(0, 2).join(', ')
                          : hygieneFlagCount(row.receipt.hygiene) === 0
                            ? 'Clean'
                            : '--'}
                      </span>
                    </td>
                    <td className={styles.actionCol}>
                      <button
                        type="button"
                        className={styles.viewPill}
                        onClick={(e) => {
                          e.stopPropagation();
                          navigateToReplay(row.sessionId, row.repoId, rangeDays);
                        }}
                      >
                        Trace
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
