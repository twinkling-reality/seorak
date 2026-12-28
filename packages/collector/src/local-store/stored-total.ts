/**
 * The usage that the session row and the hour rows keep for a running total.
 *
 * The session row holds what the total grew by over the whole session, an hour row what it
 * grew by in that hour, so the hours of a session add up to it. Where its calls bring usage
 * too, both hold the same usage twice, and the larger of the two stands.
 */
import {
  countedOnceEventId,
  priceModels,
  resolveCapabilities,
  usageCounts,
  type SessionTokensEvent,
  type ToolCallEvent,
} from "@seorak/types";
import { EVENT_TIME_SQL } from "./event-time.ts";
import { advanceTotals, type ModelGrowth, type TokenCounts } from "./total-growth.ts";
import type { Preparing } from "./types.ts";

export interface UsageSum extends TokenCounts {
  cost: number;
}

const FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cost"] as const;
const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite"] as const;

export const noUsage = (): UsageSum => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
});

/** What one call brought. The top-level `costUsd` is a legacy fallback: current collectors
 *  commonly stamp 0 beside a complete `models[]`, which the shared price table prices. */
export function usageOfCall(event: ToolCallEvent): UsageSum {
  const priced = event.models === undefined ? null : priceModels(event.models);
  return {
    input: event.inputTokens,
    output: event.outputTokens,
    cacheRead: event.cacheReadTokens,
    cacheWrite: event.cacheWriteTokens,
    cost: priced?.priced ? priced.costUsd : event.costUsd,
  };
}

function sumOf(growth: readonly ModelGrowth[]): UsageSum {
  const sum = noUsage();
  for (const { tokens } of growth) for (const field of TOKEN_FIELDS) sum[field] += tokens[field];
  const priced = priceModels(
    growth.map(({ model, tokens }) => ({
      model,
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      cacheReadTokens: tokens.cacheRead,
      cacheWriteTokens: tokens.cacheWrite,
    })),
  );
  if (priced.priced) sum.cost = priced.costUsd;
  return sum;
}

/**
 * What the rows gain by a snapshot that was just stored, or null when only the whole
 * session can say: one that arrives late, that names a model anew, or one beside calls
 * that bring usage of their own. The snapshot before it is a single seek.
 */
export function gainedBy(
  database: Preparing,
  event: SessionTokensEvent,
  session: { agent: string; stored: UsageSum },
): UsageSum | null {
  const [newest, before] = database
    .prepare(
      `SELECT event_id, payload_json FROM local_event
        WHERE session_id = ? AND kind = 'session.tokens'
        ORDER BY at DESC, local_seq DESC LIMIT 2`,
    )
    .all(event.sessionId) as Array<{ event_id: string; payload_json: string }>;
  if (newest?.event_id !== event.eventId) return null;
  const counts = (eventId: string) => usageCounts(session.agent, event.kind, eventId);
  if (before !== undefined && counts(before.event_id) !== counts(event.eventId)) return null;

  const last = new Map<string, TokenCounts>();
  const total =
    before === undefined
      ? noUsage()
      : sumOf(advanceTotals(last, (JSON.parse(before.payload_json) as SessionTokensEvent).models));
  if (before !== undefined && event.models.some(({ model }) => !last.has(model))) return null;

  const { stored } = session;
  const holdsTotalOnly = TOKEN_FIELDS.every((field) => stored[field] === total[field]);
  if (!holdsTotalOnly && (resolveCapabilities(session.agent).costScope !== "session" || callsBringUsage(database, event.sessionId))) {
    return null;
  }
  const gained = sumOf(advanceTotals(last, event.models));
  const whole = sumOf(advanceTotals(new Map(), event.models));
  if (TOKEN_FIELDS.every((field) => stored[field] + gained[field] === whole[field])) {
    // Without a fall the snapshot prices all of it, also a model that got its price since.
    gained.cost = Math.max(0, whole.cost - stored.cost);
  }
  return gained;
}

