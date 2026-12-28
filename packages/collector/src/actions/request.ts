/**
 * The action request validator (ADR 011 decision 8a). The loopback plane's
 * `POST /actions` and the terminal's `seorak reclaim` both queue through here:
 * a request is checked against the ledger as it stands, then written as one
 * inbox file, and nothing else happens. No removal, no signal, no runner.
 *
 * The checks here answer the developer at the moment of the click. They do not
 * replace the runner's: the runner re-runs every check in decision 8c against
 * fresh facts before it acts, because the ledger can change in between.
 *
 * Prevent actions and leak requests parse, so the contract stays whole, and a
 * Prevent action `resources/offers.ts` does not count as built (none yet) is
 * refused `not_offered`, on a row or a leak finding: nothing can act on it
 * until Prevent and the leak loop land, and a queued request that lapses
 * unacted would tell the developer it worked.
 *
 * A refusal answers one fixed message per reason. What went wrong in detail (a
 * path, an errno) is kept in `detail` for the local log and is never answered.
 */
import { randomBytes } from "node:crypto";
import {
  LEAK_REF_PATTERN,
  RESOURCE_ACTION_LIMITS,
  RESOURCE_FINGERPRINT_PATTERN,
  RESOURCE_PREVENT_ACTIONS,
  RESOURCE_READ_LIMITS,
  RESOURCE_REF_PATTERN,
  isResourceAction,
  isResourceNeedsReviewReason,
  type ResourceActionQueued,
  type ResourceActionRefusalReason,
  type ResourceActionRequest,
  type ResourceFixAction,
  type ResourceNeedsReviewReason,
  type ResourcePreventAction,
} from "@seorak/types";
import { readOrCreateSalt } from "../git.ts";
import { resourceRefFor, servedResourceFingerprintFor } from "../local-resource-queries.ts";
import { BUILT_PREVENT_ACTIONS } from "../resources/offers.ts";
import { listResources, type LocalResourceRow } from "../resources/query.ts";
import { openResourceStoreReadOnly, type ResourceStore } from "../resources/store.ts";
import {
  ActionInboxUnavailableError,
  pendingByResource,
  readActionInbox,
  writeActionRequest,
  type ActionRequestSource,
} from "./inbox.ts";

/** The one message each refusal answers. Content-free: no path, no error text. */
export const RESOURCE_ACTION_REFUSAL_MESSAGES: Readonly<Record<ResourceActionRefusalReason, string>> = {
  invalid_request: "the action request is not one this collector takes",
  unknown_ref: "no present item has this ref",
  stale_fingerprint: "the item changed since it was read; read it again",
  not_offered: "the item does not offer this action",
  unacknowledged: "acknowledged must name exactly the item's needs_review reasons",
  already_pending: "a request for this item is already queued",
  inbox_full: "the action inbox is full; let the runner take what is queued",
  inbox_unavailable: "the action inbox cannot be used",
  ledger_unavailable: "the resource ledger cannot be read",
  actions_disabled: "actions are disabled on this collector",
};

/** A request that was not queued, and why. */
export class ResourceActionRefused extends Error {
  readonly reason: ResourceActionRefusalReason;
  /** What went wrong in detail, for the local log only; may name local paths. */
  readonly detail: string;
  /** With `already_pending` only: the request already queued for the item. */
  readonly requestRef: string | null;
  constructor(reason: ResourceActionRefusalReason, detail = "", requestRef: string | null = null) {
    super(RESOURCE_ACTION_REFUSAL_MESSAGES[reason]);
    this.name = "ResourceActionRefused";
    this.reason = reason;
    this.detail = detail;
    this.requestRef = requestRef;
  }
}

