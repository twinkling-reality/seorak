import type { ReactNode } from 'react';
import clsx from 'clsx';
import styles from './Banner.module.css';

export interface BannerAction {
  label: string;
  onClick: () => void;
  href?: string;
}

interface Props {
  variant?: 'error' | 'info' | 'success';
  /** Single-row layout for bottom floaters: eyebrow and copy stay on one line when space allows. */
  compact?: boolean;
  eyebrow?: string;
  children: ReactNode;
  meta?: string;
  actions?: BannerAction[];
  onDismiss?: () => void;
  dismissLabel?: string;
  testId?: string;
}

export default function Banner({
  variant = 'info',
  compact = false,
  eyebrow,
  children,
  meta,
  actions,
  onDismiss,
  dismissLabel = 'Dismiss',
  testId,
}: Props) {
  return (
    <div
      className={clsx(styles.banner, styles[variant], compact && styles.compact)}
      role="status"
      aria-live="polite"
      data-testid={testId}
    >
      <div className={styles.body}>
        {eyebrow && <span className={styles.eyebrow}>{eyebrow}</span>}
        <span className={styles.text}>{children}</span>
        {meta && <span className={styles.meta}>{meta}</span>}
        {actions?.map(({ label, onClick, href }) =>
          href ? (
            <a
              key={label}
              href={href}
              className={styles.action}
              onClick={(e) => {
                if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
                  e.preventDefault();
                  onClick();
                }
              }}
            >
              {label}
            </a>
          ) : (
            <button key={label} type="button" className={styles.action} onClick={onClick}>
              {label}
            </button>
          ),
        )}
      </div>

      {onDismiss && (
        <button className={styles.dismiss} onClick={() => onDismiss()} aria-label={dismissLabel}>
          <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
            <path
              d="M3 3l8 8M11 3l-8 8"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      )}
    </div>
  );
}
