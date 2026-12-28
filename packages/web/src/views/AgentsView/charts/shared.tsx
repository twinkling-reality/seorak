import { formatAgentLabel, getAgentDisplay } from '../../../lib/agentLabels.js';
import { fmtCount } from '../../../lib/voice/index.js';
import { type AgentsHistorySeries } from '../agentsVerdict.js';
import styles from '../AgentsView.module.css';


export const CHART_W = 760;
export const SPLINE_H = 148;
export const STEM_H = 138;
export const HOUR_H = 128;
export const PAD_X = 16;
export const PAD_TOP = 28;
export const PAD_BOTTOM = 10;

export const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

export function agentColor(agentId: string): string {
  return getAgentDisplay(agentId).colorVar;
}

export function formatAxisDay(iso: string | undefined): string {
  if (!iso || iso.length < 10) return iso ?? '';
  const date = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return iso;
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
}

export function formatCompactPill(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export interface Pt {
  x: number;
  y: number;
}

/**
 * Monotonic cubic Bezier path (Fritsch-Carlson tangents). Smoothly connects
 * observations without ever overshooting below the baseline or fabricating
 * peaks above real data.
 */
export function buildMonotonicPath(pts: readonly Pt[]): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`;
  if (pts.length === 2) {
    return `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)} L ${pts[1]!.x.toFixed(1)} ${pts[1]!.y.toFixed(1)}`;
  }

  const n = pts.length;
  const dx: number[] = [];
  const dy: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dxi = pts[i + 1]!.x - pts[i]!.x;
    const dyi = pts[i + 1]!.y - pts[i]!.y;
    dx.push(dxi);
    dy.push(dyi);
    slope.push(dxi !== 0 ? dyi / dxi : 0);
  }

  const m: number[] = new Array<number>(n).fill(0);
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


export const RAIL_ROW_H = 16;
export const RAIL_BAR_H = 7;

export function RecordRail({
  days,
  agents,
  recordStart,
}: {
  days: string[];
  agents: string[];
  recordStart: (number | null)[];
}) {
  const step = (CHART_W - PAD_X * 2) / Math.max(1, days.length);
  const height = agents.length * RAIL_ROW_H;

  return (
    <svg
      className={styles.historySvg}
      viewBox={`0 0 ${CHART_W} ${height}`}
      role="img"
      aria-label="Days of this window Seorak has a record for, by agent"
    >
      {agents.map((agent, ai) => {
        const start = recordStart[ai];
        if (start === null || start === undefined) return null;
        const y = ai * RAIL_ROW_H + (RAIL_ROW_H - RAIL_BAR_H) / 2;
        const x = PAD_X + start * step;
        const w = CHART_W - PAD_X - x;
        const covered = days.length - start;
        const label = formatAgentLabel(agent);
        return (
          <g key={agent}>
            <line
              className={styles.railEmpty}
              x1={PAD_X}
              y1={y + RAIL_BAR_H / 2}
              x2={CHART_W - PAD_X}
              y2={y + RAIL_BAR_H / 2}
            />
            <rect
              className={styles.railHeld}
              x={x}
              y={y}
              width={Math.max(1.5, w)}
              height={RAIL_BAR_H}
              rx={RAIL_BAR_H / 2}
              style={{ fill: agentColor(agent) }}
            >
              <title>
                {start === 0
                  ? `${label}: Seorak has a record for all ${fmtCount(days.length)} days shown`
                  : `${label}: Seorak has a record for the last ${fmtCount(covered)} of ${fmtCount(days.length)} days shown, starting ${days[start]}`}
              </title>
            </rect>
          </g>
        );
      })}
    </svg>
  );
}

