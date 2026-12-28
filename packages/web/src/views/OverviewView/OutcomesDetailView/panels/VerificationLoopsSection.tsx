import {
  Metric,
  listQuestion,
  type FocusedQuestion,
} from '../../../../components/DetailView/index.js';
import type { OverviewSnapshot } from '../../../../lib/apiSchemas.js';
import {
  UNDO_KIND_LABELS,
  VERIFICATION_KIND_LABELS,
  fmtDecimal,
  fmtRatePct,
} from '../../../../lib/performanceFormat.js';
import { countMetric, fmtCount, plural, windowPhrase } from '../../../../lib/voice/index.js';

import styles from './VerificationLoopsSection.module.css';

/**
 * Builds FocusedQuestion items for Edit-to-Green verification loop depth and
 * Outcome-Conditioned Undo stats inside OutcomesDetailView -> VerificationPanel.
 * Undo is presented strictly neutrally beside ship and line-survival outcomes.
 */
export function buildVerificationLoopQuestions(overview: OverviewSnapshot): FocusedQuestion[] {
  const vl = overview.performance.verificationLoops;
  const undo = vl.undo;
  const questions: FocusedQuestion[] = [];

  const hasVerificationData =
    vl.resolvedCycles > 0 || vl.firstTryPasses > 0 || vl.byKind.length > 0;

  if (hasVerificationData) {
    questions.push(
      listQuestion({
        id: 'edit-to-green',
        question: 'How many edit-to-green cycles before checks pass?',
        answer:
          vl.resolvedCycles > 0 ? (
            <>
              When a check failed, sessions took a median of{' '}
              <Metric tone="neutral">{fmtDecimal(vl.medianCyclesToGreen, 1)}</Metric> edit-to-green{' '}
              {plural(vl.medianCyclesToGreen ?? 0, 'cycle')} (max{' '}
              <Metric>{fmtCount(vl.maxCyclesToGreen ?? 0)}</Metric>) across{' '}
              {countMetric(vl.resolvedCycles, 'resolved recovery loop')}, alongside{' '}
              {countMetric(vl.firstTryPasses, 'first-try pass', { many: 'first-try passes' })}.
            </>
          ) : (
            <>
              Recorded{' '}
              {countMetric(vl.firstTryPasses, 'first-try verification pass', {
                many: 'first-try verification passes',
              })}{' '}
              in {windowPhrase(overview.rangeDays)} with zero multi-step failure recovery loops.
            </>
          ),
        note: 'Gated strictly on adapters observing both passing and failing verification runs. Consecutive edits between retries count as one iteration; reruns without an intervening edit are excluded.',
        children: (
          <div className={styles.stage}>
            <div className={styles.statGrid}>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>Median cycles to green</span>
                <span className={styles.statValue}>
                  {fmtDecimal(vl.medianCyclesToGreen, 1)}
                </span>
                <span className={styles.statSub}>
                  {vl.resolvedCycles > 0
                    ? `Across ${fmtCount(vl.resolvedCycles)} resolved loops`
                    : 'No failed loops resolved'}
                </span>
              </div>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>Max cycles</span>
                <span className={styles.statValue}>
                  {vl.maxCyclesToGreen != null ? fmtCount(vl.maxCyclesToGreen) : '--'}
                </span>
                <span className={styles.statSub}>Longest recovery sequence</span>
              </div>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>First-try passes</span>
                <span className={styles.statValue}>{fmtCount(vl.firstTryPasses)}</span>
                <span className={styles.statSub}>Green with zero prior failures</span>
              </div>
            </div>

            {vl.byKind.length > 0 ? (
              <div className={styles.tableScroll}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>Check kind</th>
                      <th className={styles.numCol}>Median cycles</th>
                      <th className={styles.numCol}>Resolved loops</th>
                      <th className={styles.numCol}>Fail iterations</th>
                      <th className={styles.numCol}>First-try passes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {vl.byKind.map((row) => (
                      <tr key={row.kind}>
                        <td>{VERIFICATION_KIND_LABELS[row.kind]}</td>
                        <td className={styles.numCol}>{fmtDecimal(row.medianCycles, 1)}</td>
                        <td className={styles.numCol}>{fmtCount(row.resolvedCycles)}</td>
                        <td className={styles.numCol}>{fmtCount(row.totalFailIterations)}</td>
                        <td className={styles.numCol}>{fmtCount(row.firstTryPasses)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        ),
      }),
    );
  }

  if (undo.sessionsTotal > 0) {
    questions.push(
      listQuestion({
        id: 'undo-outcomes',
        question: 'How often do sessions undo, and how do they finish?',
        answer:
          undo.sessionsWithUndo > 0 ? (
            <>
              <Metric tone="neutral">{fmtRatePct(undo.sessionRate, 1)}</Metric> of sessions (
              {fmtCount(undo.sessionsWithUndo)}/{fmtCount(undo.sessionsTotal)}) recorded an undo
              command ({countMetric(undo.undoCalls, 'total undo call')}).
              {undo.undoSessionsShipRate != null ? (
                <>
                  {' '}
                  Of sessions with undo,{' '}
                  <Metric tone="neutral">{fmtRatePct(undo.undoSessionsShipRate, 0)}</Metric> shipped
                  a commit ({fmtCount(undo.undoSessionsShipped)}/
                  {fmtCount(undo.undoSessionsShipDeterminable)})
                  {undo.cleanSessionsShipRate != null ? (
                    <>
                      {' '}
                      compared to{' '}
                      <Metric tone="neutral">{fmtRatePct(undo.cleanSessionsShipRate, 0)}</Metric> (
                      {fmtCount(undo.cleanSessionsShipped)}/
                      {fmtCount(undo.cleanSessionsShipDeterminable)}) without undo
                    </>
                  ) : null}
                  .
                </>
              ) : null}
            </>
          ) : (
            <>
              Zero undo commands recorded across {countMetric(undo.sessionsTotal, 'session')} in{' '}
              {windowPhrase(overview.rangeDays)}
              {undo.cleanSessionsShipRate != null ? (
                <>
                  ; ship rate was{' '}
                  <Metric tone="neutral">{fmtRatePct(undo.cleanSessionsShipRate, 0)}</Metric> (
                  {fmtCount(undo.cleanSessionsShipped)}/
                  {fmtCount(undo.cleanSessionsShipDeterminable)})
                </>
              ) : null}
              .
            </>
          ),
        note: 'Descriptive pairing only. Undoing or discarding exploratory edits before landing clean code is common and is never graded as negative.',
        children: (
          <div className={styles.stage}>
            <div className={styles.statGrid}>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>Sessions with undo</span>
                <span className={styles.statValue}>{fmtRatePct(undo.sessionRate, 1)}</span>
                <span className={styles.statSub}>
                  {fmtCount(undo.sessionsWithUndo)}/{fmtCount(undo.sessionsTotal)} sessions
                </span>
              </div>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>Ship rate (with undo)</span>
                <span className={styles.statValue}>
                  {fmtRatePct(undo.undoSessionsShipRate, 0)}
                </span>
                <span className={styles.statSub}>
                  {undo.undoSessionsShipDeterminable > 0
                    ? `${fmtCount(undo.undoSessionsShipped)}/${fmtCount(undo.undoSessionsShipDeterminable)} determinable`
                    : 'No determinable sessions'}
                </span>
              </div>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>Ship rate (without undo)</span>
                <span className={styles.statValue}>
                  {fmtRatePct(undo.cleanSessionsShipRate, 0)}
                </span>
                <span className={styles.statSub}>
                  {undo.cleanSessionsShipDeterminable > 0
                    ? `${fmtCount(undo.cleanSessionsShipped)}/${fmtCount(undo.cleanSessionsShipDeterminable)} determinable`
                    : 'No determinable sessions'}
                </span>
              </div>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>Undo session survival</span>
                <span className={styles.statValue}>
                  {undo.undoSessionsRetained + undo.undoSessionsOverwritten > 0
                    ? `${fmtCount(undo.undoSessionsRetained)}/${fmtCount(undo.undoSessionsRetained + undo.undoSessionsOverwritten)}`
                    : '--'}
                </span>
                <span className={styles.statSub}>
                  {undo.undoSessionsRetained + undo.undoSessionsOverwritten > 0
                    ? `${fmtCount(undo.undoSessionsRetained)} retained, ${fmtCount(undo.undoSessionsOverwritten)} overwritten`
                    : 'No matured survival checks'}
                </span>
              </div>
            </div>

            {undo.byKind.length > 0 ? (
              <div className={styles.kindList}>
                {undo.byKind.map((entry) => (
                  <span key={entry.kind} className={styles.kindItem}>
                    {UNDO_KIND_LABELS[entry.kind]}: <strong>{fmtCount(entry.calls)}</strong> (
                    {fmtCount(entry.sessions)} {plural(entry.sessions, 'session')})
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ),
      }),
    );
  }

  return questions;
}
