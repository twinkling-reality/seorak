/*
 * The one privacy guard (ADR 011 decision 5): folders macOS guards behind a
 * privacy prompt are never read, whatever spelling or symlink leads there.
 * Paths are compared after Unicode NFC and case folding, and every
 * symlink is resolved one component at a time with each prefix checked
 * before it is touched, so nothing inside a protected folder is ever stat'ed.
 * Fixtures live in a fresh temp dir this file removes.
 */
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPrivacyGuard, PRIVACY_PROTECTED_HOME } from "../src/resources/privacy.ts";

let base = "";
let home = "";

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-resources-privacy-")));
  home = join(base, "home");
  mkdirSync(join(home, "Documents", "proj", "sub"), { recursive: true });
  mkdirSync(join(home, "Library", "Containers", "app"), { recursive: true });
  mkdirSync(join(home, "dev", "real", "inner"), { recursive: true });
  symlinkSync(join(home, "Documents", "proj"), join(home, "dev", "into-docs"));
  symlinkSync("../Documents/proj", join(home, "dev", "relative-into-docs"));
  symlinkSync(join(home, "dev", "into-docs"), join(home, "dev", "chain"));
  symlinkSync(join(home, "dev", "real"), join(home, "dev", "alias"));
  symlinkSync("/Volumes", join(home, "dev", "volumes"));
  symlinkSync(join(home, "dev", "loop-b"), join(home, "dev", "loop-a"));
  symlinkSync(join(home, "dev", "loop-a"), join(home, "dev", "loop-b"));
  symlinkSync(join(base, "home"), join(base, "home-link"));
});

afterAll(() => {
  if (base !== "") rmSync(base, { recursive: true, force: true });
});

