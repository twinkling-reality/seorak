import {
  FocusedDetailView,
  Metric,
  listQuestion,
  type FocusedQuestion,
} from '../../../../components/DetailView/index.js';
import { setQueryParam, useQueryParam } from '../../../../lib/router.js';
import type { OverviewSnapshot } from '../../../../lib/apiSchemas.js';
import { formatAgentLabel } from '../../../../lib/agentLabels.js';
import { countMetric, fmtCount, plural, windowPhrase } from '../../../../lib/voice/index.js';
import {
  DiffHygieneSummaryList,
  RunVerificationSummaryGrid,
  VerificationReceiptsTable,
  cleanVerificationRate,
} from '../../../../widgets/bodies/IntegrityWidgets.js';
import { buildVerificationLoopQuestions } from './VerificationLoopsSection.js';

import styles from '../OutcomesDetailView.module.css';

/**
 * OutcomesDetailView -> VerificationPanel (lazy-loaded).
 * Surfaces Run Verification posture, on-machine diff hygiene facts,
 * edit-to-green verification loop depth, outcome-conditioned undo stats, and
 * per-session Run Verification Receipts with rescue callouts.
 */
export function VerificationPanel({ overview }: { overview: OverviewSnapshot }) {
  const activeId = useQueryParam('q');
  const integrity = overview.integrity;
  const loopQuestions = buildVerificationLoopQuestions(overview);

  if (
    integrity.sessionsEvaluated === 0 &&
    integrity.recentReceipts.length === 0 &&
    loopQuestions.length === 0
  ) {
    return (
      <span className={styles.empty}>
        Run verification receipts, edit-to-green loops, and undo stats fill in as sessions edit
        files and run test, typecheck, build, or lint checks.
      </span>
    );
  }

  const rate = cleanVerificationRate(integrity);
  const cleanPct = rate !== null ? Math.round(rate * 100) : null;
  const questions: FocusedQuestion[] = [];

  if (integrity.sessionsEvaluated > 0 || integrity.recentReceipts.length > 0) {
    questions.push(
      listQuestion({
        id: 'posture',
        question: 'Did runs verify their edits before stopping?',
        answer:
          cleanPct !== null ? (
            <>
              <Metric tone="neutral">{cleanPct}%</Metric> of{' '}
              {countMetric(integrity.sessionsEvaluated, 'evaluated run')} finished with a passing
              check and zero unverified edits after it.
              {integrity.staleVerificationCount > 0 ? (
                <>
                  {' '}
                  {countMetric(integrity.staleVerificationCount, 'run')} made{' '}
                  {countMetric(integrity.totalUnverifiedEditsAfterCheck, 'edit')} after the last
                  passing check.
                </>
              ) : null}
            </>
          ) : (
            <>No evaluated runs in {windowPhrase(overview.rangeDays)} yet.</>
          ),
        note: 'Derived from tool-call event order on your machine, never an LLM grade.',
        children: <RunVerificationSummaryGrid integrity={integrity} />,
      }),
    );
  }

  questions.push(...loopQuestions);

  const ht = integrity.hygieneTotals;
  const totalHygieneFlags =
    ht.testFilesDeleted +
    ht.testCasesDeleted +
    ht.skipsAdded +
    ht.suppressionsAdded +
    ht.editThrashFiles +
    ht.assertionsWeakened +
    ht.gateFilesModified +
    ht.emptyCatchesAdded;

  if (integrity.sessionsEvaluated > 0 || ht.diffInspectedSessions > 0) {
    questions.push(
      listQuestion({
        id: 'hygiene',
        question: 'What did on-machine diff hygiene find?',
        answer:
          ht.diffInspectedSessions === 0 ? (
            <>
              No git working-tree diffs were observable for sessions in{' '}
              {windowPhrase(overview.rangeDays)}.
            </>
          ) : totalHygieneFlags === 0 ? (
            <>
              Zero test deletions, skips, suppressions, weakened assertions, gate edits, empty
              catches, or edit-thrash loops across{' '}
              {countMetric(ht.diffInspectedSessions, 'inspected session')}.
            </>
          ) : (
            <>
              Across {countMetric(ht.diffInspectedSessions, 'inspected session')}, diff checks
              recorded <Metric>{fmtCount(totalHygieneFlags)}</Metric> hygiene{' '}
              {plural(totalHygieneFlags, 'item')}.
            </>
          ),
        note: 'Content-free counts only. File paths, code, and test names never leave your machine.',
        children: <DiffHygieneSummaryList hygieneTotals={ht} />,
      }),
    );
  }

  if (integrity.recentReceipts.length > 0) {
    const rescueRows = integrity.recentReceipts.filter((r) => r.rescuedFromAgent !== null);
    const firstRescue = rescueRows[0];
    questions.push(
      listQuestion({
        id: 'receipts',
        question: 'What does each session receipt show?',
        answer: (
          <>
            Showing {countMetric(integrity.recentReceipts.length, 'recent session receipt')}
            {firstRescue && firstRescue.rescuedFromAgent ? (
              <>
                , including {countMetric(rescueRows.length, 'cross-agent rescue')} such as{' '}
                <Metric tone="neutral">{formatAgentLabel(firstRescue.agent)}</Metric> stabilizing
                files after{' '}
                <Metric tone="neutral">{formatAgentLabel(firstRescue.rescuedFromAgent)}</Metric>
              </>
            ) : null}
            .
          </>
        ),
        children: (
          <VerificationReceiptsTable
            rows={integrity.recentReceipts}
            rangeDays={
              overview.rangeDays === 30 || overview.rangeDays === 90
                ? overview.rangeDays
                : 7
            }
          />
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
