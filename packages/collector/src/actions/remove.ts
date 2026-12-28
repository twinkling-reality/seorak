/**
 * Removing one verified item (ADR 011 decision 8c, `clean`): a temp member,
 * or a path row's folder.
 *
 * The item is first renamed aside to a name only this run uses: a temp
 * member inside its own temp root, a dependency or build folder at its
 * checkout's top, a cache beside itself. The renamed entry must still be the
 * inode that was verified. Removal then works on that name, so whatever
 * appears at the original path afterwards is never touched. Removal walks the
 * tree itself: it never follows a symlink (a link is unlinked, not entered),
 * never crosses to another device, enters only folders this user owns that no
 * one else may write, leaves checkout names where they are, leaves credential
 * names too except inside a dependency folder (its files restore from its
 * lockfile), and stops at an entry bound and, for a path row, a time bound.
 * What it does not remove stays set aside and is reported, never retried.
 *
 * Node has no `unlinkat`, so every removal goes by path, and a path resolves
 * through every folder above it. So right before an entry is unlinked or
 * entered, and right before a folder is removed, the folder holding it is read
 * again and must still be the inode and device that were listed, this user's,
 * and writable by no one else. A folder swapped for a link, anywhere above,
 * resolves to another inode and stops the removal. What remains is the moment
 * between that read and the unlink, open only to a process of this same user.
 * The mode bits are read; an ACL that lets another user write is not.
 *
 * A name is never given back by rename: a rename replaces whatever took the
 * old name meanwhile. So an entry that is not the verified one stays set
 * aside, open in the remainder journal and reported every run, and is never
 * acted on. For the same reason, a checkout or credential name a process of
 * this user writes into an item between its check and its rename moves with
 * the item: removal leaves it, and the folders holding it, in place under the
 * set-aside name, where the remainder report names it. Inside a dependency
 * folder a credential name goes with the rest, as its walk allowed.
 */
