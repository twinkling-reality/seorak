// Unified portaled collision-aware Tooltip primitive (DESIGN.md).
// Surface 2 fill, 1px --border-default, 6px radius, z=200.
// Replaces legacy in-flow / title / frosted tooltip implementations with one
// consistent overlay that clamps and flips cleanly against viewport edges.

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import styles from './Tooltip.module.css';

export type TooltipChild = ReactElement;
export type TooltipPlacement = 'top' | 'bottom' | 'right' | 'left';

const VIEWPORT_PAD = 8;
const OFFSET = 8;

interface Props {
  label?: string;
  content?: ReactNode;
  shortcut?: string;
  placement?: TooltipPlacement;
  delayMs?: number;
  wrap?: boolean;
  children: TooltipChild;
}

function computeTooltipPosition(
  trigger: DOMRect,
  tip: DOMRect,
  preferred: TooltipPlacement,
): { left: number; top: number; resolved: TooltipPlacement } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let resolved = preferred;

  if (preferred === 'top' && trigger.top - tip.height - OFFSET < VIEWPORT_PAD) {
    resolved = 'bottom';
  } else if (preferred === 'bottom' && trigger.bottom + tip.height + OFFSET > vh - VIEWPORT_PAD) {
    resolved = 'top';
  } else if (preferred === 'right' && trigger.right + tip.width + OFFSET > vw - VIEWPORT_PAD) {
    resolved = 'left';
  } else if (preferred === 'left' && trigger.left - tip.width - OFFSET < VIEWPORT_PAD) {
    resolved = 'right';
  }

  let left = 0;
  let top = 0;
  if (resolved === 'top') {
    left = trigger.left + trigger.width / 2 - tip.width / 2;
    top = trigger.top - tip.height - OFFSET;
  } else if (resolved === 'bottom') {
    left = trigger.left + trigger.width / 2 - tip.width / 2;
    top = trigger.bottom + OFFSET;
  } else if (resolved === 'right') {
    left = trigger.right + OFFSET;
    top = trigger.top + trigger.height / 2 - tip.height / 2;
  } else {
    left = trigger.left - tip.width - OFFSET;
    top = trigger.top + trigger.height / 2 - tip.height / 2;
  }

  left = Math.max(VIEWPORT_PAD, Math.min(left, vw - tip.width - VIEWPORT_PAD));
  top = Math.max(VIEWPORT_PAD, Math.min(top, vh - tip.height - VIEWPORT_PAD));
  return { left, top, resolved };
}

export default function Tooltip({
  label,
  content,
  shortcut,
  placement = 'top',
  delayMs = 240,
  wrap = false,
  children,
}: Props): ReactNode {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);
  const timerRef = useRef<number | null>(null);
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const id = useId();

  const clearTimer = useCallback((): void => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const show = useCallback((): void => {
    setOpen(true);
  }, []);

  const showAfterDelay = useCallback((): void => {
    clearTimer();
    if (delayMs <= 0) {
      show();
      return;
    }
    timerRef.current = window.setTimeout(show, delayMs);
  }, [clearTimer, delayMs, show]);

  const showNow = useCallback((): void => {
    clearTimer();
    show();
  }, [clearTimer, show]);

  const hide = useCallback((): void => {
    clearTimer();
    setOpen(false);
    setCoords(null);
  }, [clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);

  useLayoutEffect(() => {
    if (!open || !wrapperRef.current || !tipRef.current) return;
    const triggerRect = wrapperRef.current.getBoundingClientRect();
    const tipRect = tipRef.current.getBoundingClientRect();
    const next = computeTooltipPosition(triggerRect, tipRect, placement);
    setCoords({ left: next.left, top: next.top });
  }, [open, placement, label, content, shortcut]);

  useEffect(() => {
    if (!open) return;
    const onDismiss = (): void => hide();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') hide();
    };
    window.addEventListener('scroll', onDismiss, true);
    window.addEventListener('resize', onDismiss);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('scroll', onDismiss, true);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, hide]);

  const style: CSSProperties = coords
    ? { left: coords.left, top: coords.top, visibility: 'visible' }
    : { left: -9999, top: -9999, visibility: 'hidden' };

  const pill = open ? (
    <span
      ref={tipRef}
      id={id}
      role="tooltip"
      className={`${styles.tooltip} ${content ? styles.contentPanel : wrap ? styles.wrap : ''} ${coords ? styles.open : ''}`}
      aria-label={content ? label : undefined}
      style={style}
    >
      {content ?? (
        <>
          <span className={styles.label}>{label}</span>
          {shortcut ? <kbd className={styles.kbd}>{shortcut}</kbd> : null}
        </>
      )}
    </span>
  ) : null;

  return (
    <span
      ref={wrapperRef}
      className={styles.wrapper}
      onMouseEnter={showAfterDelay}
      onMouseLeave={hide}
      onFocus={showNow}
      onBlur={hide}
    >
      {children}
      {pill && typeof document !== 'undefined' ? createPortal(pill, document.body) : null}
    </span>
  );
}
