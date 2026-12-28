import { useEffect, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import {
  ShimmerText,
  SkeletonLine,
  SkeletonRows,
  SkeletonStatGrid,
} from '../components/Skeleton/Skeleton.js';
import styles from './Pending.module.css';

interface PendingProps {
  eyebrow?: string;
  label?: string;
  delayMs?: number;
  inline?: boolean;
}

function useDelayedVisible(delayMs: number): boolean {
  const [visible, setVisible] = useState(delayMs <= 0);

  useEffect(() => {
    if (delayMs <= 0) {
      setVisible(true);
      return;
    }
    setVisible(false);
    const id = window.setTimeout(() => setVisible(true), delayMs);
    return () => window.clearTimeout(id);
  }, [delayMs]);

  return visible;
}

export function RoutePending({
  eyebrow,
  label = 'Loading view',
  delayMs = 120,
}: Omit<PendingProps, 'inline'>): ReactNode {
  const visible = useDelayedVisible(delayMs);
  if (!visible) return null;
  return <Pending eyebrow={eyebrow} label={label} />;
}

export function InlinePending({
  label = 'Loading',
  delayMs = 120,
}: Omit<PendingProps, 'inline' | 'eyebrow'>): ReactNode {
  const visible = useDelayedVisible(delayMs);
  if (!visible) return null;
  return <Pending label={label} inline />;
}

function Pending({ eyebrow, label = 'Loading', inline = false }: PendingProps): ReactNode {
  if (inline) {
    return (
      <div
        className={clsx(styles.pending, styles.pendingInline)}
        role="status"
        aria-live="polite"
        aria-label={label}
      >
        <div className={styles.inlineHead}>
          <span className={styles.spinner} aria-hidden="true" />
          <ShimmerText as="span" className={styles.inlineLabel}>
            {label}
          </ShimmerText>
        </div>
        <div className={styles.inlineRow} aria-hidden="true">
          <SkeletonLine width="46%" height={12} />
          <SkeletonLine width={64} height={12} delay={60} />
        </div>
        <div className={styles.inlineRow} aria-hidden="true">
          <SkeletonLine width="70%" height={12} delay={100} />
          <SkeletonLine width={64} height={12} delay={160} />
        </div>
      </div>
    );
  }

  return (
    <div
      className={styles.pending}
      role="status"
      aria-live="polite"
      aria-label={label}
    >
      <div className={styles.headerBlock}>
        <div className={styles.eyebrowRow}>
          <span className={styles.spinner} aria-hidden="true" />
          {eyebrow ? <span className={styles.eyebrow}>{eyebrow}</span> : null}
        </div>
        <ShimmerText as="h1" className={styles.loadingTitle}>
          {label}
        </ShimmerText>
      </div>
      <div className={styles.sweepTrack} aria-hidden="true">
        <span className={styles.sweepFill} />
      </div>
      <div className={styles.statsBand} aria-hidden="true">
        <SkeletonStatGrid count={5} />
      </div>
      <div className={styles.rowsBand} aria-hidden="true">
        <SkeletonRows count={4} columns={4} />
      </div>
    </div>
  );
}
