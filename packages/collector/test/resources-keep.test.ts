/*
 * The developer's keep list (ADR 011 decision 4, `keep_list`): `keep.json` in
 * the Seorak folder, read and never written. A missing file keeps nothing; a
 * file that cannot be read or parsed is unknown, never empty. Runs in a fresh
 * temp dir this file removes.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { KEEP_FILE, KEEP_MAX_BYTES, isKept, readKeepList } from "../src/resources/keep.ts";

let dir = "";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "seorak-resources-keep-")));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (value: unknown) => writeFileSync(join(dir, KEEP_FILE), typeof value === "string" ? value : JSON.stringify(value));

describe("reading keep.json", () => {
  test("lives in the Seorak folder as keep.json", () => {
    expect(KEEP_FILE).toBe("keep.json");
  });

  test("a missing file keeps nothing", () => {
    const list = readKeepList(dir, "linux");
    expect(list).not.toBeNull();
    expect(isKept(list!, ["/a/b"], "linux")).toBe(false);
  });

  test("keeps each absolute path, everything under it, and anything that holds it", () => {
    write({ version: 1, paths: ["/work/keep-me", "/data/big/"] });
    const list = readKeepList(dir, "linux")!;
    expect(isKept(list, ["/work/keep-me"], "linux")).toBe(true);
    expect(isKept(list, ["/work/keep-me/node_modules"], "linux")).toBe(true);
    expect(isKept(list, ["/data/big"], "linux")).toBe(true);
    // A row that holds a kept path would remove it.
    expect(isKept(list, ["/work"], "linux")).toBe(true);
    expect(isKept(list, ["/work/keep-me-too"], "linux")).toBe(false);
    expect(isKept(list, ["/work/other"], "linux")).toBe(false);
  });

  test("checks every spelling it is given, the written path and the real one", () => {
    write({ version: 1, paths: ["/real/place"] });
    const list = readKeepList(dir, "linux")!;
    expect(isKept(list, ["/link/place", "/real/place"], "linux")).toBe(true);
    expect(isKept(list, ["/link/place", null], "linux")).toBe(false);
  });

  test("compares paths case-folded and in NFC on every platform, whatever the volume does: folding only keeps more", () => {
    write({ version: 1, paths: ["/Users/Dev/Café"] });
    for (const platform of ["darwin", "linux"] as const) {
      const list = readKeepList(dir, platform)!;
      expect(isKept(list, ["/users/dev/caf\u00e9/x"], platform), platform).toBe(true);
      expect(isKept(list, ["/USERS/DEV/CAFE\u0301"], platform), platform).toBe(true);
      expect(isKept(list, ["/users/dev"], platform), platform).toBe(true);
      expect(isKept(list, ["/users/dev/cafe"], platform), platform).toBe(false);
    }
  });

  test("an empty list keeps nothing", () => {
    write({ version: 1, paths: [] });
    expect(isKept(readKeepList(dir, "linux")!, ["/a"], "linux")).toBe(false);
  });

  test("anything it cannot read or parse is unknown, never an empty list", () => {
    const malformed: unknown[] = [
      "{not json",
      "",
      [],
      null,
      { paths: ["/a"] },
      { version: 2, paths: ["/a"] },
      { version: "1", paths: ["/a"] },
      { version: 1 },
      { version: 1, paths: "/a" },
      { version: 1, paths: ["relative/path"] },
      { version: 1, paths: ["~/dev"] },
      { version: 1, paths: [""] },
      { version: 1, paths: [7] },
      { version: 1, paths: ["/a\u0000b"] },
      { version: 1, paths: ["/a"], extra: true },
      // A key that sorts after "version" too, so the count of keys is what refuses it.
      { version: 1, paths: ["/a"], zone: 1 },
    ];
    for (const value of malformed) {
      write(typeof value === "string" ? value : JSON.stringify(value));
      expect(readKeepList(dir, "linux"), JSON.stringify(value)).toBeNull();
    }
  });

  test("a file too large, a folder, or a symlink in its place is unknown", () => {
    write(`{"version":1,"paths":["/a"],"pad":"${"x".repeat(KEEP_MAX_BYTES)}"}`);
    expect(readKeepList(dir, "linux")).toBeNull();
    rmSync(join(dir, KEEP_FILE));
    mkdirSync(join(dir, KEEP_FILE));
    expect(readKeepList(dir, "linux")).toBeNull();
    rmSync(join(dir, KEEP_FILE), { recursive: true });
    writeFileSync(join(dir, "elsewhere.json"), JSON.stringify({ version: 1, paths: [] }));
    symlinkSync(join(dir, "elsewhere.json"), join(dir, KEEP_FILE));
    expect(readKeepList(dir, "linux")).toBeNull();
  });
});

describe("the U6b audit's findings", () => {
  test("6: a path written through a symlink also keeps the folder it names, when it resolves", () => {
    mkdirSync(join(dir, "real", "project"), { recursive: true });
    symlinkSync(join(dir, "real"), join(dir, "link"));
    write({ version: 1, paths: [join(dir, "link", "project"), "/nowhere/at/all"] });
    const resolve = (path: string) => realpathSync.native(path);
    const list = readKeepList(dir, "linux", resolve)!;
    expect(isKept(list, [join(dir, "real", "project", "node_modules")], "linux")).toBe(true);
    expect(isKept(list, [join(dir, "link", "project")], "linux")).toBe(true);
    // A path that does not resolve is kept as written, and nothing else.
    expect(isKept(list, ["/nowhere/at/all/x"], "linux")).toBe(true);
    // Without a resolver only the written spelling keeps.
    expect(isKept(readKeepList(dir, "linux")!, [join(dir, "real", "project")], "linux")).toBe(false);
    // A resolver that refuses (the privacy guard) or throws adds nothing and loses nothing.
    expect(isKept(readKeepList(dir, "linux", () => null)!, [join(dir, "link", "project")], "linux")).toBe(true);
    expect(
      readKeepList(dir, "linux", () => {
        throw new Error("refused");
      }),
    ).not.toBeNull();
  });

  test("10: a pipe named keep.json is unknown, and reading it never waits on a writer", () => {
    execFileSync("mkfifo", [join(dir, KEEP_FILE)]);
    const started = Date.now();
    expect(readKeepList(dir, "linux")).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("F10e: a pipe that holds a whole keep list, its writer gone, is still unknown", () => {
    const fifo = join(dir, KEEP_FILE);
    execFileSync("mkfifo", [fifo]);
    // A reader holds the pipe open so the list stays in it after the writer closes:
    // reading it then ends at the list, as a file would.
    const holder = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
      writeSync(writer, JSON.stringify({ version: 1, paths: ["/a"] }));
      closeSync(writer);
      expect(readKeepList(dir, "linux")).toBeNull();
    } finally {
      closeSync(holder);
    }
  });

  test("K1: keep.json that cannot be checked is unknown, not missing", () => {
    // A folder that cannot be entered: the error is EACCES, not ENOENT.
    mkdirSync(join(dir, "shut"));
    write({ version: 1, paths: [] });
    writeFileSync(join(dir, "shut", KEEP_FILE), JSON.stringify({ version: 1, paths: [] }));
    chmodSync(join(dir, "shut"), 0o000);
    try {
      expect(readKeepList(join(dir, "shut"), "linux")).toBeNull();
    } finally {
      chmodSync(join(dir, "shut"), 0o755);
    }
    // A name too long for the filesystem: ENAMETOOLONG.
    expect(readKeepList(join(dir, "n".repeat(300)), "linux")).toBeNull();
    // Missing is the one error that keeps nothing.
    expect(readKeepList(join(dir, "absent"), "linux")).toEqual({ paths: [] });
  });
});
