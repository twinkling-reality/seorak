/**
 * What the record says about commits, waits and failed checks, each as one sentence.
 * `seorak --days` and the chat both use it. Null where the period measured nothing.
 */
import {
  SESSION_MAX_CONTINUOUS_GAP_MS,
  type HumanWaitStat,
  type LandingCostLeg,
  type PrivatePeriodPerformance,
} from "@seorak/types";
import { fmtDuration, fmtUsd, plural } from "./helpers.ts";

const duration = (ms: number): string => fmtDuration(ms / 1_000);

/** The cost of a single run or loop, which can be less than a cent. */
export const smallUsd = (usd: number): string => (usd > 0 && usd < 0.005 ? "under $0.01" : fmtUsd(usd));

/** Waits and loops are counted over all of a session, whose start can be earlier. */
const WHOLE_SESSIONS = "whole sessions active in the period";

export function landingText({ landing }: PrivatePeriodPerformance): string | null {
  const { landed, notLanded, undetermined, costPerLandedRun } = landing;
  const measured = landed.runs + notLanded.runs;
  if (measured === 0) return null;
  const median = ({ medianCostUsd, runs, pricedRuns }: LandingCostLeg, which: string): string[] =>
    medianCostUsd === null
      ? []
      : [`${smallUsd(medianCostUsd)} ${which}${pricedRuns < runs ? ` (${pricedRuns} priced runs)` : ""}`];
  const medians = [
    ...median(landed, "with one"),
    ...median(notLanded, "without"),
  ];
  return [
    `A commit landed during ${landed.runs} of ${plural(measured, "run")}`,
    ...(undetermined.runs > 0 ? [`, and ${undetermined.runs} more could not be measured`] : []),
    ".",
    ...(medians.length > 0 ? [` Estimated median cost of a run: ${medians.join(", ")}.`] : []),
    ...(costPerLandedRun === null
      ? []
      : [` All measured runs together cost an estimated ${smallUsd(costPerLandedRun)} for each run with a commit.`]),
  ].join("");
}

function waitText(wait: HumanWaitStat | null, singular: string, pluralForm: string): string[] {
  if (wait === null || wait.count === 0) return [];
  const median = wait.medianMs === null ? "" : `, median ${duration(wait.medianMs)}`;
  return [`${plural(wait.count, singular, pluralForm)} (${duration(wait.totalMs)} in all${median})`];
}

export function waitsText({ waits }: PrivatePeriodPerformance): string | null {
  const { approval, idlePrompt, turnEnd } = waits;
  const parts = [
    ...waitText(approval, "approval", "approvals"),
    ...waitText(idlePrompt, "prompt after an idle notice", "prompts after an idle notice"),
    ...waitText(turnEnd, "prompt before any notice", "prompts before any notice"),
  ];
  const overLimit = [approval, idlePrompt, turnEnd].reduce(
    (sum, wait) => sum + (wait?.overLimit ?? 0),
    0,
  );
  if (parts.length === 0 && overLimit === 0) return null;
  const limit = duration(SESSION_MAX_CONTINUOUS_GAP_MS);
  return [
    ...(parts.length > 0 ? [`Waited for you: ${parts.join(", ")}, in ${plural(waits.sessionsObserved, "session")} that ${waits.sessionsObserved === 1 ? "reports" : "report"} waits (${WHOLE_SESSIONS}).`] : []),
    ...(overLimit > 0 ? [`${plural(overLimit, "wait")} over ${limit} left out.`] : []),
  ].join(" ");
}

export function recoveryText({ recovery }: PrivatePeriodPerformance): string | null {
  if (recovery === null || recovery.loops + recovery.unresolved === 0) return null;
  const { loops, unresolved, passedWithoutEdit, medianActiveMsToGreen, medianCallsToGreen, medianCostUsd } =
    recovery;
  const medians = [
    ...(medianActiveMsToGreen === null ? [] : [`${duration(medianActiveMsToGreen)} of work`]),
    ...(medianCallsToGreen === null ? [] : [plural(medianCallsToGreen, "call")]),
    ...(medianCostUsd === null ? [] : [smallUsd(medianCostUsd)]),
  ];
  return [
    `After a failed check, the same kind passed again ${loops} of ${plural(loops + unresolved, "time")}`,
    ...(passedWithoutEdit > 0 ? [`, ${passedWithoutEdit} without an edit tool`] : []),
    ` (${WHOLE_SESSIONS}).`,
    ...(medians.length > 0 ? [` Median way back: ${medians.join(", ")}.`] : []),
  ].join("");
}
