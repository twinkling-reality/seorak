import type { MouseEvent as ReactMouseEvent } from 'react';
import { formatCost } from '../../../widgets/utils.js';
import type {
  WaterfallModel,
  WaterfallSpan,
  WaterfallTrack,
} from '../runsWaterfallModel.js';
import {
  formatCompactCount,
  formatMsShort,
  SIGNIFICANT_MILESTONES,
  TRACK_HEIGHT,
  type ScaleMode,
} from './waterfallHelpers.js';
import styles from '../ReplayView.module.css';

export function TrackLabelRow({
  track,
  focused,
  hovered,
  onHover,
  onSelect,
}: {
  track: WaterfallTrack;
  focused: boolean;
  hovered: boolean;
  onHover: () => void;
  onSelect: () => void;
}) {
  const isLive = track.status === 'active' || track.status === 'waiting';
  const costText = track.totalCostUsd != null ? formatCost(track.totalCostUsd) : null;
  return (
    <button
      type="button"
      className={`${styles.trackLabelRow} ${focused ? styles.trackLabelFocused : ''} ${
        hovered ? styles.trackLabelHovered : ''
      }`}
      style={{
        height: `${TRACK_HEIGHT}px`,
        paddingLeft: `${8 + Math.min(track.depth, 3) * 10}px`,
      }}
      onMouseEnter={onHover}
      onClick={onSelect}
      aria-pressed={focused}
      title={`${track.agentLabel} (${formatMsShort(track.durationMs)}, ${track.toolCallCount} tools${costText ? `, ${costText}` : ''})`}
    >
      <div className={styles.trackLabelTop}>
        <span className={styles.trackAgentName}>{track.agentLabel}</span>
        {isLive ? <span className={styles.liveWord}>live</span> : null}
        {track.depth > 0 ? <span className={styles.subagentTag}>Sub</span> : null}
        {track.errorCount > 0 ? (
          <span className={styles.miniErrTag}>{track.errorCount} err</span>
        ) : null}
        {track.hasHygieneWarning ? (
          track.errorCount > 0 ? (
            <span
              className={styles.miniWarnDot}
              title="Diff hygiene warning"
              aria-label="Diff hygiene warning"
            />
          ) : (
            <span className={styles.miniWarnTag} title="Diff hygiene warning">
              Hygiene
            </span>
          )
        ) : null}
      </div>
      <div className={styles.trackLabelMeta}>
        <span className={styles.trackMetaItem}>{formatMsShort(track.durationMs)}</span>
        <span className={styles.trackMetaItem}>
          {formatCompactCount(track.toolCallCount)} tools
        </span>
        {costText ? <span className={styles.trackMetaItem}>{costText}</span> : null}
      </div>
    </button>
  );
}

interface WaterfallTrackLaneProps {
  track: WaterfallTrack;
  focused: boolean;
  effectiveMode: ScaleMode;
  compressedGaps: WaterfallModel['compressed']['gaps'];
  selectedSpanId: string | null;
  fracForMs: (ms: number) => number;
  onHoverTrack: (sessionId: string) => void;
  onSpanClick: (span: WaterfallSpan, event: ReactMouseEvent<HTMLButtonElement>) => void;
  onPlayheadChange: (ms: number) => void;
  onFocusSession: (sessionId: string) => void;
}

