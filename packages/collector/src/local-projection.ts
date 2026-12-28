/**
 * local-projection.ts - public facade for the collector's read models over
 * `history.sqlite`.
 *
 * ADR 001 assigns local projections to the collector. Implementation modules
 * live under `./local-projection/` (overview, live, outcome, period,
 * scoreboard, developer-model, replay, rollups, accumulators, shared), while this
 * file owns the public entrypoint signatures inspected by `scripts/check-plane-work.mjs` and
 * `scripts/check-projection-parity.mjs`.
 */
import type { DatabaseSync } from "node:sqlite";
import type {
  DeveloperModelSnapshot,
  OverviewSnapshot,
  ProjectMerges,
  UsageCountedSince,
  WithDayList,
  WithUsageCounting,
  PrivatePeriodMetrics,
  PrivatePeriodPerformance,
  PrivateRepoScoreboard,
  ReplaySession,
  SessionOutcome,
  SessionSummary,
} from "@seorak/types";
import type { LocalIntegrationReadScope } from "./local-integration-store.ts";
import { openLocalHistory } from "./local-store.ts";
import type { EvidenceDates } from "./local-store/event-time.ts";
import { buildLocalDeveloperModelOn as buildLocalDeveloperModelOnImpl } from "./local-projection/developer-model.ts";
import {
  boardSummary,
  buildLocalLive as buildLocalLiveImpl,
  buildLocalSessionPage as buildLocalSessionPageImpl,
  type LocalSessionPage,
  buildLocalSessionSummary as buildLocalSessionSummaryImpl,
  liveSessionsOn,
  LocalLiveMaterializationTooLargeError,
  localSessionRowToSummary,
  waitingList,
} from "./local-projection/live.ts";
import {
  buildLocalSessionOutcomeOnDatabase as buildLocalSessionOutcomeOnDatabaseImpl,
  LocalSessionOutcomeTooLargeError,
} from "./local-projection/outcome.ts";
import { buildLocalOverviewProjectionOn as buildLocalOverviewProjectionOnImpl } from "./local-projection/overview.ts";
import { buildLocalPeriodFoldOn as buildLocalPeriodFoldOnImpl } from "./local-projection/period.ts";
import {
  buildLocalReplayOnDatabase as buildLocalReplayOnDatabaseImpl,
  LocalReplayTooLargeError,
} from "./local-projection/replay.ts";
import { buildLocalScoreboardFoldOn as buildLocalScoreboardFoldOnImpl } from "./local-projection/scoreboard.ts";
import { withFoldSnapshot } from "./local-readings/history.ts";
import {
  LOCAL_OVERVIEW_HONEST_EMPTY_FIELDS,
  LOCAL_OVERVIEW_MANIFEST,
  localSessionCapabilities,
} from "./local-projection/shared.ts";

export {
  boardSummary,
  liveSessionsOn,
  LOCAL_OVERVIEW_HONEST_EMPTY_FIELDS,
  LOCAL_OVERVIEW_MANIFEST,
  LocalLiveMaterializationTooLargeError,
  LocalReplayTooLargeError,
  LocalSessionOutcomeTooLargeError,
  localSessionCapabilities,
  localSessionRowToSummary,
  waitingList,
};

export interface LocalReadOptions {
  directory?: string;
  nowMs?: number;
}

export interface LocalProjectReadOptions extends LocalReadOptions {
  /** The merges of the owner to fold projects by. Absent folds none, as every private read
   *  needs it. */
  merges?: ProjectMerges;
}

export interface LocalOverviewOptions extends LocalProjectReadOptions {
  rangeDays: number;
  neverRepoIds?: ReadonlySet<string>;
  archivedRepoIds?: ReadonlySet<string>;
  /** The zone to cut the days in, as `zoneNamed` names it. Absent cuts them at midnight UTC. */
  timeZone?: string;
  /** Whole dates in that zone, instead of the last `rangeDays` times 24 hours. */
  period?: "calendar";
}

export interface LocalPeriodTokens {
  inputTokens: number;
  outputTokens: number;
}

export interface LocalOverviewProjection {
  snapshot: WithDayList<WithUsageCounting<OverviewSnapshot>>;
  periodTokens: LocalPeriodTokens | null;
  periodTokensByRepo: Map<string, LocalPeriodTokens | null>;
  /** What was left out of each repository, by its canonical id. The entry of the whole
   *  answer is on the snapshot, and says when other repositories were worked in. */
  usageCountedSinceByRepo: Map<string, UsageCountedSince[]>;
}

export interface LocalSessionPageOptions extends LocalProjectReadOptions {
  cursor?: string | null;
  limit?: number;
  repoId?: string | null;
  accountRef?: string | null;
}

export interface LocalDeveloperModelOptions extends LocalProjectReadOptions {
  rangeDays: number;
  repoId?: string | null;
}

export interface LocalPeriodFoldOptions {
  directory?: string;
  nowMs: number;
  rangeDays: number;
  boundary: LocalIntegrationReadScope;
}

export interface LocalPeriodFold {
  metrics: WithUsageCounting<PrivatePeriodMetrics>;
  /** Of all projects and the whole period, whatever the boundary covers. */
  performance: PrivatePeriodPerformance;
  /** The sessions the boundary covers, read at the same instant as the metrics. */
  observed: { count: number; first: string | null; last: string | null };
}

