/**
 * local-plane.ts — the loopback and self-hosted data plane server shell.
 *
 * Route/protocol plumbing lives in `./local-plane/` (`http`, `status`,
 * `settings`, `assets`, `integrations`, `footprint`, `chat`), and so does the
 * memo and worker offload behind a window fold (`projection-serve`). This module
 * owns the server lifecycle, positional admission -> closed classification ->
 * operator authority dispatch, the two window loaders that call
 * `serveProjection`, and the pinned dashboard and atomic-write seams
 * (`packagedDashboardAssets`, `writeJsonFile`).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createSecureServer, type Server as SecureServer } from "node:https";
import { renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DataPlaneStatus, DataPlaneSurface } from "@seorak/types/data-plane";
import {
  AGGREGATE_CACHE_STATUS_HEADER,
  SESSION_MATERIALIZATION_MAX_ROWS,
  SESSION_OUTCOME_MAX_ROWS,
  SESSION_PAGE_DEFAULT_LIMIT,
  SESSION_PAGE_MAX_LIMIT,
  SETTINGS_FAMILIES,
  UNKNOWN_PERIOD,
  UNKNOWN_TIME_ZONE,
  coerceProjectArchive,
  isOverviewRangeDays,
  OVERVIEW_RANGE_DAYS,
  PRIVATE_SESSION_RESOLVE_MAX_BODY_BYTES,
  seorakRoutes,
  type LocalChatConfigPatch,
  type LocalChatConfigView,
  type OverviewRangeDays,
  type ProjectMerges,
  type SessionMaterializationRefusal,
  type SessionOutcomeRefusal,
  type SettingsDocument,
  type SettingsFamily,
} from "@seorak/types";
import { createMachineSampler } from "./capacity-sampling.ts";
import { changedLocalChatConfig, readLocalChatConfigView } from "./local-chat-config.ts";
import { listLocalInterventions } from "./local-intervention.ts";
import { localDay, zoneNamed } from "./day-calendar.ts";
import { handleLocalIngestRequest } from "./local-ingest.ts";
import { classifyLocalPlaneRequestTarget } from "./local-plane-routes.ts";
import { handleActionRequest } from "./local-plane-actions.ts";
import { handleAccountsRequest } from "./local-plane-accounts.ts";
import { handleProjectIconsRequest } from "./local-project-icons.ts";
import { jsonBody } from "./json-body.ts";
import { handleLocalPrivateApi } from "./local-private-http.ts";
import {
  buildLocalDeveloperModel,
  buildLocalLive,
  buildLocalOverview,
  buildLocalReplay,
  buildLocalSessionOutcome,
  buildLocalSessionPage,
  buildLocalSessionSummary,
  LocalLiveMaterializationTooLargeError,
  LocalReplayTooLargeError,
  LocalSessionOutcomeTooLargeError,
} from "./local-projection.ts";
import { localHistoryFrom } from "./local-sync-store.ts";
import { captureSettingsPath, localChatConfigPath, localSettingsPath } from "./paths.ts";
import {
  admitOperatorRequest,
  admitRequestPosition,
  LOOPBACK_BINDING,
  type PlaneBinding,
  type SelfHostedBinding,
} from "./plane-binding.ts";
import {
  DEFAULT_LOCAL_PLANE_PORT,
  SESSION_REPLAY_MAX_ROWS,
} from "./local-plane-defaults.ts";
import {
  DASHBOARD_PACKAGE,
  dashboardBundleRefusal,
  isDashboardAppPath,
  resolveDashboardBundleWith,
  serveAsset,
} from "./local-plane/assets.ts";
import {
  handleChatConfigRequest,
  handleChatRequest,
} from "./local-plane/chat.ts";
import {
  sendFootprintRead,
  sendPreflightRead,
  sendSessionVerifyRead,
} from "./local-plane/footprint.ts";
import {
  csrfToken,
  headersFor,
  isPublicationPath,
  matchesIfNoneMatch,
  matchesLoopbackCsrf,
  readBodyBytes,
  readSessionId,
  sendJson,
  sendJsonBody,
  sendOperatorRequired,
  sendReservedRefusal,
  sendUnavailable,
} from "./local-plane/http.ts";
import {
  handleIntegrationManagement,
  LocalIntegrationRuntime,
} from "./local-plane/integrations.ts";
import {
  holdProjectionThread,
  serveProjection,
  serveSessionRead,
  type MemoizedProjection,
} from "./local-plane/projection-serve.ts";
import {
  deepMerge,
  FAMILY_COERCERS,
  handleSettingsPut,
  readLocalSettings,
  readProjectMerges,
  readStoredFamilies,
  settingsToEdit,
  shownLocalSettings,
} from "./local-plane/settings.ts";
import {
  buildLocalDataPlaneStatus,
  buildSelfHostedDataPlaneStatus,
} from "./local-plane/status.ts";
import type {
  DashboardBundle,
  LocalPlaneOptions,
  ServedPlaneOptions,
  StartedLocalPlane,
} from "./local-plane/types.ts";

export {
  DEFAULT_LOCAL_PLANE_PORT,
  SESSION_REPLAY_MAX_ROWS,
  LocalIntegrationRuntime,
  dashboardBundleRefusal,
  isDashboardAppPath,
  readLocalSettings,
  type DashboardBundle,
  type LocalPlaneOptions,
  type StartedLocalPlane,
};

/** How long a shutdown waits for in-flight requests before dropping sockets. */
const LOCAL_PLANE_SHUTDOWN_GRACE_MS = 250;

