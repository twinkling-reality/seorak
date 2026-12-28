// Anchored floating popover primitive (DESIGN_LANGUAGE.md).
// Used for Runs Span Inspector, treemap provenance cards, and inline overlays.
// Collision-aware viewport clamping, Escape + click-outside dismissal.

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import glass from '../surface/glass.module.css';
import styles from './Tooltip.module.css';

export interface AnchorRectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

interface AnchoredPopoverProps {
  open: boolean;
  anchorRect: AnchorRectLike | null;
  onClose: () => void;
  ariaLabel: string;
  placement?: 'right' | 'bottom' | 'top';
  className?: string;
  children: ReactNode;
}

const PAD = 12;
const GAP = 10;

export default function AnchoredPopover({
  open,
  anchorRect,
  onClose,
  ariaLabel,
  placement = 'right',
  className,
  children,
}: AnchoredPopoverProps): ReactNode {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!open || !anchorRect || !panelRef.current) {
      setPos(null);
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const box = panelRef.current.getBoundingClientRect();

    let left = anchorRect.right + GAP;
    let top = anchorRect.top;

    if (placement === 'right') {
      if (left + box.width > vw - PAD) {
        const flippedLeft = anchorRect.left - box.width - GAP;
        if (flippedLeft >= PAD) {
          left = flippedLeft;
        } else {
          left = Math.max(PAD, vw - box.width - PAD);
          top = anchorRect.bottom + GAP;
        }
      }
    } else if (placement === 'bottom') {
      left = anchorRect.left;
      top = anchorRect.bottom + GAP;
      if (top + box.height > vh - PAD) {
        top = Math.max(PAD, anchorRect.top - box.height - GAP);
      }
    } else {
      left = anchorRect.left;
      top = anchorRect.top - box.height - GAP;
      if (top < PAD) top = anchorRect.bottom + GAP;
    }

    left = Math.max(PAD, Math.min(left, vw - box.width - PAD));
    top = Math.max(PAD, Math.min(top, vh - box.height - PAD));
    setPos({ left, top });
  }, [open, anchorRect, placement]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && panelRef.current?.contains(target)) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open, onClose]);

  if (!open || !anchorRect || typeof document === 'undefined') return null;

  const style: CSSProperties = pos
    ? { left: pos.left, top: pos.top, visibility: 'visible' }
    : { left: -9999, top: -9999, visibility: 'hidden' };

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={ariaLabel}
      className={clsx(styles.popover, glass.sheetStrong, glass.rim, pos && styles.popoverOpen, className)}
      style={style}
    >
      {children}
    </div>,
    document.body,
  );
}
