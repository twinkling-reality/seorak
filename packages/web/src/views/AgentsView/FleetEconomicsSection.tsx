import type { AutonomyPerformance, SubagentFleetEconomics } from '@seorak/types';
import { formatAgentLabel } from '../../lib/agentLabels.js';
import {
  fmtDecimal,
  fmtDurationMs,
  fmtMinutes,
  fmtRatePct,
} from '../../lib/performanceFormat.js';
import { fmtCount, formatCost, formatTokens } from '../../widgets/utils.js';

import styles from './FleetEconomicsSection.module.css';

function ShareBar({
  label,
  share,
  denomText,
}: {
  label: string;
  share: number | null;
  denomText: string;
}) {
  const pct = share != null ? Math.max(0, Math.min(100, share * 100)) : 0;
  return (
    <div className={styles.shareItem}>
      <div className={styles.shareHead}>
        <span className={styles.shareName}>{label}</span>
        <span className={styles.shareVal}>{fmtRatePct(share, 0)}</span>
      </div>
      <div className={styles.shareTrack} aria-hidden="true">
        {share != null ? <div className={styles.shareFill} style={{ width: `${pct}%` }} /> : null}
      </div>
      <span className={styles.shareDenom}>{denomText}</span>
    </div>
  );
}

/**
 * AgentsView -> FleetEconomicsSection.
 * Surfaces Subagent / Fleet Fan-Out Economics (delegated child share of tokens,
 * cost, edits, and shipped work; fan-out/depth; sibling collision incidence;
 * and Tree vs Solo cohort comparison) plus per-agent Autonomy Span summary.
 */
