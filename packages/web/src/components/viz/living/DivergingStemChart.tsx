import { useId, useMemo, useState, type CSSProperties } from 'react';
import clsx from 'clsx';
import glass from '../../surface/glass.module.css';
import SegmentedControl from '../../SegmentedControl/SegmentedControl.js';
import { AuroraSweepOverlay } from './AuroraSweepOverlay.js';
import styles from './DivergingStemChart.module.css';

export interface DivergingDatum {
  key: string;
  label: string;
  /** Signed percent or points delta plotted above (>0) or below (<0) zero. */
  delta: number;
  /** Short badge text printed inside the glowing terminal pill (e.g. "+30%", "-50%"). */
  badge: string;
  /** Tone semantics (for example, lower cost is positive/favorable). */
  tone: 'positive' | 'caution' | 'neutral';
  /** Detail lines shown on hover tooltip. */
  currentText: string;
  priorText: string;
  note?: string;
}

type DivergingMode = 'stem' | 'bar' | 'line';

interface DivergingStemChartProps {
  items: ReadonlyArray<DivergingDatum>;
  ariaLabel: string;
  /** Default geometry mode: Brik.space-style stems, bars, or continuous spline. */
  defaultMode?: DivergingMode;
  /** Optional controlled hovered key for bidirectional cross-highlighting. */
  hoveredKey?: string | null;
  onHoverKey?: (key: string | null) => void;
}

const W = 740;
const H = 228;
const PAD_X = 56;
const PAD_TOP = 34;
const PAD_BOTTOM = 42;

function toneColor(tone: DivergingDatum['tone']): string {
  if (tone === 'positive') return 'var(--status-clean)';
  if (tone === 'caution') return 'var(--status-caution)';
  return 'var(--viz-series)';
}

