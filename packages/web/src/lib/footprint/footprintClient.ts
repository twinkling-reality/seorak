// The Footprint section's one door to the plane (ADR 011, decision 9).
//
// The routes are the shared `seorakRoutes` entries from `@seorak/types`, and no
// other module in the app names them. The surface name and the read envelopes
// are the shared ones too.
//
// The routes are first-party routes of the collector's LOOPBACK plane. Nothing
// is read or sent unless `/data-plane` describes a plane whose authority is
// `local` and whose surfaces include the footprint. The hosted worker and the
// self-hosted binding are `remote` and leave the surface out, so the section
// says it is unavailable there instead of drawing an empty footprint; a local
// plane that leaves it out (an older collector) is this Mac, and the section
// says that version does not read the footprint; with no descriptor at all, it
// says it could not tell. None of the three reads or sends anything. On a plane
// that serves the footprint, every failed read is an error with a retry: a
// loopback plane that cannot open its ledger answers 501, and that is still
// this Mac.
//
// Writes: `POST /actions` queues the developer's click for the on-demand runner
// and does nothing else. The plane refuses it without `content-type:
// application/json` and an `x-seorak-csrf` header equal to the token it minted
// at start. The local boot path enters through `/data-plane` and never asks
// `/auth/check`, so no proof is stored yet the first time; this module restores
// it from `/auth/check` (the same read `authActions.restore` makes) before the
// first send, and again once after a 403, since a restarted plane mints a new
// token. A 403 is refused before the body is read, so the retry cannot queue
// a request twice. No POST is sent without a token, and never a third.
//
// A refusal is read by its `reason` when the body is a `ResourceActionRefusal`,
// and by its status otherwise. `not_offered` is its own refusal: nothing can
// act on the item now (no runner yet, or the item stopped offering it), so the
// section neither reads again nor shows a queued state. A 2xx this page cannot
// read may still have queued the request, so it is never called a refusal that
// queued nothing.

import {
  FOOTPRINT_LAYERS,
  LEAK_CONFIDENCES,
  LEAK_REF_PATTERN,
  LEAK_STATUSES,
  REQUEST_REF_PATTERN,
  RESOURCE_ATTRIBUTIONS,
  RESOURCE_FINGERPRINT_PATTERN,
  RESOURCE_FIX_ACTIONS,
  RESOURCE_FIX_VIAS,
  RESOURCE_LAYERS,
  RESOURCE_OWNER_STATES,
  RESOURCE_PREVENT_ACTIONS,
  RESOURCE_REF_PATTERN,
  RESOURCE_SCOPES,
  isResourceAction,
  isResourceKind,
  isResourceNeedsReviewReason,
  isResourceReason,
  isResourceState,
  seorakRoutes,
  type FootprintReading,
  type LayerTotals,
  type LeakFinding,
  type LeakFindings,
  RESOURCE_ACTION_REFUSAL_REASONS,
  type ResourceActionQueued,
  type ResourceActionRefusal,
  type ResourceActionRefusalReason,
  type ResourceActionRequest,
  type ResourceRow,
  type ResourcesPage,
} from '@seorak/types';
import type { DataPlaneSurface } from '@seorak/types/data-plane';

import { API_BASE } from '../apiBase.js';
import { restoreSession } from '../api.js';
import { currentDataPlane } from '../dataPlane.js';
import { isDemoActive } from '../demoMode.js';
import { controlAuthHeader, readCsrfToken, writeCsrfToken } from '../token.js';

/** The `/data-plane` surface that says this plane serves the footprint. */
export const FOOTPRINT_SURFACE: DataPlaneSurface = 'footprint';

const RESOURCE_PAGE_LIMIT = 100;
/** Pages read before the list says it stopped short. 2,000 rows. */
const RESOURCE_PAGE_CAP = 20;
const LEAK_RANGE_DAYS = 7;

// ---------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------

/**
 * - `demo`: demo mode, answered from fixtures; nothing is read or sent.
 * - `served`: a local plane (authority `local`) lists the surface.
 * - `not_served`: a remote plane, which is not the Mac the footprint describes.
 * - `not_served_local`: a local plane that leaves the surface out, such as an
 *   older collector. It is this Mac; it just does not read the footprint.
 * - `unknown`: no descriptor. Nothing is read or sent, since this page cannot
 *   tell whether it is on the Mac the footprint describes.
 */
export type FootprintAvailability = 'demo' | 'served' | 'not_served' | 'not_served_local' | 'unknown';

