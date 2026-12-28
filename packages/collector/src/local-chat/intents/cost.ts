import { partialField, type StatCitation } from "@seorak/types";
import { missingIn } from "../../usage-counting-words.ts";
import {
  andMore,
  asksForEachProject,
  atLeast,
  cite,
  fmtTokens,
  fmtUsd,
  noCostNote,
  partialCostNote,
  partialDayNote,
  partialListNote,
  partialNote,
  plural,
  projectCosts,
  topProject,
  unmeasuredNote,
} from "../helpers.ts";
import { canRankUsage, lacksUsage, leavingOut, missingOnDay } from "../left-out.ts";
import { asksForChange, dailyPoint, notRankedNote, windowLabel } from "../periods.ts";
import type { GroundedDraft } from "../types.ts";
import type { ResolvedOverviewIntentContext } from "./types.ts";

/** Spend, budget, and tokens. */
export async function answerCost(ctx: ResolvedOverviewIntentContext): Promise<GroundedDraft | null> {
  const { q, windowDays, daysAgo, overviewDays, days, overview, loaders } = ctx;
  const { sources } = loaders;
  if (!/\b(costs?|spen[dt]|spending|paid|price|bill|dollar|usd|budget|token|tokens|expensive)\b|\$/i.test(q)) return null;
  if (asksForEachProject(q)) return null;

  const citations: StatCitation[] = [];
  const missing = missingIn(overview);
  const notRanked = notRankedNote(q);
  if (windowDays === 1) {
    const { label, point } = dailyPoint(overview, days, daysAgo);
    const missingThatDay = point === null ? [] : missingOnDay(overview, days, daysAgo);
    if (!point || point.costUsd === null) {
      return {
        content:
          missingThatDay.length > 0
            ? `Spend ${label} is not measured.`
            : `No measured spend recorded ${label}${daysAgo === 0 ? " yet" : ""}${unmeasuredNote(point ?? {})}.${point?.tokensTotal && point.partial?.unpricedTokens !== undefined ? ` The ${fmtTokens(point.tokensTotal)} tokens recorded have no price.` : ""} Cost fills in once priced sessions report token usage.`,
        citations: [
          cite("cost", null, { windowDays: 1, route: "overview", section: "usage:cost" }),
        ],
        suggestedFollowUps: [
          "What did I spend in the last 7 days?",
          "Which models cost the most?",
        ],
        groundedSources: [...sources],
        facts: { kind: "cost_today", day: label, costUsd: null, ...partialField(point?.partial) },
        ...leavingOut(missingThatDay, windowLabel(overviewDays)),
      };
    }
    const tokenNote =
      typeof point.tokensTotal === "number" && point.tokensTotal > 0
        ? ` (${atLeast(point.partial)}${fmtTokens(point.tokensTotal)} tokens)`
        : "";
    return {
      content: `Estimated spend ${label} is ${fmtUsd(point.costUsd)}${partialCostNote(point)} with ${plural(point.sessions, "session")} started${tokenNote}. This is a token-derived estimate at list prices, not a bill.${partialDayNote(overview, overviewDays)}${notRanked && ` ${notRanked}`}`,
      citations: [
        cite("cost", fmtUsd(point.costUsd), {
          windowDays: 1,
          route: "overview",
          section: "usage:cost",
        }),
        cite("sessions", String(point.sessions), {
          windowDays: 1,
          route: "overview",
          section: "usage",
        }),
      ],
      suggestedFollowUps: [
        "What did I spend in the last 7 days?",
        "Which projects drove spend?",
        "How much quota headroom do my accounts have?",
      ],
      groundedSources: [...sources],
      facts: {
        kind: "cost_today",
        day: label,
        costUsd: point.costUsd,
        ...partialField(point.partial),
        sessions: point.sessions,
        tokensTotal: point.tokensTotal ?? null,
      },
      ...leavingOut(missingThatDay, windowLabel(overviewDays)),
    };
  }

  // The total does not answer for the highest day in it, or for a budget.
  const notAnswered = [
    ...(notRanked === "" ? [] : [notRanked]),
    ...(/\b(?:budget|cap|limit)\b/i.test(q) ? ["It is not set against a budget."] : []),
  ];
  const { totalUsd, sessionsWithCost, delta } = overview.usage.cost;
  // An entry without sessions says why the total is not set against the period before.
  const leftOut = leavingOut(overview.usageCountedSince ?? []);
  const tokens = overview.usage.dailyTrends.reduce((sum, d) => sum + (d.tokensTotal ?? 0), 0);
  const tokenNote =
    /\btokens?\b/i.test(q) && tokens > 0
      ? `${atLeast(overview.usage.partial)}${fmtTokens(tokens)} input and output tokens over ${windowLabel(overviewDays)}. `
      : "";
  if (totalUsd === null) {
    const unmeasured = /\btokens?\b/i.test(q) && tokens === 0 ? "Tokens and cost are" : "Cost is";
    return {
      content:
        missing.length > 0
          ? `${tokenNote}${unmeasured} not measured in ${windowLabel(overviewDays)}.${overview.usage.partial?.unpricedTokens !== undefined ? " The model usage that counts has no price." : ""}`
          : `${tokenNote}No measured cost in ${windowLabel(overviewDays)}${unmeasuredNote({ partial: overview.usage.partial, models: overview.tools.byModel })}. Cost fills in once sessions report priced token usage.`,
      citations: [
        cite("cost", null, { windowDays: overviewDays, route: "overview", section: "usage:cost" }),
      ],
      suggestedFollowUps: ["How many sessions did I run?", "Which agents did I use?"],
      groundedSources: [...sources],
      facts: { kind: "cost", totalUsd: null, ...partialField(overview.usage.partial), rangeDays: overviewDays },
      ...leftOut,
    };
  }
  const parts = [
    `${tokenNote}Estimated spend over ${windowLabel(overviewDays)} is ${fmtUsd(totalUsd)} across ${plural(sessionsWithCost, "priced session")}${partialNote(overview)}. That is derived from token counts at list prices, not a bill.`,
  ];
  if (delta && delta.previous !== null) {
    const dir =
      delta.current > delta.previous
        ? "up from"
        : delta.current < delta.previous
          ? "down from"
          : "level with";
    const before = `${fmtUsd(delta.previous)}${partialCostNote({ partial: delta.previousPartial })} in the prior ${overviewDays} days.`;
    const isWhole = delta.previousPartial === undefined && partialNote(overview) === "";
    // A part of a sum beside another sum is no measure of a rise or a fall.
    parts.push(isWhole ? `That is ${dir} ${before}` : `That compares with ${before}`);
  } else if (asksForChange(q)) {
    const gap = await loaders.getPriorGap(overviewDays);
    if (gap !== null) parts.push(gap);
    else if (overview.usageCountedSince === undefined) parts.push("There is no figure here for the period before that.");
  }
  const { projects } = overview.usage;
  const worked = projects.filter((p) => p.sessions > 0);
  // A share needs every part of the total.
  const canRank = canRankUsage(missing, worked.length) && (worked.length < 2 || !worked.some(lacksUsage));
  const { top: topProj, archivedNote } = topProject(projects, (p) => p.costUsd ?? 0);
  const bySessions = projects
    .filter((p) => !p.archived && p.sessions > 0)
    .sort((a, b) => b.sessions - a.sessions);
  if (!canRank) {
    if (bySessions.length > 0) {
      const list = bySessions.slice(0, 4).map((p) => {
        const cost =
          p.costUsd !== null
            ? `est. ${fmtUsd(p.costUsd)}`
            : noCostNote(p.partial, missingIn(p).length > 0);
        return `${p.project} (${plural(p.sessions, "session")}, ${cost})`;
      });
      parts.push(
        `By project, most sessions first: ${list.join(", ")}${andMore(bySessions, list.length)}.${partialListNote(projectCosts(bySessions.slice(0, 4)))}`,
      );
    }
    const archived = projects.filter((p) => p.archived && p.sessions > 0).length;
    if (archived > 0) {
      parts.push(
        `${plural(archived, "archived project")} ${archived === 1 ? "is" : "are"} counted in the total too.`,
      );
    }
  }
  if (canRank && topProj && topProj.costUsd !== null && totalUsd > 0) {
    const share = Math.round((topProj.costUsd / totalUsd) * 100);
    parts.push(`Largest project share: ${topProj.project} at ${fmtUsd(topProj.costUsd)} (${share}%).${partialListNote(projectCosts([topProj]))}`, ...archivedNote);
    citations.push(
      cite("cost", fmtUsd(totalUsd), {
        windowDays: overviewDays,
        route: "overview",
        section: "usage:cost",
      }),
      cite("projects", `${fmtUsd(topProj.costUsd)} (${share}%)`, {
        label: topProj.project,
        windowDays: overviewDays,
        route: "project",
        repoId: topProj.repoId,
      }),
    );
  } else {
    citations.push(
      cite("cost", fmtUsd(totalUsd), {
        windowDays: overviewDays,
        route: "overview",
        section: "usage:cost",
      }),
    );
  }
  return {
    content: [...parts, ...notAnswered].join(" "),
    citations,
    suggestedFollowUps: [
      "Which models cost the most?",
      "What is my context cache reuse?",
      "How much did I spend over 30d?",
    ],
    groundedSources: [...sources],
    facts: {
      kind: "cost",
      totalUsd,
      ...partialField(overview.usage.partial),
      sessionsWithCost,
      rangeDays: overviewDays,
      ...(canRank
        ? { topProject: topProj?.project ?? null }
        : {
            projects: bySessions
              .slice(0, 4)
              .map(({ project, sessions, costUsd, partial }) => ({ project, sessions, costUsd, ...partialField(partial) })),
          }),
    },
    ...leftOut,
  };
}
