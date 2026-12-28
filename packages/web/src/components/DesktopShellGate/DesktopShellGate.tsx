import { type ReactNode, useEffect, useState } from 'react';
import { BrandMark } from '../../brand/brand.js';
import { currentDataPlane } from '../../lib/dataPlane.js';
import styles from './DesktopShellGate.module.css';

/** Viewport min-width for the authenticated dashboard (usable down to half-screen split). */
export const DASHBOARD_SHELL_MIN_WIDTH_PX = 768;

/** Below 1200px, auto-collapse the sidebar rail to 52px so KPI strips and tables never clip. */
export const SIDEBAR_AUTO_COLLAPSE_BELOW_PX = 1200;

function shellMediaQuery(): string {
  return `(min-width: ${DASHBOARD_SHELL_MIN_WIDTH_PX}px)`;
}

function compactDesktopMediaQuery(): string {
  return `(max-width: ${SIDEBAR_AUTO_COLLAPSE_BELOW_PX - 1}px)`;
}

export function useDashboardShellWide(): boolean {
  const [wide, setWide] = useState(() => {
    if (typeof window === 'undefined') return true;
    if (typeof window.matchMedia !== 'function') return true;
    return window.matchMedia(shellMediaQuery()).matches;
  });

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(shellMediaQuery());
    const onChange = (): void => setWide(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return wide;
}

export function useCompactDesktopViewport(): boolean {
  const [compact, setCompact] = useState(() => {
    if (typeof window === 'undefined') return false;
    if (typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(compactDesktopMediaQuery()).matches;
  });

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(compactDesktopMediaQuery());
    const onChange = (): void => setCompact(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return compact;
}

function NarrowDashboardNotice(): ReactNode {
  const isLocal = currentDataPlane()?.descriptor.authority === 'local';
  return (
    <div className={styles.shell} role="status" aria-live="polite">
      <div className={styles.card}>
        <div className={styles.glyph} aria-hidden="true">
          <BrandMark size={36} />
        </div>
        <h1 className={styles.title}>Widen this window to view the dashboard</h1>
        <p className={styles.body}>
          The workbench needs at least {DASHBOARD_SHELL_MIN_WIDTH_PX}px of width. On a phone,
          use the Seorak iOS app for live session checks.
        </p>
        {isLocal ? (
          <a className={styles.marketLink} href="/dashboard">
            Reload dashboard
          </a>
        ) : (
          <a className={styles.marketLink} href="/">
            Back to home
          </a>
        )}
      </div>
    </div>
  );
}

/** When the viewport is below 768px, show a compact tonal notice instead of breaking tables. */
export function DesktopShellGate({
  wide,
  children,
}: {
  wide: boolean;
  children: ReactNode;
}): ReactNode {
  if (!wide) return <NarrowDashboardNotice />;
  return children;
}