export function WaterfallTrackLane({
  track,
  focused,
  effectiveMode,
  compressedGaps,
  selectedSpanId,
  fracForMs,
  onHoverTrack,
  onSpanClick,
  onPlayheadChange,
  onFocusSession,
}: WaterfallTrackLaneProps) {
  const isLiveTrack = track.status === 'active' || track.status === 'waiting';
  const laneLeft = Math.max(0, fracForMs(track.startMs));
  const laneRight = Math.min(100, fracForMs(track.endMs));
  const laneWidth = Math.max(0.4, laneRight - laneLeft);

  const visibleSpans = track.spans
    .map((span) => {
      if (
        effectiveMode === 'active' &&
        span.source === 'gap' &&
        compressedGaps.some(
          (g) => span.startMs >= g.startMs - 5_000 && span.endMs <= g.endMs + 5_000,
        )
      ) {
        return null;
      }
      const leftPct = fracForMs(span.startMs);
      const rightPct = fracForMs(span.endMs);
      if (rightPct < 0 || leftPct > 100) return null;
      const clampedLeft = Math.max(0, leftPct);
      const clampedRight = Math.min(100, rightPct);
      const widthPct = Math.max(0.45, clampedRight - clampedLeft);
      return { span, clampedLeft, widthPct };
    })
    .filter(
      (v): v is { span: WaterfallSpan; clampedLeft: number; widthPct: number } => v !== null,
    );

  // Prioritize global Slowest first, then at most 1 non-overlapping Retry callout
  const placedAnnotationLefts: number[] = [];
  const annotatedIds = new Set<string>();
  for (const item of visibleSpans) {
    if (item.span.isSlowest) {
      annotatedIds.add(item.span.id);
      placedAnnotationLefts.push(item.clampedLeft);
    }
  }
  let retriesPlaced = 0;
  for (const item of visibleSpans) {
    if (retriesPlaced >= 1) break;
    if (!item.span.isRetry || item.span.isSlowest) continue;
    if (placedAnnotationLefts.some((pos) => Math.abs(pos - item.clampedLeft) < 18)) {
      continue;
    }
    annotatedIds.add(item.span.id);
    placedAnnotationLefts.push(item.clampedLeft);
    retriesPlaced += 1;
  }

  const placedErrorBadgeLefts: number[] = [];

  return (
    <div
      className={`${styles.trackLane} ${focused ? styles.trackLaneFocused : ''}`}
      style={{ height: `${TRACK_HEIGHT}px` }}
      onMouseEnter={() => onHoverTrack(track.sessionId)}
    >
      {laneRight > 0 && laneLeft < 100 ? (
        <span
          className={styles.laneBaseline}
          style={{ left: `${laneLeft}%`, width: `${laneWidth}%` }}
          aria-hidden="true"
        />
      ) : null}

      {visibleSpans.map(({ span, clampedLeft, widthPct }) => {
        const isSelected = selectedSpanId === span.id;
        const showCallout = annotatedIds.has(span.id);
        const alignCalloutRight = clampedLeft > 82;
        let showErrorBadge = false;
        if (span.errored) {
          const badgePos = clampedLeft + widthPct;
          if (
            isSelected ||
            !placedErrorBadgeLefts.some((pos) => Math.abs(pos - badgePos) < 2.2)
          ) {
            showErrorBadge = true;
            placedErrorBadgeLefts.push(badgePos);
          }
        }

        const kindClass =
          span.kind === 'verify'
            ? span.verificationPassed === false
              ? styles.spanVerifyFail
              : styles.spanVerify
            : span.fill === 'solid'
              ? isLiveTrack
                ? styles.spanSolidLive
                : styles.spanSolid
              : span.fill === 'hatched'
                ? styles.spanHatched
                : styles.spanTranslucent;

        return (
          <button
            key={span.id}
            type="button"
            data-span-id={span.id}
            className={`${styles.spanBar} ${kindClass} ${
              span.errored ? styles.spanError : ''
            } ${isSelected ? styles.spanSelected : ''}`}
            style={{
              left: `${clampedLeft}%`,
              width: `${widthPct}%`,
            }}
            onClick={(e) => onSpanClick(span, e)}
            aria-label={`${span.label}, ${formatMsShort(span.durationMs)}${
              span.errored ? ', errored' : ''
            }`}
            title={`${span.label} (${formatMsShort(span.durationMs)})`}
          >
            {widthPct >= (span.kind === 'waiting' ? 16 : 11) ? (
              <span className={styles.spanInnerLabel}>{span.label}</span>
            ) : null}
            {showErrorBadge ? (
              <span className={styles.spanErrorTick} aria-hidden="true" />
            ) : null}
            {showCallout && span.isSlowest ? (
              <span
                className={`${styles.calloutSlowest} ${
                  alignCalloutRight ? styles.calloutAlignRight : ''
                }`}
              >
                Slowest
              </span>
            ) : showCallout && span.isRetry ? (
              <span
                className={`${styles.calloutRetry} ${
                  alignCalloutRight ? styles.calloutAlignRight : ''
                }`}
              >
                Retry
              </span>
            ) : null}
          </button>
        );
      })}

      {track.markers
        .filter((m) => SIGNIFICANT_MILESTONES.has(m.kind))
        .map((marker) => {
          const left = fracForMs(marker.elapsedMs);
          if (left < 0 || left > 100) return null;
          return (
            <button
              key={marker.id}
              type="button"
              className={`${styles.milestoneTick} ${
                marker.tone === 'error'
                  ? styles.markerErr
                  : marker.tone === 'warn'
                    ? styles.markerWarn
                    : styles.markerOk
              }`}
              style={{ left: `${left}%` }}
              title={`${marker.label}${marker.detail ? `: ${marker.detail}` : ''}`}
              aria-label={`${marker.label}${marker.detail ? `: ${marker.detail}` : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                onPlayheadChange(marker.elapsedMs);
                onFocusSession(track.sessionId);
              }}
            />
          );
        })}
    </div>
  );
}