export function FleetEconomicsSection({
  fleet,
  autonomy,
  rangeDays,
}: {
  fleet: SubagentFleetEconomics;
  autonomy: AutonomyPerformance;
  rangeDays: number;
}) {
  const hasTrees = fleet.treeCount > 0;
  const hasAgentAutonomy = autonomy.byAgent.length > 0;
  const hasTimeSplit = autonomy.timeSplit != null && autonomy.timeSplit.sessionsMeasured > 0;

  return (
    <>
      {hasAgentAutonomy || hasTimeSplit ? (
        <section className={styles.section} aria-label="Autonomy span by agent">
          <div className={styles.header}>
            <h2 className={styles.title}>Autonomy Span and Human Wait</h2>
            <span className={styles.meta}>Last {rangeDays} days</span>
          </div>

          <div className={styles.kpiStrip}>
            <div className={styles.kpiCell}>
              <span className={styles.kpiLabel}>Median Calls / Prompt</span>
              <span className={styles.kpiValue}>
                {fmtDecimal(autonomy.overall.medianCallsPerPrompt, 1)}
              </span>
              <span className={styles.kpiSub}>
                {autonomy.overall.sessionsObserved > 0
                  ? `${fmtCount(autonomy.overall.sessionsObserved)} prompt-observed sessions`
                  : 'No prompt hooks observed'}
              </span>
            </div>
            <div className={styles.kpiCell}>
              <span className={styles.kpiLabel}>Median Active / Prompt</span>
              <span className={styles.kpiValue}>
                {fmtMinutes(autonomy.overall.medianActiveMinutesPerPrompt)}
              </span>
              <span className={styles.kpiSub}>
                {autonomy.overall.promptsTotal > 0
                  ? `${fmtCount(autonomy.overall.promptsTotal)} prompts total`
                  : '--'}
              </span>
            </div>
            <div className={styles.kpiCell}>
              <span className={styles.kpiLabel}>Agent Working</span>
              <span className={styles.kpiValue}>
                {fmtDurationMs(autonomy.timeSplit?.agentWorkingMs ?? null)}
              </span>
              <span className={styles.kpiSub}>
                {autonomy.timeSplit
                  ? `${fmtCount(autonomy.timeSplit.sessionsMeasured)} measured sessions`
                  : 'No wall-clock spans'}
              </span>
            </div>
            <div className={styles.kpiCell}>
              <span className={styles.kpiLabel}>Waiting on You</span>
              <span
                className={
                  autonomy.timeSplit?.waitingOnHumanMs != null &&
                  autonomy.timeSplit.waitingOnHumanMs > 0
                    ? `${styles.kpiValue} ${styles.toneWarn}`
                    : styles.kpiValue
                }
              >
                {fmtDurationMs(autonomy.timeSplit?.waitingOnHumanMs ?? null)}
              </span>
              <span className={styles.kpiSub}>
                {autonomy.timeSplit && autonomy.timeSplit.waitTransitions > 0
                  ? `${fmtCount(autonomy.timeSplit.waitTransitions)} wait transitions`
                  : 'No wait transitions'}
              </span>
            </div>
          </div>

          {hasAgentAutonomy ? (
            <div className={styles.tableScroll}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th className={styles.numCol}>Calls / Prompt</th>
                    <th className={styles.numCol}>Active / Prompt</th>
                    <th className={styles.numCol}>Prompts</th>
                    <th className={styles.numCol}>Sessions</th>
                  </tr>
                </thead>
                <tbody>
                  {autonomy.byAgent.map((row) => (
                    <tr key={row.agent}>
                      <td>{formatAgentLabel(row.agent)}</td>
                      <td className={styles.numCol}>
                        {fmtDecimal(row.medianCallsPerPrompt, 1)}
                      </td>
                      <td className={styles.numCol}>
                        {fmtMinutes(row.medianActiveMinutesPerPrompt)}
                      </td>
                      <td className={styles.numCol}>{fmtCount(row.promptsTotal)}</td>
                      <td className={styles.numCol}>{fmtCount(row.sessionsObserved)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className={styles.section} aria-label="Subagent fleet fan-out economics">
        <div className={styles.header}>
          <h2 className={styles.title}>Fleet Fan-Out Economics</h2>
          <span className={styles.meta}>
            {hasTrees
              ? `${fmtCount(fleet.treeCount)} multi-agent ${fleet.treeCount === 1 ? 'tree' : 'trees'}`
              : 'No multi-agent trees in window'}
          </span>
        </div>

        {!hasTrees ? (
          <p className={styles.empty}>
            No multi-agent subagent trees recorded in the last {rangeDays} days (solo cohort:{' '}
            {fmtCount(fleet.soloCohort.units)} {fleet.soloCohort.units === 1 ? 'session' : 'sessions'}
            ).
          </p>
        ) : (
          <>
            <div className={styles.kpiStrip}>
              <div className={styles.kpiCell}>
                <span className={styles.kpiLabel}>Mean Fan-Out</span>
                <span className={styles.kpiValue}>
                  {fleet.meanFanOut != null ? `${fmtDecimal(fleet.meanFanOut, 1)}x` : '--'}
                </span>
                <span className={styles.kpiSub}>
                  {fmtCount(fleet.childSessions)} children across {fmtCount(fleet.treeCount)} trees
                </span>
              </div>
              <div className={styles.kpiCell}>
                <span className={styles.kpiLabel}>Max Tree Depth</span>
                <span className={styles.kpiValue}>
                  {fleet.maxDepth != null ? fmtCount(fleet.maxDepth) : '--'}
                </span>
                <span className={styles.kpiSub}>
                  Mean depth {fmtDecimal(fleet.meanMaxDepth, 1)}
                </span>
              </div>
              <div className={styles.kpiCell}>
                <span className={styles.kpiLabel}>Collision Incidence</span>
                <span
                  className={
                    fleet.treesWithCollisions > 0
                      ? `${styles.kpiValue} ${styles.toneWarn}`
                      : styles.kpiValue
                  }
                >
                  {fmtRatePct(fleet.collisionIncidenceRate, 0)}
                </span>
                <span className={styles.kpiSub}>
                  {fmtCount(fleet.treesWithCollisions)}/{fmtCount(fleet.treeCount)} trees (
                  {fmtCount(fleet.treeCollisionCount)} file collisions)
                </span>
              </div>
            </div>

            <div className={styles.shareList}>
              <ShareBar
                label="Child Share of Tree Tokens"
                share={fleet.childTokenShare}
                denomText={
                  fleet.treeTokens > 0
                    ? `${formatTokens(fleet.childTokens)} / ${formatTokens(fleet.treeTokens)} tokens`
                    : 'No billable tree tokens'
                }
              />
              <ShareBar
                label="Child Share of Tree Cost"
                share={fleet.childCostShare}
                denomText={
                  fleet.treeCostUsd != null && fleet.childCostUsd != null
                    ? `${formatCost(fleet.childCostUsd)} / ${formatCost(fleet.treeCostUsd)}`
                    : 'Unpriced or no child spend'
                }
              />
              <ShareBar
                label="Child Share of Tree Edits"
                share={fleet.childEditShare}
                denomText={
                  fleet.treeEdits > 0
                    ? `${fmtCount(fleet.childEdits)} / ${fmtCount(fleet.treeEdits)} edits`
                    : 'No tree edits recorded'
                }
              />
              <ShareBar
                label="Child Share of Shipped Commits"
                share={fleet.childShippedShare}
                denomText={
                  fleet.treeShipped > 0
                    ? `${fmtCount(fleet.childShipped)} / ${fmtCount(fleet.treeShipped)} shipped`
                    : 'No tree commits determinable'
                }
              />
            </div>

            <div className={styles.tableScroll}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Cohort</th>
                    <th className={styles.numCol}>Units</th>
                    <th className={styles.numCol}>Sessions</th>
                    <th className={styles.numCol}>Tokens</th>
                    <th className={styles.numCol}>Est. Cost</th>
                    <th className={styles.numCol}>Edits</th>
                    <th className={styles.numCol}>Ship Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {[
                    { label: 'Multi-Agent Trees', cohort: fleet.treeCohort },
                    { label: 'Solo Sessions', cohort: fleet.soloCohort },
                  ].map(({ label, cohort }) => (
                    <tr key={label}>
                      <td>{label}</td>
                      <td className={styles.numCol}>{fmtCount(cohort.units)}</td>
                      <td className={styles.numCol}>{fmtCount(cohort.sessions)}</td>
                      <td className={styles.numCol}>
                        {cohort.tokensTotal != null ? formatTokens(cohort.tokensTotal) : '--'}
                      </td>
                      <td className={styles.numCol}>
                        {cohort.costUsd != null ? formatCost(cohort.costUsd) : '--'}
                      </td>
                      <td className={styles.numCol}>{fmtCount(cohort.editCalls)}</td>
                      <td className={styles.numCol}>
                        {fmtRatePct(cohort.shipRate, 0)}
                        {cohort.shipDeterminable > 0 ? (
                          <span className={styles.denom}>
                            {fmtCount(cohort.shipped)}/{fmtCount(cohort.shipDeterminable)}
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
    </>
  );
}
