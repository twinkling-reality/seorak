/*
 * readRegularFile never throws, even when closing its descriptor fails, and
 * follows only a link this user owns to a file this user owns. The close is
 * staged to fail, and another user's ownership is staged on what lstat or
 * fstat answers, by replacing them for this file's imports. Every file read is
 * real, in a temp folder this file removes.
 */
import { chmodSync, constants, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readRegularFile } from "../src/actions/regular-file.ts";

const staged = vi.hoisted(() => ({
  failClose: false,
  closes: 0,
  /** Paths whose lstat answers another user's uid. */
  foreignLinks: new Set<string>(),
  /** Paths whose opened descriptor's fstat answers another user's uid. */
  foreignFiles: new Set<string>(),
  opened: new Map<number, string>(),
  /** Every open's path and flags, in order. */
  opens: [] as Array<{ path: string; flags: number }>,
  chmods: 0,
  fchmods: 0,
  failFchmod: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const foreign = (stats: Stats): Stats => Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as Stats, stats, { uid: stats.uid + 1 });
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const descriptor = actual.openSync(...args);
      staged.opened.set(descriptor, String(args[0]));
      staged.opens.push({ path: String(args[0]), flags: Number(args[1]) });
      return descriptor;
    },
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      const stats = actual.lstatSync(...args) as Stats;
      return staged.foreignLinks.has(String(args[0])) ? foreign(stats) : stats;
    },
    fstatSync: (...args: Parameters<typeof actual.fstatSync>) => {
      const stats = actual.fstatSync(...args) as Stats;
      return staged.foreignFiles.has(staged.opened.get(args[0]) ?? "") ? foreign(stats) : stats;
    },
    chmodSync: (...args: Parameters<typeof actual.chmodSync>) => {
      staged.chmods += 1;
      actual.chmodSync(...args);
    },
    fchmodSync: (...args: Parameters<typeof actual.fchmodSync>) => {
      staged.fchmods += 1;
      if (staged.failFchmod) throw Object.assign(new Error("EPERM: operation not permitted, fchmod"), { code: "EPERM" });
      actual.fchmodSync(...args);
    },
    closeSync: (descriptor: number) => {
      actual.closeSync(descriptor);
      staged.opened.delete(descriptor);
      if (!staged.failClose) return;
      staged.closes += 1;
      throw Object.assign(new Error("EIO: i/o error, close"), { code: "EIO" });
    },
  };
});

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "seorak-runner-regular-"));
});
afterEach(() => {
  staged.failClose = false;
  staged.foreignLinks.clear();
  staged.foreignFiles.clear();
  staged.chmods = 0;
  staged.fchmods = 0;
  staged.failFchmod = false;
  staged.opens = [];
  rmSync(folder, { recursive: true, force: true });
});

describe("readRegularFile", () => {
  it("still answers when the close fails", () => {
    const path = join(folder, "state.json");
    writeFileSync(path, "{}");
    staged.failClose = true;
    expect(readRegularFile(path, 4_096)).toMatchObject({ kind: "file", text: "{}" });
    expect(readRegularFile(folder, 4_096)).toMatchObject({ kind: "other" });
    expect(staged.closes).toBe(2);
  });
});

describe("readRegularFile's open", () => {
  it("never makes a terminal its controlling one, never follows a link, and never blocks, on the runner's and inbox's default read", () => {
    const path = join(folder, "state.json");
    writeFileSync(path, "{}");
    readRegularFile(path, 4_096);
    const [open] = staged.opens;
    expect(open!.path).toBe(path);
    for (const flag of [constants.O_NOCTTY, constants.O_NOFOLLOW, constants.O_NONBLOCK]) expect(open!.flags & flag).toBe(flag);
  });

  it("opens a followed link without O_NOFOLLOW, and still with O_NOCTTY and O_NONBLOCK", () => {
    const target = join(folder, "target");
    writeFileSync(target, "abc");
    symlinkSync(target, join(folder, "salt"));
    readRegularFile(join(folder, "salt"), 4_096, { followOwnLink: true });
    const [open] = staged.opens;
    expect(open!.flags & constants.O_NOFOLLOW).toBe(0);
    for (const flag of [constants.O_NOCTTY, constants.O_NONBLOCK]) expect(open!.flags & flag).toBe(flag);
  });
});

