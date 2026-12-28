/**
 * Re-verifying an item at the moment it would be acted on (ADR 011 decision
 * 8c): one temp group member, or one path row (a dependency folder, a build
 * folder, a catalog cache). What the ledger recorded only names the
 * candidate; every check here reads the file system as it is now. The first
 * check that fails is the reason the item is left, and nothing is touched.
 *
 * A member: its name still belongs to the group; the root is exactly a
 * configured temp root, not a link, and trusted (`trustedRoot`).
 *
 * A path item: it sits inside the folder it would be set aside in, that
 * folder is its own real path, and every folder from `/` down to the item's
 * parent is a real folder held to `trustedRoot`, so no other user can swap
 * any of them.
 *
 * Then, for both: the item is a real folder or file, this user's, the
 * recorded inode, on the recorded device and the device it is set aside on,
 * and as a folder writable by no one else; its real path is its path; no
 * protected path covers it; the developer's keep list does not keep it (a
 * list that cannot be trusted keeps everything); no session that owns it, or
 * that Claude Code recorded working in it, is live now; no process holds
 * anything under it; and a bounded walk finds no checkout (a `.git` name in
 * any case, or a folder shaped like a bare repository, the item's own top
 * included), no credential (except inside a dependency folder, whose files
 * restore from its lockfile), no socket, no other device, no folder another
 * user owns or others may write, and nothing changed within the kind's quiet
 * window. For `trash` the walk also refuses an item holding any protected
 * path or a path the privacy guard keeps (the item goes whole, or not at
 * all), and a `worktree` row's repository takes its own and nested `.git`
 * folders with it: only there are checkout names allowed, and a registered
 * checkout inside still refuses it, as does a repository inside that serves
 * a linked worktree outside the item, or whose linked worktrees cannot be
 * read (`linkedWorktreeOutside`). Every git folder inside is read that way:
 * a `.git` folder, a folder shaped like a bare repository, and every folder
 * below a `.git/modules` folder, where a submodule's git folder lives. A
 * change is the later of an entry's
 * mtime and ctime: copying with `cp -p`, `tar x`, or `rsync -a` sets the
 * mtime back, never the ctime. An item holding more entries than the walk's
 * bound is left whole as `too_large`; one whose walk runs out of time is
 * `walk_incomplete`.
 *
 * Last, for a path item, its kind's own evidence (git and the catalog's
 * sibling): asked after the walk, so what git tracks or ignores is read as
 * late as it can be before the item is set aside.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { GroupMemberForAction } from "../resources/query.ts";
import { TEMP_NEVER, segmentMatcher } from "../resources/catalog.ts";
import { isCredentialName, matchKey, protectedPathReasons } from "../resources/protection.ts";
import { isKept, type KeepList } from "../resources/keep.ts";
import type { PrivacyGuard } from "../resources/privacy.ts";
import { processesUnder, type ProcessSnapshot } from "../resources/platform/types.ts";
import { bareRepositoryShape, type WalkEntry } from "../resources/platform/walker.ts";
import type { MemberSkipReason } from "./audit.ts";
import { NODE_READ_IO, isCheckoutName, writableByOthers, type ReadIo } from "./remove.ts";

export interface MemberWalkLimits {
  /** Entries one item's walk may visit; an item holding more is left as `too_large`. */
  entriesMax: number;
  /** Wall time one item's walk may take before it is left as `walk_incomplete`. */
  wallMs: number;
}

/**
 * What one path item's walk may visit, and the same bound for its removal
 * (ADR 011 U5b, Q2). A dependency folder holds far more entries than a temp
 * member, so its bound is its own.
 *
 * The entry bound is meant to give a removal twice the time it needs, so an
 * item the walk passes is not left in part for being large. Measured on trees
 * of 100-byte files, one entry in ten a folder.
 *
 * Audit u5b1fix-8f67abbe (S3), at 1-minute load 12 to 20, at 250,000
 * entries, one removal cut in eight:
 *
 *   through the runner: 19.0 s
 *   seven direct removals: 17.7, 18.6, 19.0, 20.1, 22.1 and 27.6 s, and one
 *     cut at its 30 s bound
 *   100,000 entries, two direct removals: 7.6 and 8.2 s
 *
 * The cut run removed under 8,300 entries a second, about 250,000 in the 30 s
 * a removal has; half of that is 125,000.
 *
 * Audit u5b1fix2-fd82e271 (N-a), at 125,000 entries: 22 of 22 removals
 * complete, in 7.5 to 17.5 s.
 *
 *   beside other work, 1-minute load up to 16: 7.5 to 13.5 s, at least 2.2x
 *   beside the full collector test suite: 16.9 and 17.5 s, about 7,100
 *     entries a second, 1.7x
 *
 * So the 2x holds under ordinary load and not beside a full test suite. A
 * removal cut at its bound is journaled and reported, never hidden. A larger
 * item is left whole as `too_large`. A resumable removal or a longer bound
 * waits for real data (U7).
 */
