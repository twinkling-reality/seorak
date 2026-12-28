import { useState } from 'react';
import type { ExplorationDailyPoint } from '@seorak/types';

import {
  FocusedDetailView,
  Metric,
  listQuestion,
  type FocusedQuestion,
} from '../../../../components/DetailView/index.js';
import type { OverviewSnapshot } from '../../../../lib/apiSchemas.js';
import {
  fmtDecimal,
  fmtRatio,
  fmtRatioDelta,
} from '../../../../lib/performanceFormat.js';
import { setQueryParam, useQueryParam } from '../../../../lib/router.js';
import { countMetric, fmtCount, formatDay, windowPhrase } from '../../../../lib/voice/index.js';
import { formatTokens } from '../../../../widgets/utils.js';

import styles from './ExplorationPanel.module.css';

const SPARK_W = 540;
const SPARK_H = 112;
const PAD_L = 36;
const PAD_R = 14;
const PAD_T = 12;
const PAD_B = 22;
const PLOT_W = SPARK_W - PAD_L - PAD_R;
const PLOT_H = SPARK_H - PAD_T - PAD_B;

function ReadsPerEditSparkline({ daily }: { daily: readonly ExplorationDailyPoint[] }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const observed = daily.filter((d) => d.readsPerEdit != null);
  if (observed.length === 0) return null;

  const maxVal = Math.max(1, ...observed.map((d) => d.readsPerEdit ?? 0));
  const stepX = daily.length > 1 ? PLOT_W / (daily.length - 1) : 0;
  const xFor = (idx: number) => (daily.length === 1 ? PAD_L + PLOT_W / 2 : PAD_L + idx * stepX);
  const yFor = (val: number) => PAD_T + PLOT_H * (1 - val / maxVal);

  // Build path segments with honest breaks wherever readsPerEdit is null.
  const segments: string[] = [];
  let current = '';
  for (let i = 0; i < daily.length; i++) {
    const pt = daily[i]!;
    if (pt.readsPerEdit == null) {
      if (current) {
        segments.push(current);
        current = '';
      }
      continue;
    }
    const cmd = current ? 'L' : 'M';
    current += `${cmd}${xFor(i).toFixed(1)},${yFor(pt.readsPerEdit).toFixed(1)} `;
  }
  if (current) segments.push(current);

  const focused =
    hoverIdx != null && daily[hoverIdx] ? daily[hoverIdx]! : daily[daily.length - 1]!;

  return (
    <div className={styles.sparkWrap}>
      <svg
        className={styles.sparkSvg}
        viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
        role="img"
        aria-label="Daily reads per edit ratio trend"
      >
        {[0, maxVal].map((tick, i) => {
          const y = yFor(tick);
          return (
            <g key={i}>
              <line
                x1={PAD_L}
                x2={SPARK_W - PAD_R}
                y1={y}
                y2={y}
                className={i === 0 ? styles.axisLine : styles.gridLine}
              />
              <text x={PAD_L - 6} y={y + 3} textAnchor="end" className={styles.axisLabel}>
                {tick === 0 ? '0x' : fmtRatio(tick)}
              </text>
            </g>
          );
        })}

        {segments.map((d, idx) => (
          <path key={idx} d={d} className={styles.sparkLine} />
        ))}

        {daily.map((pt, idx) => {
          const cx = xFor(idx);
          const colW = daily.length > 1 ? stepX : PLOT_W;
          return (
            <g key={pt.day}>
              {pt.readsPerEdit != null ? (
                <circle
                  cx={cx}
                  cy={yFor(pt.readsPerEdit)}
                  r={focused.day === pt.day ? 4 : 2.6}
                  className={styles.sparkDot}
                />
              ) : null}
              <rect
                x={Math.max(PAD_L, cx - colW / 2)}
                y={PAD_T}
                width={colW}
                height={PLOT_H}
                className={styles.hitCol}
                onMouseEnter={() => setHoverIdx(idx)}
                onClick={() => setHoverIdx(idx)}
              />
            </g>
          );
        })}

        <text x={PAD_L} y={SPARK_H - 5} className={styles.axisLabel}>
          {formatDay(daily[0]!.day)}
        </text>
        {daily.length > 1 ? (
          <text x={SPARK_W - PAD_R} y={SPARK_H - 5} textAnchor="end" className={styles.axisLabel}>
            {formatDay(daily[daily.length - 1]!.day)}
          </text>
        ) : null}
      </svg>

      <div className={styles.readout} aria-live="polite">
        <span>
          <strong>{formatDay(focused.day)}</strong>
        </span>
        <span>
          Reads/edit <strong>{fmtRatio(focused.readsPerEdit)}</strong>
        </span>
        <span>
          Calls{' '}
          <strong>
            {fmtCount(focused.readCalls)} reads / {fmtCount(focused.editCalls)} edits
          </strong>
        </span>
      </div>
    </div>
  );
}

