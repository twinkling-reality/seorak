import { useState } from 'react';
import {
  CONTEXT_DEPTH_RATE_FLOOR,
  COST_ESTIMATE_NOTE,
  type ContextDepthBandId,
  type ContextDepthBandStat,
} from '@seorak/types';

import {
  FocusedDetailView,
  Metric,
  listQuestion,
  type FocusedQuestion,
} from '../../../../components/DetailView/index.js';
import { setQueryParam, useQueryParam } from '../../../../lib/router.js';
import type { OverviewSnapshot } from '../../../../lib/apiSchemas.js';
import {
  CONTEXT_BAND_DESCRIPTIONS,
  CONTEXT_BAND_LABELS,
  fmtRatePct,
} from '../../../../lib/performanceFormat.js';
import { countMetric, fmtCount, formatCost, plural, windowPhrase } from '../../../../lib/voice/index.js';
import { formatTokens } from '../../../../widgets/utils.js';

import styles from './ContextDepthPanel.module.css';

const CHART_W = 560;
const CHART_H = 176;
const PAD_L = 36;
const PAD_R = 20;
const PAD_T = 18;
const PAD_B = 28;
const PLOT_W = CHART_W - PAD_L - PAD_R;
const PLOT_H = CHART_H - PAD_T - PAD_B;

