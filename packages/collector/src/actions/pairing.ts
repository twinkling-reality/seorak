/**
 * Which git folders a worktree row is, by device and inode, before anything is
 * read from them (ADR 011 decision 8; the lead's U5b3 answer, section 5). One
 * definition for `clear_lock` and `remove_worktree`.
 *
 * Git names a row's git dir from the row's own `.git`, a pointer the row's
 * folder holds and anyone could write: a plain folder whose `.git` file names
 * another repository's git dir, or a copied worktree whose `.git` still names
 * the original's admin folder, gets that other repository's answers. So the
 * answer is held to what git itself keeps on the other side:
 *
 * - **A `.git` folder:** it must be the git dir git names, and the common dir
 *   too, by device and inode. That is a repository's main checkout.
 * - **A `.git` file:** git's git dir is a linked worktree's admin folder. The
 *   `.git` file has one name only: a second one (a hard link) in another
 *   folder would make that folder pair as this worktree, by the very device
 *   and inode compared next. The admin folder must be a folder, a direct child
 *   of `<common>/worktrees` (its parent and that folder by device and inode),
 *   and its own `gitdir` file, the one git reads to name the worktree's path
 *   (`worktree list`, `worktree prune`), must name `<row>/.git` by device and
 *   inode. That file is read with `readRegularFile`: never through a link, a
 *   regular file, bounded, and this user's.
 *
 * Anything else refuses `path_changed`: a `.git` that is a link, has a second
 * name, or is missing, a repository made with `--separate-git-dir`, a
 * submodule's checkout, a copied worktree folder. Fewer actions, never one on
 * another checkout's git folders.
 */
import type { Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { lstatOrNull } from "../fs-utils.ts";
import { readRegularFile } from "./regular-file.ts";

/** What an admin folder's `gitdir` file may hold: one path, as git writes it. */
const GITDIR_MAX_BYTES = 4096;

export type RowPairing =
  | { ok: true; kind: "main"; gitDir: string; common: string }
  | { ok: true; kind: "linked"; gitDir: string; common: string; dotGit: Stats }
  | { ok: false; reason: "path_changed" };

/** Whether both name one file: the same device and inode, neither missing. */
export const samePlace = (left: Stats | null, right: Stats | null): boolean => left !== null && right !== null && left.dev === right.dev && left.ino === right.ino;

/**
 * Pair `row` with the git dir and common dir git named for it (absolute, as
 * `rev-parse --path-format=absolute` gives them), as the module doc says.
 */
export function pairRowWithGitDirs(row: string, gitDir: string, common: string, uid: number): RowPairing {
  const changed = { ok: false, reason: "path_changed" } as const;
  const dotGit = lstatOrNull(join(row, ".git"));
  if (dotGit === null) return changed;
  if (dotGit.isDirectory()) {
    if (!samePlace(lstatOrNull(gitDir), dotGit) || !samePlace(lstatOrNull(common), dotGit)) return changed;
    return { ok: true, kind: "main", gitDir, common };
  }
  if (!dotGit.isFile() || dotGit.nlink !== 1) return changed;
  const admin = lstatOrNull(gitDir);
  if (admin === null || !admin.isDirectory()) return changed;
  if (!samePlace(lstatOrNull(dirname(gitDir)), lstatOrNull(join(common, "worktrees")))) return changed;
  const gitdir = readRegularFile(join(gitDir, "gitdir"), GITDIR_MAX_BYTES);
  if (gitdir.kind !== "file" || gitdir.stats.uid !== uid) return changed;
  // Absolute, or relative to the admin folder, as git reads it, trailing whitespace trimmed as git trims it. A NUL in
  // it names no path lstat reads, and an empty one names the admin folder itself: neither is the row's `.git`.
  if (!samePlace(lstatOrNull(resolve(gitDir, gitdir.text.trimEnd())), dotGit)) return changed;
  return { ok: true, kind: "linked", gitDir, common, dotGit };
}
