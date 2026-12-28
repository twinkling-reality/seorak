/**
 * local-projection/performance-math.ts - the few helpers the performance reducers share.
 *
 * Mirrors `packages/worker/src/eventlog/performanceMath.ts`.
 */
import { PERFORMANCE_SAMPLE_FLOOR } from "@seorak/types";

/** Null below PERFORMANCE_SAMPLE_FLOOR values. */
export function medianAboveFloor(values: readonly number[]): number | null {
  if (values.length < PERFORMANCE_SAMPLE_FLOOR) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The sum of money that does not depend on the order the values arrive in, so
 *  that both planes round alike. Null for no value. */
export function sumOrNull(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return [...values].sort((a, b) => a - b).reduce((sum, value) => sum + value, 0);
}

/** Values by a name that comes from outside. A plain object holds "constructor" before
 *  anyone stores it, and a write to what it holds changes every object. */
export function byName<T>(stored: Record<string, T> = {}): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, stored);
}
