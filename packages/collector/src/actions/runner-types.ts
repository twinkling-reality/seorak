import { type ResourceFixAction, type ResourceKind } from "@seorak/types";
import type { HostLiveness } from "../resources/attribution.ts";
import type { CaseLookup } from "../resources/case-folding.ts";
import type { ClassifierContext } from "../resources/classifier.ts";
import type { EvidenceSources } from "../resources/evidence.ts";
import { GIT_EVIDENCE_TIMEOUT_MS } from "../resources/git-evidence.ts";
import type { ProcessRecord, ProcessSnapshot } from "../resources/platform/types.ts";
import type { PrivacyGuard } from "../resources/privacy.ts";
import type { PruneBinaries } from "../resources/prune-tool.ts";
import type { ResourceClassifier } from "../resources/query.ts";
import type {
  AuditWriter,
  MemberSkipReason,
  RemainderJournal,
  RequestOutcome,
  RequestReason,
} from "./audit.ts";
import type { PlacementFacts } from "./kinds.ts";
import { FLAG_READ_TIMEOUT_MS, GIT_PROCESS_READS_MAX_MS } from "./locks.ts";
import type { OwnerFacts } from "./owner.ts";
import { TOOL_PRUNE_TIMEOUT_MS } from "./prune.ts";
import type { ReadIo } from "./remove.ts";
import { TRASH_TIMEOUT_MS, type TrashTool } from "./trash.ts";
import { PATH_ITEM_WALK_LIMITS, type MemberWalkLimits, type VerifyContext } from "./verify.ts";
import { WORKTREE_FLAG_READ_TIMEOUT_MS, WORKTREE_REMOVE_TIMEOUT_MS } from "./worktree.ts";

/**
 * What one run may do, whatever is queued: at most this many items acted on,
 * this many bytes, and this much wall time. Separate from the inbox cap,
 * which bounds how many requests may wait, not what a run removes.
 */
export const RECLAIM_RUN_LIMITS = { itemsMax: 500, bytesMax: 200_000_000_000, wallMs: 60_000 } as const;

/**
 * The most a run's bounds may be raised to (`raise`): ten times each of
 * `RECLAIM_RUN_LIMITS`, and only from a terminal a person is at (ADR 011
 * decision 8c, item 8). Never from a click or a queued request.
 */
export const RECLAIM_RUN_CEILING = { itemsMax: 5_000, bytesMax: 2_000_000_000_000, wallMs: 600_000 } as const;

/** A run's bounds as a caller asks for them (`max`, `raise`): any left out stays as it is. */
export interface RunBounds {
  items?: number;
  bytes?: number;
  wallMs?: number;
}

/** The bounds one run ran under, and which of them were raised past `RECLAIM_RUN_LIMITS`. */
export interface EffectiveRunBounds {
  items: number;
  bytes: number;
  wallMs: number;
  raised: ("items" | "bytes" | "wallMs")[];
}

/** What one member's re-verification walk may visit before the member is left. */
export const MEMBER_WALK_LIMITS: MemberWalkLimits = { entriesMax: 100_000, wallMs: 5_000 };

/**
 * The walk options clean passes for each temp member, spread at its call
 * site, and exported so a test can verify a member exactly as clean does: no
 * credential name and no checkout inside, and only the member's own path held
 * to the protected paths.
 */
export const CLEAN_MEMBER_OPTIONS: Readonly<Pick<VerifyContext, "credentialNames" | "checkoutNames" | "keptInside">> = Object.freeze({
  credentialNames: "skip",
  checkoutNames: "refuse",
  keptInside: "ignore",
});

/** Members read from the ledger per page; a fresh process snapshot is taken per page. */
export const MEMBER_PAGE = 500;

/** How long a snapshot of the process table may take. */
export const SNAPSHOT_TIMEOUT_MS = 10_000;

/** How long one item's removal may take; the same as a path item's walk (ADR 011 U5b, Q2). */
export const REMOVAL_WALL_MS = PATH_ITEM_WALK_LIMITS.wallMs;

/**
 * What the last item started inside a run's wall bound may still take: the
 * wall bound is checked before each item, so that item may take its own
 * bounds: one snapshot (on darwin two reads, `ps` then `lsof`, each with the
 * whole timeout), one walk, and then either git's one deadline for the item
 * and one removal (`clean`), the trash tool's one call (`trash`), or a tool's
 * own prune, which walks nothing and starts only with its whole bound still
 * left of the run's budget.
 */
