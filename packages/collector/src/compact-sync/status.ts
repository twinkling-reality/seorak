import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  type CompactSyncChainResponse,
  type CompactSyncErrorCode,
  type ServerEntitlement,
  parseCompactSyncChainResponse,
  parseCompactSyncHealthResponse,
  parseServerEntitlement,
  resolveEffectiveEntitlements,
  seorakRoutes,
} from "@seorak/types";
import {
  backlogIsEmpty,
  DATA_PLANE_PROTOCOL_VERSION,
  parseDataPlaneStatus,
  parseRebaselineAcknowledgement,
  type DataPlaneStatus,
  type ManagedLifecyclePhase,
  type ManagedLifecycleWindow,
  type ManagedSyncCoverage,
  type ManagedSyncError,
  type ManagedSyncErrorReason,
  type ManagedSyncState,
  type RebaselineAcknowledgement,
} from "@seorak/types/data-plane";
import { signalWithTimeout } from "../abort.ts";
import { readBoundedJsonResponse } from "../bounded-json-response.ts";
import type { DrainEventQueueResult } from "../ingest-queue.ts";
import {
  applyLocalRebaseline,
  cacheLocalDataPlaneStatus,
  cacheLocalEntitlement,
  compactSyncActivated,
  type LocalRebaselineResult,
  readLocalManagedBacklog,
  readLocalManagedSyncState,
  recordLocalSyncError,
} from "../local-sync-store.ts";
import { localArchiveKeyPath, managedSyncHomePath } from "../paths.ts";
import { archiveKeyDamaged, archiveKeyReadable } from "./batch.ts";

const HEALTH_RESPONSE_BYTES = 8 * 1024;
const ENTITLEMENT_RESPONSE_BYTES = 32 * 1024;
export const RECEIPT_RESPONSE_BYTES = 16 * 1024;
const DATA_PLANE_RESPONSE_BYTES = 16 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

const DATA_PLANE_PATH = seorakRoutes.compactSyncDataPlane();
const REBASELINE_PATH = seorakRoutes.compactSyncRebaseline();

const DOWNGRADED_DATA_PLANE_REFRESH_MS = 12 * 60 * 60 * 1000;
const COMPACT_HEALTH_CACHE_TTL_MS = 5 * 60 * 1000;
const ENTITLED_DATA_PLANE_REFRESH_MS = 5 * 60 * 1000;

interface CompactHealthCacheEntry {
  offered: "yes" | "no";
  checkedAtMs: number;
}

const compactHealthCache = new WeakMap<
  typeof fetch,
  Map<string, CompactHealthCacheEntry>
>();

/** For each folder the endpoint whose status is the cached one: a folder keeps only one. */
const observedDataPlaneByFetch = new WeakMap<typeof fetch, Map<string, string>>();

function syncEndpointCacheKey(workerUrl: string, directory?: string): string {
  return `${workerUrl}\u0000${directory ?? ""}`;
}

export function normalizedWorkerUrl(value: string): string {
  const url = new URL(value);
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/$/, "");
}

export async function timedFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const signal = signalWithTimeout(init.signal ?? undefined, REQUEST_TIMEOUT_MS);
  return fetchImpl(url, { ...init, signal });
}

export function authorization(ingestKey: string | undefined): Record<string, string> {
  return ingestKey ? { authorization: `Bearer ${ingestKey}` } : {};
}

function readAuthorization(input: {
  readKey?: string;
  ingestKey?: string;
}): Record<string, string> {
  return authorization(input.readKey ?? input.ingestKey);
}

/**
 * Whether the worker takes compact sync. Only a 404 says that it does not, and only then may
 * raw events go to it. Any other answer than its health leaves the question open.
 */
export async function compactSyncOffered(
  workerUrl: string,
  fetchImpl: typeof fetch,
  nowMs: number,
  directory?: string,
  signal?: AbortSignal,
): Promise<"yes" | "no" | "unknown"> {
  const key = syncEndpointCacheKey(workerUrl, directory);
  let cacheForFetch = compactHealthCache.get(fetchImpl);
  const cached = cacheForFetch?.get(key);
  if (
    cached !== undefined &&
    nowMs >= cached.checkedAtMs &&
    nowMs - cached.checkedAtMs < COMPACT_HEALTH_CACHE_TTL_MS
  ) {
    return cached.offered;
  }
  try {
    const response = await timedFetch(
      fetchImpl,
      `${workerUrl}${seorakRoutes.compactSyncHealth()}`,
      signal ? { signal } : {},
    );
    const isHealth =
      response.ok &&
      parseCompactSyncHealthResponse(
        await readBoundedJsonResponse(response, HEALTH_RESPONSE_BYTES),
      ) !== null;
    if (!isHealth && response.status !== 404) return "unknown";
    const offered = isHealth ? "yes" : "no";
    if (!cacheForFetch) {
      cacheForFetch = new Map();
      compactHealthCache.set(fetchImpl, cacheForFetch);
    }
    cacheForFetch.set(key, { offered, checkedAtMs: nowMs });
    return offered;
  } catch {
    return "unknown";
  }
}

