import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import clsx from 'clsx';
import glass from '../../../components/surface/glass.module.css';
import { AuroraSweepOverlay } from '../../../components/viz/living/AuroraSweepOverlay.js';
import styles from './TrendSparkline.module.css';

export interface TrendPoint {
  /** ISO date YYYY-MM-DD, used for hover label and point key. */
  day: string;
  /** Plotted value. null means no data that day (skipped, never zero-plotted). */
  value: number | null;
}

interface Props {
  points: ReadonlyArray<TrendPoint>;
  /** Optional custom line color token; defaults to Seorak's iridescent series gradient. */
  color?: string;
  ariaLabel?: string;
  /** Tooltip value formatter. Default: toLocaleString(). */
  formatValue?: (n: number) => string;
}

const PLOT_H = 112;
const TOP = 28;
const BOTTOM = 22;
const H = TOP + PLOT_H + BOTTOM;
const PAD_X = 6;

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

interface XY {
  x: number;
  y: number;
}

/** Monotonic cubic spline (Fritsch-Carlson) so curves flow cleanly without overshooting. */
function buildSpline(pts: readonly XY[]): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`;
  if (pts.length === 2) {
    return `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)} L ${pts[1]!.x.toFixed(1)} ${pts[1]!.y.toFixed(1)}`;
  }

  const n = pts.length;
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dxi = pts[i + 1]!.x - pts[i]!.x;
    const dyi = pts[i + 1]!.y - pts[i]!.y;
    dx.push(dxi);
    slope.push(dxi !== 0 ? dyi / dxi : 0);
  }
  const m = new Array<number>(n).fill(0);
  m[0] = slope[0]!;
  m[n - 1] = slope[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    if (slope[i - 1]! * slope[i]! <= 0) {
      m[i] = 0;
    } else {
      const w1 = dx[i - 1]! + 2 * dx[i]!;
      const w2 = 2 * dx[i - 1]! + dx[i]!;
      m[i] = (w1 + w2) / (w1 / slope[i - 1]! + w2 / slope[i]!);
    }
  }
  let d = `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = pts[i]!;
    const p1 = pts[i + 1]!;
    const h = dx[i]!;
    const c1x = p0.x + h / 3;
    const c1y = p0.y + (m[i]! * h) / 3;
    const c2x = p1.x - h / 3;
    const c2y = p1.y - (m[i + 1]! * h) / 3;
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

/**
 * Smooth cubic area+line chart with Seorak iridescent gradient stroke,
 * luminous area wash, animated left-to-right clip reveal, and glass hover readout.
 */
