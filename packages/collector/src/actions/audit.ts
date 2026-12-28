/**
 * The runner's local audit (ADR 011 decision 8c): `~/.seorak/actions/audit.jsonl`.
 *
 * One JSON line before each item the runner acts on, one after, one per
 * request, one per run that finds remainders, one or more per run that drops
 * gone entries from the remainder journal (`journal_pruned`, below), and one
 * per run whose bounds were raised (`seorak reclaim run --max`, at a terminal
 * only), naming them.
 * For `trash` the "before" line's `setAside` is the item's staged path, and
 * the "after" line's outcome is `trashed` with the bytes the walk counted as
 * `bytesTrashed` (nothing is freed until the Trash is emptied, so
 * `bytesFreed` is 0); an item the tool did not move is `skipped` as
 * `trash_failed`, naming where it stays staged.
 * For `clean` through a tool's own prune (prune.ts) the "before" line's
 * `setAside` is the item itself, which nothing moves, and it names the exact
 * command; the "after" line's outcome is `pruned` with the tool's exit status
 * and `bytesFreed` 0, since what the tool removed is never counted here.
 * Neither file records where an item lands in the Trash. A line that cannot be
 * written stops the run before the item is touched, so nothing is ever acted
 * on without its "before" line. The file names local paths: it never leaves
 * this machine, and no read, MCP tool, or upload serves it. The runner only
 * appends to it and never reads a line of it back, so its size can never
 * stop a run. At a run's start, once the run holds its lock and before its
 * first line, a file of `AUDIT_ROTATE_BYTES` (4 MiB) or more is renamed aside
 * to `audit-<UTC stamp>.jsonl` beside it (`rotateAuditIfDue`), so one run's
 * lines never span two files: linked under the new name, never replacing
 * one, then unlinked from the old. Nothing is truncated or deleted, every
 * rotated file is kept, and a rotation that fails leaves the file as it is
 * and stops nothing. A file group or others may write is not rotated: every
 * reader refuses such a file, so it stays where the run's own check tightens
 * it, and a later run rotates it. Owned rotated files loosened after rotation
 * are also tightened back to 0600 at run start (`tightenRotatedAudits`) so
 * their lines stay readable. Every file is read through audit-files.ts. One reader
 * takes from them what is no path: the footprint's `drained` (drained.ts)
 * reads their newest tails for each drain's time, layer and freed bytes, and
 * serves those three with a minted project ref, nothing else.
 *
 * Appends open the file without following a link, as a regular file this user
 * owns, and tighten it to 0600. Each line is one `write` of the whole line.
 *
 * Beside it, `remainders.jsonl` is the runner's own record of what it set
 * aside: an "open" line before each rename, a "close" line once the set-aside
 * entry is gone. For `trash` the location is the item's stage folder
 * (trash.ts), opened before the folder is made and closed once it is gone. Every run reads it, names each open entry still on disk as a
 * remainder (a partial removal, a run that stopped between the rename and
 * its "after" line, or an entry that took a member's place), and rewrites it
 * to just those, so it stays small. It records new locations only directly in
 * a folder this run sets aside in (a configured temp root, a registered
 * checkout's top, a catalog cache's parent, or an agent data root's folder). A location in a folder this
 * run does not set aside in (a shell's `TMPDIR` is not the LaunchAgent's) is
 * kept as it is, unreported, for a run that has that folder again, until it
 * is gone: once looking at it finds it, or a folder above it, not there
 * (`remainderGone`), it holds nothing to report and leaves the journal, and
 * the run's `journal_pruned` lines name it before the rewrite. Nothing is
 * read inside such an entry, and no folder is ever touched. Two exceptions,
 * opened, kept and reported wherever they are, since no
 * run's roots hold them: a lock `clear_lock` sets aside sits in the git dir
 * git named for it, and its line carries `gitDir: true` (locks.ts); and
 * `remove_worktree` removes nothing it set aside, so it opens the row and its
 * admin folder themselves, each line carrying `worktree: true`, before git
 * runs, and closes each one git removed (worktree.ts).
 * The rewrite is synced to disk before it takes the journal's place.
 */