async function loadOverviewProjection(
  directoryOption: { directory?: string },
  rangeDays: OverviewRangeDays,
  archivedRepoIds: ReadonlySet<string>,
  merges: ProjectMerges,
  timeZone: string | null,
  isCalendar = false,
) {
  // An answer from before a midnight does not list the day that began since.
  const days =
    timeZone === null
      ? {}
      : { timeZone, today: localDay(Date.now(), timeZone).start, isCalendar };
  return await serveProjection(
    "overview",
    directoryOption.directory,
    { rangeDays, archivedRepoIds: [...archivedRepoIds].sort(), merges, ...days },
    (nowMs) => ({
      kind: "overview",
      directory: directoryOption.directory ?? null,
      nowMs,
      rangeDays,
      archivedRepoIds: [...archivedRepoIds],
      merges,
      timeZone,
      isCalendar,
    }),
    (nowMs) =>
      buildLocalOverview({
        ...directoryOption,
        nowMs,
        rangeDays,
        archivedRepoIds,
        merges,
        ...(timeZone === null ? {} : { timeZone }),
        ...(isCalendar ? { period: "calendar" as const } : {}),
      }),
  );
}

async function loadDeveloperModelProjection(
  directoryOption: { directory?: string },
  rangeDays: OverviewRangeDays,
  repoId: string | null,
  merges: ProjectMerges,
) {
  return await serveProjection(
    "developerModel",
    directoryOption.directory,
    { rangeDays, repoId, merges },
    (nowMs) => ({
      kind: "developerModel",
      directory: directoryOption.directory ?? null,
      nowMs,
      rangeDays,
      repoId,
      merges,
    }),
    (nowMs) =>
      buildLocalDeveloperModel({
        ...directoryOption,
        nowMs,
        rangeDays,
        repoId,
        merges,
      }),
  );
}

