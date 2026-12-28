/**
 * `clear_lock` on a `worktree` row (ADR 011 decision 8, U5b3a): the stale
 * lock files git left in the row's git dir and its common dir, removed "once
 * no git process runs in that repository".
 *
 * What the runner checks, in order, each failing closed:
 *
 * 1. Git, asked fresh through the ledger's read-only reader with no kept
 *    answers, names the row's git dir, common dir and top. The top must be the
 *    row itself (by device and inode), and each git dir must be its own real
 *    path, outside every folder the privacy guard keeps, this user's, and
 *    writable by no one else. Then the row is paired with them (pairing.ts,
 *    `pairRowWithGitDirs`) before anything is read from them: a `.git` folder
 *    must be the git dir, and a `.git` file's admin folder must name the row
 *    back. Git's answers come from the row's own `.git`, which could name
 *    another repository's folders.
 * 2. Every lock git-locks.ts knows (`gitLockPaths`) that is there must be a
 *    regular file with one name, this user's, and stale by `isStaleGitLock`.
 *    One that is not leaves every lock of the row where it is: the row is
 *    checked whole, and cleared lock by lock (below). The runner then holds
 *    the row, both git folders and every lock path to the keep list.
 * 3. One `/usr/bin/find` reads every lock and its folder for a BSD flag or an
 *    ACL (`readFlags`); any, or no answer, leaves every lock. An unlink would
 *    stop at a flagged file or a folder an ACL closes.
 * 4. Then, after every git call and the find have exited, clear_lock's own
 *    process read, `/bin/ps -axo uid=,ucomm=` (`readGitProcesses`): every
 *    user's processes, each by the kernel's own name for it. Any named `git`
 *    or `git-*` refuses every clear (`git_running`), whatever folder it works
 *    in and whatever its path, an app bundle's included; a read with no whole
 *    answer refuses too (`in_use_unknown`). A git process holds a lock from
 *    wherever it runs: a sibling worktree or the main checkout holds the
 *    common dir's, and `--git-dir` or `GIT_DIR` holds one from any folder,
 *    which no check of folders could see. Short git calls run nearly all the
 *    time on a busy machine, so while each read shows one, up to
 *    `GIT_PROCESS_READS` reads are taken `GIT_PROCESS_READ_SPACING_MS` apart
 *    (`waitForNoGit`), and the locks are acted on right after the first read
 *    that shows none. A running `git fsmonitor--daemon` still holds every
 *    clear back until it ends.
 *
 * Nothing awaits between that read and the last lock. Each lock is renamed
 * aside in its own folder (`clearLock`), and the moved file must still be the
 * one checked: same device, inode, size and modification time, one name,
 * this user's regular file, still stale. Only then is it unlinked. One that
 * differs is put back without replacing anything (a hard link, which fails
 * when the name was taken meanwhile, then the aside name unlinked) and
 * skipped as `lock_changed`; one the link cannot put back stays aside, a
 * remainder every later run names and none acts on.
 *
 * Not seen: a program that holds a git lock without a process named git
 * (libgit2 in an editor or a GUI client, JGit). Such a holder, when it ends,
 * finds its lock gone, as it would after `rm`: a git doing that exits 128
 * with its index not written. macOS only.
 */
import { linkSync, lstatSync, readlinkSync, renameSync, symlinkSync, unlinkSync, type Stats } from "node:fs";
import { dirname, sep } from "node:path";
import { lstatOrNull } from "../fs-utils.ts";
import { createGitEvidenceSources, gitCaller } from "../resources/git-evidence.ts";
import { gitLockPaths, isStaleGitLock } from "../resources/git-locks.ts";
import { revParseLines } from "../resources/git.ts";
import { runCapture } from "../resources/platform/exec.ts";
import type { PrivacyGuard } from "../resources/privacy.ts";
import type { MemberSkipReason } from "./audit.ts";
import { pairRowWithGitDirs, samePlace } from "./pairing.ts";
import { writableByOthers } from "./remove.ts";