export const PATH_ITEM_WALK_LIMITS: MemberWalkLimits = { entriesMax: 125_000, wallMs: 30_000 };

/** Why a session's liveness leaves an item; null when none does. */
export type OwnerCheck = (path: string) => "owner_live" | "in_use_unknown" | null;

/** What every item check reads besides the item. */
export interface ItemChecks {
  uid: number;
  platform: "darwin" | "linux";
  home: string;
  seorakDir: string;
  registeredCheckouts: readonly string[];
  privacyGuard: PrivacyGuard;
  /** Null when no snapshot could be taken: every item is then left. */
  snapshot: ProcessSnapshot | null;
  nowMs: number;
  /** Nothing inside may have changed within this long of now; null when the kind has no quiet window. */
  quietMs: number | null;
  walk: MemberWalkLimits;
  /*
   * The three walk options below each let something through only at their one
   * allowing value (`allow`, `allow`, `ignore`). Omitted, or any other value,
   * they refuse: a context built without one, as a test or a later caller may,
   * is held to the strict walk, never the loose one.
   */
  /**
   * `skip` leaves an item holding a credential name; `allow` lets a
   * dependency folder's own files go with it, and a linked worktree's, whose
   * tracked files its commits keep and whose ignored ones worktree.ts checks
   * itself. Checkout names are never allowed.
   */
  credentialNames: "skip" | "allow";
  /**
   * `refuse` leaves an item holding a `.git` name or a bare repository's
   * shape; `allow`, only for a `worktree` row's trash, lets the repository's
   * own and nested git folders go with it. `own_git_file`, for the walk of a
   * linked worktree `remove_worktree` makes, allows one `.git` name only: a
   * regular file directly in the item, the worktree's own. Any other, at any
   * depth, and a bare repository's shape leave it: git never lists a `.git`
   * inside a tracked folder, so a repository nested there is neither
   * untracked nor ignored, and `git worktree remove` would delete it with
   * history found nowhere else.
   */
  checkoutNames: "refuse" | "allow" | "own_git_file";
  /** `refuse` leaves an item holding any protected path (`protectedInside`); `ignore` checks only the item's own. */
  keptInside: "refuse" | "ignore";
  /** The developer's keep list, read once per run; null when it cannot be trusted, which leaves every item. */
  keep: KeepList | null;
  /** Owner liveness, derived again now (see owner.ts). */
  owner: OwnerCheck;
  clock: () => number;
  /** The walk's reads; tests replace them to stage a mount, another owner, or a slow disk. */
  io?: ReadIo;
}

export interface VerifyContext extends ItemChecks {
  /** The group's root and pattern, as the ledger holds them. */
  root: string;
  pattern: string;
  /** The temp roots this runner may act in, as real absolute paths. */
  configuredRoots: readonly string[];
}

export interface PathItemContext extends ItemChecks {
  /** The folder the item is renamed into before removal: its checkout's top, or its own parent. */
  setAsideFolder: string;
  /** Checks only the item's kind can make (git, the catalog's sibling); run last, after the walk. */
  kindCheck: () => Promise<MemberSkipReason | null>;
}

export type VerifyResult =
  /** `topMtimeMs`: the item's top-level modification time, whole milliseconds, from the same lstat as `ino`. */
  | { ok: true; ino: number; dev: number; topMtimeMs: number; bytes: number }
  | { ok: false; reason: MemberSkipReason };

/**
 * What the checks before a tool's own prune need (A2): a path item's, with no
 * walk, no window and no kind evidence, since the tool decides what inside the
 * item it removes. `folder` is where `clean` would set the item aside: its
 * placement, though a prune sets nothing aside.
 */
export type PruneItemContext = Omit<ItemChecks, "quietMs" | "walk" | "credentialNames" | "checkoutNames" | "keptInside"> & { folder: string };

