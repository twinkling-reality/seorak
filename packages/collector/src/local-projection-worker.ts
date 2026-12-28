/**
 * Worker entry for the local plane's heavy projections.
 *
 * Every projection here is synchronous by construction: `node:sqlite` has no
 * async API, so folding a window blocks whatever thread it runs on for its whole
 * duration. Measured on a synthetic 576,314-event history on a 4-core cloud
 * Linux machine (2026-12-24), warm, medians of five to seven runs in process:
 *
 *   overview          7d 0.7s    30d 3.2s    90d 7.5s
 *   developer model   7d 0.2s    30d 0.8s    90d 2.3s
 *
 * The windows held 36,098, 148,032 and 436,182 events. A real history on a
 * developer's own machine has not been timed since the v19 indexes and the fast
 * row parser landed.
 *
 * On the daemon's main thread that stalled the HTTP server itself, which is what
 * made a lazily-loaded dashboard route look hung rather than slow.
 *
 * Moving the folds here does not make them faster. It makes them someone else's
 * thread, so `/live`, `/sessions` and every other route keep answering while one
 * builds. The jobs are named rather than arbitrary: this file holds no
 * projection logic of its own to drift from `local-projection.ts`, and a worker
 * that could run any function handed to it would be a worse boundary, not a more
 * flexible one.
 *
 * Why a build folds the whole window and keeps no per-day aggregates. They could
 * not reproduce the same numbers, for four reasons:
 *
 *   - Past days change. `measuredSessionIds`, the never-repo ledger and the
 *     `local_session` row each decide how an old event counts, and a later event
 *     or a ledger write moves all three retroactively.
 *   - Performance state and the cumulative token carriers are sequential: a day's
 *     share depends on what the session did before that day.
 *   - A window starts and ends in the middle of a day, so its two edge days would
 *     be folded from events anyway.
 *   - Cost is summed in floating point, and summing by day first changes the last
 *     digits.
 *
 * Adding a projection is one entry in `ProjectionJob` and one case below.
 */

import { lstatSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";
import type { PrivateResourceReadiness, ProjectMerges } from "@seorak/types";
import { buildLocalAccountsSnapshot } from "./accounts-snapshot.ts";
import { jsonBody } from "./json-body.ts";
import {
  buildLocalDeveloperModel,
  buildLocalDeveloperModelOn,
  buildLocalOverview,
  buildLocalOverviewOn,
  buildLocalPeriodFold,
  buildLocalPeriodFoldOn,
  buildLocalReplay,
  buildLocalScoreboardFold,
  buildLocalScoreboardFoldOn,
  buildLocalSessionOutcome,
  LocalReplayTooLargeError,
  LocalSessionOutcomeTooLargeError,
} from "./local-projection.ts";
import type { LocalIntegrationReadScope } from "./local-integration-store.ts";
import { readPrivateOutcome, readPrivateReplayLens } from "./local-private-queries.ts";
import type { PrivateSessionReadJob } from "./local-private-queries/session-read.ts";
import { readPrivateReceipt } from "./local-private-queries/verify.ts";
import { buildCliVerify } from "./local-readings/cli-verify.ts";
import { readLocalResourceReadiness } from "./local-resource-readiness.ts";
import { openLocalHistory } from "./local-store.ts";
import { forbidHistoryUpgrade } from "./local-store/schema.ts";
import { localHistoryDatabasePath } from "./paths.ts";

/**
 * `directory` is `string | null` rather than optional across this boundary.
 * `exactOptionalPropertyTypes` makes "absent" and "explicitly undefined"
 * different types, and structured clone does not preserve that distinction, so
 * the wire carries null and each case re-widens it into an absent property.
 */
export type ProjectionJob =
  | {
      kind: "overview";
      directory: string | null;
      /** The instant the window is anchored at, which is when the job was given to
       *  the worker and not when it was asked for. Explicit rather than ambient:
       *  a worker has its OWN clock, so a caller that pinned `Date.now` on the
       *  main thread would otherwise be silently ignored here, and the window a
       *  snapshot covers would not be reproducible from the request. */
      nowMs: number;
      rangeDays: number;
      archivedRepoIds: string[];
      merges: ProjectMerges;
      timeZone: string | null;
      isCalendar: boolean;
    }
  | {
      kind: "developerModel";
      directory: string | null;
      nowMs: number;
      rangeDays: number;
      repoId: string | null;
      merges: ProjectMerges;
    }
  | {
      kind: "period" | "scoreboard";
      directory: string | null;
      nowMs: number;
      rangeDays: number;
      /** What the read may reach. Whose read it is stays on the thread that
       *  admitted it. */
      boundary: LocalIntegrationReadScope;
    }
  | {
      kind: "replay" | "outcome";
      directory: string | null;
      sessionId: string;
      rowBudget: number | null;
      /** `body` answers with the bytes of the response. A long replay is 21 MB, and
       *  the thread that answers would spend 400 ms on receiving it as an object and
       *  turning it into text. */
      as: "body" | "value";
    }
  | {
      kind: "verify";
      directory: string | null;
      nowMs: number;
      sessionId: string;
      /** The machine's readiness when the read was asked for, and the repository it is
       *  about. A scan that ends while the read waits is newer than `nowMs`, and would
       *  count as stale. */
      repoId: string | null;
      resources: PrivateResourceReadiness;
    }
  | {
      /** The calls of a week are read for it. The session files of each Claude Code
       *  profile are listed by the first read of a worker, and again after a minute. */
      kind: "accounts";
      directory: string | null;
      homeDir: string | null;
      nowMs: number;
    }
  | PrivateSessionReadJob;

export interface ProjectionWorkerRequest {
  id: number;
  job: ProjectionJob;
  /** Whether the thread that asks may upgrade the local history itself. */
  mayUpgradeHistory: boolean;
}

export type ProjectionWorkerResponse =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; message: string; tooLarge?: SessionTooLarge };

