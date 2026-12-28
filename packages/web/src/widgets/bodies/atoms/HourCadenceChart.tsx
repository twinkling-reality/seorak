import { useId, useMemo, useState, type CSSProperties } from 'react';
import clsx from 'clsx';
import { hourGlyph } from '../../../lib/localTime.js';
import SegmentedControl from '../../../components/SegmentedControl/SegmentedControl.js';
import {
  ThermalMetaballCanvas,
  type ThermalLobe,
} from '../../../components/viz/living/ThermalMetaballCanvas.js';
import styles from './HourCadenceChart.module.css';

export interface HourCadencePoint {
  hour: number;
  value: number;
}

type RadialMode = 'thermal' | 'petal' | 'orbital';

const PLOT_H = 76;
const RIM_HOURS = [0, 6, 12, 18, 24];

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

/**
 * Build a sculpted rounded annular wedge petal spanning [startDeg, endDeg]
 * from rInner to rOuter (inspired by Brik.space Slide 2 rounded sector petals).
 */
function buildSculptedPetal(
  cx: number,
  cy: number,
  rInner: number,
  rOuter: number,
  startDeg: number,
  endDeg: number,
): string {
  const gap = 1.4;
  const a0 = startDeg + gap;
  const a1 = endDeg - gap;
  const cornerR = Math.min(7, (rOuter - rInner) * 0.35);
  const innerCornerR = Math.min(3, (rOuter - rInner) * 0.2);

  const pIn0 = polarToCartesian(cx, cy, rInner + innerCornerR, a0);
  const pOut0 = polarToCartesian(cx, cy, Math.max(rInner + 2, rOuter - cornerR), a0);
  const pOutArc0 = polarToCartesian(cx, cy, rOuter, a0 + 2.2);
  const pOutArc1 = polarToCartesian(cx, cy, rOuter, a1 - 2.2);
  const pOut1 = polarToCartesian(cx, cy, Math.max(rInner + 2, rOuter - cornerR), a1);
  const pIn1 = polarToCartesian(cx, cy, rInner + innerCornerR, a1);
  const pInArc1 = polarToCartesian(cx, cy, rInner, a1 - 1.5);
  const pInArc0 = polarToCartesian(cx, cy, rInner, a0 + 1.5);

  const ctrlOut0 = polarToCartesian(cx, cy, rOuter, a0);
  const ctrlOut1 = polarToCartesian(cx, cy, rOuter, a1);
  const ctrlIn1 = polarToCartesian(cx, cy, rInner, a1);
  const ctrlIn0 = polarToCartesian(cx, cy, rInner, a0);

  return [
    `M ${pIn0.x.toFixed(2)} ${pIn0.y.toFixed(2)}`,
    `L ${pOut0.x.toFixed(2)} ${pOut0.y.toFixed(2)}`,
    `Q ${ctrlOut0.x.toFixed(2)} ${ctrlOut0.y.toFixed(2)} ${pOutArc0.x.toFixed(2)} ${pOutArc0.y.toFixed(2)}`,
    `A ${rOuter.toFixed(2)} ${rOuter.toFixed(2)} 0 0 1 ${pOutArc1.x.toFixed(2)} ${pOutArc1.y.toFixed(2)}`,
    `Q ${ctrlOut1.x.toFixed(2)} ${ctrlOut1.y.toFixed(2)} ${pOut1.x.toFixed(2)} ${pOut1.y.toFixed(2)}`,
    `L ${pIn1.x.toFixed(2)} ${pIn1.y.toFixed(2)}`,
    `Q ${ctrlIn1.x.toFixed(2)} ${ctrlIn1.y.toFixed(2)} ${pInArc1.x.toFixed(2)} ${pInArc1.y.toFixed(2)}`,
    `A ${rInner.toFixed(2)} ${rInner.toFixed(2)} 0 0 0 ${pInArc0.x.toFixed(2)} ${pInArc0.y.toFixed(2)}`,
    `Q ${ctrlIn0.x.toFixed(2)} ${ctrlIn0.y.toFixed(2)} ${pIn0.x.toFixed(2)} ${pIn0.y.toFixed(2)}`,
    'Z',
  ].join(' ');
}

function petalColor(norm: number, isPeak: boolean): string {
  if (isPeak || norm >= 0.8) return 'var(--viz-heat-peak)';
  if (norm >= 0.48) return 'var(--viz-heat-high)';
  if (norm >= 0.22) return 'var(--viz-heat-mid)';
  return 'var(--viz-heat-low)';
}

/**
 * 24-hour cadence visualization for "when sessions start".
 * - `variant="radial"`: interactive 3-mode 24h Circadian Radar supporting:
 *     - Thermal (default): true Gaussian metaball infrared contour field on
 *       Retina canvas beneath architectural dotted rings, spokes, and lobe callouts.
 *     - Petal: sculpted rounded annular sector petals with staggered bloom.
 *     - Orbital: proportional luminous planetary nodes along 24 hour spokes.
 * - `variant="pillars"` (default): compact vertical gradient pillars for narrow slots.
 */
