/**
 * `POST /actions` (ADR 011 decision 9): the primary UI's click, on the loopback
 * binding only. The self-hosted binding and the hosted worker have no such
 * route.
 *
 * The plane's positional gate has already run: the `Host` names this loopback
 * listener, and an `Origin`, when present, is this plane's own. This route is
 * stricter than `PUT /settings` because what it queues leads to removal, so it
 * refuses, before reading a byte of the body:
 *
 *   1. a request with no `Origin` at all (a browser sends one on every POST, so
 *      a missing one is not the UI);
 *   2. a body that is not `application/json`, which keeps it out of reach of a
 *      cross-site form, whose content types need no preflight;
 *   3. an `x-seorak-csrf` that is not the token this plane start minted for the
 *      loopback binding. `GET /auth/check` hands that token to a same-origin
 *      reader and to no one else, and the self-hosted binding mints its own.
 *
 * Then the body is bounded, parsed, and handed to the shared validator, which
 * queues one inbox file or refuses with a reason. The answer is
 * `ResourceActionQueued` (202) or a `ResourceActionRefusal` whose message is
 * the reason's fixed one; any detail (a path, an errno) goes to the local log.
 *
 * The plane routes here only for a target spelled exactly `/actions`: no query,
 * no trailing slash, no dot segment. A same-user process can imitate the
 * browser and reach this route, which ADR 011 decision 8a states; the request
 * then passes every check the runner re-runs, like any other.
 */
import type { IncomingMessage } from "node:http";
import {
  RESOURCE_ACTION_LIMITS,
  type ResourceActionRefusal,
  type ResourceActionRefusalReason,
} from "@seorak/types";
import { isJsonContentType, readBoundedBodyBuffer } from "./local-http-utils.ts";
import {
  ResourceActionRefused,
  parseResourceActionRequest,
  queueResourceActionRequest,
} from "./actions/request.ts";

export interface ActionAnswer {
  status: number;
  value: unknown;
  headers?: Record<string, string>;
}

export interface ActionRouteOptions {
  /** Collector state directory; defaults to `SEORAK_DIR`. */
  directory?: string;
  /** Process environment to read `SEORAK_ACTIONS` from; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** True only for the token this plane start minted for the loopback binding. */
  csrfMatches: (presented: string) => boolean;
  now?: () => Date;
}

const REFUSAL_STATUS: Record<ResourceActionRefusalReason, number> = {
  invalid_request: 400,
  unknown_ref: 409,
  stale_fingerprint: 409,
  not_offered: 409,
  unacknowledged: 409,
  already_pending: 409,
  inbox_full: 429,
  inbox_unavailable: 503,
  ledger_unavailable: 503,
  actions_disabled: 503,
};

/** A refusal before the body was read: the connection closes rather than carry the unread body. */
function refuseUnread(status: number, error: string): ActionAnswer {
  return { status, value: { error }, headers: { connection: "close" } };
}

/** What must hold before the body is read. Null: read it. */
function refuseBeforeBody(req: IncomingMessage, options: ActionRouteOptions): ActionAnswer | null {
  if (typeof req.headers.origin !== "string") return refuseUnread(403, "origin required");
  if (!isJsonContentType(req)) return refuseUnread(415, "content-type must be application/json");
  const presented = req.headers["x-seorak-csrf"];
  if (typeof presented !== "string" || !options.csrfMatches(presented)) {
    return refuseUnread(403, "csrf token required");
  }
  return null;
}

async function readBoundedBody(req: IncomingMessage): Promise<Buffer | null> {
  return readBoundedBodyBuffer(req, RESOURCE_ACTION_LIMITS.requestBodyMaxBytes);
}

function refusal(error: ResourceActionRefused): ActionAnswer {
  if (error.detail !== "") console.error(`[seorak/collector] action request refused (${error.reason}): ${error.detail}`);
  const value: ResourceActionRefusal = {
    error: error.message,
    reason: error.reason,
    ...(error.requestRef === null ? {} : { requestRef: error.requestRef }),
  };
  return { status: REFUSAL_STATUS[error.reason], value };
}

/** Answer one request whose target is exactly `/actions`, on the loopback binding. */
export async function handleActionRequest(req: IncomingMessage, options: ActionRouteOptions): Promise<ActionAnswer> {
  if (req.method !== "POST") {
    return { status: 405, value: { error: "method not allowed" }, headers: { allow: "POST" } };
  }

  const refused = refuseBeforeBody(req, options);
  if (refused !== null) return refused;

  const body = await readBoundedBody(req);
  if (body === null) return refuseUnread(413, "action request too large");

  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      throw new ResourceActionRefused("invalid_request", "the body is not JSON");
    }
    const request = parseResourceActionRequest(parsed);
    const queued = queueResourceActionRequest(request, {
      ...(options.directory === undefined ? {} : { directory: options.directory }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.now === undefined ? {} : { now: options.now() }),
      source: "http",
    });
    return { status: 202, value: queued };
  } catch (error) {
    if (error instanceof ResourceActionRefused) return refusal(error);
    throw error;
  }
}
