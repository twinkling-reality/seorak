/*
 * The one tree accumulator every platform adapter uses (ADR 011 decision 2):
 * what removing a directory frees. Driven here by a fake directory lister, so
 * every rule is pinned without touching a real filesystem.
 */
import { describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { CREDENTIAL_NAME_PATTERNS, CREDENTIAL_NAME_SOURCES } from "../src/resources/protection.ts";
import { AUDIT_R5N2_CREDENTIAL_SPELLINGS, AUDIT_R5N2_OTHER_SPELLINGS } from "./fixtures/resources/audit-344c033c-r5n2.ts";
import { AUDIT_B1_ASCII_FOLDS, AUDIT_B1_LIGATURE_SPELLINGS } from "./fixtures/resources/audit-b1-22a1bd3b.ts";
import { WALK_STATE_VERSION, bareRepositoryShape, checkoutName, finishWalk, hasDeferredFolders, nameTest, resumableWalk, walkTree, type WalkEntry, type WalkState, type WalkTop } from "../src/resources/platform/walker.ts";

type FakeTree = Record<string, WalkEntry[] | null>;

/** The device every fake entry is on unless a test says otherwise, and the root's facts on it. */
const DEV = 16_777_234;
const ROOT_INO = 2;
const TOP: WalkTop = { device: DEV, entryCount: null, inode: ROOT_INO, mountPoint: false };
/** The uid every fake entry belongs to unless a test says otherwise, and the walk's owner. */
const OWNER = 501;

function file(name: string, over: Partial<WalkEntry> = {}): WalkEntry {
  return {
    name,
    type: "file",
    inode: Math.floor(Math.random() * 1e9) + 10,
    links: 1,
    size: 100,
    allocated: 4096,
    privateBytes: 4096,
    mtimeMs: 1_000,
    ctimeMs: 1_000,
    uid: OWNER,
    mode: 0o644,
    dataless: false,
    cloneId: null,
    device: DEV,
    entryCount: null,
    mountPoint: null,
    ...over,
  };
}

function dir(name: string, over: Partial<WalkEntry> = {}): WalkEntry {
  return file(name, { type: "dir", size: 0, allocated: 0, privateBytes: null, mountPoint: false, mode: 0o755, ...over });
}

function lister(tree: FakeTree, calls: string[] = []) {
  return (path: string) => {
    calls.push(path);
    return path in tree ? tree[path]! : null;
  };
}

/** A lister whose spawn could not list the folders in `tooBig`. */
function deferring(tree: FakeTree, tooBig: ReadonlySet<string>, calls: string[] = []) {
  return (path: string): WalkEntry[] | null | "oversize" => {
    calls.push(path);
    if (tooBig.has(path)) return "oversize";
    return path in tree ? tree[path]! : null;
  };
}

const never = () => 0;
const FAR = Number.MAX_SAFE_INTEGER;
/** More calls than any tree here needs to finish: a resume loop that reaches it has a walk that never ends. */
const RESUME_CAP = 1_000;

/** walkTree with the root on DEV unless a test gives other root facts. */
function walk(
  root: string,
  listDir: Parameters<typeof walkTree>[1],
  deadlineAt: number,
  now: () => number,
  resume: WalkState | null,
  isCredential: ((name: string) => boolean) | null = null,
  owner: number | null = OWNER,
  oversizeOnly = false,
  top: WalkTop | null = TOP,
) {
  return walkTree(root, listDir, deadlineAt, now, resume, isCredential, owner, oversizeOnly, top);
}

describe("walkTree", () => {
  test("sums apparent, allocated and private bytes over nested directories", () => {
    const tree: FakeTree = {
      "/r": [file("a", { size: 10, allocated: 4096, privateBytes: 4096 }), dir("sub")],
      "/r/sub": [file("b", { size: 20, allocated: 8192, privateBytes: 8192, mtimeMs: 5_000 })],
    };
    const result = walk("/r", lister(tree), FAR, never, null);
    expect(result.done).toBe(true);
    expect(finishWalk(result.state)).toEqual({
      apparentBytes: 30,
      allocatedBytes: 12_288,
      privateBytes: 12_288,
      files: 2,
      dirs: 1,
      symlinks: 0,
      others: 0,
      entries: 3,
      foreignDirs: 0,
      openDirs: 0,
      factsUnknown: 0,
      newestMtimeMs: 5_000,
      datalessFiles: 0,
      datalessDirs: 0,
      unreadableDirs: 0,
      mounts: 0,
      sharedHardLinks: 0,
      cloneIds: [],
      git: { atRoot: false, below: 0, bare: 0 },
      // No name test was given, so whether a credential is inside is unknown.
      credentialNames: null,
    });
  });

  test("a clone holds no private bytes and its clone id is kept for grouping", () => {
    const tree: FakeTree = {
      "/r": [file("clone", { allocated: 4096, privateBytes: 0, cloneId: 77 })],
    };
    const measure = finishWalk(walk("/r", lister(tree), FAR, never, null).state);
    expect(measure.allocatedBytes).toBe(4096);
    expect(measure.privateBytes).toBe(0);
    expect(measure.cloneIds).toEqual([77]);
  });

  test("a file never frees more than its physical extent", () => {
    // The smaller of the platform's private size and the allocated blocks.
    const tree: FakeTree = { "/r": [file("odd", { allocated: 4096, privateBytes: 1_000_000 })] };
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null).state).privateBytes).toBe(4096);
  });

  test("hard links count once, and not at all when a link lives outside", () => {
    const inside = { inode: 500, links: 2, privateBytes: 8192, allocated: 8192 };
    const outside = { inode: 600, links: 3, privateBytes: 4096, allocated: 4096 };
    const tree: FakeTree = {
      "/r": [file("x1", inside), dir("d"), file("y1", outside)],
      "/r/d": [file("x2", inside), file("y2", outside)],
    };
    const measure = finishWalk(walk("/r", lister(tree), FAR, never, null).state);
    expect(measure.privateBytes).toBe(8192);
    expect(measure.sharedHardLinks).toBe(1);
    expect(measure.files).toBe(4);
  });

  test("dataless files are counted but free nothing, and dataless directories are never listed", () => {
    const calls: string[] = [];
    const tree: FakeTree = {
      "/r": [
        file("evicted", { dataless: true, size: 1_000_000, allocated: 0, privateBytes: 0 }),
        dir("cloud", { dataless: true }),
      ],
      "/r/cloud": [file("never-read")],
    };
    const measure = finishWalk(walk("/r", lister(tree, calls), FAR, never, null).state);
    expect(calls).toEqual(["/r"]);
    expect(measure.datalessFiles).toBe(1);
    expect(measure.datalessDirs).toBe(1);
    expect(measure.apparentBytes).toBe(1_000_000);
    expect(measure.privateBytes).toBe(0);
  });

  test("symlinks are counted and never followed", () => {
    const calls: string[] = [];
    const tree: FakeTree = { "/r": [file("link", { type: "symlink" })], "/r/link": [file("target")] };
    const measure = finishWalk(walk("/r", lister(tree, calls), FAR, never, null).state);
    expect(calls).toEqual(["/r"]);
    expect(measure.symlinks).toBe(1);
    expect(measure.files).toBe(0);
  });

  test("an unreadable directory or an unknown private size makes private unmeasured, never a guess", () => {
    const unreadable: FakeTree = { "/r": [file("a"), dir("locked")] };
    expect(finishWalk(walk("/r", lister(unreadable), FAR, never, null).state).privateBytes).toBeNull();
    const unknown: FakeTree = { "/r": [file("a"), file("b", { privateBytes: null })] };
    const measure = finishWalk(walk("/r", lister(unknown), FAR, never, null).state);
    expect(measure.privateBytes).toBeNull();
    expect(measure.allocatedBytes).toBe(8192);
  });

  test("stops at its deadline between directories and resumes to the same answer", () => {
    const tree: FakeTree = { "/r": [] };
    for (let i = 0; i < 20; i += 1) {
      tree["/r"]!.push(dir(`d${i}`));
      tree[`/r/d${i}`] = [
        file(`f${i}`, { size: i, allocated: 4096, privateBytes: 4096, mtimeMs: i }),
        file(`h${i}`, { inode: 9_000, links: 20, privateBytes: 4096 }),
      ];
    }
    const oneShot = finishWalk(walk("/r", lister(tree), FAR, never, null).state);

    let clock = 0;
    const tick = () => clock++;
    let result = walk("/r", lister(tree), 3, tick, null);
    let rounds = 1;
    // A stored state the walker refused would start over at every call: the cap ends the loop, and the test fails.
    while (!result.done && rounds < RESUME_CAP) {
      expect(finishWalk(result.state).privateBytes).toBeNull();
      // State crosses a process boundary as JSON.
      const state = JSON.parse(JSON.stringify(result.state));
      clock = 0;
      result = walk("/r", lister(tree), 3, tick, state);
      rounds += 1;
    }
    expect(result.done).toBe(true);
    expect(rounds).toBeGreaterThan(3);
    expect(finishWalk(result.state)).toEqual(oneShot);
    expect(oneShot.privateBytes).toBe(20 * 4096 + 4096);
  });

  test("always makes progress, even with a deadline already past", () => {
    const tree: FakeTree = { "/r": [file("a")] };
    const result = walk("/r", lister(tree), 0, () => 10, null);
    expect(result.done).toBe(true);
    expect(finishWalk(result.state).files).toBe(1);
  });

  test("uses nothing outside its own body but its bare-repository, checkout-name and resumable tests, so the four can run inside another runtime", () => {
    // As the darwin adapter's script holds them: the three sources, nothing else.
    const rebuilt = new Function(`${bareRepositoryShape.toString()}\n${checkoutName.toString()}\n${resumableWalk.toString()}\nreturn (${walkTree.toString()})`)() as typeof walkTree;
    const tree: FakeTree = { "/r": [file("a", { privateBytes: 7 }), dir("big")], "/r/big": [file("b", { privateBytes: 5 })] };
    expect(finishWalk(rebuilt("/r", lister(tree), FAR, never, null, null, OWNER, false, TOP).state).privateBytes).toBe(12);
    const deferred = rebuilt("/r", deferring(tree, new Set(["/r/big"])), FAR, never, null, null, OWNER, false, TOP);
    expect(deferred.state.oversize).toEqual(["big"]);
    expect(finishWalk(rebuilt("/r", lister(tree), FAR, never, deferred.state, null, OWNER, true, TOP).state).privateBytes).toBe(12);
    const bare: FakeTree = { "/r": [dir("m")], "/r/m": [file("HEAD"), dir("objects")], "/r/m/objects": [] };
    expect(finishWalk(rebuilt("/r", lister(bare), FAR, never, null, null, OWNER, false, TOP).state).git?.bare).toBe(1);
    const shape = new Function(`${checkoutName.toString()}\nreturn (${bareRepositoryShape.toString()})`)() as typeof bareRepositoryShape;
    expect(shape([file("Head"), dir("objects")], true)).toBe(true);
    const named = new Function(`return (${checkoutName.toString()})`)() as typeof checkoutName;
    expect([named(".G\u0131T", ".git"), named("objectS", "objects"), named(".gi", ".git")]).toEqual([true, true, false]);
    const resumable = new Function(`return (${resumableWalk.toString()})`)() as typeof resumableWalk;
    expect(resumable(deferred.state)).toBe(true);
    expect(resumable({ ...deferred.state, oversizeFacts: [...deferred.state.oversizeFacts, [null, null, null]] })).toBe(false);
  });
});

