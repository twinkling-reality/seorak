/**
 * Local private query for provider usage-limit headroom readings.
 */
import {
  CAPABILITY_REGISTRY,
  INTEGRATION_API_VERSION,
  hasProviderUsageRatio,
  resolveCapabilities,
  type PrivateUsageLimitsDto,
} from "@seorak/types";
import type { LocalIntegrationPrincipal } from "../local-integration-store.ts";
import { readUsageLimitsOn } from "../local-readings/quota.ts";
import { FRESHNESS_MS } from "../local-readings/time.ts";
import {
  boundaryFor,
  metadata,
  queryNow,
  querySnapshot,
  type LocalPrivateQueryOptions,
} from "./shared.ts";


/** Every agent whose provider reports a limit ratio: the windows a read must settle. */
export const USAGE_LIMIT_AGENTS = Object.keys(CAPABILITY_REGISTRY)
  .filter((agent) => hasProviderUsageRatio(resolveCapabilities(agent)))
  .sort();

/**
 * Provider-reported, account-wide usage limits from captured local quota events.
 *
 * A project or date restricted credential sees no readings: a provider account's
 * quota belongs to no project and cannot be cut to a date range, so returning it
 * would widen what the owner granted. Issuance refuses that combination too.
 *
 * Windows the bounded scan could not settle (`readUsageLimitsOn`) are left out and
 * the answer says `result-limit`, never guessing. The owner cell applies the same
 * rule, held equal by `npm run private-query-parity:check`.
 */
export function queryLocalPrivateUsageLimits(
  principal: LocalIntegrationPrincipal,
  options: LocalPrivateQueryOptions = {},
): PrivateUsageLimitsDto {
  const now = queryNow(principal, options.now);
  const nowMs = now.getTime();
  const restricted = principal.restrictions.repoId !== null ||
    principal.restrictions.dataNotBefore !== null ||
    principal.restrictions.dataNotAfter !== null;
  const scan = querySnapshot(options.directory, (database) => {
    if (restricted) return { live: [], settled: true };
    const { live, settles } = readUsageLimitsOn(database, nowMs, options.usageLimitRowBudget);
    const hasIdentifiedAccount = live.some((reading) => reading.accountRef !== null);
    // Accounts are known only from their rows: once one is identified, only a scan
    // past the longest window can say there is no other.
    const settled = hasIdentifiedAccount
      ? settles("weekly")
      : USAGE_LIMIT_AGENTS.every((agent) =>
          (["rolling-5h", "weekly"] as const).every((window) =>
            settles(
              window,
              live.find((reading) => reading.agent === agent && reading.window === window)?.at,
            )));
    return { live, settled };
  });
  const readings = scan.live.map((reading) => ({
    agent: reading.agent,
    window: reading.window,
    usedPercent: reading.quota.usedPercent,
    resetsAt: reading.quota.resetsAt,
    observedAt: reading.at,
    freshness: Date.parse(reading.at) + FRESHNESS_MS > nowMs
      ? "fresh" as const
      : "stale" as const,
    source: "provider-reported" as const,
    account: reading.accountRef !== null
      ? { state: "identified" as const, ref: reading.accountRef }
      : { state: "unidentified" as const, ref: null },
  }));
  let staleAt = nowMs + FRESHNESS_MS;
  for (const reading of readings) {
    if (reading.freshness === "fresh") {
      staleAt = Math.min(staleAt, Date.parse(reading.observedAt) + FRESHNESS_MS);
    }
    staleAt = Math.min(staleAt, Date.parse(reading.resetsAt));
  }
  return {
    apiVersion: INTEGRATION_API_VERSION,
    availability: restricted
      ? { state: "unavailable", reason: "outside-credential-restriction" }
      : !scan.settled
        ? { state: readings.length === 0 ? "unavailable" : "partial", reason: "result-limit" }
        : readings.length === 0
          ? { state: "unavailable", reason: "not-captured" }
          : { state: "available", reason: null },
    freshness: {
      state: readings.some((reading) => reading.freshness === "stale") ? "stale" : "fresh",
      generatedAt: now.toISOString(),
      dataThrough: readings.reduce<string | null>(
        (newest, reading) => newest === null || reading.observedAt > newest
          ? reading.observedAt
          : newest,
        null,
      ),
      staleAt: new Date(staleAt).toISOString(),
    },
    readings,
  };
}