describe("createPrivacyGuard", () => {
  test("protects the listed folders and /Volumes, and nothing that only shares a prefix", () => {
    const guard = createPrivacyGuard({ platform: "darwin", home });
    expect(PRIVACY_PROTECTED_HOME).toEqual(expect.arrayContaining(["Documents", "Library/Containers", ".Trash"]));
    for (const path of [join(home, "Documents"), join(home, "Documents", "proj", "x"), join(home, "Library", "Containers", "app"), "/Volumes/External/repo"]) {
      expect(guard.isProtected(path), path).toBe(true);
      expect(guard.resolve(path), path).toBeNull();
    }
    for (const path of [join(home, "Documentsx"), join(home, "dev", "real"), join(home, "Library", "Caches")]) {
      expect(guard.isProtected(path), path).toBe(false);
    }
    expect(guard.isProtected("relative/Documents")).toBe(true);
  });

  test("on darwin, any case and either Unicode form of a protected folder is the folder", () => {
    const guard = createPrivacyGuard({ platform: "darwin", home });
    for (const path of [
      join(home, "documents", "proj"),
      join(home, "DOCUMENTS"),
      join(home, "library", "CONTAINERS", "x"),
      "/volumes/External",
    ]) {
      expect(guard.isProtected(path), path).toBe(true);
    }
    const decomposed = "/Users/René";
    const composed = "/Users/René";
    const unicode = createPrivacyGuard({ platform: "darwin", home: decomposed });
    expect(unicode.isProtected(`${composed}/Documents/x`)).toBe(true);
    expect(unicode.isProtected(`${composed}/dev/x`)).toBe(false);
  });

  test("a symlink into a protected folder is protected, however it is reached", () => {
    const guard = createPrivacyGuard({ platform: "darwin", home });
    for (const path of [
      join(home, "dev", "into-docs"),
      join(home, "dev", "into-docs", "sub"),
      join(home, "dev", "relative-into-docs", "sub"),
      join(home, "dev", "chain", "sub"),
      join(home, "dev", "volumes", "External"),
      // Resolved physically: the parent of the link's target is Documents.
      `${join(home, "dev", "into-docs")}/..`,
      join(base, "home-link", "Documents", "x"),
    ]) {
      expect(guard.isProtected(path), path).toBe(true);
      expect(guard.resolve(path), path).toBeNull();
    }
  });

  test("resolves allowed paths to their real location, keeping a missing tail as written", () => {
    const guard = createPrivacyGuard({ platform: "darwin", home });
    expect(guard.resolve(join(home, "dev", "alias", "inner"))).toBe(join(home, "dev", "real", "inner"));
    expect(guard.resolve(join(home, "dev", "alias", "missing", "a"))).toBe(join(home, "dev", "real", "missing", "a"));
    expect(guard.resolve(`${join(home, "dev", "real", "inner")}/..`)).toBe(join(home, "dev", "real"));
    expect(guard.resolve(join(base, "home-link", "dev", "real"))).toBe(join(home, "dev", "real"));
    expect(guard.isProtected(join(home, "dev", "alias", "inner"))).toBe(false);
  });

  test("fails closed on a symlink loop or a folder it may not stat", () => {
    const guard = createPrivacyGuard({ platform: "darwin", home });
    expect(guard.isProtected(join(home, "dev", "loop-a", "x"))).toBe(true);
    const denied = createPrivacyGuard({
      platform: "darwin",
      home,
      lstat: (path) => {
        if (path === join(home, "dev", "real")) throw Object.assign(new Error("denied"), { code: "EPERM" });
        return lstatSync(path);
      },
    });
    expect(denied.isProtected(join(home, "dev", "real", "inner"))).toBe(true);
    expect(denied.isProtected(join(home, "dev"))).toBe(false);
  });

  test("never stats or reads a link inside a protected folder, nor the folder itself", () => {
    const touched: string[] = [];
    const guard = createPrivacyGuard({
      platform: "darwin",
      home,
      lstat: (path) => {
        touched.push(path);
        return lstatSync(path);
      },
      readlink: (path) => {
        touched.push(path);
        return readlinkSync(path);
      },
      cacheMs: 0,
    });
    for (const path of [
      join(home, "Documents", "proj", "sub"),
      join(home, "documents", "proj"),
      join(home, "dev", "into-docs", "sub", "deeper"),
      join(home, "dev", "chain", "sub"),
      join(home, "Library", "Containers", "app", "x"),
    ]) {
      expect(guard.isProtected(path), path).toBe(true);
    }
    const inside = touched.filter((path) =>
      ["Documents", "Library/Containers"].some((folder) => {
        const root = join(home, folder).toLowerCase();
        const p = path.toLowerCase();
        return p === root || p.startsWith(`${root}/`);
      }),
    );
    expect(inside).toEqual([]);
    expect(touched).toContain(join(home, "dev", "into-docs"));
  });

  test("names its folded protected roots, in both the written and the real spelling of home", () => {
    const guard = createPrivacyGuard({ platform: "darwin", home: join(base, "home-link") });
    expect(guard.roots).toContain("/volumes");
    expect(guard.roots).toContain(join(base, "home-link", "documents").toLowerCase());
    expect(guard.roots).toContain(join(home, "documents").toLowerCase());
    expect(guard.fold("/A/René")).toBe("/a/rené");
  });

  test("protects nothing on linux, but still fails closed on a loop and resolves symlinks", () => {
    const guard = createPrivacyGuard({ platform: "linux", home });
    expect(guard.isProtected(join(home, "Documents", "proj"))).toBe(false);
    expect(guard.isProtected("/Volumes/x")).toBe(false);
    expect(guard.isProtected(join(home, "dev", "loop-a"))).toBe(true);
    expect(guard.resolve(join(home, "dev", "alias"))).toBe(join(home, "dev", "real"));
    // It folds on every platform, as every matching site does (protection.ts `folded`).
    expect(guard.fold("/A/B")).toBe("/a/b");
    expect(guard.fold("/A/Rene\u0301/")).toBe("/a/ren\u00e9");
    expect(guard.roots).toEqual([]);
  });
});