describe("U6b3a B1: what the runner's member walk refuses, read by the measure walk", () => {
  test("(a) an entry's last change is its mtime, or its ctime when that is later, and an unknown ctime is counted", () => {
    const tree: FakeTree = {
      "/r": [file("a", { mtimeMs: 1_000, ctimeMs: 9_000 }), dir("d", { mtimeMs: 2_000, ctimeMs: 2_000 })],
      "/r/d": [file("b", { mtimeMs: 5_000, ctimeMs: 4_000 })],
    };
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null).state)).toMatchObject({ newestMtimeMs: 9_000, factsUnknown: 0 });
    // A volume that gave no ctime for an entry: its mtime still counts, and the walk says its newest change may be short.
    const unknown: FakeTree = { "/r": [file("a", { mtimeMs: 1_000, ctimeMs: null }), file("b", { mtimeMs: 3_000, ctimeMs: null })] };
    expect(finishWalk(walk("/r", lister(unknown), FAR, never, null).state)).toMatchObject({ newestMtimeMs: 3_000, factsUnknown: 2 });
  });

  test("(b) sockets, FIFOs and devices inside are counted, as `other`, at any depth", () => {
    const tree: FakeTree = { "/r": [file("s", { type: "other" }), dir("d")], "/r/d": [file("p", { type: "other" }), file("f")] };
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null).state)).toMatchObject({ others: 2, files: 1, dirs: 1 });
  });

  test("(c) every entry listed below the root is counted once, as the runner's walk visits them", () => {
    const tree: FakeTree = { "/r": [file("a"), dir("d"), file("l", { type: "symlink" })], "/r/d": [file("b"), dir("e")], "/r/d/e": [] };
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null).state).entries).toBe(5);
    // Across a resume, too.
    let ticks = 0;
    const first = walk("/r", lister(tree), 0, () => (ticks += 1), null);
    expect(first.done).toBe(false);
    expect(finishWalk(walk("/r", lister(tree), FAR, never, JSON.parse(JSON.stringify(first.state)) as WalkState).state).entries).toBe(5);
  });

  test("(e) a folder inside another user owns, or others or its group may write, is counted; a file is not; an unknown owner or mode is", () => {
    const tree: FakeTree = {
      "/r": [dir("mine"), dir("theirs", { uid: 0 }), dir("open", { mode: 0o777 }), dir("group", { mode: 0o775 }), dir("sticky", { mode: 0o1755 })],
      "/r/mine": [file("f", { uid: 0, mode: 0o666 })],
      "/r/theirs": [],
      "/r/open": [],
      "/r/group": [],
      "/r/sticky": [],
    };
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null).state)).toMatchObject({ foreignDirs: 1, openDirs: 2, factsUnknown: 0 });
    // Not knowing whose this walk is, no folder is known to be this user's.
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null, null, null).state)).toMatchObject({ foreignDirs: 5, openDirs: 2 });
    const blind: FakeTree = { "/r": [dir("a", { uid: null }), dir("b", { mode: null }), file("c", { uid: null, mode: null })], "/r/a": [], "/r/b": [] };
    expect(finishWalk(walk("/r", lister(blind), FAR, never, null).state)).toMatchObject({ foreignDirs: 0, openDirs: 0, factsUnknown: 2 });
  });

  test("(g) the checkout-name test matches a name exactly when its full fold is the name asked for, and never one of another length", () => {
    const found = checkoutGaps(checkoutName, CHECKOUT_NAMES);
    expect(found.misses).toEqual([]);
    expect(found.names).toBe(50_042_880);
    // Main's runner takes a name as a checkout when its lower case is `.git`: every such name is one here too.
    for (const name of [".git", ".GIT", ".Git", ".gIt"]) expect(checkoutName(name, ".git"), name).toBe(true);
    expect(checkoutName(".g\u0131t", ".git")).toBe(true);
    expect(checkoutName(".g\u0130t", ".git")).toBe(false);
  }, 120_000);
});

/** A name test standing in for the credential catalog. */
const secret = (name: string) => name === "secret" || name.endsWith(".pem");