import { type BigIntStats, closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import type { ResourceFixAction, ResourceKind, ResourceScope } from "@seorak/types";
import { actionAuditPath, rotatedAuditName } from "../paths.ts";
import { AUDIT_ROTATE_BYTES, listRotatedAudits } from "./audit-files.ts";
import type { ActionRequestSource } from "./inbox.ts";
import { SET_ASIDE_PREFIX } from "./remove.ts";
import { TRASH_STAGE_PREFIX } from "./trash.ts";

/** Why a member was left untouched. */
export type MemberSkipReason =
  | "name_changed"
  | "path_changed"
  | "outside_roots"
  | "gone"
  | "symlink"
  | "not_owned"
  | "writable_by_others"
  | "replaced"
  | "mount_point"
  | "protected"
  | "in_use_unknown"
  | "in_use"
  | "walk_incomplete"
  /** It holds more entries than one removal is sure to finish, so it is left whole. */
  | "too_large"
  | "checkout_inside"
  | "holds_credentials"
  | "recently_active"
  | "byte_limit"
  | "set_aside_failed"
  /** A live session owns the item, or worked in it (owner.ts). */
  | "owner_live"
  /** git tracks a file inside a dependency or build folder. */
  | "tracked_inside"
  /** Nothing proves it comes back: not ignored, no tracked lockfile, or the catalog's sibling is gone. */
  | "not_reproducible"
  /** git does not ignore a build folder. */
  | "dirty"
  /** git, or the catalog's sibling check, could not answer. */
  | "unverified"
  /** The trash tool did not move the staged item; it stays staged, never renamed back (trash.ts). */
  | "trash_failed"
  /**
   * A git process runs somewhere on this machine, in any folder: `clear_lock`
   * waits until none does, since a git process can hold a lock from any
   * folder (locks.ts). A running `git fsmonitor--daemon` holds it back too.
   */
  | "git_running"
  /** What was set aside was not the lock checked: put back, or left aside when git took the name again (locks.ts). */
  | "lock_changed"
  /** A BSD flag or an ACL that would stop the removal, on the item or the folder holding it, or no answer to that read. */
  | "flagged"
  /** A file with another name elsewhere: removing this one would not free it. */
  | "hard_linked"
  /** Not a regular file where one was expected. */
  | "not_regular"
  /** git reads the worktree now otherwise than the request's fingerprint says: its HEAD, upstream or status (worktree.ts). */
  | "git_changed"
  /** git does not name the row a linked worktree of a registered repository, or its own worktree list does not show the row as one (worktree.ts). */
  | "unpaired"
  /** `git worktree lock` keeps the worktree; git itself refuses to remove it without `--force`. */
  | "worktree_locked"
  /** A detached HEAD reaching a commit on no remote: removing the worktree would lose it. */
  | "detached"
  /**
   * Refs only this worktree holds (`refs/worktree`, `refs/bisect`), or a reflog one of them left: their commits may be
   * nowhere else.
   */
  | "worktree_refs"
  /**
   * A commit this worktree's HEAD reflog names, moved to, or moved from where
   * the reflog breaks, that no reflog which stays names and that reaches a
   * commit on no branch, tag or remote branch (worktree.ts `reflogOnly`):
   * removing the worktree deletes that reflog with its admin folder, and git
   * may then prune what nothing else keeps. A commit made on a detached HEAD
   * and left is one; the commits of a topic branch squash-merged and deleted
   * are others, gone though their changes are on the branch as one commit. A
   * rebase's steps that write a commit or move to a rebase label (`reset`) are
   * not asked; its start, finish,
   * abort, a fast-forward and a checkout it runs are. So the check lets go
   * only a commit that only those steps moved HEAD to: an edit stop's copy,
   * amended or split; an aborted rebase's picks; the last copy of a rebase
   * run on a detached HEAD and then left. Some would stay and refuse anyway,
   * a refusal, never a loss: a commit kept only by the stash, by another worktree's
   * detached HEAD, or by a ref outside the branches, tags and remote
   * branches.
   */
  | "reflog_only"
  /** Something git ignores in the worktree that is not a dependency or build folder, an untracked folder holding only those, or `.DS_Store`. */
  | "ignored_entry"
  /** The repository could make git run a filter: another object format, an `info/attributes` file, or no answer (git.ts guardedContentAllowed). */
  | "unguarded"
  /** git refused the removal before deleting anything (it exited 128), so nothing was removed. */
  | "git_refused"
  /** No binary Seorak trusts is at any of the tool prune's declared places (prune-tool.ts). */
  | "tool_unavailable"
  /** The tool's own prune exited with a status other than 0, could not start, wrote past its output bound, or was killed before it exited. */
  | "prune_failed"
  /** The tool's own prune outlived its bound and was stopped with everything it started; what it removed stays removed. */
  | "prune_timeout";

/** How a request ended. */
export type RequestOutcome = "done" | "skipped" | "expired" | "invalid" | "bounded" | "abandoned" | "failed";

/** Why a request ended the way it did; null when it ran to the end. */
export type RequestReason =
  | "not_offered"
  | "not_built"
  | "ledger_unavailable"
  | "gone"
  | "stale_fingerprint"
  | "protected"
  | "state_changed"
  | "unacknowledged"
  | "owner_live"
  | "expired"
  | "invalid"
  | "item_limit"
  | "time_limit"
  | "audit_unavailable"
  | "lock_lost"
  /** The trash tool handed to this run is not one it may trust (trash.ts). */
  | "trash_unavailable"
  | "error";

/** What a request was, for the lines that name it. Local only. */
export interface AuditRequestContext {
  requestRef: string;
  resourceId: string | null;
  kind: ResourceKind | null;
  scope: ResourceScope | null;
  repoId: string | null;
  action: ResourceFixAction | null;
  source: ActionRequestSource | null;
}

export type AuditLine =
  | ({
      phase: "before";
      location: string;
      /**
       * Where the member is renamed to before removal; an open remainder until
       * its "after" line closes it. For `remove_worktree`, the row itself, which
       * git removes where it is.
       */
      setAside: string;
      inode: number;
      device: number;
      privateBytes: number;
      /**
       * The ledger's private size for the item when the runner took the
       * request (the group member's, for a temp group); null when the ledger
       * never measured it or holds it due for re-measuring, and always null
       * for `clear_lock`. Due is the scanner's own rule for a path or
       * worktree row (store.ts `sizeDue`, read against the lstat the checks
       * took) and the ledger's mark for a temp group member. `trash`, never
       * a drain, carries the size last stored, however old. The footprint's
       * `drained` (drained.ts) reports the smaller of this and what the
       * removal counted, so blocks an APFS clone shared when the ledger
       * measured never read as freed space.
       */
      ledgerPrivateBytes: number | null;
      /** `remove_worktree` only: the admin folder git removes with the row, also an open remainder, and the HEAD and branch it had. */
      worktree?: { admin: string; head: string | null; branch: string | null };
      /** A tool's own prune only: the exact command run, with `setAside` the item itself and no remainder opened. */
      prune?: { file: string; args: readonly string[] };
    } & AuditRequestContext)
  | {
      phase: "after";
      requestRef: string;
      location: string;
      outcome: "removed" | "partial" | "trashed" | "pruned" | "skipped";
      reason: MemberSkipReason | null;
      setAside: string | null;
      bytesFreed: number;
      /** What a trashed item held, by the walk's count; 0 for every other outcome. */
      bytesTrashed: number;
      /** A tool's own prune only: its exit status, null when it was stopped or never exited. */
      exitStatus?: number | null;
      error: string | null;
    }
  | ({
      phase: "request";
      outcome: RequestOutcome;
      reason: RequestReason | null;
      removed: number;
      partial: number;
      bytesFreed: number;
      pruned: number;
      trashed: number;
      bytesTrashed: number;
      skipped: Partial<Record<MemberSkipReason, number>>;
      left: number;
    } & AuditRequestContext)
  | { phase: "remainders"; locations: string[] }
  | {
      /**
       * Entries outside this run's roots that are gone (`remainderGone`),
       * dropped from the remainder journal; written before the journal is
       * rewritten, so none leaves it unrecorded. A rewrite that then fails
       * leaves them for the next run to drop and record again. One run's drops
       * may take several lines, in order (`journalPrunedLines`), so that every
       * line stays one every reader takes; `count` is the line's own.
       */
      phase: "journal_pruned";
      count: number;
      locations: string[];
    }
  | {
      /** A run whose bounds were raised past `RECLAIM_RUN_LIMITS` (runner.ts): the bounds it ran under, and which were raised. */
      phase: "bounds";
      items: number;
      bytes: number;
      wallMs: number;
      raised: ("items" | "bytes" | "wallMs")[];
    };

/** The audit cannot be written; the run stops before touching anything else. */
export class ActionAuditUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionAuditUnavailableError";
  }
}

