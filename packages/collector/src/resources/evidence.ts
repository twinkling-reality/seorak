/**
 * What the classifier is told about a row, gathered fresh (ADR 011 decision
 * 4): the path's real place and owner through the privacy guard, where it sits
 * against its root, the keep list, the processes inside it, its sync state, its
 * owner's end, and what its last complete walk found inside.
 *
 * A check that cannot run is null, and the classifier makes a null it consults
 * `unverified`. Git's answers (a worktree's state, a folder's ignore and
 * tracked state, a dependency folder's lockfile) cost a process each, so they
 * are asked only for a row whose decision read them and came out `unverified`
 * without them, and kept between classifications while what they rest on is
 * unchanged (git-evidence.ts). `classifyResourceNow`, the check at action
 * time, asks git everything fresh. What a catalog entry's app and version
 * preconditions read (a sibling, the active version, the app running or
 * restarted) is gathered for that entry's rows only (app-evidence.ts); the
 * walk of a staged update that says whether its app restarted is paid only for
 * a row it could make safe.
 *
 * Nothing here writes, removes or moves anything.
 */
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { lstatOrNull } from "../fs-utils.ts";
import { CLAUDE_PROJECT_NAME_KEPT, ownerVerdict, type OwnerFacts } from "../actions/owner.ts";
import { placeWithin } from "./case-folding.ts";
import { gatherAppEvidence, stagedUpdateApps, stagedUpdateRestarted, type AppEvidenceContext } from "./app-evidence.ts";
import {
  catalogEntryFor,
  classify,
  classifyGroup,
  classifyTraced,
  GROUP_MEMBER_DISQUALIFIERS,
  LIFECYCLE_QUIET_MS,
  type ClassifierContext,
  type ClassifierEvidence,
  type EvidenceField,
  type GroupClassification,
  type GroupEvidence,
} from "./classifier.ts";
import { gatherBuildEvidence, gatherGitEvidence, gatherRestoreEvidence, gitCaller, type GitEvidenceSources } from "./git-evidence.ts";
import { isKept, type KeepList } from "./keep.ts";
import { foldedUnremembered, matchKey } from "./protection.ts";
import { failClosedClassifier, type ResourceClassificationNow } from "./query.ts";
import { foldedSnapshot, processesUnder, type PlatformAdapter, type ProcessSnapshot } from "./platform/types.ts";
import type { ResourceRecord, ResourceStore } from "./store.ts";
import { claudeProjectFolderName } from "./tools/agents.ts";

/**
 * How old a row's last complete walk may be and still back a `safe` claim. It
 * bounds how stale that claim can be: a checkout or a credential made deep
 * inside since the walk changes no top-level time, so it stays unseen for up
 * to this long. The runner's own walk at action time is the safety check; this
 * keeps what the List shows close to it. A would-be-safe row with an older
 * walk is `unverified` and walked again.
 */
export const CLASSIFY_FACTS_MAX_AGE_MS = 60 * 60_000;

/**
 * How old a process snapshot may be and still say nothing runs inside a row:
 * one poll interval. Older, `processInside` is unknown. The runner's own
 * snapshot, taken for each run, is the check at action time; this keeps what
 * the List shows close to it.
 */
export const CLASSIFY_SNAPSHOT_MAX_AGE_MS = 10 * 60_000;

export interface EvidenceSources {
  adapter: Pick<PlatformAdapter, "syncState" | "isPrivacyProtected">;
  context: ClassifierContext;
  /** The developer's keep list; null when keep.json could not be trusted. */
  keep: KeepList | null;
  /** A snapshot young enough to trust (CLASSIFY_SNAPSHOT_MAX_AGE_MS); null without one. */
  snapshot: ProcessSnapshot | null;
  /** When a session ended, from the history; null when it did not or the history cannot say. */
  endedAt: (sessionId: string) => number | null;
  /** Milliseconds since the epoch. */
  now: () => number;
  /** Where git's answers come from; null asks git nothing, and every part it would answer stays null. */
  git: GitEvidenceSources | null;
  /**
   * Whether the temp listing checked that every member is this user's (the
   * discovery context knew the user). Absent reads as not checked, and a
   * group is then `unverified`.
   */
  membersOwnerChecked?: boolean;
  /**
   * This user's uid, which a temp root must belong to (or root's) for the
   * runner to act in it (`trustedRoot`). Absent or null, no root is trusted
   * and every group is `unverified`.
   */
  uid?: number | null;
  /** How a path's real spelling is read: `realpathSync.native` unless a test gives another. */
  realpath?: (path: string) => string;
  /**
   * What the runner's owner check reads, read once a step (scanner.ts), and
   * asked of every temp group member at the count's clock. Absent reads as a
   * projects folder that could not be read: no member's owner is ruled out, and
   * none is counted.
   */
  owners?: Omit<OwnerFacts, "nowMs">;
}