/** Asked only of rows that do not hold the last total, because it reads every call. */
function callsBringUsage(database: Preparing, sessionId: string): boolean {
  return (
    database
      .prepare(
        `SELECT 1 FROM local_event
          WHERE session_id = ? AND kind = 'tool.call'
            AND payload_json ->> 'inputTokens' + payload_json ->> 'outputTokens'
              + payload_json ->> 'cacheReadTokens' + payload_json ->> 'cacheWriteTokens' > 0
          LIMIT 1`,
      )
      .get(sessionId) !== undefined
  );
}

/**
 * Adds the usage of the session's rows up anew from its events. A snapshot that was wrong
 * and was stored again, counted once and with the same time, is left out.
 */
export function addUpAnew(database: Preparing, sessionId: string, agent: string): void {
  const rows = database
    .prepare(
      `SELECT event_id, payload_json, substr(${EVENT_TIME_SQL}, 1, 13) AS bucket FROM local_event
        WHERE session_id = ? AND kind IN ('session.tokens', 'tool.call')
        ORDER BY ${EVENT_TIME_SQL}, local_seq`,
    )
    .all(sessionId) as Array<{ event_id: string; payload_json: string; bucket: string }>;
  const events = rows.map(({ bucket, payload_json }) => ({
    bucket,
    event: JSON.parse(payload_json) as SessionTokensEvent | ToolCallEvent,
  }));
  const isCounted = ({ event }: (typeof events)[number]) =>
    event.kind === "session.tokens" && usageCounts(agent, event.kind, event.eventId);
  const leavesOldOut = events.some(isCounted);

  const last = new Map<string, TokenCounts>();
  const ofCalls = noUsage();
  const ofTotal = noUsage();
  const sum = noUsage();
  const hours = new Map<string, UsageSum>();
  for (const entry of events) {
    const { event, bucket } = entry;
    if (event.kind === "session.tokens" && leavesOldOut && !isCounted(entry)) continue;
    const isCall = event.kind === "tool.call";
    const part = isCall ? ofCalls : ofTotal;
    const used = isCall ? usageOfCall(event) : sumOf(advanceTotals(last, event.models));
    const hour = hours.get(bucket) ?? noUsage();
    for (const field of FIELDS) {
      part[field] += used[field];
      const gained = Math.max(0, part[field] - sum[field]);
      sum[field] += gained;
      hour[field] += gained;
    }
    hours.set(bucket, hour);
  }

  const set = `input_tokens = :input, output_tokens = :output, cache_read_tokens = :cacheRead,
               cache_write_tokens = :cacheWrite, cost_usd = :cost`;
  database.prepare(`UPDATE local_session SET ${set} WHERE session_id = :sessionId`).run({ ...sum, sessionId });
  // An hour that is sent again without a change would cost a write on the hosted plane.
  const toHour = database.prepare(
    `UPDATE local_hour SET ${set}, revision = revision + 1, dirty = 1
      WHERE session_id = :sessionId AND bucket = :bucket
        AND (input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
            IS NOT (:input, :output, :cacheRead, :cacheWrite, :cost)`,
  );
  const stored = database
    .prepare("SELECT bucket FROM local_hour WHERE session_id = ?")
    .all(sessionId) as Array<{ bucket: string }>;
  for (const { bucket } of stored) {
    toHour.run({ ...(hours.get(bucket) ?? noUsage()), sessionId, bucket });
  }
}

/** Whether this snapshot stands for one that an older version counted wrong. */
export function standsForAnother(database: Preparing, event: SessionTokensEvent): boolean {
  const marked = countedOnceEventId("");
  if (!event.eventId.startsWith(marked)) return false;
  return (
    database
      .prepare("SELECT 1 FROM local_event WHERE event_id = ? AND session_id = ?")
      .get(event.eventId.slice(marked.length), event.sessionId) !== undefined
  );
}
