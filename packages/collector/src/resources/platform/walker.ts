/**
 * One tree accumulator for every platform adapter (ADR 011 decision 2): what
 * removing a directory would free, measured without ever opening a file.
 *
 * - Hard links count once, and only when every link to the inode was seen
 *   inside the tree: a link that lives outside keeps the blocks alive. A file
 *   with more links than one keeps a row until its last link is seen; then
 *   its bytes join the total and the row goes, so a walk holds rows only for
 *   files still waiting for a link. Each folder is listed once, so this is
 *   exact, and no file's bytes are counted twice, for a tree that does not
 *   change while it is walked. A walk may be carried for minutes, so a row
 *   keeps the largest link count any sighting of its file gave and the
 *   smallest private size: for a file whose first sighting showed more than
 *   one link, a link made between two sightings, inside the tree or outside
 *   it, leaves the row waiting, and the file reads as shared. What stays
 *   open in a tree that changes under the walk, each of which can leave a
 *   measure that reads complete wrong:
 *   - a name moved from a folder already listed to one not yet listed is
 *     seen twice with its link count unchanged, so a file with a link
 *     outside can be counted as the tree's own;
 *   - names removed after they were seen and others made in their place can
 *     fold a file a second time;
 *   - an inode number freed and given to another file during the walk is
 *     taken for the first file;
 *   - a file first seen with one link is counted then and there, so a link
 *     made to it afterwards outside the tree leaves it counted as the tree's
 *     own, and so does a name made for it in a folder not yet listed
 *     together with a link outside, where it also reads as shared;
 *   - a file with one link moved from a folder already listed to one not yet
 *     listed is counted twice, and so is every file in a folder moved that
 *     way.
 * - Dataless files (iCloud evicted) are counted, never read, and free nothing.
 *   Dataless directories are never entered, because listing one downloads it.
 * - A file frees at most its physical extent: the smaller of the platform's
 *   private size and its allocated blocks.
 * - Clones share blocks, so each clone's private size is near zero, and a tree
 *   holding both sides of a clone frees more than its total says: the total is
 *   a floor, and the clone ids are kept so clone groups can be shown.
 * - Symlinks are counted as entries and never followed.
 * - A walk stops at its deadline between directories and returns its state,
 *   so the next pass resumes where this one stopped.
 * - A folder on another device than the root, or whose device the platform
 *   could not give, or that its volume marks a mount point or does not say
 *   whether it is one, is never listed: it is counted in `mounts`, and any
 *   makes the measure incomplete. Without the root's device no folder below
 *   the root is entered, and a root that is a mount point, or whose volume
 *   does not say, lists nothing.
 * - Each folder waiting to be listed keeps the entry count, device and inode
 *   the listing that found it gave (the root's own facts for the root), in an
 *   array beside the list of waiting folders, so no path is held twice.
 *   `listDir` is asked for the folder by its device and inode, and answers
 *   null (unreadable) when the folder it opened is another: one moved, or a
 *   link swapped in for a folder above it, since it was found.
 * - A listing shorter than its folder's entry count is unreadable, and
 *   nothing in it is counted: a listing can come back short without an error.
 *   A longer one is complete (something was made in between); a count the
 *   volume did not give checks nothing.
 * - A folder too big for the process listing it waits, in the state, for a
 *   process of its own, and the walk stops there. A call for waiting folders
 *   lists only them, and what they hold goes on the stack for ordinary calls;
 *   when the first of them is still too big, it is unreadable for good, since
 *   that process had nothing else to spend.
 * - It notes what it lists without opening anything: a `.git` entry at the
 *   top apart from every one below, a bare repository by its contents (a
 *   `HEAD` beside an `objects` folder, outside any `.git` folder), and
 *   how many names a name test matches. These are counts, never names, and
 *   they say something only when the walk listed every folder. The checkout
 *   names match whatever their case or Unicode form, on every platform, as
 *   every matching site compares (`checkoutName`): `.GIT`, `Head` and
 *   `Objects` count as `.git`, `HEAD` and `objects`.
 * - It counts what the runner refuses inside an item (actions/verify.ts):
 *   special files (sockets, FIFOs, devices) as `others`, folders another uid
 *   owns or that others may write, and entries whose change time, or folders
 *   whose owner or mode, the platform could not give. Its newest time is each
 *   entry's last change, its modification time or its status change time
 *   (ctime) when that is later, as the runner's.
 *
 * `walkTree`, `bareRepositoryShape`, `checkoutName`, `resumableWalk` and
 * `nameTest` are self-contained on purpose: each references nothing outside
 * its own body but `bareRepositoryShape`, `checkoutName` and `resumableWalk`
 * (walkTree's helpers, `checkoutName` bareRepositoryShape's too), because the
 * darwin adapter embeds all five sources (Function.toString) in a JavaScript
 * for Automation script. Keep it that way: no imports, no outer constants, no
 * other helpers.
 */

