/**
 * Local private queries for paginated sessions, live sessions, project
 * repositories, and native session identity resolution.
 */
import {
  ABANDONED_THRESHOLD_MS,
  ACCOUNT_REF_PATTERN,
  INTEGRATION_API_VERSION,
  PRIVATE_LIVE_MAX_SESSIONS,
  PRIVATE_LIVE_STALE_AFTER_SECONDS,
  PRIVATE_LIVE_WINDOW_HOURS,
  PRIVATE_PROJECTS_MAX,
  type ExternalCursor,
  type ExternalProjectRef,
  type ExternalSessionRef,
  type PrivateLiveDto,
  type PrivateLiveSessionDto,
  type PrivateProjectRepositoriesDto,
  type PrivateSessionDto,
  type PrivateSessionPageDto,
  type PrivateSessionResolveInput,
  type SessionCapabilities,
} from "@seorak/types";
import { captureSettingsIn } from "../capture-settings.ts";
import { storedTime } from "../local-store/event-time.ts";
import {
  ensureLocalIntegrationProjectRefIn,
  ensureLocalIntegrationSessionRefIn,
  listLocalIntegrationLiveRows,
  listLocalIntegrationProjectRepositories,
  listLocalIntegrationSessionPage,
  readLocalDeclaredCapabilitiesIn,
  readLocalIntegrationSessionByNativeIn,
  type LocalIntegrationPrincipal,
  type LocalIntegrationReadScope,
} from "../local-integration-store.ts";
import { readLocalSessionMachineStartsIn } from "../local-machine-store.ts";
import { boardSummary } from "../local-projection.ts";
import { FRESHNESS_MS } from "../local-readings/time.ts";
import {
  readLocalSessionLaunchersIn,
  type LocalSessionRow,
} from "../local-store.ts";
import {
  boundaryFor,
  metadata,
  queryNow,
  querySnapshot,
  querySnapshotOn,
  queryWriteStepOn,
  sessionSummary,
  visibilityOf,
  withQueryConnection,
  withSnapshotBoundary,
  type LocalPrivateQueryOptions,
} from "./shared.ts";


export function queryLocalPrivateSessions(
  principal: LocalIntegrationPrincipal,
  input: { limit: number; cursor: ExternalCursor | null } & LocalPrivateQueryOptions,
): PrivateSessionPageDto {
  const now = queryNow(principal, input.now);
  const boundary = boundaryFor(principal, now);
  const page = listLocalIntegrationSessionPage(boundary, {
    limit: input.limit,
    cursor: input.cursor,
    ...(input.directory === undefined ? {} : { directory: input.directory }),
    nowMs: now.getTime(),
  });
  const effective = withSnapshotBoundary(boundary, page.boundary);
  const generatedAt = new Date(page.queryTime);
  const first = page.rows.at(-1)?.session.lastEventAt ?? null;
  const last = page.rows[0]?.session.lastEventAt ?? null;
  return {
    ...metadata(effective, generatedAt, {
      matched: page.totalMatched,
      included: page.rows.length,
      observedFrom: first,
      observedThrough: last,
      limited: page.totalMatched > page.rows.length,
    }),
    items: page.rows.map((row) =>
      sessionSummary(
        row.session,
        row.sessionRef,
        row.projectRef,
        generatedAt.getTime(),
        row.declaredCapabilities,
        row.launcher,
        row.startedIntoFullMachine,
      )),
    nextCursor: page.nextCursor,
  };
}

/**
 * One live row. The status is the live board's own, derived from silence at the
 * read by `boardSummary`; the owner cell derives the same at its read.
 */
function liveSession(
  row: LocalSessionRow,
  sessionRef: ExternalSessionRef,
  projectRef: ExternalProjectRef,
  nowMs: number,
  turn: { outcome: "completed" | "failed"; endedAt: string } | null,
  promptedAt: string | null,
  dates: Pick<LocalIntegrationReadScope, "confidentialSince" | "confidentialUntil">,
): PrivateLiveSessionDto {
  // A prompt or a turn stored late can be dated before its session row.
  const isInside = (at: string) =>
    (dates.confidentialSince === null || storedTime(at) >= dates.confidentialSince) &&
    (dates.confidentialUntil === null || storedTime(at) <= dates.confidentialUntil);
  const toldTurn = turn !== null && isInside(turn.endedAt) ? turn : null;
  return {
    sessionRef,
    projectRef,
    agent: row.agent,
    status: boardSummary(row, nowMs, null).status,
    awaitingInput: row.status === "needs-you",
    startedAt: row.startedAt,
    lastEventAt: row.lastEventAt,
    endedAt: row.endedAt,
    lastTurnOutcome: toldTurn?.outcome ?? null,
    lastTurnEndedAt: toldTurn?.endedAt ?? null,
    lastPromptAt: promptedAt !== null && isInside(promptedAt) ? promptedAt : null,
  };
}

/**
 * The live session read (`live:read`): what each session of the last day is doing
 * and since when, never what it did. A session page's boundary narrowed to
 * `PRIVATE_LIVE_WINDOW_HOURS`, at most `PRIVATE_LIVE_MAX_SESSIONS` rows, newest
 * first, `result-limit` past that and never a cursor. The owner cell answers the
 * same rows, held equal by `npm run private-query-parity:check`.
 */