/** A session over its row budget. That is the read's answer, not a worker that failed. */
export interface SessionTooLarge {
  kind: "replay" | "outcome";
  projectedRows: number;
  rowBudget: number;
}

function sessionTooLarge(error: unknown): { tooLarge?: SessionTooLarge } {
  const kind =
    error instanceof LocalReplayTooLargeError
      ? "replay"
      : error instanceof LocalSessionOutcomeTooLargeError
        ? "outcome"
        : null;
  if (kind === null) return {};
  const { projectedRows, rowBudget } = error as LocalReplayTooLargeError;
  return { tooLarge: { kind, projectedRows, rowBudget } };
}

/** What a worker says. It says that it is ready once, when it listens. */
export type ProjectionWorkerMessage = { ready: true } | ProjectionWorkerResponse;

function directoryOption(
  directory: string | null,
): { directory: string } | Record<string, never> {
  return directory === null ? {} : { directory };
}

interface CachedWorkerDb {
  path: string;
  stamp: string;
  db: DatabaseSync;
}

let cachedWorkerDb: CachedWorkerDb | null = null;

function fileInodeStamp(path: string): string | null {
  try {
    const stat = lstatSync(path);
    return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
  } catch {
    return null;
  }
}

function ownerMayWrite(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat === undefined || (stat.mode & 0o200) !== 0;
}

function workerHistoryDb(directory: string | null): DatabaseSync | null {
  if (parentPort === null) return null;
  const dir = directory === null ? undefined : directory;
  const path = localHistoryDatabasePath(dir);
  const stamp = fileInodeStamp(path);
  if (
    cachedWorkerDb !== null &&
    cachedWorkerDb.path === path &&
    stamp !== null &&
    cachedWorkerDb.stamp === stamp
  ) {
    return cachedWorkerDb.db;
  }
  if (cachedWorkerDb !== null) {
    try {
      cachedWorkerDb.db.close();
    } catch {
      // Best-effort close before reopening a rotated or replaced database.
    }
    cachedWorkerDb = null;
  }
  // One opened while the history is read-only would keep the whole process from
  // writing after it is writable again, so such a job opens and closes its own.
  if (!ownerMayWrite(path)) return null;
  const db = openLocalHistory(dir);
  const openedStamp = fileInodeStamp(path);
  if (openedStamp !== null) {
    cachedWorkerDb = { path, stamp: openedStamp, db };
    return db;
  }
  return db;
}

