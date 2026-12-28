/**
 * `remove_worktree` on a linked worktree row (ADR 011 decision 8, U5b3b):
 * git's own `worktree remove`, never with `--force`, once everything below
 * holds.
 *
 * The runner first checks the row as it checks every path item (verify.ts
 * `verifyPathItem`): every folder above it held to `trustedRoot`, the row as
 * the ledger recorded it, protection and the keep list, its owner, no process
 * inside, and a bounded walk of the whole row that refuses another device, a
 * socket, a folder another user owns or others may write, and any change
 * within the kind's quiet window. Then, each failing closed (`checkWorktree`):
 *
 * 1. Git, asked fresh through the ledger's read-only reader with no kept
 *    answers and one deadline for every question, reads the row exactly as
 *    the request's fingerprint says (HEAD, upstream and status digest):
 *    clean, holding no stale lock, and a linked worktree of a registered
 *    repository.
 * 2. The pairing. `rev-parse` in the row names its git dir, common dir and
 *    top. Both git dirs are their own real paths, outside every folder the
 *    privacy guard keeps, this user's, and writable by no one else. Then
 *    `pairRowWithGitDirs` (pairing.ts, the one definition `clear_lock` uses
 *    too) holds them to the row by device and inode, and only a linked
 *    worktree passes: the git dir, its admin folder, a direct child of
 *    `<common>/worktrees`, whose own `gitdir` file names the row's `.git`, a
 *    regular file. Anything else refuses `path_changed`. Git's top is the row
 *    (a worktree's own config could name another). `worktree list`, run in
 *    the common dir, lists the row (by device and inode) once, as a linked
 *    worktree, at the HEAD status read; a row listed more than once refuses
 *    `unpaired`, and one it marks locked refuses `worktree_locked`, as git
 *    would without `--force`.
 * 3. A detached HEAD only when every commit it reaches is on a remote
 *    (`pushed`, git-evidence.ts): its commits have no branch to stay with,
 *    and an acknowledged `unpushed` does not change that.
 * 4. No commit only this worktree's HEAD reflog keeps goes with the admin
 *    folder (`reflogOnly`): each commit a HEAD entry moved to, and each one
 *    it moved from where the reflog breaks (the entry before moved somewhere
 *    else, as when an entry was deleted by hand), that no reflog which stays
 *    names (every reflog file under the common dir's `logs`, and the HEAD of
 *    every other worktree `worktree list` shows listed once, at a place no
 *    other entry shares and never marked prunable, matched through its admin
 *    folder's own `gitdir` file) must reach no commit outside every branch,
 *    tag and remote branch. A rebase's steps that write a commit or move to a
 *    rebase label (`reset`) name none: `pick`, `reword`, `edit`,
 *    `squash`, `fixup`, `continue`, `skip`, `merge` and `reset`, logged
 *    under `rebase` or, for the rebase a `pull` runs, under `pull`. Its start,
 *    finish, abort, a fast-forward and a checkout it runs are asked like any
 *    entry, and so is a merge or fast-forward `pull`, a branch named like a
 *    step included. So the step lets go only a commit that only those steps
 *    moved HEAD to: the copy at an edit stop, amended or split; an aborted
 *    rebase's picks; the last copy of a rebase run on a detached HEAD and
 *    then left. Those are the refs a worktree's removal leaves in place;
 *    `--all` is never asked, since it holds this worktree's own HEAD,
 *    `refs/worktree` and `refs/bisect` too. A symbolic ref among them that
 *    names anything else (`ORIG_HEAD`, `worktrees/<name>/ORIG_HEAD`)
 *    resolves through the worktree the count runs in, and a link among them,
 *    whether a loose ref, a namespace folder, `refs` or `packed-refs`, may
 *    lead to a file that goes with the row, as may an `objects` folder that
 *    is a link or names alternates, which would take the commits those refs
 *    keep; while one exists the step refuses `unverified`, whatever the row's
 *    own reflog holds. So does a link at any entry of `objects` or one level
 *    below it (a fan-out folder, `pack`, `info`, a loose object, a pack
 *    file), found by a bounded walk in the walks' window. A commit made on
 *    a detached HEAD and then left by a checkout or cherry-picked onto a
 *    branch, a merge `pull` made there and left, or the commits of a topic
 *    branch squash-merged and then deleted, refuse `reflog_only`. A commit a
 *    rewrite or a merge left on a branch never refuses; a commit a rewrite
 *    replaced can, when no branch keeps it (a topic rebased, merged
 *    fast-forward and deleted). Beyond the commits those steps alone moved
 *    to, the cost is a refusal, never a loss: a commit kept only by the stash, by
 *    another worktree's detached HEAD, or by a ref outside the branches, tags
 *    and remote branches (notes, replace, original, `refs/keep`) may refuse
 *    too. Its own reflog not read whole, a repository whose refs are in a
 *    reftable, or more than 64 such commits refuses `unverified`; any other
 *    reflog is read only to take commits off that list, so what of it cannot
 *    be trusted is passed over, but a folder on the way to one that is a link
 *    (`logs`, a folder below it, another worktree's `logs`) refuses
 *    `unverified`: a reflog read through it may go with the row and still
 *    take its commits off the list. Anything this step reads that gives an
 *    error but "not there" refuses `unverified` too: no answer is never read
 *    as nothing.
 * 5. The admin folder holds no ref of its own (`refs/worktree`,
 *    `refs/bisect`), whose commits may be nowhere else, nor a reflog one left
 *    under `logs/refs` when its ref was deleted by hand, which keeps its
 *    commits from gc as long as it stays, and a walk of it finds
 *    nothing on another device, nothing another user owns, and no checkout or
 *    credential name.
 * 6. Everything git ignores in the row, which git deletes without `--force`:
 *    each entry `ls-files --others --ignored --directory` lists is a
 *    dependency or build folder as the scanner names one
 *    (`classifyRepoOutput`), a `.DS_Store` file, or an untracked folder every
 *    entry of which is listed too. No entry has a credential name, and each
 *    dependency or build folder is walked as the runner walks an item, with no
 *    checkout and no credential name allowed inside and the walk's entry
 *    bound, in what is left of the row walk's time.
 *
 * The row walk (verify.ts) allows one `.git` name only, the row's own `.git`
 * file: git never lists a `.git` inside a tracked folder, so a repository
 * nested there is neither untracked nor ignored, and `worktree remove` would
 * delete it and its history. Any other refuses `checkout_inside`.
 *
 * Then the runner reads every BSD flag and ACL on the row and the admin
 * folder, whole, and on both their parents (`readWorktreeFlags`), and runs
 * the one write (`runWorktreeRemove`): in the common dir, with the reader's
 * environment and configuration and `core.hooksPath=/dev/null`, and only
 * where git.ts would run `status` itself (`guardedContentAllowed`), since git
 * runs `status` in the row before it deletes anything. That `status` is git's
 * last check that the row is clean, and the write pins every setting of the
 * repository's that would let it pass over a change: it lists untracked
 * files (`status.showUntrackedFiles`), reads no untracked cache, compares
 * file mode, inode, ctime and every other stat field (`core.fileMode`,
 * `core.checkStat`, `core.trustctime`), and tells names apart by case
 * (`core.ignoreCase`): a repository made on a case-insensitive volume says
 * `ignorecase=true`, and a linked worktree of it on a case-sensitive volume
 * would then pass over an untracked `A.TXT` beside a tracked `a.txt`. The
 * ledger's own reads keep the configuration they share (git.ts
 * `GIT_CONFIG_ARGS`), so its `status` passes over that file too; git's last
 * check, pinned, refuses.
 *
 * Not seen:
 * - A file git ignores, written into the row after the listing is read and
 *   before git deletes the row, goes with it, a credential-named one
 *   included.
 * - An `info/attributes` written into the common dir after the precondition
 *   reads that it has none (about 16 ms before the write starts), by someone
 *   who can already write the repository's config, can make a filter it names
 *   run in the write's `status`. git reads that file whatever the command
 *   line says; the precondition's read of the admin folder's own
 *   `info/attributes`, which git does not read, does no harm.
 * - A commit that only a rebase's steps that write a commit or move to a
 *   rebase label (`reset`) moved HEAD to
 *   goes with the admin folder, where the reflog would have kept it for 30
 *   days or more: only those steps name it, and the entry after them as where
 *   HEAD moved from. The copy at an edit stop, amended or split, an aborted
 *   rebase's picks, and the last copy of a rebase run on a detached HEAD and
 *   then left are such commits. A commit any other entry of this reflog moved
 *   HEAD to, a rebase's start, finish or checkout included, is asked.
 */