function sendProjectionResponse(
  binding: PlaneBinding,
  req: IncomingMessage,
  res: ServerResponse,
  projection: MemoizedProjection,
): void {
  const extraHeaders: Record<string, string> = {
    etag: projection.etag,
    [AGGREGATE_CACHE_STATUS_HEADER]: "fresh",
  };
  if (matchesIfNoneMatch(req.headers["if-none-match"], projection.etag)) {
    res.writeHead(304, {
      ...headersFor(binding),
      ...extraHeaders,
    });
    res.end();
    return;
  }
  res.writeHead(200, {
    ...headersFor(binding),
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(projection.body);
}

export const LOCAL_PLANE_SURFACES: readonly DataPlaneSurface[] = [
  "live",
  "overview",
  "sessions",
  "session",
  "sessionOutcome",
  "replay",
  "settings",
  "developerModel",
  "interventions",
  "integrations",
  "footprint",
  "capacity",
  "preflight",
  "sessionVerify",
  "accounts",
];

const LOOPBACK_ONLY_SURFACES: ReadonlySet<DataPlaneSurface> = new Set([
  "footprint",
  "capacity",
  "preflight",
  "sessionVerify",
  "accounts",
]);

export const SELF_HOSTED_PLANE_SURFACES: readonly DataPlaneSurface[] = LOCAL_PLANE_SURFACES.filter(
  (surface) => !LOOPBACK_ONLY_SURFACES.has(surface),
);

export function localDataPlaneStatus(
  options: { directory?: string; nowMs?: number } = {},
): DataPlaneStatus {
  return buildLocalDataPlaneStatus(LOCAL_PLANE_SURFACES, options);
}

export function selfHostedDataPlaneStatus(
  options: { directory?: string; nowMs?: number } = {},
): DataPlaneStatus {
  return buildSelfHostedDataPlaneStatus(SELF_HOSTED_PLANE_SURFACES, options);
}

/* -------------------------------------------------------------------------- */
/* Pinned atomic write + dashboard resolution seams (actions-boundary)        */
/* -------------------------------------------------------------------------- */

function writeJsonFile(path: string, value: unknown): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600, flush: true });
  renameSync(temporary, path);
}

export function writeLocalSettings(
  patch: Record<string, unknown>,
  directory?: string,
): SettingsDocument {
  const families = SETTINGS_FAMILIES.filter((family) => Object.hasOwn(patch, family));
  const merged = (family: SettingsFamily, stored: unknown): unknown =>
    FAMILY_COERCERS[family](deepMerge(FAMILY_COERCERS[family](stored), patch[family]));
  // Each file that changes is read before one is written, and a failed read throws: no
  // file is replaced that could not be read, and the request does not save half of itself.
  const capture = families.includes("capture")
    ? merged("capture", readStoredFamilies(captureSettingsPath(directory)))
    : undefined;
  const others = families.filter((family) => family !== "capture");
  const record =
    others.length > 0 ? settingsToEdit(readStoredFamilies(localSettingsPath(directory)), patch) : {};
  for (const family of others) record[family] = merged(family, record[family]);
  if (capture !== undefined) writeJsonFile(captureSettingsPath(directory), capture);
  if (others.length > 0) writeJsonFile(localSettingsPath(directory), record);
  return shownLocalSettings(directory);
}

export function writeLocalChatConfig(
  patch: LocalChatConfigPatch,
  directory?: string,
): LocalChatConfigView {
  writeJsonFile(localChatConfigPath(directory), changedLocalChatConfig(patch, directory));
  return readLocalChatConfigView(directory);
}

function packagedDashboardAssets(): string | null {
  try {
    const manifest = createRequire(import.meta.url).resolve(
      `${DASHBOARD_PACKAGE}/package.json`,
    );
    return join(dirname(manifest), "dist");
  } catch {
    return null;
  }
}

export function resolveDashboardBundle(explicit?: string | null): DashboardBundle {
  return resolveDashboardBundleWith(packagedDashboardAssets, explicit);
}

export function resolveDashboardAssets(explicit?: string | null): string | null {
  const bundle = resolveDashboardBundle(explicit);
  return bundle.state === "ready" ? bundle.root : null;
}

/* -------------------------------------------------------------------------- */
/* Server creation & request dispatch                                          */
/* -------------------------------------------------------------------------- */

