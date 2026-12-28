import { useMemo, useState, type CSSProperties } from 'react';
import clsx from 'clsx';
import styles from './ContextMapGrid.module.css';

export type ContextTileTone =
  | 'sky'
  | 'lavender'
  | 'emerald'
  | 'amber'
  | 'rose'
  | 'aqua'
  | 'hatched';

export interface ContextMapTile {
  id: string;
  label: string;
  value: number;
  valueText: string;
  sublabel?: string;
  tone: ContextTileTone;
  live?: boolean;
  onClick?: () => void;
}

export interface ContextMapHeader {
  title: string;
  rightPrimary?: string;
  rightPill?: string;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const VIEW_W = 1000;
const VIEW_H = 340;

function worstRatio(areas: number[], side: number): number {
  if (areas.length === 0 || side <= 0) return Infinity;
  let sum = 0;
  let min = Infinity;
  let max = 0;
  for (const a of areas) {
    sum += a;
    if (a < min) min = a;
    if (a > max) max = a;
  }
  if (sum <= 0 || min <= 0) return Infinity;
  const s2 = side * side;
  const sum2 = sum * sum;
  return Math.max((s2 * max) / sum2, sum2 / (s2 * min));
}

function squarifyLayout(values: number[]): Rect[] {
  const rects: Rect[] = values.map(() => ({ x: 0, y: 0, w: 0, h: 0 }));
  const total = values.reduce((s, v) => s + Math.max(0, v), 0);
  if (total <= 0) return rects;

  const scale = (VIEW_W * VIEW_H) / total;
  const items = values
    .map((v, idx) => ({ idx, area: Math.max(0, v) * scale }))
    .filter((it) => it.area > 0)
    .sort((a, b) => b.area - a.area);

  let free: Rect = { x: 0, y: 0, w: VIEW_W, h: VIEW_H };
  let i = 0;
  while (i < items.length) {
    const side = Math.min(free.w, free.h);
    const row: Array<{ idx: number; area: number }> = [];
    let rowAreas: number[] = [];
    while (i < items.length) {
      const next = items[i]!;
      const cand = rowAreas.concat(next.area);
      if (row.length === 0 || worstRatio(cand, side) <= worstRatio(rowAreas, side)) {
        row.push(next);
        rowAreas = cand;
        i += 1;
      } else {
        break;
      }
    }
    const rowSum = rowAreas.reduce((s, a) => s + a, 0);
    const thickness = side > 0 ? rowSum / side : 0;
    if (free.w <= free.h) {
      let cx = free.x;
      for (const cell of row) {
        const w = thickness > 0 ? cell.area / thickness : 0;
        rects[cell.idx] = { x: cx, y: free.y, w, h: thickness };
        cx += w;
      }
      free = { x: free.x, y: free.y + thickness, w: free.w, h: Math.max(0, free.h - thickness) };
    } else {
      let cy = free.y;
      for (const cell of row) {
        const h = thickness > 0 ? cell.area / thickness : 0;
        rects[cell.idx] = { x: free.x, y: cy, w: thickness, h };
        cy += h;
      }
      free = { x: free.x + thickness, y: free.y, w: Math.max(0, free.w - thickness), h: free.h };
    }
  }
  return rects;
}

interface ContextMapGridProps {
  tiles: ReadonlyArray<ContextMapTile>;
  height?: number;
  ariaLabel: string;
  /** Optional Flo-Hoeller-style architectural header bar above the 2D blocks. */
  header?: ContextMapHeader;
  /** Optional externally controlled hovered tile id for bidirectional highlighting. */
  hoveredId?: string | null;
  onHoverChange?: (id: string | null) => void;
  /** Optional summary text shown on the readout bar when nothing is hovered. */
  restingSummary?: string;
  restingMeta?: string;
}

/**
 * 2D squarified proportional Context Map inspired by Flo Hoeller:
 * crisp architectural outer frame, active header pill, soft pastel-tinted
 * rounded blocks with matching tinted borders, live pulse beacon, diagonal-hatched
 * headroom/tail blocks, staggered entrance, and interactive spotlight readout.
 */
export function ContextMapGrid({
  tiles,
  height = 176,
  ariaLabel,
  header,
  hoveredId: controlledHover,
  onHoverChange,
  restingSummary,
  restingMeta,
}: ContextMapGridProps) {
  const [localHover, setLocalHover] = useState<string | null>(null);
  const hoveredId = controlledHover !== undefined ? controlledHover : localHover;
  const setHover = (id: string | null) => {
    if (controlledHover === undefined) setLocalHover(id);
    onHoverChange?.(id);
  };

  const valid = useMemo(() => tiles.filter((t) => t.value > 0), [tiles]);
  const total = useMemo(() => valid.reduce((s, t) => s + t.value, 0), [valid]);
  const rects = useMemo(() => squarifyLayout(valid.map((t) => t.value)), [valid]);

  if (valid.length === 0 || total <= 0) return null;

  const activeTile = valid.find((t) => t.id === hoveredId) ?? null;
  const activeSharePct = activeTile ? Math.max(1, Math.round((activeTile.value / total) * 100)) : null;

  return (
    <div className={styles.wrap} aria-label={ariaLabel}>
      <div className={styles.frame}>
        {header ? (
          <div className={styles.frameHead}>
            <div className={styles.frameHeadLeft}>
              <span className={styles.mapIcon} aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
              <span className={styles.frameTitle}>{header.title}</span>
              {activeTile ? (
                <span className={styles.activeChip}>
                  <span>{activeTile.label}</span>
                  <span className={styles.activeChipVal}>{activeTile.valueText}</span>
                  {activeTile.live ? <span className={styles.liveTag}>live</span> : null}
                </span>
              ) : null}
            </div>
            <div className={styles.frameHeadRight}>
              {header.rightPrimary ? (
                <span className={styles.headRightPrimary}>{header.rightPrimary}</span>
              ) : null}
              {activeSharePct != null ? (
                <span className={styles.headRightPill}>{activeSharePct}%</span>
              ) : header.rightPill ? (
                <span className={styles.headRightPill}>{header.rightPill}</span>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className={styles.canvas} style={{ height: `${height}px` }}>
          {valid.map((tile, idx) => {
            const r = rects[idx];
            if (!r || r.w <= 0 || r.h <= 0) return null;
            const isHovered = hoveredId === tile.id;
            const dimmed = hoveredId != null && !isHovered;
            const pct = (tile.value / total) * 100;
            const clickable = Boolean(tile.onClick);
            const Tag = clickable ? 'button' : 'div';
            return (
              <Tag
                key={tile.id}
                type={clickable ? 'button' : undefined}
                tabIndex={clickable ? undefined : 0}
                className={clsx(
                  styles.tile,
                  styles[`tone_${tile.tone}`],
                  clickable && styles.tileClickable,
                  isHovered && styles.tileActive,
                  dimmed && styles.tileDimmed,
                )}
                style={
                  {
                    left: `${(r.x / VIEW_W) * 100}%`,
                    top: `${(r.y / VIEW_H) * 100}%`,
                    width: `${(r.w / VIEW_W) * 100}%`,
                    height: `${(r.h / VIEW_H) * 100}%`,
                    '--tile-delay': `${Math.min(idx * 28, 280)}ms`,
                  } as CSSProperties
                }
                onClick={tile.onClick}
                onMouseEnter={() => setHover(tile.id)}
                onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(tile.id)}
                onBlur={() => setHover(null)}
                aria-label={`${tile.label}: ${tile.valueText} (${Math.round(pct)}%)`}
              >
                <span className={styles.tileInner}>
                  <span className={styles.tileTitleRow}>
                    <span className={styles.tileLabel}>{tile.label}</span>
                    {tile.live ? <span className={styles.liveTag}>live</span> : null}
                  </span>
                  <span className={styles.tileValue}>
                    {tile.valueText}
                    {tile.sublabel ? ` ${tile.sublabel}` : ''}
                  </span>
                </span>
              </Tag>
            );
          })}
        </div>
      </div>

      <div className={styles.readout} aria-live="polite">
        {activeTile ? (
          <>
            <span className={styles.readoutName}>{activeTile.label}</span>
            <span className={styles.readoutVal}>{activeTile.valueText}</span>
            {activeTile.sublabel ? (
              <span className={styles.readoutSub}>{activeTile.sublabel}</span>
            ) : null}
            <span className={styles.readoutPct}>
              {activeSharePct}% share
            </span>
          </>
        ) : (
          <>
            <span className={styles.readoutSub}>
              {restingSummary ?? 'Hover any block to inspect share'}
            </span>
            {restingMeta ? <span className={styles.readoutPct}>{restingMeta}</span> : null}
          </>
        )}
      </div>
    </div>
  );
}

export default ContextMapGrid;