/**
 * Fixtures load only where demo is allowed at BUILD time. The check is written
 * inline, in both places, because only an inline `import.meta.env` read folds
 * to a constant in a production build: there `demoOn` becomes `false`, and the
 * branch holding the dynamic import is removed, so no fixture chunk is emitted.
 * A check behind a function call (`demoAllowed`) does not fold, and the chunk
 * shipped. `isDemoActive` adds the runtime `?demo` check on top.
 */
function demoOn(): boolean {
  return (import.meta.env.DEV || import.meta.env.VITE_ENABLE_DEMO === 'true') && isDemoActive();
}

async function loadFixtures(): Promise<typeof import('./footprintFixtures.js').footprintFixtures> {
  if (import.meta.env.DEV || import.meta.env.VITE_ENABLE_DEMO === 'true') {
    return (await import('./footprintFixtures.js')).footprintFixtures;
  }
  throw new Error('Footprint fixtures are not part of this build.');
}

export function footprintAvailability(): FootprintAvailability {
  if (demoOn()) return 'demo';
  const plane = currentDataPlane();
  if (!plane) return 'unknown';
  const { authority, surfaces } = plane.descriptor;
  if (authority !== 'local') return 'not_served';
  return surfaces.includes(FOOTPRINT_SURFACE) ? 'served' : 'not_served_local';
}

// ---------------------------------------------------------------------------
// Shape checks: a body that is not the documented shape is an error, never
// half-believed
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}
function isBytesOrNull(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}
function isStringOrNull(value: unknown): boolean {
  return value === null || typeof value === 'string';
}
function oneOf(list: readonly string[], value: unknown): boolean {
  return typeof value === 'string' && list.includes(value);
}
function matches(pattern: RegExp, value: unknown): boolean {
  return typeof value === 'string' && pattern.test(value);
}

export function isLayerTotals(value: unknown): value is LayerTotals {
  return (
    isObject(value) &&
    isBytesOrNull(value.privateBytes) &&
    isBytesOrNull(value.safeBytes) &&
    isBytesOrNull(value.needsReviewBytes) &&
    isCount(value.items) &&
    isCount(value.unmeasuredItems) &&
    isCount(value.approvedItems) &&
    value.unmeasuredItems <= value.items
  );
}

export function isFootprintReading(value: unknown): value is FootprintReading {
  if (!isObject(value) || !isStringOrNull(value.observedAt)) return false;
  const volume = value.volume;
  if (volume !== null && !(isObject(volume) && isBytesOrNull(volume.totalBytes) && isBytesOrNull(volume.freeBytes) && volume.totalBytes !== null && volume.freeBytes !== null)) {
    return false;
  }
  if (!Array.isArray(value.projects) || !Array.isArray(value.drained)) return false;
  const projectsOk = value.projects.every(
    (p: unknown) =>
      isObject(p) &&
      typeof p.projectRef === 'string' &&
      typeof p.project === 'string' &&
      isObject(p.layers) &&
      FOOTPRINT_LAYERS.every((layer) => isLayerTotals((p.layers as Json)[layer])) &&
      isObject(p.sessions) &&
      isCount(p.sessions.live) &&
      isCount(p.sessions.ended),
  );
  const machineOk =
    isObject(value.machine) &&
    Array.isArray(value.machine.layers) &&
    value.machine.layers.every(
      (l: unknown) =>
        isObject(l) &&
        typeof l.tool === 'string' &&
        // Any kind: a newer plane's kind is drawn by its plain name. Its totals
        // are still checked, and a machine layer carries no button.
        typeof l.kind === 'string' &&
        l.kind.length > 0 &&
        isLayerTotals(l.totals),
    );
  const drainedOk = value.drained.every(
    (d: unknown) =>
      isObject(d) &&
      typeof d.at === 'string' &&
      isStringOrNull(d.projectRef) &&
      typeof d.layer === 'string' &&
      isBytesOrNull(d.bytesFreed) &&
      d.bytesFreed !== null,
  );
  return projectsOk && machineOk && drainedOk && (value.capacity === null || isObject(value.capacity));
}

