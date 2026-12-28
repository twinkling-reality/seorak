/**
 * Loopback-only HTTP route handler for `/accounts*`:
 *   - GET    /accounts                 -> LocalAccountsSnapshot
 *   - POST   /accounts/discover        -> LocalAccountDiscoveryResult
 *   - POST   /accounts                 -> connect one profile or batch `{ profiles: [...] }`
 *   - POST   /accounts/refresh         -> trigger opt-in cached quota refresh
 *   - PATCH  /accounts/:accountRef     -> rename label, toggle polling, or repair hooks
 *   - DELETE /accounts/:accountRef     -> disconnect profile (optional `?stripHooks=1`)
 *
 * SECURITY & PRIVACY:
 *   - Mounted ONLY on `binding.mode === "loopback"`. Self-hosted and hosted planes
 *     never expose `/accounts*` (local profile paths and labels stay on-machine).
 *   - Mutating routes require Origin + loopback `x-seorak-csrf` (+ JSON Content-Type
 *     for POST/PATCH) before reading any request body.
 *   - Never accepts, stores, logs, or returns credentials, tokens, or emails.
 */
import type { IncomingMessage } from "node:http";
import {
  ACCOUNT_REF_PATTERN,
  type AccountProfileAgent,
} from "@seorak/types";
import { pollConnectedAccountQuotas } from "./account-quota-probe.ts";
import { reconcileLocalTailedSessionAccounts } from "./accounts-reconcile.ts";
import {
  addOrUpdateAccountProfile,
  connectAllDiscoveredAccounts,
  discoverLocalAccounts,
  isProfileAgent,
  removeAccountProfile,
  updateAccountProfile,
} from "./accounts-registry.ts";
import type { LeftOutEvents } from "./install.ts";
import { isPlainObject } from "./json-guards.ts";
import { isJsonContentType, readBoundedBodyBuffer } from "./local-http-utils.ts";
import { serveAccounts } from "./local-plane/projection-serve.ts";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_BATCH_PROFILES = 32;

export interface AccountsRouteAnswer {
  status: number;
  value: unknown;
  headers?: Record<string, string>;
}

export interface AccountsRouteOptions {
  directory?: string;
  homeDir?: string;
  binDir?: string;
  csrfMatches: (presented: string) => boolean;
  now?: () => Date;
  /** Ends the quota question that a refresh waits for. */
  signal?: AbortSignal;
}

function refuseUnread(status: number, error: string): AccountsRouteAnswer {
  return { status, value: { error }, headers: { connection: "close" } };
}

function refuseMutatingBeforeBody(
  req: IncomingMessage,
  options: AccountsRouteOptions,
  requireJson: boolean,
): AccountsRouteAnswer | null {
  if (typeof req.headers.origin !== "string") {
    return refuseUnread(403, "origin required");
  }
  if (requireJson && !isJsonContentType(req)) {
    return refuseUnread(415, "content-type must be application/json");
  }
  const presented = req.headers["x-seorak-csrf"];
  if (typeof presented !== "string" || !options.csrfMatches(presented)) {
    return refuseUnread(403, "csrf token required");
  }
  return null;
}

async function readBoundedJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; answer: AccountsRouteAnswer }> {
  const buffer = await readBoundedBodyBuffer(req, MAX_BODY_BYTES);
  if (buffer === null) {
    return { ok: false, answer: refuseUnread(413, "request body too large") };
  }
  const text = buffer.toString("utf8").trim();
  if (!text) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, answer: { status: 400, value: { error: "invalid JSON body" } } };
  }
}

