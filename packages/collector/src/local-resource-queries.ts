/**
 * The local-only resource reads (ADR 011 decision 7): `capacity_check`,
 * `machine_footprint`, `list_resources`, `session_footprint`, and `leak_report`,
 * served over `/api/v1` and `/mcp/private` by the loopback plane only.
 *
 * Lane 1's query module (`resources/query.ts`) speaks local ids. This layer is
 * the boundary: it mints the opaque refs, seals the keyset cursor, and applies
 * the credential's restrictions. Every answer is assembled field by field, so a
 * local id, a repo id, or a location cannot ride along by accident.
 *
 * REFS. `rsc_` and `leak_` are the first 32 hex of HMAC-SHA256 keyed by the
 * per-machine salt (`readOrCreateSalt`, the same one `repoId` uses) over a
 * domain label and the local id. The local ids are an unkeyed hash of a kind and
 * a path, so serving them would let a caller confirm a guessed path; the keyed
 * ref does not. No table holds the refs: they are recomputed, so they survive a
 * rebuilt `resources.sqlite`. `prj_` and `ses_` are the integration layer's
 * existing random refs.
 *
 * CURSOR. Lane 1's keyset cursor carries a local id, so it is sealed here
 * (AES-256-GCM, key derived from the same salt) and bound to the credential and
 * the filter that read it.
 *
 * RESTRICTIONS. These are readings of the machine now. A date-restricted
 * credential reads none of them. A project-restricted credential reads its own
 * project's rows, footprint, and leaks, and nothing machine-wide (no machine
 * island, no volume, no capacity).
 */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import { existsSync } from "node:fs";
import {
  CAPACITY_REQUEST_LIMITS,
  FOOTPRINT_LAYERS,
  INTEGRATION_API_VERSION,
  LOCAL_RESOURCE_CURSOR_PATTERN,
  RESOURCE_READ_LIMITS,
  type CapacityReading,
  type FootprintReading,
  type IntegrationAvailability,
  type IntegrationAvailabilityReason,
  type LeakFinding,
  type LeakFindings,
  type LeakRangeDays,
  type LocalCapacityDto,
  type LocalFootprintDto,
  type LocalLeakReportDto,
  type LocalMcpListResourcesInput,
  type LocalPrivateMcpToolName,
  type LocalResourcePageDto,
  type LocalSessionFootprintDto,
  type ResourceKind,
  type ResourceLastOutcome,
  type ResourceRow,
  type ResourcesPage,
  type ResourceState,
} from "@seorak/types";
import { DRAINED_MAX, readDrains } from "./actions/drained.ts";
import { readPendingActionRequests, type PendingAction } from "./actions/inbox.ts";
import { readLastOutcomes } from "./actions/last-outcome.ts";
import { readCapacity } from "./capacity-observation.ts";
import { createMachineSampler, type CapacityReaderInput } from "./capacity-sampling.ts";
import { readOrCreateSalt } from "./git.ts";
import {
  assertLocalIntegrationCredentialStands,
  assertLocalIntegrationPersonalAuthority,
  ensureLocalIntegrationProjectRefIn,
  ensureLocalIntegrationSessionRefIn,
  readLocalIntegrationProjectRefIn,
  readLocalIntegrationSessionIn,
  resolveLocalIntegrationProjectRef,
  resolveLocalIntegrationSessionRef,
  type LocalIntegrationPrincipal,
} from "./local-integration-store.ts";
import { openLocalHistory } from "./local-store.ts";
import {
  buildFootprint,
  listLeaks,
  listResources,
  sessionFootprint,
  type LocalFootprint,
  type LocalLeakFinding,
  type LocalResourceRow,
} from "./resources/query.ts";
import { resourcesDatabasePath } from "./resources/paths.ts";
import { oldGitRepoIds } from "./resources/skipped.ts";
import { openResourceStoreReadOnly, type ResourceStore } from "./resources/store.ts";

const RESOURCE_REF_LABEL = "seorak.resource-ref.v1";
const LEAK_REF_LABEL = "seorak.leak-ref.v1";
const CURSOR_KEY_LABEL = "seorak.resource-cursor.v1";
const RESOURCE_FINGERPRINT_LABEL = "seorak.resource-fingerprint.v1";
const LEAK_FINGERPRINT_LABEL = "seorak.leak-fingerprint.v1";
const PROJECT_REF = /^prj_[0-9a-f]{32}$/;
const SESSION_REF = /^ses_[0-9a-f]{32}$/;
const REPO_ID = /^[0-9a-f]{64}$/;
/**
 * A repo id no ledger row can hold, since every real one is 64 hex: the owner's
 * scope for a project ref this history never minted. The owner's reading of an
 * unknown project is then the reading of a project with nothing recorded.
 */
const NO_PROJECT = "no-project";
const DEFAULT_PAGE_LIMIT = 50;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** A caller's input this read cannot take; the HTTP layer answers 400. */
export class LocalResourceInputError extends Error {
  readonly code: "invalid_input" | "invalid_cursor";
  constructor(code: "invalid_input" | "invalid_cursor", message: string) {
    super(message);
    this.name = "LocalResourceInputError";
    this.code = code;
  }
}

