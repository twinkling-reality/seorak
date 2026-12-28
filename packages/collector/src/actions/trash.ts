/**
 * `trash` on a path row's item (ADR 011 decision 8c, U5b2): a `needs_review`
 * item goes to the platform Trash, whole, and is never removed here.
 *
 * Only macOS is built, with `/usr/bin/trash` (macOS 15 and later). On Linux a
 * `trash` request is `not_built`: the ADR's XDG trash is a later unit, and
 * until then its line is a promise. The runner has no default tool: it is
 * handed one (`ReclaimRunOptions.trashTool`), and without it a `trash` request
 * is `not_built`. U7 hands in `TRASH_TOOL`, owned by root.
 *
 * The tool is trusted once per run (`trustedTrashTool`), through the run's
 * reads: a regular file, not a link, owned by its expected owner, executable
 * by it, and writable by no one else; every folder above it a real folder,
 * owned by root or that owner, and writable by no one else; and its path
 * spelled exactly as the file system resolves it, case included.
 *
 * The move, for one item the runner has just verified:
 * 1. A fresh folder `.seorak-trash-<runId>-<n>`, mode 0700, is made in the
 *    folder the item is staged in (kinds.ts), on the item's device. Its
 *    journal entry is opened before it is made.
 * 2. The item is renamed into it under its own name, and the staged entry
 *    must be the verified inode on the verified device. A rename that fails
 *    is `gone` only when nothing is at the item's path; while anything is,
 *    it is `trash_failed`, with the error. No part of the path
 *    the tool is given can then be changed by any other user; a process of
 *    this user can still move a folder above it, which step 4 reads.
 * 3. The tool runs once, as `trash -s <absolute staged path>`: an argument
 *    array, the minimal environment, a process group of its own, killed at
 *    its time bound. The path starts with `/`, so it is never read as an
 *    option. Its output is not read.
 * 4. The staged path is read again, and that decides with the exit status.
 *    Gone, after the tool exited 0, while the stage folder is still the one
 *    made in step 1 (its inode and device, recorded before the tool ran):
 *    trashed, and the empty stage folder is removed and its entry closed.
 *    Gone after any other end (another status, or a tool stopped at its time
 *    bound, even after its move): not trashed, and the entry stays open, which
 *    may record less than happened. Gone because the stage folder was moved,
 *    replaced or removed (a project renamed or deleted meanwhile, a volume
 *    ejected): not trashed, and the entry stays open. The verified entry still
 *    there: the tool did not move it. Another entry there: replaced. A move
 *    out of an unchanged stage folder by something other than the tool, while
 *    the tool exits 0, still reads as trashed: nothing here can tell them
 *    apart.
 *
 * The Trash records the stage folder as the item's origin, and that folder is
 * gone afterwards, so Finder's Put Back cannot return the item to its place.
 * The audit's "before" line holds the original path; U7's restore uses it.
 * Nothing here reads the Trash or learns where the item landed.
 *
 * An item the tool did not move is never renamed back. rename(2) replaces an
 * empty folder, and a file replaces a file, and Node has no rename that
 * refuses an existing target: a rename back could destroy whatever appeared
 * at the item's place while it was staged. The item stays staged, under its
 * own name in the stage folder beside its place; the journal entry stays
 * open, and every later run names the stage folder as a remainder. A later
 * scan may list what sits in a stranded stage folder as a row of its own,
 * since git can report it as ignored; no run acts on it, because an item
 * below a stage or set-aside folder is never placed (`setAsideFolderFor`,
 * `outside_roots`).
 */