import { lstatSync, readdirSync, statSync, type Dirent, type Stats } from "node:fs";
import { dirname, join, sep } from "node:path";
import { resourceFingerprint, type ClassifierEvidence, type GitEvidence } from "../resources/classifier.ts";
import { createGitEvidenceSources, gatherGitEvidence, gitCaller, type GitCall, type GitEvidenceSources } from "../resources/git-evidence.ts";
import { GIT_CONFIG_ARGS, GIT_ENVIRONMENT, GIT_GLOBAL_ARGS, guardedContentAllowed, parseWorktreeList, revParseLines, type WorktreeEntry } from "../resources/git.ts";
import { runCapture, type CaptureResult } from "../resources/platform/exec.ts";
import type { ProcessSnapshot } from "../resources/platform/types.ts";
import type { PrivacyGuard } from "../resources/privacy.ts";
import { isCredentialName } from "../resources/protection.ts";
import type { ResourceRecord } from "../resources/store.ts";
import { classifyRepoOutput } from "../resources/tools/index.ts";
import type { MemberSkipReason } from "./audit.ts";
import { FIND, FLAG_PRIMARIES } from "./locks.ts";
import { pairRowWithGitDirs, samePlace } from "./pairing.ts";
import { readRegularFile } from "./regular-file.ts";
import { writableByOthers } from "./remove.ts";
import { PATH_ITEM_WALK_LIMITS, walkItem, type ItemChecks } from "./verify.ts";

/**
 * How long `git worktree remove` may take: a path item's removal bound, which
 * the row walk's entry bound is set to fit twice (verify.ts).
 */
export const WORKTREE_REMOVE_TIMEOUT_MS = PATH_ITEM_WALK_LIMITS.wallMs;

/** How long the one flag and ACL read may take: it reads the row whole, as many entries as its walk. */
export const WORKTREE_FLAG_READ_TIMEOUT_MS = 10_000;

/** The most entries the admin folder's walk may visit: it holds a few files and its HEAD's reflog. */
const ADMIN_ENTRIES_MAX = 10_000;

