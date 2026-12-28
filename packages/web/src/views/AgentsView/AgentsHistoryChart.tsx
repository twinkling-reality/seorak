import { useState, type CSSProperties } from 'react';
import clsx from 'clsx';

import SegmentedControl from '../../components/SegmentedControl/SegmentedControl.js';
import ToolIcon from '../../components/ToolIcon/ToolIcon.js';
import { formatAgentLabel } from '../../lib/agentLabels.js';
import { fmtCount } from '../../lib/voice/index.js';

import { recordRailWorthShowing, type AgentsHistorySeries } from './agentsVerdict.js';
import styles from './AgentsView.module.css';
import { EditLinesStemChart, type EditChartMode } from './charts/EditLinesStemChart.js';
import {
  HourMultiAgentClock,
  HourWaveChart,
  type HourChartMode,
} from './charts/HourCadenceCharts.js';
import { SessionsSplineChart } from './charts/SessionsSplineChart.js';
import { RecordRail, agentColor, formatAxisDay } from './charts/shared.js';

/**
 * AgentsHistoryChart: expressive multi-agent activity visualizations in
 * Seorak's Ambient Instrument language.
 *
 * Sub-charts live under `./charts/`:
 * - SessionsSplineChart: smooth monotonic cubic area chart
 * - EditLinesStemChart: interactive Stem / Bar / Line chart
 * - HourCadenceCharts: interactive Wave / Clock 24-hour visualization
 */


interface AgentsHistoryChartProps {
  series: AgentsHistorySeries;
  focusedAgent?: string | null;
  onFocusAgent?: (agentId: string | null) => void;
}

export default function AgentsHistoryChart({
  series,
  focusedAgent: controlledFocus,
  onFocusAgent,
}: AgentsHistoryChartProps) {
  const [localFocus, setLocalFocus] = useState<string | null>(null);
  const [editMode, setEditMode] = useState<EditChartMode>('stem');
  const [hourMode, setHourMode] = useState<HourChartMode>('clock');

  const focusedAgent = controlledFocus !== undefined ? controlledFocus : localFocus;
  const setFocusedAgent = onFocusAgent ?? setLocalFocus;

  const firstDay = formatAxisDay(series.days[0]);
  const lastDay = formatAxisDay(series.days[series.days.length - 1]);
  const anyLines = series.lines.some((row) => row.some((v) => v !== null && v > 0));
  const anyUnmeasured = series.lines.some((row) => row.some((v) => v === null));
  const showRail = recordRailWorthShowing(series.recordStart);

  return (
    <div className={styles.history}>
      <div className={styles.historyLegend} role="group" aria-label="Agents in the charts">
        {series.agents.map((agent) => {
          const active = focusedAgent === agent;
          const dimmed = focusedAgent != null && !active;
          return (
            <button
              key={agent}
              type="button"
              className={clsx(
                styles.historyLegendItem,
                active && styles.historyLegendActive,
                dimmed && styles.historyLegendDimmed,
              )}
              aria-pressed={active}
              onClick={() => setFocusedAgent(active ? null : agent)}
              onMouseEnter={() => setFocusedAgent(agent)}
              onMouseLeave={() => setFocusedAgent(null)}
            >
              <span
                className={styles.historyLegendSwatch}
                style={{ background: agentColor(agent) } as CSSProperties}
                aria-hidden="true"
              />
              <ToolIcon tool={agent} size="0.85em" />
              <span>{formatAgentLabel(agent)}</span>
            </button>
          );
        })}
      </div>

      {showRail ? (
        <div className={styles.historyBlock}>
          <div className={styles.historyHead}>
            <span className={styles.historyTitle}>What Seorak Has a Record Of</span>
          </div>
          <RecordRail
            days={series.days}
            agents={series.agents}
            recordStart={series.recordStart}
          />
          <div className={styles.historyAxis}>
            <span>{firstDay}</span>
            <span>{lastDay}</span>
          </div>
          <p className={styles.railNote}>
            A tool draws nothing below until its record starts. That gap means Seorak was not
            watching it yet, not that it did nothing.
          </p>
        </div>
      ) : null}

      <div className={styles.historyBlock}>
        <div className={styles.historyHead}>
          <span className={styles.historyTitle}>Sessions Started</span>
          <span className={styles.historyScale}>peak {fmtCount(series.maxSessions)}/day</span>
        </div>
        <SessionsSplineChart
          days={series.days}
          values={series.sessions}
          agents={series.agents}
          max={series.maxSessions}
          focusedAgent={focusedAgent}
        />
        <div className={styles.historyAxis}>
          <span>{firstDay}</span>
          <span>{lastDay}</span>
        </div>
      </div>

      <div className={styles.historyBlock}>
        <div className={styles.historyHead}>
          <span className={styles.historyTitle}>Edit Lines</span>
          <div className={styles.headRightGroup}>
            <span className={styles.historyScale}>
              {anyLines ? `peak ${fmtCount(series.maxLines)}/day` : 'no line counts this window'}
            </span>
            <SegmentedControl<EditChartMode>
              value={editMode}
              onChange={setEditMode}
              size="sm"
              ariaLabel="Edit lines chart style"
              options={[
                { value: 'stem', label: 'Stem' },
                { value: 'bar', label: 'Bar' },
                { value: 'line', label: 'Line' },
              ]}
            />
          </div>
        </div>
        <EditLinesStemChart
          days={series.days}
          values={series.lines}
          agents={series.agents}
          max={series.maxLines}
          focusedAgent={focusedAgent}
          mode={editMode}
        />
        <div className={styles.historyAxis}>
          <span>{firstDay}</span>
          {anyUnmeasured ? (
            <span className={styles.historyFootnote}>
              hollow dot: the tool ran, line counts not reported
            </span>
          ) : null}
          <span>{lastDay}</span>
        </div>
      </div>

      <div className={styles.historyBlock}>
        <div className={styles.historyHead}>
          <span className={styles.historyTitle}>Calls by Hour, Your Clock</span>
          <div className={styles.headRightGroup}>
            <span className={styles.historyScale}>peak {fmtCount(series.maxHourly)}</span>
            <SegmentedControl<HourChartMode>
              value={hourMode}
              onChange={setHourMode}
              size="sm"
              ariaLabel="Hourly activity chart style"
              options={[
                { value: 'clock', label: 'Clock' },
                { value: 'wave', label: 'Wave' },
              ]}
            />
          </div>
        </div>
        {hourMode === 'clock' ? (
          <HourMultiAgentClock
            hourly={series.hourly}
            agents={series.agents}
            max={series.maxHourly}
            focusedAgent={focusedAgent}
          />
        ) : (
          <>
            <HourWaveChart
              hourly={series.hourly}
              agents={series.agents}
              max={series.maxHourly}
              focusedAgent={focusedAgent}
            />
            <div className={styles.historyAxis}>
              <span>00:00</span>
              <span>12:00</span>
              <span>23:00</span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