import { chmodSync, lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path";
import { lstatIfExists as lstatOrNull } from "../fs-utils.ts";
import { runCapture } from "../resources/platform/exec.ts";
import { NODE_READ_IO, SET_ASIDE_PREFIX, writableByOthers, type ReadIo } from "./remove.ts";

/** The system's trash tool. Only U7 hands it to the runner. */
export const TRASH_TOOL = "/usr/bin/trash";

/** How long one item's trash may take. The tool makes one rename on the item's own volume. */
export const TRASH_TIMEOUT_MS = 30_000;

/** The name of a folder one item is staged in, before `<runId>-<n>`. */
export const TRASH_STAGE_PREFIX = ".seorak-trash-";

/** The most the tool may print; nothing reads it. */
const TRASH_OUTPUT_MAX = 64 * 1024;

export interface TrashTool {
  /** The tool's absolute path. */
  file: string;
  /** Who must own it: root (0) for the system's. */
  ownerUid: number;
  /** A shorter time bound, for tests; never longer than `TRASH_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/**
 * Whether `file` may be run as the trash tool: a regular file (not a link)
 * owned by `ownerUid`, executable by its owner, writable by no one else, and
 * every folder from `/` down to it a real folder owned by root or `ownerUid`
 * and writable by no one else (a sticky bit does not count: another user
 * could still add a file there). The path must be the one the file system
 * resolves it to, so another case of a name on a volume that ignores case is
 * refused. Reads lstat through `io`, and the real path; never the file.
 */
export function trustedTrashTool(file: string, ownerUid: number, io: ReadIo = NODE_READ_IO): boolean {
  if (!isAbsolute(file) || normalize(file) !== file || file.endsWith(sep)) return false;
  try {
    if (realpathSync.native(file) !== file) return false;
  } catch {
    return false;
  }
  let at: string = sep;
  for (const part of ["", ...dirname(file).split(sep).filter((segment) => segment !== "")]) {
    at = part === "" ? sep : join(at, part);
    let folder: Stats;
    try {
      folder = io.lstat(at);
    } catch {
      return false;
    }
    if (!folder.isDirectory() || (folder.uid !== 0 && folder.uid !== ownerUid) || writableByOthers(folder)) return false;
  }
  let stats: Stats;
  try {
    stats = io.lstat(file);
  } catch {
    return false;
  }
  return stats.isFile() && stats.uid === ownerUid && (stats.mode & 0o100) !== 0 && !writableByOthers(stats);
}

/** The stage folder for this run's `n`th item, in `folder`. */
export function trashStagePathFor(folder: string, runId: string, n: number): string {
  return join(folder, `${TRASH_STAGE_PREFIX}${runId}-${n}`);
}

export type StageResult =
  /** `stage` is the stage folder's identity as made, before the tool runs. */
  | { kind: "staged"; path: string; stage: { ino: number; dev: number } }
  | { kind: "gone" }
  /** The rename into the stage folder failed and the item, or something, is still at its path. */
  | { kind: "trash_failed"; error: string }
  /** Another entry was renamed. `strandedAt` is where it stays, staged; null when it is gone already. */
  | { kind: "replaced"; strandedAt: string | null }
  | { kind: "set_aside_failed"; error: string };

const code = (cause: unknown) => (cause as NodeJS.ErrnoException).code ?? (cause as Error).message;

/** Remove the stage folder this run made, if it is empty; anything else stays. */
function dropEmptyStage(stage: string): void {
  try {
    rmdirSync(stage);
  } catch {
    // Not empty or not there: it stays, and the journal names it while it is there.
  }
}

/**
 * Make `stage` (a fresh folder, 0700, this user's, on the item's device) and
 * rename `path` into it under its own name, then confirm the staged entry is
 * the verified one. An item that is itself a set-aside or stage folder is
 * never staged.
 */
export function stageForTrash(path: string, expected: { ino: number; dev: number }, stage: string, uid: number): StageResult {
  const name = basename(path);
  if (name.startsWith(SET_ASIDE_PREFIX) || name.startsWith(TRASH_STAGE_PREFIX)) {
    return { kind: "set_aside_failed", error: "already a set-aside name" };
  }
  try {
    mkdirSync(stage, { mode: 0o700 });
  } catch (error) {
    return { kind: "set_aside_failed", error: `the stage folder cannot be made: ${code(error)}` };
  }
  let made: Stats;
  try {
    // The mode a umask left; the folder is new, in a folder no other user can change.
    chmodSync(stage, 0o700);
    made = lstatSync(stage);
  } catch (error) {
    return { kind: "set_aside_failed", error: `the stage folder cannot be read: ${code(error)}` };
  }
  if (!made.isDirectory() || made.uid !== uid || (made.mode & 0o7777) !== 0o700 || made.dev !== expected.dev) {
    return { kind: "set_aside_failed", error: "the stage folder is not this run's own" };
  }
  const staged = join(stage, name);
  try {
    renameSync(path, staged);
  } catch (error) {
    dropEmptyStage(stage);
    // Gone only when nothing is at the item's path: ENOENT also comes from a stage folder taken away meanwhile.
    let there: boolean;
    try {
      there = lstatOrNull(path) !== null;
    } catch {
      there = true;
    }
    if (there) return { kind: "trash_failed", error: `the item cannot be moved into the stage folder: ${code(error)}` };
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "gone" };
    return { kind: "set_aside_failed", error: (error as Error).message };
  }
  const stats = lstatOrNull(staged);
  // The verified entry was a folder or a file, so a link that took its place has another inode.
  if (stats !== null && stats.ino === expected.ino && stats.dev === expected.dev) {
    return { kind: "staged", path: staged, stage: { ino: made.ino, dev: made.dev } };
  }
  // Not the verified entry: it stays staged, and nothing acts on it.
  return { kind: "replaced", strandedAt: stats === null ? null : staged };
}

export type TrashResult =
  /** The staged path no longer holds anything. `stageRemoved` is false when the stage folder could not be removed. */
  | { kind: "trashed"; stageRemoved: boolean }
  /** The verified entry is still staged, its stage folder changed while the tool ran, or it is gone after a tool that did not exit 0. */
  | { kind: "left"; error: string }
  /** Another entry is at the staged path. */
  | { kind: "replaced"; error: string };

/**
 * Hand the staged item to `tool` by its absolute path, then read the staged
 * path: that and the exit status say what happened. Gone counts as trashed
 * only after the tool exited 0, and only while the stage folder is still
 * `stage`, the folder made for it. A trashed item's empty stage folder is
 * removed.
 */
export async function trashStaged(
  staged: string,
  expected: { ino: number; dev: number },
  stage: { ino: number; dev: number },
  tool: TrashTool,
): Promise<TrashResult> {
  const timeoutMs = Math.min(tool.timeoutMs ?? TRASH_TIMEOUT_MS, TRASH_TIMEOUT_MS);
  const answer = await runCapture(tool.file, ["-s", staged], { timeoutMs, maxBytes: TRASH_OUTPUT_MAX });
  const said =
    answer === null ? `the trash tool did not finish within ${timeoutMs} ms or could not be run` : `the trash tool exited with status ${answer.status}`;
  let stats: Stats | null;
  try {
    stats = lstatOrNull(staged);
  } catch (error) {
    return { kind: "left", error: `${said}, and the staged item cannot be read: ${code(error)}` };
  }
  if (stats === null) {
    const folder = dirname(staged);
    let now: Stats | null;
    try {
      now = lstatOrNull(folder);
    } catch {
      now = null;
    }
    // Gone with its stage folder: the item is wherever the folder went, not in the Trash.
    if (now === null || now.ino !== stage.ino || now.dev !== stage.dev) {
      return { kind: "left", error: `${said}, and the stage folder was moved, replaced or removed while it ran` };
    }
    // Gone, but the tool did not say it moved it: it may be in the Trash, or wherever something else put it.
    if (answer?.status !== 0) return { kind: "left", error: `${said}, and the staged item is gone` };
    dropEmptyStage(folder);
    let removed: boolean;
    try {
      removed = lstatOrNull(folder) === null;
    } catch {
      removed = false;
    }
    return { kind: "trashed", stageRemoved: removed };
  }
  if (stats.ino === expected.ino && stats.dev === expected.dev) {
    return { kind: "left", error: answer?.status === 0 ? `${said} and the item is still staged` : said };
  }
  return { kind: "replaced", error: said };
}