/** The calls asked here, each one the ledger's reader allows. */
const DIRS_CALL = ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"] as const;
const WORKTREES_CALL = ["worktree", "list", "--porcelain", "-z"] as const;
const IGNORED_CALL = ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"] as const;

/** A linked worktree checked and ready for git to remove. */
export interface WorktreeRemoval {
  row: string;
  /** Its admin folder, `<common>/worktrees/<name>`, which git removes with it. */
  admin: string;
  /** The repository's common dir, where the write runs. */
  common: string;
  head: string | null;
  /** Null for a detached HEAD. */
  branch: string | null;
}

export type WorktreeCheck = { ok: true; removal: WorktreeRemoval } | { ok: false; reason: MemberSkipReason };

export interface WorktreeCheckInput {
  record: ResourceRecord;
  /** The classification's fingerprint now, as the classifier made it (never the served one). */
  fingerprint: string;
  registeredCheckouts: readonly string[];
  guard: PrivacyGuard;
  uid: number;
  nowMs: number;
  snapshot: ProcessSnapshot | null;
  /** The row walk's checks; the admin folder and each ignored folder are walked with them, their own options and bounds set here. */
  checks: ItemChecks;
  /** When every walk here must be done, on `checks.clock`: the row walk's window. */
  walkEndsAt: number;
  /** The git binary; tests point it at Apple's or Homebrew's. */
  git?: string;
  /** How git is asked; a test hands in a slow or recording one. */
  sources?: GitEvidenceSources;
}

/**
 * What is at `path`, a link not followed: its stats; `"absent"` when nothing
 * is (ENOENT, and ENOTDIR when `notDirAbsent`, where a folder above it that is
 * not a folder means the same to git); or `"unreadable"`, which is no answer.
 * No error but those reads as "not there".
 */
function entryAt(path: string, notDirAbsent = false): Stats | "absent" | "unreadable" {
  try {
    return lstatSync(path);
  } catch (error) {
    return absence(error, notDirAbsent) ? "absent" : "unreadable";
  }
}

function absence(error: unknown, notDirAbsent = false): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || (notDirAbsent && code === "ENOTDIR");
}

/** The stats at `path`, for a check where nothing there and no answer both refuse. */
function statsOrNull(path: string): Stats | null {
  const entry = entryAt(path);
  return typeof entry === "string" ? null : entry;
}

/**
 * The evidence the fingerprint is made of for this row: its real path and
 * git's answers. `resourceFingerprint` reads nothing else of a worktree row;
 * every other field is null, so a field it began to read would change the
 * fingerprint, which refuses.
 */
function fingerprintEvidence(realPath: string, git: GitEvidence): ClassifierEvidence {
  return {
    realPath,
    stat: null,
    placement: null,
    keep: null,
    processInside: null,
    appRunning: null,
    credentialFiles: null,
    synced: null,
    ownerEndedAtMs: null,
    git,
    checkoutInside: null,
    restore: null,
    build: null,
    siblingExists: null,
    currentVersion: null,
    appRestartedSinceStaged: null,
  };
}

/** A git dir as git named it: its own real path, outside what the guard keeps, this user's, writable by no one else. */
function gitDirRefusal(folder: string, input: Pick<WorktreeCheckInput, "guard" | "uid">): MemberSkipReason | null {
  const resolved = input.guard.resolve(folder);
  if (resolved === null) return "protected";
  if (resolved !== folder) return "path_changed";
  const stats = statsOrNull(folder);
  if (stats === null || !stats.isDirectory()) return "path_changed";
  if (stats.uid !== input.uid) return "not_owned";
  if (writableByOthers(stats)) return "writable_by_others";
  return null;
}

/**
 * Whether `folder` holds a file at any depth: true when it does, false when
 * it holds folders only or is not there, null when it, or anything below it,
 * cannot be read, or it cannot be read whole within `entriesMax` entries.
 */
function holdsFile(folder: string, entriesMax: number): boolean | null {
  const stats = entryAt(folder);
  if (stats === "absent") return false;
  if (stats === "unreadable") return null;
  if (!stats.isDirectory()) return true;
  const folders = [folder];
  let visited = 0;
  while (folders.length > 0) {
    const at = folders.pop()!;
    let names: string[];
    try {
      names = readdirSync(at);
    } catch {
      return null;
    }
    for (const name of names) {
      visited += 1;
      if (visited > entriesMax) return null;
      const entry = statsOrNull(join(at, name));
      if (entry === null) return null;
      if (!entry.isDirectory()) return true;
      folders.push(join(at, name));
    }
  }
  return false;
}

export type IgnoredFolder = { path: string; stats: Stats; kind: "dependencies" | "build_output" };

/**
 * The entries `ls-files --others --ignored --exclude-standard --directory -z`
 * printed for `row`, each allowed (step 5 above), with the dependency and
 * build folders to walk; or the first reason one is not. A folder entry ends
 * in `/`. Git lists an untracked folder that holds only ignored entries, and
 * then those entries; such a folder is allowed only when every entry it holds
 * is listed.
 */
