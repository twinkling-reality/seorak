/**
 * SystemLoader: lightweight pure-CSS boot and suspense loader.
 * Replaces eager `thinking-orbs` JS runtime with zero-dependency CSS primitives.
 */

import { useEffect, useState, type ReactNode } from 'react';
import {
  SegmentedRing,
  ShimmerWord,
  SystemScreen,
  useIsNarrow,
  useReducedMotion,
  systemStyles as styles,
} from './SystemDiagnostic.js';

const LOADER_READOUTS = [
  'session state',
  'duration',
  'token cost',
  'stall',
  'commit',
  'line survival',
  'derive',
  'stat',
];

const STATUS_MESSAGES = [
  'COLLECTOR LINK',
  'STAT SYNC',
  'SESSION SCAN',
  'DERIVE STATE',
  'RECORD BUILD',
  'SURFACE READY',
];

function StatusItem({ label, done, active }: { label: string; done: boolean; active: boolean }): ReactNode {
  const color = done ? 'var(--ink-tertiary)' : active ? 'var(--ink-primary)' : 'var(--ink-tertiary)';
  return (
    <div className={styles.statusItem} style={{ color, opacity: done ? 0.65 : active ? 1 : 0.45 }}>
      <span className={styles.statusLabel}>{label}</span>
      <div className={styles.statusTrack}>
        <div
          className={styles.statusFill}
          style={{
            width: done ? '100%' : active ? '60%' : '0%',
            background: done ? 'var(--ink-tertiary)' : 'var(--live)',
          }}
        />
      </div>
      <span className={styles.statusMark}>{done ? '✓' : active ? '…' : ''}</span>
    </div>
  );
}

function ActivityList(): ReactNode {
  const reduce = useReducedMotion();
  const [active, setActive] = useState(0);
  useEffect(() => {
    if (reduce) return;
    const id = window.setInterval(() => setActive((a) => (a + 1) % STATUS_MESSAGES.length), 900);
    return () => window.clearInterval(id);
  }, [reduce]);
  return (
    <div className={styles.activityList}>
      {STATUS_MESSAGES.map((msg, i) => {
        const on = i === active;
        return (
          <div key={msg} className={on ? `${styles.activityItem} ${styles.activityItemActive}` : styles.activityItem}>
            <span className={styles.activityDot} />
            <span className={styles.activityLabel}>{msg}</span>
            <span className={styles.activityMark}>{on ? '…' : ''}</span>
          </div>
        );
      })}
    </div>
  );
}

function PurePulseRing({ size }: { size: number }): ReactNode {
  return (
    <span
      aria-hidden="true"
      className={styles.orbitalRing}
      style={{ width: size, height: size }}
    />
  );
}

export function SystemLoader({ progress }: { progress?: number }): ReactNode {
  const narrow = useIsNarrow();
  const ringSize = narrow ? 200 : 320;
  const determinate = progress !== undefined;
  const pct = determinate ? Math.round(Math.max(0, Math.min(1, progress)) * 100) : 0;
  const statusIndex = determinate
    ? Math.min(Math.floor((progress ?? 0) * STATUS_MESSAGES.length), STATUS_MESSAGES.length - 1)
    : 0;

  const bottomLeft = determinate ? (
    <span className={styles.progressRow}>
      <span className={styles.progressPct}>{pct}%</span>
      <span className={styles.progressTrack}>
        <span className={styles.progressFill} style={{ width: `${pct}%` }} />
      </span>
    </span>
  ) : (
    <PurePulseRing size={16} />
  );

  return (
    <SystemScreen readouts={LOADER_READOUTS} bottomLeft={bottomLeft} label="Loading">
      <SegmentedRing size={ringSize} accent="live" progress={progress} />
      <div className={styles.hud}>
        {determinate ? (
          <div className={styles.statusList}>
            {STATUS_MESSAGES.slice(Math.max(0, statusIndex - 2), Math.max(4, statusIndex + 2)).map((msg, i) => {
              const realIdx = Math.max(0, statusIndex - 2) + i;
              return (
                <StatusItem key={msg} label={msg} done={realIdx < statusIndex} active={realIdx === statusIndex} />
              );
            })}
          </div>
        ) : (
          <ActivityList />
        )}
        <ShimmerWord>LOADING</ShimmerWord>
      </div>
    </SystemScreen>
  );
}

export function SystemMiniLoader({
  label,
  size = 24,
  center = false,
}: {
  label?: string;
  size?: number;
  center?: boolean;
}): ReactNode {
  const ringSize = Math.max(16, Math.min(36, size));
  return (
    <div className={center ? styles.miniCenter : styles.mini} role="status" aria-live="polite" aria-label={label ?? 'Loading'}>
      <PurePulseRing size={ringSize} />
      {label ? <span className={styles.miniLabel}>{label}</span> : null}
    </div>
  );
}