describe("what a walk finds inside", () => {
  test("a `.git` at the top is told apart from every `.git` below it, whatever its type", () => {
    const tree: FakeTree = {
      "/r": [dir(".git"), dir("a"), dir("b"), dir("c")],
      "/r/.git": [file("HEAD"), dir("objects")],
      "/r/.git/objects": [],
      "/r/a": [file(".git")],
      "/r/b": [dir(".git")],
      "/r/b/.git": [file("HEAD"), dir("objects")],
      "/r/b/.git/objects": [],
      "/r/c": [file(".git", { type: "symlink" })],
    };
    const measure = finishWalk(walk("/r", lister(tree), FAR, never, null, secret).state);
    expect(measure.git).toEqual({ atRoot: true, below: 3, bare: 0 });
  });

  test("a bare repository is found by its contents, whatever its name, and a git folder's own data is not one", () => {
    const tree: FakeTree = {
      "/r": [dir("mirror"), dir("linked"), dir("head-dir"), dir("objects-file"), dir("x")],
      "/r/mirror": [file("HEAD"), dir("objects"), dir("refs")],
      "/r/mirror/objects": [],
      "/r/mirror/refs": [],
      // Old git kept HEAD as a symlink, and objects may be one too.
      "/r/linked": [file("HEAD", { type: "symlink" }), file("objects", { type: "symlink" })],
      // A HEAD folder, or an objects file, is no repository.
      "/r/head-dir": [dir("HEAD"), dir("objects")],
      "/r/head-dir/HEAD": [],
      "/r/head-dir/objects": [],
      "/r/objects-file": [file("HEAD"), file("objects")],
      "/r/x": [dir(".git")],
      "/r/x/.git": [file("HEAD"), dir("objects"), dir("modules")],
      "/r/x/.git/objects": [],
      "/r/x/.git/modules": [dir("sub")],
      "/r/x/.git/modules/sub": [file("HEAD"), dir("objects")],
      "/r/x/.git/modules/sub/objects": [],
    };
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null, secret).state).git).toEqual({ atRoot: false, below: 1, bare: 2 });
    const itself: FakeTree = { "/m": [file("HEAD"), dir("objects")], "/m/objects": [] };
    expect(finishWalk(walk("/m", lister(itself), FAR, never, null, secret).state).git).toEqual({ atRoot: false, below: 0, bare: 1 });
  });

  test("U6b3a B1 (g): checkout names match whatever their case, on every platform, as every matching site compares", () => {
    const tree: FakeTree = {
      "/r": [dir(".GIT"), dir("a"), dir("bare"), dir("x")],
      "/r/.GIT": [file("HEAD"), dir("objects")],
      "/r/.GIT/objects": [],
      "/r/a": [file(".Git")],
      "/r/bare": [file("Head"), dir("Objects")],
      "/r/bare/Objects": [],
      // A git folder's own data is still not a bare repository, whatever its case.
      "/r/x": [dir(".Git")],
      "/r/x/.Git": [dir("modules")],
      "/r/x/.Git/modules": [file("head"), dir("OBJECTS")],
      "/r/x/.Git/modules/OBJECTS": [],
    };
    // On a Linux casefold folder too `.GIT` is a checkout to git, so no walk takes it for a bare repository.
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null, secret).state).git).toEqual({ atRoot: true, below: 2, bare: 1 });
  });

  test("U5b1 8: one folder's listing has a bare repository's shape with HEAD not a folder beside objects as a folder or a link", () => {
    expect(bareRepositoryShape([file("HEAD"), dir("objects")], false)).toBe(true);
    expect(bareRepositoryShape([file("HEAD", { type: "symlink" }), file("objects", { type: "symlink" })], false)).toBe(true);
    expect(bareRepositoryShape([file("HEAD", { type: "other" }), dir("objects"), dir("refs")], false)).toBe(true);
    expect(bareRepositoryShape([dir("HEAD"), dir("objects")], false)).toBe(false);
    expect(bareRepositoryShape([file("HEAD"), file("objects")], false)).toBe(false);
    expect(bareRepositoryShape([file("HEAD")], false)).toBe(false);
    expect(bareRepositoryShape([dir("objects")], false)).toBe(false);
    expect(bareRepositoryShape([], false)).toBe(false);
    // Case folds only when asked, as on darwin.
    expect(bareRepositoryShape([file("Head"), dir("OBJECTS")], true)).toBe(true);
    expect(bareRepositoryShape([file("Head"), dir("OBJECTS")], false)).toBe(false);
    expect(bareRepositoryShape([file("HEAD"), dir("Objects")], false)).toBe(false);
    expect(bareRepositoryShape([file("head"), dir("objects")], false)).toBe(false);
  });

  test("counts every entry the name test matches, folders and links too, at any depth", () => {
    const tree: FakeTree = {
      "/r": [file("secret"), dir("d"), file("plain")],
      "/r/d": [file("server.pem"), dir("secret"), file("secret", { type: "symlink" })],
      "/r/d/secret": [],
    };
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null, secret).state).credentialNames).toBe(4);
    const none: FakeTree = { "/r": [file("plain")] };
    expect(finishWalk(walk("/r", lister(none), FAR, never, null, secret).state).credentialNames).toBe(0);
  });

  test("without a name test the credential count is unknown, even when resumed with one", () => {
    const tree: FakeTree = { "/r": [dir("a"), dir("b")], "/r/a": [file("secret")], "/r/b": [] };
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null).state).credentialNames).toBeNull();
    let clock = 0;
    const first = walk("/r", lister(tree), 1, () => clock++, null);
    expect(first.done).toBe(false);
    const resumed = walk("/r", lister(tree), FAR, never, JSON.parse(JSON.stringify(first.state)), secret);
    expect(resumed.done).toBe(true);
    expect(finishWalk(resumed.state).credentialNames).toBeNull();
  });

  test("a walk that did not list everything says nothing about checkouts or credentials, never none", () => {
    const tree: FakeTree = { "/r": [dir("a"), dir("b")], "/r/a": [file("plain")], "/r/b": [file("plain")] };
    let clock = 0;
    const stopped = walk("/r", lister(tree), 1, () => clock++, null, secret);
    expect(stopped.done).toBe(false);
    expect(finishWalk(stopped.state).git).toBeNull();
    expect(finishWalk(stopped.state).credentialNames).toBeNull();

    const unreadable: FakeTree = { "/r": [dir("locked"), file("plain")] };
    const locked = finishWalk(walk("/r", lister(unreadable), FAR, never, null, secret).state);
    expect(locked.git).toBeNull();
    expect(locked.credentialNames).toBeNull();

    // A dataless folder is never listed, so what it holds is not known.
    const cloud: FakeTree = { "/r": [dir("cloud", { dataless: true }), file("plain")] };
    const evicted = finishWalk(walk("/r", lister(cloud), FAR, never, null, secret).state);
    expect(evicted.git).toBeNull();
    expect(evicted.credentialNames).toBeNull();

    // An unknown private size says nothing about names: they were all listed.
    const unsized: FakeTree = { "/r": [file("plain", { privateBytes: null })] };
    const listed = finishWalk(walk("/r", lister(unsized), FAR, never, null, secret).state);
    expect(listed.privateBytes).toBeNull();
    expect(listed.git).toEqual({ atRoot: false, below: 0, bare: 0 });
    expect(listed.credentialNames).toBe(0);
  });

  test("a resumed walk finds what one walk finds", () => {
    const tree: FakeTree = { "/r": [dir(".git")], "/r/.git": [] };
    for (let i = 0; i < 12; i += 1) {
      tree["/r"]!.push(dir(`d${i}`));
      tree[`/r/d${i}`] = i % 3 === 0 ? [dir(".git"), file("secret")] : [file("a.pem"), dir("bare")];
      tree[`/r/d${i}/.git`] = [];
      tree[`/r/d${i}/bare`] = i % 4 === 0 ? [file("HEAD"), dir("objects")] : [];
      tree[`/r/d${i}/bare/objects`] = [];
    }
    const oneShot = finishWalk(walk("/r", lister(tree), FAR, never, null, secret).state);
    let clock = 0;
    let result = walk("/r", lister(tree), 2, () => clock++, null, secret);
    for (let calls = 1; !result.done && calls < RESUME_CAP; calls += 1) {
      clock = 0;
      result = walk("/r", lister(tree), 2, () => clock++, JSON.parse(JSON.stringify(result.state)), secret);
    }
    expect(result.done).toBe(true);
    expect(finishWalk(result.state)).toEqual(oneShot);
    expect(oneShot.git).toEqual({ atRoot: true, below: 4, bare: 2 });
    expect(oneShot.credentialNames).toBe(12);
  });

  test("a state from a previous walker version starts the walk over, never resumed into this one", () => {
    const tree: FakeTree = { "/r": [dir("a"), file("secret")], "/r/a": [dir(".git")], "/r/a/.git": [] };
    const v1 = {
      v: 1, stack: ["a"], apparent: 0, allocated: 0, privateSingle: 0, privateKnown: true, files: 0, dirs: 1,
      symlinks: 0, others: 0, newestMtimeMs: null, datalessFiles: 0, datalessDirs: 0, unreadable: 0, multiLinks: [], cloneIds: [], entries: 1,
    };
    // Version 2 had no folders deferred to a spawn of their own; version 3 no device or entry counts.
    const v2 = { ...v1, v: 2, gitAtRoot: false, gitBelow: 0, bareRepos: 0, credentialNames: 0 };
    const v3 = { ...v2, v: 3, oversize: [] };
    // Version 4 kept each waiting folder's count in a map keyed by its path, and no device or inode to check it by.
    const v4 = { ...v3, v: 4, rootDevice: DEV, mounts: 0, expected: { "/a": 1 } };
    // Version 5 took no status change time, owner or mode, so its newest time and its counts may be short of them.
    const v5 = { ...v4, v: 5, stackFacts: [[null, null, null]], oversizeFacts: [] };
    for (const old of [v1, v2, v3, v4, v5] as unknown as WalkState[]) {
      const calls: string[] = [];
      const result = walk("/r", lister(tree, calls), FAR, never, old, secret);
      expect(calls[0], `v${old.v}`).toBe("/r");
      expect(result.state.v).toBe(8);
      expect(result.state).not.toHaveProperty("expected");
      expect(result.state.oversize).toEqual([]);
      expect(result.state.rootDevice).toBe(DEV);
      const measure = finishWalk(result.state);
      expect(measure.git).toEqual({ atRoot: false, below: 1, bare: 0 });
      expect(measure.credentialNames).toBe(1);
      expect(measure.files).toBe(1);
    }
  });

  test("the name test folds case and matches whole names only", () => {
    const matches = nameTest(["[^/]*\\.pem", "secret"]);
    expect(matches("SERVER.PEM")).toBe(true);
    expect(matches(".hidden.pem")).toBe(true);
    expect(matches("server.pem.txt")).toBe(false);
    expect(matches("my-secret")).toBe(false);
    expect(matches("Secret")).toBe(true);
  });

  test("the name test uses nothing outside its own body either", () => {
    const rebuilt = new Function(`return (${nameTest.toString()})`)() as typeof nameTest;
    expect(rebuilt(["a.*"])("ABC")).toBe(true);
  });
});

describe("a folder too big for one spawn", () => {
  test("waits for a spawn of its own: the call stops there, and the walk is not done until it is listed", () => {
    const tree: FakeTree = {
      "/r": [dir("small"), dir("big"), file("top")],
      "/r/small": [file("s")],
      "/r/big": [dir(".git"), file("secret"), file("b1", { inode: 5, links: 2 }), file("b2", { inode: 5, links: 2 })],
      "/r/big/.git": [],
    };
    const oneShot = finishWalk(walk("/r", lister(tree), FAR, never, null, secret).state);
    const tooBig = new Set(["/r/big"]);
    const calls: string[] = [];
    const first = walk("/r", deferring(tree, tooBig, calls), FAR, never, null, secret);
    // The deadline is far off, yet the call stops at the folder its spawn could not list.
    expect(calls).toEqual(["/r", "/r/big"]);
    expect(first.done).toBe(false);
    expect(first.state.oversize).toEqual(["big"]);
    expect(first.state.stack).toEqual(["small"]);
    expect(first.state.unreadable).toBe(0);

    // An ordinary call goes on with the rest and leaves the deferred folder for its own spawn.
    const second = walk("/r", deferring(tree, tooBig, calls), FAR, never, JSON.parse(JSON.stringify(first.state)), secret);
    expect(calls.slice(2)).toEqual(["/r/small"]);
    expect(second.done).toBe(false);
    expect(second.state.stack).toEqual([]);
    expect(second.state.oversize).toEqual(["big"]);
    const waiting = finishWalk(second.state);
    expect(waiting.privateBytes).toBeNull();
    expect(waiting.git).toBeNull();
    expect(waiting.credentialNames).toBeNull();

    // A call for waiting folders lists only them; what they hold waits for an ordinary call.
    const third = walk("/r", lister(tree, calls), FAR, never, JSON.parse(JSON.stringify(second.state)), secret, OWNER, true);
    expect(calls.slice(3)).toEqual(["/r/big"]);
    expect(third.done).toBe(false);
    expect(third.state.oversize).toEqual([]);
    expect(third.state.stack).toEqual(["big/.git"]);
    const fourth = walk("/r", lister(tree, calls), FAR, never, JSON.parse(JSON.stringify(third.state)), secret);
    expect(calls.slice(4)).toEqual(["/r/big/.git"]);
    expect(fourth.done).toBe(true);
    // Counted once: the dropped listing added nothing, the one that fit added it all.
    expect(finishWalk(fourth.state)).toEqual(oneShot);
    expect(oneShot.git).toEqual({ atRoot: false, below: 1, bare: 0 });
    expect(oneShot.credentialNames).toBe(1);
  });

  test("a call for waiting folders lists only them, even with its deadline already past, and leaves the rest to ordinary calls", () => {
    const tree: FakeTree = { "/r": [dir("a"), dir("b"), dir("c")], "/r/a": [file("x")], "/r/b": [file("y")], "/r/c": [file("z")] };
    const first = walk("/r", deferring(tree, new Set(["/r/c"])), FAR, never, null);
    expect(first.state.oversize).toEqual(["c"]);
    expect(first.state.stack).toEqual(["a", "b"]);

    const calls: string[] = [];
    const late = walk("/r", lister(tree, calls), 0, () => 10, JSON.parse(JSON.stringify(first.state)), null, OWNER, true);
    expect(calls).toEqual(["/r/c"]);
    expect(late.state.oversize).toEqual([]);
    expect(late.state.stack).toEqual(["a", "b"]);
    const again = walk("/r", lister(tree, calls), FAR, never, late.state, null, OWNER, true);
    expect(calls).toEqual(["/r/c"]);
    expect(again.done).toBe(false);
    const rest = walk("/r", lister(tree, calls), FAR, never, again.state);
    expect(calls).toEqual(["/r/c", "/r/b", "/r/a"]);
    expect(rest.done).toBe(true);
    expect(finishWalk(rest.state).files).toBe(3);
  });

  test("a call for waiting folders still never lists a dataless folder, and never follows a link", () => {
    const tree: FakeTree = {
      "/r": [dir("big")],
      "/r/big": [dir("cloud", { dataless: true }), file("evicted", { dataless: true, size: 50 }), { ...file("link"), type: "symlink" }, file("kept")],
    };
    const first = walk("/r", deferring(tree, new Set(["/r/big"])), FAR, never, null);
    expect(first.state.oversize).toEqual(["big"]);
    const calls: string[] = [];
    const second = walk("/r", lister(tree, calls), FAR, never, first.state, null, OWNER, true);
    expect(calls).toEqual(["/r/big"]);
    expect(second.done).toBe(true);
    const measure = finishWalk(second.state);
    expect(measure.datalessDirs).toBe(1);
    expect(measure.datalessFiles).toBe(1);
    expect(measure.symlinks).toBe(1);
    expect(measure.files).toBe(2);
    expect(measure.git).toBeNull();
  });

  test("the root itself can wait for a spawn of its own", () => {
    const tree: FakeTree = { "/r": [file("a", { privateBytes: 9 })] };
    const first = walk("/r", deferring(tree, new Set(["/r"])), FAR, never, null);
    expect(first.done).toBe(false);
    expect(first.state.oversize).toEqual([""]);
    expect(first.state.unreadable).toBe(0);
    const second = walk("/r", lister(tree), FAR, never, first.state, null, OWNER, true);
    expect(second.done).toBe(true);
    expect(finishWalk(second.state).privateBytes).toBe(9);
  });

  test("in a call for waiting folders, a first folder still too big is unreadable for good, and a later one waits again", () => {
    const tree: FakeTree = { "/r": [dir("a"), dir("b"), file("f")], "/r/a": [file("x")], "/r/b": [file("y")] };
    const both = new Set(["/r/a", "/r/b"]);
    let state = walk("/r", deferring(tree, both), FAR, never, null).state;
    state = walk("/r", deferring(tree, both), FAR, never, state).state;
    expect(state.oversize).toEqual(["b", "a"]);
    expect(state.stack).toEqual([]);

    const calls: string[] = [];
    const first = walk("/r", deferring(tree, both, calls), FAR, never, state, null, OWNER, true);
    expect(calls).toEqual(["/r/a", "/r/b"]);
    expect(first.done).toBe(false);
    expect(first.state.unreadable).toBe(1);
    expect(first.state.oversize).toEqual(["b"]);

    const second = walk("/r", deferring(tree, both, calls), FAR, never, first.state, null, OWNER, true);
    expect(calls.slice(2)).toEqual(["/r/b"]);
    expect(second.done).toBe(true);
    const measure = finishWalk(second.state);
    expect(measure.unreadableDirs).toBe(2);
    expect(measure.privateBytes).toBeNull();
    expect(measure.git).toBeNull();
    expect(measure.files).toBe(1);
  });

  test("an ordinary call never calls a folder unreadable for being too big, not even its first", () => {
    const tree: FakeTree = { "/r": [dir("a")], "/r/a": [file("x")] };
    const first = walk("/r", deferring(tree, new Set(["/r"])), FAR, never, null);
    expect(first.state.unreadable).toBe(0);
    const second = walk("/r", deferring(tree, new Set(["/r"])), FAR, never, first.state);
    // Nothing on the stack and not a call for waiting folders: the walk waits, unchanged.
    expect(second.done).toBe(false);
    expect(second.state.oversize).toEqual([""]);
    expect(second.state.unreadable).toBe(0);
  });

  test("says whether a walk has folders waiting for a spawn of their own", () => {
    const tree: FakeTree = { "/r": [dir("big")] };
    const fresh = walk("/r", lister({ "/r": [] }), FAR, never, null).state;
    const waiting = walk("/r", deferring(tree, new Set(["/r/big"])), FAR, never, null).state;
    expect(hasDeferredFolders(null)).toBe(false);
    expect(hasDeferredFolders(undefined)).toBe(false);
    expect(hasDeferredFolders(fresh)).toBe(false);
    expect(hasDeferredFolders(waiting)).toBe(true);
    expect(hasDeferredFolders(JSON.parse(JSON.stringify(waiting)))).toBe(true);
    // A state of another version is never resumed, so nothing of it waits.
    expect(hasDeferredFolders({ ...waiting, v: 2 } as unknown as WalkState)).toBe(false);
    expect(hasDeferredFolders({ ...waiting, v: 3 } as unknown as WalkState)).toBe(false);
    expect(hasDeferredFolders({ ...waiting, v: 4 } as unknown as WalkState)).toBe(false);
    const { oversize: _dropped, ...withoutList } = waiting;
    expect(hasDeferredFolders(withoutList as unknown as WalkState)).toBe(false);
  });
});