export interface WalkEntry {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  inode: number;
  links: number;
  size: number;
  allocated: number;
  /** Bytes only this file holds; null when the platform cannot say. */
  privateBytes: number | null;
  mtimeMs: number;
  /** Its status change time (ctime); null when the platform could not give it. */
  ctimeMs: number | null;
  /** Its owner's uid; null when the platform could not give it. */
  uid: number | null;
  /** Its permission bits, the sticky bit among them; null when the platform could not give them. */
  mode: number | null;
  dataless: boolean;
  cloneId: number | null;
  /** The device the entry is on; null when the platform could not give it. */
  device: number | null;
  /** A folder's entry count as its volume reports it; null for anything else, or when the volume does not say. */
  entryCount: number | null;
  /**
   * For a folder: true when its volume marks it a mount point, false when it
   * says it is not one (or on a platform whose mounts show only by device),
   * and null when it does not say, which counts as one. Null for anything
   * else.
   */
  mountPoint: boolean | null;
}

/**
 * The root's own facts for a fresh walk: its device and inode, its entry count
 * when it is a folder whose volume reports one, and whether it is a mount
 * point (false for anything but a folder; null when its volume does not say).
 */
export interface WalkTop {
  device: number | null;
  entryCount: number | null;
  inode: number | null;
  mountPoint: boolean | null;
}

/** What a waiting folder's listing gave for it: its entry count, device and inode, each null when not given. */
export type WalkFacts = [entryCount: number | null, device: number | null, inode: number | null];

/** The folder `listDir` is asked for: the device and inode its listing gave; null when either was not given. */
export interface WalkWant {
  device: number;
  inode: number;
}

/** The state version walkTree writes. walkTree and resumableWalk spell it out themselves, being self-contained. */
export const WALK_STATE_VERSION = 8;

export interface WalkState {
  /** A state of another version is never resumed: the walk starts over. */
  v: 8;
  /** The root's device; null when it was not given, and then no folder below the root is entered. */
  rootDevice: number | null;
  /** Folders on another device, on none the platform could give, or at a mount point: never listed. Any makes the measure incomplete. */
  mounts: number;
  /** Directories still to read, relative to the root ("" is the root). */
  stack: string[];
  /** What each folder in `stack` was found as, at the same index. */
  stackFacts: WalkFacts[];
  /** Directories too big for the process that tried them, waiting for one of their own; relative, as `stack`. */
  oversize: string[];
  /** What each folder in `oversize` was found as, at the same index. */
  oversizeFacts: WalkFacts[];
  apparent: number;
  allocated: number;
  /** Private bytes of single-link files seen so far, and of hard-linked files once their every link was seen. */
  privateSingle: number;
  /** False once any file's private size was unknown. */
  privateKnown: boolean;
  files: number;
  dirs: number;
  symlinks: number;
  /** Sockets, FIFOs, devices and anything else that is no file, folder or link. */
  others: number;
  /** Folders owned by another uid than the walk's owner. */
  foreignDirs: number;
  /** Folders writable by group or others. */
  openDirs: number;
  /** Entries whose change time, and folders whose owner or mode, the platform could not give. */
  factsUnknown: number;
  /** The newest last change of any entry: its modification time, or its status change time when that is later. */
  newestMtimeMs: number | null;
  datalessFiles: number;
  datalessDirs: number;
  /** Directories that could not be listed. Any makes the measure incomplete. */
  unreadable: number;
  /**
   * [inode, links, seen, privateBytes] for files with more than one link,
   * while a link is still to be seen: the largest link count and the smallest
   * private size its sightings gave.
   */
  multiLinks: Array<[number, number, number, number]>;
  /** Up to 64 distinct clone ids of files that share blocks. */
  cloneIds: number[];
  entries: number;
  /** A `.git` entry, of any type, directly in the root. */
  gitAtRoot: boolean;
  /** `.git` entries, of any type, in every folder below the root. */
  gitBelow: number;
  /** Folders holding a `HEAD` that is not a folder and an `objects` folder or link, not inside a `.git` folder. */
  bareRepos: number;
  /** Entries, of any type, whose names the name test matched; null without a name test. */
  credentialNames: number | null;
}

