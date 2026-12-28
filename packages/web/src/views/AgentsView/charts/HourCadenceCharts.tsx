import { useId, useMemo, useState, type CSSProperties } from 'react';
import clsx from 'clsx';
import ToolIcon from '../../../components/ToolIcon/ToolIcon.js';
import {
  ThermalMetaballCanvas,
  type ThermalLobe,
} from '../../../components/viz/living/ThermalMetaballCanvas.js';
import { formatAgentLabel } from '../../../lib/agentLabels.js';
import { fmtCount } from '../../../lib/voice/index.js';
import glass from '../../../components/surface/glass.module.css';
import { type AgentsHistorySeries } from '../agentsVerdict.js';
import styles from '../AgentsView.module.css';
import {
  CHART_W,
  HOUR_H,
  PAD_BOTTOM,
  PAD_TOP,
  PAD_X,
  agentColor,
  buildMonotonicPath,
  formatCompactPill,
  type Pt,
} from './shared.js';


export type HourChartMode = 'wave' | 'clock';

export function HourWaveChart({
  hourly,
  agents,
  max,
  focusedAgent,
}: {
  hourly: number[][];
  agents: string[];
  max: number;
  focusedAgent: string | null;
}) {
  const uid = useId().replace(/:/g, '');
  const [hoverHour, setHoverHour] = useState<number | null>(null);
  const plotW = CHART_W - PAD_X * 2;
  const plotH = HOUR_H - 18 - PAD_BOTTOM;
  const baseY = 18 + plotH;
  const step = plotW / 24;
  const groupW = step * 0.68;
  const barW = Math.min(8, groupW / Math.max(1, agents.length));

  const wavePaths = useMemo(() => {
    return agents.map((agent, ai) => {
      const pts: Pt[] = Array.from({ length: 24 }, (_, hr) => {
        const v = hourly[hr]?.[ai] ?? 0;
        return {
          x: PAD_X + hr * step + step / 2,
          y: max > 0 ? baseY - (v / max) * plotH : baseY,
        };
      });
      const hasAny = hourly.some((r) => (r[ai] ?? 0) > 0);
      const line = hasAny ? buildMonotonicPath(pts) : '';
      const area = hasAny
        ? `${line} L ${pts[23]!.x.toFixed(1)} ${baseY.toFixed(1)} L ${pts[0]!.x.toFixed(1)} ${baseY.toFixed(1)} Z`
        : '';
      return { agent, ai, color: agentColor(agent), area, hasAny };
    });
  }, [agents, hourly, max]);

  const hoverPct = hoverHour != null ? ((PAD_X + (hoverHour + 0.5) * step) / CHART_W) * 100 : 0;

  return (
    <div className={styles.chartStage}>
      <svg
        className={styles.historySvg}
        viewBox={`0 0 ${CHART_W} ${HOUR_H}`}
        role="img"
        aria-label="Tool calls by local clock hour, by agent"
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const svgX = ((e.clientX - rect.left) / rect.width) * CHART_W;
          const idx = Math.floor((svgX - PAD_X) / step);
          setHoverHour(Math.max(0, Math.min(23, idx)));
        }}
        onPointerLeave={() => setHoverHour(null)}
      >
        <defs>
          {agents.map((agent, ai) => {
            const c = agentColor(agent);
            return (
              <linearGradient key={agent} id={`${uid}-hr-${ai}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={c} stopOpacity="0.98" />
                <stop offset="100%" stopColor={c} stopOpacity="0.32" />
              </linearGradient>
            );
          })}
        </defs>

        <line
          className={styles.historyGuide}
          x1={PAD_X}
          y1={18 + plotH * 0.5}
          x2={CHART_W - PAD_X}
          y2={18 + plotH * 0.5}
        />
        <line
          className={styles.historyBaseline}
          x1={PAD_X}
          y1={baseY + 0.5}
          x2={CHART_W - PAD_X}
          y2={baseY + 0.5}
        />

        {/* Soft translucent ambient circadian wave behind capsules */}
        {wavePaths.map((w) => {
          if (!w.hasAny) return null;
          const dimmed = focusedAgent != null && focusedAgent !== w.agent;
          return (
            <path
              key={`wave-${w.agent}`}
              d={w.area}
              fill={w.color}
              opacity={dimmed ? 0.03 : 0.12}
              className={styles.waveEnvelope}
            />
          );
        })}

        {hoverHour != null ? (
          <rect
            x={PAD_X + hoverHour * step + 1}
            y={12}
            width={Math.max(4, step - 2)}
            height={plotH + 6}
            rx={6}
            className={styles.hoverSlotBand}
          />
        ) : null}

        {/* Rounded gradient capsule pillars */}
        {hourly.map((row, hour) =>
          agents.map((agent, ai) => {
            const value = row[ai] ?? 0;
            if (value === 0 || max === 0) return null;
            const totalW = agents.length * barW + (agents.length - 1) * 1.5;
            const x = PAD_X + hour * step + (step - totalW) / 2 + ai * (barW + 1.5);
            const h = Math.max(3, (value / max) * plotH);
            const dimmed = focusedAgent != null && focusedAgent !== agent;
            return (
              <rect
                key={`${hour}-${agent}`}
                className={clsx(
                  styles.historyBar,
                  styles.barRise,
                  dimmed && styles.seriesDimmed,
                )}
                x={x}
                y={baseY - h}
                width={barW}
                height={h}
                rx={barW / 2}
                fill={`url(#${uid}-hr-${ai})`}
                style={{ '--bar-delay': `${hour * 16 + ai * 14}ms` } as CSSProperties}
              >
                <title>{`${String(hour).padStart(2, '0')}:00, ${formatAgentLabel(agent)}: ${fmtCount(value)} calls`}</title>
              </rect>
            );
          }),
        )}
      </svg>

      {hoverHour != null ? (
        <div
          className={clsx(styles.chartTooltip, glass.sheetStrong, glass.rim)}
          style={{ left: `${Math.max(12, Math.min(88, hoverPct))}%` } as CSSProperties}
        >
          <span className={styles.tooltipHead}>{`${String(hoverHour).padStart(2, '0')}:00`}</span>
          {agents.map((agent, ai) => {
            if (focusedAgent && agent !== focusedAgent) return null;
            const v = hourly[hoverHour]?.[ai] ?? 0;
            return (
              <div key={agent} className={styles.tooltipRow}>
                <span className={styles.tooltipDot} style={{ background: agentColor(agent) }} />
                <span className={styles.tooltipName}>{formatAgentLabel(agent)}</span>
                <span className={styles.tooltipVal}>{fmtCount(v)}</span>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Interactive 24-hour Multi-Agent Polar Clock: displays per-agent tool call
 * bursts radiating around the 24-hour dial with a soft thermal center aura and
 * live interactive hour breakdown on hover.
 */
export function HourMultiAgentClock({
  hourly,
  agents,
  max,
  focusedAgent,
}: {
  hourly: number[][];
  agents: string[];
  max: number;
  focusedAgent: string | null;
}) {
  const [hoverHour, setHoverHour] = useState<number | null>(null);

  const peakInfo = useMemo(() => {
    let bestHour = 0;
    let bestTotal = 0;
    for (let h = 0; h < 24; h++) {
      let sum = 0;
      for (let ai = 0; ai < agents.length; ai++) {
        if (focusedAgent && agents[ai] !== focusedAgent) continue;
        sum += hourly[h]?.[ai] ?? 0;
      }
      if (sum > bestTotal) {
        bestTotal = sum;
        bestHour = h;
      }
    }
    return { hour: bestHour, total: bestTotal };
  }, [hourly, agents, focusedAgent]);

  const activeHour = hoverHour ?? peakInfo.hour;
  const activeHourTotal = useMemo(() => {
    let sum = 0;
    for (let ai = 0; ai < agents.length; ai++) {
      if (focusedAgent && agents[ai] !== focusedAgent) continue;
      sum += hourly[activeHour]?.[ai] ?? 0;
    }
    return sum;
  }, [hourly, agents, activeHour, focusedAgent]);

  const thermalLobes = useMemo<ThermalLobe[]>(() => {
    const out: ThermalLobe[] = [];
    for (let h = 0; h < 24; h++) {
      let sum = 0;
      for (let ai = 0; ai < agents.length; ai++) {
        if (focusedAgent && agents[ai] !== focusedAgent) continue;
        sum += hourly[h]?.[ai] ?? 0;
      }
      const norm = peakInfo.total > 0 ? sum / peakInfo.total : 0;
      out.push({
        angleRad: ((h * 15 - 90) * Math.PI) / 180,
        radiusNorm: norm > 0 ? Math.pow(norm, 0.72) : 0,
        intensity: norm > 0 ? Math.min(1, Math.pow(norm, 0.65)) : 0,
      });
    }
    return out;
  }, [hourly, agents, focusedAgent, peakInfo.total]);

  const size = 308;
  const cx = size / 2;
  const cy = size / 2;
  const innerR = 44;
  const outerR = 118;
  const spanR = outerR - innerR;

  return (
    <div className={styles.clockLayout}>
      <div className={styles.clockSvgWrap}>
        <ThermalMetaballCanvas
          lobes={thermalLobes}
          activeIndex={hoverHour}
          size={size}
          coreStrength={0.56}
          className={styles.clockThermalCanvas}
        />
        <svg
          className={styles.clockSvg}
          viewBox={`0 0 ${size} ${size}`}
          role="img"
          aria-label="24-hour polar clock of tool calls by agent"
          onPointerLeave={() => setHoverHour(null)}
        >
          {/* Concentric dial rings */}
          {[innerR, innerR + spanR * 0.5, outerR].map((r, i) => (
            <circle key={i} cx={cx} cy={cy} r={r} className={styles.clockRing} />
          ))}

          {/* 12 quiet radial hour spokes */}
          {Array.from({ length: 12 }, (_, k) => {
            const deg = k * 30 - 90;
            const rad = (deg * Math.PI) / 180;
            return (
              <line
                key={k}
                x1={cx + innerR * Math.cos(rad)}
                y1={cy + innerR * Math.sin(rad)}
                x2={cx + (outerR + 4) * Math.cos(rad)}
                y2={cy + (outerR + 4) * Math.sin(rad)}
                className={styles.clockSpoke}
              />
            );
          })}

          {/* Multi-agent petals for each of 24 hours */}
          {Array.from({ length: 24 }, (_, hour) => {
            const baseDeg = hour * 15 - 90;
            const isHovered = activeHour === hour;
            const agentCount = Math.max(1, agents.length);
            const spreadDeg = Math.min(9, agentCount * 3.4);
            const hitRad = (baseDeg * Math.PI) / 180;
            const hitX2 = cx + (outerR + 10) * Math.cos(hitRad);
            const hitY2 = cy + (outerR + 10) * Math.sin(hitRad);

            return (
              <g key={hour} onPointerEnter={() => setHoverHour(hour)}>
                {isHovered ? (
                  <line
                    x1={cx + innerR * Math.cos(hitRad)}
                    y1={cy + innerR * Math.sin(hitRad)}
                    x2={cx + (outerR + 8) * Math.cos(hitRad)}
                    y2={cy + (outerR + 8) * Math.sin(hitRad)}
                    className={styles.clockActiveRay}
                  />
                ) : null}

                {agents.map((agent, ai) => {
                  const val = hourly[hour]?.[ai] ?? 0;
                  if (val <= 0 || max <= 0) return null;
                  const dimmed = focusedAgent != null && focusedAgent !== agent;
                  const offsetDeg =
                    agentCount === 1
                      ? 0
                      : -spreadDeg / 2 + (ai / (agentCount - 1)) * spreadDeg;
                  const rad = ((baseDeg + offsetDeg) * Math.PI) / 180;
                  const len = Math.max(6, (val / max) * spanR);
                  const x1 = cx + (innerR + 2) * Math.cos(rad);
                  const y1 = cy + (innerR + 2) * Math.sin(rad);
                  const x2 = cx + (innerR + 2 + len) * Math.cos(rad);
                  const y2 = cy + (innerR + 2 + len) * Math.sin(rad);
                  const c = agentColor(agent);
                  return (
                    <line
                      key={`${hour}-${agent}`}
                      x1={x1}
                      y1={y1}
                      x2={x2}
                      y2={y2}
                      stroke={c}
                      strokeWidth={isHovered ? 5.2 : 3.8}
                      strokeLinecap="round"
                      className={clsx(styles.clockPetal, dimmed && styles.seriesDimmed)}
                      style={{ '--bar-delay': `${hour * 18 + ai * 12}ms` } as CSSProperties}
                    >
                      <title>{`${String(hour).padStart(2, '0')}:00, ${formatAgentLabel(agent)}: ${fmtCount(val)} calls`}</title>
                    </line>
                  );
                })}

                {/* Transparent wide hit sector line */}
                <line
                  x1={cx + innerR * Math.cos(hitRad)}
                  y1={cy + innerR * Math.sin(hitRad)}
                  x2={hitX2}
                  y2={hitY2}
                  stroke="transparent"
                  strokeWidth={14}
                  style={{ cursor: 'pointer' }}
                />
              </g>
            );
          })}

          {/* Cardinal clock hour markers */}
          {[
            { label: '00', deg: -90 },
            { label: '06', deg: 0 },
            { label: '12', deg: 90 },
            { label: '18', deg: 180 },
          ].map((m) => {
            const rad = (m.deg * Math.PI) / 180;
            const r = outerR + 18;
            return (
              <text
                key={m.label}
                x={cx + r * Math.cos(rad)}
                y={cy + r * Math.sin(rad) + 3.5}
                textAnchor="middle"
                className={styles.clockCardinal}
              >
                {m.label}
              </text>
            );
          })}

          {/* Translucent hub disc guarantees crisp contrast over bright thermal cores in Dark & Light mode */}
          <circle cx={cx} cy={cy} r={innerR - 2} className={styles.clockHubDisc} />

          {/* Hub summary */}
          <text x={cx} y={cy - 4} textAnchor="middle" className={styles.clockHubHour}>
            {`${String(activeHour).padStart(2, '0')}:00`}
          </text>
          <text x={cx} y={cy + 14} textAnchor="middle" className={styles.clockHubTotal}>
            {fmtCount(activeHourTotal)} calls
          </text>
        </svg>
      </div>

      {/* Live side readout for hovered or peak hour */}
      <div className={styles.clockReadout}>
        <span className={styles.clockReadoutKicker}>
          {hoverHour != null ? 'Inspecting Hour' : 'Peak Hour'}
        </span>
        <strong className={styles.clockReadoutTime}>
          {`${String(activeHour).padStart(2, '0')}:00 - ${String((activeHour + 1) % 24).padStart(2, '0')}:00`}
        </strong>
        <div className={styles.clockAgentRows}>
          {agents.map((agent, ai) => {
            const v = hourly[activeHour]?.[ai] ?? 0;
            const dimmed = focusedAgent != null && focusedAgent !== agent;
            const pct = activeHourTotal > 0 ? Math.round((v / activeHourTotal) * 100) : 0;
            return (
              <div
                key={agent}
                className={clsx(styles.clockAgentRow, dimmed && styles.seriesDimmed)}
              >
                <span className={styles.clockAgentLeft}>
                  <span
                    className={styles.seriesLineSwatch}
                    style={{ background: agentColor(agent) }}
                    aria-hidden="true"
                  />
                  <ToolIcon tool={agent} size={13} />
                  <span>{formatAgentLabel(agent)}</span>
                </span>
                <span className={styles.clockAgentVal}>
                  {fmtCount(v)}
                  {v > 0 ? <span className={styles.clockAgentPct}> ({pct}%)</span> : null}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

