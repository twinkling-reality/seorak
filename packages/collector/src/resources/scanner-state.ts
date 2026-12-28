import { RESOURCE_READ_LIMITS, type ResourceReason } from "@seorak/types";
import { groupFingerprint } from "./classifier.ts";
import type { CaseLookup } from "./case-folding.ts";
import { createGitAnswerCache, type GitAnswerCache } from "./git-evidence.ts";
import type { ResourceLocation } from "./model.ts";
import type { PlatformAdapter, ProcessRecord, ProcessSnapshot } from "./platform/types.ts";
import type { WalkState } from "./platform/walker.ts";
import type { PruneBinaries } from "./prune-tool.ts";
import { failClosedClassifier } from "./query.ts";
import type { HistorySessions } from "./sessions.ts";
import type { ResourceRecord, ResourceStore } from "./store.ts";
import type { DiscoveryContext } from "./tools/index.ts";

/** The wall budget of one pass. */
export const RESOURCE_PASS_BUDGET_MS = 2_000;
export const RESOURCE_POLL_MS = 10 * 60_000;
export const RESOURCE_POLL_FLOOR_MS = 2 * 60_000;
/** The longest a cycle's measuring holds back the next sweep. */
export const RESOURCE_MEASURE_PHASE_MAX_MS = 60 * 60_000;

/** Temp names turned into members per transaction; a pass stops between chunks when its time is up. */
export const TEMP_CHUNK = 2_000;
/**
 * Temp members sized per spawn of the platform's measure walk.
 */
export const MEMBER_MEASURE_BATCH = 512;
export const MEASURE_PAGE = 256;
export const MEASURE_BATCH = 32;
/** Path rows the classify phase reads at once; each is classified only while the pass has time. */
export const CLASSIFY_PAGE = 64;

/**
 * The process snapshot each store's latest processes phase took, kept in
 * memory only: the classify phase trusts it only within the same cycle and
 * for CLASSIFY_SNAPSHOT_MAX_AGE_MS.
 */
export const SNAPSHOTS = new WeakMap<ResourceStore, { cycleStartedAt: string; atMs: number; snapshot: ProcessSnapshot }>();

/**
 * How much older than a group step the cycle's snapshot may be and still give
 * that step's owner check its process table.
 */
export const OWNER_TABLE_MAX_AGE_MS = 5_000;
export const OTHER_TEMP_LABEL = "other temp entries";
export const OTHER_TEMP_REASONS: ResourceReason[] = ["owner_unknown"];
export const GIT_TIMEOUT_MS = 5_000;
export const LABEL_CHARACTERS = 160;
export const CLONE_IDS_KEPT = 64;
export const OWNERS_PAGE = 500;
/** How far back a birth may be matched to a heavy command run. */
export const CORRELATION_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** How far back `refreshLeaks` reads heavy command windows (30-day max leak window). */
export const LEAK_LOOKBACK_MS = Math.max(...RESOURCE_READ_LIMITS.leakRangeDays) * 24 * 60 * 60_000;

/** Git's answers kept between classifications, per ledger and in memory only (git-evidence.ts). */
const GIT_CACHES = new WeakMap<ResourceStore, GitAnswerCache>();

/** The git answer cache this ledger's classifications share, kept between passes and cycles. */
export function gitCacheFor(store: ResourceStore): GitAnswerCache {
  let cache = GIT_CACHES.get(store);
  if (cache === undefined) {
    cache = createGitAnswerCache();
    GIT_CACHES.set(store, cache);
  }
  return cache;
}

export function resourcesEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.SEORAK_RESOURCES === "1";
}

export function resourcesPollMs(env: NodeJS.ProcessEnv): number {
  const raw = env.SEORAK_RESOURCES_POLL_MS;
  const value = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isFinite(value)) return RESOURCE_POLL_MS;
  return Math.max(RESOURCE_POLL_FLOOR_MS, Math.floor(value));
}

/**
 * Whether a read of `source` has failed, asked after the reads it covers.
 */