export function allowedIgnored(row: string, stdout: string): { ok: true; folders: IgnoredFolder[] } | { ok: false; reason: MemberSkipReason } {
  const refuse = (reason: MemberSkipReason) => ({ ok: false as const, reason });
  if (stdout.length === 0) return { ok: true, folders: [] };
  if (!stdout.endsWith("\0")) return refuse("unverified");
  const entries = stdout.slice(0, -1).split("\0");
  const listed = new Set(entries.map((entry) => (entry.endsWith("/") ? entry.slice(0, -1) : entry)));
  const folders: IgnoredFolder[] = [];
  for (const entry of entries) {
    const folder = entry.endsWith("/");
    const relative = folder ? entry.slice(0, -1) : entry;
    const parts = relative.split("/");
    if (parts.some((part) => part === "" || part === "." || part === "..")) return refuse("ignored_entry");
    const name = parts.at(-1)!;
    if (isCredentialName(name)) return refuse("holds_credentials");
    const path = join(row, relative);
    const stats = statsOrNull(path);
    // Git named it a moment ago: gone or unreadable now is no answer.
    if (stats === null) return refuse("unverified");
    if (!folder) {
      if (name === ".DS_Store" && stats.isFile()) continue;
      return refuse("ignored_entry");
    }
    if (!stats.isDirectory()) return refuse("ignored_entry");
    const output = classifyRepoOutput(row, relative);
    if (output !== null) {
      folders.push({ path, stats, kind: output.kind });
      continue;
    }
    let names: string[];
    try {
      names = readdirSync(path);
    } catch {
      return refuse("unverified");
    }
    if (names.length === 0 || !names.every((child) => listed.has(`${relative}/${child}`))) return refuse("ignored_entry");
  }
  return { ok: true, folders };
}

/** The most bytes of one reflog read, and the most reflog files read under `<common>/logs/refs`. */
const REFLOG_BYTES_MAX = 4 * 1024 * 1024;
const REFLOG_FILES_MAX = 4_096;
/** The most commits only this worktree's HEAD reflog names that git is asked about; more refuses. */
const REFLOG_CANDIDATES_MAX = 64;
/** The most loose refs step 4 reads for a symbolic one; past it, no answer. */
const LOOSE_REFS_MAX = 10_000;
/** A symbolic ref git resolves alike from every worktree: one naming a branch, tag or remote branch, segment by segment. */
const SHARED_SYMREF = /^ref:[ \t]*refs\/(?:heads|tags|remotes)(?:\/[^/\s.][^/\s]*)+\s*$/;
/** One reflog line: old and new object ids, the identity and time, and after a tab the message. */
const REFLOG_LINE = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) [^\t\n]*(?:\t(.*))?$/;
const ZERO_OID = /^0+$/;
/**
 * A rebase step that writes a commit, stops at one, or moves to a rebase label
 * (`reset`), under either command name: git logs the rebase a `pull` runs
 * under `pull`'s own name (`pull --rebase (pick): ...`), always with a space
 * before `(`. Its start, finish and abort, a fast-forward and a checkout it
 * runs write none and are not matched. Neither is git's merge-pull text after
 * the step (`Merge made by ...`, `Fast-forward`, `In-index merge`), which a
 * merge or fast-forward `pull` of a branch named like a step logs
 * (`pull origin (pick): Merge made by ...`).
 */
const REBASE_STEP = /^(?:rebase|pull)\b[^:]* \((?:pick|reword|edit|squash|fixup|continue|skip|merge|reset)\): (?!Merge made by |Fast-forward$|In-index merge$)/;
/** The most bytes of another worktree's `gitdir` file read. */
const GITDIR_BYTES_MAX = 4_096;

interface ReflogEntry {
  old: string;
  new: string;
  message: string;
}

/**
 * A reflog's entries, none when it is absent; null when it cannot be read
 * (`readRegularFile`'s `unreadable`), which is no answer. `strict`, for this
 * worktree's own: null too when it is not a regular file of this user's
 * within the bound, or a line is not a reflog line. Otherwise, for a reflog
 * that stays, what cannot be trusted is left out: such a reflog only takes
 * commits off the list git is asked about, so reading less of it can only add
 * questions.
 */
function reflogEntries(path: string, uid: number, strict: boolean): ReflogEntry[] | null {
  const read = readRegularFile(path, REFLOG_BYTES_MAX);
  if (read.kind === "absent") return [];
  if (read.kind === "other" && read.reason === "unreadable") return null;
  if (read.kind !== "file" || read.stats.uid !== uid) return strict ? null : [];
  const entries: ReflogEntry[] = [];
  for (const line of read.text.split("\n")) {
    if (line === "") continue;
    const match = REFLOG_LINE.exec(line);
    if (match === null) {
      if (strict) return null;
      continue;
    }
    entries.push({ old: match[1]!, new: match[2]!, message: match[3] ?? "" });
  }
  return entries;
}

/**
 * Regular files below `folder`, into `out`, up to the bound; false, no
 * answer, when a folder below it is a link, which may lead into what goes, or
 * when it or anything below it cannot be read, where a reflog that stays may
 * be. A link to a file, or one that names nothing, is passed over, never read
 * (`readRegularFile` opens without following it), and so is anything else.
 */
function reflogFiles(folder: string, out: string[]): boolean {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (error) {
    return absence(error);
  }
  for (const name of names) {
    if (out.length >= REFLOG_FILES_MAX) return true;
    const path = join(folder, name);
    const stats = entryAt(path);
    if (stats === "absent") continue;
    if (stats === "unreadable") return false;
    if (stats.isSymbolicLink()) {
      if (linkedTo(path) !== "elsewhere") return false;
    } else if (stats.isDirectory()) {
      if (!reflogFiles(path, out)) return false;
    } else if (stats.isFile()) {
      out.push(path);
    }
  }
  return true;
}

