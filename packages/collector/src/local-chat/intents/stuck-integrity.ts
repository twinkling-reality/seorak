import { cite, fmtPct, plural } from "../helpers.ts";
import { windowLabel } from "../periods.ts";
import type { GroundedDraft } from "../types.ts";
import type { ResolvedOverviewIntentContext } from "./types.ts";

/** Stuck runs, retry loops, and verification receipts. */
export async function answerStuckIntegrity(
  ctx: ResolvedOverviewIntentContext,
): Promise<GroundedDraft | null> {
  const { q, overviewDays, overview, loaders } = ctx;
  const { sources } = loaders;
  if (!/\b(stuck|loop|retr(y|ies|ied)|spinning|one[- ]?shot|(?:un)?verif\w*|integrity|collision|hygiene)\b/i.test(q)) {
    return null;
  }

  const { stuckness, oneShotRate, activeCount } = overview.outcomes;
  const integrity = overview.integrity;
  const parts: string[] = [];
  if (stuckness.stuckCount > 0) {
    parts.push(`${plural(stuckness.stuckCount, "in-flight session")} currently ${stuckness.stuckCount === 1 ? "looks" : "look"} stuck.`);
  } else if (activeCount === 0) {
    parts.push("No sessions are in flight right now.");
  } else {
    parts.push("Nothing looks stuck right now.");
  }
  if (oneShotRate !== null) {
    parts.push(
      `${fmtPct(oneShotRate)} of ended sessions finished without a retry loop over ${windowLabel(overviewDays)}.`,
    );
  } else {
    parts.push("Retry-loop rate needs more ended sessions before it says anything.");
  }
  if (integrity.sessionsEvaluated > 0) {
    parts.push(
      `Verification receipts: ${integrity.cleanCount} clean, ${integrity.staleVerificationCount} stale, ${plural(integrity.hygieneWarningCount, "hygiene warning")}, ${integrity.unverifiedCount} unverified across ${plural(integrity.sessionsEvaluated, "evaluated run")}.`,
    );
  } else if (/verif|hygiene|integrity/i.test(q)) {
    parts.push(`No run counts toward the verification receipts over ${windowLabel(overviewDays)}.`);
  }
  return {
    content: parts.join(" "),
    citations: [
      cite(
        "stuckness",
        stuckness.rate !== null || stuckness.stuckCount > 0 ? `${stuckness.stuckCount} stuck` : null,
        { route: "overview", section: "outcomes" },
      ),
      cite("one-shot-rate", oneShotRate !== null ? fmtPct(oneShotRate) : null, {
        windowDays: overviewDays,
        route: "overview",
        section: "outcomes",
      }),
    ],
    suggestedFollowUps: [
      "What is my ship rate?",
      "Did any watch alerts fire recently?",
      "Show my agent breakdown",
    ],
    groundedSources: [...sources],
    facts: { kind: "stuck_integrity", stuckCount: stuckness.stuckCount, oneShotRate, integrity },
  };
}