function buildSmoothCurve(pts: ReadonlyArray<{ x: number; y: number }>): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`;
  if (pts.length === 2) {
    return `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)} L ${pts[1]!.x.toFixed(1)} ${pts[1]!.y.toFixed(1)}`;
  }
  let d = `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i]!;
    const p1 = pts[i + 1]!;
    const mx = (p0.x + p1.x) / 2;
    d += ` C ${mx.toFixed(1)} ${p0.y.toFixed(1)}, ${mx.toFixed(1)} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

/**
 * Zero-baseline diverging visualization inspired by Brik.space Slides 3 & 4:
 * crisp dotted gridlines and solid zero baseline, interactive Stem / Bar / Line
 * modes, luminous rimmed obsidian value chips, white tip anchors on bars,
 * prismatic aurora entrance sweep, and bidirectional hover sync.
 */
export function DivergingStemChart({
  items,
  ariaLabel,
  defaultMode = 'stem',
  hoveredKey: controlledHover,
  onHoverKey,
}: DivergingStemChartProps) {
  const uid = useId().replace(/:/g, '');
  const [mode, setMode] = useState<DivergingMode>(defaultMode);
  const [localHoverKey, setLocalHoverKey] = useState<string | null>(null);

  const activeKey = controlledHover !== undefined ? controlledHover : localHoverKey;
  const setActiveKey = (key: string | null) => {
    if (controlledHover === undefined) setLocalHoverKey(key);
    onHoverKey?.(key);
  };

  const layout = useMemo(() => {
    const plotW = W - PAD_X * 2;
    const plotH = H - PAD_TOP - PAD_BOTTOM;
    const zeroY = PAD_TOP + plotH / 2;
    const halfH = plotH / 2 - 14;
    const maxAbs = Math.max(10, ...items.map((it) => Math.abs(it.delta)));
    const tickMax =
      maxAbs <= 20
        ? 20
        : maxAbs <= 50
          ? 50
          : maxAbs <= 100
            ? 100
            : Math.ceil(maxAbs / 50) * 50;

    const slotW = plotW / Math.max(1, items.length);
    const points = items.map((item, idx) => {
      const cx = PAD_X + slotW * (idx + 0.5);
      const norm = Math.max(-1, Math.min(1, item.delta / tickMax));
      const len = Math.abs(norm) * halfH;
      const tipY = item.delta >= 0 ? zeroY - len : zeroY + len;
      return { item, idx, cx, tipY, len, positiveDir: item.delta >= 0 };
    });

    const curvePts = points.map((p) => ({ x: p.cx, y: p.tipY }));
    const linePath = buildSmoothCurve(curvePts);
    const areaPath =
      curvePts.length > 1
        ? `${linePath} L ${curvePts[curvePts.length - 1]!.x.toFixed(1)} ${zeroY.toFixed(1)} L ${curvePts[0]!.x.toFixed(1)} ${zeroY.toFixed(1)} Z`
        : '';

    return { zeroY, halfH, tickMax, slotW, points, linePath, areaPath };
  }, [items]);

  if (items.length === 0) return null;

  const hoverEntry = activeKey
    ? layout.points.find((p) => p.item.key === activeKey) ?? null
    : null;
  const hoverPct = hoverEntry ? (hoverEntry.cx / W) * 100 : 50;
  const barW = Math.min(44, Math.max(20, layout.slotW * 0.3));

  return (
    <div className={styles.stage}>
      <div className={styles.stageBar}>
        <span className={styles.stageEyebrow}>Period Shift from Baseline</span>
        <SegmentedControl<DivergingMode>
          value={mode}
          onChange={setMode}
          size="sm"
          ariaLabel="Delta chart geometry"
          options={[
            { value: 'stem', label: 'Stem' },
            { value: 'bar', label: 'Bar' },
            { value: 'line', label: 'Line' },
          ]}
        />
      </div>

      <div className={styles.svgWrap}>
        <svg
          key={mode}
          className={styles.svg}
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={ariaLabel}
          onMouseLeave={() => setActiveKey(null)}
        >
          <defs>
            <linearGradient id={`${uid}-ribbon-fill`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--viz-series)" stopOpacity="0.16" />
              <stop offset="50%" stopColor="var(--viz-series)" stopOpacity="0.03" />
              <stop offset="100%" stopColor="var(--viz-series)" stopOpacity="0.14" />
            </linearGradient>
            {layout.points.map(({ item, idx, positiveDir }) => {
              const c = toneColor(item.tone);
              return (
                <linearGradient
                  key={item.key}
                  id={`${uid}-bar-${idx}`}
                  x1="0"
                  y1={positiveDir ? '0' : '1'}
                  x2="0"
                  y2={positiveDir ? '1' : '0'}
                >
                  <stop offset="0%" stopColor={c} stopOpacity="0.92" />
                  <stop offset="100%" stopColor={c} stopOpacity="0.34" />
                </linearGradient>
              );
            })}
          </defs>

          {/* Horizontal dotted reference guides and signed Y-axis labels */}
          {[1, 0.5, -0.5, -1].map((frac) => {
            const y = layout.zeroY - frac * layout.halfH;
            const val = Math.round(frac * layout.tickMax);
            return (
              <g key={frac}>
                <line x1={PAD_X - 6} x2={W - PAD_X + 6} y1={y} y2={y} className={styles.guide} />
                <text x={PAD_X - 14} y={y + 3.5} textAnchor="end" className={styles.axisTick}>
                  {val > 0 ? `+${val}` : `${val}`}
                </text>
              </g>
            );
          })}

          {/* Crisp 0 baseline */}
          <line
            x1={PAD_X - 6}
            x2={W - PAD_X + 6}
            y1={layout.zeroY}
            y2={layout.zeroY}
            className={styles.zeroLine}
          />
          <text x={PAD_X - 14} y={layout.zeroY + 3.5} textAnchor="end" className={styles.axisZero}>
            0
          </text>

          {/* Continuous Line mode ribbon behind points */}
          {mode === 'line' && layout.linePath ? (
            <g className={styles.lineReveal}>
              {layout.areaPath ? (
                <path d={layout.areaPath} fill={`url(#${uid}-ribbon-fill)`} />
              ) : null}
              <path
                d={layout.linePath}
                fill="none"
                stroke="var(--viz-series)"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          ) : null}

          {/* Interactive diverging stems, bars, or spline nodes */}
          {layout.points.map(({ item, idx, cx, tipY, len, positiveDir }) => {
            const c = toneColor(item.tone);
            const isHovered = activeKey === item.key;
            const dimmed = activeKey != null && !isHovered;
            const pillW = Math.max(52, item.badge.length * 7.4 + 18);
            const pillH = 24;
            const pillY = positiveDir
              ? Math.max(3, tipY - pillH - 10)
              : Math.min(H - PAD_BOTTOM - pillH + 12, tipY + 10);

            return (
              <g
                key={item.key}
                className={clsx(styles.itemGroup, dimmed && styles.itemDimmed)}
                onMouseEnter={() => setActiveKey(item.key)}
              >
                {/* Generous hit zone */}
                <rect
                  x={cx - layout.slotW * 0.44}
                  y={PAD_TOP - 16}
                  width={layout.slotW * 0.88}
                  height={H - PAD_TOP - PAD_BOTTOM + 32}
                  rx={10}
                  className={clsx(styles.hitBand, isHovered && styles.hitBandActive)}
                />

                {mode === 'stem' ? (
                  <g
                    className={styles.growGroup}
                    style={
                      {
                        transformOrigin: `${cx}px ${layout.zeroY}px`,
                        '--stem-delay': `${idx * 26}ms`,
                      } as CSSProperties
                    }
                  >
                    <line
                      x1={cx}
                      y1={layout.zeroY}
                      x2={cx}
                      y2={tipY}
                      stroke={c}
                      strokeWidth={isHovered ? 2.4 : 1.9}
                      strokeLinecap="round"
                    />
                    <circle cx={cx} cy={layout.zeroY} r={2.5} className={styles.originDot} />
                    <circle
                      cx={cx}
                      cy={tipY}
                      r={isHovered ? 4.5 : 3.8}
                      fill={c}
                      stroke="var(--page-bg)"
                      strokeWidth={1.6}
                    />
                  </g>
                ) : mode === 'bar' ? (
                  <g
                    className={styles.growGroup}
                    style={
                      {
                        transformOrigin: `${cx}px ${layout.zeroY}px`,
                        '--stem-delay': `${idx * 26}ms`,
                      } as CSSProperties
                    }
                  >
                    <rect
                      x={cx - barW / 2}
                      y={positiveDir ? tipY : layout.zeroY}
                      width={barW}
                      height={Math.max(6, len)}
                      rx={6}
                      fill={`url(#${uid}-bar-${idx})`}
                    />
                  </g>
                ) : (
                  <g>
                    <line
                      x1={cx}
                      y1={layout.zeroY}
                      x2={cx}
                      y2={tipY}
                      stroke={c}
                      strokeWidth={1}
                      strokeDasharray="2 3"
                      opacity={0.45}
                    />
                    <circle
                      cx={cx}
                      cy={tipY}
                      r={isHovered ? 4.8 : 4}
                      fill={c}
                      stroke="var(--page-bg)"
                      strokeWidth={1.6}
                    />
                  </g>
                )}

                {/* Crisp value chip */}
                <g
                  className={styles.badgeGroup}
                  style={{ '--stem-delay': `${idx * 26 + 70}ms` } as CSSProperties}
                >
                  <rect
                    x={cx - pillW / 2}
                    y={pillY}
                    width={pillW}
                    height={pillH}
                    rx={6.5}
                    className={styles.badgeRect}
                    style={{ stroke: c }}
                  />
                  <text
                    x={cx}
                    y={pillY + 15.5}
                    textAnchor="middle"
                    className={styles.badgeText}
                  >
                    {item.badge}
                  </text>
                </g>

                {/* Bottom metric label */}
                <text
                  x={cx}
                  y={H - 10}
                  textAnchor="middle"
                  className={clsx(styles.colLabel, isHovered && styles.colLabelActive)}
                >
                  {item.label}
                </text>
              </g>
            );
          })}

          <AuroraSweepOverlay
            width={W}
            height={H}
            cursorX={hoverEntry?.cx ?? null}
            cursorY={hoverEntry?.tipY ?? null}
            accentColor={hoverEntry ? toneColor(hoverEntry.item.tone) : undefined}
          />
        </svg>

        {hoverEntry ? (
          <div
            className={clsx(styles.tooltip, glass.sheetStrong, glass.rim)}
            style={{ left: `${Math.max(16, Math.min(84, hoverPct))}%` } as CSSProperties}
          >
            <span className={styles.tooltipTitle}>{hoverEntry.item.label}</span>
            <div className={styles.tooltipRow}>
              <span>Now</span>
              <strong>{hoverEntry.item.currentText}</strong>
            </div>
            <div className={styles.tooltipRow}>
              <span>Prior</span>
              <strong>{hoverEntry.item.priorText}</strong>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export default DivergingStemChart;
