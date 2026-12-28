/**
 * What the sessions of each connected account used in the trailing 5 hours and 7 days,
 * as far as this machine captured it.
 */
import type { DatabaseSync } from "node:sqlite";
import { pricesPerCall, resolveCapabilities, type AccountRef } from "@seorak/types";
import {
  FIVE_HOURS_MS,
  SEVEN_DAYS_MS,
  readLocalAccountSessionsIn,
  type LocalAccountSessions,
} from "../local-store/accounts.ts";
import { mapLocalSessionRow } from "../local-store/types.ts";
import { LeftOutUsage, usageReading } from "../usage-counting.ts";
import { sessionUsageReader, sumOfSteps } from "./session-usage.ts";

export interface LocalAccountActivity extends LocalAccountSessions {
  tokens5h: number;
  tokens7d: number;
  estimatedCostUsd5h: number;
  estimatedCostUsd7d: number;
  /** What was left out of the 7 days. */
  leftOut: LeftOutUsage;
}

/** Session counts and token and estimated USD totals per opaque `accountRef`. */
export function readLocalAccountActivityIn(
  database: DatabaseSync,
  nowMs: number,
): Map<AccountRef, LocalAccountActivity> {
  const out = new Map<AccountRef, LocalAccountActivity>();
  for (const [ref, sessions] of readLocalAccountSessionsIn(database, nowMs)) {
    out.set(ref, {
      ...sessions,
      tokens5h: 0,
      tokens7d: 0,
      estimatedCostUsd5h: 0,
      estimatedCostUsd7d: 0,
      leftOut: new LeftOutUsage(),
    });
  }

  // Whole hours, as the hour rows hold them. A bucket sorts before every time in it.
  const since5h = new Date(nowMs - FIVE_HOURS_MS).toISOString().slice(0, 13);
  const since7d = new Date(nowMs - SEVEN_DAYS_MS).toISOString().slice(0, 13);
  const until = new Date(nowMs).toISOString();
  const usage = usageReading(database);
  const stepsOf = sessionUsageReader(database, usage);
  const add = (
    ref: unknown,
    last5h: { tokens: number; costUsd: number },
    last7d: { tokens: number; costUsd: number },
  ): void => {
    const entry = out.get(ref as AccountRef);
    if (entry === undefined) return;
    entry.tokens5h += last5h.tokens;
    entry.tokens7d += last7d.tokens;
    entry.estimatedCostUsd5h += last5h.costUsd;
    entry.estimatedCostUsd7d += last7d.costUsd;
  };

  const hourRows = database
    .prepare(
      `SELECT a.account_ref AS account_ref, s.*,
              SUM(CASE WHEN h.bucket >= ? THEN (h.input_tokens + h.output_tokens + h.cache_read_tokens + h.cache_write_tokens) ELSE 0 END) AS tokens_5h,
              SUM(h.input_tokens + h.output_tokens + h.cache_read_tokens + h.cache_write_tokens) AS tokens_7d,
              SUM(CASE WHEN h.bucket >= ? THEN h.cost_usd ELSE 0 END) AS cost_5h,
              SUM(h.cost_usd) AS cost_7d
         FROM local_session_account a
         JOIN local_session s ON s.session_id = a.session_id
         JOIN local_hour h ON h.session_id = a.session_id
        WHERE h.bucket >= ?
        GROUP BY h.session_id`,
    )
    .all(since5h, since5h, since7d) as Array<Record<string, unknown>>;

  for (const row of hourRows) {
    const session = mapLocalSessionRow(row, usage);
    const capabilities = resolveCapabilities(session.agent, undefined);
    if (session.usageCountedSince === undefined && pricesPerCall(capabilities)) {
      add(
        row.account_ref,
        { tokens: Number(row.tokens_5h), costUsd: Number(row.cost_5h) },
        { tokens: Number(row.tokens_7d), costUsd: Number(row.cost_7d) },
      );
      continue;
    }
    const totalsOnly = capabilities.costScope === "session";
    const steps = stepsOf(session.sessionId, since7d, until, totalsOnly);
    const leftOut = out.get(row.account_ref as AccountRef)?.leftOut;
    for (const step of steps) {
      if (step.leftOut) leftOut?.note(session.agent, session.sessionId, step.at);
    }
    add(
      row.account_ref,
      sumOfSteps(steps.filter(({ at }) => at >= since5h)),
      sumOfSteps(steps),
    );
  }
  return out;
}
