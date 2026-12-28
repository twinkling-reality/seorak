import { useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import type { SessionSummary, SubagentTreeSummary } from '@seorak/types';
import { navigateToReplay } from '../../../lib/router.js';
import { getAgentDisplay } from '../../../lib/agentLabels.js';
import { count } from '../../../lib/voice/index.js';
import { fmtCount, liveCostLabel } from '../../../widgets/utils.js';
import ProjectSquircle, { projectSquircleKey } from '../../../components/ProjectSquircle/ProjectSquircle.js';
import supCount from '../../../components/controls/supCount.module.css';
import type { RangeDays } from '../overview-utils.js';
import { formatSecondsCompact, orderLiveHierarchy } from './cockpitHelpers.js';
import { SwarmTreeStrip } from './SwarmTreeStrip.js';
import styles from '../CockpitView.module.css';

interface CockpitLivePanelProps {
  repoId: string | null;
  liveSessions: SessionSummary[];
  subagentTrees: SubagentTreeSummary[];
  activeCollisionCount: number;
  rangeDays: RangeDays;
  selectedAccount: { accountRef: string; label: string } | null;
  onClearSelectedAccount: () => void;
}

export function CockpitLivePanel({
  repoId,
  liveSessions,
  subagentTrees,
  activeCollisionCount,
  rangeDays,
  selectedAccount,
  onClearSelectedAccount,
}: CockpitLivePanelProps): ReactNode {
  const [liveExpanded, setLiveExpanded] = useState(false);

  const scopedLiveSessions = useMemo(
    () =>
      selectedAccount
        ? liveSessions.filter((s) => s.accountRef === selectedAccount.accountRef)
        : liveSessions,
    [liveSessions, selectedAccount],
  );
  const orderedLive = useMemo(
    () => orderLiveHierarchy(scopedLiveSessions),
    [scopedLiveSessions],
  );
  const waitingCount = liveSessions.filter((s) => s.awaitingInput).length;
  const stuckLiveCount = liveSessions.filter((s) => s.status === 'stuck').length;

  return (
    <section className={styles.panel} aria-label="Live sessions">
      <div className={styles.panelHeader}>
        <div className={styles.panelTitleRow}>
          <h2 className={styles.panelTitle}>
            Live Sessions
            <sup
              className={clsx(
                supCount.supCount,
                scopedLiveSessions.length > 0 && supCount.supCountActive,
              )}
            >
              {scopedLiveSessions.length}
            </sup>
          </h2>
          {selectedAccount ? (
            <span className={styles.mutedInline}>
              Scoped to {selectedAccount.label}
            </span>
          ) : null}
          {selectedAccount ? (
            <button
              type="button"
              className={styles.textAction}
              onClick={onClearSelectedAccount}
            >
              Clear
            </button>
          ) : null}
          {waitingCount > 0 ? (
            <span className={styles.waitingText}>
              {waitingCount} waiting on you
            </span>
          ) : null}
          {stuckLiveCount > 0 ? (
            <span className={styles.stuckText}>
              {stuckLiveCount} stuck
            </span>
          ) : null}
          {activeCollisionCount > 0 ? (
            <span className={styles.stuckText}>
              {count(activeCollisionCount, 'file collision')}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className={styles.textAction}
          onClick={() => {
            navigateToReplay(null, repoId, rangeDays, selectedAccount?.accountRef ?? null);
          }}
        >
          Inspect Runs
        </button>
      </div>

      {orderedLive.length === 0 ? (
        <div className={styles.quietRow}>
          No sessions running right now. Active agents appear here automatically.
        </div>
      ) : (
        <div className={styles.tableScroll}>
          <table className={styles.dataTable}>
            <thead>
              <tr>
                {!repoId ? <th>Project</th> : null}
                <th>Tool</th>
                <th>Status</th>
                <th className={styles.activityCol}>Activity</th>
                <th className={styles.numCol}>Elapsed</th>
                <th className={styles.numCol}>Calls</th>
                <th className={styles.numCol}>Cost</th>
                <th className={styles.actionCol} />
              </tr>
            </thead>
            <tbody>
              {(liveExpanded ? orderedLive : orderedLive.slice(0, 10)).map(({ session, depth }) => {
                const agentMeta = getAgentDisplay(session.agent);
                const stateLabel = session.awaitingInput
                  ? 'needs you'
                  : session.status === 'stuck'
                    ? 'stuck'
                    : session.status === 'idle'
                      ? 'idle'
                      : 'active';
                const costText = liveCostLabel(session.costUsd, session.tokens.total);
                const indentStyle =
                  depth > 0 ? { paddingLeft: `${Math.min(depth, 3) * 16}px` } : undefined;
                return (
                  <tr
                    key={session.sessionId}
                    className={styles.clickableRow}
                    onClick={() =>
                      navigateToReplay(session.sessionId, session.repoId, rangeDays)
                    }
                  >
                    {!repoId ? (
                      <td>
                        <div className={styles.projectInline} style={indentStyle}>
                          {depth > 0 ? (
                            <span className={styles.branchChar} aria-hidden="true">
                              └
                            </span>
                          ) : null}
                          <ProjectSquircle
                            projectKey={projectSquircleKey(session.repoId, session.project)}
                            label={session.project}
                            size="sm"
                          />
                          <span className={styles.projectLabel} title={session.project}>
                            {session.project || '--'}
                          </span>
                        </div>
                      </td>
                    ) : null}
                    <td>
                      <div
                        className={styles.agentCell}
                        style={repoId ? indentStyle : undefined}
                      >
                        {repoId && depth > 0 ? (
                          <span className={styles.branchChar} aria-hidden="true">
                            └
                          </span>
                        ) : null}
                        <span className={styles.agentLabel}>{agentMeta.label}</span>
                      </div>
                    </td>
                    <td>
                      <span
                        className={clsx(
                          styles.statusWord,
                          stateLabel === 'active' && styles.stateLive,
                          stateLabel === 'needs you' && styles.stateCaution,
                          stateLabel === 'stuck' && styles.stateBlocked,
                        )}
                      >
                        {stateLabel}
                      </span>
                    </td>
                    <td className={styles.activityCol}>
                      <span className={styles.activityText}>
                        {session.currentTool || '--'}
                      </span>
                    </td>
                    <td className={styles.numCol}>
                      {formatSecondsCompact(session.elapsedSeconds)}
                    </td>
                    <td className={styles.numCol}>{fmtCount(session.toolCallCount)}</td>
                    <td className={styles.numCol}>{costText}</td>
                    <td className={styles.actionCol}>
                      <button
                        type="button"
                        className={styles.viewPill}
                        onClick={(e) => {
                          e.stopPropagation();
                          navigateToReplay(session.sessionId, session.repoId, rangeDays);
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
          {orderedLive.length > 10 ? (
            <div className={styles.tableFooterAction}>
              <button
                type="button"
                className={styles.textAction}
                onClick={() => setLiveExpanded((v) => !v)}
              >
                {liveExpanded
                  ? 'Show Fewer Live Sessions'
                  : `Show All ${orderedLive.length} Live Sessions`}
              </button>
            </div>
          ) : null}
        </div>
      )}

      <SwarmTreeStrip trees={subagentTrees} rangeDays={rangeDays} />
    </section>
  );
}
