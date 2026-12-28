/**
 * Provider usage limits off stored `agent.quota` rows: which windows of a reading
 * are usable, which reading of each window is live, and what it leaves.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  ACCOUNT_REF_PATTERN,
  PRIVATE_USAGE_LIMIT_ROW_BUDGET,
  USAGE_LIMIT_WINDOW_MINUTES,
  hasProviderUsageRatio,
  resolveCapabilities,
  type PrivatePreflightQuotaItem,
} from "@seorak/types";
import { isNewerByAtAndId } from "./row-order.ts";
import { FRESHNESS_MS } from "./time.ts";

/** One window off a stored `agent.quota` payload. */
interface QuotaWindow {
  windowMinutes: number;
  usedPercent: number;
  resetsAt: string;
}

export interface UsageLimitReading {
  agent: string;
  accountRef: string | null;
  window: "rolling-5h" | "weekly";
  at: string;
  quota: QuotaWindow;
}

/**
 * The usable windows off a stored `agent.quota` payload, or null. The collector's
 * copy of the owner cell's `quotaWindowsOf` (packages/worker/src/eventlog/quota.ts):
 * the two packages may not import each other, and `npm run private-query-parity:check`
 * drives both from identical rows so the copies cannot drift. A window that fails
 * contributes nothing; its siblings still count.
 */
export function quotaWindowsOf(
  payloadJson: string,
): { tool: string; eventId: string; accountRef: string | null; windows: QuotaWindow[] } | null {
  try {
    const event = JSON.parse(payloadJson) as {
      kind?: unknown;
      eventId?: unknown;
      tool?: unknown;
      accountRef?: unknown;
      windows?: unknown;
    };
    if (event.kind !== "agent.quota") return null;
    if (typeof event.tool !== "string" || event.tool.length === 0) return null;
    if (!Array.isArray(event.windows)) return null;
    const accountRef =
      typeof event.accountRef === "string" && ACCOUNT_REF_PATTERN.test(event.accountRef)
        ? event.accountRef
        : null;
    const windows: QuotaWindow[] = [];
    for (const raw of event.windows) {
      if (raw === null || typeof raw !== "object") continue;
      const w = raw as Record<string, unknown>;
      const { windowMinutes, usedPercent, resetsAt } = w;
      if (typeof windowMinutes !== "number" || !Number.isFinite(windowMinutes)) continue;
      if (
        typeof usedPercent !== "number" ||
        !Number.isFinite(usedPercent) ||
        usedPercent < 0 ||
        usedPercent > 100
      ) {
        continue;
      }
      if (typeof resetsAt !== "string" || !Number.isFinite(Date.parse(resetsAt))) continue;
      windows.push({ windowMinutes, usedPercent, resetsAt });
    }
    if (windows.length === 0) return null;
    return {
      tool: event.tool,
      eventId: typeof event.eventId === "string" ? event.eventId : "",
      accountRef,
      windows,
    };
  } catch {
    return null;
  }
}

/**
 * Latest-wins per (agent, accountRef, window), then the liveness gate: the collector's
 * copy of the owner cell's `usageQuotaFromRows`, with the same exact-tie rule (the
 * larger `eventId` wins) so both planes pick one winner from the same events. Only an
 * agent whose provider reports a ratio passes the capability gate.
 */
function liveUsageLimitReadings(
  rows: readonly { at: string; payload_json: string }[],
  nowMs: number,
): UsageLimitReading[] {
  const latest = new Map<string, UsageLimitReading & { eventId: string }>();
  for (const row of rows) {
    const parsed = quotaWindowsOf(row.payload_json);
    if (parsed === null) continue;
    if (!hasProviderUsageRatio(resolveCapabilities(parsed.tool))) continue;
    for (const quota of parsed.windows) {
      const window = quota.windowMinutes === 300
        ? "rolling-5h" as const
        : quota.windowMinutes === 10080
          ? "weekly" as const
          : null;
      if (window === null) continue;
      const key = `${parsed.tool}\0${parsed.accountRef ?? ""}\0${window}`;
      const existing = latest.get(key);
      if (
        existing === undefined ||
        isNewerByAtAndId({ at: row.at, eventId: parsed.eventId }, existing)
      ) {
        latest.set(key, {
          agent: parsed.tool,
          accountRef: parsed.accountRef,
          window,
          at: row.at,
          eventId: parsed.eventId,
          quota,
        });
      }
    }
  }
  return [...latest.values()]
    // Dead once its window has reset, or once it is older than its own window, which
    // only a lagging capture clock can make disagree; the bounded scan relies on it.
    .filter((reading) =>
      Date.parse(reading.quota.resetsAt) > nowMs &&
      Date.parse(reading.at) > nowMs - reading.quota.windowMinutes * 60_000)
    .sort(
      (a, b) =>
        a.agent.localeCompare(b.agent) ||
        (a.accountRef ?? "").localeCompare(b.accountRef ?? "") ||
        a.window.localeCompare(b.window),
    );
}