/** What the last complete walk found inside, as the classifier reads it. */
interface WalkFacts {
  checkoutInside: boolean | null;
  credentialFiles: number | null;
}

export interface GatheredEvidence {
  evidence: ClassifierEvidence;
  /**
   * The last walk's findings, held back from `evidence` because the walk is
   * too old or saw another item; null when they were used or there are none.
   */
  heldBack: WalkFacts | null;
}

const NO_EVIDENCE: ClassifierEvidence = {
  realPath: null,
  stat: null,
  placement: null,
  keep: null,
  processInside: null,
  appRunning: null,
  credentialFiles: null,
  synced: null,
  ownerEndedAtMs: null,
  git: null,
  checkoutInside: null,
  restore: null,
  build: null,
  siblingExists: null,
  currentVersion: null,
  appRestartedSinceStaged: null,
};

function realOrNull(path: string, sources: Pick<EvidenceSources, "adapter" | "realpath">): string | null {
  try {
    if (sources.adapter.isPrivacyProtected(path)) return null;
    return (sources.realpath ?? realpathSync.native)(path);
  } catch {
    return null;
  }
}

const count = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null);

/** The walk's findings as recorded, or null fields where it could not say (or older code did not record them). */
function walkFacts(record: ResourceRecord): WalkFacts | null {
  const measure = record.facts.measure;
  if (measure === null || typeof measure !== "object") return null;
  const { git, credentialNames } = measure as { git?: unknown; credentialNames?: unknown };
  let checkoutInside: boolean | null = null;
  if (git !== null && typeof git === "object") {
    const { atRoot, below, bare } = git as { atRoot?: unknown; below?: unknown; bare?: unknown };
    const inside = count(below) !== null && count(bare) !== null ? (below as number) + (bare as number) > 0 : null;
    // A worktree's own `.git` sits at its top; any other row with one there is a checkout itself.
    if (inside !== null && typeof atRoot === "boolean") checkoutInside = inside || (record.kind !== "worktree" && atRoot);
  }
  return { checkoutInside, credentialFiles: count(credentialNames) };
}

function appContext(sources: EvidenceSources): AppEvidenceContext {
  return {
    platform: sources.context.platform,
    home: sources.context.home,
    snapshot: sources.snapshot,
    isProtected: (candidate) => sources.adapter.isPrivacyProtected(candidate),
    foldsCase: sources.context.foldsCase,
  };
}

/** Whether the last walk is young enough, and of this same item, to stand behind a claim now. */
function walkFresh(record: ResourceRecord, stat: { mtimeMs: number; ino: number; dev: number }, nowMs: number): boolean {
  const measuredAt = record.bytes.measuredAt === null ? Number.NaN : Date.parse(record.bytes.measuredAt);
  if (!Number.isFinite(measuredAt)) return false;
  const age = nowMs - measuredAt;
  return (
    age >= 0 &&
    age < CLASSIFY_FACTS_MAX_AGE_MS &&
    record.bytes.topMtimeMs === Math.floor(stat.mtimeMs) &&
    record.inode === stat.ino &&
    record.device === stat.dev
  );
}