/** What the link at `path` names: a folder, anything else or nothing (`elsewhere`), or no answer. */
function linkedTo(path: string): "folder" | "elsewhere" | "unreadable" {
  try {
    return statSync(path).isDirectory() ? "folder" : "elsewhere";
  } catch (error) {
    return absence(error) ? "elsewhere" : "unreadable";
  }
}

/**
 * Whether no folder from `base` down through `parts` is a link, a reflog read
 * through one may be stored in what goes, and each could be looked at. One
 * that is not there, or below a file, is no link.
 */
function noLinkOnTheWay(base: string, parts: readonly string[]): boolean {
  let path = base;
  for (const part of parts) {
    path = join(path, part);
    const stats = entryAt(path, true);
    if (stats === "unreadable" || (stats !== "absent" && stats.isSymbolicLink())) return false;
  }
  return true;
}

/**
 * Whether every ref the count reads (`<common>/refs/heads`, `refs/tags`,
 * `refs/remotes` and `packed-refs`) is stored where it seems and resolves
 * alike from every worktree. False when `refs` or a namespace is not a real
 * folder, or `packed-refs` not a regular file: a link of git's own ref
 * storage may lead into the row or its admin folder, which go with it. False
 * too for a symbolic ref naming anything else (`ORIG_HEAD`,
 * `worktrees/<name>/ORIG_HEAD`, `refs/worktree/...`), which git resolves
 * through the worktree it is read in; for a loose ref that is a link, which
 * git may follow to such a file or into what goes; for anything but a regular
 * file or a folder; for a folder that cannot be listed; and past
 * `LOOSE_REFS_MAX`. A namespace with no folder holds no loose ref, and no
 * `packed-refs` no packed one; one that cannot be looked at is no answer.
 * Packed refs are never symbolic.
 */
function sharedRefsOnly(common: string): boolean {
  let seen = 0;
  const walk = (folder: string): boolean => {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    for (const name of names) {
      seen += 1;
      if (seen > LOOSE_REFS_MAX) return false;
      const path = join(folder, name);
      const stats = statsOrNull(path);
      if (stats?.isDirectory() === true) {
        if (!walk(path)) return false;
        continue;
      }
      if (stats?.isFile() !== true) return false;
      const read = readRegularFile(path, 4_096);
      if (read.kind !== "file") return false;
      if (read.text.startsWith("ref:") && !SHARED_SYMREF.test(read.text)) return false;
    }
    return true;
  };
  // git's own ref storage must be where it seems: read through a link, a ref kept in what goes would count as kept.
  // Not there is none of them; one that cannot be looked at is no answer.
  const stored = (path: string, kind: "folder" | "file"): boolean => {
    const stats = entryAt(path);
    if (typeof stats === "string") return stats === "absent";
    return kind === "folder" ? stats.isDirectory() : stats.isFile();
  };
  if (!stored(join(common, "refs"), "folder") || !stored(join(common, "packed-refs"), "file")) return false;
  return ["heads", "tags", "remotes"].every((space) => stored(join(common, "refs", space), "folder") && walk(join(common, "refs", space)));
}

/**
 * True when git's object store is where it seems: `<common>/objects` is a real
 * folder, and no `objects/info/alternates` names another. Read through a link
 * or an alternates entry, the objects a branch keeps may be stored in the row
 * or its admin folder and go with them, so a commit counted as kept would be
 * lost; with `objects` itself linked there, the whole repository would go.
 * What alternates names is not read: any alternates leaves no answer, and so
 * does an `objects/info` that cannot be looked into. The entries below
 * `objects` are `objectStoreRefusal`'s.
 */
function ownObjectStore(common: string): boolean {
  const objects = entryAt(join(common, "objects"));
  return typeof objects !== "string" && objects.isDirectory() && entryAt(join(common, "objects", "info", "alternates"), true) === "absent";
}

/** The most entries the object store's walk may visit: its own folders and what they hold, loose objects and packs. */
const OBJECT_ENTRIES_MAX = PATH_ITEM_WALK_LIMITS.entriesMax;

/**
 * Null when no entry of `<common>/objects`, nor any entry one level below it
 * (in a fan-out folder `objects/<xx>`, `pack` or `info`), is a link: through
 * one, a loose object, a pack or a whole fan-out folder that a kept commit
 * needs may be stored in the row or its admin folder and go with them. Git
 * stores nothing deeper. `unverified` for a link, a folder there that cannot
 * be read, or more than `OBJECT_ENTRIES_MAX` entries; `walk_incomplete`, as
 * the walks that share its window, once `endsAt` on `clock` has passed.
 */
function objectStoreRefusal(common: string, endsAt: number, clock: () => number): MemberSkipReason | null {
  const list = (folder: string): Dirent[] | null => {
    try {
      return readdirSync(folder, { withFileTypes: true });
    } catch {
      return null;
    }
  };
  let visited = 0;
  const refusal = (entry: Dirent): MemberSkipReason | null => {
    visited += 1;
    if (clock() >= endsAt) return "walk_incomplete";
    return visited > OBJECT_ENTRIES_MAX || entry.isSymbolicLink() ? "unverified" : null;
  };
  const objects = join(common, "objects");
  const top = list(objects);
  if (top === null) return "unverified";
  for (const entry of top) {
    const found = refusal(entry);
    if (found !== null) return found;
    if (!entry.isDirectory()) continue;
    const below = list(join(objects, entry.name));
    if (below === null) return "unverified";
    for (const inner of below) {
      const deeper = refusal(inner);
      if (deeper !== null) return deeper;
    }
  }
  return null;
}