/**
 * The newest quota rows, newest first, bounded by the row budget.
 *
 * `idx_local_event_quota_at` holds only quota rows, so the walk never touches
 * another event kind. Selected columns are exactly what the reducer reads.
 */
export const LOCAL_USAGE_LIMIT_ROWS_SQL = `SELECT at, payload_json FROM local_event
  WHERE kind = 'agent.quota' AND at >= ? AND at <= ?
  ORDER BY at DESC
  LIMIT ?`;

export interface QuotaRows {
  /** At most the row budget, newest first. */
  read: { at: string; payload_json: string }[];
  /** Whether older rows inside the longest window were left unread. */
  truncated: boolean;
}

/** The quota rows that can still say something about a live limit. */
export function readQuotaRowsOn(
  database: DatabaseSync,
  nowMs: number,
  rowBudget: number = PRIVATE_USAGE_LIMIT_ROW_BUDGET,
): QuotaRows {
  // A weekly window resets at most seven days after it is observed, so an older
  // snapshot is dead whichever account it belongs to.
  const rows = database.prepare(LOCAL_USAGE_LIMIT_ROWS_SQL).all(
    new Date(nowMs - USAGE_LIMIT_WINDOW_MINUTES.weekly * 60_000).toISOString(),
    new Date(nowMs).toISOString(),
    rowBudget + 1,
  ) as QuotaRows["read"];
  return { read: rows.slice(0, rowBudget), truncated: rows.length > rowBudget };
}

/**
 * The live limits off the rows `readQuotaRowsOn` read.
 *
 * A window is SETTLED when the scan was complete, when it reached past the window's
 * length (anything older has reset), or when its winning reading is strictly newer
 * than the oldest row read (so no unread row can tie it). Unsettled readings are left
 * out, never guessed; `settles` is for a caller that has to say one may be missing.
 */
export function usageLimitsOf(
  { read, truncated }: QuotaRows,
  nowMs: number,
): {
  live: UsageLimitReading[];
  settles: (window: UsageLimitReading["window"], winnerAt?: string) => boolean;
} {
  const oldestMs = truncated ? Date.parse(read[read.length - 1]!.at) : -Infinity;
  const settles = (window: UsageLimitReading["window"], winnerAt?: string) =>
    !truncated ||
    oldestMs <= nowMs - USAGE_LIMIT_WINDOW_MINUTES[window] * 60_000 ||
    (winnerAt !== undefined && Date.parse(winnerAt) > oldestMs);
  return {
    live: liveUsageLimitReadings(read, nowMs)
      .filter((reading) => settles(reading.window, reading.at)),
    settles,
  };
}

/** The live limits off at most `rowBudget` rows, newest first. */
export function readUsageLimitsOn(
  database: DatabaseSync,
  nowMs: number,
  rowBudget?: number,
): ReturnType<typeof usageLimitsOf> {
  return usageLimitsOf(readQuotaRowsOn(database, nowMs, rowBudget), nowMs);
}

/** What each live limit still leaves, as a preflight answers it. */
export function readQuotaHeadroomOn(
  database: DatabaseSync,
  nowMs: number,
  rowBudget?: number,
): PrivatePreflightQuotaItem[] {
  return readUsageLimitsOn(database, nowMs, rowBudget).live.map((reading) => ({
    agent: reading.agent,
    window: reading.window,
    usedPercent: reading.quota.usedPercent,
    remainingUpperBoundPercent: Math.max(
      0,
      Math.min(100, 100 - reading.quota.usedPercent),
    ),
    resetsAt: reading.quota.resetsAt,
    observedAt: reading.at,
    freshness:
      Date.parse(reading.at) + FRESHNESS_MS > nowMs
        ? ("fresh" as const)
        : ("stale" as const),
  }));
}
