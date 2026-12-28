import type { IncomingMessage, ServerResponse } from "node:http";
import {
  issueLocalIntegrationCredential,
  LOCAL_INTEGRATION_OWNER_COMMAND_MAX_BYTES,
  LocalIntegrationCredentialRequestError,
} from "../local-integration-management.ts";
import {
  listLocalIntegrationCredentials,
  listLocalIntegrationProjects,
  revokeLocalIntegrationCredential,
} from "../local-integration-store.ts";
import type { LocalPlaneRoute } from "../local-plane-routes.ts";
import {
  createLocalPrivateMcpResourceServer,
  LOCAL_PRIVATE_MCP_MAX_REQUEST_BYTES,
  type LocalPrivateMcpResourceServer,
} from "../local-private-mcp-resource.ts";
import type { PlaneBinding } from "../plane-binding.ts";
import {
  incomingHeaders,
  isJsonRequest,
  readBodyBytes,
  sendFetchResponse,
  sendJson,
} from "./http.ts";
import type { LocalPlaneOptions } from "./types.ts";

export type ManagementRoute = Extract<LocalPlaneRoute, { authority: "management" }>;

function integrationNow(options: LocalPlaneOptions): Date {
  return options.integrationNow?.() ?? new Date();
}

export async function handleIntegrationManagement(
  binding: PlaneBinding,
  route: ManagementRoute,
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
  options: LocalPlaneOptions,
  integrations: LocalIntegrationRuntime,
): Promise<void> {
  const directoryOption =
    options.directory === undefined ? {} : { directory: options.directory };
  const nowMs = integrationNow(options).getTime();
  try {
    if (route.route === "inventory") {
      sendJson(
        binding,
        res,
        200,
        listLocalIntegrationCredentials({ ...directoryOption, nowMs }),
      );
      return;
    }
    if (route.route === "projects") {
      sendJson(
        binding,
        res,
        200,
        listLocalIntegrationProjects({ ...directoryOption, nowMs }),
      );
      return;
    }
    if (!isJsonRequest(req)) {
      sendJson(binding, res, 415, { error: "content-type must be application/json" });
      return;
    }
    const bytes = await readBodyBytes(req, LOCAL_INTEGRATION_OWNER_COMMAND_MAX_BYTES);
    if (bytes === null) {
      sendJson(binding, res, 413, { error: "integration owner command too large" });
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString("utf8"));
    } catch {
      sendJson(binding, res, 400, { error: "integration owner command invalid" });
      return;
    }
    if (route.route === "issue") {
      const issued = issueLocalIntegrationCredential(origin, value, {
        ...directoryOption,
        nowMs,
        localOnlyScopes: binding.mode === "loopback",
      });
      integrations.guardIssuedCredentialResponse(res, () => {
        const cleanupNowMs = integrationNow(options).getTime();
        const revoked = revokeLocalIntegrationCredential(
          issued.credentialRef.slice("icr_".length),
          {
            ...directoryOption,
            nowMs: cleanupNowMs,
          },
        );
        if (revoked) return;
        const retained = listLocalIntegrationCredentials({
          ...directoryOption,
          nowMs: cleanupNowMs,
        }).credentials.find(
          (credential) => credential.credentialRef === issued.credentialRef,
        );
        if (
          retained !== undefined &&
          retained.revokedAt === null &&
          Date.parse(retained.expiresAt) > cleanupNowMs
        ) {
          throw new Error("undelivered integration credential remains active");
        }
      });
      sendJson(binding, res, 201, issued);
      return;
    }
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.keys(value).length !== 0
    ) {
      sendJson(binding, res, 400, {
        error: "revocation command must be an empty object",
      });
      return;
    }
    const revoked = revokeLocalIntegrationCredential(route.credentialId, {
      ...directoryOption,
      nowMs,
    });
    sendJson(binding, res, revoked ? 200 : 404, { ok: revoked });
  } catch (error) {
    if (error instanceof LocalIntegrationCredentialRequestError) {
      sendJson(binding, res, error.status, { error: error.responseMessage });
      return;
    }
    sendJson(binding, res, 503, {
      error: "integration credential authority unavailable",
    });
  }
}

export class LocalIntegrationRuntime {
  readonly #resources = new Map<string, LocalPrivateMcpResourceServer>();
  readonly #issuedResponses = new Set<Promise<void>>();
  readonly #options: LocalPlaneOptions;
  #issuedResponseFailure: Error | null = null;
  #closePromise: Promise<void> | null = null;

  constructor(options: LocalPlaneOptions) {
    this.#options = options;
  }

  guardIssuedCredentialResponse(res: ServerResponse, revoke: () => void): void {
    const revokeUndelivered = (): void => {
      try {
        revoke();
      } catch (error) {
        this.#issuedResponseFailure ??=
          error instanceof Error
            ? error
            : new Error("undelivered integration credential could not be revoked");
      }
    };
    if (res.destroyed || res.closed) {
      revokeUndelivered();
      return;
    }
    let finished = false;
    let settle!: () => void;
    const pending = new Promise<void>((resolvePending) => {
      settle = resolvePending;
    });
    const resolved = pending.finally(() => {
      this.#issuedResponses.delete(resolved);
    });
    this.#issuedResponses.add(resolved);
    res.once("finish", () => {
      finished = true;
      settle();
    });
    res.once("close", () => {
      try {
        if (!finished) revokeUndelivered();
      } finally {
        settle();
      }
    });
  }

  async serveMcp(
    binding: PlaneBinding,
    _route: Extract<LocalPlaneRoute, { authority: "mcp" }>,
    req: IncomingMessage,
    res: ServerResponse,
    origin: string,
  ): Promise<void> {
    const resourceUrl = new URL("/mcp/private", `${origin}/`).toString();
    const localOnlyTools = binding.mode === "loopback";
    const key = `${binding.mode} ${resourceUrl}`;
    let resource = this.#resources.get(key);
    if (resource === undefined) {
      resource = createLocalPrivateMcpResourceServer({
        resourceServerUrl: resourceUrl,
        localOnlyTools,
        ...(this.#options.readCapacity === undefined
          ? {}
          : { readCapacity: this.#options.readCapacity }),
        ...(this.#options.directory === undefined
          ? {}
          : { directory: this.#options.directory }),
        ...(this.#options.integrationNow === undefined
          ? {}
          : { now: this.#options.integrationNow }),
      });
      this.#resources.set(key, resource);
    }
    const bytes = await readBodyBytes(req, LOCAL_PRIVATE_MCP_MAX_REQUEST_BYTES);
    const body = bytes ?? Buffer.alloc(LOCAL_PRIVATE_MCP_MAX_REQUEST_BYTES + 1);
    const request = new Request(resourceUrl, {
      method: "POST",
      headers: incomingHeaders(req),
      body,
    });
    await sendFetchResponse(binding, res, await resource.fetch(request));
  }

  close(): Promise<void> {
    this.#closePromise ??= Promise.all([
      ...this.#issuedResponses,
      ...[...this.#resources.values()].map((resource) => resource.close()),
    ]).then(() => {
      if (this.#issuedResponseFailure !== null) throw this.#issuedResponseFailure;
    });
    return this.#closePromise;
  }
}