describe("U4d4: a walk is complete only when it listed every folder in full on the root's own volume", () => {
  const secret = nameTest(["secret"]);

  test("a folder on another device is never listed: it counts as a mount, and the measure says nothing it cannot know", () => {
    const tree: FakeTree = {
      "/r": [file("a"), dir("mounted", { device: DEV + 1 }), dir("same")],
      "/r/mounted": [file("x"), dir(".git")],
      "/r/same": [file("y")],
    };
    const calls: string[] = [];
    const result = walk("/r", lister(tree, calls), FAR, never, null, secret);
    expect(result.done).toBe(true);
    expect(calls).toEqual(["/r", "/r/same"]);
    expect(result.state.mounts).toBe(1);
    const measure = finishWalk(result.state);
    expect(measure).toMatchObject({ mounts: 1, files: 2, dirs: 2, unreadableDirs: 0, privateBytes: null, git: null, credentialNames: null });
  });

  test("a folder whose device the platform could not give is a mount too", () => {
    const tree: FakeTree = { "/r": [dir("unknown", { device: null })], "/r/unknown": [file("x")] };
    const calls: string[] = [];
    const measure = finishWalk(walk("/r", lister(tree, calls), FAR, never, null, secret).state);
    expect(calls).toEqual(["/r"]);
    expect(measure).toMatchObject({ mounts: 1, privateBytes: null, git: null, credentialNames: null });
  });

  test("without the root's device, no folder below it is entered", () => {
    const tree: FakeTree = { "/r": [file("a"), dir("sub")], "/r/sub": [file("b")] };
    for (const top of [null, { device: null, entryCount: null, inode: null, mountPoint: false }, undefined]) {
      const calls: string[] = [];
      const result = walkTree("/r", lister(tree, calls), FAR, never, null, null, OWNER, false, top as WalkTop | null);
      expect(calls, String(top)).toEqual(["/r"]);
      expect(result.state.rootDevice).toBeNull();
      expect(finishWalk(result.state)).toMatchObject({ mounts: 1, files: 1, privateBytes: null, git: null });
    }
    // Not even a folder whose device is as unknown as the root's.
    const both = { "/r": [dir("unknown", { device: null })], "/r/unknown": [file("b")] };
    const calls: string[] = [];
    expect(finishWalk(walkTree("/r", lister(both, calls), FAR, never, null, null, OWNER, false, null).state)).toMatchObject({ mounts: 1, files: 0 });
    expect(calls).toEqual(["/r"]);
    // A root with no folders below it is still measured in full.
    expect(finishWalk(walkTree("/r", lister({ "/r": [file("a")] }), FAR, never, null, null, OWNER, false, null).state).privateBytes).toBe(4096);
  });

  test("a dataless folder on another device is a mount: its size is not known to be nothing", () => {
    const tree: FakeTree = { "/r": [file("a"), dir("evicted", { dataless: true, device: DEV + 1 })] };
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null).state)).toMatchObject({ mounts: 1, datalessDirs: 0, privateBytes: null });
  });

  test("a listing shorter than the count its parent's listing gave is unreadable, and nothing in it is counted", () => {
    const tree: FakeTree = {
      "/r": [file("a"), dir("short", { entryCount: 3 }), dir("exact", { entryCount: 1 })],
      "/r/short": [file("b"), dir("inner")],
      "/r/short/inner": [file("c")],
      "/r/exact": [file("d")],
    };
    const calls: string[] = [];
    const result = walk("/r", lister(tree, calls), FAR, never, null, secret);
    expect(calls).not.toContain("/r/short/inner");
    const measure = finishWalk(result.state);
    expect(measure).toMatchObject({ unreadableDirs: 1, files: 2, dirs: 2, privateBytes: null, git: null, credentialNames: null });
  });

  test("the root's own count is checked against its listing", () => {
    const tree: FakeTree = { "/r": [file("a"), file("b")] };
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null, null, OWNER, false, { ...TOP, entryCount: 3 }).state)).toMatchObject({ unreadableDirs: 1, files: 0, privateBytes: null });
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null, null, OWNER, false, { ...TOP, entryCount: 2 }).state)).toMatchObject({ unreadableDirs: 0, files: 2, privateBytes: 8192 });
  });

  test("a listing longer than its count is complete: something was made between the two listings", () => {
    const tree: FakeTree = { "/r": [dir("grew", { entryCount: 1 })], "/r/grew": [file("a"), file("b")] };
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null).state)).toMatchObject({ unreadableDirs: 0, files: 2, privateBytes: 8192 });
  });

  test("a count the volume did not give checks nothing", () => {
    const tree: FakeTree = { "/r": [dir("any")], "/r/any": [file("a")] };
    expect(finishWalk(walk("/r", lister(tree), FAR, never, null).state)).toMatchObject({ unreadableDirs: 0, files: 1, privateBytes: 4096 });
  });

  test("a folder named like an object's own property keeps its count", () => {
    const tree: FakeTree = {
      "/r": [dir("__proto__", { entryCount: 2 }), dir("constructor", { entryCount: 2 }), dir("toString")],
      "/r/__proto__": [file("a")],
      "/r/constructor": [file("b")],
      "/r/toString": [file("c")],
    };
    const result = walk("/r", lister(tree), FAR, never, null);
    expect(finishWalk(JSON.parse(JSON.stringify(result.state)) as WalkState)).toMatchObject({ unreadableDirs: 2, files: 1 });
  });

  test("a count waits with its folder across passes, a stored state, and a spawn of the folder's own", () => {
    const tree: FakeTree = {
      "/r": [dir("a", { entryCount: 2 }), dir("big", { entryCount: 3 })],
      "/r/a": [file("x")],
      "/r/big": [file("y"), file("z")],
    };
    // The first listing only: then the deadline.
    let ticks = 0;
    const first = walk("/r", lister(tree), 1, () => (ticks += 1), null);
    expect(first.done).toBe(false);
    const stored = JSON.parse(JSON.stringify(first.state)) as WalkState;
    const deferred = walk("/r", deferring(tree, new Set(["/r/big"])), FAR, never, stored);
    expect(deferred.state.oversize).toEqual(["big"]);
    const alone = walk("/r", lister(tree), FAR, never, JSON.parse(JSON.stringify(deferred.state)) as WalkState, null, OWNER, true);
    expect(alone.state.oversize).toEqual([]);
    const rest = walk("/r", lister(tree), FAR, never, JSON.parse(JSON.stringify(alone.state)) as WalkState);
    expect(rest.done).toBe(true);
    // Both listings were one entry short.
    expect(finishWalk(rest.state)).toMatchObject({ unreadableDirs: 2, files: 0, privateBytes: null });
    expect(rest.state.stackFacts).toEqual([]);
    expect(rest.state.oversizeFacts).toEqual([]);
  });

  test("the waiting count goes once its folder is read, whatever the answer", () => {
    // The last entry is listed first: the folder that cannot be read, then the one too big.
    const tree: FakeTree = { "/r": [dir("big", { entryCount: 1, inode: 31 }), dir("gone", { entryCount: 1, inode: 32 })], "/r/gone": null, "/r/big": [file("a")] };
    const first = walk("/r", deferring(tree, new Set(["/r/big"])), FAR, never, null);
    expect(first.state.oversizeFacts).toEqual([[1, DEV, 31]]);
    expect(first.state.stackFacts).toEqual([]);
    // The waiting folder's own spawn finds it too big: unreadable, and its count goes with it.
    const alone = walk("/r", deferring(tree, new Set(["/r/big"])), FAR, never, first.state, null, OWNER, true);
    expect(alone.state.unreadable).toBe(2);
    expect(alone.state.oversizeFacts).toEqual([]);
  });
});

