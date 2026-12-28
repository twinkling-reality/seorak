import { useMemo, useState, type ReactNode } from 'react';
import type { OverviewSnapshot, ProjectRollup } from '../../../lib/apiSchemas.js';
import { navigate } from '../../../lib/router.js';
import { count } from '../../../lib/voice/index.js';
import { fmtCount, formatCost } from '../../../widgets/utils.js';
import SegmentedControl from '../../../components/SegmentedControl/SegmentedControl.js';
import { DayBars } from '../../../widgets/bodies/atoms/DayBars.js';
import { TrendSparkline, type TrendPoint } from '../../../widgets/bodies/atoms/TrendSparkline.js';
import { AnnotatedStrip } from '../../../widgets/bodies/atoms/AnnotatedStrip.js';
import OutcomeRateBar, { type RateBarLane } from '../../../components/viz/flow/OutcomeRateBar.js';
import { ContextMapGrid } from '../../../components/viz/living/ContextMapGrid.js';
import type { RangeDays } from '../overview-utils.js';
import {
  buildToolStripSegments,
  buildWorkMapTiles,
  primarySurvivalRate,
  type CadenceMetric,
} from './cockpitHelpers.js';
import styles from '../CockpitView.module.css';

interface CockpitVisualBandProps {
  repoId: string | null;
  overview: OverviewSnapshot;
  activeProjects: ProjectRollup[];
  rangeDays: RangeDays;
  emptyProjectWindow: boolean;
}