/**
 * CodebaseDetailView -> ExplorationPanel (lazy-loaded).
 * Surfaces Exploration-to-Execution Ratio (Reads/Edit global + daily trend +
 * period delta) and Orientation Cost (Calls and Tokens to First Edit), broken
 * down per repo so codebase legibility differences stand out cleanly.
 */
export function ExplorationPanel({
  overview,
  showCrossRepo = true,
}: {
  overview: OverviewSnapshot;
  showCrossRepo?: boolean;
}) {
  const activeId = useQueryParam('q');
  const exp = overview.performance.exploration;

  const hasRatio = exp.readCalls > 0 || exp.editCalls > 0;
  const hasOrientation = exp.sessionsWithEdit > 0;

  if (!hasRatio && !hasOrientation) {
    return (
      <span className={styles.empty}>
        Exploration ratio and orientation cost appear once read and edit tool calls accrue in{' '}
        {windowPhrase(overview.rangeDays)}.
      </span>
    );
  }

  const questions: FocusedQuestion[] = [];
  const deltaPhrase = fmtRatioDelta(
    exp.readsPerEditDelta?.current ?? exp.readsPerEdit,
    exp.readsPerEditDelta?.previous ?? null,
  );

  if (hasRatio) {
    questions.push(
      listQuestion({
        id: 'reads-per-edit',
        question: 'How much reading precedes each edit?',
        answer:
          exp.readsPerEdit != null ? (
            <>
              Agents averaged <Metric tone="neutral">{fmtRatio(exp.readsPerEdit)}</Metric> read
              calls per edit ({fmtCount(exp.readCalls)} reads / {fmtCount(exp.editCalls)} edits) in{' '}
              {windowPhrase(overview.rangeDays)}
              {deltaPhrase ? <>, {deltaPhrase}</> : null}.
            </>
          ) : (
            <>
              Recorded {countMetric(exp.readCalls, 'read call')} with zero edit calls in{' '}
              {windowPhrase(overview.rangeDays)}; ratio stays empty until edits occur.
            </>
          ),
        note: 'Read family: Read, Glob, Grep, WebSearch, WebFetch. Edit family: Edit, MultiEdit, Write, ApplyPatch.',
        children: (
          <div className={styles.stage}>
            <div className={styles.statGrid}>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>Reads / edit</span>
                <span className={styles.statValue}>{fmtRatio(exp.readsPerEdit)}</span>
                <span className={styles.statSub}>
                  {fmtCount(exp.readCalls)} / {fmtCount(exp.editCalls)} calls
                </span>
              </div>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>Prior window</span>
                <span className={styles.statValue}>
                  {fmtRatio(exp.readsPerEditDelta?.previous ?? null)}
                </span>
                <span className={styles.statSub}>{deltaPhrase ?? 'No prior baseline'}</span>
              </div>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>Calls to 1st edit</span>
                <span className={styles.statValue}>
                  {fmtDecimal(exp.medianCallsToFirstEdit, 1)}
                </span>
                <span className={styles.statSub}>
                  Median across {fmtCount(exp.sessionsWithEdit)} sessions
                </span>
              </div>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>Tokens to 1st edit</span>
                <span className={styles.statValue}>
                  {exp.medianTokensToFirstEdit != null
                    ? formatTokens(exp.medianTokensToFirstEdit)
                    : '--'}
                </span>
                <span className={styles.statSub}>
                  {exp.sessionsWithTokensToFirstEdit > 0
                    ? `Across ${fmtCount(exp.sessionsWithTokensToFirstEdit)} token-measured sessions`
                    : 'No per-call tokens observed'}
                </span>
              </div>
            </div>

            {exp.daily.length > 0 ? <ReadsPerEditSparkline daily={exp.daily} /> : null}
          </div>
        ),
      }),
    );
  }

  if (showCrossRepo && exp.byProject.length > 0) {
    const ranked = [...exp.byProject].sort(
      (a, b) =>
        (b.readsPerEdit ?? -1) - (a.readsPerEdit ?? -1) ||
        b.readCalls + b.editCalls - (a.readCalls + a.editCalls),
    );
    const highest = ranked.find((r) => r.readsPerEdit != null) ?? null;

    questions.push(
      listQuestion({
        id: 'repo-legibility',
        question: 'Which repositories carry the highest orientation tax?',
        answer: highest ? (
          <>
            <Metric tone="neutral">{highest.project}</Metric> led exploration ratio at{' '}
            <Metric>{fmtRatio(highest.readsPerEdit)}</Metric> reads per edit (
            {fmtCount(highest.readCalls)}/{fmtCount(highest.editCalls)})
            {highest.medianCallsToFirstEdit != null ? (
              <>
                {' '}
                with a median of{' '}
                <Metric tone="neutral">{fmtDecimal(highest.medianCallsToFirstEdit, 1)}</Metric>{' '}
                calls before first edit
              </>
            ) : null}
            .
          </>
        ) : (
          <>
            Showing exploration activity across {countMetric(ranked.length, 'repository')}; ratios
            appear once edits land.
          </>
        ),
        note: 'Lower reads/edit and fewer calls to first edit over time indicate improved codebase legibility and docs.',
        children: (
          <div className={styles.tableScroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Repository</th>
                  <th className={styles.numCol}>Reads / edit</th>
                  <th className={styles.numCol}>Delta</th>
                  <th className={styles.numCol}>Calls to 1st edit</th>
                  <th className={styles.numCol}>Tokens to 1st edit</th>
                </tr>
              </thead>
              <tbody>
                {ranked.map((row) => {
                  const prev = row.readsPerEditDelta?.previous ?? null;
                  const diff =
                    row.readsPerEdit != null && prev != null ? row.readsPerEdit - prev : null;
                  const deltaClass =
                    diff == null || Math.abs(diff) < 0.05
                      ? styles.deltaFlat
                      : diff > 0
                        ? styles.deltaUp
                        : styles.deltaDown;
                  return (
                    <tr key={row.repoId}>
                      <td>{row.project}</td>
                      <td className={styles.numCol}>
                        {fmtRatio(row.readsPerEdit)}
                        <span className={styles.denom}>
                          {fmtCount(row.readCalls)}/{fmtCount(row.editCalls)}
                        </span>
                      </td>
                      <td className={`${styles.numCol} ${deltaClass}`}>
                        {diff != null
                          ? Math.abs(diff) < 0.05
                            ? '0.0x'
                            : `${diff > 0 ? '+' : ''}${diff.toFixed(1)}x`
                          : '--'}
                      </td>
                      <td className={styles.numCol}>
                        {fmtDecimal(row.medianCallsToFirstEdit, 1)}
                        {row.sessionsWithEdit > 0 ? (
                          <span className={styles.denom}>{fmtCount(row.sessionsWithEdit)}s</span>
                        ) : null}
                      </td>
                      <td className={styles.numCol}>
                        {row.medianTokensToFirstEdit != null
                          ? formatTokens(row.medianTokensToFirstEdit)
                          : '--'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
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
