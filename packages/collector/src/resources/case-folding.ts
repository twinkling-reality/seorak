/**
 * Whether a volume folds case (U6b3b), asked only where two spellings are
 * taken for one place: a row's real path against where it was found, a real
 * path against its root's, a launcher's folder against a version's. Every
 * site that protects, keeps, or holds back folds always, whatever this says,
 * and pattern sites compare names exactly (ADR 011 decision 4).
 *
 * Two spellings compare component by component. A pair of names apart only in
 * ASCII case is one name only where the folder holding it, in each spelling,
 * is on a volume this finds folds: the name is looked up there, so a mount or
 * a link above it decides nothing. A folder that is itself a link answers
 * nothing: its names are looked up in the link's target, which may be on
 * another volume, so the pair compares exactly (re-check of 344c033c, B2).
 *
 * The probe lstats one folder's name with its ASCII case swapped: the same
 * device and inode, with the first name still finding that folder after,
 * means the volume folds case; nothing there or another entry means it does
 * not. Only a folder is probed, since on a volume that keeps case two
 * spellings of a file can be hard links to one inode, and only where the name
 * is looked up on the device asked about, never a mount's own name. A folder
 * gone, replaced, or renamed to its twin between the calls, a failed call,
 * leaving the device, reaching its root without a letter, or a path the
 * privacy guard protects is unknown, and unknown compares exactly. An unknown
 * is that path's alone: a path through a link into another device, asked
 * first, leaves the device's answer to the next path. On Linux a folding
 * answer is unknown too: casefold folders (ext4, f2fs) fold per folder, which
 * no one folder's answer can speak for, so identity sites compare exactly
 * there. On HFS+, a directory hard link (Time Machine backups) could make a
 * case-sensitive volume read as folding, since two spellings of one folder
 * would then share an inode.
 *
 * One lookup lives for one classify step: a later mount can take a device
 * number an earlier volume had.
 *
 * What it costs, measured on APFS (2026-12-09, three runs, 1-minute load 6.5
 * to 8.4): a new path on a device already probed takes 10.8 to 12.7 µs with
 * the privacy guard and 2.4 to 2.7 µs without it, and 65,537 distinct missing
 * paths take 1.6 to 1.9 s. A lookup remembers up to 65,536 paths, and the
 * step's per-row deadline bounds the rest.
 */
import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path";
import { identityKey } from "./protection.ts";

/** Whether the volume holding `path` folds case; null when that could not be established. */
export type CaseLookup = (path: string) => boolean | null;