type PlaneRequestListener =
  ((req: IncomingMessage, res: ServerResponse) => void) &
  {
    /** End the tools and the questions that requests wait for: nobody is going to. */
    endWaits(): void;
    closeIntegrations(): Promise<void>;
  };

const serverListeners = new WeakMap<Server | SecureServer, PlaneRequestListener>();

function planeListener(
  binding: PlaneBinding,
  options: LocalPlaneOptions,
): PlaneRequestListener {
  const assets = resolveDashboardAssets(options.assetsDirectory);
  const closing = new AbortController();
  const machine = createMachineSampler(closing.signal);
  const served: ServedPlaneOptions = {
    ...options,
    readCapacity: options.readCapacity ?? machine.readCapacity,
    readMachinePosture: options.readMachinePosture ?? machine.readPosture,
    closing: closing.signal,
  };
  const integrations = new LocalIntegrationRuntime(served);
  const running = new Set<Promise<void>>();
  const listener = ((req: IncomingMessage, res: ServerResponse) => {
    const answered = handleRequest(binding, req, res, served, assets, integrations)
      .catch(() => {
        if (!res.headersSent) {
          sendJson(binding, res, 500, { error: "data plane request failed" });
          return;
        }
        res.end();
      })
      .finally(() => running.delete(answered));
    running.add(answered);
  }) as PlaneRequestListener;
  listener.endWaits = () => closing.abort();
  const closeIntegrations = async (): Promise<void> => {
    // A request goes on after its client left, up to its audit row. Closing without it
    // would let it write once the daemon has given up its lease.
    if (running.size > 0) {
      const grace = new AbortController();
      await Promise.race([
        Promise.allSettled(running),
        delay(LOCAL_PLANE_SHUTDOWN_GRACE_MS, undefined, { signal: grace.signal }).catch(() => {}),
      ]);
      grace.abort();
    }
    await integrations.close();
  };
  // One promise for the server's "close" event and for the plane's own close: a failure
  // that only the event saw would be handled by nobody and end the daemon.
  let closed: Promise<void> | undefined;
  listener.closeIntegrations = () => (closed ??= closeIntegrations());
  return listener;
}

function holdListener(server: Server | SecureServer, listener: PlaneRequestListener): void {
  serverListeners.set(server, listener);
  server.once("close", () => {
    listener.endWaits();
    void listener.closeIntegrations();
  });
}

export function createLocalPlaneServer(options: LocalPlaneOptions = {}): Server {
  const listener = planeListener(LOOPBACK_BINDING, options);
  const server = createServer(listener);
  holdListener(server, listener);
  return server;
}

export function createSelfHostedPlaneServer(
  binding: SelfHostedBinding,
  options: LocalPlaneOptions = {},
): SecureServer {
  const listener = planeListener(binding, options);
  const server = createSecureServer(
    { cert: binding.tls.cert, key: binding.tls.key, minVersion: "TLSv1.2" },
    listener,
  );
  holdListener(server, listener);
  return server;
}

function mcpResourceAudience(origin: string): string {
  return new URL("/mcp/private", `${origin}/`).toString();
}