export function isResourceRow(value: unknown): value is ResourceRow {
  if (!isObject(value)) return false;
  const { owner, bytes, pending } = value;
  return (
    matches(RESOURCE_REF_PATTERN, value.resourceRef) &&
    isResourceKind(value.kind) &&
    typeof value.tool === 'string' &&
    oneOf(RESOURCE_SCOPES, value.scope) &&
    isStringOrNull(value.projectRef) &&
    isStringOrNull(value.project) &&
    (value.layer === null || oneOf(RESOURCE_LAYERS, value.layer)) &&
    typeof value.label === 'string' &&
    isObject(owner) &&
    isStringOrNull(owner.sessionRef) &&
    isStringOrNull(owner.agent) &&
    oneOf(RESOURCE_ATTRIBUTIONS, owner.attribution) &&
    oneOf(RESOURCE_OWNER_STATES, owner.state) &&
    isObject(bytes) &&
    isBytesOrNull(bytes.private) &&
    isBytesOrNull(bytes.apparent) &&
    isStringOrNull(bytes.measuredAt) &&
    isResourceState(value.state) &&
    Array.isArray(value.reasons) &&
    value.reasons.every(isResourceReason) &&
    matches(RESOURCE_FINGERPRINT_PATTERN, value.fingerprint) &&
    isStringOrNull(value.lastActivityAt) &&
    (value.fix === null || oneOf(RESOURCE_FIX_ACTIONS, value.fix)) &&
    (value.fixVia === null || oneOf(RESOURCE_FIX_VIAS, value.fixVia)) &&
    (value.prevent === null || oneOf(RESOURCE_PREVENT_ACTIONS, value.prevent)) &&
    (pending === null ||
      (isObject(pending) &&
        matches(REQUEST_REF_PATTERN, pending.requestRef) &&
        typeof pending.queuedAt === 'string')) &&
    // A temp group's counts are judged where they are drawn: a shape the view
    // cannot read still lists the row, with no button, instead of failing the page.
    (value.group === null || isObject(value.group)) &&
    // So is the last outcome (resource-row-words.ts `readLastOutcome`): a code this
    // version does not list is said as unknown. An older plane does not serve it.
    (value.lastOutcome === undefined || value.lastOutcome === null || isObject(value.lastOutcome))
  );
}

export function isLeakFinding(value: unknown): value is LeakFinding {
  if (!isObject(value)) return false;
  const { tracedTo, fix } = value;
  return (
    matches(LEAK_REF_PATTERN, value.leakRef) &&
    matches(RESOURCE_FINGERPRINT_PATTERN, value.fingerprint) &&
    typeof value.pattern === 'string' &&
    isResourceKind(value.kind) &&
    typeof value.tool === 'string' &&
    isObject(tracedTo) &&
    isStringOrNull(tracedTo.projectRef) &&
    isStringOrNull(tracedTo.project) &&
    isStringOrNull(tracedTo.command) &&
    Array.isArray(tracedTo.sessionRefs) &&
    tracedTo.sessionRefs.every((s: unknown) => typeof s === 'string') &&
    oneOf(LEAK_CONFIDENCES, tracedTo.confidence) &&
    typeof value.bornPerDay === 'number' &&
    isBytesOrNull(value.bytesPerDay) &&
    typeof value.survivalRate === 'number' &&
    typeof value.firstSeenAt === 'string' &&
    typeof value.lastBornAt === 'string' &&
    oneOf(LEAK_STATUSES, value.status) &&
    (value.prevent === null || value.prevent === 'fix_at_source') &&
    (fix === null ||
      (isObject(fix) && isStringOrNull(fix.pullRequestUrl) && typeof fix.startedAt === 'string'))
  );
}

function isResourcesPage(value: unknown): value is ResourcesPage {
  return (
    isObject(value) &&
    Array.isArray(value.resources) &&
    value.resources.every(isResourceRow) &&
    isStringOrNull(value.nextCursor)
  );
}

function isLeakFindings(value: unknown): value is LeakFindings {
  return isObject(value) && Array.isArray(value.findings) && value.findings.every(isLeakFinding);
}

function isQueued(value: unknown): value is ResourceActionQueued {
  return (
    isObject(value) &&
    matches(REQUEST_REF_PATTERN, value.requestRef) &&
    typeof value.queuedAt === 'string' &&
    typeof value.expiresAt === 'string'
  );
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export type FootprintRead<T> =
  | { kind: 'ok'; data: T }
  /** The plane does not serve this: show the section as unavailable. */
  | { kind: 'unavailable' }
  /** The read failed or answered a shape it does not document. */
  | { kind: 'error'; status: number | null };

export interface ResourceList {
  rows: ResourceRow[];
  /** True when the plane had more rows than the page cap let this read. */
  truncated: boolean;
}

async function getChecked<T>(
  path: string,
  check: (value: unknown) => value is T,
  signal?: AbortSignal,
): Promise<FootprintRead<T>> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: 'GET',
      cache: 'no-store',
      headers: controlAuthHeader(),
      ...(signal ? { signal } : {}),
    });
  } catch {
    return { kind: 'error', status: null };
  }
  if (!res.ok) return { kind: 'error', status: res.status };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { kind: 'error', status: res.status };
  }
  return check(body) ? { kind: 'ok', data: body } : { kind: 'error', status: res.status };
}

