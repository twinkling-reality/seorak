/*
 * The runner's building blocks on their own (ADR 011 U5): setting a member
 * aside, removing what was set aside, the audit's append, the remainder
 * journal, and the closed parse of a taken request. Everything happens in a
 * sandbox the test removes. Where a race or a mount cannot be staged for
 * real, the walk's two reads (lstat and readdir) are wrapped for the test:
 * the real call still runs, and the wrapper changes what it reports or what
 * is on disk at that moment.
 */
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ActionAuditUnavailableError, appendAuditLine, checkAuditWritable, journalPrunedLines, remainderGone, remainderJournal } from "../src/actions/audit.ts";
import { parseTakenRequest } from "../src/actions/inbox.ts";
import { readRegularFile } from "../src/actions/regular-file.ts";
import {
  NODE_READ_IO,
  SET_ASIDE_PREFIX,
  removeSetAside,
  setAsideMember,
  setAsidePathFor,
  type ReadIo,
  type RemoveGuard,
} from "../src/actions/remove.ts";
import { protectedInside, trustedChain, verifyMember, verifyPathItem, type PathItemContext, type VerifyContext } from "../src/actions/verify.ts";
import { createPrivacyGuard } from "../src/resources/privacy.ts";
import { matchKey } from "../src/resources/protection.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
});
afterEach(() => {
  sb.restore();
});

const uid = process.getuid!();
const identity = (path: string) => {
  const stats = lstatSync(path);
  return { ino: stats.ino, dev: stats.dev };
};

/** A folder holding `files`; a name ending in a slash is an empty folder. */
function tree(root: string, files: string[]): string {
  mkdirSync(root, { mode: 0o755 });
  for (const file of files) {
    const path = join(root, file);
    if (file.endsWith("/")) {
      mkdirSync(path, { recursive: true, mode: 0o755 });
      continue;
    }
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o755 });
    writeFileSync(path, "x".repeat(5_000));
  }
  return root;
}

/** The same stats with some fields changed, as a mount or another owner would report them. */
function reported(stats: Stats, change: Partial<Pick<Stats, "dev" | "ino" | "uid" | "mode">>): Stats {
  return Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as Stats, stats, change);
}

/** Real reads, with `onLstat` run after the real lstat of a path and `onReaddir` after the real listing. */
function wrapped(hooks: {
  onLstat?: (path: string, stats: Stats) => Stats | void;
  onReaddir?: (path: string, names: string[]) => void;
}): ReadIo {
  return {
    lstat(path) {
      const stats = NODE_READ_IO.lstat(path);
      return hooks.onLstat?.(path, stats) ?? stats;
    },
    readdir(path) {
      const names = NODE_READ_IO.readdir(path);
      hooks.onReaddir?.(path, names);
      return names;
    },
  };
}

/** Put a link to `target` where `folder` was, moving the folder beside it. Once. */
function swapper(folder: string, target: string) {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    renameSync(folder, `${folder}-moved`);
    symlinkSync(target, folder);
  };
}

