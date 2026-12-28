/**
 * What the terminal and the chat say about usage that an answer leaves out. The
 * sentence itself is `usageCountedSinceText`, the one that every surface shows.
 */
import {
  usageCountedSinceText,
  type ModelRollup,
  type OverviewSnapshot,
  type UsageCountedSince,
  type WithUsageCounting,
} from "@seorak/types";

/** With its year, because the whole history can go back further than one. */
const LOCAL_TIME = {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
} as const;

/** In the zone of this computer, unless the reader has asked for another. */
export function shortLocalTime(at: string, timeZone?: string): string {
  return new Date(at).toLocaleString("en-US", { ...LOCAL_TIME, timeZone });
}

/** One sentence for each agent whose usage is missing. */
export function leftOutSentences(
  entries: readonly UsageCountedSince[] | undefined,
  timeZone?: string,
): string[] {
  return (entries ?? []).map((entry) =>
    usageCountedSinceText(entry, (at) => shortLocalTime(at, timeZone)),
  );
}

/** What is missing from the figures of the period itself. An entry without sessions is
 *  only about the period that this one is compared with. */
export function missingIn<T extends object>(answer: WithUsageCounting<T>): UsageCountedSince[] {
  return (answer.usageCountedSince ?? []).filter(({ sessions }) => sessions > 0);
}