/**
 * How many items a resource read returned, as both transports audit it: the
 * footprint's projects, the rows, or the findings. Capacity returns one reading,
 * not a list, so it has no count.
 */
export function resourceReturnedCount(
  operation: LocalPrivateMcpToolName,
  value: unknown,
): number | null {
  const dto = value !== null && typeof value === "object"
    ? value as {
        footprint?: { projects?: unknown } | null;
        resources?: unknown;
        findings?: unknown;
      }
    : undefined;
  const items = operation === "machine_footprint"
    ? dto?.footprint?.projects
    : operation === "list_resources" || operation === "session_footprint"
    ? dto?.resources
    : operation === "leak_report"
    ? dto?.findings
    : undefined;
  return Array.isArray(items) ? items.length : null;
}

/** A credential limited to a project or dates asked for a machine-wide read. */
export class LocalResourceRestrictedError extends Error {
  constructor() {
    super("machine-wide read refused for a restricted credential");
    this.name = "LocalResourceRestrictedError";
  }
}

/** Observe the machine and decide. Injected by tests and gates, which never sample this machine. */
export type LocalCapacityReader = (input: CapacityReaderInput) => CapacityReading;

/**
 * The same for the daemon, which waits for it. A type of its own, so that a read which
 * does not wait cannot be handed one and serve the promise as if it were the reading.
 */
export type DaemonCapacityReader = (
  input: CapacityReaderInput,
) => CapacityReading | Promise<CapacityReading>;

/** What every resource read takes. */
export interface ResourceLedgerOptions {
  directory?: string;
  now?: Date;
  /** Injectable for tests: what the action inbox holds pending, by local resource id. */
  readPendingActions?: (directory: string | undefined, now: Date) => Map<string, PendingAction>;
  /** Injectable for tests: how each row's last fix request ended, by local resource id (actions/last-outcome.ts). */
  readLastOutcomes?: (directory: string | undefined, now: Date) => Map<string, ResourceLastOutcome>;
}

export interface LocalResourceQueryOptions extends ResourceLedgerOptions {
  readCapacity?: LocalCapacityReader;
}

/** What a read on the daemon's thread takes: it waits for the machine instead of stopping capture. */
export interface DaemonResourceQueryOptions extends ResourceLedgerOptions {
  readCapacity?: DaemonCapacityReader;
}

const defaultCapacityReader: LocalCapacityReader = (input) =>
  readCapacity({
    requested: input.requested,
    nowMs: input.nowMs,
    reclaimableSafeBytes: () => input.reclaimableSafeBytes,
    ...(input.directory === undefined ? {} : { directory: input.directory }),
  });

/** For a daemon read nobody brought a reader to. A plane brings one that ends with it. */
const defaultMachineSampler = createMachineSampler();

// ---------------------------------------------------------------------------
// Refs and the sealed cursor
// ---------------------------------------------------------------------------

function keyedHex(salt: string, label: string, localId: string): string {
  return createHmac("sha256", salt).update(`${label}\0${localId}`).digest("hex").slice(0, 32);
}

/** The external ref of one resource: keyed, so it reveals nothing about the item. */
export function resourceRefFor(salt: string, resourceId: string): string {
  return `rsc_${keyedHex(salt, RESOURCE_REF_LABEL, resourceId)}`;
}

/** The external ref of one leak finding. */
export function leakRefFor(salt: string, leakId: string): string {
  return `leak_${keyedHex(salt, LEAK_REF_LABEL, leakId)}`;
}

/**
 * The fingerprint a read serves for a stored one. A stored fingerprint is an
 * unkeyed hash of local facts (today the fail-closed classifier's hash of the
 * local id, which is itself an unkeyed hash of the path), so serving it as is
 * would let a caller test a guessed path. Keyed by the machine salt, it still
 * changes exactly when the stored one does. An action request quotes this form.
 */
export function servedResourceFingerprintFor(salt: string, fingerprint: string): string {
  return createHmac("sha256", salt).update(`${RESOURCE_FINGERPRINT_LABEL}\0${fingerprint}`).digest("hex");
}

/** The fingerprint a read serves for a stored leak fingerprint, keyed the same way. */
export function servedLeakFingerprintFor(salt: string, fingerprint: string): string {
  return createHmac("sha256", salt).update(`${LEAK_FINGERPRINT_LABEL}\0${fingerprint}`).digest("hex");
}

function cursorKey(salt: string): Buffer {
  return createHmac("sha256", salt).update(`${CURSOR_KEY_LABEL}\0`).digest();
}

/** Seal Lane 1's keyset cursor so it can be served. `binding` is authenticated, never sent. */
export function sealResourceCursor(salt: string, binding: string, inner: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", cursorKey(salt), iv);
  cipher.setAAD(Buffer.from(binding, "utf8"));
  const sealed = Buffer.concat([cipher.update(inner, "utf8"), cipher.final()]);
  return `rcur_${Buffer.concat([iv, sealed, cipher.getAuthTag()]).toString("base64url")}`;
}

