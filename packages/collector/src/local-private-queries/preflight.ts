/**
 * Local private preflight query combining machine load, provider quota
 * headroom, live session contention, and recent verification posture.
 */
import {
  PRIVATE_LIVE_MAX_SESSIONS,
  PRIVATE_LIVE_STALE_AFTER_SECONDS,
  PRIVATE_LIVE_WINDOW_HOURS,
  type ExternalProjectRef,
  type ExternalSessionRef,
  type PrivatePreflightCollisionItem,
  type PrivatePreflightDto,
  type PrivatePreflightSessionItem,
} from "@seorak/types";
import {
  assertLocalIntegrationPersonalAuthority,
  ensureLocalIntegrationProjectRefIn,
  ensureLocalIntegrationSessionRefIn,
  type LocalIntegrationPrincipal,
} from "../local-integration-store.ts";
import { localSessionRowToSummary } from "../local-projection.ts";
import {
  readFileOverlapsOn,
  readIntegrityCountsOn,
  readNewestMachineLoadOn,
  readSessionLineageOn,
  unobservedMachine,
} from "../local-readings/preflight-parts.ts";
import { insideDates, isRunInsideOn } from "../local-store/run-dates.ts";
import { readQuotaHeadroomOn } from "../local-readings/quota.ts";
import {
  evaluatePreflightReadiness,
  readLocalResourceReadiness,
  unobservedResourceReadiness,
} from "../local-resource-readiness.ts";
import { DISPLAYABLE_SESSION_SQL, mapLocalSessionRow } from "../local-store.ts";
import {
  boundaryFor,
  metadata,
  queryNow,
  querySnapshotOn,
  queryWriteStepOn,
  resolveScopedProjectOn,
  withQueryConnection,
  type LocalPrivateQueryOptions,
} from "./shared.ts";
import { NO_USAGE_SHOWN } from "../usage-counting.ts";