/**
 * Each read and the press take the availability the view read at mount, so a
 * descriptor lost to a failed re-probe mid-life (a collector restart) cannot
 * turn this Mac's plane into "not served". The default is for other callers.
 */
export async function readFootprint(
  signal?: AbortSignal,
  availability: FootprintAvailability = footprintAvailability(),
): Promise<FootprintRead<FootprintReading>> {
  if (availability === 'demo') return { kind: 'ok', data: (await loadFixtures()).footprint };
  if (availability !== 'served') return { kind: 'unavailable' };
  return getChecked(seorakRoutes.footprint(), isFootprintReading, signal);
}

export async function readResources(
  signal?: AbortSignal,
  availability: FootprintAvailability = footprintAvailability(),
): Promise<FootprintRead<ResourceList>> {
  if (availability === 'demo') {
    return { kind: 'ok', data: { rows: (await loadFixtures()).resources, truncated: false } };
  }
  if (availability !== 'served') return { kind: 'unavailable' };
  const rows: ResourceRow[] = [];
  // The cursor is opaque: it goes back exactly as the plane gave it.
  let cursor: string | null = null;
  for (let page = 0; page < RESOURCE_PAGE_CAP; page += 1) {
    const path = seorakRoutes.resources({ limit: RESOURCE_PAGE_LIMIT, cursor });
    const result = await getChecked(path, isResourcesPage, signal);
    if (result.kind !== 'ok') return result;
    rows.push(...result.data.resources);
    cursor = result.data.nextCursor;
    if (!cursor) return { kind: 'ok', data: { rows, truncated: false } };
  }
  return { kind: 'ok', data: { rows, truncated: true } };
}

export async function readLeaks(
  signal?: AbortSignal,
  availability: FootprintAvailability = footprintAvailability(),
  days: 7 | 30 = LEAK_RANGE_DAYS,
): Promise<FootprintRead<LeakFinding[]>> {
  if (availability === 'demo') return { kind: 'ok', data: (await loadFixtures()).leaks };
  if (availability !== 'served') return { kind: 'unavailable' };
  const result = await getChecked(seorakRoutes.leaks(days), isLeakFindings, signal);
  return result.kind === 'ok' ? { kind: 'ok', data: result.data.findings } : result;
}

// ---------------------------------------------------------------------------
// The one write
// ---------------------------------------------------------------------------

export type ActionRefusal =
  /** The plane does not take actions here. */
  | 'unavailable'
  /** No same-origin proof, or the plane refused the one sent. */
  | 'forbidden'
  /** The item changed since it was read; read again before asking. */
  | 'stale'
  /** Nothing can act on the item now. Nothing to read again. */
  | 'not_offered'
  /** The plane could not take a request right now (inbox or ledger). */
  | 'busy'
  /** Actions are turned off on this collector (`SEORAK_ACTIONS=0`). */
  | 'disabled'
  /** A request for this item is already queued. Read again to show it. */
  | 'already_pending'
  /** The request was malformed; nothing was sent, or the plane refused it. */
  | 'invalid'
  /** The plane answered with a status and no reason this build knows. Nothing was queued. */
  | 'refused'
  /** A 2xx this page cannot read. It may have queued the request; read again. */
  | 'unreadable'
  /** No answer at all. The connection may have dropped after the plane queued
   *  it, so this page cannot tell; read again. */
  | 'failed';

export type ActionSendResult =
  | { kind: 'queued'; queued: ResourceActionQueued }
  | { kind: 'refused'; reason: ActionRefusal; status: number | null };

/** A `ResourceActionRefusal` whose reason this build knows; anything else is not one. */
function isRefusalBody(value: unknown): value is ResourceActionRefusal {
  return (
    isObject(value) &&
    typeof value.error === 'string' &&
    oneOf(RESOURCE_ACTION_REFUSAL_REASONS, value.reason) &&
    (value.requestRef === undefined || typeof value.requestRef === 'string')
  );
}

/** Exhaustive: a reason added to the contract fails the typecheck here. */
function refusalForReason(reason: ResourceActionRefusalReason): ActionRefusal {
  switch (reason) {
    case 'invalid_request':
      return 'invalid';
    case 'unknown_ref':
    case 'stale_fingerprint':
    case 'unacknowledged':
      return 'stale';
    case 'already_pending':
      return 'already_pending';
    case 'not_offered':
      return 'not_offered';
    case 'inbox_full':
    case 'inbox_unavailable':
    case 'ledger_unavailable':
      return 'busy';
    case 'actions_disabled':
      return 'disabled';
    default: {
      const unhandled: never = reason;
      return unhandled;
    }
  }
}

