/*
 * Creating the salt whole, reading back the salt another process put in place
 * first, and refusing a salt reached through a link or to a file that is not
 * this user's. The hard link that puts the salt in place, the sync before it,
 * and another user's ownership on what lstat or fstat answers are staged by
 * replacing them for this file's imports. Every file is real, in a temp folder
 * this file removes.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, chmodSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readOrCreateSalt } from "../src/git.ts";
import { repoSaltPath } from "../src/paths.ts";

const staged = vi.hoisted(() => ({
  /** What linkSync does: put another process's salt in place first, or answer that hard links are not supported. */
  link: null as null | "race" | "unsupported" | "unsupported_race",
  winner: "",
  foreignLink: null as string | null,
  foreignFile: null as string | null,
  opened: new Map<number, string>(),
  calls: [] as string[],
  atLink: null as null | { text: string; mode: number },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const foreign = (stats: Stats): Stats => Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as Stats, stats, { uid: stats.uid + 1 });
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const descriptor = actual.openSync(...args);
      staged.opened.set(descriptor, String(args[0]));
      return descriptor;
    },
    fsyncSync: (descriptor: number) => {
      staged.calls.push(`fsync ${basename(staged.opened.get(descriptor) ?? "?")}`);
      actual.fsyncSync(descriptor);
    },
    linkSync: (from: string, to: string) => {
      staged.calls.push(`link ${basename(from)}`);
      staged.atLink = { text: actual.readFileSync(from, "utf8"), mode: actual.statSync(from).mode & 0o777 };
      if (staged.link === "race" || staged.link === "unsupported_race") actual.writeFileSync(to, staged.winner, { flag: "wx", mode: 0o600 });
      if (staged.link === "unsupported" || staged.link === "unsupported_race") {
        throw Object.assign(new Error("ENOTSUP: operation not supported on socket, link"), { code: "ENOTSUP" });
      }
      actual.linkSync(from, to);
    },
    chmodSync: (...args: Parameters<typeof actual.chmodSync>) => {
      staged.calls.push("chmod");
      actual.chmodSync(...args);
    },
    fchmodSync: (...args: Parameters<typeof actual.fchmodSync>) => {
      staged.calls.push("fchmod");
      actual.fchmodSync(...args);
    },
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      const stats = actual.lstatSync(...args) as Stats;
      return String(args[0]) === staged.foreignLink ? foreign(stats) : stats;
    },
    fstatSync: (...args: Parameters<typeof actual.fstatSync>) => {
      const stats = actual.fstatSync(...args) as Stats;
      return staged.opened.get(args[0]) === staged.foreignFile ? foreign(stats) : stats;
    },
    closeSync: (descriptor: number) => {
      actual.closeSync(descriptor);
      staged.opened.delete(descriptor);
    },
  };
});

const HEX = /^[0-9a-f]{64}$/;
const savedDir = process.env.SEORAK_DIR;
let sandbox: string;
beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-salt-back-"));
  process.env.SEORAK_DIR = sandbox;
  Object.assign(staged, { link: null, winner: "", foreignLink: null, foreignFile: null, calls: [], atLink: null });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (savedDir === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = savedDir;
  rmSync(sandbox, { recursive: true, force: true });
});

const temps = () => readdirSync(sandbox).filter((name) => name.startsWith(".repo-salt.tmp-"));

describe("creating the salt", () => {
  it("writes every byte to an owner-only temp file, syncs it, links it into place, then removes it", () => {
    const salt = readOrCreateSalt();
    expect(salt).toMatch(HEX);
    expect(staged.atLink).toEqual({ text: salt, mode: 0o600 });
    const [sync, link] = staged.calls;
    expect(sync).toMatch(/^fsync \.repo-salt\.tmp-\d+-[0-9a-f]+$/);
    expect(link).toBe(`link ${sync!.slice("fsync ".length)}`);
    expect(readFileSync(repoSaltPath(), "utf8")).toBe(salt);
    expect(statSync(repoSaltPath()).mode & 0o777).toBe(0o600);
    expect(temps()).toEqual([]);
  });

  it("reads back the salt another process linked into place first, and leaves no temp file", () => {
    staged.link = "race";
    staged.winner = "feedface".repeat(8);
    expect(readOrCreateSalt()).toBe(staged.winner);
    // The winner's salt is kept: a fault after the read-back changes nothing.
    staged.link = null;
    chmodSync(repoSaltPath(), 0o000);
    expect(readOrCreateSalt()).toBe(staged.winner);
    chmodSync(repoSaltPath(), 0o600);
    expect(temps()).toEqual([]);
  });

  it("creates the salt in place, exclusively, where hard links are not supported, and leaves no temp file", () => {
    staged.link = "unsupported";
    const salt = readOrCreateSalt();
    expect(salt).toMatch(HEX);
    expect(readFileSync(repoSaltPath(), "utf8")).toBe(salt);
    expect(statSync(repoSaltPath()).mode & 0o777).toBe(0o600);
    expect(readOrCreateSalt()).toBe(salt);
    expect(temps()).toEqual([]);
  });

  it("reads back the winner's salt when the in-place create loses too", () => {
    staged.link = "unsupported_race";
    staged.winner = "feedface".repeat(8);
    expect(readOrCreateSalt()).toBe(staged.winner);
    expect(temps()).toEqual([]);
  });
});

