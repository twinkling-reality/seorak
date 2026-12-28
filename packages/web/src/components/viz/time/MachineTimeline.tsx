import { type CSSProperties } from 'react';
import clsx from 'clsx';
import type {
  HeavyCommandRun,
  MachineLoadHour,
  MachineSaturationEpisode,
} from '@seorak/types';

import {
  formatCores,
  formatEpisodeRange,
  formatLocalClock,
  formatThreads,
  formatWallSeconds,
} from '../../../lib/machineFormat.js';
import { buildHourSlots, gapRuns } from '../../../lib/machineSpans.js';
import { getToolMeta } from '../../../lib/toolMeta.js';
import styles from './MachineTimeline.module.css';

export interface MachineTimelineProps {
  startMs: number;
  endMs: number;
  nowMs: number;
  /** This computer's core count to draw as the full line, or null when unreadable. */
  cpuCores: number | null;
  windows: readonly MachineSaturationEpisode[];
  /** Hourly load series for this span, oldest first. */
  hours?: readonly MachineLoadHour[];
  /** Earliest kept hour timestamp when older hours aged past the 744-hour cap, else null. */
  recordStartMs?: number | null;
  commands: readonly HeavyCommandRun[];
  /** Most command lanes drawn; the rest stay in the table below the figure. */
  maxCommandLanes?: number;
  /** Said inside the load lane when neither hourly load nor an episode is drawn. */
  emptyLoadLabel?: string;
}

const TICK_HOURS = 3;
const HOUR_MS = 3_600_000;

function clampPct(n: number): number {
  return Math.max(0, Math.min(100, n));
}

/**
 * One span of machine load, drawn against one computer's own cores.
 *
 * The load lane draws the computer's hourly peak load across sampled hours,
 * marks unsampled or aged-out hours as record gaps rather than calm hours, and
 * overlays each continuous episode past one full set of cores as a band to its
 * average load with a tick at its peak. Heavy commands run underneath on the
 * same clock, solid when a logged session owned them, outlined when none did.
 */