export function CockpitVisualBand({
  repoId,
  overview,
  activeProjects,
  rangeDays,
  emptyProjectWindow,
}: CockpitVisualBandProps): ReactNode {
  const [cadenceMetric, setCadenceMetric] = useState<CadenceMetric>('sessions');

  const sessionTrendPoints = useMemo<TrendPoint[]>(
    () =>
      overview.usage.dailyTrends.map((d) => ({
        day: d.day,
        value: d.sessions > 0 ? d.sessions : null,
      })),
    [overview.usage.dailyTrends],
  );
  const spendTrendPoints = useMemo<TrendPoint[]>(
    () =>
      overview.usage.dailyTrends.map((d) => ({
        day: d.day,
        value: d.costUsd != null && d.costUsd > 0 ? d.costUsd : null,
      })),
    [overview.usage.dailyTrends],
  );
  const hasSessionTrend = sessionTrendPoints.filter((p) => p.value != null).length >= 2;
  const hasSpendTrend = spendTrendPoints.filter((p) => p.value != null).length >= 2;
  const activeCadenceMetric: CadenceMetric =
    cadenceMetric === 'spend' && hasSpendTrend ? 'spend' : 'sessions';

  const toolStripSegments = useMemo(
    () => buildToolStripSegments(overview.tools.byTool),
    [overview.tools.byTool],
  );
  const totalToolStripCalls = useMemo(
    () => overview.tools.byTool.reduce((s, t) => s + t.calls, 0),
    [overview.tools.byTool],
  );

  const workMapTiles = useMemo(
    () =>
      buildWorkMapTiles(repoId, activeProjects, overview.tools.byTool, (projectRepoId) =>
        navigate('project', projectRepoId),
      ),
    [repoId, activeProjects, overview.tools.byTool],
  );

  const survival = primarySurvivalRate(overview);
  const integrity = overview.integrity;

  if (emptyProjectWindow) return null;

  const showVisualBand =
    hasSessionTrend ||
    hasSpendTrend ||
    integrity.sessionsEvaluated > 0 ||
    overview.outcomes.lineSurvival.linesAuthored > 0 ||
    toolStripSegments.length > 0;

  return (
    <>
      {showVisualBand ? (
        <section className={styles.visualBand} aria-label="Activity and outcome overview">
          <div className={styles.visualCol}>
            <div className={styles.visualHead}>
              <span className={styles.subHeader}>
                {activeCadenceMetric === 'spend'
                  ? `Daily Spend (${rangeDays}d)`
                  : `Daily Sessions (${rangeDays}d)`}
              </span>
              {hasSessionTrend && hasSpendTrend ? (
                <SegmentedControl<'sessions' | 'spend'>
                  value={activeCadenceMetric}
                  onChange={setCadenceMetric}
                  size="sm"
                  ariaLabel="Cadence metric"
                  options={[
                    { value: 'sessions', label: 'Sessions' },
                    { value: 'spend', label: 'Spend' },
                  ]}
                />
              ) : null}
            </div>
            {activeCadenceMetric === 'spend' && hasSpendTrend ? (
              <TrendSparkline
                points={spendTrendPoints}
                ariaLabel={`Daily spend over the last ${rangeDays} days`}
                formatValue={(n) => formatCost(n)}
              />
            ) : hasSessionTrend ? (
              <DayBars
                points={sessionTrendPoints}
                ariaLabel={`Daily sessions over the last ${rangeDays} days`}
                formatValue={(n) => count(Math.round(n), 'run')}
              />
            ) : (
              <p className={styles.quietRow}>
                Daily trend appears once activity spans at least two days in the last {rangeDays} days.
              </p>
            )}
          </div>

          <div className={styles.visualCol}>
            {integrity.sessionsEvaluated > 0 ? (
              <div className={styles.visualSubBlock}>
                <div className={styles.visualHead}>
                  <span className={styles.subHeader}>Verification Integrity</span>
                  <span className={styles.subMeta}>
                    {integrity.cleanCount} of {integrity.sessionsEvaluated} clean
                  </span>
                </div>
                {(() => {
                  const ratedLanes: RateBarLane[] = [
                    { key: 'clean', label: 'Clean', value: integrity.cleanCount, color: 'var(--status-clean)' },
                    {
                      key: 'stale',
                      label: 'Stale Check',
                      value: integrity.staleVerificationCount,
                      color: 'var(--status-caution)',
                    },
                    {
                      key: 'hygiene',
                      label: 'Hygiene Warning',
                      value: integrity.hygieneWarningCount,
                      color: 'var(--status-blocked)',
                    },
                  ].filter((l) => l.value > 0);
                  const unverifiedLane =
                    integrity.unverifiedCount > 0
                      ? { key: 'unverified', label: 'Unverified', value: integrity.unverifiedCount }
                      : undefined;
                  if (ratedLanes.length === 0 && !unverifiedLane) return null;
                  return (
                    <OutcomeRateBar
                      rated={
                        ratedLanes.length > 0
                          ? ratedLanes
                          : [{ key: 'clean', label: 'Clean', value: 0, color: 'var(--status-clean)' }]
                      }
                      unmeasured={unverifiedLane}
                      barHeight={16}
                      bracketLabel={`evaluated across ${count(integrity.sessionsEvaluated, 'run')}`}
                      ariaLabel={`${integrity.cleanCount} clean, ${integrity.staleVerificationCount} stale, ${integrity.hygieneWarningCount} hygiene warnings, ${integrity.unverifiedCount} unverified`}
                      legendValueFor={(l) => count(l.value, 'run')}
                    />
                  );
                })()}
              </div>
            ) : overview.outcomes.lineSurvival.linesAuthored > 0 ? (
              <div className={styles.visualSubBlock}>
                <div className={styles.visualHead}>
                  <span className={styles.subHeader}>Line Survival</span>
                  <span className={styles.subMeta}>{survival.caption}</span>
                </div>
                <OutcomeRateBar
                  rated={[
                    {
                      key: 'survived',
                      label: 'Surviving',
                      value: overview.outcomes.lineSurvival.linesSurviving,
                      color: 'var(--ink)',
                    },
                    {
                      key: 'changed',
                      label: 'Changed Back',
                      value: Math.max(
                        0,
                        overview.outcomes.lineSurvival.linesAuthored -
                          overview.outcomes.lineSurvival.linesSurviving,
                      ),
                      color: 'var(--soft)',
                    },
                  ]}
                  barHeight={16}
                  bracketLabel={`measured over ${fmtCount(overview.outcomes.lineSurvival.linesAuthored)} rated lines`}
                  ariaLabel={`${overview.outcomes.lineSurvival.linesSurviving} of ${overview.outcomes.lineSurvival.linesAuthored} lines surviving on branch`}
                  legendValueFor={(l) => `${fmtCount(l.value)} lines`}
                />
              </div>
            ) : null}

            {toolStripSegments.length > 0 ? (
              <div className={styles.visualSubBlock}>
                <div className={styles.visualHead}>
                  <span className={styles.subHeader}>Tool Mix</span>
                  <span className={styles.subMeta}>{fmtCount(totalToolStripCalls)} calls</span>
                </div>
                <AnnotatedStrip
                  segments={toolStripSegments}
                  stripHeight={12}
                  ariaLabel="Top tool call mix"
                  legendValueFor={(seg) =>
                    `${Math.round((seg.value / Math.max(1, totalToolStripCalls)) * 100)}%`
                  }
                />
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {workMapTiles.length >= 2 ? (
        <section
          className={styles.contextMapBand}
          aria-label={repoId ? 'Tool effort map' : 'Active work map'}
        >
          <ContextMapGrid
            tiles={workMapTiles}
            height={repoId ? 148 : 186}
            ariaLabel={repoId ? 'Project tool effort map' : 'Active project effort map'}
            header={
              repoId
                ? {
                    title: 'Tool Effort Map',
                    rightPrimary: `${fmtCount(totalToolStripCalls)} calls`,
                    rightPill: `${overview.tools.byTool.length} tools`,
                  }
                : {
                    title: 'Active Work Map',
                    rightPrimary: count(overview.usage.totals.sessions, 'run'),
                    rightPill: `${activeProjects.filter((p) => p.sessions > 0).length} repos`,
                  }
            }
            restingSummary={
              repoId
                ? 'Hover any block to inspect tool call share'
                : 'Click any project block to inspect its runs and receipts'
            }
            restingMeta={`Last ${rangeDays}d`}
          />
        </section>
      ) : null}
    </>
  );
}
