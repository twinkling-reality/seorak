/**
 * Local private repo scoreboard query aggregating agent/model/verification
 * integrity, rework, rescue, survival, and cost metrics over a date window.
 */
import type { ExternalProjectRef, PrivateRepoScoreboardDto } from "@seorak/types";
import {
  assertLocalIntegrationPersonalAuthority,
  ensureLocalIntegrationProjectRefIn,
  type LocalIntegrationPrincipal,
} from "../local-integration-store.ts";
import { serveProjection } from "../local-plane/projection-serve.ts";
import { buildLocalScoreboardFold } from "../local-projection.ts";
import {
  assertStandsNow,
  dateRange,
  metadata,
  privateWindow,
  querySnapshotOn,
  queryWriteStepOn,
  resolveScopedProjectOn,
  windowAtFoldStart,
  withQueryConnection,
  type LocalPrivateQueryOptions,
  type PrivateWindow,
} from "./shared.ts";


export async function queryLocalPrivateRepoScoreboard(
  principal: LocalIntegrationPrincipal,
  input: { rangeDays?: 7 | 30 | 90; projectRef?: ExternalProjectRef | null } = {},
  options: LocalPrivateQueryOptions = {},
): Promise<PrivateRepoScoreboardDto> {
  const rangeDays = input.rangeDays ?? 30;
  const admitted = privateWindow(principal, rangeDays, options);

  const { scoped, projectRef } = withQueryConnection(options.directory, (database) => {
    assertLocalIntegrationPersonalAuthority(database);

    const scoped = querySnapshotOn(database, (snapshot) =>
      resolveScopedProjectOn(snapshot, principal, input.projectRef),
    );
    if (!scoped.ok) return { scoped, projectRef: scoped.projectRef };
    const { effectiveRepoId, explicitProjectRef } = scoped;
    if (explicitProjectRef !== null || effectiveRepoId === null) {
      return { scoped, projectRef: explicitProjectRef };
    }
    return {
      scoped,
      projectRef: queryWriteStepOn(database, (writer) =>
        ensureLocalIntegrationProjectRefIn(writer, effectiveRepoId, admitted.now.toISOString()),
      ),
    };
  });
  const unavailable = (
    at: PrivateWindow,
    cause: "not-retained" | "outside-credential-restriction",
  ): PrivateRepoScoreboardDto => ({
    ...metadata(at.boundary, at.now, {
      matched: 0,
      included: 0,
      observedFrom: null,
      observedThrough: null,
      unavailable: cause,
    }),
    period: dateRange(at.boundary.requestedSince, at.boundary.requestedUntil),
    projectRef,
    scoreboard: null,
  });
  if (!scoped.ok) return unavailable(admitted, scoped.cause);
  if (admitted.boundary.restricted) {
    return unavailable(admitted, "outside-credential-restriction");
  }

  // The fold leaves this thread as the period fold does: the scope of the read goes
  // with it, the credential stays here.
  const window = windowAtFoldStart(
    admitted,
    principal,
    rangeDays,
    options,
    scoped.effectiveRepoId,
  );
  const { value: fold } = await serveProjection(
    "scoreboard",
    options.directory,
    { rangeDays },
    () => ({ kind: "scoreboard", directory: options.directory ?? null, ...window.open() }),
    () =>
      buildLocalScoreboardFold({
        ...(options.directory === undefined ? {} : { directory: options.directory }),
        ...window.open(),
      }),
    // The answer is this request's own.
    { memo: false },
  );
  const { now, boundary } = window.opened();
  assertStandsNow(principal, options);
  if (boundary.restricted) {
    return unavailable({ now, boundary }, "outside-credential-restriction");
  }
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
    scoreboard: fold.scoreboard,
  };
}