export function MachineTimeline({
  startMs,
  endMs,
  nowMs,
  cpuCores,
  windows,
  hours = [],
  recordStartMs = null,
  commands,
  maxCommandLanes = 10,
  emptyLoadLabel,
}: MachineTimelineProps) {
  const spanMs = Math.max(1, endMs - startMs);
  const x = (ms: number) => clampPct(((ms - startMs) / spanMs) * 100);

  const hasHourSeries = hours.some((h) => h.observedSeconds > 0);
  const slots = hasHourSeries ? buildHourSlots(startMs, endMs, nowMs, hours, recordStartMs) : [];
  const sampledSlots = slots.filter(
    (slot) => (slot.state === 'sampled' || slot.state === 'partly-sampled') && slot.hour?.peakLoad1m != null,
  );
  const gaps = hasHourSeries ? gapRuns(slots) : [];

  const windowPeak = windows.reduce((m, w) => Math.max(m, w.peakLoad1m), 0);
  const hourPeak = sampledSlots.reduce((m, s) => Math.max(m, s.hour?.peakLoad1m ?? 0), 0);
  const peak = Math.max(windowPeak, hourPeak);
  const scaleMax = cpuCores
    ? Math.max(cpuCores * 2, Math.ceil((peak * 1.1) / cpuCores) * cpuCores)
    : Math.max(1, peak * 1.1);
  const y = (load: number) => clampPct((load / scaleMax) * 100);

  const ticks: number[] = [];
  for (let t = startMs; t <= endMs; t += TICK_HOURS * HOUR_MS) ticks.push(t);

  // De-collide peak callout labels across adjacent saturation episodes by
  // prioritizing the tallest peaks first and requiring horizontal clearance.
  const visiblePeakKeys = new Set<string>();
  const placedCenters: number[] = [];
  const episodesByPeak = windows
    .map((w) => {
      const s = Date.parse(w.startedAt);
      const e = Date.parse(w.endedAt);
      const l = x(s);
      const width = Math.max(0.4, x(e) - l);
      return { key: `${w.startedAt}-${w.endedAt}`, center: l + width / 2, peak: w.peakLoad1m };
    })
    .sort((a, b) => b.peak - a.peak);
  for (const ep of episodesByPeak) {
    if (placedCenters.every((c) => Math.abs(c - ep.center) >= 9)) {
      visiblePeakKeys.add(ep.key);
      placedCenters.push(ep.center);
    }
  }

  const lanes = commands.slice(0, maxCommandLanes);
  const hiddenLanes = commands.length - lanes.length;
  const futureStart = nowMs < endMs ? x(Math.max(nowMs, startMs)) : null;

  const ariaSummary = windows.length
    ? `${windows.length} ${windows.length === 1 ? 'episode' : 'episodes'} past ${
        cpuCores ? `${cpuCores} cores` : 'the machine core count'
      }, ${commands.length} heavy ${commands.length === 1 ? 'command' : 'commands'}`
    : `No episode past ${cpuCores ? `${cpuCores} cores` : 'the machine core count'}, ${commands.length} heavy ${
        commands.length === 1 ? 'command' : 'commands'
      }`;

  return (
    <figure className={styles.frame}>
      <div className={styles.row}>
        <div className={styles.rowHead}>
          <span className={styles.rowTitle}>Load</span>
          <span className={styles.rowMeta}>
            {cpuCores ? `threads running or waiting vs ${cpuCores} cores` : 'threads running or waiting'}
          </span>
        </div>
        <div className={styles.loadTrack} role="img" aria-label={ariaSummary}>
          {futureStart !== null && (
            <div className={styles.future} style={{ left: `${futureStart}%` }} aria-hidden="true" />
          )}
          {gaps.map((gap) => {
            const left = x(gap.startMs);
            const width = Math.max(0.3, x(gap.endMs) - left);
            return (
              <div
                key={`gap-${gap.startMs}`}
                className={clsx(styles.gapSlot, gap.state === 'not-kept' && styles.gapNotKept)}
                style={{ left: `${left}%`, width: `${width}%` }}
                title={
                  gap.state === 'not-kept'
                    ? 'Older than the kept hourly record'
                    : 'Not sampled in this stretch'
                }
                aria-hidden="true"
              />
            );
          })}
          {sampledSlots.map((slot) => {
            const h = slot.hour!;
            const peakLoad = h.peakLoad1m!;
            const left = x(slot.startMs);
            const width = Math.max(0.3, x(slot.endMs) - left);
            return (
              <div
                key={`hour-${slot.startMs}`}
                className={clsx(
                  styles.hourSlot,
                  slot.state === 'partly-sampled' && styles.hourSlotPartial,
                )}
                style={{ left: `${left}%`, width: `${width}%`, height: `${y(peakLoad)}%` }}
                title={`${formatLocalClock(slot.startMs)}, peak ${formatThreads(
                  peakLoad,
                )} running or waiting on ${h.cpuCores} cores (${formatWallSeconds(
                  h.observedSeconds,
                )} sampled${slot.state === 'partly-sampled' ? ', partly sampled' : ''})`}
              />
            );
          })}
          {cpuCores !== null && (
            <div className={styles.coreLine} style={{ bottom: `${y(cpuCores)}%` }}>
              <span className={styles.coreLabel}>{cpuCores} cores, one full set</span>
            </div>
          )}
          {windows.length === 0 && sampledSlots.length === 0 && emptyLoadLabel && (
            <span className={styles.emptyLoad}>{emptyLoadLabel}</span>
          )}
          {windows.map((w) => {
            const epKey = `${w.startedAt}-${w.endedAt}`;
            const s = Date.parse(w.startedAt);
            const e = Date.parse(w.endedAt);
            const left = x(s);
            const width = Math.max(0.4, x(e) - left);
            const epCores = w.cpuCores > 0 ? w.cpuCores : cpuCores;
            const avgPct = epCores ? y(w.avgLoad1m) : 100;
            const linePct = epCores ? clampPct((epCores / Math.max(w.avgLoad1m, epCores)) * 100) : 0;
            const showPeakLabel = visiblePeakKeys.has(epKey);
            return (
              <div
                key={epKey}
                className={clsx(styles.band, !epCores && styles.bandUnscaled)}
                style={
                  {
                    left: `${left}%`,
                    width: `${width}%`,
                    height: `${avgPct}%`,
                    '--line-pct': `${linePct}%`,
                  } as CSSProperties
                }
                title={`${formatEpisodeRange(w.startedAt, w.endedAt)}, ${formatWallSeconds(
                  w.durationSeconds,
                )}, average ${formatThreads(w.avgLoad1m)} running or waiting, peak ${formatThreads(
                  w.peakLoad1m,
                )}${epCores ? ` on ${epCores} cores` : ''}`}
              >
                {epCores !== null ? (
                  <span
                    className={styles.peakTick}
                    style={{ bottom: `${(w.peakLoad1m / Math.max(w.avgLoad1m, 0.001)) * 100}%` }}
                  >
                    {showPeakLabel ? (
                      <span className={styles.peakLabel}>peak {Math.round(w.peakLoad1m)}</span>
                    ) : null}
                  </span>
                ) : showPeakLabel ? (
                  <span className={styles.peakLabel}>peak {Math.round(w.peakLoad1m)}</span>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>

      {lanes.length > 0 && (
        <ol className={styles.lanes} aria-label="Heavy commands in this span">
          {lanes.map((c) => {
            const s = Date.parse(c.startedAt);
            const e = c.endedAt ? Date.parse(c.endedAt) : nowMs;
            const left = x(s);
            const width = Math.max(0.6, x(e) - left);
            const logged = c.sessionId !== null;
            const owner = c.agent ? getToolMeta(c.agent).label : 'no logged session';
            return (
              <li key={c.commandRunId} className={styles.row}>
                <div className={styles.rowHead}>
                  <span className={styles.laneCommand}>{c.command}</span>
                  <span className={styles.rowMeta}>
                    {c.project ?? 'outside a repo'}, {owner}
                  </span>
                </div>
                <div className={styles.laneTrack}>
                  <span
                    className={clsx(
                      styles.bar,
                      logged ? styles.barLogged : styles.barUnlogged,
                      c.startedIntoFullMachine && styles.barStartedFull,
                    )}
                    style={{ left: `${left}%`, width: `${width}%` }}
                    title={`${c.command}, ${formatEpisodeRange(c.startedAt, c.endedAt)}, average ${formatCores(
                      c.avgCores,
                    )}, peak ${formatCores(c.peakCores)}${
                      c.startedIntoFullMachine ? ', started into a full machine' : ''
                    }`}
                  />
                  {left + width > 80 ? (
                    <span
                      className={clsx(styles.barValue, styles.barValueLeft)}
                      style={{ right: `${Math.max(0, 100 - left)}%` }}
                    >
                      {formatCores(c.avgCores)}
                      {c.startedIntoFullMachine ? ', started full' : ''}
                    </span>
                  ) : (
                    <span className={styles.barValue} style={{ left: `${Math.min(left + width, 100)}%` }}>
                      {formatCores(c.avgCores)}
                      {c.startedIntoFullMachine ? ', started full' : ''}
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      <div className={styles.row} aria-hidden="true">
        <div className={styles.rowHead} />
        <div className={styles.axis}>
          {ticks.map((t, i) => (
            <span
              key={t}
              className={clsx(styles.tick, i % 2 === 1 && styles.tickMinor)}
              style={{ left: `${x(t)}%` }}
            >
              {formatLocalClock(t)}
            </span>
          ))}
        </div>
      </div>

      <figcaption className={styles.legend}>
        {sampledSlots.length > 0 && (
          <span className={styles.legendItem}>
            <span className={clsx(styles.swatch, styles.swatchHour)} /> Peak load per sampled hour
          </span>
        )}
        {windows.length > 0 && (
          <span className={styles.legendItem}>
            <span className={clsx(styles.swatch, styles.swatchBand)} /> Average load in an episode, tick at its peak
          </span>
        )}
        {gaps.length > 0 && (
          <span className={styles.legendItem}>
            <span className={clsx(styles.swatch, styles.swatchGap)} /> Not sampled
          </span>
        )}
        <span className={styles.legendItem}>
          <span className={clsx(styles.swatch, styles.barLogged)} /> Logged session
        </span>
        <span className={styles.legendItem}>
          <span className={clsx(styles.swatch, styles.barUnlogged)} /> No logged session
        </span>
        {hiddenLanes > 0 && (
          <span className={styles.legendItem}>
            {hiddenLanes} more heavy {hiddenLanes === 1 ? 'command' : 'commands'} in the table below
          </span>
        )}
      </figcaption>
    </figure>
  );
}

export default MachineTimeline;
