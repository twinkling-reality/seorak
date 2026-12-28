import {
  INTEGRATION_REPLAY_LENSES,
  INTEGRATION_RESOLVABLE_AGENTS,
  parsePrivateSessionResolveInput,
  type LocalIntegrationScope,
  type PrivateSessionResolveInput,
} from "@seorak/types";
import {
  authorizeLocalIntegrationCredential,
  InvalidLocalIntegrationCursorError,
  LocalIntegrationAuthorityChangedError,
  LocalIntegrationCredentialEndedError,
  LocalIntegrationCursorCapacityError,
  LocalIntegrationPageChangedError,
  recordLocalIntegrationQueryAudit,
  type LocalIntegrationDenialReason,
  type LocalIntegrationPrincipal,
} from "./local-integration-store.ts";
import type { LocalPlaneRoute } from "./local-plane-routes.ts";
import {
  capacityInputFrom,
  footprintInputFrom,
  leakRangeFrom,
  LocalResourceInputError,
  LocalResourceRestrictedError,
  assertMachineWideReader,
  noInputFrom,
  queryDaemonCapacity,
  queryDaemonFootprint,
  queryLocalLeaks,
  queryLocalResources,
  queryLocalSessionFootprint,
  resourcePageInputFrom,
  resourceReturnedCount,
  type DaemonCapacityReader,
} from "./local-resource-queries.ts";
import { ResourceQueryError } from "./resources/query.ts";
import {
  queryLocalPrivateLive,
  queryLocalPrivateOutcome,
  queryLocalPrivatePeriod,
  queryLocalPrivatePreflight,
  queryLocalPrivateProjects,
  queryLocalPrivateReplayLens,
  queryLocalPrivateRepoScoreboard,
  queryLocalPrivateResolveSession,
  queryLocalPrivateSessions,
  queryLocalPrivateUsageLimits,
  queryLocalPrivateVerifyRun,
} from "./local-private-queries.ts";
import {
  LocalReplayTooLargeError,
  LocalSessionOutcomeTooLargeError,
} from "./local-projection.ts";

type ApiRoute = Extract<LocalPlaneRoute, { authority: "api" }>;

export interface LocalPrivateHttpResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly value: unknown;
}

function denied(
  reason: LocalIntegrationDenialReason,
  scope: LocalIntegrationScope,
): LocalPrivateHttpResponse {
  if (reason === "scope") {
    return {
      status: 403,
      headers: {
        "www-authenticate": `Bearer error="insufficient_scope", scope="${scope}"`,
      },
      value: { error: "insufficient_scope" },
    };
  }
  if (reason === "rate_limited" || reason === "route_rate_limited") {
    return {
      status: 429,
      headers: { "retry-after": "60" },
      value: { error: "too_many_requests" },
    };
  }
  return {
    status: 401,
    headers: { "www-authenticate": "Bearer error=\"invalid_token\"" },
    value: { error: "unauthorized" },
  };
}

function audit(
  principal: LocalIntegrationPrincipal,
  route: ApiRoute,
  response: LocalPrivateHttpResponse,
  result: "ok" | "unavailable" | "refused" | "protocol_error" | "internal_error",
  options: { directory?: string; nowMs: number },
): void {
  const value = response.value as {
    coverage?: { includedSessionCount?: unknown };
    readings?: unknown;
    projects?: unknown;
  };
  // The usage-limit, projects, and resource reads have no session coverage;
  // what each returns is readings, projects, or (shared with MCP) resource items.
  const returned = isResourceRoute(route)
    ? resourceReturnedCount(RESOURCE_OPERATIONS[route.route], response.value)
    : route.route === "usage-limits"
    ? Array.isArray(value?.readings) ? value.readings.length : undefined
    : route.route === "projects"
    ? Array.isArray(value?.projects) ? value.projects.length : undefined
    : value?.coverage?.includedSessionCount;
  recordLocalIntegrationQueryAudit(principal, {
    operation: Object.hasOwn(RESOURCE_OPERATIONS, route.route)
      ? RESOURCE_OPERATIONS[route.route as keyof typeof RESOURCE_OPERATIONS]
      : route.route === "period"
      ? "period_summary"
      : route.route === "usage-limits"
      ? "usage_limits"
      : route.route === "sessions"
      ? "list_sessions"
      : route.route === "outcome"
      ? "get_session_outcome"
      : route.route === "resolve"
      ? "resolve_session"
      : route.route === "preflight"
      ? "preflight"
      : route.route === "verify"
      ? "verify_run"
      : route.route === "scoreboard"
      ? "repo_scoreboard"
      : route.route === "live"
      ? "live_sessions"
      : route.route === "projects"
      ? "list_projects"
      : "replay_lens",
    result,
    httpStatus: response.status,
    returnedCount: typeof returned === "number" && Number.isSafeInteger(returned)
      ? returned
      : null,
    responseBytes: Buffer.byteLength(`${JSON.stringify(response.value)}\n`, "utf8"),
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    nowMs: options.nowMs,
  });
}