describe("U4d fix: each waiting folder keeps the facts its listing gave, and is listed only while it is still that folder", () => {
  const secret = nameTest(["secret"]);

  test("each folder's count, device and inode wait beside it, in order, across a stop, a stored state, and a spawn of its own", () => {
    const tree: FakeTree = {
      "/r": [dir("a", { inode: 11, entryCount: 1 }), dir("big", { inode: 12, entryCount: 2 }), dir("c", { inode: 13 })],
      "/r/a": [file("x")],
      "/r/big": [file("y"), file("z")],
      "/r/c": [file("w")],
    };
    let ticks = 0;
    const first = walk("/r", lister(tree), 1, () => (ticks += 1), null);
    expect(first.state.stack).toEqual(["a", "big", "c"]);
    expect(first.state.stackFacts).toEqual([[1, DEV, 11], [2, DEV, 12], [null, DEV, 13]]);
    expect(first.state).not.toHaveProperty("expected");
    const deferred = walk("/r", deferring(tree, new Set(["/r/big"])), FAR, never, JSON.parse(JSON.stringify(first.state)) as WalkState);
    expect(deferred.state.stack).toEqual(["a"]);
    expect(deferred.state.stackFacts).toEqual([[1, DEV, 11]]);
    expect(deferred.state.oversize).toEqual(["big"]);
    expect(deferred.state.oversizeFacts).toEqual([[2, DEV, 12]]);
    const alone = walk("/r", lister(tree), FAR, never, JSON.parse(JSON.stringify(deferred.state)) as WalkState, null, OWNER, true);
    expect(alone.state.oversize).toEqual([]);
    expect(alone.state.oversizeFacts).toEqual([]);
    expect(alone.state.stackFacts).toEqual([[1, DEV, 11]]);
    const rest = walk("/r", lister(tree), FAR, never, JSON.parse(JSON.stringify(alone.state)) as WalkState);
    expect(rest.done).toBe(true);
    expect(rest.state.stackFacts).toEqual([]);
    expect(finishWalk(rest.state)).toMatchObject({ unreadableDirs: 0, files: 4, privateBytes: 4 * 4096 });
    // The root's own facts wait with it too.
    const root = walk("/r", deferring(tree, new Set(["/r"])), FAR, never, null, null, OWNER, false, { ...TOP, entryCount: 3 });
    expect(root.state.oversize).toEqual([""]);
    expect(root.state.oversizeFacts).toEqual([[3, DEV, ROOT_INO]]);
  });

  test("the lister is asked for the folder its listing found, by device and inode", () => {
    const tree: FakeTree = { "/r": [dir("a", { inode: 11 }), file("f")], "/r/a": [dir("b", { inode: 12 })], "/r/a/b": [] };
    const wants: Array<[string, unknown]> = [];
    const asking = (path: string, want: unknown) => {
      wants.push([path, want]);
      return tree[path] ?? null;
    };
    walk("/r", asking, FAR, never, null);
    expect(wants).toEqual([
      ["/r", { device: DEV, inode: ROOT_INO }],
      ["/r/a", { device: DEV, inode: 11 }],
      ["/r/a/b", { device: DEV, inode: 12 }],
    ]);
    // Without the root's inode or device there is nothing to check the root against.
    for (const top of [{ ...TOP, inode: null }, null]) {
      wants.length = 0;
      walk("/r", asking, FAR, never, null, null, OWNER, false, top);
      expect(wants[0]).toEqual(["/r", null]);
    }
  });

  test("a folder that is no longer the one its listing found is unreadable, and nothing standing there now is counted", () => {
    const tree: FakeTree = { "/r": [dir("a", { inode: 11 }), file("f")], "/r/a": [dir("b", { inode: 12 })], "/r/a/b": [file("kept")] };
    // The folder at each path now, as an adapter's open would find it.
    const current = new Map<string, number>([["/r", ROOT_INO], ["/r/a", 11], ["/r/a/b", 12]]);
    const checking = (path: string, want: { device: number; inode: number } | null) =>
      want !== null && current.get(path) !== want.inode ? null : (tree[path] ?? null);
    let ticks = 0;
    // The root and a, then the deadline.
    const first = walk("/r", checking, 2, () => (ticks += 1), null, secret);
    expect(first.state.stack).toEqual(["a/b"]);
    // Another folder stands at a/b now: one holding a checkout and a credential name.
    tree["/r/a/b"] = [dir(".git"), file("secret")];
    current.set("/r/a/b", 99);
    const second = walk("/r", checking, FAR, never, JSON.parse(JSON.stringify(first.state)) as WalkState, secret);
    expect(second.done).toBe(true);
    expect(finishWalk(second.state)).toMatchObject({ unreadableDirs: 1, files: 1, privateBytes: null, git: null, credentialNames: null });
    expect(second.state.gitBelow).toBe(0);
  });

  test("a folder its volume marks a mount point is never listed, and one whose volume does not say is a mount too", () => {
    const tree: FakeTree = {
      "/r": [dir("mounted", { mountPoint: true }), dir("unsaid", { mountPoint: null }), dir("plain"), file("f", { mountPoint: null })],
      "/r/mounted": [file("x")],
      "/r/unsaid": [file("y")],
      "/r/plain": [file("z")],
    };
    const calls: string[] = [];
    const measure = finishWalk(walk("/r", lister(tree, calls), FAR, never, null, secret).state);
    expect(calls).toEqual(["/r", "/r/plain"]);
    expect(measure).toMatchObject({ mounts: 2, files: 2, dirs: 3, privateBytes: null, git: null, credentialNames: null });
  });

  test("a root that is itself a mount point, or whose volume does not say, lists nothing and is never complete", () => {
    for (const mountPoint of [true, null, undefined]) {
      const calls: string[] = [];
      const top = { ...TOP, mountPoint } as WalkTop;
      const result = walk("/r", lister({ "/r": [file("a")] }, calls), FAR, never, null, secret, OWNER, false, top);
      expect(calls, String(mountPoint)).toEqual([]);
      expect(result.done).toBe(true);
      expect(finishWalk(result.state)).toMatchObject({ mounts: 1, files: 0, privateBytes: null, git: null, credentialNames: null });
    }
    // Resumed, the stored state decides: the root's facts are not read again.
    const calls: string[] = [];
    const fresh = walk("/r", lister({ "/r": [file("a")] }), 0, () => 10, null, null, OWNER, false, TOP);
    walk("/r", lister({ "/r": [file("a")] }, calls), FAR, never, { ...fresh.state, stack: [""], stackFacts: [[null, DEV, ROOT_INO]] }, null, OWNER, false, { ...TOP, mountPoint: true });
    expect(calls).toEqual(["/r"]);
  });

  test("a stored state whose facts do not line up with its folders starts over from the root", () => {
    const tree: FakeTree = { "/r": [dir("a"), dir("b")], "/r/a": [file("x")], "/r/b": [file("y")] };
    let ticks = 0;
    const first = walk("/r", lister(tree), 0, () => (ticks += 1), null);
    expect(first.state.stack).toEqual(["a", "b"]);
    const { oversizeFacts: _gone, ...noOversizeFacts } = first.state;
    for (const broken of [
      { ...first.state, stackFacts: first.state.stackFacts.slice(1) },
      { ...first.state, stackFacts: "x" },
      noOversizeFacts,
      { ...first.state, oversize: ["c"] },
      // More facts than folders, in either list, line up no better than fewer.
      { ...first.state, stackFacts: [...first.state.stackFacts, [null, null, null]] },
      { ...first.state, oversizeFacts: [[null, null, null]] },
    ]) {
      const calls: string[] = [];
      const again = walk("/r", lister(tree, calls), FAR, never, broken as unknown as WalkState);
      expect(calls[0]).toBe("/r");
      expect(again.done).toBe(true);
      expect(finishWalk(again.state)).toMatchObject({ files: 2, dirs: 2, unreadableDirs: 0 });
    }
  });
});

