import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import clsx from 'clsx';
import styles from './Treemap.module.css';

export interface TreemapItem {
  key: string;
  /** Read on the tile when it is big enough (sans). */
  label: ReactNode;
  /** Magnitude -> tile AREA. Read RELATIVE to the other tiles. Non-positive
   *  values get no tile (honest-empty: a measured 0 is not a rectangle). */
  value: number;
  /** The value typeset under the label inside the tile (mono), e.g. "316 lines". */
  valueLabel?: ReactNode;
  /** Native hover fact for the whole tile (a secondary count the area encodes). */
  title?: string;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const VIEW_W = 1000;
const VIEW_H = 520;

function worst(areas: number[], side: number): number {
  if (areas.length === 0) return Infinity;
  let sum = 0;
  let max = -Infinity;
  let min = Infinity;
  for (const a of areas) {
    sum += a;
    if (a > max) max = a;
    if (a < min) min = a;
  }
  const side2 = side * side;
  const sum2 = sum * sum;
  return Math.max((side2 * max) / sum2, sum2 / (side2 * min));
}

function squarify(values: number[]): Rect[] {
  const rects: Rect[] = values.map(() => ({ x: 0, y: 0, w: 0, h: 0 }));
  const total = values.reduce((s, v) => s + Math.max(v, 0), 0);
  if (total <= 0) return rects;

  const scale = (VIEW_W * VIEW_H) / total;
  const items = values
    .map((v, idx) => ({ idx, area: Math.max(v, 0) * scale }))
    .sort((a, b) => b.area - a.area);

  let free: Rect = { x: 0, y: 0, w: VIEW_W, h: VIEW_H };
  let i = 0;
  while (i < items.length) {
    const side = Math.min(free.w, free.h);
    const row: { idx: number; area: number }[] = [];
    let rowAreas: number[] = [];
    while (i < items.length) {
      const candidate = rowAreas.concat(items[i].area);
      if (row.length === 0 || worst(candidate, side) <= worst(rowAreas, side)) {
        row.push(items[i]);
        rowAreas = candidate;
        i += 1;
      } else {
        break;
      }
    }

    const rowSum = rowAreas.reduce((s, a) => s + a, 0);
    const thickness = rowSum > 0 ? rowSum / side : 0;
    if (free.w <= free.h) {
      let cx = free.x;
      for (const cell of row) {
        const w = thickness > 0 ? cell.area / thickness : 0;
        rects[cell.idx] = { x: cx, y: free.y, w, h: thickness };
        cx += w;
      }
      free = { x: free.x, y: free.y + thickness, w: free.w, h: free.h - thickness };
    } else {
      let cy = free.y;
      for (const cell of row) {
        const h = thickness > 0 ? cell.area / thickness : 0;
        rects[cell.idx] = { x: free.x, y: cy, w: thickness, h };
        cy += h;
      }
      free = { x: free.x + thickness, y: free.y, w: free.w - thickness, h: free.h };
    }
  }
  return rects;
}

interface Props {
  items: ReadonlyArray<TreemapItem>;
  ariaLabel?: string;
}

/**
 * Area-encoded treemap with guaranteed AA+ text contrast across both light and
 * dark fields (avoiding the mid-grey contrast dead zone) and hover focus
 * isolation so inspecting one tile cleanly dims siblings.
 */
export default function Treemap({ items, ariaLabel }: Props) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const positive = useMemo(() => items.filter((it) => it.value > 0), [items]);
  const rects = useMemo(() => squarify(positive.map((it) => it.value)), [positive]);
  const maxValue = useMemo(
    () => positive.reduce((m, it) => Math.max(m, it.value), 0),
    [positive],
  );

  if (positive.length === 0) return null;

  return (
    <div
      className={styles.frame}
      role="img"
      aria-label={ariaLabel}
      style={{ aspectRatio: `${VIEW_W} / ${VIEW_H}` }}
      onMouseLeave={() => setHoveredKey(null)}
    >
      {positive.map((it, i) => {
        const r = rects[i];
        if (r.w <= 0 || r.h <= 0) return null;
        // Skip the low-contrast 32%-72% grey dead zone: leaders sit in deep
        // high-contrast ink (76%-96%) with inverted text, while tail tiles sit
        // in crisp mist tones (12%-26%) with full ink text.
        const t = maxValue > 0 ? it.value / maxValue : 0;
        const onDark = t >= 0.45;
        const shade = onDark
          ? 76 + Math.round(((t - 0.45) / 0.55) * 20)
          : 12 + Math.round((t / 0.45) * 14);
        const isHovered = hoveredKey === it.key;
        const isDimmed = hoveredKey !== null && !isHovered;
        return (
          <div
            key={it.key}
            className={clsx(
              styles.tile,
              isHovered && styles.tileHovered,
              isDimmed && styles.tileDimmed,
            )}
            title={it.title}
            onMouseEnter={() => setHoveredKey(it.key)}
            style={{
              left: `${(r.x / VIEW_W) * 100}%`,
              top: `${(r.y / VIEW_H) * 100}%`,
              width: `${(r.w / VIEW_W) * 100}%`,
              height: `${(r.h / VIEW_H) * 100}%`,
              background: `color-mix(in srgb, var(--ink) ${shade}%, var(--surface-1))`,
              color: onDark ? 'var(--surface-1)' : 'var(--ink)',
              '--tile-index': Math.min(i, 10),
            } as CSSProperties}
          >
            <span className={styles.tileContent}>
              <span className={styles.tileLabel}>{it.label}</span>
              {it.valueLabel != null && <span className={styles.tileValue}>{it.valueLabel}</span>}
            </span>
          </div>
        );
      })}
    </div>
  );
}
