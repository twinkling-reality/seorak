import clsx from 'clsx';
import type { LeakFinding } from '@seorak/types';

import OutlineActionButton from '../../components/controls/OutlineActionButton.js';
import RangePills from '../../components/RangePills/RangePills.js';
import { leakRequest } from './footprintActions.js';
import {
  PREVENT_LABELS,
  LEAK_CONFIDENCE_WORDS,
  LEAK_STATUS_WORDS,
  NOT_MEASURED_YET,
  formatBytes,
  perDay,
  percent,
  toolWords,
} from './footprintCopy.js';
import styles from './FootprintView.module.css';

/** A link only over https; any other scheme, or no parseable URL, draws none. */
function httpsUrl(url: string | null): string | null {
  if (url === null) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function Finding({
  leak,
  maxBytesPerDay,
  queued,
  sending,
  onFix,
}: {
  leak: LeakFinding;
  maxBytesPerDay: number;
  queued: boolean;
  sending: boolean;
  onFix: (leak: LeakFinding) => void;
}) {
  const offered = leakRequest(leak) !== null;
  const pullRequest = httpsUrl(leak.fix?.pullRequestUrl ?? null);
  const { tracedTo } = leak;
  const where = [tracedTo.project, tracedTo.command].filter(Boolean).join(', ');
  const size = leak.bytesPerDay === null ? 'size not measured' : `${formatBytes(leak.bytesPerDay)} a day`;
  const joined = tracedTo.sessionRefs.length;
  const trace =
    tracedTo.confidence === 'joined' && joined > 0
      ? `traced to ${joined.toLocaleString()} session${joined === 1 ? '' : 's'}`
      : LEAK_CONFIDENCE_WORDS[tracedTo.confidence];
  return (
    <li className={styles.leak} data-leak={leak.leakRef} data-status={leak.status}>
      <div className={styles.leakHead}>
        <code className={styles.leakPattern}>{leak.pattern}</code>
        <span className={clsx(styles.leakStatus, styles[`leak_${leak.status}`])}>
          {LEAK_STATUS_WORDS[leak.status]}
        </span>
      </div>
      <p className={styles.leakLine}>
        {perDay(leak.bornPerDay)}, {size}. {percent(leak.survivalRate)} outlive the command that
        made them.
      </p>
      {leak.bytesPerDay != null && maxBytesPerDay > 0 ? (
        <div className={styles.leakMeterTrack} aria-hidden="true">
          <span
            className={styles.leakMeterFill}
            style={{
              width: `${Math.max(6, Math.round((leak.bytesPerDay / maxBytesPerDay) * 100))}%`,
            }}
          />
        </div>
      ) : null}
      <p className={styles.leakTrace}>
        {where || toolWords(leak.tool)}, {trace}
      </p>
      {offered || queued ? (
        <div className={styles.leakActions}>
          {queued ? <span className={styles.queued}>Queued</span> : null}
          {offered ? (
            <OutlineActionButton size="sm" disabled={queued || sending} onClick={() => onFix(leak)}>
              {PREVENT_LABELS.fix_at_source}
            </OutlineActionButton>
          ) : null}
        </div>
      ) : null}
      {pullRequest ? (
        <a className={styles.leakLink} href={pullRequest} target="_blank" rel="noreferrer">
          Draft Pull Request
        </a>
      ) : null}
    </li>
  );
}

/**
 * Files that keep being made and are never removed after their maker
 * finishes. Each one traces to a project and command where Seorak can tell.
 */
export default function LeakFindings({
  measured,
  leaks,
  queued,
  sending,
  onFix,
  days = 7,
  onDaysChange,
}: {
  /** False while the footprint's `observedAt` is null: no finding is shown, and
   *  an empty list is not "no leaks". */
  measured: boolean;
  leaks: readonly LeakFinding[];
  /** Findings whose Fix at Source this page queued, until the next read. */
  queued: ReadonlySet<string>;
  sending: ReadonlySet<string>;
  onFix: (leak: LeakFinding) => void;
  days?: 7 | 30;
  onDaysChange?: (days: 7 | 30) => void;
}) {
  return (
    <section className={styles.leaks} aria-label="Leaks">
      <div className={styles.leaksHeader}>
        <h2 className={styles.sectionHead}>Leaks</h2>
        {measured && onDaysChange ? (
          <RangePills<7 | 30>
            value={days}
            options={[7, 30] as const}
            onChange={onDaysChange}
            size="sm"
            ariaLabel="Leaks window"
          />
        ) : null}
      </div>
      <p className={styles.quiet}>
        Things that keep being made and never removed, over the last {days} days.
      </p>
      {!measured ? (
        <p className={styles.quiet}>{NOT_MEASURED_YET}</p>
      ) : leaks.length === 0 ? (
        // Names no window and claims no search: an empty list is only that.
        <p className={styles.quiet}>No leak findings.</p>
      ) : (
        <ul className={styles.leakList}>
          {(() => {
            const maxBytesPerDay = leaks.reduce(
              (m, l) => (l.bytesPerDay != null && l.bytesPerDay > m ? l.bytesPerDay : m),
              0,
            );
            return leaks.map((leak) => (
              <Finding
                key={leak.leakRef}
                leak={leak}
                maxBytesPerDay={maxBytesPerDay}
                queued={queued.has(leak.leakRef)}
                sending={sending.has(leak.leakRef)}
                onFix={onFix}
              />
            ));
          })()}
        </ul>
      )}
    </section>
  );
}
