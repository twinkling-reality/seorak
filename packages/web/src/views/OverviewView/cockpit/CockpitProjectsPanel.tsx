import { useMemo, type ReactNode } from 'react';
import clsx from 'clsx';
import type { ProjectRollup } from '../../../lib/apiSchemas.js';
import { navigate } from '../../../lib/router.js';
import { getAgentDisplay } from '../../../lib/agentLabels.js';
import { formatRelativeTime } from '../../../lib/relativeTime.js';
import { fmtPct } from '../../../lib/voice/index.js';
import { fmtCount, formatCost } from '../../../widgets/utils.js';
import ProjectSquircle, { projectSquircleKey } from '../../../components/ProjectSquircle/ProjectSquircle.js';
import supCount from '../../../components/controls/supCount.module.css';
import styles from '../CockpitView.module.css';

interface CockpitProjectsPanelProps {
  activeProjects: ProjectRollup[];
}

export function CockpitProjectsPanel({
  activeProjects,
}: CockpitProjectsPanelProps): ReactNode {
  const maxProjectSessions = useMemo(
    () => Math.max(1, ...activeProjects.map((p) => p.sessions)),
    [activeProjects],
  );
  const anyRepoShipRate = activeProjects.some((p) => p.shipRate != null);
  const anyRepoIntegrity = activeProjects.some(
    (p) => (p.integrity?.sessionsEvaluated ?? 0) > 0,
  );

  if (activeProjects.length === 0) return null;

  return (
    <section className={styles.panel} aria-label="Repo health">
      <div className={styles.panelHeader}>
        <div className={styles.panelTitleRow}>
          <h2 className={styles.panelTitle}>
            Projects
            <sup className={supCount.supCount}>{activeProjects.length}</sup>
          </h2>
        </div>
        <button
          type="button"
          className={styles.textAction}
          onClick={() => navigate('agents')}
        >
          Agent Scorecard
        </button>
      </div>

      <div className={styles.tableScroll}>
        <table className={styles.dataTable}>
          <thead>
            <tr>
              <th>Project</th>
              <th className={styles.hideNarrowCol}>Agents</th>
              <th className={styles.numCol}>Sessions</th>
              <th className={styles.numCol}>Cost</th>
              {anyRepoShipRate ? (
                <th className={clsx(styles.numCol, styles.hideNarrowCol)}>Ship Rate</th>
              ) : null}
              {anyRepoIntegrity ? <th className={styles.numCol}>Clean Runs</th> : null}
              <th className={styles.numCol}>Last Active</th>
            </tr>
          </thead>
          <tbody>
            {activeProjects.map((proj) => {
              const projInt = proj.integrity;
              const cleanText =
                projInt && projInt.sessionsEvaluated > 0
                  ? `${projInt.cleanCount}/${projInt.sessionsEvaluated}`
                  : '--';
              const hasWarnings =
                (projInt?.hygieneWarningCount ?? 0) > 0 ||
                (projInt?.staleVerificationCount ?? 0) > 0;
              return (
                <tr
                  key={proj.repoId}
                  className={styles.clickableRow}
                  onClick={() => navigate('project', proj.repoId)}
                >
                  <td>
                    <div className={styles.projectInline}>
                      <ProjectSquircle
                        projectKey={projectSquircleKey(proj.repoId, proj.project)}
                        label={proj.project}
                        size="sm"
                      />
                      <span className={styles.projectLabel} title={proj.project}>
                        {proj.project}
                      </span>
                      {proj.activeSessions > 0 ? (
                        <span className={styles.liveInline}>
                          {proj.activeSessions} live
                        </span>
                      ) : null}
                    </div>
                  </td>
                  <td className={styles.hideNarrowCol}>
                    <span className={styles.mutedInline}>
                      {proj.byAgent.length > 0
                        ? `${proj.byAgent
                            .slice(0, 3)
                            .map((a) => getAgentDisplay(a.agent).shortLabel)
                            .join(', ')}${proj.byAgent.length > 3 ? ` +${proj.byAgent.length - 3}` : ''}`
                        : '--'}
                    </span>
                  </td>
                  <td className={styles.numCol}>
                    <span className={styles.inlineMetricCell}>
                      <span className={styles.inlineMicroTrack} aria-hidden="true">
                        {proj.sessions > 0 ? (
                          <span
                            className={styles.inlineMicroFill}
                            style={{
                              width: `${Math.max(8, Math.round((proj.sessions / maxProjectSessions) * 100))}%`,
                            }}
                          />
                        ) : null}
                      </span>
                      <span>{fmtCount(proj.sessions)}</span>
                    </span>
                  </td>
                  <td className={styles.numCol}>
                    {proj.costUsd != null ? formatCost(proj.costUsd) : '--'}
                  </td>
                  {anyRepoShipRate ? (
                    <td className={clsx(styles.numCol, styles.hideNarrowCol)}>
                      {proj.shipRate != null ? fmtPct(proj.shipRate) : '--'}
                    </td>
                  ) : null}
                  {anyRepoIntegrity ? (
                    <td
                      className={clsx(
                        styles.numCol,
                        hasWarnings && styles.toneCaution,
                      )}
                    >
                      {cleanText}
                    </td>
                  ) : null}
                  <td className={styles.numCol}>
                    <span className={styles.mutedInline}>
                      {formatRelativeTime(proj.lastEventAt) ?? '--'}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