/** The audit operation of each local-only resource route: its MCP tool's name. */
const RESOURCE_OPERATIONS = {
  capacity: "capacity_check",
  footprint: "machine_footprint",
  resources: "list_resources",
  "session-footprint": "session_footprint",
  leaks: "leak_report",
} as const;

type ResourceRoute = Extract<ApiRoute, { route: keyof typeof RESOURCE_OPERATIONS }>;

/** Dispatch one local-only resource read. Input errors throw for the caller to answer 400. */
async function resourceRead(
  principal: LocalIntegrationPrincipal,
  route: ResourceRoute,
  options: { directory?: string; now: Date; readCapacity?: DaemonCapacityReader },
): Promise<object> {
  // A restricted credential is refused before its input is looked at.
  assertMachineWideReader(principal);
  if (route.route === "capacity") {
    return await queryDaemonCapacity(principal, capacityInputFrom(route.url), options);
  }
  if (route.route === "footprint") {
    return await queryDaemonFootprint(principal, footprintInputFrom(route.url), options);
  }
  if (route.route === "resources") {
    return queryLocalResources(principal, resourcePageInputFrom(route.url), options);
  }
  if (route.route === "session-footprint") {
    noInputFrom(route.url);
    return queryLocalSessionFootprint(principal, route.sessionRef, options);
  }
  return queryLocalLeaks(principal, leakRangeFrom(route.url), options);
}

function isResourceRoute(route: ApiRoute): route is ResourceRoute {
  return Object.hasOwn(RESOURCE_OPERATIONS, route.route);
}

function resultKind(value: unknown): "ok" | "unavailable" {
  const availability = value !== null && typeof value === "object"
    ? (value as { availability?: { state?: unknown } }).availability
    : undefined;
  return availability?.state === "unavailable" ? "unavailable" : "ok";
}

/** The raw body of a request that carries one. Only the resolve read does. */
export interface LocalPrivateApiBody {
  readonly contentType: string | undefined;
  /** Null when the body exceeded the route's byte bound. */
  readonly bytes: Buffer | null;
}

/**
 * Parse a resolve body, or say why it is refused. The status separates the three
 * failures a client can fix differently: too large, wrong media type, wrong shape.
 */
function resolveInput(
  body: LocalPrivateApiBody | undefined,
): { ok: true; input: PrivateSessionResolveInput } | { ok: false; response: LocalPrivateHttpResponse } {
  if (body === undefined || body.bytes === null) {
    return { ok: false, response: { status: 413, value: { error: "resolve request body too large" } } };
  }
  const mediaType = body.contentType?.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    return {
      ok: false,
      response: { status: 415, value: { error: "resolve request body must be application/json" } },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.bytes.toString("utf8"));
  } catch {
    parsed = undefined;
  }
  const input = parsePrivateSessionResolveInput(parsed);
  if (input === null) {
    return {
      ok: false,
      response: {
        status: 400,
        value: {
          error:
            `resolve request must be exactly { agent: ${INTEGRATION_RESOLVABLE_AGENTS.map((agent) => `"${agent}"`).join(" | ")}, nativeSessionId }`,
        },
      },
    };
  }
  return { ok: true, input };
}

