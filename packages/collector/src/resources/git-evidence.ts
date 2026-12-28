/**
 * What git says about a row (ADR 011 decision 4), read fresh: a worktree's
 * HEAD, upstream, status, remotes and locks; whether git ignores a build or
 * dependency folder and tracks anything inside it; and the lockfile a
 * dependency folder restores from.
 *
 * Every call goes through runGit (git.ts), unless a test stands in for it
 * through the sources' `run` (nothing in src sets it): read-only subcommands
 * only, the privacy guard first, `GIT_OPTIONAL_LOCKS=0`,
 * `core.fsmonitor=false`, and no attributes but the empty tree's, so no
 * filter a repository configures runs.
 * One row's calls share one deadline, registered checkouts' lookups included.
 * A part git cannot answer in time, or at all, is null, and the classifier
 * makes a null it consults `unverified`. Status is asked with untracked files
 * forced on, so a repository's own config cannot hide one, and with
 * submodules ignored, so it never runs status inside one, where no check here
 * has read the attributes. A submodule is refused instead: it, or an index
 * entry git is told not to check (assume-unchanged or skip-worktree), makes
 * the worktree's answer null, since status would not see an edit there. The
 * index is read before status and again after it, and an index that changed
 * in between is null too: the answer would describe an index never checked.
 * A `.git` file is never read here; git names the dirs it points at.
 *
 * A build or dependency folder is answered for only by its registered root's
 * repository or one inside the root: git is told not to look above the root
 * (GIT_CEILING_DIRECTORIES), and the repository it names must hold the folder
 * and sit inside the root, checked on every call, so a repository around the
 * root never speaks for it.
 *
 * Only answers the index and the repository key are cached per row
 * (GitAnswerCache), in memory only, under a key of cheap lstat signals read
 * before git was asked. Status and ignore rules are never cached: an edit deep
 * inside a worktree, or an ignore file anywhere git reads one (the global
 * excludes file, a symlinked info/exclude), changes nothing a cheap signal
 * here could see, so they are always asked fresh.
 *
 * Nothing here writes, removes or moves anything, and nothing is logged.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ResourceTool } from "@seorak/types";
import { lstatOrNull } from "../fs-utils.ts";
import type { ClassifierEvidence, GitEvidence } from "./classifier.ts";
import { REFS_FORMAT, revParseLines, runGit, type GitOptions } from "./git.ts";
import { gitLockPaths, gitProcessMayHoldLocks, isStaleGitLock } from "./git-locks.ts";
import type { CaptureResult } from "./platform/exec.ts";
import type { ProcessSnapshot } from "./platform/types.ts";
import { defaultPrivacyGuard, type PrivacyGuard } from "./privacy.ts";

/** How long one row's git calls may take together. Past it, what is left is null. */
export const GIT_EVIDENCE_TIMEOUT_MS = 2_000;


/** Past this many bytes of tracked names inside a folder, git's answer is not read: unknown, never empty. */
export const TRACKED_LISTING_MAX_BYTES = 64 * 1024;

/** The remote-tracking refs listing; a repository with more is unknown. */
const REFS_MAX_BYTES = 4 * 1024 * 1024;

/** The index listing's bytes; a larger index is not read, and its worktree is unknown. */
export const INDEX_LISTING_MAX_BYTES = 8 * 1024 * 1024;


/** Names git would read as pathspec magic or a pattern; such a folder is never asked about. */
const PATHSPEC_SPECIAL = /[:*?[\]\\]/;

/** How long a cached answer stands: the same bound as a walk's facts (CLASSIFY_FACTS_MAX_AGE_MS in evidence.ts). */
export const GIT_CACHE_MAX_AGE_MS = 60 * 60_000;

/** Answers remembered at most; past it the oldest goes first. */
export const GIT_CACHE_MAX_ENTRIES = 4_096;

/** Folders under refs/remotes read for a key; a larger tree makes no key, so its answers are never cached. */
export const REFS_TREE_MAX_DIRS = 256;

/** How many folders a key reads from a row up to its checkout; deeper makes no key. */
const KEY_MAX_DEPTH = 64;

/**
 * Git's answers for rows, in memory only. An answer is stored under a key of
 * lstat signals read before git was asked, and reused only while the same
 * signals read the same and the answer is younger than GIT_CACHE_MAX_AGE_MS.
 * A signal that cannot be read makes no key: no hit, and nothing stored.
 */
