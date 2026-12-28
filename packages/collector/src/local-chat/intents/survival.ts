import { asksForEachProject, cite, fmtPct, plural } from "../helpers.ts";
import { windowLabel } from "../periods.ts";
import type { GroundedDraft } from "../types.ts";
import type { ResolvedOverviewIntentContext } from "./types.ts";

/** Line survival. */
export async function answerSurvival(ctx: ResolvedOverviewIntentContext): Promise<GroundedDraft | null> {
  const { q, overviewDays, overview, loaders } = ctx;
  const { sources } = loaders;
  if (!/surviv|overwritten|changed back|still on the branch|reverted|code quality/i.test(q)) return null;
  if (asksForEachProject(q)) return null;

  const ls = overview.outcomes.lineSurvival;
  if (ls.rate === null) {
    return {
      content:
        `Line survival has not matured yet in ${windowLabel(overviewDays)}. It needs checked commits after the maturation window before reporting a rate.`,
      citations: [
        cite("line-survival", null, {
          windowDays: overviewDays,
          route: "overview",
          section: "outcomes",
        }),
      ],
      suggestedFollowUps: ["What is my ship rate?", "How is my verification hygiene?"],
      groundedSources: [...sources],
      facts: { kind: "survival", rate: null },
    };
  }
  return {
    content: `Line survival is ${fmtPct(ls.rate)} over ${windowLabel(overviewDays)}: ${ls.linesSurviving} of ${ls.linesAuthored} authored lines remain on the branch across ${plural(ls.sessionsRated, "matured session")}.`,
    citations: [
      cite("line-survival", fmtPct(ls.rate), {
        windowDays: overviewDays,
        route: "overview",
        section: "outcomes",
      }),
    ],
    suggestedFollowUps: [
      "What is my ship rate?",
      "How is my verification hygiene?",
      "Show my Developer Model",
    ],
    groundedSources: [...sources],
    facts: {
      kind: "survival",
      rate: ls.rate,
      linesSurviving: ls.linesSurviving,
      linesAuthored: ls.linesAuthored,
    },
  };
}
