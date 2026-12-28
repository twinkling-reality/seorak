/**
 * day-calendar.ts: when the calendar day of a named time zone begins and ends.
 *
 * The daily watches (`daily_cost_cap`, `project_spend_share`) add up what "today"
 * spent, and the overview cuts its days in the zone it is asked for, so both planes
 * need the same day. The collector and the worker may not import one another. Each
 * has its own copy of this file, and `scripts/check-watch-parity.test.mjs` holds the
 * two equal.
 *
 * A day begins at the first instant that shows its date and ends where the next
 * date that exists begins. It is not always 24 hours long. Clocks change by up to
 * three hours, at midnight too, a zone can stand a quarter hour off, and a zone that
 * moves across the date line skips a date. So both ends are searched for and never
 * calculated from a length.
 */

/** More than any day lasts. The longest since 2012 had 27 hours (Antarctica/Casey). */
const SEARCH_MS = 36 * 60 * 60 * 1000;

/** One calendar day, from `start` up to but not including `end`. */
export interface LocalDay {
  /** "YYYY-MM-DD" */
  date: string;
  start: string;
  end: string;
}

/** A name the runtime does not know reads as UTC. */
function dateReader(timeZone: string): (atMs: number) => string {
  const fields = { year: "numeric", month: "2-digit", day: "2-digit" } as const;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", { ...fields, timeZone });
  } catch {
    format = new Intl.DateTimeFormat("en-US", { ...fields, timeZone: "UTC" });
  }
  return (atMs) => {
    const read: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
    for (const { type, value } of format.formatToParts(atMs)) read[type] = value;
    return `${read.year}-${read.month}-${read.day}`;
  };
}

/** The first millisecond that has `reached`, between one that has not and one that has. */
function firstInstant(
  beforeMs: number,
  afterMs: number,
  reached: (atMs: number) => boolean,
): number {
  let [before, after] = [beforeMs, afterMs];
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (reached(middle)) after = middle;
    else before = middle;
  }
  return after;
}

/** The day that `atMs` falls on in `timeZone`. */
export function localDay(atMs: number, timeZone: string): LocalDay {
  return dayAround(atMs, dateReader(timeZone));
}

function dayAround(atMs: number, dateAt: (atMs: number) => string): LocalDay {
  // The search ends only between whole milliseconds.
  const nowMs = Math.floor(atMs);
  const date = dateAt(nowMs);
  const start = firstInstant(nowMs - SEARCH_MS, nowMs, (ms) => dateAt(ms) === date);
  return dayFrom(start, dateAt);
}

/** The day that begins at `startMs`. */
function dayFrom(startMs: number, dateAt: (atMs: number) => string): LocalDay {
  const date = dateAt(startMs);
  const hasEnded = (ms: number): boolean => dateAt(ms) !== date;
  // Nearly every day has 24 hours, so that is looked at before anything is searched.
  const usual = startMs + 24 * 60 * 60 * 1000;
  const end =
    hasEnded(usual) && !hasEnded(usual - 1)
      ? usual
      : firstInstant(startMs, startMs + SEARCH_MS, hasEnded);
  return { date, start: new Date(startMs).toISOString(), end: new Date(end).toISOString() };
}

/** Every day from the one `fromMs` falls on to the one `untilMs` falls on, oldest first. */
export function localDays(fromMs: number, untilMs: number, timeZone: string): LocalDay[] {
  const dateAt = dateReader(timeZone);
  const days = [dayAround(fromMs, dateAt)];
  for (;;) {
    const next = Date.parse(days.at(-1)!.end);
    if (next > untilMs) return days;
    days.push(dayFrom(next, dateAt));
  }
}

/**
 * The period of `count` whole dates that ends now, and the one to compare it with: from the
 * same date `count` dates earlier, for as long as this one has lasted. Where the clocks
 * changed that could reach into this one, so it ends no later than this one begins.
 */
export function calendarPeriod(
  nowMs: number,
  count: number,
  timeZone: string,
): { start: string; prior: { start: string; end: string } } {
  // Two days more than twice the count, because a date can be longer than 24 hours.
  const days = localDays(nowMs - (2 * count + 2) * 24 * 60 * 60 * 1000, nowMs, timeZone);
  const start = days.at(-count)!.start;
  const priorStart = days.at(-2 * count)!.start;
  const priorEnd = Math.min(Date.parse(priorStart) + nowMs - Date.parse(start), Date.parse(start));
  return { start, prior: { start: priorStart, end: new Date(priorEnd).toISOString() } };
}

/**
 * The zone that a request names, by the one name this runtime has for it, or null for
 * none. Several names can mean one zone, and an answer is cached under the one. An
 * offset such as "+05:30" names no zone: there are thousands of them, and none knows
 * when its clocks change.
 */
export function zoneNamed(name: string): string | null {
  if (!/^[a-z]/i.test(name)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** A time with an offset sorts as text apart from the instant it names. */
function inUtc(at: string): string {
  const atMs = Date.parse(at);
  return Number.isNaN(atMs) ? at : new Date(atMs).toISOString();
}

/** Reads the date of a time in `timeZone`. Without a zone that is the date it is written with. */
export function dateIn(timeZone: string | undefined): (at: string) => string {
  if (timeZone === undefined || timeZone === "UTC") return (at) => at.slice(0, 10);
  const dateAt = dateReader(timeZone);
  // A period has few days and many events, and few days share one UTC date.
  const known = new Map<string, LocalDay[]>();
  let last: LocalDay | undefined;
  return (written) => {
    const at = written.endsWith("Z") ? written : inUtc(written);
    if (last !== undefined && at >= last.start && at < last.end) return last.date;
    const utcDate = at.slice(0, 10);
    const near = known.get(utcDate) ?? [];
    let day = near.find(({ start, end }) => at >= start && at < end);
    if (day === undefined) {
      const atMs = Date.parse(at);
      if (Number.isNaN(atMs)) return utcDate;
      day = dayAround(atMs, dateAt);
      known.set(utcDate, [...near, day]);
    }
    last = day;
    return day.date;
  };
}