export interface LocalScoreboardFoldOptions {
  directory?: string;
  nowMs: number;
  rangeDays: number;
  boundary: LocalIntegrationReadScope;
}

export interface LocalScoreboardFold {
  scoreboard: WithUsageCounting<PrivateRepoScoreboard>;
  /** The sessions the boundary covers, read at the same instant as the scoreboard. */
  observed: { count: number; first: string | null; last: string | null };
}

export function buildLocalOverview(
  options: LocalOverviewOptions,
): WithDayList<WithUsageCounting<OverviewSnapshot>> {
  const database = openLocalHistory(options.directory);
  try {
    return buildLocalOverviewOn(database, options);
  } finally {
    database.close();
  }
}

export function buildLocalOverviewOn(
  database: DatabaseSync,
  options: LocalOverviewOptions,
): WithDayList<WithUsageCounting<OverviewSnapshot>> {
  return buildLocalOverviewProjectionOn(database, options).snapshot;
}

export function buildLocalOverviewProjectionOn(
  database: DatabaseSync,
  options: LocalOverviewOptions,
): LocalOverviewProjection {
  return withFoldSnapshot(database, (snapshot) =>
    buildLocalOverviewProjectionOnImpl(snapshot, options),
  );
}

export function buildLocalPeriodFold(
  options: LocalPeriodFoldOptions,
): LocalPeriodFold {
  const database = openLocalHistory(options.directory);
  try {
    return buildLocalPeriodFoldOn(database, options);
  } finally {
    database.close();
  }
}

export function buildLocalPeriodFoldOn(
  database: DatabaseSync,
  options: LocalPeriodFoldOptions,
): LocalPeriodFold {
  return buildLocalPeriodFoldOnImpl(database, options);
}

export function buildLocalScoreboardFold(
  options: LocalScoreboardFoldOptions,
): LocalScoreboardFold {
  const database = openLocalHistory(options.directory);
  try {
    return buildLocalScoreboardFoldOn(database, options);
  } finally {
    database.close();
  }
}

export function buildLocalScoreboardFoldOn(
  database: DatabaseSync,
  options: LocalScoreboardFoldOptions,
): LocalScoreboardFold {
  return buildLocalScoreboardFoldOnImpl(database, options);
}

export function buildLocalLive(
  options: LocalProjectReadOptions & { rowBudget?: number | null } = {},
): WithUsageCounting<{
  generatedAt: string;
  live: Array<WithUsageCounting<SessionSummary>>;
}> {
  return buildLocalLiveImpl(options);
}

export function buildLocalSessionPage(
  options: LocalSessionPageOptions = {},
): LocalSessionPage {
  return buildLocalSessionPageImpl(options);
}

export function buildLocalSessionSummary(
  sessionId: string,
  options: LocalProjectReadOptions = {},
): WithUsageCounting<SessionSummary> | null {
  return buildLocalSessionSummaryImpl(sessionId, options);
}

export function buildLocalSessionOutcome(
  sessionId: string,
  options: LocalReadOptions & { rowBudget?: number | null } = {},
): SessionOutcome | null {
  const database = openLocalHistory(options.directory);
  try {
    return buildLocalSessionOutcomeOnDatabase(database, sessionId, options);
  } finally {
    database.close();
  }
}

export function buildLocalSessionOutcomeOnDatabase(
  database: DatabaseSync,
  sessionId: string,
  options: {
    nowMs?: number;
    rowBudget?: number | null;
    dates?: EvidenceDates;
  } = {},
): SessionOutcome | null {
  return buildLocalSessionOutcomeOnDatabaseImpl(database, sessionId, options);
}

export function buildLocalDeveloperModel(
  options: LocalDeveloperModelOptions,
): WithUsageCounting<DeveloperModelSnapshot> {
  const database = openLocalHistory(options.directory);
  try {
    return buildLocalDeveloperModelOn(database, options);
  } finally {
    database.close();
  }
}

export function buildLocalDeveloperModelOn(
  database: DatabaseSync,
  options: LocalDeveloperModelOptions,
): WithUsageCounting<DeveloperModelSnapshot> {
  return withFoldSnapshot(database, (snapshot) =>
    buildLocalDeveloperModelOnImpl(snapshot, options),
  );
}

export function buildLocalReplay(
  sessionId: string,
  options: LocalReadOptions & { rowBudget?: number | null } = {},
): WithUsageCounting<ReplaySession> | null {
  const database = openLocalHistory(options.directory);
  try {
    return buildLocalReplayOnDatabase(database, sessionId, options);
  } finally {
    database.close();
  }
}

export function buildLocalReplayOnDatabase(
  database: DatabaseSync,
  sessionId: string,
  options: {
    nowMs?: number;
    rowBudget?: number | null;
    kinds?: "all" | "replay";
    dates?: EvidenceDates;
    integrationMeasurements?: boolean;
  } = {},
): WithUsageCounting<ReplaySession> | null {
  return buildLocalReplayOnDatabaseImpl(database, sessionId, options);
}
