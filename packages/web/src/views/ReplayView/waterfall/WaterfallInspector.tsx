import AnchoredPopover, { type AnchorRectLike } from '../../../components/Tooltip/AnchoredPopover.js';
import { formatElapsedClock } from '../../../components/viz/time/timeWindow.js';
import { formatCost, formatTokens } from '../../../widgets/utils.js';
import type { WaterfallSpan } from '../runsWaterfallModel.js';
import { formatMsShort, formatWallStamp, spanKindLabel } from './waterfallHelpers.js';
import styles from '../ReplayView.module.css';

interface WaterfallInspectorProps {
  inspected: {
    span: WaterfallSpan;
    rect: AnchorRectLike;
  } | null;
  totalSpanMs: number;
  onClose: () => void;
}

export function WaterfallInspector({
  inspected,
  totalSpanMs,
  onClose,
}: WaterfallInspectorProps) {
  return (
    <AnchoredPopover
      open={Boolean(inspected)}
      anchorRect={inspected?.rect ?? null}
      onClose={onClose}
      ariaLabel="Span details"
      placement="bottom"
    >
      {inspected ? (
        <div className={styles.spanInspector}>
          <div className={styles.inspectorHeader}>
            <div className={styles.inspectorTitleRow}>
              <strong className={styles.inspectorTitle}>{inspected.span.label}</strong>
              <span className={styles.inspectorKind}>{spanKindLabel(inspected.span.kind)}</span>
            </div>
            <button
              type="button"
              className={styles.inspectorClose}
              onClick={onClose}
              aria-label="Close span inspector"
            >
              Close
            </button>
          </div>

          <dl className={styles.inspectorGrid}>
            <div>
              <dt>Offset</dt>
              <dd>{formatElapsedClock(inspected.span.startMs, totalSpanMs)}</dd>
            </div>
            <div>
              <dt>Wall clock</dt>
              <dd>{formatWallStamp(inspected.span.at)}</dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd>{formatMsShort(inspected.span.durationMs)}</dd>
            </div>
            {inspected.span.measuredDurationMs != null ? (
              <div>
                <dt>Measured exec</dt>
                <dd>{formatMsShort(inspected.span.measuredDurationMs)}</dd>
              </div>
            ) : null}
            {inspected.span.compactTrigger ? (
              <div>
                <dt>Compaction</dt>
                <dd>{inspected.span.compactTrigger}</dd>
              </div>
            ) : null}
            <div>
              <dt>Cost slice</dt>
              <dd>
                {inspected.span.costMeasured === false || inspected.span.costUsd == null
                  ? '--'
                  : formatCost(inspected.span.costUsd)}
              </dd>
            </div>
            {inspected.span.toolName ? (
              <div>
                <dt>Tool</dt>
                <dd>{inspected.span.toolName}</dd>
              </div>
            ) : null}
            {inspected.span.toolCallCount && inspected.span.toolCallCount > 1 ? (
              <div>
                <dt>Calls in burst</dt>
                <dd>{inspected.span.toolCallCount}</dd>
              </div>
            ) : null}
            {inspected.span.fileCategory ? (
              <div>
                <dt>File category</dt>
                <dd>{inspected.span.fileCategory}</dd>
              </div>
            ) : null}
            {inspected.span.fileLanguage ? (
              <div>
                <dt>Language</dt>
                <dd>{inspected.span.fileLanguage}</dd>
              </div>
            ) : null}
            {inspected.span.verificationKind ? (
              <div>
                <dt>Verification</dt>
                <dd>
                  {inspected.span.verificationKind} (
                  {inspected.span.verificationPassed === false ? 'failed' : 'passed'})
                </dd>
              </div>
            ) : null}
            {inspected.span.undoKind ? (
              <div>
                <dt>Undo</dt>
                <dd>{inspected.span.undoKind}</dd>
              </div>
            ) : null}
            {inspected.span.notificationType ? (
              <div>
                <dt>Notification</dt>
                <dd>{inspected.span.notificationType}</dd>
              </div>
            ) : null}
            {inspected.span.tokensTotal != null && inspected.span.tokensTotal > 0 ? (
              <div>
                <dt>Tokens</dt>
                <dd>{formatTokens(inspected.span.tokensTotal)}</dd>
              </div>
            ) : null}
            <div>
              <dt>Status</dt>
              <dd className={inspected.span.errored ? styles.valueErr : ''}>
                {inspected.span.errored
                  ? 'Failed'
                  : inspected.span.isRetry
                    ? 'Retry after error'
                    : 'Completed'}
              </dd>
            </div>
          </dl>

          <p className={styles.inspectorPrivacyNote}>
            Content-free trace (ADR 010): metadata and counts only, never prompts or file paths.
          </p>
        </div>
      ) : null}
    </AnchoredPopover>
  );
}
