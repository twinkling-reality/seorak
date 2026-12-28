/**
 * Shared snapshot boundary, metadata, session visibility, and project scoping
 * helpers for local private queries.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  INTEGRATION_API_VERSION,
  WIDEST_OVERVIEW_RANGE_DAYS,
  partialField,
  type ExternalProjectRef,
  type ExternalSessionRef,
  type IntegrationCoverage,
  type IntegrationDateRange,
  type IntegrationReadMetadata,
  type PrivateSessionSummaryDto,
  type SessionCapabilities,
  type WithUsageCounting,
} from "@seorak/types";
import {
  assertLocalIntegrationCredentialStands,
  assertLocalIntegrationPersonalAuthority,
  ensureLocalIntegrationProjectRefIn,
  ensureLocalIntegrationSessionRefIn,
  localIntegrationObservedWindowIn,
  readLocalIntegrationSessionIn,
  resolveLocalIntegrationSessionRefIn,
  type LocalIntegrationPrincipal,
  type LocalIntegrationReadBoundary,
  type LocalIntegrationReadScope,
} from "../local-integration-store.ts";
import { readLocalSessionMachineStartsIn } from "../local-machine-store.ts";
import { localSessionRowToSummary } from "../local-projection.ts";
import { withReadSnapshot } from "../local-readings/history.ts";
import { DAY_MS, FRESHNESS_MS } from "../local-readings/time.ts";
import {
  openLocalHistory,
  readLocalSessionLaunchersIn,
  type LocalSessionRow,
} from "../local-store.ts";
import { isRunInsideOn } from "../local-store/run-dates.ts";
import type { LocalResourceReadinessReader } from "../local-resource-readiness.ts";


export const LOCAL_PRIVATE_REPLAY_ROW_BUDGET = 10_000;

export interface LocalPrivateQueryOptions {
  directory?: string;
  /** The instant of the answer. A read whose fold waits for its turn asks a clock
   *  again when the fold starts; a date holds for the whole read. */
  now?: Date | (() => Date);
  /** Usage-limit rows examined per read; tests lower it to reach the budget. */
  usageLimitRowBudget?: number;
  /** Optional injectable read-only resource readiness reader for tests. */
  readResources?: LocalResourceReadinessReader;
}

export interface LocalBoundary extends LocalIntegrationReadBoundary {
  restricted: boolean;
}

export function queryNow(
  principal: LocalIntegrationPrincipal,
  proposed: LocalPrivateQueryOptions["now"],
): Date {
  const instant = typeof proposed === "function" ? proposed() : proposed;
  return new Date(Math.max(
    instant?.getTime() ?? Date.now(),
    Date.parse(principal.authorizedAt),
  ));
}

export type LocalDatabase = import("node:sqlite").DatabaseSync;

/**
 * One connection for the whole query, opened and closed exactly once.
 *
 * Split out of `querySnapshot` so a query that must WRITE something before it
 * reads can do both on the same connection without opening a second one, as
 * `queryLocalPrivatePreflight` does.
 */
export function withQueryConnection<T>(
  directory: string | undefined,
  operation: (database: LocalDatabase) => T,
): T {
  const database = openLocalHistory(directory);
  try {
    return operation(database);
  } finally {
    database.close();
  }
}

/**
 * A READ transaction, and deliberately not the write transaction this used to
 * open.
 *
 * `BEGIN IMMEDIATE` takes SQLite's write lock at the first statement and holds
 * it until COMMIT. That was invisible while these callbacks were short, and it
 * stopped being invisible when `queryLocalPrivatePeriod` folded the whole
 * overview inside one: measured on the author's 345,764-row history on
 * 2026-09-09, `buildLocalOverviewProjectionOn` takes 2,312 ms at 90 days and
 * 2,568 ms at 30, so an API read held the write lock for two and a half seconds.
 * The collector's own capture appends queue behind that lock and start failing
 * once the 5,000 ms `busy_timeout` in `openLocalHistory` expires. A read that
 * can cost the user their capture is a correctness defect wearing a performance
 * defect's clothes.
 *
 * `BEGIN DEFERRED` takes a READ snapshot at the first read and holds THAT, which
 * is the property these callbacks actually need: every row a query folds comes
 * from one instant, so a page and its metadata cannot disagree. In WAL mode a
 * reader does not block a writer at all, so capture keeps appending underneath.
 *
 * The provenance assertion stays INSIDE the snapshot, because what it certifies
 * is the shape of the rows being read, not the shape of the file at some other
 * moment.
 */