describe("U4d fix 2: a hard-linked file keeps a row only until its last link is seen, and one test says which stored walks resume", () => {
  const twin = { inode: 500, links: 2, privateBytes: 8192, allocated: 8192 };
  const triple = { inode: 501, links: 3, privateBytes: 4096, allocated: 4096 };
  const out = { inode: 600, links: 2, privateBytes: 4096, allocated: 4096 };
  const tree: FakeTree = {
    "/r": [file("x1", twin), dir("d"), dir("e"), file("t1", triple), file("o1", out)],
    "/r/d": [file("x2", twin), file("t2", triple)],
    "/r/e": [file("t3", triple), file("plain", { privateBytes: 100 })],
  };

  test("a file whose every link was seen is counted once and its row goes; one with a link outside keeps its row and frees nothing", () => {
    const whole = walk("/r", lister(tree), FAR, never, null);
    expect(whole.done).toBe(true);
    expect(whole.state.multiLinks).toEqual([[600, 2, 1, 4096]]);
    expect(whole.state.privateSingle).toBe(8192 + 4096 + 100);
    expect(finishWalk(whole.state)).toMatchObject({ privateBytes: 8192 + 4096 + 100, sharedHardLinks: 1, files: 7 });
  });

  test("resumed one folder a call through a stored state, the rows fold at the same sightings and the totals are the whole walk's", () => {
    const whole = finishWalk(walk("/r", lister(tree), FAR, never, null).state);
    let ticks = 0;
    const rows: number[] = [];
    let state: WalkState | null = null;
    let done = false;
    for (let calls = 0; !done && calls < RESUME_CAP; calls += 1) {
      const result = walk("/r", lister(tree), 0, () => (ticks += 1), state);
      rows.push(result.state.multiLinks.length);
      state = JSON.parse(JSON.stringify(result.state)) as WalkState;
      done = result.done;
    }
    expect(done).toBe(true);
    // The root starts three rows; e sees the triple's second link; d sees the last link of the twin and of the triple.
    expect(rows).toEqual([3, 3, 1]);
    expect(finishWalk(state!)).toEqual(whole);
  });

  test("a row waiting for a link is shared, not freed, however the walk ends", () => {
    const partial: FakeTree = { "/r": [file("x1", twin), file("t1", triple), dir("d")], "/r/d": [file("t2", triple)] };
    const result = walk("/r", lister(partial), FAR, never, null);
    expect(result.state.multiLinks).toEqual([[500, 2, 1, 8192], [501, 3, 2, 4096]]);
    expect(finishWalk(result.state)).toMatchObject({ privateBytes: 0, sharedHardLinks: 2 });
  });

  test("a link made after a file was folded is not counted again: the sighting past the count starts a row that waits", () => {
    const grown: FakeTree = { "/r": [file("x1", twin), file("x2", twin), dir("d")], "/r/d": [file("x3", { ...twin, links: 3 })] };
    const result = walk("/r", lister(grown), FAR, never, null);
    expect(result.state.privateSingle).toBe(8192);
    expect(finishWalk(result.state)).toMatchObject({ privateBytes: 8192, sharedHardLinks: 1, files: 3 });
  });

  describe("re-check of 7ac8bebc, finding 1: a link count that changes between two sightings of one file", () => {
    /** The tree walked whole, and one folder a call through a stored state: both must say the same. */
    const both = (tree: FakeTree) => {
      const whole = walk("/r", lister(tree), FAR, never, null);
      let ticks = 0;
      let state: WalkState | null = null;
      let done = false;
      for (let calls = 0; !done && calls < RESUME_CAP; calls += 1) {
        const result = walk("/r", lister(tree), 0, () => (ticks += 1), state);
        state = JSON.parse(JSON.stringify(result.state)) as WalkState;
        done = result.done;
      }
      expect(done).toBe(true);
      expect(state).toEqual(whole.state);
      return whole.state;
    };

    test("S3: a file with a link outside gets a second name inside before that folder is listed: still shared, nothing freed", () => {
      const state = both({ "/r": [file("o1", out), dir("d")], "/r/d": [file("o2", { ...out, links: 3 })] });
      expect(state.multiLinks).toEqual([[600, 3, 2, 4096]]);
      expect(finishWalk(state)).toMatchObject({ privateBytes: 0, sharedHardLinks: 1, files: 2 });
    });

    test("S6: a pair inside is seen once, then a link is made outside: shared, nothing freed", () => {
      const state = both({ "/r": [file("x1", twin), dir("d")], "/r/d": [file("x2", { ...twin, links: 3 })] });
      expect(state.multiLinks).toEqual([[500, 3, 2, 8192]]);
      expect(finishWalk(state)).toMatchObject({ privateBytes: 0, sharedHardLinks: 1, files: 2 });
    });

    test("S4: a pair folds, then three more links are made and seen with 3, 4 and 5: counted once, and shared", () => {
      const state = both({
        "/r": [file("x1", twin), file("x2", twin), dir("d")],
        "/r/d": [file("x3", { ...twin, links: 3 }), file("x4", { ...twin, links: 4 }), file("x5", { ...twin, links: 5 })],
      });
      expect(state.privateSingle).toBe(8192);
      expect(state.multiLinks).toEqual([[500, 5, 3, 8192]]);
      expect(finishWalk(state)).toMatchObject({ privateBytes: 8192, sharedHardLinks: 1, files: 5 });
    });

    test("a count that fell since the first sighting does not fold the file early: the largest count any sighting gave is the one to reach", () => {
      // Three links at first: two inside and one outside. The first name is then removed, and the second is seen with two.
      const state = both({ "/r": [file("t1", triple), dir("d")], "/r/d": [file("t2", { ...triple, links: 2 })] });
      expect(state.multiLinks).toEqual([[501, 3, 2, 4096]]);
      expect(finishWalk(state)).toMatchObject({ privateBytes: 0, sharedHardLinks: 1 });
    });

    test("a count that grew is reached by as many sightings: a third name made inside and seen folds the file once", () => {
      const state = both({ "/r": [file("x1", twin), dir("d")], "/r/d": [file("x2", { ...twin, links: 3 }), file("x3", { ...twin, links: 3 })] });
      expect(state.multiLinks).toEqual([]);
      expect(finishWalk(state)).toMatchObject({ privateBytes: 8192, sharedHardLinks: 0, files: 3 });
    });

    test("a file folds with the smallest private size its sightings gave, whichever came first", () => {
      const less = { ...twin, privateBytes: 4096 };
      for (const [first, last] of [[twin, less], [less, twin]] as const) {
        const state = both({ "/r": [file("x1", first), dir("d")], "/r/d": [file("x2", last)] });
        expect(state.multiLinks).toEqual([]);
        expect(state.privateSingle).toBe(4096);
      }
      // While it waits the row holds the smaller too.
      const waiting = both({ "/r": [file("t1", triple), dir("d")], "/r/d": [file("t2", { ...triple, privateBytes: 100 })] });
      expect(waiting.multiLinks).toEqual([[501, 3, 2, 100]]);
    });
  });

  test("one test says whether a stored walk resumes: this version, each waiting list an array, its facts one a folder", () => {
    let ticks = 0;
    const stopped = walk("/r", lister(tree), 0, () => (ticks += 1), null).state;
    expect(WALK_STATE_VERSION).toBe(8);
    expect(stopped.v).toBe(WALK_STATE_VERSION);
    expect(stopped.stack).toEqual(["d", "e"]);
    expect(resumableWalk(stopped)).toBe(true);
    expect(resumableWalk(JSON.parse(JSON.stringify(stopped)) as WalkState)).toBe(true);
    expect(resumableWalk(null)).toBe(false);
    expect(resumableWalk(undefined)).toBe(false);
    // Rows of numbers and nulls, in either list, resume.
    expect(resumableWalk({ ...stopped, stackFacts: [[null, null, null], [7, 8, 9]], oversize: ["x"], oversizeFacts: [[null, 1, 2]] })).toBe(true);
    const { stack: _stack, ...noStack } = stopped;
    const { oversize: _oversize, ...noOversize } = stopped;
    for (const broken of [
      { ...stopped, v: 4 },
      // Version 6 tested no name holding a sharp s as its ss spelling; version 7 did not include .ssh or .password-store.
      { ...stopped, v: 6 },
      { ...stopped, v: 7 },
      { ...stopped, v: "5" },
      noStack,
      noOversize,
      { ...stopped, stackFacts: stopped.stackFacts.slice(1) },
      { ...stopped, stackFacts: [...stopped.stackFacts, [null, null, null]] },
      { ...stopped, stackFacts: { length: 2 } },
      { ...stopped, oversizeFacts: [[null, null, null]] },
      { ...stopped, oversize: ["x"] },
      { ...stopped, oversize: "", oversizeFacts: "" },
      // Finding 8: lists that line up, but facts rows that are not rows of three numbers or nulls.
      { ...stopped, stackFacts: stopped.stack.map(() => ["1", "2", "3"]) },
      { ...stopped, stackFacts: stopped.stack.map(() => [null, 1, "3"]) },
      { ...stopped, stackFacts: stopped.stack.map(() => "abc") },
      { ...stopped, stackFacts: stopped.stack.map(() => [1, 2]) },
      { ...stopped, stackFacts: stopped.stack.map(() => [1, 2, 3, 4]) },
      { ...stopped, stackFacts: stopped.stack.map(() => null) },
      { ...stopped, stackFacts: stopped.stack.map(() => [1, 2, undefined]) },
      { ...stopped, stackFacts: stopped.stack.map(() => [1, 2, {}]) },
      { ...stopped, stackFacts: [stopped.stackFacts[0], { 0: 1, 1: 2, 2: 3, length: 3 }] },
      { ...stopped, oversize: ["x"], oversizeFacts: [["1", 2, 3]] },
    ]) {
      expect(resumableWalk(broken as unknown as WalkState), JSON.stringify(broken).slice(0, 80)).toBe(false);
      // A walk that would not resume has no folder waiting for a spawn of its own either.
      expect(hasDeferredFolders(broken as unknown as WalkState)).toBe(false);
    }
  });
});

/** The names the walk tests in place: `.git`, and a bare repository's `HEAD` and `objects`. */
const CHECKOUT_NAMES = [".git", "head", "objects"] as const;

/**
 * Over every code point, the names on which the checkout-name test
 * (`checkoutName`) must agree with the fold (NFC, upper case, lower case,
 * NFC: protection.ts `folded` without its sharp s step, which changes no
 * answer here, since no checkout name (`.git`, `head`, `objects`) holds ss;
 * re-check of 344c033c, round 5, R5-S2): each target with one character
 * replaced by the code point, two neighbours replaced by it (a character that
 * folds to two), or it put in before any character or after the last. Each
 * target of n characters gives 3n names a code point: n + 1 places to put it
 * in, n characters to replace and n - 1 pairs (re-check of b7316c93, finding
 * 4). Self-contained, so the spawn's own engine runs it as well. The misses
 * are every name where the two differ, in either direction: none means the
 * test in place matches exactly the names the fold does, never fewer and
 * never more.
 */
function checkoutGaps(
  named: (name: string, checkout: string) => boolean,
  targets: readonly string[],
): { misses: string[]; names: number } {
  const fold = (name: string) => name.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
  const misses: string[] = [];
  let names = 0;
  for (const target of targets) {
    for (let code = 0; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const char = String.fromCodePoint(code);
      for (let at = 0; at <= target.length; at += 1) {
        const set = [target.slice(0, at) + char + target.slice(at)];
        if (at < target.length) set.push(target.slice(0, at) + char + target.slice(at + 1));
        if (at + 1 < target.length) set.push(target.slice(0, at) + char + target.slice(at + 2));
        for (const name of set) {
          names += 1;
          if (named(name, target) !== (fold(name) === target)) misses.push(target + " " + JSON.stringify(name));
        }
      }
    }
  }
  return { misses, names };
}

