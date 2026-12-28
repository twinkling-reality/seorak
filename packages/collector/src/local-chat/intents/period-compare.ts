import type { StatCitation } from "@seorak/types";
import { missingIn } from "../../usage-counting-words.ts";
import { cite, fmtPct, fmtUsd, partialCostNote, partialDayNote, partialNote, plural, tokenPhrase, unmeasuredNote } from "../helpers.ts";
import { leavingOut, missingOnDay } from "../left-out.ts";
import { MODEL_FAMILY } from "../names.ts";
import { dailyPoint, namesBothDays, windowLabel } from "../periods.ts";
import type { GroundedDraft } from "../types.ts";
import type { ResolvedOverviewIntentContext } from "./types.ts";

/** This period against the one before it. */
export async function answerPeriodCompare(ctx: ResolvedOverviewIntentContext): Promise<GroundedDraft | null> {
  const { q, days: askedDays, overviewDays, overview, askedProjects, mentionedAgents, loaders } = ctx;
  const { sources } = loaders;
  const namesPeriod = /\b(last week|previous|prior|delta|trend|change|up or down)\b/i.test(q);
  // "Compare my agents" sets them side by side. Naming a past period too asks about time.
  const comparesPeriods =
    /\b(compare|versus|vs\.?|more than|less than)\b/i.test(q) &&
    (/\blast (month|quarter)\b/i.test(q) ||
      !/\b(agents|models|tools|projects|repos|repositories)\b/i.test(q));
  if (!(namesPeriod || comparesPeriods || namesBothDays(q)) || mentionedAgents.length > 0) return null;
  // The totals of every project would not answer for the one, or the model, that the question names.
  if (askedProjects.length > 0 || MODEL_FAMILY.test(q)) return null;

  if (namesBothDays(q)) {
    const days = ([0, 1] as const).map((ago) => {
      const { label, point } = dailyPoint(overview, askedDays, ago);
      return { label, point, missing: point === null ? [] : missingOnDay(overview, askedDays, ago) };
    });
    return {
      content: days
        .map(({ label, point, missing }) => {
          const costUsd = point?.costUsd ?? null;
          return `${label[0]!.toUpperCase()}${label.slice(1)}: ${costUsd !== null ? `estimated spend ${fmtUsd(costUsd)}${partialCostNote(point!)}` : missing.length > 0 ? "spend not measured" : `no measured spend${unmeasuredNote(point ?? {})}`}, ${point ? `${plural(point.sessions, "session")} started${tokenPhrase(q, point.tokensTotal ?? 0, missing.length > 0, point.partial)}` : "no sessions recorded"}.`;
        })
        .join(" ") + (/\bship/i.test(q) ? " Ship rate is not kept by the day." : "") +
        (days.some(({ point }) => typeof point?.costUsd === "number") ? partialDayNote(overview, overviewDays) : ""),
      citations: days.map(({ label, point }) =>
        cite("cost", typeof point?.costUsd === "number" ? fmtUsd(point.costUsd) : null, {
          label,
          windowDays: 1,
          route: "overview",
          section: "usage:cost",
        }),
      ),
      suggestedFollowUps: ["Compare this week vs last week", "Which projects drove spend?"],
      groundedSources: [...sources],
      facts: { kind: "period_compare", rangeDays: 1, days: days.map(({ point }) => point) },
      ...leavingOut(
        // What can be missing from today can be missing from yesterday too.
        days[1]!.missing.length > 0 ? days[1]!.missing : days[0]!.missing,
        windowLabel(overviewDays),
      ),
    };
  }

  const leftOut = overview.usageCountedSince ?? [];
  const costDelta = overview.usage.cost.delta;
  const sessDelta = overview.usage.totals.sessionsDelta;
  const gap = await loaders.getPriorGap(overviewDays);
  const parts: string[] = [];
  const citations: StatCitation[] = [];

  if (costDelta && costDelta.previous !== null && overview.usage.cost.totalUsd !== null) {
    const diff = costDelta.current - costDelta.previous;
    const before = partialCostNote({ partial: costDelta.previousPartial });
    // A part of a sum set beside another sum is no measure of a rise or a fall.
    const pct =
      costDelta.previous > 0 && before === "" && partialNote(overview) === ""
        ? ` (${diff >= 0 ? "+" : ""}${Math.round((diff / costDelta.previous) * 100)}%)`
        : "";
    parts.push(
      `Estimated spend over the last ${overviewDays} days is ${fmtUsd(costDelta.current)}${partialNote(overview)}, compared to ${fmtUsd(costDelta.previous)}${before} in the prior ${overviewDays} days${pct}.`,
    );
    citations.push(
      cite("cost", fmtUsd(costDelta.current), { windowDays: overviewDays, route: "compare" }),
    );
  } else if (overview.usage.cost.totalUsd !== null) {
    parts.push(
      `Estimated spend over the last ${overviewDays} days is ${fmtUsd(overview.usage.cost.totalUsd)}${partialNote(overview)}.${gap !== null || leftOut.length > 0 ? "" : " There is no figure here for the period before that."}`,
    );
    citations.push(
      cite("cost", fmtUsd(overview.usage.cost.totalUsd), {
        windowDays: overviewDays,
        route: "compare",
      }),
    );
  } else {
    parts.push(
      missingIn(overview).length > 0
        ? `Cost is not measured in the last ${overviewDays} days.`
        : `No measured cost in the last ${overviewDays} days${unmeasuredNote({ partial: overview.usage.partial, models: overview.tools.byModel })}.`,
    );
    citations.push(cite("cost", null, { windowDays: overviewDays, route: "compare" }));
  }

  if (/\b(?:7 ?d|7 days?|weeks?)\b/i.test(q) && /\b(?:30 ?d|30 days?|months?)\b/i.test(q)) {
    parts.push("The periods you name differ in length, so this sets the longer one beside the one before it.");
  }
  if (sessDelta && sessDelta.previous !== null) {
    parts.push(`Sessions moved from ${sessDelta.previous} to ${sessDelta.current}.`);
    citations.push(
      cite("sessions", `${sessDelta.current} vs ${sessDelta.previous}`, {
        windowDays: overviewDays,
        route: "compare",
      }),
    );
  } else if (gap !== null && sessDelta) {
    parts.push(`${plural(sessDelta.current, "session")} started.`);
    citations.push(cite("sessions", String(sessDelta.current), { windowDays: overviewDays, route: "compare" }));
  }
  if (gap !== null) parts.push(gap);
  if (overview.outcomes.shipRate !== null) {
    parts.push(`Ship rate is ${fmtPct(overview.outcomes.shipRate)}.`);
    citations.push(
      cite("ship-rate", fmtPct(overview.outcomes.shipRate), {
        windowDays: overviewDays,
        route: "overview",
        section: "outcomes",
      }),
    );
  }
  return {
    content: parts.join(" "),
    citations,
    suggestedFollowUps: [
      "Which projects drove spend?",
      "How is my line survival?",
      "Compare my agents",
    ],
    groundedSources: [...sources],
    facts: { kind: "period_compare", rangeDays: overviewDays, costDelta, sessDelta },
    ...leavingOut(leftOut),
  };
}
