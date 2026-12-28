import { useMemo, useState, type CSSProperties } from 'react';
import clsx from 'clsx';

import ToolIcon from '../../components/ToolIcon/ToolIcon.js';
import SegmentedControl from '../../components/SegmentedControl/SegmentedControl.js';
import { AnimatedNumber } from '../../components/viz/living/AnimatedNumber.js';
import { fmtCount, formatCost } from '../../widgets/utils.js';
import { fmtPct } from '../../lib/voice/index.js';

import styles from './AgentBreakdownStage.module.css';

export interface AgentStageRow {
  id: string;
  label: string;
  colorVar: string;
  sessions: number;
  activeSessions: number;
  costUsd: number | null;
  costText: string;
  cleanRate: number | null;
  cleanCount: number;
  evaluatedCount: number;
  hygieneWarnings: number;
  unverified: number;
  survivalRate: number | null;
  survivalLines: string | null;
  errorRate: number | null;
  maxFanOut: number;
  treesCount: number;
  linesAdded: number;
}

type StageMetric = 'sessions' | 'spend' | 'edits' | 'clean';

interface AgentBreakdownStageProps {
  agents: ReadonlyArray<AgentStageRow>;
  focusedAgent: string | null;
  onFocusAgent: (agentId: string | null) => void;
  summaryLine: string;
  unknownSessions: number;
}

function metricValue(a: AgentStageRow, metric: StageMetric): number {
  switch (metric) {
    case 'sessions':
      return a.sessions;
    case 'spend':
      return a.costUsd ?? 0;
    case 'edits':
      return a.linesAdded;
    case 'clean':
      return a.cleanRate != null ? a.cleanRate * 100 : 0;
  }
}

function formatCompactNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return fmtCount(Math.round(n));
}

function formatHeadlineValue(n: number, metric: StageMetric): string {
  if (metric === 'spend') return formatCost(n, n >= 100 ? 0 : 2);
  if (metric === 'clean') return `${Math.round(n)}%`;
  if (metric === 'edits') return formatCompactNum(n);
  return fmtCount(Math.round(n));
}

function metricUnit(metric: StageMetric): string {
  switch (metric) {
    case 'sessions':
      return 'sessions';
    case 'spend':
      return 'measured spend';
    case 'edits':
      return 'lines added';
    case 'clean':
      return 'verified clean';
  }
}

/**
 * Open, unboxed Agent Breakdown Stage inspired by affectUI's Breakdown Chart
 * and Seorak's Ambient Instrument language:
 * - Zero boxed cards, zero vertical left-border stripes, zero decorative dots,
 *   zero circular donut rings.
 * - A full-width gliding proportional composition strip smoothly morphs slice
 *   widths when pivoting between Sessions, Spend, Edits, and Clean rate.
 * - Directly below sits a single hairlined comparison matrix cross-linked on
 *   hover to both the strip and every timeline chart on the page.
 */