/**
 * The item a prune may run on, as it is now; nothing walked, so no size.
 * `topMtimeMs` is its top-level modification time, whole milliseconds, from
 * the same lstat as `ino`, for store.ts `sizeDue`.
 */
export type PruneVerifyResult = { ok: true; ino: number; dev: number; topMtimeMs: number } | { ok: false; reason: MemberSkipReason };

const never = TEMP_NEVER.map(segmentMatcher);

/**
 * The path as the file system spells it. The native call, because the
 * JavaScript one keeps the case it was given, so on a case-insensitive volume
 * another spelling of a name would pass as real.
 */
function realOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/**
 * A root an action may work in: owned by this user or by root, and writable by
 * no one else unless the sticky bit keeps others from renaming or removing what
 * this user owns there (as on `/tmp`). Anywhere else, another user could swap
 * a folder in the moment between a check and an unlink. Every root an action
 * works in is held to this. The mode bits are read; an ACL that lets another
 * user write is not.
 */
export function trustedRoot(stats: Stats, uid: number): boolean {
  return (stats.uid === uid || stats.uid === 0) && (!writableByOthers(stats) || (stats.mode & 0o1000) !== 0);
}

export interface WalkFindings {
  complete: boolean;
  newestMs: number;
  bytes: number;
  found: MemberSkipReason | null;
}

/** When an entry last changed: its mtime, or its ctime when that is later. */
const changedMs = (stats: Stats) => Math.max(stats.mtimeMs, stats.ctimeMs);

/** How the measure walk's bare-repository test names an entry the walk kept: a folder, a link, or a file. */
function entryType(stats: Stats): WalkEntry["type"] {
  if (stats.isDirectory()) return "dir";
  return stats.isSymbolicLink() ? "symlink" : "file";
}

/**
 * Walk an item without following links, stopping at the first disqualifier
 * or the bound: at most `entriesMax` entries below the item, the same count
 * removal may visit. A file with several links is counted once, wherever its
 * other links are. Each folder's listing, the item's own included, is held to
 * the measure walk's test for a bare repository, which no `.git` name marks.
 * `remove_worktree` also walks each ignored folder a worktree holds, and its
 * admin folder, with it (worktree.ts).
 */
export function walkItem(path: string, top: Stats, context: ItemChecks): WalkFindings {
  const io = context.io ?? NODE_READ_IO;
  const started = context.clock();
  let visited = 0;
  let newestMs = changedMs(top);
  let bytes = top.blocks * 512;
  const counted = new Set<number>();
  const result = (found: MemberSkipReason | null, complete = true): WalkFindings => ({ complete, newestMs, bytes, found });
  if (!top.isDirectory()) return result(null);

  // `read`: the folder's linked worktrees were already read, as a `.git` folder or one below `.git/modules`.
  // `modules`: the folder is a `.git` folder's `modules`, or below one.
  const folders: Array<{ folder: string; read: boolean; modules: boolean }> = [{ folder: path, read: false, modules: false }];
  while (folders.length > 0) {
    const { folder, read, modules } = folders.pop()!;
    let names: string[];
    try {
      names = io.readdir(folder);
    } catch {
      return result(null, false);
    }
    const listing: Array<{ name: string; type: WalkEntry["type"] }> = [];
    for (const name of names) {
      visited += 1;
      if (visited > context.walk.entriesMax) return result("too_large");
      if (context.clock() - started > context.walk.wallMs) return result(null, false);
      // Only `allow` lets a `.git` name through, and `own_git_file` one directly in the item, to its type check below.
      // Any other value, or none, refuses.
      if (isCheckoutName(name) && context.checkoutNames !== "allow" && !(context.checkoutNames === "own_git_file" && folder === path)) return result("checkout_inside");
      if (context.credentialNames !== "allow" && isCredentialName(name)) return result("holds_credentials");
      const entry = join(folder, name);
      if (context.keptInside !== "ignore" && protectedInside(entry, context)) return result("protected");
      let stats: Stats;
      try {
        stats = io.lstat(entry);
      } catch {
        return result(null, false);
      }
      if (stats.dev !== top.dev) return result("mount_point");
      if (context.checkoutNames === "own_git_file" && isCheckoutName(name) && !stats.isFile()) return result("checkout_inside");
      if (stats.isSocket() || stats.isFIFO() || stats.isCharacterDevice() || stats.isBlockDevice()) return result("in_use");
      listing.push({ name, type: entryType(stats) });
      newestMs = Math.max(newestMs, changedMs(stats));
      if (stats.isDirectory()) {
        if (stats.uid !== context.uid) return result("not_owned");
        if (writableByOthers(stats)) return result("writable_by_others");
        // A submodule's git folder is `.git/modules/<name>`, and its name may hold slashes: every folder below counts.
        const gitFolder = isCheckoutName(name) || modules;
        if (context.checkoutNames === "allow" && gitFolder && linkedWorktreeOutside(entry, path, io)) return result("checkout_inside");
        bytes += stats.blocks * 512;
        folders.push({ folder: entry, read: gitFolder, modules: modules || (isCheckoutName(basename(folder)) && name.toLowerCase() === "modules") });
      } else if (!counted.has(stats.ino)) {
        // Every entry here is on the member's device, so the inode alone names the file.
        counted.add(stats.ino);
        bytes += stats.blocks * 512;
      }
    }
    if (bareRepositoryShape(listing, context.platform === "darwin")) {
      if (context.checkoutNames !== "allow") return result("checkout_inside");
      if (!read && linkedWorktreeOutside(folder, path, io)) return result("checkout_inside");
    }
  }
  return result(null);
}

