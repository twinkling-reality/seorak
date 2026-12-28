import type { DatabaseSync } from "node:sqlite";
import type {
  LeakConfidence,
  LeakStatus,
  ResourceAttribution,
  ResourceFixAction,
  ResourceKind,
  ResourceLayer,
  ResourceOwnerState,
  ResourcePreventAction,
  ResourceReason,
  ResourceScope,
  ResourceState,
  ResourceTool,
} from "@seorak/types";
import type { ResourceBytesBasis, ResourceLocation } from "./model.ts";

/** Bump only with an in-place upgrade for every older version in `UPGRADES`. */
export const RESOURCE_STORE_SCHEMA_VERSION = 6;

/** One resource as the ledger holds it. Local only. */
export interface ResourceRecord {
  resourceId: string;
  kind: ResourceKind;
  tool: ResourceTool;
  scope: ResourceScope;
  repoId: string | null;
  repoLabel: string | null;
  location: ResourceLocation;
  /** The adapter's declared root the path sits under. */
  root: string | null;
  device: number | null;
  inode: number | null;
  label: string;
  layer: ResourceLayer | null;
  /** The catalog rule that matched, if any. */
  ruleId: string | null;
  /** Temp prefix or tool-relative pattern, for leak grouping. */
  pattern: string | null;
  owner: {
    sessionId: string | null;
    agent: string | null;
    attribution: ResourceAttribution;
    state: ResourceOwnerState;
    /** Command descriptor for `correlated` attribution. */
    command: string | null;
  };
  bytes: {
    apparent: number | null;
    private: number | null;
    basis: ResourceBytesBasis | null;
    measuredAt: string | null;
    /** Top-level modification time when last measured, to decide re-measuring. */
    topMtimeMs: number | null;
  };
  /** Items sharing blocks are sized and classified as one group. */
  cloneGroup: string | null;
  /**
   * A temp group's member counts, and how many of them were eligible, with the
   * bytes those hold, when the row was last classified (decision 4, group
   * rows); the last two are null while that is not established. Null for
   * every other row.
   */
  group: { members: number; measuredMembers: number; eligible: number | null; eligibleBytes: number | null } | null;
  firstSeenAt: string;
  bornAt: string | null;
  lastActivityAt: string | null;
  lastSeenAt: string;
  goneAt: string | null;
  classification: {
    state: ResourceState;
    reasons: ResourceReason[];
    checkedAt: string;
    fingerprint: string;
  };
  fix: ResourceFixAction | null;
  prevent: ResourcePreventAction | null;
  /** What the classification rested on (HEAD, upstream, lockfile present...). Local only. */
  facts: Record<string, unknown>;
}

/** Sizes are re-read at least this often. */
export const RESOURCE_REMEASURE_MS = 24 * 60 * 60_000;

/**
 * Whether a path item's stored size is due for re-measuring, by the one rule
 * the scanner sizes by (scanner.ts `dueStat`) and the reclaim runner trusts a
 * ledger size by (actions/runner.ts): never sized, flagged by the classify
 * phase, sized at another top-level time or inode than `seen` (an lstat of
 * the item now), sized `RESOURCE_REMEASURE_MS` or more before `nowMs`, or
 * sized at a time after `nowMs`, as a clock set back after running ahead
 * leaves it (its true age is unknown). Pure: the caller takes the lstat.
 */
export function sizeDue(record: ResourceRecord, seen: { ino: number; topMtimeMs: number }, nowMs: number): boolean {
  const measuredAt = record.bytes.measuredAt === null ? Number.NaN : Date.parse(record.bytes.measuredAt);
  return (
    !Number.isFinite(measuredAt) ||
    measuredAt > nowMs ||
    record.facts.remeasure === true ||
    record.bytes.topMtimeMs !== seen.topMtimeMs ||
    record.inode !== seen.ino ||
    nowMs - measuredAt >= RESOURCE_REMEASURE_MS
  );
}

/** Source and `.git` of one project, measured and never a resource. */
export interface BedrockRecord {
  repoId: string;
  repoLabel: string;
  privateBytes: number | null;
  measuredAt: string;
}

/** One leak finding over one window, as the ledger holds it. */
export interface LeakRecord {
  leakId: string;
  windowDays: number;
  pattern: string;
  kind: ResourceKind;
  tool: ResourceTool;
  repoId: string | null;
  repoLabel: string | null;
  command: string | null;
  sessionIds: string[];
  confidence: LeakConfidence;
  bornPerDay: number;
  bytesPerDay: number | null;
  survivalRate: number;
  firstSeenAt: string;
  lastBornAt: string;
  status: LeakStatus;
  fix: { pullRequestUrl: string | null; startedAt: string } | null;
  fingerprint: string;
  computedAt: string;
}

/**
 * What a measure walk found in a temp member, kept as bits. Every bit but the
 * first two says nothing when `unreadable` or `dataless` is set, or the member
 * is unsized: the walk did not list every folder, so a clear bit there is
 * unknown, not no.
 */