export const RECLAIM_RUN_TAIL_MS =
  2 * SNAPSHOT_TIMEOUT_MS + PATH_ITEM_WALK_LIMITS.wallMs + Math.max(GIT_EVIDENCE_TIMEOUT_MS + REMOVAL_WALL_MS, TRASH_TIMEOUT_MS, TOOL_PRUNE_TIMEOUT_MS);

/**
 * The most a run under the default bounds can take from the moment its
 * bounds start (after the lock and the first read of the process table): its
 * wall bound and `RECLAIM_RUN_TAIL_MS`. A run's own budget is its own wall
 * bound plus that tail, so a raised one is longer.
 */
export const RECLAIM_RUN_MAX_MS = RECLAIM_RUN_LIMITS.wallMs + RECLAIM_RUN_TAIL_MS;

/**
 * How old the host facts an item's owner check reads may be before an item
 * reads them again: a default run's wall bound, so every run judges an owner
 * from facts at most that old plus one item's tail, as a default run does
 * from its one read.
 */
export const HOST_FACTS_MAX_AGE_MS = RECLAIM_RUN_LIMITS.wallMs;

/**
 * What a `clear_lock` started inside the wall bound may still take: git's one
 * deadline for its reads, the one flag read, and its process reads, each at
 * its deadline with every wait between them (`GIT_PROCESS_READS_MAX_MS`).
 */
export const CLEAR_LOCK_TAIL_MS = GIT_EVIDENCE_TIMEOUT_MS + FLAG_READ_TIMEOUT_MS + GIT_PROCESS_READS_MAX_MS;

/**
 * What a `remove_worktree` started inside the wall bound may take before its
 * write: one snapshot (two reads on darwin), the walks' one window, git's one
 * deadline for its reads, and the flag read.
 */
export const WORKTREE_CHECK_TAIL_MS = 2 * SNAPSHOT_TIMEOUT_MS + PATH_ITEM_WALK_LIMITS.wallMs + GIT_EVIDENCE_TIMEOUT_MS + WORKTREE_FLAG_READ_TIMEOUT_MS;

/**
 * What must be left of the run's budget (its wall bound plus
 * `RECLAIM_RUN_TAIL_MS`) when `remove_worktree` reaches its write: the precondition git.ts asks, and the
 * write's own bound.
 */
export const WORKTREE_WRITE_TAIL_MS = GIT_EVIDENCE_TIMEOUT_MS + WORKTREE_REMOVE_TIMEOUT_MS;

export interface ReclaimRunOptions {
  /** Collector state directory; defaults to `SEORAK_DIR`, then `~/.seorak`. */
  directory?: string;
  home?: string;
  /** The temp root; defaults to the real path of `TMPDIR`. */
  tempRoot?: string;
  /** The roots a member may sit in, as real paths; defaults to the temp root alone. */
  configuredRoots?: readonly string[];
  /** Registered checkouts, which are protected; defaults to the repository registry. */
  registeredCheckouts?: readonly string[];
  platform?: "darwin" | "linux";
  /** Defaults to this process's environment. */
  env?: Readonly<Record<string, string | undefined>>;
  pid?: number;
  ppid?: number;
  uid?: number;
  now?: () => Date;
  /** Monotonic milliseconds, for the wall bounds. */
  clock?: () => number;
  classifier?: ResourceClassifier;
  snapshot?: (roots: readonly string[]) => Promise<ProcessSnapshot | null>;
  processTable?: () => Promise<readonly ProcessRecord[] | null>;
  /** Whether the process that wrote a lock still runs. Never signals it. */
  processAlive?: (pid: number, startedAtMs: number) => Promise<boolean>;
  privacyGuard?: PrivacyGuard;
  max?: RunBounds;
  raise?: RunBounds;
  interactive?: boolean;
  dryRun?: boolean;
  memberWalk?: MemberWalkLimits;
  io?: ReadIo;
  trashTool?: TrashTool | null;
  git?: string;
  pruneBinaries?: PruneBinaries;
  pruneTimeoutMs?: number;
}

export interface ResolvedRunPaths {
  directory: string;
  home: string;
  tempRoot: string;
  configuredRoots: string[];
  lock: string;
  audit: string;
  remainders: string;
}

/** A request as the run checked it: what its audit line records. */
export interface CheckedRequestSummary {
  requestRef: string;
  outcome: RequestOutcome;
  reason: RequestReason | null;
  removed: number;
  partial: number;
  bytesFreed: number;
  /** Items a tool's own prune ran on to its end; what it removed is never counted, so nothing reads as freed. */
  pruned: number;
  /** Items the trash tool moved, and what they held by the walk's count; nothing is freed until the Trash is emptied. */
  trashed: number;
  bytesTrashed: number;
  skipped: Partial<Record<MemberSkipReason, number>>;
  /** Members not reached when a bound stopped the request. */
  left: number;
  /** A dry run only: the items and bytes the request would act on, each past every check a run makes. */
  wouldAct?: { items: number; bytes: number };
}

