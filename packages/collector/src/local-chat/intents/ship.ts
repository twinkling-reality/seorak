import { asksForEachProject, cite, fmtPct, plural } from "../helpers.ts";
import { windowLabel } from "../periods.ts";
import type { GroundedDraft } from "../types.ts";
import type { ResolvedOverviewIntentContext } from "./types.ts";

/** Ship rate, outcomes, and commits. */
export async function answerShip(ctx: ResolvedOverviewIntentContext): Promise<GroundedDraft | null> {
  const { q, overviewDays, overview, loaders } = ctx;
  const { sources } = loaders;
  if (!/\b(ship|ships|shipped|shipping|commit|commits|landed|outcome|outcomes)\b/i.test(q)) return null;
  if (asksForEachProject(q)) return null;

  const rate = overview.outcomes.shipRate;
  if (rate === null) {
    return {
      content: `Not enough ended sessions with commit attribution to measure ship rate in ${windowLabel(overviewDays)} yet.`,
      citations: [
        cite("ship-rate", null, { windowDays: overviewDays, route: "overview", section: "outcomes" }),
      ],
      suggestedFollowUps: ["How many sessions did I run?", "How is my line survival?"],
      groundedSources: [...sources],
      facts: { kind: "ship", shipRate: null },
    };
  }
  return {
    content: `Ship rate is ${fmtPct(rate)} over ${windowLabel(overviewDays)} (${plural(overview.outcomes.endedCount, "ended session")}). That counts only ended sessions where Seorak could observe whether a commit landed.`,
    citations: [
      cite("ship-rate", fmtPct(rate), {
        windowDays: overviewDays,
        route: "overview",
        section: "outcomes",
      }),
      cite("sessions", String(overview.outcomes.endedCount), {
        label: "Ended Runs",
        windowDays: overviewDays,
        route: "replay",
      }),
    ],
    suggestedFollowUps: [
      "How is my line survival?",
      "When do my sessions ship best?",
      "Am I getting stuck in retry loops?",
    ],
    groundedSources: [...sources],
    facts: { kind: "ship", shipRate: rate, endedCount: overview.outcomes.endedCount },
  };
}