export interface WalkResult {
  done: boolean;
  state: WalkState;
}

/**
 * Walk `root` with `listDir` until done or until `deadlineAt` (epoch ms, as
 * returned by `now`). `listDir` is given the folder's path and the device and
 * inode it was found with, or null when either is unknown; it returns null
 * for a directory it cannot read or that is not that folder, and "oversize"
 * for one too big for the process listing it, which then waits in
 * `oversize` and ends this call. `isCredential` names the entries to
 * count; without one the count is unknown, and stays unknown for the rest of
 * the walk. `owner` is the uid every folder inside should belong to (the
 * runner's own): a folder of another uid is counted in `foreignDirs`, every
 * folder when it is null. With `oversizeOnly`, only waiting folders are
 * listed. `top` is the root's own
 * facts, read for a fresh walk; a resumed one keeps what its state holds. A
 * stored state `resumableWalk` refuses starts over, so a caller reads `top`
 * whenever that test says no.
 */
export function walkTree(
  root: string,
  listDir: (path: string, want: WalkWant | null) => WalkEntry[] | null | "oversize",
  deadlineAt: number,
  now: () => number,
  resume: WalkState | null,
  isCredential: ((name: string) => boolean) | null = null,
  owner: number | null = null,
  oversizeOnly = false,
  top: WalkTop | null = null,
): WalkResult {
  const names = typeof isCredential === "function" ? isCredential : null;
  const ownerUid = typeof owner === "number" ? owner : null;
  // A path inside a `.git` folder, in any case, tested in place and never on a copy.
  const gitPath = /(?:^|\/)\.git(?:\/|$)/iu;
  const resumable = resumableWalk(resume);
  const known = top !== null && top !== undefined;
  const fact = function (value: unknown): number | null {
    return typeof value === "number" ? value : null;
  };
  const state: WalkState = resumable
    ? (resume as WalkState)
    : {
        v: 8,
        rootDevice: known ? fact(top.device) : null,
        mounts: 0,
        stack: [""],
        stackFacts: [known ? [fact(top.entryCount), fact(top.device), fact(top.inode)] : [null, null, null]],
        oversize: [],
        oversizeFacts: [],
        apparent: 0,
        allocated: 0,
        privateSingle: 0,
        privateKnown: true,
        files: 0,
        dirs: 0,
        symlinks: 0,
        others: 0,
        foreignDirs: 0,
        openDirs: 0,
        factsUnknown: 0,
        newestMtimeMs: null,
        datalessFiles: 0,
        datalessDirs: 0,
        unreadable: 0,
        multiLinks: [],
        cloneIds: [],
        entries: 0,
        gitAtRoot: false,
        gitBelow: 0,
        bareRepos: 0,
        credentialNames: 0,
      };
  if (names === null) state.credentialNames = null;
  // A root at a mount point, or whose volume does not say, is not listed: what is under it belongs to another volume.
  if (!resumable && known && top.mountPoint !== false) {
    state.mounts += 1;
    state.stack = [];
    state.stackFacts = [];
  }
  const multi = new Map<number, [number, number, number, number]>();
  for (const row of state.multiLinks) multi.set(row[0], row);
  const clones = new Set<number>(state.cloneIds);

  let first = true;
  for (;;) {
    const waiting = oversizeOnly && state.oversize.length > 0;
    if (!waiting && (oversizeOnly || state.stack.length === 0)) break;
    if (!first && now() >= deadlineAt) break;
    const firstListing = first;
    first = false;
    const rel = (waiting ? state.oversize.pop() : state.stack.pop()) as string;
    const facts = (waiting ? state.oversizeFacts.pop() : state.stackFacts.pop()) as WalkFacts;
    const count = facts[0];
    const want = typeof facts[1] === "number" && typeof facts[2] === "number" ? { device: facts[1], inode: facts[2] } : null;
    const entries = listDir(rel === "" ? root : root + "/" + rel, want);
    if (entries === "oversize") {
      // The first folder of a call for waiting folders had all its process may hold: too big for any.
      if (oversizeOnly && firstListing) {
        state.unreadable += 1;
        continue;
      }
      state.oversize.push(rel);
      state.oversizeFacts.push(facts);
      break;
    }
    // Short of the count its volume gave: the listing ended early without saying so.
    if (entries === null || (typeof count === "number" && entries.length < count)) {
      state.unreadable += 1;
      continue;
    }
    // A `.git` folder's own HEAD and objects are its repository's, never another one inside.
    const inGit = gitPath.test(rel);
    for (const entry of entries) {
      state.entries += 1;
      if (checkoutName(entry.name, ".git")) {
        if (rel === "") state.gitAtRoot = true;
        else state.gitBelow += 1;
      }
      if (names !== null && state.credentialNames !== null && names(entry.name)) state.credentialNames += 1;
      // Its last change, as the runner takes it: the status change time when that is later.
      let changed = entry.mtimeMs;
      if (typeof entry.ctimeMs === "number") {
        if (entry.ctimeMs > changed) changed = entry.ctimeMs;
      } else {
        state.factsUnknown += 1;
      }
      if (state.newestMtimeMs === null || changed > state.newestMtimeMs) {
        state.newestMtimeMs = changed;
      }
      const childRel = rel === "" ? entry.name : rel + "/" + entry.name;
      if (entry.type === "dir") {
        state.dirs += 1;
        if (typeof entry.uid !== "number" || typeof entry.mode !== "number") state.factsUnknown += 1;
        else {
          if (ownerUid === null || entry.uid !== ownerUid) state.foreignDirs += 1;
          if ((entry.mode & 0o022) !== 0) state.openDirs += 1;
        }
        if (state.rootDevice === null || entry.device !== state.rootDevice || entry.mountPoint !== false) state.mounts += 1;
        else if (entry.dataless) state.datalessDirs += 1;
        else {
          state.stack.push(childRel);
          state.stackFacts.push([fact(entry.entryCount), entry.device, fact(entry.inode)]);
        }
        continue;
      }
      if (entry.type === "symlink") {
        state.symlinks += 1;
        continue;
      }
      if (entry.type !== "file") {
        state.others += 1;
        continue;
      }
      state.files += 1;
      state.apparent += entry.size;
      if (entry.dataless) {
        state.datalessFiles += 1;
        continue;
      }
      state.allocated += entry.allocated;
      if (entry.privateBytes === null) {
        state.privateKnown = false;
        continue;
      }
      const own = entry.privateBytes < entry.allocated ? entry.privateBytes : entry.allocated;
      if (entry.cloneId !== null && own < entry.allocated && clones.size < 64) {
        clones.add(entry.cloneId);
      }
      if (entry.links > 1) {
        const seen = multi.get(entry.inode);
        if (seen === undefined) {
          multi.set(entry.inode, [entry.inode, entry.links, 1, own]);
          continue;
        }
        // A link made since an earlier sighting shows in this one's count: the largest count is the one to reach.
        if (entry.links > seen[1]) seen[1] = entry.links;
        if (own < seen[3]) seen[3] = own;
        if (seen[2] + 1 >= seen[1]) {
          // Its last link: the bytes are the tree's own, and the row is done with.
          state.privateSingle += seen[3];
          multi.delete(entry.inode);
        } else {
          seen[2] += 1;
        }
        continue;
      }
      state.privateSingle += own;
    }
    if (!inGit && bareRepositoryShape(entries, true)) state.bareRepos += 1;
  }
  state.multiLinks = Array.from(multi.values());
  state.cloneIds = Array.from(clones.values());
  return { done: state.stack.length === 0 && state.oversize.length === 0, state };
}