export function queryLocalPrivatePreflight(
  principal: LocalIntegrationPrincipal,
  input: { projectRef?: ExternalProjectRef | null } = {},
  options: LocalPrivateQueryOptions = {},
): PrivatePreflightDto {
  const now = queryNow(principal, options.now);
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const boundary = boundaryFor(principal, now, PRIVATE_LIVE_WINDOW_HOURS / 24);
  const staleAt = new Date(
    nowMs + PRIVATE_LIVE_STALE_AFTER_SECONDS * 1_000,
  ).toISOString();

  return withQueryConnection(options.directory, (database) => {
    assertLocalIntegrationPersonalAuthority(database);

    const scoped = querySnapshotOn(database, (snapshot) =>
      resolveScopedProjectOn(snapshot, principal, input.projectRef),
    );
    if (!scoped.ok) {
      const read = metadata(boundary, now, {
        matched: 0,
        included: 0,
        observedFrom: null,
        observedThrough: null,
        unavailable: scoped.cause,
      });
      return {
        ...read,
        freshness: { ...read.freshness, staleAt },
        projectRef: scoped.projectRef,
        preflight: null,
      };
    }

    const effectiveProjectRef =
      scoped.explicitProjectRef !== null
        ? scoped.explicitProjectRef
        : scoped.effectiveRepoId !== null
          ? queryWriteStepOn(database, (writer) =>
              ensureLocalIntegrationProjectRefIn(
                writer,
                scoped.effectiveRepoId!,
                nowIso,
              ),
            )
          : null;

    if (boundary.restricted) {
      const read = metadata(boundary, now, {
        matched: 0,
        included: 0,
        observedFrom: null,
        observedThrough: null,
        unavailable: "outside-credential-restriction",
      });
      return {
        ...read,
        freshness: { ...read.freshness, staleAt },
        projectRef: effectiveProjectRef,
        preflight: null,
      };
    }

    const dateRestricted =
      principal.restrictions.dataNotBefore !== null ||
      principal.restrictions.dataNotAfter !== null;
    const plan = querySnapshotOn(database, (snapshot) => {
      const dates = { since: boundary.confidentialSince, until: boundary.confidentialUntil };
      const inside = insideDates(dates, nowIso);
      const isInside = (sessionId: string) =>
        isRunInsideOn(snapshot, sessionId, dates, nowIso);
      const sessionConditions = [
        DISPLAYABLE_SESSION_SQL,
        "last_event_at >= ?",
        "last_event_at <= ?",
        ...inside.conditions,
      ];
      const sessionValues: Array<string | number> = [
        boundary.requestedSince,
        boundary.requestedUntil,
        ...inside.values,
      ];
      if (scoped.effectiveRepoId !== null) {
        sessionConditions.push("repo_id = ?");
        sessionValues.push(scoped.effectiveRepoId);
      }

      const totalMatched = Number(
        (
          snapshot
            .prepare(
              `SELECT COUNT(*) AS count FROM local_session
                WHERE ${sessionConditions.join(" AND ")}`,
            )
            .get(...sessionValues) as { count?: unknown } | undefined
        )?.count ?? 0,
      );
      const windowSessions = (
        snapshot
          .prepare(
            `SELECT * FROM local_session
              WHERE ${sessionConditions.join(" AND ")}
              ORDER BY last_event_at DESC, session_id ASC
              LIMIT ?`,
          )
          .all(...sessionValues, PRIVATE_LIVE_MAX_SESSIONS) as Array<Record<string, unknown>>
      ).map((row) => mapLocalSessionRow(row, NO_USAGE_SHOWN));

      const activeRows = windowSessions
        .map((row) => ({
          row,
          status: localSessionRowToSummary(row, nowMs, null).status,
        }))
        .filter((entry) => entry.status !== "ended");

      const active = activeRows.map((entry) => entry.row);
      const lineage = readSessionLineageOn(snapshot, windowSessions, active);
      // A parent outside the credential's dates is not named to it.
      const validParentIds = new Set<string>();
      for (const row of active) {
        const parent = row.parentSessionId ? lineage.get(row.parentSessionId) : undefined;
        if (
          parent !== undefined &&
          isInside(parent.sessionId) &&
          (principal.restrictions.repoId === null ||
            parent.repoId === principal.restrictions.repoId)
        ) {
          validParentIds.add(parent.sessionId);
        }
      }

      const machine = readNewestMachineLoadOn(snapshot, nowMs) ?? unobservedMachine();

      const collisionGroups = readFileOverlapsOn(snapshot, {
        active,
        lineage,
        until: nowIso,
      })
        // A group lists its sessions newest first, so the first one dates it.
        .sort(
          (a, b) =>
            b.overlappingFileCount - a.overlappingFileCount ||
            b.sessions[0]!.lastEventAt.localeCompare(a.sessions[0]!.lastEventAt) ||
            a.repoId.localeCompare(b.repoId),
        );

      // Settled live provider quota headroom. A limit is of the whole account and of every
      // day of its window, so a grant for one project or for some dates has none.
      const quotaHeadroom =
        principal.restrictions.repoId === null && !dateRestricted
          ? readQuotaHeadroomOn(snapshot, nowMs, options.usageLimitRowBudget)
          : [];

      const { recentVerification, recentUncheckedEdits, recentHygieneWarning } =
        readIntegrityCountsOn(snapshot, {
          since: boundary.requestedSince,
          until: boundary.requestedUntil,
          repoIds: null,
          // A receipt counts where its run is shown, not where the run was before.
          inside: {
            conditions: [
              DISPLAYABLE_SESSION_SQL,
              ...inside.conditions,
              ...(scoped.effectiveRepoId === null ? [] : ["repo_id = ?"]),
            ],
            values: [
              ...inside.values,
              ...(scoped.effectiveRepoId === null ? [] : [scoped.effectiveRepoId]),
            ],
          },
        });

      return {
        totalMatched,
        windowSessions,
        activeRows,
        validParentIds,
        machine,
        collisionGroups,
        quotaHeadroom,
        recentVerification,
        recentUncheckedEdits,
        recentHygieneWarning,
      };
    });

    // A session that waits for the developer does no work, so it is not listed as active.
    // The overlaps above still have it: its edits are in the tree.
    const atWork = plan.activeRows.filter(({ row }) => row.status !== "needs-you");
    const sessionIdsToMint = new Set<string>();
    const repoIdsToMint = new Set<string>();
    for (const { row } of atWork) {
      sessionIdsToMint.add(row.sessionId);
      repoIdsToMint.add(row.repoId);
      if (row.parentSessionId && plan.validParentIds.has(row.parentSessionId)) {
        sessionIdsToMint.add(row.parentSessionId);
      }
    }
    for (const group of plan.collisionGroups) {
      repoIdsToMint.add(group.repoId);
      for (const { sessionId } of group.sessions) sessionIdsToMint.add(sessionId);
    }

    const sessionRefMap = new Map<string, ExternalSessionRef>();
    const projectRefMap = new Map<string, ExternalProjectRef>();
    if (sessionIdsToMint.size > 0 || repoIdsToMint.size > 0) {
      queryWriteStepOn(database, (writer) => {
        for (const sessionId of sessionIdsToMint) {
          sessionRefMap.set(
            sessionId,
            ensureLocalIntegrationSessionRefIn(writer, sessionId, nowIso),
          );
        }
        for (const repoId of repoIdsToMint) {
          projectRefMap.set(
            repoId,
            ensureLocalIntegrationProjectRefIn(writer, repoId, nowIso),
          );
        }
      });
    }

    const activeSessions: PrivatePreflightSessionItem[] = atWork.map(
      ({ row, status }) => ({
        sessionRef: sessionRefMap.get(row.sessionId)!,
        projectRef: projectRefMap.get(row.repoId)!,
        agent: row.agent,
        status,
        parentSessionRef:
          row.parentSessionId && plan.validParentIds.has(row.parentSessionId)
            ? sessionRefMap.get(row.parentSessionId) ?? null
            : null,
        depth: row.depth ?? 0,
      }),
    );

    const collisions: PrivatePreflightCollisionItem[] = plan.collisionGroups.map(
      (group) => ({
        projectRef: projectRefMap.get(group.repoId)!,
        overlappingFileCount: group.overlappingFileCount,
        sessionRefs: group.sessions.map(({ sessionId }) => sessionRefMap.get(sessionId)!),
        agents: group.agents,
        sameRootTree: group.sameRootTree,
      }),
    );

    const resources = dateRestricted
      ? unobservedResourceReadiness()
      : (options.readResources ?? readLocalResourceReadiness)({
          ...(options.directory === undefined ? {} : { directory: options.directory }),
          now,
          repoId: scoped.effectiveRepoId,
          includeMachineWide: principal.restrictions.repoId === null,
        });

    const readiness = evaluatePreflightReadiness({
      machine: plan.machine,
      collisions,
      activeSessionCount: activeSessions.length,
      quotaHeadroom: plan.quotaHeadroom,
      recentVerification: plan.recentVerification,
      recentUncheckedEdits: plan.recentUncheckedEdits,
      recentHygieneWarning: plan.recentHygieneWarning,
      resources,
    });

    const read = metadata(boundary, now, {
      matched: plan.totalMatched,
      included: plan.windowSessions.length,
      observedFrom: plan.windowSessions.at(-1)?.lastEventAt ?? null,
      observedThrough: plan.windowSessions[0]?.lastEventAt ?? null,
      limited: plan.totalMatched > plan.windowSessions.length,
    });

    return {
      ...read,
      freshness: { ...read.freshness, staleAt },
      projectRef: effectiveProjectRef,
      preflight: {
        status: readiness.status,
        verdict: readiness.verdict,
        blockingReasons: readiness.blockingReasons,
        cautionReasons: readiness.cautionReasons,
        machine: plan.machine,
        resources,
        activeSessions,
        collisions,
        quotaHeadroom: plan.quotaHeadroom,
        recentVerification: plan.recentVerification,
      },
    };
  });
}