export function readHasFailed(source: HistorySessions): boolean {
  return typeof source.readFailed !== "function" || source.readFailed();
}

export interface ScanPassInput {
  store: ResourceStore;
  adapter: PlatformAdapter;
  context: DiscoveryContext;
  /** Milliseconds since the epoch. */
  now?: () => number;
  budgetMs?: number;
  /** Opens the history's sessions for one step; null or absent means no session evidence. */
  sessions?: () => HistorySessions | null;
  /** False skips the process snapshot (and keeps the process rows), for a first supervised run. */
  processes?: boolean;
  /** Makes the case lookup each classify step uses (case-folding.ts); injectable for tests. */
  caseLookup?: () => CaseLookup;
  /** Reads the process table for a group step's owner check. */
  processTable?: (timeoutMs: number) => Promise<readonly ProcessRecord[] | null>;
  /** Ends the git of a classification that runs, and starts none once it has aborted. */
  signal?: AbortSignal | undefined;
  /** The places a tool's own prune looks for its binary (prune-tool.ts). */
  pruneBinaries?: PruneBinaries;
}

export interface ScanPassResult {
  /** A cycle finished in this pass. */
  cycleCompleted: boolean;
  /** Where the next pass starts. */
  phase: Phase;
  /** Rows written from discovery and the process snapshot in this pass. */
  discovered: number;
  /** Items sized in this pass, done or found unmeasurable. */
  measured: number;
  /** Rows marked gone in this pass. */
  gone: number;
  /** A walk was measured alone, its folders too big for an ordinary spawn: the pass ends after one. */
  measuredAlone: boolean;
  elapsedMs: number;
}

const PHASES = ["repos", "temp", "machine", "processes", "owners", "sweep", "measure", "classify", "finish"] as const;
export type Phase = (typeof PHASES)[number];

export interface CycleState {
  v: 1;
  startedAt: string;
  phase: Phase;
  repoAfter: string | null;
  skippedRepoIds: string[];
  /** Those of them that git was too old for. */
  oldGitRepoIds: string[];
  tempAfter: string | null;
  tempRead: boolean;
  measureStage: "rows" | "members";
  processesRead: boolean;
  portsRead: boolean;
  hosts: { live: string[] } | null;
  ownersAfter: string | null;
  classifyAfter: string | null;
  groupAfter: string | null;
  classifyStartedAt: string | null;
  classifyWalks: boolean;
}

/** A temp member's walk the budget cut short, resumed first. */
export interface MemberWalk {
  v: 1;
  root: string;
  name: string;
  inode: number;
  topMtimeMs: number;
  state: WalkState;
}

export interface MeasureState {
  v: 1;
  /** The last resource the measuring cursor passed. */
  after: string | null;
  /** A walk the budget cut short, resumed first. */
  walk: { resourceId: string; inode: number; topMtimeMs: number; state: WalkState } | null;
}

export function readMemberWalk(store: ResourceStore): MemberWalk | null {
  const value = store.readState("memberWalk") as Partial<MemberWalk> | null;
  if (
    value?.v !== 1 ||
    typeof value.root !== "string" ||
    typeof value.name !== "string" ||
    typeof value.inode !== "number" ||
    typeof value.topMtimeMs !== "number" ||
    value.state === undefined
  ) {
    return null;
  }
  return value as MemberWalk;
}

function isPhase(value: unknown): value is Phase {
  return typeof value === "string" && (PHASES as readonly string[]).includes(value);
}

