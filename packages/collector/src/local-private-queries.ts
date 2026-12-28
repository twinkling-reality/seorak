/**
 * local-private-queries.ts - public facade for local private integration and
 * MCP queries.
 *
 * The period, outcome and replay lens queries are in this module, and the others
 * under `./local-private-queries/`. `scripts/check-plane-work.mjs` follows both.
 */
import {
  INTEGRATION_REPLAY_LENSES,
  SESSION_OUTCOME_MAX_ROWS,
  type ExternalSessionRef,
  type PrivateOutcomeDto,
  type PrivatePeriodDto,
  type PrivateReplayLensDto,
  type PrivateReplayLensName,
} from "@seorak/types";
import {
  assertLocalIntegrationPersonalAuthority,
  ensureLocalIntegrationProjectRefIn,
  type LocalIntegrationPrincipal,
} from "./local-integration-store.ts";
import { buildLocalIntegrationReplayLens } from "./local-integration-replay-lenses.ts";
import {
  buildLocalPeriodFold,
  buildLocalReplayOnDatabase,
  buildLocalSessionOutcomeOnDatabase,
} from "./local-projection.ts";
import {
  loadPrivateSession,
  readPrivateSession,
  type PrivateSessionReadJob,
} from "./local-private-queries/session-read.ts";
import { serveProjection } from "./local-plane/projection-serve.ts";
import {
  LOCAL_PRIVATE_REPLAY_ROW_BUDGET,
  assertStandsNow,
  dateRange,
  metadata,
  privateWindow,
  queryWriteStepOn,
  windowAtFoldStart,
  withQueryConnection,
  type LocalPrivateQueryOptions,
  type PrivateWindow,
} from "./local-private-queries/shared.ts";

export {
  LOCAL_PRIVATE_REPLAY_ROW_BUDGET,
  type LocalPrivateQueryOptions,
};

export { LOCAL_USAGE_LIMIT_ROWS_SQL } from "./local-readings/quota.ts";
export { deriveRunVerificationReceiptFromToolCalls } from "./local-readings/verification.ts";

export { queryLocalPrivateUsageLimits } from "./local-private-queries/usage-limits.ts";

export {
  queryLocalPrivateLive,
  queryLocalPrivateProjects,
  queryLocalPrivateResolveSession,
  queryLocalPrivateSessions,
} from "./local-private-queries/sessions.ts";

export { queryLocalPrivatePreflight } from "./local-private-queries/preflight.ts";
export { queryLocalPrivateVerifyRun } from "./local-private-queries/verify.ts";
export { queryLocalPrivateRepoScoreboard } from "./local-private-queries/scoreboard.ts";

const hasRestriction = ({ restrictions }: LocalIntegrationPrincipal): boolean =>
  restrictions.repoId !== null ||
  restrictions.dataNotBefore !== null ||
  restrictions.dataNotAfter !== null;

export async function queryLocalPrivatePeriod(
  principal: LocalIntegrationPrincipal,
  rangeDays: 7 | 30 | 90,
  options: LocalPrivateQueryOptions = {},
): Promise<PrivatePeriodDto> {
  const admitted = privateWindow(principal, rangeDays, options);
  const projectRef = withQueryConnection(options.directory, (database) => {
    // Provenance FIRST, and outside both transactions, so a history whose
    // authority shape has changed is refused before this query writes anything.
    // That ordering is what it was inside the single write transaction, and the
    // suite pins it: "reasserts Personal authority at every canonical query
    // entrypoint" expects the throw from this entry point too.
    assertLocalIntegrationPersonalAuthority(database);
    // The project reference is an allocation, not a measurement: an
    // `INSERT OR IGNORE` plus a `SELECT`, idempotent per repo. It takes the
    // write lock on its own and gives it straight back, which is the whole
    // point of separating it from the fold below.
    //
    // Separating it also makes the allocation DURABLE across a failed fold,
    // where the single transaction used to roll it back. That is deliberate and
    // harmless: the reference is an idempotent per-repo identifier, not a
    // measurement, so a committed one that no response ever carried is simply
    // the id the next call will be handed.
    const restrictedRepoId = principal.restrictions.repoId;
    return restrictedRepoId === null
      ? null
      : queryWriteStepOn(database, (writable) =>
          ensureLocalIntegrationProjectRefIn(
            writable,
            restrictedRepoId,
            admitted.now.toISOString(),
          ),
        );
  });
  const restrictedAnswer = (at: PrivateWindow): PrivatePeriodDto => ({
    ...metadata(at.boundary, at.now, {
      matched: 0,
      included: 0,
      observedFrom: null,
      observedThrough: null,
      unavailable: "outside-credential-restriction",
    }),
    period: dateRange(at.boundary.requestedSince, at.boundary.requestedUntil),
    projectRef,
    metrics: null,
    performance: null,
  });
  // A restricted credential reads nothing, so it opens no snapshot. The
  // answer is the boundary and the reference, both already in hand.
  if (admitted.boundary.restricted) return restrictedAnswer(admitted);

  // The fold leaves this thread, so capture and every other request go on while
  // it runs. What it is told is the scope of the read. The credential stays here.
  const window = windowAtFoldStart(
    admitted,
    principal,
    rangeDays,
    options,
    principal.restrictions.repoId,
  );
  const { value: fold } = await serveProjection(
    "period",
    options.directory,
    { rangeDays },
    () => ({ kind: "period", directory: options.directory ?? null, ...window.open() }),
    () =>
      buildLocalPeriodFold({
        ...(options.directory === undefined ? {} : { directory: options.directory }),
        ...window.open(),
      }),
    // The answer is this request's own.
    { memo: false },
  );
  const { now, boundary } = window.opened();
  assertStandsNow(principal, options);
  if (boundary.restricted) return restrictedAnswer({ now, boundary });
  return {
    ...metadata(boundary, now, {
      matched: fold.observed.count,
      included: fold.observed.count,
      observedFrom: fold.observed.first,
      observedThrough: fold.observed.last,
      dataThrough: fold.observed.last,
    }),
    period: dateRange(boundary.requestedSince, boundary.requestedUntil),
    projectRef,
    metrics: fold.metrics,
    performance: hasRestriction(principal) ? null : fold.performance,
  };
}


