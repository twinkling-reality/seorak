import clsx from 'clsx';
import { useState, type CSSProperties } from 'react';
import { hourGlyph } from '../../../lib/localTime.js';
import { DAY_LABELS } from '../../../widgets/utils.js';
import styles from './HourHeatmap.module.css';

const HOUR_LABELS = [0, 3, 6, 9, 12, 15, 18, 21];

export interface HourCell {
  /** 0 = Sunday, 6 = Saturday. */
  dow: number;
  /** 0-23 clock hour. Callers pass VIEWER-LOCAL hours (the worker buckets in UTC;
   *  localize via lib/localTime.localizeHourBuckets before rendering). */
  hour: number;
  /** Cell weight (e.g. session count). */
  value: number;
}

export interface HourHeatmapPeak {
  dow: number;
  hour: number;
}

interface Props {
  /** Sparse cell list. Missing cells render as the empty floor. */
  data: ReadonlyArray<HourCell>;
  /** Optional row filter - render only these day-of-week indices. */
  compactRows?: ReadonlyArray<number>;
  /** Cell height (and y-label row height) in px when sizing='fixed'. Default 14. */
  cellSize?: number;
  /** 'stretch' fills the container height (widget / detail slots). */
  sizing?: 'fixed' | 'stretch';
  /** Ring the busiest cell so the peak reads without hover. */
  peak?: HourHeatmapPeak | null;
  /** Hide the bottom hour-tick labels. */
  hideXLabels?: boolean;
  /** Opacity normalization mode ('p95' or 'max'). */
  scale?: 'p95' | 'max';
}

function buildGrid(data: ReadonlyArray<HourCell>): number[][] {
  const grid: number[][] = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const c of data) {
    if (c.dow < 0 || c.dow > 6 || c.hour < 0 || c.hour > 23) continue;
    grid[c.dow][c.hour] += c.value;
  }
  return grid;
}

function computeMax(grid: number[][], scale: 'p95' | 'max'): number {
  const populated: number[] = [];
  for (const row of grid) for (const v of row) if (v > 0) populated.push(v);
  if (populated.length === 0) return 0;
  populated.sort((a, b) => a - b);
  if (scale === 'max') return populated[populated.length - 1] ?? 0;
  return populated[Math.max(0, Math.floor(populated.length * 0.95) - 1)] ?? 0;
}

function heatmapColor(norm: number, isPeak: boolean): string {
  if (isPeak) return 'var(--viz-heat-peak)';
  if (norm >= 0.78) return 'var(--viz-heat-high)';
  if (norm >= 0.44) {
    const t = Math.round(((norm - 0.44) / 0.34) * 100);
    return `color-mix(in srgb, var(--viz-heat-high) ${t}%, var(--viz-heat-mid))`;
  }
  const t = Math.round((norm / 0.44) * 100);
  return `color-mix(in srgb, var(--viz-heat-mid) ${t}%, var(--viz-heat-low))`;
}

/**
 * Hour x day-of-week heatmap using Seorak's luminous thermal-lavender ramp
 * with staggered column wave entrance, interactive row/column crosshair
 * spotlight, and crisp peak ring highlight.
 */
export default function HourHeatmap({
  data,
  compactRows,
  cellSize = 14,
  sizing = 'fixed',
  peak = null,
  hideXLabels = false,
  scale = 'p95',
}: Props) {
  const [hoverSlot, setHoverSlot] = useState<{ dow: number; hour: number } | null>(null);
  const grid = buildGrid(data);
  const max = computeMax(grid, scale);
  const rows = compactRows ?? [0, 1, 2, 3, 4, 5, 6];
  const stretch = sizing === 'stretch';

  const styleVar = {
    '--cell-size': `${cellSize}px`,
  } as CSSProperties;

  const hoverVal =
    hoverSlot != null ? (grid[hoverSlot.dow]?.[hoverSlot.hour] ?? 0) : null;
  const peakVal = peak != null ? (grid[peak.dow]?.[peak.hour] ?? 0) : 0;

  return (
    <div
      className={clsx(styles.wrap, stretch && styles.wrapStretch)}
      onMouseLeave={() => setHoverSlot(null)}
    >
      <div className={clsx(styles.grid, stretch && styles.gridStretch)} style={styleVar}>
        <div className={clsx(styles.yLabels, stretch && styles.yLabelsStretch)}>
          {rows.map((dow) => (
            <span
              key={dow}
              className={clsx(
                styles.yLabel,
                hoverSlot?.dow === dow && styles.yLabelActive,
              )}
            >
              {DAY_LABELS[dow] ?? ''}
            </span>
          ))}
        </div>
        <div className={styles.cols}>
          {Array.from({ length: 24 }, (_, hour) => (
            <div key={hour} className={styles.col} style={{ '--row-index': hour } as CSSProperties}>
              {rows.map((dow) => {
                const val = grid[dow]?.[hour] ?? 0;
                const norm = max > 0 ? Math.min(1, val / max) : 0;
                const isPeak =
                  peak != null && peak.dow === dow && peak.hour === hour && val > 0;
                const isTarget =
                  hoverSlot != null && hoverSlot.dow === dow && hoverSlot.hour === hour;
                const isCrosshair =
                  hoverSlot != null &&
                  !isTarget &&
                  (hoverSlot.dow === dow || hoverSlot.hour === hour);
                const isDimmed =
                  hoverSlot != null && !isTarget && !isCrosshair;

                return (
                  <div
                    key={dow}
                    className={clsx(
                      styles.cell,
                      stretch && styles.cellStretch,
                      val > 0 ? styles.cellFilled : styles.cellEmpty,
                      isPeak && styles.cellPeak,
                      isCrosshair && styles.cellCrosshair,
                      isDimmed && styles.cellDimmed,
                    )}
                    style={val > 0 ? { background: heatmapColor(norm, isPeak) } : undefined}
                    onMouseEnter={() => setHoverSlot({ dow, hour })}
                    title={`${DAY_LABELS[dow] ?? ''} ${hourGlyph(hour)}: ${val} ${
                      val === 1 ? 'session' : 'sessions'
                    }`}
                  />
                );
              })}
            </div>
          ))}
        </div>
      </div>
      {hideXLabels ? null : (
        <div className={styles.footerRow}>
          <div className={styles.xLabels}>
            {HOUR_LABELS.map((h) => (
              <span key={h} className={styles.xLabel}>
                {hourGlyph(h)}
              </span>
            ))}
          </div>
          {!stretch ? (
            <div className={styles.readoutBar} aria-live="polite">
              {hoverSlot != null && hoverVal != null ? (
                <>
                  <span className={styles.readoutTag}>Inspecting</span>
                  <span className={styles.readoutVal}>
                    {`${DAY_LABELS[hoverSlot.dow] ?? ''} ${hourGlyph(hoverSlot.hour)}: ${hoverVal} ${
                      hoverVal === 1 ? 'session' : 'sessions'
                    }`}
                  </span>
                </>
              ) : peak && peakVal > 0 ? (
                <>
                  <span className={styles.readoutTag}>Busiest Slot</span>
                  <span className={styles.readoutVal}>
                    {`${DAY_LABELS[peak.dow] ?? ''} ${hourGlyph(peak.hour)}: ${peakVal} ${
                      peakVal === 1 ? 'session' : 'sessions'
                    }`}
                  </span>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