/** Gather everything this unit can check about a row, now. Never throws. */
export async function gatherEvidence(record: ResourceRecord, sources: EvidenceSources): Promise<GatheredEvidence> {
  const owner = record.owner.sessionId;
  let ownerEndedAtMs: number | null = null;
  try {
    ownerEndedAtMs = owner === null ? null : sources.endedAt(owner);
  } catch {
    ownerEndedAtMs = null;
  }
  if (record.location.type !== "path") {
    // Nothing but a path can be kept, so the list has nothing to say about the rest.
    return { evidence: { ...NO_EVIDENCE, keep: false, ownerEndedAtMs }, heldBack: null };
  }
  const path = record.location.path;
  const platform = sources.context.platform;
  const stat = lstatOrNull(path);
  const realPath = stat === null ? null : realOrNull(path, sources);
  const keep = sources.keep === null ? null : isKept(sources.keep, [path, realPath], platform);
  if (stat === null) return { evidence: { ...NO_EVIDENCE, keep, ownerEndedAtMs }, heldBack: null };

  let placement: ClassifierEvidence["placement"] = null;
  const root = record.root;
  const rootStat = root === null ? null : lstatOrNull(root);
  const rootReal = root === null || rootStat === null ? null : realOrNull(root, sources);
  const parentStat = lstatOrNull(dirname(path));
  if (realPath !== null && rootStat !== null && rootReal !== null && parentStat !== null) {
    placement = {
      // Spelled alike, or in another case where every volume involved is known to fold case.
      underRoot: placeWithin(sources.context.foldsCase, realPath, rootReal),
      sameDevice: stat.dev === rootStat.dev,
      mountPoint: stat.dev !== parentStat.dev,
    };
  }

  let processInside: boolean | null = null;
  if (sources.snapshot !== null) {
    const spellings = realPath === null || realPath === path ? [path] : [path, realPath];
    processInside = spellings.some((spelling) => processesUnder(sources.snapshot!, spelling).length > 0);
  }

  let synced: boolean | null = null;
  try {
    synced = (await sources.adapter.syncState(path)).synced;
  } catch {
    synced = null;
  }

  let app: Partial<ClassifierEvidence> = {};
  try {
    app = gatherAppEvidence(path, catalogEntryFor(record, sources.context), appContext(sources));
  } catch {
    app = {};
  }

  const facts = walkFacts(record);
  const fresh = facts !== null && walkFresh(record, stat, sources.now());
  const used = fresh ? facts : { checkoutInside: null, credentialFiles: null };
  return {
    evidence: {
      ...NO_EVIDENCE,
      realPath,
      stat: { uid: stat.uid, socket: stat.isSocket() },
      placement,
      keep,
      processInside,
      synced,
      ownerEndedAtMs,
      ...app,
      checkoutInside: used.checkoutInside,
      credentialFiles: used.credentialFiles,
    },
    heldBack: fresh || facts === null ? null : facts,
  };
}

export interface ClassifiedRecord {
  result: ResourceClassificationNow;
  /**
   * The row would be `safe` on its last walk's findings, but that walk is too
   * old or saw another item: it is `unverified` now, and due for another walk.
   */
  remeasure: boolean;
}

const GIT_FIELDS: readonly EvidenceField[] = ["git", "build", "restore"];

/**
 * Ask git what the decision read and could not have: a worktree's state, a
 * folder's ignore and tracked state, a dependency folder's lockfile. Only for
 * a path that resolved, since git runs where the guard lets it.
 */
async function askGit(
  record: ResourceRecord,
  read: ReadonlySet<EvidenceField>,
  git: GitEvidenceSources,
  sources: EvidenceSources,
): Promise<Partial<ClassifierEvidence>> {
  if (record.location.type !== "path") return {};
  const path = record.location.path;
  const call = gitCaller(git);
  const answers: Partial<ClassifierEvidence> = {};
  if (read.has("git") && record.kind === "worktree") answers.git = await gatherGitEvidence(path, git, sources.snapshot, sources.now(), call);
  const nowMs = sources.now();
  if (read.has("build")) answers.build = await gatherBuildEvidence(path, record.root, git, nowMs, call);
  if (read.has("restore") && record.kind === "dependencies") answers.restore = await gatherRestoreEvidence(path, record.tool, record.root, git, nowMs, call);
  return answers;
}