export const TEMP_MEMBER_FLAGS = {
  /** A folder inside could not be read, so the size is a floor. */
  unreadable: 1,
  /** It holds dataless (cloud-synced, not downloaded) files or folders. */
  dataless: 2,
  /** It holds hard links shared with files outside it. */
  sharedHardLinks: 4,
  /** It holds a `.git` entry or a bare repository, at any depth. */
  checkoutInside: 8,
  /** It holds an entry whose name is in the credential catalog. */
  credentialNames: 16,
  /** It holds a socket, FIFO, device, or another entry that is no file, folder or link. */
  specialInside: 32,
  /** Its walk listed more entries than one removal may visit (TEMP_MEMBER_ENTRIES_MAX). */
  tooLarge: 64,
  /** It is a folder others may write, or this user's walk found a folder inside that another user owns or others may write. */
  notPrivate: 128,
  /** Its walk could not read the status change time, owner or mode of an entry, so its newest change or the bit above may be short. */
  factsUnknown: 256,
} as const;

/** Every TEMP_MEMBER_FLAGS bit together: the most a stored `flags` may hold. */
export const TEMP_MEMBER_FLAGS_ALL = Object.values(TEMP_MEMBER_FLAGS).reduce((all, bit) => all | bit, 0);

/**
 * The most entries one member may hold below its top and still be removed:
 * the runner's member walk refuses one holding more (`too_large`). Equal to
 * `MEMBER_WALK_LIMITS.entriesMax` in the action runner, which the collector's
 * resource modules do not import; a test holds the two equal.
 */
export const TEMP_MEMBER_ENTRIES_MAX = 100_000;

/** One top-level temp entry as one listing saw it. */
export interface TempMemberSighting {
  /** One path component, never a path. */
  name: string;
  /** The group row it belongs to. */
  groupId: string;
  /** Whether that group is the temp root's other entries (no pattern matched). */
  other: boolean;
  inode: number;
  bornMs: number | null;
  topMtimeMs: number;
}

/** A temp member as the ledger holds it. Local only. */
export interface TempMember {
  root: string;
  name: string;
  groupId: string;
  inode: number;
  bornMs: number | null;
  firstSeenMs: number;
  /** When a listing last saw it. */
  seenMs: number;
  goneMs: number | null;
  topMtimeMs: number;
  /** Null: due for sizing (never sized, or its top level changed since). */
  measuredMs: number | null;
  privateBytes: number | null;
  apparentBytes: number | null;
  newestMs: number | null;
  flags: number;
}

export interface TempMemberMeasure {
  privateBytes: number | null;
  apparentBytes: number | null;
  newestMs: number | null;
  flags: number;
}

/** A group's present members, summed. Bytes are floors over the measured ones. */
export interface TempGroupTotals {
  groupId: string;
  members: number;
  measuredMembers: number;
  /** Null only when no member is measured. */
  privateBytes: number | null;
  apparentBytes: number | null;
  measuredMs: number | null;
  bornMs: number | null;
  newestMs: number | null;
}

/** What one count of a group's eligible members is taken against. */
export interface TempEligibilityQuery {
  /** A member's birth, newest content and own last change must each be before this. */
  quietBeforeMs: number;
  /** The TEMP_MEMBER_FLAGS bits that disqualify a member. */
  flagMask: number;
  /** Names of members a process is inside. */
  inUse: readonly string[];
  /** Names of members set aside for any other reason (kept, or holding a protected place). */
  setAside: readonly string[];
  /** Names of members a live session owns, as the runner's owner check answers (`owner_live`). */
  ownerLive: readonly string[];
  /** Names of members whose owner the runner's owner check cannot rule out (`in_use_unknown`). */
  ownerUnknown: readonly string[];
}

/**
 * One group's present members against a query. A member counts only when it
 * was measured whole since its top level last changed (`measured_ms` and
 * `bytes_private` both set) with none of the masked flags.
 */
export interface TempEligibility {
  /** Whole, quiet, with a known birth and newest content, and not named in any list. */
  eligible: number;
  /** What the eligible members hold. */
  eligibleBytes: number;
  /** Whole and not set aside, with every time known, and inside the quiet window. */
  recent: number;
  /** Would be eligible but for a process inside, or a session the runner's owner check finds live. */
  inUse: number;
}

export interface ResourceStore {
  readonly path: string;
  readonly readOnly: boolean;
  /** For the query module in this folder. */
  readonly db: DatabaseSync;
  transaction<T>(work: () => T): T;
  upsertResource(record: ResourceRecord): void;
  getResource(resourceId: string): ResourceRecord | null;
  /** Stamp `goneAt` on present rows; returns how many changed. Rows are kept for leak survival. */
  markGone(resourceIds: readonly string[], at: string): number;
  readState(key: string): unknown;
  writeState(key: string, value: unknown, at: string): void;
  writeBedrock(record: BedrockRecord): void;
  readBedrock(repoId: string): BedrockRecord | null;
  listBedrock(): BedrockRecord[];
  upsertLeak(record: LeakRecord): void;
  listLeakRecords(windowDays: number): LeakRecord[];
  recordTempMembers(root: string, members: readonly TempMemberSighting[], seenMs: number): void;
  sweepTempMembers(sinceMs: number, goneMs: number): number;
  markTempMemberGone(root: string, name: string, goneMs: number): void;
  dueTempMembers(limit: number): TempMember[];
  storeTempMemberMeasure(root: string, name: string, measure: TempMemberMeasure | null, measuredMs: number): void;
  tempGroupTotals(): TempGroupTotals[];
  listTempMembers(groupId: string, page: { after?: string | null; limit: number }): TempMember[];
  tempGroupEligibility(groupId: string, query: TempEligibilityQuery): TempEligibility;
  close(): void;
}

export type OpenResourceStoreResult =
  | { ok: true; store: ResourceStore; movedAside: string | null }
  | { ok: false; reason: string };
