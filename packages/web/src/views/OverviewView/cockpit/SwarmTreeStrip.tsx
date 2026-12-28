import { useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import type { SubagentTreeSummary } from '@seorak/types';
import { navigateToReplay } from '../../../lib/router.js';
import { getAgentDisplay } from '../../../lib/agentLabels.js';
import { fmtPct } from '../../../lib/voice/index.js';
import { formatCost } from '../../../widgets/utils.js';
import ProjectSquircle, { projectSquircleKey } from '../../../components/ProjectSquircle/ProjectSquircle.js';
import supCount from '../../../components/controls/supCount.module.css';
import type { RangeDays } from '../overview-utils.js';
import styles from '../CockpitView.module.css';

export function SwarmTreeStrip({
  trees,
  rangeDays,
}: {
  trees: SubagentTreeSummary[];
  rangeDays: RangeDays;
}): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const sorted = useMemo(
    () =>
      [...trees].sort(
        (a, b) =>
          (b.siblingCollisionRate ?? 0) - (a.siblingCollisionRate ?? 0) ||
          b.totalNodes - a.totalNodes,
      ),
    [trees],
  );
  if (sorted.length === 0) return null;
  const visible = expanded ? sorted : sorted.slice(0, 6);
  return (
    <div className={styles.swarmStrip}>
      <div className={styles.panelHeader}>
        <div className={styles.panelTitleRow}>
          <h2 className={styles.panelTitle}>
            Swarm Trees
            <sup className={supCount.supCount}>{sorted.length}</sup>
          </h2>
        </div>
        {sorted.length > 6 ? (
          <button
            type="button"
            className={styles.textAction}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? 'Show Fewer' : `Show All ${sorted.length}`}
          </button>
        ) : null}
      </div>
      <div className={styles.tableScroll}>
        <table className={styles.dataTable}>
          <thead>
            <tr>
              <th>Project</th>
              <th className={styles.hideNarrowCol}>Tool</th>
              <th className={styles.numCol}>Nodes</th>
              <th className={styles.numCol}>Clean</th>
              <th className={clsx(styles.numCol, styles.hideNarrowCol)}>Verified</th>
              <th className={clsx(styles.numCol, styles.hideNarrowCol)}>Ship</th>
              <th className={styles.numCol}>Collisions</th>
              <th className={styles.numCol}>Cost</th>
              <th className={styles.actionCol} />
            </tr>
          </thead>
          <tbody>
            {visible.map((tree) => {
              const rootMeta = getAgentDisplay(tree.rootAgent);
              const cleanPct = tree.cleanRate != null ? fmtPct(tree.cleanRate) : '--';
              const cleanTitle =
                tree.cleanRate != null
                  ? `${tree.cleanNodes} of ${tree.evaluatedNodes} clean`
                  : undefined;
              const verifiedPct = tree.verifiedRate != null ? fmtPct(tree.verifiedRate) : '--';
              const verifiedTitle =
                tree.verifiedRate != null
                  ? `${tree.verifiedNodes} of ${tree.evaluatedNodes} verified`
                  : undefined;
              const shipPct = tree.shipRate != null ? fmtPct(tree.shipRate) : '--';
              const shipTitle =
                tree.shipRate != null
                  ? `${tree.shippedNodes} of ${tree.shipDeterminableNodes} shipped`
                  : undefined;
              const collisionPct =
                tree.siblingCollisionRate != null
                  ? fmtPct(tree.siblingCollisionRate)
                  : '0%';
              const hasCollision =
                tree.siblingCollisionRate != null && tree.siblingCollisionRate > 0;
              return (
                <tr
                  key={tree.rootSessionId}
                  className={styles.clickableRow}
                  onClick={() => navigateToReplay(tree.rootSessionId, tree.repoId, rangeDays)}
                >
                  <td>
                    <div className={styles.projectInline}>
                      <ProjectSquircle
                        projectKey={projectSquircleKey(tree.repoId, tree.project)}
                        label={tree.project}
                        size="sm"
                      />
                      <span className={styles.projectLabel} title={tree.project}>
                        {tree.project}
                      </span>
                    </div>
                  </td>
                  <td className={styles.hideNarrowCol}>
                    <span className={styles.agentLabel}>{rootMeta.label}</span>
                  </td>
                  <td
                    className={styles.numCol}
                    title={`${tree.totalNodes} nodes, fan-out ${tree.fanOut}`}
                  >
                    {tree.totalNodes} ({tree.fanOut}x)
                  </td>
                  <td className={styles.numCol} title={cleanTitle}>
                    <span className={styles.inlineMetricCell}>
                      {tree.cleanRate != null ? (
                        <span className={styles.inlineMicroTrack} aria-hidden="true">
                          <span
                            className={styles.inlineMicroFill}
                            style={{ width: `${Math.round(tree.cleanRate * 100)}%` }}
                          />
                        </span>
                      ) : null}
                      <span>{cleanPct}</span>
                    </span>
                  </td>
                  <td className={clsx(styles.numCol, styles.hideNarrowCol)} title={verifiedTitle}>
                    {verifiedPct}
                  </td>
                  <td className={clsx(styles.numCol, styles.hideNarrowCol)} title={shipTitle}>
                    {shipPct}
                  </td>
                  <td
                    className={clsx(
                      styles.numCol,
                      hasCollision && styles.toneCaution,
                    )}
                  >
                    {collisionPct}
                  </td>
                  <td className={styles.numCol}>
                    {tree.totalCostUsd != null ? formatCost(tree.totalCostUsd) : '--'}
                  </td>
                  <td className={styles.actionCol}>
                    <button
                      type="button"
                      className={styles.viewPill}
                      onClick={(e) => {
                        e.stopPropagation();
                        navigateToReplay(tree.rootSessionId, tree.repoId, rangeDays);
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
    </div>
  );
}