function cursorRefusal(error: unknown): boolean {
  return error instanceof InvalidLocalIntegrationCursorError ||
    error instanceof LocalIntegrationAuthorityChangedError ||
    error instanceof LocalIntegrationCursorCapacityError ||
    error instanceof LocalIntegrationPageChangedError;
}

/** Authenticate and dispatch one already-classified private HTTP API read. */
export async function handleLocalPrivateApi(
  route: ApiRoute,
  authorization: string | undefined,
  audience: string,
  options: {
    directory?: string;
    now?: () => Date;
    body?: LocalPrivateApiBody;
    /** Injected by tests and gates so the capacity read never samples this machine. */
    readCapacity?: DaemonCapacityReader;
  } = {},
): Promise<LocalPrivateHttpResponse> {
  const now = options.now?.() ?? new Date();
  const admission = authorizeLocalIntegrationCredential(authorization, {
    audience,
    scope: route.scope,
    routeClass: route.routeClass,
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    nowMs: now.getTime(),
  });
  if (!admission.ok) return denied(admission.reason, route.scope);

  const principal = admission.principal;
  const queryOptions = {
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    now,
  };
  // These wait for their fold, so they get the clock and not the instant.
  const foldOptions = { ...queryOptions, now: options.now ?? (() => new Date()) };
  let response: LocalPrivateHttpResponse;
  try {
    if (isResourceRoute(route)) {
      response = {
        status: 200,
        value: await resourceRead(principal, route, {
          ...queryOptions,
          ...(options.readCapacity === undefined ? {} : { readCapacity: options.readCapacity }),
        }),
      };
    } else if (route.route === "period") {
      const days = Number(route.url.searchParams.get("days"));
      if (days !== 7 && days !== 30 && days !== 90) {
        response = { status: 400, value: { error: "days must be 7, 30, or 90" } };
        audit(principal, route, response, "protocol_error", {
          ...queryOptions,
          nowMs: now.getTime(),
        });
        return response;
      }
      response = {
        status: 200,
        value: await queryLocalPrivatePeriod(principal, days, foldOptions),
      };
    } else if (route.route === "usage-limits") {
      response = {
        status: 200,
        value: queryLocalPrivateUsageLimits(principal, queryOptions),
      };
    } else if (route.route === "live") {
      response = {
        status: 200,
        value: queryLocalPrivateLive(principal, queryOptions),
      };
    } else if (route.route === "projects") {
      response = {
        status: 200,
        value: queryLocalPrivateProjects(principal, queryOptions),
      };
    } else if (route.route === "sessions") {
      const rawLimit = route.url.searchParams.get("limit");
      const limit = rawLimit === null ? 50 : Number(rawLimit);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        response = {
          status: 400,
          value: { error: "limit must be an integer from 1 to 100" },
        };
        audit(principal, route, response, "protocol_error", {
          ...queryOptions,
          nowMs: now.getTime(),
        });
        return response;
      }
      response = {
        status: 200,
        value: queryLocalPrivateSessions(principal, {
          ...queryOptions,
          limit,
          cursor: route.url.searchParams.get("cursor"),
        }),
      };
    } else if (route.route === "resolve") {
      const parsed = resolveInput(options.body);
      if (!parsed.ok) {
        response = parsed.response;
        audit(principal, route, response, "protocol_error", {
          ...queryOptions,
          nowMs: now.getTime(),
        });
        return response;
      }
      response = {
        status: 200,
        value: queryLocalPrivateResolveSession(principal, parsed.input, queryOptions),
      };
    } else if (route.route === "preflight") {
      const projectRef = route.url.searchParams.get("projectRef");
      const unsupportedParam = [...route.url.searchParams.keys()].some(
        (key) => key !== "projectRef",
      );
      if (
        unsupportedParam ||
        (projectRef !== null && !/^prj_[0-9a-f]{32}$/.test(projectRef))
      ) {
        response = {
          status: 400,
          value: { error: "projectRef must be a valid external project reference" },
        };
        audit(principal, route, response, "protocol_error", {
          ...queryOptions,
          nowMs: now.getTime(),
        });
        return response;
      }
      response = {
        status: 200,
        value: queryLocalPrivatePreflight(
          principal,
          { ...(projectRef === null ? {} : { projectRef }) },
          queryOptions,
        ),
      };
    } else if (route.route === "verify") {
      response = {
        status: 200,
        value: await queryLocalPrivateVerifyRun(principal, route.sessionRef, foldOptions),
      };
    } else if (route.route === "scoreboard") {
      const unsupportedParam = [...route.url.searchParams.keys()].some(
        (key) => key !== "days" && key !== "projectRef",
      );
      const rawDays = route.url.searchParams.get("days");
      const days = rawDays === null ? 30 : Number(rawDays);
      const projectRef = route.url.searchParams.get("projectRef");
      if (days !== 7 && days !== 30 && days !== 90) {
        response = { status: 400, value: { error: "days must be 7, 30, or 90" } };
        audit(principal, route, response, "protocol_error", {
          ...queryOptions,
          nowMs: now.getTime(),
        });
        return response;
      }
      if (
        unsupportedParam ||
        (projectRef !== null && !/^prj_[0-9a-f]{32}$/.test(projectRef))
      ) {
        response = {
          status: 400,
          value: { error: "projectRef must be a valid external project reference" },
        };
        audit(principal, route, response, "protocol_error", {
          ...queryOptions,
          nowMs: now.getTime(),
        });
        return response;
      }
      response = {
        status: 200,
        value: await queryLocalPrivateRepoScoreboard(
          principal,
          {
            rangeDays: days,
            ...(projectRef === null ? {} : { projectRef }),
          },
          foldOptions,
        ),
      };
    } else if (route.route === "outcome") {
      response = {
        status: 200,
        value: await queryLocalPrivateOutcome(principal, route.sessionRef, foldOptions),
      };
    } else {
      if (!(INTEGRATION_REPLAY_LENSES as readonly string[]).includes(route.lens)) {
        response = { status: 400, value: { error: "Replay lens unsupported" } };
        audit(principal, route, response, "protocol_error", {
          ...queryOptions,
          nowMs: now.getTime(),
        });
        return response;
      }
      response = {
        status: 200,
        value: await queryLocalPrivateReplayLens(
          principal,
          route.sessionRef,
          route.lens as (typeof INTEGRATION_REPLAY_LENSES)[number],
          foldOptions,
        ),
      };
    }
  } catch (error) {
    if (error instanceof LocalResourceRestrictedError) {
      response = { status: 403, value: { error: error.message } };
      audit(principal, route, response, "refused", {
        ...queryOptions,
        nowMs: now.getTime(),
      });
      return response;
    }
    if (error instanceof LocalResourceInputError || error instanceof ResourceQueryError) {
      // A cursor that fails to open says only that, whatever failed inside it.
      const invalidCursor =
        error instanceof LocalResourceInputError && error.code === "invalid_cursor";
      response = { status: 400, value: { error: invalidCursor ? "invalid_cursor" : error.message } };
      audit(principal, route, response, "protocol_error", {
        ...queryOptions,
        nowMs: now.getTime(),
      });
      return response;
    }
    if (error instanceof LocalIntegrationCredentialEndedError) {
      response = denied(error.reason, route.scope);
      audit(principal, route, response, "refused", {
        ...queryOptions,
        nowMs: now.getTime(),
      });
      return response;
    }
    if (cursorRefusal(error)) {
      response = {
        status: 409,
        value: { error: "session page cursor invalid or changed" },
      };
      audit(principal, route, response, "refused", {
        ...queryOptions,
        nowMs: now.getTime(),
      });
      return response;
    }
    if (
      error instanceof LocalSessionOutcomeTooLargeError ||
      error instanceof LocalReplayTooLargeError
    ) {
      response = {
        status: 413,
        value: { error: "private integration result too large" },
      };
      audit(principal, route, response, "refused", {
        ...queryOptions,
        nowMs: now.getTime(),
      });
      return response;
    }
    response = { status: 500, value: { error: "private integration query failed" } };
    audit(principal, route, response, "internal_error", {
      ...queryOptions,
      nowMs: now.getTime(),
    });
    return response;
  }
  audit(principal, route, response, resultKind(response.value), {
    ...queryOptions,
    nowMs: now.getTime(),
  });
  return response;
}