/** The most a linked worktree's `gitdir` file may hold: one path. */
const GITDIR_MAX_BYTES = 4_096;

/**
 * Whether the repository whose git folder is `gitFolder` serves a linked
 * worktree outside `item`, or one it cannot say: each
 * `<gitFolder>/worktrees/<name>/gitdir` names that worktree's own `.git`,
 * absolute or relative to `<gitFolder>/worktrees/<name>`, and must name a
 * path strictly inside the item, compared exactly. Trashing the repository
 * would take the worktree's history and index with it, and leave the
 * worktree, which the developer did not select, broken. A gitdir that cannot
 * be read, is not a regular file, or is empty counts as outside. It is opened
 * without following a link and without waiting (`O_NOFOLLOW | O_NONBLOCK`),
 * and read only while the opened file is a regular one: a FIFO or a device
 * put in its place after the `lstat` never blocks the run.
 */
function linkedWorktreeOutside(gitFolder: string, item: string, io: ReadIo): boolean {
  const admins = join(gitFolder, "worktrees");
  let names: string[];
  try {
    names = io.readdir(admins);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  for (const name of names) {
    const admin = join(admins, name);
    const file = join(admin, "gitdir");
    let named: string | null;
    try {
      const stats = io.lstat(file);
      if (!stats.isFile() || stats.size > GITDIR_MAX_BYTES) return true;
      named = readGitdir(file);
    } catch {
      return true;
    }
    if (named === null) return true;
    if (named === "" || !resolve(admin, named).startsWith(`${item}${sep}`)) return true;
  }
  return false;
}

/**
 * A gitdir file's text, trailing whitespace trimmed as git trims it; null
 * when what opens is not a regular file, holds more than one path's worth, or
 * holds a NUL byte, which git reads only up to.
 */
function readGitdir(file: string): string | null {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) return null;
    const buffer = Buffer.alloc(GITDIR_MAX_BYTES + 1);
    let length = 0;
    for (;;) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
      if (length > GITDIR_MAX_BYTES) return null;
    }
    const text = buffer.subarray(0, length).toString("utf8").trimEnd();
    return text.includes("\0") ? null : text;
  } finally {
    closeSync(fd);
  }
}

/** Whether `entry`, or any folder it holds, is a registered checkout. */
function registeredAt(entry: string, context: Pick<ItemChecks, "registeredCheckouts">): boolean {
  const at = matchKey(entry);
  return context.registeredCheckouts.some((checkout) => {
    const key = matchKey(checkout);
    return key === at || key.startsWith(at === sep ? sep : at + sep);
  });
}

/**
 * Whether a protected path covers `entry`, an entry inside an item, or the
 * privacy guard keeps it. Where checkout names are allowed (a `worktree`
 * row's trash), or the item's own `.git` file is (the row walk
 * `remove_worktree` makes), a `.git` name in its path does not count as
 * source: the repository's own git folder or file goes with it, and any other
 * `.git` name has already left the item. A registered checkout,
 * Seorak's store, a credential home, and app-managed data always count.
 */