export function AgentBreakdownStage({
  agents,
  focusedAgent,
  onFocusAgent,
  summaryLine,
  unknownSessions,
}: AgentBreakdownStageProps) {
  const [metric, setMetric] = useState<StageMetric>('sessions');

  const ordered = useMemo(
    () =>
      [...agents].sort(
        (a, b) => metricValue(b, metric) - metricValue(a, metric) || b.sessions - a.sessions,
      ),
    [agents, metric],
  );

  const { headlineValue, totalShareVal, maxMetricVal } = useMemo(() => {
    const active = focusedAgent ? ordered.find((a) => a.id === focusedAgent) ?? null : null;
    const vals = ordered.map((a) => metricValue(a, metric));
    const sum = vals.reduce((s, v) => s + v, 0);
    const max = Math.max(1, ...vals);

    if (active) {
      return {
        headlineValue: metricValue(active, metric),
        totalShareVal: sum,
        maxMetricVal: metric === 'clean' ? 100 : max,
      };
    }

    if (metric === 'clean') {
      const evaluatedSum = ordered.reduce((s, a) => s + a.evaluatedCount, 0);
      const cleanSum = ordered.reduce((s, a) => s + a.cleanCount, 0);
      return {
        headlineValue: evaluatedSum > 0 ? (cleanSum / evaluatedSum) * 100 : 0,
        totalShareVal: sum,
        maxMetricVal: 100,
      };
    }

    return {
      headlineValue: sum,
      totalShareVal: sum,
      maxMetricVal: max,
    };
  }, [ordered, metric, focusedAgent]);

  if (ordered.length === 0) return null;

  const focusedItem = focusedAgent ? ordered.find((a) => a.id === focusedAgent) ?? null : null;
  const isAdditiveMetric = metric !== 'clean';

  return (
    <section className={styles.stage} aria-label="Agent breakdown">
      {/* Unboxed editorial top row: animated figure + measure switcher */}
      <div className={styles.topRow}>
        <div className={styles.headlineBlock}>
          <div className={styles.headlineMetric}>
            <span className={styles.headlineNum}>
              <AnimatedNumber
                value={headlineValue}
                format={(n) => formatHeadlineValue(n, metric)}
              />
            </span>
            <span className={styles.headlineUnit}>
              {focusedItem ? `${focusedItem.label} ${metricUnit(metric)}` : metricUnit(metric)}
            </span>
          </div>
          <p className={styles.summaryLine}>{summaryLine}</p>
        </div>

        <SegmentedControl<StageMetric>
          value={metric}
          onChange={setMetric}
          size="sm"
          ariaLabel="Compare agents by measure"
          options={[
            { value: 'sessions', label: 'Sessions' },
            { value: 'spend', label: 'Spend' },
            { value: 'edits', label: 'Edits' },
            { value: 'clean', label: 'Clean' },
          ]}
        />
      </div>

      {/* Gliding full-width proportional composition strip (Sessions / Spend / Edits) */}
      {isAdditiveMetric && totalShareVal > 0 ? (
        <div
          className={styles.shareStrip}
          role="group"
          aria-label={`Agent share by ${metricUnit(metric)}`}
        >
          {ordered.map((agent) => {
            const val = metricValue(agent, metric);
            if (val <= 0) return null;
            const pct = (val / totalShareVal) * 100;
            const pctRound = Math.max(1, Math.round(pct));
            const isFocused = focusedAgent === agent.id;
            const dimmed = focusedAgent != null && !isFocused;
            return (
              <button
                key={agent.id}
                type="button"
                className={clsx(
                  styles.shareSeg,
                  isFocused && styles.shareSegActive,
                  dimmed && styles.dimmed,
                )}
                style={
                  {
                    width: `${Math.max(2, pct)}%`,
                    '--seg-tone': agent.colorVar,
                  } as CSSProperties
                }
                aria-pressed={isFocused}
                onClick={() => onFocusAgent(isFocused ? null : agent.id)}
                onMouseEnter={() => onFocusAgent(agent.id)}
                onMouseLeave={() => onFocusAgent(null)}
                title={`${agent.label}: ${formatHeadlineValue(val, metric)} (${pctRound}%)`}
              >
                {pct >= 14 ? (
                  <span className={styles.shareSegText}>
                    <span className={styles.shareSegName}>{agent.label}</span>
                    <span className={styles.shareSegPct}>{pctRound}%</span>
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {/* Open, unboxed, hairlined comparison matrix (zero cards, zero left stripes, zero dots) */}
      <div className={styles.tableScroll}>
        <table className={styles.matrix}>
          <thead>
            <tr>
              <th>Agent</th>
              <th className={styles.barColHead}>
                {metric === 'clean' ? 'Clean Rate' : 'Relative Share'}
              </th>
              <th className={clsx(styles.numCol, metric === 'sessions' && styles.colActive)}>
                Sessions
              </th>
              <th className={clsx(styles.numCol, metric === 'spend' && styles.colActive)}>
                Spend
              </th>
              <th className={clsx(styles.numCol, metric === 'edits' && styles.colActive)}>
                Lines Added
              </th>
              <th className={clsx(styles.numCol, metric === 'clean' && styles.colActive)}>
                Clean
              </th>
              <th className={clsx(styles.numCol, styles.hideNarrow)}>Survival (3d)</th>
              <th className={clsx(styles.numCol, styles.hideNarrow)}>Errors</th>
              <th className={styles.numCol}>Swarm</th>
            </tr>
          </thead>
          <tbody>
            {ordered.map((agent) => {
              const isFocused = focusedAgent === agent.id;
              const dimmed = focusedAgent != null && !isFocused;
              const val = metricValue(agent, metric);
              const barPct =
                maxMetricVal > 0 && val > 0
                  ? Math.max(3, Math.min(100, (val / maxMetricVal) * 100))
                  : 0;
              const cleanPctText =
                agent.cleanRate != null ? `${Math.round(agent.cleanRate * 100)}%` : '--';
              const verifyFlag =
                agent.hygieneWarnings > 0
                  ? `${agent.hygieneWarnings} hygiene`
                  : agent.unverified > 0
                    ? `${agent.unverified} unverified`
                    : null;

              return (
                <tr
                  key={agent.id}
                  className={clsx(
                    styles.matrixRow,
                    isFocused && styles.matrixRowActive,
                    dimmed && styles.dimmed,
                  )}
                  onMouseEnter={() => onFocusAgent(agent.id)}
                  onMouseLeave={() => onFocusAgent(null)}
                  onClick={() => onFocusAgent(isFocused ? null : agent.id)}
                >
                  <td>
                    <div className={styles.agentIdentity}>
                      <ToolIcon tool={agent.id} size={15} />
                      <span className={styles.agentName}>{agent.label}</span>
                      {agent.activeSessions > 0 ? (
                        <span className={styles.liveNote}>{agent.activeSessions} live</span>
                      ) : null}
                    </div>
                  </td>

                  <td className={styles.barCell}>
                    <span className={styles.barTrack} aria-hidden="true">
                      <span
                        className={styles.barFill}
                        style={{
                          width: `${barPct}%`,
                          background:
                            metric === 'clean' ? 'var(--status-clean)' : agent.colorVar,
                        }}
                      />
                    </span>
                  </td>

                  <td className={clsx(styles.numCol, metric === 'sessions' && styles.valEmph)}>
                    {fmtCount(agent.sessions)}
                  </td>

                  <td className={clsx(styles.numCol, metric === 'spend' && styles.valEmph)}>
                    {agent.costText}
                  </td>

                  <td className={clsx(styles.numCol, metric === 'edits' && styles.valEmph)}>
                    {agent.linesAdded > 0 ? formatCompactNum(agent.linesAdded) : '--'}
                  </td>

                  <td
                    className={clsx(
                      styles.numCol,
                      metric === 'clean' && styles.valEmph,
                      agent.evaluatedCount > 0 &&
                        agent.cleanCount === agent.evaluatedCount &&
                        styles.toneClean,
                    )}
                    title={
                      agent.evaluatedCount > 0
                        ? `${agent.cleanCount} of ${agent.evaluatedCount} clean`
                        : undefined
                    }
                  >
                    <div className={styles.cleanStack}>
                      <span>{cleanPctText}</span>
                      {verifyFlag ? (
                        <span
                          className={clsx(
                            styles.subFlag,
                            agent.hygieneWarnings > 0 ? styles.toneBlocked : styles.toneCaution,
                          )}
                        >
                          {verifyFlag}
                        </span>
                      ) : null}
                    </div>
                  </td>

                  <td
                    className={clsx(styles.numCol, styles.hideNarrow)}
                    title={agent.survivalLines ?? undefined}
                  >
                    {agent.survivalRate != null ? fmtPct(agent.survivalRate) : '--'}
                  </td>

                  <td className={clsx(styles.numCol, styles.hideNarrow)}>
                    {agent.errorRate != null ? fmtPct(agent.errorRate) : '--'}
                  </td>

                  <td className={styles.numCol}>
                    {agent.treesCount > 0 ? `${agent.maxFanOut}x` : '--'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className={styles.footnote}>
        <span>
          Dashes indicate stats an agent does not emit or commits still maturing past the 3-day git check.
        </span>
        {unknownSessions > 0 ? (
          <span className={styles.footnoteMono}>
            Unattributed sessions: {fmtCount(unknownSessions)} (excluded)
          </span>
        ) : null}
      </div>
    </section>
  );
}

export default AgentBreakdownStage;