/**
 * Step 4: true when a commit only this worktree's HEAD reflog names, where an
 * entry moved to or from, reaches a commit on no branch, tag or remote
 * branch; false when none does; null when that reflog could not be read whole
 * or is not this user's, the refs are in a reftable (no reflog file to read),
 * there are more than the bound of such commits, a ref the count reads may
 * resolve through this worktree or be stored in what goes (`sharedRefsOnly`,
 * asked whatever this reflog holds), the object store may be stored in what
 * goes (`ownObjectStore`, asked the same way), a folder on the way to a reflog
 * that stays is a link, anything read here cannot be read, or git gave no
 * answer.
 * A rebase's steps that write a commit or move to a rebase label (`reset`)
 * give none (`REBASE_STEP`); its start,
 * finish, abort, a fast-forward and a checkout it runs are asked like any
 * entry. An entry's old value is asked only where the reflog breaks, where it
 * is not the entry before's new value, skipped entries included: an entry
 * deleted by hand breaks it, and so does the first line, whose old value no
 * entry before names. So the check lets go only a commit that only those
 * steps moved HEAD to (the copy at an edit stop, amended or split; an aborted
 * rebase's picks; the last copy of a rebase run on a detached HEAD and then
 * left). Every reflog that stays (the common dir's, and the HEAD of every
 * other worktree in `worktrees`, listed once, at a place no other entry shares
 * and never marked prunable, matched through its admin folder's `gitdir` file)
 * is read only to take commits off the list.
 */
export async function reflogOnly(
  row: string,
  admin: { path: string; stats: Stats },
  common: string,
  uid: number,
  call: GitCall,
  worktrees: readonly WorktreeEntry[],
): Promise<boolean | null> {
  if (entryAt(join(common, "reftable")) !== "absent") return null;
  const own = reflogEntries(join(admin.path, "logs", "HEAD"), uid, true);
  if (own === null) return null;
  // A symbolic ref or a link among the refs counted may resolve through this worktree or into what goes: no answer while one
  // exists, even when this reflog names nothing to ask, since step 3 may have passed a detached HEAD on such a ref.
  if (!sharedRefsOnly(common)) return null;
  // The objects those refs keep must stay too: through a link or alternates, they may be stored in what goes.
  if (!ownObjectStore(common)) return null;
  // Where HEAD moved to, and where it moved from where the reflog breaks: an entry deleted by hand can leave a commit named
  // only as an old value. A rebase's steps that write a commit or move to a rebase label (`reset`) name none.
  const candidates = new Set<string>();
  let before: string | null = null;
  for (const entry of own) {
    const chained = entry.old === before;
    before = entry.new;
    if (REBASE_STEP.test(entry.message)) continue;
    if (!ZERO_OID.test(entry.new)) candidates.add(entry.new);
    if (!chained && !ZERO_OID.test(entry.old)) candidates.add(entry.old);
  }
  if (candidates.size === 0) return false;

  // Every reflog that stays: the common dir's HEAD, every ref's, and every other worktree's HEAD. A folder on the way that is a
  // link may lead into what goes, where a reflog would take commits off the list and then go with the row: no answer.
  if (!noLinkOnTheWay(common, ["logs", "refs"])) return null;
  const surviving = [join(common, "logs", "HEAD")];
  if (!reflogFiles(join(common, "logs", "refs"), surviving)) return null;
  // Another worktree's admin folder stays only while git lists it once, not main/bare/prunable, at a place no other entry
  // shares, through its own `gitdir` file: a prunable or duplicate entry goes at the next `git worktree prune`, and its reflog
  // with it (including a hand-copied admin folder, one pointing at the main checkout, or a case-folded alias).
  const pathCounts = new Map<string, number>();
  const placeCounts = new Map<string, number>();
  const places = worktrees.map((entry) => {
    const at = entryAt(entry.path);
    return typeof at === "string" ? at : `${at.dev}:${at.ino}`;
  });
  worktrees.forEach((entry, index) => {
    const gitfile = `${entry.path}/.git`;
    pathCounts.set(gitfile, (pathCounts.get(gitfile) ?? 0) + 1);
    const place = places[index]!;
    if (place !== "absent" && place !== "unreadable") placeCounts.set(place, (placeCounts.get(place) ?? 0) + 1);
  });
  const staying = new Set(
    worktrees
      .filter((entry, index) => {
        if (entry.main || entry.bare || entry.prunable) return false;
        if (pathCounts.get(`${entry.path}/.git`) !== 1) return false;
        const place = places[index]!;
        return place === "absent" || (place !== "unreadable" && placeCounts.get(place) === 1);
      })
      .map((entry) => `${entry.path}/.git`),
  );
  let others: string[];
  try {
    others = readdirSync(join(common, "worktrees"));
  } catch (error) {
    if (!absence(error)) return null;
    others = [];
  }
  for (const name of others) {
    const other = join(common, "worktrees", name);
    const stats = entryAt(other);
    if (stats === "unreadable") return null;
    if (stats === "absent" || !stats.isDirectory() || samePlace(stats, admin.stats)) continue;
    const gitdir = readRegularFile(join(other, "gitdir"), GITDIR_BYTES_MAX);
    if (gitdir.kind === "other" && gitdir.reason === "unreadable") return null;
    // git trims the file's trailing white space as it reads it.
    if (gitdir.kind !== "file" || gitdir.stats.uid !== uid || !staying.has(gitdir.text.replace(/[ \t\n\v\f\r]+$/, ""))) continue;
    if (!noLinkOnTheWay(other, ["logs"])) return null;
    surviving.push(join(other, "logs", "HEAD"));
  }
  for (const path of surviving) {
    const entries = reflogEntries(path, uid, false);
    if (entries === null) return null;
    for (const entry of entries) {
      candidates.delete(entry.old);
      candidates.delete(entry.new);
    }
  }
  if (candidates.size > REFLOG_CANDIDATES_MAX) return null;
  for (const oid of candidates) {
    // Only refs the removal leaves in place: never `--all`, which holds this worktree's own HEAD, refs/worktree and refs/bisect.
    const counted = await call(row, ["rev-list", "--count", oid, "--not", "--branches", "--tags", "--remotes"]);
    if (counted === null || counted.status !== 0 || !/^\d+\n?$/.test(counted.stdout)) return null;
    if (Number.parseInt(counted.stdout, 10) > 0) return true;
  }
  return false;
}

