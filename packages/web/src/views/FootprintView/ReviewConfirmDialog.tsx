import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import type { ResourceAction, ResourceNeedsReviewReason, ResourceRow } from '@seorak/types';

import glass from '../../components/surface/glass.module.css';
import { reviewReasons } from './footprintActions.js';
import {
  ACTION_EFFECT,
  CONFIRM_WORDS,
  FIX_LABELS,
  PREVENT_LABELS,
  REASON_WORDS,
  sourceWords,
} from './footprintCopy.js';
import styles from './ReviewConfirmDialog.module.css';

const FOCUSABLE = 'button, [href], input, textarea, select, [tabindex]:not([tabindex="-1"])';

function actionLabel(action: ResourceAction): string {
  return action in FIX_LABELS
    ? FIX_LABELS[action as keyof typeof FIX_LABELS]
    : PREVENT_LABELS[action as keyof typeof PREVENT_LABELS];
}

/**
 * The confirm step for an item that needs your review (ADR 011, decision 8a).
 * It lists every reason the item could lose something, each as its own box,
 * and the send button stays disabled until every box is ticked. Sending passes
 * the ticked reasons back; the request carries them so the runner can refuse
 * if a new reason has appeared since.
 *
 * Same dialog mechanics as the app's other dialogs: portaled, modal, focus
 * held inside, Escape and the backdrop cancel.
 */
export default function ReviewConfirmDialog({
  row,
  action,
  onConfirm,
  onCancel,
}: {
  row: ResourceRow;
  action: ResourceAction;
  onConfirm: (acknowledged: ResourceNeedsReviewReason[]) => void;
  onCancel: () => void;
}) {
  const reasons = reviewReasons(row);
  const [ticked, setTicked] = useState<ReadonlySet<ResourceNeedsReviewReason>>(new Set());
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const label = actionLabel(action);
  const ready = reasons.length > 0 && reasons.every((r) => ticked.has(r));

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    return () => previous?.focus();
  }, []);

  function toggle(reason: ResourceNeedsReviewReason): void {
    setTicked((current) => {
      const next = new Set(current);
      if (next.has(reason)) next.delete(reason);
      else next.add(reason);
      return next;
    });
  }

  function handleKeyDown(e: ReactKeyboardEvent<HTMLDivElement>): void {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onCancel();
      return;
    }
    if (e.key !== 'Tab') return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (el) => !el.hasAttribute('disabled'),
    );
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  return createPortal(
    <div className={styles.layer} onMouseDown={onCancel}>
      <div
        ref={dialogRef}
        className={clsx(styles.dialog, glass.sheetStrong, glass.rim)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={handleKeyDown}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className={styles.head}>
          <p className={styles.eyebrow}>Needs your review</p>
          <h2 id={titleId} className={styles.title}>
            {label}
          </h2>
          <p className={styles.item}>
            <span className={styles.itemLabel}>{row.label}</span>
            <span className={styles.itemSource}>{sourceWords(row)}</span>
          </p>
        </header>

        <p className={styles.copy}>{ACTION_EFFECT[action]}</p>
        <p className={styles.copy}>
          {CONFIRM_WORDS[action]} Tick each reason once you have checked it.
        </p>

        <ul className={styles.reasons}>
          {reasons.map((reason) => (
            <li key={reason}>
              <label className={styles.reason}>
                <input
                  type="checkbox"
                  checked={ticked.has(reason)}
                  onChange={() => toggle(reason)}
                />
                <span>{REASON_WORDS[reason]}</span>
              </label>
            </li>
          ))}
        </ul>

        <footer className={styles.actions}>
          <span className={styles.note}>Seorak checks every reason again before it acts.</span>
          <div className={styles.buttons}>
            <button type="button" className={styles.secondary} onClick={onCancel}>
              Cancel
            </button>
            <button
              type="button"
              className={styles.primary}
              disabled={!ready}
              onClick={() => {
                if (ready) onConfirm(reasons);
              }}
            >
              {label}
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