/** Classify a row from fresh evidence, and say whether another walk could let it be safe. */
export async function classifyRecord(record: ResourceRecord, sources: EvidenceSources): Promise<ClassifiedRecord> {
  const gathered = await gatherEvidence(record, sources);
  const heldBack = gathered.heldBack;
  let evidence = gathered.evidence;
  const now = new Date(sources.now());
  const first = classifyTraced(record, evidence, sources.context, now);
  let result = first.result;
  // Only a needs_review result carries `unverified`; protected and safe ones never ask git.
  const unanswered = result.reasons.includes("unverified") && GIT_FIELDS.some((field) => first.read.has(field));
  if (sources.git !== null && evidence.realPath !== null && unanswered) {
    evidence = { ...evidence, ...(await askGit(record, first.read, sources.git, sources)) };
    result = classify(record, evidence, sources.context, now);
  }
  // A staged update is walked only when its app having restarted is all that stands between the row and safe.
  const apps = record.location.type === "path" ? stagedUpdateApps(catalogEntryFor(record, sources.context)) : null;
  let stagedAsked = false;
  if (apps !== null && record.location.type === "path" && evidence.realPath !== null && result.state !== "safe") {
    if (classify(record, { ...evidence, appRestartedSinceStaged: true }, sources.context, now).state === "safe") {
      let restarted: boolean | null = null;
      try {
        restarted = stagedUpdateRestarted(record.location.path, apps, appContext(sources));
      } catch {
        restarted = null;
      }
      stagedAsked = true;
      evidence = { ...evidence, appRestartedSinceStaged: restarted };
      result = classify(record, evidence, sources.context, now);
    }
  }
  if (result.state === "safe" || heldBack === null) return { result, remeasure: false };
  // On the old walk, a staged update not yet walked is assumed to have been restarted on, so the walk is not what holds the row back.
  const staged = apps !== null && !stagedAsked ? { appRestartedSinceStaged: true } : {};
  const onOldWalk = classify(record, { ...evidence, ...heldBack, ...staged }, sources.context, now);
  return { result, remeasure: onOldWalk.state === "safe" };
}

/** Members read a page at a time when a folded name has to be found among them. */
const GROUP_NAME_PAGE = 5_000;

/** The top-level name under `root` that `path` is or lies in; null when it is not below `root`. */
function topNameUnder(path: string, root: string): string | null {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  if (!path.startsWith(prefix)) return null;
  const name = path.slice(prefix.length).split("/")[0]!;
  return name === "" ? null : name;
}

/** The top names under one folded root that a process is in, and that a place never to offer is or lies in. */
interface GroupMarks {
  used: ReadonlySet<string>;
  aside: ReadonlySet<string>;
}

/** Each classify step's marks, by folded root: its sources are made once a step and not changed. */
const GROUP_MARKS = new WeakMap<EvidenceSources, Map<string, GroupMarks>>();

/**
 * The marks for groups under `rootKey`, built once for these sources however
 * many groups share the root: the snapshot's names come folded once
 * (`foldedSnapshot`), and the places never to offer are the kept paths and
 * home, Seorak's folder and the registered checkouts, each as written and as
 * it resolves (`ClassifierContext.resolved`).
 */
function groupMarks(sources: EvidenceSources, snapshot: ProcessSnapshot, keep: KeepList, rootKey: string): GroupMarks {
  let byRoot = GROUP_MARKS.get(sources);
  if (byRoot === undefined) {
    byRoot = new Map();
    GROUP_MARKS.set(sources, byRoot);
  }
  let marks = byRoot.get(rootKey);
  if (marks === undefined) {
    const used = new Set<string>();
    for (const key of foldedSnapshot(snapshot).keys) {
      const name = topNameUnder(key, rootKey);
      if (name !== null) used.add(name);
    }
    const { home, seorakDir, registeredCheckouts, resolved } = sources.context;
    const places = [home, seorakDir, ...registeredCheckouts];
    if (resolved !== undefined) places.push(...[resolved.home, resolved.seorakDir].filter((place) => place !== null), ...resolved.registeredCheckouts);
    const aside = new Set<string>();
    for (const anchor of [...keep.paths, ...places.map(matchKey)]) {
      const name = topNameUnder(anchor, rootKey);
      if (name !== null) aside.add(name);
    }
    marks = { used, aside };
    byRoot.set(rootKey, marks);
  }
  return marks;
}

