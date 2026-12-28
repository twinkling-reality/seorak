import type { GroundedDraft } from "../types.ts";
import type { LocalOpsIntentContext } from "./types.ts";

/** Help, or an empty question. */
export async function answerHelp(ctx: LocalOpsIntentContext): Promise<GroundedDraft | null> {
  const { question, q } = ctx;
  if (question && !/^help\b(?! me (?:understand|see|find|compare))|what can you (?!tell me about (?!yourself|me\b))|what can you$|how do you work(?! out)|what do you know/i.test(q)) return null;

  return {
    content:
      "I answer questions grounded in your Seorak record: spend and token budgets, live sessions, projects and repo comparisons, ship rate, line survival, retry loops and verification receipts, agents and models, Developer Model patterns, account quota headroom, machine capacity, footprint and leaks, preflight readiness, and watch alerts. Every figure traces to a real reading, and missing measurements stay blank (--).",
    citations: [],
    suggestedFollowUps: [
      "Give me a 7d recap",
      "What is running right now?",
      "How much quota headroom do my accounts have?",
    ],
    groundedSources: [],
    facts: { kind: "help" },
  };
}
