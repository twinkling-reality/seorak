import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import clsx from 'clsx';
import glass from '../../../components/surface/glass.module.css';
import { AuroraSweepOverlay } from '../../../components/viz/living/AuroraSweepOverlay.js';
import type { TrendPoint } from './TrendSparkline.js';
import styles from './DayBars.module.css';

interface Props {
  /** One value per day. null means "no data that day" (honest-empty): the day
   *  keeps its slot but draws no bar, so a gap reads as a gap, not a zero. */
  points: ReadonlyArray<TrendPoint>;
  /** Bar accent color token. Defaults to --viz-series. */
  color?: string;
  ariaLabel?: string;
  /** Tooltip + peak-label value formatter. Default: toLocaleString(). */
  formatValue?: (n: number) => string;
}

const PLOT_H = 112;
const TOP = 28;
const BOTTOM = 22;
const H = TOP + PLOT_H + BOTTOM;
const PAD_X = 6;
const MIN_BAR_H = 4;

const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

function formatTooltipDate(iso: string): string {
  if (iso.length < 10) return iso;
  const date = new Date(iso + 'T00:00:00Z');
  if (Number.isNaN(date.getTime())) return iso;
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

/**
 * Luminous bars-over-days chart for discrete per-day counts (sessions/day,
 * edits/day). Staggered spring rise on mount/range change, vertical gradient
 * fills with iridescent peak highlight, dashed mid-guide, and glass tooltip.
 */
export function DayBars({
  points,
  color = 'var(--viz-series)',
  ariaLabel,
  formatValue = (n) => n.toLocaleString(),
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const uid = useId().replace(/:/g, '');
  const [width, setWidth] = useState(280);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    setWidth(el.clientWidth || 280);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((obs) => {
      for (const entry of obs) {
        const w = Math.round(entry.contentRect.width);
        if (w > 0) setWidth(w);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const dayCount = points.length;
  const observed = useMemo(() => points.filter((p) => p.value != null).length, [points]);

  const { bars, peakIdx, slotW } = useMemo(() => {
    const plotW = Math.max(40, width - PAD_X * 2);
    const slot = dayCount > 0 ? plotW / dayCount : plotW;
    const barW = Math.max(3, Math.min(slot * 0.62, 20));
    const vals = points.map((p) => p.value).filter((v): v is number => v != null);
    const max = Math.max(1, ...vals);
    const baseY = TOP + PLOT_H;

    let peakVal = -Infinity;
    for (const p of points) {
      if (p.value != null && p.value > peakVal) peakVal = p.value;
    }
    const pIdx = points.findIndex((p) => p.value != null && p.value === peakVal);

    const built = points.map((p, i) => {
      if (p.value == null) return null;
      const h = p.value > 0 ? Math.max(MIN_BAR_H, (p.value / max) * PLOT_H) : 0;
      const cx = PAD_X + slot * (i + 0.5);
      return { i, x: cx - barW / 2, y: baseY - h, w: barW, h, cx, value: p.value };
    });

    return { bars: built, peakIdx: pIdx, slotW: slot };
  }, [points, dayCount, width]);

  const peak = peakIdx >= 0 ? bars[peakIdx] : null;
  const peakAnchor: 'start' | 'middle' | 'end' = !peak
    ? 'middle'
    : peak.cx < 32
      ? 'start'
      : peak.cx > width - 32
        ? 'end'
        : 'middle';
  const peakLabelX = !peak
    ? 0
    : peakAnchor === 'start'
      ? PAD_X
      : peakAnchor === 'end'
        ? width - PAD_X
        : peak.cx;

  const hoverPoint = hoverIdx != null ? points[hoverIdx] : null;
  const hoverBar = hoverIdx != null ? bars[hoverIdx] : null;
  const firstDay = points[0]?.day ?? '';
  const lastDay = points[dayCount - 1]?.day ?? '';
  const seriesKey = `${firstDay}-${lastDay}-${dayCount}`;

  if (observed < 2) return null;

  const baseY = TOP + PLOT_H;

  return (
    <div ref={containerRef} className={styles.wrap}>
      <svg
        key={seriesKey}
        className={styles.svg}
        width={width}
        height={H}
        viewBox={`0 0 ${width} ${H}`}
        role="img"
        aria-label={ariaLabel}
        onPointerMove={(ev) => {
          if (dayCount === 0 || slotW === 0) return;
          const rect = ev.currentTarget.getBoundingClientRect();
          const xRel = ev.clientX - rect.left - PAD_X;
          const idx = Math.floor(xRel / slotW);
          setHoverIdx(Math.max(0, Math.min(dayCount - 1, idx)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id={`${uid}-bar`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.82" />
            <stop offset="100%" stopColor={color} stopOpacity="0.44" />
          </linearGradient>
          <linearGradient id={`${uid}-peak`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="1" />
            <stop offset="100%" stopColor={color} stopOpacity="0.72" />
          </linearGradient>
        </defs>

        {/* Quiet dashed mid-guide and baseline */}
        <line
          className={styles.guideLine}
          x1={PAD_X}
          y1={TOP + PLOT_H * 0.5}
          x2={width - PAD_X}
          y2={TOP + PLOT_H * 0.5}
        />
        <line
          className={styles.baseLine}
          x1={PAD_X}
          y1={baseY + 0.5}
          x2={width - PAD_X}
          y2={baseY + 0.5}
        />

        {/* Subtle hover column spotlight */}
        {hoverBar ? (
          <rect
            x={hoverBar.cx - Math.max(hoverBar.w * 0.72, slotW * 0.42)}
            y={TOP - 2}
            width={Math.max(hoverBar.w * 1.44, slotW * 0.84)}
            height={PLOT_H + 2}
            rx={6}
            className={styles.hoverColumn}
          />
        ) : null}

        {bars.map((b) => {
          if (b == null) return null;
          const isPeak = b.i === peakIdx;
          const isHover = hoverIdx === b.i;
          const dimmed = hoverIdx != null && !isHover;
          return (
            <g
              key={b.i}
              className={clsx(styles.barGroup, dimmed && styles.barDimmed)}
              style={{ '--bar-delay': `${Math.min(b.i * 26, 360)}ms` } as CSSProperties}
            >
              <rect
                x={b.x}
                y={b.y}
                width={b.w}
                height={b.h}
                rx={Math.min(4, b.w / 2)}
                fill={`url(#${isPeak ? `${uid}-peak` : `${uid}-bar`})`}
                className={clsx(styles.bar, isHover && styles.barHover)}
              />
            </g>
          );
        })}

        <text x={PAD_X} y={baseY + 16} className={styles.axisDate} textAnchor="start">
          {formatTooltipDate(firstDay)}
        </text>
        <text x={width - PAD_X} y={baseY + 16} className={styles.axisDate} textAnchor="end">
          {formatTooltipDate(lastDay)}
        </text>

        {peak && hoverIdx == null ? (
          <text
            x={peakLabelX}
            y={Math.max(14, peak.y - 9)}
            className={styles.peakLabel}
            textAnchor={peakAnchor}
          >
            {formatValue(peak.value)}
          </text>
        ) : null}

        <AuroraSweepOverlay
          width={width}
          height={baseY}
          cursorX={hoverBar?.cx ?? null}
          cursorY={hoverBar ? Math.max(TOP + 8, hoverBar.y + 8) : null}
          accentColor={color}
        />
      </svg>
      {hoverBar && hoverPoint?.value != null ? (
        <div
          className={clsx(styles.tooltip, glass.sheetStrong, glass.rim)}
          style={
            {
              left: `${Math.min(Math.max(44, hoverBar.cx), width - 44)}px`,
            } as CSSProperties
          }
        >
          <span className={styles.tooltipDate}>{formatTooltipDate(hoverPoint.day)}</span>
          <span className={styles.tooltipValue}>{formatValue(hoverPoint.value)}</span>
        </div>
      ) : null}
    </div>
  );
}

export default DayBars;