export interface AuditWriter {
  readonly path: string;
  append(line: AuditLine): void;
}

/** A writer for one run's lines, each stamped with the run and the time. */
export function auditWriter(directory: string, runId: string, now: () => Date, uid: number): AuditWriter {
  const path = actionAuditPath(directory);
  return {
    path,
    append(line) {
      appendAuditLine(path, { v: 1, at: now().toISOString(), runId, ...line }, uid);
    },
  };
}

/** Open `path` to append, as a regular file `uid` owns, tightened to 0600; or throw `ActionAuditUnavailableError`. */
function openForAppend(path: string, uid: number, what: string): number {
  let descriptor: number;
  try {
    // Non-blocking, so a FIFO put here fails or is refused instead of holding the run.
    descriptor = openSync(
      path,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
  } catch (error) {
    throw new ActionAuditUnavailableError(`${what} cannot be opened: ${(error as Error).message}`);
  }
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) throw new ActionAuditUnavailableError(`${what} is not a regular file`);
    if (stats.uid !== uid) throw new ActionAuditUnavailableError(`${what} belongs to another user`);
    if ((stats.mode & 0o077) !== 0) fchmodSync(descriptor, 0o600);
  } catch (error) {
    closeSync(descriptor);
    if (error instanceof ActionAuditUnavailableError) throw error;
    throw new ActionAuditUnavailableError(`${what} cannot be written: ${(error as Error).message}`);
  }
  return descriptor;
}

