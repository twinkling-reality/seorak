/**
 * Small runtime type guards shared across collector adapters, tailers, and HTTP routes.
 */

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function finiteNonNeg(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function nonNegInt(value: unknown): number {
  return finiteNonNeg(value) ? Math.trunc(value) : 0;
}

/**
 * When a limit resets, to the nearest minute. This time tells one window from the next, and
 * a provider can date the same one some moments apart. To cut it would part 16:59:59 from
 * 17:00:00.
 */
export function resetInstant(ms: number): string | null {
  return isoInstant(Math.round(ms / 60_000) * 60_000);
}

/** `ms` as an ISO instant, or null when no event can carry it: the years 0 to 9999 only. */
export function isoInstant(ms: number): string | null {
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  return year >= 0 && year <= 9999 ? date.toISOString() : null;
}