/**
 * A request as a run reports it. `in_flight`, a dry run's only: a request a
 * live run took and has not closed out, which a run now would be refused the
 * lock for. No audit line ever records it.
 */
export type RequestSummary = Omit<CheckedRequestSummary, "outcome"> & { outcome: RequestOutcome | "in_flight" };

/**
 * What one request was, for the person reading a run (`seorak reclaim run`).
 * Never in the audit, whose request line is unchanged.
 */
export interface RequestDescription {
  action: ResourceFixAction | null;
  kind: ResourceKind | null;
  label: string | null;
  resourceRef: string | null;
}

export interface ReclaimRunResult {
  refused: "disabled" | "daemon" | "locked" | "actions_unavailable" | "max_refused" | null;
  dryRun: boolean;
  bounds: EffectiveRunBounds | null;
  runId: string | null;
  requests: RequestSummary[];
  described: Record<string, RequestDescription>;
  liveRun: boolean;
  remainders: string[];
  notReached: number;
  aboveCeiling: RunCeilingRefusal | null;
  error: string | null;
  resolved: ResolvedRunPaths | null;
}

/** A raise past `RECLAIM_RUN_CEILING`, as data: which bound, its ceiling, and what was asked. */
export interface RunCeilingRefusal {
  bound: "items" | "bytes" | "wallMs";
  ceiling: number;
  asked: number;
}

export interface DefaultClassifierFacts {
  adapter: EvidenceSources["adapter"];
  resolved: NonNullable<ClassifierContext["resolved"]>;
  repoLabels: ReadonlyArray<{ repoLabel: string }>;
  foldsCase: CaseLookup;
}

export interface Run {
  directory: string;
  lock: string;
  token: string;
  runId: string;
  uid: number;
  salt: string;
  audit: AuditWriter;
  remainders: RemainderJournal;
  now: () => Date;
  clock: () => number;
  startedAt: number;
  max: { items: number; bytes: number; wallMs: number };
  /** All a run may take from `startedAt`: its wall bound plus `RECLAIM_RUN_TAIL_MS`. */
  budgetMs: number;
  /** A dry run stops at each point a run would write (`wouldAct`). */
  dryRun: boolean;
  acted: { items: number; bytes: number };
  setAsideCount: number;
  /** The run's result's `described`, filled as each request is read. */
  described: Record<string, RequestDescription>;
  classifier: ResourceClassifier | undefined;
  /** Run-scoped evidence facts for `classifyResourceNow` when `classifier` is omitted. */
  defaultClassify: DefaultClassifierFacts | null;
  snapshot: (roots: readonly string[]) => Promise<ProcessSnapshot | null>;
  verify: Omit<VerifyContext, "root" | "pattern" | "snapshot" | "nowMs" | "owner" | "credentialNames" | "checkoutNames" | "keptInside">;
  owners: Omit<OwnerFacts, "nowMs">;
  hostFacts: { readAt: number; read: () => Promise<HostLiveness | null> };
  placement: PlacementFacts;
  trash: { tool: TrashTool; trusted: boolean | null } | null;
  git: string | undefined;
  pruneBinaries: PruneBinaries | undefined;
  pruneTimeoutMs: number;
}

/** A prune's bound: `bound` when it is a positive number, at most `TOOL_PRUNE_TIMEOUT_MS`; otherwise that bound. */
export function pruneBound(bound: number | undefined): number {
  return bound !== undefined && bound > 0 ? Math.min(bound, TOOL_PRUNE_TIMEOUT_MS) : TOOL_PRUNE_TIMEOUT_MS;
}

export function sameReasons(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((reason) => right.includes(reason));
}

export function emptySummary(requestRef: string): CheckedRequestSummary {
  return { requestRef, outcome: "done", reason: null, removed: 0, partial: 0, bytesFreed: 0, pruned: 0, trashed: 0, bytesTrashed: 0, skipped: {}, left: 0 };
}

type BoundKey = "items" | "bytes" | "wallMs";
const BOUND_KEYS: readonly string[] = ["items", "bytes", "wallMs"];

function thrownReason(error: unknown): string {
  try {
    if (error instanceof Error && typeof error.message === "string") return error.message;
  } catch {
    // A message, or a prototype, that throws as it is read is said with the fixed reason.
  }
  return "it threw something that is not an Error with a message";
}