function invalid(detail: string): never {
  throw new ResourceActionRefused("invalid_request", detail);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function isPreventAction(action: string): action is ResourcePreventAction {
  return (RESOURCE_PREVENT_ACTIONS as readonly string[]).includes(action);
}

/**
 * Read a request body that has already been parsed as JSON. Closed: exactly the
 * four fields of one of the two request shapes, each from its closed set, and
 * a fresh object back so nothing else rides along.
 */
export function parseResourceActionRequest(value: unknown): ResourceActionRequest {
  if (!isPlainObject(value)) invalid("an action request is a JSON object");
  const hasResource = Object.hasOwn(value, "resourceRef");
  const hasLeak = Object.hasOwn(value, "leakRef");
  if (hasResource === hasLeak) invalid("an action request names exactly one of resourceRef or leakRef");
  const refKey = hasResource ? "resourceRef" : "leakRef";
  const allowed = new Set(["action", refKey, "fingerprint", "acknowledged"]);
  const keys = Object.keys(value);
  if (keys.length !== allowed.size || keys.some((key) => !allowed.has(key))) {
    invalid("an action request has exactly action, a ref, fingerprint, and acknowledged");
  }

  const { action, fingerprint, acknowledged } = value;
  const ref = value[refKey];
  if (!isResourceAction(action)) invalid("action is not one this contract names");
  if (hasLeak && !isPreventAction(action)) invalid("a leak finding takes a prevent action only");
  const pattern = hasResource ? RESOURCE_REF_PATTERN : LEAK_REF_PATTERN;
  if (typeof ref !== "string" || !pattern.test(ref)) invalid(`${refKey} is not an opaque reference`);
  if (typeof fingerprint !== "string" || !RESOURCE_FINGERPRINT_PATTERN.test(fingerprint)) {
    invalid("fingerprint is not one a read serves");
  }
  if (!Array.isArray(acknowledged)) invalid("acknowledged is a list of needs_review reasons");
  const reasons: ResourceNeedsReviewReason[] = [];
  for (const reason of acknowledged) {
    if (!isResourceNeedsReviewReason(reason)) invalid("acknowledged names a reason that is not a needs_review reason");
    if (reasons.includes(reason)) invalid("acknowledged names a reason twice");
    reasons.push(reason);
  }
  return hasResource
    ? { action, resourceRef: ref, fingerprint, acknowledged: reasons }
    : { action: action as (typeof RESOURCE_PREVENT_ACTIONS)[number], leakRef: ref, fingerprint, acknowledged: reasons };
}

/**
 * The present row whose served ref is `resourceRef`. No table holds refs (they
 * are keyed by the machine salt and recomputed), so this pages the ledger the
 * way a read does and recomputes each one. A row that moves between pages while
 * a scan writes can be missed; the answer is then `unknown_ref`, and a fresh
 * read and click finds it.
 */
function presentRowFor(store: ResourceStore, salt: string, resourceRef: string, now: Date): LocalResourceRow | null {
  let cursor: string | undefined;
  for (;;) {
    const page = listResources(store, {
      limit: RESOURCE_READ_LIMITS.listPageMax,
      ...(cursor === undefined ? {} : { cursor }),
    }, now);
    for (const row of page.rows) {
      if (resourceRefFor(salt, row.resourceId) === resourceRef) return row;
    }
    if (page.nextCursor === null) return null;
    cursor = page.nextCursor;
  }
}

function sameReasons(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((reason) => right.includes(reason));
}

export interface QueueResourceActionOptions {
  /** Collector state directory; defaults to `SEORAK_DIR`. */
  directory?: string;
  /** Process environment to read `SEORAK_ACTIONS` from; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  now?: Date;
  source: ActionRequestSource;
}

/**
 * Check one request against the ledger and queue it. Throws
 * `ResourceActionRefused` for every request it does not queue; nothing is
 * written then.
 */
export function queueResourceActionRequest(
  request: ResourceActionRequest,
  options: QueueResourceActionOptions,
): ResourceActionQueued {
  const env = options.env ?? process.env;
  if (env.SEORAK_ACTIONS === "0") {
    throw new ResourceActionRefused("actions_disabled", "SEORAK_ACTIONS=0");
  }
  const now = options.now ?? new Date();
  if (isPreventAction(request.action) && !BUILT_PREVENT_ACTIONS.has(request.action)) {
    throw new ResourceActionRefused(
      "not_offered",
      "nothing can act on a prevent action or a leak finding yet",
    );
  }
  // A leak request always carries a Prevent action (parse), so none gets here while none is built. The unit that
  // builds one builds the plane's leak path with it; until then one that gets here is refused, never queued.
  if ("leakRef" in request) {
    throw new ResourceActionRefused("not_offered", "a leak request passed the Prevent check, and the plane has no leak path");
  }

  const store = openResourceStoreReadOnly(options.directory);
  if (store === null) throw new ResourceActionRefused("ledger_unavailable", "there is no resource ledger to check against");
  let salt: string;
  let row: LocalResourceRow | null;
  try {
    salt = readOrCreateSalt(options.directory);
    row = presentRowFor(store, salt, request.resourceRef, now);
  } catch (error) {
    throw new ResourceActionRefused("ledger_unavailable", `the resource ledger cannot be read: ${(error as Error).message}`);
  } finally {
    store.close();
  }

  if (row === null) throw new ResourceActionRefused("unknown_ref");
  if (servedResourceFingerprintFor(salt, row.fingerprint) !== request.fingerprint) {
    throw new ResourceActionRefused("stale_fingerprint");
  }
  // A protected row offers nothing, whatever fix it was stored with.
  if (row.state === "protected" || row.fix !== request.action) {
    throw new ResourceActionRefused("not_offered");
  }
  const owed = row.state === "needs_review" ? row.reasons.filter(isResourceNeedsReviewReason) : [];
  if (!sameReasons(request.acknowledged, owed)) {
    throw new ResourceActionRefused("unacknowledged");
  }

  try {
    const inbox = readActionInbox(options.directory, now);
    if (inbox.files >= RESOURCE_ACTION_LIMITS.inboxRequestFilesMax) {
      throw new ResourceActionRefused("inbox_full");
    }
    const pending = pendingByResource(inbox.pending).get(row.resourceId);
    if (pending !== undefined) {
      throw new ResourceActionRefused("already_pending", "", pending.requestRef);
    }
    const requestRef = `req_${randomBytes(16).toString("hex")}`;
    const queuedAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + RESOURCE_ACTION_LIMITS.requestLifetimeMs).toISOString();
    writeActionRequest(options.directory, {
      version: 1,
      requestRef,
      queuedAt,
      expiresAt,
      source: options.source,
      action: request.action as ResourceFixAction,
      resourceRef: request.resourceRef,
      resourceId: row.resourceId,
      fingerprint: request.fingerprint,
      acknowledged: [...request.acknowledged],
    });
    return { requestRef, queuedAt, expiresAt };
  } catch (error) {
    if (error instanceof ResourceActionRefused) throw error;
    if (error instanceof ActionInboxUnavailableError) {
      throw new ResourceActionRefused("inbox_unavailable", error.message);
    }
    throw new ResourceActionRefused("inbox_unavailable", `the action inbox cannot be written: ${(error as Error).message}`);
  }
}
