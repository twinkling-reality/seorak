/** The time zone of the computer, for what a person at it means by "today". */
import { zoneNamed } from "./day-calendar.ts";

/**
 * Node keeps the zone it started with. A write to `TZ` makes it look again, and so does a
 * delete where there is none to delete. Only the main thread can do that.
 *
 * Empty when the computer names no zone, for example with `TZ=UTC-5`. The days are then
 * cut in UTC, and the answer says so.
 */
export function computerZone(): { timeZone?: string } {
  if (process.env.TZ === undefined) delete process.env.TZ;
  // Node has no name at all for a `TZ` that it cannot read, whatever the type says.
  const name: string | null | undefined = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const timeZone = zoneNamed(name ?? "");
  return timeZone === null ? {} : { timeZone };
}
