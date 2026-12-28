/**
 * primitives.ts - publish-safe leaf type aliases shared across `@seorak/types`
 * modules without creating cross-module import cycles.
 */

export type SessionId = string;
export type EventId = string;
export type IsoTimestamp = string;

export interface PeriodDelta {
  current: number;
  /** null suppresses the delta pill entirely: no prior, or recording began after the
   *  prior period did, so that only a part of it could be compared. */
  previous: number | null;
}