function ownBound(asked: Partial<Record<BoundKey, number>>, key: BoundKey): number | undefined {
  return Object.hasOwn(asked, key) ? asked[key] : undefined;
}

function readBoundsOf(name: "max" | "raise", value: unknown): { ok: true; asked: Partial<Record<BoundKey, number>> } | { ok: false; error: string } {
  const prototype: unknown = typeof value === "object" && value !== null && !Array.isArray(value) ? Object.getPrototypeOf(value) : undefined;
  if (prototype !== Object.prototype && prototype !== null) return { ok: false, error: `${name} must be a plain object of items, bytes and wallMs` };
  const asked = Object.create(null) as Partial<Record<BoundKey, number>>;
  for (const key of Reflect.ownKeys(value as object)) {
    if (typeof key !== "string" || !BOUND_KEYS.includes(key)) return { ok: false, error: `${name} names ${String(key)}, which is not items, bytes or wallMs` };
    const bound: unknown = (value as Record<string, unknown>)[key];
    if (bound === undefined) continue;
    if (!(typeof bound === "number" && Number.isFinite(bound) && bound >= 0)) return { ok: false, error: `the ${key} bound in ${name} must be a finite number of at least 0` };
    if (key === "items" && !Number.isSafeInteger(bound)) return { ok: false, error: `the items bound in ${name} must be a whole number of at least 0` };
    asked[key as BoundKey] = bound;
  }
  return { ok: true, asked };
}

function readBounds(name: "max" | "raise", value: unknown): { ok: true; asked: Partial<Record<BoundKey, number>> } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, asked: Object.create(null) as Partial<Record<BoundKey, number>> };
  try {
    return readBoundsOf(name, value);
  } catch (error) {
    return { ok: false, error: `${name} cannot be read: ${thrownReason(error)}` };
  }
}

/**
 * The bounds a run takes from `max` and `raise`, or why it may not take
 * them. Each bound is its raise when one is asked, else its default, and then
 * no more than its `max`; each is read once (`readBounds`). A raise needs a
 * person at a terminal: `interactive` is asked only when a raise names a
 * bound, and only `true` is one. A raise stays within `RECLAIM_RUN_CEILING`.
 * Nothing is clamped: a bound that may not be taken refuses the run.
 */
export function resolveRunBounds(
  max: RunBounds | undefined,
  raise: RunBounds | undefined,
  interactive: boolean | (() => boolean),
): { ok: true; bounds: EffectiveRunBounds } | { ok: false; error: string; aboveCeiling?: RunCeilingRefusal } {
  const tightened = readBounds("max", max);
  if (!tightened.ok) return tightened;
  const raising = readBounds("raise", raise);
  if (!raising.ok) return raising;
  if (Object.keys(raising.asked).length > 0 && (typeof interactive === "function" ? interactive() : interactive) !== true) {
    return { ok: false, error: "a run's bounds are raised only from a terminal a person is at" };
  }
  const keys = [
    ["items", RECLAIM_RUN_LIMITS.itemsMax, RECLAIM_RUN_CEILING.itemsMax],
    ["bytes", RECLAIM_RUN_LIMITS.bytesMax, RECLAIM_RUN_CEILING.bytesMax],
    ["wallMs", RECLAIM_RUN_LIMITS.wallMs, RECLAIM_RUN_CEILING.wallMs],
  ] as const;
  const bounds: EffectiveRunBounds = { items: 0, bytes: 0, wallMs: 0, raised: [] };
  for (const [key, standard, ceiling] of keys) {
    const raised = ownBound(raising.asked, key);
    if (raised !== undefined && raised > ceiling) {
      return { ok: false, error: `the ${key} bound may be raised to at most ${ceiling}, not ${raised}`, aboveCeiling: { bound: key, ceiling, asked: raised } };
    }
    const bound = Math.min(ownBound(tightened.asked, key) ?? Infinity, raised ?? standard);
    bounds[key] = bound;
    if (bound > standard) bounds.raised.push(key);
  }
  return { ok: true, bounds };
}

/** A dry run's audit: every write point stops first (`wouldAct`), so a line reaching it is a fault and stops the run. */
export function refusingAudit(path: string): AuditWriter {
  return {
    path,
    append() {
      throw new Error("a dry run reached an audit write");
    },
  };
}

/** A dry run's journal: read as a run reads it, and an entry or rewrite reaching it is a fault that stops the run. */
export function readOnlyJournal(journal: RemainderJournal): RemainderJournal {
  const refuse = () => {
    throw new Error("a dry run reached a journal write");
  };
  return { path: journal.path, read: () => journal.read(), inRoots: (location) => journal.inRoots(location), open: refuse, close: refuse, rewrite: refuse };
}