export interface GitAnswerCache {
  readonly entries: Map<string, { key: string; atMs: number; value: unknown }>;
  /** Answers remembered at most; past it the oldest goes first. */
  readonly maxEntries: number;
}

export function createGitAnswerCache(maxEntries = GIT_CACHE_MAX_ENTRIES): GitAnswerCache {
  return { entries: new Map(), maxEntries };
}

function cacheGet<T>(cache: GitAnswerCache | null, id: string, nowMs: number): { key: string; value: T } | null {
  if (cache === null) return null;
  const entry = cache.entries.get(id);
  if (entry === undefined) return null;
  const age = nowMs - entry.atMs;
  if (!(age >= 0 && age < GIT_CACHE_MAX_AGE_MS)) {
    cache.entries.delete(id);
    return null;
  }
  return { key: entry.key, value: entry.value as T };
}

function cacheSet(cache: GitAnswerCache | null, id: string, key: string | null, nowMs: number, value: unknown): void {
  if (cache === null || key === null) return;
  cache.entries.delete(id);
  cache.entries.set(id, { key, atMs: nowMs, value });
  while (cache.entries.size > cache.maxEntries) {
    const oldest = cache.entries.keys().next();
    if (oldest.done === true) break;
    cache.entries.delete(oldest.value);
  }
}

/** A file or folder's identity, time and size; "absent" when it is not there; null when it cannot be read. */
export function fileSignal(path: string): string | null {
  try {
    const stat = lstatSync(path);
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : null;
  }
}

/**
 * Whether a folder is a repository boundary, and which: a `.git` folder by
 * its inode alone, since git writes inside it on every fetch and commit and
 * the index, exclude and config signals already carry what a folder's answer
 * rests on; a `.git` file, or anything else, by inode, time and size.
 * "absent" when there is none; null when it cannot be read.
 */