/** The cursor this layer sealed under the same salt and binding, or null. */
export function openResourceCursor(salt: string, binding: string, cursor: string): string | null {
  if (!LOCAL_RESOURCE_CURSOR_PATTERN.test(cursor)) return null;
  const bytes = Buffer.from(cursor.slice("rcur_".length), "base64url");
  if (bytes.length <= IV_BYTES + TAG_BYTES) return null;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      cursorKey(salt),
      bytes.subarray(0, IV_BYTES),
    );
    decipher.setAAD(Buffer.from(binding, "utf8"));
    decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
    return Buffer.concat([
      decipher.update(bytes.subarray(IV_BYTES, bytes.length - TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------

/**
 * The owner at the loopback plane, reading the first-party routes. It holds no
 * restriction, and its cursors are sealed to a binding no credential can take
 * (a credential id is 32 hex), so a cursor never crosses between the
 * first-party routes and an integration's.
 */
export const LOCAL_OWNER_RESOURCE_READER: { readonly owner: true } = Object.freeze({ owner: true });

/** Who a resource read answers: an integration credential, or the owner. */
export type LocalResourceReader = LocalIntegrationPrincipal | typeof LOCAL_OWNER_RESOURCE_READER;

function isOwner(reader: LocalResourceReader): reader is typeof LOCAL_OWNER_RESOURCE_READER {
  return reader === LOCAL_OWNER_RESOURCE_READER;
}

// ---------------------------------------------------------------------------
// Shared plumbing
// ---------------------------------------------------------------------------

/**
 * The machine, its footprint, and its ledger belong to no project and no date
 * window (ADR 011 decision 7), so a credential limited to either cannot make
 * these reads. Issuance already refuses such a grant; each read checks again,
 * first, so a restricted row that exists anyway is refused before any read.
 * The owner holds no restriction.
 */
export function assertMachineWideReader(principal: LocalResourceReader): void {
  if (isOwner(principal)) return;
  const { repoId, dataNotBefore, dataNotAfter } = principal.restrictions;
  if (repoId !== null || dataNotBefore !== null || dataNotAfter !== null) {
    throw new LocalResourceRestrictedError();
  }
}

const AVAILABLE: IntegrationAvailability = { state: "available", reason: null };

function unavailable(reason: IntegrationAvailabilityReason): IntegrationAvailability {
  return { state: "unavailable", reason };
}

function partial(reason: IntegrationAvailabilityReason): IntegrationAvailability {
  return { state: "partial", reason };
}

function metadata(availability: IntegrationAvailability, now: Date) {
  return {
    apiVersion: INTEGRATION_API_VERSION,
    availability,
    generatedAt: now.toISOString(),
  };
}

/** Why a read found no ledger: none yet, or one that exists and cannot be read. */
function noLedger(directory: string | undefined): IntegrationAvailabilityReason {
  return existsSync(resourcesDatabasePath(directory)) ? "temporarily-unavailable" : "not-yet-computed";
}

function withStore<T>(directory: string | undefined, read: (store: ResourceStore) => T): T | null {
  const store = openResourceStoreReadOnly(directory);
  if (store === null) return null;
  try {
    return read(store);
  } finally {
    store.close();
  }
}

/** The kinds the scan finds through a repository's own git (`discoverRepo`). */
const REPOSITORY_KINDS: ReadonlySet<string> = new Set<ResourceKind>(["worktree", "dependencies", "build_output", "agent_data"]);

/** Whether the last scan could not look into the project asked about, or into any of them, as git was too old. */
function skippedInScope(store: ResourceStore, repoId: string | null): boolean {
  const skipped = oldGitRepoIds(store);
  return repoId === null ? skipped.length > 0 : skipped.includes(repoId);
}

function checkedProjectRef(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (!PROJECT_REF.test(value)) {
    throw new LocalResourceInputError("invalid_input", "projectRef must be an opaque project reference");
  }
  return value;
}

function checkedSessionRef(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (!SESSION_REF.test(value)) {
    throw new LocalResourceInputError("invalid_input", "sessionRef must be an opaque session reference");
  }
  return value;
}

interface Minted {
  project(repoId: string | null): string | null;
  session(sessionId: string | null): string | null;
}

/**
 * Mint every `prj_` and `ses_` ref one answer needs, in one short write. A
 * project needs a canonical repo id and a session needs a captured history row
 * to have a ref at all; anything else is honestly null. `knownRepoIds` are
 * only looked up: one with no ref yet stays without one.
 */
function mintRefs(
  directory: string | undefined,
  now: Date,
  repoIds: Iterable<string | null>,
  sessionIds: Iterable<string | null>,
  knownRepoIds: Iterable<string | null> = [],
): Minted {
  const projects = new Map<string, string>();
  const sessions = new Map<string, string>();
  const wantedRepos = new Set([...repoIds].filter((id): id is string => id !== null && REPO_ID.test(id)));
  const wantedSessions = new Set([...sessionIds].filter((id): id is string => id !== null));
  const lookedUp = new Set([...knownRepoIds].filter((id): id is string => id !== null && REPO_ID.test(id) && !wantedRepos.has(id)));
  if (wantedRepos.size > 0 || wantedSessions.size > 0 || lookedUp.size > 0) {
    const database = openLocalHistory(directory);
    try {
      database.exec("BEGIN IMMEDIATE");
      try {
        assertLocalIntegrationPersonalAuthority(database);
        const at = now.toISOString();
        for (const repoId of wantedRepos) {
          projects.set(repoId, ensureLocalIntegrationProjectRefIn(database, repoId, at));
        }
        for (const repoId of lookedUp) {
          const ref = readLocalIntegrationProjectRefIn(database, repoId);
          if (ref !== null) projects.set(repoId, ref);
        }
        for (const sessionId of wantedSessions) {
          if (readLocalIntegrationSessionIn(database, sessionId) === null) continue;
          sessions.set(sessionId, ensureLocalIntegrationSessionRefIn(database, sessionId, at));
        }
        database.exec("COMMIT");
      } catch (error) {
        try {
          database.exec("ROLLBACK");
        } catch {
          // Preserve the minting failure.
        }
        throw error;
      }
    } finally {
      database.close();
    }
  }
  return {
    project: (repoId) => (repoId === null ? null : projects.get(repoId) ?? null),
    session: (sessionId) => (sessionId === null ? null : sessions.get(sessionId) ?? null),
  };
}

/** What the action inbox holds pending, read once per answer. */
function pendingActions(options: ResourceLedgerOptions, now: Date): ReadonlyMap<string, PendingAction> {
  return (options.readPendingActions ?? readPendingActionRequests)(options.directory, now);
}

/** How each row's last fix request ended, read once per answer from one bounded tail of the audit. */
function lastOutcomes(options: ResourceLedgerOptions, now: Date): ReadonlyMap<string, ResourceLastOutcome> {
  return (options.readLastOutcomes ?? readLastOutcomes)(options.directory, now);
}

function lastOutcomeFor(outcomes: ReadonlyMap<string, ResourceLastOutcome>, resourceId: string): ResourceRow["lastOutcome"] {
  const last = outcomes.get(resourceId);
  return last === undefined ? null : { at: last.at, outcome: last.outcome, reason: last.reason, left: [...last.left] };
}

function pendingFor(pending: ReadonlyMap<string, PendingAction>, resourceId: string): ResourceRow["pending"] {
  const queued = pending.get(resourceId);
  return queued === undefined ? null : { requestRef: queued.requestRef, queuedAt: queued.queuedAt };
}

function toResourceRow(
  row: LocalResourceRow,
  salt: string,
  refs: Minted,
  pending: ReadonlyMap<string, PendingAction>,
  outcomes: ReadonlyMap<string, ResourceLastOutcome>,
): ResourceRow {
  return {
    resourceRef: resourceRefFor(salt, row.resourceId),
    kind: row.kind,
    tool: row.tool,
    scope: row.scope,
    projectRef: refs.project(row.repoId),
    project: row.project,
    layer: row.layer,
    label: row.label,
    owner: {
      sessionRef: refs.session(row.owner.sessionId),
      agent: row.owner.agent,
      attribution: row.owner.attribution,
      state: row.owner.state,
    },
    bytes: {
      private: row.bytes.private,
      apparent: row.bytes.apparent,
      measuredAt: row.bytes.measuredAt,
    },
    state: row.state,
    reasons: [...row.reasons],
    fingerprint: servedResourceFingerprintFor(salt, row.fingerprint),
    lastActivityAt: row.lastActivityAt,
    fix: row.fix,
    fixVia: row.fixVia,
    prevent: row.prevent,
    // A click queued for this item and not yet lapsed (decision 8a).
    pending: pendingFor(pending, row.resourceId),
    // How its last fix request ended, from the last day's audit: codes only, null where none is recorded.
    lastOutcome: lastOutcomeFor(outcomes, row.resourceId),
    group:
      row.group === null
        ? null
        : {
            members: row.group.members,
            measuredMembers: row.group.measuredMembers,
            eligible: row.group.eligible,
            eligibleBytes: row.group.eligibleBytes,
          },
  };
}

function toLeakFinding(leak: LocalLeakFinding, salt: string, refs: Minted): LeakFinding {
  return {
    leakRef: leakRefFor(salt, leak.leakId),
    fingerprint: servedLeakFingerprintFor(salt, leak.fingerprint),
    pattern: leak.pattern,
    kind: leak.kind,
    tool: leak.tool,
    tracedTo: {
      projectRef: refs.project(leak.tracedTo.repoId),
      project: leak.tracedTo.project,
      command: leak.tracedTo.command,
      sessionRefs: leak.tracedTo.sessionIds
        .map((sessionId) => refs.session(sessionId))
        .filter((ref): ref is string => ref !== null),
      confidence: leak.tracedTo.confidence,
    },
    bornPerDay: leak.bornPerDay,
    bytesPerDay: leak.bytesPerDay,
    survivalRate: leak.survivalRate,
    firstSeenAt: leak.firstSeenAt,
    lastBornAt: leak.lastBornAt,
    status: leak.status,
    prevent: leak.prevent,
    fix: leak.fix === null ? null : { pullRequestUrl: leak.fix.pullRequestUrl, startedAt: leak.fix.startedAt },
  };
}

/**
 * Private bytes approving every `safe` item would free, as a floor: measured
 * sizes only. Null when there are safe items and none is measured.
 */
function reclaimableSafeBytesOf(footprint: LocalFootprint): number | null {
  const parts = [
    ...footprint.projects.flatMap((project) =>
      FOOTPRINT_LAYERS.map((layer) => project.layers[layer].safeBytes),
    ),
    ...footprint.machine.layers.map((layer) => layer.totals.safeBytes),
  ];
  let sum = 0;
  let measured = false;
  let unmeasured = false;
  for (const value of parts) {
    if (value === null) unmeasured = true;
    else {
      sum += value;
      if (value > 0) measured = true;
    }
  }
  return unmeasured && !measured ? null : sum;
}

function machineReclaimable(directory: string | undefined, now: Date): number | null {
  return withStore(directory, (store) => reclaimableSafeBytesOf(buildFootprint(store, { now })));
}

/**
 * An answer that lacks only a capacity reading: what to ask the machine, and how the
 * answer ends once it has said. Null is a machine that could not be read.
 */
interface AwaitingCapacity<T> {
  ask: CapacityReaderInput;
  answer: (reading: CapacityReading | null) => T;
}

function capacityAsk(
  options: { directory?: string },
  now: Date,
  requested: number,
  reclaimableSafeBytes: number | null,
): CapacityReaderInput {
  return {
    requested,
    reclaimableSafeBytes,
    nowMs: now.getTime(),
    ...(options.directory === undefined ? {} : { directory: options.directory }),
  };
}

function answerNow<T>(waiting: AwaitingCapacity<T>, options: LocalResourceQueryOptions): T {
  let reading: CapacityReading | null = null;
  try {
    reading = (options.readCapacity ?? defaultCapacityReader)(waiting.ask);
  } catch {
    // Null says it.
  }
  return waiting.answer(reading);
}

async function answerWhenRead<T>(
  principal: LocalResourceReader,
  waiting: AwaitingCapacity<T>,
  options: DaemonResourceQueryOptions,
): Promise<T> {
  let reading: CapacityReading | null = null;
  try {
    reading = await (options.readCapacity ?? defaultMachineSampler.readCapacity)(waiting.ask);
  } catch {
    // Null says it.
  }
  if (!isOwner(principal)) assertLocalIntegrationCredentialStands(principal, options);
  return waiting.answer(reading);
}

/** Resolve an optional projectRef: the repo to read (null for all), or why there is none. */
function projectScope(
  principal: LocalResourceReader,
  projectRef: string | null,
  directory: string | undefined,
): { ok: true; repoId: string | null } | { ok: false; reason: IntegrationAvailabilityReason } {
  if (projectRef === null) return { ok: true, repoId: null };
  const repoId = resolveLocalIntegrationProjectRef(projectRef, directory);
  if (repoId === null) {
    // An integration hears that the project was never captured; the owner gets
    // the reading of a project with nothing recorded.
    return isOwner(principal) ? { ok: true, repoId: NO_PROJECT } : { ok: false, reason: "not-captured" };
  }
  return { ok: true, repoId };
}

// ---------------------------------------------------------------------------
// The five reads
// ---------------------------------------------------------------------------

function prepareCapacity(
  principal: LocalResourceReader,
  input: { sessions?: number },
  options: ResourceLedgerOptions,
): AwaitingCapacity<LocalCapacityDto> {
  assertMachineWideReader(principal);
  const now = options.now ?? new Date();
  const requested = input.sessions ?? CAPACITY_REQUEST_LIMITS.default;
  if (
    !Number.isSafeInteger(requested) ||
    requested < CAPACITY_REQUEST_LIMITS.min ||
    requested > CAPACITY_REQUEST_LIMITS.max
  ) {
    throw new LocalResourceInputError(
      "invalid_input",
      `sessions must be an integer from ${CAPACITY_REQUEST_LIMITS.min} to ${CAPACITY_REQUEST_LIMITS.max}`,
    );
  }
  return {
    ask: capacityAsk(options, now, requested, machineReclaimable(options.directory, now)),
    answer: (reading) =>
      reading === null
        ? { ...metadata(unavailable("temporarily-unavailable"), now), reading: null }
        : { ...metadata(AVAILABLE, now), reading },
  };
}

/** `capacity_check` for a caller that waits on this thread: the terminal. */
export function queryLocalCapacity(
  principal: LocalResourceReader,
  input: { sessions?: number },
  options: LocalResourceQueryOptions = {},
): LocalCapacityDto {
  return answerNow(prepareCapacity(principal, input, options), options);
}

/** `capacity_check`, `GET /api/v1/capacity`. */
export async function queryDaemonCapacity(
  principal: LocalResourceReader,
  input: { sessions?: number },
  options: DaemonResourceQueryOptions = {},
): Promise<LocalCapacityDto> {
  return await answerWhenRead(principal, prepareCapacity(principal, input, options), options);
}

/** Everything of a footprint but its capacity, or the whole answer when there is no ledger to read. */
function prepareFootprint(
  principal: LocalResourceReader,
  input: { projectRef?: string | null },
  options: ResourceLedgerOptions,
): AwaitingCapacity<LocalFootprintDto> | LocalFootprintDto {
  assertMachineWideReader(principal);
  const now = options.now ?? new Date();
  const scope = projectScope(principal, checkedProjectRef(input.projectRef), options.directory);
  if (!scope.ok) return { ...metadata(unavailable(scope.reason), now), footprint: null };

  const local = withStore(options.directory, (store) => ({
    ...buildFootprint(store, scope.repoId === null ? { now } : { repoId: scope.repoId, now }),
    skipped: skippedInScope(store, scope.repoId),
  }));
  if (local === null) {
    return { ...metadata(unavailable(noLedger(options.directory)), now), footprint: null };
  }

  // What the runner freed in the last 24 hours, newest first: this project's
  // drains when the read names one, and no machine drain then.
  const drains = readDrains(options.directory, now)
    .filter((drain) => scope.repoId === null || (drain.scope === "project" && drain.repoId === scope.repoId))
    .slice(0, DRAINED_MAX);
  // A drain never mints a ref: an audit line alone is no project. Its repo's existing ref is looked up only.
  const refs = mintRefs(options.directory, now, local.projects.map((p) => p.repoId), [], drains.map((d) => d.repoId));
  const projects: FootprintReading["projects"] = [];
  let dropped = false;
  for (const project of local.projects) {
    const projectRef = refs.project(project.repoId);
    if (projectRef === null) {
      dropped = true;
      continue;
    }
    projects.push({
      projectRef,
      project: project.project,
      layers: project.layers,
      sessions: { live: project.sessions.live, ended: project.sessions.ended },
    });
  }

  const reclaimable = scope.repoId === null
    ? reclaimableSafeBytesOf(local)
    : machineReclaimable(options.directory, now);

  // A project drain whose repo has no ref reports nothing: it is never shown as machine-wide, nor as a made-up project.
  const drained: FootprintReading["drained"] = [];
  for (const drain of drains) {
    const projectRef = drain.scope === "project" ? refs.project(drain.repoId) : null;
    if (drain.scope === "project" && projectRef === null) continue;
    drained.push({ at: new Date(drain.atMs).toISOString(), projectRef, layer: drain.layer, bytesFreed: drain.bytesFreed });
  }

  return {
    ask: capacityAsk(options, now, CAPACITY_REQUEST_LIMITS.default, reclaimable),
    answer: (reading) => ({
      ...metadata(dropped || local.skipped ? partial("not-captured") : AVAILABLE, now),
      footprint: {
        observedAt: local.observedAt,
        volume: local.volume,
        projects,
        machine: { layers: local.machine.layers },
        drained,
        capacity: reading === null
          ? null
          : { verdict: reading.verdict, binding: reading.binding, reasons: [...reading.reasons] },
      },
    }),
  };
}

/** `machine_footprint` for a caller that waits on this thread: the terminal. */
export function queryLocalFootprint(
  principal: LocalResourceReader,
  input: { projectRef?: string | null },
  options: LocalResourceQueryOptions = {},
): LocalFootprintDto {
  const prepared = prepareFootprint(principal, input, options);
  return "ask" in prepared ? answerNow(prepared, options) : prepared;
}

/** `machine_footprint`, `GET /api/v1/footprint`. Content-free: refs, labels of projects, totals. */
export async function queryDaemonFootprint(
  principal: LocalResourceReader,
  input: { projectRef?: string | null },
  options: DaemonResourceQueryOptions = {},
): Promise<LocalFootprintDto> {
  const prepared = prepareFootprint(principal, input, options);
  return "ask" in prepared ? await answerWhenRead(principal, prepared, options) : prepared;
}

function cursorBinding(
  principal: LocalResourceReader,
  filter: { repoId: string | null; kinds: readonly string[] | undefined; states: readonly string[] | undefined; sessionId: string | null },
): string {
  return `${isOwner(principal) ? "owner" : principal.credentialId}\0${JSON.stringify({
    repoId: filter.repoId,
    kinds: filter.kinds === undefined ? null : [...new Set(filter.kinds)].sort(),
    states: filter.states === undefined ? null : [...new Set(filter.states)].sort(),
    sessionId: filter.sessionId,
  })}`;
}

function nonEmpty(values: readonly string[] | undefined): readonly string[] | undefined {
  return values === undefined || values.length === 0 ? undefined : values;
}

/** `list_resources`, `GET /api/v1/resources`. */
export function queryLocalResources(
  principal: LocalResourceReader,
  input: LocalMcpListResourcesInput,
  options: ResourceLedgerOptions = {},
): LocalResourcePageDto {
  assertMachineWideReader(principal);
  const now = options.now ?? new Date();
  const projectRef = checkedProjectRef(input.projectRef);
  const sessionRef = checkedSessionRef(input.sessionRef);
  const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > RESOURCE_READ_LIMITS.listPageMax) {
    throw new LocalResourceInputError(
      "invalid_input",
      `limit must be an integer from 1 to ${RESOURCE_READ_LIMITS.listPageMax}`,
    );
  }
  const kinds = nonEmpty(input.kinds);
  const states = nonEmpty(input.states);
  const empty = (availability: IntegrationAvailability): LocalResourcePageDto => ({
    ...metadata(availability, now),
    resources: [],
    nextCursor: null,
  });

  const scope = projectScope(principal, projectRef, options.directory);
  if (!scope.ok) return empty(unavailable(scope.reason));
  let sessionId: string | null = null;
  if (sessionRef !== null) {
    sessionId = resolveLocalIntegrationSessionRef(sessionRef, options.directory);
    if (sessionId === null) return empty(unavailable("not-captured"));
  }

  const salt = readOrCreateSalt(options.directory);
  const binding = cursorBinding(principal, { repoId: scope.repoId, kinds, states, sessionId });
  let inner: string | undefined;
  if (input.cursor !== undefined && input.cursor !== null) {
    const opened = openResourceCursor(salt, binding, input.cursor);
    if (opened === null) {
      throw new LocalResourceInputError(
        "invalid_cursor",
        "the cursor is not one this read issued for this credential and filter",
      );
    }
    inner = opened;
  }

  const page = withStore(options.directory, (store) => ({
    skipped: kinds?.some((kind) => REPOSITORY_KINDS.has(kind)) !== false && skippedInScope(store, scope.repoId),
    ...listResources(store, {
      ...(scope.repoId === null ? {} : { repoId: scope.repoId }),
      ...(kinds === undefined ? {} : { kinds }),
      ...(states === undefined ? {} : { states }),
      ...(sessionId === null ? {} : { sessionId }),
      ...(inner === undefined ? {} : { cursor: inner }),
      limit,
    }, now),
  }));
  if (page === null) return empty(unavailable(noLedger(options.directory)));

  const refs = mintRefs(
    options.directory,
    now,
    page.rows.map((row) => row.repoId),
    page.rows.map((row) => row.owner.sessionId),
  );
  const pending = pendingActions(options, now);
  const outcomes = lastOutcomes(options, now);
  return {
    ...metadata(page.skipped ? partial("not-captured") : AVAILABLE, now),
    resources: page.rows.map((row) => toResourceRow(row, salt, refs, pending, outcomes)),
    nextCursor: page.nextCursor === null ? null : sealResourceCursor(salt, binding, page.nextCursor),
  };
}

/** `session_footprint`, `GET /api/v1/sessions/:sessionRef/footprint`. */
export function queryLocalSessionFootprint(
  principal: LocalResourceReader,
  sessionRef: string,
  options: ResourceLedgerOptions = {},
): LocalSessionFootprintDto {
  assertMachineWideReader(principal);
  const now = options.now ?? new Date();
  const checked = checkedSessionRef(sessionRef);
  if (checked === null) {
    throw new LocalResourceInputError("invalid_input", "sessionRef must be an opaque session reference");
  }
  const empty = (reason: IntegrationAvailabilityReason): LocalSessionFootprintDto => ({
    ...metadata(unavailable(reason), now),
    sessionRef: checked,
    resources: [],
  });
  const sessionId = resolveLocalIntegrationSessionRef(checked, options.directory);
  if (sessionId === null) return empty("not-captured");

  const rows = withStore(options.directory, (store) => sessionFootprint(store, sessionId, now));
  if (rows === null) return empty(noLedger(options.directory));
  const refs = mintRefs(
    options.directory,
    now,
    rows.map((row) => row.repoId),
    rows.map((row) => row.owner.sessionId),
  );
  const salt = readOrCreateSalt(options.directory);
  const pending = pendingActions(options, now);
  const outcomes = lastOutcomes(options, now);
  return {
    ...metadata(AVAILABLE, now),
    sessionRef: checked,
    resources: rows.map((row) => toResourceRow(row, salt, refs, pending, outcomes)),
  };
}

/** `leak_report`, `GET /api/v1/leaks`. */
export function queryLocalLeaks(
  principal: LocalResourceReader,
  rangeDays: LeakRangeDays,
  options: ResourceLedgerOptions = {},
): LocalLeakReportDto {
  assertMachineWideReader(principal);
  const now = options.now ?? new Date();
  if (!(RESOURCE_READ_LIMITS.leakRangeDays as readonly number[]).includes(rangeDays)) {
    throw new LocalResourceInputError("invalid_input", "rangeDays must be 7 or 30");
  }
  const empty = (reason: IntegrationAvailabilityReason): LocalLeakReportDto => ({
    ...metadata(unavailable(reason), now),
    rangeDays,
    findings: [],
  });
  const leaks = withStore(options.directory, (store) => listLeaks(store, rangeDays));
  if (leaks === null) return empty(noLedger(options.directory));
  const refs = mintRefs(
    options.directory,
    now,
    leaks.map((leak) => leak.tracedTo.repoId),
    leaks.flatMap((leak) => leak.tracedTo.sessionIds),
  );
  const salt = readOrCreateSalt(options.directory);
  return {
    ...metadata(AVAILABLE, now),
    rangeDays,
    findings: leaks.map((leak) => toLeakFinding(leak, salt, refs)),
  };
}

// ---------------------------------------------------------------------------
// Query strings, read the same way on `/api/v1` and the first-party routes
// ---------------------------------------------------------------------------

/**
 * The query parameters a resource read accepts, each at most once. Anything
 * else is refused rather than ignored, so a typo cannot widen a read silently.
 */
function readParams(url: URL, allowed: readonly string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (const [key, value] of url.searchParams) {
    if (!allowed.includes(key) || values.has(key)) {
      throw new LocalResourceInputError(
        "invalid_input",
        `accepted query parameters are ${allowed.join(", ") || "none"}, each at most once`,
      );
    }
    values.set(key, value);
  }
  return values;
}

function integerParam(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  return /^[0-9]{1,4}$/.test(value) ? Number(value) : Number.NaN;
}

function listParam(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const items = value.split(",").filter((item) => item.length > 0);
  return items.length === 0 ? undefined : items;
}

/** `?sessions=`: the capacity read's one parameter. */
export function capacityInputFrom(url: URL): { sessions?: number } {
  const sessions = integerParam(readParams(url, ["sessions"]).get("sessions"));
  return sessions === undefined ? {} : { sessions };
}

/** `?projectRef=`: the footprint read's one parameter. */
export function footprintInputFrom(url: URL): { projectRef: string | null } {
  return { projectRef: readParams(url, ["projectRef"]).get("projectRef") ?? null };
}

/** The resource list's filters and keyset, as `seorakRoutes.resources` writes them. */
export function resourcePageInputFrom(url: URL): LocalMcpListResourcesInput {
  const params = readParams(url, ["projectRef", "kinds", "states", "sessionRef", "cursor", "limit"]);
  const kinds = listParam(params.get("kinds"));
  const states = listParam(params.get("states"));
  const limit = integerParam(params.get("limit"));
  const projectRef = params.get("projectRef");
  const sessionRef = params.get("sessionRef");
  const cursor = params.get("cursor");
  return {
    ...(projectRef === undefined ? {} : { projectRef }),
    ...(kinds === undefined ? {} : { kinds: kinds as ResourceKind[] }),
    ...(states === undefined ? {} : { states: states as ResourceState[] }),
    ...(sessionRef === undefined ? {} : { sessionRef }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(limit === undefined ? {} : { limit }),
  };
}

/** `?rangeDays=7|30`: required, and checked by the read itself. */
export function leakRangeFrom(url: URL): LeakRangeDays {
  return (integerParam(readParams(url, ["rangeDays"]).get("rangeDays")) ?? Number.NaN) as LeakRangeDays;
}

/** A route that takes no query string at all. */
export function noInputFrom(url: URL): void {
  readParams(url, []);
}

// ---------------------------------------------------------------------------
// The first-party reads (decision 9): the primary UI's Footprint section
// ---------------------------------------------------------------------------

/**
 * `GET /footprint` on the loopback plane: a bare `FootprintReading`, or null
 * when a ledger exists but cannot be read, which the plane answers 501.
 *
 * Before the first scan there is no ledger, and the reading says so with
 * `observedAt: null` beside empty lists. `observedAt: null` is the ONLY "not
 * measured" signal: a reader must never present the empty lists beside it as
 * "nothing to reclaim". Volume and capacity are null with it, not sampled, so
 * an unmeasured reading carries no number at all.
 */
export async function firstPartyFootprint(
  url: URL,
  options: DaemonResourceQueryOptions = {},
): Promise<FootprintReading | null> {
  const dto = await queryDaemonFootprint(LOCAL_OWNER_RESOURCE_READER, footprintInputFrom(url), options);
  if (dto.footprint !== null) return dto.footprint;
  if (dto.availability.reason === "temporarily-unavailable") return null;
  return {
    observedAt: null,
    volume: null,
    projects: [],
    machine: { layers: [] },
    drained: [],
    capacity: null,
  };
}

/**
 * `GET /resources` on the loopback plane: one `ResourcesPage`, its cursor sealed
 * to the owner, or null when a ledger exists but cannot be read. Before the
 * first scan the page is empty, and only the footprint's `observedAt: null`
 * says that nothing has been measured yet.
 */
export function firstPartyResources(
  url: URL,
  options: ResourceLedgerOptions = {},
): ResourcesPage | null {
  const dto = queryLocalResources(LOCAL_OWNER_RESOURCE_READER, resourcePageInputFrom(url), options);
  if (dto.availability.reason === "temporarily-unavailable") return null;
  return { resources: dto.resources, nextCursor: dto.nextCursor };
}

/**
 * `GET /leaks?rangeDays=7|30` on the loopback plane: the `LeakFindings` of one
 * range, or null when a ledger exists but cannot be read. Empty before the
 * first scan, with the same caveat as the resource page.
 */
export function firstPartyLeaks(
  url: URL,
  options: ResourceLedgerOptions = {},
): LeakFindings | null {
  const dto = queryLocalLeaks(LOCAL_OWNER_RESOURCE_READER, leakRangeFrom(url), options);
  if (dto.availability.reason === "temporarily-unavailable") return null;
  return { findings: dto.findings };
}

/**
 * `GET /capacity` on the loopback plane: a bare `CapacityReading`, or null
 * when the host cannot be sampled right now, which the plane answers 501.
 */
export async function firstPartyCapacity(
  url: URL,
  options: DaemonResourceQueryOptions = {},
): Promise<CapacityReading | null> {
  const dto = await queryDaemonCapacity(LOCAL_OWNER_RESOURCE_READER, capacityInputFrom(url), options);
  return dto.reading;
}