/** The rows of `queryLocalPrivateOutcome`, wherever they are read. */
export function readPrivateOutcome(job: PrivateSessionReadJob) {
  return readPrivateSession(job, (database, session) =>
    buildLocalSessionOutcomeOnDatabase(database, session.sessionId, {
      nowMs: job.nowMs,
      rowBudget: SESSION_OUTCOME_MAX_ROWS,
      dates: { since: job.boundary.confidentialSince, until: job.boundary.confidentialUntil },
    }),
  );
}

export async function queryLocalPrivateOutcome(
  principal: LocalIntegrationPrincipal,
  sessionRef: ExternalSessionRef,
  options: LocalPrivateQueryOptions = {},
): Promise<PrivateOutcomeDto> {
  const read = await loadPrivateSession(
    principal,
    sessionRef,
    { of: "outcome" },
    options,
    readPrivateOutcome,
  );
  if (!read.visible) {
    return {
      ...metadata(read.boundary, read.now, {
        matched: 0,
        included: 0,
        observedFrom: null,
        observedThrough: null,
        unavailable: read.cause,
      }),
      sessionRef,
      outcome: null,
    };
  }
  const { session, value: outcome } = read;
  return {
    ...metadata(read.boundary, read.now, {
      matched: 1,
      included: outcome === null ? 0 : 1,
      observedFrom: session.lastEventAt,
      observedThrough: session.lastEventAt,
      ...(outcome === null ? { unavailable: "not-yet-computed" as const } : {}),
    }),
    sessionRef,
    outcome: outcome === null
      ? null
      : {
          commitsLanded: outcome.commitsLanded,
          uncommitted: outcome.uncommitted,
          lineSurvival: outcome.lineSurvival,
          errorCount: outcome.errorCount,
          firstErrorAt: outcome.firstErrorAt,
          endReason: outcome.endReason,
        },
  };
}

/** The rows of `queryLocalPrivateReplayLens`, wherever they are read. */
export function readPrivateReplayLens(
  job: PrivateSessionReadJob,
  { sessionRef, lens }: { sessionRef: ExternalSessionRef; lens: PrivateReplayLensName },
) {
  return readPrivateSession(job, (database, session) => {
    // `kinds: "replay"` in so many words. A credentialed third party reads the
    // hosted lens, `REPLAY_KIND_PREDICATE` and nothing else, which is narrower
    // than the first-party all-event sequence the plane serves. It used to be
    // implied by passing a row budget; implying it meant the plane could not
    // bound its own read without also changing the answer.
    const replay = buildLocalReplayOnDatabase(database, session.sessionId, {
      kinds: "replay",
      nowMs: job.nowMs,
      rowBudget: LOCAL_PRIVATE_REPLAY_ROW_BUDGET,
      dates: { since: job.boundary.confidentialSince, until: job.boundary.confidentialUntil },
      integrationMeasurements: true,
    });
    return replay === null ? null : buildLocalIntegrationReplayLens(replay, sessionRef, lens);
  });
}

export async function queryLocalPrivateReplayLens(
  principal: LocalIntegrationPrincipal,
  sessionRef: ExternalSessionRef,
  lens: PrivateReplayLensName,
  options: LocalPrivateQueryOptions = {},
): Promise<PrivateReplayLensDto> {
  if (!(INTEGRATION_REPLAY_LENSES as readonly string[]).includes(lens)) {
    throw new TypeError("unsupported integration Replay lens");
  }
  const read = await loadPrivateSession(
    principal,
    sessionRef,
    { of: "replay", sessionRef, lens },
    options,
    (job) => readPrivateReplayLens(job, { sessionRef, lens }),
  );
  if (!read.visible) {
    return {
      ...metadata(read.boundary, read.now, {
        matched: 0,
        included: 0,
        observedFrom: null,
        observedThrough: null,
        unavailable: read.cause,
      }),
      result: null,
    };
  }
  const { session, value: result } = read;
  return {
    ...metadata(read.boundary, read.now, {
      matched: 1,
      included: result === null ? 0 : 1,
      observedFrom: session.lastEventAt,
      observedThrough: session.lastEventAt,
      ...(result === null ? { unavailable: "not-retained" as const } : {}),
    }),
    result,
  };
}
