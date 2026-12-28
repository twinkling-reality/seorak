import { ABANDONED_THRESHOLD_MS, partialField, type StatCitation } from "@seorak/types";
import { missingIn } from "../../usage-counting-words.ts";
import { byWork, cite, fmtPct, fmtUsd, partialCostNote, partialDayNote, partialNote, plural, topProject, unmeasuredNote } from "../helpers.ts";
import { leavingOut, missingOnDay } from "../left-out.ts";
import { dailyPoint, windowLabel } from "../periods.ts";
import type { GroundedDraft } from "../types.ts";
import type { ResolvedOverviewIntentContext } from "./types.ts";

/**
 * A recap of the period, and what is live now. Both are read at one instant: a session
 * that is answered before a second read would be ended in one sentence and running in the
 * next.
 */
export async function answerSummary(ctx: ResolvedOverviewIntentContext): Promise<GroundedDraft | null> {
  const { q, windowDays, daysAgo, overviewDays, days, overview, loaders } = ctx;
  const { sources } = loaders;
  if (
    !/\b(summary|summari[sz]e|recap|digest|overview|status|how am i|how did|session|sessions|runs|activity|how many|how much)\b/i.test(
      q,
    )
  ) {
    return null;
  }

  const { running, waiting, waitingText } = byWork(loaders.liveBoardIn(overview));
  const now = `${plural(running.length, "session")} running right now.${waitingText}`;
  const live = cite("live-sessions", `${running.length} live`, { route: "overview" });
  if (windowDays === 1) {
    const { label, point } = dailyPoint(overview, days, daysAgo);
    // A day on which nothing ran is not in the record at all.
    const sessions = point?.sessions ?? null;
    const costUsd = point?.costUsd ?? null;
    const missing = point === null ? [] : missingOnDay(overview, days, daysAgo);
    return {
      content: `${label[0]!.toUpperCase()}${label.slice(1)}: ${sessions !== null ? `${plural(sessions, "session")} started` : "no sessions recorded"}${costUsd !== null ? `, estimated spend ${fmtUsd(costUsd)}${partialCostNote(point!)}` : missing.length > 0 ? ", spend not measured" : point !== null ? `, no measured cost${unmeasuredNote(point)}` : ""}.${costUsd !== null ? partialDayNote(overview, overviewDays) : ""} ${now}`,
      citations: [
        cite("sessions", sessions !== null ? String(sessions) : null, { windowDays: 1, route: "overview", section: "usage" }),
        cite("cost", costUsd !== null ? fmtUsd(costUsd) : null, {
          windowDays: 1,
          route: "overview",
          section: "usage:cost",
        }),
        live,
      ],
      suggestedFollowUps: ["Give me a 7d recap", "What is running right now?"],
      groundedSources: [...sources],
      facts: { kind: "summary", rangeDays: 1, day: label, sessions, runningCount: running.length, costUsd, ...partialField(point?.partial) },
      ...leavingOut(missing, windowLabel(overviewDays)),
    };
  }
  const totalSessions = overview.usage.totals.sessions;
  // `endedCount` has every session that measured something and fell silent 30 minutes
  // ago, also one that waits for the developer, which this answer names as waiting.
  const silentSince = Date.parse(overview.generatedAt) - ABANDONED_THRESHOLD_MS;
  const waitingEnded = waiting.filter(
    (s) => s.toolCallCount > 0 && Date.parse(s.lastEventAt) <= silentSince,
  ).length;
  const totalUsd = overview.usage.cost.totalUsd;
  const missing = missingIn(overview);
  const shipRate = overview.outcomes.shipRate;
  const survivalRate = overview.outcomes.lineSurvival.rate;

  const parts = [
    `Over ${windowLabel(overviewDays)}: ${plural(totalSessions, "session")} (${overview.outcomes.endedCount - waitingEnded} ended, ${overview.outcomes.activeCount + waitingEnded} not ended)`,
  ];
  if (totalUsd !== null) parts[0] += `, estimated spend ${fmtUsd(totalUsd)}${partialNote(overview)}`;
  else if (missing.length > 0) parts[0] += ", spend not measured";
  if (shipRate !== null) parts[0] += `, ship rate ${fmtPct(shipRate)}`;
  if (survivalRate !== null) parts[0] += `, line survival ${fmtPct(survivalRate)}`;
  parts[0] += `. ${now}`;

  const { top: topProj, archivedNote } = topProject(overview.usage.projects, (p) => p.sessions);
  if (topProj) {
    parts.push(`Most active project: ${topProj.project} (${plural(topProj.sessions, "session")}).`, ...archivedNote);
  }
  const citations: StatCitation[] = [
    cite("sessions", String(totalSessions), { windowDays: overviewDays, route: "replay" }),
    cite("cost", totalUsd !== null ? fmtUsd(totalUsd) : null, {
      windowDays: overviewDays,
      route: "overview",
      section: "usage:cost",
    }),
    cite("ship-rate", shipRate !== null ? fmtPct(shipRate) : null, {
      windowDays: overviewDays,
      route: "overview",
      section: "outcomes",
    }),
    live,
  ];
  return {
    content: parts.join(" "),
    citations,
    suggestedFollowUps: [
      "Compare this week vs last week",
      "Which models cost the most?",
      "How much quota headroom do my accounts have?",
    ],
    groundedSources: [...sources],
    facts: {
      kind: "summary",
      rangeDays: overviewDays,
      sessions: totalSessions,
      runningCount: running.length,
      costUsd: totalUsd,
      ...partialField(overview.usage.partial),
      shipRate,
      survivalRate,
    },
    ...leavingOut(missing),
  };
}