export async function handleAccountsRequest(
  req: IncomingMessage,
  pathname: string,
  searchParams: URLSearchParams,
  options: AccountsRouteOptions,
): Promise<AccountsRouteAnswer | null> {
  const method = req.method ?? "GET";
  const now = options.now ? options.now() : new Date();
  const baseOpts = {
    ...(options.directory !== undefined ? { directory: options.directory } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.binDir !== undefined ? { binDir: options.binDir } : {}),
  };

  const snapshot = () => serveAccounts(baseOpts, options.now ?? (() => new Date()));

  // GET /accounts
  if (pathname === "/accounts" && method === "GET") {
    return {
      status: 200,
      value: await snapshot(),
    };
  }

  // POST /accounts/discover
  if (pathname === "/accounts/discover") {
    if (method !== "POST") {
      return {
        status: 405,
        value: { error: "method not allowed" },
        headers: { allow: "POST" },
      };
    }
    const refused = refuseMutatingBeforeBody(req, options, true);
    if (refused) return refused;
    const parsed = await readBoundedJsonBody(req);
    if (!parsed.ok) return parsed.answer;
    return {
      status: 200,
      value: discoverLocalAccounts({ ...baseOpts, now }),
    };
  }

  // POST /accounts/refresh
  if (pathname === "/accounts/refresh") {
    if (method !== "POST") {
      return {
        status: 405,
        value: { error: "method not allowed" },
        headers: { allow: "POST" },
      };
    }
    const refused = refuseMutatingBeforeBody(req, options, true);
    if (refused) return refused;
    const parsed = await readBoundedJsonBody(req);
    if (!parsed.ok) return parsed.answer;
    let targetRef: string | undefined;
    if (isPlainObject(parsed.value) && parsed.value.accountRef !== undefined) {
      if (
        typeof parsed.value.accountRef !== "string" ||
        !ACCOUNT_REF_PATTERN.test(parsed.value.accountRef)
      ) {
        return { status: 400, value: { error: "invalid accountRef" } };
      }
      targetRef = parsed.value.accountRef;
    }
    const outcomes = await pollConnectedAccountQuotas({
      ...baseOpts,
      nowMs: now.getTime(),
      manual: true,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(targetRef !== undefined ? { accountRef: targetRef } : {}),
    });
    return {
      status: 200,
      value: {
        outcomes,
        snapshot: await snapshot(),
      },
    };
  }

  // POST /accounts (single or batch connect)
  if (pathname === "/accounts") {
    if (method !== "POST") {
      return {
        status: 405,
        value: { error: "method not allowed" },
        headers: { allow: "GET, POST" },
      };
    }
    const refused = refuseMutatingBeforeBody(req, options, true);
    if (refused) return refused;
    const parsed = await readBoundedJsonBody(req);
    if (!parsed.ok) return parsed.answer;
    if (!isPlainObject(parsed.value)) {
      return { status: 400, value: { error: "request body must be a JSON object" } };
    }

    if (parsed.value.connectAll === true) {
      const agents = Array.isArray(parsed.value.agents)
        ? parsed.value.agents.filter((item): item is AccountProfileAgent => isProfileAgent(item))
        : undefined;
      const result = connectAllDiscoveredAccounts({
        ...baseOpts,
        ...(agents && agents.length > 0 ? { agents } : {}),
        quotaPollingEnabled: parsed.value.quotaPollingEnabled === true,
        installHooks: parsed.value.installHooks !== false,
        repairExistingHooks: parsed.value.repairHooks !== false,
        now,
      });
      reconcileLocalTailedSessionAccounts({
        ...(options.directory !== undefined ? { directory: options.directory } : {}),
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      });
      return {
        status: result.connected.length > 0 ? 201 : 200,
        value: {
          connected: result.connected,
          repaired: result.repaired,
          errors: result.errors,
          discovered: result.discovered,
          snapshot: await snapshot(),
        },
      };
    }

    if (Array.isArray(parsed.value.profiles)) {
      const items = parsed.value.profiles;
      if (items.length === 0 || items.length > MAX_BATCH_PROFILES) {
        return {
          status: 400,
          value: { error: `profiles must contain between 1 and ${MAX_BATCH_PROFILES} entries` },
        };
      }
      const connected: Array<{ accountRef: string; label: string; agent: AccountProfileAgent; created: boolean; leftOut?: LeftOutEvents }> = [];
      const errors: Array<{ configDir: string; error: string }> = [];
      for (const item of items) {
        if (!isPlainObject(item) || !isProfileAgent(item.agent) || typeof item.configDir !== "string") {
          errors.push({ configDir: "", error: "invalid profile entry" });
          continue;
        }
        try {
          const added = addOrUpdateAccountProfile({
            ...baseOpts,
            agent: item.agent,
            configDir: item.configDir,
            ...(typeof item.label === "string" ? { label: item.label } : {}),
            ...(typeof item.monthlyCostUsd === "number" || item.monthlyCostUsd === null
              ? { monthlyCostUsd: item.monthlyCostUsd }
              : {}),
            quotaPollingEnabled: item.quotaPollingEnabled === true,
            installHooks: item.installHooks !== false,
            now,
          });
          connected.push({
            accountRef: added.profile.accountRef,
            label: added.profile.label,
            agent: added.profile.agent,
            created: added.created,
            ...(added.hookInstall?.leftOut ? { leftOut: added.hookInstall.leftOut } : {}),
          });
        } catch (error) {
          errors.push({
            configDir: item.configDir,
            error: (error as Error).message,
          });
        }
      }
      reconcileLocalTailedSessionAccounts({
        ...(options.directory !== undefined ? { directory: options.directory } : {}),
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      });
      return {
        status: 201,
        value: {
          connected,
          errors,
          snapshot: await snapshot(),
        },
      };
    }

    if (!isProfileAgent(parsed.value.agent)) {
      return { status: 400, value: { error: "valid agent is required" } };
    }
    if (typeof parsed.value.configDir !== "string" || !parsed.value.configDir.trim()) {
      return { status: 400, value: { error: "configDir is required" } };
    }
    let result: ReturnType<typeof addOrUpdateAccountProfile>;
    try {
      result = addOrUpdateAccountProfile({
        ...baseOpts,
        agent: parsed.value.agent,
        configDir: parsed.value.configDir,
        ...(typeof parsed.value.label === "string" ? { label: parsed.value.label } : {}),
        ...(typeof parsed.value.monthlyCostUsd === "number" || parsed.value.monthlyCostUsd === null
          ? { monthlyCostUsd: parsed.value.monthlyCostUsd }
          : {}),
        quotaPollingEnabled: parsed.value.quotaPollingEnabled === true,
        installHooks: parsed.value.installHooks !== false,
        now,
      });
      reconcileLocalTailedSessionAccounts({
        ...(options.directory !== undefined ? { directory: options.directory } : {}),
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      });
    } catch (error) {
      const message = (error as Error).message;
      const status = message.includes("already exists") ? 409 : 400;
      return { status, value: { error: message } };
    }
    return {
      status: result.created ? 201 : 200,
      value: {
        account: result.profile,
        created: result.created,
        hookStatus: result.hookStatus,
        hooksBound: result.hooksBound,
        hooksExpected: result.hooksExpected,
        ...(result.hookInstall?.leftOut ? { leftOut: result.hookInstall.leftOut } : {}),
        snapshot: await snapshot(),
      },
    };
  }

  // PATCH / DELETE /accounts/:accountRef
  if (pathname.startsWith("/accounts/")) {
    const rawRef = pathname.slice("/accounts/".length);
    if (!rawRef || rawRef.includes("/")) return null;
    let accountRef: string;
    try {
      accountRef = decodeURIComponent(rawRef);
    } catch {
      return { status: 400, value: { error: "invalid accountRef encoding" } };
    }
    if (!ACCOUNT_REF_PATTERN.test(accountRef)) {
      return { status: 400, value: { error: "invalid accountRef" } };
    }

    if (method === "PATCH") {
      const refused = refuseMutatingBeforeBody(req, options, true);
      if (refused) return refused;
      const parsed = await readBoundedJsonBody(req);
      if (!parsed.ok) return parsed.answer;
      if (!isPlainObject(parsed.value)) {
        return { status: 400, value: { error: "request body must be a JSON object" } };
      }
      let updated: ReturnType<typeof updateAccountProfile>;
      try {
        updated = updateAccountProfile({
          ...baseOpts,
          accountRef,
          ...(typeof parsed.value.label === "string" ? { label: parsed.value.label } : {}),
          ...(typeof parsed.value.quotaPollingEnabled === "boolean"
            ? { quotaPollingEnabled: parsed.value.quotaPollingEnabled }
            : {}),
          ...(typeof parsed.value.monthlyCostUsd === "number" || parsed.value.monthlyCostUsd === null
            ? { monthlyCostUsd: parsed.value.monthlyCostUsd }
            : {}),
          repairHooks: parsed.value.repairHooks === true,
        });
      } catch (error) {
        const message = (error as Error).message;
        const status = message.includes("not found")
          ? 404
          : message.includes("already exists")
            ? 409
            : 400;
        return { status, value: { error: message } };
      }
      return {
        status: 200,
        value: {
          account: updated.profile,
          hookStatus: updated.hookStatus,
          hooksBound: updated.hooksBound,
          hooksExpected: updated.hooksExpected,
          ...(updated.hookInstall?.leftOut ? { leftOut: updated.hookInstall.leftOut } : {}),
          snapshot: await snapshot(),
        },
      };
    }

    if (method === "DELETE") {
      const refused = refuseMutatingBeforeBody(req, options, false);
      if (refused) return refused;
      const stripHooks =
        searchParams.get("stripHooks") === "1" ||
        searchParams.get("stripHooks") === "true";
      let removed: ReturnType<typeof removeAccountProfile>;
      try {
        removed = removeAccountProfile({
          ...baseOpts,
          accountRefOrLabel: accountRef,
          stripHooks,
        });
      } catch (error) {
        const message = (error as Error).message;
        return { status: message.includes("not found") ? 404 : 400, value: { error: message } };
      }
      return {
        status: 200,
        value: {
          removed: removed.removed,
          snapshot: await snapshot(),
        },
      };
    }

    return {
      status: 405,
      value: { error: "method not allowed" },
      headers: { allow: "PATCH, DELETE" },
    };
  }

  return null;
}
