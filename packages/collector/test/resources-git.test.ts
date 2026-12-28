/*
 * The ledger's git reader (ADR 011 decision 4): the ledger's own calls only,
 * GIT_OPTIONAL_LOCKS=0 and core.fsmonitor=false on every call, the daemon's
 * own git variables never passed on, and never `git worktree prune`.
 * Fixture repositories live in a fresh temp dir this file removes.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { EMPTY_TREE_SHA1, GIT_CONFIG_ARGS, GIT_ENVIRONMENT, GIT_GLOBAL_ARGS, GUARD_CALL, GUARDED_OBJECT_FORMAT, LEDGER_CALLS, REFS_FORMAT, guardedContentAllowed, ignoredDirectories, listWorktrees, parseWorktreeList, refusesAttrSource, revParseLines, runGit } from "../src/resources/git.ts";
import { killLiveToolGroups, liveToolGroupCount, runCapture } from "../src/resources/platform/exec.ts";
import { createPrivacyGuard } from "../src/resources/privacy.ts";

let base = "";
let repo = "";

/** Three of the ledger's own calls: the only shapes runGit runs. */
const STATUS_CALL = ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=all"];
const INDEX_CALL = ["ls-files", "-v", "-s", "-z"];
const TOPLEVEL_CALL = ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"];

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

/** The commit HEAD names in `dir`: the object id status reports as branch.oid, which rev-list and merge-base are asked about. */
function headOf(dir: string): string {
  return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

function touch(path: string, text = "x"): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-resources-git-")));
  repo = join(base, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  touch(join(repo, ".gitignore"), "node_modules/\ndist/\ntarget/\n.claude/worktrees/\n");
  touch(join(repo, "package.json"), "{}");
  touch(join(repo, "crates", "app", "Cargo.toml"), "[package]");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  touch(join(repo, "node_modules", "x", "index.js"));
  touch(join(repo, "dist", "a.js"));
  touch(join(repo, "packages", "web", "node_modules", "y", "index.js"));
  touch(join(repo, "crates", "app", "target", "debug", "z"));
  touch(join(repo, "notes.txt"));
  git(repo, "worktree", "add", "-q", join(repo, ".claude", "worktrees", "wt1"), "-b", "wt1");
  git(repo, "worktree", "add", "-q", join(base, "outside-wt"), "-b", "wt2");
});

afterAll(() => {
  if (base !== "") rmSync(base, { recursive: true, force: true });
});

