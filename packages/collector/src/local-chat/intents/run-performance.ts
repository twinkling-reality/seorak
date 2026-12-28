import {
  PERFORMANCE_SAMPLE_FLOOR,
  type LandingCostLeg,
  type PrivatePeriodPerformance,
  type StatCitation,
} from "@seorak/types";
import { periodPerformance } from "../../local-projection/period-performance.ts";
import { missingIn } from "../../usage-counting-words.ts";
import { cite, plural } from "../helpers.ts";
import { leavingOut } from "../left-out.ts";
import { windowLabel } from "../periods.ts";
import { landingText, recoveryText, smallUsd, waitsText } from "../run-performance-text.ts";
import type { GroundedDraft } from "../types.ts";
import type { ResolvedOverviewIntentContext } from "./types.ts";

interface Topic {
  kind: string;
  asks: (q: string) => boolean;
  label: string;
  /** The number behind the text, for the citation. */
  value: (performance: PrivatePeriodPerformance) => string;
  text: (performance: PrivatePeriodPerformance) => string | null;
  empty: string;
  /** What the question names and the text leaves out. */
  missing?: (performance: PrivatePeriodPerformance, q: string, usageIsLeftOut: boolean) => string | null;
  /** Whether left-out usage can be why a run or a loop in the text has no cost. */
  lacksCost?: (performance: PrivatePeriodPerformance) => boolean;
  facts: (performance: PrivatePeriodPerformance) => Record<string, unknown>;
}

/** Why these runs have no median cost. A price is not the reason when usage was left out. */
function noMedian(
  { runs, pricedRuns, costUsd, medianCostUsd }: LandingCostLeg,
  which: string,
  usageIsLeftOut: boolean,
): string[] {
  if (runs === 0 || medianCostUsd !== null) return [];
  if (costUsd === null) {
    return [usageIsLeftOut ? `The cost of a run ${which} is not measured.` : `No run ${which} has a price.`];
  }
  return [
    `The ${plural(pricedRuns, "priced run")} ${which} cost an estimated ${smallUsd(costUsd)} in all. A median needs ${PERFORMANCE_SAMPLE_FLOOR}.`,
  ];
}

const TOPICS: readonly Topic[] = [
  {
    kind: "landing_cost",
    asks: (q) =>
      /\b(per|with|without|with no|for each) (a |landed )?commit\b|\bruns? (that land(ed)?|(with|without) commits)\b/i.test(q) &&
      /\b(costs?|spen[dt]|expensive|cheap|cheaper|price)\b/i.test(q),
    label: "Cost of runs with a commit",
    value: ({ landing }) => `${landing.landed.runs} of ${landing.landed.runs + landing.notLanded.runs} runs`,
    text: landingText,
    empty: "No run with a measured commit count",
    missing: ({ landing: { landed, notLanded } }, q, usageIsLeftOut) => {
      if (usageIsLeftOut && landed.medianCostUsd === null && notLanded.medianCostUsd === null) {
        return "The median cost of a run is not measured.";
      }
      const without = /\bwith(?:out| no)\b/i.test(q);
      return [
        ...(!without || /\bwith\b(?! no\b)|\bland(?:s|ed)?\b/i.test(q) ? noMedian(landed, "with a commit", usageIsLeftOut) : []),
        ...(without ? noMedian(notLanded, "without a commit", usageIsLeftOut) : []),
      ].join(" ");
    },
    lacksCost: ({ landing: { landed, notLanded } }) =>
      landed.pricedRuns + notLanded.pricedRuns < landed.runs + notLanded.runs,
    facts: ({ landing }) => ({ landing }),
  },
  {
    kind: "human_waits",
    asks: (q) =>
      /\b(approval|permission) waits?\b/i.test(q) ||
      (/\bhow (long|much|often)\b.*\bwait(s|ed|ing)?\b.*\b(me|approvals?|permissions?)\b/i.test(q) &&
        !/\b(am|was|did|do|have) I\b|\bI (wait|waited|am|was)\b|\bcosts?\b/i.test(q)),
    label: "Waits for you",
    value: ({ waits: { approval, idlePrompt, turnEnd } }) =>
      plural([approval, idlePrompt, turnEnd].reduce((sum, wait) => sum + (wait?.count ?? 0), 0), "wait"),
    text: waitsText,
    empty: "No measured wait for you",
    missing: ({ waits: { approval } }, q) => {
      if (!/\b(approvals?|permissions?)\b/i.test(q)) return null;
      if (approval === null) return "No session in it reports when it waits for approval.";
      return approval.count + approval.overLimit === 0 ? "No wait for approval was measured." : null;
    },
    facts: ({ waits }) => ({ waits }),
  },
  {
    kind: "check_recovery",
    asks: (q) =>
      /\bback to (green|passing)\b/i.test(q) ||
      (/\bfail(ed|ing) (checks?|tests?|builds?)\b/i.test(q) && /\bfix(ed|ing)?\b|\bpass(es|ed)\b|\bpass again\b/i.test(q)),
    label: "Failed checks that passed again",
    value: ({ recovery }) =>
      `${recovery?.loops ?? 0} of ${(recovery?.loops ?? 0) + (recovery?.unresolved ?? 0)} passed again`,
    text: recoveryText,
    empty: "No failed check with a measured result",
    missing: ({ recovery }, q) =>
      recovery !== null && recovery.loops < PERFORMANCE_SAMPLE_FLOOR && /\bhow (?:long|much|many calls)\b|\bmedian\b|\btypical/i.test(q)
        ? `A median needs ${PERFORMANCE_SAMPLE_FLOOR} failed checks that passed again.`
        : null,
    lacksCost: ({ recovery }) => recovery !== null && recovery.pricedLoops < recovery.loops,
    facts: ({ recovery }) => ({ recovery }),
  },
];