/** Append one line, or throw `ActionAuditUnavailableError`; never through a link, never to another user's file. */
export function appendAuditLine(path: string, value: object, uid: number, what = "the action audit"): void {
  const descriptor = openForAppend(path, uid, what);
  try {
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
    const written = writeSync(descriptor, bytes, 0, bytes.length);
    if (written !== bytes.length) throw new ActionAuditUnavailableError(`${what} took part of a line`);
  } catch (error) {
    if (error instanceof ActionAuditUnavailableError) throw error;
    throw new ActionAuditUnavailableError(`${what} cannot be written: ${(error as Error).message}`);
  } finally {
    closeSync(descriptor);
  }
}

/** Throw `ActionAuditUnavailableError` unless the audit could take a line now. Writes nothing. */
export function checkAuditWritable(path: string, uid: number): void {
  closeSync(openForAppend(path, uid, "the action audit"));
}

/** What `rotateAuditIfDue` did; the run goes on whatever it is. */
export type AuditRotation = "not_due" | "rotated" | "finished" | "left" | "failed";

/** `path`'s own entry, never through a link; null when nothing is there. Any other failure throws. */
function entryOrAbsent(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Whether `path` is now the same file as `file`; false when it cannot be looked at. */
function sameFileAt(path: string, file: BigIntStats): boolean {
  try {
    const stats = lstatSync(path, { bigint: true });
    return stats.dev === file.dev && stats.ino === file.ino;
  } catch {
    return false;
  }
}

/**
 * At a run's start, once it holds the lock and before its first line: rename
 * an audit of `AUDIT_ROTATE_BYTES` or more aside to `rotatedAuditName(now)` in
 * the same folder, so one run's lines never span two files. The new name is
 * linked first, which fails rather than replace a name that is taken (then
 * `-1` to `-9` are tried, then it gives up this run), and the old name is
 * unlinked only while the file has exactly those two names. Nothing is
 * truncated, replaced or deleted, and the link keeps the file's mode.
 *
 * A file group or others may write is left where it is, past the size or in
 * the crash window below: every reader refuses one (audit-files.ts), and
 * `checkAuditWritable`, which comes next, tightens it to 0600 (a crash twin
 * too, being the same file) so a later run rotates it. Owned rotated files
 * loosened after rotation are tightened separately at run start by
 * `tightenRotatedAudits`.
 *
 * A crash between the two steps leaves one file under two names. A later run
 * finishes that rotation, whatever the size, only when a rotated name in the
 * folder is the same file (device and inode); otherwise it leaves both names
 * and rotates nothing, so no name is unlinked unless its data has another
 * known name. Anything that is not a regular file this user owns is left for
 * `checkAuditWritable` to refuse. Never throws: a rotation that fails leaves
 * the file as it is, the run appends to it, and the next run tries again.
 */
export function rotateAuditIfDue(path: string, uid: number, now: Date): AuditRotation {
  try {
    const file = entryOrAbsent(path);
    if (file === null || !file.isFile() || file.uid !== BigInt(uid)) return "not_due";
    // The write bits every reader refuses: left for this run's check to tighten, and rotated by a later run.
    if ((file.mode & 0o022n) !== 0n) return "left";
    const folder = dirname(path);
    if (file.nlink !== 1n) {
      if (file.nlink !== 2n || !listRotatedAudits(folder).some((rotated) => sameFileAt(rotated.path, file))) return "left";
      unlinkSync(path);
      return "finished";
    }
    if (file.size < BigInt(AUDIT_ROTATE_BYTES)) return "not_due";
    for (let suffix = 0; suffix <= 9; suffix += 1) {
      const target = join(folder, rotatedAuditName(now, suffix));
      try {
        linkSync(path, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        return "failed";
      }
      // Only the file it looked at, now under exactly the two names, loses its old one.
      const after = entryOrAbsent(path);
      if (after === null || after.nlink !== 2n || after.dev !== file.dev || after.ino !== file.ino || !sameFileAt(target, file)) return "left";
      unlinkSync(path);
      return "rotated";
    }
    return "failed";
  } catch {
    return "failed";
  }
}

/**
 * At a run's start, beside `rotateAuditIfDue`: tighten each listed rotated
 * audit file this user owns back to 0600 through an `O_RDONLY | O_NOFOLLOW |
 * O_NONBLOCK` descriptor, so a rotated file loosened after rotation (for
 * example by `chmod -R g+w`) heals and stays readable. Never throws: symlinks,
 * non-regular entries, foreign-owned files, and per-file I/O errors fail soft.
 */
export function tightenRotatedAudits(path: string, uid: number): number {
  const folder = dirname(path);
  try {
    const dirStats = lstatSync(folder);
    if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) return 0;
  } catch {
    return 0;
  }
  let tightened = 0;
  for (const rotated of listRotatedAudits(folder)) {
    let descriptor: number | null = null;
    try {
      descriptor = openSync(
        rotated.path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const stats = fstatSync(descriptor);
      if (!stats.isFile() || stats.uid !== uid) continue;
      if ((stats.mode & 0o077) !== 0) {
        fchmodSync(descriptor, 0o600);
        tightened += 1;
      }
    } catch {
      // Fail soft on symlinks, foreign or unreadable files, and transient errors.
    } finally {
      if (descriptor !== null) {
        try {
          closeSync(descriptor);
        } catch {
          // Best-effort close.
        }
      }
    }
  }
  return tightened;
}

/**
 * Whether a remainder journal entry is gone: looking at it fails because it,
 * or a folder above it, is not there (ENOENT), or a folder above it is not a
 * folder (ENOTDIR). Anything else, an entry found (a link included) or an
 * error such as EACCES, says nothing of the kind. Only the entry is looked
 * at; nothing inside it is read, and nothing is changed.
 */
export function remainderGone(location: string, lstat: (path: string) => unknown = lstatSync): boolean {
  try {
    lstat(location);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

/** The longest line the remainder journal reads; a longer one is skipped, never an error. */
const REMAINDER_LINE_MAX_BYTES = 16 * 1024;

/**
 * The most a `journal_pruned` line's locations take, as JSON: half the 64 KiB
 * every audit reader takes a line up to (audit-files.ts), the rest left for
 * the line's own fields. A location the remainder journal holds is at most
 * `REMAINDER_LINE_MAX_BYTES`, so every line takes at least one.
 */
const JOURNAL_PRUNED_LOCATION_BYTES = 32 * 1024;

/**
 * The `journal_pruned` lines for `locations`, in order: each names as many as
 * fit in `JOURNAL_PRUNED_LOCATION_BYTES` and says its own count. None for no
 * location. A single location past the bound, which the journal never holds,
 * still gets a line of its own.
 */
export function journalPrunedLines(locations: readonly string[]): Array<Extract<AuditLine, { phase: "journal_pruned" }>> {
  const lines: Array<Extract<AuditLine, { phase: "journal_pruned" }>> = [];
  let chunk: string[] = [];
  let bytes = 0;
  for (const location of locations) {
    const size = Buffer.byteLength(JSON.stringify(location), "utf8") + 1;
    if (chunk.length > 0 && bytes + size > JOURNAL_PRUNED_LOCATION_BYTES) {
      lines.push({ phase: "journal_pruned", count: chunk.length, locations: chunk });
      chunk = [];
      bytes = 0;
    }
    chunk.push(location);
    bytes += size;
  }
  if (chunk.length > 0) lines.push({ phase: "journal_pruned", count: chunk.length, locations: chunk });
  return lines;
}
const READ_CHUNK_BYTES = 64 * 1024;

export interface RemainderJournal {
  readonly path: string;
  /**
   * Record a set-aside location before the rename that creates it. `gitDir`
   * marks one in a git dir git itself named (`clear_lock`, locks.ts): those
   * are opened, kept and reported in any folder, since no run's roots name a
   * repository's git dirs. `worktree` marks a linked worktree or its admin
   * folder (`remove_worktree`): any absolute, normalized path but `/`, opened,
   * kept and reported in any folder.
   */
  open(setAside: string, options?: { gitDir?: boolean; worktree?: boolean }): void;
  /** Record that a set-aside location is gone. */
  close(setAside: string): void;
  /** The locations opened and not closed, oldest first, each once, in any root. */
  read(): string[];
  /** Whether a location is directly in one of this run's roots, or is opened with `gitDir` or `worktree`. */
  inRoots(location: string): boolean;
  /** Replace the journal with open lines for `keep` alone; each must be a set-aside location in some folder, or a worktree's. */
  rewrite(keep: readonly string[]): void;
}

export interface RemainderJournalOptions {
  /** Called with the rewritten journal's descriptor to put it on disk before it takes the journal's place. */
  sync?: (descriptor: number) => void;
}

/**
 * The runner's set-aside record (see the module comment). Read in chunks, so
 * no size stops a run; every write refuses a link and another user's file,
 * like the audit's. It opens only set-aside locations directly in one of
 * `roots`, the folders this run sets aside in, and those `open` marks
 * `gitDir` or `worktree`. It reads, and keeps through a rewrite, a
 * well-formed set-aside location in any folder and a well-formed worktree
 * entry, so a run with other roots never loses one.
 */
export function remainderJournal(
  path: string,
  uid: number,
  roots: readonly string[],
  options: RemainderJournalOptions = {},
): RemainderJournal {
  const what = "the remainder journal";
  const sync = options.sync ?? fsyncSync;
  /** A set-aside name directly in some folder, spelled as one: absolute and normalized. */
  const isSetAsideName = (value: unknown): value is string =>
    typeof value === "string" &&
    isAbsolute(value) &&
    normalize(value) === value &&
    (basename(value).startsWith(SET_ASIDE_PREFIX) || basename(value).startsWith(TRASH_STAGE_PREFIX));
  /** A worktree or admin folder `remove_worktree` opens: any absolute, normalized path but the root. */
  const isWorktreeName = (value: unknown): value is string => typeof value === "string" && isAbsolute(value) && normalize(value) === value && value !== "/";
  /** Set-aside locations in a git dir, opened by this run or read from the journal. */
  const gitDirs = new Set<string>();
  /** Worktrees and admin folders, opened by this run or read from the journal. */
  const worktrees = new Set<string>();
  const inRoots = (value: string) => roots.includes(dirname(value)) || gitDirs.has(value) || worktrees.has(value);
  const isSetAsideLocation = (value: unknown): value is string => (isSetAsideName(value) || worktrees.has(value as string)) && inRoots(value as string);
  const line = (setAside: string) =>
    worktrees.has(setAside) ? { open: setAside, worktree: true } : gitDirs.has(setAside) ? { open: setAside, gitDir: true } : { open: setAside };
  return {
    path,
    open(setAside, options = {}) {
      if (options.gitDir === true && isSetAsideName(setAside)) gitDirs.add(setAside);
      if (options.worktree === true && isWorktreeName(setAside)) worktrees.add(setAside);
      // A location the next read would pass over could never be reported, so nothing may be set aside there.
      if (!isSetAsideLocation(setAside)) throw new ActionAuditUnavailableError(`${what} records only set-aside locations in a folder the runner sets aside in`);
      appendAuditLine(path, line(setAside), uid, what);
    },
    close(setAside) {
      appendAuditLine(path, { close: setAside }, uid, what);
    },
    read() {
      let descriptor: number;
      try {
        descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw new ActionAuditUnavailableError(`${what} cannot be opened: ${(error as Error).message}`);
      }
      const open = new Set<string>();
      const take = (line: Buffer) => {
        let value: unknown;
        try {
          value = JSON.parse(line.toString("utf8"));
        } catch {
          return;
        }
        const entry = value as { open?: unknown; close?: unknown; gitDir?: unknown; worktree?: unknown } | null;
        if (entry?.worktree === true && isWorktreeName(entry.open)) {
          open.add(entry.open);
          worktrees.add(entry.open);
        } else if (isSetAsideName(entry?.open)) {
          open.add(entry.open);
          if (entry.gitDir === true) gitDirs.add(entry.open);
        } else if (isSetAsideName(entry?.close) || isWorktreeName(entry?.close)) open.delete(entry.close as string);
      };
      try {
        const stats = fstatSync(descriptor);
        if (!stats.isFile()) throw new ActionAuditUnavailableError(`${what} is not a regular file`);
        if (stats.uid !== uid) throw new ActionAuditUnavailableError(`${what} belongs to another user`);
        const chunk = Buffer.alloc(READ_CHUNK_BYTES);
        let line: Buffer[] = [];
        let lineBytes = 0;
        for (;;) {
          const read = readSync(descriptor, chunk, 0, chunk.length, null);
          if (read === 0) break;
          const view = chunk.subarray(0, read);
          for (let from = 0; ; ) {
            const end = view.indexOf(10, from);
            const part = view.subarray(from, end === -1 ? read : end);
            lineBytes += part.length;
            // An overlong line is dropped as it is read, and only its length is kept: it ends up empty, which is no entry.
            line = lineBytes > REMAINDER_LINE_MAX_BYTES ? [] : [...line, Buffer.from(part)];
            if (end === -1) break;
            take(Buffer.concat(line));
            line = [];
            lineBytes = 0;
            from = end + 1;
          }
        }
        // A last line with no newline was cut off mid-write, and is not read.
      } catch (error) {
        if (error instanceof ActionAuditUnavailableError) throw error;
        throw new ActionAuditUnavailableError(`${what} cannot be read: ${(error as Error).message}`);
      } finally {
        closeSync(descriptor);
      }
      return [...open];
    },
    inRoots,
    rewrite(keep) {
      if (!keep.every((location) => isSetAsideName(location) || worktrees.has(location))) throw new ActionAuditUnavailableError(`${what} keeps only set-aside locations`);
      const next = `${path}.next`;
      // A folder there is never removed: the run stops, and says what is in the way.
      let folder = false;
      try {
        folder = lstatSync(next).isDirectory();
      } catch {
        // Absent, or unreadable: the unlink below finds out.
      }
      if (folder) throw new ActionAuditUnavailableError(`${what} cannot be rewritten: ${basename(next)} is a folder`);
      try {
        try {
          unlinkSync(next);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const descriptor = openSync(next, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
          const bytes = Buffer.from(keep.map((setAside) => `${JSON.stringify(line(setAside))}\n`).join(""), "utf8");
          if (writeSync(descriptor, bytes, 0, bytes.length) !== bytes.length) throw new Error("took part of the journal");
          // On disk before the rename, so a crash leaves the old journal or the whole new one, never an empty one.
          sync(descriptor);
        } finally {
          closeSync(descriptor);
        }
        renameSync(next, path);
      } catch (error) {
        throw new ActionAuditUnavailableError(`${what} cannot be rewritten: ${(error as Error).message}`);
      }
    },
  };
}