export function queryLocalPrivateLive(
  principal: LocalIntegrationPrincipal,
  options: LocalPrivateQueryOptions = {},
): PrivateLiveDto {
  const now = queryNow(principal, options.now);
  const boundary = boundaryFor(principal, now, PRIVATE_LIVE_WINDOW_HOURS / 24);
  const live = listLocalIntegrationLiveRows(boundary, {
    limit: PRIVATE_LIVE_MAX_SESSIONS,
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    nowMs: now.getTime(),
  });
  const generatedAt = new Date(live.queryTime);
  const read = metadata(boundary, generatedAt, {
    matched: live.totalMatched,
    included: live.rows.length,
    observedFrom: live.rows.at(-1)?.session.lastEventAt ?? null,
    observedThrough: live.rows[0]?.session.lastEventAt ?? null,
    limited: live.totalMatched > live.rows.length,
  });
  return {
    ...read,
    freshness: {
      ...read.freshness,
      staleAt: new Date(
        generatedAt.getTime() + PRIVATE_LIVE_STALE_AFTER_SECONDS * 1_000,
      ).toISOString(),
    },
    sessions: live.rows.map((row) =>
      liveSession(
        row.session,
        row.sessionRef,
        row.projectRef,
        generatedAt.getTime(),
        row.turn,
        row.promptedAt,
        boundary,
      )),
  };
}

/**
 * Which GitHub repository each project is (`repos:read`), under the owner's
 * opt-in. The read checks the `githubRepository` capture setting itself, so with it
 * off nothing is listed at all, including names already in history. Projects are
 * those with a session inside a session page's boundary, so a credential's project
 * and date restrictions apply to them exactly as they do to sessions. The owner
 * cell answers the same rows, held equal by `npm run private-query-parity:check`.
 */
export function queryLocalPrivateProjects(
  principal: LocalIntegrationPrincipal,
  options: LocalPrivateQueryOptions = {},
): PrivateProjectRepositoriesDto {
  const now = queryNow(principal, options.now);
  if (!captureSettingsIn(options.directory).githubRepository) {
    return {
      apiVersion: INTEGRATION_API_VERSION,
      availability: { state: "unavailable", reason: "not-captured" },
      freshness: {
        state: "fresh",
        generatedAt: now.toISOString(),
        dataThrough: null,
        staleAt: new Date(now.getTime() + FRESHNESS_MS).toISOString(),
      },
      projects: [],
    };
  }
  const boundary = boundaryFor(principal, now);
  const listed = listLocalIntegrationProjectRepositories(boundary, {
    limit: PRIVATE_PROJECTS_MAX,
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    nowMs: now.getTime(),
  });
  const generatedAt = new Date(listed.queryTime);
  return {
    apiVersion: INTEGRATION_API_VERSION,
    availability: listed.totalMatched > listed.rows.length
      ? { state: "partial", reason: "result-limit" }
      : boundary.restricted
        ? { state: "partial", reason: "outside-credential-restriction" }
        : { state: "available", reason: null },
    freshness: {
      state: "fresh",
      generatedAt: generatedAt.toISOString(),
      dataThrough: listed.newestAt,
      staleAt: new Date(generatedAt.getTime() + FRESHNESS_MS).toISOString(),
    },
    projects: listed.rows,
  };
}


export function queryLocalPrivateResolveSession(
  principal: LocalIntegrationPrincipal,
  input: PrivateSessionResolveInput,
  options: LocalPrivateQueryOptions = {},
): PrivateSessionDto {
  const now = queryNow(principal, options.now);
  return withQueryConnection(options.directory, (database) => {
    const found = querySnapshotOn(database, (snapshot) => {
      const boundary = boundaryFor(principal, now);
      const none = { visible: false, boundary, cause: "not-captured" } as const;
      const session = readLocalIntegrationSessionByNativeIn(
        snapshot,
        input.agent,
        input.nativeSessionId,
      );
      if (session === null) return none;
      const lookup = visibilityOf(snapshot, session, boundary, now);
      // Any other answer would tell the caller that a session it may not see is here.
      if (!lookup.visible && lookup.cause === "outside-credential-restriction") return none;
      if (!lookup.visible) return lookup;
      return {
        ...lookup,
        declared: readLocalDeclaredCapabilitiesIn(snapshot, [session.sessionId])
          .get(session.sessionId),
        launcher: readLocalSessionLaunchersIn(snapshot, [session.sessionId])
          .get(session.sessionId) ?? null,
        startedIntoFullMachine:
          readLocalSessionMachineStartsIn(snapshot, [session.sessionId])
            .get(session.sessionId) ?? null,
      };
    });
    if (!found.visible) {
      return {
        ...metadata(found.boundary, now, {
          matched: 0,
          included: 0,
          observedFrom: null,
          observedThrough: null,
          unavailable: found.cause,
        }),
        session: null,
      };
    }
    // Minting on read has precedent: a session page mints the references it
    // returns. This is the same pair of INSERT OR IGNOREs, for one session.
    const at = now.toISOString();
    const refs = queryWriteStepOn(database, (writer) => ({
      sessionRef: ensureLocalIntegrationSessionRefIn(writer, found.session.sessionId, at),
      projectRef: ensureLocalIntegrationProjectRefIn(writer, found.session.repoId, at),
    }));
    return {
      ...metadata(found.boundary, now, {
        matched: 1,
        included: 1,
        observedFrom: found.session.lastEventAt,
        observedThrough: found.session.lastEventAt,
      }),
      session: sessionSummary(
        found.session,
        refs.sessionRef,
        refs.projectRef,
        now.getTime(),
        found.declared,
        found.launcher,
        found.startedIntoFullMachine,
      ),
    };
  });
}

