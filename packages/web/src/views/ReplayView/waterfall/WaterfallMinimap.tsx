import { useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { AuroraSweepOverlay } from '../../../components/viz/living/AuroraSweepOverlay.js';
import type { WaterfallModel } from '../runsWaterfallModel.js';
import {
  MIN_WINDOW_PCT,
  type DragMode,
  type MinimapGeometry,
  type ScaleMode,
} from './waterfallHelpers.js';
import styles from '../ReplayView.module.css';

interface WaterfallMinimapProps {
  uid: string;
  effectiveMode: ScaleMode;
  gaps: WaterfallModel['compressed']['gaps'];
  minimapGeometry: MinimapGeometry;
  winStartPct: number;
  winEndPct: number;
  winSpanPct: number;
  isZoomed: boolean;
  minimapPlayheadPct: number;
  msForGlobalPct: (pct: number) => number;
  onWindowChange: (startPct: number, endPct: number) => void;
  onPlayheadChange: (ms: number) => void;
}

export function WaterfallMinimap({
  uid,
  effectiveMode,
  gaps,
  minimapGeometry,
  winStartPct,
  winEndPct,
  winSpanPct,
  isZoomed,
  minimapPlayheadPct,
  msForGlobalPct,
  onWindowChange,
  onPlayheadChange,
}: WaterfallMinimapProps) {
  const minimapRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    mode: DragMode;
    anchorPct: number;
    initStart: number;
    initEnd: number;
    moved: boolean;
  } | null>(null);

  const pctFromPointer = (clientX: number): number => {
    const rect = minimapRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
  };

  const handleMinimapPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const pct = pctFromPointer(e.clientX);
    let mode: DragMode = 'brush';
    if (isZoomed) {
      const edgeTol = 1.6;
      if (Math.abs(pct - winStartPct) <= edgeTol) {
        mode = 'resize-left';
      } else if (Math.abs(pct - winEndPct) <= edgeTol) {
        mode = 'resize-right';
      } else if (pct > winStartPct && pct < winEndPct) {
        mode = 'move';
      }
    }
    dragRef.current = {
      mode,
      anchorPct: pct,
      initStart: winStartPct,
      initEnd: winEndPct,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handleMinimapPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const pct = pctFromPointer(e.clientX);
    if (!drag.moved && Math.abs(pct - drag.anchorPct) < 0.4) return;
    drag.moved = true;

    if (drag.mode === 'brush') {
      const a = Math.min(drag.anchorPct, pct);
      const b = Math.max(drag.anchorPct, pct);
      if (b - a >= MIN_WINDOW_PCT) {
        onWindowChange(a, b);
      }
    } else if (drag.mode === 'move') {
      const span = drag.initEnd - drag.initStart;
      const delta = pct - drag.anchorPct;
      const nextStart = Math.max(0, Math.min(100 - span, drag.initStart + delta));
      onWindowChange(nextStart, nextStart + span);
    } else if (drag.mode === 'resize-left') {
      const nextStart = Math.max(0, Math.min(drag.initEnd - MIN_WINDOW_PCT, pct));
      onWindowChange(nextStart, winEndPct);
    } else if (drag.mode === 'resize-right') {
      const nextEnd = Math.min(100, Math.max(drag.initStart + MIN_WINDOW_PCT, pct));
      onWindowChange(winStartPct, nextEnd);
    }
  };

  const handleMinimapPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (drag && !drag.moved) {
      const pct = pctFromPointer(e.clientX);
      onPlayheadChange(Math.round(msForGlobalPct(pct)));
    }
  };

  return (
    <div className={styles.minimapRow}>
      <div className={styles.minimapMeta}>
        <span className={styles.minimapLabel}>Activity</span>
        <span className={styles.minimapHint}>
          {isZoomed ? 'Drag lens to pan' : 'Drag to zoom'}
        </span>
      </div>
      <div
        ref={minimapRef}
        className={styles.minimapTrack}
        role="region"
        aria-label="Brushable run activity minimap. Drag to zoom or double-click to reset."
        onPointerDown={handleMinimapPointerDown}
        onPointerMove={handleMinimapPointerMove}
        onPointerUp={handleMinimapPointerUp}
        onDoubleClick={() => onWindowChange(0, 100)}
      >
        <svg
          className={styles.minimapSvg}
          viewBox="0 0 1000 52"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id={`${uid}-mini-fill`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--viz-series)" stopOpacity="0.22" />
              <stop offset="70%" stopColor="var(--viz-series)" stopOpacity="0.06" />
              <stop offset="100%" stopColor="var(--viz-series)" stopOpacity="0.01" />
            </linearGradient>
          </defs>
          {effectiveMode === 'active'
            ? gaps.map((gap) => (
                <rect
                  key={gap.id}
                  x={gap.xStartPct * 10}
                  y={0}
                  width={Math.max(4, (gap.xEndPct - gap.xStartPct) * 10)}
                  height={52}
                  className={styles.minimapGapRect}
                />
              ))
            : null}
          {minimapGeometry.areaD ? (
            <path d={minimapGeometry.areaD} fill={`url(#${uid}-mini-fill)`} />
          ) : null}
          {minimapGeometry.lineD ? (
            <path
              d={minimapGeometry.lineD}
              fill="none"
              stroke="var(--viz-series)"
              strokeWidth={1.7}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          {minimapGeometry.errorXs.map((x, idx) => (
            <line
              key={idx}
              x1={x}
              y1={42}
              x2={x}
              y2={52}
              className={styles.minimapErrTick}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          <AuroraSweepOverlay width={1000} height={52} />
        </svg>

        {isZoomed ? (
          <>
            <span
              className={styles.minimapMask}
              style={{ left: 0, width: `${winStartPct}%` }}
              aria-hidden="true"
            />
            <span
              className={styles.minimapMask}
              style={{ left: `${winEndPct}%`, width: `${100 - winEndPct}%` }}
              aria-hidden="true"
            />
            <span
              className={styles.minimapLens}
              style={{ left: `${winStartPct}%`, width: `${winSpanPct}%` }}
              aria-hidden="true"
            >
              <span className={`${styles.minimapHandle} ${styles.minimapHandleLeft}`} />
              <span className={`${styles.minimapHandle} ${styles.minimapHandleRight}`} />
            </span>
          </>
        ) : null}

        <span
          className={styles.minimapPlayhead}
          style={{ left: `${minimapPlayheadPct}%` }}
          aria-hidden="true"
        />
      </div>
    </div>
  );
}