export function querySnapshotOn<T>(
  database: LocalDatabase,
  operation: (database: LocalDatabase) => T,
): T {
  return withReadSnapshot(database, (snapshot) => {
    assertLocalIntegrationPersonalAuthority(snapshot);
    return operation(snapshot);
  });
}

/**
 * The short write transaction, held for one statement rather than across a fold.
 *
 * `ensureLocalIntegrationProjectRefIn` is the only write reached through THESE
 * helpers, which is a narrower claim than it first looks and is the one that
 * matters: it is an `INSERT OR IGNORE` plus a `SELECT`, so giving it its own
 * transaction is what lets the read above stop being one. The private query
 * layer does write elsewhere. `listLocalIntegrationSessionPage` opens its own
 * connection and its own `BEGIN IMMEDIATE` around a cursor clock update and
 * per-row reference inserts, and it never passes through here.
 *
 * This is the fifth two-line copy of the same helper in this package
 * (`local-store.ts`, `local-sync-store.ts`, `local-integration-store.ts` and
 * `session-cursors.ts` hold the others, all module-private). Folding the five
 * into one is a change of its own; it is not this one.
 */
export function queryWriteStepOn<T>(
  database: LocalDatabase,
  operation: (database: LocalDatabase) => T,
): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation(database);
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the write failure.
    }
    throw error;
  }
}

export function querySnapshot<T>(
  directory: string | undefined,
  operation: (database: LocalDatabase) => T,
): T {
  return withQueryConnection(directory, (database) =>
    querySnapshotOn(database, operation),
  );
}

export function isoDate(value: string): string {
  return value.slice(0, 10);
}

export function dateRange(from: string, through: string): IntegrationDateRange {
  return { from: isoDate(from), through: isoDate(through) };
}

export function boundaryFor(
  principal: LocalIntegrationPrincipal,
  now: Date,
  requestedDays: number = WIDEST_OVERVIEW_RANGE_DAYS,
): LocalBoundary {
  const requestedSince = new Date(now.getTime() - requestedDays * DAY_MS).toISOString();
  const requestedUntil = now.toISOString();
  const readableSince = [requestedSince, principal.restrictions.dataNotBefore]
    .filter((value): value is string => value !== null)
    .sort()
    .at(-1)!;
  const readableUntil = [requestedUntil, principal.restrictions.dataNotAfter]
    .filter((value): value is string => value !== null)
    .sort()[0]!;
  return {
    credentialId: principal.credentialId,
    repoId: principal.restrictions.repoId,
    requestedSince,
    requestedUntil,
    confidentialSince: principal.restrictions.dataNotBefore,
    confidentialUntil: principal.restrictions.dataNotAfter,
    restricted: readableSince !== requestedSince || readableUntil !== requestedUntil,
  };
}

/** The rows a boundary reaches, for a fold that must not learn whose read it is. */
export function readScopeOf(boundary: LocalBoundary): LocalIntegrationReadScope {
  return {
    repoId: boundary.repoId,
    requestedSince: boundary.requestedSince,
    requestedUntil: boundary.requestedUntil,
    confidentialSince: boundary.confidentialSince,
    confidentialUntil: boundary.confidentialUntil,
  };
}

/** The instant a private read is answered for, and what it may reach at that instant. */
export interface PrivateWindow {
  now: Date;
  boundary: LocalBoundary;
}

export function privateWindow(
  principal: LocalIntegrationPrincipal,
  rangeDays: number,
  options: LocalPrivateQueryOptions,
): PrivateWindow {
  const now = queryNow(principal, options.now);
  return { now, boundary: boundaryFor(principal, now, rangeDays) };
}

