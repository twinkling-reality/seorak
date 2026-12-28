import { AnnotatedStrip, type AnnotatedStripSegment } from '../../../widgets/bodies/atoms/AnnotatedStrip.js';
import { COLLAPSED_CHILD_LIMIT } from './waterfallHelpers.js';
import styles from '../ReplayView.module.css';

interface WaterfallFooterProps {
  totalTracks: number;
  visibleTrackCount: number;
  hiddenTrackCount: number;
  showAllTracks: boolean;
  onToggleShowAllTracks: () => void;
  concurrencyPathD: string;
  toolSegments: AnnotatedStripSegment[];
  fileSegments: AnnotatedStripSegment[];
  totalToolCalls: number;
  totalFileTouches: number;
}

export function WaterfallFooter({
  totalTracks,
  visibleTrackCount,
  hiddenTrackCount,
  showAllTracks,
  onToggleShowAllTracks,
  concurrencyPathD,
  toolSegments,
  fileSegments,
  totalToolCalls,
  totalFileTouches,
}: WaterfallFooterProps) {
  return (
    <>
      <div className={styles.waterfallLegendBar} aria-label="Span visual key">
        <div className={styles.legendInline}>
          <span className={styles.legendItem}>
            <span className={`${styles.legendSwatch} ${styles.swatchSolid}`} aria-hidden="true" />
            Edit
          </span>
          <span className={styles.legendItem}>
            <span className={`${styles.legendSwatch} ${styles.swatchTranslucent}`} aria-hidden="true" />
            Tool
          </span>
          <span className={styles.legendItem}>
            <span className={`${styles.legendSwatch} ${styles.swatchVerify}`} aria-hidden="true" />
            Verify
          </span>
          <span className={styles.legendItem}>
            <span className={`${styles.legendSwatch} ${styles.swatchHatched}`} aria-hidden="true" />
            Idle
          </span>
          <span className={styles.legendItem}>
            <span className={styles.legendErrorMark} aria-hidden="true" />
            Error
          </span>
        </div>
      </div>

      {totalTracks > COLLAPSED_CHILD_LIMIT + 1 ? (
        <div className={styles.swarmFooterRow}>
          <div className={styles.swarmFooterLeft}>
            <span className={styles.mutedMeta}>
              {showAllTracks
                ? `All ${totalTracks} tracks`
                : `Top ${visibleTrackCount} of ${totalTracks} tracks`}
            </span>
            <button
              type="button"
              className={styles.swarmToggleBtn}
              onClick={onToggleShowAllTracks}
            >
              {showAllTracks
                ? `Collapse (${COLLAPSED_CHILD_LIMIT + 1})`
                : `Show all ${totalTracks} (+${hiddenTrackCount})`}
            </button>
          </div>
          <div className={styles.concurrencyWrap} title="Parallel active swarm tracks across the run">
            <span className={styles.concurrencyLabel}>Swarm concurrency</span>
            <svg
              className={styles.concurrencySvg}
              viewBox="0 0 1000 14"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              {concurrencyPathD ? (
                <path d={concurrencyPathD} className={styles.concurrencyFill} />
              ) : null}
            </svg>
          </div>
        </div>
      ) : null}

      {toolSegments.length > 0 || fileSegments.length > 0 ? (
        <div className={styles.breakdownStrip}>
          {toolSegments.length > 0 ? (
            <div className={styles.breakdownCol}>
              <div className={styles.breakdownHead}>
                <span className={styles.breakdownTitle}>Tool mix</span>
                <span className={styles.mutedMeta}>{totalToolCalls.toLocaleString()} calls</span>
              </div>
              <AnnotatedStrip
                segments={toolSegments}
                ariaLabel="Tool call breakdown"
                stripHeight={10}
                legendValueFor={(seg) =>
                  `${Math.round((seg.value / Math.max(1, totalToolCalls)) * 100)}%`
                }
              />
            </div>
          ) : null}
          {fileSegments.length > 0 ? (
            <div className={styles.breakdownCol}>
              <div className={styles.breakdownHead}>
                <span className={styles.breakdownTitle}>File touch mix</span>
                <span className={styles.mutedMeta}>{totalFileTouches.toLocaleString()} touches</span>
              </div>
              <AnnotatedStrip
                segments={fileSegments}
                ariaLabel="File category and language breakdown"
                stripHeight={10}
                legendValueFor={(seg) =>
                  `${Math.round((seg.value / Math.max(1, totalFileTouches)) * 100)}%`
                }
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
