/**
 * The totals of one window for a credential's reach, and the sessions they were
 * observed in.
 *
 * It runs on the projection thread for a request that was admitted earlier, on
 * another one, so whether this history may be read at all is asked again here,
 * inside the snapshot that the rows come from.
 */
import type { DatabaseSync } from "node:sqlite";
import { partialField } from "@seorak/types";
import {
  assertLocalIntegrationPersonalAuthority,
  localIntegrationObservedWindowIn,
} from "../local-integration-store.ts";
import type { LocalPeriodFold, LocalPeriodFoldOptions } from "../local-projection.ts";
import { withReadSnapshot } from "../local-readings/history.ts";
import { runsInsideOn } from "../local-store/run-dates.ts";
import { buildLocalOverviewProjectionOn } from "./overview.ts";
import { periodPerformance } from "./period-performance.ts";

export function buildLocalPeriodFoldOn(
  database: DatabaseSync,
  { rangeDays, nowMs, boundary }: LocalPeriodFoldOptions,
): LocalPeriodFold {
  return withReadSnapshot(database, (snapshotDatabase) => {
    assertLocalIntegrationPersonalAuthority(snapshotDatabase);
    const dates = { since: boundary.confidentialSince, until: boundary.confidentialUntil };
    const projection = buildLocalOverviewProjectionOn(snapshotDatabase, {
      rangeDays,
      nowMs,
      runs: runsInsideOn(snapshotDatabase, dates, new Date(nowMs).toISOString()),
    });
    const snapshot = projection.snapshot;
    const observed = localIntegrationObservedWindowIn(
      snapshotDatabase,
      boundary,
      nowMs,
    );
    const project = boundary.repoId === null
      ? undefined
      : snapshot.usage.projects.find(
          (candidate) => candidate.repoId === boundary.repoId,
        );
    const periodTokens = boundary.repoId === null
      ? projection.periodTokens
      : project === undefined
        ? null
        : projection.periodTokensByRepo.get(project.repoId) ?? null;
    const metrics = project !== undefined
      ? {
          sessionCount: project.sessions,
          completedSessionCount: Math.max(0, project.sessions - project.activeSessions),
          toolCallCount: project.toolCalls,
          promptCount: null,
          inputTokens: periodTokens?.inputTokens ?? null,
          outputTokens: periodTokens?.outputTokens ?? null,
          costUsd: project.costUsd,
          ...partialField(project.partial),
          shippedChangeRate: project.shipRate,
        }
      : boundary.repoId !== null
        ? {
            sessionCount: 0,
            completedSessionCount: 0,
            toolCallCount: 0,
            promptCount: null,
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            shippedChangeRate: null,
          }
        : {
            sessionCount: snapshot.usage.totals.sessions,
            completedSessionCount: snapshot.outcomes.endedCount,
            toolCallCount: snapshot.usage.totals.toolCalls,
            promptCount: null,
            inputTokens: periodTokens?.inputTokens ?? null,
            outputTokens: periodTokens?.outputTokens ?? null,
            costUsd: snapshot.usage.cost.totalUsd,
            ...partialField(snapshot.usage.partial),
            shippedChangeRate: snapshot.outcomes.shipRate,
          };
    // One repository's own entry and never the whole answer's, which would tell this
    // credential when others were worked in.
    const usageCountedSince = boundary.repoId === null
      ? snapshot.usageCountedSince
      : projection.usageCountedSinceByRepo.get(boundary.repoId);
    return {
      metrics: usageCountedSince === undefined ? metrics : { ...metrics, usageCountedSince },
      performance: periodPerformance(snapshot.performance),
      observed,
    };
  });
}