export function runProjectionJob(job: ProjectionJob): unknown {
  if (job.kind === "replay" || job.kind === "outcome") {
    const read = job.kind === "replay" ? buildLocalReplay : buildLocalSessionOutcome;
    const value = read(job.sessionId, {
      ...directoryOption(job.directory),
      rowBudget: job.rowBudget,
    });
    return value === null || job.as === "value" ? value : jsonBody(value);
  }
  if (job.kind === "privateSession") {
    const { reading } = job;
    if (reading.of === "outcome") return readPrivateOutcome(job);
    return reading.of === "receipt" ? readPrivateReceipt(job) : readPrivateReplayLens(job, reading);
  }
  if (job.kind === "verify") {
    return buildCliVerify({
      ...directoryOption(job.directory),
      sessionId: job.sessionId,
      skipGit: true,
      nowMs: job.nowMs,
      readResources: (input) =>
        input.repoId === job.repoId ? job.resources : readLocalResourceReadiness(input),
    });
  }
  if (job.kind === "accounts") {
    return buildLocalAccountsSnapshot({
      ...directoryOption(job.directory),
      ...(job.homeDir === null ? {} : { homeDir: job.homeDir }),
      now: new Date(job.nowMs),
    });
  }
  const pooled = workerHistoryDb(job.directory);
  switch (job.kind) {
    case "overview":
      if (pooled !== null) {
        return buildLocalOverviewOn(pooled, {
          ...directoryOption(job.directory),
          nowMs: job.nowMs,
          rangeDays: job.rangeDays,
          archivedRepoIds: new Set(job.archivedRepoIds),
          merges: job.merges,
          ...(job.timeZone === null ? {} : { timeZone: job.timeZone }),
          ...(job.isCalendar ? { period: "calendar" as const } : {}),
        });
      }
      return buildLocalOverview({
        ...directoryOption(job.directory),
        nowMs: job.nowMs,
        rangeDays: job.rangeDays,
        archivedRepoIds: new Set(job.archivedRepoIds),
        merges: job.merges,
        ...(job.timeZone === null ? {} : { timeZone: job.timeZone }),
        ...(job.isCalendar ? { period: "calendar" as const } : {}),
      });
    case "developerModel":
      if (pooled !== null) {
        return buildLocalDeveloperModelOn(pooled, {
          ...directoryOption(job.directory),
          nowMs: job.nowMs,
          rangeDays: job.rangeDays,
          repoId: job.repoId,
          merges: job.merges,
        });
      }
      return buildLocalDeveloperModel({
        ...directoryOption(job.directory),
        nowMs: job.nowMs,
        rangeDays: job.rangeDays,
        repoId: job.repoId,
        merges: job.merges,
      });
    case "period":
    case "scoreboard": {
      const options = {
        ...directoryOption(job.directory),
        nowMs: job.nowMs,
        rangeDays: job.rangeDays,
        boundary: job.boundary,
      };
      if (job.kind === "scoreboard") {
        return pooled !== null
          ? buildLocalScoreboardFoldOn(pooled, options)
          : buildLocalScoreboardFold(options);
      }
      return pooled !== null
        ? buildLocalPeriodFoldOn(pooled, options)
        : buildLocalPeriodFold(options);
    }
  }
  // From a daemon of another version than this file, which then folds it itself.
  throw new Error(`unknown projection job ${String((job as { kind: unknown }).kind)}`);
}

// `parentPort` is null when this module is loaded on the main thread, which the
// tests do to reach `runProjectionJob` and the types. Staying silent there keeps
// the module importable without a worker host.
parentPort?.on("message", (request: ProjectionWorkerRequest) => {
  try {
    if (!request.mayUpgradeHistory) forbidHistoryUpgrade();
    const value = runProjectionJob(request.job);
    const response: ProjectionWorkerResponse = {
      id: request.id,
      ok: true,
      value,
    };
    parentPort?.postMessage(response, value instanceof Uint8Array ? [value.buffer as ArrayBuffer] : []);
  } catch (error) {
    // The message crosses a thread boundary, so send a string rather than an
    // Error: only the message survives structured clone intact, and the caller
    // falls back to an inline build anyway.
    const response: ProjectionWorkerResponse = {
      id: request.id,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      ...sessionTooLarge(error),
    };
    parentPort?.postMessage(response);
  }
});
const listening: ProjectionWorkerMessage = { ready: true };
parentPort?.postMessage(listening);