async function handleRequest(
  binding: PlaneBinding,
  req: IncomingMessage,
  res: ServerResponse,
  options: ServedPlaneOptions,
  assets: string | null,
  integrations: LocalIntegrationRuntime,
): Promise<void> {
  // Positional gate: reads only socket/Host/Origin before inspecting target or history.
  const position = admitRequestPosition(binding, req);
  if (!position.admitted) {
    sendJson(binding, res, 403, { error: "request origin rejected" });
    return;
  }

  const route = classifyLocalPlaneRequestTarget(req.url, req.method, {
    localOnlyReads: binding.mode === "loopback",
  });
  if (route.authority === "reserved-refusal") {
    sendReservedRefusal(binding, res, route);
    return;
  }

  if (route.authority === "ordinary" || route.authority === "management") {
    if (admitOperatorRequest(binding, req) === "unauthenticated") {
      sendOperatorRequired(binding, res);
      return;
    }
  }
  if (route.authority === "management") {
    await handleIntegrationManagement(
      binding,
      route,
      req,
      res,
      position.origin,
      options,
      integrations,
    );
    return;
  }
  if (route.authority === "api") {
    const body =
      route.route === "resolve"
        ? {
            contentType:
              typeof req.headers["content-type"] === "string"
                ? req.headers["content-type"]
                : undefined,
            bytes: await readBodyBytes(req, PRIVATE_SESSION_RESOLVE_MAX_BODY_BYTES),
          }
        : undefined;
    const response = await handleLocalPrivateApi(
      route,
      typeof req.headers.authorization === "string"
        ? req.headers.authorization
        : undefined,
      new URL("/api/v1", `${position.origin}/`).toString(),
      {
        ...(options.directory === undefined ? {} : { directory: options.directory }),
        ...(options.integrationNow === undefined ? {} : { now: options.integrationNow }),
        ...(body === undefined ? {} : { body }),
        readCapacity: options.readCapacity,
      },
    );
    sendJson(binding, res, response.status, response.value, response.headers);
    return;
  }
  if (route.authority === "mcp") {
    // Derive the exact MCP resource URL from the trusted positional origin.
    void mcpResourceAudience(position.origin);
    await integrations.serveMcp(binding, route, req, res, position.origin);
    return;
  }

  const directory = options.directory;
  const method = req.method!;
  const url = route.url;
  const path = url.pathname;
  const directoryOption = directory === undefined ? {} : { directory };

  if (method === "DELETE" && path === "/auth/session") {
    sendJson(binding, res, 200, { ok: true });
    return;
  }
  if (isPublicationPath(path)) {
    sendUnavailable(binding, res, "publication");
    return;
  }
  if (path === seorakRoutes.localIngest()) {
    if (url.search !== "") {
      sendJson(binding, res, 404, { error: "not found" });
      return;
    }
    await handleLocalIngestRequest(binding, req, res, {
      ...directoryOption,
      headers: headersFor(binding),
    });
    return;
  }
  if (binding.mode === "loopback" && req.url === seorakRoutes.actions()) {
    const answer = await handleActionRequest(req, {
      ...directoryOption,
      ...(options.env === undefined ? {} : { env: options.env }),
      csrfMatches: matchesLoopbackCsrf,
      ...(options.integrationNow === undefined ? {} : { now: options.integrationNow }),
    });
    sendJson(binding, res, answer.status, answer.value, answer.headers);
    return;
  }
  if (
    binding.mode === "loopback" &&
    (path === seorakRoutes.accounts() || path.startsWith(`${seorakRoutes.accounts()}/`))
  ) {
    const answer = await handleAccountsRequest(req, path, url.searchParams, {
      ...directoryOption,
      csrfMatches: matchesLoopbackCsrf,
      signal: options.closing,
      ...(options.integrationNow === undefined ? {} : { now: options.integrationNow }),
    });
    if (answer !== null) {
      sendJson(binding, res, answer.status, answer.value, answer.headers);
      return;
    }
  }
  if (
    binding.mode === "loopback" &&
    (path === seorakRoutes.projectIcons() || path.startsWith(`${seorakRoutes.projectIcons()}/`))
  ) {
    const answer = await handleProjectIconsRequest(req, path, {
      ...directoryOption,
      csrfMatches: matchesLoopbackCsrf,
    });
    if (answer !== null) {
      if (answer.kind === "json") {
        sendJson(binding, res, answer.status, answer.value, answer.headers);
      } else if (answer.kind === "empty") {
        res.writeHead(answer.status, {
          ...headersFor(binding),
          ...answer.headers,
        });
        res.end();
      } else {
        res.writeHead(answer.status, {
          ...headersFor(binding),
          "content-type": answer.contentType,
          ...answer.headers,
        });
        res.end(answer.body);
      }
      return;
    }
  }
  if (path === seorakRoutes.chat()) {
    await handleChatRequest(binding, method, req, res, options, {
      loadOverview: loadOverviewProjection,
      loadDeveloperModel: loadDeveloperModelProjection,
    });
    return;
  }
  if (binding.mode === "loopback" && path === seorakRoutes.chatConfig()) {
    await handleChatConfigRequest(binding, method, req, res, directory, writeLocalChatConfig);
    return;
  }
  if (method !== "GET" && method !== "PUT") {
    sendJson(binding, res, 405, { error: "method not allowed" });
    return;
  }

  if (method === "PUT") {
    if (path !== "/settings") {
      sendJson(binding, res, 405, { error: "method not allowed" });
      return;
    }
    await handleSettingsPut(binding, req, res, directory, writeLocalSettings);
    return;
  }

  switch (path) {
    case "/data-plane":
      sendJson(
        binding,
        res,
        200,
        binding.mode === "loopback"
          ? localDataPlaneStatus(directoryOption)
          : selfHostedDataPlaneStatus(directoryOption),
      );
      return;

    case "/health":
      sendJson(binding, res, 200, {
        ok: true,
        authority: binding.mode === "loopback" ? "local" : "remote",
      });
      return;

    case "/history-reach":
      sendJson(binding, res, 200, {
        localHistoryFrom: localHistoryFrom(directory),
      });
      return;

    case "/auth/check":
      sendJson(binding, res, 200, { mode: "session", csrfToken: csrfToken(binding) });
      return;

    case "/workspace":
      sendJson(binding, res, 200, { mode: "personal", members: [] });
      return;

    case "/live":
      try {
        sendJson(
          binding,
          res,
          200,
          buildLocalLive({
            ...directoryOption,
            merges: readProjectMerges(directory),
            rowBudget: SESSION_MATERIALIZATION_MAX_ROWS,
          }),
        );
      } catch (error) {
        if (error instanceof LocalLiveMaterializationTooLargeError) {
          const refusal: SessionMaterializationRefusal = {
            error: "session materialization too large",
            code: "session_materialization_limit",
            detail:
              "The live board holds too many sessions for one complete response. No partial board was returned.",
            projectedRows: error.projectedRows,
            maxRows: error.rowBudget,
          };
          sendJson(binding, res, 413, refusal);
          return;
        }
        throw error;
      }
      return;

    case "/overview": {
      const requested = Number.parseInt(url.searchParams.get("days") ?? "", 10);
      const rangeDays = isOverviewRangeDays(requested)
        ? requested
        : OVERVIEW_RANGE_DAYS[0];
      const period = url.searchParams.get("period");
      if (period !== null && period !== "calendar") {
        sendJson(binding, res, 400, { error: UNKNOWN_PERIOD });
        return;
      }
      const askedZone = url.searchParams.get("timeZone") ?? (period === null ? null : "UTC");
      const timeZone = askedZone === null ? null : zoneNamed(askedZone);
      if (askedZone !== null && timeZone === null) {
        sendJson(binding, res, 400, { error: UNKNOWN_TIME_ZONE });
        return;
      }
      const archivedRepoIds = new Set(
        Object.keys(
          coerceProjectArchive(
            readLocalSettings(directoryOption.directory).projectArchive,
          ).byRepo,
        ),
      );
      const overviewProjection = await loadOverviewProjection(
        directoryOption,
        rangeDays,
        archivedRepoIds,
        readProjectMerges(directory),
        timeZone,
        period !== null,
      );
      sendProjectionResponse(binding, req, res, overviewProjection);
      return;
    }

    case "/sessions": {
      const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
      const limit = Number.isSafeInteger(rawLimit)
        ? Math.max(1, Math.min(SESSION_PAGE_MAX_LIMIT, rawLimit))
        : SESSION_PAGE_DEFAULT_LIMIT;
      sendJson(
        binding,
        res,
        200,
        buildLocalSessionPage({
          ...directoryOption,
          merges: readProjectMerges(directory),
          cursor: url.searchParams.get("cursor"),
          limit,
          repoId: url.searchParams.get("repoId"),
          accountRef: url.searchParams.get("accountRef"),
        }),
      );
      return;
    }

    case "/settings":
      sendJson(binding, res, 200, shownLocalSettings(directory));
      return;

    case "/developer-model": {
      const requested = Number.parseInt(url.searchParams.get("days") ?? "", 10);
      const rangeDays = isOverviewRangeDays(requested)
        ? requested
        : OVERVIEW_RANGE_DAYS[0];
      const repoId = url.searchParams.get("repoId");
      const modelProjection = await loadDeveloperModelProjection(
        directoryOption,
        rangeDays,
        repoId,
        readProjectMerges(directory),
      );
      sendProjectionResponse(binding, req, res, modelProjection);
      return;
    }

    case "/interventions": {
      const nowMs = options.integrationNow ? options.integrationNow().getTime() : undefined;
      sendJson(
        binding,
        res,
        200,
        listLocalInterventions({
          ...directoryOption,
          ...(nowMs === undefined ? {} : { nowMs }),
        }),
      );
      return;
    }

    case "/delivery-health":
      sendUnavailable(binding, res, "deliveryHealth");
      return;

    case "/footprint":
    case "/resources":
    case "/leaks":
    case "/capacity":
      if (binding.mode !== "loopback") break;
      await sendFootprintRead(binding, res, path, url, options);
      return;

    case "/preflight":
      if (binding.mode !== "loopback") break;
      await sendPreflightRead(binding, res, url, options);
      return;

    default:
      break;
  }

  const verify = path.match(/^\/sessions\/([^/]+)\/verify$/);
  if (verify !== null) {
    await sendSessionVerifyRead(binding, res, verify[1]!, options);
    return;
  }

  const outcome = path.match(/^\/sessions\/([^/]+)\/outcome$/);
  if (outcome !== null) {
    const sessionId = readSessionId(binding, res, outcome[1]!);
    if (sessionId === null) return;
    let body: Uint8Array | null;
    try {
      body = await serveSessionRead(
        () => ({
          kind: "outcome",
          directory: directory ?? null,
          sessionId,
          rowBudget: binding.mode === "loopback" ? null : SESSION_OUTCOME_MAX_ROWS,
          as: "body",
        }),
        () => {
          const built = buildLocalSessionOutcome(sessionId, {
            ...directoryOption,
            rowBudget: binding.mode === "loopback" ? null : SESSION_OUTCOME_MAX_ROWS,
          });
          return built === null ? null : jsonBody(built);
        },
      );
    } catch (error) {
      if (error instanceof LocalSessionOutcomeTooLargeError) {
        const refusal: SessionOutcomeRefusal = {
          error: "session outcome too large",
          code: "session_outcome_limit",
          detail:
            "This session has too many outcome events for one complete response. No partial outcome was returned.",
          projectedRows: error.projectedRows,
          maxRows: error.rowBudget,
        };
        sendJson(binding, res, 413, refusal);
        return;
      }
      throw error;
    }
    if (body === null) {
      sendJson(binding, res, 404, { error: "not found" });
      return;
    }
    sendJsonBody(binding, res, body);
    return;
  }

  const session = path.match(/^\/sessions\/([^/]+)$/);
  if (session !== null) {
    const sessionId = readSessionId(binding, res, session[1]!);
    if (sessionId === null) return;
    const summary = buildLocalSessionSummary(sessionId, {
      ...directoryOption,
      merges: readProjectMerges(directory),
    });
    if (summary === null) {
      sendJson(binding, res, 404, { error: "not found" });
      return;
    }
    sendJson(binding, res, 200, summary);
    return;
  }

  const replay = path.match(/^\/replay\/([^/]+)$/);
  if (replay !== null) {
    const sessionId = readSessionId(binding, res, replay[1]!);
    if (sessionId === null) return;
    let body: Uint8Array | null;
    try {
      body = await serveSessionRead(
        () => ({
          kind: "replay",
          directory: directory ?? null,
          sessionId,
          rowBudget: binding.mode === "loopback" ? null : SESSION_REPLAY_MAX_ROWS,
          as: "body",
        }),
        () => {
          const built = buildLocalReplay(sessionId, {
            ...directoryOption,
            rowBudget: binding.mode === "loopback" ? null : SESSION_REPLAY_MAX_ROWS,
          });
          return built === null ? null : jsonBody(built);
        },
      );
    } catch (error) {
      if (error instanceof LocalReplayTooLargeError) {
        sendJson(binding, res, 413, {
          error: "replay too large",
          detail:
            "This session has too many events for one honest replay. No partial timeline was returned.",
          projectedRows: error.projectedRows,
          maxRows: error.rowBudget,
        });
        return;
      }
      throw error;
    }
    if (body === null) {
      sendJson(binding, res, 404, { error: "not found" });
      return;
    }
    sendJsonBody(binding, res, body);
    return;
  }

  if (assets !== null) {
    if (path === "/") {
      res.writeHead(302, { ...headersFor(binding), location: "/dashboard" });
      res.end();
      return;
    }
    if (serveAsset(binding, res, assets, path)) return;
  }
  sendJson(binding, res, 404, { error: "not found" });
}