/** Asks for a part of the runs, or for something else altogether. */
const ASKS_FOR_LESS =
  /\b(this|the|my) (project|repo|repository)\b|\b(by|per|each|every|between|across) (my )?(agent|project|repo)|\b(which|who|models?|tools?|cache|recap|summary|total,? and|stuck|loops?|ship rate|survival|unverified)\b/i;

/** "Fix the failing test" and "is main back to green" are about now, not about a period. */
const IS_ORDER_OR_STATE = /^(please |now )?(fix|make|get|is|are)\b/i;

/** What to say beside another answer to a question on one of these stats. */
export function runPerformanceNote(q: string): string {
  const label = IS_ORDER_OR_STATE.test(q) ? undefined : TOPICS.find(({ asks }) => asks(q))?.label;
  return label === undefined
    ? ""
    : `${label}: Seorak keeps no figure by agent, project or model, only one for all of them together.`;
}

/** Runs with a commit, waits for the person, and failed checks. The numbers exist for
 *  all projects and agents together, so a question about one of them is left to others. */
export async function answerRunPerformance(ctx: ResolvedOverviewIntentContext): Promise<GroundedDraft | null> {
  const { q, overviewDays, overview, loaders, askedProjects, mentionedAgents } = ctx;
  if (askedProjects.length > 0 || mentionedAgents.length > 0) return null;
  if (ASKS_FOR_LESS.test(q) || IS_ORDER_OR_STATE.test(q)) return null;
  const topic = TOPICS.find(({ asks }) => asks(q));
  if (topic === undefined) return null;

  const performance = periodPerformance(overview.performance);
  const text = topic.text(performance);
  const leftOut = text !== null && topic.lacksCost?.(performance) ? missingIn(overview) : [];
  const scope = `${windowLabel(overviewDays)}, across all projects and agents`;
  const citation: StatCitation = cite(topic.kind, text === null ? null : topic.value(performance), {
    label: topic.label,
    windowDays: overviewDays,
    route: "overview",
    section: "performance",
  });
  return {
    content:
      text === null
        ? `${topic.empty} over ${scope}.`
        : [text, `Period: ${scope}.`, topic.missing?.(performance, q, leftOut.length > 0) ?? ""].join(" ").trim(),
    citations: [citation],
    suggestedFollowUps: [
      "What did runs that landed a commit cost?",
      "How long do my agents wait for approval?",
      "How long does it take to get back to green?",
    ],
    groundedSources: [...loaders.sources],
    facts: { kind: topic.kind, ...topic.facts(performance) },
    ...leavingOut(leftOut),
  };
}