describe("a salt reached through a link", () => {
  const seeded = "deadbeef".repeat(8);
  const linkToSeeded = () => {
    const target = join(sandbox, "elsewhere");
    writeFileSync(target, seeded, "utf8");
    symlinkSync(target, repoSaltPath());
  };

  it("is refused when another user owns the link, and the process keeps one salt of its own", () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    linkToSeeded();
    staged.foreignLink = repoSaltPath();
    const salt = readOrCreateSalt();
    expect(salt).toMatch(HEX);
    expect(salt).not.toBe(seeded);
    expect(readOrCreateSalt()).toBe(salt);
    expect(said).toHaveBeenCalledTimes(1);
    const line = said.mock.calls[0]!.map(String).join(" ");
    expect(line).toContain("not ours");
    expect(line).not.toContain("deadbeef");
    expect(line).not.toContain(salt);
    expect(temps()).toEqual([]);
  });

  it("is refused when the file it opens is another user's, as fstat on the descriptor answers", () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    linkToSeeded();
    staged.foreignFile = repoSaltPath();
    const salt = readOrCreateSalt();
    expect(salt).toMatch(HEX);
    expect(salt).not.toBe(seeded);
    expect(readOrCreateSalt()).toBe(salt);
    expect(said).toHaveBeenCalledTimes(1);
    const line = said.mock.calls[0]!.map(String).join(" ");
    expect(line).toContain("not ours");
    expect(line).not.toContain("deadbeef");
  });
});

describe("a log line that cannot be written", () => {
  it("never makes reading the salt throw: falling back, switching, or narrowing", () => {
    vi.spyOn(console, "error").mockImplementation(() => {
      throw Object.assign(new Error("EMFILE: too many open files, write"), { code: "EMFILE" });
    });
    const bad = join(sandbox, "bad");
    mkdirSync(join(bad, "repo-salt"), { recursive: true });
    const own = readOrCreateSalt(bad);
    expect(own).toMatch(HEX);
    rmSync(join(bad, "repo-salt"), { recursive: true });
    writeFileSync(join(bad, "repo-salt"), "deadbeef".repeat(8), "utf8");
    expect(readOrCreateSalt(bad)).toBe("deadbeef".repeat(8));
    const loose = join(sandbox, "loose");
    mkdirSync(loose);
    writeFileSync(join(loose, "repo-salt"), "feedface".repeat(8), "utf8");
    chmodSync(join(loose, "repo-salt"), 0o644);
    expect(readOrCreateSalt(loose)).toBe("feedface".repeat(8));
    expect(statSync(join(loose, "repo-salt")).mode & 0o777).toBe(0o600);
  });
});

describe("narrowing the salt file", () => {
  it("narrows a salt behind a link of ours through the descriptor it read, never by path", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const target = join(sandbox, "elsewhere");
    writeFileSync(target, "deadbeef".repeat(8), "utf8");
    chmodSync(target, 0o644);
    symlinkSync(target, repoSaltPath());
    staged.calls = [];
    expect(readOrCreateSalt()).toBe("deadbeef".repeat(8));
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(staged.calls).toEqual(["fchmod"]);
  });

  it("narrows it through the descriptor it read, never by path", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(repoSaltPath(), "deadbeef".repeat(8), "utf8");
    chmodSync(repoSaltPath(), 0o644);
    staged.calls = [];
    expect(readOrCreateSalt()).toBe("deadbeef".repeat(8));
    expect(statSync(repoSaltPath()).mode & 0o777).toBe(0o600);
    expect(staged.calls).toEqual(["fchmod"]);
  });
});