export async function startLocalPlane(
  options: LocalPlaneOptions & { port?: number } = {},
): Promise<StartedLocalPlane> {
  const port = options.port ?? DEFAULT_LOCAL_PLANE_PORT;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("local plane port must be an integer from 1 to 65535");
  }
  const server = createLocalPlaneServer(options);
  await new Promise<void>((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolvePort());
  });
  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  return started(server, `http://127.0.0.1:${boundPort}`, options);
}

export async function startSelfHostedPlane(
  binding: SelfHostedBinding,
  options: LocalPlaneOptions = {},
): Promise<StartedLocalPlane> {
  const server = createSelfHostedPlaneServer(binding, options);
  await new Promise<void>((resolveBind, reject) => {
    server.once("error", reject);
    server.listen(binding.port, binding.bindAddress, () => resolveBind());
  });
  return started(server, binding.origin, options);
}

function started(
  server: Server | SecureServer,
  url: string,
  options: LocalPlaneOptions,
): StartedLocalPlane {
  const bundle = resolveDashboardBundle(options.assetsDirectory);
  const releaseProjectionThread = holdProjectionThread();
  // Kept here because `closeAllConnections()` only knows a TLS connection whose
  // handshake is done. A client that never finishes one would hold `close()` for
  // the two minutes Node allows it.
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return {
    server,
    url,
    dashboardUrl: bundle.state === "ready" ? `${url}/dashboard` : null,
    dashboardRefusal: dashboardBundleRefusal(bundle),
    close: async () => {
      serverListeners.get(server)?.endWaits();
      try {
        let grace: NodeJS.Timeout | null = null;
        await new Promise<void>((done, reject) => {
          server.close((error) => (error === undefined ? done() : reject(error)));
          server.closeIdleConnections();
          grace = setTimeout(() => {
            for (const socket of sockets) socket.destroy();
          }, LOCAL_PLANE_SHUTDOWN_GRACE_MS);
          grace.unref();
        });
        if (grace !== null) clearTimeout(grace);
        // Together: a request that is waited for may itself wait for a build, and letting go
        // of the thread is what ends it.
        await Promise.all([
          releaseProjectionThread(),
          serverListeners.get(server)?.closeIntegrations(),
        ]);
      } finally {
        // Even when closing failed: a plane that never lets go keeps the thread
        // alive past every other plane's close.
        await releaseProjectionThread();
      }
    },
  };
}