export function HourCadenceChart({
  points,
  ariaLabel,
  formatValue = (n) => n.toLocaleString(),
  variant = 'pillars',
}: {
  points: ReadonlyArray<HourCadencePoint>;
  ariaLabel: string;
  formatValue?: (n: number) => string;
  variant?: 'pillars' | 'radial';
}) {
  const uid = useId().replace(/:/g, '');
  const [hoverHour, setHoverHour] = useState<number | null>(null);
  const [radialMode, setRadialMode] = useState<RadialMode>('thermal');

  const { series, max, total, peakHour, topCallouts, thermalLobes } = useMemo(() => {
    const byHour = new Map<number, number>();
    for (const p of points) byHour.set(p.hour, p.value);
    const built = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      value: byHour.get(hour) ?? 0,
    }));
    const sum = built.reduce((s, p) => s + p.value, 0);
    const peakMax = Math.max(1, ...built.map((p) => p.value));
    const peak = built.reduce(
      (best, p) => (p.value > best.value ? p : best),
      built[0] ?? { hour: 0, value: 0 },
    );

    // Up to 4 angularly well-spaced peak callout labels placed inside thermal lobes
    const sortedActive = [...built]
      .filter((p) => p.value > 0)
      .sort((a, b) => b.value - a.value);
    const callouts: Array<{ hour: number; value: number; norm: number }> = [];
    for (const cand of sortedActive) {
      if (callouts.length >= 4) break;
      const farEnough = callouts.every((kept) => {
        const diff = Math.abs(kept.hour - cand.hour);
        const circDiff = Math.min(diff, 24 - diff);
        return circDiff >= 3;
      });
      if (farEnough && cand.value / peakMax >= 0.22) {
        callouts.push({ hour: cand.hour, value: cand.value, norm: cand.value / peakMax });
      }
    }

    const lobes: ThermalLobe[] = built.map((p) => {
      const norm = p.value > 0 ? p.value / peakMax : 0;
      return {
        angleRad: ((p.hour * 15 + 7.5 - 90) * Math.PI) / 180,
        radiusNorm: norm > 0 ? Math.pow(norm, 0.72) : 0,
        intensity: norm > 0 ? Math.min(1, 0.2 + Math.pow(norm, 0.65) * 0.8) : 0,
      };
    });

    return {
      series: built,
      max: peakMax,
      total: sum,
      peakHour: peak.value > 0 ? peak.hour : null,
      topCallouts: callouts,
      thermalLobes: lobes,
    };
  }, [points]);

  if (variant === 'radial') {
    const size = 324;
    const cx = size / 2;
    const cy = size / 2;
    const rInner = 42;
    const rOuterMax = 128;
    const activeHour = hoverHour ?? peakHour;
    const activePoint = activeHour != null ? series[activeHour] ?? null : null;
    const activeSharePct =
      activePoint && total > 0 ? Math.max(1, Math.round((activePoint.value / total) * 100)) : 0;

    return (
      <div className={styles.radialWrap} role="img" aria-label={ariaLabel}>
        <SegmentedControl<RadialMode>
          value={radialMode}
          onChange={setRadialMode}
          size="sm"
          ariaLabel="Hourly clock visual style"
          options={[
            { value: 'thermal', label: 'Thermal' },
            { value: 'petal', label: 'Petal' },
            { value: 'orbital', label: 'Orbital' },
          ]}
        />

        <div className={styles.radialStage} onMouseLeave={() => setHoverHour(null)}>
          {radialMode === 'thermal' ? (
            <ThermalMetaballCanvas
              lobes={thermalLobes}
              activeIndex={hoverHour}
              size={size}
              coreStrength={0.78}
              className={styles.thermalBackdrop}
            />
          ) : null}

          <svg className={styles.radialSvg} viewBox={`0 0 ${size} ${size}`}>
            <defs>
              <radialGradient id={`${uid}-hub`} cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="var(--viz-series)" stopOpacity="0.12" />
                <stop offset="100%" stopColor="var(--page-bg)" stopOpacity="0" />
              </radialGradient>
            </defs>

            {/* Concentric architectural dotted rings */}
            {[0.33, 0.66, 1].map((t) => (
              <circle
                key={t}
                cx={cx}
                cy={cy}
                r={rInner + (rOuterMax - rInner) * t}
                className={clsx(
                  styles.radialRing,
                  radialMode === 'thermal' && styles.radialRingThermal,
                )}
              />
            ))}

            {/* 12 delicate radial hour spokes */}
            {Array.from({ length: 12 }, (_, k) => {
              const deg = k * 30;
              const a = polarToCartesian(cx, cy, rInner, deg);
              const b = polarToCartesian(cx, cy, rOuterMax + 6, deg);
              return (
                <line
                  key={deg}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  className={clsx(
                    styles.radialSpoke,
                    radialMode === 'thermal' && styles.radialSpokeThermal,
                  )}
                />
              );
            })}

            {/* Mode: Sculpted Rounded Petals (Brik.space Slide 2) */}
            {radialMode === 'petal' ? (
              <g>
                {series.map((p) => {
                  const norm = max > 0 ? p.value / max : 0;
                  const isPeak = peakHour === p.hour && p.value > 0;
                  const isHovered = hoverHour === p.hour;
                  const dimmed = hoverHour != null && !isHovered;
                  const rOut =
                    p.value > 0
                      ? rInner + Math.max(12, Math.pow(norm, 0.85) * (rOuterMax - rInner))
                      : rInner + 5;
                  const d = buildSculptedPetal(
                    cx,
                    cy,
                    rInner + 4,
                    rOut,
                    p.hour * 15,
                    (p.hour + 1) * 15,
                  );
                  return (
                    <path
                      key={p.hour}
                      d={d}
                      className={clsx(
                        styles.radialPetal,
                        p.value <= 0 && styles.radialPetalEmpty,
                        isHovered && styles.radialPetalHover,
                        dimmed && styles.radialPetalDimmed,
                      )}
                      style={
                        {
                          fill: p.value > 0 ? petalColor(norm, isPeak) : undefined,
                          '--petal-delay': `${Math.min(p.hour * 5, 96)}ms`,
                        } as CSSProperties
                      }
                      onMouseEnter={() => setHoverHour(p.hour)}
                    >
                      <title>{`${hourGlyph(p.hour)}: ${formatValue(p.value)}`}</title>
                    </path>
                  );
                })}
              </g>
            ) : null}

            {/* Mode: Orbital Planetary Nodes */}
            {radialMode === 'orbital' ? (
              <g>
                {series.map((p) => {
                  if (p.value <= 0) return null;
                  const norm = p.value / max;
                  const isPeak = peakHour === p.hour;
                  const isHovered = hoverHour === p.hour;
                  const dimmed = hoverHour != null && !isHovered;
                  const deg = p.hour * 15 + 7.5;
                  const rPos = rInner + 14 + Math.pow(norm, 0.78) * (rOuterMax - rInner - 20);
                  const start = polarToCartesian(cx, cy, rInner + 2, deg);
                  const pos = polarToCartesian(cx, cy, rPos, deg);
                  const dotR = 4 + norm * 10;
                  const col = petalColor(norm, isPeak);
                  return (
                    <g
                      key={p.hour}
                      className={clsx(styles.orbitalNode, dimmed && styles.radialPetalDimmed)}
                      style={{ '--petal-delay': `${Math.min(p.hour * 5, 96)}ms` } as CSSProperties}
                    >
                      <line
                        x1={start.x}
                        y1={start.y}
                        x2={pos.x}
                        y2={pos.y}
                        stroke={col}
                        strokeWidth={isHovered ? 2 : 1.3}
                        opacity={0.55}
                      />
                      <circle
                        cx={pos.x}
                        cy={pos.y}
                        r={isHovered ? dotR + 1.5 : dotR}
                        fill={col}
                        stroke="var(--page-bg)"
                        strokeWidth={1.6}
                      />
                    </g>
                  );
                })}
              </g>
            ) : null}

            {/* Mode: Thermal architectural overlay (callouts cleanly inside peak lobes) */}
            {radialMode === 'thermal' ? (
              <g>
                {topCallouts.map((c) => {
                  const deg = c.hour * 15 + 7.5;
                  const rLabel = rInner + 20 + Math.pow(c.norm, 0.72) * (rOuterMax - rInner - 42);
                  const pt = polarToCartesian(cx, cy, rLabel, deg);
                  return (
                    <g key={`callout-${c.hour}`} className={styles.thermalCallout} aria-hidden="true">
                      <text x={pt.x} y={pt.y - 2} textAnchor="middle" className={styles.calloutNum}>
                        {c.value}
                      </text>
                      <text x={pt.x} y={pt.y + 10} textAnchor="middle" className={styles.calloutHour}>
                        {hourGlyph(c.hour)}
                      </text>
                    </g>
                  );
                })}
              </g>
            ) : null}

            {/* Live rotating pointer ray when hovering any hour */}
            {activeHour != null && activePoint && activePoint.value > 0 ? (() => {
              const deg = activeHour * 15 + 7.5;
              const norm = activePoint.value / max;
              const rEnd =
                radialMode === 'thermal'
                  ? rOuterMax + 2
                  : rInner + 14 + Math.pow(norm, 0.75) * (rOuterMax - rInner - 14);
              const p0 = polarToCartesian(cx, cy, rInner, deg);
              const p1 = polarToCartesian(cx, cy, rEnd, deg);
              return (
                <g className={styles.activeRayGroup} aria-hidden="true">
                  <line
                    x1={p0.x}
                    y1={p0.y}
                    x2={p1.x}
                    y2={p1.y}
                    className={styles.activeRayLine}
                  />
                  <circle
                    cx={p1.x}
                    cy={p1.y}
                    r={3.8}
                    className={styles.activeRayDot}
                  />
                </g>
              );
            })() : null}

            {/* Transparent interactive 24-wedge hit layer across all modes */}
            <g>
              {series.map((p) => {
                const hitD = buildSculptedPetal(
                  cx,
                  cy,
                  rInner,
                  rOuterMax + 10,
                  p.hour * 15,
                  (p.hour + 1) * 15,
                );
                return (
                  <path
                    key={`hit-${p.hour}`}
                    d={hitD}
                    fill="transparent"
                    style={{ cursor: 'pointer' }}
                    onMouseEnter={() => setHoverHour(p.hour)}
                  >
                    <title>{`${hourGlyph(p.hour)}: ${formatValue(p.value)}`}</title>
                  </path>
                );
              })}
            </g>

            {/* Clean instrument center hub */}
            <circle
              cx={cx}
              cy={cy}
              r={rInner}
              className={clsx(
                styles.radialHubBg,
                radialMode === 'thermal' && styles.radialHubThermal,
              )}
            />
            {radialMode !== 'thermal' ? (
              <circle cx={cx} cy={cy} r={rInner} fill={`url(#${uid}-hub)`} />
            ) : null}
            <circle cx={cx} cy={cy} r={rInner} className={styles.radialHubRing} />
            {activePoint ? (
              <>
                <text
                  x={cx}
                  y={cy - 5}
                  textAnchor="middle"
                  className={clsx(
                    styles.radialHubHour,
                    radialMode === 'thermal' && styles.radialHubTextThermal,
                  )}
                >
                  {hourGlyph(activePoint.hour)}
                </text>
                <text
                  x={cx}
                  y={cy + 14}
                  textAnchor="middle"
                  className={clsx(
                    styles.radialHubVal,
                    radialMode === 'thermal' && styles.radialHubValThermal,
                  )}
                >
                  {activePoint.value > 0 ? activePoint.value.toLocaleString() : '0'}
                </text>
              </>
            ) : null}

            {/* 8 outer compass hour labels */}
            {[0, 3, 6, 9, 12, 15, 18, 21].map((h) => {
              const deg = h * 15;
              const pt = polarToCartesian(cx, cy, rOuterMax + 19, deg);
              const isCardinal = h % 6 === 0;
              return (
                <text
                  key={h}
                  x={pt.x}
                  y={pt.y + 3.5}
                  textAnchor="middle"
                  className={clsx(styles.radialTick, isCardinal && styles.radialTickCardinal)}
                >
                  {hourGlyph(h)}
                </text>
              );
            })}
          </svg>
        </div>

        <div className={styles.radialCaption}>
          {activePoint ? (
            <>
              <span className={styles.radialCapTag}>
                {hoverHour != null ? 'Selected Hour' : 'Peak Hour'}
              </span>
              <span className={styles.radialCapVal}>
                {hourGlyph(activePoint.hour)}: {formatValue(activePoint.value)}
                {activeSharePct > 0 ? ` (${activeSharePct}%)` : ''}
              </span>
            </>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className={styles.wrap} role="img" aria-label={ariaLabel}>
      <div className={styles.stage}>
        {series.map((p) => {
          const norm = max > 0 ? p.value / max : 0;
          const h = max > 0 ? Math.max(p.value > 0 ? 4 : 0, norm * PLOT_H) : 0;
          const isPeak = peakHour === p.hour && p.value > 0;
          return (
            <div
              key={p.hour}
              className={styles.cell}
              title={`${hourGlyph(p.hour)}: ${formatValue(p.value)}`}
            >
              <div
                className={clsx(styles.pillar, isPeak && styles.pillarPeak)}
                style={
                  {
                    height: `${h}px`,
                    background: isPeak
                      ? 'var(--viz-heat-peak)'
                      : p.value > 0
                        ? petalColor(norm, false)
                        : 'transparent',
                    opacity: p.value > 0 ? 1 : 0,
                    '--pillar-delay': `${Math.min(p.hour * 6, 120)}ms`,
                  } as CSSProperties
                }
              />
            </div>
          );
        })}
      </div>
      <div className={styles.rim}>
        {RIM_HOURS.map((h) => (
          <span key={h} className={styles.tick}>
            {hourGlyph(h)}
          </span>
        ))}
      </div>
    </div>
  );
}