describe("setAsideMember", () => {
  it("renames the verified entry to a run-owned dot name in the same folder", () => {
    const member = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    const result = setAsideMember(member, identity(member), "0123abcd", 7);
    expect(setAsidePathFor(member, "0123abcd", 7)).toBe(join(sb.tmp, `${SET_ASIDE_PREFIX}0123abcd-7`));
    expect(result).toEqual({ kind: "set_aside", path: join(sb.tmp, `${SET_ASIDE_PREFIX}0123abcd-7`) });
    expect(existsSync(member)).toBe(false);
    expect(readdirSync(join(sb.tmp, `${SET_ASIDE_PREFIX}0123abcd-7`))).toEqual(["f.txt"]);
  });

  it("answers gone when the entry is not there", () => {
    expect(setAsideMember(join(sb.tmp, "live-git-a"), { ino: 1, dev: 1 }, "r", 1)).toEqual({ kind: "gone" });
  });

  it("sets an item aside in the folder it is given, such as its checkout's top", () => {
    const top = join(sb.tmp, "repo");
    mkdirSync(join(top, "packages", "web"), { recursive: true, mode: 0o755 });
    const item = tree(join(top, "packages", "web", "node_modules"), ["f.txt"]);
    const aside = setAsidePathFor(item, "r", 1, top);
    expect(aside).toBe(join(top, `${SET_ASIDE_PREFIX}r-1`));
    expect(setAsideMember(item, identity(item), "r", 1, top)).toEqual({ kind: "set_aside", path: aside });
    expect(readdirSync(aside)).toEqual(["f.txt"]);
    expect(existsSync(item)).toBe(false);
  });

  it("leaves another entry set aside where the rename put it, never renaming it back, and acts on nothing", () => {
    const member = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    const expected = { ...identity(member), ino: identity(member).ino + 1 };
    const aside = setAsidePathFor(member, "r", 1);
    expect(setAsideMember(member, expected, "r", 1)).toEqual({ kind: "replaced", strandedAt: aside });
    // A rename back would replace whatever took the old name meanwhile, so the name stays free.
    expect(existsSync(member)).toBe(false);
    expect(readdirSync(aside)).toEqual(["f.txt"]);
    expect(readdirSync(sb.tmp)).toEqual([`${SET_ASIDE_PREFIX}r-1`]);
  });

  it("never sets aside a name that is already a set-aside name, or onto a name that is taken", () => {
    const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}old-1`), ["f.txt"]);
    expect(setAsideMember(aside, identity(aside), "r", 1)).toMatchObject({ kind: "set_aside_failed" });
    const member = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    mkdirSync(join(sb.tmp, `${SET_ASIDE_PREFIX}r-2`));
    expect(setAsideMember(member, identity(member), "r", 2)).toMatchObject({ kind: "set_aside_failed" });
    expect(existsSync(member)).toBe(true);
  });

  it("refuses a symlink that took the member's place", () => {
    const member = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    const verified = identity(member);
    renameSync(member, join(sb.root, "moved"));
    symlinkSync(join(sb.root, "moved"), member);
    const aside = setAsidePathFor(member, "r", 1);
    expect(setAsideMember(member, verified, "r", 1)).toEqual({ kind: "replaced", strandedAt: aside });
    // The link itself was set aside, never followed; its target is untouched.
    expect(lstatSync(aside).isSymbolicLink()).toBe(true);
    expect(existsSync(member)).toBe(false);
    expect(readdirSync(join(sb.root, "moved"))).toEqual(["f.txt"]);
  });
});

describe("removeSetAside", () => {
  const guard = (path: string, change: Partial<RemoveGuard> = {}): RemoveGuard => ({
    ...identity(path),
    uid,
    entriesMax: 100,
    keepCredentialNames: true,
    ...change,
  });

  it("leaves credential names only when told to, and checkout names always", () => {
    const files = ["pkg/key.pem", "pkg/index.js", "dep/.git/HEAD"];
    const kept = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), files);
    expect(removeSetAside(kept, guard(kept))).toMatchObject({ complete: false, error: "a checkout or credential name was left in place" });
    expect(existsSync(join(kept, "pkg", "key.pem")) && existsSync(join(kept, "dep", ".git", "HEAD"))).toBe(true);
    expect(existsSync(join(kept, "pkg", "index.js"))).toBe(false);

    const allowed = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-2`), files);
    expect(removeSetAside(allowed, guard(allowed, { keepCredentialNames: false }))).toMatchObject({ complete: false });
    expect(existsSync(join(allowed, "pkg"))).toBe(false);
    expect(existsSync(join(allowed, "dep", ".git", "HEAD"))).toBe(true);
  });

  it("stops at its time bound, checked before each entry, and leaves the rest set aside", () => {
    const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["a.txt", "b.txt", "c.txt"]);
    let ms = 0;
    const clock = () => (ms += 1);
    // Three reads of the clock: two entries go, the third is not started.
    const result = removeSetAside(aside, guard(aside, { deadline: { clock, at: 3 } }));
    expect(result).toMatchObject({ complete: false, error: "the removal reached its time bound" });
    expect(readdirSync(aside)).toHaveLength(1);
    expect(removeSetAside(aside, guard(aside, { deadline: { clock: () => 0, at: 1 } }))).toMatchObject({ complete: true, error: null });
  });

  it("removes the whole tree and counts the blocks it freed", () => {
    const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["a/b/c.txt", "d.txt", "e/"]);
    const result = removeSetAside(aside, guard(aside));
    expect(result).toMatchObject({ complete: true, error: null });
    expect(result.bytesFreed).toBeGreaterThanOrEqual(10_000);
    expect(existsSync(aside)).toBe(false);
  });

  it("removes a set-aside file", () => {
    const aside = join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`);
    writeFileSync(aside, "x".repeat(5_000));
    const result = removeSetAside(aside, guard(aside));
    expect(result).toMatchObject({ complete: true, error: null });
    expect(result.bytesFreed).toBeGreaterThanOrEqual(5_000);
    expect(existsSync(aside)).toBe(false);
  });

  it("unlinks a link inside and never follows it", () => {
    const target = tree(join(sb.root, "target"), ["keep.txt"]);
    const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["f.txt"]);
    symlinkSync(target, join(aside, "folder-link"));
    symlinkSync(join(target, "keep.txt"), join(aside, "file-link"));
    expect(removeSetAside(aside, guard(aside)).complete).toBe(true);
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toHaveLength(5_000);
  });

  it("does not count a file another link still holds", () => {
    const outside = join(sb.root, "outside.txt");
    writeFileSync(outside, "x".repeat(50_000));
    const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), []);
    linkSync(outside, join(aside, "hard"));
    const folderOnly = lstatSync(aside).blocks * 512;
    const result = removeSetAside(aside, guard(aside));
    expect(result.complete).toBe(true);
    expect(result.bytesFreed).toBe(folderOnly);
    expect(readFileSync(outside, "utf8")).toHaveLength(50_000);
  });

  it("leaves what it cannot remove and says so", () => {
    const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["locked/inner.txt", "free.txt"]);
    chmodSync(join(aside, "locked"), 0o500);
    const result = removeSetAside(aside, guard(aside));
    expect(result.complete).toBe(false);
    expect(result.error).toMatch(/EACCES|ENOTEMPTY/);
    expect(readdirSync(aside)).toEqual(["locked"]);
    expect(existsSync(join(aside, "locked", "inner.txt"))).toBe(true);
  });

  it("visits exactly its entry bound below the set-aside entry, the same count the walk allows", () => {
    const exact = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["a.txt", "b.txt", "c.txt", "d.txt"]);
    expect(removeSetAside(exact, guard(exact, { entriesMax: 4 }))).toMatchObject({ complete: true, error: null });
    expect(existsSync(exact)).toBe(false);

    const over = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-2`), ["a.txt", "b.txt", "c.txt", "d.txt"]);
    const result = removeSetAside(over, guard(over, { entriesMax: 3 }));
    expect(result).toMatchObject({ complete: false, error: "the removal reached its entry bound" });
    expect(readdirSync(over)).toHaveLength(1);
  });

  it("removes nothing unless the set-aside entry is the inode and device verified", () => {
    for (const change of [(g: { ino: number; dev: number }) => ({ ino: g.ino + 1 }), (g: { ino: number; dev: number }) => ({ dev: g.dev + 1 })]) {
      const full = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["f.txt"]);
      expect(removeSetAside(full, guard(full, change(identity(full))))).toMatchObject({
        complete: false,
        error: "the set-aside entry is not the one verified",
      });
      expect(readdirSync(full)).toEqual(["f.txt"]);
      // An empty folder and a lone file: nothing below them would stop the removal, so only the identity check does.
      const empty = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-2`), []);
      expect(removeSetAside(empty, guard(empty, change(identity(empty)))).complete).toBe(false);
      expect(existsSync(empty)).toBe(true);
      const file = join(sb.tmp, `${SET_ASIDE_PREFIX}r-3`);
      writeFileSync(file, "x");
      expect(removeSetAside(file, guard(file, change(identity(file)))).complete).toBe(false);
      expect(existsSync(file)).toBe(true);
      chmodSync(full, 0o700);
      for (const path of [full, empty, file]) renameSync(path, join(sb.root, `done-${Math.random()}`));
    }
  });

  it("enters no folder another user owns or others may write, and leaves what it holds", () => {
    const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["shared/inner.txt", "free.txt"]);
    chmodSync(join(aside, "shared"), 0o777);
    const result = removeSetAside(aside, guard(aside));
    expect(result).toMatchObject({ complete: false, error: "a folder is not this user's alone" });
    expect(readdirSync(aside)).toEqual(["shared"]);
    expect(existsSync(join(aside, "shared", "inner.txt"))).toBe(true);

    // Another user's folder inside, as its owner would report it.
    const owned = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-2`), ["theirs/inner.txt", "free.txt"]);
    const theirs = join(owned, "theirs");
    const io = wrapped({ onLstat: (path, stats) => (path === theirs ? reported(stats, { uid: uid + 1 }) : undefined) });
    expect(removeSetAside(owned, guard(owned), io)).toMatchObject({ complete: false, error: "a folder is not this user's alone" });
    expect(readdirSync(owned)).toEqual(["theirs"]);

    // The set-aside folder itself, when it is not this user's: nothing at all.
    const top = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-3`), ["f.txt"]);
    expect(removeSetAside(top, guard(top, { uid: uid + 1 })).complete).toBe(false);
    expect(readdirSync(top)).toEqual(["f.txt"]);
  });

  it("leaves an entry on another device, and everything in it", () => {
    const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["mnt/inner.txt", "free.txt"]);
    const mount = join(aside, "mnt");
    const io = wrapped({ onLstat: (path, stats) => (path === mount ? reported(stats, { dev: stats.dev + 1 }) : undefined) });
    expect(removeSetAside(aside, guard(aside), io)).toMatchObject({ complete: false, error: "an entry is on another device" });
    expect(existsSync(join(mount, "inner.txt"))).toBe(true);
    expect(existsSync(join(aside, "free.txt"))).toBe(false);
  });

  it("leaves checkout and credential names, in any case, and the folders holding them", () => {
    const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["a/.env", "b/.GIT/HEAD", "c/id_rsa", "d.txt"]);
    const result = removeSetAside(aside, guard(aside));
    expect(result).toMatchObject({ complete: false, error: "a checkout or credential name was left in place" });
    expect(existsSync(join(aside, "a", ".env"))).toBe(true);
    expect(existsSync(join(aside, "b", ".GIT", "HEAD"))).toBe(true);
    expect(existsSync(join(aside, "c", "id_rsa"))).toBe(true);
    expect(existsSync(join(aside, "d.txt"))).toBe(false);
  });

  describe("a folder swapped for a link while it is removed (the U5 audit's finding 1)", () => {
    it("never deletes outside the member when the folder being emptied becomes a link", () => {
      const victim = tree(join(sb.root, "victim"), ["x.txt"]);
      const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["a/x.txt"]);
      const swap = swapper(join(aside, "a"), victim);
      const io = wrapped({ onLstat: (path) => void (path === join(aside, "a", "x.txt") && swap()) });
      expect(removeSetAside(aside, guard(aside), io)).toMatchObject({ complete: false, error: "a folder changed during removal" });
      expect(readFileSync(join(victim, "x.txt"), "utf8")).toHaveLength(5_000);
    });

    it("never deletes outside the member when a folder higher up becomes a link", () => {
      const victim = tree(join(sb.root, "victim"), ["b/x.txt"]);
      const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["a/b/x.txt"]);
      const swap = swapper(join(aside, "a"), victim);
      const io = wrapped({ onLstat: (path) => void (path === join(aside, "a", "b", "x.txt") && swap()) });
      expect(removeSetAside(aside, guard(aside), io)).toMatchObject({ complete: false, error: "a folder changed during removal" });
      expect(readFileSync(join(victim, "b", "x.txt"), "utf8")).toHaveLength(5_000);
    });

    it("never enters a folder reached through a link put in after its parent was listed", () => {
      const victim = tree(join(sb.root, "victim"), ["sub/y.txt"]);
      const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["a/sub/y.txt"]);
      const swap = swapper(join(aside, "a"), victim);
      const io = wrapped({ onReaddir: (path) => void (path === join(aside, "a") && swap()) });
      expect(removeSetAside(aside, guard(aside), io)).toMatchObject({ complete: false, error: "a folder changed during removal" });
      expect(readFileSync(join(victim, "sub", "y.txt"), "utf8")).toHaveLength(5_000);
    });

    it("never removes an empty folder outside the member", () => {
      const victim = tree(join(sb.root, "victim"), ["empty/"]);
      const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["a/empty/"]);
      const swap = swapper(join(aside, "a"), victim);
      const io = wrapped({ onReaddir: (path) => void (path === join(aside, "a", "empty") && swap()) });
      expect(removeSetAside(aside, guard(aside), io)).toMatchObject({ complete: false, error: "a folder changed during removal" });
      expect(existsSync(join(victim, "empty"))).toBe(true);
    });

    it("stops when a folder it is emptying is gone from its path", () => {
      // "0.txt" is listed after "a", so it is reached only if the removal goes on.
      const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-1`), ["0.txt", "a/x.txt"]);
      const folder = join(aside, "a");
      const io = wrapped({ onLstat: (path) => void (path === join(folder, "x.txt") && renameSync(folder, join(sb.root, "moved"))) });
      expect(removeSetAside(aside, guard(aside), io)).toMatchObject({ complete: false, error: "a folder changed during removal" });
      expect(existsSync(join(aside, "0.txt"))).toBe(true);
      expect(existsSync(join(sb.root, "moved", "x.txt"))).toBe(true);
    });

    it("stops when a folder it is emptying is opened to others, or changes owner or device", () => {
      const changes: Array<(folder: string) => ReadIo> = [
        (folder) => wrapped({ onLstat: (path) => void (path === join(folder, "x.txt") && chmodSync(folder, 0o777)) }),
        (folder) => {
          let seen = false;
          return wrapped({
            onLstat: (path, stats) => {
              if (path === join(folder, "x.txt")) seen = true;
              return seen && path === folder ? reported(stats, { uid: uid + 1 }) : undefined;
            },
          });
        },
        (folder) => {
          let seen = false;
          return wrapped({
            onLstat: (path, stats) => {
              if (path === join(folder, "x.txt")) seen = true;
              return seen && path === folder ? reported(stats, { dev: stats.dev + 1 }) : undefined;
            },
          });
        },
      ];
      for (const [n, change] of changes.entries()) {
        const aside = tree(join(sb.tmp, `${SET_ASIDE_PREFIX}r-${n}`), ["a/x.txt"]);
        const result = removeSetAside(aside, guard(aside), change(join(aside, "a")));
        expect(result).toMatchObject({ complete: false, error: "a folder changed during removal" });
        expect(existsSync(join(aside, "a", "x.txt"))).toBe(true);
      }
    });
  });

  it("is complete when the entry is already gone", () => {
    expect(removeSetAside(join(sb.tmp, "nothing"), { ino: 1, dev: 1, uid, entriesMax: 1, keepCredentialNames: true })).toEqual({
      complete: true,
      bytesFreed: 0,
      error: null,
    });
  });
});

