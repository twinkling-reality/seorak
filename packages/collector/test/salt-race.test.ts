// Guard for the salt cold-start race (git.ts readOrCreateSalt). The salt is the
// root of every deterministic id (repoId, fileId, line-survival, and the coming
// Codex tailer ids). If two processes cold-start with no salt file and each mints
// its own, the loser's ids never survive a re-tail and INSERT OR IGNORE cannot
// collapse them. These pin that the persisted value is stable across calls and
// that a value already on disk always wins over a fresh mint.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { readOrCreateSalt, saltedHash } from "../src/git.ts";
import { repoSaltPath } from "../src/paths.ts";

const savedDir = process.env.SEORAK_DIR;
let sandbox: string;
beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-salt-"));
  process.env.SEORAK_DIR = sandbox;
});
afterEach(() => {
  if (savedDir === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = savedDir;
  rmSync(sandbox, { recursive: true, force: true });
});

describe("readOrCreateSalt", () => {
  it("is stable across repeated calls (persisted, not per-call random)", () => {
    const a = readOrCreateSalt();
    const b = readOrCreateSalt();
    expect(a).toEqual(b);
    expect(a.length).toBeGreaterThan(0);
  });

  it("honors a pre-seeded salt file verbatim (the winner of a race is read back)", () => {
    const saltPath = repoSaltPath();
    mkdirSync(dirname(saltPath), { recursive: true });
    const seeded = "deadbeef".repeat(8);
    writeFileSync(saltPath, seeded, "utf8");
    expect(readOrCreateSalt()).toEqual(seeded);
    // saltedHash over a fixed seed must reflect the persisted salt, not a fresh one.
    const once = saltedHash("codex\0session\0file\0line0");
    const twice = saltedHash("codex\0session\0file\0line0");
    expect(twice).toEqual(once);
  });
});

describe("the salt file's mode and place", () => {
  const mode = (path: string) => statSync(path).mode & 0o777;

  it("creates the salt file readable by its owner only", () => {
    readOrCreateSalt();
    expect(mode(repoSaltPath())).toBe(0o600);
  });

  it("tightens an existing salt file to owner-only when it reads one, and says so once without the salt", () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const seeded = "deadbeef".repeat(8);
      writeFileSync(repoSaltPath(), seeded, "utf8");
      chmodSync(repoSaltPath(), 0o644);
      expect(readOrCreateSalt()).toBe(seeded);
      expect(mode(repoSaltPath())).toBe(0o600);
      expect(said).toHaveBeenCalledTimes(1);
      expect(said.mock.calls[0]!.map(String).join(" ")).not.toContain("deadbeef");
    } finally {
      said.mockRestore();
    }
  });

  it("reads a salt through a link this user owns, to a regular file this user owns, as it always has", () => {
    const target = join(sandbox, "elsewhere");
    writeFileSync(target, "deadbeef".repeat(8), "utf8");
    symlinkSync(target, repoSaltPath());
    expect(readOrCreateSalt()).toBe("deadbeef".repeat(8));
    expect(readOrCreateSalt()).toBe("deadbeef".repeat(8));
  });

  it("reads a salt with a trailing newline, or a trailing CRLF, as the salt alone", () => {
    // A salt once read is kept for the process, so each spelling has a folder of its own.
    const lf = mkdtempSync(join(sandbox, "lf-"));
    const crlf = mkdtempSync(join(sandbox, "crlf-"));
    writeFileSync(join(lf, "repo-salt"), `${"deadbeef".repeat(8)}\n`, "utf8");
    writeFileSync(join(crlf, "repo-salt"), `${"feedface".repeat(8)}\r\n`, "utf8");
    expect(readOrCreateSalt(lf)).toBe("deadbeef".repeat(8));
    expect(readOrCreateSalt(crlf)).toBe("feedface".repeat(8));
  });

  it("reads a salt of up to 4 KiB", () => {
    writeFileSync(repoSaltPath(), "a".repeat(4_096), "utf8");
    expect(readOrCreateSalt()).toBe("a".repeat(4_096));
  });

  it("narrows an oversized salt file to owner-only too", () => {
    writeFileSync(repoSaltPath(), "zq".repeat(2_100), "utf8");
    chmodSync(repoSaltPath(), 0o644);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      readOrCreateSalt();
      expect(mode(repoSaltPath())).toBe(0o600);
    } finally {
      said.mockRestore();
    }
  });

  describe("a salt file that cannot give a salt", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const cases: Array<[string, string, () => void]> = [
      ["oversized", "oversized", () => writeFileSync(repoSaltPath(), "zq".repeat(2_100), { encoding: "utf8", mode: 0o600 })],
      ["empty", "empty", () => writeFileSync(repoSaltPath(), "", { encoding: "utf8", mode: 0o600 })],
      ["a folder", "not a regular file", () => mkdirSync(repoSaltPath())],
      ["a link to a folder", "not a regular file", () => symlinkSync(sandbox, repoSaltPath())],
      ["a dangling link", "cannot be created", () => symlinkSync(join(sandbox, "nowhere"), repoSaltPath())],
      // A loop names no file at all: not a regular file, the same as a link to a folder.
      ["a link loop", "not a regular file", () => symlinkSync(repoSaltPath(), repoSaltPath())],
      [
        "unreadable",
        "cannot be read",
        () => {
          writeFileSync(repoSaltPath(), "zq".repeat(32), "utf8");
          chmodSync(repoSaltPath(), 0o000);
        },
      ],
    ];

    it.each(cases)("%s: the process keeps one salt of its own for its life, and says why once", (_, reason, setup) => {
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      setup();
      const salt = readOrCreateSalt();
      expect(salt).toMatch(/^[0-9a-f]{64}$/);
      expect(readOrCreateSalt()).toBe(salt);
      expect(saltedHash("seed")).toBe(saltedHash("seed"));
      expect(said).toHaveBeenCalledTimes(1);
      const line = said.mock.calls[0]!.map(String).join(" ");
      expect(line).toContain(repoSaltPath());
      expect(line).toContain(reason);
      // The path may be named; the salt and the file's content never are. The path is
      // taken out first, because its random folder name can hold the same two letters.
      const besidesPath = line.replaceAll(repoSaltPath(), "");
      expect(besidesPath).not.toContain(salt);
      expect(besidesPath).not.toContain("zq");
      expect(readdirSync(sandbox).filter((name) => name.startsWith(".repo-salt.tmp-"))).toEqual([]);
    });

    it("keeps one salt per path, and says why once for each", () => {
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      const other = mkdtempSync(join(tmpdir(), "seorak-salt-other-"));
      try {
        writeFileSync(repoSaltPath(), "", { encoding: "utf8", mode: 0o600 });
        writeFileSync(join(other, "repo-salt"), "", { encoding: "utf8", mode: 0o600 });
        const own = readOrCreateSalt();
        const given = readOrCreateSalt(other);
        expect(given).not.toBe(own);
        expect([readOrCreateSalt(), readOrCreateSalt(other), readOrCreateSalt(), readOrCreateSalt(other)]).toEqual([own, given, own, given]);
        expect(said).toHaveBeenCalledTimes(2);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    it("keeps a salt it read for the life of the process, through a fault and after it (A, A, A)", () => {
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      const seeded = "deadbeef".repeat(8);
      writeFileSync(repoSaltPath(), seeded, { encoding: "utf8", mode: 0o600 });
      expect(readOrCreateSalt()).toBe(seeded);
      chmodSync(repoSaltPath(), 0o000);
      expect(readOrCreateSalt()).toBe(seeded);
      chmodSync(repoSaltPath(), 0o600);
      expect(readOrCreateSalt()).toBe(seeded);
      rmSync(repoSaltPath());
      mkdirSync(repoSaltPath());
      expect(readOrCreateSalt()).toBe(seeded);
      expect(said).not.toHaveBeenCalled();
    });

    it("keeps a salt it created for the life of the process, even once the file is gone", () => {
      const created = readOrCreateSalt();
      rmSync(repoSaltPath());
      mkdirSync(repoSaltPath());
      expect(readOrCreateSalt()).toBe(created);
    });

    it.each([
      ["unreadable", () => chmodSync(repoSaltPath(), 0o000), () => chmodSync(repoSaltPath(), 0o600)],
      [
        "a folder",
        () => {
          rmSync(repoSaltPath());
          mkdirSync(repoSaltPath());
        },
        () => {
          rmSync(repoSaltPath(), { recursive: true });
          writeFileSync(repoSaltPath(), "deadbeef".repeat(8), { encoding: "utf8", mode: 0o600 });
        },
      ],
    ])(
      "uses a salt of its own while the file is %s, then the file's salt once it can be read, for good (R, D, D)",
      (_, fault, mend) => {
        const said = vi.spyOn(console, "error").mockImplementation(() => {});
        const seeded = "deadbeef".repeat(8);
        writeFileSync(repoSaltPath(), seeded, { encoding: "utf8", mode: 0o600 });
        fault();
        const own = readOrCreateSalt();
        expect(own).toMatch(/^[0-9a-f]{64}$/);
        expect(own).not.toBe(seeded);
        expect(readOrCreateSalt()).toBe(own);
        mend();
        expect(readOrCreateSalt()).toBe(seeded);
        // Kept from the switch on: a fault right after it changes nothing.
        fault();
        expect(readOrCreateSalt()).toBe(seeded);
        mend();
        expect(readOrCreateSalt()).toBe(seeded);
        // One line for the fallback, one for the switch; neither names a salt.
        expect(said).toHaveBeenCalledTimes(2);
        const switched = said.mock.calls[1]!.map(String).join(" ");
        expect(switched).toContain(repoSaltPath());
        expect(switched).toContain("can be read again");
        for (const call of said.mock.calls) {
          const line = call.map(String).join(" ");
          expect(line).not.toContain(own);
          expect(line).not.toContain("deadbeef");
        }
      },
    );

    it("only reads again while a salt of its own stands in, never creating the file, even once it could", () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const locked = mkdtempSync(join(sandbox, "locked-"));
      chmodSync(locked, 0o500);
      try {
        const own = readOrCreateSalt(locked);
        expect(own).toMatch(/^[0-9a-f]{64}$/);
        chmodSync(locked, 0o700);
        expect(readOrCreateSalt(locked)).toBe(own);
        expect(readdirSync(locked)).toEqual([]);
      } finally {
        chmodSync(locked, 0o700);
      }
    });

    it("stays on one salt of its own while the file stays bad (R, R, R), and says so once", () => {
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      mkdirSync(repoSaltPath());
      const own = readOrCreateSalt();
      expect([readOrCreateSalt(), readOrCreateSalt()]).toEqual([own, own]);
      expect(said).toHaveBeenCalledTimes(1);
    });
  });

  it("answers at once when a FIFO, or a link to one, is in the salt's place, and keeps one salt for the process", () => {
    execFileSync("/usr/bin/mkfifo", [repoSaltPath()]);
    const linked = mkdtempSync(join(tmpdir(), "seorak-salt-fifo-"));
    try {
      symlinkSync(repoSaltPath(), join(linked, "repo-salt"));
      // In a child, so a read that blocks is ended by the timeout instead of hanging this worker.
      const module = new URL("../src/salt.ts", import.meta.url).href;
      const both = `JSON.stringify([readOrCreateSalt(${JSON.stringify(sandbox)}), readOrCreateSalt(${JSON.stringify(linked)})])`;
      const script = `const { readOrCreateSalt } = await import(${JSON.stringify(module)}); console.log(${both}); console.log(${both});`;
      const child = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "--input-type=module", "-e", script],
        { encoding: "utf8", timeout: 10_000, env: { ...process.env, SEORAK_DIR: sandbox } },
      );
      expect(child.signal).toBeNull();
      const [first, second] = child.stdout.trim().split("\n").map((line) => JSON.parse(line) as string[]);
      expect(first![0]).toMatch(/^[0-9a-f]{64}$/);
      expect(first![1]).toMatch(/^[0-9a-f]{64}$/);
      expect(first![1]).not.toBe(first![0]);
      expect(second).toEqual(first);
      expect(child.stderr).toContain("not a regular file");
    } finally {
      rmSync(linked, { recursive: true, force: true });
    }
  });

  it("creates the salt whole and leaves no temporary file behind", () => {
    const salt = readOrCreateSalt();
    expect(readdirSync(sandbox)).toEqual(["repo-salt"]);
    expect(readFileSync(repoSaltPath(), "utf8")).toBe(salt);
  });

  it("narrows a salt behind a link of ours to owner-only too, and says so once without the salt", () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const target = join(sandbox, "elsewhere");
      writeFileSync(target, "deadbeef".repeat(8), "utf8");
      chmodSync(target, 0o644);
      symlinkSync(target, repoSaltPath());
      expect(readOrCreateSalt()).toBe("deadbeef".repeat(8));
      expect(mode(target)).toBe(0o600);
      expect(lstatSync(repoSaltPath()).isSymbolicLink()).toBe(true);
      expect(said).toHaveBeenCalledTimes(1);
      const line = said.mock.calls[0]!.map(String).join(" ");
      expect(line).toContain(repoSaltPath());
      expect(line).toContain("owner-only");
      expect(line).not.toContain("deadbeef");
    } finally {
      said.mockRestore();
    }
  });

  it("creates the salt, and the folders it goes in, when its folder is missing", () => {
    const missing = join(sandbox, "missing", "deeper");
    const salt = readOrCreateSalt(missing);
    expect(salt).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(missing, "repo-salt"), "utf8")).toBe(salt);
    expect(mode(join(missing, "repo-salt"))).toBe(0o600);
  });

  it("reads and creates the salt in the directory it is given, not the one SEORAK_DIR names", () => {
    const other = mkdtempSync(join(tmpdir(), "seorak-salt-given-"));
    try {
      const own = readOrCreateSalt();
      const given = readOrCreateSalt(other);
      expect(given).not.toBe(own);
      expect(readFileSync(join(other, "repo-salt"), "utf8")).toBe(given);
      expect(mode(join(other, "repo-salt"))).toBe(0o600);
      expect(readOrCreateSalt(other)).toBe(given);
      expect(readOrCreateSalt()).toBe(own);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