describe("readRegularFile with followOwnLink", () => {
  const linkTo = (target: string) => {
    const link = join(folder, "salt");
    symlinkSync(target, link);
    return link;
  };

  it("reads through a link this user owns to a regular file this user owns, and never without the option", () => {
    const target = join(folder, "target");
    writeFileSync(target, "abc");
    const link = linkTo(target);
    expect(readRegularFile(link, 4_096, { followOwnLink: true })).toMatchObject({ kind: "file", text: "abc", stats: { ino: lstatSync(target).ino } });
    expect(readRegularFile(link, 4_096)).toMatchObject({ kind: "other", reason: "not_regular" });
  });

  it("refuses a link another user owns, without opening what it names", () => {
    const target = join(folder, "target");
    writeFileSync(target, "abc");
    const link = linkTo(target);
    staged.foreignLinks.add(link);
    expect(readRegularFile(link, 4_096, { followOwnLink: true })).toMatchObject({ kind: "other", reason: "not_ours" });
  });

  it("refuses a file another user owns, as fstat on the opened descriptor answers, so a swap after the link's lstat is caught", () => {
    const target = join(folder, "target");
    writeFileSync(target, "abc");
    const link = linkTo(target);
    staged.foreignFiles.add(link);
    expect(readRegularFile(link, 4_096, { followOwnLink: true })).toMatchObject({ kind: "other", reason: "not_ours" });
  });

  it("keeps the byte bound through a link", () => {
    const target = join(folder, "target");
    writeFileSync(target, "a".repeat(9));
    const link = linkTo(target);
    expect(readRegularFile(link, 8, { followOwnLink: true })).toMatchObject({ kind: "other", reason: "too_large" });
    expect(readRegularFile(link, 9, { followOwnLink: true })).toMatchObject({ kind: "file", text: "a".repeat(9) });
  });

  it("answers a link loop as not a regular file, opening nothing", () => {
    const loop = join(folder, "loop");
    symlinkSync(loop, loop);
    const there = join(folder, "there");
    symlinkSync(join(folder, "back"), there);
    symlinkSync(there, join(folder, "back"));
    expect(readRegularFile(loop, 8, { followOwnLink: true })).toMatchObject({ kind: "other", reason: "not_regular" });
    expect(readRegularFile(there, 8, { followOwnLink: true })).toMatchObject({ kind: "other", reason: "not_regular" });
    expect(staged.opens).toEqual([]);
  });

  it("answers a link to a folder as not a regular file, and a dangling link as absent", () => {
    const inner = join(folder, "inner");
    mkdirSync(inner);
    expect(readRegularFile(linkTo(inner), 8, { followOwnLink: true })).toMatchObject({ kind: "other", reason: "not_regular" });
    const dangling = join(folder, "dangling");
    symlinkSync(join(folder, "nowhere"), dangling);
    expect(readRegularFile(dangling, 8, { followOwnLink: true })).toEqual({ kind: "absent" });
  });

  it("never opens a device behind a link, or a FIFO or a folder in the path's own place", async () => {
    const { execFileSync } = await import("node:child_process");
    expect(readRegularFile(linkTo("/dev/null"), 8, { followOwnLink: true })).toMatchObject({ kind: "other", reason: "not_regular" });
    const fifo = join(folder, "fifo");
    execFileSync("/usr/bin/mkfifo", [fifo]);
    expect(readRegularFile(fifo, 8, { followOwnLink: true })).toMatchObject({ kind: "other", reason: "not_regular" });
    const inner = join(folder, "inner");
    mkdirSync(inner);
    expect(readRegularFile(inner, 8, { followOwnLink: true })).toMatchObject({ kind: "other", reason: "not_regular" });
    expect(staged.opens).toEqual([]);
  });

  it("answers a link to a FIFO at once, never waiting for a writer", async () => {
    const { execFileSync, spawnSync } = await import("node:child_process");
    const fifo = join(folder, "fifo");
    execFileSync("/usr/bin/mkfifo", [fifo]);
    const link = linkTo(fifo);
    // In a child, so a read that blocks is ended by the timeout instead of hanging this worker.
    const module = new URL("../src/actions/regular-file.ts", import.meta.url).href;
    const script = `const { readRegularFile } = await import(${JSON.stringify(module)}); const read = readRegularFile(${JSON.stringify(link)}, 4096, { followOwnLink: true }); console.log(read.kind, read.reason);`;
    const child = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(child.signal).toBeNull();
    expect(child.stdout.trim()).toBe("other not_regular");
  });
});

