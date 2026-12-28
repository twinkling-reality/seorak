/**
 * Git's lock files, as the ledger and the runner both judge them (ADR 011,
 * `stale_lock` and its `clear_lock` fix). One definition, so what the List
 * calls stale is what a clear removes.
 *
 * Pure: no filesystem, no process table, no scanner state. Callers lstat the
 * paths `gitLockPaths` names and pass in a process snapshot they took.
 */
import { join } from "node:path";
import { folded, matchKey } from "./protection.ts";
import type { ProcessSnapshot } from "./platform/types.ts";

/**
 * Lock files git leaves behind when it dies mid-operation, in a worktree's own
 * gitdir and the repository's common dir. A lock deeper in refs is not
 * counted: fewer clear_lock offers, never a wrong one.
 */
export const GIT_LOCK_NAMES = ["index.lock", "HEAD.lock", "config.lock", "packed-refs.lock", "shallow.lock"] as const;

/**
 * The lock files every worktree of a repository shares, in its common dir. A
 * linked worktree's index and HEAD are its own, in its admin folder; the
 * common dir's `index.lock` and `HEAD.lock` are the main checkout's.
 */
export const SHARED_GIT_LOCK_NAMES = ["config.lock", "packed-refs.lock", "shallow.lock"] as const;

/** A git lock file older than this, with no git process that could hold it, is stale. */
export const STALE_LOCK_AGE_MS = 24 * 60 * 60_000;

/** A worktree's own gitdir and its repository's common dir. */
export interface GitLockDirs {
  git: string;
  common: string;
}

/**
 * Every path a lock of the worktree's own could sit at, gitdir first: each
 * name in the gitdir, and from a common dir that is another folder only the
 * shared ones (`SHARED_GIT_LOCK_NAMES`). A main checkout, whose gitdir is the
 * common dir, has each name once.
 */
export function gitLockPaths(dirs: GitLockDirs): string[] {
  const paths = GIT_LOCK_NAMES.map((name) => join(dirs.git, name));
  if (dirs.common !== dirs.git) for (const name of SHARED_GIT_LOCK_NAMES) paths.push(join(dirs.common, name));
  return paths;
}

/** Whether a lock last modified at `mtimeMs` is old enough to call stale at `nowMs`. A lock from the future is not. */
export function isStaleGitLock(mtimeMs: number, nowMs: number): boolean {
  const age = nowMs - mtimeMs;
  return Number.isFinite(age) && age >= STALE_LOCK_AGE_MS;
}

/** Whether a sanitized process command is git or one of its helpers. */
export function isGitProcess(command: string): boolean {
  return command === "git" || command.startsWith("git-") || command.startsWith("git:");
}

const within = (path: string, root: string) => path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

/**
 * Whether a git process in `snapshot` could hold a lock in `places` (the
 * worktree, its gitdir, its common dir): one working in any of them, or one
 * whose folder the snapshot could not see. Compared folded (protection.ts
 * `folded`), on every platform and volume: another case or Unicode form of a
 * place counts, since a process that may hold a lock only holds the row back.
 */
export function gitProcessMayHoldLocks(snapshot: ProcessSnapshot, places: readonly string[]): boolean {
  const keys = places.map(matchKey);
  for (const process of snapshot.processes) {
    if (!isGitProcess(process.command)) continue;
    const cwd = snapshot.cwd.get(process.pid);
    if (cwd === undefined) return true;
    for (const reading of [cwd, ...(snapshot.cwdAlso?.get(process.pid) ?? [])]) {
      const key = folded(reading);
      if (keys.some((place) => within(key, place))) return true;
    }
  }
  return false;
}