export function boundarySignal(path: string): string | null {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() ? `dir:${stat.ino}` : `file:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : null;
  }
}

/**
 * The modification time of every folder under `dir`. Git writes a ref by
 * renaming a lock file into place, which changes its folder's time, so any
 * ref written under `dir` changes this. Null past `maxDirs` folders or when
 * one cannot be read.
 */
export function treeSignal(dir: string, maxDirs = REFS_TREE_MAX_DIRS): string | null {
  const top = fileSignal(dir);
  if (top === null || top === "absent") return top;
  const parts: string[] = [];
  const stack = [""];
  while (stack.length > 0) {
    if (parts.length >= maxDirs) return null;
    const relative = stack.pop()!;
    const absolute = relative === "" ? dir : join(dir, relative);
    try {
      const stat = lstatSync(absolute);
      if (!stat.isDirectory()) return null;
      parts.push(`${relative}:${stat.ino}:${stat.mtimeMs}`);
      for (const entry of readdirSync(absolute, { withFileTypes: true })) {
        if (entry.isDirectory()) stack.push(relative === "" ? entry.name : `${relative}/${entry.name}`);
      }
    } catch {
      return null;
    }
  }
  return parts.sort().join("|");
}

export interface GitEvidenceSources {
  timeoutMs: number;
  /** The git binary; tests point it at a fake. */
  git: string | null;
  guard: Pick<PrivacyGuard, "resolve">;
  registeredCheckouts: readonly string[];
  /**
   * The repository a registered checkout belongs to (its real common dir),
   * asked with the row's own calls so the row's deadline bounds it. An answer
   * is remembered for the set of sources; a null is asked again.
   */
  registeredCommonDir: (checkout: string, call: GitCall) => Promise<string | null>;
  /** Answers kept between classifications; null asks git everything fresh (the action-time path). */
  cache: GitAnswerCache | null;
  /** Ends the git that runs, and starts none once it has aborted. */
  signal?: AbortSignal | undefined;
  /** The clock a row's deadline is counted on: `Date.now`, unless a test moves its own. */
  now: () => number;
  /** How one git call runs: `runGit`, unless a test stands in for git. */
  run: (dir: string, args: readonly string[], options: GitOptions) => Promise<CaptureResult | null>;
}

export interface GitEvidenceSourcesInput {
  registeredCheckouts: readonly string[];
  git?: string;
  guard?: Pick<PrivacyGuard, "resolve">;
  timeoutMs?: number;
  cache?: GitAnswerCache | null;
  signal?: AbortSignal | undefined;
  /** Tests only, like trashTool: no caller in src passes either, so a row is timed on `Date.now` and run by `runGit`. */
  now?: () => number;
  run?: GitEvidenceSources["run"];
}

/** One set of sources per classification step, so each registered checkout is answered at most once a step. */
export function createGitEvidenceSources(input: GitEvidenceSourcesInput): GitEvidenceSources {
  const answered = new Map<string, string>();
  const sources: GitEvidenceSources = {
    timeoutMs: input.timeoutMs ?? GIT_EVIDENCE_TIMEOUT_MS,
    git: input.git ?? null,
    guard: input.guard ?? defaultPrivacyGuard(),
    registeredCheckouts: [...input.registeredCheckouts],
    cache: input.cache ?? null,
    signal: input.signal,
    now: input.now ?? Date.now,
    run: input.run ?? runGit,
    async registeredCommonDir(checkout, call) {
      const known = answered.get(checkout);
      if (known !== undefined) return known;
      const common = (await gitDirs(checkout, sources, call))?.common ?? null;
      if (common !== null) answered.set(checkout, common);
      return common;
    },
  };
  return sources;
}

/** One git call in a folder, git told not to look for a repository in or above `ceiling` when given; null when git cannot answer. */
export type GitCall = (dir: string, args: readonly string[], maxBytes?: number, ceiling?: string) => Promise<CaptureResult | null>;

/** The calls one row makes, sharing one deadline from now. */
export function gitCaller(sources: GitEvidenceSources): GitCall {
  const deadline = sources.now() + sources.timeoutMs;
  return async (dir, args, maxBytes, ceiling) => {
    const left = deadline - sources.now();
    if (left <= 0) return null;
    const options: GitOptions = { timeoutMs: left, guard: sources.guard, signal: sources.signal };
    if (sources.git !== null) options.git = sources.git;
    if (maxBytes !== undefined) options.maxBytes = maxBytes;
    if (ceiling !== undefined) options.ceiling = ceiling;
    return sources.run(dir, args, options);
  };
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/**
 * Whether two resolved paths name one folder: the same device and inode, so a
 * case-insensitive volume's other spellings of a folder are that folder, and
 * no other folder ever is. Not the same when either cannot be read.
 */
function sameFolder(a: string, b: string): boolean {
  const first = lstatOrNull(a);
  const second = lstatOrNull(b);
  return first !== null && second !== null && first.dev === second.dev && first.ino === second.ino;
}

interface Dirs {
  /** The work tree as git names it, which is how the volume spells it; the same folder as the row's. */
  top: string;
  git: string;
  common: string;
}

/**
 * A worktree's own gitdir and its repository's common dir, as git resolves
 * them (a `.git` file is read by git, never here), real and guarded. Null when
 * git cannot name them, which is also how a linked worktree whose repository
 * is gone reads, and when the folder git would report on is not `dir` itself:
 * a worktree's own config can point `core.worktree` at another folder, and
 * then every answer git gives from `dir` is about that other one. A bare
 * repository has no such folder and is null too. The two are compared as
 * folders (device and inode), never as strings: git names the work tree as
 * the volume spells it, which on a case-insensitive volume need not be how
 * the row was recorded.
 */
async function gitDirs(dir: string, sources: GitEvidenceSources, call: GitCall): Promise<Dirs | null> {
  const real = sources.guard.resolve(dir);
  if (real === null) return null;
  const result = await call(real, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"]);
  if (result === null || result.status !== 0) return null;
  // A path holding a newline gets no answer: it would shift every value after it.
  const lines = revParseLines(result.stdout, 3);
  if (lines === null) return null;
  const [gitDir, commonDir, toplevel] = lines as [string, string, string];
  if (!gitDir.startsWith("/") || !commonDir.startsWith("/") || !toplevel.startsWith("/")) return null;
  const top = sources.guard.resolve(toplevel);
  if (top === null || !sameFolder(top, real)) return null;
  const git = sources.guard.resolve(resolve(real, gitDir));
  const common = sources.guard.resolve(resolve(real, commonDir));
  return git === null || common === null ? null : { top, git, common };
}

/**
 * The index listing, when every entry is one status checks: `ls-files -v -s`
 * tags an assume-unchanged entry in lower case and a skip-worktree entry `S`,
 * and status skips both, so an edit there is invisible to it. A submodule
 * (mode 160000) is also refused: status ignores it, so an edit in it would go
 * unseen. Null for any of those, or when git cannot say. The listing is
 * returned so the index can be read again after status and compared, beside
 * the index file's own identity (indexIdentity).
 */
async function checkedIndex(real: string, call: GitCall): Promise<string | null> {
  const listed = await call(real, ["ls-files", "-v", "-s", "-z"], INDEX_LISTING_MAX_BYTES);
  if (listed === null || listed.status !== 0) return null;
  for (const record of listed.stdout.split("\0")) {
    if (record.length === 0) continue;
    const match = /^(\S) (\d{6}) [0-9a-f]{40,64} \d\t/.exec(record);
    if (match === null) return null;
    const tag = match[1]!;
    if (tag === "S" || tag !== tag.toUpperCase() || match[2] === "160000") return null;
  }
  return listed.stdout;
}

/**
 * The index file's identity: its device, inode, size, and modification and
 * change times to the nanosecond. Git writes an index by renaming a new file
 * into place, so every write gives it another inode and change time, even one
 * that leaves the same entries. "absent" when there is none; null when it
 * cannot be read or is not a plain file.
 */
function indexIdentity(gitDir: string): string | null {
  try {
    const stat = lstatSync(join(gitDir, "index"), { bigint: true });
    return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : null;
  }
}

/** Whether a linked worktree is locked (`git worktree lock` writes `<gitdir>/locked`); null when that cannot be read. */
function worktreeLocked(gitDir: string): boolean | null {
  try {
    lstatSync(join(gitDir, "locked"));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? false : null;
  }
}

interface Status {
  head: string | null;
  branch: string | null;
  upstream: string | null;
  dirty: boolean;
}

/** `git status --porcelain=v2 --branch -z`: headers first, then one record per change. */
function parseStatus(stdout: string): Status {
  const status: Status = { head: null, branch: null, upstream: null, dirty: false };
  let headers = true;
  for (const record of stdout.split("\0")) {
    if (record.length === 0) continue;
    // A rename's second path is its own record, so headers are read only before the first change.
    if (headers && record.startsWith("# ")) {
      const space = record.indexOf(" ", 2);
      const key = space === -1 ? record.slice(2) : record.slice(2, space);
      const value = space === -1 ? "" : record.slice(space + 1);
      if (key === "branch.oid") status.head = /^[0-9a-f]{40,64}$/.test(value) ? value : null;
      else if (key === "branch.head") status.branch = value === "(detached)" || value.length === 0 ? null : value;
      else if (key === "branch.upstream") status.upstream = value.length === 0 ? null : value;
      continue;
    }
    headers = false;
    status.dirty = true;
  }
  return status;
}

interface Refs {
  hasRemote: boolean;
  /** Remote names as the first path segment of their refs; a name with a slash never matches a HEAD, so it fails closed. */
  remotes: Set<string>;
  /** `refs/remotes/<remote>/HEAD` to the branch it names. */
  heads: Map<string, string>;
  /** The current branch's upstream remote; null without one. */
  upstreamRemote: string | null;
}

/**
 * `for-each-ref` with three NUL-separated fields a line. A ref name never
 * holds a newline, but `%(upstream:remotename)` is a remote's name, which
 * comes from config or a legacy remotes file and may hold one: a value after
 * it would then be read from the wrong line. So a listing is read only when it
 * ends in a newline and every line before it, none empty, is exactly three
 * fields (no field can hold a NUL); anything else is null.
 */
function parseRefs(stdout: string, branch: string | null): Refs | null {
  const refs: Refs = { hasRemote: false, remotes: new Set(), heads: new Map(), upstreamRemote: null };
  if (stdout.length === 0) return refs;
  if (!stdout.endsWith("\n")) return null;
  for (const line of stdout.slice(0, -1).split("\n")) {
    const fields = line.split("\0");
    if (fields.length !== 3) return null;
    const [refname, symref, remote] = fields as [string, string, string];
    if (refname.startsWith("refs/remotes/")) {
      refs.hasRemote = true;
      const segment = refname.slice("refs/remotes/".length).split("/")[0]!;
      if (segment.length > 0) refs.remotes.add(segment);
      if (refname.endsWith("/HEAD") && symref.startsWith("refs/remotes/")) refs.heads.set(refname, symref);
    } else if (branch !== null && refname === `refs/heads/${branch}`) {
      refs.upstreamRemote = remote.length === 0 ? null : remote;
    }
  }
  return refs;
}

/**
 * The default branch HEAD is measured against: the one the upstream's own
 * remote names, or with no upstream the one remote's. Null with no upstream
 * and more than one remote, an upstream on no remote, or a remote that names
 * no default branch.
 */
function defaultBranch(refs: Refs, upstream: string | null): string | null {
  let remote: string | null;
  if (upstream !== null) remote = refs.upstreamRemote;
  else remote = refs.remotes.size === 1 ? [...refs.remotes][0]! : null;
  if (remote === null || remote === ".") return null;
  return refs.heads.get(`refs/remotes/${remote}/HEAD`) ?? null;
}

/**
 * Lock files older than a day, with no git process that could hold them.
 * Null without a snapshot, with a git process in the worktree or its
 * repository (or one whose folder the snapshot could not see), or with a
 * lock too young to call stale. The worktree is looked for as recorded and as
 * git spells it, since a snapshot names a process's folder the volume's way.
 */
function staleLocks(worktree: string, dirs: Dirs, snapshot: ProcessSnapshot | null, nowMs: number): number | null {
  if (snapshot === null || gitProcessMayHoldLocks(snapshot, [worktree, dirs.top, dirs.git, dirs.common])) return null;
  let count = 0;
  for (const path of gitLockPaths(dirs)) {
    const stat = lstatOrNull(path);
    if (stat === null) continue;
    if (!isStaleGitLock(stat.mtimeMs, nowMs)) return null;
    count += 1;
  }
  return count;
}

/** What a worktree's repository says, cached: everything but its status and its locks. */
interface RepoAnswer {
  dirs: Dirs;
  hasRemote: boolean;
  merged: boolean | null;
  pushed: boolean | null;
  linkedToRegistered: boolean;
}

/**
 * The signals a worktree's cached answer rests on: HEAD's commit, branch and
 * upstream from this status; its `.git` and the dirs git resolves it to; the
 * registered checkouts; and in the repository, packed-refs, the configs
 * (remotes and upstreams live there), the reftable list, and every folder
 * under refs/remotes. Null when one cannot be read.
 */
function repoKey(dotGit: string, dirs: Dirs, status: Status, registered: readonly string[]): string | null {
  const signals = [
    fileSignal(join(dirs.common, "packed-refs")),
    fileSignal(join(dirs.common, "config")),
    fileSignal(join(dirs.git, "config.worktree")),
    fileSignal(join(dirs.common, "reftable", "tables.list")),
    treeSignal(join(dirs.common, "refs", "remotes")),
  ];
  if (signals.some((signal) => signal === null)) return null;
  return JSON.stringify([status.head, status.branch, status.upstream, dotGit, dirs, [...registered].sort(), signals]);
}

/** Ask git about a worktree's repository. `complete` is false when an answer that may be cached was not given. */
async function askRepo(
  real: string,
  dirs: Dirs,
  parsed: Status,
  sources: GitEvidenceSources,
  call: GitCall,
): Promise<{ answer: RepoAnswer; complete: boolean } | null> {
  const listing = ["for-each-ref", REFS_FORMAT, "refs/remotes"];
  if (parsed.branch !== null) listing.push(`refs/heads/${parsed.branch}`);
  const listed = await call(real, listing, REFS_MAX_BYTES);
  if (listed === null || listed.status !== 0) return null;
  const refs = parseRefs(listed.stdout, parsed.branch);
  if (refs === null) return null;

  let complete = true;
  // Asked of the commit status reported, the one the answer is cached under, never of HEAD as it is when asked: a HEAD
  // moved after status, and back before the next gather, would leave a cached answer about another commit. No commit
  // reported (an unborn branch): neither is known.
  let pushed: boolean | null = null;
  let merged: boolean | null = null;
  if (parsed.head !== null) {
    const counted = await call(real, ["rev-list", "--count", parsed.head, "--not", "--remotes"]);
    if (counted === null || counted.status !== 0 || !/^\d+\n?$/.test(counted.stdout)) return null;
    pushed = Number.parseInt(counted.stdout, 10) === 0;
    const target = refs.hasRemote ? defaultBranch(refs, parsed.upstream) : null;
    if (target !== null) {
      const ancestor = await call(real, ["merge-base", "--is-ancestor", parsed.head, target]);
      merged = ancestor === null ? null : ancestor.status === 0 ? true : ancestor.status === 1 ? false : null;
      if (merged === null) complete = false;
    }
  }

  let linkedToRegistered = false;
  for (const checkout of sources.registeredCheckouts) {
    const common = await sources.registeredCommonDir(checkout, call);
    if (common === null) complete = false;
    else if (sameFolder(common, dirs.common)) {
      linkedToRegistered = true;
      break;
    }
  }
  return { answer: { dirs, hasRemote: refs.hasRemote, merged, pushed, linkedToRegistered }, complete };
}

/**
 * What git says about a worktree now. Null when git cannot answer any part
 * but `merged`, the lock count and `locked`; when the index holds an entry
 * status does not check; or when the repository is gone. Status runs every
 * time; the repository's answer comes from the cache while its key reads the
 * same.
 */
export async function gatherGitEvidence(
  worktree: string,
  sources: GitEvidenceSources,
  snapshot: ProcessSnapshot | null,
  nowMs: number,
  call: GitCall = gitCaller(sources),
): Promise<GitEvidence | null> {
  const real = sources.guard.resolve(worktree);
  if (real === null) return null;
  const dotGit = lstatOrNull(join(real, ".git"));
  if (dotGit === null || !(dotGit.isFile() || dotGit.isDirectory())) return null;
  const linked = dotGit.isFile();
  const dotGitSignal = `${linked ? "file" : "dir"}:${dotGit.ino}`;

  // A linked worktree whose repository, or its entry in it, is gone: git cannot name its dirs, and nothing here guesses.
  const dirs = await gitDirs(real, sources, call);
  if (dirs === null) return null;
  // Read before the first listing and again after the second; status never writes the index (GIT_OPTIONAL_LOCKS=0).
  const indexFile = indexIdentity(dirs.git);
  if (indexFile === null) return null;
  const index = await checkedIndex(real, call);
  if (index === null) return null;

  const status = await call(real, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=all"]);
  // Any status but 0 is no answer: an empty listing read as clean would be the worst guess.
  if (status === null || status.status !== 0) return null;
  // Any write to the index from before the first listing to after the second, a gitlink or any other entry added
  // while status ran: the answer would describe an index never checked. One undone before the second listing
  // leaves the same listing, but not the same file.
  if ((await checkedIndex(real, call)) !== index || indexIdentity(dirs.git) !== indexFile) return null;
  const parsed = parseStatus(status.stdout);

  const id = `worktree\0${real}`;
  const held = cacheGet<RepoAnswer>(sources.cache, id, nowMs);
  // Read before git is asked, so a change while it answers makes the next read miss.
  const key = repoKey(dotGitSignal, dirs, parsed, sources.registeredCheckouts);
  let repo = held !== null && key !== null && held.key === key ? held.value : null;
  if (repo === null) {
    const asked = await askRepo(real, dirs, parsed, sources, call);
    if (asked === null) return null;
    repo = asked.answer;
    if (asked.complete) cacheSet(sources.cache, id, key, nowMs, repo);
  }

  return {
    broken: false,
    head: parsed.head,
    upstream: parsed.upstream,
    hasRemote: repo.hasRemote,
    merged: repo.merged,
    pushed: repo.pushed,
    dirty: parsed.dirty,
    statusDigest: createHash("sha256").update("seorak.git-status.v1\0").update(status.stdout).digest("hex"),
    staleLocks: staleLocks(real, dirs, snapshot, nowMs),
    linkedToRegistered: repo.linkedToRegistered,
    linked,
    locked: linked ? worktreeLocked(dirs.git) : false,
  };
}

/**
 * The signals an answer from the index about a folder rests on: each `.git`
 * from `dir` up to the checkout `root` (which repository answers), and the
 * repository's index and config. Ignore rules are not among them: whether git
 * ignores a path is never cached. Null when `dir` is not inside `root` or a
 * signal cannot be read.
 */
function indexKey(dir: string, root: string | null, dirs: Pick<Dirs, "git" | "common">): string | null {
  if (root === null || !within(dir, root)) return null;
  const folders: string[] = [];
  let current = dir;
  for (let depth = 0; ; depth += 1) {
    if (depth > KEY_MAX_DEPTH) return null;
    const git = boundarySignal(join(current, ".git"));
    if (git === null) return null;
    folders.push(`${current}|${git}`);
    if (current === root) break;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  const repository = [fileSignal(join(dirs.git, "index")), fileSignal(join(dirs.common, "config"))];
  if (repository.some((signal) => signal === null)) return null;
  return JSON.stringify([dirs, folders, repository]);
}

/** The repository that answers for a folder, checked to be its registered root's or one inside it. */
interface Repository {
  /** The folder and the root, real. */
  dir: string;
  root: string;
  dirs: Pick<Dirs, "git" | "common">;
  /** The root's real parent: git looks for no repository there or above. */
  ceiling: string;
}

/**
 * Which repository answers for `dir`: git is asked from the folder with the
 * root's real parent as its ceiling, and the work tree it names must be the
 * root or inside it and must hold the folder. Null when there is no root,
 * either path does not resolve, the folder is outside the root, or git names
 * no such repository (none at all, an empty or broken `.git`, or a work tree
 * set elsewhere). Asked on every call, cached answer or not.
 */
async function repositoryFor(dir: string, root: string | null, sources: GitEvidenceSources, call: GitCall): Promise<Repository | null> {
  if (root === null) return null;
  const realRoot = sources.guard.resolve(root);
  const realDir = sources.guard.resolve(dir);
  if (realRoot === null || realDir === null || !within(realDir, realRoot)) return null;
  const ceiling = dirname(realRoot);
  const result = await call(realDir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"], undefined, ceiling);
  if (result === null || result.status !== 0) return null;
  // A path holding a newline gets no answer: it would shift every value after it.
  const lines = revParseLines(result.stdout, 3);
  if (lines === null) return null;
  const [top, gitDir, commonDir] = lines as [string, string, string];
  if (![top, gitDir, commonDir].every((line) => line.startsWith("/"))) return null;
  const toplevel = sources.guard.resolve(top);
  const git = sources.guard.resolve(gitDir);
  const common = sources.guard.resolve(commonDir);
  if (toplevel === null || git === null || common === null) return null;
  if (!within(toplevel, realRoot) || !within(realDir, toplevel)) return null;
  return { dir: realDir, root: realRoot, dirs: { git, common }, ceiling };
}

/**
 * Whether git ignores a folder and tracks any file inside it, answered only by
 * its registered root's repository or one inside the root. Null when git
 * cannot say. Which repository answers and whether it ignores the folder are
 * asked every time; only what the index says is inside it is cached.
 */
export async function gatherBuildEvidence(
  path: string,
  root: string | null,
  sources: GitEvidenceSources,
  nowMs: number,
  call: GitCall = gitCaller(sources),
): Promise<ClassifierEvidence["build"]> {
  const name = basename(path);
  if (name.length === 0 || name.startsWith("-") || PATHSPEC_SPECIAL.test(name)) return null;
  const repo = await repositoryFor(dirname(path), root, sources, call);
  if (repo === null) return null;
  const ignore = await call(repo.dir, ["check-ignore", "-q", "--", name], undefined, repo.ceiling);
  if (ignore === null || (ignore.status !== 0 && ignore.status !== 1)) return null;
  const ignored = ignore.status === 0;
  const id = `build\0${path}`;
  // Read before git is asked, so a change while it answers makes the next read miss.
  const key = indexKey(repo.dir, repo.root, repo.dirs);
  const held = cacheGet<boolean>(sources.cache, id, nowMs);
  if (held !== null && key !== null && held.key === key) return { ignored, trackedInside: held.value };
  const tracked = await call(repo.dir, ["ls-files", "-z", "--", name], TRACKED_LISTING_MAX_BYTES, repo.ceiling);
  if (tracked === null || tracked.status !== 0) return null;
  const trackedInside = tracked.stdout.length > 0;
  cacheSet(sources.cache, id, key, nowMs, trackedInside);
  return { ignored, trackedInside };
}

/** Lockfiles each Node package manager restores from; the nearest up to the checkout counts (workspaces). */
const NODE_LOCKFILES: Readonly<Record<string, readonly string[]>> = {
  npm: ["package-lock.json", "npm-shrinkwrap.json"],
  pnpm: ["pnpm-lock.yaml"],
  yarn: ["yarn.lock"],
  bun: ["bun.lock", "bun.lockb"],
};

/** A Python environment's lockfile and manifest, beside it only. */
const PYTHON_FILES: Readonly<Record<string, { lockfiles: readonly string[]; manifests: readonly string[] }>> = {
  uv: { lockfiles: ["uv.lock"], manifests: ["pyproject.toml"] },
  poetry: { lockfiles: ["poetry.lock"], manifests: ["pyproject.toml"] },
  pipenv: { lockfiles: ["Pipfile.lock"], manifests: ["Pipfile"] },
  pip: { lockfiles: [], manifests: ["requirements.txt", "pyproject.toml"] },
};

/** The first of `names` that is a file in `dir`, through the guard; null when none is or `dir` cannot be read. */
function fileIn(dir: string, names: readonly string[], guard: Pick<PrivacyGuard, "resolve">): string | null {
  const real = guard.resolve(dir);
  if (real === null) return null;
  for (const name of names) {
    if (lstatOrNull(join(real, name))?.isFile() === true) return join(real, name);
  }
  return null;
}

/** The nearest of `names` from `dir` up to `stop`, inclusive; only `dir` when `stop` does not hold it. */
function nearestFile(dir: string, stop: string | null, names: readonly string[], guard: Pick<PrivacyGuard, "resolve">): string | null {
  let current = dir;
  for (;;) {
    const found = fileIn(current, names, guard);
    if (found !== null) return found;
    if (stop === null || current === stop || !within(current, stop)) return null;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * What a dependency folder restores from: its tool's lockfile (Node: the
 * nearest up to the checkout; Python: beside it), else the manifest beside
 * it, and whether git tracks that file. A Node lockfile above the folder
 * counts as tracked only when git also tracks the `package.json` beside the
 * folder (a workspace member); without that manifest, or with it untracked,
 * nothing restores the folder for certain. No such file is no source. Null
 * when git cannot say whether it tracks a file, or no repository of the root
 * answers for it.
 */
export async function gatherRestoreEvidence(
  path: string,
  tool: ResourceTool,
  root: string | null,
  sources: GitEvidenceSources,
  nowMs: number,
  call: GitCall = gitCaller(sources),
): Promise<ClassifierEvidence["restore"]> {
  const parent = dirname(path);
  let file: string | null = null;
  let source: "lockfile" | "manifest" | null = null;
  const node = NODE_LOCKFILES[tool];
  const python = PYTHON_FILES[tool];
  if (node !== undefined) {
    file = nearestFile(parent, root, node, sources.guard);
    if (file !== null) source = "lockfile";
    else if ((file = fileIn(parent, ["package.json"], sources.guard)) !== null) source = "manifest";
  } else if (python !== undefined) {
    file = fileIn(parent, python.lockfiles, sources.guard);
    if (file !== null) source = "lockfile";
    else if ((file = fileIn(parent, python.manifests, sources.guard)) !== null) source = "manifest";
  }
  if (file === null || source === null) return { source: null, tracked: false };
  // A lockfile above the folder (a workspace's) restores it only with the folder's own manifest tracked beside it.
  const files = [file];
  if (node !== undefined && source === "lockfile" && dirname(file) !== sources.guard.resolve(parent)) {
    const manifest = fileIn(parent, ["package.json"], sources.guard);
    if (manifest === null) return { source, tracked: false };
    files.push(manifest);
  }
  for (const each of files) {
    const tracked = await trackedFile(each, root, sources, nowMs, call);
    if (tracked === null) return null;
    if (!tracked) return { source, tracked: false };
  }
  return { source, tracked: true };
}

/**
 * Whether git tracks `file`, answered only by the root's repository or one
 * inside it. Which file it is was read fresh by the caller; only git's answer
 * is cached, under the file's own signal and the index around it.
 */
async function trackedFile(file: string, root: string | null, sources: GitEvidenceSources, nowMs: number, call: GitCall): Promise<boolean | null> {
  const repo = await repositoryFor(dirname(file), root, sources, call);
  if (repo === null) return null;
  const signal = fileSignal(file);
  const around = indexKey(repo.dir, repo.root, repo.dirs);
  const key = signal === null || signal === "absent" || around === null ? null : JSON.stringify([file, signal, around]);
  const id = `tracked\0${file}`;
  const held = cacheGet<boolean>(sources.cache, id, nowMs);
  if (held !== null && key !== null && held.key === key) return held.value;
  const listed = await call(repo.dir, ["ls-files", "--error-unmatch", "--", basename(file)], undefined, repo.ceiling);
  if (listed === null || (listed.status !== 0 && listed.status !== 1)) return null;
  const tracked = listed.status === 0;
  cacheSet(sources.cache, id, key, nowMs, tracked);
  return tracked;
}