export function cachedServerEntitlement(directory?: string): ServerEntitlement | null {
  const cached = readLocalManagedSyncState(directory).cachedEntitlementJson;
  try {
    return cached ? parseServerEntitlement(JSON.parse(cached)) : null;
  } catch {
    return null;
  }
}

interface EntitlementRequest {
  workerUrl: string;
  ingestKey?: string;
  readKey?: string;
  directory?: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}

/** For each folder the endpoint that gave the cached grant. A visit to another home replaces it. */
const grantFrom = new Map<string, string>();

/** Ask the cell for its grant. Null when it gives none. */
async function askForGrant(input: EntitlementRequest): Promise<ServerEntitlement | null> {
  try {
    const response = await timedFetch(
      input.fetchImpl,
      `${input.workerUrl}${seorakRoutes.entitlements()}`,
      {
        headers: readAuthorization(input),
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    return response.ok
      ? parseServerEntitlement(await readBoundedJsonResponse(response, ENTITLEMENT_RESPONSE_BYTES))
      : null;
  } catch {
    return null; // The caller goes by what it has.
  }
}

/** Ask the cell for its grant and keep it. Null when it gives none. */
async function fetchServerEntitlement(input: EntitlementRequest): Promise<ServerEntitlement | null> {
  const entitlement = await askForGrant(input);
  if (entitlement === null) return null;
  try {
    cacheLocalEntitlement(JSON.stringify(entitlement), entitlement.expiresAt, input.directory);
  } catch {
    return null;
  }
  grantFrom.set(managedSyncHomePath(input.directory), input.workerUrl);
  return entitlement;
}

export async function effectiveEntitlement(input: EntitlementRequest & { nowMs: number }) {
  const cached = cachedServerEntitlement(input.directory);
  // A grant that a visit to another home left here says nothing about the one of the chain.
  const strange =
    syncsWithAnotherHome(input.directory) &&
    grantFrom.get(managedSyncHomePath(input.directory)) !== input.workerUrl;
  if (cached && !strange && input.nowMs < Date.parse(cached.refreshAfter)) {
    return resolveEffectiveEntitlements(cached, input.nowMs);
  }
  // A still-valid server grant may bridge a short outage.
  return resolveEffectiveEntitlements((await fetchServerEntitlement(input)) ?? cached, input.nowMs);
}

async function connectedHome(input: EntitlementRequest): Promise<string | undefined> {
  const isCached = grantFrom.get(managedSyncHomePath(input.directory)) === input.workerUrl;
  const grant = isCached ? cachedServerEntitlement(input.directory) : await fetchServerEntitlement(input);
  return grant?.subject.id;
}

/**
 * Remember which home holds the chain, from its first batch on, and at which baseline. Empty
 * when that is not known. A later batch that another home accepts shows that the chain is
 * there, as after an older build began it anew. It asks for nothing: only a grant that came
 * from this endpoint counts.
 */
export async function rememberChainHome(
  input: EntitlementRequest,
  first: boolean,
  servedEpoch: number,
): Promise<void> {
  const path = managedSyncHomePath(input.directory);
  if (!first && grantFrom.get(path) !== input.workerUrl) return;
  const home = (await connectedHome(input)) ?? "";
  // As the acknowledgement of this batch leaves it.
  const epoch = Math.max(readLocalManagedSyncState(input.directory).baselineEpoch, servedEpoch);
  if (!first && (home === "" || home === rememberedHome(path, epoch))) return;
  // An accepted batch counts also when the note cannot be kept.
  changeNote(path, { home, epoch });
}

/**
 * What this folder remembers about its chain beside the database. `epoch` is the baseline at
 * which `home` was noted. The other two concern a chain that went on from the cell.
 */
interface ChainNote {
  home: string;
  epoch: number;
  /** This folder is an older copy, and the cell may hold more of the hours up to this one. */
  olderCopyUntil?: string;
  /** Batches that were given up without knowing whether the cell stored them. */
  givenUp?: string[];
}

function readNote(path: string): ChainNote {
  try {
    const note = JSON.parse(readFileSync(path, "utf8")) as Partial<ChainNote> | null;
    return {
      home: typeof note?.home === "string" ? note.home : "",
      epoch: Number(note?.epoch ?? 0),
      ...(typeof note?.olderCopyUntil === "string" ? { olderCopyUntil: note.olderCopyUntil } : {}),
      ...(Array.isArray(note?.givenUp) ? { givenUp: note.givenUp } : {}),
    };
  } catch {
    return { home: "", epoch: 0 };
  }
}

function changeNote(path: string, change: Partial<ChainNote>): boolean {
  try {
    writeFileSync(path, JSON.stringify({ ...readNote(path), ...change }), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Empty also when the chain is at another baseline than noted: an older build began it anew. */
function rememberedHome(path: string, epoch: number): string {
  const note = readNote(path);
  return note.epoch === epoch ? note.home : "";
}

/** Noted before the batch is dropped, so that a chain which holds it is known as this one. */
export function noteGivenUpBatch(batchSha256: string, directory?: string): void {
  const path = managedSyncHomePath(directory);
  changeNote(path, { givenUp: [...(readNote(path).givenUp ?? []), batchSha256].slice(-4) });
}

export function olderCopyUntil(directory?: string): string | undefined {
  return readNote(managedSyncHomePath(directory)).olderCopyUntil;
}

/**
 * Tell a folder that is an older copy from one whose given up batch was stored after all. Says
 * whether the chain may go on from this receipt: not when the note cannot be kept.
 */
export function noteOlderCopy(
  newest: { batchSha256: string; receivedAt: string; sequence: number },
  nextSequence: number,
  directory?: string,
): boolean {
  const path = managedSyncHomePath(directory);
  const note = readNote(path);
  if (newest.sequence === nextSequence && note.givenUp?.includes(newest.batchSha256)) return true;
  const hour = newest.receivedAt.slice(0, 13);
  return hour <= (note.olderCopyUntil ?? "") || changeNote(path, { olderCopyUntil: hour });
}

/** The home that holds the chain of this computer. Empty when there is no chain or no note of it. */
function homeOfChain(directory?: string): string {
  const path = managedSyncHomePath(directory);
  // Without a note the state is not read, so a computer that never synced gets no database here.
  if (!existsSync(path)) return "";
  const { nextSequence, baselineEpoch } = readLocalManagedSyncState(directory);
  return nextSequence === 1 ? "" : rememberedHome(path, baselineEpoch);
}

/** Whether the grant in use is of another home than the one that holds the chain. */
export function syncsWithAnotherHome(directory?: string): boolean {
  const home = homeOfChain(directory);
  if (home === "") return false;
  const connected = cachedServerEntitlement(directory)?.subject.id;
  return connected !== undefined && connected !== home;
}

/** The same question at a sign-in. The answer is not kept: the daemon may still run for the other home. */
export async function signedInToAnotherHome(input: EntitlementRequest): Promise<boolean> {
  const home = homeOfChain(input.directory);
  if (home === "") return false;
  const connected = (await askForGrant(input))?.subject.id;
  return connected !== undefined && connected !== home;
}

/**
 * Whether the chain belongs to the home that is connected now. When it may belong to another
 * one, the baseline of the connected home says nothing about it, and a restart would lose the
 * chain at its own. Unknown before the first batch, and when no home was noted.
 */
export async function chainPlace(input: EntitlementRequest): Promise<"here" | "elsewhere" | "unknown"> {
  const home = homeOfChain(input.directory);
  if (home === "") return "unknown";
  return (await connectedHome(input)) === home ? "here" : "elsewhere";
}

/** Ask the cell for its newest receipt of this installation, or that at a sequence. Null when it does not say. */
export async function askForChain(
  input: EntitlementRequest & { installationId: string },
  sequence?: number,
): Promise<CompactSyncChainResponse | null> {
  try {
    const response = await timedFetch(
      input.fetchImpl,
      `${input.workerUrl}${seorakRoutes.compactSyncChain(input.installationId, sequence)}`,
      { headers: readAuthorization(input), ...(input.signal ? { signal: input.signal } : {}) },
    );
    return response.ok
      ? parseCompactSyncChainResponse(await readBoundedJsonResponse(response, RECEIPT_RESPONSE_BYTES))
      : null;
  } catch {
    return null;
  }
}

export function syncErrorReasonFor(
  status: number | undefined,
  code?: CompactSyncErrorCode,
): ManagedSyncErrorReason {
  if (code === "archive_allowance_exhausted") return "capacity";
  if (status === undefined) return "network";
  if (status === 402) return "authority";
  if (status === 429) return "capacity";
  if (status === 503 || status >= 500) return "service-unavailable";
  return "protocol";
}

function blocked(
  retriable: boolean,
  status?: number,
): DrainEventQueueResult {
  return {
    acceptedEvents: 0,
    acceptedChunks: 0,
    rejectedLocalRecords: 0,
    blocked: true,
    retriable,
    ...(status !== undefined ? { status } : {}),
  };
}

export function refused(
  input: {
    reason: ManagedSyncErrorReason;
    retriable: boolean;
    status?: number;
    directory?: string;
    nowMs: number;
  },
): DrainEventQueueResult {
  recordLocalSyncError(
    {
      reason: input.reason,
      at: new Date(input.nowMs).toISOString(),
      retriable: input.retriable,
    },
    input.directory,
  );
  return blocked(input.retriable, input.status);
}

/** The archive key, when it is why the last drain sent nothing. Null when it is not. */
export function archiveKeyThatStopsSync(directory?: string, nowMs: number = Date.now()): string | null {
  if (!archiveKeyDamaged(directory)) return null;
  const stopped =
    readLocalManagedSyncState(directory).lastErrorReason === "local-state" &&
    readLocalManagedBacklog(directory, nowMs).archives > 0;
  return stopped ? localArchiveKeyPath(directory) : null;
}

export function cachedDataPlaneStatus(directory?: string): DataPlaneStatus | null {
  const cached = readLocalManagedSyncState(directory).cachedDataPlaneJson;
  try {
    return cached ? parseDataPlaneStatus(JSON.parse(cached)) : null;
  } catch {
    return null;
  }
}

/**
 * The status that this endpoint gave last. After a visit to another home the cached one is
 * of that home, and its baseline says nothing about this one.
 */
export function rememberedDataPlaneStatus(input: Parameters<typeof refreshDataPlaneStatus>[0]): DataPlaneStatus | null {
  const from = observedDataPlaneByFetch.get(input.fetchImpl)?.get(input.directory ?? "");
  return from === input.workerUrl ? cachedDataPlaneStatus(input.directory) : null;
}

export async function refreshDataPlaneStatus(input: {
  workerUrl: string;
  ingestKey?: string;
  readKey?: string;
  directory?: string;
  fetchImpl: typeof fetch;
  nowMs: number;
  signal?: AbortSignal;
}): Promise<DataPlaneStatus | null> {
  try {
    const response = await timedFetch(
      input.fetchImpl,
      `${input.workerUrl}${DATA_PLANE_PATH}`,
      {
        headers: readAuthorization(input),
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    if (!response.ok) return rememberedDataPlaneStatus(input);
    const status = parseDataPlaneStatus(
      await readBoundedJsonResponse(response, DATA_PLANE_RESPONSE_BYTES),
    );
    if (!status) return rememberedDataPlaneStatus(input);
    cacheLocalDataPlaneStatus(
      JSON.stringify(status),
      new Date(input.nowMs).toISOString(),
      input.directory,
    );
    markDataPlaneObservedByFetch(input.fetchImpl, input.workerUrl, input.directory);
    return status;
  } catch {
    return rememberedDataPlaneStatus(input);
  }
}

export function entitledDataPlaneRefreshDue(input: {
  workerUrl: string;
  directory?: string;
  fetchImpl: typeof fetch;
  state: { cachedDataPlaneAt: string | null };
  cachedStatus: DataPlaneStatus | null;
  entitlementIssuedAt: string | null;
  nowMs: number;
}): boolean {
  if (input.cachedStatus === null || input.state.cachedDataPlaneAt === null) {
    return true;
  }
  if (input.cachedStatus.rebaseline?.required) {
    return true;
  }
  if (observedDataPlaneByFetch.get(input.fetchImpl)?.get(input.directory ?? "") !== input.workerUrl) {
    return true;
  }
  const observed = Date.parse(input.state.cachedDataPlaneAt);
  if (!Number.isFinite(observed) || input.nowMs < observed) {
    return true;
  }
  if (
    input.entitlementIssuedAt !== null &&
    Date.parse(input.entitlementIssuedAt) > observed
  ) {
    return true;
  }
  return input.nowMs - observed >= ENTITLED_DATA_PLANE_REFRESH_MS;
}

function markDataPlaneObservedByFetch(
  fetchImpl: typeof fetch,
  workerUrl: string,
  directory?: string,
): void {
  let endpoints = observedDataPlaneByFetch.get(fetchImpl);
  if (!endpoints) {
    endpoints = new Map();
    observedDataPlaneByFetch.set(fetchImpl, endpoints);
  }
  endpoints.set(directory ?? "", workerUrl);
}

function dataPlaneRefreshDue(
  state: { cachedDataPlaneAt: string | null },
  entitlementIssuedAt: string | null,
  nowMs: number,
): boolean {
  if (state.cachedDataPlaneAt === null) return true;
  const observed = Date.parse(state.cachedDataPlaneAt);
  if (!Number.isFinite(observed) || nowMs < observed) return true;
  if (
    entitlementIssuedAt !== null &&
    Date.parse(entitlementIssuedAt) > observed
  ) {
    return true;
  }
  return nowMs - observed >= DOWNGRADED_DATA_PLANE_REFRESH_MS;
}

export interface LocalRebaselineOutcome extends LocalRebaselineResult {
  /** Whether the managed side recorded this installation's acknowledgement. */
  acknowledged: boolean;
  /** True when the local archive key file is missing or unreadable. */
  archiveKeyMissing: boolean;
}

/**
 * The collector's half of the rebaseline handshake.
 */
export async function applyRebaselineDirective(input: {
  workerUrl: string;
  installationId: string;
  status: DataPlaneStatus;
  ingestKey?: string;
  directory?: string;
  fetchImpl: typeof fetch;
  nowMs: number;
  signal?: AbortSignal;
}): Promise<LocalRebaselineOutcome | null> {
  const directive = input.status.rebaseline;
  if (!directive?.required) return null;
  const result = applyLocalRebaseline(
    directive.baselineEpoch,
    input.directory,
    new Date(input.nowMs).toISOString(),
  );
  const outcome: LocalRebaselineOutcome = {
    ...result,
    acknowledged: false,
    archiveKeyMissing: !archiveKeyReadable(input.directory),
  };
  const acknowledged = await answerRebaseline({ ...input, baselineEpoch: directive.baselineEpoch });
  return { ...outcome, acknowledged };
}

/** Tell the managed side that this installation took the baseline and starts at sequence 1. */
export async function answerRebaseline(input: {
  workerUrl: string;
  installationId: string;
  baselineEpoch: number;
  ingestKey?: string;
  directory?: string;
  fetchImpl: typeof fetch;
  nowMs: number;
  signal?: AbortSignal;
}): Promise<boolean> {
  // Inert when the epoch is taken already, and says how far the local history reaches.
  const now = new Date(input.nowMs).toISOString();
  const { localHistoryFrom } = applyLocalRebaseline(input.baselineEpoch, input.directory, now);
  const state = readLocalManagedSyncState(input.directory);
  const acknowledgement: RebaselineAcknowledgement = {
    schemaVersion: DATA_PLANE_PROTOCOL_VERSION,
    baselineEpoch: input.baselineEpoch,
    installationId: state.installationId ?? input.installationId,
    checkpointsReset: true,
    localHistoryFrom,
    acknowledgedAt: now,
  };
  if (!parseRebaselineAcknowledgement(acknowledgement)) return false;
  try {
    const response = await timedFetch(
      input.fetchImpl,
      `${input.workerUrl}${REBASELINE_PATH}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...authorization(input.ingestKey),
        },
        body: JSON.stringify(acknowledgement),
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

export async function observeDowngradedDataPlane(input: {
  workerUrl: string;
  ingestKey?: string;
  readKey?: string;
  directory?: string;
  fetchImpl: typeof fetch;
  nowMs: number;
  signal?: AbortSignal;
}): Promise<void> {
  if (!compactSyncActivated(input.directory)) return;
  const state = readLocalManagedSyncState(input.directory);
  const issuedAt = cachedServerEntitlement(input.directory)?.issuedAt ?? null;
  if (!dataPlaneRefreshDue(state, issuedAt, input.nowMs)) return;
  await refreshDataPlaneStatus(input);
}

export function localManagedLifecycleWindow(
  options: { directory?: string; nowMs?: number } = {},
): ManagedLifecycleWindow | null {
  const nowMs = options.nowMs ?? Date.now();
  const observed = cachedDataPlaneStatus(options.directory)?.lifecycle ?? null;
  if (observed === null) return null;
  const phase: ManagedLifecyclePhase =
    observed.phase === "deleted" || observed.phase === "none"
      ? observed.phase
      : observed.remoteServiceEndsAt !== null &&
          nowMs >= Date.parse(observed.remoteServiceEndsAt)
        ? "recovery"
        : observed.phase;
  const windowOpen =
    observed.hostedDeletionAt !== null &&
    nowMs < Date.parse(observed.hostedDeletionAt);
  return {
    schemaVersion: DATA_PLANE_PROTOCOL_VERSION,
    phase,
    paidThroughAt: observed.paidThroughAt,
    remoteServiceEndsAt: observed.remoteServiceEndsAt,
    hostedDeletionAt: observed.hostedDeletionAt,
    recoveryExportAvailable:
      phase === "recovery" &&
      observed.remoteServiceEndsAt !== null &&
      observed.hostedDeletionAt !== null &&
      windowOpen,
    resumesExistingCopy: phase !== "none" && phase !== "deleted",
    observedAt: new Date(nowMs).toISOString(),
  };
}

function lastErrorOf(state: {
  lastErrorReason: string | null;
  lastErrorAt: string | null;
  lastErrorRetriable: boolean | null;
}): ManagedSyncError | null {
  const reasons: readonly string[] = [
    "network",
    "authority",
    "service-unavailable",
    "capacity",
    "protocol",
    "local-state",
  ];
  if (
    state.lastErrorReason === null ||
    state.lastErrorAt === null ||
    state.lastErrorRetriable === null ||
    !reasons.includes(state.lastErrorReason)
  ) {
    return null;
  }
  return {
    reason: state.lastErrorReason as ManagedSyncErrorReason,
    at: state.lastErrorAt,
    retriable: state.lastErrorRetriable,
  };
}

export function localManagedSyncCoverage(
  options: { directory?: string; nowMs?: number } = {},
): ManagedSyncCoverage {
  const nowMs = options.nowMs ?? Date.now();
  const state = readLocalManagedSyncState(options.directory);
  const measured = readLocalManagedBacklog(options.directory, nowMs);
  const status = cachedDataPlaneStatus(options.directory);
  const entitled = (() => {
    const cached = cachedServerEntitlement(options.directory);
    return cached === null
      ? false
      : resolveEffectiveEntitlements(cached, nowMs).hosted.managedSync;
  })();
  const backlog = {
    sessions: measured.sessions,
    hours: measured.hours,
    archives: measured.archives,
  };
  const empty = backlogIsEmpty(backlog);
  const lastError = lastErrorOf(state);
  const phase = status?.lifecycle?.phase ?? null;
  const rebaselinePending =
    status?.rebaseline?.required === true &&
    status.rebaseline.baselineEpoch > state.baselineEpoch;

  const resolved = ((): ManagedSyncState => {
    if (phase === "deleted" || rebaselinePending) return "deleted";
    if (phase === "recovery") return "recovery";
    if (!entitled) {
      return state.lastAcceptedAt === null ? "not-connected" : "blocked";
    }
    if (lastError !== null) return lastError.retriable ? "paused" : "blocked";
    return empty ? "current" : "backfilling";
  })();

  const connected = resolved !== "not-connected";
  const deleted = resolved === "deleted";
  const observedAt = new Date(nowMs).toISOString();
  const notAfter = (instant: string | null): string | null =>
    instant === null || Date.parse(instant) <= nowMs ? instant : observedAt;
  const synchronizedThrough =
    deleted || !connected ? null : notAfter(state.synchronizedThrough);
  const pendingFrom = deleted ? null : notAfter(measured.pendingFrom);
  return {
    schemaVersion: DATA_PLANE_PROTOCOL_VERSION,
    state: resolved,
    synchronizedThrough,
    pendingFrom,
    backlog: deleted ? null : backlog,
    lastAcceptedAt:
      connected && !deleted ? notAfter(state.lastAcceptedAt) : null,
    lastAttemptAt: notAfter(state.lastAttemptAt),
    lastError:
      lastError ??
      (resolved === "paused" || resolved === "blocked"
        ? {
            reason: "authority" as const,
            at: notAfter(state.lastAttemptAt) ?? observedAt,
            retriable: false,
          }
        : null),
    managedCopyComplete:
      resolved === "current" &&
      empty &&
      synchronizedThrough !== null &&
      pendingFrom === null,
    observedAt,
  };
}
