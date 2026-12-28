/**
 * What one session used in a period, from its own events.
 *
 * The session row holds the usage of a whole life, and an hour row that an older version
 * wrote for a running total holds that total again in every hour, so neither answers for
 * a period.
 */
import type { DatabaseSync } from "node:sqlite";
import { priceModelUsage, priceModels, type ToolCallEvent } from "@seorak/types";
import { measuredTokens } from "../local-projection/accumulators.ts";
import { runningTotalReader } from "../local-projection/running-total.ts";
import { parseStoredEvent } from "../local-projection/shared.ts";
import { EVENT_TIME_SQL } from "../local-store/event-time.ts";
import type { UsageReading } from "../usage-counting.ts";

export interface UsageStep {
  at: string;
  /** Input, output and both cache kinds. */
  tokens: number;
  costUsd: number;
  /** Whether every token here has a price. */
  priced: boolean;
  /** The tokens that have none. */
  unpricedTokens: number;
  /** Usage up to here is missing from the steps. */
  leftOut: boolean;
  source: "call" | "running-total";
}

/** Reads the steps of one session from `since` up to and including `until`, oldest first.
 *  With `totalsOnly`, those of its running totals: an agent whose usage rides them stores
 *  calls without any, and there can be thousands. */
export function sessionUsageReader(
  database: DatabaseSync,
  usage: UsageReading,
): (sessionId: string, since: string, until: string, totalsOnly?: boolean) => UsageStep[] {
  const totalBefore = runningTotalReader(database, usage);
  const eventsOf = (kinds: string) =>
    database.prepare(
      `SELECT payload_json, ${EVENT_TIME_SQL} AS event_time FROM local_event
        WHERE session_id = ? AND kind IN (${kinds})
          AND event_time >= ? AND event_time <= ?
        ORDER BY event_time, local_seq`,
    );
  const all = eventsOf("'tool.call', 'session.tokens'");
  const totals = eventsOf("'session.tokens'");
  return (sessionId, since, until, totalsOnly = false) => {
    const events = totalsOnly ? totals : all;
    const steps: UsageStep[] = [];
    const total = totalBefore(sessionId, since);
    for (const row of events.all(sessionId, since, until) as Array<{
      payload_json: unknown;
      event_time: string;
    }>) {
      const event = parseStoredEvent(row.payload_json, usage);
      if (event?.kind === "tool.call") {
        const priced = event.models === undefined ? null : priceModels(event.models);
        const tokens =
          event.inputTokens +
          event.outputTokens +
          event.cacheReadTokens +
          event.cacheWriteTokens;
        steps.push({
          at: row.event_time,
          tokens,
          costUsd: priced?.priced ? priced.costUsd : event.costUsd,
          priced: tokens === 0 || priced?.priced === true || event.costUsd > 0,
          unpricedTokens:
            event.models !== undefined ? unpricedIn(event.models) : event.costUsd > 0 ? 0 : tokens,
          leftOut: usage.leftOut(event),
          source: "call",
        });
      } else if (event?.kind === "session.tokens") {
        const { growth, leftOut } = total.advance(event, usage);
        const step: UsageStep = {
          at: row.event_time,
          tokens: 0,
          costUsd: 0,
          priced: true,
          unpricedTokens: 0,
          leftOut,
          source: "running-total",
        };
        for (const { model, tokens } of growth) {
          step.tokens += measuredTokens(tokens);
          const price = priceModelUsage(model, {
            inputTokens: tokens.input,
            outputTokens: tokens.output,
            cacheReadTokens: tokens.cacheRead,
            cacheWriteTokens: tokens.cacheWrite,
          });
          if (price.priced) step.costUsd += price.costUsd;
          else if (measuredTokens(tokens) > 0) {
            step.priced = false;
            step.unpricedTokens += measuredTokens(tokens);
          }
        }
        steps.push(step);
      }
    }
    return steps;
  };
}

/** The steps added up. Calls that carry usage and a running total beside them hold the
 *  same usage twice, so the larger of the two stands, as in the session row. */
export function sumOfSteps(steps: readonly UsageStep[]): {
  tokens: number;
  costUsd: number;
  unpricedTokens: number;
} {
  const none = { tokens: 0, costUsd: 0, unpricedTokens: 0 };
  const sums = { call: { ...none }, "running-total": { ...none } };
  for (const step of steps) {
    sums[step.source].tokens += step.tokens;
    sums[step.source].costUsd += step.costUsd;
    sums[step.source].unpricedTokens += step.unpricedTokens;
  }
  return {
    tokens: Math.max(sums.call.tokens, sums["running-total"].tokens),
    costUsd: Math.max(sums.call.costUsd, sums["running-total"].costUsd),
    unpricedTokens:
      sums[sums.call.tokens > sums["running-total"].tokens ? "call" : "running-total"].unpricedTokens,
  };
}

const unpricedIn = (models: NonNullable<ToolCallEvent["models"]>): number =>
  models
    .filter(({ model }) => !priceModelUsage(model, {}).priced)
    .reduce(
      (sum, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }) =>
        sum + inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
      0,
    );