describe("the audit file", () => {
  const audit = () => join(sb.seorak, "audit.jsonl");

  it("appends whole lines to an owner-only file", () => {
    appendAuditLine(audit(), { phase: "before", n: 1 }, uid);
    appendAuditLine(audit(), { phase: "after", n: 2 }, uid);
    expect(readFileSync(audit(), "utf8")).toBe('{"phase":"before","n":1}\n{"phase":"after","n":2}\n');
    expect(lstatSync(audit()).mode & 0o777).toBe(0o600);
  });

  it("tightens a file others could read", () => {
    writeFileSync(audit(), "", { mode: 0o644 });
    chmodSync(audit(), 0o644);
    appendAuditLine(audit(), { phase: "before" }, uid);
    expect(lstatSync(audit()).mode & 0o777).toBe(0o600);
  });

  it("refuses a FIFO even while something reads the other end", async () => {
    const { execFileSync } = await import("node:child_process");
    const { closeSync, constants, openSync } = await import("node:fs");
    execFileSync("/usr/bin/mkfifo", [audit()]);
    const reader = openSync(audit(), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      expect(() => appendAuditLine(audit(), { phase: "before" }, uid)).toThrow("the action audit is not a regular file");
    } finally {
      closeSync(reader);
    }
  });

  it("refuses a link, a folder, and another owner, writing nowhere", () => {
    const elsewhere = join(sb.root, "elsewhere.jsonl");
    writeFileSync(elsewhere, "");
    symlinkSync(elsewhere, audit());
    expect(() => appendAuditLine(audit(), { phase: "before" }, uid)).toThrow(ActionAuditUnavailableError);
    expect(readFileSync(elsewhere, "utf8")).toBe("");

    const folder = join(sb.seorak, "folder.jsonl");
    mkdirSync(folder);
    expect(() => appendAuditLine(folder, { phase: "before" }, uid)).toThrow(ActionAuditUnavailableError);

    const other = join(sb.seorak, "other.jsonl");
    expect(() => appendAuditLine(other, { phase: "before" }, uid + 1)).toThrow(ActionAuditUnavailableError);
  });

  it("checks the audit could take a line without writing one", () => {
    checkAuditWritable(audit(), uid);
    expect(readFileSync(audit(), "utf8")).toBe("");
    const folder = join(sb.seorak, "folder.jsonl");
    mkdirSync(folder);
    expect(() => checkAuditWritable(folder, uid)).toThrow(ActionAuditUnavailableError);
    expect(() => checkAuditWritable(audit(), uid + 1)).toThrow(ActionAuditUnavailableError);
  });
});

