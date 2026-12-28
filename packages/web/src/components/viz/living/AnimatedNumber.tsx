import { useEffect, useRef, useState } from 'react';

interface AnimatedNumberProps {
  /** Target numeric value to count toward. */
  value: number;
  /** Formatter applied to each interpolated frame. */
  format: (n: number) => string;
  /** Duration in milliseconds (default 520ms). */
  durationMs?: number;
  className?: string;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return true;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Smooth cubic-out numeric roll-up for hero KPI numerals. Animates from 0 on
 * mount and smoothly interpolates between values when switching ranges or
 * metrics. Snaps immediately under prefers-reduced-motion or in non-RAF tests.
 */
export function AnimatedNumber({
  value,
  format,
  durationMs = 520,
  className,
}: AnimatedNumberProps) {
  const canAnimate =
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function' &&
    !prefersReducedMotion();

  const [display, setDisplay] = useState<number>(value);
  const prevRef = useRef<number | null>(null);

  useEffect(() => {
    if (!Number.isFinite(value)) {
      setDisplay(value);
      return;
    }
    if (!canAnimate) {
      setDisplay(value);
      prevRef.current = value;
      return;
    }

    const startVal = prevRef.current === null ? value * 0.18 : prevRef.current;
    prevRef.current = value;
    if (Math.abs(value - startVal) < 1e-6) {
      setDisplay(value);
      return;
    }

    let rafId = 0;
    const startTs = performance.now();

    const tick = (now: number) => {
      const t = Math.min(1, (now - startTs) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplay(startVal + (value - startVal) * eased);
      if (t < 1) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        setDisplay(value);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [value, durationMs, canAnimate]);

  return <span className={className}>{format(display)}</span>;
}

export default AnimatedNumber;
