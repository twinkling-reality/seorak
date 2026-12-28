/**
 * The classifier (ADR 011 decision 4). Pure: it decides `safe`,
 * `needs_review`, or `protected` from a stored record and the evidence the
 * scanner gathered for it, and does no IO of its own.
 *
 * - `protected` wins: a protected row says every protected reason and offers
 *   nothing.
 * - `safe` needs positive evidence for its one reason and no `needs_review`
 *   reason at all. What each proof rests on is data, `SAFE_PROOFS`: every
 *   evidence field it names must have been read, a decision reads no field
 *   outside it and `CONSULTED_EVIDENCE` (`classifyTraced` records each read),
 *   and a proof that comes from the catalog needs an entry naming the row's
 *   own pattern, whose last segment its name matches.
 * - Every check that could not run (null evidence, an unmeasured size, a rule
 *   the catalog does not ship, a path that does not resolve plainly) adds
 *   `unverified`: never `safe`.
 * - With no proof and nothing else to say: `owner_unknown` when Seorak cannot
 *   name who made it, `not_reproducible` for dependencies, which the ADR
 *   defines it for, and `unverified` for anything else.
 * - A row is offered only a fix or a Prevent the runner and the plane carry
 *   out (offers.ts): no `clean` under a catalog entry whose preconditions the
 *   runner does not check, no `trash` off darwin, over a synced item or
 *   credentials, or on agent data whose sessions cannot be asked about, no
 *   `remove_worktree` or `clear_lock` off darwin, no `remove_worktree` over a
 *   synced worktree (and never the Trash in its place), no fix at all while
 *   the row's stored owner is live (ADR 011's lifecycle rule; the runner
 *   refuses every request on it then), and no Prevent while none is built.
 *   The state and reasons stand either way.
 *
 * Processes, ports, and MCP servers are never offered `stop` here, whatever
 * their location: the checks 8a needs first (no supervisor restarts it, idle
 * for an hour) are not built, so those rows carry `unverified`.
 *
 * The fingerprint is a hash of what the decision rested on. It is stored
 * locally only; any served copy goes through the planes' keyed helper.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import {
  RESOURCE_REASONS,
  type ResourceFixAction,
  type ResourceKind,
  type ResourceNeedsReviewReason,
  type ResourcePreventAction,
  type ResourceProtectedReason,
  type ResourceReason,
  type ResourceSafeReason,
  type ResourceState,
} from "@seorak/types";
import {
  enabledRules,
  expandBraces,
  hasLiteralPrefix,
  LEARNED_PATTERN_LITERAL_PREFIX,
  SEED_CATALOG,
  segmentMatcher,
  TEMP_NEVER,
  type CatalogEntry,
  type CatalogPrecondition,
  type CatalogPrune,
  type CatalogRule,
} from "./catalog.ts";
import { locationKey } from "./ids.ts";
import { placeWithin, samePlace, type CaseLookup } from "./case-folding.ts";
import { BUILT_PREVENT_ACTIONS, LIFECYCLE_QUIET_MS, cleanOffered, clearLockOffered, ownerHoldsFixes, removeWorktreeOffered, trashOffered } from "./offers.ts";
import { protectedPathReasons, type ProtectionContext } from "./protection.ts";
import { TEMP_MEMBER_FLAGS, type ResourceRecord } from "./store.ts";

/** What the runner compares against the request it holds. */
export interface ResourceClassificationNow {
  state: ResourceState;
  reasons: ResourceReason[];
  fingerprint: string;
  checkedAt: string;
  fix: ResourceFixAction | null;
  prevent: ResourcePreventAction | null;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** How long after an owned item's session ended it waits (decision 3, the lifecycle rule). */
export const LIFECYCLE_GRACE_MS: Readonly<Partial<Record<ResourceKind, number>>> = {
  temp_dir: HOUR_MS,
  build_output: HOUR_MS,
  process: HOUR_MS,
  worktree: DAY_MS,
  dependencies: DAY_MS,
  agent_data: DAY_MS,
};

/** How long nothing inside an unowned item must have changed: held in offers.ts, whose `clean` check reads it too. */
export { LIFECYCLE_QUIET_MS };

/** Kinds the lifecycle rule always covers; a catalog entry can add it for others. */
const LIFECYCLE_KINDS: ReadonlySet<ResourceKind> = new Set(["worktree", "dependencies", "build_output", "temp_dir", "agent_data"]);

/**
 * Dependency tools whose manifest alone restores them. Every other tool,
 * including one added later, needs its lockfile: a manifest resolves anew.
 */
export const MANIFEST_RESTORE_TOOLS: ReadonlySet<string> = new Set(["uv", "poetry", "pip", "pipenv"]);

/** Loads, not folders: never offered anything here, whatever their location says. */
const LOAD_KINDS: ReadonlySet<ResourceKind> = new Set(["process", "port", "mcp_server"]);

const OWNED: ReadonlySet<string> = new Set(["recorded", "declared", "lineage"]);

export interface ClassifierContext extends ProtectionContext {
  /** The rule catalog; the seed catalog unless a test passes another. */
  catalog?: readonly CatalogRule[];
  /**
   * Every `$TMP` name pattern discovery matched under the temp rule: the seed
   * list, learned prefixes, and `<label>-*` for each registered repository.
   * Absent, the temp rule names its seed list only.
   */
  tempPatterns?: readonly string[];
  /**
   * Whether the volume holding a path folds case (case-folding.ts), asked only
   * where two spellings are taken for one place; unknown compares exactly.
   */
  foldsCase: CaseLookup;
  /**
   * Whether a binary Seorak trusts is at one of a tool prune's places
   * (prune-tool.ts `pruneResolver`), asked only for a safe row whose entry
   * prunes through its tool. Absent, nothing is found, so no such clean is
   * offered.
   */
  pruneResolves?: (prune: CatalogPrune) => boolean;
}

/** What git says about a worktree. Null as a whole when git could not answer. */
export interface GitEvidence {
  /**
   * `.git` points at a repository that is gone, or the repository cannot be
   * read. Nothing sets it now: a `.git` file is never read, and git cannot
   * name the dirs of a worktree whose repository is gone, so that worktree's
   * evidence is null (`unverified`) instead.
   */
  broken: boolean;
  head: string | null;
  upstream: string | null;
  /** Any remote is configured. */
  hasRemote: boolean;
  /**
   * The commit status reported as HEAD is the default branch or merged into
   * it; null when no default branch is known, or status reported no commit.
   */
  merged: boolean | null;
  /** Every commit the one status reported as HEAD reaches is on some remote; null when status reported no commit (an unborn branch). */
  pushed: boolean | null;
  /** Uncommitted changes, or untracked files git does not ignore. */
  dirty: boolean;
  /** A digest of the status, so a changed status changes the fingerprint. */
  statusDigest: string;
  /** Git lock files older than a day with no git process running; null when no process snapshot could say. */
  staleLocks: number | null;
  /** A linked worktree or checkout of a registered repository, so its commits have another home. */
  linkedToRegistered: boolean;
  /** `.git` is a file: a linked worktree, not the checkout that holds its repository. */
  linked: boolean;
  /** `git worktree lock` was run on it; false for a checkout; null when that could not be read. */
  locked: boolean | null;
}

/**
 * Everything a decision may rest on. Null means the check could not run; the
 * classifier consults only the checks that matter for the row, and each null
 * it consults makes the row `unverified`.
 */
export interface ClassifierEvidence {
  /** The path's real spelling (path rows). */
  realPath: string | null;
  stat: { uid: number; socket: boolean } | null;
  /** Under its declared root, on the root's volume, and not a mount point. */
  placement: { underRoot: boolean; sameDevice: boolean; mountPoint: boolean } | null;
  /** On the developer's keep list. */
  keep: boolean | null;
  /** A process has its working directory, program, or an open file inside. */
  processInside: boolean | null;
  /** The app a catalog entry names is running. */
  appRunning: boolean | null;
  /** Files inside whose names match the credential catalog. */
  credentialFiles: number | null;
  /** Removal would propagate through a sync service. */
  synced: boolean | null;
  /** When the owning session ended, if it did and the history says when. */
  ownerEndedAtMs: number | null;
  git: GitEvidence | null;
  /**
   * A `.git` file or folder inside the item at any depth the walk reached,
   * other than a worktree row's own at its top: a checkout someone may be
   * working in. Null when no complete walk said.
   */
  checkoutInside: boolean | null;
  /** A dependency folder's restore source, and whether git tracks it. */
  restore: { source: "lockfile" | "manifest" | null; tracked: boolean } | null;
  /** A build or dependency folder: git ignores it, and whether it holds a tracked file. */
  build: { ignored: boolean; trackedInside: boolean } | null;
  /** The file a catalog entry needs beside the item exists. */
  siblingExists: boolean | null;
  /** This version is the one the launcher or manifest points at, or the newest. */
  currentVersion: boolean | null;
  /** The app has restarted since the staged update was written. */
  appRestartedSinceStaged: boolean | null;
}

export type EvidenceField = keyof ClassifierEvidence;

/** What every path row's safety rests on, whatever its proof. */
const PATH_EVIDENCE: readonly EvidenceField[] = ["realPath", "stat", "placement", "keep", "processInside", "synced", "checkoutInside"];

export interface SafeProof {
  /** The kind the proof is for. */
  kind: ResourceKind;
  /** Evidence that must have been read, not null, before the proof may say `safe`. */
  evidence: readonly EvidenceField[];
  /** A catalog entry naming the row's own pattern must offer this reason. */
  rule: boolean;
}

/**
 * What each safe reason rests on. The classifier refuses `safe` while any
 * field named here is null, and the tests null every evidence field of every
 * safe fixture: a named field must remove `safe`, and any other must change
 * nothing, so a proof that starts consulting a field must name it here.
 * Dependencies skip the credential count: packages and virtual environments
 * ship fixture keys and `cacert.pem`, and their contents restore from the
 * lockfile.
 */
export const SAFE_PROOFS: Readonly<Record<ResourceSafeReason, SafeProof>> = {
  restores_from_lockfile: { kind: "dependencies", evidence: [...PATH_EVIDENCE, "restore", "build"], rule: false },
  rebuilds_from_source: { kind: "build_output", evidence: [...PATH_EVIDENCE, "credentialFiles", "build"], rule: false },
  refetches_from_registry: { kind: "cache", evidence: [...PATH_EVIDENCE, "credentialFiles"], rule: true },
  superseded_version: { kind: "cache", evidence: [...PATH_EVIDENCE, "credentialFiles"], rule: true },
  unreferenced_temp: { kind: "temp_dir", evidence: [...PATH_EVIDENCE, "credentialFiles"], rule: true },
  recreatable_worktree: { kind: "worktree", evidence: [...PATH_EVIDENCE, "credentialFiles", "git"], rule: false },
};

/** The evidence each catalog precondition reads, on top of its proof's own. */
export const PRECONDITION_EVIDENCE: Readonly<Record<CatalogPrecondition["check"], readonly EvidenceField[]>> = {
  lifecycle: [],
  not_socket: ["stat"],
  name_not: [],
  no_process_inside: ["processInside"],
  app_not_running: ["appRunning"],
  ignored_by_git: ["build"],
  sibling_exists: ["siblingExists"],
  files_older_than: [],
  not_active_version: ["currentVersion"],
  app_restarted_since_staged: ["appRestartedSinceStaged"],
  tool_prune_only: [],
};

/**
 * Evidence a decision reads only when the record says it applies, so no proof
 * names it; where it applies, null is `unverified` like any other field:
 * - `ownerEndedAtMs`: read for an owned item whose owner ended or was
 *   archived, because the lifecycle rule counts its grace period from that
 *   end. With no end on record the grace period cannot be counted.
 */
export const CONSULTED_EVIDENCE: readonly EvidenceField[] = ["ownerEndedAtMs"];

/** Every evidence field a `safe` with this reason needs, under this catalog entry. */
export function requiredEvidence(reason: ResourceSafeReason, entry: CatalogEntry | null): ReadonlySet<EvidenceField> {
  const fields = new Set<EvidenceField>(SAFE_PROOFS[reason].evidence);
  for (const precondition of entry?.preconditions ?? []) for (const field of PRECONDITION_EVIDENCE[precondition.check]) fields.add(field);
  return fields;
}

/** Private bytes in quarter-octave buckets, so a little growth keeps an approval valid. */
function bytesBucket(bytes: number | null): number | null {
  return bytes === null ? null : Math.floor(Math.log2(bytes + 1) * 4);
}

const GROUP_FINGERPRINT_DOMAIN = "seorak.resource-group.v1";

/** What a temp group's decision rests on (decision 4, group rows). */
export interface GroupFingerprintInput {
  ruleId: string | null;
  /** The temp root the group's members sit in. */
  root: string;
  /** The catalog pattern; null for the root's other entries. */
  pattern: string | null;
  state: ResourceState;
  reasons: readonly ResourceReason[];
}

/**
 * A group's fingerprint: the rule, pattern, temp root, state, and reasons.
 * Members and bytes stay out of it, so a birth a minute never voids an
 * approval; the runner re-verifies each member it acts on instead (8c).
 */
export function groupFingerprint(input: GroupFingerprintInput): string {
  return createHash("sha256")
    .update(`${GROUP_FINGERPRINT_DOMAIN}\0`)
    .update(JSON.stringify([input.ruleId, input.pattern, input.root, input.state, [...input.reasons].sort()]))
    .digest("hex");
}

/**
 * What a member's walk, or its own lstat, can have found that keeps it from
 * being eligible, each a refusal of the runner's member check (8c): a folder
 * it could not list (unreadable, on another volume, or dataless), so what it
 * holds is not known; a checkout inside, by a `.git` name in any case or a
 * bare repository's shape; a name in the credential catalog inside, which the
 * runner always skips; a socket, FIFO or device inside; more entries than one
 * removal may visit; a member folder others may write, or a folder inside
 * that another user owns or others may write; and an entry whose status
 * change time, owner or mode the walk could not read. Every adapter's walk
 * tests names against the catalog, and a walk that could not count them also
 * could not list a folder. Hard links shared with files outside do not
 * disqualify: the bytes counted are private bytes, and the runner does not
 * refuse shared links. Quiet is taken from the newest of each entry's mtime
 * and ctime, as the runner takes it.
 *
 * A member the runner's owner check refuses is not counted either. The count
 * calls that check itself (`ownerVerdict` in actions/owner.ts), as the runner
 * calls it for a group member, so the two are equal by construction: from
 * the names and transcript times in `~/.claude/projects`, the session
 * history, and the hosts it records for the processes running, all read once
 * a step at the count's clock (evidence.ts, scanner.ts). The processes are
 * the cycle's snapshot while it is at most 5 s older than the step, and
 * otherwise the process table read again as the runner reads it
 * (OWNER_TABLE_MAX_AGE_MS); a table that cannot be read holds every member
 * back. A member a live session owns is in use; one whose owner the check
 * cannot rule out is held back with no reason of its own (re-check of
 * 344c033c, B1; audit of B1, S3).
 *
 * What the count still cannot see, the runner refuses at run time for each
 * member it acts on: a member whose walk takes longer than the runner's wall
 * time bound, whatever changed since the member's last walk or the step's
 * read, and a process that started after the cycle's snapshot with its
 * working directory, executable or an open file in a member. The count's
 * process marks come from that snapshot, up to CLASSIFY_SNAPSHOT_MAX_AGE_MS
 * old, while the runner reads its own (A1p in the audit of B1, a known gap).
 */
export const GROUP_MEMBER_DISQUALIFIERS =
  TEMP_MEMBER_FLAGS.unreadable |
  TEMP_MEMBER_FLAGS.dataless |
  TEMP_MEMBER_FLAGS.checkoutInside |
  TEMP_MEMBER_FLAGS.credentialNames |
  TEMP_MEMBER_FLAGS.specialInside |
  TEMP_MEMBER_FLAGS.tooLarge |
  TEMP_MEMBER_FLAGS.notPrivate |
  TEMP_MEMBER_FLAGS.factsUnknown;

/** A matched group's members, counted against the eligibility rule at one moment. */
export interface GroupTally {
  /** Measured whole, nothing disqualifying inside (GROUP_MEMBER_DISQUALIFIERS), quiet, no process inside, not kept, no owner held. */
  eligible: number;
  /** The private bytes the eligible members hold. */
  eligibleBytes: number;
  /** Members only the quiet window holds back. */
  recent: number;
  /** Members only a process inside, or a session the runner's owner check finds live, holds back. */
  inUse: number;
}

/** What a matched temp group's decision reads (decision 4, group rows). */
export interface GroupEvidence {
  /** The temp root as it resolves; null when it could not be resolved. */
  rootReal: string | null;
  /** Whether the temp root is one the runner may act in (owner and mode, `trustedRootStat`); false when not known. */
  rootTrusted: boolean;
  /** Whether the keep list covers the temp root itself; null when the list could not be trusted. */
  keep: boolean | null;
  /** Whether the listing checked that every member is this user's; false when the user was not known. */
  ownerChecked: boolean;
  /** The count, taken against a process snapshot and the keep list; null without either, or when it could not be read. */
  tally: GroupTally | null;
}

/** A group row's classification, with how many members were eligible and the bytes those hold. */
export interface GroupClassification {
  result: ResourceClassificationNow;
  /** Null whenever the result is `unverified`, protected, or the other temp entries. */
  eligible: number | null;
  /** Null exactly when `eligible` is. */
  eligibleBytes: number | null;
}

/**
 * Classify a temp group row from its members, now (decision 4, group rows).
 * The other temp entries are always `needs_review` with `owner_unknown`. A
 * matched group is `safe` with `unreferenced_temp` when at least one member is
 * eligible, and `needs_review` otherwise: `recently_active` or `in_use` when
 * that is what holds every member back, `unverified` when nothing could be
 * established. It never offers a prevent, and offers `clean` only when safe:
 * with no eligible member a clean would remove nothing.
 */
export function classifyGroup(record: ResourceRecord, evidence: GroupEvidence, context: ClassifierContext, now: Date): GroupClassification {
  if (record.location.type !== "group") throw new Error("classifyGroup takes a group row");
  const { root, pattern } = record.location;
  const verdict = (
    state: ResourceState,
    reasons: ResourceReason[],
    fix: ResourceFixAction | null,
    counted: Pick<GroupTally, "eligible" | "eligibleBytes"> | null,
  ): GroupClassification => ({
    result: {
      state,
      reasons,
      fingerprint: groupFingerprint({ ruleId: record.ruleId, root, pattern, state, reasons }),
      checkedAt: now.toISOString(),
      fix,
      prevent: null,
    },
    eligible: counted === null ? null : counted.eligible,
    eligibleBytes: counted === null ? null : counted.eligibleBytes,
  });
  // Nothing names what made them.
  if (pattern === null) return verdict("needs_review", ["owner_unknown"], null, null);

  // The temp root itself, as written and as it resolves: a protected or kept root protects every member.
  const guarded = new Set<ResourceProtectedReason>();
  for (const spelling of [root, evidence.rootReal]) {
    if (spelling !== null) for (const reason of protectedPathReasons(spelling, context)) guarded.add(reason);
  }
  if (evidence.keep === true) guarded.add("keep_list");
  if (guarded.size > 0) return verdict("protected", ordered(guarded), null, null);

  const entry = catalogEntryFor(record, context);
  const tally = evidence.tally;
  if (
    record.kind !== "temp_dir" ||
    entry === null ||
    !entry.safeReasons.includes("unreferenced_temp") ||
    evidence.keep === null ||
    // A root that resolves elsewhere is not the folder that was listed.
    evidence.rootReal !== root ||
    // A root another user may swap folders in is one the runner never acts in.
    !evidence.rootTrusted ||
    !evidence.ownerChecked ||
    tally === null
  ) {
    return verdict("needs_review", ["unverified"], null, null);
  }
  const none = { eligible: 0, eligibleBytes: 0 };
  // A live owner holds every member, and the row is offered nothing (offers.ts).
  if (ownerHoldsFixes(record.owner)) return verdict("needs_review", ["in_use"], null, none);
  if (tally.eligible > 0) return verdict("safe", ["unreferenced_temp"], "clean", tally);
  const review = new Set<ResourceNeedsReviewReason>();
  if (tally.recent > 0) review.add("recently_active");
  if (tally.inUse > 0) review.add("in_use");
  // No member is known to be held back by the window, a process or a live owner: unsized, unreadable, of unknown
  // age, or an owner the runner's owner check cannot rule out.
  if (review.size === 0) return verdict("needs_review", ["unverified"], null, null);
  return verdict("needs_review", ordered(review), null, none);
}

/**
 * A hash of what the decision rested on: kind, real path, device and inode,
 * private bytes rounded to a bucket, newest change, and for a worktree its
 * HEAD, upstream, and status digest. Local only. Device, inode, size, and
 * newest change come from the record, so whoever acts on this fingerprint
 * refreshes the record from a fresh lstat and fresh git facts first.
 */
export function resourceFingerprint(record: ResourceRecord, evidence: ClassifierEvidence): string {
  const where = record.location.type === "path" ? evidence.realPath ?? record.location.path : locationKey(record.location);
  const newest = record.lastActivityAt === null ? null : Date.parse(record.lastActivityAt);
  const git = record.kind === "worktree" && evidence.git !== null ? [evidence.git.head, evidence.git.upstream, evidence.git.statusDigest] : null;
  const material = JSON.stringify([record.kind, where, record.device, record.inode, bytesBucket(record.bytes.private), newest, git]);
  return createHash("sha256").update(`seorak.resource-decision.v1\0${material}`).digest("hex");
}

/**
 * The catalog entry that names the row's own tool and pattern; null when its
 * rule is not shipped here or no entry names that pattern. Never a guess at
 * another entry of the same tool. It reads no case lookup, so the runner can
 * ask without one.
 */
export function catalogEntryFor(record: ResourceRecord, context: Pick<ClassifierContext, "platform" | "catalog" | "tempPatterns">): CatalogEntry | null {
  const pattern = record.pattern;
  if (record.ruleId === null || pattern === null) return null;
  // A path row's own name must match its pattern's last segment: a pattern carried by the wrong folder proves nothing.
  if (record.location.type === "path" && !namesItsPattern(basename(record.location.path), pattern)) return null;
  const rule = enabledRules(context.platform, context.catalog ?? SEED_CATALOG).find((candidate) => candidate.id === record.ruleId);
  if (rule === undefined || rule.kind !== record.kind) return null;
  // The temp rule's own roots are the built-in patterns. It also names what discovery learned and each registered
  // repository's label, given three letters or digits before the first wildcard.
  const learned =
    rule.kind === "temp_dir"
      ? (context.tempPatterns ?? []).filter((name) => hasLiteralPrefix(name, LEARNED_PATTERN_LITERAL_PREFIX)).map((name) => `$TMP/${name}`)
      : [];
  return rule.entries.find((entry) => entry.tool === record.tool && (entry.roots.includes(pattern) || learned.includes(pattern))) ?? null;
}

/** Whether `name` matches the last segment of any spelling of `pattern`. */
function namesItsPattern(name: string, pattern: string): boolean {
  return expandBraces(pattern).some((one) => segmentMatcher(one.slice(one.lastIndexOf("/") + 1))(name));
}


const REASON_ORDER = new Map<ResourceReason, number>(RESOURCE_REASONS.map((reason, i) => [reason, i]));
const ordered = <T extends ResourceReason>(reasons: Iterable<T>): T[] =>
  [...new Set(reasons)].sort((a, b) => REASON_ORDER.get(a)! - REASON_ORDER.get(b)!);

type Lifecycle = "open" | "recent" | "unknown";

/**
 * Decision 3's lifecycle rule, always measured from now against the newest
 * content: an owned item opens once its owner ended a grace period ago and
 * nothing inside is newer than the end or the grace period; anything else
 * once nothing inside changed for its quiet window.
 */
function lifecycle(record: ResourceRecord, evidence: ClassifierEvidence, nowMs: number): Lifecycle {
  const newest = record.lastActivityAt === null ? Number.NaN : Date.parse(record.lastActivityAt);
  if (!Number.isFinite(newest)) return "unknown";
  const owner = record.owner;
  const quietOpen = nowMs - newest >= (LIFECYCLE_QUIET_MS[record.kind] ?? DAY_MS);
  if (OWNED.has(owner.attribution) && (owner.state === "ended" || owner.state === "archived")) {
    const ended = evidence.ownerEndedAtMs;
    // Its grace period counts from an end no one recorded: it could have ended a minute ago.
    if (ended === null) return "unknown";
    // Written after its owner ended: something else used it, so it waits out the quiet window as an unowned item does.
    if (newest > ended) return quietOpen ? "open" : "recent";
    const grace = LIFECYCLE_GRACE_MS[record.kind] ?? HOUR_MS;
    return nowMs - ended >= grace && nowMs - newest >= grace ? "open" : "recent";
  }
  // Not owned: wait until nothing inside has changed.
  return quietOpen ? "open" : "recent";
}

/** Classify one row from its evidence, now. */
export function classify(
  record: ResourceRecord,
  evidence: ClassifierEvidence,
  context: ClassifierContext,
  now: Date,
): ResourceClassificationNow {
  return classifyTraced(record, evidence, context, now).result;
}

/**
 * Classify, and say which evidence fields the decision read. Every read goes
 * through one accessor, so a proof that starts consulting a field it does
 * not name in SAFE_PROOFS or CONSULTED_EVIDENCE shows up here.
 */
export function classifyTraced(
  record: ResourceRecord,
  evidence: ClassifierEvidence,
  context: ClassifierContext,
  now: Date,
): { result: ResourceClassificationNow; read: ReadonlySet<EvidenceField> } {
  const read = new Set<EvidenceField>();
  const traced = new Proxy(evidence, {
    get(target, key, receiver) {
      if (typeof key === "string" && Object.hasOwn(target, key)) read.add(key as EvidenceField);
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  return { result: decide(record, traced, context, now), read };
}

function decide(
  record: ResourceRecord,
  evidence: ClassifierEvidence,
  context: ClassifierContext,
  now: Date,
): ResourceClassificationNow {
  const nowMs = now.getTime();
  const fingerprint = resourceFingerprint(record, evidence);
  const verdict = (
    state: ResourceState,
    reasons: ResourceReason[],
    fix: ResourceFixAction | null,
    prevent: ResourcePreventAction | null,
  ): ResourceClassificationNow => ({ state, reasons, fingerprint, checkedAt: now.toISOString(), fix, prevent });

  const review = new Set<ResourceNeedsReviewReason>();
  const guarded = new Set<ResourceProtectedReason>();
  const check = <T>(value: T | null, apply: (value: T) => void) => {
    if (value === null) review.add("unverified");
    else apply(value);
  };

  check(evidence.keep, (kept) => kept && guarded.add("keep_list"));
  const live = record.owner.state === "live";
  if (live) review.add("in_use");

  if (LOAD_KINDS.has(record.kind) || record.location.type !== "path") {
    review.add("unverified");
    if (guarded.size > 0) return verdict("protected", ordered(guarded), null, null);
    return verdict("needs_review", ordered(review), null, null);
  }

  // Protection, on both the written and the real spelling.
  const path = record.location.path;
  // Spelled through `.` or `..`, it may not be where it reads: never safe.
  if (path.split("/").some((segment) => segment === "." || segment === "..")) review.add("unverified");
  for (const reason of protectedPathReasons(path, context)) guarded.add(reason);
  check(evidence.realPath, (real) => {
    for (const reason of protectedPathReasons(real, context)) guarded.add(reason);
    // Its real place is not where it was found: outside the row's root it is not Seorak's to touch. Two
    // spellings are one place in another case only where every volume involved is known to fold case.
    if (!samePlace(context.foldsCase, real, path)) {
      if (record.root !== null && !placeWithin(context.foldsCase, real, record.root)) guarded.add("outside_roots");
      else review.add("unverified");
    }
  });
  check(evidence.stat, (stat) => stat.uid === 0 && guarded.add("needs_root"));
  check(evidence.placement, (placement) => {
    if (!placement.underRoot || !placement.sameDevice || placement.mountPoint) guarded.add("outside_roots");
  });
  check(evidence.checkoutInside, (found) => found && guarded.add("source"));
  if ((record.kind === "build_output" || record.kind === "dependencies") && evidence.build?.trackedInside === true) guarded.add("source");
  if (guarded.size > 0) return verdict("protected", ordered(guarded), null, null);

  // What could be lost, for every path row.
  if (record.bytes.private === null) review.add("unverified");
  check(evidence.processInside, (inside) => inside && review.add("in_use"));
  check(evidence.synced, (synced) => synced && review.add("synced"));
  // Package contents restore from the lockfile; anywhere else a credential name stops it.
  if (record.kind !== "dependencies") check(evidence.credentialFiles, (count) => count > 0 && review.add("holds_credentials"));

  let proof: ResourceSafeReason | null = null;
  let blocked = false;
  let lifecycleApplies = LIFECYCLE_KINDS.has(record.kind);
  const entry = catalogEntryFor(record, context);
  if (record.ruleId !== null && entry === null) review.add("unverified");

  if (record.kind === "worktree") {
    const git = evidence.git;
    if (git === null) review.add("unverified");
    else if (git.broken) review.add("broken");
    else {
      if (git.hasRemote) check(git.merged, (merged) => !merged && review.add("unmerged"));
      check(git.pushed, (pushed) => !pushed && review.add("unpushed"));
      if (git.dirty) review.add("dirty");
      check(git.staleLocks, (locks) => locks > 0 && review.add("stale_lock"));
      // Without HEAD the fingerprint binds nothing an approval could be checked against.
      check(git.head, () => undefined);
      check(git.locked, () => undefined);
      if (!git.hasRemote || (git.dirty && !git.linkedToRegistered)) review.add("only_copy");
      // Only a linked worktree of a registered repository has its other branches and stashes elsewhere; a locked one was kept on purpose.
      const recreatable =
        git.hasRemote &&
        git.merged === true &&
        git.pushed === true &&
        !git.dirty &&
        git.staleLocks === 0 &&
        git.linkedToRegistered &&
        git.head !== null &&
        git.linked &&
        git.locked === false;
      if (recreatable) proof = "recreatable_worktree";
    }
  } else if (record.kind === "dependencies") {
    // Like a build folder: git must ignore it (a tracked file inside was protected above).
    check(evidence.build, (build) => !build.ignored && review.add("unverified"));
    const restore = evidence.restore;
    if (restore === null) review.add("unverified");
    else {
      const usable = restore.source === "lockfile" || (restore.source === "manifest" && MANIFEST_RESTORE_TOOLS.has(record.tool));
      if (usable && restore.tracked) proof = "restores_from_lockfile";
      else review.add("not_reproducible");
    }
  } else if (record.kind === "build_output") {
    const build = evidence.build;
    if (build === null) review.add("unverified");
    else if (build.ignored) proof = "rebuilds_from_source";
    else review.add("dirty");
  } else if (record.kind === "temp_dir") {
    if (evidence.stat?.socket === true) review.add("in_use");
    const name = basename(path);
    if (!TEMP_NEVER.some((pattern) => segmentMatcher(pattern)(name))) proof = "unreferenced_temp";
  } else if (record.kind === "cache") {
    if (entry !== null) proof = entry.safeReasons[0] ?? null;
  } else if (record.kind === "agent_data") {
    // Transcripts and agent state exist nowhere else.
    review.add("only_copy");
  }

  // The catalog entry's preconditions.
  for (const precondition of entry?.preconditions ?? []) {
    switch (precondition.check) {
      case "lifecycle":
        lifecycleApplies = true;
        break;
      case "not_socket":
        check(evidence.stat, (stat) => stat.socket && review.add("in_use"));
        break;
      case "name_not":
        if (precondition.patterns.some((pattern) => segmentMatcher(pattern)(basename(path)))) blocked = true;
        break;
      case "no_process_inside":
        break; // Checked for every path row above.
      case "app_not_running":
        check(evidence.appRunning, (running) => running && review.add("in_use"));
        break;
      case "ignored_by_git":
        if (record.kind !== "build_output") {
          check(evidence.build, (build) => {
            if (build.trackedInside || !build.ignored) review.add("dirty");
          });
        }
        break;
      case "sibling_exists":
        // No proof without it; not_reproducible is the ADR's word for dependencies only.
        check(evidence.siblingExists, (exists) => !exists && review.add("unverified"));
        break;
      case "files_older_than": {
        const last = record.lastActivityAt === null ? null : Date.parse(record.lastActivityAt);
        check(last !== null && Number.isFinite(last) ? last : null, (ms) => nowMs - ms < precondition.ms && review.add("recently_active"));
        break;
      }
      case "not_active_version":
        check(evidence.currentVersion, (current) => current && review.add("in_use"));
        break;
      case "app_restarted_since_staged":
        check(evidence.appRestartedSinceStaged, (restarted) => !restarted && review.add("in_use"));
        break;
      case "tool_prune_only":
        break; // How the runner cleans it, not whether.
    }
  }

  if (lifecycleApplies && !live) {
    const stage = lifecycle(record, evidence, nowMs);
    if (stage === "recent") review.add("recently_active");
    if (stage === "unknown") review.add("unverified");
  }

  // A proof stands only on everything its row in SAFE_PROOFS names, under an entry when it needs one.
  if (proof !== null) {
    const needs = SAFE_PROOFS[proof];
    if (needs.kind !== record.kind || (needs.rule && (entry === null || !entry.safeReasons.includes(proof)))) proof = null;
    else for (const field of requiredEvidence(proof, entry)) if (evidence[field] === null) review.add("unverified");
  }

  if (review.size === 0 && proof !== null && !blocked) {
    // Offered only what the runner and the plane carry out (offers.ts); safe either way.
    const fix =
      record.kind === "worktree"
        ? removeWorktreeOffered(record, [], context.platform)
          ? "remove_worktree"
          : null
        : cleanOffered(record, entry, context.platform, entry?.prune !== undefined && context.pruneResolves?.(entry.prune) === true)
          ? "clean"
          : null;
    return verdict("safe", [proof], fix, entry !== null && BUILT_PREVENT_ACTIONS.has("auto") ? "auto" : null);
  }
  if (review.size === 0) {
    review.add(record.owner.attribution === "none" ? "owner_unknown" : record.kind === "dependencies" ? "not_reproducible" : "unverified");
  }
  // git worktree remove applies only to a linked worktree; a standalone repository goes to the Trash.
  const linked = evidence.git !== null && !evidence.git.broken && evidence.git.linkedToRegistered && evidence.git.linked;
  // Anything else goes to the Trash. Each only where the runner carries it out (offers.ts); a withheld lock clear or
  // worktree removal offers nothing rather than the Trash in its place.
  const reasons = ordered(review);
  let fix: ResourceFixAction | null;
  if (review.has("stale_lock")) fix = clearLockOffered(record, context.platform) ? "clear_lock" : null;
  else if (record.kind === "worktree" && linked) fix = removeWorktreeOffered(record, reasons, context.platform) ? "remove_worktree" : null;
  else fix = trashOffered(record, reasons, context.platform, entry) ? "trash" : null;
  return verdict("needs_review", reasons, fix, null);
}
