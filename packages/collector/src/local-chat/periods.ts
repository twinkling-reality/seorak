/** The period that a question names, and the days and windows that the record has for it. */
import type {
  ChatHistoryTurn,
  ChatRequest,
  ChatWindowDays,
  OverviewRangeDays,
  OverviewSnapshot,
} from "@seorak/types";
import { dateIn, localDay, zoneNamed, type LocalDay } from "../day-calendar.ts";
import { plural } from "./helpers.ts";

export function toOverviewRange(windowDays: ChatWindowDays): OverviewRangeDays {
  return windowDays === 90 ? 90 : windowDays === 30 ? 30 : 7;
}

export function windowLabel(windowDays: ChatWindowDays): string {
  if (windowDays === 1) return "today";
  return `the last ${windowDays} days`;
}

/** The period a text names, as a window the record is read for. */
export interface AskedPeriod {
  windowDays: ChatWindowDays;
  /** The text's own period, when no window is exactly that. The window then covers it, if any does. */
  inexact: string | null;
}

const NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

const UNIT_DAYS = { d: 1, w: 7, m: 30, y: 365 };

const COUNT = `(\\d+|${Object.keys(NUMBERS).join("|")})`;

const COUNTED_PERIOD = new RegExp(`\\b${COUNT}[ -]?(d|days?|w|weeks?|months?|years?)\\b( ago\\b)?`, "gi");

const COUNTED_HOURS = new RegExp(`\\b(?:last|past) (?:${COUNT} ?(?:h|hours?)|hour)\\b`, "i");

/** A part of a day, which no figure is for. The hosted chat has the same words in `PART_OF_DAY`. */
const PART_OF_DAY = new RegExp(
  `\\b(?:(?:last|past) (?:(?:${COUNT} ?(?:m(?! tokens)|mins?|minutes?)|minute)|(?:couple(?: of)?|few) (?:hours?|minutes?)|half(?:[ -]an)?[ -]hour)|` +
    "(?:since|until|till|before|after|at|around) (?:noon|midday|lunch|\\d{1,2}(?::\\d{2})? ?(?:am|pm)|\\d{1,2}:\\d{2}|\\d{1,2} o'?clock)|" +
    "(?:until|till|before|after|at|around) midnight|overnight)\\b",
  "i",
);

/** A week, a month, a quarter or a year from its first day on. */
const FROM_ITS_START =
  /\b(?:(?:since|from) )?(?:the )?(?:(?:start|beginning) of (?:the|this) (week|month|quarter|year)|(week|month|quarter|year)[ -]to[ -]date)\b/i;

const SOME_TIME_AGO = new RegExp(
  `\\b(?:${COUNT}|an?|a couple(?: of)?|a few) (?:minute|hour|night|day|(week)|(month|year))s? ago\\b`, "i",
);

const MONTHS =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

const DATE = new RegExp(
  `\\b(?:(?:in|since|during) ${MONTHS}|\\d{1,2}(?:st|nd|rd|th)? (?:of )?${MONTHS}|${MONTHS} \\d{1,2}(?:st|nd|rd|th)?|` +
    `${MONTHS} (?:vs\\.?|versus|and|to|with) ${MONTHS}|\\d{4}-\\d{2}(?:-\\d{2})?|(?:on|since) the \\d{1,2}(?:st|nd|rd|th)(?=[^\\w ]| *$| (?:of (?:this|last|the) month|and|or|to|until|till|vs|versus|compared|than|for|in|at|with|by|on|only|alone|please|was|did)\\b)|` +
    `(?:on|since) \\d{1,2}/\\d{1,2}(?:/\\d{2,4})?|(?:(?:in|since|during|for|over|last) )?q[1-4](?: \\d{4})?)\\b`,
  "i",
);