/** How long the one flag and ACL read may take. */
export const FLAG_READ_TIMEOUT_MS = 5_000;

/** The `find` the flag read runs: always this binary, never one found on a PATH. */
export const FIND = "/usr/bin/find";

/** The BSD flags that stop an unlink or a removal from the folder (`uchg`, `uappnd`, `schg`, `sappnd`, and SIP's `restricted`). */
const BSD_FLAG_TERMS: readonly string[] = [
  "-flags",
  "+uchg",
  "-o",
  "-flags",
  "+uappnd",
  "-o",
  "-flags",
  "+schg",
  "-o",
  "-flags",
  "+sappnd",
  "-o",
  "-flags",
  "+restricted",
];

/** What `find` matches for blocking BSD flags alone (without `-acl`). */
export const BSD_FLAG_PRIMARIES: readonly string[] = ["(", ...BSD_FLAG_TERMS, ")"];

/**
 * What `find` matches: an extended ACL, or a flag that stops an unlink or a
 * removal from the folder (`uchg`, `uappnd`, `schg`, `sappnd`, and SIP's
 * `restricted`).
 */
export const FLAG_PRIMARIES: readonly string[] = ["(", "-acl", "-o", ...BSD_FLAG_TERMS, ")"];

/** The one rev-parse the ledger's reader allows that names all three. */
const DIRS_CALL = ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"] as const;

/** A lock checked and ready to clear. */
export interface LockCandidate {
  path: string;
  folder: string;
  stats: Stats;
}

export type LockRead =
  | { ok: true; locks: LockCandidate[]; folders: string[] }
  | { ok: false; reason: MemberSkipReason };

/** Why a lock as lstat reads it cannot be cleared now; null when it can. */
function lockRefusal(stats: Stats, uid: number, nowMs: number): MemberSkipReason | null {
  if (stats.isSymbolicLink()) return "symlink";
  if (!stats.isFile()) return "not_regular";
  if (stats.uid !== uid) return "not_owned";
  if (stats.nlink !== 1) return "hard_linked";
  if (!isStaleGitLock(stats.mtimeMs, nowMs)) return "recently_active";
  return null;
}

/**
 * The row's locks as they are now, each checked (steps 1 and 2 above). Not
 * ok when any check fails, naming the first reason; `gone` when the row holds
 * no lock at all.
 */
export async function readStaleLocks(
  row: string,
  input: { registeredCheckouts: readonly string[]; guard: PrivacyGuard; uid: number; nowMs: number },
): Promise<LockRead> {
  const real = input.guard.resolve(row);
  if (real === null) return { ok: false, reason: "protected" };
  if (real !== row) return { ok: false, reason: "path_changed" };
  const sources = createGitEvidenceSources({ registeredCheckouts: input.registeredCheckouts, guard: input.guard, cache: null });
  const answer = await gitCaller(sources)(real, DIRS_CALL);
  const lines = answer === null || answer.status !== 0 ? null : revParseLines(answer.stdout, 3);
  if (lines === null) return { ok: false, reason: "unverified" };
  const [git, common, top] = lines as [string, string, string];
  // The repository git answers for must be the row's own, not one above it.
  if (!samePlace(lstatOrNull(top), lstatOrNull(real))) return { ok: false, reason: "path_changed" };

  const folders = [...new Set([git, common])];
  for (const folder of folders) {
    const resolved = input.guard.resolve(folder);
    if (resolved === null) return { ok: false, reason: "protected" };
    if (resolved !== folder) return { ok: false, reason: "path_changed" };
    const stats = lstatOrNull(folder);
    if (stats === null || !stats.isDirectory()) return { ok: false, reason: "path_changed" };
    if (stats.uid !== input.uid) return { ok: false, reason: "not_owned" };
    if (writableByOthers(stats)) return { ok: false, reason: "writable_by_others" };
  }
  // The folders git named must be the row's own before anything is read from them.
  const paired = pairRowWithGitDirs(real, git, common, input.uid);
  if (!paired.ok) return { ok: false, reason: paired.reason };

  const locks: LockCandidate[] = [];
  for (const path of gitLockPaths({ git, common })) {
    let stats: Stats;
    try {
      stats = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return { ok: false, reason: "unverified" };
    }
    const refusal = lockRefusal(stats, input.uid, input.nowMs);
    if (refusal !== null) return { ok: false, reason: refusal };
    locks.push({ path, folder: dirname(path), stats });
  }
  if (locks.length === 0) return { ok: false, reason: "gone" };
  return { ok: true, locks, folders };
}