describe("readRegularFile with ownerOnly", () => {
  const mode = (path: string) => statSync(path).mode & 0o777;

  it("narrows a regular file this user owns through the descriptor it read, never by path, oversized or not", () => {
    const small = join(folder, "small");
    writeFileSync(small, "abc");
    chmodSync(small, 0o644);
    const large = join(folder, "large");
    writeFileSync(large, "a".repeat(9));
    chmodSync(large, 0o640);
    staged.chmods = 0;
    expect(readRegularFile(small, 8, { ownerOnly: true })).toMatchObject({ kind: "file", text: "abc" });
    expect(readRegularFile(large, 8, { ownerOnly: true })).toMatchObject({ kind: "other", reason: "too_large" });
    expect([mode(small), mode(large)]).toEqual([0o600, 0o600]);
    expect(staged.chmods).toBe(0);
    expect(staged.fchmods).toBe(2);
    // Already owner-only: nothing to change.
    readRegularFile(small, 8, { ownerOnly: true });
    expect(staged.fchmods).toBe(2);
  });

  it("narrows a file only others may read, 0604, to 0600 too", () => {
    const path = join(folder, "others");
    writeFileSync(path, "abc");
    chmodSync(path, 0o604);
    expect(readRegularFile(path, 8, { ownerOnly: true })).toMatchObject({ kind: "file", text: "abc" });
    expect(mode(path)).toBe(0o600);
  });

  it("never tells the caller of a narrowing that failed, and still reads the file", () => {
    const path = join(folder, "stuck");
    writeFileSync(path, "abc");
    chmodSync(path, 0o644);
    staged.failFchmod = true;
    let told = 0;
    expect(readRegularFile(path, 8, { ownerOnly: true, onNarrow: () => (told += 1) })).toMatchObject({ kind: "file", text: "abc" });
    expect([staged.fchmods, told, mode(path)]).toEqual([1, 0, 0o644]);
  });

  it("narrows a followed link's target through the descriptor it read, and tells the caller", () => {
    const target = join(folder, "target");
    writeFileSync(target, "abc");
    chmodSync(target, 0o644);
    symlinkSync(target, join(folder, "link"));
    staged.chmods = 0;
    let told = 0;
    const read = readRegularFile(join(folder, "link"), 8, { followOwnLink: true, ownerOnly: true, onNarrow: () => (told += 1) });
    expect(read).toMatchObject({ kind: "file", text: "abc" });
    expect(mode(target)).toBe(0o600);
    expect(lstatSync(join(folder, "link")).isSymbolicLink()).toBe(true);
    expect([staged.chmods, staged.fchmods, told]).toEqual([0, 1, 1]);
    // Already owner-only: nothing to change, nothing to tell.
    readRegularFile(join(folder, "link"), 8, { followOwnLink: true, ownerOnly: true, onNarrow: () => (told += 1) });
    expect([staged.fchmods, told]).toEqual([1, 1]);
  });

  it("still reads the file when the caller's hook throws", () => {
    const path = join(folder, "loose");
    writeFileSync(path, "abc");
    chmodSync(path, 0o644);
    const read = readRegularFile(path, 8, {
      ownerOnly: true,
      onNarrow: () => {
        throw new Error("EMFILE: too many open files, write");
      },
    });
    expect(read).toMatchObject({ kind: "file", text: "abc" });
    expect(mode(path)).toBe(0o600);
  });

  it("never narrows another user's file, or anything without the option", () => {
    const target = join(folder, "target");
    writeFileSync(target, "abc");
    chmodSync(target, 0o644);
    staged.foreignFiles.add(target);
    readRegularFile(target, 8, { ownerOnly: true });
    expect(mode(target)).toBe(0o644);
    staged.foreignFiles.clear();
    readRegularFile(target, 8);
    expect(mode(target)).toBe(0o644);
    expect(staged.fchmods).toBe(0);
  });
});
