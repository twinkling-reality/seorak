/**
 * The time zone that a person wants their days cut in: the settings family `calendar`.
 *
 * A surface that shows days reads it and names a zone in its request. No server cuts an
 * answer by it unasked, because the request alone says what an answer holds. The two
 * alerts about a day have no request, so they do follow it.
 */
import type { QuietHours } from "./notification-settings.ts";

export interface CalendarSettings {
  /** The name of a zone, such as "Asia/Seoul", or null to follow the device that asks. */
  timeZone: string | null;
}

export const DEFAULT_CALENDAR_SETTINGS: CalendarSettings = { timeZone: null };

/** Anything that is not written like the name of a zone reads as "follow the device". The
 *  routes that save it also ask the runtime whether there is such a zone. */
export function coerceCalendarSettings(raw: unknown): CalendarSettings {
  const { timeZone } = (raw ?? {}) as { timeZone?: unknown };
  const isName = typeof timeZone === "string" && /^[a-z][\w+/-]{0,63}$/i.test(timeZone);
  return { timeZone: isName ? timeZone : null };
}

/**
 * The zone whose date is "today" for the alerts about a day: the chosen one, else that of
 * the quiet hours while they are on. `chosen` is null where there is none that the runtime
 * knows. `otherwise` is for a person who chose neither: the zone of their computer, or UTC
 * where the server has none to go by.
 */
export function alertTimeZone(
  chosen: string | null,
  quietHours: QuietHours,
  otherwise: string,
): string {
  return chosen ?? (quietHours.enabled ? quietHours.tz : otherwise);
}