/**
 * Whether any of `paths` (each absolute, read itself and never below) carries
 * a BSD flag or an ACL that stops a removal: `clear` when none does,
 * `flagged` when one does, null when `find` gave no whole answer in time.
 * macOS only: another `find` has neither primary, and answers null.
 */
export async function readFlags(paths: readonly string[], timeoutMs: number): Promise<"clear" | "flagged" | null> {
  if (paths.length === 0 || !paths.every((path) => path.startsWith(sep))) return null;
  const answer = await runCapture(FIND, ["-x", ...paths, "-maxdepth", "0", ...FLAG_PRIMARIES, "-print"], { timeoutMs, maxBytes: 64 * 1024 });
  if (answer === null || answer.status !== 0) return null;
  return answer.stdout.length === 0 ? "clear" : "flagged";
}

/**
 * Whether any of `paths` (each absolute, read itself and never below) carries
 * a blocking BSD flag (`uchg`, `uappnd`, `schg`, `sappnd`, or `restricted`),
 * ignoring ACLs: `clear` when none does, `flagged` when one does, null when
 * `find` gave no whole answer in time. macOS only.
 */
export async function readBsdFlags(paths: readonly string[], timeoutMs: number): Promise<"clear" | "flagged" | null> {
  if (paths.length === 0 || !paths.every((path) => path.startsWith(sep))) return null;
  const answer = await runCapture(FIND, ["-x", ...paths, "-maxdepth", "0", ...BSD_FLAG_PRIMARIES, "-print"], { timeoutMs, maxBytes: 64 * 1024 });
  if (answer === null || answer.status !== 0) return null;
  return answer.stdout.length === 0 ? "clear" : "flagged";
}

/** The process read `clear_lock` takes last: always this binary, never one found on a PATH. */
export const PS = "/bin/ps";

/** Every user's processes (`-ax`), each as its owner and the kernel's own name for it (`ucomm`), with no header. */
export const GIT_PROCESS_READ_ARGS: readonly string[] = ["-axo", "uid=,ucomm="];

/** How long one process read may take. */
export const GIT_PROCESS_READ_TIMEOUT_MS = 2_000;

/** How many process reads `clear_lock` takes at most, while each shows a git process. */
export const GIT_PROCESS_READS = 10;

/** How long `clear_lock` waits between two process reads. */
export const GIT_PROCESS_READ_SPACING_MS = 200;

/** The longest the process reads can take: every one at its deadline, and every wait between them. */
export const GIT_PROCESS_READS_MAX_MS = GIT_PROCESS_READS * GIT_PROCESS_READ_TIMEOUT_MS + (GIT_PROCESS_READS - 1) * GIT_PROCESS_READ_SPACING_MS;

/** A whole answer is far below this: one short line a process. */
const GIT_PROCESS_READ_MAX_BYTES = 4 * 1024 * 1024;

/** Whether a kernel process name is git or one of its helpers (`git-remote-https`, `git-upload-pack`). */
export function isGitKernelName(name: string): boolean {
  return name === "git" || name.startsWith("git-");
}

/**
 * Whether any process of any user runs git now, by the kernel's own name for
 * it, whatever its path or its arguments say: `git_running` when one does,
 * null when none does, `in_use_unknown` when `ps` gave no whole answer (it did
 * not start, did not finish in time, wrote too much, exited non-zero, wrote
 * nothing, or wrote a line that is not an owner and a name).
 */
