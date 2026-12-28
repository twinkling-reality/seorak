import type { StatCitation } from "@seorak/types";
import { missingIn } from "../../usage-counting-words.ts";
import { cite, fmtPct, plural } from "../helpers.ts";
import { leavingOut } from "../left-out.ts";
import { windowLabel } from "../periods.ts";
import type { GroundedDraft } from "../types.ts";
import type { ResolvedOverviewIntentContext } from "./types.ts";

/** Cache reuse, autonomy, exploration, and agent trees. */
export async function answerPerformance(ctx: ResolvedOverviewIntentContext): Promise<GroundedDraft | null> {
  const { q, overviewDays, overview, loaders } = ctx;
  const { sources } = loaders;
  if (!/\b(cache|context reuse|reuse|performance|autonomy|exploration|fan[- ]?out|subagent)\b/i.test(q)) {
    return null;
  }

  const ratio = overview.usage.cacheReuseRatio;
  const missing = missingIn(overview);
  const perf = overview.performance;
  const parts: string[] = [];
  const citations: StatCitation[] = [];
  if (ratio !== null) {
    parts.push(`Context cache reuse was ${fmtPct(ratio)} over ${windowLabel(overviewDays)}.`);
    citations.push(
      cite("cache-reuse", fmtPct(ratio), {
        windowDays: overviewDays,
        route: "overview",
        section: "usage",
      }),
    );
  } else {
    parts.push(`Context cache reuse is not measured${missing.length > 0 ? "" : " yet"}.`);
    citations.push(
      cite("cache-reuse", null, {
        windowDays: overviewDays,
        route: "overview",
        section: "usage",
      }),
    );
  }
  if (perf.autonomy.overall.medianActiveMinutesPerPrompt !== null) {
    parts.push(
      `Median autonomous work per prompt: ${perf.autonomy.overall.medianActiveMinutesPerPrompt.toFixed(1)} min.`,
    );
  }
  if (perf.exploration.readsPerEdit !== null) {
    parts.push(`Exploration ratio: ${perf.exploration.readsPerEdit.toFixed(1)} reads per edit.`);
  }
  if (perf.fleet.treeCount > 0) {
    parts.push(
      `Multi-agent trees observed: ${perf.fleet.treeCount} (${plural(perf.fleet.childSessions, "child session")}).`,
    );
  }
  return {
    content: parts.join(" "),
    citations,
    suggestedFollowUps: [
      "What did I spend this week?",
      "Which models cost the most?",
      "Show my Developer Model",
    ],
    groundedSources: [...sources],
    facts: {
      kind: "performance",
      cacheReuseRatio: ratio,
      medianActiveMinutesPerPrompt: perf.autonomy.overall.medianActiveMinutesPerPrompt,
      readsPerEdit: perf.exploration.readsPerEdit,
      treeCount: perf.fleet.treeCount,
    },
    ...leavingOut(missing),
  };
}