describe("the remainder journal", () => {
  const path = () => join(sb.seorak, "remainders.jsonl");
  const aside = (n: number) => join(sb.tmp, `${SET_ASIDE_PREFIX}r-${n}`);

  it("names every set-aside location opened and not closed, oldest first, once each", () => {
    const journal = remainderJournal(path(), uid, [sb.tmp]);
    journal.open(aside(1));
    journal.open(aside(2));
    journal.open(aside(3));
    journal.close(aside(2));
    journal.open(aside(1));
    writeFileSync(
      path(),
      `not json\n{"open":"/x/not-a-set-aside-name"}\n{"open":"relative/${SET_ASIDE_PREFIX}a-1"}\n{"close":5}\nnull\n{"open":"${aside(9)}"}`,
      { flag: "a" },
    );
    // The last line has no newline: a write cut off, not read.
    expect(journal.read()).toEqual([aside(1), aside(3)]);
    expect(lstatSync(path()).mode & 0o777).toBe(0o600);
    expect(remainderJournal(join(sb.seorak, "absent.jsonl"), uid, [sb.tmp]).read()).toEqual([]);
  });

  it("reads past any size, skipping a line too long to be one it wrote", () => {
    // A sparse start larger than the old 64 MiB audit cap, then a line far too long, then two entries.
    writeFileSync(path(), "");
    truncateSync(path(), 80 * 1024 * 1024);
    const journal = remainderJournal(path(), uid, [sb.tmp]);
    writeFileSync(path(), `\n{"open":"${aside(1)}${"x".repeat(20_000)}"}\n`, { flag: "a" });
    journal.open(aside(2));
    journal.open(aside(3));
    expect(journal.read()).toEqual([aside(2), aside(3)]);
  });

  it("splits the journal_pruned record into lines of at most 32 KiB of locations, in order, each with its own count (F4)", () => {
    expect(journalPrunedLines([])).toEqual([]);
    const one = journalPrunedLines(["/a"]);
    expect(one).toEqual([{ phase: "journal_pruned", count: 1, locations: ["/a"] }]);
    // Each location takes its JSON and a comma: 1,024 bytes each, so 32 fill a line's 32 KiB exactly and the 33rd starts the next.
    const located = (n: number) => `/${String(n).padStart(4, "0")}${"x".repeat(1_024 - 2 - 1 - 5)}`;
    expect(Buffer.byteLength(JSON.stringify(located(0))) + 1).toBe(1_024);
    const fit = 32;
    const many = Array.from({ length: fit * 2 + 1 }, (_, n) => located(n));
    const split = journalPrunedLines(many);
    expect(split.map((line) => line.count)).toEqual([fit, fit, 1]);
    expect(split.flatMap((line) => line.locations)).toEqual(many);
    for (const line of split) expect(line.locations.reduce((sum, at) => sum + Buffer.byteLength(JSON.stringify(at)) + 1, 0)).toBeLessThanOrEqual(32 * 1024);
    // One the journal never holds, past the bound alone, still gets a line of its own and is never dropped.
    const huge = `/${"y".repeat(40 * 1024)}`;
    expect(journalPrunedLines(["/a", huge, "/b"]).map((line) => line.locations)).toEqual([["/a"], [huge], ["/b"]]);
  });

  it("counts an entry gone only when looking at it says so, ENOENT or ENOTDIR, and looks at nothing else", () => {
    const at = join(sb.root, `${SET_ASIDE_PREFIX}r-1`);
    expect(remainderGone(at)).toBe(true);
    mkdirSync(at);
    expect(remainderGone(at)).toBe(false);
    writeFileSync(join(sb.root, "plain"), "");
    expect(remainderGone(join(sb.root, "plain", `${SET_ASIDE_PREFIX}r-2`))).toBe(true);
    expect(remainderGone(join(sb.root, "absent", `${SET_ASIDE_PREFIX}r-3`))).toBe(true);
    // A link is an entry, wherever it leads.
    symlinkSync(join(sb.root, "nowhere"), join(sb.root, `${SET_ASIDE_PREFIX}r-4`));
    expect(remainderGone(join(sb.root, `${SET_ASIDE_PREFIX}r-4`))).toBe(false);
    const failing = (code: string | undefined) => (): never => {
      throw Object.assign(new Error(code ?? "no code"), code === undefined ? {} : { code });
    };
    for (const code of ["EACCES", "EPERM", "EIO", "ELOOP", "ENAMETOOLONG", "EINTR", undefined]) expect(remainderGone(at, failing(code)), code).toBe(false);
    expect(remainderGone(at, failing("ENOENT"))).toBe(true);
    expect(remainderGone(at, failing("ENOTDIR"))).toBe(true);
    const looked: string[] = [];
    expect(remainderGone(at, (path) => {
      looked.push(path);
      return lstatSync(path);
    })).toBe(false);
    expect(looked).toEqual([at]);
  });

  it("rewrites itself to just what is kept", () => {
    const journal = remainderJournal(path(), uid, [sb.tmp]);
    journal.open(aside(1));
    journal.open(aside(2));
    journal.rewrite([aside(2)]);
    expect(readFileSync(path(), "utf8")).toBe(`${JSON.stringify({ open: aside(2) })}\n`);
    expect(journal.read()).toEqual([aside(2)]);
    expect(lstatSync(path()).mode & 0o777).toBe(0o600);
    journal.rewrite([]);
    expect(readFileSync(path(), "utf8")).toBe("");
    expect(readdirSync(sb.seorak)).toEqual(["remainders.jsonl"]);
    // A rewrite a stopped run left half done is no obstacle.
    writeFileSync(`${path()}.next`, "partial");
    journal.rewrite([aside(3)]);
    expect(journal.read()).toEqual([aside(3)]);
    expect(readdirSync(sb.seorak)).toEqual(["remainders.jsonl"]);
  });

  it("refuses a FIFO in the journal's or the audit's place, without waiting on it", async () => {
    const { execFileSync } = await import("node:child_process");
    execFileSync("/usr/bin/mkfifo", [path()]);
    expect(() => remainderJournal(path(), uid, [sb.tmp]).read()).toThrow(ActionAuditUnavailableError);
    expect(() => remainderJournal(path(), uid, [sb.tmp]).open(aside(1))).toThrow(ActionAuditUnavailableError);
    const audit = join(sb.seorak, "audit.jsonl");
    execFileSync("/usr/bin/mkfifo", [audit]);
    expect(() => checkAuditWritable(audit, uid)).toThrow(ActionAuditUnavailableError);
  });

  it("refuses a link, a folder, and another owner", () => {
    const elsewhere = join(sb.root, "elsewhere.jsonl");
    writeFileSync(elsewhere, `${JSON.stringify({ open: aside(1) })}\n`);
    symlinkSync(elsewhere, path());
    const linked = remainderJournal(path(), uid, [sb.tmp]);
    expect(() => linked.read()).toThrow(ActionAuditUnavailableError);
    expect(() => linked.open(aside(2))).toThrow(ActionAuditUnavailableError);
    expect(readFileSync(elsewhere, "utf8")).toBe(`${JSON.stringify({ open: aside(1) })}\n`);

    const folder = join(sb.seorak, "folder.jsonl");
    mkdirSync(folder);
    expect(() => remainderJournal(folder, uid, [sb.tmp]).read()).toThrow(ActionAuditUnavailableError);
    expect(() => remainderJournal(folder, uid, [sb.tmp]).rewrite([])).toThrow(ActionAuditUnavailableError);

    const mine = join(sb.seorak, "mine.jsonl");
    writeFileSync(mine, "");
    expect(() => remainderJournal(mine, uid + 1, [sb.tmp]).read()).toThrow(ActionAuditUnavailableError);
    expect(() => remainderJournal(mine, uid + 1, [sb.tmp]).open(aside(1))).toThrow(ActionAuditUnavailableError);
  });

  it("reads set-aside locations in any folder, says which are in its roots, and records new ones only there", () => {
    const outside = join(sb.root, `${SET_ASIDE_PREFIX}r-1`);
    const nested = join(sb.tmp, "deeper", `${SET_ASIDE_PREFIX}r-2`);
    // Not set-aside locations: never read, whatever the roots.
    const malformed = [join(sb.tmp, "live-git-a"), `${SET_ASIDE_PREFIX}r-4`, `${sb.tmp}/./${SET_ASIDE_PREFIX}r-5`];
    writeFileSync(path(), [outside, nested, aside(3), ...malformed].map((location) => `${JSON.stringify({ open: location })}\n`).join(""));
    const journal = remainderJournal(path(), uid, [sb.tmp]);
    expect(journal.read()).toEqual([outside, nested, aside(3)]);
    expect(journal.read().filter((location) => journal.inRoots(location))).toEqual([aside(3)]);
    expect(remainderJournal(path(), uid, [sb.tmp, sb.root]).read().filter((location) => journal.inRoots(location))).toEqual([aside(3)]);
    // A location the next read would pass over is refused before anything could be set aside there.
    const before = readFileSync(path(), "utf8");
    expect(() => journal.open(outside)).toThrow(ActionAuditUnavailableError);
    expect(() => journal.open(nested)).toThrow(ActionAuditUnavailableError);
    expect(() => journal.open(join(sb.tmp, "live-git-a"))).toThrow(ActionAuditUnavailableError);
    expect(readFileSync(path(), "utf8")).toBe(before);
    // A rewrite keeps a location outside the roots, and refuses anything that is not a set-aside location.
    journal.rewrite([outside, aside(3)]);
    expect(journal.read()).toEqual([outside, aside(3)]);
    for (const bad of malformed) expect(() => journal.rewrite([bad])).toThrow(ActionAuditUnavailableError);
    expect(journal.read()).toEqual([outside, aside(3)]);
  });

  it("closes a location outside its roots when it reads that location's close line", () => {
    const outside = join(sb.root, `${SET_ASIDE_PREFIX}r-1`);
    const lines = [{ open: outside }, { open: aside(3) }, { close: outside }];
    writeFileSync(path(), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    expect(remainderJournal(path(), uid, [sb.tmp]).read()).toEqual([aside(3)]);
  });

  it("syncs the rewritten journal to disk before it takes the journal's place", () => {
    const seen: Array<{ next: string; journal: string }> = [];
    const journal = remainderJournal(path(), uid, [sb.tmp], {
      sync: () => seen.push({ next: readFileSync(`${path()}.next`, "utf8"), journal: readFileSync(path(), "utf8") }),
    });
    journal.open(aside(1));
    journal.open(aside(2));
    journal.rewrite([aside(2)]);
    expect(seen).toEqual([
      { next: `${JSON.stringify({ open: aside(2) })}\n`, journal: [1, 2].map((n) => `${JSON.stringify({ open: aside(n) })}\n`).join("") },
    ]);
    expect(journal.read()).toEqual([aside(2)]);
  });

  it("refuses to rewrite past a folder where its next file goes, and says so", () => {
    const journal = remainderJournal(path(), uid, [sb.tmp]);
    journal.open(aside(1));
    mkdirSync(`${path()}.next`);
    writeFileSync(join(`${path()}.next`, "kept.txt"), "x");
    expect(() => journal.rewrite([])).toThrow(/remainders\.jsonl\.next is a folder/);
    expect(readdirSync(`${path()}.next`)).toEqual(["kept.txt"]);
    expect(journal.read()).toEqual([aside(1)]);
  });
});

describe("readRegularFile", () => {
  it("reads a small regular file, and answers absent when there is none", () => {
    const file = join(sb.seorak, "lock");
    expect(readRegularFile(file, 8)).toEqual({ kind: "absent" });
    writeFileSync(file, "12345678");
    expect(readRegularFile(file, 8)).toMatchObject({ kind: "file", text: "12345678", stats: { ino: lstatSync(file).ino } });
  });

  it("reads nothing longer than its bound, through a link, or from a folder", () => {
    const file = join(sb.seorak, "lock");
    writeFileSync(file, "123456789");
    expect(readRegularFile(file, 8)).toMatchObject({ kind: "other", stats: { ino: lstatSync(file).ino } });
    const link = join(sb.seorak, "link");
    writeFileSync(join(sb.root, "target"), "{}");
    symlinkSync(join(sb.root, "target"), link);
    const linked = readRegularFile(link, 8);
    expect(linked.kind).toBe("other");
    expect(linked.kind === "other" && linked.stats?.isSymbolicLink()).toBe(true);
    const folder = join(sb.seorak, "folder");
    mkdirSync(folder);
    expect(readRegularFile(folder, 8)).toMatchObject({ kind: "other", stats: { ino: lstatSync(folder).ino } });
  });

  it("answers a FIFO as not a file at once, never waiting for a writer", async () => {
    const { execFileSync, spawnSync } = await import("node:child_process");
    const fifo = join(sb.seorak, "lock");
    execFileSync("/usr/bin/mkfifo", [fifo]);
    // In a child, so a read that blocks is ended by the timeout instead of hanging this worker.
    const module = new URL("../src/actions/regular-file.ts", import.meta.url).href;
    const script = `const { readRegularFile } = await import(${JSON.stringify(module)}); console.log(readRegularFile(${JSON.stringify(fifo)}, 4096).kind);`;
    const child = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(child.signal).toBeNull();
    expect(child.stdout.trim()).toBe("other");
  });
});

describe("parseTakenRequest", () => {
  const name = `req_${"1".repeat(32)}.json`;
  const good = {
    version: 1,
    requestRef: `req_${"1".repeat(32)}`,
    queuedAt: "2026-12-08T12:00:00.000Z",
    expiresAt: "2026-12-08T12:10:00.000Z",
    source: "http",
    action: "clean",
    resourceRef: `rsc_${"2".repeat(32)}`,
    resourceId: `rsc_${"3".repeat(32)}`,
    fingerprint: "4".repeat(64),
    acknowledged: ["in_use"],
  };
  const parse = (value: unknown, as = name) => parseTakenRequest(as, JSON.stringify(value));

  it("reads exactly what the queue writes", () => {
    expect(parse(good)).toEqual(good);
    expect(parse({ ...good, source: "terminal", acknowledged: [] })).toMatchObject({ source: "terminal" });
  });

  it("refuses anything else", () => {
    const { acknowledged: _dropped, ...missing } = good;
    for (const bad of [
      { ...good, extra: true },
      missing,
      { ...good, version: 2 },
      { ...good, source: "ui" },
      { ...good, action: "auto" },
      { ...good, action: "rm" },
      { ...good, resourceRef: "rsc_x" },
      { ...good, resourceId: "/tmp/live-git-a" },
      { ...good, fingerprint: "4".repeat(63) },
      { ...good, queuedAt: "yesterday" },
      { ...good, expiresAt: "2026-12-08" },
      { ...good, acknowledged: ["in_use", "in_use"] },
      { ...good, acknowledged: ["source"] },
      { ...good, acknowledged: "in_use" },
      [good],
      null,
    ]) {
      expect(parse(bad)).toBeNull();
    }
    expect(parse(good, `req_${"9".repeat(32)}.json`)).toBeNull();
    expect(parseTakenRequest(name, "{")).toBeNull();
  });
});

describe("trustedChain", () => {
  it("holds every folder from / down to the item's parent to the trusted-root rule", () => {
    const deep = join(sb.tmp, "a", "b");
    mkdirSync(deep, { recursive: true, mode: 0o755 });
    expect(trustedChain(deep, uid)?.ino).toBe(lstatSync(deep).ino);
    chmodSync(join(sb.tmp, "a"), 0o777);
    expect(trustedChain(deep, uid)).toBeNull();
    chmodSync(join(sb.tmp, "a"), 0o1777);
    expect(trustedChain(deep, uid)).not.toBeNull();
    chmodSync(join(sb.tmp, "a"), 0o755);
    // Another user's folder anywhere above, or a link, breaks the chain.
    expect(trustedChain(deep, uid + 1)).toBeNull();
    symlinkSync(join(sb.tmp, "a"), join(sb.tmp, "link"));
    expect(trustedChain(join(sb.tmp, "link", "b"), uid)).toBeNull();
    expect(trustedChain(join(sb.tmp, "missing"), uid)).toBeNull();
  });
});

describe("verifyPathItem", () => {
  const context = (overrides: Partial<PathItemContext> = {}): PathItemContext => ({
    uid,
    platform: process.platform === "linux" ? "linux" : "darwin",
    home: sb.home,
    seorakDir: sb.seorak,
    registeredCheckouts: [],
    privacyGuard: createPrivacyGuard({ platform: process.platform, home: sb.home }),
    snapshot: { takenAtMs: 0, processes: [], cwd: new Map(), text: new Map(), open: new Map() },
    nowMs: Date.now() + 3 * 24 * 60 * 60_000,
    quietMs: null,
    walk: { entriesMax: 100, wallMs: 5_000 },
    credentialNames: "skip",
    checkoutNames: "refuse",
    keptInside: "ignore",
    keep: { paths: [] },
    owner: () => null,
    clock: () => 0,
    setAsideFolder: sb.tmp,
    kindCheck: async () => null,
    ...overrides,
  });
  const recorded = (path: string) => ({ inode: lstatSync(path).ino, device: lstatSync(path).dev });

  it("passes an item strictly inside the folder it is set aside in, and nothing else", async () => {
    const path = tree(join(sb.tmp, "item"), ["f.txt"]);
    expect(await verifyPathItem(path, recorded(path), context())).toMatchObject({ ok: true });
    const other = join(sb.root, "other");
    mkdirSync(other, { mode: 0o700 });
    expect(await verifyPathItem(path, recorded(path), context({ setAsideFolder: other }))).toEqual({ ok: false, reason: "outside_roots" });
    expect(await verifyPathItem(path, recorded(path), context({ setAsideFolder: path }))).toEqual({ ok: false, reason: "outside_roots" });
    expect(await verifyPathItem(`${sb.tmp}/./item`, recorded(path), context())).toEqual({ ok: false, reason: "path_changed" });
  });

  it("asks the kind's own evidence last: only once the entry, the owner, the processes and the walk have passed", async () => {
    const path = tree(join(sb.tmp, "item"), ["f.txt"]);
    let asked = 0;
    const kindCheck = async () => {
      asked += 1;
      return "not_reproducible" as const;
    };
    const left: Array<[Partial<PathItemContext>, string]> = [
      [{ keep: { paths: [matchKey(path)] } }, "protected"],
      [{ owner: () => "owner_live" }, "owner_live"],
      [{ snapshot: null }, "in_use_unknown"],
      [{ snapshot: { takenAtMs: 0, processes: [], cwd: new Map([[4242, path]]), text: new Map(), open: new Map() } }, "in_use"],
      [{ walk: { entriesMax: 0, wallMs: 5_000 } }, "too_large"],
      [{ quietMs: 30 * 24 * 60 * 60_000 }, "recently_active"],
    ];
    expect(await verifyPathItem(path, { ...recorded(path), inode: 1 }, context({ kindCheck }))).toEqual({ ok: false, reason: "replaced" });
    for (const [overrides, reason] of left) {
      expect(await verifyPathItem(path, recorded(path), context({ kindCheck, ...overrides })), reason).toEqual({ ok: false, reason });
    }
    expect(asked).toBe(0);
    expect(await verifyPathItem(path, recorded(path), context({ kindCheck }))).toEqual({ ok: false, reason: "not_reproducible" });
    expect(asked).toBe(1);
  });

  it("walks the item before it asks the kind's own evidence, and passes on what the walk measured", async () => {
    const path = tree(join(sb.tmp, "item"), ["f.txt"]);
    const order: string[] = [];
    const io = wrapped({ onReaddir: (at) => void (at === path && order.push("walk")) });
    const kindCheck = async () => {
      order.push("kind");
      return null;
    };
    const stats = lstatSync(path);
    expect(await verifyPathItem(path, recorded(path), context({ io, kindCheck }))).toEqual({
      ok: true,
      ino: stats.ino,
      dev: stats.dev,
      // The item's top-level time from the same lstat, for the runner's ledger-size rule (U5c N2).
      topMtimeMs: Math.floor(stats.mtimeMs),
      bytes: (stats.blocks + lstatSync(join(path, "f.txt")).blocks) * 512,
    });
    expect(order).toEqual(["walk", "kind"]);
  });

  it("refuses a checkout inside, a .git name or a bare repository's shape, unless the walk allows checkout names", async () => {
    const path = tree(join(sb.tmp, "item"), [".git/HEAD", ".git/objects/", "f.txt"]);
    expect(await verifyPathItem(path, recorded(path), context())).toEqual({ ok: false, reason: "checkout_inside" });
    expect(await verifyPathItem(path, recorded(path), context({ checkoutNames: "allow" }))).toMatchObject({ ok: true });
    const bare = tree(join(sb.tmp, "bare"), ["mirror/HEAD", "mirror/objects/", "mirror/refs/"]);
    expect(await verifyPathItem(bare, recorded(bare), context())).toEqual({ ok: false, reason: "checkout_inside" });
    expect(await verifyPathItem(bare, recorded(bare), context({ checkoutNames: "allow" }))).toMatchObject({ ok: true });
  });

  it("refuses when a walk option is omitted or holds anything but its one allowing value", async () => {
    // Each option lets a thing through only at its one allowing value; omitted, it refuses, as any other value does.
    const without = (key: "checkoutNames" | "keptInside" | "credentialNames", value: unknown, overrides: Partial<PathItemContext> = {}) => {
      const full: Record<string, unknown> = { ...context(overrides) };
      if (value === undefined) delete full[key];
      else full[key] = value;
      expect(key in full).toBe(value !== undefined);
      return full as unknown as PathItemContext;
    };
    const projects = join(sb.home, ".claude", "projects");
    mkdirSync(projects, { recursive: true, mode: 0o700 });
    const git = tree(join(sb.tmp, "git"), [".GIT/HEAD", "f.txt"]);
    const bare = tree(join(sb.tmp, "bare"), ["mirror/HEAD", "mirror/objects/"]);
    const keys = tree(join(sb.tmp, "keys"), ["pkg/server.pem"]);
    const kept = tree(join(projects, "-x"), ["memory/notes.md"]);
    for (const value of [undefined, null, "", "ALLOW", "Ignore", "skip ", 1]) {
      const said = JSON.stringify(value) ?? "omitted";
      expect(await verifyPathItem(git, recorded(git), without("checkoutNames", value)), said).toEqual({ ok: false, reason: "checkout_inside" });
      expect(await verifyPathItem(bare, recorded(bare), without("checkoutNames", value)), said).toEqual({ ok: false, reason: "checkout_inside" });
      expect(await verifyPathItem(keys, recorded(keys), without("credentialNames", value)), said).toEqual({ ok: false, reason: "holds_credentials" });
      expect(await verifyPathItem(kept, recorded(kept), without("keptInside", value, { setAsideFolder: projects })), said).toEqual({ ok: false, reason: "protected" });
    }
    // The allowing values, for the record.
    expect(await verifyPathItem(git, recorded(git), context({ checkoutNames: "allow" }))).toMatchObject({ ok: true });
    expect(await verifyPathItem(bare, recorded(bare), context({ checkoutNames: "allow" }))).toMatchObject({ ok: true });
    expect(await verifyPathItem(keys, recorded(keys), context({ credentialNames: "allow" }))).toMatchObject({ ok: true });
    expect(await verifyPathItem(kept, recorded(kept), context({ keptInside: "ignore", setAsideFolder: projects }))).toMatchObject({ ok: true });
    // `own_git_file` allows one name only: a regular `.git` file directly in the item, never a folder, a deeper one, or a bare shape.
    const own = tree(join(sb.tmp, "own"), [".git", "f.txt"]);
    const deeper = tree(join(sb.tmp, "deeper"), [".git", "lib/.git", "f.txt"]);
    expect(await verifyPathItem(own, recorded(own), context({ checkoutNames: "own_git_file" }))).toMatchObject({ ok: true });
    expect(await verifyPathItem(deeper, recorded(deeper), context({ checkoutNames: "own_git_file" }))).toEqual({ ok: false, reason: "checkout_inside" });
    expect(await verifyPathItem(git, recorded(git), context({ checkoutNames: "own_git_file" }))).toEqual({ ok: false, reason: "checkout_inside" });
    expect(await verifyPathItem(bare, recorded(bare), context({ checkoutNames: "own_git_file" }))).toEqual({ ok: false, reason: "checkout_inside" });
    for (const value of [undefined, null, "", "own_git_file ", 1]) {
      expect(await verifyPathItem(own, recorded(own), without("checkoutNames", value)), JSON.stringify(value) ?? "omitted").toEqual({ ok: false, reason: "checkout_inside" });
    }
  });

  it("refuses an item with a protected path inside only when the walk refuses kept paths inside", async () => {
    const projects = join(sb.home, ".claude", "projects");
    mkdirSync(projects, { recursive: true, mode: 0o700 });
    const path = tree(join(projects, "-x"), ["memory/notes.md", "a.jsonl"]);
    expect(await verifyPathItem(path, recorded(path), context({ setAsideFolder: projects }))).toMatchObject({ ok: true });
    expect(await verifyPathItem(path, recorded(path), context({ setAsideFolder: projects, keptInside: "refuse" }))).toEqual({ ok: false, reason: "protected" });
    const plain = tree(join(projects, "-y"), ["notes/a.md", "a.jsonl"]);
    expect(await verifyPathItem(plain, recorded(plain), context({ setAsideFolder: projects, keptInside: "refuse" }))).toMatchObject({ ok: true });
  });
});

describe("protectedInside", () => {
  const facts = (overrides: Partial<PathItemContext> = {}) => ({
    platform: (process.platform === "linux" ? "linux" : "darwin") as "linux" | "darwin",
    home: sb.home,
    seorakDir: sb.seorak,
    registeredCheckouts: [] as string[],
    privacyGuard: createPrivacyGuard({ platform: process.platform, home: sb.home }),
    checkoutNames: "refuse" as "refuse" | "allow" | "own_git_file",
    ...overrides,
  });

  it("lets a .git name pass only where checkout names are allowed, and never a registered checkout", () => {
    const git = join(sb.tmp, "wt", ".git", "HEAD");
    expect(protectedInside(git, facts())).toBe(true);
    expect(protectedInside(git, facts({ checkoutNames: "allow" }))).toBe(false);
    expect(protectedInside(join(sb.tmp, "wt", "vendor", "lib", ".git"), facts({ checkoutNames: "allow" }))).toBe(false);
    const registered = join(sb.tmp, "wt", "inner");
    for (const checkoutNames of ["refuse", "allow"] as const) {
      expect(protectedInside(registered, facts({ checkoutNames, registeredCheckouts: [registered] })), checkoutNames).toBe(true);
      expect(protectedInside(join(sb.tmp, "wt"), facts({ checkoutNames, registeredCheckouts: [registered] })), checkoutNames).toBe(true);
      expect(protectedInside(join(registered, ".git"), facts({ checkoutNames, registeredCheckouts: [registered] })), checkoutNames).toBe(checkoutNames === "refuse");
    }
    expect(protectedInside(join(sb.tmp, "wt", "x"), facts({ checkoutNames: "allow", registeredCheckouts: [registered] }))).toBe(false);
    // The row walk's own value drops it too; omitted or any other value keeps it.
    expect(protectedInside(git, facts({ checkoutNames: "own_git_file" }))).toBe(false);
    for (const value of [undefined, null, "", "ALLOW", "own_git_file ", 1]) {
      const unknownValue = { ...facts(), checkoutNames: value } as unknown as ReturnType<typeof facts>;
      if (value === undefined) delete (unknownValue as Record<string, unknown>).checkoutNames;
      expect(protectedInside(git, unknownValue), JSON.stringify(value) ?? "omitted").toBe(true);
    }
  });

  it("keeps every other protection whatever checkout names allow: the store, credential homes, and app-managed data", () => {
    for (const checkoutNames of ["refuse", "allow"] as const) {
      expect(protectedInside(join(sb.seorak, "x"), facts({ checkoutNames }))).toBe(true);
      expect(protectedInside(join(sb.home, ".ssh", "config"), facts({ checkoutNames }))).toBe(true);
      expect(protectedInside(join(sb.home, ".claude", "projects", "-x", "memory"), facts({ checkoutNames }))).toBe(true);
      expect(protectedInside(join(sb.home, ".claude", "projects", "-x", "a.jsonl"), facts({ checkoutNames }))).toBe(false);
    }
  });
});

describe("verifyMember", () => {
  const context = (overrides: Partial<VerifyContext> = {}): VerifyContext => ({
    root: sb.tmp,
    pattern: "live-git-*",
    configuredRoots: [sb.tmp],
    uid,
    platform: process.platform === "linux" ? "linux" : "darwin",
    home: sb.home,
    seorakDir: sb.seorak,
    registeredCheckouts: [],
    privacyGuard: createPrivacyGuard({ platform: process.platform, home: sb.home }),
    snapshot: { takenAtMs: 0, processes: [], cwd: new Map(), text: new Map(), open: new Map() },
    nowMs: Date.now() + 3 * 24 * 60 * 60_000,
    quietMs: 2 * 24 * 60 * 60_000,
    walk: { entriesMax: 100, wallMs: 5_000 },
    credentialNames: "skip",
    checkoutNames: "refuse",
    keptInside: "ignore",
    keep: { paths: [] },
    owner: () => null,
    clock: () => 0,
    ...overrides,
  });
  const member = (path: string) => {
    const stats = lstatSync(path);
    return { path, inode: stats.ino, device: stats.dev, bornAt: null, lastActivityAt: null, privateBytes: null, measuredAt: null };
  };

  it("passes an old, idle member of this user's and gives its size", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    const result = verifyMember(member(path), context());
    expect(result).toMatchObject({ ok: true, ino: lstatSync(path).ino, dev: lstatSync(path).dev });
    expect(result.ok && result.bytes).toBeGreaterThanOrEqual(5_000);
  });

  it("refuses a root others may write unless it is sticky, and a root neither this user nor root owns", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    const outside = { ok: false, reason: "outside_roots" };
    const at = (mode: number) => {
      chmodSync(sb.tmp, mode);
      return verifyMember(member(path), context());
    };
    expect(at(0o777)).toEqual(outside);
    expect(at(0o770)).toEqual(outside);
    expect(at(0o702)).toEqual(outside);
    expect(at(0o1777).ok).toBe(true);
    expect(at(0o700).ok).toBe(true);
    // Owners the sandbox cannot make for real, reported through the reads.
    const folderType = lstatSync(sb.tmp).mode & ~0o7777;
    const as = (change: { uid: number; mode: number }) =>
      verifyMember(
        member(path),
        context({ io: wrapped({ onLstat: (at, stats) => (at === sb.tmp ? reported(stats, { ...change, mode: folderType | change.mode }) : undefined) }) }),
      );
    expect(as({ uid: 0, mode: 0o1777 }).ok).toBe(true);
    expect(as({ uid: 0, mode: 0o755 }).ok).toBe(true);
    expect(as({ uid: 0, mode: 0o777 })).toEqual(outside);
    expect(as({ uid: 0, mode: 0o775 })).toEqual(outside);
    expect(as({ uid: uid + 1, mode: 0o700 })).toEqual(outside);
    expect(as({ uid: uid + 1, mode: 0o1777 })).toEqual(outside);
  });

  it("refuses a member another user owns", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    // The root reported as the other user's own, so only the member's owner is wrong.
    const io = wrapped({ onLstat: (at, stats) => (at === sb.tmp ? reported(stats, { uid: uid + 1 }) : undefined) });
    expect(verifyMember(member(path), context({ uid: uid + 1, io }))).toEqual({ ok: false, reason: "not_owned" });
  });

  it("refuses a member the keep list keeps, holds, or cannot vouch for", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    // As readKeepList holds them: each path folded by matchKey, on every platform.
    const keep = (...paths: string[]) => ({ paths: paths.map((kept) => matchKey(kept)) });
    expect(verifyMember(member(path), context({ keep: keep(path) }))).toEqual({ ok: false, reason: "protected" });
    expect(verifyMember(member(path), context({ keep: keep(join(path, "f.txt")) }))).toEqual({ ok: false, reason: "protected" });
    expect(verifyMember(member(path), context({ keep: null }))).toEqual({ ok: false, reason: "in_use_unknown" });
    expect(verifyMember(member(path), context({ keep: keep(join(sb.tmp, "live-git-b")) }))).toMatchObject({ ok: true });
  });

  it("refuses a member a live session owns, or whose owner cannot be ruled out, asking about the member itself", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    const asked: string[] = [];
    const owner = (answer: "owner_live" | "in_use_unknown" | null) => (at: string) => {
      asked.push(at);
      return answer;
    };
    expect(verifyMember(member(path), context({ owner: owner("owner_live") }))).toEqual({ ok: false, reason: "owner_live" });
    expect(verifyMember(member(path), context({ owner: owner("in_use_unknown") }))).toEqual({ ok: false, reason: "in_use_unknown" });
    expect(asked).toEqual([path, path]);
  });

  it("refuses a member when a walk option is omitted or holds anything but its one allowing value", () => {
    const without = (key: "checkoutNames" | "keptInside" | "credentialNames", value: unknown, overrides: Partial<VerifyContext> = {}) => {
      const full: Record<string, unknown> = { ...context(overrides) };
      if (value === undefined) delete full[key];
      else full[key] = value;
      expect(key in full).toBe(value !== undefined);
      return full as unknown as VerifyContext;
    };
    const git = tree(join(sb.tmp, "live-git-a"), [".GIT/HEAD", "f.txt"]);
    const bare = tree(join(sb.tmp, "live-git-b"), ["m/HEAD", "m/objects/x"]);
    const keys = tree(join(sb.tmp, "live-git-c"), ["pkg/server.pem"]);
    // A link inside the member that leads into ~/Documents is a path the privacy guard keeps; the member itself is not.
    // The guard keeps the folders macOS puts behind a privacy prompt, and on Linux it keeps nothing, so the darwin
    // guard is given here on every platform: what is tested is keptInside, not the guard's platform.
    const holder = tree(join(sb.tmp, "live-git-d"), ["f.txt"]);
    symlinkSync(join(sb.home, "Documents"), join(holder, "docs"));
    const darwinGuard = createPrivacyGuard({ platform: "darwin", home: sb.home });
    for (const value of [undefined, null, "", "ALLOW", "Ignore", "skip ", 1]) {
      const said = JSON.stringify(value) ?? "omitted";
      expect(verifyMember(member(git), without("checkoutNames", value)), said).toEqual({ ok: false, reason: "checkout_inside" });
      expect(verifyMember(member(bare), without("checkoutNames", value)), said).toEqual({ ok: false, reason: "checkout_inside" });
      expect(verifyMember(member(keys), without("credentialNames", value)), said).toEqual({ ok: false, reason: "holds_credentials" });
      expect(verifyMember(member(holder), without("keptInside", value, { privacyGuard: darwinGuard })), said).toEqual({ ok: false, reason: "protected" });
    }
    expect(verifyMember(member(holder), context({ keptInside: "ignore", privacyGuard: darwinGuard }))).toMatchObject({ ok: true });
    expect(verifyMember(member(git), context({ checkoutNames: "allow" }))).toMatchObject({ ok: true });
    expect(verifyMember(member(keys), context({ credentialNames: "allow" }))).toMatchObject({ ok: true });
  });

  it("lets a credential name through only when the item's kind allows it", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["pkg/server.pem"]);
    expect(verifyMember(member(path), context())).toEqual({ ok: false, reason: "holds_credentials" });
    expect(verifyMember(member(path), context({ credentialNames: "allow" }))).toMatchObject({ ok: true });
  });

  it("refuses unless the quiet window is met: with the window or the clock omitted, or either not a number", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    const without = (key: "quietMs" | "nowMs") => {
      const full: Record<string, unknown> = { ...context() };
      delete full[key];
      expect(key in full).toBe(false);
      return full as unknown as VerifyContext;
    };
    // Three days old against a two-day window: met.
    expect(verifyMember(member(path), context())).toMatchObject({ ok: true });
    expect(verifyMember(member(path), without("quietMs"))).toEqual({ ok: false, reason: "recently_active" });
    expect(verifyMember(member(path), without("nowMs"))).toEqual({ ok: false, reason: "recently_active" });
    expect(verifyMember(member(path), context({ quietMs: undefined as unknown as number }))).toEqual({ ok: false, reason: "recently_active" });
    expect(verifyMember(member(path), context({ nowMs: Number.NaN }))).toEqual({ ok: false, reason: "recently_active" });
    expect(verifyMember(member(path), context({ quietMs: Number.NaN }))).toEqual({ ok: false, reason: "recently_active" });
    // No window at all is the one value that measures nothing.
    expect(verifyMember(member(path), context({ quietMs: null }))).toMatchObject({ ok: true });
  });

  it("measures nothing against a quiet window when the kind has none", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    const nowMs = lstatSync(path).ctimeMs;
    expect(verifyMember(member(path), context({ nowMs }))).toEqual({ ok: false, reason: "recently_active" });
    expect(verifyMember(member(path), context({ nowMs, quietMs: null }))).toMatchObject({ ok: true });
  });

  it("refuses a member whose ledger has no device", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    expect(verifyMember({ ...member(path), device: null }, context())).toEqual({ ok: false, reason: "mount_point" });
  });

  it("refuses a checkout inside, whatever the case of its name", () => {
    for (const [n, name] of [".git", ".GIT", ".Git"].entries()) {
      const path = tree(join(sb.tmp, `live-git-${n}`), [`work/${name}/HEAD`]);
      expect(verifyMember(member(path), context())).toEqual({ ok: false, reason: "checkout_inside" });
    }
  });

  it("refuses a member that is, or holds, a folder others may write", () => {
    const top = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    chmodSync(top, 0o777);
    expect(verifyMember(member(top), context())).toEqual({ ok: false, reason: "writable_by_others" });
    for (const [n, mode] of [0o770, 0o702].entries()) {
      const path = tree(join(sb.tmp, `live-git-in${n}`), ["shared/f.txt"]);
      chmodSync(join(path, "shared"), mode);
      expect(verifyMember(member(path), context())).toEqual({ ok: false, reason: "writable_by_others" });
    }
    // A file others may write is not a folder anyone can swap entries in, inside a member or as one.
    const file = tree(join(sb.tmp, "live-git-file"), ["open.txt"]);
    chmodSync(join(file, "open.txt"), 0o666);
    expect(verifyMember(member(file), context())).toMatchObject({ ok: true });
    const lone = join(sb.tmp, "live-git-lone");
    writeFileSync(lone, "x");
    chmodSync(lone, 0o666);
    expect(verifyMember(member(lone), context())).toMatchObject({ ok: true });
  });

  it("refuses a member holding a folder another user owns", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["theirs/f.txt"]);
    const theirs = join(path, "theirs");
    const io = wrapped({ onLstat: (at, stats) => (at === theirs ? reported(stats, { uid: uid + 1 }) : undefined) });
    expect(verifyMember(member(path), context({ io }))).toEqual({ ok: false, reason: "not_owned" });
  });

  it("refuses a member holding an entry on another device", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["mnt/f.txt"]);
    const mount = join(path, "mnt");
    const io = wrapped({ onLstat: (at, stats) => (at === mount ? reported(stats, { dev: stats.dev + 1 }) : undefined) });
    expect(verifyMember(member(path), context({ io }))).toEqual({ ok: false, reason: "mount_point" });
  });

  it("measures quiet on the later of mtime and ctime, for the member itself", () => {
    // Content just written with its mtime set back, as `cp -p`, `tar x`, and `rsync -a` leave it.
    const path = join(sb.tmp, "live-git-file");
    writeFileSync(path, "x".repeat(5_000));
    const old = new Date(Date.now() - 3 * 24 * 60 * 60_000);
    utimesSync(path, old, old);
    const quietMs = 2 * 24 * 60 * 60_000;
    const changed = lstatSync(path).ctimeMs;
    expect(verifyMember(member(path), context({ nowMs: changed + quietMs - 1, quietMs }))).toEqual({ ok: false, reason: "recently_active" });
    expect(verifyMember(member(path), context({ nowMs: changed + quietMs, quietMs }))).toMatchObject({ ok: true });
  });

  it("measures quiet on the later of mtime and ctime, for every entry inside", async () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["x/y/z.txt"]);
    const old = new Date(Date.now() - 3 * 24 * 60 * 60_000);
    for (const entry of ["x/y/z.txt", "x/y", "x", "."]) utimesSync(join(path, entry), old, old);
    await new Promise((done) => setTimeout(done, 20));
    // Only the deepest file's ctime moves, later than every folder's.
    utimesSync(join(path, "x/y/z.txt"), old, old);
    const deep = lstatSync(join(path, "x/y/z.txt")).ctimeMs;
    expect(lstatSync(path).ctimeMs).toBeLessThan(deep);
    const quietMs = 2 * 24 * 60 * 60_000;
    expect(verifyMember(member(path), context({ nowMs: deep + quietMs - 1, quietMs }))).toEqual({ ok: false, reason: "recently_active" });
    expect(verifyMember(member(path), context({ nowMs: deep + quietMs, quietMs }))).toMatchObject({ ok: true });
  });

  it("measures the member's own time, not only what it holds", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["f.txt"]);
    const nowMs = Date.now() + 3 * 24 * 60 * 60_000;
    utimesSync(join(path, "f.txt"), new Date(Date.now() - 1_000), new Date(Date.now() - 1_000));
    utimesSync(path, new Date(nowMs - 60_000), new Date(nowMs - 60_000));
    expect(verifyMember(member(path), context({ nowMs }))).toEqual({ ok: false, reason: "recently_active" });
  });

  it("counts a file with several links once, wherever the others are", () => {
    const size = (path: string) => {
      const result = verifyMember(member(path), context());
      if (!result.ok) throw new Error(result.reason);
      return result.bytes;
    };
    const single = tree(join(sb.tmp, "live-git-a"), ["big.bin"]);
    writeFileSync(join(single, "big.bin"), Buffer.alloc(1024 * 1024, 1));
    const twice = tree(join(sb.tmp, "live-git-b"), ["big.bin"]);
    writeFileSync(join(twice, "big.bin"), Buffer.alloc(1024 * 1024, 1));
    linkSync(join(twice, "big.bin"), join(twice, "again.bin"));
    expect(size(twice)).toBe(size(single));
    expect(size(single)).toBeGreaterThanOrEqual(1024 * 1024);

    // Linked from outside the member, it still counts against the bound.
    const outside = join(sb.root, "outside.bin");
    writeFileSync(outside, Buffer.alloc(1024 * 1024, 1));
    const linked = tree(join(sb.tmp, "live-git-c"), []);
    linkSync(outside, join(linked, "in.bin"));
    expect(size(linked)).toBeGreaterThanOrEqual(1024 * 1024);
    // A member that is itself such a file.
    const lone = join(sb.tmp, "live-git-lone");
    linkSync(outside, lone);
    expect(size(lone)).toBeGreaterThanOrEqual(1024 * 1024);
  });

  it("walks exactly its entry bound below the member, and leaves one holding more as too large", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["a.txt", "b.txt", "c/"]);
    expect(verifyMember(member(path), context({ walk: { entriesMax: 3, wallMs: 5_000 } }))).toMatchObject({ ok: true });
    expect(verifyMember(member(path), context({ walk: { entriesMax: 2, wallMs: 5_000 } }))).toEqual({
      ok: false,
      reason: "too_large",
    });
  });

  it("leaves a member whose walk runs past its time as incomplete, not as too large", () => {
    const path = tree(join(sb.tmp, "live-git-a"), ["a.txt", "b.txt", "c/"]);
    let ms = 0;
    const clock = () => (ms += 2_000);
    expect(verifyMember(member(path), context({ clock, walk: { entriesMax: 3, wallMs: 5_000 } }))).toEqual({ ok: false, reason: "walk_incomplete" });
    ms = 0;
    expect(verifyMember(member(path), context({ clock, walk: { entriesMax: 3, wallMs: 60_000 } }))).toMatchObject({ ok: true });
    // Past both bounds at once, the count is what is told: a longer wait would not have finished it.
    ms = 0;
    expect(verifyMember(member(path), context({ clock, walk: { entriesMax: 2, wallMs: 5_000 } }))).toEqual({ ok: false, reason: "too_large" });
  });

  describe("a bare repository inside", () => {
    const bare = (name: string, files: string[], platform: "darwin" | "linux" = "linux") =>
      verifyMember(member(tree(join(sb.tmp, name), files)), context({ platform }));
    const refused = { ok: false, reason: "checkout_inside" };

    it("refuses a member holding a folder shaped like a bare repository, at any depth", () => {
      expect(bare("live-git-a", ["keep/mirror/HEAD", "keep/mirror/objects/", "f.txt"])).toEqual(refused);
      expect(bare("live-git-b", ["mirror/HEAD", "mirror/objects/pack/x.pack", "mirror/refs/", "mirror/config"])).toEqual(refused);
    });

    it("refuses a member that is itself shaped like one", () => {
      expect(bare("live-git-a", ["HEAD", "objects/"])).toEqual(refused);
    });

    it("counts a HEAD or an objects that is a link, as old repositories and alternates have them", () => {
      const path = tree(join(sb.tmp, "live-git-a"), ["mirror/", "refs/heads/main", "store/"]);
      symlinkSync("refs/heads/main", join(path, "mirror", "HEAD"));
      symlinkSync(join(path, "store"), join(path, "mirror", "objects"));
      expect(verifyMember(member(path), context())).toEqual(refused);
    });

    it("passes a folder that only has the names: a HEAD that is a folder, an objects that is a file, or one without the other", () => {
      expect(bare("live-git-a", ["x/HEAD/", "x/objects/"])).toMatchObject({ ok: true });
      expect(bare("live-git-b", ["x/HEAD", "x/objects"])).toMatchObject({ ok: true });
      expect(bare("live-git-c", ["x/HEAD", "y/objects/"])).toMatchObject({ ok: true });
    });

    it("matches the names in any case on darwin, and only as git writes them elsewhere", () => {
      expect(bare("live-git-a", ["x/head", "x/Objects/"], "darwin")).toEqual(refused);
      expect(bare("live-git-b", ["x/head", "x/Objects/"], "linux")).toMatchObject({ ok: true });
      expect(bare("live-git-c", ["x/Head", "x/objects/"], "linux")).toMatchObject({ ok: true });
    });
  });
});