/**
 * The window of a fold that waits for its turn, opened when the fold starts.
 *
 * A session whose newest event is later than the end of the window is left out of it
 * whole, so a window fixed at admission would lose every session that went on working
 * while the read waited. `opened` is what the answer describes: a read has one
 * instant, and it is the one its rows were read for. A credential whose last date
 * passed during the wait is restricted by then, as it is for a read that arrives then.
 */
export function windowAtFoldStart(
  admitted: PrivateWindow,
  principal: LocalIntegrationPrincipal,
  rangeDays: number,
  options: LocalPrivateQueryOptions,
  repoId: string | null,
) {
  let opened = admitted;
  return {
    open() {
      opened = privateWindow(principal, rangeDays, options);
      return {
        nowMs: opened.now.getTime(),
        rangeDays,
        boundary: { ...readScopeOf(opened.boundary), repoId },
      };
    },
    opened: () => opened,
  };
}

/** The end of a read that waited: its credential must stand when the answer leaves. */
export function assertStandsNow(
  principal: LocalIntegrationPrincipal,
  options: LocalPrivateQueryOptions,
): void {
  assertLocalIntegrationCredentialStands(principal, {
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    nowMs: queryNow(principal, options.now).getTime(),
  });
}

export function metadata(
  boundary: LocalBoundary,
  generatedAt: Date,
  options: {
    matched: number;
    included: number;
    observedFrom: string | null;
    observedThrough: string | null;
    unavailable?: "not-captured" | "not-retained" | "not-yet-computed" |
      "outside-credential-restriction" | "temporarily-unavailable" | "result-limit";
    limited?: boolean;
    dataThrough?: string | null;
  },
): IntegrationReadMetadata {
  const unavailable = options.unavailable !== undefined;
  const omissions = [
    ...(boundary.restricted ? (["credential-restriction"] as const) : []),
    ...(options.limited ? (["result-limit"] as const) : []),
  ];
  const coverage: IntegrationCoverage = {
    requested: dateRange(boundary.requestedSince, boundary.requestedUntil),
    observed: options.observedFrom && options.observedThrough
      ? dateRange(options.observedFrom, options.observedThrough)
      : null,
    matchedSessionCount: options.matched,
    includedSessionCount: options.included,
    complete: !unavailable && omissions.length === 0,
    omissions,
  };
  return {
    apiVersion: INTEGRATION_API_VERSION,
    availability: unavailable
      ? { state: "unavailable", reason: options.unavailable! }
      : options.limited || boundary.restricted
        ? {
            state: "partial",
            reason: options.limited ? "result-limit" : "outside-credential-restriction",
          }
        : { state: "available", reason: null },
    coverage,
    freshness: {
      state: "fresh",
      generatedAt: generatedAt.toISOString(),
      dataThrough: options.dataThrough ?? options.observedThrough,
      staleAt: new Date(generatedAt.getTime() + FRESHNESS_MS).toISOString(),
    },
  };
}

export function sessionSummary(
  row: LocalSessionRow,
  sessionRef: ExternalSessionRef,
  projectRef: ExternalProjectRef,
  nowMs: number,
  declaredCapabilities: SessionCapabilities | undefined,
  launcher: string | null,
  startedIntoFullMachine: boolean | null,
): WithUsageCounting<PrivateSessionSummaryDto> {
  const summary = localSessionRowToSummary(row, nowMs, null, declaredCapabilities);
  return {
    sessionRef,
    projectRef,
    agent: summary.agent,
    status: summary.status === "ended" ? "ended" : "active",
    startedAt: summary.startedAt,
    endedAt: row.endedAt,
    elapsedSeconds: summary.elapsedSeconds,
    toolCallCount: summary.toolCallCount,
    promptCount: null,
    costUsd: summary.costUsd,
    ...partialField(summary.partial),
    launcher,
    startedIntoFullMachine,
    ...(summary.usageCountedSince !== undefined
      ? { usageCountedSince: summary.usageCountedSince }
      : {}),
  };
}

