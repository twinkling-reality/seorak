import { useId } from 'react';
import styles from './AuroraSweepOverlay.module.css';

interface AuroraSweepOverlayProps {
  /** Chart SVG coordinate width. */
  width: number;
  /** Chart SVG coordinate height. */
  height: number;
  /** Active hovered X coordinate in SVG units, or null when idle. */
  cursorX?: number | null;
  /** Active hovered Y coordinate in SVG units, or null when idle. */
  cursorY?: number | null;
  /** Optional accent tint for the localized cursor light pool. */
  accentColor?: string;
}

/**
 * Quiet Seorak optical reveal sheen and localized pointer light pool:
 * - On mount, a restrained single-hue Glacial Sky veil glides cleanly across
 *   the plot and fades out without visual stipple noise competing with data.
 * - On pointer hover, wakes up a soft localized halo around the active data
 *   point without blocking mouse events.
 */
export function AuroraSweepOverlay({
  width,
  height,
  cursorX = null,
  cursorY = null,
  accentColor = 'var(--lum-sky)',
}: AuroraSweepOverlayProps) {
  const uid = useId().replace(/:/g, '');
  const beamW = Math.max(64, width * 0.18);

  return (
    <g className={styles.root} aria-hidden="true">
      <defs>
        <linearGradient id={`${uid}-beam`} x1="0" y1="0" x2="1" y2="0.12">
          <stop offset="0%" stopColor="var(--lum-sky)" stopOpacity="0" />
          <stop offset="50%" stopColor="var(--lum-sky)" stopOpacity="0.16" />
          <stop offset="100%" stopColor="var(--lum-sky)" stopOpacity="0" />
        </linearGradient>

        <filter id={`${uid}-pool-blur`} x="-60%" y="-60%" width="220%" height="220%">
          <feGaussianBlur stdDeviation="12" />
        </filter>

        <radialGradient id={`${uid}-pool`} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={accentColor} stopOpacity="0.28" />
          <stop offset="60%" stopColor="var(--lum-sky)" stopOpacity="0.08" />
          <stop offset="100%" stopColor="var(--lum-sky)" stopOpacity="0" />
        </radialGradient>

        <clipPath id={`${uid}-bounds`}>
          <rect x={0} y={0} width={width} height={height} />
        </clipPath>
      </defs>

      {/* One-shot restrained Glacial Sky optical sweep */}
      <g clipPath={`url(#${uid}-bounds)`}>
        <g
          className={styles.sweepBeam}
          style={{ ['--sweep-dist' as string]: `${width + beamW}px` }}
        >
          <rect
            x={-beamW}
            y={0}
            width={beamW}
            height={height}
            fill={`url(#${uid}-beam)`}
          />
        </g>
      </g>

      {/* Live interactive localized light pool around hovered node */}
      {cursorX != null && cursorY != null ? (
        <g className={styles.cursorPool} clipPath={`url(#${uid}-bounds)`}>
          <ellipse
            cx={cursorX}
            cy={cursorY}
            rx={48}
            ry={32}
            fill={`url(#${uid}-pool)`}
            filter={`url(#${uid}-pool-blur)`}
          />
        </g>
      ) : null}
    </g>
  );
}

export default AuroraSweepOverlay;