describe("runGit", () => {
  test("adds the lock, fsmonitor and attribute guards, and passes nothing of the caller's git environment", async () => {
    const fake = join(base, "fake-git");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do echo "ARG:$a"; done\nenv | sed "s/^/ENV:/"\n');
    chmodSync(fake, 0o755);
    process.env.GIT_DIR = "/somewhere/else/.git";
    try {
      const result = await runGit(repo, INDEX_CALL, { timeoutMs: 5_000, git: fake });
      const lines = result!.stdout.split("\n");
      const args = lines.filter((line) => line.startsWith("ARG:")).map((line) => line.slice(4));
      expect(args).toEqual([
        "--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904",
        "-C",
        repo,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.attributesFile=/dev/null",
        ...INDEX_CALL,
      ]);
      const env = lines.filter((line) => line.startsWith("ENV:")).map((line) => line.slice(4));
      expect(env).toContain("GIT_OPTIONAL_LOCKS=0");
      expect(env).toContain("GIT_TERMINAL_PROMPT=0");
      expect(env).toContain("GIT_ATTR_NOSYSTEM=1");
      expect(env).toContain("GIT_NO_LAZY_FETCH=1");
      expect(env).toContain("GIT_ALLOW_PROTOCOL=none");
      expect(env).toContain("GIT_NO_REPLACE_OBJECTS=1");
      expect(env).toContain("GIT_GRAFT_FILE=/dev/null/grafts");
      expect(env.some((line) => line.startsWith("GIT_DIR="))).toBe(false);
    } finally {
      delete process.env.GIT_DIR;
    }
  });

  test("refuses every subcommand that could write, without running git", async () => {
    const marker = join(base, "ran");
    const fake = join(base, "fake-git-marker");
    writeFileSync(fake, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
    chmodSync(fake, 0o755);
    for (const args of [
      ["worktree", "prune"],
      ["worktree", "remove", "x"],
      ["gc"],
      ["fetch"],
      ["commit", "-m", "x"],
      ["-c", "core.hooksPath=/x", "status"],
      ["--git-dir=/x", "status"],
      // Each of these reads or converts work tree content, or runs a configured command; only status may, and only guarded.
      ["diff"],
      ["diff-index", "HEAD"],
      ["diff-files"],
      ["add", "-A"],
      ["stash", "list"],
      ["checkout", "--", "x"],
      ["log", "-1"],
      ["cat-file", "-p", "HEAD:x"],
      ["show", "HEAD"],
      ["blame", "x"],
      ["grep", "x"],
      ["archive", "HEAD"],
    ]) {
      expect(await runGit(repo, args, { timeoutMs: 5_000, git: fake }), args.join(" ")).toBeNull();
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("re-check of b7316c93, finding 1: rev-list and merge-base are asked about an object id of 40 or 64 lowercase hex digits, never HEAD, checked before git starts", async () => {
    const marker = join(base, "oid-ran");
    const fake = join(base, "fake-git-oid");
    writeFileSync(fake, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
    chmodSync(fake, 0o755);
    const oid = headOf(repo);
    for (const rev of ["HEAD", "@", oid.toUpperCase(), oid.slice(0, 39), `${oid}0`, oid.slice(0, 12), `${"a".repeat(63)}`, `${"a".repeat(65)}`, `${oid}^`, `${oid}~1`, `-${oid.slice(1)}`, "refs/heads/main", "g".repeat(40)]) {
      for (const args of [["rev-list", "--count", rev, "--not", "--remotes"], ["merge-base", "--is-ancestor", rev, "refs/heads/main"]]) {
        expect(await runGit(repo, args, { timeoutMs: 5_000, git: fake }), args.join(" ")).toBeNull();
      }
    }
    expect(existsSync(marker)).toBe(false);
    // The commit itself, in a SHA-1 repository and in a SHA-256 one.
    expect((await runGit(repo, ["rev-list", "--count", oid, "--not", "--remotes"], { timeoutMs: 10_000 }))?.stdout).toMatch(/^\d+\n$/);
    expect((await runGit(repo, ["merge-base", "--is-ancestor", oid, "refs/heads/main"], { timeoutMs: 10_000 }))?.status).toBe(0);
    const wide = join(base, "oid-sha256");
    mkdirSync(wide);
    git(wide, "init", "-q", "--object-format=sha256", "-b", "main");
    touch(join(wide, "a.txt"));
    git(wide, "add", "-A");
    git(wide, "commit", "-q", "-m", "a");
    const long = headOf(wide);
    expect(long).toMatch(/^[0-9a-f]{64}$/);
    expect((await runGit(wide, ["rev-list", "--count", long, "--not", "--remotes"], { timeoutMs: 10_000 }))?.stdout).toBe("1\n");
    expect((await runGit(wide, ["merge-base", "--is-ancestor", long, "refs/heads/main"], { timeoutMs: 10_000 }))?.status).toBe(0);
  });

  test("a missing repository or a timeout is null", async () => {
    expect(await runGit(join(base, "nowhere"), STATUS_CALL, { timeoutMs: 5_000 })).toBeNull();
    const slow = join(base, "slow-git");
    writeFileSync(slow, "#!/bin/sh\nsleep 5\n");
    chmodSync(slow, 0o755);
    expect(await runGit(repo, STATUS_CALL, { timeoutMs: 100, git: slow })).toBeNull();
  });

  test("status and the check before it share one timeout", async () => {
    const paced = join(base, "paced-git");
    writeFileSync(
      paced,
      '#!/bin/sh\n[ "$1" = warm ] && exit 0\ncase " $* " in *" rev-parse "*|*" status "*) sleep 1;; esac\nexec git "$@"\n',
    );
    chmodSync(paced, 0o755);
    execFileSync(paced, ["warm"]);
    // Each call fits 1.6 s alone; together two 1 s sleeps do not, while 30 s is a hang guard under load.
    expect(await runGit(repo, STATUS_CALL, { timeoutMs: 1_600, git: paced })).toBeNull();
    expect((await runGit(repo, STATUS_CALL, { timeoutMs: 30_000, git: paced }))?.status).toBe(0);
  });

  test("a ceiling stops git looking for a repository above it; without one git is told none", async () => {
    const seen = join(base, "ceiling-seen");
    const recording = join(base, "ceiling-git");
    writeFileSync(recording, `#!/bin/sh\nprintf '%s' "\${GIT_CEILING_DIRECTORIES-unset}" > '${seen}'\nexec git "$@"\n`);
    chmodSync(recording, 0o755);
    expect((await runGit(repo, INDEX_CALL, { timeoutMs: 5_000, git: recording }))?.status).toBe(0);
    expect(readFileSync(seen, "utf8")).toBe("unset");
    const inner = join(repo, "ceiling-inner");
    mkdirSync(inner, { recursive: true });
    expect((await runGit(inner, TOPLEVEL_CALL, { timeoutMs: 5_000, git: recording }))?.stdout.split("\n")[0]).toBe(repo);
    // With the ceiling at the folder's parent, the repository around it is not found.
    expect(await runGit(inner, TOPLEVEL_CALL, { timeoutMs: 5_000, git: recording, ceiling: repo })).toBeNull();
    expect(readFileSync(seen, "utf8")).toBe(repo);
  });
});

describe("runGit and the privacy guard", () => {
  test("never runs git in a protected folder, another case of one, or through a symlink into one", async () => {
    const home = join(base, "home");
    mkdirSync(join(home, "Documents", "proj"), { recursive: true });
    symlinkSync(join(home, "Documents", "proj"), join(base, "docs-link"));
    const marker = join(base, "guarded-ran");
    const fake = join(base, "fake-git-guarded");
    writeFileSync(fake, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
    chmodSync(fake, 0o755);
    const guard = createPrivacyGuard({ platform: "darwin", home });
    for (const dir of [join(home, "Documents", "proj"), join(home, "documents", "proj"), join(base, "docs-link")]) {
      expect(await runGit(dir, STATUS_CALL, { timeoutMs: 5_000, git: fake, guard }), dir).toBeNull();
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("runs git in the real folder an allowed symlink names", async () => {
    symlinkSync(repo, join(base, "repo-link"));
    const fake = join(base, "fake-git-args");
    writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do echo "$a"; done\n');
    chmodSync(fake, 0o755);
    const guard = createPrivacyGuard({ platform: "darwin", home: join(base, "home") });
    const result = await runGit(join(base, "repo-link"), INDEX_CALL, { timeoutMs: 5_000, git: fake, guard });
    expect(result!.stdout.split("\n").slice(1, 3)).toEqual(["-C", repo]);
  });

  test.runIf(process.platform === "darwin")("by default guards the real home's protected folders without touching them", async () => {
    const marker = join(base, "default-ran");
    const fake = join(base, "fake-git-default");
    writeFileSync(fake, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
    chmodSync(fake, 0o755);
    expect(await runGit(join(homedir(), "Documents"), STATUS_CALL, { timeoutMs: 5_000, git: fake })).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });
});

describe("listWorktrees", () => {
  test("lists the main checkout and every linked worktree", async () => {
    const worktrees = await listWorktrees(repo, { timeoutMs: 10_000 });
    // The main checkout first, then git's own order (by path).
    expect(worktrees!.map((w) => [w.path, w.branch, w.main])).toEqual([
      [repo, "main", true],
      [join(base, "outside-wt"), "wt2", false],
      [join(repo, ".claude", "worktrees", "wt1"), "wt1", false],
    ]);
    expect(worktrees!.every((w) => /^[0-9a-f]{40}$/.test(w.head ?? ""))).toBe(true);
  });

  test("reports a worktree whose folder is gone as prunable, and never prunes it", async () => {
    const gone = join(base, "gone-wt");
    git(repo, "worktree", "add", "-q", gone, "-b", "wt3");
    rmSync(gone, { recursive: true, force: true });
    const worktrees = await listWorktrees(repo, { timeoutMs: 10_000 });
    expect(worktrees!.find((w) => w.path === gone)?.prunable).toBe(true);
    expect(existsSync(join(repo, ".git", "worktrees", "gone-wt"))).toBe(true);
  });

  test("a folder that is not a repository is null", async () => {
    mkdirSync(join(base, "plain"), { recursive: true });
    expect(await listWorktrees(join(base, "plain"), { timeoutMs: 10_000 })).toBeNull();
  });
});

describe("ignoredDirectories", () => {
  test("names each top-most ignored directory once, relative to the worktree, without descending", async () => {
    expect(await ignoredDirectories(repo, { timeoutMs: 10_000 })).toEqual([
      ".claude/worktrees",
      "crates/app/target",
      "dist",
      "node_modules",
      "packages/web/node_modules",
    ]);
    touch(join(repo, ".claude", "worktrees", "wt1", "node_modules", "q", "i.js"));
    expect(await ignoredDirectories(join(repo, ".claude", "worktrees", "wt1"), { timeoutMs: 10_000 })).toEqual([
      "node_modules",
    ]);
  });
});

describe("no filter a repository configures ever runs", () => {
  const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

  /** A repository whose README.md a clean or process filter would run on, named by info/attributes, with README.md stat-dirty. */
  function filtered(name: string, kind: "clean" | "process"): { dir: string; marker: string } {
    const dir = join(base, name);
    const marker = join(base, `${name}-MARK`);
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    touch(join(dir, "README.md"), "fixture\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
    git(dir, "worktree", "add", "-q", join(base, `${name}-wt`), "-b", "side");
    const command = kind === "clean" ? `sh -c 'touch ${marker}; cat'` : join(base, `${name}-process-filter`);
    if (kind === "process") {
      writeFileSync(command, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
      chmodSync(command, 0o755);
    }
    git(dir, "config", `filter.mark.${kind}`, command);
    touch(join(dir, ".git", "info", "attributes"), "* filter=mark\n");
    const old = new Date(Date.now() - 86_400_000);
    utimesSync(join(dir, "README.md"), old, old);
    return { dir, marker };
  }

  for (const kind of ["clean", "process"] as const) {
    test(`a ${kind} filter named by info/attributes: status runs nothing and answers nothing; every other subcommand runs and the filter never does`, async () => {
      const { dir, marker } = filtered(`attrs-${kind}`, kind);
      // Plain git runs it: the fixture is live. An older one fails with a filter that says nothing.
      spawnSync("git", ["status", "--porcelain"], { cwd: dir, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);
      utimesSync(join(dir, "README.md"), new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000));
      const options = { timeoutMs: 10_000 };
      expect(await runGit(dir, STATUS_CALL, options)).toBeNull();
      for (const args of [
        ["ls-files", "-v", "-s", "-z"],
        ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
        ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"],
        ["rev-list", "--count", headOf(dir), "--not", "--remotes"],
        ["merge-base", "--is-ancestor", headOf(dir), "refs/heads/main"],
        ["check-ignore", "-q", "--", "README.md"],
        ["for-each-ref", REFS_FORMAT, "refs/remotes", "refs/heads/main"],
        ["worktree", "list", "--porcelain", "-z"],
      ]) {
        const result = await runGit(dir, args, options);
        expect(result, args.join(" ")).not.toBeNull();
      }
      expect(await ignoredDirectories(dir, options)).not.toBeNull();
      expect(await listWorktrees(dir, options)).not.toBeNull();
      expect(existsSync(marker)).toBe(false);
      // Without info/attributes, status answers, and still runs no filter named by .gitattributes.
      rmSync(join(dir, ".git", "info", "attributes"));
      touch(join(dir, ".gitattributes"), "* filter=mark\n");
      utimesSync(join(dir, "README.md"), new Date(Date.now() - 3 * 86_400_000), new Date(Date.now() - 3 * 86_400_000));
      expect((await runGit(dir, STATUS_CALL, options))?.status).toBe(0);
      expect(existsSync(marker)).toBe(false);
    });
  }

  test("status in a linked worktree checks its own git dir and the common one", async () => {
    const { dir, marker } = filtered("attrs-linked", "clean");
    const linked = join(base, "attrs-linked-wt");
    utimesSync(join(linked, "README.md"), new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
    expect(await runGit(linked, STATUS_CALL, { timeoutMs: 10_000 })).toBeNull();
    rmSync(join(dir, ".git", "info", "attributes"));
    expect((await runGit(linked, STATUS_CALL, { timeoutMs: 10_000 }))?.status).toBe(0);
    touch(join(dir, ".git", "worktrees", "attrs-linked-wt", "info", "attributes"), "* filter=mark\n");
    expect(await runGit(linked, STATUS_CALL, { timeoutMs: 10_000 })).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  test("guardedContentAllowed is the precondition status runs under, and answers as status does", async () => {
    const { dir, marker } = filtered("attrs-allowed", "clean");
    const linked = join(base, "attrs-allowed-wt");
    const wide = join(base, "attrs-allowed-sha256");
    mkdirSync(wide);
    git(wide, "init", "-q", "--object-format=sha256", "-b", "main");
    const options = { timeoutMs: 10_000 };
    const agrees = async (at: string, allowed: boolean) => {
      expect(await guardedContentAllowed(at, options), at).toBe(allowed);
      expect((await runGit(at, STATUS_CALL, options)) !== null, at).toBe(allowed);
    };
    // info/attributes in the main checkout's git dir: the common dir of the linked worktree too.
    await agrees(dir, false);
    await agrees(linked, false);
    rmSync(join(dir, ".git", "info", "attributes"));
    await agrees(dir, true);
    await agrees(linked, true);
    // In the linked worktree's own git dir only.
    touch(join(dir, ".git", "worktrees", "attrs-allowed-wt", "info", "attributes"), "* filter=mark\n");
    await agrees(linked, false);
    await agrees(dir, true);
    // A SHA-256 repository, where the empty tree's name is no object's.
    await agrees(wide, false);
    // A folder git names no repository for.
    const plain = join(base, "attrs-allowed-plain");
    mkdirSync(plain);
    expect(await guardedContentAllowed(plain, { ...options, ceiling: base })).toBe(false);
    // A guard that keeps a git dir.
    const real = createPrivacyGuard({ platform: "darwin", home: base });
    const keepsCommon = { resolve: (at: string) => (at === join(dir, ".git") ? null : real.resolve(at)) };
    expect(await guardedContentAllowed(dir, options, keepsCommon)).toBe(false);
    expect(await guardedContentAllowed(dir, { ...options, guard: keepsCommon })).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  test("a git without --attr-source gives no answer", async () => {
    const old = join(base, "old-git");
    writeFileSync(old, '#!/bin/sh\ncase "$1" in --attr-source=*) echo "unknown option: $1" >&2; exit 129;; esac\nexec git "$@"\n');
    chmodSync(old, 0o755);
    expect(await runGit(repo, INDEX_CALL, { timeoutMs: 5_000, git: old })).toBeNull();
    expect(await runGit(repo, STATUS_CALL, { timeoutMs: 5_000, git: old })).toBeNull();
    // And is told from a git that fails for another reason, and from a folder nothing runs in.
    expect(await refusesAttrSource(repo, { timeoutMs: 5_000, git: old })).toBe(true);
    expect(await refusesAttrSource(repo, { timeoutMs: 5_000 })).toBe(false);
    expect(await refusesAttrSource(join(base, "no-such-folder"), { timeoutMs: 5_000, git: old })).toBe(false);
    expect(await refusesAttrSource(repo, { timeoutMs: 5_000, git: old, guard: { resolve: () => null } })).toBe(false);
    expect(await refusesAttrSource(repo, { timeoutMs: 5_000, git: join(base, "no-such-git") })).toBe(false);
    expect(EMPTY_TREE).toMatch(/^[0-9a-f]{40}$/);
    expect(EMPTY_TREE_SHA1).toBe(EMPTY_TREE);
    expect(GUARDED_OBJECT_FORMAT).toBe("sha1");
  });

  test("re-check of f36423d8, mutant GB15: a git that names its dirs as relative paths runs no status, and a filter named by info/attributes never runs", async () => {
    const { dir, marker } = filtered("attrs-relative", "clean");
    const log = join(base, "attrs-relative-calls");
    const facts = "rev-parse --path-format=absolute --git-dir --git-common-dir --show-object-format";
    // A relative path would be read from this process's folder, not the repository's: `.` is a folder there holding no
    // info/attributes, so read that way the repository's own info/attributes would go unseen and the filter would run.
    expect(existsSync(join(process.cwd(), "info", "attributes"))).toBe(false);
    for (const [index, dirs] of [[".", join(dir, ".git")], [join(dir, ".git"), "."], [".", "."], [".git", ".git"]].entries()) {
      const fake = join(base, `relative-git-${index}`);
      writeFileSync(
        fake,
        `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\ncase "$*" in *"${facts}"*) printf '%s\\n%s\\nsha1\\n' ${JSON.stringify(dirs[0])} ${JSON.stringify(dirs[1])};; *) exec git "$@";; esac\n`,
      );
      chmodSync(fake, 0o755);
      rmSync(log, { force: true });
      expect(await runGit(dir, STATUS_CALL, { timeoutMs: 10_000, git: fake }), dirs.join(" ")).toBeNull();
      expect(readFileSync(log, "utf8").trim().split("\n"), dirs.join(" ")).toHaveLength(1);
      expect(existsSync(marker), dirs.join(" ")).toBe(false);
      // The privacy guard refuses any relative path, which alone would refuse these; the check holds without it too.
      const lenient = { resolve: (path: string) => resolvePath(path) };
      rmSync(log, { force: true });
      expect(await runGit(dir, STATUS_CALL, { timeoutMs: 10_000, git: fake, guard: lenient }), `${dirs.join(" ")}, lenient guard`).toBeNull();
      expect(readFileSync(log, "utf8").trim().split("\n"), `${dirs.join(" ")}, lenient guard`).toHaveLength(1);
      expect(existsSync(marker), `${dirs.join(" ")}, lenient guard`).toBe(false);
    }
  });

  test("a git whose check names clean dirs and sha1 but exits non-zero runs no status", async () => {
    const clean = join(base, "attrs-exit");
    mkdirSync(clean);
    git(clean, "init", "-q", "-b", "main");
    touch(join(clean, "a.txt"), "a\n");
    const log = join(base, "attrs-exit-calls");
    const facts = "rev-parse --path-format=absolute --git-dir --git-common-dir --show-object-format";
    const dot = JSON.stringify(join(clean, ".git"));
    const fake = join(base, "exit-git");
    writeFileSync(fake, `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\ncase "$*" in *"${facts}"*) printf '%s\\n%s\\nsha1\\n' ${dot} ${dot}; exit 1;; *) exec git "$@";; esac\n`);
    chmodSync(fake, 0o755);
    expect(await guardedContentAllowed(clean, { timeoutMs: 10_000 })).toBe(true);
    expect(await guardedContentAllowed(clean, { timeoutMs: 10_000, git: fake })).toBe(false);
    rmSync(log, { force: true });
    expect(await runGit(clean, STATUS_CALL, { timeoutMs: 10_000, git: fake })).toBeNull();
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  });

  /** The module's git, and Homebrew's and Apple's where this machine has them. */
  const GITS: ReadonlyArray<string | undefined> = [undefined, ...["/opt/homebrew/bin/git", "/usr/bin/git"].filter((path) => existsSync(path))];
  const STATUS = STATUS_CALL;
  /** The one call that reads work tree content. */
  const CONTENT_CALLS: ReadonlyArray<readonly string[]> = [STATUS];
  /** Calls that read no work tree file's content: the rest of the ledger's calls, `-m` after `--` a path, `head` the commit asked about. */
  const otherCalls = (head: string): ReadonlyArray<readonly string[]> => [
    ["ls-files", "-v", "-s", "-z"],
    ["ls-files", "-z", "--", "-m"],
    ["ls-files", "--error-unmatch", "--", "a.txt"],
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"],
    ["rev-list", "--count", head, "--not", "--remotes"],
    ["merge-base", "--is-ancestor", head, "refs/heads/main"],
    ["check-ignore", "-q", "--", "a.txt"],
    ["for-each-ref", REFS_FORMAT, "refs/remotes", "refs/heads/main"],
    ["worktree", "list", "--porcelain", "-z"],
  ];
  /** The reader's own command line and environment, run with nothing in front of it: what would happen with no guard. */
  const unguarded = (dir: string, args: readonly string[], binary = "git") =>
    execFileSync(binary, [...GIT_GLOBAL_ARGS, "-C", dir, ...GIT_CONFIG_ARGS, ...args], { stdio: "ignore", env: { PATH: process.env.PATH ?? "", ...GIT_ENVIRONMENT } });

  /**
   * A repository of one committed file a filter is named for by a committed
   * `.gitattributes`, the filter configured, and the file's times a day ahead
   * of the index, so git must read its content to say whether it changed.
   */
  function armed(name: string, format: "sha1" | "sha256", kind: "clean" | "process"): { dir: string; marker: string; head: string } {
    const dir = join(base, name);
    const marker = join(base, `${name}-MARK`);
    mkdirSync(dir);
    git(dir, "init", "-q", `--object-format=${format}`, "-b", "main");
    touch(join(dir, "a.txt"));
    touch(join(dir, ".gitattributes"), "* filter=mark\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "a");
    const command = kind === "clean" ? `sh -c 'touch ${marker}; cat'` : join(base, `${name}-process-filter`);
    if (kind === "process") {
      writeFileSync(command, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
      chmodSync(command, 0o755);
    }
    git(dir, "config", `filter.mark.${kind}`, command);
    const ahead = new Date(Date.now() + 86_400_000);
    for (const file of ["a.txt", ".gitattributes"]) utimesSync(join(dir, file), ahead, ahead);
    const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
    return { dir, marker, head };
  }

  /** The seven ways the re-check planted a ref named as the SHA-1 empty tree. */
  const PLANTED: ReadonlyArray<readonly [string, (dir: string, head: string) => void]> = [
    ["git branch", (dir) => git(dir, "branch", EMPTY_TREE)],
    ["git tag", (dir) => git(dir, "tag", EMPTY_TREE)],
    ["update-ref under refs/heads", (dir, head) => git(dir, "update-ref", `refs/heads/${EMPTY_TREE}`, head)],
    ["update-ref under refs/remotes", (dir, head) => git(dir, "update-ref", `refs/remotes/${EMPTY_TREE}`, head)],
    ["a file under refs/", (dir, head) => writeFileSync(join(dir, ".git", "refs", EMPTY_TREE), `${head}\n`)],
    ["a file at the top of the git dir", (dir, head) => writeFileSync(join(dir, ".git", EMPTY_TREE), `${head}\n`)],
    ["a packed-refs line", (dir, head) => writeFileSync(join(dir, ".git", "packed-refs"), `# pack-refs with: peeled fully-peeled sorted \n${head} refs/heads/${EMPTY_TREE}\n`)],
  ];

  describe("re-check of 7ac8bebc, finding 2: a ref named as the SHA-1 empty tree", () => {
    for (const kind of ["clean", "process"] as const) {
      for (const [index, [how, plant]] of PLANTED.entries()) {
        test(`in a SHA-256 repository, planted by ${how}, it would give a ${kind} filter its attributes: no call that reads content runs, and the filter never does`, async () => {
          const { dir, marker, head } = armed(`planted-256-${kind}-${index}`, "sha256", kind);
          plant(dir, head);
          const options = { timeoutMs: 10_000 };
          for (const binary of GITS) {
            // The hole is real: the reader's own command line, with no guard in front, runs the filter.
            try {
              unguarded(dir, STATUS, binary);
            } catch {
              // A process filter that exits makes git fail; the marker says it ran.
            }
            expect(existsSync(marker), `${binary}: armed`).toBe(true);
            rmSync(marker);
            for (const args of CONTENT_CALLS) expect(await runGit(dir, args, { ...options, ...(binary === undefined ? {} : { git: binary }) }), `${binary}: ${args.join(" ")}`).toBeNull();
            expect(existsSync(marker), `${binary}: content calls`).toBe(false);
            for (const args of otherCalls(head)) expect(await runGit(dir, args, { ...options, ...(binary === undefined ? {} : { git: binary }) }), `${binary}: ${args.join(" ")}`).not.toBeNull();
            expect(await ignoredDirectories(dir, options)).not.toBeNull();
            expect(await listWorktrees(dir, options)).not.toBeNull();
            expect(existsSync(marker), `${binary}: other calls`).toBe(false);
          }
        });
      }

      test(`in a SHA-1 repository the same ref, planted all seven ways at once, changes nothing: status answers and a ${kind} filter never runs`, async () => {
        const { dir, marker, head } = armed(`planted-1-${kind}`, "sha1", kind);
        for (const [, plant] of PLANTED) plant(dir, head);
        for (const binary of GITS) {
          // The filter is live: plain git, reading the work tree's own attributes, runs it.
          try {
            execFileSync(binary ?? "git", ["status", "--porcelain"], { cwd: dir, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
          } catch {
            // A process filter that exits makes git fail; the marker says it ran.
          }
          expect(existsSync(marker), `${binary}: armed`).toBe(true);
          rmSync(marker);
          // The reader's command line names the empty tree there, ref or no ref, so nothing is armed without the guard either.
          unguarded(dir, STATUS, binary);
          expect(existsSync(marker), `${binary}: unguarded`).toBe(false);
          const options = { timeoutMs: 10_000, ...(binary === undefined ? {} : { git: binary }) };
          for (const args of CONTENT_CALLS) expect((await runGit(dir, args, options))?.status, `${binary}: ${args.join(" ")}`).toBe(0);
          // The file's time differs from the index's and its content does not: read without converting, nothing changed.
          expect((await runGit(dir, STATUS, options))?.stdout.split("\0").filter((record) => record.length > 0 && !record.startsWith("# "))).toEqual([]);
          for (const args of otherCalls(head)) expect(await runGit(dir, args, options), `${binary}: ${args.join(" ")}`).not.toBeNull();
          expect(existsSync(marker), `${binary}: guarded`).toBe(false);
        }
      });
    }

    test("in a SHA-256 repository with no such ref, no call that reads content runs either, whatever the file's times; every other call answers", async () => {
      const options = { timeoutMs: 10_000 };
      for (const [name, ms] of [["sha256-ahead", 86_400_000], ["sha256-behind", -86_400_000]] as const) {
        const { dir, marker, head } = armed(name, "sha256", "clean");
        const when = new Date(Date.now() + ms);
        for (const file of ["a.txt", ".gitattributes"]) utimesSync(join(dir, file), when, when);
        // The filter is live: plain git, reading the work tree's own attributes, runs it.
        execFileSync("git", ["status", "--porcelain"], { cwd: dir, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
        expect(existsSync(marker), name).toBe(true);
        rmSync(marker);
        // Plain git refreshed the index, so settle the times apart from it again.
        for (const file of ["a.txt", ".gitattributes"]) utimesSync(join(dir, file), new Date(when.getTime() + 3_600_000), new Date(when.getTime() + 3_600_000));
        for (const args of CONTENT_CALLS) expect(await runGit(dir, args, options), `${name}: ${args.join(" ")}`).toBeNull();
        for (const args of otherCalls(head)) expect(await runGit(dir, args, options), `${name}: ${args.join(" ")}`).not.toBeNull();
        expect(existsSync(marker), name).toBe(false);
      }
    });

    test("the format is asked in the one call that names the git dirs, and a format git does not name as sha1 runs nothing after it", async () => {
      const log = join(base, "format-log");
      const fake = (name: string, format: string): string => {
        const path = join(base, name);
        // Answers the facts call with two dirs and a format, and logs every call it gets.
        writeFileSync(
          path,
          `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\ncase "$*" in *rev-parse*--show-object-format*) printf '%s\\n%s\\n${format}' ${JSON.stringify(join(repo, ".git"))} ${JSON.stringify(join(repo, ".git"))};; *) echo ran;; esac\n`,
        );
        chmodSync(path, 0o755);
        return path;
      };
      const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
      const facts = "rev-parse --path-format=absolute --git-dir --git-common-dir --show-object-format";
      expect((await runGit(repo, STATUS, { timeoutMs: 5_000, git: fake("fake-sha1", "sha1\\n") }))?.stdout).toBe("ran\n");
      expect(calls().map((line) => line.split("core.attributesFile=/dev/null ")[1])).toEqual([facts, STATUS.join(" ")]);
      for (const [index, format] of ["sha256\\n", "\\n", "", "SHA1\\n", "sha1 \\n", "sha12\\n", "sha256\\nsha1\\n"].entries()) {
        rmSync(log);
        expect(await runGit(repo, STATUS, { timeoutMs: 5_000, git: fake(`fake-format-${index}`, format) }), JSON.stringify(format)).toBeNull();
        expect(calls().map((line) => line.split("core.attributesFile=/dev/null ")[1]), JSON.stringify(format)).toEqual([facts]);
      }
      // A call that reads no content asks nothing first.
      rmSync(log);
      expect((await runGit(repo, INDEX_CALL, { timeoutMs: 5_000, git: fake("fake-other", "sha256\\n") }))?.stdout).toBe("ran\n");
      expect(calls()).toHaveLength(1);
    });

    test("ls-files asked for modified files, in any spelling, is no ledger call: it never runs, guarded or not", async () => {
      const { dir, marker } = filtered("attrs-modified", "clean");
      const modified = [["ls-files", "-m"], ["ls-files", "--modified", "-z"], ["ls-files", "--mod"], ["ls-files", "--m"], ["ls-files", "-vm"], ["ls-files", "-zm", "--", "a.txt"]];
      for (const attributes of [true, false]) {
        if (!attributes) rmSync(join(dir, ".git", "info", "attributes"));
        for (const args of modified) expect(await runGit(dir, args, { timeoutMs: 10_000 }), args.join(" ")).toBeNull();
      }
      expect(existsSync(marker)).toBe(false);
    });
  });

  describe("re-check of 4f3e21cb: a path holding a newline", () => {
    /**
     * A repository at `<prefix>/a\n<decoy>\nsha1\n/c`. Git prints its dirs as they
     * are, so the first three lines of the facts call read `<prefix>/a`, the
     * decoy, and `sha1`: two real folders with no info/attributes, and the
     * format the guard asks for. The filter is armed through the work tree's
     * committed attributes (`tree`) or the git dir's info/attributes (`info`).
     */
    function shifted(name: string, format: "sha1" | "sha256", kind: "clean" | "process", via: "tree" | "info"): { dir: string; marker: string; head: string } {
      const prefix = join(base, name);
      const decoy = join(base, `${name}-decoy`);
      mkdirSync(join(prefix, "a"), { recursive: true });
      mkdirSync(decoy);
      const dir = `${prefix}/a\n${decoy}\nsha1\n/c`;
      const marker = join(base, `${name}-MARK`);
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", `--object-format=${format}`, "-b", "main");
      touch(join(dir, "a.txt"));
      if (via === "tree") touch(join(dir, ".gitattributes"), "* filter=mark\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "a");
      if (via === "info") touch(join(dir, ".git", "info", "attributes"), "* filter=mark\n");
      const command = kind === "clean" ? `sh -c 'touch ${marker}; cat'` : join(base, `${name}-process-filter`);
      if (kind === "process") {
        writeFileSync(command, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
        chmodSync(command, 0o755);
      }
      git(dir, "config", `filter.mark.${kind}`, command);
      const ahead = new Date(Date.now() + 86_400_000);
      for (const file of ["a.txt", ".gitattributes"]) if (existsSync(join(dir, file))) utimesSync(join(dir, file), ahead, ahead);
      const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
      return { dir, marker, head };
    }

    for (const kind of ["clean", "process"] as const) {
      for (const [format, via] of [["sha1", "info"], ["sha256", "tree"]] as const) {
        test(`a ${format} repository whose path reads as two clean dirs and sha1 runs no call that reads content, and a ${kind} filter never runs`, async () => {
          const { dir, marker, head } = shifted(`nl-${format}-${kind}`, format, kind, via);
          // In the SHA-256 one the ref named as the empty tree is planted, so the reader's attribute source is that ref's tree.
          if (format === "sha256") git(dir, "branch", EMPTY_TREE, head);
          for (const binary of GITS) {
            const options = { timeoutMs: 10_000, ...(binary === undefined ? {} : { git: binary }) };
            // The shape is the one described: the first three lines are the two folders and sha1.
            const facts = execFileSync(binary ?? "git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-object-format"], {
              encoding: "utf8",
              env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
            });
            expect(facts.split("\n").slice(0, 3), `${binary}`).toEqual([join(base, `nl-${format}-${kind}`, "a"), join(base, `nl-${format}-${kind}-decoy`), "sha1"]);
            expect(facts.trim().split("\n").at(-1)).toBe(format);
            // The hole is real: the reader's own command line, with no guard in front, runs the filter.
            try {
              unguarded(dir, STATUS, binary);
            } catch {
              // A process filter that exits makes git fail; the marker says it ran.
            }
            expect(existsSync(marker), `${binary}: armed`).toBe(true);
            rmSync(marker);
            for (const args of CONTENT_CALLS) expect(await runGit(dir, args, options), `${binary}: ${args.join(" ")}`).toBeNull();
            expect(existsSync(marker), `${binary}: content calls`).toBe(false);
            // Calls that read no content still answer there.
            expect((await runGit(dir, ["rev-list", "--count", head, "--not", "--remotes"], options))?.stdout).toBe("1\n");
            expect(existsSync(marker), `${binary}: other calls`).toBe(false);
          }
        });
      }
    }

    test("revParseLines reads an answer only at the asked count, each line ended and none empty", () => {
      expect(revParseLines("/a\n/b\nsha1\n", 3)).toEqual(["/a", "/b", "sha1"]);
      for (const stdout of ["/a\n/b\nsha1", "/a\n/b\nsha1\n\n", "/a\n/b\n", "/a\n/b\nsha1\n/c\n", "/a\n\nsha1\n", "\n/b\nsha1\n", "", "\n", "/a\n/b\nsha1\nx"]) {
        expect(revParseLines(stdout, 3), JSON.stringify(stdout)).toBeNull();
      }
    });

    test("a worktree at a path holding a newline is listed at that whole path, never at its prefix or at a path inside it", async () => {
      const main = join(base, "nl-wt-main");
      mkdirSync(main);
      git(main, "init", "-q", "-b", "main");
      git(main, "commit", "-q", "--allow-empty", "-m", "a");
      const decoy = join(base, "nl-wt-decoy");
      mkdirSync(decoy);
      const odd = `${join(base, "nl-wt", "x")}\nHEAD 0000\nbranch refs/heads/forged\n\nworktree ${decoy}`;
      git(main, "worktree", "add", "-q", "--detach", odd);
      git(main, "worktree", "lock", "--reason", `held\n\nworktree ${decoy}`, odd);
      // Without -z git names a worktree at the prefix, with a forged head and branch, and another at the decoy.
      const plain = execFileSync("git", ["-C", main, "worktree", "list", "--porcelain"], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
      expect(plain).toContain(`worktree ${join(base, "nl-wt", "x")}\nHEAD 0000\nbranch refs/heads/forged\n\nworktree ${decoy}\nHEAD `);
      for (const binary of GITS) {
        const listed = await listWorktrees(main, { timeoutMs: 10_000, ...(binary === undefined ? {} : { git: binary }) });
        expect(listed?.map((w) => [w.path, w.branch, w.main, w.locked]), `${binary}`).toEqual([
          [main, "main", true, false],
          [odd, null, false, true],
        ]);
        expect(listed!.every((w) => /^[0-9a-f]{40}$/.test(w.head ?? "")), `${binary}`).toBe(true);
      }
    });

    test("a worktree listing is read only in the -z shape", () => {
      const block = (path: string, ...fields: string[]) => [`worktree ${path}`, ...fields, ""].join("\0") + "\0";
      const two = block("/r", "HEAD 1111", "branch refs/heads/main") + block("/r/x\ny", "HEAD 2222", "detached", "locked why\nnot", "prunable gone");
      expect(parseWorktreeList(two)).toEqual([
        { path: "/r", head: "1111", branch: "main", main: true, bare: false, locked: false, prunable: false },
        { path: "/r/x\ny", head: "2222", branch: null, main: false, bare: false, locked: true, prunable: true },
      ]);
      expect(parseWorktreeList("")).toEqual([]);
      for (const stdout of [
        // The shape without -z.
        "worktree /r\nHEAD 1111\nbranch refs/heads/main\n\n",
        // Cut short: the last field, or the last worktree, not ended.
        two.slice(0, -1),
        two.slice(0, -2),
        `${two}worktree /s\0HEAD 3333`,
        // Whole blocks, then a path with no NUL after it: a new worktree cut short, never one to drop (mutant C9).
        `${two}worktree /s`,
        // A block that does not start with its path, an empty block, and a stray empty field.
        "HEAD 1111\0worktree /r\0\0",
        `\0${two}`,
        `${two}\0`,
      ]) {
        expect(parseWorktreeList(stdout), JSON.stringify(stdout)).toBeNull();
      }
    });
  });
});

describe("U6b fix 2: no git call here fetches, and no tool outlives its deadline", () => {
  /** The module's git, and Homebrew's where this machine has it. */
  const GITS: ReadonlyArray<string | undefined> = [undefined, ...(existsSync("/opt/homebrew/bin/git") ? ["/opt/homebrew/bin/git"] : [])];
  let source = "";

  /** A repository whose branch `other` renames a file, served to a blobless clone over file://. */
  function servedSource(): string {
    if (source !== "") return source;
    source = join(base, "lazy-source");
    mkdirSync(source);
    git(source, "init", "-q", "-b", "main");
    for (const n of [1, 2, 3]) touch(join(source, `f${n}.txt`), `line ${n}\nmore text ${n}\n`);
    git(source, "add", "-A");
    git(source, "commit", "-q", "-m", "one");
    git(source, "switch", "-q", "-c", "other");
    git(source, "mv", "f1.txt", "g1.txt");
    touch(join(source, "g1.txt"), "line 1\nmore text 1\nx\n");
    git(source, "commit", "-q", "-a", "-m", "two");
    git(source, "switch", "-q", "main");
    git(source, "config", "uploadpack.allowFilter", "true");
    return source;
  }

  /**
   * A blobless clone moved with `reset --soft` onto `other`, so status sees a
   * staged rename whose old blob was never fetched, and whose upload-pack
   * command leaves a marker if git ever fetches.
   */
  function lazyClone(name: string, repoConfig: Record<string, string> = {}): { dir: string; marker: string; packs: () => string[] } {
    const dir = join(base, name);
    const marker = join(base, `${name}-MARK`);
    git(base, "clone", "-q", "--filter=blob:none", `file://${servedSource()}`, dir);
    git(dir, "reset", "-q", "--soft", "origin/other");
    git(dir, "config", "remote.origin.uploadpack", `touch '${marker}'; git-upload-pack`);
    for (const [key, value] of Object.entries(repoConfig)) git(dir, "config", key, value);
    const packs = () => readdirSync(join(dir, ".git", "objects", "pack")).sort();
    return { dir, marker, packs };
  }

  test("plain git fetches the missing blob and runs the repository's upload-pack: the fixture is live", () => {
    const { dir, marker, packs } = lazyClone("lazy-armed");
    const before = packs();
    execFileSync("git", ["status", "--porcelain=v2", "-z"], { cwd: dir, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    expect(existsSync(marker)).toBe(true);
    expect(packs()).not.toEqual(before);
  });

  for (const binary of GITS) {
    test(`status that would fetch a missing object gives no answer, runs nothing, and writes nothing (${binary ?? "the module's git"})`, async () => {
      const { dir, marker, packs } = lazyClone(`lazy-${binary === undefined ? "module" : "brew"}`);
      const before = packs();
      expect(await runGit(dir, ["status", "--porcelain=v2", "-z"], { timeoutMs: 10_000, ...(binary === undefined ? {} : { git: binary }) })).toBeNull();
      expect(existsSync(marker)).toBe(false);
      expect(packs()).toEqual(before);
    });
  }

  test("each guard holds alone, even where the repository allows its own transport", async () => {
    // As a git that ignores one of the two variables would run.
    for (const dropped of ["GIT_NO_LAZY_FETCH", "GIT_ALLOW_PROTOCOL"]) {
      const { dir, marker, packs } = lazyClone(`lazy-without-${dropped}`, { "protocol.file.allow": "always", "protocol.allow": "always" });
      const without = join(base, `git-without-${dropped}`);
      writeFileSync(without, `#!/bin/sh\nunset ${dropped}\nexec git "$@"\n`);
      chmodSync(without, 0o755);
      const before = packs();
      expect(await runGit(dir, ["status", "--porcelain=v2", "-z"], { timeoutMs: 10_000, git: without }), dropped).toBeNull();
      expect(existsSync(marker), dropped).toBe(false);
      expect(packs(), dropped).toEqual(before);
    }
  });

  /**
   * A tool that leaves a child holding its stdout and, once that child runs,
   * records its pid: the tool's ready signal. It exits at once, or waits for
   * the child. It is run once with `warm` before any call is timed, so a timed
   * call does not pay for the script's first start.
   */
  function holdingTool(name: string, waits: boolean): { tool: string; pidFile: string } {
    const tool = join(base, name);
    const pidFile = join(base, `${name}.pid`);
    writeFileSync(tool, `#!/bin/sh\n[ "$1" = warm ] && exit 0\nsleep 8 &\necho $! > '${pidFile}'\n${waits ? "wait\n" : "exit 0\n"}`);
    chmodSync(tool, 0o755);
    execFileSync(tool, ["warm"]);
    return { tool, pidFile };
  }

  /** The pid a tool recorded, or null while it has not recorded one. */
  function readyPid(pidFile: string): number | null {
    try {
      const text = readFileSync(pidFile, "utf8").trim();
      return /^[1-9]\d*$/.test(text) ? Number(text) : null;
    } catch {
      return null;
    }
  }

  /** Whether a process this test started is dead: gone, or a zombie its parent has not reaped yet. Waits up to two seconds. */
  async function gone(pid: number): Promise<boolean> {
    for (let i = 0; i < 40; i += 1) {
      let state: string;
      try {
        state = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
      } catch {
        // ps exits 1 when there is no such process.
        return true;
      }
      if (state.length === 0 || state.startsWith("Z")) return true;
      await new Promise((settle) => setTimeout(settle, 50));
    }
    return false;
  }

  for (const waits of [false, true]) {
    test(`a git whose child keeps stdout open is answered by the deadline, and the child is killed (${waits ? "git still running" : "git already gone"})`, async () => {
      const { tool, pidFile } = holdingTool(`holding-git-${waits ? "waits" : "exits"}`, waits);
      // Every run is held to the same 500 ms deadline. Only a run whose tool
      // started its child inside that deadline (it wrote the pid) can show the
      // child killed; a run a loaded machine started too late is run again,
      // never with a longer deadline.
      let child: number | null = null;
      for (let run = 1; run <= 5 && child === null; run += 1) {
        rmSync(pidFile, { force: true });
        const started = Date.now();
        expect(await runGit(repo, INDEX_CALL, { timeoutMs: 500, git: tool })).toBeNull();
        const took = Date.now() - started;
        expect(took).toBeGreaterThanOrEqual(450);
        expect(took).toBeLessThan(2_000);
        expect(liveToolGroupCount()).toBe(0);
        child = readyPid(pidFile);
      }
      expect(child, "the tool never started its child inside the deadline in 5 runs").not.toBeNull();
      expect(await gone(child!)).toBe(true);
    });
  }

  test("an overflow kills the whole group, and every way a call ends leaves no group behind", async () => {
    const pidFile = join(base, "flood.pid");
    const flood = join(base, "flood-tool");
    writeFileSync(flood, `#!/bin/sh\nsleep 8 &\necho $! > '${pidFile}'\nyes\n`);
    chmodSync(flood, 0o755);
    expect(await runCapture(flood, [], { timeoutMs: 5_000, maxBytes: 4_096 })).toBeNull();
    expect(await gone(Number(readFileSync(pidFile, "utf8").trim()))).toBe(true);
    expect(liveToolGroupCount()).toBe(0);
    expect(await runCapture("/bin/echo", ["answered"], { timeoutMs: 5_000 })).toEqual({ status: 0, stdout: "answered\n" });
    expect(liveToolGroupCount()).toBe(0);
    expect(await runCapture(join(base, "no-such-tool"), [], { timeoutMs: 5_000 })).toBeNull();
    expect(liveToolGroupCount()).toBe(0);
  });

  test("a tool runs in the folder it is handed, and otherwise in this process's own", async () => {
    expect(await runCapture("/bin/pwd", [], { timeoutMs: 5_000, cwd: "/" })).toEqual({ status: 0, stdout: "/\n" });
    expect(await runCapture("/bin/pwd", [], { timeoutMs: 5_000, cwd: realpathSync(base) })).toEqual({ status: 0, stdout: `${realpathSync(base)}\n` });
    expect(await runCapture("/bin/pwd", [], { timeoutMs: 5_000 })).toEqual({ status: 0, stdout: `${realpathSync(process.cwd())}\n` });
    // A folder that is not there starts nothing.
    expect(await runCapture("/bin/pwd", [], { timeoutMs: 5_000, cwd: join(base, "no-such-folder") })).toBeNull();
  });

  test("the process's exit kills every live tool group", async () => {
    const { tool, pidFile } = holdingTool("exit-held", true);
    const pending = runCapture(tool, [], { timeoutMs: 30_000 });
    // Wait for the tool's ready signal. No deadline is under test here, so the wait gets its own 20 seconds.
    let child = readyPid(pidFile);
    for (let i = 0; i < 1_000 && child === null; i += 1) {
      await new Promise((settle) => setTimeout(settle, 20));
      child = readyPid(pidFile);
    }
    expect(child, "the tool never started its child").not.toBeNull();
    expect(liveToolGroupCount()).toBe(1);
    expect(process.listeners("exit")).toContain(killLiveToolGroups);
    killLiveToolGroups();
    expect(await pending).toBeNull();
    expect(await gone(child!)).toBe(true);
    expect(liveToolGroupCount()).toBe(0);
  });
});

describe("re-check of f36423d8, finding 5: runGit runs only the calls its callers make", () => {
  const FIXTURE_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const plain = (dir: string, args: readonly string[], input?: string) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: FIXTURE_ENV, ...(input === undefined ? { stdio: ["ignore", "pipe", "ignore"] } : { input }) });

  /**
   * A repository whose head commit carries a gpgsig header, `gpg.program` and
   * `core.alternateRefsCommand` a marker script, an alternates file so
   * `--alternate-refs` asks that command, and `pretty.sig` a pretty format
   * that asks for the signature without naming `%G` in the call.
   */
  function armed(name: string): { dir: string; marker: string; fired: () => boolean } {
    const dir = join(base, `${name}-armed`);
    const other = join(base, `${name}-other`);
    const marker = join(base, `${name}-MARK`);
    const command = join(base, `${name}-command`);
    writeFileSync(command, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
    chmodSync(command, 0o755);
    for (const at of [dir, other]) {
      mkdirSync(at);
      git(at, "init", "-q", "-b", "main");
      touch(join(at, "a.txt"));
      git(at, "add", "-A");
      git(at, "commit", "-q", "-m", "a");
    }
    const raw = plain(dir, ["cat-file", "commit", "HEAD"]);
    const signed = raw.replace(/^(committer [^\n]*\n)/m, "$1gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n -----END PGP SIGNATURE-----\n");
    const oid = plain(dir, ["hash-object", "-t", "commit", "-w", "--stdin"], signed).trim();
    git(dir, "update-ref", "refs/heads/main", oid);
    git(dir, "config", "gpg.program", command);
    git(dir, "config", "log.showSignature", "true");
    git(dir, "config", "pretty.sig", "format:%G?");
    git(dir, "config", "core.alternateRefsCommand", command);
    writeFileSync(join(dir, ".git", "objects", "info", "alternates"), `${join(other, ".git", "objects")}\n`);
    return { dir, marker, fired: () => existsSync(marker) };
  }

  /** The calls the audit found running a command the repository configures. */
  const CONFIGURED: ReadonlyArray<readonly string[]> = [
    ["rev-list", "--alternate-refs", "--count", "HEAD"],
    ["rev-list", "--format=%G?", "-n", "1", "HEAD"],
    ["for-each-ref", "--format=%(signature)", "refs/heads"],
    ["for-each-ref", "--format=%(signature:grade)", "refs/heads"],
    ["rev-list", "--pretty=format:%G?", "-n", "1", "HEAD"],
    ["rev-list", "--pretty=tformat:%GS", "-n", "1", "HEAD"],
    ["rev-list", "--pretty=%GK", "-n", "1", "HEAD"],
    ["rev-list", "--pretty=sig", "-n", "1", "HEAD"],
    ["rev-list", "--format=sig", "-n", "1", "HEAD"],
  ];

  /** One instance of every call the ledger makes, operands filled, `oid` the commit rev-list and merge-base are asked about. */
  const ledgerFor = (oid: string): ReadonlyArray<readonly string[]> => [
    ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"],
    ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"],
    ["ls-files", "-v", "-s", "-z"],
    ["ls-files", "-z", "--", "a.txt"],
    ["ls-files", "--error-unmatch", "--", "a.txt"],
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    ["check-ignore", "-q", "--", "a.txt"],
    ["for-each-ref", "--format=%(refname)%00%(symref)%00%(upstream:remotename)", "refs/remotes"],
    ["for-each-ref", "--format=%(refname)%00%(symref)%00%(upstream:remotename)", "refs/remotes", "refs/heads/main"],
    ["rev-list", "--count", oid, "--not", "--remotes"],
    ["rev-list", "--count", oid, "--not", "--branches", "--tags", "--remotes"],
    ["merge-base", "--is-ancestor", oid, "refs/heads/main"],
    ["worktree", "list", "--porcelain", "-z"],
    ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=all"],
  ];

  test("each configured command is live: plain git runs it", () => {
    const { dir, marker, fired } = armed("f5-live");
    for (const args of CONFIGURED) {
      try {
        plain(dir, args);
      } catch {
        // The marker command exits 1; whether git then fails does not matter.
      }
      expect(fired(), args.join(" ")).toBe(true);
      rmSync(marker);
    }
  });

  test("runGit refuses every one of them without starting git, and runs every ledger call there without the command", async () => {
    const { dir, fired } = armed("f5-refused");
    const spawned = join(base, "f5-spawned");
    const counting = join(base, "f5-counting-git");
    writeFileSync(counting, `#!/bin/sh\necho "$*" >> '${spawned}'\nexec git "$@"\n`);
    chmodSync(counting, 0o755);
    for (const args of CONFIGURED) expect(await runGit(dir, args, { timeoutMs: 10_000, git: counting }), args.join(" ")).toBeNull();
    expect(existsSync(spawned)).toBe(false);
    for (const args of ledgerFor(headOf(dir))) expect(await runGit(dir, args, { timeoutMs: 10_000 }), args.join(" ")).not.toBeNull();
    expect(fired()).toBe(false);
  });

  test("a ledger call with anything added, dropped, reordered, or an operand that is not an object id, a ref or a path after --, starts nothing", async () => {
    const LEDGER = ledgerFor("1".repeat(40));
    const spawned = join(base, "f5-near-spawned");
    const counting = join(base, "f5-near-git");
    writeFileSync(counting, `#!/bin/sh\necho "$*" >> '${spawned}'\nexit 0\n`);
    chmodSync(counting, 0o755);
    const near: string[][] = [];
    for (const call of LEDGER) {
      near.push([...call, "--pretty=sig"], [...call, "--output=x"], call.slice(0, -1));
      if (call.length > 2) near.push([call[0]!, ...call.slice(1).reverse()]);
    }
    near.push(
      ["merge-base", "--is-ancestor", "1".repeat(40), "HEAD~1"],
      ["merge-base", "--is-ancestor", "1".repeat(40), "-x"],
      ["merge-base", "--is-ancestor", "1".repeat(40), "refs/heads/a..b"],
      ["merge-base", "--is-ancestor", "1".repeat(40), "refs/heads/main@{1}"],
      ["merge-base", "--is-ancestor", "1".repeat(40), "refs/heads/main^"],
      ["for-each-ref", "--format=%(refname)%00%(symref)%00%(upstream:remotename)", "refs/remotes", "--sort=-refname"],
      ["for-each-ref", "--format=%(refname)%00%(signature)%00%(upstream:remotename)", "refs/remotes"],
      ["ls-files", "-m"],
      ["ls-files", "--modified", "-z"],
      ["ls-files", "-z", "a.txt"],
      ["check-ignore", "-q", "a.txt"],
      ["worktree", "prune"],
      ["status"],
    );
    const ledger = new Set(LEDGER.map((call) => call.join("\0")));
    for (const args of near.filter((call) => !ledger.has(call.join("\0")))) expect(await runGit(repo, args, { timeoutMs: 5_000, git: counting }), args.join(" ")).toBeNull();
    expect(existsSync(spawned)).toBe(false);
  });

  test("re-check of 167fa204, S4: the guard's own rev-parse is the one call outside LEDGER_CALLS, and a caller asking for it starts nothing", async () => {
    expect(GUARD_CALL).toEqual(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-object-format"]);
    expect(LEDGER_CALLS.some((call) => call.length === GUARD_CALL.length && call.every((slot, index) => slot === GUARD_CALL[index]))).toBe(false);
    const spawned = join(base, "s4-spawned");
    const counting = join(base, "s4-git");
    writeFileSync(counting, `#!/bin/sh\necho "$*" >> '${spawned}'\nexit 0\n`);
    chmodSync(counting, 0o755);
    expect(await runGit(repo, GUARD_CALL, { timeoutMs: 5_000, git: counting })).toBeNull();
    expect(existsSync(spawned)).toBe(false);
    // Asked for status, the guard runs it first, as written.
    await runGit(repo, STATUS_CALL, { timeoutMs: 5_000, git: counting });
    expect(readFileSync(spawned, "utf8").split("\n")[0]).toContain(GUARD_CALL.join(" "));
  });
});

describe("re-check of 167fa204, S1: every call runGit can run goes with optional locks off", () => {
  test("each call in LEDGER_CALLS, and the guard's own, starts git with GIT_OPTIONAL_LOCKS=0", async () => {
    const log = join(base, "s1-locks.txt");
    const recording = join(base, "s1-locks-git");
    writeFileSync(recording, `#!/bin/sh\nprintf '%s %s\\n' "\${GIT_OPTIONAL_LOCKS-unset}" "$*" >> '${log}'\nexec git "$@"\n`);
    chmodSync(recording, 0o755);
    // Each shape filled: a path after `--`, HEAD's object id after `--count` or `--is-ancestor`, a ref anywhere else.
    const oid = headOf(repo);
    const fill = (call: readonly unknown[], index: number) =>
      call[index - 1] === "--" ? "package.json" : call[index - 1] === "--count" || call[index - 1] === "--is-ancestor" ? oid : "refs/heads/main";
    const calls = LEDGER_CALLS.map((call) => call.map((slot, index) => (typeof slot === "string" ? slot : fill(call, index))));
    for (const args of calls) expect(await runGit(repo, args, { timeoutMs: 10_000, git: recording }), args.join(" ")).not.toBeNull();
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toHaveLength(LEDGER_CALLS.length + 1);
    expect(lines.filter((line) => line.includes(GUARD_CALL.join(" ")))).toHaveLength(1);
    for (const line of lines) expect(line.startsWith("0 "), line).toBe(true);
  });
});

describe("re-check of 167fa204, N4: every answer describes the repository's own objects", () => {
  /** The module's git, and Homebrew's and Apple's where this machine has them. */
  const GITS: ReadonlyArray<string | undefined> = [undefined, ...["/opt/homebrew/bin/git", "/usr/bin/git"].filter((path) => existsSync(path))];
  const FIXTURE_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const plain = (dir: string, ...args: string[]): { status: number; stdout: string } => {
    try {
      return { status: 0, stdout: execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: FIXTURE_ENV, stdio: ["ignore", "pipe", "ignore"] }) };
    } catch (error) {
      return { status: (error as { status: number }).status, stdout: "" };
    }
  };
  /** Plain git's calls ask HEAD; the reader's ask the commit status reports, as the ledger does. */
  const COUNT = ["rev-list", "--count", "HEAD", "--not", "--remotes"];
  const ANCESTOR = ["merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main"];
  const asked = (call: readonly string[], oid: string) => call.map((word) => (word === "HEAD" ? oid : word));

  /** X committed and pushed (refs/remotes/origin/main), then A on top of it, unpushed: one commit, not merged. */
  function unpushed(name: string): { dir: string; x: string; a: string } {
    const dir = join(base, `n4-${name}`);
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    touch(join(dir, "f"), "x\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "X");
    const x = plain(dir, "rev-parse", "HEAD").stdout.trim();
    git(dir, "update-ref", "refs/remotes/origin/main", x);
    touch(join(dir, "f"), "a\n");
    git(dir, "commit", "-q", "-a", "-m", "A");
    const a = plain(dir, "rev-parse", "HEAD").stdout.trim();
    return { dir, x, a };
  }

  async function answers(dir: string, binary: string | undefined, head: string): Promise<{ count: string | undefined; ancestor: number | null | undefined; status: string | undefined }> {
    const options = { timeoutMs: 10_000, ...(binary === undefined ? {} : { git: binary }) };
    const count = await runGit(dir, asked(COUNT, head), options);
    const ancestor = await runGit(dir, asked(ANCESTOR, head), options);
    const status = await runGit(dir, STATUS_CALL, options);
    const entries = status?.stdout.split("\0").filter((entry) => entry !== "" && !entry.startsWith("#")).join("|");
    return { count: count?.stdout, ancestor: ancestor?.status, status: entries };
  }
  const TRUE_ANSWER = { count: "1\n", ancestor: 1, status: "" };

  for (const binary of GITS) {
    const label = binary ?? "the module's git";

    test(`a replace ref that makes origin/main a child of HEAD: plain git reads HEAD pushed and merged, runGit reads it as it is (${label})`, async () => {
      const { dir, x, a } = unpushed(`replace-${GITS.indexOf(binary)}`);
      expect(await answers(dir, binary, a)).toEqual(TRUE_ANSWER);
      // X', X's tree with A as its parent, stands in for X.
      const tree = plain(dir, "rev-parse", `${x}^{tree}`).stdout.trim();
      const xPrime = execFileSync("git", ["-C", dir, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", tree, "-p", a, "-m", "X'"], { encoding: "utf8", env: FIXTURE_ENV }).trim();
      git(dir, "replace", x, xPrime);
      expect(plain(dir, ...COUNT).stdout).toBe("0\n");
      expect(plain(dir, ...ANCESTOR).status).toBe(0);
      expect(await answers(dir, binary, a)).toEqual(TRUE_ANSWER);
      git(dir, "config", "core.useReplaceRefs", "true");
      expect(await answers(dir, binary, a)).toEqual(TRUE_ANSWER);
    });

    test(`a replace ref standing origin/main in for HEAD: plain git's status compares the index with origin/main's tree, runGit's with HEAD's (${label})`, async () => {
      const { dir, x, a } = unpushed(`replace-head-${GITS.indexOf(binary)}`);
      git(dir, "replace", a, x);
      expect(plain(dir, "status", "--porcelain=v2", "-z").stdout).toContain("1 M. ");
      expect(await answers(dir, binary, a)).toEqual(TRUE_ANSWER);
    });

    test(`a grafts file giving origin/main HEAD as a parent: plain git reads HEAD pushed and merged, runGit reads it as it is (${label})`, async () => {
      const { dir, x, a } = unpushed(`grafts-${GITS.indexOf(binary)}`);
      writeFileSync(join(dir, ".git", "info", "grafts"), `${x} ${a}\n`);
      expect(plain(dir, ...COUNT).stdout).toBe("0\n");
      expect(plain(dir, ...ANCESTOR).status).toBe(0);
      expect(await answers(dir, binary, a)).toEqual(TRUE_ANSWER);
    });

    test(`re-check of b7316c93, finding 3: a shallow boundary at the remote tip makes a pushed, merged HEAD below it read unpushed and unmerged, which fails closed (${label})`, async () => {
      const { dir, x, a } = unpushed(`shallow-tip-${GITS.indexOf(binary)}`);
      // origin/main is A, HEAD is X below it: pushed and merged.
      git(dir, "update-ref", "refs/remotes/origin/main", a);
      git(dir, "reset", "-q", "--hard", x);
      const PUSHED = { count: "0\n", ancestor: 0, status: "" };
      expect(await answers(dir, binary, x)).toEqual(PUSHED);
      // The boundary at A takes A's parent away, so X is no longer reached from the remote.
      writeFileSync(join(dir, ".git", "shallow"), `${a}\n`);
      expect(await answers(dir, binary, x)).toEqual({ count: "1\n", ancestor: 1, status: "" });
      // The tip itself still reads pushed and merged: it is counted, not its parents.
      git(dir, "reset", "-q", "--hard", a);
      expect(await answers(dir, binary, a)).toEqual(PUSHED);
    });

    test(`a shallow file only takes parents away: HEAD never reads pushed or merged (${label})`, async () => {
      const { dir, x, a } = unpushed(`shallow-${GITS.indexOf(binary)}`);
      for (const boundary of [x, a, `${x}\n${a}`]) {
        writeFileSync(join(dir, ".git", "shallow"), `${boundary}\n`);
        expect(await answers(dir, binary, a), boundary).toEqual(TRUE_ANSWER);
      }
    });
  }
});