/**
 * Over every code point, what the walk needs so that testing a name in place
 * never matches less than testing its lower-case copy did. Self-contained, so
 * the spawn's own engine runs it as well. `patterns` are globs of literal
 * characters and `*`, `sources` their expressions, and `test` the walker's
 * nameTest, which every new test below is.
 *
 * 1. A code point whose lower case is one ASCII character is that character
 *    to the name test, for every literal character a pattern or `.git/` holds.
 * 2. Every other code point's lower case is one code point, or holds a code
 *    unit above U+007F, so no literal can stand for the whole of it.
 * 3. The name test's `.` takes any one code point, and the old `.*` its lower case.
 * 1 to 3 cover a match of the old test in which each literal stands for a code
 * point whose whole lower case is that literal (1), and the runs between them
 * are whole code points, which `.*` takes (3). They do not cover a literal
 * that takes only the first unit of a longer lower case: U+0130's lower case
 * is "i" and a combining dot, so in the old test an "i" before a `*` takes its
 * first unit and the `*` the rest, while the new test, with no simple folding
 * for U+0130, takes no "i" from it. Check 4 is what covers that case, so it
 * carries the proof and is not a supplement:
 * 4. Each code point that lower-cases to something else, or that the name test
 *    takes for a literal, and each whose lower case is more than one code point, is put
 *    at every place of every pattern's shortest name, and in place of every
 *    two literals side by side: the new test matches wherever the old one did.
 */
function foldGaps(
  patterns: readonly string[],
  sources: readonly string[],
  test: (sources: readonly string[]) => (name: string) => boolean,
): { gaps: string[]; extras: string[]; longer: string[]; candidates: number } {
  const gaps: string[] = [];
  const extras: string[] = [];
  const longer: string[] = [];
  const hex = (cp: number) => "U+" + cp.toString(16).toUpperCase().padStart(4, "0");
  const literals = (patterns.join("") + ".git/").split("").filter((ch, i, all) => ch !== "*" && all.indexOf(ch) === i);
  const escaped = (ch: string) => ch.replace(/[.+?^${}()|\\/]/g, "\\$&");
  const literal: Record<string, (name: string) => boolean> = {};
  for (const ch of literals) literal[ch] = test([escaped(ch)]);
  const any = test([literals.map(escaped).join("|")]);
  const one = test(["."]);
  const runS = /^.*$/s;
  const candidates: number[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    const ch = String.fromCodePoint(cp);
    const lower = ch.toLowerCase();
    const single = lower.length === 1 || (lower.length === 2 && lower.codePointAt(0)! > 0xffff);
    if (lower.length === 1 && lower.charCodeAt(0) < 0x80 && literals.indexOf(lower) !== -1 && !literal[lower]!(ch)) gaps.push("1 " + hex(cp));
    if (!single) {
      longer.push(hex(cp));
      let wide = false;
      for (let i = 0; i < lower.length; i += 1) if (lower.charCodeAt(i) > 0x7f) wide = true;
      if (!wide) gaps.push("2 " + hex(cp));
    }
    if (!one(ch) || !runS.test(lower)) gaps.push("3 " + hex(cp));
    if (lower !== ch || !single || any(ch)) candidates.push(cp);
  }
  const before = sources.map((source) => new RegExp("^(?:" + source + ")$", "s"));
  const after = sources.map((source) => test([source]));
  for (const cp of candidates) {
    const ch = String.fromCodePoint(cp);
    for (let p = 0; p < patterns.length; p += 1) {
      const glob = patterns[p]!;
      const bare = (from: number, to: number) => glob.slice(from, to).split("*").join("");
      for (let j = 0; j < glob.length; j += 1) {
        const names = [bare(0, j) + ch + bare(j + 1, glob.length)];
        if (j + 1 < glob.length && glob[j] !== "*" && glob[j + 1] !== "*") names.push(bare(0, j) + ch + bare(j + 2, glob.length));
        for (const name of names) {
          const was = before[p]!.test(name.toLowerCase());
          const is = after[p]!(name);
          if (was && !is) gaps.push("4 " + hex(cp) + " " + glob);
          if (is && !was && extras.indexOf(hex(cp)) === -1) extras.push(hex(cp));
        }
      }
    }
  }
  return { gaps, extras, longer, candidates: candidates.length };
}

describe("re-check of f36423d8, finding 1, and of 167fa204, B1: an ASCII name is tested in place, never on a copy", () => {
  test("the credential patterns are globs of literal characters and `*`, and their sources are what foldGaps reads", () => {
    for (const pattern of CREDENTIAL_NAME_PATTERNS) expect(pattern, pattern).toMatch(/^[^[\]?]+$/);
    expect(CREDENTIAL_NAME_SOURCES).toHaveLength(CREDENTIAL_NAME_PATTERNS.length);
  });

  test("over every code point, the name test in place never matches less than the old test of the lower-case copy (Node)", () => {
    const found = foldGaps(CREDENTIAL_NAME_PATTERNS, CREDENTIAL_NAME_SOURCES, nameTest);
    expect(found.gaps).toEqual([]);
    // U+0130, whose lower case is "i" and a combining dot, is the one code point that lower-cases longer.
    expect(found.longer).toEqual(["U+0130"]);
    // Matched now and not before: long s for "s", and the like. Over, never under.
    expect(found.extras.length).toBeGreaterThan(0);
    expect(found.candidates).toBeGreaterThan(1_000);
  }, 60_000);

  const OSASCRIPT = "/usr/bin/osascript";
  test.skipIf(process.platform !== "darwin" || !existsSync(OSASCRIPT))("the same over every code point in the spawn's own engine (osascript JavaScript)", () => {
    const script = `${nameTest.toString()}\n${foldGaps.toString()}\nJSON.stringify(foldGaps(${JSON.stringify(CREDENTIAL_NAME_PATTERNS)}, ${JSON.stringify(CREDENTIAL_NAME_SOURCES)}, nameTest))`;
    const found = JSON.parse(execFileSync(OSASCRIPT, ["-l", "JavaScript", "-e", script], { encoding: "utf8", timeout: 120_000 })) as ReturnType<typeof foldGaps>;
    expect(found.gaps).toEqual([]);
    expect(found.longer).toEqual(["U+0130"]);
    expect(found).toEqual(foldGaps(CREDENTIAL_NAME_PATTERNS, CREDENTIAL_NAME_SOURCES, nameTest));
  }, 150_000);

  test.skipIf(process.platform !== "darwin" || !existsSync(OSASCRIPT))("over every code point, the checkout-name test in the spawn's own engine (osascript JavaScript) matches exactly what the one fold does", () => {
    const script = `${checkoutName.toString()}\n${checkoutGaps.toString()}\nJSON.stringify(checkoutGaps(checkoutName, ${JSON.stringify(CHECKOUT_NAMES)}))`;
    const found = JSON.parse(execFileSync(OSASCRIPT, ["-l", "JavaScript", "-e", script], { encoding: "utf8", timeout: 120_000 })) as ReturnType<typeof checkoutGaps>;
    expect(found).toEqual({ misses: [], names: 50_042_880 });
  }, 150_000);

  test("names that fold to the ones it looks for are still found, in place", () => {
    const listed = (names: string[]): WalkEntry[] => names.map((name) => file(name));
    const tree: FakeTree = {
      "/r": [dir(".GIT"), dir("Repo"), file("SERVER.PEM"), file("credentiaLſ"), file("\u212A.p8")],
      "/r/.GIT": [file("HEAD"), dir("objects")],
      "/r/.GIT/objects": [],
      "/r/Repo": [file("Head"), dir("OBJECTS")],
      "/r/Repo/OBJECTS": [],
    };
    const folded = finishWalk(walkTree("/r", lister(tree), Number.POSITIVE_INFINITY, () => 0, null, nameTest(CREDENTIAL_NAME_SOURCES), OWNER, false, TOP).state);
    // `.GIT` is a checkout at the top, its own HEAD and objects are not a second repository, and Repo is a bare one.
    expect(folded.git).toEqual({ atRoot: true, below: 0, bare: 1 });
    // SERVER.PEM, credentiaLſ (long s for s), and a .p8 named with the Kelvin sign (which matched before as well).
    expect(folded.credentialNames).toBe(3);
    expect(bareRepositoryShape(listed(["HEAD", "objects"]).map((entry, i) => (i === 1 ? { ...entry, type: "dir" as const } : entry)), false)).toBe(true);
    expect(bareRepositoryShape([{ name: "HEAD ", type: "file" }, { name: "objects", type: "dir" }], true)).toBe(false);
    expect(bareRepositoryShape([{ name: "hEaD", type: "file" }, { name: "OBJECTS", type: "symlink" }], true)).toBe(true);
  });

  test("only a folder named .git, in any case, is a checkout's own: .github, .gitx and repo.git holding a bare shape are bare repositories", () => {
    const tree: FakeTree = { "/r": [dir(".GitHub"), dir(".gitx"), dir("repo.git"), dir(".Git")] };
    for (const name of [".GitHub", ".gitx", "repo.git", ".Git"]) {
      tree[`/r/${name}`] = [file("HEAD"), dir("objects")];
      tree[`/r/${name}/objects`] = [];
    }
    const measure = finishWalk(walkTree("/r", lister(tree), Number.POSITIVE_INFINITY, () => 0, null, null, OWNER, false, TOP).state);
    // .Git is the checkout at the top and its HEAD and objects are its own.
    expect(measure.git).toEqual({ atRoot: true, below: 0, bare: 3 });
  });
});