/**
 * Gather what a temp group's decision reads, now: the root as it resolves,
 * whether the keep list covers the root, and the members' count against the
 * process snapshot and the keep list. A member is in use when a process has
 * its working directory, program text, or an open file in it, by the root's
 * written or resolved spelling. A member is set aside when a kept path, the
 * Seorak folder, a registered checkout, or the home folder is it or lies in
 * it, as written or as it resolves. Both compare folded (protection.ts
 * `folded`) on every platform and volume: another case or Unicode form only
 * holds back more. A member is held, too, when the runner's own owner check
 * (`ownerVerdict`, actions/owner.ts) refuses it, asked as the runner asks it
 * of a group member, with the facts the step read, at the count's clock: one
 * a live session owns is in use, as one a process is in; one whose owner it
 * cannot rule out is held without a reason of its own. Never throws.
 */
/**
 * The runner's rule for a root it may act in (`trustedRoot` in the action
 * runner, which this module does not import): owned by this user or by root,
 * and writable by no one else unless the sticky bit keeps others from
 * renaming or removing what this user owns there. False when the user is not
 * known. A test holds the two equal.
 */
export function trustedRootStat(stat: { uid: number; mode: number }, uid: number | null): boolean {
  if (uid === null) return false;
  const owner = Number(stat.uid);
  const mode = Number(stat.mode);
  return (owner === uid || owner === 0) && ((mode & 0o022) === 0 || (mode & 0o1000) !== 0);
}

/**
 * The names in `~/.claude/projects` that could be Claude Code's folder for a
 * member of `root`, so each member's owner check lists only those. A member's
 * path is the root, a slash and its name, and every form of it the owner
 * check encodes (as given, NFC, NFD) starts with that form of the root and a
 * slash, which encode as the root's encoding and a dash: the encoding turns
 * each UTF-16 unit that is not an ASCII letter or digit into one dash, and a
 * slash blocks normalization across it. A folder matches when its name in
 * lower case starts with the member's lower-case encoding, cut at 200
 * characters. So it also starts with the root's encoding and the dash, cut at
 * the same 200, and every folder that can match is kept: the owner check over
 * these names answers as it does over all of them (resources-evidence.test.ts
 * checks case, both sharp s spellings, and names past 200). Null stays null.
 */
export function ownerProjectNames(root: string, names: readonly string[] | null): readonly string[] | null {
  if (names === null) return null;
  // The root as a member's path spells it: `join` drops a trailing slash and collapses repeated ones.
  const member = join(root, "x");
  const spelled = member.slice(0, -1);
  const prefixes = [...new Set([spelled, spelled.normalize("NFC"), spelled.normalize("NFD")])].map((form) =>
    claudeProjectFolderName(form).toLowerCase().slice(0, CLAUDE_PROJECT_NAME_KEPT),
  );
  return names.filter((name) => {
    const lower = name.toLowerCase();
    return prefixes.some((prefix) => lower.startsWith(prefix));
  });
}