function ContextDepthCurve({
  bands,
  activeBand,
  onSelectBand,
}: {
  bands: readonly ContextDepthBandStat[];
  activeBand: ContextDepthBandId | null;
  onSelectBand: (band: ContextDepthBandId | null) => void;
}) {
  const maxTurns = Math.max(1, ...bands.map((b) => b.turns));
  const stepX = PLOT_W / Math.max(1, bands.length);

  const centerX = (idx: number) => PAD_L + idx * stepX + stepX / 2;
  const rateY = (rate: number) => PAD_T + PLOT_H * (1 - Math.max(0, Math.min(1, rate)));

  const errorPts = bands
    .map((b, idx) =>
      b.errorRate != null ? { idx, x: centerX(idx), y: rateY(b.errorRate), band: b } : null,
    )
    .filter((p): p is NonNullable<typeof p> => p != null);

  const verifyPts = bands
    .map((b, idx) =>
      b.verificationPassRate != null
        ? { idx, x: centerX(idx), y: rateY(b.verificationPassRate), band: b }
        : null,
    )
    .filter((p): p is NonNullable<typeof p> => p != null);

  const toPath = (pts: ReadonlyArray<{ x: number; y: number }>) =>
    pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  const focused =
    bands.find((b) => b.band === activeBand) ??
    bands.find((b) => b.turns > 0) ??
    bands[0] ??
    null;

  return (
    <div className={styles.stage}>
      <div className={styles.chartWrap}>
        <svg
          className={styles.chartSvg}
          viewBox={`0 0 ${CHART_W} ${CHART_H}`}
          role="img"
          aria-label="Context depth band turns, error rate, and verification pass rate"
        >
          {[0, 0.5, 1].map((tick) => {
            const y = rateY(tick);
            return (
              <g key={tick}>
                <line
                  x1={PAD_L}
                  x2={CHART_W - PAD_R}
                  y1={y}
                  y2={y}
                  className={tick === 0 ? styles.axisLine : styles.gridLine}
                />
                <text x={PAD_L - 6} y={y + 4} textAnchor="end" className={styles.axisLabel}>
                  {Math.round(tick * 100)}%
                </text>
              </g>
            );
          })}

          {bands.map((b, idx) => {
            const barW = Math.min(48, stepX * 0.44);
            const barH = b.turns > 0 ? Math.max(4, (b.turns / maxTurns) * (PLOT_H * 0.85)) : 0;
            const x = centerX(idx) - barW / 2;
            const y = PAD_T + PLOT_H - barH;
            const isSelected = focused?.band === b.band;
            return (
              <g key={b.band}>
                {barH > 0 ? (
                  <rect
                    x={x}
                    y={y}
                    width={barW}
                    height={barH}
                    rx={2}
                    className={
                      isSelected ? `${styles.bandBar} ${styles.bandBarActive}` : styles.bandBar
                    }
                  />
                ) : null}
                <text
                  x={centerX(idx)}
                  y={CHART_H - 8}
                  textAnchor="middle"
                  className={styles.axisLabel}
                >
                  {CONTEXT_BAND_LABELS[b.band]}
                </text>
                <rect
                  x={PAD_L + idx * stepX}
                  y={PAD_T}
                  width={stepX}
                  height={PLOT_H + PAD_B}
                  className={styles.hitBand}
                  tabIndex={0}
                  role="button"
                  aria-label={`${CONTEXT_BAND_DESCRIPTIONS[b.band]}: ${fmtCount(b.turns)} turns`}
                  onMouseEnter={() => onSelectBand(b.band)}
                  onFocus={() => onSelectBand(b.band)}
                  onClick={() => onSelectBand(b.band)}
                />
              </g>
            );
          })}

          {verifyPts.length >= 2 ? (
            <path d={toPath(verifyPts)} className={styles.verifyLine} />
          ) : null}
          {errorPts.length >= 2 ? (
            <path d={toPath(errorPts)} className={styles.errorLine} />
          ) : null}

          {verifyPts.map((p) => (
            <circle
              key={`v-${p.band.band}`}
              cx={p.x}
              cy={p.y}
              r={focused?.band === p.band.band ? 4.5 : 3.2}
              className={styles.verifyDot}
            />
          ))}
          {errorPts.map((p) => (
            <circle
              key={`e-${p.band.band}`}
              cx={p.x}
              cy={p.y}
              r={focused?.band === p.band.band ? 4.5 : 3.2}
              className={styles.errorDot}
            />
          ))}
        </svg>
      </div>

      <div className={styles.legendRow}>
        <span className={styles.legendItem}>
          <span className={styles.swatchBar} aria-hidden="true" />
          Turn share
        </span>
        <span className={styles.legendItem}>
          <span className={styles.swatchError} aria-hidden="true" />
          Error rate
        </span>
        <span className={styles.legendItem}>
          <span className={styles.swatchVerify} aria-hidden="true" />
          Verify pass rate
        </span>
      </div>

      {focused ? (
        <div className={styles.readoutStrip} aria-live="polite">
          <span className={styles.readoutBand}>{CONTEXT_BAND_DESCRIPTIONS[focused.band]}</span>
          <span className={styles.readoutStat}>
            Turns <strong>{fmtCount(focused.turns)}</strong>
          </span>
          <span className={styles.readoutStat}>
            Errors{' '}
            <strong>
              {focused.errorRate != null
                ? `${fmtRatePct(focused.errorRate, 1)} (${fmtCount(focused.errored)}/${fmtCount(focused.erroredReturned)})`
                : focused.erroredReturned > 0
                  ? `-- (${fmtCount(focused.erroredReturned)} < ${CONTEXT_DEPTH_RATE_FLOOR} floor)`
                  : '--'}
            </strong>
          </span>
          <span className={styles.readoutStat}>
            Verify pass{' '}
            <strong>
              {focused.verificationPassRate != null
                ? `${fmtRatePct(focused.verificationPassRate, 0)} (${fmtCount(focused.verificationPassed)}/${fmtCount(focused.verificationRuns)})`
                : focused.verificationRuns > 0
                  ? `-- (${fmtCount(focused.verificationRuns)} < ${CONTEXT_DEPTH_RATE_FLOOR} floor)`
                  : '--'}
            </strong>
          </span>
          <span className={styles.readoutStat}>
            Cost/edit{' '}
            <strong>
              {focused.costPerEdit != null
                ? `${formatCost(focused.costPerEdit, 2)} (${fmtCount(focused.pricedEdits)} edits)`
                : '--'}
            </strong>
          </span>
        </div>
      ) : null}

      <div className={styles.tableScroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Context depth</th>
              <th className={styles.numCol}>Turns</th>
              <th className={styles.numCol}>Error rate</th>
              <th className={styles.numCol}>Verify pass</th>
              <th className={styles.numCol}>Cost / edit</th>
            </tr>
          </thead>
          <tbody>
            {bands.map((b) => (
              <tr
                key={b.band}
                className={focused?.band === b.band ? styles.rowActive : undefined}
                onMouseEnter={() => onSelectBand(b.band)}
              >
                <td>{CONTEXT_BAND_LABELS[b.band]}</td>
                <td className={styles.numCol}>{fmtCount(b.turns)}</td>
                <td className={styles.numCol}>
                  {b.errorRate != null ? (
                    <>
                      <span className={b.errorRate >= 0.15 ? styles.toneDanger : undefined}>
                        {fmtRatePct(b.errorRate, 1)}
                      </span>
                      <span className={styles.denom}>
                        {fmtCount(b.errored)}/{fmtCount(b.erroredReturned)}
                      </span>
                    </>
                  ) : (
                    <span className={styles.toneMuted}>
                      --
                      {b.erroredReturned > 0 ? (
                        <span className={styles.denom}>
                          {fmtCount(b.errored)}/{fmtCount(b.erroredReturned)}
                        </span>
                      ) : null}
                    </span>
                  )}
                </td>
                <td className={styles.numCol}>
                  {b.verificationPassRate != null ? (
                    <>
                      <span>{fmtRatePct(b.verificationPassRate, 0)}</span>
                      <span className={styles.denom}>
                        {fmtCount(b.verificationPassed)}/{fmtCount(b.verificationRuns)}
                      </span>
                    </>
                  ) : (
                    <span className={styles.toneMuted}>
                      --
                      {b.verificationRuns > 0 ? (
                        <span className={styles.denom}>
                          {fmtCount(b.verificationPassed)}/{fmtCount(b.verificationRuns)}
                        </span>
                      ) : null}
                    </span>
                  )}
                </td>
                <td className={styles.numCol}>
                  {b.costPerEdit != null ? (
                    <>
                      <span>{formatCost(b.costPerEdit, 2)}</span>
                      <span className={styles.denom}>{fmtCount(b.pricedEdits)}</span>
                    </>
                  ) : (
                    <span className={styles.toneMuted}>--</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * UsageDetailView -> ContextDepthPanel (lazy-loaded).
 * Surfaces banded Context-Depth Inflection (error rate, verification pass rate,
 * and cost per edit across cacheReadTokens bands) and mid-session Cache-Expiry
 * cold-prefill tax plus observed context compactions.
 */
export function ContextDepthPanel({ overview }: { overview: OverviewSnapshot }) {
  const activeId = useQueryParam('q');
  const [activeBand, setActiveBand] = useState<ContextDepthBandId | null>(null);
  const cd = overview.performance.contextDepth;

  if (cd.totalTurns === 0 && cd.compactionCount === 0) {
    return (
      <span className={styles.empty}>
        Context-depth stats appear once per-call cache token telemetry is captured in{' '}
        {windowPhrase(overview.rangeDays)}.
      </span>
    );
  }

  const questions: FocusedQuestion[] = [];

  if (cd.totalTurns > 0) {
    const ratedBands = cd.bands.filter((b) => b.errorRate != null);
    const highestErrorBand = ratedBands.reduce<ContextDepthBandStat | null>(
      (best, b) => (best == null || (b.errorRate ?? 0) > (best.errorRate ?? 0) ? b : best),
      null,
    );
    const shallowBand = cd.bands.find((b) => b.band === 'lt_30k');
    const deepBand = cd.bands.find((b) => b.band === '150k_plus');

    questions.push(
      listQuestion({
        id: 'context-inflection',
        question: 'How do errors, verification, and edit cost shift as context deepens?',
        answer: (
          <>
            Across {countMetric(cd.totalTurns, 'cache-measured turn')} in{' '}
            {windowPhrase(overview.rangeDays)}
            {highestErrorBand ? (
              <>
                , the highest observed error rate landed in{' '}
                <Metric tone="neutral">{CONTEXT_BAND_LABELS[highestErrorBand.band]}</Metric> at{' '}
                <Metric>{fmtRatePct(highestErrorBand.errorRate, 1)}</Metric> (
                {fmtCount(highestErrorBand.errored)}/{fmtCount(highestErrorBand.erroredReturned)}).
              </>
            ) : (
              <>
                , no band has reached the {CONTEXT_DEPTH_RATE_FLOOR}-turn floor for rate division
                yet.
              </>
            )}
            {shallowBand?.costPerEdit != null && deepBand?.costPerEdit != null ? (
              <>
                {' '}
                Cost per edit moved from{' '}
                <Metric tone="neutral">{formatCost(shallowBand.costPerEdit, 2)}</Metric> under 30k
                to <Metric>{formatCost(deepBand.costPerEdit, 2)}</Metric> past 150k.
              </>
            ) : null}
          </>
        ),
        note: `Rates appear only when a band clears ${CONTEXT_DEPTH_RATE_FLOOR} observed calls from an adapter reporting both outcome legs.`,
        children: (
          <ContextDepthCurve
            bands={cd.bands}
            activeBand={activeBand}
            onSelectBand={setActiveBand}
          />
        ),
      }),
    );
  }

  if (cd.cacheExpiry != null || cd.compactionCount > 0) {
    const exp = cd.cacheExpiry;
    const expiryPct =
      exp != null && exp.eligibleTurns > 0 ? exp.expiryCount / exp.eligibleTurns : null;

    questions.push(
      listQuestion({
        id: 'cache-expiry',
        question: 'How much cold-prefill tax did mid-session cache expiry add?',
        answer:
          exp == null || exp.expiryCount === 0 ? (
            <>
              Zero mid-session cache-expiry spikes detected across{' '}
              {countMetric(exp?.eligibleTurns ?? 0, 'non-initial turn')} in{' '}
              {windowPhrase(overview.rangeDays)}
              {cd.compactionCount > 0 ? (
                <>
                  , with {countMetric(cd.compactionCount, 'explicit compaction')} recorded
                </>
              ) : null}
              .
            </>
          ) : (
            <>
              <Metric>{fmtCount(exp.expiryCount)}</Metric> cold-prefill{' '}
              {plural(exp.expiryCount, 'spike')} after pauses longer than 5 minutes across{' '}
              {countMetric(exp.sessionsAffected, 'session')}, rewriting{' '}
              <Metric tone="neutral">{formatTokens(exp.cacheWriteTokens)}</Metric> cache tokens
              {exp.estimatedCostUsd != null ? (
                <>
                  {' '}
                  (est. <Metric>{formatCost(exp.estimatedCostUsd, 2)}</Metric>)
                </>
              ) : null}
              .
            </>
          ),
        note: `${COST_ESTIMATE_NOTE} Initial session turns are excluded so only mid-session cache expiries count.`,
        children: (
          <div className={styles.statGrid}>
            <div className={styles.statCell}>
              <span className={styles.statLabel}>Expiry spikes</span>
              <span
                className={
                  exp && exp.expiryCount > 0
                    ? `${styles.statValue} ${styles.toneWarn}`
                    : styles.statValue
                }
              >
                {exp ? fmtCount(exp.expiryCount) : '--'}
              </span>
              <span className={styles.statSub}>
                {exp && exp.eligibleTurns > 0
                  ? `${fmtRatePct(expiryPct, 1)} of ${fmtCount(exp.eligibleTurns)} turns`
                  : 'No eligible turns'}
              </span>
            </div>
            <div className={styles.statCell}>
              <span className={styles.statLabel}>Sessions affected</span>
              <span className={styles.statValue}>
                {exp ? fmtCount(exp.sessionsAffected) : '--'}
              </span>
              <span className={styles.statSub}>Mid-session gaps &gt;5m</span>
            </div>
            <div className={styles.statCell}>
              <span className={styles.statLabel}>Cold-prefill writes</span>
              <span className={styles.statValue}>
                {exp && exp.cacheWriteTokens > 0 ? formatTokens(exp.cacheWriteTokens) : '--'}
              </span>
              <span className={styles.statSub}>
                {exp?.estimatedCostUsd != null
                  ? `Est. ${formatCost(exp.estimatedCostUsd, 2)}`
                  : 'Unpriced or zero spikes'}
              </span>
            </div>
            <div className={styles.statCell}>
              <span className={styles.statLabel}>Compactions</span>
              <span className={styles.statValue}>
                {cd.compactionCount > 0 ? fmtCount(cd.compactionCount) : '--'}
              </span>
              <span className={styles.statSub}>Explicit compaction markers</span>
            </div>
          </div>
        ),
      }),
    );
  }

  return (
    <FocusedDetailView
      questions={questions}
      activeId={activeId}
      onSelect={(id) => setQueryParam('q', id)}
    />
  );
}
