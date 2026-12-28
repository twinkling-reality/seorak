import { useId, useMemo, useState, type CSSProperties } from 'react';
import clsx from 'clsx';
import ToolIcon from '../../../components/ToolIcon/ToolIcon.js';
import { AuroraSweepOverlay } from '../../../components/viz/living/AuroraSweepOverlay.js';
import { formatAgentLabel } from '../../../lib/agentLabels.js';
import { fmtCount } from '../../../lib/voice/index.js';
import glass from '../../../components/surface/glass.module.css';
import { type AgentsHistorySeries } from '../agentsVerdict.js';
import styles from '../AgentsView.module.css';
import {
  CHART_W,
  PAD_BOTTOM,
  PAD_TOP,
  PAD_X,
  STEM_H,
  agentColor,
  buildMonotonicPath,
  formatAxisDay,
  formatCompactPill,
  type Pt,
} from './shared.js';


export type EditChartMode = 'stem' | 'bar' | 'line';

export function EditLinesStemChart({
  days,
  values,
  agents,
  max,
  focusedAgent,
  mode,
}: {
  days: string[];
  values: (number | null)[][];
  agents: string[];
  max: number;
  focusedAgent: string | null;
  mode: EditChartMode;
}) {
  const uid = useId().replace(/:/g, '');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const plotW = CHART_W - PAD_X * 2;
  const plotH = STEM_H - PAD_TOP - PAD_BOTTOM;
  const baseY = PAD_TOP + plotH;
  const step = plotW / Math.max(1, days.length);
  const groupW = Math.min(step * 0.7, agents.length * 24);
  const slotW = groupW / Math.max(1, agents.length);

  const xFor = (di: number, ai: number) =>
    PAD_X + di * step + (step - groupW) / 2 + ai * slotW + slotW / 2;

  // Pick up to 3 well-spaced top value chips across distinct days
  const topChips = useMemo(() => {
    const candidates: Array<{ x: number; y: number; value: number; color: string; di: number }> = [];
    for (let di = 0; di < days.length; di++) {
      let dayBest: { x: number; y: number; value: number; color: string; di: number } | null = null;
      for (let ai = 0; ai < agents.length; ai++) {
        const agent = agents[ai]!;
        if (focusedAgent && agent !== focusedAgent) continue;
        const val = values[di]?.[ai];
        if (val != null && val > 0 && max > 0 && (!dayBest || val > dayBest.value)) {
          const h = Math.max(5, (val / max) * plotH);
          dayBest = { x: xFor(di, ai), y: baseY - h, value: val, color: agentColor(agent), di };
        }
      }
      if (dayBest) candidates.push(dayBest);
    }
    candidates.sort((a, b) => b.value - a.value);
    const chosen: typeof candidates = [];
    for (const c of candidates) {
      if (chosen.length >= 3) break;
      if (chosen.every((kept) => Math.abs(kept.x - c.x) >= 68)) {
        chosen.push(c);
      }
    }
    return chosen;
  }, [days, agents, values, max, focusedAgent]);

  const hoverCenterX = hoverIdx != null ? PAD_X + hoverIdx * step + step / 2 : 0;
  const hoverPct = (hoverCenterX / CHART_W) * 100;
  const leadChip = topChips[0] ?? null;

  return (
    <div className={styles.chartStage}>
      <svg
        key={mode}
        className={styles.historySvg}
        viewBox={`0 0 ${CHART_W} ${STEM_H}`}
        role="img"
        aria-label="edit lines per day by agent"
        onPointerMove={(e) => {
          if (days.length === 0) return;
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const svgX = ((e.clientX - rect.left) / rect.width) * CHART_W;
          const idx = Math.floor((svgX - PAD_X) / step);
          setHoverIdx(Math.max(0, Math.min(days.length - 1, idx)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      >
        <defs>
          {agents.map((agent, ai) => {
            const c = agentColor(agent);
            return (
              <linearGradient key={agent} id={`${uid}-stem-${ai}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={c} stopOpacity="0.96" />
                <stop offset="100%" stopColor={c} stopOpacity={mode === 'bar' ? '0.28' : '0.18'} />
              </linearGradient>
            );
          })}
        </defs>

        <line
          className={styles.historyGuide}
          x1={PAD_X}
          y1={PAD_TOP + plotH * 0.5}
          x2={CHART_W - PAD_X}
          y2={PAD_TOP + plotH * 0.5}
        />
        <line
          className={styles.historyBaseline}
          x1={PAD_X}
          y1={baseY + 0.5}
          x2={CHART_W - PAD_X}
          y2={baseY + 0.5}
        />

        {hoverIdx != null ? (
          <rect
            x={PAD_X + hoverIdx * step + 2}
            y={PAD_TOP - 6}
            width={Math.max(4, step - 4)}
            height={plotH + 6}
            rx={6}
            className={styles.hoverSlotBand}
          />
        ) : null}

        {days.map((day, di) =>
          agents.map((agent, ai) => {
            const val = values[di]?.[ai];
            if (val === undefined) return null;
            const cx = xFor(di, ai);
            const c = agentColor(agent);
            const dimmed = focusedAgent != null && focusedAgent !== agent;

            if (val === null) {
              return (
                <circle
                  key={`${day}-${agent}`}
                  className={clsx(styles.historyUnmeasured, dimmed && styles.seriesDimmed)}
                  cx={cx}
                  cy={baseY - 4}
                  r={3}
                  style={{ stroke: c }}
                >
                  <title>{`${day}, ${formatAgentLabel(agent)} ran, no line counts reported`}</title>
                </circle>
              );
            }
            if (val === 0 || max === 0) return null;
            const h = Math.max(5, (val / max) * plotH);
            const cy = baseY - h;

            if (mode === 'bar') {
              const barW = Math.min(24, Math.max(8, slotW * 0.72));
              return (
                <g
                  key={`${day}-${agent}`}
                  className={clsx(styles.stemRise, dimmed && styles.seriesDimmed)}
                  style={{ '--bar-delay': `${di * 30 + ai * 20}ms` } as CSSProperties}
                >
                  <rect
                    x={cx - barW / 2}
                    y={cy}
                    width={barW}
                    height={h}
                    rx={Math.min(4, barW / 2)}
                    fill={`url(#${uid}-stem-${ai})`}
                  >
                    <title>{`${day}, ${formatAgentLabel(agent)}: ${fmtCount(val)} edit lines`}</title>
                  </rect>
                </g>
              );
            }

            if (mode === 'line') {
              return (
                <g
                  key={`${day}-${agent}`}
                  className={clsx(dimmed && styles.seriesDimmed)}
                >
                  <circle
                    cx={cx}
                    cy={cy}
                    r={hoverIdx === di ? 4.4 : 3.2}
                    fill={c}
                    stroke="var(--page-bg)"
                    strokeWidth={1.6}
                  >
                    <title>{`${day}, ${formatAgentLabel(agent)}: ${fmtCount(val)} edit lines`}</title>
                  </circle>
                </g>
              );
            }

            const stemW = Math.min(5, Math.max(2.5, slotW * 0.3));
            return (
              <g
                key={`${day}-${agent}`}
                className={clsx(styles.stemRise, dimmed && styles.seriesDimmed)}
                style={{ '--bar-delay': `${di * 32 + ai * 22}ms` } as CSSProperties}
              >
                <rect
                  x={cx - stemW / 2}
                  y={cy}
                  width={stemW}
                  height={h}
                  rx={stemW / 2}
                  fill={`url(#${uid}-stem-${ai})`}
                />
                <circle
                  cx={cx}
                  cy={cy}
                  r={hoverIdx === di ? 4.6 : 3.8}
                  fill={c}
                  stroke="var(--page-bg)"
                  strokeWidth={1.6}
                >
                  <title>{`${day}, ${formatAgentLabel(agent)}: ${fmtCount(val)} edit lines`}</title>
                </circle>
              </g>
            );
          }),
        )}

        {/* Continuous monotonic spline curve when in Line mode */}
        {mode === 'line'
          ? agents.map((agent, ai) => {
              const pts: Pt[] = [];
              for (let di = 0; di < days.length; di++) {
                const raw = values[di]?.[ai];
                const v = raw != null && raw > 0 ? raw : 0;
                pts.push({
                  x: xFor(di, ai),
                  y: max > 0 ? baseY - (v / max) * plotH : baseY,
                });
              }
              if (!pts.some((p) => p.y < baseY)) return null;
              const d = buildMonotonicPath(pts);
              const dimmed = focusedAgent != null && focusedAgent !== agent;
              return (
                <path
                  key={`line-${agent}`}
                  d={d}
                  fill="none"
                  stroke={agentColor(agent)}
                  strokeWidth={2.2}
                  strokeLinecap="round"
                  className={clsx(styles.seriesGroup, dimmed && styles.seriesDimmed)}
                />
              );
            })
          : null}

        {/* Up to 3 crisp floating value chips on top days */}
        {hoverIdx == null
          ? topChips.map((chip, idx) => {
              const pillText = formatCompactPill(chip.value);
              const pillW = Math.max(36, pillText.length * 7 + 14);
              const pillX = Math.max(
                PAD_X,
                Math.min(CHART_W - PAD_X - pillW, chip.x - pillW / 2),
              );
              const pillY = Math.max(1, chip.y - 24);
              return (
                <g
                  key={chip.di}
                  className={styles.peakPillGroup}
                  style={{ animationDelay: `${300 + idx * 70}ms` }}
                  aria-hidden="true"
                >
                  <rect
                    x={pillX}
                    y={pillY}
                    width={pillW}
                    height={18}
                    rx={6}
                    className={styles.peakPillRect}
                    style={{ stroke: chip.color }}
                  />
                  <text
                    x={pillX + pillW / 2}
                    y={pillY + 12.5}
                    className={styles.peakPillText}
                    textAnchor="middle"
                  >
                    {pillText}
                  </text>
                </g>
              );
            })
          : null}

        <AuroraSweepOverlay
          width={CHART_W}
          height={STEM_H}
          cursorX={hoverIdx != null ? hoverCenterX : null}
          cursorY={hoverIdx != null ? PAD_TOP + plotH * 0.42 : null}
          accentColor={leadChip?.color ?? 'var(--viz-series)'}
        />
      </svg>

      {hoverIdx != null && days[hoverIdx] ? (
        <div
          className={clsx(styles.chartTooltip, glass.sheetStrong, glass.rim)}
          style={{ left: `${Math.max(12, Math.min(88, hoverPct))}%` } as CSSProperties}
        >
          <span className={styles.tooltipHead}>{formatAxisDay(days[hoverIdx])}</span>
          {agents.map((agent, ai) => {
            if (focusedAgent && agent !== focusedAgent) return null;
            const raw = values[hoverIdx]?.[ai];
            const text = raw === null ? 'unreported' : fmtCount(raw ?? 0);
            return (
              <div key={agent} className={styles.tooltipRow}>
                <span className={styles.tooltipDot} style={{ background: agentColor(agent) }} />
                <span className={styles.tooltipName}>{formatAgentLabel(agent)}</span>
                <span className={styles.tooltipVal}>{text}</span>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