export function gatherGroupEvidence(
  record: ResourceRecord,
  sources: EvidenceSources,
  store: Pick<ResourceStore, "tempGroupEligibility" | "listTempMembers">,
): GroupEvidence {
  const ownerChecked = sources.membersOwnerChecked === true;
  const nothing: GroupEvidence = { rootReal: null, rootTrusted: false, keep: null, ownerChecked, tally: null };
  if (record.location.type !== "group") return nothing;
  const { root, pattern } = record.location;
  const rootStat = lstatOrNull(root);
  const rootReal = rootStat === null ? null : realOrNull(root, sources);
  const rootTrusted = rootStat !== null && trustedRootStat(rootStat, sources.uid ?? null);
  const rootKeys = [...new Set([root, rootReal].flatMap((spelling) => (spelling === null ? [] : [matchKey(spelling)])))];
  const coveredBy = (base: string) => rootKeys.some((key) => key === base || key.startsWith(base === "/" ? "/" : `${base}/`));
  const keep = sources.keep === null ? null : sources.keep.paths.some(coveredBy);
  // The other entries carry no count, and a kept root or an unreadable list settles it without one.
  if (pattern === null || sources.snapshot === null || sources.keep === null || keep === true) return { rootReal, rootTrusted, keep, ownerChecked, tally: null };

  try {
    // The folded names of the members a process is in, and of those a place never to offer is or lies in, under either
    // spelling of the root.
    const marks = rootKeys.map((key) => groupMarks(sources, sources.snapshot!, sources.keep!, key));
    const used = marks.length === 1 ? marks[0]!.used : new Set(marks.flatMap((mark) => [...mark.used]));
    const aside = marks.length === 1 ? marks[0]!.aside : new Set(marks.flatMap((mark) => [...mark.aside]));
    const nowMs = sources.now();
    // The runner's owner check reads a group member's path, the group's recorded owner and no agent (runner.ts).
    // Calling that check, never a copy of it, keeps the count and the runner equal on what it refuses.
    const owners = sources.owners;
    const facts: OwnerFacts =
      owners === undefined
        ? { home: sources.context.home, projectNames: null, history: null, hosts: null, nowMs }
        : { ...owners, projectNames: ownerProjectNames(root, owners.projectNames), nowMs };
    const inUse: string[] = [];
    const setAside: string[] = [];
    const ownerLive: string[] = [];
    const ownerUnknown: string[] = [];
    // Names compare folded, here and never in SQL, so each member's own spelling is found by reading them.
    let after: string | null = null;
    for (;;) {
      const page = store.listTempMembers(record.resourceId, { after, limit: GROUP_NAME_PAGE });
      for (const member of page) {
        if (used.size > 0 || aside.size > 0) {
          const name = foldedUnremembered(member.name);
          if (used.has(name)) inUse.push(member.name);
          if (aside.has(name)) setAside.push(member.name);
        }
        const owner = ownerVerdict(join(root, member.name), record.owner, facts, null);
        if (owner === "owner_live") ownerLive.push(member.name);
        else if (owner !== null) ownerUnknown.push(member.name);
      }
      if (page.length < GROUP_NAME_PAGE) break;
      after = page[page.length - 1]!.name;
    }
    const tally = store.tempGroupEligibility(record.resourceId, {
      // Quiet once its newest change is a whole window old, as the lifecycle rule and the runner count it.
      quietBeforeMs: nowMs - LIFECYCLE_QUIET_MS.temp_dir! + 1,
      flagMask: GROUP_MEMBER_DISQUALIFIERS,
      inUse,
      setAside,
      ownerLive,
      ownerUnknown,
    });
    return { rootReal, rootTrusted, keep, ownerChecked, tally };
  } catch {
    return { rootReal, rootTrusted, keep, ownerChecked, tally: null };
  }
}

/** Classify a temp group row from its members, now. Throws only for a row that is no group. */
export function classifyGroupRecord(
  record: ResourceRecord,
  sources: EvidenceSources,
  store: Pick<ResourceStore, "tempGroupEligibility" | "listTempMembers">,
): GroupClassification {
  return classifyGroup(record, gatherGroupEvidence(record, sources, store), sources.context, new Date(sources.now()));
}

/**
 * Re-classify one resource now, from fresh evidence, with git asked
 * everything again whatever its cache holds. Null when the ledger has no such
 * resource. The synchronous `classifyNow` in query.ts stays for
 * callers that pass their own classifier.
 */
export async function classifyResourceNow(
  store: ResourceStore,
  resourceId: string,
  sources: EvidenceSources,
): Promise<ResourceClassificationNow | null> {
  const record = store.getResource(resourceId);
  if (record === null) return null;
  // At action time git is asked everything fresh: no cached answer stands behind a removal.
  const fresh: EvidenceSources = sources.git === null ? sources : { ...sources, git: { ...sources.git, cache: null } };
  try {
    // A group is decided from its members; the single-row decision has nothing to say about one.
    if (record.location.type === "group") return classifyGroupRecord(record, fresh, store).result;
    return (await classifyRecord(record, fresh)).result;
  } catch {
    return failClosedClassifier(record, new Date(sources.now()));
  }
}
