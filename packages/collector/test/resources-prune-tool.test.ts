/*
 * The tool's own prune, as a catalog entry declares it (ADR 011 A2):
 * `pruneCommand` names the one binary Seorak would run and the arguments it
 * would pass, or null. The offer and the runner both ask it, so they cannot
 * drift. Every binary here is a script written into a fresh temp home; the
 * only system file named is `/bin/sh`, read and never run.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { SEED_CATALOG, type CatalogPrune } from "../src/resources/catalog.ts";
import { ROOT_ARGUMENT, pruneCommand, pruneResolver, trustedBinary, type PathReadIo } from "../src/resources/prune-tool.ts";

const UID = process.getuid!();
const ROOT = "/fixture/home/Library/Caches/uv";

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "seorak-prune-tool-")));
  chmodSync(home, 0o700);
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** An executable script at `relative` under the home, its folders 0700 and the file `mode`. */
function binary(relative: string, mode = 0o755): string {
  const path = join(home, relative);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, mode);
  return path;
}

const prune = (binaries: string[], args: string[] = ["cache", "prune", "--cache-dir", ROOT_ARGUMENT]): CatalogPrune => ({ binaries, args });

describe("which binary runs", () => {
  test("the first candidate Seorak trusts, passing over one that is missing", () => {
    binary("b/uv");
    binary("c/uv");
    expect(pruneCommand(prune(["~/a/uv", "~/b/uv", "~/c/uv"]), ROOT, home, UID)).toEqual({
      file: join(home, "b", "uv"),
      args: ["cache", "prune", "--cache-dir", ROOT],
    });
  });

  test("a binary root owns is trusted, as one this user owns is", () => {
    // What runs is the checked real path: `/bin/sh` itself on macOS, `/usr/bin/dash` on a merged-/usr Linux (pinned below).
    expect(trustedBinary("/bin/sh", home, UID)).toBe(realpathSync.native("/bin/sh"));
  });

  test("a binary group or others may write is refused, and the next candidate runs", () => {
    binary("group/uv", 0o775);
    binary("others/uv", 0o757);
    binary("ok/uv");
    expect(trustedBinary("~/group/uv", home, UID)).toBeNull();
    expect(trustedBinary("~/others/uv", home, UID)).toBeNull();
    expect(pruneCommand(prune(["~/group/uv", "~/others/uv", "~/ok/uv"]), ROOT, home, UID)?.file).toBe(join(home, "ok", "uv"));
  });

  test("a binary under a folder group or others may write is refused", () => {
    binary("open/bin/uv");
    chmodSync(join(home, "open"), 0o770);
    expect(trustedBinary("~/open/bin/uv", home, UID)).toBeNull();
    chmodSync(join(home, "open"), 0o707);
    expect(trustedBinary("~/open/bin/uv", home, UID)).toBeNull();
    chmodSync(join(home, "open"), 0o700);
    expect(trustedBinary("~/open/bin/uv", home, UID)).toBe(join(home, "open", "bin", "uv"));
  });

  test("a binary under a sticky folder this user owns is trusted, as on /tmp, and under one without the sticky bit is not", () => {
    binary("shared/bin/uv");
    chmodSync(join(home, "shared"), 0o1777);
    expect(trustedBinary("~/shared/bin/uv", home, UID)).toBe(join(home, "shared", "bin", "uv"));
    chmodSync(join(home, "shared"), 0o777);
    expect(trustedBinary("~/shared/bin/uv", home, UID)).toBeNull();
    chmodSync(join(home, "shared"), 0o700);
  });

  test("the candidate's own link is checked where it sits: a link in a folder others may write is refused, unless sticky", () => {
    const real = binary("ok/uv");
    mkdirSync(join(home, "open"), { mode: 0o700 });
    symlinkSync(real, join(home, "open", "uv"));
    expect(trustedBinary("~/open/uv", home, UID)).toBe(real);
    // Anyone could repoint a link in a folder others may write, at any binary with uv's arguments.
    chmodSync(join(home, "open"), 0o777);
    expect(trustedBinary("~/open/uv", home, UID)).toBeNull();
    // The sticky bit keeps others from replacing this user's link, as on /tmp.
    chmodSync(join(home, "open"), 0o1777);
    expect(trustedBinary("~/open/uv", home, UID)).toBe(real);
    chmodSync(join(home, "open"), 0o700);
  });

  test("a link on the way to the candidate is checked where it sits, and every folder its target passes", () => {
    const real = binary("ok/bin/uv");
    mkdirSync(join(home, "open"), { mode: 0o700 });
    symlinkSync(join(home, "ok"), join(home, "open", "next"));
    expect(trustedBinary("~/open/next/bin/uv", home, UID)).toBe(real);
    chmodSync(join(home, "open"), 0o777);
    expect(trustedBinary("~/open/next/bin/uv", home, UID)).toBeNull();
    chmodSync(join(home, "open"), 0o700);
    // A relative target that climbs is followed from where the link sits.
    symlinkSync("../ok/bin", join(home, "open", "up"));
    expect(trustedBinary("~/open/up/uv", home, UID)).toBe(real);
    // A target's own folders are checked too.
    chmodSync(join(home, "ok"), 0o777);
    expect(trustedBinary("~/open/up/uv", home, UID)).toBeNull();
    chmodSync(join(home, "ok"), 0o700);
    // A loop of links is no candidate.
    symlinkSync("loop-b", join(home, "open", "loop-a"));
    symlinkSync("loop-a", join(home, "open", "loop-b"));
    expect(trustedBinary("~/open/loop-a", home, UID)).toBeNull();
  });

  test("a spelling the file system does not hold, as another case on a volume that folds case, is no candidate", () => {
    binary("ok/uv");
    // Only where the volume folds case: elsewhere the other spelling is simply missing.
    if (!existsSync(join(home, "OK"))) return;
    expect(trustedBinary("~/OK/uv", home, UID)).toBeNull();
    expect(trustedBinary("~/ok/uv", home, UID)).toBe(join(home, "ok", "uv"));
  });

  // N1 of the A2 re-check: another user's file, link or folder cannot be made without root, so these read a fake file system.
  describe("owners only another user's entries reach, read from a fake file system", () => {
    const OTHER = UID + 1;
    type Entry = { kind: "folder" | "file" | "link"; uid: number; mode: number; target?: string };
    const missing = (path: string) => Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    function fake(entries: Record<string, Entry>): PathReadIo {
      const lstat = (path: string) => {
        const entry = entries[path];
        if (entry === undefined) throw missing(path);
        return { uid: entry.uid, mode: entry.mode, isFile: () => entry.kind === "file", isDirectory: () => entry.kind === "folder", isSymbolicLink: () => entry.kind === "link" };
      };
      const realpath = (spelled: string): string => {
        let at = "/";
        const pending = spelled.split("/").filter((part) => part !== "");
        let hops = 0;
        while (pending.length > 0) {
          const part = pending.shift()!;
          if (part === ".") continue;
          if (part === "..") {
            at = dirname(at);
            continue;
          }
          const next = join(at, part);
          const entry = entries[next];
          if (entry === undefined) throw missing(next);
          if (entry.kind === "link") {
            if ((hops += 1) > 40) throw Object.assign(new Error("ELOOP"), { code: "ELOOP" });
            if (entry.target!.startsWith("/")) at = "/";
            pending.unshift(...entry.target!.split("/").filter((segment) => segment !== ""));
            continue;
          }
          at = next;
        }
        return at;
      };
      return { lstat, realpath, readlink: (path: string) => entries[path]!.target! };
    }
    /** `/opt/t/uv`, every entry root's and held. */
    const HELD: Record<string, Entry> = {
      "/": { kind: "folder", uid: 0, mode: 0o40755 },
      "/opt": { kind: "folder", uid: 0, mode: 0o40755 },
      "/opt/t": { kind: "folder", uid: 0, mode: 0o40755 },
      "/opt/t/uv": { kind: "file", uid: 0, mode: 0o100755 },
    };
    const trusted = (entries: Record<string, Entry>, candidate = "/opt/t/uv") => trustedBinary(candidate, "/fixture/home", UID, fake(entries));

    test("the control: every entry root's, so the binary is trusted", () => {
      expect(trusted(HELD)).toBe("/opt/t/uv");
    });

    test("the file itself owned by another user is refused, with every folder above it held", () => {
      expect(trusted({ ...HELD, "/opt/t/uv": { kind: "file", uid: OTHER, mode: 0o100755 } })).toBeNull();
      expect(trusted({ ...HELD, "/opt/t/uv": { kind: "file", uid: UID, mode: 0o100755 } })).toBe("/opt/t/uv");
    });

    test("/ owned by another user is refused", () => {
      expect(trusted({ ...HELD, "/": { kind: "folder", uid: OTHER, mode: 0o40755 } })).toBeNull();
    });

    test("a link on the way owned by another user is refused; a link's own mode is not read", () => {
      const linked = (uid: number): Record<string, Entry> => ({
        ...HELD,
        "/opt/t/uv": { kind: "link", uid, mode: 0o120777, target: "/opt/r/uv" },
        "/opt/r": { kind: "folder", uid: 0, mode: 0o40755 },
        "/opt/r/uv": { kind: "file", uid: 0, mode: 0o100755 },
      });
      expect(trusted(linked(OTHER))).toBeNull();
      expect(trusted(linked(0))).toBe("/opt/r/uv");
      expect(trusted(linked(UID))).toBe("/opt/r/uv");
    });

    test("a merged-/usr Linux: /bin a link to usr/bin and sh one to dash, all root's, runs the real path; a link another user owns on the way is refused", () => {
      const MERGED: Record<string, Entry> = {
        "/": { kind: "folder", uid: 0, mode: 0o40755 },
        "/bin": { kind: "link", uid: 0, mode: 0o120777, target: "usr/bin" },
        "/usr": { kind: "folder", uid: 0, mode: 0o40755 },
        "/usr/bin": { kind: "folder", uid: 0, mode: 0o40755 },
        "/usr/bin/sh": { kind: "link", uid: 0, mode: 0o120777, target: "dash" },
        "/usr/bin/dash": { kind: "file", uid: 0, mode: 0o100755 },
      };
      expect(trusted(MERGED, "/bin/sh")).toBe("/usr/bin/dash");
      expect(trusted({ ...MERGED, "/bin": { kind: "link", uid: OTHER, mode: 0o120777, target: "usr/bin" } }, "/bin/sh")).toBeNull();
      expect(trusted({ ...MERGED, "/usr/bin/sh": { kind: "link", uid: OTHER, mode: 0o120777, target: "dash" } }, "/bin/sh")).toBeNull();
    });

    test("a folder owned by another user is refused, sticky or not; a sticky one root's or this user's is held", () => {
      for (const mode of [0o40755, 0o41777]) {
        expect(trusted({ ...HELD, "/opt/t": { kind: "folder", uid: OTHER, mode } }), mode.toString(8)).toBeNull();
      }
      expect(trusted({ ...HELD, "/opt/t": { kind: "folder", uid: 0, mode: 0o41777 } })).toBe("/opt/t/uv");
      expect(trusted({ ...HELD, "/opt/t": { kind: "folder", uid: UID, mode: 0o41777 } })).toBe("/opt/t/uv");
    });
  });

  test("another user's binary is refused", () => {
    binary("bin/uv");
    expect(trustedBinary("~/bin/uv", home, UID + 1)).toBeNull();
  });

  test("a file its owner cannot run, and anything but a regular file, is refused", () => {
    binary("plain/uv", 0o644);
    mkdirSync(join(home, "folder", "uv"), { recursive: true, mode: 0o700 });
    expect(trustedBinary("~/plain/uv", home, UID)).toBeNull();
    expect(trustedBinary("~/folder/uv", home, UID)).toBeNull();
  });

  test("a link resolves, and its real path and every folder above that are what is checked and run", () => {
    const real = binary("Cellar/uv/0.12.5/bin/uv");
    mkdirSync(join(home, "bin"), { mode: 0o700 });
    symlinkSync("../Cellar/uv/0.12.5/bin/uv", join(home, "bin", "uv"));
    expect(trustedBinary("~/bin/uv", home, UID)).toBe(real);
    expect(pruneCommand(prune(["~/bin/uv"]), ROOT, home, UID)?.file).toBe(real);
    // The link's own folder is fine, the real file is not.
    chmodSync(real, 0o775);
    expect(trustedBinary("~/bin/uv", home, UID)).toBeNull();
    chmodSync(real, 0o755);
    chmodSync(join(home, "Cellar", "uv"), 0o777);
    expect(trustedBinary("~/bin/uv", home, UID)).toBeNull();
  });

  test("PATH is never read: a bare name or a relative path is no candidate, whatever PATH holds", () => {
    const onPath = dirname(binary("path/uv"));
    const saved = process.env.PATH;
    process.env.PATH = `${onPath}:${saved ?? ""}`;
    try {
      expect(trustedBinary("uv", home, UID)).toBeNull();
      expect(trustedBinary("path/uv", home, UID)).toBeNull();
      // Not even where it would resolve from this process's own folder.
      expect(trustedBinary(relative(process.cwd(), join(onPath, "uv")), home, UID)).toBeNull();
      expect(pruneCommand(prune(["uv", "path/uv", "~/missing/uv"]), ROOT, home, UID)).toBeNull();
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe("what the offer is told", () => {
  test("a binary is found exactly where a command would be, through the same narrowing of places", () => {
    binary("b/uv");
    const declared = prune(["~/a/uv"]);
    expect(pruneResolver(home, UID)(declared)).toBe(false);
    expect(pruneResolver(home, UID, () => ["~/b/uv"])(declared)).toBe(true);
    expect(pruneCommand(declared, ROOT, home, UID, () => ["~/b/uv"])?.file).toBe(join(home, "b", "uv"));
    // Arguments that do not pin the folder give no command, so nothing is found.
    expect(pruneResolver(home, UID)(prune(["~/b/uv"], ["cache", "prune"]))).toBe(false);
    expect(pruneResolver(home, UID)(prune(["~/b/uv"]))).toBe(true);
  });

  test("each declaration is asked once for the life of one answer, and a new answer asks again", () => {
    binary("b/uv");
    const declared = prune(["~/b/uv"]);
    const resolves = pruneResolver(home, UID);
    expect(resolves(declared)).toBe(true);
    rmSync(join(home, "b"), { recursive: true });
    expect(resolves(declared)).toBe(true);
    expect(pruneResolver(home, UID)(declared)).toBe(false);
  });
});

describe("what it is passed", () => {
  test("{root} is the row's own path, passed as one whole argument", () => {
    binary("bin/uv");
    const root = "/fixture/home/.cache/uv";
    expect(pruneCommand(prune(["~/bin/uv"], ["cache", "prune", "--cache-dir", ROOT_ARGUMENT, "--quiet"]), root, home, UID)).toEqual({
      file: join(home, "bin", "uv"),
      args: ["cache", "prune", "--cache-dir", root, "--quiet"],
    });
  });

  test("arguments that name {root} other than exactly once, or a root that is not absolute, give no command", () => {
    binary("bin/uv");
    expect(pruneCommand(prune(["~/bin/uv"], ["cache", "prune"]), ROOT, home, UID)).toBeNull();
    expect(pruneCommand(prune(["~/bin/uv"], ["--cache-dir", ROOT_ARGUMENT, ROOT_ARGUMENT]), ROOT, home, UID)).toBeNull();
    expect(pruneCommand(prune(["~/bin/uv"], ["--cache-dir={root}"]), ROOT, home, UID)).toBeNull();
    expect(pruneCommand(prune(["~/bin/uv"], ["--cache-dir", ROOT_ARGUMENT, "--log={root}/log"]), ROOT, home, UID)).toBeNull();
    expect(pruneCommand(prune(["~/bin/uv"]), "fixture/uv", home, UID)).toBeNull();
  });

  test("the seed's uv entry: self-contained builds only, and the row's own folder pinned; pnpm's store declares none", () => {
    const entries = SEED_CATALOG.flatMap((rule) => rule.entries);
    expect(entries.find((entry) => entry.tool === "uv")?.prune).toEqual({
      binaries: ["~/.local/bin/uv", "~/.cargo/bin/uv", "/opt/homebrew/bin/uv", "/usr/local/bin/uv"],
      args: ["cache", "prune", "--cache-dir", ROOT_ARGUMENT, "--no-config", "--offline", "--no-progress", "--quiet"],
    });
    // pnpm's prune also deletes in pnpm's own cache folder, which no pin reaches: withheld, so its store is never built.
    const pnpm = entries.find((entry) => entry.tool === "pnpm")!;
    expect(pnpm.prune).toBeUndefined();
    expect(pnpm.preconditions.some((precondition) => precondition.check === "tool_prune_only")).toBe(true);
    // Every entry that declares how prunes only through it.
    for (const entry of entries.filter((entry) => entry.prune !== undefined)) {
      expect(entry.preconditions.some((precondition) => precondition.check === "tool_prune_only"), entry.tool).toBe(true);
    }
  });
});