export function protectedInside(
  entry: string,
  context: Pick<ItemChecks, "platform" | "home" | "seorakDir" | "registeredCheckouts" | "privacyGuard" | "checkoutNames">,
): boolean {
  const reasons = protectedPathReasons(entry, {
    platform: context.platform,
    home: context.home,
    seorakDir: context.seorakDir,
    registeredCheckouts: context.registeredCheckouts,
  });
  const allowsNames = context.checkoutNames === "allow" || context.checkoutNames === "own_git_file";
  const counted = allowsNames && !registeredAt(entry, context) ? reasons.filter((reason) => reason !== "source") : reasons;
  return counted.length > 0 || context.privacyGuard.isProtected(entry);
}

/** Whether a protected path or the keep list covers the item; null when neither does. */
function checkProtected(path: string, context: Pick<ItemChecks, "platform" | "home" | "seorakDir" | "registeredCheckouts" | "privacyGuard" | "keep">): MemberSkipReason | null {
  // No protected path covers it.
  const protection = {
    platform: context.platform,
    home: context.home,
    seorakDir: context.seorakDir,
    registeredCheckouts: context.registeredCheckouts,
  };
  if (protectedPathReasons(path, protection).length > 0 || context.privacyGuard.isProtected(path)) return "protected";
  // The developer's keep list; one that cannot be trusted could keep anything.
  if (context.keep === null) return "in_use_unknown";
  if (isKept(context.keep, [path], context.platform)) return "protected";
  return null;
}

/** Owner, processes, and what is inside: the last checks before an item is acted on. */
function checkInUse(path: string, stats: Stats, context: ItemChecks): VerifyResult {
  const skip = (reason: MemberSkipReason): VerifyResult => ({ ok: false, reason });
  const owner = context.owner(path);
  if (owner !== null) return skip(owner);
  if (context.snapshot === null) return skip("in_use_unknown");
  if (processesUnder(context.snapshot, path).length > 0) return skip("in_use");
  const walk = walkItem(path, stats, context);
  if (walk.found !== null) return skip(walk.found);
  if (!walk.complete) return skip("walk_incomplete");
  // Refused unless the window is met: a window or clock that is missing or not a number never meets it.
  if (context.quietMs !== null && !(context.nowMs - walk.newestMs >= context.quietMs)) return skip("recently_active");
  return { ok: true, ino: stats.ino, dev: stats.dev, topMtimeMs: Math.floor(stats.mtimeMs), bytes: walk.bytes };
}

/** The item as it is now, against what the ledger recorded. */
function checkEntry(path: string, recorded: { inode: number | null; device: number | null }, devices: readonly number[], uid: number): Stats | MemberSkipReason {
  let stats: Stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "path_changed";
  }
  if (stats.isSymbolicLink()) return "symlink";
  if (!stats.isDirectory() && !stats.isFile()) return "in_use";
  if (stats.uid !== uid) return "not_owned";
  if (stats.isDirectory() && writableByOthers(stats)) return "writable_by_others";
  if (stats.ino !== recorded.inode) return "replaced";
  // A ledger without a device (null) never matches.
  if (stats.dev !== recorded.device || devices.some((dev) => dev !== stats.dev)) return "mount_point";
  // Its real path is its path.
  if (realOrNull(path) !== path) return "path_changed";
  return stats;
}

export function verifyMember(member: GroupMemberForAction, context: VerifyContext): VerifyResult {
  const path = member.path;
  const name = basename(path);
  const skip = (reason: MemberSkipReason): VerifyResult => ({ ok: false, reason });

  // 1. The name still belongs to the group.
  if (dirname(path) !== context.root) return skip("path_changed");
  if (!segmentMatcher(context.pattern)(name) || never.some((matches) => matches(name))) return skip("name_changed");

  // 2. The root is exactly one this runner may act in; a root that resolves elsewhere is outside them all.
  if (!context.configuredRoots.includes(context.root)) return skip("outside_roots");
  if (realOrNull(context.root) !== context.root) return skip("outside_roots");
  let rootStats: Stats;
  try {
    rootStats = (context.io ?? NODE_READ_IO).lstat(context.root);
  } catch {
    return skip("path_changed");
  }
  if (!trustedRoot(rootStats, context.uid)) return skip("outside_roots");

  // 3. The entry itself, as it is now, at its own real path.
  const entry = checkEntry(path, member, [rootStats.dev], context.uid);
  if (typeof entry === "string") return skip(entry);

  // 4. Protection and the keep list.
  const covered = checkProtected(path, context);
  if (covered !== null) return skip(covered);

  // 5. Owner, processes, and what is inside.
  return checkInUse(path, entry, context);
}