describe("re-check of f36423d8, note 8: a stored walk resumes only when every value it adds to is the type the walk wrote", () => {
  const tree: FakeTree = {
    "/r": [file("a", { inode: 700, links: 2, privateBytes: 4096 }), dir("d"), dir("e")],
    "/r/d": [file("b", { inode: 700, links: 2, privateBytes: 4096 }), file("c")],
    "/r/e": [file("x", { cloneId: 9 })],
  };
  /** A state stopped after the root, carried as JSON, holding one waiting row and its folders. */
  const stopped = (): WalkState => {
    let ticks = 0;
    const result = walk("/r", lister(tree), 0, () => (ticks += 1), null);
    expect(result.done).toBe(false);
    return JSON.parse(JSON.stringify(result.state)) as WalkState;
  };

  test("the re-check's three, and every other value of another type, are refused, and a walk given one starts over", () => {
    const base = stopped();
    expect(resumableWalk(base)).toBe(true);
    expect(base.multiLinks).toHaveLength(1);
    const whole = finishWalk(walk("/r", lister(tree), FAR, never, null).state);
    const wrong: Array<[string, (state: Record<string, unknown>) => void]> = [
      ["privateSingle as a string", (state) => (state.privateSingle = String(state.privateSingle))],
      ["files as a string", (state) => (state.files = String(state.files))],
      ["multiLinks rows of strings", (state) => (state.multiLinks = (state.multiLinks as number[][]).map((row) => row.map(String)))],
      ...[
        "mounts", "apparent", "allocated", "privateSingle", "files", "dirs", "symlinks", "others",
        "datalessFiles", "datalessDirs", "unreadable", "entries", "gitBelow", "bareRepos",
      ].flatMap((key): Array<[string, (state: Record<string, unknown>) => void]> => [
        [`${key} null`, (state) => (state[key] = null)],
        [`${key} missing`, (state) => delete state[key]],
        [`${key} true`, (state) => (state[key] = true)],
      ]),
      ...["rootDevice", "newestMtimeMs", "credentialNames"].map((key): [string, (state: Record<string, unknown>) => void] => [`${key} a string`, (state) => (state[key] = "1")]),
      ...["privateKnown", "gitAtRoot"].map((key): [string, (state: Record<string, unknown>) => void] => [`${key} a number`, (state) => (state[key] = 1)]),
      ["cloneIds missing", (state) => delete state.cloneIds],
      ["a clone id a string", (state) => (state.cloneIds = ["9"])],
      ["multiLinks missing", (state) => delete state.multiLinks],
      ["a multiLinks row of three", (state) => (state.multiLinks = [[700, 2, 1]])],
      ["a multiLinks row of five", (state) => (state.multiLinks = [[700, 2, 1, 4096, 0]])],
      ["a multiLinks row holding null", (state) => (state.multiLinks = [[700, 2, null, 4096]])],
      ["a multiLinks row an object", (state) => (state.multiLinks = [{ 0: 700, 1: 2, 2: 1, 3: 4096, length: 4 }])],
      ["a waiting folder a number", (state) => (state.stack = (state.stack as unknown[]).map(() => 1))],
      ["a waiting folder null", (state) => (state.stack = (state.stack as unknown[]).map(() => null))],
    ];
    for (const [what, spoil] of wrong) {
      const state = stopped() as unknown as Record<string, unknown>;
      spoil(state);
      expect(resumableWalk(state as unknown as WalkState), what).toBe(false);
      // Refused means started over: walked to the end from there, the measure is the whole walk's.
      let ticks = 0;
      let result = walk("/r", lister(tree), 0, () => (ticks += 1), state as unknown as WalkState);
      expect(result.state.files, what).toBeLessThanOrEqual(1);
      for (let calls = 1; !result.done && calls < RESUME_CAP; calls += 1) result = walk("/r", lister(tree), 0, () => (ticks += 1), JSON.parse(JSON.stringify(result.state)) as WalkState);
      expect(result.done, what).toBe(true);
      expect(finishWalk(result.state), what).toEqual(whole);
    }
  });
});

describe("re-check of 344c033c, R5-N2: a name holding \u00df or \u1e9e is tested as its ss spelling too", () => {
  const credential = nameTest(CREDENTIAL_NAME_SOURCES);
  const OSASCRIPT = "/usr/bin/osascript";

  test("the catalog takes each spelling a volume opens as one of its names, and the ss spelling decides every other", () => {
    for (const [name, ss] of AUDIT_R5N2_CREDENTIAL_SPELLINGS) {
      expect(credential(ss), ss).toBe(true);
      expect(credential(name), name).toBe(true);
    }
    for (const [name, ss] of AUDIT_R5N2_OTHER_SPELLINGS) expect(credential(name), name).toBe(credential(ss));
    expect(credential(".ssh")).toBe(true);
    expect(credential(".password-store")).toBe(true);
    // Long s was taken for s before; a sharp s is no wildcard, and a name holding none is tested once, as before.
    expect(credential(".pgpa\u017f\u017f")).toBe(true);
    expect(credential(".pgpa\u00dfx")).toBe(false);
    expect(credential("plain\u00df.txt")).toBe(false);
    expect(credential(".pgpas")).toBe(false);
  });

  test("a walk counts each, with the name test as written and rebuilt from its own source, as the spawn rebuilds it", () => {
    const names = AUDIT_R5N2_CREDENTIAL_SPELLINGS.map(([name]) => name);
    const others = AUDIT_R5N2_OTHER_SPELLINGS.map(([name]) => name);
    const tree: FakeTree = {
      "/r": [...names.map((name) => file(name)), ...others.map((name) => dir(name)), file("plain\u00df.txt")],
      ...Object.fromEntries(others.map((name) => [`/r/${name}`, []])),
    };
    const rebuilt = new Function(`return (${nameTest.toString()})`)() as typeof nameTest;
    for (const names2 of [credential, rebuilt(CREDENTIAL_NAME_SOURCES)]) {
      const measure = finishWalk(walkTree("/r", lister(tree), Number.POSITIVE_INFINITY, () => 0, null, names2, OWNER, false, TOP).state);
      expect(measure.credentialNames).toBe(names.length);
    }
  });

  test.skipIf(process.platform !== "darwin" || !existsSync(OSASCRIPT))("the spawn's own engine (osascript JavaScript) answers each spelling as Node does", () => {
    const asked = [...AUDIT_R5N2_CREDENTIAL_SPELLINGS, ...AUDIT_R5N2_OTHER_SPELLINGS].flat().concat([".pgpa\u00dfx", "plain\u00df.txt"]);
    const script = `${nameTest.toString()}\nvar test = nameTest(${JSON.stringify(CREDENTIAL_NAME_SOURCES)});\nJSON.stringify(${JSON.stringify(asked)}.map(function (name) { return test(name); }))`;
    const found = JSON.parse(execFileSync(OSASCRIPT, ["-l", "JavaScript", "-e", script], { encoding: "utf8", timeout: 60_000 })) as boolean[];
    expect(found).toEqual(asked.map(credential));
    expect(found.filter(Boolean)).toHaveLength(2 * AUDIT_R5N2_CREDENTIAL_SPELLINGS.length);
  });
});

describe("audit of B1 (22a1bd3b), S1: a name is tested with every character whose full case fold is ASCII spelled out", () => {
  const credential = nameTest(CREDENTIAL_NAME_SOURCES);
  const OSASCRIPT = "/usr/bin/osascript";
  const ascii = /^[\x00-\x7f]+$/;
  const each = (visit: (character: string, code: number) => void) => {
    for (let code = 0; code <= 0x10ffff; code += 1) if (code < 0xd800 || code > 0xdfff) visit(String.fromCodePoint(code), code);
  };

  test("the nine are every code point whose full case fold is all ASCII and that the i and u flags do not take, found over every code point", () => {
    // A full fold of more than one character is the lower case of an upper case of more than one (Unicode's F entries),
    // which case mapping gives: lower, upper, then lower again, so a capital such as U+1E9E is mapped too.
    const longer: Array<readonly [string, string]> = [];
    const single: string[] = [];
    each((character) => {
      const full = character.toLowerCase().toUpperCase().toLowerCase();
      if (!ascii.test(full) || new RegExp(`^${full.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "iu").test(character)) return;
      if (full.length > 1) longer.push([character, full]);
      else single.push(character);
    });
    expect(longer).toEqual(AUDIT_B1_ASCII_FOLDS);
    // The one single character left is the dotless i, which maps to I and back to i, but which Unicode's default folding
    // leaves as it is (its fold to i is Turkic only): a volume that ignores case keeps \u0131d_rsa apart from id_rsa (the
    // audit's fold probe), so no name is tested with it as i.
    expect(single).toEqual(["\u0131"]);
    expect(nameTest(["id_rsa"])("\u0131d_rsa")).toBe(false);
    for (const [character, full] of longer) {
      expect(nameTest([full])(character), full).toBe(true);
      expect(nameTest([`x${full}y`])(`X${character}Y`), full).toBe(true);
    }
    // No other code point is taken for an expansion: alone, against all of them, only the nine match.
    const expansions = nameTest([...new Set(longer.map(([, full]) => full))]);
    const taken: string[] = [];
    each((character) => {
      if (expansions(character)) taken.push(character);
    });
    expect(taken).toEqual(longer.map(([character]) => character));
  });

  test("the catalog takes each ligature spelling of a catalog name, and every expansion in a name, as a volume opens it", () => {
    for (const [name, spelled] of AUDIT_B1_LIGATURE_SPELLINGS) {
      expect(credential(spelled), spelled).toBe(true);
      expect(credential(name), name).toBe(true);
    }
    // Two of the nine in one name, each expanded: a pattern with a literal ffi and st, and one with ffl in it twice.
    expect(nameTest(["xffiyst"])("x\ufb03y\ufb06")).toBe(true);
    expect(nameTest(["a-ffl-ffl"])("a-\ufb04-\ufb04")).toBe(true);
    // A ligature is no wildcard: it stands for its letters only.
    expect(credential("kubecon\ufb01gx")).toBe(false);
    expect(credential("kubecon\ufb02g")).toBe(false);
  });

  test("a walk counts each, with the name test as written and rebuilt from its own source, as the spawn rebuilds it", () => {
    const names = AUDIT_B1_LIGATURE_SPELLINGS.map(([name]) => name);
    const tree: FakeTree = { "/r": [...names.map((name) => file(name)), file("plain\ufb01le.txt")] };
    const rebuilt = new Function(`return (${nameTest.toString()})`)() as typeof nameTest;
    for (const names2 of [credential, rebuilt(CREDENTIAL_NAME_SOURCES)]) {
      const measure = finishWalk(walkTree("/r", lister(tree), Number.POSITIVE_INFINITY, () => 0, null, names2, OWNER, false, TOP).state);
      expect(measure.credentialNames).toBe(names.length);
    }
  });

  test.skipIf(process.platform !== "darwin" || !existsSync(OSASCRIPT))("the spawn's own engine (osascript JavaScript) answers each spelling and expansion as Node does", () => {
    const asked = [...AUDIT_B1_LIGATURE_SPELLINGS.flat(), "plain\ufb01le.txt", "kubecon\ufb02g"];
    const synthetic = AUDIT_B1_ASCII_FOLDS.map(([character, full]) => [`x${full}y`, `X${character}Y`]);
    const script = `${nameTest.toString()}
var test = nameTest(${JSON.stringify(CREDENTIAL_NAME_SOURCES)});
var each = ${JSON.stringify(synthetic)}.map(function (pair) { return nameTest([pair[0]])(pair[1]); });
JSON.stringify({ catalog: ${JSON.stringify(asked)}.map(function (name) { return test(name); }), each: each })`;
    const found = JSON.parse(execFileSync(OSASCRIPT, ["-l", "JavaScript", "-e", script], { encoding: "utf8", timeout: 60_000 })) as { catalog: boolean[]; each: boolean[] };
    expect(found.catalog).toEqual(asked.map(credential));
    expect(found.catalog.filter(Boolean)).toHaveLength(2 * AUDIT_B1_LIGATURE_SPELLINGS.length);
    expect(found.each).toEqual(synthetic.map(() => true));
  });
});