import { lstatSync, readdirSync, renameSync, rmdirSync, unlinkSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { lstatIfExists as lstatOrNull } from "../fs-utils.ts";
import { isCredentialName } from "../resources/protection.ts";

/** The prefix of every set-aside name. A leading dot keeps it out of every temp pattern. */
export const SET_ASIDE_PREFIX = ".seorak-reclaim-";

/** The two reads a walk makes. Tests replace them to stage a swap or a mount; nothing else does. */
export interface ReadIo {
  lstat(path: string): Stats;
  readdir(path: string): string[];
}

export const NODE_READ_IO: ReadIo = {
  lstat: (path) => lstatSync(path),
  readdir: (path) => readdirSync(path),
};

/** A checkout's marker, in any case: `.GIT` is `.git` on a case-insensitive volume. */
export function isCheckoutName(name: string): boolean {
  return name.toLowerCase() === ".git";
}

/** True when a group or other write bit is set. */
export function writableByOthers(stats: Stats): boolean {
  return (stats.mode & 0o022) !== 0;
}

export type SetAsideResult =
  | { kind: "set_aside"; path: string }
  | { kind: "gone" }
  /** Another entry was renamed. `strandedAt` is where it stays, set aside; null when it is gone already. */
  | { kind: "replaced"; strandedAt: string | null }
  | { kind: "set_aside_failed"; error: string };

/** Where `setAsideMember` puts the item: `folder` (its own by default), under a name only this run uses. */
export function setAsidePathFor(path: string, runId: string, n: number, folder: string = dirname(path)): string {
  return join(folder, `${SET_ASIDE_PREFIX}${runId}-${n}`);
}

/**
 * Rename `path` to `setAsidePathFor(path, runId, n, folder)`, then confirm
 * the renamed entry is the verified one. If another entry was renamed
 * instead, the answer is `replaced` and that entry stays where the rename put
 * it. `folder` is on the item's device, so the rename never copies.
 */
export function setAsideMember(
  path: string,
  expected: { ino: number; dev: number },
  runId: string,
  n: number,
  folder: string = dirname(path),
): SetAsideResult {
  const aside = setAsidePathFor(path, runId, n, folder);
  if (basename(path).startsWith(SET_ASIDE_PREFIX)) return { kind: "set_aside_failed", error: "already a set-aside name" };
  if (lstatOrNull(aside) !== null) return { kind: "set_aside_failed", error: "the set-aside name is taken" };
  try {
    renameSync(path, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "gone" };
    return { kind: "set_aside_failed", error: (error as Error).message };
  }
  const stats = lstatOrNull(aside);
  // The verified entry was a folder or a file, so a link that took its place has another inode.
  if (stats !== null && stats.ino === expected.ino && stats.dev === expected.dev) {
    return { kind: "set_aside", path: aside };
  }
  // Not the verified entry: it stays set aside, and nothing acts on it.
  return { kind: "replaced", strandedAt: stats === null ? null : aside };
}

/** What a removal holds to. */
export interface RemoveGuard {
  /** The verified entry: the set-aside entry must still be this inode on this device. */
  ino: number;
  dev: number;
  /** Every folder removal enters must belong to this user. */
  uid: number;
  /** Entries below the set-aside entry this removal may visit; the same count the verifying walk allows. */
  entriesMax: number;
  /** False only for a dependency folder, whose credential-named files are its packages' own. */
  keepCredentialNames: boolean;
  /** When removal stops, on `clock`; absent for a temp member, which only the entry bound stops. */
  deadline?: { clock: () => number; at: number };
}

export interface RemoveResult {
  /** True when the set-aside entry is gone. */
  complete: boolean;
  /** Blocks freed by what was removed, counting a file only when no other link holds it. */
  bytesFreed: number;
  /** The first thing that left part of it in place; null when complete. */
  error: string | null;
}

const freed = (stats: Stats) => (stats.isDirectory() || stats.nlink <= 1 ? stats.blocks * 512 : 0);
const code = (cause: unknown) => (cause as NodeJS.ErrnoException).code ?? "error";

/**
 * Remove a set-aside entry and everything under it, deepest first, holding
 * to `guard` (see the module comment). What it does not remove stays where it
 * is, under the set-aside name.
 */
export function removeSetAside(aside: string, guard: RemoveGuard, io: ReadIo = NODE_READ_IO): RemoveResult {
  let bytesFreed = 0;
  let error: string | null = null;
  const note = (message: string) => {
    error ??= message;
  };
  const readOrNull = (path: string): Stats | null => {
    try {
      return io.lstat(path);
    } catch (cause) {
      if (code(cause) === "ENOENT") return null;
      throw cause;
    }
  };
  const finish = (): RemoveResult => {
    const complete = readOrNull(aside) === null;
    return { complete, bytesFreed, error: complete ? null : (error ?? "the set-aside entry is still there") };
  };

  const top = readOrNull(aside);
  if (top === null) return { complete: true, bytesFreed: 0, error: null };
  if (top.ino !== guard.ino || top.dev !== guard.dev) {
    return { complete: false, bytesFreed: 0, error: "the set-aside entry is not the one verified" };
  }
  if (!top.isDirectory()) {
    try {
      unlinkSync(aside);
      bytesFreed += freed(top);
    } catch (cause) {
      note(`${code(cause)} removing an entry`);
    }
    return finish();
  }

  /** A folder this user owns that no one else may write. */
  const enterable = (stats: Stats) => stats.uid === guard.uid && !writableByOthers(stats);
  /** The folder at `path` is still the one recorded, and still enterable. */
  const unchanged = (path: string, recorded: Stats): boolean => {
    let now: Stats;
    try {
      now = io.lstat(path);
    } catch {
      return false;
    }
    return now.ino === recorded.ino && now.dev === recorded.dev && enterable(now);
  };

  // Each frame is a folder whose entries are listed; it is removed after them, and stays when one of them did.
  interface Frame {
    path: string;
    stats: Stats;
    names: string[];
  }
  const open = (path: string, stats: Stats): Frame | null => {
    if (!enterable(stats)) {
      note("a folder is not this user's alone");
      return null;
    }
    try {
      return { path, stats, names: io.readdir(path) };
    } catch (cause) {
      note(`${code(cause)} listing a folder`);
      return null;
    }
  };

  const first = open(aside, top);
  if (first === null) return finish();
  const stack: Frame[] = [first];
  let visited = 0;
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const name = frame.names.pop();
    if (name === undefined) {
      stack.pop();
      if (!unchanged(frame.path, frame.stats)) {
        note("a folder changed during removal");
        break;
      }
      try {
        rmdirSync(frame.path);
        bytesFreed += freed(frame.stats);
      } catch (cause) {
        note(`${code(cause)} removing a folder`);
      }
      continue;
    }
    if (visited >= guard.entriesMax) {
      note("the removal reached its entry bound");
      break;
    }
    if (guard.deadline !== undefined && guard.deadline.clock() >= guard.deadline.at) {
      note("the removal reached its time bound");
      break;
    }
    visited += 1;
    if (isCheckoutName(name) || (guard.keepCredentialNames && isCredentialName(name))) {
      note("a checkout or credential name was left in place");
      continue;
    }
    const path = join(frame.path, name);
    let stats: Stats | null;
    try {
      stats = readOrNull(path);
    } catch (cause) {
      note(`${code(cause)} reading an entry`);
      continue;
    }
    if (stats === null) continue;
    if (stats.dev !== guard.dev) {
      note("an entry is on another device");
      continue;
    }
    // Right before entering or unlinking: the folder holding the entry is still the one listed.
    if (!unchanged(frame.path, frame.stats)) {
      note("a folder changed during removal");
      break;
    }
    if (stats.isDirectory()) {
      const child = open(path, stats);
      if (child !== null) stack.push(child);
      continue;
    }
    try {
      unlinkSync(path);
      bytesFreed += freed(stats);
    } catch (cause) {
      note(`${code(cause)} removing an entry`);
    }
  }
  return finish();
}