export function readCycle(store: ResourceStore): CycleState | null {
  const value = store.readState("cycle") as Partial<CycleState> | null;
  if (value?.v !== 1 || !isPhase(value.phase) || typeof value.startedAt !== "string") return null;
  return {
    v: 1,
    startedAt: value.startedAt,
    phase: value.phase,
    repoAfter: typeof value.repoAfter === "string" ? value.repoAfter : null,
    skippedRepoIds: Array.isArray(value.skippedRepoIds) ? value.skippedRepoIds.filter((id) => typeof id === "string") : [],
    oldGitRepoIds: Array.isArray(value.oldGitRepoIds) ? value.oldGitRepoIds.filter((id) => typeof id === "string") : [],
    tempAfter: typeof value.tempAfter === "string" ? value.tempAfter : null,
    tempRead: value.tempRead === true,
    measureStage: value.measureStage === "members" ? "members" : "rows",
    processesRead: value.processesRead === true,
    portsRead: value.portsRead === true,
    hosts:
      value.hosts && Array.isArray(value.hosts.live)
        ? { live: value.hosts.live.filter((id) => typeof id === "string") }
        : null,
    ownersAfter: typeof value.ownersAfter === "string" ? value.ownersAfter : null,
    classifyAfter: typeof value.classifyAfter === "string" ? value.classifyAfter : null,
    groupAfter: typeof value.groupAfter === "string" ? value.groupAfter : null,
    classifyStartedAt: typeof value.classifyStartedAt === "string" ? value.classifyStartedAt : null,
    classifyWalks: value.classifyWalks !== false,
  };
}

export function newCycle(nowMs: number): CycleState {
  return {
    v: 1,
    startedAt: iso(nowMs),
    phase: "repos",
    repoAfter: null,
    skippedRepoIds: [],
    oldGitRepoIds: [],
    tempAfter: null,
    tempRead: false,
    measureStage: "rows",
    processesRead: false,
    portsRead: false,
    hosts: null,
    ownersAfter: null,
    classifyAfter: null,
    groupAfter: null,
    classifyStartedAt: null,
    classifyWalks: true,
  };
}

export function readMeasure(store: ResourceStore): MeasureState {
  const value = store.readState("measure") as Partial<MeasureState> | null;
  if (value?.v !== 1) return { v: 1, after: null, walk: null };
  const walk = value.walk;
  return {
    v: 1,
    after: typeof value.after === "string" ? value.after : null,
    walk:
      walk && typeof walk.resourceId === "string" && typeof walk.inode === "number" && typeof walk.topMtimeMs === "number"
        ? walk
        : null,
  };
}

export const iso = (ms: number) => new Date(ms).toISOString();

export function labelOf(text: string): string {
  return text.slice(0, LABEL_CHARACTERS);
}

export function emptyBytes(): ResourceRecord["bytes"] {
  return { apparent: null, private: null, basis: null, measuredAt: null, topMtimeMs: null };
}

/** A new row's owner until attribution (decision 3) knows better. */
export function ownerFor(ruleId: string | null): ResourceRecord["owner"] {
  return { sessionId: null, agent: null, attribution: ruleId === null ? "none" : "pattern", state: "unknown", command: null };
}

export function freshClassification(record: ResourceRecord, nowMs: number): Pick<ResourceRecord, "classification" | "fix" | "prevent"> {
  const verdict = failClosedClassifier(record, new Date(nowMs));
  return {
    classification: {
      state: verdict.state,
      reasons: verdict.reasons,
      checkedAt: verdict.checkedAt,
      fingerprint: verdict.fingerprint,
    },
    fix: verdict.fix,
    prevent: verdict.prevent,
  };
}

export function sameOwner(a: ResourceRecord["owner"], b: ResourceRecord["owner"]): boolean {
  return a.sessionId === b.sessionId && a.agent === b.agent && a.attribution === b.attribution && a.state === b.state && a.command === b.command;
}

/** A JSON value with every object's keys sorted, so two writings of the same facts read the same. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );
}

/**
 * Write back a row a step changed. When its owner, facts, measured size, or
 * newest change moved (to or from unknown included), its stored
 * classification no longer rests on what it was checked against, so it is
 * stored fail closed (`needs_review`, `unverified`) until the classify phase
 * checks it again: a stale `safe` never stands.
 */
export function upsertChanged(store: ResourceStore, before: ResourceRecord, next: ResourceRecord, nowMs: number): void {
  const changed =
    !sameOwner(before.owner, next.owner) ||
    canonical(before.facts) !== canonical(next.facts) ||
    before.bytes.private !== next.bytes.private ||
    before.bytes.apparent !== next.bytes.apparent ||
    before.lastActivityAt !== next.lastActivityAt;
  store.upsertResource(changed ? { ...next, ...freshClassification(next, nowMs) } : next);
}

