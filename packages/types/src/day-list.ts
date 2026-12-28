/**
 * The days of an answer that was cut in a time zone.
 */
import type { IsoTimestamp } from "./primitives.ts";

/** One day that an answer is cut into. It ends where the next one begins, which is not
 *  always 24 hours later. */
export interface DayStart {
  /** ISO date YYYY-MM-DD, as every `day` of the same answer spells it. */
  day: string;
  /** The first instant of the day. */
  start: IsoTimestamp;
}

/**
 * Which days an answer holds, so that no reader works them out again: two runtimes can
 * disagree on when a day begins.
 */
export interface DayList {
  /** By the name that the runtime which cut the days has for the zone. That can be another
   *  one than was asked for: "Asia/Kolkata" is "Asia/Calcutta" in some. */
  timeZone: string;
  /** Every day that the period touches, oldest first, also one on which nothing happened.
   *  The first can have begun before the period, and the last is the one that is running. */
  days: DayStart[];
  /** The hosted plane keeps old calls by the UTC hour only. In a zone whose midnight is
   *  inside an hour, each day up to and with this one may also hold the calls of that hour
   *  from before its start. The day before then lacks them, and no total changes. */
  wholeHoursThrough?: string;
}

/**
 * What an answer covers that was asked for with `period=calendar`: whole dates, the running
 * one and the `rangeDays - 1` before it. It ends when it was generated.
 */
export interface CalendarPeriod {
  kind: "calendar";
  /** The first instant counted. The hosted plane counts whole UTC hours, so in a zone whose
   *  midnight is inside one this is up to half an hour before the first day of `dayList`
   *  begins, and that day holds the difference. */
  start: IsoTimestamp;
  /** What it is compared with: from the same date `rangeDays` dates earlier, for as long as
   *  this period has lasted, and never into it. The hosted plane ends it on a UTC hour, up
   *  to 59 minutes sooner. */
  prior: { start: IsoTimestamp; end: IsoTimestamp };
}

/**
 * An answer that may have been asked for in a time zone, or for whole dates. `dayList` is
 * absent when neither was asked for, and by a server that does not know the parameters:
 * every day is then a UTC date. `period` is absent unless whole dates were asked for and
 * given: the answer then covers the last `rangeDays` times 24 hours. Both stand beside the
 * answer's own type, not in it, because strict wires and complete fixtures are built from
 * those types.
 */
export type WithDayList<T> = T & { dayList?: DayList; period?: CalendarPeriod };

/** Why a request is refused whose `period` is not one that can be asked for. */
export const UNKNOWN_PERIOD = "period must be calendar, or left out for the last days by the hour";

/** Why a request is refused whose `timeZone` is empty, unknown, or an offset such as "+05:30". */
export const UNKNOWN_TIME_ZONE = "timeZone must be the name of a time zone, such as Asia/Seoul";