async function refusalOf(res: Response): Promise<ActionRefusal> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // Not JSON: the status decides.
  }
  return isRefusalBody(body) ? refusalForReason(body.reason) : refusalFor(res.status);
}

function refusalFor(status: number): ActionRefusal {
  if (status === 403 || status === 401) return 'forbidden';
  if (status === 409 || status === 410) return 'stale';
  if (status === 400 || status === 413 || status === 422) return 'invalid';
  return 'refused';
}

/**
 * Checked before anything is sent: a malformed request never leaves the page.
 * The keys are exactly the plane's (`actions/request.ts`): action, one ref,
 * fingerprint and acknowledged, each the request's own.
 */
export function isWellFormedRequest(request: ResourceActionRequest): boolean {
  if (!isObject(request)) return false;
  const body = request as unknown as Json;
  const hasResource = Object.hasOwn(body, 'resourceRef');
  const hasLeak = Object.hasOwn(body, 'leakRef');
  if (hasResource === hasLeak) return false;
  const allowed = new Set(['action', hasResource ? 'resourceRef' : 'leakRef', 'fingerprint', 'acknowledged']);
  const keys = Object.keys(body);
  if (keys.length !== allowed.size || keys.some((key) => !allowed.has(key))) return false;
  if (!isResourceAction(body.action)) return false;
  if (!matches(RESOURCE_FINGERPRINT_PATTERN, body.fingerprint)) return false;
  const acknowledged = body.acknowledged;
  if (
    !Array.isArray(acknowledged) ||
    !acknowledged.every(isResourceNeedsReviewReason) ||
    new Set(acknowledged).size !== acknowledged.length
  ) {
    return false;
  }
  if (hasResource) return matches(RESOURCE_REF_PATTERN, body.resourceRef);
  return matches(LEAK_REF_PATTERN, body.leakRef) && oneOf(RESOURCE_PREVENT_ACTIONS, body.action);
}

/** The proof the plane minted at start, restored from `/auth/check` if absent. */
async function csrfProof(refresh: boolean): Promise<string | null> {
  if (!refresh) {
    const stored = readCsrfToken();
    if (stored) return stored;
  }
  try {
    const session = await restoreSession();
    if (!session) return null;
    writeCsrfToken(session.csrfToken);
    return session.csrfToken;
  } catch {
    return null;
  }
}

async function post(request: ResourceActionRequest, csrf: string): Promise<Response | null> {
  try {
    return await fetch(`${API_BASE}${seorakRoutes.actions()}`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        ...controlAuthHeader(),
        'content-type': 'application/json',
        'x-seorak-csrf': csrf,
      },
      body: JSON.stringify(request),
    });
  } catch {
    return null;
  }
}

function demoQueued(): ResourceActionQueued {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const requestRef = `req_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  const queuedAt = new Date();
  return {
    requestRef,
    queuedAt: queuedAt.toISOString(),
    expiresAt: new Date(queuedAt.getTime() + 10 * 60_000).toISOString(),
  };
}

/**
 * Queue one click for the runner. Removes nothing and stops nothing: the plane
 * writes the request to its inbox and answers with its ref.
 */
export async function sendAction(
  request: ResourceActionRequest,
  availability: FootprintAvailability = footprintAvailability(),
): Promise<ActionSendResult> {
  if (!isWellFormedRequest(request)) return { kind: 'refused', reason: 'invalid', status: null };
  if (availability === 'demo') return { kind: 'queued', queued: demoQueued() };
  if (availability !== 'served') return { kind: 'refused', reason: 'unavailable', status: null };

  let csrf = await csrfProof(false);
  if (!csrf) return { kind: 'refused', reason: 'forbidden', status: null };
  let res = await post(request, csrf);
  if (res?.status === 403) {
    csrf = await csrfProof(true);
    if (!csrf) return { kind: 'refused', reason: 'forbidden', status: 403 };
    res = await post(request, csrf);
  }
  if (!res) return { kind: 'refused', reason: 'failed', status: null };
  if (!res.ok) return { kind: 'refused', reason: await refusalOf(res), status: res.status };
  // A 2xx may have queued the request even when its answer cannot be read here.
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { kind: 'refused', reason: 'unreadable', status: res.status };
  }
  return isQueued(body)
    ? { kind: 'queued', queued: body }
    : { kind: 'refused', reason: 'unreadable', status: res.status };
}