/**
 * Steps 1 to 6 above, for `row`, which `verifyPathItem` has already checked
 * as an item at its own real path. Git is asked first, every question sharing
 * one deadline; the walks come last.
 */
export async function checkWorktree(row: string, input: WorktreeCheckInput): Promise<WorktreeCheck> {
  const refuse = (reason: MemberSkipReason): WorktreeCheck => ({ ok: false, reason });
  const sources =
    input.sources ??
    createGitEvidenceSources({ registeredCheckouts: input.registeredCheckouts, guard: input.guard, cache: null, ...(input.git === undefined ? {} : { git: input.git }) });
  const call = gitCaller(sources);

  // 1. Git reads the row as the request's fingerprint says, clean, a linked worktree of a registered repository.
  const git = await gatherGitEvidence(row, sources, input.snapshot, input.nowMs, call);
  if (git === null) return refuse("unverified");
  if (resourceFingerprint(input.record, fingerprintEvidence(row, git)) !== input.fingerprint) return refuse("git_changed");
  if (!git.linked || !git.linkedToRegistered) return refuse("unpaired");
  if (git.dirty) return refuse("dirty");
  if (git.staleLocks !== 0) return refuse("unverified");

  // Every other question git answers, before any file is read.
  const dirs = await call(row, DIRS_CALL);
  const lines = dirs === null || dirs.status !== 0 ? null : revParseLines(dirs.stdout, 3);
  if (lines === null) return refuse("unverified");
  const [admin, common, top] = lines as [string, string, string];
  const listing = await call(common, WORKTREES_CALL);
  const worktrees = listing === null || listing.status !== 0 ? null : parseWorktreeList(listing.stdout);
  if (worktrees === null) return refuse("unverified");
  const ignored = await call(row, IGNORED_CALL);
  if (ignored === null || ignored.status !== 0) return refuse("unverified");

  // 2. The pairing, by device and inode, once each git dir is a real folder of this user's.
  for (const folder of [admin, common]) {
    const refusal = gitDirRefusal(folder, input);
    if (refusal !== null) return refuse(refusal);
  }
  const paired = pairRowWithGitDirs(row, admin, common, input.uid);
  if (!paired.ok) return refuse(paired.reason);
  if (paired.kind !== "linked") return refuse("unpaired");
  const rowStats = statsOrNull(row);
  if (!samePlace(statsOrNull(top), rowStats)) return refuse("path_changed");
  const adminStats = statsOrNull(admin);
  if (adminStats === null) return refuse("path_changed");
  const entries = worktrees.filter((entry) => samePlace(statsOrNull(entry.path), rowStats));
  if (entries.length !== 1) return refuse("unpaired");
  const listed = entries[0]!;
  if (listed.main || listed.bare || listed.prunable) return refuse("unpaired");
  if (listed.locked) return refuse("worktree_locked");
  if (listed.head !== git.head) return refuse("git_changed");

  // 3. A detached HEAD's commits have no branch to stay with.
  if (listed.branch === null && git.pushed !== true) return refuse("detached");

  // 4. No commit only this worktree's HEAD reflog names, reaching one on no branch, tag or remote branch, goes with the admin folder;
  // a commit only a rebase's commit-writing steps (`REBASE_STEP`) name is not asked.
  const reflog = await reflogOnly(row, { path: admin, stats: adminStats }, common, input.uid, call, worktrees);
  if (reflog !== false) return refuse(reflog === null ? "unverified" : "reflog_only");
  // The refs counted keep their objects only while no link below `objects` may store them in what goes; in the walks' window.
  const objectsFound = objectStoreRefusal(common, input.walkEndsAt, input.checks.clock);
  if (objectsFound !== null) return refuse(objectsFound);

  // 5. The admin folder: no ref of its own, nor a reflog a per-worktree ref left, and nothing below it on another device,
  // another user's, or so named.
  for (const folder of [join(admin, "refs"), join(admin, "logs", "refs")]) {
    const refs = holdsFile(folder, ADMIN_ENTRIES_MAX);
    if (refs !== false) return refuse(refs === null ? "unverified" : "worktree_refs");
  }
  const walk = (path: string, stats: Stats, options: Pick<ItemChecks, "credentialNames" | "keptInside">, entriesMax: number): MemberSkipReason | null => {
    const wallMs = input.walkEndsAt - input.checks.clock();
    if (wallMs <= 0) return "walk_incomplete";
    const found = walkItem(path, stats, { ...input.checks, ...options, checkoutNames: "refuse", walk: { entriesMax, wallMs } });
    return found.found ?? (found.complete ? null : "walk_incomplete");
  };
  // Every path in it holds a `.git`, which protection names source: only the walk's own checks apply.
  const adminFound = walk(admin, adminStats, { credentialNames: "skip", keptInside: "ignore" }, ADMIN_ENTRIES_MAX);
  if (adminFound !== null) return refuse(adminFound);

  // 6. What git ignores, which goes with the row.
  const allowed = allowedIgnored(row, ignored.stdout);
  if (!allowed.ok) return refuse(allowed.reason);
  for (const folder of allowed.folders) {
    const found = walk(folder.path, folder.stats, { credentialNames: "skip", keptInside: "refuse" }, PATH_ITEM_WALK_LIMITS.entriesMax);
    if (found !== null) return refuse(found);
  }
  return { ok: true, removal: { row, admin, common, head: git.head, branch: listed.branch } };
}