export function presentIds(
  store: ResourceStore,
  locationType: "path" | "group" | "process" | "port",
): Array<{ id: string; repoId: string | null; lastSeenAt: string }> {
  const rows = store.db
    .prepare("SELECT resource_id, repo_id, last_seen_at FROM resource WHERE gone_at IS NULL AND location_type = ?")
    .all(locationType) as Array<{ resource_id: string; repo_id: string | null; last_seen_at: string }>;
  return rows.map((row) => ({ id: row.resource_id, repoId: row.repo_id, lastSeenAt: row.last_seen_at }));
}

/** Worktree paths the ledger holds, by repository: where a process's working directory may sit. */
export function worktreePaths(store: ResourceStore): Map<string, string> {
  const rows = store.db
    .prepare("SELECT path, repo_id FROM resource WHERE gone_at IS NULL AND kind = 'worktree' AND repo_id IS NOT NULL")
    .all() as Array<{ path: string; repo_id: string }>;
  return new Map(rows.map((row) => [row.path, row.repo_id]));
}

/** Present path rows by location, for finding the row a file sits in. */
export function presentPaths(store: ResourceStore): Map<string, string> {
  const rows = store.db
    .prepare("SELECT resource_id, path FROM resource WHERE gone_at IS NULL AND location_type = 'path'")
    .all() as Array<{ resource_id: string; path: string }>;
  return new Map(rows.map((row) => [row.path, row.resource_id]));
}

/** A matched group no count stands behind: `needs_review` with `unverified`, nothing offered. */
export function unverifiedGroup(record: ResourceRecord, nowMs: number): Pick<ResourceRecord, "classification" | "fix" | "prevent"> {
  const location = record.location as Extract<ResourceLocation, { type: "group" }>;
  const reasons: ResourceReason[] = ["unverified"];
  return {
    classification: {
      state: "needs_review",
      reasons,
      checkedAt: iso(nowMs),
      fingerprint: groupFingerprint({ ruleId: record.ruleId, root: location.root, pattern: location.pattern, state: "needs_review", reasons }),
    },
    fix: null,
    prevent: null,
  };
}

/**
 * Bring every present group row up to date with its members: counts, the
 * floor of their measured sizes, earliest birth, newest content.
 */
export function rollUpGroups(store: ResourceStore, adapter: PlatformAdapter, nowMs: number): number {
  const totals = new Map(store.tempGroupTotals().map((group) => [group.groupId, group]));
  let gone = 0;
  for (const { id } of presentIds(store, "group")) {
    const record = store.getResource(id);
    if (record === null) continue;
    const group = totals.get(id);
    if (group === undefined) {
      gone += store.markGone([id], iso(nowMs));
      continue;
    }
    const measured = group.measuredMembers > 0;
    const was = record.group;
    const counted = was !== null && was.eligible !== null && was.eligibleBytes !== null;
    const holds =
      counted &&
      was.eligible! <= group.measuredMembers &&
      (was.eligible === 0 || (group.privateBytes !== null && was.eligibleBytes! <= group.privateBytes));
    store.upsertResource({
      ...record,
      ...(counted && !holds ? unverifiedGroup(record, nowMs) : {}),
      group: {
        members: group.members,
        measuredMembers: group.measuredMembers,
        eligible: holds ? was.eligible : null,
        eligibleBytes: holds ? was.eligibleBytes : null,
      },
      bytes: {
        apparent: measured ? group.apparentBytes : null,
        private: measured ? group.privateBytes : null,
        basis: measured ? adapter.bytesBasis : null,
        measuredAt: group.measuredMs === null ? null : iso(group.measuredMs),
        topMtimeMs: null,
      },
      bornAt: group.bornMs === null ? null : iso(group.bornMs),
      lastActivityAt: group.newestMs === null ? record.lastActivityAt : iso(group.newestMs),
    });
  }
  return gone;
}
