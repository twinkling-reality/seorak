/**
 * What a running total grew by: the one rule for the stored rows and for every reading.
 *
 * A `session.tokens` event carries the session's whole total so far, per model. A total
 * can fall, and what was used before the fall was used all the same, so a session used
 * the sum of its growth, not its last total or its highest one.
 */
import type { SessionTokensEvent } from "@seorak/types";

type ModelTotal = SessionTokensEvent["models"][number];

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelGrowth {
  model: string;
  tokens: TokenCounts;
}

/** The growth of each model of one snapshot, never below 0. `last` holds the newest total of
 *  each model and is moved on. A model that is not named keeps its total. */
export function advanceTotals(
  last: Map<string, TokenCounts>,
  models: readonly ModelTotal[],
): ModelGrowth[] {
  return models.map((entry) => {
    const now: TokenCounts = {
      input: entry.inputTokens,
      output: entry.outputTokens,
      cacheRead: entry.cacheReadTokens,
      cacheWrite: entry.cacheWriteTokens,
    };
    const before = last.get(entry.model);
    last.set(entry.model, now);
    return {
      model: entry.model,
      tokens: {
        input: Math.max(0, now.input - (before?.input ?? 0)),
        output: Math.max(0, now.output - (before?.output ?? 0)),
        cacheRead: Math.max(0, now.cacheRead - (before?.cacheRead ?? 0)),
        cacheWrite: Math.max(0, now.cacheWrite - (before?.cacheWrite ?? 0)),
      },
    };
  });
}