export async function readGitProcesses(): Promise<"git_running" | "in_use_unknown" | null> {
  const answer = await runCapture(PS, GIT_PROCESS_READ_ARGS, { timeoutMs: GIT_PROCESS_READ_TIMEOUT_MS, maxBytes: GIT_PROCESS_READ_MAX_BYTES });
  if (answer === null || answer.status !== 0 || !answer.stdout.endsWith("\n")) return "in_use_unknown";
  let running = false;
  for (const line of answer.stdout.slice(0, -1).split("\n")) {
    // The owner, right-aligned, then the name, which may hold spaces.
    const match = /^ *\d+ +(\S.*)$/.exec(line);
    if (match === null) return "in_use_unknown";
    if (isGitKernelName(match[1]!.trimEnd())) running = true;
  }
  return running ? "git_running" : null;
}

/**
 * Process reads while each shows a git process, at most `GIT_PROCESS_READS`,
 * `GIT_PROCESS_READ_SPACING_MS` apart: null at the first that shows none, so
 * the caller acts right after it; `git_running` when every one shows one;
 * `in_use_unknown` at the first read with no whole answer.
 */
export async function waitForNoGit(): Promise<"git_running" | "in_use_unknown" | null> {
  let stopped = await readGitProcesses();
  for (let read = 1; stopped === "git_running" && read < GIT_PROCESS_READS; read += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, GIT_PROCESS_READ_SPACING_MS));
    stopped = await readGitProcesses();
  }
  return stopped;
}

export type LockClear =
  | { kind: "removed" }
  /** Nothing was at the lock's name to move. */
  | { kind: "gone" }
  | { kind: "set_aside_failed"; error: string }
  /** What moved was not the lock checked: put back, or left at `strandedAt` when it could not be. */
  | { kind: "lock_changed"; strandedAt: string | null }
  /** The lock moved aside and is still there: its name is free, the file is not gone. */
  | { kind: "unlink_failed"; error: string };

/** Whether what now sits at `aside` is the lock checked, still clearable. */
function isCheckedLock(moved: Stats, checked: Stats, uid: number, nowMs: number): boolean {
  return (
    lockRefusal(moved, uid, nowMs) === null &&
    moved.dev === checked.dev &&
    moved.ino === checked.ino &&
    moved.size === checked.size &&
    moved.mtimeMs === checked.mtimeMs
  );
}

/**
 * Put what sits at `aside` back at `lock` without replacing anything there:
 * a new name for the same file (a link for a link), which fails when the name
 * was taken meanwhile, then the aside name dropped. False when it stays aside.
 */
function putBack(aside: string, lock: string, moved: Stats | null): boolean {
  if (moved === null || moved.isDirectory()) return false;
  try {
    if (moved.isSymbolicLink()) symlinkSync(readlinkSync(aside), lock);
    else linkSync(aside, lock);
  } catch {
    return false;
  }
  try {
    unlinkSync(aside);
    return true;
  } catch {
    return false;
  }
}

/**
 * Rename one checked lock to `aside` in its own folder, confirm the moved file
 * is the one checked, and unlink it. One that differs is put back (see
 * `putBack`), never by a rename, which would replace whatever took the name.
 */
export function clearLock(lock: LockCandidate, aside: string, input: { uid: number; nowMs: number }): LockClear {
  if (dirname(aside) !== lock.folder) return { kind: "set_aside_failed", error: "the set-aside name is not in the lock's own folder" };
  try {
    renameSync(lock.path, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "gone" };
    return { kind: "set_aside_failed", error: (error as Error).message };
  }
  const moved = lstatOrNull(aside);
  if (moved === null) return { kind: "gone" };
  if (!isCheckedLock(moved, lock.stats, input.uid, input.nowMs)) {
    return { kind: "lock_changed", strandedAt: putBack(aside, lock.path, moved) ? null : aside };
  }
  try {
    unlinkSync(aside);
  } catch (error) {
    return { kind: "unlink_failed", error: (error as Error).message };
  }
  return { kind: "removed" };
}