/**
 * Whether walkTree resumes a stored state: this version's, each list of
 * waiting folders an array, and its facts one row a folder, each row a count,
 * a device and an inode that are numbers or null. The one test: walkTree
 * starts over on any other state, and an adapter asks it to know whether to
 * read the root's own facts. Self-contained, as walkTree is.
 */
export function resumableWalk(state: WalkState | null | undefined): state is WalkState {
  if (state === null || state === undefined || state.v !== 8) return false;
  // Every count a walk adds to, and every fact it keeps, as the walk writes it: a stored value of another type
  // would be added to as a string, or compared as one, so a state holding one starts over.
  const counts: unknown[] = [
    state.mounts, state.apparent, state.allocated, state.privateSingle, state.files, state.dirs, state.symlinks, state.others,
    state.foreignDirs, state.openDirs, state.factsUnknown,
    state.datalessFiles, state.datalessDirs, state.unreadable, state.entries, state.gitBelow, state.bareRepos,
  ];
  for (const value of counts) if (typeof value !== "number") return false;
  for (const value of [state.rootDevice, state.newestMtimeMs, state.credentialNames] as unknown[]) if (value !== null && typeof value !== "number") return false;
  if (typeof state.privateKnown !== "boolean" || typeof state.gitAtRoot !== "boolean") return false;
  if (!Array.isArray(state.cloneIds) || !Array.isArray(state.multiLinks)) return false;
  for (const id of state.cloneIds as unknown[]) if (typeof id !== "number") return false;
  for (const row of state.multiLinks as unknown[]) {
    if (!Array.isArray(row) || row.length !== 4) return false;
    for (const value of row as unknown[]) if (typeof value !== "number") return false;
  }
  const waiting: Array<[unknown, unknown]> = [
    [state.stack, state.stackFacts],
    [state.oversize, state.oversizeFacts],
  ];
  for (const [list, facts] of waiting) {
    if (!Array.isArray(list) || !Array.isArray(facts) || facts.length !== list.length) return false;
    for (const path of list as unknown[]) if (typeof path !== "string") return false;
    // A folder is listed only by the identity its row gives: a row of anything else would check nothing.
    for (const row of facts as unknown[]) {
      if (!Array.isArray(row) || row.length !== 3) return false;
      for (const value of row as unknown[]) if (value !== null && typeof value !== "number") return false;
    }
  }
  return true;
}

