/*
 * The tool's own prune, as a catalog entry declares it (ADR 011 A2): which
 * binary Seorak would run, and with what. Read only: it resolves and lstats
 * paths and never spawns. The scanner's offer (`pruneResolver`) and the
 * runner (`pruneCommand`) share the trust rule and the pin rule below, and
 * the runner runs what `pruneCommand` answers (actions/prune.ts).
 *
 * A binary is trusted when every entry on the way to it is held: each folder
 * from `/` down, through every link the path passes and where each link sits,
 * is owned by root or this user and writable by no one else unless the sticky
 * bit keeps others from renaming or removing what this user owns there (as on
 * `/tmp`), the one rule the runner holds its roots to (`trustedRootStat`);
 * each link is owned by root or this user; and the real file is a regular file
 * its owner may run, owned by root or this user and writable by neither group
 * nor others. So nobody but root or this user can change what runs. The mode
 * bits are read; an ACL that lets another user write is not. Only the entry's
 * own candidates are looked at: PATH is never read.
 */
import { lstatSync, readlinkSync, realpathSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import type { CatalogPrune } from "./catalog.ts";
import { trustedRootStat } from "./evidence.ts";

/**
 * What the trust walk reads, as node:fs answers it. Tests hand in a fake to
 * pin the checks only another user's entries reach, which no unprivileged
 * test can create.
 */
export interface PathReadIo {
  lstat(path: string): Pick<Stats, "uid" | "mode" | "isFile" | "isDirectory" | "isSymbolicLink">;
  readlink(path: string): string;
  realpath(path: string): string;
}

const NODE_PATH_IO: PathReadIo = {
  lstat: (path) => lstatSync(path),
  readlink: (path) => readlinkSync(path),
  realpath: (path) => realpathSync.native(path),
};

/** The one argument a declaration's `args` replace with the row's own folder. */
export const ROOT_ARGUMENT = "{root}";

/** What the runner spawns: a trusted binary's real path, and its arguments with the row's folder pinned. */
export interface PruneCommand {
  file: string;
  args: readonly string[];
}

/** The candidates a prune looks at; by default its declaration's own. */
export type PruneBinaries = (prune: CatalogPrune) => readonly string[];

const OWN_BINARIES: PruneBinaries = (prune) => prune.binaries;

/** The most links one candidate's path may pass through; past it, as for a loop, it is no candidate. */
const LINKS_MAX = 40;

/** Whether `owner` is root or `uid`. */
const ownedBy = (owner: number, uid: number): boolean => owner === 0 || owner === uid;

/**
 * The path `spelled` names, followed one entry at a time from `/`, when every
 * entry on the way is held: each folder that holds an entry, the target's
 * folders included, passes `trustedRootStat`, and each link is owned by root
 * or this user (a link's own mode bits are no permission; replacing it takes
 * its folder). Its final entry is returned unchecked. Null when an entry is
 * not held, is missing or unreadable, or the links run past `LINKS_MAX`.
 */
function heldPath(spelled: string, uid: number, io: PathReadIo): string | null {
  if (!trustedRootStat(io.lstat(sep), uid)) return null;
  // `at` is always a real folder reached from `/` through held folders only, so every folder above it is held too.
  let at: string = sep;
  const pending = spelled.split(sep).filter((part) => part !== "");
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      at = dirname(at);
      continue;
    }
    const next = join(at, part);
    const stats = io.lstat(next);
    if (stats.isSymbolicLink()) {
      links += 1;
      if (!ownedBy(stats.uid, uid) || links > LINKS_MAX) return null;
      const target = io.readlink(next);
      if (isAbsolute(target)) at = sep;
      pending.unshift(...target.split(sep).filter((segment) => segment !== ""));
      continue;
    }
    if (pending.length === 0) return next;
    if (!stats.isDirectory() || !trustedRootStat(stats, uid)) return null;
    at = next;
  }
  return null;
}

/**
 * The real path of `candidate` when Seorak trusts it as a binary; null
 * otherwise. `candidate` is absolute or `~/` from `home`; anything else, a
 * bare name included, is no candidate. `io` is node:fs unless a test fakes it.
 */
export function trustedBinary(candidate: string, home: string, uid: number, io: PathReadIo = NODE_PATH_IO): string | null {
  const spelled = candidate.startsWith("~/") ? join(home, candidate.slice(2)) : candidate;
  if (!isAbsolute(spelled)) return null;
  try {
    const held = heldPath(spelled, uid, io);
    if (held === null) return null;
    const file = io.lstat(held);
    if (!file.isFile() || !ownedBy(file.uid, uid) || (file.mode & 0o022) !== 0 || (file.mode & 0o100) === 0) return null;
    // What the system resolves must be what was walked: the runner spawns this path.
    const real = io.realpath(spelled);
    return real === held ? real : null;
  } catch {
    return null;
  }
}

/** Whether `args` name the row's folder exactly once, as one whole argument, and nowhere inside another. */
function pinsRootOnce(args: readonly string[]): boolean {
  return args.filter((arg) => arg === ROOT_ARGUMENT).length === 1 && !args.some((arg) => arg !== ROOT_ARGUMENT && arg.includes(ROOT_ARGUMENT));
}

/**
 * The command that prunes `root` as `prune` declares it: the first candidate
 * Seorak trusts, with `root` in place of `{root}`. Null when `root` is not
 * absolute, the arguments do not pin it exactly once, or no candidate is
 * trusted.
 */
export function pruneCommand(prune: CatalogPrune, root: string, home: string, uid: number, binaries: PruneBinaries = OWN_BINARIES): PruneCommand | null {
  if (!isAbsolute(root) || !pinsRootOnce(prune.args)) return null;
  for (const candidate of binaries(prune)) {
    const file = trustedBinary(candidate, home, uid);
    if (file !== null) return { file, args: prune.args.map((arg) => (arg === ROOT_ARGUMENT ? root : arg)) };
  }
  return null;
}

/**
 * Whether a prune would find a command for a row, for the classifier's offer:
 * the declaration pins the row's folder and a candidate is trusted. Each
 * declaration is asked once for the life of the answer, which the scanner
 * makes anew each classify step.
 */
export function pruneResolver(home: string, uid: number, binaries: PruneBinaries = OWN_BINARIES): (prune: CatalogPrune) => boolean {
  const known = new Map<CatalogPrune, boolean>();
  return (prune) => {
    let found = known.get(prune);
    if (found === undefined) {
      found = pinsRootOnce(prune.args) && binaries(prune).some((candidate) => trustedBinary(candidate, home, uid) !== null);
      known.set(prune, found);
    }
    return found;
  };
}
