/** What an answer has to say, and must not claim, when usage was left out of its figures. */
import { partialOf, type ProjectRollup, type UsageCountedSince, type UsagePartial } from "@seorak/types";
import { leftOutSentences, missingIn } from "../usage-counting-words.ts";
import type { AskedDays } from "./periods.ts";
import type { GroundedDraft, OverviewReading } from "./types.ts";

export interface LeftOutNote {
  entries: UsageCountedSince[];
  /** The period whose sessions the entries count, when the answer is about a shorter one. */
  countedOver?: string;
}

/** The notes of several scopes that share no session, as one. */
export function joinLeftOut(scopes: ReadonlyArray<readonly UsageCountedSince[]>): UsageCountedSince[] {
  const byAgent = new Map<string, UsageCountedSince>();
  for (const entry of scopes.flat()) {
    const known = byAgent.get(entry.agent);
    byAgent.set(entry.agent, {
      agent: entry.agent,
      since: known !== undefined && known.since > entry.since ? known.since : entry.since,
      sessions: entry.sessions + (known?.sessions ?? 0),
    });
  }
  return [...byAgent.values()];
}

/** What the figures of these projects miss. */
export function missingInProjects(projects: readonly ProjectRollup[]): UsageCountedSince[] {
  return joinLeftOut(projects.map((project) => missingIn(project)));
}

/** What is missing from one day, by its own mark. The mark names no agent, but the days of
 *  the agents have one each. */
export function missingOnDay(
  answer: OverviewReading | ProjectRollup,
  days: AskedDays,
  daysAgo: 0 | 1,
): UsageCountedSince[] {
  const { date } = days.day(daysAgo);
  const { dailyTrends, agentDaily } =
    "usage" in answer ? { ...answer.usage, ...answer.tools } : answer;
  const lacksSome = ({ day, partial }: { day: string; partial?: UsagePartial }) =>
    day === date && partial?.leftOutSince !== undefined;
  if (!dailyTrends.some(lacksSome)) return [];
  const agents = agentDaily.filter(lacksSome).map(({ agent }) => agent);
  return missingIn<object>(answer).filter(({ agent }) => agents.length === 0 || agents.includes(agent));
}

/**
 * Whether this many parts can be ranked, or given a share, by cost or tokens. Not once
 * usage was left out: one part can miss most of what it used and another nothing.
 */
export function canRankUsage(missing: readonly UsageCountedSince[], parts: number): boolean {
  return missing.length === 0 || parts < 2;
}

/** Whether a row lacks usage, so that nobody knows how much more it is. */
export function lacksUsage({ partial }: { partial?: UsagePartial }): boolean {
  return partialOf(partial).tokens;
}

/** Whether the order of these rows holds although some lack usage. Only the highest may: any
 *  other can belong above it. */
export function holdsOrder<T extends { partial?: UsagePartial }>(
  rows: readonly T[],
  measure: (row: T) => number | null,
): boolean {
  const [, ...others] = [...rows].sort((a, b) => (measure(b) ?? -1) - (measure(a) ?? -1));
  return !others.some(lacksUsage);
}

/** The part of a draft that says what it leaves out. Nothing, when nothing was. */
export function leavingOut(
  entries: UsageCountedSince[],
  countedOver?: string,
): Pick<GroundedDraft, "leftOut"> {
  if (entries.length === 0) return {};
  return { leftOut: { entries, ...(countedOver !== undefined ? { countedOver } : {}) } };
}

/** Puts the note of a draft into its words, and into the facts a model is given. */
export function sayWhatIsLeftOut({ leftOut, ...draft }: GroundedDraft, timeZone?: string): GroundedDraft {
  if (leftOut === undefined) return draft;
  const { entries, countedOver } = leftOut;
  const lead = countedOver === undefined ? "" : `In ${countedOver}: `;
  return {
    ...draft,
    content: [draft.content, ...leftOutSentences(entries, timeZone).map((text) => lead + text)].join(" "),
    facts: { ...draft.facts, usageCountedSince: entries },
  };
}

/** What the figures of these agents miss, in the whole overview or in these projects. */
export function missingForAgents(
  answers: ReadonlyArray<OverviewReading | ProjectRollup>,
  agents: readonly string[],
): UsageCountedSince[] {
  return joinLeftOut(answers.map((answer) => missingIn<object>(answer))).filter(({ agent }) =>
    agents.includes(agent),
  );
}