/** Whether a walk has folders waiting for a process of their own, so its next measure lists them alone. */
export function hasDeferredFolders(state: WalkState | null | undefined): boolean {
  return resumableWalk(state) && state.oversize.length > 0;
}

/**
 * Whether `name` is `checkout` (`.git`, `head` or `objects`, in lower case)
 * whatever its case or Unicode form: equal after NFC, upper case, lower case
 * and NFC again. That is protection.ts `folded` without its sharp s step,
 * which changes no answer here: no checkout name (`.git`, `head`, `objects`)
 * holds ss (re-check of 344c033c, round 5, R5-S2). An ASCII name is compared
 * a character at a time and copies nothing; only a name above U+007F of the
 * checkout's length is folded, which copies it (darwin.ts charges that). A
 * name of another length never folds to an ASCII name of this one, and a
 * differing ASCII character never folds to the checkout's
 * (resources-walker.test.ts checks every code point).
 */
export function checkoutName(name: string, checkout: string): boolean {
  if (name.length !== checkout.length) return false;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code > 0x7f) return name.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC") === checkout;
    if ((code >= 65 && code <= 90 ? code + 32 : code) !== checkout.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Whether one folder's listing has a bare repository's shape: a `HEAD` that is
 * not a folder (old git kept it as a symlink) beside an `objects` that is a
 * folder or a symlink. With `foldCase` names match whatever their case or
 * Unicode form (`checkoutName`); the scanner's walk always folds, and the
 * runner folds on darwin. The one definition: the walk counts with it, and a
 * removal's walk refuses a folder it matches.
 */
export function bareRepositoryShape(entries: ReadonlyArray<{ name: string; type: WalkEntry["type"] }>, foldCase: boolean): boolean {
  const fold = foldCase === true;
  let head = false;
  let objects = false;
  for (const entry of entries) {
    if (entry.type !== "dir" && (fold ? checkoutName(entry.name, "head") : entry.name === "HEAD")) head = true;
    else if ((entry.type === "dir" || entry.type === "symlink") && (fold ? checkoutName(entry.name, "objects") : entry.name === "objects")) objects = true;
  }
  return head && objects;
}

/** What a finished walk says removing the tree would free. */
export interface TreeMeasure {
  apparentBytes: number;
  allocatedBytes: number;
  /** Null when any file's private size was unknown, or any directory unreadable or on another device. */
  privateBytes: number | null;
  files: number;
  dirs: number;
  symlinks: number;
  /** Sockets, FIFOs, devices and other entries that are no file, folder or link. */
  others: number;
  /** Every entry listed below the root. */
  entries: number;
  /** Folders owned by another uid than the walk's owner. */
  foreignDirs: number;
  /** Folders writable by group or others. */
  openDirs: number;
  /** Entries whose change time, and folders whose owner or mode, the platform could not give. */
  factsUnknown: number;
  /** The newest last change of any entry (modification or status change time), as the runner's walk takes it. */
  newestMtimeMs: number | null;
  datalessFiles: number;
  datalessDirs: number;
  unreadableDirs: number;
  /** Folders on another device, never listed. */
  mounts: number;
  /** Hard-linked inodes with a link the walk did not see inside the tree: present, never freed. */
  sharedHardLinks: number;
  cloneIds: number[];
  /**
   * `.git` entries at the top and below it, and bare repositories by content.
   * Null unless the walk listed every folder: one it could not read, a
   * dataless one it never entered, or one on another device may hold a
   * checkout.
   */
  git: { atRoot: boolean; below: number; bare: number } | null;
  /** Entries the name test matched; null unless every folder was listed with one. */
  credentialNames: number | null;
}

/**
 * A test that a name matches one of `sources`, regular expressions over the
 * whole name spelled in lower case. Unlike a shell glob, a leading dot hides
 * nothing. Case is ignored by the expression itself (Unicode case folding,
 * the `u` flag), so no name is copied: it matches every name its lower-case
 * spelling would, and a few more, such as `ſ` for `s` (resources-walker.test.ts
 * checks every code point). That is simple case folding, which takes one
 * character for one. A volume that ignores case also takes the nine whose
 * full case fold is more than one character, all ASCII (`ß` and `ẞ` for
 * `ss`, `ﬀ` ff, `ﬁ` fi, `ﬂ` fl, `ﬃ` ffi, `ﬄ` ffl, `ﬅ` and `ﬆ` st), and
 * so does every program that opens the name with it: a name holding any of
 * them is tested again with each spelled out, on one copy (re-check of
 * 344c033c, R5-N2; audit of B1, S1). resources-walker.test.ts finds the nine
 * over every code point. The darwin spawn charges that copy (darwin.ts).
 */
export function nameTest(sources: readonly string[]): (name: string) => boolean {
  const patterns: RegExp[] = [];
  for (let i = 0; i < sources.length; i += 1) patterns.push(new RegExp("^(?:" + sources[i] + ")$", "isu"));
  return function (name: string): boolean {
    for (let i = 0; i < patterns.length; i += 1) if ((patterns[i] as RegExp).test(name)) return true;
    if (!/[\u00df\u1e9e\ufb00-\ufb06]/.test(name)) return false;
    const letters: Record<string, string> = { "\u00df": "ss", "\u1e9e": "ss", "\ufb00": "ff", "\ufb01": "fi", "\ufb02": "fl", "\ufb03": "ffi", "\ufb04": "ffl", "\ufb05": "st", "\ufb06": "st" };
    const spelled = name.replace(/[\u00df\u1e9e\ufb00-\ufb06]/g, (character) => letters[character] as string);
    for (let i = 0; i < patterns.length; i += 1) if ((patterns[i] as RegExp).test(spelled)) return true;
    return false;
  };
}

export function finishWalk(state: WalkState): TreeMeasure {
  const pending = state.stack.length + state.oversize.length;
  const complete = state.privateKnown && state.unreadable === 0 && state.mounts === 0 && pending === 0;
  const listedAll = state.unreadable === 0 && state.mounts === 0 && state.datalessDirs === 0 && pending === 0;
  return {
    apparentBytes: state.apparent,
    allocatedBytes: state.allocated,
    privateBytes: complete ? state.privateSingle : null,
    files: state.files,
    dirs: state.dirs,
    symlinks: state.symlinks,
    others: state.others,
    entries: state.entries,
    foreignDirs: state.foreignDirs,
    openDirs: state.openDirs,
    factsUnknown: state.factsUnknown,
    newestMtimeMs: state.newestMtimeMs,
    datalessFiles: state.datalessFiles,
    datalessDirs: state.datalessDirs,
    unreadableDirs: state.unreadable,
    mounts: state.mounts,
    // Every row left is a file with a link the walk did not see.
    sharedHardLinks: state.multiLinks.length,
    cloneIds: state.cloneIds,
    git: listedAll ? { atRoot: state.gitAtRoot, below: state.gitBelow, bare: state.bareRepos } : null,
    credentialNames: listedAll ? state.credentialNames : null,
  };
}
