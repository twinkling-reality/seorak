import {
  FocusedDetailView,
  Metric,
  listQuestion,
  type FocusedQuestion,
} from '../../../../components/DetailView/index.js';
import { formatAgentLabel } from '../../../../lib/agentLabels.js';
import type { OverviewSnapshot } from '../../../../lib/apiSchemas.js';
import {
  fmtDecimal,
  fmtDurationMs,
  fmtMinutes,
  fmtRatePct,
} from '../../../../lib/performanceFormat.js';
import { setQueryParam, useQueryParam } from '../../../../lib/router.js';
import { countMetric, fmtCount, windowPhrase } from '../../../../lib/voice/index.js';

import styles from './AutonomyPanel.module.css';

/**
 * ActivityDetailView -> AutonomyPanel (lazy-loaded).
 * Surfaces Autonomy Span (median tool calls and active minutes per prompt,
 * gated strictly on prompt-observed sessions) and Session Time Split
 * (agent working vs waiting on human vs 5-30m idle).
 */
export function AutonomyPanel({ overview }: { overview: OverviewSnapshot }) {
  const activeId = useQueryParam('q');
  const { autonomy } = overview.performance;
  const { overall, byAgent, byProject, timeSplit } = autonomy;

  const hasSpan = overall.sessionsObserved > 0;
  const hasTimeSplit = timeSplit != null && timeSplit.sessionsMeasured > 0;

  if (!hasSpan && !hasTimeSplit) {
    return (
      <span className={styles.empty}>
        Autonomy span and session time split appear once sessions with prompts or multi-step tool
        activity accrue in {windowPhrase(overview.rangeDays)}.
      </span>
    );
  }

  const questions: FocusedQuestion[] = [];

  if (hasSpan) {
    questions.push(
      listQuestion({
        id: 'autonomy-span',
        question: 'How long do sessions run per prompt?',
        answer: (
          <>
            Across {countMetric(overall.sessionsObserved, 'prompt-observed session')} in{' '}
            {windowPhrase(overview.rangeDays)}, the median run executed{' '}
            <Metric tone="neutral">{fmtDecimal(overall.medianCallsPerPrompt, 1)}</Metric> tool calls
            per prompt
            {overall.medianActiveMinutesPerPrompt != null ? (
              <>
                {' '}
                and worked{' '}
                <Metric tone="neutral">
                  {fmtMinutes(overall.medianActiveMinutesPerPrompt)}
                </Metric>{' '}
                of active time per prompt
              </>
            ) : null}
            .
          </>
        ),
        note: 'Gated strictly on adapters observing prompt hooks. Sessions without observed prompts are excluded from the denominator rather than divided by zero.',
        children: (
          <div className={styles.stage}>
            <div className={styles.statGrid}>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>Median calls / prompt</span>
                <span className={styles.statValue}>
                  {fmtDecimal(overall.medianCallsPerPrompt, 1)}
                </span>
                <span className={styles.statSub}>
                  {fmtCount(overall.toolCallsTotal)} calls across {fmtCount(overall.promptsTotal)}{' '}
                  prompts
                </span>
              </div>
              <div className={styles.statCell}>
                <span className={styles.statLabel}>Median active / prompt</span>
                <span className={styles.statValue}>
                  {fmtMinutes(overall.medianActiveMinutesPerPrompt)}
                </span>
                <span className={styles.statSub}>
                  {fmtCount(overall.sessionsObserved)} sessions observed
                </span>
              </div>
            </div>

            {byAgent.length > 0 || byProject.length > 0 ? (
              <div className={styles.tablesGrid}>
                {byAgent.length > 0 ? (
                  <div>
                    <h4 className={styles.subhead}>By agent</h4>
                    <div className={styles.tableScroll}>
                      <table className={styles.table}>
                        <thead>
                          <tr>
                            <th>Agent</th>
                            <th className={styles.numCol}>Calls / prompt</th>
                            <th className={styles.numCol}>Active / prompt</th>
                            <th className={styles.numCol}>Sessions</th>
                          </tr>
                        </thead>
                        <tbody>
                          {byAgent.map((row) => (
                            <tr key={row.agent}>
                              <td>{formatAgentLabel(row.agent)}</td>
                              <td className={styles.numCol}>
                                {fmtDecimal(row.medianCallsPerPrompt, 1)}
                              </td>
                              <td className={styles.numCol}>
                                {fmtMinutes(row.medianActiveMinutesPerPrompt)}
                              </td>
                              <td className={styles.numCol}>
                                {fmtCount(row.sessionsObserved)}
                                <span className={styles.denom}>{fmtCount(row.promptsTotal)}p</span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : null}

                {byProject.length > 0 ? (
                  <div>
                    <h4 className={styles.subhead}>By project</h4>
                    <div className={styles.tableScroll}>
                      <table className={styles.table}>
                        <thead>
                          <tr>
                            <th>Project</th>
                            <th className={styles.numCol}>Calls / prompt</th>
                            <th className={styles.numCol}>Active / prompt</th>
                            <th className={styles.numCol}>Sessions</th>
                          </tr>
                        </thead>
                        <tbody>
                          {byProject.slice(0, 8).map((row) => (
                            <tr key={row.repoId}>
                              <td>{row.project}</td>
                              <td className={styles.numCol}>
                                {fmtDecimal(row.medianCallsPerPrompt, 1)}
                              </td>
                              <td className={styles.numCol}>
                                {fmtMinutes(row.medianActiveMinutesPerPrompt)}
                              </td>
                              <td className={styles.numCol}>
                                {fmtCount(row.sessionsObserved)}
                                <span className={styles.denom}>{fmtCount(row.promptsTotal)}p</span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ),
      }),
    );
  }

  if (hasTimeSplit && timeSplit != null) {
    const waitingMs = timeSplit.waitingOnHumanMs ?? 0;
    const totalMs = timeSplit.agentWorkingMs + waitingMs + timeSplit.idleMs;
    const workingShare = totalMs > 0 ? timeSplit.agentWorkingMs / totalMs : null;
    const waitingShare =
      totalMs > 0 && timeSplit.waitingOnHumanMs != null ? waitingMs / totalMs : null;
    const idleShare = totalMs > 0 ? timeSplit.idleMs / totalMs : null;

    questions.push(
      listQuestion({
        id: 'time-split',
        question: 'Where did active session wall-clock time go?',
        answer: (
          <>
            Across {countMetric(timeSplit.sessionsMeasured, 'measured session')}, agents spent{' '}
            <Metric tone="neutral">{fmtDurationMs(timeSplit.agentWorkingMs)}</Metric> actively
            working ({fmtRatePct(workingShare, 0)})
            {timeSplit.waitingOnHumanMs != null ? (
              <>
                , <Metric>{fmtDurationMs(timeSplit.waitingOnHumanMs)}</Metric> waiting on you (
                {fmtRatePct(waitingShare, 0)} across{' '}
                {countMetric(timeSplit.waitTransitions, 'wait transition')})
              </>
            ) : (
              <> with no human-wait transitions recorded</>
            )}
            , and <Metric tone="neutral">{fmtDurationMs(timeSplit.idleMs)}</Metric> in 5-30m idle
            gaps.
          </>
        ),
        note: 'Gaps over 30 minutes are excluded as parked breaks so abandoned sessions never inflate waiting or idle totals.',
        children: (
          <div className={styles.splitBarWrap}>
            {totalMs > 0 ? (
              <div
                className={styles.splitBar}
                role="img"
                aria-label={`Session time split: ${fmtRatePct(workingShare, 0)} agent working, ${fmtRatePct(waitingShare, 0)} waiting on you, ${fmtRatePct(idleShare, 0)} idle`}
              >
                {timeSplit.agentWorkingMs > 0 ? (
                  <div
                    className={styles.segWorking}
                    style={{ width: `${(timeSplit.agentWorkingMs / totalMs) * 100}%` }}
                  />
                ) : null}
                {waitingMs > 0 ? (
                  <div
                    className={styles.segWaiting}
                    style={{ width: `${(waitingMs / totalMs) * 100}%` }}
                  />
                ) : null}
                {timeSplit.idleMs > 0 ? (
                  <div
                    className={styles.segIdle}
                    style={{ width: `${(timeSplit.idleMs / totalMs) * 100}%` }}
                  />
                ) : null}
              </div>
            ) : null}

            <div className={styles.splitLegend}>
              <div className={styles.legendEntry}>
                <span className={styles.legendHead}>
                  <span className={styles.swatchWorking} aria-hidden="true" />
                  Agent working
                </span>
                <span className={styles.legendVal}>{fmtDurationMs(timeSplit.agentWorkingMs)}</span>
                <span className={styles.legendSub}>
                  {fmtRatePct(workingShare, 1)} (gaps &lt;= 5m)
                </span>
              </div>

              <div className={styles.legendEntry}>
                <span className={styles.legendHead}>
                  <span className={styles.swatchWaiting} aria-hidden="true" />
                  Waiting on you
                </span>
                <span
                  className={
                    timeSplit.waitingOnHumanMs != null && timeSplit.waitingOnHumanMs > 0
                      ? `${styles.legendVal} ${styles.toneWarn}`
                      : styles.legendVal
                  }
                >
                  {fmtDurationMs(timeSplit.waitingOnHumanMs)}
                </span>
                <span className={styles.legendSub}>
                  {timeSplit.waitTransitions > 0
                    ? `${fmtRatePct(waitingShare, 1)} (${fmtCount(timeSplit.waitTransitions)} transitions)`
                    : 'No wait hooks observed'}
                </span>
              </div>

              <div className={styles.legendEntry}>
                <span className={styles.legendHead}>
                  <span className={styles.swatchIdle} aria-hidden="true" />
                  Idle (5-30m)
                </span>
                <span className={styles.legendVal}>{fmtDurationMs(timeSplit.idleMs)}</span>
                <span className={styles.legendSub}>
                  {fmtRatePct(idleShare, 1)} ({fmtCount(timeSplit.sessionsMeasured)} sessions)
                </span>
              </div>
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
