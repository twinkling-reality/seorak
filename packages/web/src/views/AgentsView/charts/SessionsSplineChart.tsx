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
  SPLINE_H,
  agentColor,
  buildMonotonicPath,
  formatAxisDay,
  formatCompactPill,
  type Pt,
} from './shared.js';


export function SessionsSplineChart({
  days,
  values,
  agents,
  max,
  focusedAgent,
}: {
  days: string[];
  values: (number | null)[][];
  agents: string[];
  max: number;
  focusedAgent: string | null;
}) {
  const uid = useId().replace(/:/g, '');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const plotW = CHART_W - PAD_X * 2;
  const plotH = SPLINE_H - PAD_TOP - PAD_BOTTOM;
  const baseY = PAD_TOP + plotH;
  const step = days.length > 1 ? plotW / (days.length - 1) : 0;
  const xAt = (di: number) => (days.length > 1 ? PAD_X + di * step : CHART_W / 2);
  const yAt = (v: number) => (max > 0 ? baseY - (v / max) * plotH : baseY);

  const seriesData = useMemo(() => {
    return agents.map((agent, ai) => {
      const pts: Array<Pt & { di: number; value: number }> = [];
      for (let di = 0; di < days.length; di++) {
        const raw = values[di]?.[ai];
        const v = raw != null && raw > 0 ? raw : 0;
        pts.push({ x: xAt(di), y: yAt(v), di, value: v });
      }
      const hasAny = pts.some((p) => p.value > 0);
      const lineD = hasAny ? buildMonotonicPath(pts) : '';
      const areaD =
        hasAny && pts.length > 1
          ? `${lineD} L ${pts[pts.length - 1]!.x.toFixed(1)} ${baseY.toFixed(1)} L ${pts[0]!.x.toFixed(1)} ${baseY.toFixed(1)} Z`
          : '';
      return { agent, ai, color: agentColor(agent), pts, hasAny, lineD, areaD };
    });
  }, [agents, days.length, values, max]);

  const peak = useMemo(() => {
    let best: { x: number; y: number; value: number; color: string; agent: string } | null = null;
    for (const s of seriesData) {
      if (focusedAgent && s.agent !== focusedAgent) continue;
      for (const p of s.pts) {
        if (p.value > 0 && (!best || p.value > best.value)) {
          best = { x: p.x, y: p.y, value: p.value, color: s.color, agent: s.agent };
        }
      }
    }
    return best;
  }, [seriesData, focusedAgent]);

  const hoverPct = hoverIdx != null ? (xAt(hoverIdx) / CHART_W) * 100 : 0;

  return (
    <div className={styles.chartStage}>
      <svg
        className={styles.historySvg}
        viewBox={`0 0 ${CHART_W} ${SPLINE_H}`}
        role="img"
        aria-label="sessions per day by agent"
        onPointerMove={(e) => {
          if (days.length === 0) return;
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const ratio = (e.clientX - rect.left) / rect.width;
          const svgX = ratio * CHART_W;
          const idx = days.length > 1 ? Math.round((svgX - PAD_X) / step) : 0;
          setHoverIdx(Math.max(0, Math.min(days.length - 1, idx)));
        }}
        onPointerLeave={() => setHoverIdx(null)}
      >
        <defs>
          <clipPath id={`${uid}-clip`}>
            <rect
              className={styles.revealClipRect}
              x={0}
              y={0}
              width={CHART_W}
              height={SPLINE_H}
            />
          </clipPath>
          {seriesData.map((s) => (
            <linearGradient key={s.agent} id={`${uid}-grad-${s.ai}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={s.color} stopOpacity="0.16" />
              <stop offset="70%" stopColor={s.color} stopOpacity="0.03" />
              <stop offset="100%" stopColor={s.color} stopOpacity="0" />
            </linearGradient>
          ))}
        </defs>

        {/* Quiet dashed guides */}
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

        {/* Animated Bklit-style luminous spline curves + soft gradient wash (zero static dot clutter) */}
        <g clipPath={`url(#${uid}-clip)`}>
          {seriesData.map((s) => {
            if (!s.hasAny) return null;
            const dimmed = focusedAgent != null && focusedAgent !== s.agent;
            const hoverPt = hoverIdx != null ? s.pts[hoverIdx] : null;
            return (
              <g
                key={s.agent}
                className={clsx(styles.seriesGroup, dimmed && styles.seriesDimmed)}
              >
                {s.areaD ? <path d={s.areaD} fill={`url(#${uid}-grad-${s.ai})`} /> : null}
                <path
                  d={s.lineD}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={focusedAgent === s.agent ? 2.4 : 2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {hoverPt && hoverPt.value > 0 ? (
                  <circle
                    cx={hoverPt.x}
                    cy={hoverPt.y}
                    r={4}
                    fill={s.color}
                    stroke="var(--page-bg)"
                    strokeWidth={1.6}
                    className={styles.seriesDot}
                  />
                ) : null}
              </g>
            );
          })}
        </g>

        {/* Peak callout pill */}
        {peak && hoverIdx == null ? (() => {
          const pillText = formatCompactPill(peak.value);
          const pillW = Math.max(32, pillText.length * 7 + 14);
          const pillX = Math.max(PAD_X, Math.min(CHART_W - PAD_X - pillW, peak.x - pillW / 2));
          const pillY = Math.max(2, peak.y - 24);
          return (
            <g className={styles.peakPillGroup} aria-hidden="true">
              <circle cx={peak.x} cy={peak.y} r={3.6} fill={peak.color} stroke="var(--page-bg)" strokeWidth={1.6} />
              <rect
                x={pillX}
                y={pillY}
                width={pillW}
                height={18}
                rx={6}
                className={styles.peakPillRect}
                style={{ stroke: peak.color }}
              />
              <text x={pillX + pillW / 2} y={pillY + 12.5} className={styles.peakPillText} textAnchor="middle">
                {pillText}
              </text>
            </g>
          );
        })() : null}

        {/* Interactive hover vertical crosshair */}
        {hoverIdx != null ? (
          <line
            x1={xAt(hoverIdx)}
            x2={xAt(hoverIdx)}
            y1={PAD_TOP - 6}
            y2={baseY}
            className={styles.hoverCrosshair}
          />
        ) : null}

        {/* Bklit-inspired prismatic aurora entrance sweep + interactive cursor light pool */}
        <AuroraSweepOverlay
          width={CHART_W}
          height={SPLINE_H}
          cursorX={hoverIdx != null ? xAt(hoverIdx) : null}
          cursorY={
            hoverIdx != null
              ? Math.min(
                  baseY - 12,
                  ...seriesData
                    .filter((s) => !focusedAgent || s.agent === focusedAgent)
                    .map((s) => s.pts[hoverIdx]?.y ?? baseY),
                )
              : null
          }
          accentColor={
            focusedAgent
              ? agentColor(focusedAgent)
              : peak?.color ?? 'var(--viz-series)'
          }
        />
      </svg>

      {hoverIdx != null && days[hoverIdx] ? (
        <div
          className={clsx(styles.chartTooltip, glass.sheetStrong, glass.rim)}
          style={{ left: `${Math.max(12, Math.min(88, hoverPct))}%` } as CSSProperties}
        >
          <span className={styles.tooltipHead}>{formatAxisDay(days[hoverIdx])}</span>
          {seriesData.map((s) => {
            const v = s.pts[hoverIdx]?.value ?? 0;
            if (focusedAgent && s.agent !== focusedAgent) return null;
            return (
              <div key={s.agent} className={styles.tooltipRow}>
                <span className={styles.tooltipDot} style={{ background: s.color }} />
                <span className={styles.tooltipName}>{formatAgentLabel(s.agent)}</span>
                <span className={styles.tooltipVal}>{fmtCount(v)}</span>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