const WEEKDAY = /\b(?:(?:on|since|last|this) )*(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/i;

const windowFor = (days: number): ChatWindowDays => (days <= 7 ? 7 : days <= 30 ? 30 : 90);

/** A word with a hyphen or a dot in it, such as "today-app", "q3-report" and "yesterday.app". */
const NAME_IN_PARTS = /(?<![\w.-])\w+(?:[-.]\w+)+/g;
/** Such a word that says a time: a number, "7-day", "all-time", "month-to-date" and "monday-friday". */
const TIME_IN_PARTS = new RegExp(
  `^(?:\\d[\\d.-]*h?|${COUNT}-(?:d|h|days?|weeks?|months?|quarters?|years?|hours?|minutes?)|half-an-hour|half-hour|all-time|\\w+-to-date|[a-z]+day-[a-z]+day)$`, "i",
);

/** The text without the words that are names, because no part of a name is a period. */
function withoutNamesInParts(text: string): string {
  return text.replace(NAME_IN_PARTS, (word) => (TIME_IN_PARTS.test(word) ? word : "x"));
}

/** Every period longer than a day that the text names. */
function longerPeriods(asked: string): AskedPeriod[] {
  const found: AskedPeriod[] = [];
  const add = (windowDays: ChatWindowDays, inexact: string | null) => found.push({ windowDays, inexact });
  const start = FROM_ITS_START.exec(asked);
  if (start) {
    const unit = (start[1] ?? start[2])!.toLowerCase() as "week" | "month" | "quarter" | "year";
    add(({ week: 7, month: 30, quarter: 90, year: 90 } as const)[unit], `"${start[0]}"`);
  }
  const text = asked.replace(FROM_ITS_START, "");
  if (/\b(this week|past week|weekly)\b/i.test(text)) add(7, null);
  if (/\b(this month|past month|monthly)\b/i.test(text)) add(30, null);
  if (/\b(this|past) quarter\b/i.test(text)) add(90, null);
  if (/\bweek before last\b/i.test(text)) add(30, "the week before last");
  if (/\bmonth before last\b/i.test(text)) add(90, "the month before last");
  if (/\bquarter before last\b/i.test(text)) add(90, "the quarter before last");
  if (/\b(?:over|in|for) the last week\b/i.test(text)) add(7, null);
  else if (/\blast week\b/i.test(text)) add(7, "last week alone");
  if (/\b(?:over|in|for) the last month\b/i.test(text)) add(30, null);
  else if (/\blast month\b/i.test(text)) add(30, "last month alone");
  if (/\blast quarter\b/i.test(text)) add(90, "last quarter alone");
  const [, before, unit] = /\b(previous|prior) (week|month|quarter)\b/i.exec(text) ?? [];
  if (before && unit) add({ week: 7, month: 30, quarter: 90 }[unit.toLowerCase()] as ChatWindowDays, `the ${before.toLowerCase()} ${unit.toLowerCase()} alone`);
  if (/\bquarter\b/i.test(text) && found.length === 0) add(90, null);
  if (/\bfortnight\b/i.test(text)) add(30, "a fortnight");
  for (const [, number, name, ago] of text.matchAll(COUNTED_PERIOD)) {
    const count = NUMBERS[number!.toLowerCase()] ?? Number(number);
    const unit = name![0]!.toLowerCase() as keyof typeof UNIT_DAYS;
    const days = count * UNIT_DAYS[unit];
    const spelled = plural(count, { d: "day", w: "week", m: "month", y: "year" }[unit]);
    // One day is no longer period, and "in one day" is none at all.
    if (days === 1 && !ago) continue;
    const windowDays = windowFor(days);
    add(windowDays, ago ? `${spelled} ago` : days === windowDays ? null : `the last ${spelled}`);
  }
  const few = /\b(?:last|past) (?:couple(?: of)?|few) (day|week|month)s\b/i.exec(text);
  if (few) add(windowFor(4 * UNIT_DAYS[few[1]![0]!.toLowerCase() as "d" | "w" | "m"]), `the ${few[0].toLowerCase()}`);
  const longer = /\b(?:(this|last|past) year|all[ -]time)\b/i.exec(text);
  if (longer) add(90, `"${longer[0]}"`);
  return found;
}

/**
 * The period a text names. The widest one holds the others, so "this month up to
 * yesterday" is read as the month, and the answer says what it could not leave out.
 */
export function parsePeriodFromText(asked: string): AskedPeriod | null {
  const text = withoutNamesInParts(asked);
  if (/\bday before yesterday\b/i.test(text)) {
    return { windowDays: 7, inexact: "the day before yesterday" };
  }
  const part =
    /\b(?:since midnight|(?:(?:up to|until|since|before|not counting|excluding|besides|apart from|without|except(?: for)?) )?(?:today|yesterday|last night|this (?:morning|afternoon|evening)|tonight))\b/i
      .exec(text)?.[0]
      .toLowerCase();
  const periods = longerPeriods(text);
  if (periods.length > 0) {
    const widest = Math.max(...periods.map(({ windowDays }) => windowDays));
    const period =
      periods.find(({ windowDays, inexact }) => windowDays === widest && inexact === null) ??
      periods.find(({ windowDays }) => windowDays === widest)!;
    if (period.inexact !== null) return period;
    if (part !== undefined) {
      return { ...period, inexact: part.includes(" ") ? `"${part}"` : `${part} alone` };
    }
    return /\bweekend\b/i.test(text) ? { ...period, inexact: "the weekend" } : period;
  }
  if (part !== undefined) {
    // "Since today" is today. "Before today" is every day but that one.
    if (/^(?:(?:since|up to|until) (?!today)|(?:before|not counting|excluding|besides|apart from|without|except(?: for)?) )/.test(part)) return { windowDays: 7, inexact: `"${part}"` };
    const isDay = /(?:today|yesterday)$/.test(part);
    const ofDay = PART_OF_DAY.exec(text)?.[0];
    // "Yesterday and this morning" has a figure for the first of them only.
    const besideIt = /\b(?:last night|this (?:morning|afternoon|evening)|tonight)\b/i.exec(text)?.[0].toLowerCase();
    return { windowDays: 1, inexact: !isDay ? part : ofDay === undefined ? (besideIt ?? null) : `"${ofDay}"` };
  }
  if (/\bweekend\b/i.test(text)) return { windowDays: 7, inexact: "the weekend" };
  if (/\b(?:24 ?h|24[ -]?hours?|(?:past|last) (?:(?:1|one) )?day|1 ?d|1 day)\b/i.test(text)) return { windowDays: 1, inexact: "the last 24 hours" };
  const hours = COUNTED_HOURS.exec(text);
  if (hours) {
    if (hours[1] === undefined) return { windowDays: 1, inexact: "the last hour" };
    const count = NUMBERS[hours[1].toLowerCase()] ?? Number(hours[1]);
    return {
      windowDays: count <= 24 ? 1 : windowFor(count / 24),
      inexact: `the last ${plural(count, "hour")}`,
    };
  }
  const ofDay = PART_OF_DAY.exec(text)?.[0];
  // Nine o'clock and the night can lie in the day before.
  if (ofDay !== undefined) return { windowDays: /^(?:last|past)/i.test(ofDay) ? 1 : 7, inexact: `"${ofDay}"` };
  const ago = SOME_TIME_AGO.exec(text);
  if (ago) return { windowDays: ago[3] ? 90 : ago[2] ? 30 : 7, inexact: `"${ago[0]}"` };
  const date = DATE.exec(text);
  if (date) return { windowDays: 90, inexact: `"${date[0]}"` };
  const weekday = WEEKDAY.exec(text);
  return weekday ? { windowDays: 7, inexact: `"${weekday[0]}"` } : null;
}

const LEAVES_OUT = "before|not counting|excluding|besides|apart from|without|except(?: for)?";
const BOTH_LEFT_OUT = new RegExp(
  `\\b(?:${LEAVES_OUT}) (?:today|yesterday)(?:,? (?:and|or)|,) (?:today|yesterday)\\b`, "i",
);
const TODAY_AND_MORE = new RegExp(`\\b(${LEAVES_OUT}) today,? (?:and|or) (?!yesterday\\b)`, "gi");
const TODAY_LEFT_OUT = new RegExp(
  `,?\\s*\\b(?:${LEAVES_OUT}) today(?![\\w-]|\\.\\w|(?:,? (?:and|or)|,) yesterday\\b),?`, "gi",
);

/** Whether a question sets today beside yesterday, or asks for both. */
export function namesBothDays(q: string): boolean {
  // Both left out, as in "except today and yesterday".
  if (BOTH_LEFT_OUT.test(q)) return false;
  return /\byesterday\b/i.test(q) && /\btoday\b|\b(?:more|less|fewer|higher|lower)\b.* than yesterday\b/i.test(q);
}

/** Not inside a name, such as "today-app" or "yesterday.js". */
const PERIOD_WORDS =
  /(?<![\w-]|\w\.)(?:(?:in|over|for|during) )?(?:the )?(?:(?:week|month|quarter) before last|(?:last|past|this|prior|previous) (?:\w+ )?(?:hours?|days?|weeks?|months?|quarters?|years?|night|morning|afternoon|evening)|(?:last|past) (?:couple of|few) \w+|(?:the day before )?yesterday|today|tonight|weekly|monthly|a fortnight|(?:\d+|an?|one|two|three|four|five|six|seven) ?(?:h|d|days?|weeks?|months?)(?: ago)?)(?![\w-]|\.\w)/gi;

const PERIOD_BEFORE =
  /\b(?:(?:the|my|an?|one|1) )?(?:(day|week|month|quarter|period|7 days|30 days|90 days) (?:before|prior|earlier)(?: (?:to )?(?:that|this)(?: one)?)?(?=(?:,? please)?\W*$)|(?:preceding (day|week|month|quarter|period)|(?:previous|prior) (period))\b)/i;
/** What is said around a period that is the whole question, as in "so how was the week before, please?". */
const ONLY_FILLER = /^(?:and|or|so|then|but|what|how|about|was|were|the|same|for|show|me|in|over|during|please|\W)*$/i;
const UNIT_OF_DAYS: Record<number, string> = { 1: "day", 7: "week", 30: "month", 90: "quarter" };

/** What "the week before" is after the period that was named last: the previous week, or after a week in the past the one before last. */
function periodBefore(said: string, before: string): string | null {
  const days = said === "period" ? (parseWindowFromText(before) ?? 7) : Number.parseInt(said, 10);
  const unit = UNIT_OF_DAYS[days] ?? said;
  // No words here go further back than that.
  if (/\bbefore (?:last|yesterday)\b/i.test(before)) return null;
  if (unit === "day") {
    if (/\byesterday\b/i.test(before)) return "the day before yesterday";
    return /\btoday\b/i.test(before) ? "yesterday" : null;
  }
  return new RegExp(`\\b(?:last|previous|prior) ${unit}\\b`, "i").test(before)
    ? `the ${unit} before last`
    : `the previous ${unit}`;
}

/** "The week before" in the words that a period is read from. In a longer question it only says what to compare with. */
function plainPeriod(text: string, before: string): string {
  const found = PERIOD_BEFORE.exec(text);
  if (found === null || !ONLY_FILLER.test(text.replace(found[0], ""))) return text;
  const period = periodBefore((found[1] ?? found[2] ?? found[3])!.toLowerCase(), before);
  return period === null ? text : `And ${period}?`;
}

/** "Not counting today, what did I spend yesterday?" asks for yesterday. "Except today and
 *  yesterday" does not, and in "besides today and atlas" the project stays left out. */
function withoutTodayLeftOut(text: string): string {
  if (!/\byesterday\b/i.test(text)) return text;
  return text.replace(TODAY_AND_MORE, "$1 ").replace(TODAY_LEFT_OUT, "").trim();
}

/** The request with every period of the talk in plain words, each one read after those before it. */
export function withPlainPeriods(request: ChatRequest): ChatRequest {
  // A talk that names no period is about the one of the page or of --days.
  let before = windowLabel(request.context?.rangeDays ?? 7);
  const plain = (text: string): string => {
    const said = plainPeriod(withoutTodayLeftOut(text), before);
    if (parseWindowFromText(said) !== null || /\b(?:yesterday|before last)\b/i.test(said)) before = said;
    return said;
  };
  const history = request.history?.map((turn) => (turn.role === "user" ? { ...turn, content: plain(turn.content) } : turn));
  return { ...request, ...(history ? { history } : {}), message: plain(request.message.trim()) };
}

/** Whether a question is only a period, such as "And yesterday?". */
function isOnlyPeriod(question: string): boolean {
  const rest = question.replace(PERIOD_WORDS, "").replace(/[^a-z ]/gi, "").trim();
  return (
    parsePeriodFromText(question) !== null && /^(?:(?:and|or) ?)?(?:what about|how about|compared (?:to|with)|versus|vs|(?:is|was) (?:that|this) (?:more|less) than)? *(?:please)?$/i.test(rest)
  );
}

/** What was asked before, without the questions that are only a period. */
export const askedBefore = (history: readonly ChatHistoryTurn[] | undefined): ChatHistoryTurn[] =>
  (history ?? []).filter(({ role, content }) => role === "user" && !isOnlyPeriod(content)).slice(-4);

/**
 * "And yesterday?" asks the last question again for another period, so that is the
 * question to answer. Any other question is returned as it is.
 */
export function carryQuestion(question: string, history: readonly ChatHistoryTurn[]): string {
  if (!isOnlyPeriod(question)) return question;
  const last = askedBefore(history).at(-1);
  if (last === undefined) return question;
  const period = question.replace(/^\W*(?:and|or|what about|how about)\b/i, "").trim();
  return `${last.content.replace(PERIOD_WORDS, "").replace(/[\s?.!]+$/, "")} ${period}`;
}

export function parseWindowFromText(text: string): ChatWindowDays | null {
  return parsePeriodFromText(text)?.windowDays ?? null;
}

export function resolveWindow(
  question: string,
  history: readonly ChatHistoryTurn[],
  contextRange?: ChatWindowDays,
): AskedPeriod & { daysAgo: 0 | 1 } {
  // The question names the period, or a short one keeps the period of the conversation.
  const inherited =
    question.trim().length <= 64
      ? history.slice(-4).filter(({ role }) => role === "user").reverse()
      : [];
  for (const text of [question, ...inherited.map(({ content }) => content)]) {
    const period = parsePeriodFromText(text);
    if (period === null) continue;
    // "Since noon" on the page of today is about today.
    if (contextRange === 1 && period.inexact === `"${PART_OF_DAY.exec(withoutNamesInParts(text))?.[0]}"`) {
      return { ...period, windowDays: 1, daysAgo: /\byesterday\b/i.test(text) && !/\btoday\b/i.test(text) ? 1 : 0 };
    }
    const isYesterday = period.windowDays === 1 && /\b(?:yesterday|last night)\b/i.test(text) && !/\btoday\b/i.test(text);
    return { ...period, daysAgo: isYesterday ? 1 : 0 };
  }
  return { windowDays: contextRange ?? 7, inexact: null, daysAgo: 0 };
}

/**
 * What to add to an answer for another period than the one asked for, which most
 * answers name but none explains.
 */
export function periodNote(
  question: string,
  content: string,
  { windowDays, inexact, daysAgo }: AskedPeriod & { daysAgo: 0 | 1 },
  overviewDays: OverviewRangeDays,
  days: AskedDays,
): string {
  const { label: dayLabel } = days.day(daysAgo);
  const covered = [dayLabel, windowLabel(overviewDays)].find((label) =>
    content.toLowerCase().includes(label.toLowerCase()),
  );
  const asked =
    inexact ??
    (windowDays === 1 && covered === windowLabel(overviewDays)
      ? daysAgo === 0
        ? "today alone"
        : "yesterday alone"
      : null);
  // An answer that sets today beside yesterday has both of them alone, and one that compares has the period before.
  const asksForBefore =
    /^the (?:previous|prior) /.test(asked ?? "") ||
    (/^last (?:week|month|quarter) alone$/.test(asked ?? "") && asksForChange(question));
  const isGiven =
    (covered === dayLabel && asked?.endsWith(" alone")) ||
    (asksForBefore && / in the prior | no whole prior period |the period before that/i.test(content));
  if (covered === undefined || asked === null || isGiven) return "";
  const bothDays = ([0, 1] as const).map((ago) => days.day(ago).label);
  const isOfBoth = covered === dayLabel && bothDays.every((label) => content.toLowerCase().includes(label.toLowerCase()));
  return ` There is no figure here for ${asked}, so this covers ${isOfBoth ? bothDays.join(" and ") : covered}.`;
}

/** The request in the zone that its question names, as in "today in UTC", and without that name. */
export function inNamedZone(request: ChatRequest): ChatRequest {
  let timeZone = request.context?.timeZone;
  const read = (text: string, isAsked: boolean): string =>
    text.replace(/\s+in (utc|gmt|[a-z]+(?:\/[\w+-]+)+)(?: time)?(?!\s?[+-]\s?\d|[\w/-])/gi, (words: string, name: string) => {
      if (zoneNamed(name) === null) return words;
      if (isAsked) timeZone = name.includes("/") ? name : name.toUpperCase();
      return "";
    });
  const message = read(request.message, true);
  const history = request.history?.map((turn) => ({ ...turn, content: read(turn.content, false) }));
  return {
    ...request,
    message,
    ...(history ? { history } : {}),
    ...(timeZone === undefined ? {} : { context: { surface: "web", ...request.context, timeZone } }),
  };
}

/** The two days that a question can mean, cut in one zone. */
export interface AskedDays {
  day: (daysAgo: 0 | 1) => LocalDay & { label: string };
  dateOf: (at: string) => string;
  /** The zone by the name `zoneNamed` gives it, or undefined for days in UTC. */
  timeZone: string | undefined;
  /** The zone by the name that the question gave it. */
  shownZone: string;
}

/** `shownZone` is the name that the question gave the zone. The record holds no zone, so a
 *  question without one is answered for days in UTC, and the label says so. */
export function askedDays(nowMs: number, timeZone?: string, shownZone = timeZone ?? "UTC"): AskedDays {
  const today = localDay(nowMs, timeZone ?? "UTC");
  const yesterday = localDay(Date.parse(today.start) - 1, timeZone ?? "UTC");
  return {
    day: (daysAgo) =>
      daysAgo === 0
        ? { ...today, label: `today (${shownZone})` }
        : { ...yesterday, label: `yesterday (${shownZone})` },
    dateOf: dateIn(timeZone),
    timeZone,
    shownZone,
  };
}

/** One day of the overview. */
export function dailyPoint(
  { usage: { dailyTrends } }: { usage: Pick<OverviewSnapshot["usage"], "dailyTrends"> },
  days: AskedDays,
  daysAgo: 0 | 1,
) {
  const { label, date } = days.day(daysAgo);
  return { label, point: dailyTrends.find((d) => d.day === date) ?? null };
}

/** What a question with "most" or "least" ranks in vain: an answer has the total alone. */
export function notRankedNote(question: string): string {
  // "Did atlas or harbor have the most runs?" asks how many there are.
  const named = question.replace(/\bat (?:most|least)\b/gi, "");
  const q = /\b(?:which|what) (?:day|week)s?\b/i.test(question) ? named : named.replace(/\b(?:most|least) (?:session|run)s?\b/gi, "");
  const asked = /\b(?:most|least|highest|lowest|cheapest|priciest)\b/i.test(q)
    ? /\b(session|run|day|week)s?\b/i.exec(q.replace(/\b(?:this|last|past|per|a|in|over|for)(?: the)?(?: last| past)? (?:\d+ )?(?:day|week)s?\b/gi, ""))?.[1]
    : undefined;
  return asked === undefined ? "" : `This is the total, and does not rank the ${asked.toLowerCase()}s in it.`;
}

/** Whether a question asks how a figure moved, and not only what it is. */
export function asksForChange(question: string): boolean {
  return /\b(?:compared?|versus|vs\.?|than|more|less|higher|lower|up|down|trend|changed?|previous|prior)\b/i.test(question);
}