/** A path as `find -path` matches it exactly: its pattern is fnmatch's, where `*`, `?`, `[` and `\` stand for others. */
function literalPattern(path: string): string {
  return path.replace(/[\\*?[\]]/g, "\\$&");
}

/**
 * Whether the row or the admin folder, at any depth, or either one's parent,
 * itself only, carries a BSD flag or an ACL that stops a removal: `clear`
 * when none does, `flagged` when one does, null when `find` gave no whole
 * answer in time. One `find`: each parent is read and pruned, the row and the
 * admin folder read whole, staying on each one's device.
 */
export async function readWorktreeFlags(removal: Pick<WorktreeRemoval, "row" | "admin">, timeoutMs: number): Promise<"clear" | "flagged" | null> {
  const parents = [dirname(removal.row), dirname(removal.admin)];
  const whole = [removal.row, removal.admin];
  if (![...parents, ...whole].every((path) => path.startsWith(sep))) return null;
  const args = [
    "-x",
    ...parents,
    ...whole,
    "(",
    "(",
    "-path",
    literalPattern(parents[0]!),
    "-o",
    "-path",
    literalPattern(parents[1]!),
    ")",
    "-prune",
    ...FLAG_PRIMARIES,
    "-print",
    ")",
    "-o",
    ...FLAG_PRIMARIES,
    "-print",
  ];
  const answer = await runCapture(FIND, args, { timeoutMs, maxBytes: 64 * 1024 });
  if (answer === null || answer.status !== 0) return null;
  return answer.stdout.length === 0 ? "clear" : "flagged";
}

/**
 * Whether git may run the write: the precondition `status` runs under
 * (git.ts), asked in the row, so of both the admin folder and the common dir,
 * the two git dirs git's own `status` reads in the row.
 */
export function worktreeGuarded(
  removal: Pick<WorktreeRemoval, "row">,
  options: { guard: PrivacyGuard; timeoutMs: number; git?: string },
): Promise<boolean> {
  return guardedContentAllowed(removal.row, { timeoutMs: options.timeoutMs, guard: options.guard, ...(options.git === undefined ? {} : { git: options.git }) }, options.guard);
}

/**
 * What the write pins for git's own last check, the `status` `worktree
 * remove` runs in the row (builtin/worktree.c `check_clean_worktree`): each
 * repository setting that would let it pass over an untracked file or a
 * change, set so that it sees every one. Values given with `-c` reach that
 * `status` through `GIT_CONFIG_PARAMETERS`, ahead of the repository's own.
 * Each can only make git refuse more: a file system whose modes or stat
 * fields cannot be trusted reads as changed, and a tracked file renamed only
 * by case outside git reads as removed and untracked; git refuses either.
 */
export const WORKTREE_STATUS_PINS: readonly string[] = [
  "-c",
  "status.showUntrackedFiles=normal",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.fileMode=true",
  "-c",
  "core.checkStat=default",
  "-c",
  "core.trustctime=true",
  "-c",
  "core.ignoreCase=false",
];

/**
 * The write's arguments: the reader's global options and configuration, no
 * hook, git's last check pinned, and `worktree remove` without `--force`,
 * run in the common dir, the row after `--`.
 */
export function worktreeRemoveArgs(removal: Pick<WorktreeRemoval, "row" | "common">): string[] {
  return [...GIT_GLOBAL_ARGS, "-C", removal.common, ...GIT_CONFIG_ARGS, "-c", "core.hooksPath=/dev/null", ...WORKTREE_STATUS_PINS, "worktree", "remove", "--", removal.row];
}

/**
 * The one write: git removes the row and its admin folder. Null when git did
 * not finish within `timeoutMs` (its whole process group is killed) or could
 * not start. Git exits 128 when it refuses before deleting anything.
 */
export function runWorktreeRemove(removal: Pick<WorktreeRemoval, "row" | "common">, options: { timeoutMs: number; git?: string }): Promise<CaptureResult | null> {
  return runCapture(options.git ?? "git", worktreeRemoveArgs(removal), { timeoutMs: options.timeoutMs, maxBytes: 64 * 1024, env: GIT_ENVIRONMENT });
}