/**
 * Every folder from `/` down to `folder`, each a real folder (never a link)
 * held to `trustedRoot`. Its own stats, or null when any fails.
 */
export function trustedChain(folder: string, uid: number, io: ReadIo = NODE_READ_IO): Stats | null {
  let at: string = sep;
  let stats: Stats | null = null;
  for (const part of ["", ...folder.split(sep).filter((segment) => segment !== "")]) {
    at = part === "" ? sep : join(at, part);
    try {
      stats = io.lstat(at);
    } catch {
      return null;
    }
    if (!stats.isDirectory() || !trustedRoot(stats, uid)) return null;
  }
  return stats;
}

const strictlyInside = (path: string, folder: string) => path.startsWith(folder === sep ? sep : folder + sep) && path !== folder;

/**
 * The first three checks of a path item, `clean`'s and a prune's alike: the
 * item placed in `folder`, under folders no other user can change, and as the
 * ledger recorded it. Its stats, or why it is refused.
 */
function placedEntry(path: string, recorded: { inode: number | null; device: number | null }, folder: string, uid: number, io: ReadIo): Stats | MemberSkipReason {
  // 1. Placement: inside the folder it is set aside in, which is its own real path. A path spelled
  // through `.`, `..`, or a trailing slash fails the item's own real-path check below.
  if (!strictlyInside(path, folder)) return "outside_roots";
  if (realOrNull(folder) !== folder) return "outside_roots";

  // 2. No other user can change any folder above it, the set-aside folder included.
  const parent = trustedChain(dirname(path), uid, io);
  if (parent === null) return "outside_roots";
  let folderStats: Stats;
  try {
    folderStats = io.lstat(folder);
  } catch {
    return "outside_roots";
  }

  // 3. The entry itself, as it is now, on the device it is set aside on, at its own real path.
  return checkEntry(path, recorded, [parent.dev, folderStats.dev], uid);
}

/**
 * Re-verify a catalog cache right before its tool's own prune runs on it
 * (A2): placed and recorded as `clean`'s item is, not protected or kept, no
 * live owner, and no process inside. Nothing is walked and no window is
 * asked: the tool decides what inside it removes, and Seorak removes nothing.
 */
export function verifyPruneItem(path: string, recorded: { inode: number | null; device: number | null }, context: PruneItemContext): PruneVerifyResult {
  const skip = (reason: MemberSkipReason): PruneVerifyResult => ({ ok: false, reason });

  // 1 to 3, as for `clean`.
  const entry = placedEntry(path, recorded, context.folder, context.uid, context.io ?? NODE_READ_IO);
  if (typeof entry === "string") return skip(entry);

  // 4. Protection and the keep list.
  const covered = checkProtected(path, context);
  if (covered !== null) return skip(covered);

  // 5. Owner and processes; no walk.
  const owner = context.owner(path);
  if (owner !== null) return skip(owner);
  if (context.snapshot === null) return skip("in_use_unknown");
  if (processesUnder(context.snapshot, path).length > 0) return skip("in_use");
  return { ok: true, ino: entry.ino, dev: entry.dev, topMtimeMs: Math.floor(entry.mtimeMs) };
}

/**
 * Re-verify one path row's item (a dependency folder, a build folder, or a
 * catalog cache) right before it is set aside. `record` is the ledger's
 * inode and device for it.
 */
export async function verifyPathItem(
  path: string,
  recorded: { inode: number | null; device: number | null },
  context: PathItemContext,
): Promise<VerifyResult> {
  const skip = (reason: MemberSkipReason): VerifyResult => ({ ok: false, reason });

  // 1 to 3. Placed, under folders no other user can change, and the entry as the ledger recorded it.
  const entry = placedEntry(path, recorded, context.setAsideFolder, context.uid, context.io ?? NODE_READ_IO);
  if (typeof entry === "string") return skip(entry);

  // 4. Protection and the keep list.
  const covered = checkProtected(path, context);
  if (covered !== null) return skip(covered);

  // 5. Owner, processes, and what is inside.
  const usable = checkInUse(path, entry, context);
  if (!usable.ok) return usable;

  // 6. The kind's own evidence, last: git and the catalog's sibling, as they are once the walk is done.
  const kind = await context.kindCheck();
  if (kind !== null) return skip(kind);
  return usable;
}