export function withSnapshotBoundary(
  current: LocalBoundary,
  snapshot: LocalIntegrationReadBoundary,
): LocalBoundary {
  const readableSince = [snapshot.requestedSince, snapshot.confidentialSince]
    .filter((value): value is string => value !== null)
    .sort()
    .at(-1)!;
  const readableUntil = [snapshot.requestedUntil, snapshot.confidentialUntil]
    .filter((value): value is string => value !== null)
    .sort()[0]!;
  return {
    ...current,
    ...snapshot,
    restricted:
      readableSince !== snapshot.requestedSince || readableUntil !== snapshot.requestedUntil,
  };
}


export type Lookup<Boundary = LocalBoundary> =
  | { visible: true; session: LocalSessionRow; boundary: Boundary }
  | {
      visible: false;
      boundary: Boundary;
      cause: "not-captured" | "not-retained" | "outside-credential-restriction";
    };

export function visibleSessionOn(
  database: DatabaseSync,
  principal: LocalIntegrationPrincipal,
  sessionRef: ExternalSessionRef,
  now: Date,
): Lookup {
  const boundary = boundaryFor(principal, now);
  const sessionId = resolveLocalIntegrationSessionRefIn(database, sessionRef);
  const session = sessionId === null
    ? null
    : readLocalIntegrationSessionIn(database, sessionId);
  if (session === null) return { visible: false, boundary, cause: "not-retained" };
  return visibilityOf(database, session, boundary, now);
}

/**
 * The credential's restrictions applied to one found session. Shared by the
 * sessionRef lookup and the native-identity resolve, so both refuse exactly the
 * same sessions. Only the first says why.
 */
export function visibilityOf<Boundary extends LocalIntegrationReadScope & { restricted: boolean }>(
  database: DatabaseSync,
  session: LocalSessionRow,
  boundary: Boundary,
  now: Date,
): Lookup<Boundary> {
  if (boundary.repoId !== null && session.repoId !== boundary.repoId) {
    return { visible: false, boundary, cause: "outside-credential-restriction" };
  }
  const dates = { since: boundary.confidentialSince, until: boundary.confidentialUntil };
  if (!isRunInsideOn(database, session.sessionId, dates, now.toISOString())) {
    return { visible: false, boundary, cause: "outside-credential-restriction" };
  }
  if (
    session.lastEventAt < boundary.requestedSince ||
    session.lastEventAt > boundary.requestedUntil
  ) {
    return {
      visible: false,
      boundary,
      cause: boundary.restricted ? "outside-credential-restriction" : "not-retained",
    };
  }
  return { visible: true, session, boundary };
}

export function resolveProjectRefOn(
  database: LocalDatabase,
  projectRef: string,
): string | null {
  if (!/^prj_[0-9a-f]{32}$/.test(projectRef)) return null;
  const row = database
    .prepare("SELECT repo_id FROM local_integration_project_ref WHERE external_ref = ?")
    .get(projectRef) as { repo_id?: unknown } | undefined;
  return row ? String(row.repo_id) : null;
}

export type ScopedProjectResolution =
  | {
      ok: true;
      effectiveRepoId: string | null;
      explicitProjectRef: ExternalProjectRef | null;
    }
  | {
      ok: false;
      cause: "not-retained" | "outside-credential-restriction";
      projectRef: ExternalProjectRef | null;
    };

export function resolveScopedProjectOn(
  database: LocalDatabase,
  principal: LocalIntegrationPrincipal,
  requestedProjectRef: string | null | undefined,
): ScopedProjectResolution {
  const restrictedRepoId = principal.restrictions.repoId;
  if (requestedProjectRef !== undefined && requestedProjectRef !== null) {
    const resolvedRepoId = resolveProjectRefOn(database, requestedProjectRef);
    if (resolvedRepoId === null) {
      return {
        ok: false,
        cause: restrictedRepoId !== null ? "outside-credential-restriction" : "not-retained",
        projectRef: requestedProjectRef,
      };
    }
    if (restrictedRepoId !== null && restrictedRepoId !== resolvedRepoId) {
      return {
        ok: false,
        cause: "outside-credential-restriction",
        projectRef: requestedProjectRef,
      };
    }
    return {
      ok: true,
      effectiveRepoId: resolvedRepoId,
      explicitProjectRef: requestedProjectRef,
    };
  }
  return {
    ok: true,
    effectiveRepoId: restrictedRepoId,
    explicitProjectRef: null,
  };
}