export function TrendSparkline({
  points,
  color,
  ariaLabel,
  formatValue = (n) => n.toLocaleString(),
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(280);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const uid = useId().replace(/:/g, '');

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

  const { lineD, areaD, maxY, peak } = useMemo(() => {
    const plotW = Math.max(40, width - PAD_X * 2);
    const step = dayCount > 1 ? plotW / (dayCount - 1) : 0;
    const vals = points.map((p) => p.value).filter((v): v is number => v != null);
    const max = Math.max(1, ...vals);
    const baseY = TOP + PLOT_H;
    const xAt = (i: number) => PAD_X + i * step;
    const yAt = (v: number) => baseY - (v / max) * PLOT_H;

    const observedPts = points
      .map((p, i) => (p.value != null ? { x: xAt(i), y: yAt(p.value), i } : null))
      .filter((p): p is { x: number; y: number; i: number } => p != null);

    if (observedPts.length < 2) {
      return { lineD: '', areaD: '', maxY: max, peak: null };
    }

    let peakVal = -Infinity;
    for (const p of points) {
      if (p.value != null && p.value > peakVal) peakVal = p.value;
    }
    const peakIdx = points.findIndex((p) => p.value === peakVal);
    const peakPoint =
      peakIdx >= 0 ? { x: xAt(peakIdx), y: yAt(peakVal), value: peakVal } : null;

    const spline = buildSpline(observedPts);
    const first = observedPts[0]!;
    const last = observedPts[observedPts.length - 1]!;
    const area = `${spline} L ${last.x.toFixed(1)} ${baseY.toFixed(1)} L ${first.x.toFixed(1)} ${baseY.toFixed(1)} Z`;
    return { lineD: spline, areaD: area, maxY: max, peak: peakPoint };
  }, [points, dayCount, width]);

  const hoverPoint = hoverIdx != null ? points[hoverIdx] : null;
  const plotW = Math.max(40, width - PAD_X * 2);
  const step = dayCount > 1 ? plotW / (dayCount - 1) : 0;
  const hoverX = hoverIdx != null ? PAD_X + hoverIdx * step : 0;

  const firstDay = points[0]?.day ?? '';
  const lastDay = points[dayCount - 1]?.day ?? '';
  const seriesKey = `${firstDay}-${lastDay}-${dayCount}`;
  const peakAnchor: 'start' | 'middle' | 'end' = !peak
    ? 'middle'
    : peak.x < 48
      ? 'start'
      : peak.x > width - 48
        ? 'end'
        : 'middle';
  const peakLabelX = !peak
    ? 0
    : peakAnchor === 'start'
      ? PAD_X
      : peakAnchor === 'end'
        ? width - PAD_X
        : peak.x;

  if (observed < 2) return null;

  const baseY = TOP + PLOT_H;
  const strokePaint = color ?? 'var(--viz-series)';
  const dotFill = color ?? 'var(--viz-series)';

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
          if (dayCount === 0 || step === 0) return;
          const rect = ev.currentTarget.getBoundingClientRect();
          const xRel = ev.clientX - rect.left - PAD_X;
          const idx = Math.round(xRel / step);
          setHoverIdx(Math.max(0, Math.min(dayCount - 1, idx)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      >
        <defs>
          <clipPath id={`${uid}-clip`}>
            <rect className={styles.revealClip} x={0} y={0} width={width} height={H} />
          </clipPath>
          <linearGradient id={`${uid}-fill`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokePaint} stopOpacity="0.18" />
            <stop offset="72%" stopColor={strokePaint} stopOpacity="0.04" />
            <stop offset="100%" stopColor={strokePaint} stopOpacity="0" />
          </linearGradient>
        </defs>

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

        <g clipPath={`url(#${uid}-clip)`}>
          {areaD ? <path d={areaD} fill={`url(#${uid}-fill)`} /> : null}
          {lineD ? (
            <path
              d={lineD}
              fill="none"
              stroke={strokePaint}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ) : null}
        </g>

        <text x={PAD_X} y={baseY + 16} className={styles.axisDate} textAnchor="start">
          {formatTooltipDate(firstDay)}
        </text>
        <text x={width - PAD_X} y={baseY + 16} className={styles.axisDate} textAnchor="end">
          {formatTooltipDate(lastDay)}
        </text>

        {peak && hoverIdx == null ? (
          <g className={styles.peakGroup}>
            <circle cx={peak.x} cy={peak.y} r={3.5} fill={dotFill} className={styles.peakDot} />
            <text
              x={peakLabelX}
              y={Math.max(13, peak.y - 10)}
              className={styles.peakLabel}
              textAnchor={peakAnchor}
            >
              {formatValue(peak.value)}
            </text>
          </g>
        ) : null}

        {hoverIdx != null && hoverPoint?.value != null ? (
          <>
            <line
              x1={hoverX}
              x2={hoverX}
              y1={TOP - 2}
              y2={baseY}
              className={styles.scanner}
            />
            <circle
              cx={hoverX}
              cy={baseY - (hoverPoint.value / maxY) * PLOT_H}
              r={3.8}
              fill={dotFill}
              className={styles.peakDot}
            />
          </>
        ) : null}

        <AuroraSweepOverlay
          width={width}
          height={baseY}
          cursorX={hoverIdx != null && hoverPoint?.value != null ? hoverX : null}
          cursorY={
            hoverIdx != null && hoverPoint?.value != null
              ? baseY - (hoverPoint.value / maxY) * PLOT_H
              : null
          }
          accentColor={dotFill}
        />
      </svg>
      {hoverIdx != null && hoverPoint?.value != null ? (
        <div
          className={clsx(styles.tooltip, glass.sheetStrong, glass.rim)}
          style={
            {
              left: `${Math.min(Math.max(44, hoverX), width - 44)}px`,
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

export default TrendSparkline;