/** What the probe reads of an lstat. */
export interface CaseProbeStat {
  dev: bigint;
  ino: bigint;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface CaseLookupOptions {
  /** On Linux a folding answer is unknown: casefold works per folder, so one folder's answer is not its device's. */
  platform: "darwin" | "linux";
  /** lstat with bigint numbers: undefined when nothing is there, a throw for any other failure. Injectable for tests. */
  lstat?: (path: string) => CaseProbeStat | undefined;
  /** The privacy guard's check: a path it protects is never probed, nor anything inside it. */
  isPrivacyProtected: (path: string) => boolean;
}

/** Paths remembered by one lookup before it starts over. */
const PATHS_REMEMBERED = 65_536;

function defaultLstat(path: string): CaseProbeStat | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** `name` with every ASCII letter in the other case; nothing else changes. */
export function swapAsciiCase(name: string): string {
  return name.replace(/[A-Za-z]/g, (letter) => (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()));
}

/** Whether every one of `paths` is on a volume known to fold case; false for none. */
export function foldsEverywhere(lookup: CaseLookup, paths: readonly string[]): boolean {
  return paths.length > 0 && paths.every((path) => lookup(path) === true);
}

/**
 * Whether the first `count` components of two exact spellings name one place:
 * each pair alike, or alike but for ASCII case where both spellings of the
 * folder holding it are known to be on a volume that folds. That folder is
 * where the name is looked up, so a mount or a link above it decides nothing,
 * and a folder that is itself a link is unknown.
 */
function sameComponents(lookup: CaseLookup, a: readonly string[], b: readonly string[], count: number): boolean {
  for (let index = 0; index < count; index += 1) {
    if (a[index] === b[index]) continue;
    if (identityKey(a[index]!, true) !== identityKey(b[index]!, true)) return false;
    const folder = (parts: readonly string[]) => (index === 0 ? "" : parts.slice(0, index).join(sep) || sep);
    if (lookup(folder(a)) !== true || lookup(folder(b)) !== true) return false;
  }
  return true;
}

/** Whether two spellings name one place: alike as `identityKey` resolves them, or apart only in ASCII case inside folders on volumes that fold. */
export function samePlace(lookup: CaseLookup, a: string, b: string): boolean {
  const first = identityKey(a, false).split(sep);
  const second = identityKey(b, false).split(sep);
  return first.length === second.length && sameComponents(lookup, first, second, first.length);
}

/** Whether `path` is `root` or inside it, as `samePlace` compares spellings. */
export function placeWithin(lookup: CaseLookup, path: string, root: string): boolean {
  const key = identityKey(path, false);
  const under = identityKey(root, false);
  if (under === sep) return key.startsWith(sep);
  const inner = key.split(sep);
  const outer = under.split(sep);
  return inner.length >= outer.length && sameComponents(lookup, inner, outer, outer.length);
}

/** A lookup for one classify pass: each device probed once, each path's device looked up once. */
export function createCaseLookup(options: CaseLookupOptions): CaseLookup {
  const lstat = options.lstat ?? defaultLstat;
  const byDevice = new Map<bigint, boolean>();
  const byPath = new Map<string, boolean | null>();

  const same = (a: CaseProbeStat | undefined, b: CaseProbeStat) => a !== undefined && a.dev === b.dev && a.ino === b.ino;

  /** Probe the nearest folder from `at` up whose name holds a letter and is looked up on `dev`. */
  const probe = (start: string, startStat: CaseProbeStat, dev: bigint): boolean | null => {
    let at = start;
    let stat = startStat;
    for (;;) {
      const parent = dirname(at);
      if (parent === at) return null;
      const parentStat = lstat(parent);
      // The name is looked up in its parent: on another device, the answer would be that device's.
      if (parentStat === undefined || parentStat.dev !== dev) return null;
      if (stat.isDirectory() && /[A-Za-z]/.test(basename(at))) {
        const twin = lstat(join(parent, swapAsciiCase(basename(at))));
        // The same folder under the swapped name folds only if the first name still finds it: a rename to the twin between
        // the two calls would read as folding on a volume that keeps case.
        if (twin !== undefined) return same(twin, stat) ? (same(lstat(at), stat) ? true : null) : false;
        // Nothing under the swapped name: the volume keeps case only if the folder is still the one first seen.
        return same(lstat(at), stat) ? false : null;
      }
      at = parent;
      stat = parentStat;
    }
  };

  /** The device's answer; an unknown is the path's alone (it may have left the device through a link), never the device's. */
  const answer = (path: string): boolean | null => {
    if (!isAbsolute(path)) return null;
    let at = normalize(path);
    if (options.isPrivacyProtected(at)) return null;
    // The nearest entry on the path that is there; its ancestors are no more protected than it is.
    let stat = lstat(at);
    while (stat === undefined) {
      const parent = dirname(at);
      if (parent === at) return null;
      at = parent;
      stat = lstat(at);
    }
    // A link is read where it sits, but the names in it are looked up in its target, which may be on another device.
    if (stat.isSymbolicLink()) return null;
    const known = byDevice.get(stat.dev);
    if (known !== undefined) return known;
    const found = probe(at, stat, stat.dev);
    if (found !== null) byDevice.set(stat.dev, found);
    return found;
  };

  return (path) => {
    const remembered = byPath.get(path);
    if (remembered !== undefined) return remembered;
    let found: boolean | null;
    try {
      found = answer(path);
    } catch {
      found = null;
    }
    if (options.platform === "linux" && found === true) found = null;
    if (byPath.size >= PATHS_REMEMBERED) byPath.clear();
    byPath.set(path, found);
    return found;
  };
}
