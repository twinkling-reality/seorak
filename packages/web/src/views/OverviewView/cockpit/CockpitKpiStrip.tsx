import type { ReactNode } from 'react';
import clsx from 'clsx';
import type { OverviewSnapshot } from '../../../lib/apiSchemas.js';
import { count, fmtPct } from '../../../lib/voice/index.js';
import { fmtCount, formatCost } from '../../../widgets/utils.js';
import { AnimatedNumber } from '../../../components/viz/living/AnimatedNumber.js';
import type { RangeDays } from '../overview-utils.js';
import { formatDeltaPct, primarySurvivalRate } from './cockpitHelpers.js';
import styles from '../CockpitView.module.css';

interface CockpitKpiStripProps {
  repoId: string | null;
  overview: OverviewSnapshot;
  rangeDays: RangeDays;
}

export function CockpitKpiStrip({
  repoId,
  overview,
  rangeDays,
}: CockpitKpiStripProps): ReactNode {
  const survival = primarySurvivalRate(overview);
  const integrity = overview.integrity;
  const cleanRate =
    integrity.sessionsEvaluated > 0
      ? integrity.cleanCount / integrity.sessionsEvaluated
      : null;
  const sessionsDelta = formatDeltaPct(overview.usage.totals.sessionsDelta);
  const costDelta = formatDeltaPct(overview.usage.cost.delta);

  return (
    <section className={styles.kpiGrid} aria-label="Key metrics">
      <div className={styles.kpiCard}>
        <div className={styles.kpiTop}>
          <span className={styles.kpiLabel}>Sessions</span>
        </div>
        <div className={styles.kpiMid}>
          <span className={styles.kpiValue}>
            <AnimatedNumber
              value={overview.usage.totals.sessions}
              format={(n) => fmtCount(Math.round(n))}
            />
          </span>
          {sessionsDelta ? (
            <span
              className={clsx(
                styles.deltaPill,
                sessionsDelta.tone === 'up' && styles.deltaUp,
                sessionsDelta.tone === 'down' && styles.deltaDown,
              )}
            >
              {sessionsDelta.text}
            </span>
          ) : null}
        </div>
        <span className={styles.kpiFoot}>
          {fmtCount(overview.usage.totals.toolCalls)} tool calls in {rangeDays}d
        </span>
      </div>

      <div className={styles.kpiCard}>
        <div className={styles.kpiTop}>
          <span className={styles.kpiLabel}>Spend</span>
        </div>
        <div className={styles.kpiMid}>
          <span className={styles.kpiValue}>
            {overview.usage.cost.totalUsd != null ? (
              <AnimatedNumber
                value={overview.usage.cost.totalUsd}
                format={(n) => formatCost(n)}
              />
            ) : (
              '--'
            )}
          </span>
          {costDelta ? (
            <span
              className={clsx(
                styles.deltaPill,
                costDelta.tone === 'down' && styles.deltaUp,
                costDelta.tone === 'up' && styles.deltaDown,
              )}
            >
              {costDelta.text}
            </span>
          ) : null}
        </div>
        <span className={styles.kpiFoot}>
          {overview.usage.cost.totalUsd != null && overview.usage.cost.sessionsWithCost > 0
            ? repoId
              ? overview.usage.totals.sessions > 0
                ? `Across ${count(overview.usage.totals.sessions, 'run')} in last ${rangeDays}d`
                : `Priced in last ${rangeDays}d`
              : count(overview.usage.cost.sessionsWithCost, 'priced run')
            : `No priced models in last ${rangeDays}d`}
        </span>
      </div>

      <div className={styles.kpiCard}>
        <div className={styles.kpiTop}>
          <span className={styles.kpiLabel}>Ship Rate</span>
        </div>
        <div className={styles.kpiMid}>
          <span className={styles.kpiValue}>
            {overview.outcomes.shipRate != null ? (
              <AnimatedNumber
                value={overview.outcomes.shipRate}
                format={(n) => fmtPct(n)}
              />
            ) : (
              '--'
            )}
          </span>
        </div>
        <span className={styles.kpiFoot}>
          {overview.outcomes.shipRate != null
            ? 'Ended runs landing commits'
            : 'No git deltas measured yet'}
        </span>
      </div>

      <div className={styles.kpiCard}>
        <div className={styles.kpiTop}>
          <span className={styles.kpiLabel}>Line Survival</span>
        </div>
        <div className={styles.kpiMid}>
          <span className={styles.kpiValue}>
            {survival.rate != null ? (
              <AnimatedNumber value={survival.rate} format={(n) => fmtPct(n)} />
            ) : (
              '--'
            )}
          </span>
        </div>
        <span className={styles.kpiFoot}>{survival.caption}</span>
      </div>

      <div className={styles.kpiCard}>
        <div className={styles.kpiTop}>
          <span className={styles.kpiLabel}>Clean Runs</span>
        </div>
        <div className={styles.kpiMid}>
          <span className={styles.kpiValue}>
            {cleanRate != null ? (
              <AnimatedNumber value={cleanRate} format={(n) => fmtPct(n)} />
            ) : (
              '--'
            )}
          </span>
        </div>
        <span className={styles.kpiFoot}>
          {integrity.sessionsEvaluated > 0
            ? `${integrity.cleanCount} of ${integrity.sessionsEvaluated} verified`
            : `No receipts in last ${rangeDays}d`}
        </span>
      </div>
    </section>
  );
}
