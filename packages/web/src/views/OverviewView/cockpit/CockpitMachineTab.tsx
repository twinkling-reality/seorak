import { useMemo, type ReactNode } from 'react';
import clsx from 'clsx';
import type { MachineReadingSnapshot } from '@seorak/types';
import { navigate } from '../../../lib/router.js';
import { formatAgentLabel } from '../../../lib/agentLabels.js';
import { formatThreads } from '../../../lib/machineFormat.js';
import MachineTimeline from '../../../components/viz/time/MachineTimeline.js';
import { formatSecondsCompact } from './cockpitHelpers.js';
import styles from '../CockpitView.module.css';

export default function CockpitMachineTab({
  machine,
}: {
  machine: MachineReadingSnapshot;
}): ReactNode {
  const primary = machine.machines[0] ?? null;

  const timelineBounds = useMemo(() => {
    const now = Date.now();
    const hourStamps = (primary?.hours ?? [])
      .map((h) => Date.parse(h.hour))
      .filter((t) => Number.isFinite(t));
    const winStamps = (primary?.windows ?? [])
      .flatMap((w) => [Date.parse(w.startedAt), Date.parse(w.endedAt)])
      .filter((t) => Number.isFinite(t));
    const cmdStamps = machine.heavyCommands
      .flatMap((c) => [Date.parse(c.startedAt), c.endedAt ? Date.parse(c.endedAt) : now])
      .filter((t) => Number.isFinite(t));
    const all = [...hourStamps, ...winStamps, ...cmdStamps];
    if (all.length === 0) return null;
    const maxTs = Math.max(...all, now);
    const minTs = Math.min(...all);
    // Focus on the most recent 24h when samples span multiple days so hourly bars read cleanly
    const dayWindowStart = maxTs - 24 * 3_600_000;
    const startMs = Math.max(minTs, dayWindowStart);
    const endMs = Math.max(startMs + 3_600_000, maxTs);
    return { startMs, endMs, nowMs: now };
  }, [primary, machine.heavyCommands]);

  const timelineCommands = useMemo(() => {
    if (!timelineBounds) return [];
    return machine.heavyCommands.filter((c) => {
      const s = Date.parse(c.startedAt);
      const e = c.endedAt ? Date.parse(c.endedAt) : timelineBounds.nowMs;
      return Number.isFinite(s) && e >= timelineBounds.startMs && s <= timelineBounds.endMs;
    });
  }, [machine.heavyCommands, timelineBounds]);

  if (!primary && machine.byProject.length === 0 && machine.heavyCommands.length === 0) {
    return (
      <div className={styles.emptyPanel}>
        <p>No host load samples recorded yet.</p>
      </div>
    );
  }
  const satMinutes = primary ? Math.round(primary.saturation.saturatedSeconds / 60) : 0;
  const obsMinutes = primary ? Math.round(primary.saturation.observedSeconds / 60) : 0;
  const cores = primary?.hardware.cpuCores ?? null;
  const peak = primary?.saturation.peakLoad1m ?? null;
  const showGauge = cores != null && cores > 0 && peak != null && peak > 0;
  const scaleMax = showGauge
    ? Math.max(cores * 2, Math.ceil((peak * 1.1) / cores) * cores)
    : 1;
  const gaugePct = (n: number) => Math.max(0, Math.min(100, (n / scaleMax) * 100));

  return (
    <div className={styles.drillBody}>
      {primary && (
        <div className={styles.machineSummary}>
          <div className={styles.statMini}>
            <span className={styles.statMiniLabel}>Host</span>
            <span className={styles.statMiniValue}>
              {primary.hardware.chip ?? 'Local machine'} ({primary.hardware.cpuCores} cores)
            </span>
          </div>
          <div className={styles.statMini}>
            <span className={styles.statMiniLabel}>Peak Load (1m)</span>
            <span className={styles.statMiniValue}>
              {primary.saturation.peakLoad1m != null
                ? primary.saturation.peakLoad1m.toFixed(1)
                : '--'}
            </span>
          </div>
          <div className={styles.statMini}>
            <span className={styles.statMiniLabel}>Saturated Time</span>
            <span className={clsx(styles.statMiniValue, satMinutes > 0 && styles.toneCaution)}>
              {satMinutes}m of {obsMinutes}m observed
            </span>
          </div>
          <div className={styles.statMini}>
            <span className={styles.statMiniLabel}>Disk and Caches</span>
            <button
              type="button"
              className={styles.inlineLink}
              onClick={() => navigate('footprint')}
            >
              Open Footprint
            </button>
          </div>
        </div>
      )}

      {showGauge && (
        <div className={styles.cpuGaugeBlock}>
          <div className={styles.subHeaderRow}>
            <span className={styles.subHeader}>Peak Load vs Logical Cores</span>
            <span className={styles.subMeta}>
              peak {formatThreads(peak)} / {cores} cores
            </span>
          </div>
          <div
            className={styles.cpuGaugeTrack}
            role="img"
            aria-label={`Peak ${formatThreads(peak)} against ${cores} cores`}
          >
            <div
              className={styles.cpuGaugeFill}
              style={{ width: `${gaugePct(Math.min(peak, cores))}%` }}
            />
            {peak > cores ? (
              <div
                className={styles.cpuGaugeOver}
                style={{
                  left: `${gaugePct(cores)}%`,
                  width: `${gaugePct(peak) - gaugePct(cores)}%`,
                }}
              />
            ) : null}
            <div className={styles.cpuGaugeMark} style={{ left: `${gaugePct(cores)}%` }} />
          </div>
        </div>
      )}

      {primary && timelineBounds && (primary.hours.length > 0 || primary.windows.length > 0 || timelineCommands.length > 0) ? (
        <div className={styles.vizBlock}>
          <MachineTimeline
            startMs={timelineBounds.startMs}
            endMs={timelineBounds.endMs}
            nowMs={timelineBounds.nowMs}
            cpuCores={primary.hardware.cpuCores}
            hours={primary.hours}
            windows={primary.windows}
            commands={timelineCommands}
            maxCommandLanes={6}
            emptyLoadLabel="No hourly load samples in the last 24 hours"
          />
        </div>
      ) : null}

      {machine.heavyCommands.length > 0 && (
        <div className={styles.tableScroll}>
          <table className={styles.dataTable}>
            <thead>
              <tr>
                <th>Heavy Command</th>
                <th>Project</th>
                <th>Agent</th>
                <th className={styles.numCol}>Duration</th>
                <th className={styles.numCol}>Peak Cores</th>
              </tr>
            </thead>
            <tbody>
              {machine.heavyCommands.slice(0, 8).map((cmd) => (
                <tr key={cmd.commandRunId}>
                  <td className={styles.monoCell}>{cmd.command}</td>
                  <td>{cmd.project ?? 'Host'}</td>
                  <td>{cmd.agent ? formatAgentLabel(cmd.agent) : '--'}</td>
                  <td className={styles.numCol}>{formatSecondsCompact(cmd.durationSeconds)}</td>
                  <td className={styles.numCol}>{cmd.peakCores.toFixed(1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
