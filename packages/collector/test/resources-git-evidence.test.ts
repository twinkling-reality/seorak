/*
 * What git says about a row (ADR 011 decision 4): a worktree's HEAD, upstream,
 * status, remotes and locks; whether git ignores a build or dependency folder
 * and tracks anything inside it; and the lockfile a dependency folder restores
 * from. Every call is read-only and goes through runGit. Repositories are built
 * in a fresh temp dir this file removes, with git's own variables scrubbed so
 * no fixture command can reach another repository.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ClassifierContext } from "../src/resources/classifier.ts";
import { CLASSIFY_FACTS_MAX_AGE_MS, classifyRecord, classifyResourceNow, type EvidenceSources } from "../src/resources/evidence.ts";
import {
  GIT_CACHE_MAX_AGE_MS,
  GIT_EVIDENCE_TIMEOUT_MS,
  INDEX_LISTING_MAX_BYTES,
  REFS_TREE_MAX_DIRS,
  TRACKED_LISTING_MAX_BYTES,
  boundarySignal,
  createGitAnswerCache,
  createGitEvidenceSources,
  fileSignal,
  gatherBuildEvidence,
  gatherGitEvidence,
  gatherRestoreEvidence,
  gitCaller,
  treeSignal,
  type GitAnswerCache,
  type GitEvidenceSources,
} from "../src/resources/git-evidence.ts";
import { STALE_LOCK_AGE_MS } from "../src/resources/git-locks.ts";
import { resourceIdFor } from "../src/resources/ids.ts";
import type { ProcessSnapshot } from "../src/resources/platform/types.ts";
import { openResourceStore, type ResourceRecord } from "../src/resources/store.ts";
import { matchKey } from "../src/resources/protection.ts";
import { manualClock, pacedGit } from "./fixtures/resources/paced-git.ts";
import { sampleRecord } from "./fixtures/resources/records.ts";

/** Every node:fs call this file's modules make, as "<function> <first path argument>". */
const fsCalls = vi.hoisted(() => [] as string[]);
/** Errors to throw, keyed "<function> <path>", for a call git-evidence makes on that exact path. */
const fsFaults = vi.hoisted(() => new Map<string, string>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const recorded: Record<string, unknown> = { ...actual };
  for (const [name, value] of Object.entries(actual)) {
    // Functions only; classes (Stats, Dirent, streams) pass through untouched.
    if (typeof value !== "function" || /^[A-Z]/.test(name)) continue;
    const original = value as (...args: unknown[]) => unknown;
    const wrapper = function (this: unknown, ...args: unknown[]) {
      const first = args[0];
      if (typeof first === "string" || first instanceof URL || Buffer.isBuffer(first)) {
        fsCalls.push(`${name} ${String(first)}`);
        const fault = fsFaults.get(`${name} ${String(first)}`);
        if (fault !== undefined) throw Object.assign(new Error(`${fault}: injected by the test`), { code: fault });
      }
      return original.apply(this, args);
    };
    recorded[name] = Object.assign(wrapper, original);
  }
  return { ...recorded, default: recorded };
});

const NOW_MS = Date.now();
const DAY_MS = 24 * 60 * 60_000;

/** Git's variables stripped, so a fixture command never acts on a repository named by the environment. */
const FIXTURE_ENV: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: FIXTURE_ENV,
  }).trim();
}

function touch(path: string, text = "x\n"): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

let base = "";
let main = "";
let wt = "";
let remote = "";

/**
 * A registered checkout `main` with one remote whose default branch is
 * `main`, and a linked worktree inside it on branch `feature` at the same
 * commit: clean, merged, pushed.
 */
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-resources-git-evidence-")));
  remote = join(base, "remote.git");
  main = join(base, "main");
  wt = join(main, ".claude", "worktrees", "wt");
  git(base, "init", "-q", "--bare", "-b", "main", remote);
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  touch(join(main, ".gitignore"), "node_modules/\n.venv/\n.claude/worktrees/\n");
  touch(join(main, "package.json"), "{}\n");
  touch(join(main, "README.md"), "fixture\n");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "init");
  git(main, "remote", "add", "origin", remote);
  git(main, "push", "-q", "origin", "main");
  git(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git(main, "worktree", "add", "-q", wt, "-b", "feature");
});

afterEach(() => {
  fsFaults.clear();
  rmSync(base, { recursive: true, force: true });
});

const emptySnapshot = (): ProcessSnapshot => ({ takenAtMs: NOW_MS, processes: [], cwd: new Map(), text: new Map(), open: new Map() });

const proc = (pid: number, command: string) => ({
  pid,
  ppid: 1,
  uid: 501,
  startedAtMs: NOW_MS - 60_000,
  command,
  rssBytes: 1,
  shell: false,
  stdioMcpServer: false,
});

/** A git binary that records each call's arguments, then runs the real one. */
function recordingGit(): { git: string; calls: () => string[] } {
  const log = join(base, "git-calls.txt");
  const script = join(base, "bin", "recording-git");
  touch(script, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec /usr/bin/git "$@"\n`);
  chmodSync(script, 0o755);
  return { git: script, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []) };
}

function fakeGit(body: string): string {
  const script = join(base, "bin", `fake-git-${Math.random().toString(16).slice(2)}`);
  touch(script, `#!/bin/sh\n${body}\n`);
  chmodSync(script, 0o755);
  return script;
}

/**
 * A real row's git budget here: a row is several real git calls, and a busy
 * machine can take more than the 2 s production budget over them. A test about
 * the budget sets its own, on a clock it moves itself (paced-git.ts).
 */
const TEST_GIT_TIMEOUT_MS = 60_000;

const sourcesFor = (over: Partial<Parameters<typeof createGitEvidenceSources>[0]> = {}): GitEvidenceSources =>
  createGitEvidenceSources({ registeredCheckouts: [main], timeoutMs: TEST_GIT_TIMEOUT_MS, ...over });

const head = (dir: string) => git(dir, "rev-parse", "HEAD");

describe("a worktree's git evidence", () => {
  test("a clean worktree whose commit is on its remote's default branch is merged, pushed, and linked to its registered checkout", async () => {
    expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toEqual({
      broken: false,
      head: head(wt),
      upstream: null,
      hasRemote: true,
      merged: true,
      pushed: true,
      dirty: false,
      statusDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      staleLocks: 0,
      linkedToRegistered: true,
      linked: true,
      locked: false,
    });
  });

  test("an untracked file or a change makes it dirty, whatever the repository's config hides, and the status digest follows", async () => {
    const clean = (await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS))!;
    touch(join(wt, "notes.txt"));
    const untracked = (await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS))!;
    expect(untracked.dirty).toBe(true);
    expect(untracked.statusDigest).not.toBe(clean.statusDigest);
    // A repository that hides untracked files from status still has them.
    git(main, "config", "status.showUntrackedFiles", "no");
    expect((await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS))!.dirty).toBe(true);
    rmSync(join(wt, "notes.txt"));
    touch(join(wt, "README.md"), "changed\n");
    expect((await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS))!.dirty).toBe(true);
    // Ignored content is not a change.
    rmSync(join(wt, "README.md"));
    git(wt, "checkout", "-q", "--", "README.md");
    touch(join(wt, "node_modules", "x", "index.js"));
    expect((await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS))!.dirty).toBe(false);
  });

  test("a submodule makes the answer unknown: status ignores it, so an edit inside it would go unseen", async () => {
    const sub = join(base, "sub");
    mkdirSync(sub);
    git(sub, "init", "-q", "-b", "main");
    touch(join(sub, "lib.txt"));
    git(sub, "add", "-A");
    git(sub, "commit", "-q", "-m", "lib");
    git(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor/sub");
    git(main, "commit", "-q", "-m", "submodule");
    const recording = recordingGit();
    expect(await gatherGitEvidence(main, sourcesFor({ git: recording.git }), emptySnapshot(), NOW_MS)).toBeNull();
    expect(recording.calls().map((line) => line.split(" ").find((word, index, words) => index > 0 && words[index - 1] === "core.attributesFile=/dev/null"))).not.toContain("status");
    touch(join(main, "vendor", "sub", "lib.txt"), "changed\n");
    expect(await gatherGitEvidence(main, sourcesFor(), emptySnapshot(), NOW_MS)).toBeNull();
  });

  test("a file whose old name reads like a status header changes nothing but dirty", async () => {
    const spoof = `# branch.oid ${"0".repeat(40)}`;
    touch(join(wt, spoof));
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "odd name");
    git(wt, "mv", spoof, "plain.txt");
    expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toMatchObject({ head: head(wt), dirty: true });
  });

  test("a commit no remote has is unpushed and unmerged", async () => {
    touch(join(wt, "feature.txt"));
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "feature");
    expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toMatchObject({ head: head(wt), pushed: false, merged: false });
  });

  test("with an upstream, the default branch is read from the upstream's own remote", async () => {
    const fork = join(base, "fork.git");
    git(base, "init", "-q", "--bare", "-b", "main", fork);
    git(main, "remote", "add", "fork", fork);
    touch(join(wt, "feature.txt"));
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "feature");
    // The fork's main has the commit; origin's main does not.
    git(wt, "push", "-q", "fork", "HEAD:main");
    git(wt, "push", "-q", "-u", "fork", "feature");
    git(main, "symbolic-ref", "refs/remotes/fork/HEAD", "refs/remotes/fork/main");
    expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toMatchObject({ upstream: "fork/feature", merged: true, pushed: true });
    git(wt, "push", "-q", "-u", "origin", "feature");
    expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toMatchObject({ upstream: "origin/feature", merged: false, pushed: true });
  });

  test("with no upstream and more than one remote, which default branch applies is unknown", async () => {
    const fork = join(base, "fork.git");
    git(base, "init", "-q", "--bare", "-b", "main", fork);
    git(main, "remote", "add", "fork", fork);
    git(main, "push", "-q", "fork", "main");
    git(main, "symbolic-ref", "refs/remotes/fork/HEAD", "refs/remotes/fork/main");
    expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toMatchObject({ upstream: null, hasRemote: true, merged: null });
  });

  test("an upstream whose remote names no default branch leaves merged unknown", async () => {
    git(wt, "push", "-q", "-u", "origin", "feature");
    git(main, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toMatchObject({ upstream: "origin/feature", merged: null });
    // Without an upstream, the one remote's missing default branch is unknown too.
    git(wt, "branch", "-q", "--unset-upstream");
    expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toMatchObject({ upstream: null, merged: null });
  });

  test("a repository with no remote has no remote, nothing pushed, and merged is not asked", async () => {
    const alone = join(base, "alone");
    mkdirSync(alone);
    git(alone, "init", "-q", "-b", "main");
    touch(join(alone, "a.txt"));
    git(alone, "add", "-A");
    git(alone, "commit", "-q", "-m", "a");
    expect(await gatherGitEvidence(alone, sourcesFor(), emptySnapshot(), NOW_MS)).toMatchObject({
      hasRemote: false,
      pushed: false,
      merged: null,
      dirty: false,
      linkedToRegistered: false,
    });
  });

  test("only a checkout of a registered repository is linked", async () => {
    expect((await gatherGitEvidence(wt, sourcesFor({ registeredCheckouts: [] }), emptySnapshot(), NOW_MS))!.linkedToRegistered).toBe(false);
    const other = join(base, "other");
    mkdirSync(other);
    git(other, "init", "-q", "-b", "main");
    expect((await gatherGitEvidence(wt, sourcesFor({ registeredCheckouts: [other] }), emptySnapshot(), NOW_MS))!.linkedToRegistered).toBe(false);
    // A registered checkout that is itself a linked worktree shares the repository.
    expect((await gatherGitEvidence(main, sourcesFor({ registeredCheckouts: [wt] }), emptySnapshot(), NOW_MS))!.linkedToRegistered).toBe(true);
  });

  test("a .git that names a gitdir that is gone is unknown, as is no .git at all: Seorak never reads the .git file", async () => {
    rmSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
    expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toBeNull();
    rmSync(join(wt, ".git"));
    expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toBeNull();
  });

  test("a lock older than a day counts as stale; a newer one, a git process that may hold it, or no snapshot is unknown", async () => {
    expect(STALE_LOCK_AGE_MS).toBe(DAY_MS);
    const old = new Date(NOW_MS - 2 * DAY_MS);
    const worktreeLock = join(main, ".git", "worktrees", "wt", "index.lock");
    const commonLock = join(main, ".git", "packed-refs.lock");
    touch(worktreeLock, "");
    touch(commonLock, "");
    utimesSync(worktreeLock, old, old);
    utimesSync(commonLock, old, old);
    const stale = async (snapshot: ProcessSnapshot | null) => (await gatherGitEvidence(wt, sourcesFor(), snapshot, NOW_MS))?.staleLocks;
    expect(await stale(emptySnapshot())).toBe(2);
    expect(await stale(null)).toBeNull();

    const inside = emptySnapshot();
    inside.processes.push(proc(7, "git"));
    inside.cwd.set(7, wt);
    expect(await stale(inside)).toBeNull();
    const inCommon = emptySnapshot();
    inCommon.processes.push(proc(7, "git"));
    inCommon.cwd.set(7, join(main, ".git"));
    expect(await stale(inCommon)).toBeNull();
    const unknownCwd = emptySnapshot();
    unknownCwd.processes.push(proc(7, "git"));
    expect(await stale(unknownCwd)).toBeNull();
    const elsewhere = emptySnapshot();
    elsewhere.processes.push(proc(7, "git"), proc(8, "node"));
    elsewhere.cwd.set(7, base);
    elsewhere.cwd.set(8, wt);
    expect(await stale(elsewhere)).toBe(2);

    const fresh = new Date(NOW_MS - DAY_MS + 60_000);
    utimesSync(worktreeLock, fresh, fresh);
    expect(await stale(emptySnapshot())).toBeNull();
  });

  test("a privacy-protected folder runs no git at all", async () => {
    const recording = recordingGit();
    const guard = { resolve: (path: string) => (path.startsWith(main) ? null : realpathSync(path)) };
    expect(await gatherGitEvidence(wt, sourcesFor({ git: recording.git, guard }), emptySnapshot(), NOW_MS)).toBeNull();
    expect(recording.calls()).toEqual([]);
  });

  test("a git that does not answer within the row's deadline gives null", async () => {
    expect(GIT_EVIDENCE_TIMEOUT_MS).toBe(2_000);
    const slow = fakeGit("exec sleep 10");
    const started = Date.now();
    expect(await gatherGitEvidence(wt, sourcesFor({ git: slow, timeoutMs: 300 }), emptySnapshot(), NOW_MS)).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("the deadline is counted on the wall clock unless a test gives its own", async () => {
    // The clock is the default; only git is a stand-in, one that answers at once, so no kill timer races what it records.
    // A default clock that stood still would reach it with the whole budget left.
    const asked: number[] = [];
    const run: GitEvidenceSources["run"] = async (_dir, _args, options) => {
      asked.push(options.timeoutMs);
      return null;
    };
    const call = gitCaller(sourcesFor({ timeoutMs: 50, run }));
    // A timer never fires early, so the call below is always made past the deadline, however busy the machine.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await call(wt, ["ls-files", "-v", "-s", "-z"])).toBeNull();
    expect(asked).toEqual([]);
  });

  test("a row's calls share one deadline: each starts with what the ones before it left", async () => {
    // A git that takes 600 ms on a clock only the test moves. Each call fits the whole budget alone; the second does not fit what the first left.
    const clock = manualClock();
    const paced = pacedGit(clock, 600);
    const call = gitCaller(sourcesFor({ timeoutMs: 1_000, now: clock.now, run: paced.run }));
    expect((await call(wt, ["ls-files", "-v", "-s", "-z"]))?.status).toBe(0);
    expect(await call(wt, ["ls-files", "-v", "-s", "-z"])).toBeNull();
    expect(await call(wt, ["ls-files", "-v", "-s", "-z"])).toBeNull();
    // The first started with the whole budget and the second with what the first left; the third, at the deadline, ran nothing.
    expect(paced.timeouts()).toEqual([1_000, 400]);

    // A row stops the same way: it is null, and nothing ran past its deadline.
    const rowClock = manualClock();
    const row = pacedGit(rowClock, 600);
    expect(await gatherGitEvidence(wt, sourcesFor({ timeoutMs: 1_000, now: rowClock.now, run: row.run }), emptySnapshot(), NOW_MS)).toBeNull();
    expect(row.timeouts()).toEqual([1_000, 400]);
  });

  test("any part git cannot answer leaves the whole answer null rather than a guess", async () => {
    for (const failing of ["status", "rev-parse", "ls-files", "for-each-ref", "rev-list"]) {
      for (const code of [1, 128]) {
        const broken = fakeGit(`case " $* " in *" ${failing} "*) exit ${code};; esac\nexec /usr/bin/git "$@"`);
        expect(await gatherGitEvidence(wt, sourcesFor({ git: broken }), emptySnapshot(), NOW_MS), `${failing} ${code}`).toBeNull();
      }
    }
    // merged alone is nullable: a merge-base git cannot answer is unknown, not false.
    const noMergeBase = fakeGit(`case " $* " in *" merge-base "*) exit 128;; esac\nexec /usr/bin/git "$@"`);
    expect(await gatherGitEvidence(wt, sourcesFor({ git: noMergeBase }), emptySnapshot(), NOW_MS)).toMatchObject({ merged: null, pushed: true });
  });
});

describe("a build or dependency folder", () => {
  test("git ignores node_modules and tracks nothing inside it", async () => {
    touch(join(main, "node_modules", "x", "index.js"));
    expect(await gatherBuildEvidence(join(main, "node_modules"), main, sourcesFor(), NOW_MS)).toEqual({ ignored: true, trackedInside: false });
  });

  test("a folder git does not ignore that holds a tracked file", async () => {
    touch(join(main, "dist", "app.js"));
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "dist");
    expect(await gatherBuildEvidence(join(main, "dist"), main, sourcesFor(), NOW_MS)).toEqual({ ignored: false, trackedInside: true });
  });

  test("a file force-added inside an ignored folder is tracked, and git no longer calls the folder ignored", async () => {
    touch(join(main, "node_modules", "patched", "index.js"));
    git(main, "add", "-f", "node_modules/patched/index.js");
    git(main, "commit", "-q", "-m", "vendored");
    expect(await gatherBuildEvidence(join(main, "node_modules"), main, sourcesFor(), NOW_MS)).toEqual({ ignored: false, trackedInside: true });
  });

  test("outside any repository git cannot say", async () => {
    touch(join(base, "loose", "dist", "app.js"));
    expect(await gatherBuildEvidence(join(base, "loose", "dist"), main, sourcesFor(), NOW_MS)).toBeNull();
  });

  test("a tracked listing past its cap is unknown, never empty", async () => {
    const name = "f".repeat(100);
    const count = Math.ceil(TRACKED_LISTING_MAX_BYTES / (name.length + 10)) + 50;
    for (let index = 0; index < count; index += 1) touch(join(main, "dist", `${name}${String(index).padStart(5, "0")}`), "");
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "many");
    expect(await gatherBuildEvidence(join(main, "dist"), main, sourcesFor(), NOW_MS)).toBeNull();
  });

  test("a name git would read as a pattern or magic runs nothing", async () => {
    const recording = recordingGit();
    for (const name of [":(top)x", "dist*", "a?b", "[ab]", "a\\b"]) {
      expect(await gatherBuildEvidence(join(main, name), main, sourcesFor({ git: recording.git }), NOW_MS), name).toBeNull();
    }
    expect(recording.calls()).toEqual([]);
  });
});

describe("a dependency folder's restore source", () => {
  test("a Node folder restores from its tool's lockfile, the nearest up to the checkout, when git tracks it", async () => {
    touch(join(main, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    touch(join(main, "packages", "app", "package.json"), "{}\n");
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "lock");
    const modules = join(main, "packages", "app", "node_modules");
    touch(join(modules, "x", "index.js"));
    expect(await gatherRestoreEvidence(modules, "pnpm", main, sourcesFor(), NOW_MS)).toEqual({ source: "lockfile", tracked: true });
  });

  test("an untracked lockfile restores nothing for certain", async () => {
    touch(join(main, "package-lock.json"), "{}\n");
    expect(await gatherRestoreEvidence(join(main, "node_modules"), "npm", main, sourcesFor(), NOW_MS)).toEqual({ source: "lockfile", tracked: false });
  });

  test("another tool's lockfile does not count; the manifest beside it is what is left", async () => {
    touch(join(main, "yarn.lock"), "\n");
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "yarn");
    expect(await gatherRestoreEvidence(join(main, "node_modules"), "pnpm", main, sourcesFor(), NOW_MS)).toEqual({ source: "manifest", tracked: true });
  });

  test("Python environments: a lockfile beside the folder, else a manifest", async () => {
    touch(join(main, "svc", "uv.lock"), "version = 1\n");
    touch(join(main, "tool", "requirements.txt"), "requests\n");
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "py");
    expect(await gatherRestoreEvidence(join(main, "svc", ".venv"), "uv", main, sourcesFor(), NOW_MS)).toEqual({ source: "lockfile", tracked: true });
    expect(await gatherRestoreEvidence(join(main, "tool", ".venv"), "pip", main, sourcesFor(), NOW_MS)).toEqual({ source: "manifest", tracked: true });
    // A Python lockfile is read beside the folder only, never from a parent.
    expect(await gatherRestoreEvidence(join(main, "svc", "sub", ".venv"), "uv", main, sourcesFor(), NOW_MS)).toEqual({ source: null, tracked: false });
  });

  test("nothing to restore from is no source", async () => {
    rmSync(join(main, "package.json"));
    expect(await gatherRestoreEvidence(join(main, "node_modules"), "npm", main, sourcesFor(), NOW_MS)).toEqual({ source: null, tracked: false });
  });

  test("a lockfile git cannot speak for is unknown", async () => {
    touch(join(base, "loose", "package-lock.json"), "{}\n");
    expect(await gatherRestoreEvidence(join(base, "loose", "node_modules"), "npm", join(base, "loose"), sourcesFor(), NOW_MS)).toBeNull();
  });
});

describe("classifying with git's answer", () => {
  function context(): ClassifierContext {
    return { platform: "linux", home: join(base, "home"), seorakDir: join(base, "seorak"), registeredCheckouts: [main], foldsCase: () => null };
  }

  function sources(git: GitEvidenceSources | null): EvidenceSources {
    return {
      adapter: { syncState: async () => ({ synced: false }), isPrivacyProtected: () => false },
      context: context(),
      keep: { paths: [] },
      snapshot: emptySnapshot(),
      endedAt: () => null,
      now: () => NOW_MS,
      git,
    };
  }

  /** A path row as the scanner records it after a complete, clean walk a minute ago. */
  function pathRow(kind: ResourceRecord["kind"], path: string, over: Partial<ResourceRecord> = {}, atRoot = false): ResourceRecord {
    const stat = lstatSync(path);
    return sampleRecord({
      resourceId: resourceIdFor(kind, { type: "path", path }),
      kind,
      location: { type: "path", path },
      root: main,
      device: stat.dev,
      inode: stat.ino,
      bytes: {
        apparent: 100,
        private: 4_096,
        basis: "allocated_unshared",
        measuredAt: new Date(NOW_MS - 60_000).toISOString(),
        topMtimeMs: Math.floor(stat.mtimeMs),
      },
      lastActivityAt: new Date(NOW_MS - 30 * DAY_MS).toISOString(),
      facts: { measure: { files: 1, dirs: 1, unreadableDirs: 0, git: { atRoot, below: 0, bare: 0 }, credentialNames: 0 } },
      ...over,
    });
  }

  const worktreeRow = () => pathRow("worktree", wt, { tool: "git", pattern: "<repo>/worktree", label: "main/.claude/worktrees/wt" }, true);

  test("a clean, merged, pushed linked worktree is recreatable only on git's answer", async () => {
    expect((await classifyRecord(worktreeRow(), sources(null))).result).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
    // git worktree remove is built on darwin only (U7w2); this context is linux.
    expect((await classifyRecord(worktreeRow(), sources(sourcesFor()))).result).toMatchObject({
      state: "safe",
      reasons: ["recreatable_worktree"],
      fix: null,
    });
    expect((await classifyRecord(worktreeRow(), { ...sources(sourcesFor()), context: { ...context(), platform: "darwin" } })).result).toMatchObject({
      state: "safe",
      reasons: ["recreatable_worktree"],
      fix: "remove_worktree",
    });
    // The runner's re-check at action time reads git fresh too.
    const opened = openResourceStore({ directory: join(base, "seorak") });
    if (!opened.ok) throw new Error(opened.reason);
    const { store } = opened;
    try {
      const row = worktreeRow();
      store.upsertResource(row);
      expect(await classifyResourceNow(store, row.resourceId, sources(sourcesFor()))).toMatchObject({ state: "safe" });
      // A change to a tracked file leaves the folder's own time alone, so only git can see it.
      touch(join(wt, "README.md"), "changed\n");
      expect(await classifyResourceNow(store, row.resourceId, sources(sourcesFor()))).toMatchObject({ state: "needs_review", reasons: ["dirty"] });
    } finally {
      store.close();
    }
  });

  test("git runs only for a row that asked for it and came out unverified", async () => {
    const recording = recordingGit();
    const git = () => sourcesFor({ git: recording.git });
    // Kept: protected before git is asked anything.
    await classifyRecord(worktreeRow(), { ...sources(git()), keep: { paths: [matchKey(wt)] } });
    expect(recording.calls()).toEqual([]);
    // A process inside: in use whatever git says, but it is still unverified without git, so git is asked.
    const busy = emptySnapshot();
    busy.processes.push(proc(9, "node"));
    busy.cwd.set(9, wt);
    await classifyRecord(worktreeRow(), { ...sources(git()), snapshot: busy });
    expect(recording.calls().length).toBeGreaterThan(0);
    // A path the privacy guard will not resolve is never handed to git.
    const asked = recording.calls().length;
    await classifyRecord(worktreeRow(), { ...sources(git()), adapter: { syncState: async () => ({ synced: false }), isPrivacyProtected: () => true } });
    expect(recording.calls().length).toBe(asked);
    // A cache consults no git.
    const before = recording.calls().length;
    const cache = join(base, "home", ".cache", "pip");
    touch(join(cache, "x"));
    await classifyRecord(pathRow("cache", cache, { tool: "pip", root: cache, ruleId: "S6", pattern: "~/.cache/pip", scope: "machine" }), sources(git()));
    expect(recording.calls().length).toBe(before);
  });

  test("a dependency folder restores from its tracked lockfile once git says it is ignored", async () => {
    touch(join(main, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "lock");
    touch(join(main, "node_modules", "x", "index.js"));
    const row = pathRow("dependencies", join(main, "node_modules"), { tool: "pnpm" });
    expect((await classifyRecord(row, sources(null))).result.state).toBe("needs_review");
    expect((await classifyRecord(row, sources(sourcesFor()))).result).toMatchObject({ state: "safe", reasons: ["restores_from_lockfile"], fix: "clean" });
  });

  test("U5b1 5: under a lockfile above it, a folder whose own manifest git does not track is not reproducible; a workspace member is", async () => {
    touch(join(main, "package-lock.json"), "{}\n");
    touch(join(main, "packages", "x", "package.json"), "{}\n");
    git(main, "add", "package-lock.json", "packages/x/package.json");
    git(main, "commit", "-q", "-m", "workspace");
    touch(join(main, "tools", "legacy", "package.json"), "{}\n");
    touch(join(main, "tools", "legacy", "node_modules", "y", "index.js"));
    touch(join(main, "packages", "x", "node_modules", "y", "index.js"));
    const legacy = pathRow("dependencies", join(main, "tools", "legacy", "node_modules"), { tool: "npm" });
    expect((await classifyRecord(legacy, sources(sourcesFor()))).result).toMatchObject({ state: "needs_review", reasons: ["not_reproducible"] });
    const member = pathRow("dependencies", join(main, "packages", "x", "node_modules"), { tool: "npm" });
    expect((await classifyRecord(member, sources(sourcesFor()))).result).toMatchObject({ state: "safe", reasons: ["restores_from_lockfile"] });
  });

  test("a build folder with a tracked file inside is protected source", async () => {
    touch(join(main, "dist", "app.js"));
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "dist");
    const row = pathRow("build_output", join(main, "dist"), { tool: "unknown" });
    expect((await classifyRecord(row, sources(sourcesFor()))).result).toMatchObject({ state: "protected", reasons: ["source"] });
  });
});

describe("git's answers kept between classifications", () => {
  /** A recording git and one cache shared by every set of sources made from it. */
  function cached(): { cache: GitAnswerCache; sources: (over?: Partial<Parameters<typeof createGitEvidenceSources>[0]>) => GitEvidenceSources; calls: () => string[] } {
    const cache = createGitAnswerCache();
    const recording = recordingGit();
    return { cache, sources: (over = {}) => sourcesFor({ git: recording.git, cache, ...over }), calls: recording.calls };
  }

  /** The calls `run` makes. */
  async function callsOf(calls: () => string[], run: () => Promise<unknown>): Promise<string[]> {
    const before = calls().length;
    await run();
    return calls().slice(before);
  }

  const subcommand = (line: string) => line.split(" ").find((word, index, words) => index > 0 && words[index - 1] === "core.attributesFile=/dev/null");

  /** A warm worktree: its dirs, its index, then status, itself after a check of the dirs for info/attributes, then the index again. */
  const WARM = ["rev-parse", "ls-files", "rev-parse", "status", "ls-files"];

  /** A warm build and restore of one folder: which repository answers, checked every time, then whether git ignores the folder. */
  const WARM_FOLDER = ["rev-parse", "check-ignore", "rev-parse"];

  test("a worktree's repository answer is reused while its key reads the same; status is asked every time", async () => {
    expect(GIT_CACHE_MAX_AGE_MS).toBe(CLASSIFY_FACTS_MAX_AGE_MS);
    const { sources, calls } = cached();
    const first = await gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS);
    let again: unknown;
    const made = await callsOf(calls, async () => {
      again = await gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS + 60_000);
    });
    expect(made.map(subcommand)).toEqual(WARM);
    expect(again).toEqual(first);
  });

  test("what the index says, inside a folder and of a lockfile, is reused; whether git ignores the folder is asked every time", async () => {
    touch(join(main, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "lock");
    touch(join(main, "node_modules", "x", "index.js"));
    const { sources, calls } = cached();
    const modules = join(main, "node_modules");
    const build = await gatherBuildEvidence(modules, main, sources(), NOW_MS);
    const restore = await gatherRestoreEvidence(modules, "pnpm", main, sources(), NOW_MS);
    expect(build).toEqual({ ignored: true, trackedInside: false });
    expect(restore).toEqual({ source: "lockfile", tracked: true });
    const made = await callsOf(calls, async () => {
      expect(await gatherBuildEvidence(modules, main, sources(), NOW_MS)).toEqual(build);
      expect(await gatherRestoreEvidence(modules, "pnpm", main, sources(), NOW_MS)).toEqual(restore);
    });
    expect(made.map(subcommand)).toEqual(WARM_FOLDER);
  });

  test("a worktree's answer is asked again when any signal it rests on changes", async () => {
    const changes: Array<[string, () => void, Record<string, unknown>?]> = [
      ["a new commit", () => {
        touch(join(wt, "feature.txt"));
        git(wt, "add", "-A");
        git(wt, "commit", "-q", "-m", "feature");
      }, { pushed: false, merged: false }],
      ["a push, which writes a remote-tracking ref", () => git(wt, "push", "-q", "origin", "HEAD:main"), { pushed: true, merged: true }],
      ["refs packed", () => git(main, "pack-refs", "--all")],
      ["the repository's config", () => git(main, "config", "fixture.touched", "yes")],
      ["the remote's default branch", () => {
        git(main, "push", "-q", "origin", "HEAD:other");
        git(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/other");
      }],
      ["an upstream set", () => git(wt, "branch", "-q", "--set-upstream-to", "origin/main"), { upstream: "origin/main" }],
    ];
    const { sources, calls } = cached();
    await gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS);
    for (const [what, change, expected] of changes) {
      change();
      let answer: unknown;
      const made = await callsOf(calls, async () => {
        answer = await gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS);
      });
      expect(made.map(subcommand), what).toContain("for-each-ref");
      if (expected !== undefined) expect(answer, what).toMatchObject(expected);
      // And reused again once the signals settle.
      const settled = await callsOf(calls, () => gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS));
      expect(settled.map(subcommand), what).toEqual(WARM);
    }
    // Another set of registered checkouts is another question.
    const other = await callsOf(calls, () => gatherGitEvidence(wt, sources({ registeredCheckouts: [] }), emptySnapshot(), NOW_MS));
    expect(other.map(subcommand)).toContain("for-each-ref");
  });

  test("a folder's index answers are asked again when the index or a lockfile changes; an ignore file changes only the ignore answer", async () => {
    touch(join(main, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    git(main, "add", "-A");
    git(main, "commit", "-q", "-m", "lock");
    const modules = join(main, "node_modules");
    touch(join(modules, "x", "index.js"));
    const { sources, calls } = cached();
    const ask = async () => {
      await gatherBuildEvidence(modules, main, sources(), NOW_MS);
      await gatherRestoreEvidence(modules, "pnpm", main, sources(), NOW_MS);
    };
    await ask();
    const changes: Array<[string, () => void, string[]]> = [
      ["the index", () => {
        touch(join(main, "other.txt"));
        git(main, "add", "other.txt");
      }, ["check-ignore", "ls-files", "ls-files"]],
      ["the checkout's .gitignore", () => touch(join(main, ".gitignore"), "node_modules/\n.venv/\n.claude/worktrees/\n*.log\n"), ["check-ignore"]],
      ["info/exclude", () => touch(join(main, ".git", "info", "exclude"), "*.tmp\n"), ["check-ignore"]],
      ["the lockfile", () => touch(join(main, "pnpm-lock.yaml"), "lockfileVersion: 9\n# changed\n"), ["check-ignore", "ls-files"]],
    ];
    for (const [what, change, asked] of changes) {
      change();
      const made = await callsOf(calls, ask);
      expect(made.map(subcommand).filter((name) => name !== "rev-parse"), what).toEqual(asked);
      expect((await callsOf(calls, ask)).map(subcommand), what).toEqual(WARM_FOLDER);
    }
  });

  test("a packed ref rewritten in place, with no loose ref touched, is asked again", async () => {
    touch(join(wt, "feature.txt"));
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "feature");
    git(main, "pack-refs", "--all");
    const { sources, calls } = cached();
    expect(await gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS)).toMatchObject({ pushed: false, merged: false });
    // Another tool moves origin/main to this commit by rewriting packed-refs, as libgit2 may.
    const packed = join(main, ".git", "packed-refs");
    const head = git(wt, "rev-parse", "HEAD").trim();
    const before = readFileSync(packed, "utf8");
    const after = before.replace(/^[0-9a-f]{40} refs\/remotes\/origin\/main$/m, `${head} refs/remotes/origin/main`);
    expect(after).not.toBe(before);
    const tree = treeSignal(join(main, ".git", "refs", "remotes"));
    writeFileSync(packed, after);
    expect(treeSignal(join(main, ".git", "refs", "remotes"))).toBe(tree);
    let answer: unknown;
    const made = await callsOf(calls, async () => {
      answer = await gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS);
    });
    expect(made.map(subcommand)).toContain("for-each-ref");
    expect(answer).toMatchObject({ pushed: true, merged: true });
  });

  test("a write inside a .git folder that leaves the index and config alone does not ask the index again; a repository between the folder and the root does", async () => {
    const modules = join(main, "pkg", "sub", "node_modules");
    touch(join(modules, "x", "index.js"));
    const { sources, calls } = cached();
    await gatherBuildEvidence(modules, main, sources(), NOW_MS);
    const signal = boundarySignal(join(main, ".git"));
    touch(join(main, ".git", "FETCH_HEAD"), "fetched\n");
    expect(boundarySignal(join(main, ".git"))).toBe(signal);
    expect((await callsOf(calls, () => gatherBuildEvidence(modules, main, sources(), NOW_MS))).map(subcommand)).toEqual(["rev-parse", "check-ignore"]);
    // A .git file, or a repository appearing between the folder and the root, is a new boundary.
    expect(boundarySignal(join(wt, ".git"))).toMatch(/^file:/);
    expect(boundarySignal(join(main, "pkg", ".git"))).toBe("absent");
    mkdirSync(join(main, "pkg", ".git"));
    const made = await callsOf(calls, () => gatherBuildEvidence(modules, main, sources(), NOW_MS));
    expect(made.map(subcommand)).toContain("ls-files");
  });

  test("an answer an hour old is asked again, however still its signals", async () => {
    const { sources, calls } = cached();
    await gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS);
    const justInside = await callsOf(calls, () => gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS + GIT_CACHE_MAX_AGE_MS - 1));
    expect(justInside.map(subcommand)).toEqual(WARM);
    const atBound = await callsOf(calls, () => gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS + GIT_CACHE_MAX_AGE_MS));
    expect(atBound.map(subcommand)).toContain("for-each-ref");
    // From the future is not young either.
    const future = await callsOf(calls, () => gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS));
    expect(future.map(subcommand)).toContain("for-each-ref");
  });

  test("a signal that cannot be read makes no key: nothing is cached", async () => {
    // A remote-tracking tree too large to read cheaply.
    for (let index = 0; index <= REFS_TREE_MAX_DIRS; index += 1) mkdirSync(join(main, ".git", "refs", "remotes", "origin", `d${index}`), { recursive: true });
    const { sources, calls } = cached();
    await gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS);
    const again = await callsOf(calls, () => gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS));
    expect(again.map(subcommand)).toContain("for-each-ref");
    // Missing is a reading; unreadable is not.
    expect(fileSignal(join(base, "nothing-here"))).toBe("absent");
    const locked = join(base, "locked");
    mkdirSync(join(locked, "inner"), { recursive: true });
    chmodSync(locked, 0o000);
    try {
      expect(fileSignal(join(locked, "inner"))).toBeNull();
      expect(boundarySignal(join(locked, "inner"))).toBeNull();
      expect(treeSignal(locked)).toBeNull();
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test("an answer git could not finish is not kept", async () => {
    const cache = createGitAnswerCache();
    const noMergeBase = fakeGit(`case " $* " in *" merge-base "*) exit 128;; esac\nexec /usr/bin/git "$@"`);
    expect(await gatherGitEvidence(wt, sourcesFor({ git: noMergeBase, cache }), emptySnapshot(), NOW_MS)).toMatchObject({ merged: null });
    expect(await gatherGitEvidence(wt, sourcesFor({ cache }), emptySnapshot(), NOW_MS)).toMatchObject({ merged: true });
  });

  test("the action-time check asks git everything fresh, whatever the cache holds", async () => {
    const { sources, calls } = cached();
    const context: ClassifierContext = { platform: "linux", home: join(base, "home"), seorakDir: join(base, "seorak"), registeredCheckouts: [main], foldsCase: () => null };
    const evidenceSources: EvidenceSources = {
      adapter: { syncState: async () => ({ synced: false }), isPrivacyProtected: () => false },
      context,
      keep: { paths: [] },
      snapshot: emptySnapshot(),
      endedAt: () => null,
      now: () => NOW_MS,
      git: sources(),
    };
    const row = worktreeRecord();
    await classifyRecord(row, evidenceSources);
    expect((await callsOf(calls, () => classifyRecord(row, evidenceSources))).map(subcommand)).toEqual(WARM);
    const opened = openResourceStore({ directory: join(base, "seorak") });
    if (!opened.ok) throw new Error(opened.reason);
    const { store } = opened;
    try {
      store.upsertResource(row);
      const made = await callsOf(calls, () => classifyResourceNow(store, row.resourceId, evidenceSources));
      expect(made.map(subcommand)).toEqual(expect.arrayContaining(["status", "rev-parse", "for-each-ref", "rev-list", "merge-base"]));
    } finally {
      store.close();
    }
  });

  test("an edit deep inside a worktree after its answer was cached never leaves it safe on a stale clean", async () => {
    touch(join(wt, "src", "app.ts"), "export {};\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "app");
    git(wt, "push", "-q", "origin", "HEAD:main");
    const { sources } = cached();
    const evidenceSources: EvidenceSources = {
      adapter: { syncState: async () => ({ synced: false }), isPrivacyProtected: () => false },
      context: { platform: "linux", home: join(base, "home"), seorakDir: join(base, "seorak"), registeredCheckouts: [main], foldsCase: () => null },
      keep: { paths: [] },
      snapshot: emptySnapshot(),
      endedAt: () => null,
      now: () => NOW_MS,
      git: sources(),
    };
    const row = worktreeRecord();
    expect((await classifyRecord(row, evidenceSources)).result).toMatchObject({ state: "safe", reasons: ["recreatable_worktree"] });
    const topBefore = lstatSync(wt).mtimeMs;
    touch(join(wt, "src", "app.ts"), "export const changed = true;\n");
    // Nothing a walk or a key reads at the top has moved: only git's status can see this.
    expect(lstatSync(wt).mtimeMs).toBe(topBefore);
    expect((await classifyRecord(row, evidenceSources)).result).toMatchObject({ state: "needs_review", reasons: ["dirty"] });
  });

  /** The worktree as the scanner records it after a complete, clean walk a minute ago. */
  function worktreeRecord(): ResourceRecord {
    const stat = lstatSync(wt);
    return sampleRecord({
      resourceId: resourceIdFor("worktree", { type: "path", path: wt }),
      kind: "worktree",
      tool: "git",
      location: { type: "path", path: wt },
      root: main,
      device: stat.dev,
      inode: stat.ino,
      pattern: "<repo>/worktree",
      label: "main/.claude/worktrees/wt",
      bytes: { apparent: 100, private: 4_096, basis: "allocated_unshared", measuredAt: new Date(NOW_MS - 60_000).toISOString(), topMtimeMs: Math.floor(stat.mtimeMs) },
      lastActivityAt: new Date(NOW_MS - 30 * DAY_MS).toISOString(),
      facts: { measure: { files: 1, dirs: 1, unreadableDirs: 0, git: { atRoot: true, below: 0, bare: 0 }, credentialNames: 0 } },
    });
  }
});

describe("the U6b audit's findings", () => {
  const subcommand = (line: string) => line.split(" ").find((word, index, words) => index > 0 && words[index - 1] === "core.attributesFile=/dev/null");

  function evidenceSources(git: GitEvidenceSources | null): EvidenceSources {
    return {
      adapter: { syncState: async () => ({ synced: false }), isPrivacyProtected: () => false },
      context: { platform: "linux", home: join(base, "home"), seorakDir: join(base, "seorak"), registeredCheckouts: [main], foldsCase: () => null },
      keep: { paths: [] },
      snapshot: emptySnapshot(),
      endedAt: () => null,
      now: () => NOW_MS,
      git,
    };
  }

  /** A path row as the scanner records it after a complete, clean walk a minute ago. */
  function row(kind: ResourceRecord["kind"], path: string, over: Partial<ResourceRecord> = {}): ResourceRecord {
    const stat = lstatSync(path);
    return sampleRecord({
      resourceId: resourceIdFor(kind, { type: "path", path }),
      kind,
      location: { type: "path", path },
      root: main,
      device: stat.dev,
      inode: stat.ino,
      bytes: { apparent: 100, private: 4_096, basis: "allocated_unshared", measuredAt: new Date(NOW_MS - 60_000).toISOString(), topMtimeMs: Math.floor(stat.mtimeMs) },
      lastActivityAt: new Date(NOW_MS - 30 * DAY_MS).toISOString(),
      facts: { measure: { files: 1, dirs: 1, unreadableDirs: 0, git: { atRoot: kind === "worktree", below: 0, bare: 0 }, credentialNames: 0 } },
      ...over,
    });
  }

  const worktreeRow = () => row("worktree", wt, { tool: "git", pattern: "<repo>/worktree", label: "main/.claude/worktrees/wt" });

  /** Run `body` with the git child's home (os.homedir) at a fixture folder. */
  async function withHome<T>(home: string, body: () => Promise<T>): Promise<T> {
    const saved = process.env.HOME;
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    try {
      return await body();
    } finally {
      if (saved === undefined) delete process.env.HOME;
      else process.env.HOME = saved;
    }
  }

  describe("1: whether git ignores a folder is never cached", () => {
    const build = (cache: GitAnswerCache) => gatherBuildEvidence(join(main, "dist"), main, sourcesFor({ cache }), NOW_MS);

    test("the global excludes file in the home folder", async () => {
      touch(join(main, "dist", "app.js"));
      const home = join(base, "home");
      await withHome(home, async () => {
        const cache = createGitAnswerCache();
        touch(join(home, ".config", "git", "ignore"), "dist/\n");
        expect(await build(cache)).toEqual({ ignored: true, trackedInside: false });
        touch(join(home, ".config", "git", "ignore"), "\n");
        expect(await build(cache)).toEqual({ ignored: false, trackedInside: false });
      });
    });

    test("a core.excludesFile outside the repository, edited in place", async () => {
      touch(join(main, "dist", "app.js"));
      const excludes = join(base, "excludes");
      touch(excludes, "dist/\n");
      git(main, "config", "core.excludesFile", excludes);
      const cache = createGitAnswerCache();
      expect(await build(cache)).toEqual({ ignored: true, trackedInside: false });
      touch(excludes, "nope/\n");
      expect(await build(cache)).toEqual({ ignored: false, trackedInside: false });
    });

    test("info/exclude as a symlink whose target is edited", async () => {
      touch(join(main, "dist", "app.js"));
      const target = join(base, "exclude-target");
      touch(target, "dist/\n");
      rmSync(join(main, ".git", "info", "exclude"), { force: true });
      symlinkSync(target, join(main, ".git", "info", "exclude"));
      const cache = createGitAnswerCache();
      expect(await build(cache)).toEqual({ ignored: true, trackedInside: false });
      touch(target, "nope/\n");
      expect(await build(cache)).toEqual({ ignored: false, trackedInside: false });
    });
  });

  describe("2: no filter a repository configures ever runs", () => {
    /** README.md under a `mark` filter whose command creates `marker`, committed, then stat-dirty. */
    function filtered(kind: "clean" | "process", where: "repo" | "home"): string {
      const marker = join(base, `MARK-${kind}-${where}`);
      touch(join(main, ".gitattributes"), "README.md filter=mark\n");
      git(main, "-c", "filter.mark.clean=cat", "add", "-A");
      git(main, "-c", "filter.mark.clean=cat", "commit", "-q", "-m", "attributes");
      const command = kind === "clean" ? `sh -c 'touch ${marker}; cat'` : join(base, "bin", "process-filter");
      if (kind === "process") {
        touch(command, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
        chmodSync(command, 0o755);
      }
      const key = `filter.mark.${kind}`;
      if (where === "repo") git(main, "config", key, command);
      else touch(join(base, "home", ".gitconfig"), `[filter "mark"]\n\t${kind} = "${command}"\n`);
      const old = new Date(NOW_MS - DAY_MS);
      utimesSync(join(main, "README.md"), old, old);
      utimesSync(join(wt, "README.md"), old, old);
      return marker;
    }

    async function everyCall(): Promise<void> {
      touch(join(main, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
      touch(join(main, "node_modules", "x", "index.js"));
      for (const dir of [main, wt]) await gatherGitEvidence(dir, sourcesFor(), emptySnapshot(), NOW_MS);
      await gatherBuildEvidence(join(main, "node_modules"), main, sourcesFor(), NOW_MS);
      await gatherRestoreEvidence(join(main, "node_modules"), "pnpm", main, sourcesFor(), NOW_MS);
      await classifyRecord(worktreeRow(), evidenceSources(sourcesFor()));
    }

    for (const kind of ["clean", "process"] as const) {
      for (const where of ["repo", "home"] as const) {
        test(`a ${kind} filter in the ${where === "repo" ? "repository's" : "global"} config, named by .gitattributes`, async () => {
          await withHome(join(base, "home"), async () => {
            const marker = filtered(kind, where);
            // Plain git runs it: the fixture is live. An older one fails with a filter that says nothing.
            spawnSync("git", ["status", "--porcelain"], { cwd: main, env: { ...FIXTURE_ENV, HOME: join(base, "home"), GIT_CONFIG_GLOBAL: join(base, "home", ".gitconfig") }, stdio: "ignore" });
            expect(existsSync(marker)).toBe(true);
            rmSync(marker);
            utimesSync(join(main, "README.md"), new Date(NOW_MS - 2 * DAY_MS), new Date(NOW_MS - 2 * DAY_MS));
            await everyCall();
            expect(existsSync(marker)).toBe(false);
            // Named by info/attributes, which --attr-source does not replace: git's answer is unknown, and status never runs.
            touch(join(main, ".git", "info", "attributes"), "README.md filter=mark\n");
            rmSync(join(main, ".gitattributes"));
            expect(await gatherGitEvidence(main, sourcesFor(), emptySnapshot(), NOW_MS)).toBeNull();
            expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toBeNull();
            expect((await classifyRecord(worktreeRow(), evidenceSources(sourcesFor()))).result).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
            await everyCall();
            expect(existsSync(marker)).toBe(false);
          });
        });
      }
    }

    test("an info/attributes that cannot be checked is unknown too", async () => {
      chmodSync(join(main, ".git", "info"), 0o000);
      try {
        expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toBeNull();
      } finally {
        chmodSync(join(main, ".git", "info"), 0o755);
      }
    });
  });

  describe("3: an index entry status does not check makes the worktree unknown", () => {
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      test(`${flag}, with an edit status cannot see`, async () => {
        expect((await classifyRecord(worktreeRow(), evidenceSources(sourcesFor()))).result).toMatchObject({ state: "safe", reasons: ["recreatable_worktree"] });
        git(wt, "update-index", flag, "README.md");
        touch(join(wt, "README.md"), "an edit only this file holds\n");
        // Status alone calls it clean.
        expect(git(wt, "status", "--porcelain")).toBe("");
        expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toBeNull();
        expect((await classifyRecord(worktreeRow(), evidenceSources(sourcesFor()))).result).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
        const opened = openResourceStore({ directory: join(base, "seorak") });
        if (!opened.ok) throw new Error(opened.reason);
        try {
          opened.store.upsertResource(worktreeRow());
          expect(await classifyResourceNow(opened.store, worktreeRow().resourceId, evidenceSources(sourcesFor()))).toMatchObject({ state: "needs_review" });
        } finally {
          opened.store.close();
        }
      });
    }

    test("an index listing past its cap is unknown, never clean", async () => {
      // 170,000 well-formed entries of 54 bytes: every one is checked, so only the cap can refuse them.
      const capped = fakeGit(
        `case " $* " in *" ls-files -v -s -z "*) yes 'H 100644 e69de29bb2d1d6435b8c95e0d35dfd2b0b3c0391 0\tf' | head -n 170000 | tr '\\n' '\\0'; exit 0;; esac\nexec /usr/bin/git "$@"`,
      );
      expect(INDEX_LISTING_MAX_BYTES).toBeLessThan(170_000 * 54);
      expect(await gatherGitEvidence(wt, sourcesFor({ git: capped }), emptySnapshot(), NOW_MS)).toBeNull();
    });

    test("an index entry in a form it cannot read is unknown, never checked", async () => {
      const odd = fakeGit(`case " $* " in *" ls-files -v -s -z "*) printf 'H 100644 e69de29bb2d1d6435b8c95e0d35dfd2b0b3c0391 0\\tf\\0??\\0'; exit 0;; esac\nexec /usr/bin/git "$@"`);
      expect(await gatherGitEvidence(wt, sourcesFor({ git: odd }), emptySnapshot(), NOW_MS)).toBeNull();
      const plain = fakeGit(`case " $* " in *" ls-files -v -s -z "*) printf 'H 100644 e69de29bb2d1d6435b8c95e0d35dfd2b0b3c0391 0\\tf\\0'; exit 0;; esac\nexec /usr/bin/git "$@"`);
      expect(await gatherGitEvidence(wt, sourcesFor({ git: plain }), emptySnapshot(), NOW_MS)).not.toBeNull();
    });
  });

  test("10: Seorak never reads a .git file; git resolves it", async () => {
    fsCalls.length = 0;
    expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toMatchObject({ linked: true });
    const dotGit = join(wt, ".git");
    expect(fsCalls.some((call) => call === `lstatSync ${dotGit}`)).toBe(true);
    expect(fsCalls.filter((call) => call.endsWith(dotGit) && !call.startsWith("lstatSync "))).toEqual([]);
  });

  describe("11: one deadline bounds every git call of a row", () => {
    test("registered checkouts are looked up within the row's deadline, and an unanswered lookup is asked again by the next row", async () => {
      const slow = [join(base, "r1"), join(base, "r2"), join(base, "r3")];
      for (const dir of slow) {
        mkdirSync(dir);
        git(dir, "init", "-q", "-b", "main");
      }
      // A git that never answers in r1, r2 or r3, on a clock only the test moves: each call there is cut off at its
      // timeout. Every other call is asked of real git and takes no time.
      const slowOne = (dir: string) => slow.find((checkout) => dir === checkout || dir === realpathSync(checkout));
      const clock = manualClock();
      const paced = pacedGit(clock, Number.POSITIVE_INFINITY, (dir) => slowOne(dir) !== undefined);
      const sources = sourcesFor({ registeredCheckouts: [...slow, main], timeoutMs: GIT_EVIDENCE_TIMEOUT_MS, now: clock.now, run: paced.run });
      const asked = () => paced.calls().flatMap((call) => slowOne(call.dir) ?? []);
      expect(await gatherGitEvidence(wt, sources, emptySnapshot(), NOW_MS)).toMatchObject({ linkedToRegistered: false });
      // One deadline for the row: the first slow lookup spent it, so r2 and r3 were never asked. A deadline per lookup
      // would have asked all three.
      expect(asked()).toEqual([slow[0]]);
      // A lookup git did not answer is not remembered: the next row asks it again.
      await gatherGitEvidence(wt, sources, emptySnapshot(), NOW_MS);
      expect(asked()).toEqual([slow[0], slow[0]]);
    });
  });

  describe("12: only an unlocked linked worktree is recreatable", () => {
    test("a locked worktree is not", async () => {
      git(main, "worktree", "lock", wt);
      expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toMatchObject({ linked: true, locked: true });
      expect((await classifyRecord(worktreeRow(), evidenceSources(sourcesFor()))).result.state).toBe("needs_review");
      git(main, "worktree", "unlock", wt);
      expect((await classifyRecord(worktreeRow(), evidenceSources(sourcesFor()))).result.state).toBe("safe");
    });

    test("F12c: a worktree whose lock cannot be checked is not, and says it could not tell", async () => {
      const admin = realpathSync(git(wt, "rev-parse", "--absolute-git-dir").trim());
      fsFaults.set(`lstatSync ${join(admin, "locked")}`, "EACCES");
      expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toMatchObject({ linked: true, locked: null });
      expect(fsCalls).toContain(`lstatSync ${join(admin, "locked")}`);
      expect((await classifyRecord(worktreeRow(), evidenceSources(sourcesFor()))).result).toMatchObject({ state: "needs_review", reasons: ["unverified"] });
      fsFaults.clear();
      expect((await classifyRecord(worktreeRow(), evidenceSources(sourcesFor()))).result.state).toBe("safe");
    });

    test("a checkout whose .git is a folder is not, however clean, merged and pushed", async () => {
      // Registered through a linked worktree of its own, so the checkout itself is not a registered path.
      const clone = join(base, "clone");
      const linkedRegistered = join(base, "clone-wt");
      git(base, "clone", "-q", remote, clone);
      git(clone, "worktree", "add", "-q", linkedRegistered, "-b", "side");
      expect(await gatherGitEvidence(clone, sourcesFor({ registeredCheckouts: [linkedRegistered] }), emptySnapshot(), NOW_MS)).toMatchObject({
        linked: false,
        locked: false,
        pushed: true,
        merged: true,
        dirty: false,
        linkedToRegistered: true,
      });
      const sources = {
        ...evidenceSources(sourcesFor({ registeredCheckouts: [linkedRegistered] })),
        context: { ...evidenceSources(null).context, registeredCheckouts: [linkedRegistered] },
      };
      const result = (await classifyRecord(row("worktree", clone, { tool: "git", root: clone }), sources)).result;
      expect(result.state).toBe("needs_review");
      // Never git worktree remove: it goes to the Trash where trash is built, darwin only (U7w); this context is linux.
      expect(result.fix).toBeNull();
      const onDarwin = { ...sources, context: { ...sources.context, platform: "darwin" as const } };
      expect((await classifyRecord(row("worktree", clone, { tool: "git", root: clone }), onDarwin)).result).toMatchObject({ state: "needs_review", fix: "trash" });
    });
  });

  test("G8: the cache holds at most its bound, oldest out first", async () => {
    const recording = recordingGit();
    const cache = createGitAnswerCache(2);
    const folders = ["a", "b", "c"].map((name) => join(main, name, "node_modules"));
    for (const folder of folders) touch(join(folder, "x", "index.js"));
    const ask = (folder: string) => gatherBuildEvidence(folder, main, sourcesFor({ git: recording.git, cache }), NOW_MS);
    for (const folder of folders) await ask(folder);
    expect(cache.entries.size).toBe(2);
    const before = recording.calls().length;
    await ask(folders[2]!);
    expect(recording.calls().slice(before).map(subcommand)).toEqual(["rev-parse", "check-ignore"]);
    const again = recording.calls().length;
    await ask(folders[0]!);
    expect(recording.calls().slice(again).map(subcommand)).toContain("ls-files");
  });

  test("C7: an untracked lockfile restores nothing for certain, all the way through", async () => {
    touch(join(main, "package-lock.json"), "{}\n");
    touch(join(main, "node_modules", "x", "index.js"));
    const result = (await classifyRecord(row("dependencies", join(main, "node_modules"), { tool: "npm" }), evidenceSources(sourcesFor()))).result;
    expect(result.state).toBe("needs_review");
    expect(result.reasons).toContain("not_reproducible");
    git(main, "add", "package-lock.json");
    git(main, "commit", "-q", "-m", "lock");
    expect((await classifyRecord(row("dependencies", join(main, "node_modules"), { tool: "npm" }), evidenceSources(sourcesFor()))).result).toMatchObject({
      state: "safe",
      reasons: ["restores_from_lockfile"],
    });
  });

  test("E7: the action-time check never answers from the cache, even one that would say safe", async () => {
    touch(join(wt, "feature.txt"));
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "not pushed");
    const cache = createGitAnswerCache();
    const sources = evidenceSources(sourcesFor({ cache }));
    expect((await classifyRecord(worktreeRow(), sources)).result).toMatchObject({ state: "needs_review" });
    // A cached answer gone wrong: it says pushed and merged.
    const [id, entry] = [...cache.entries].find(([key]) => key.startsWith("worktree\0"))!;
    cache.entries.set(id, { ...entry, value: { ...(entry.value as object), pushed: true, merged: true } });
    expect((await classifyRecord(worktreeRow(), sources)).result).toMatchObject({ state: "safe" });
    const opened = openResourceStore({ directory: join(base, "seorak") });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      opened.store.upsertResource(worktreeRow());
      expect(await classifyResourceNow(opened.store, worktreeRow().resourceId, sources)).toMatchObject({ state: "needs_review" });
    } finally {
      opened.store.close();
    }
  });
});

describe("the U5b1 audit's findings", () => {
  const subcommand = (line: string) => line.split(" ").find((word, index, words) => index > 0 && words[index - 1] === "core.attributesFile=/dev/null");

  /** A registered root inside an outer repository that ignores everything, holding a handwritten file in a build folder. */
  function insideOuter(): { root: string; dist: string; modules: string } {
    const outer = join(base, "outer");
    mkdirSync(outer);
    git(outer, "init", "-q", "-b", "main");
    touch(join(outer, ".gitignore"), "*\n");
    git(outer, "add", "-f", ".gitignore");
    git(outer, "commit", "-q", "-m", "ignore everything");
    const root = join(outer, "checkout");
    touch(join(root, "app", "dist", "handwritten-notes.md"), "mine\n");
    touch(join(root, "package-lock.json"), "{}\n");
    touch(join(root, "node_modules", "x", "index.js"));
    return { root, dist: join(root, "app", "dist"), modules: join(root, "node_modules") };
  }

  describe("1: git answers only from the registered root or a repository inside it", () => {
    const shapes: Array<[string, (root: string) => void]> = [
      ["no .git of its own", () => undefined],
      ["an empty .git folder", (root) => mkdirSync(join(root, ".git"))],
      ["an empty .git file", (root) => touch(join(root, ".git"), "")],
      ["a .git file that points nowhere", (root) => touch(join(root, ".git"), `gitdir: ${join(base, "gone")}\n`)],
    ];
    for (const [what, shape] of shapes) {
      test(`a root with ${what}, inside a repository that ignores everything, is not answered for`, async () => {
        const { root, dist, modules } = insideOuter();
        // The outer repository would say: ignored, nothing tracked.
        expect(git(join(root, "app"), "check-ignore", "dist")).toBe("dist");
        shape(root);
        const recording = recordingGit();
        const cache = createGitAnswerCache();
        expect(await gatherBuildEvidence(dist, root, sourcesFor({ git: recording.git, cache }), NOW_MS)).toBeNull();
        expect(await gatherRestoreEvidence(modules, "npm", root, sourcesFor({ git: recording.git, cache }), NOW_MS)).toBeNull();
        // Only which repository answers was asked, each time with the root's parent as the ceiling.
        expect(recording.calls().map(subcommand)).toEqual(["rev-parse", "rev-parse"]);
      });
    }

    test("git is asked with the root's real parent as its ceiling", async () => {
      const seen = join(base, "ceilings");
      const ceilingGit = fakeGit(`printf '%s\\n' "\${GIT_CEILING_DIRECTORIES-unset}" >> '${seen}'\nexec /usr/bin/git "$@"`);
      touch(join(main, "node_modules", "x", "index.js"));
      await gatherBuildEvidence(join(main, "node_modules"), main, sourcesFor({ git: ceilingGit }), NOW_MS);
      await gatherRestoreEvidence(join(main, "node_modules"), "npm", main, sourcesFor({ git: ceilingGit }), NOW_MS);
      const ceilings = readFileSync(seen, "utf8").trim().split("\n");
      // Build: which repository, check-ignore, ls-files; restore of the manifest beside it: which repository, ls-files.
      expect(ceilings.length).toBe(5);
      expect(new Set(ceilings)).toEqual(new Set([base]));
    });

    test("a repository inside the root answers for a folder inside it", async () => {
      touch(join(wt, "node_modules", "x", "index.js"));
      expect(await gatherBuildEvidence(join(wt, "node_modules"), main, sourcesFor(), NOW_MS)).toEqual({ ignored: true, trackedInside: false });
    });

    test("a repository whose work tree is elsewhere, or a folder outside the root, is not answered for", async () => {
      const root = join(base, "moved");
      touch(join(root, "app", "dist", "a.js"));
      git(root, "init", "-q", "-b", "main");
      mkdirSync(join(base, "elsewhere"));
      git(root, "config", "core.worktree", join(base, "elsewhere"));
      expect(await gatherBuildEvidence(join(root, "app", "dist"), root, sourcesFor(), NOW_MS)).toBeNull();
      // A work tree set above the root holds the folder but is not the root's.
      git(root, "config", "core.worktree", base);
      expect(git(join(root, "app"), "rev-parse", "--show-toplevel")).toBe(base);
      expect(await gatherBuildEvidence(join(root, "app", "dist"), root, sourcesFor(), NOW_MS)).toBeNull();
      // A work tree set inside the root that does not hold the folder.
      mkdirSync(join(root, "other"));
      git(root, "config", "core.worktree", join(root, "other"));
      expect(await gatherBuildEvidence(join(root, "app", "dist"), root, sourcesFor(), NOW_MS)).toBeNull();
      // The folder must be inside the root it is asked under: git is not even asked.
      touch(join(main, "node_modules", "x", "index.js"));
      const recording = recordingGit();
      expect(await gatherBuildEvidence(join(main, "node_modules"), wt, sourcesFor({ git: recording.git }), NOW_MS)).toBeNull();
      expect(await gatherBuildEvidence(join(main, "node_modules"), null, sourcesFor({ git: recording.git }), NOW_MS)).toBeNull();
      expect(await gatherRestoreEvidence(join(main, "node_modules"), "npm", wt, sourcesFor({ git: recording.git }), NOW_MS)).toBeNull();
      expect(recording.calls()).toEqual([]);
    });
  });

  describe("5: a lockfile above a folder restores it only with the manifest beside it tracked", () => {
    beforeEach(() => {
      touch(join(main, "package-lock.json"), "{}\n");
      touch(join(main, "packages", "x", "package.json"), "{}\n");
      git(main, "add", "package-lock.json", "packages/x/package.json");
      git(main, "commit", "-q", "-m", "workspace");
      touch(join(main, "tools", "legacy", "package.json"), "{}\n");
      for (const folder of ["packages/x", "tools/legacy", "tools/bare"]) touch(join(main, folder, "node_modules", "y", "index.js"));
    });

    test("a lockfile beside the folder needs no manifest", async () => {
      touch(join(main, "tools", "locked", "package-lock.json"), "{}\n");
      git(main, "add", "tools/locked/package-lock.json");
      git(main, "commit", "-q", "-m", "locked");
      touch(join(main, "tools", "locked", "node_modules", "y", "index.js"));
      expect(await gatherRestoreEvidence(join(main, "tools", "locked", "node_modules"), "npm", main, sourcesFor(), NOW_MS)).toEqual({ source: "lockfile", tracked: true });
    });

    test("a workspace member whose manifest git tracks restores from the root lockfile", async () => {
      expect(await gatherRestoreEvidence(join(main, "packages", "x", "node_modules"), "npm", main, sourcesFor(), NOW_MS)).toEqual({ source: "lockfile", tracked: true });
    });

    test("U5e: a tracked manifest beside the folder does not make an untracked lockfile above it restore", async () => {
      touch(join(main, "apps", "z", "package.json"), "{}\n");
      git(main, "add", "apps/z/package.json");
      git(main, "commit", "-q", "-m", "member");
      // The nearest lockfile, nearer than the root's, is one git does not track.
      touch(join(main, "apps", "package-lock.json"), "{}\n");
      touch(join(main, "apps", "z", "node_modules", "y", "index.js"));
      expect(await gatherRestoreEvidence(join(main, "apps", "z", "node_modules"), "npm", main, sourcesFor(), NOW_MS)).toEqual({ source: "lockfile", tracked: false });
    });

    test("an untracked manifest, or none, beside the folder restores nothing for certain", async () => {
      expect(await gatherRestoreEvidence(join(main, "tools", "legacy", "node_modules"), "npm", main, sourcesFor(), NOW_MS)).toEqual({ source: "lockfile", tracked: false });
      expect(await gatherRestoreEvidence(join(main, "tools", "bare", "node_modules"), "npm", main, sourcesFor(), NOW_MS)).toEqual({ source: "lockfile", tracked: false });
      // Tracked once git tracks it, whatever the cache held.
      const cache = createGitAnswerCache();
      expect(await gatherRestoreEvidence(join(main, "tools", "legacy", "node_modules"), "npm", main, sourcesFor({ cache }), NOW_MS)).toEqual({ source: "lockfile", tracked: false });
      git(main, "add", "tools/legacy/package.json");
      git(main, "commit", "-q", "-m", "legacy");
      expect(await gatherRestoreEvidence(join(main, "tools", "legacy", "node_modules"), "npm", main, sourcesFor({ cache }), NOW_MS)).toEqual({ source: "lockfile", tracked: true });
    });
  });
});

describe("the U6b fix re-audit's findings", () => {
  /** The module's git, and Homebrew's where this machine has it: the audit read both. */
  const GITS: ReadonlyArray<string | null> = [null, ...(existsSync("/opt/homebrew/bin/git") ? ["/opt/homebrew/bin/git"] : [])];

  function evidenceSources(git: GitEvidenceSources | null): EvidenceSources {
    return {
      adapter: { syncState: async () => ({ synced: false }), isPrivacyProtected: () => false },
      context: { platform: "linux", home: join(base, "home"), seorakDir: join(base, "seorak"), registeredCheckouts: [main], foldsCase: () => null },
      keep: { paths: [] },
      snapshot: emptySnapshot(),
      endedAt: () => null,
      now: () => NOW_MS,
      git,
    };
  }

  /** A worktree row as the scanner records it after a complete, clean walk a minute ago. */
  function worktreeRow(path: string, label: string): ResourceRecord {
    const stat = lstatSync(path);
    return sampleRecord({
      resourceId: resourceIdFor("worktree", { type: "path", path }),
      kind: "worktree",
      tool: "git",
      location: { type: "path", path },
      root: main,
      device: stat.dev,
      inode: stat.ino,
      pattern: "<repo>/worktree",
      label,
      bytes: { apparent: 100, private: 4_096, basis: "allocated_unshared", measuredAt: new Date(NOW_MS - 60_000).toISOString(), topMtimeMs: Math.floor(stat.mtimeMs) },
      lastActivityAt: new Date(NOW_MS - 30 * DAY_MS).toISOString(),
      facts: { measure: { files: 1, dirs: 1, unreadableDirs: 0, git: { atRoot: true, below: 0, bare: 0 }, credentialNames: 0 } },
    });
  }

  for (const binary of GITS) {
    test(`1: a worktree whose own config points git at another worktree gets no answer, and is never safe (${binary ?? "the module's git"})`, async () => {
      // `other` is a clean, pushed, merged linked worktree; `wt` holds a note nothing else has.
      const other = join(main, ".claude", "worktrees", "other");
      git(main, "worktree", "add", "-q", other, "-b", "other");
      touch(join(wt, "notes", "precious.md"), "only here\n");
      const sources = () => createGitEvidenceSources({ registeredCheckouts: [main], timeoutMs: TEST_GIT_TIMEOUT_MS, ...(binary === null ? {} : { git: binary }) });
      // Before the redirect, git answers for wt and sees the note.
      const before = await gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS);
      expect(before).not.toBeNull();
      expect((await classifyRecord(worktreeRow(wt, "main/.claude/worktrees/wt"), evidenceSources(sources()))).result.state).not.toBe("safe");

      git(main, "config", "extensions.worktreeConfig", "true");
      git(wt, "config", "--worktree", "core.worktree", other);
      // Plain git now reports on `other` from inside wt: the redirect is live.
      expect(git(wt, "rev-parse", "--show-toplevel")).toBe(other);

      expect(await gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS)).toBeNull();
      const verdict = (await classifyRecord(worktreeRow(wt, "main/.claude/worktrees/wt"), evidenceSources(sources()))).result;
      expect(verdict.state).not.toBe("safe");
      expect(verdict.fix).not.toBe("remove_worktree");
      // `other` is its own toplevel: git still answers for it, clean.
      expect(await gatherGitEvidence(other, sources(), emptySnapshot(), NOW_MS)).toMatchObject({ broken: false });
      expect(existsSync(join(wt, "notes", "precious.md"))).toBe(true);
    });

    test(`1: a worktree whose own config points git at the checkout above it gets no answer either (${binary ?? "the module's git"})`, async () => {
      touch(join(wt, "notes", "precious.md"), "only here\n");
      const sources = () => createGitEvidenceSources({ registeredCheckouts: [main], timeoutMs: TEST_GIT_TIMEOUT_MS, ...(binary === null ? {} : { git: binary }) });
      git(main, "config", "extensions.worktreeConfig", "true");
      git(wt, "config", "--worktree", "core.worktree", main);
      // The folder git reports on holds wt: an answer about it is still not one about wt.
      expect(git(wt, "rev-parse", "--show-toplevel")).toBe(main);
      expect(await gatherGitEvidence(wt, sources(), emptySnapshot(), NOW_MS)).toBeNull();
      const verdict = (await classifyRecord(worktreeRow(wt, "main/.claude/worktrees/wt"), evidenceSources(sources()))).result;
      expect(verdict.state).not.toBe("safe");
      expect(verdict.fix).not.toBe("remove_worktree");
    });
  }
});

describe("the U6b fix 2 re-check's findings", () => {
  const GITS: ReadonlyArray<string | null> = [null, ...(existsSync("/opt/homebrew/bin/git") ? ["/opt/homebrew/bin/git"] : [])];

  function evidenceSources(git: GitEvidenceSources): EvidenceSources {
    return {
      adapter: { syncState: async () => ({ synced: false }), isPrivacyProtected: () => false },
      context: { platform: "linux", home: join(base, "home"), seorakDir: join(base, "seorak"), registeredCheckouts: [main], foldsCase: () => null },
      keep: { paths: [] },
      snapshot: emptySnapshot(),
      endedAt: () => null,
      now: () => NOW_MS,
      git,
    };
  }

  /** A worktree row as the scanner records it after a complete, clean walk a minute ago. */
  function worktreeRow(path: string): ResourceRecord {
    const stat = lstatSync(path);
    return sampleRecord({
      resourceId: resourceIdFor("worktree", { type: "path", path }),
      kind: "worktree",
      tool: "git",
      location: { type: "path", path },
      root: main,
      device: stat.dev,
      inode: stat.ino,
      pattern: "<repo>/worktree",
      label: "main/.claude/worktrees/wt",
      bytes: { apparent: 100, private: 4_096, basis: "allocated_unshared", measuredAt: new Date(NOW_MS - 60_000).toISOString(), topMtimeMs: Math.floor(stat.mtimeMs) },
      lastActivityAt: new Date(NOW_MS - 30 * DAY_MS).toISOString(),
      facts: { measure: { files: 1, dirs: 1, unreadableDirs: 0, git: { atRoot: true, below: 0, bare: 0 }, credentialNames: 0 } },
    });
  }

  /** `path` with the registered checkout's folder spelled in capitals: the same folder on a case-insensitive volume, none on a case-sensitive one. */
  const respelled = (path: string) => join(base, "MAIN", path.slice(main.length + 1));

  for (const binary of GITS) {
    const sourcesWith = (registered: string) => createGitEvidenceSources({ registeredCheckouts: [registered], timeoutMs: TEST_GIT_TIMEOUT_MS, ...(binary === null ? {} : { git: binary }) });

    test(`1: a worktree whose own config points git at a folder inside it, holding a copy of every tracked file, gets no answer and is never safe (${binary ?? "the module's git"})`, async () => {
      const sub = join(wt, "sub");
      for (const file of git(wt, "ls-files").split("\n").filter(Boolean)) {
        mkdirSync(dirname(join(sub, file)), { recursive: true });
        copyFileSync(join(wt, file), join(sub, file));
      }
      touch(join(wt, "precious.md"), "only here\n");
      git(main, "config", "extensions.worktreeConfig", "true");
      git(wt, "config", "--worktree", "core.worktree", sub);
      // Plain git from wt reports on sub, and finds it clean: precious.md is outside the work tree it reads.
      expect(git(wt, "rev-parse", "--show-toplevel")).toBe(sub);
      expect(git(wt, "status", "--porcelain")).toBe("");

      expect(await gatherGitEvidence(wt, sourcesWith(main), emptySnapshot(), NOW_MS)).toBeNull();
      const verdict = (await classifyRecord(worktreeRow(wt), evidenceSources(sourcesWith(main)))).result;
      expect(verdict.state).not.toBe("safe");
      expect(verdict.fix).not.toBe("remove_worktree");
      // Spelled another way, the row is still not the folder git reports on.
      if (existsSync(join(base, "MAIN"))) expect(await gatherGitEvidence(respelled(wt), sourcesWith(main), emptySnapshot(), NOW_MS)).toBeNull();
      expect(existsSync(join(wt, "precious.md"))).toBe(true);
    });

    test(`2: a worktree recorded in another spelling of its folder answers as that folder, and a git process in the folder as the volume spells it still holds its locks (${binary ?? "the module's git"})`, async (ctx) => {
      if (!existsSync(join(base, "MAIN"))) ctx.skip();
      const spelled = respelled(wt);
      const answer = await gatherGitEvidence(spelled, sourcesWith(main), emptySnapshot(), NOW_MS);
      expect(answer).toEqual(await gatherGitEvidence(wt, sourcesWith(main), emptySnapshot(), NOW_MS));
      expect(answer).toMatchObject({ broken: false, linkedToRegistered: true });

      const old = new Date(NOW_MS - 2 * DAY_MS);
      const lock = join(main, ".git", "worktrees", "wt", "index.lock");
      touch(lock, "");
      utimesSync(lock, old, old);
      expect((await gatherGitEvidence(spelled, sourcesWith(main), emptySnapshot(), NOW_MS))!.staleLocks).toBe(1);
      // A process's folder is named as the volume spells it, which is how git names the work tree.
      const inside = emptySnapshot();
      inside.processes.push(proc(7, "git"));
      inside.cwd.set(7, join(wt, "src"));
      expect((await gatherGitEvidence(spelled, sourcesWith(main), inside, NOW_MS))!.staleLocks).toBeNull();
      // The row's own spelling is looked for too, should a snapshot name the folder that way.
      const recorded = emptySnapshot();
      recorded.processes.push(proc(8, "git"));
      recorded.cwd.set(8, join(spelled, "src"));
      expect((await gatherGitEvidence(spelled, sourcesWith(main), recorded, NOW_MS))!.staleLocks).toBeNull();
    });

    test(`2: a registered checkout stored in another spelling still links its worktrees, and so does a worktree whose .git file spells its repository another way (${binary ?? "the module's git"})`, async (ctx) => {
      if (!existsSync(join(base, "MAIN"))) ctx.skip();
      expect(await gatherGitEvidence(wt, sourcesWith(join(base, "MAIN")), emptySnapshot(), NOW_MS)).toMatchObject({ broken: false, linkedToRegistered: true });

      // git reports the repository's dirs as the .git file spells them.
      writeFileSync(join(wt, ".git"), `gitdir: ${join(base, "MAIN", ".git", "worktrees", "wt")}\n`);
      expect(git(wt, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(join(base, "MAIN", ".git"));
      expect(await gatherGitEvidence(wt, sourcesWith(main), emptySnapshot(), NOW_MS)).toMatchObject({ broken: false, linkedToRegistered: true });
      // Another repository is still not this one's.
      const other = join(base, "other");
      mkdirSync(other);
      git(other, "init", "-q", "-b", "main");
      expect(await gatherGitEvidence(wt, sourcesWith(other), emptySnapshot(), NOW_MS)).toMatchObject({ linkedToRegistered: false });
    });

    test(`2: a registered checkout whose repository cannot be read is not the worktree's (${binary ?? "the module's git"})`, async () => {
      const unreadable = { ...sourcesWith(main), registeredCommonDir: async () => join(base, "gone") };
      expect(await gatherGitEvidence(wt, unreadable, emptySnapshot(), NOW_MS)).toMatchObject({ broken: false, linkedToRegistered: false });
    });

    test(`2: a work tree that cannot be read is never the row's folder (${binary ?? "the module's git"})`, async (ctx) => {
      if (!existsSync(join(base, "MAIN"))) ctx.skip();
      const real = sourcesWith(main).guard;
      // git names the work tree as the volume spells it; here that spelling resolves to a folder that is not there.
      const guard = { resolve: (path: string) => (path === wt ? join(base, "gone") : real.resolve(path)) };
      const sources = createGitEvidenceSources({ registeredCheckouts: [main], guard, timeoutMs: TEST_GIT_TIMEOUT_MS, ...(binary === null ? {} : { git: binary }) });
      expect(await gatherGitEvidence(respelled(wt), sources, emptySnapshot(), NOW_MS)).toBeNull();
    });
  }
});

describe("re-check of 7ac8bebc, finding 2: a worktree's evidence where a ref is named as the SHA-1 empty tree", () => {
  const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

  /** A checkout whose one tracked file a clean filter is named for and configured, the file's times a day ahead of the index. */
  function armed(name: string, format: "sha1" | "sha256"): { dir: string; marker: string } {
    const dir = join(base, name);
    const marker = join(base, `${name}-MARK`);
    mkdirSync(dir);
    git(dir, "init", "-q", `--object-format=${format}`, "-b", "main");
    touch(join(dir, "a.txt"));
    touch(join(dir, ".gitattributes"), "* filter=mark\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "a");
    git(dir, "config", "filter.mark.clean", `sh -c 'touch ${marker}; cat'`);
    const ahead = new Date(Date.now() + DAY_MS);
    for (const file of ["a.txt", ".gitattributes"]) utimesSync(join(dir, file), ahead, ahead);
    return { dir, marker };
  }

  test("in a SHA-256 repository there is no evidence, with the ref or without it, and the filter never runs", async () => {
    for (const planted of [true, false]) {
      const { dir, marker } = armed(`evidence-256-${planted}`, "sha256");
      if (planted) git(dir, "branch", EMPTY_TREE);
      // The filter is live: plain git runs it.
      git(dir, "status", "--porcelain");
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);
      const ahead = new Date(Date.now() + 2 * DAY_MS);
      for (const file of ["a.txt", ".gitattributes"]) utimesSync(join(dir, file), ahead, ahead);
      const recording = recordingGit();
      for (const sources of [sourcesFor({ registeredCheckouts: [dir] }), sourcesFor({ registeredCheckouts: [dir], git: recording.git })]) {
        expect(await gatherGitEvidence(dir, sources, emptySnapshot(), NOW_MS), String(planted)).toBeNull();
      }
      expect(existsSync(marker), String(planted)).toBe(false);
      // Status itself was never run: the call that names the format came back with another.
      expect(recording.calls().some((line) => line.includes("--show-object-format"))).toBe(true);
      expect(recording.calls().filter((line) => / status( |$)/.test(line))).toEqual([]);
      rmSync(join(base, "git-calls.txt"), { force: true });
    }
  });

  test("in a SHA-1 repository the same ref changes nothing: the evidence is read and the filter never runs", async () => {
    const { dir, marker } = armed("evidence-1", "sha1");
    git(dir, "branch", EMPTY_TREE);
    writeFileSync(join(dir, ".git", EMPTY_TREE), `${head(dir)}\n`);
    const evidence = await gatherGitEvidence(dir, sourcesFor({ registeredCheckouts: [dir] }), emptySnapshot(), NOW_MS);
    expect(evidence).toMatchObject({ head: head(dir), dirty: false });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("re-check of 4f3e21cb: a repository whose path holds a newline gets no git answer", () => {
  /** A git that logs each call's arguments ended by NULs, since a path in them may hold a newline, then runs the real one. */
  function nulRecordingGit(): { git: string; calls: () => string[][] } {
    const log = join(base, "git-calls.nul");
    const script = join(base, "bin", "nul-recording-git");
    touch(script, `#!/bin/sh\nprintf '%s\\0' "$@" >> '${log}'\nprintf 'END\\0' >> '${log}'\nexec /usr/bin/git "$@"\n`);
    chmodSync(script, 0o755);
    const calls = () =>
      (existsSync(log) ? readFileSync(log, "utf8") : "")
        .split("END\0")
        .filter((call) => call.length > 0)
        .map((call) => call.split("\0").slice(0, -1));
    return { git: script, calls };
  }
  /** Whether a call's arguments run `asked`, in order, after the global ones. */
  const runs = (call: string[], asked: string[]) => call.join("\0").endsWith(asked.join("\0"));

  /** A committed checkout at `dir`, its folders made first. */
  function checkout(dir: string): void {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    touch(join(dir, ".gitignore"), "dist/\n");
    touch(join(dir, "package.json"), "{}\n");
    touch(join(dir, "package-lock.json"), "{}\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
  }

  test("a worktree whose git dir's first three lines name two other folders and a link back to it is never read past the one call that names its dirs", async () => {
    // The checkout is at `<x>\n<y>\n<z>`, so its git dir prints as `<x>`, `<y>`, `<z>/.git`; and `<z>/.git` links to the checkout.
    const [x, y, z] = ["nl-x", "nl-y", "nl-z"].map((name) => join(base, name));
    for (const dir of [x!, y!, z!]) mkdirSync(dir);
    const dir = `${x}\n${y}\n${z}`;
    checkout(dir);
    symlinkSync(dir, join(z!, ".git"));
    const recording = nulRecordingGit();
    expect(await gatherGitEvidence(dir, sourcesFor({ registeredCheckouts: [dir], git: recording.git }), emptySnapshot(), NOW_MS)).toBeNull();
    // The shape is the one described: the first three lines are the two folders and the link.
    expect(git(dir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel").split("\n").slice(0, 3)).toEqual([x, y, `${z}/.git`]);
    expect(recording.calls()).toHaveLength(1);
    expect(runs(recording.calls()[0]!, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"])).toBe(true);
  });

  test("a build or dependency folder whose checkout's path reads as the root and two other folders has no answer from git", async () => {
    // The checkout is at `<root>/\n<y>\n<z>`, so its top level prints as `<root>/`, `<y>`, `<z>`: inside the root, and two real folders.
    const root = join(base, "nl-root");
    const [y, z] = ["nl-y", "nl-z"].map((name) => join(base, name));
    for (const dir of [root, y!, z!]) mkdirSync(dir);
    const dir = `${root}/\n${y}\n${z}`;
    checkout(dir);
    touch(join(dir, "dist", "app.js"));
    touch(join(dir, "node_modules", "x", "index.js"));
    expect(git(dir, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir").split("\n").slice(0, 3)).toEqual([`${root}/`, y, z]);
    const recording = nulRecordingGit();
    const sources = sourcesFor({ registeredCheckouts: [root], git: recording.git });
    expect(await gatherBuildEvidence(join(dir, "dist"), root, sources, NOW_MS)).toBeNull();
    expect(await gatherRestoreEvidence(join(dir, "node_modules"), "npm", root, sources, NOW_MS)).toBeNull();
    // Each asked which repository answers, and nothing after.
    expect(recording.calls().map((call) => runs(call, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"]))).toEqual([true, true]);
  });
});


describe("re-check of f36423d8, finding 3: a remote name holding a newline never shifts the refs listing", () => {
  /**
   * A remote `a` whose default branch holds HEAD, and branch main's upstream on
   * a second remote, `name`, read from a legacy remotes file, whose tracking
   * ref also holds HEAD. That remote names no default branch, so merged is
   * unknown; a listing shifted to read the upstream's remote as `a` would say
   * merged.
   */
  function upstreamOn(name: string): string {
    const dir = join(base, `refs-${Buffer.from(name).toString("hex")}`);
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    touch(join(dir, "a.txt"));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "a");
    git(dir, "config", "remote.a.url", "/nowhere");
    git(dir, "config", "remote.a.fetch", "+refs/heads/*:refs/remotes/a/*");
    git(dir, "update-ref", "refs/remotes/a/main", head(dir));
    git(dir, "symbolic-ref", "refs/remotes/a/HEAD", "refs/remotes/a/main");
    touch(join(dir, ".git", "remotes", name), "URL: /nowhere\nPull: refs/heads/main:refs/remotes/zzz/main\n");
    git(dir, "update-ref", "refs/remotes/zzz/main", head(dir));
    git(dir, "config", "branch.main.remote", name);
    git(dir, "config", "branch.main.merge", "refs/heads/main");
    return dir;
  }

  const listing = (dir: string) =>
    execFileSync("git", ["for-each-ref", "--format=%(refname)%00%(symref)%00%(upstream:remotename)", "refs/remotes", "refs/heads/main"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: FIXTURE_ENV,
    });

  test("the control: an upstream on a remote with no default branch leaves merged unknown", async () => {
    const dir = upstreamOn("ab");
    expect(listing(dir)).toContain("refs/heads/main\0\0ab\n");
    expect(await gatherGitEvidence(dir, sourcesFor({ registeredCheckouts: [dir] }), emptySnapshot(), NOW_MS)).toMatchObject({ hasRemote: true, merged: null });
  });

  test.each([
    ["a newline inside", "a\nb", "refs/heads/main\0\0a\nb\n"],
    ["a newline at the end, which leaves an empty line", "a\n", "refs/heads/main\0\0a\n\n"],
    ["a newline at the start", "\na", "refs/heads/main\0\0\na\n"],
  ])("a remote name with %s gives no answer, never merged", async (_shape, name, shifted) => {
    const dir = upstreamOn(name);
    // The listing is the shifted one: read line by line, the upstream's remote would be `a` (or empty).
    expect(listing(dir)).toContain(shifted);
    expect(await gatherGitEvidence(dir, sourcesFor({ registeredCheckouts: [dir] }), emptySnapshot(), NOW_MS)).toBeNull();
  });

  test("a listing whose last line has no newline gives no answer: read anyway, its last field would lose a character", async () => {
    const dir = upstreamOn("ab");
    // The control's refs, the upstream's line last. Cut one character short, `ab` reads as `a`, whose default branch holds HEAD.
    const lines = "refs/remotes/a/HEAD\\0refs/remotes/a/main\\0\\nrefs/remotes/a/main\\0\\0\\nrefs/remotes/zzz/main\\0\\0\\nrefs/heads/main\\0\\0ab";
    const answering = (listing: string) => fakeGit(`case "$*" in *" for-each-ref "*) printf '${listing}';; *) exec /usr/bin/git "$@";; esac`);
    const sources = (listing: string) => sourcesFor({ registeredCheckouts: [dir], git: answering(listing) });
    expect(await gatherGitEvidence(dir, sources(`${lines}\\n`), emptySnapshot(), NOW_MS)).toMatchObject({ hasRemote: true, merged: null });
    expect(await gatherGitEvidence(dir, sources(lines), emptySnapshot(), NOW_MS)).toBeNull();
  });
});

describe("re-check of f36423d8, finding 2: status never runs in a submodule", () => {
  const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  type Kind = "info" | "tree" | "sha256";

  /**
   * A SHA-1 superproject with one submodule at `m` whose clean filter writes
   * the marker: (info) a SHA-1 submodule whose own git dir holds
   * `info/attributes` naming it, (tree) one whose committed `.gitattributes`
   * names it, (sha256) a SHA-256 repository with `.gitattributes` committed and
   * the ref named as the SHA-1 empty tree planted, its gitlink put in the index
   * by hand. The gitlink is then taken out of the index again.
   */
  function superWith(kind: Kind): { sup: string; sub: string; gitlink: string; marker: string; ahead: () => void } {
    const sup = join(base, `super-${kind}`);
    const marker = join(base, `super-${kind}-MARK`);
    const filter = `sh -c 'echo ran >> ${marker}; cat'`;
    mkdirSync(sup);
    git(sup, "init", "-q", "-b", "main");
    touch(join(sup, "top.txt"));
    git(sup, "add", "-A");
    git(sup, "commit", "-q", "-m", "top");
    const sub = join(sup, "m");
    let files: string[];
    if (kind === "sha256") {
      mkdirSync(sub);
      git(sub, "init", "-q", "--object-format=sha256", "-b", "main");
      touch(join(sub, "s.txt"));
      touch(join(sub, ".gitattributes"), "* filter=mark\n");
      git(sub, "add", "-A");
      git(sub, "commit", "-q", "-m", "s");
      git(sub, "branch", EMPTY_TREE, "HEAD");
      git(sub, "config", "filter.mark.clean", filter);
      git(sup, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},m`);
      git(sup, "commit", "-q", "-m", "m");
      files = ["s.txt", ".gitattributes"];
    } else {
      const src = join(base, `src-${kind}`);
      mkdirSync(src);
      git(src, "init", "-q", "-b", "main");
      touch(join(src, "s.txt"));
      if (kind === "tree") touch(join(src, ".gitattributes"), "* filter=mark\n");
      git(src, "add", "-A");
      git(src, "commit", "-q", "-m", "s");
      git(sup, "-c", "protocol.file.allow=always", "submodule", "add", "-q", src, "m");
      git(sup, "commit", "-q", "-m", "m");
      if (kind === "info") touch(join(sup, ".git", "modules", "m", "info", "attributes"), "* filter=mark\n");
      git(sub, "config", "filter.mark.clean", filter);
      files = kind === "tree" ? ["s.txt", ".gitattributes"] : ["s.txt"];
    }
    const gitlink = git(sup, "ls-files", "-s", "m").split(" ")[1]!;
    let hours = 2;
    // Times moved ahead of the index, so status must read content to settle them.
    const ahead = () => {
      hours += 1;
      const at = new Date(Date.now() + hours * 60 * 60_000);
      for (const file of files) utimesSync(join(sub, file), at, at);
    };
    return { sup, sub, gitlink, marker, ahead };
  }

  /** gatherGitEvidence's own calls, with `change` run once, right after the first index listing answers. */
  function changedAfterIndexCheck(sources: GitEvidenceSources, change: () => void): Parameters<typeof gatherGitEvidence>[4] {
    const real = gitCaller(sources);
    let done = false;
    return async (dir, args, maxBytes, ceiling) => {
      const out = await real(dir, args, maxBytes, ceiling);
      if (!done && args[0] === "ls-files" && args.includes("-v")) {
        change();
        done = true;
      }
      return out;
    };
  }

  test.each(["info", "tree", "sha256"] as const)("(%s) a gitlink added between the index check and status gives no answer, and the filter never runs", async (kind) => {
    const { sup, gitlink, marker, ahead } = superWith(kind);
    // Armed: plain status in the superproject runs the submodule's filter.
    ahead();
    git(sup, "status", "--porcelain=v2");
    expect(existsSync(marker), kind).toBe(true);
    rmSync(marker);
    git(sup, "update-index", "--force-remove", "m");
    git(sup, "commit", "-q", "-m", "drop m from the index");
    ahead();
    const sources = sourcesFor({ registeredCheckouts: [sup] });
    const call = changedAfterIndexCheck(sources, () => git(sup, "update-index", "--add", "--cacheinfo", `160000,${gitlink},m`));
    expect(await gatherGitEvidence(sup, sources, emptySnapshot(), NOW_MS, call)).toBeNull();
    expect(existsSync(marker), kind).toBe(false);
  });

  test("status is asked with submodules ignored, so it never runs one", async () => {
    const recording = recordingGit();
    expect(await gatherGitEvidence(wt, sourcesFor({ git: recording.git }), emptySnapshot(), NOW_MS)).not.toBeNull();
    const status = recording.calls().filter((line) => / status /.test(line));
    expect(status).toHaveLength(1);
    expect(status[0]).toContain(" --ignore-submodules=all");
    expect(status[0]).not.toContain("--ignore-submodules=none");
  });

  test("any write to the index between its two reads gives no answer; an index nothing wrote between them is answered", async () => {
    const sources = sourcesFor();
    touch(join(wt, "new.txt"));
    const call = changedAfterIndexCheck(sources, () => git(wt, "add", "new.txt"));
    expect(await gatherGitEvidence(wt, sources, emptySnapshot(), NOW_MS, call)).toBeNull();
    expect(await gatherGitEvidence(wt, sourcesFor(), emptySnapshot(), NOW_MS)).toMatchObject({ dirty: true });
  });
});

describe("re-check of 167fa204, S1: the index is the same file at both reads, not only the same listing", () => {
  const GITS = ["/usr/bin/git", "/opt/homebrew/bin/git"].filter((path) => existsSync(path));
  const indexFile = () => join(main, ".git", "worktrees", "wt", "index");
  const identity = () => {
    const stat = lstatSync(indexFile(), { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  };

  for (const binary of GITS) {
    test(`a gitlink added after the first read and taken out before the second gives no answer, though both listings read the same (${binary})`, async () => {
      const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
      const run = (...args: string[]) => execFileSync(binary, ["-C", wt, ...args], { stdio: "ignore", env: FIXTURE_ENV });
      const sources = sourcesFor({ git: binary });
      const real = gitCaller(sources);
      const listings: string[] = [];
      let step = 0;
      const call: Parameters<typeof gatherGitEvidence>[4] = async (dir, args, maxBytes, ceiling) => {
        const out = await real(dir, args, maxBytes, ceiling);
        if (args[0] === "ls-files" && args.includes("-v")) {
          listings.push(out?.stdout ?? "");
          if (step === 0) {
            run("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},m`);
            step = 1;
          }
        } else if (args[0] === "status" && step === 1) {
          expect(out?.status, version).toBe(0);
          run("update-index", "--force-remove", "m");
          step = 2;
        }
        return out;
      };
      expect(await gatherGitEvidence(wt, sources, emptySnapshot(), NOW_MS, call), version).toBeNull();
      expect(step, version).toBe(2);
      expect(listings, version).toHaveLength(2);
      expect(listings[1], version).toBe(listings[0]);
      // Untouched since, the same worktree is answered by the same git.
      expect(await gatherGitEvidence(wt, sourcesFor({ git: binary }), emptySnapshot(), NOW_MS), version).toMatchObject({ dirty: false });
    });

    test(`status that plain git would follow by writing the index never writes it, so the identity holds and the worktree is answered (${binary})`, async () => {
      const version = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
      const stale = () => {
        const at = new Date(Date.now() + 3 * 60 * 60_000);
        utimesSync(join(wt, "README.md"), at, at);
      };
      // Armed: a tracked file's times moved, plain status refreshes the index and writes it.
      stale();
      const before = identity();
      execFileSync(binary, ["-C", wt, "status", "--porcelain=v2"], { stdio: "ignore", env: FIXTURE_ENV });
      expect(identity(), version).not.toBe(before);
      stale();
      const held = identity();
      expect(await gatherGitEvidence(wt, sourcesFor({ git: binary }), emptySnapshot(), NOW_MS), version).toMatchObject({ dirty: false });
      expect(identity(), version).toBe(held);
    });
  }
});

describe("re-check of f36423d8, mutant C13: a git that names its dirs as relative paths", () => {
  test("gives no evidence, whichever of the three is relative; the same fake naming them absolute does", async () => {
    const asked = "rev-parse --path-format=absolute --git-dir --git-common-dir --show-toplevel";
    const [gitDir, commonDir, top] = git(wt, ...asked.split(" ")).split("\n") as [string, string, string];
    const answering = (dirs: readonly string[]) =>
      fakeGit(`case "$*" in *"${asked}"*) printf '%s\\n' ${dirs.map((dir) => JSON.stringify(dir)).join(" ")};; *) exec /usr/bin/git "$@";; esac`);
    expect(await gatherGitEvidence(wt, sourcesFor({ git: answering([gitDir, commonDir, top]) }), emptySnapshot(), NOW_MS)).not.toBeNull();
    // Relative to where git ran, each is the same folder; git asked for absolute paths never prints one, so none is read.
    for (const dirs of [
      [relative(top, gitDir), commonDir, top],
      [gitDir, relative(top, commonDir), top],
      [gitDir, commonDir, "."],
    ]) {
      expect(await gatherGitEvidence(wt, sourcesFor({ git: answering(dirs) }), emptySnapshot(), NOW_MS), dirs.join(" ")).toBeNull();
    }
  });
});

type GitEvidenceAnswer = Awaited<ReturnType<typeof gatherGitEvidence>>;

describe("re-check of b7316c93, finding 1: pushed and merged are asked of the commit status reported, never of HEAD as it is later", () => {
  const GITS = ["/usr/bin/git", "/opt/homebrew/bin/git"].filter((path) => existsSync(path));

  /** A call that runs each move right after the first call of its subcommand answers, in order; `moved` counts the moves made. */
  function raced(sources: GitEvidenceSources, moves: ReadonlyArray<readonly [string, () => void]>) {
    const real = gitCaller(sources);
    let next = 0;
    const call: Parameters<typeof gatherGitEvidence>[4] = async (dir, args, maxBytes, ceiling) => {
      const out = await real(dir, args, maxBytes, ceiling);
      if (next < moves.length && args[0] === moves[next]![0]) {
        moves[next]![1]();
        next += 1;
      }
      return out;
    };
    return { call, moved: () => next };
  }

  for (const binary of GITS) {
    const version = () => execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
    const run = (...args: string[]) =>
      execFileSync(binary, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-C", wt, ...args], {
        stdio: "ignore",
        env: FIXTURE_ENV,
      });

    /** wt holds A on X, unpushed: the truth is head A, pushed false, merged false. */
    function unpushed(): { x: string; a: string } {
      const x = head(wt);
      touch(join(wt, "README.md"), "A\n");
      git(wt, "commit", "-q", "-am", "A");
      return { x, a: head(wt) };
    }

    /** The raced gather with a shared cache, then a gather from that cache a minute later with HEAD back at A, then one with no cache. */
    async function gathers(moves: ReadonlyArray<readonly [string, () => void]>, a: string) {
      const cache = createGitAnswerCache();
      const { call, moved } = raced(sourcesFor({ git: binary, cache }), moves);
      const first = await gatherGitEvidence(wt, sourcesFor({ git: binary, cache }), emptySnapshot(), NOW_MS, call);
      expect(moved(), version()).toBe(moves.length);
      expect(head(wt), version()).toBe(a);
      const later = await gatherGitEvidence(wt, sourcesFor({ git: binary, cache }), emptySnapshot(), NOW_MS + 60_000);
      const fresh = await gatherGitEvidence(wt, sourcesFor({ git: binary }), emptySnapshot(), NOW_MS + 60_000);
      return { first, later, fresh };
    }

    /** The raced answer, the cached one and a fresh one, each as head, pushed and merged. */
    const told = (answers: { first: GitEvidenceAnswer; later: GitEvidenceAnswer; fresh: GitEvidenceAnswer }) =>
      Object.fromEntries(Object.entries(answers).map(([name, answer]) => [name, answer === null ? null : { head: answer.head, pushed: answer.pushed, merged: answer.merged }]));
    const truth = (a: string) => ({ first: { head: a, pushed: false, merged: false }, later: { head: a, pushed: false, merged: false }, fresh: { head: a, pushed: false, merged: false } });

    test(`HEAD moved by update-ref after status and back after merge-base: the answer and the cached one are about the commit status reported (${binary})`, async () => {
      const { x, a } = unpushed();
      const { first, later, fresh } = await gathers(
        [
          ["status", () => run("update-ref", "refs/heads/feature", x)],
          ["merge-base", () => run("update-ref", "refs/heads/feature", a)],
        ],
        a,
      );
      expect(told({ first, later, fresh }), version()).toEqual(truth(a));
      expect(first?.dirty, version()).toBe(false);
    });

    test(`HEAD moved by a soft reset after status and back after merge-base: the answer and the cached one are about the commit status reported (${binary})`, async () => {
      const { x, a } = unpushed();
      const { first, later, fresh } = await gathers(
        [
          ["status", () => run("reset", "-q", "--soft", x)],
          ["merge-base", () => run("reset", "-q", "--soft", a)],
        ],
        a,
      );
      expect(told({ first, later, fresh }), version()).toEqual(truth(a));
    });

    test(`a rebase stopped on a conflict after the refs listing, aborted after merge-base: the answer and the cached one are about the commit status reported (${binary})`, async () => {
      const { a } = unpushed();
      // origin/main moves to Z, whose change to README.md conflicts with A's.
      touch(join(main, "README.md"), "Z\n");
      git(main, "commit", "-q", "-am", "Z");
      git(main, "push", "-q", "origin", "main");
      const z = head(main);
      let stoppedAt = "";
      const { first, later, fresh } = await gathers(
        [
          [
            "for-each-ref",
            () => {
              try {
                run("rebase", "refs/remotes/origin/main");
              } catch {
                // Stopped on the conflict, as meant.
              }
              stoppedAt = head(wt);
            },
          ],
          ["merge-base", () => run("rebase", "--abort")],
        ],
        a,
      );
      // The rebase did stop with HEAD on Z, the remote tip: pushed and merged, had HEAD been asked.
      expect(stoppedAt, version()).toBe(z);
      expect(told({ first, later, fresh }), version()).toEqual(truth(a));
    });
  }

  test("a status that reports no commit (an unborn branch) answers null for pushed and merged, and is never safe", async () => {
    const unborn = join(main, ".claude", "worktrees", "unborn");
    mkdirSync(unborn, { recursive: true });
    git(unborn, "init", "-q", "-b", "main");
    git(unborn, "remote", "add", "origin", remote);
    git(unborn, "fetch", "-q", "origin");
    git(unborn, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    for (const binary of [undefined, ...GITS]) {
      const sources = sourcesFor({ registeredCheckouts: [unborn], ...(binary === undefined ? {} : { git: binary }) });
      expect(await gatherGitEvidence(unborn, sources, emptySnapshot(), NOW_MS), binary).toMatchObject({ head: null, hasRemote: true, pushed: null, merged: null });
    }
  });
});

describe("re-check of b7316c93, mutants E5 and E6: an index that is not a plain file", () => {
  const GITS = ["/usr/bin/git", "/opt/homebrew/bin/git"].filter((path) => existsSync(path));

  test("an index replaced by a symlink to a copy of itself: git reads through it, the ledger answers null with each git", async () => {
    const gitDir = git(wt, "rev-parse", "--path-format=absolute", "--git-dir").trim();
    const index = join(gitDir, "index");
    expect(lstatSync(index).isFile()).toBe(true);
    for (const binary of GITS) expect(await gatherGitEvidence(wt, sourcesFor({ git: binary }), emptySnapshot(), NOW_MS), binary).not.toBeNull();
    const copy = join(base, "index-copy");
    copyFileSync(index, copy);
    rmSync(index);
    symlinkSync(copy, index);
    for (const binary of GITS) {
      // Git itself reads the index through the link.
      expect(execFileSync(binary, ["-C", wt, "status", "--porcelain"], { encoding: "utf8", env: { ...FIXTURE_ENV, GIT_OPTIONAL_LOCKS: "0" } }), binary).toBe("");
      // A write through the link leaves the link's own lstat alone, so the race check could not see it: no answer.
      expect(await gatherGitEvidence(wt, sourcesFor({ git: binary }), emptySnapshot(), NOW_MS), binary).toBeNull();
      expect(await gatherGitEvidence(wt, sourcesFor({ git: binary, cache: createGitAnswerCache() }), emptySnapshot(), NOW_MS), binary).toBeNull();
    }
    expect(lstatSync(index).isSymbolicLink()).toBe(true);
  });
});

/**
 * Why a file's code could hand git evidence a git or a clock of its own, one line each; empty when it cannot. Read with
 * the TypeScript parser, not by text: `createGitEvidenceSources` must be called by its own name, with one object literal
 * that sets neither `run` nor `now` and spreads nothing but `...(x === undefined ? {} : { git: x })`; and no object
 * literal may set `run` or `now` beside a spread of sources (a value named for them, or a fresh call).
 */
function gitSeamProblems(file: string, text: string): { problems: string[]; calls: number } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const problems: string[] = [];
  let calls = 0;
  const where = (node: ts.Node) => `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
  // Parentheses, `!`, `as`, `<T>` and `satisfies` change no value, so none of them hides one from the scan.
  const strip = (node: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)
      ? strip(node.expression)
      : node;
  const named = (node: ts.Expression): string | null => {
    const bare = strip(node);
    if (ts.isIdentifier(bare)) return bare.text;
    if (ts.isPropertyAccessExpression(bare)) return bare.name.text;
    return null;
  };
  const isCreate = (node: ts.Expression) => named(node) === "createGitEvidenceSources";
  const keyOf = (property: ts.ObjectLiteralElementLike): string | null => {
    if (ts.isSpreadAssignment(property) || property.name === undefined) return null;
    return ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : "<computed>";
  };
  /** `...(x === undefined ? {} : { git: x })`, the one spread a caller may pass. */
  const isGitSpread = (property: ts.SpreadAssignment) => {
    const value = strip(property.expression);
    if (!ts.isConditionalExpression(value)) return false;
    const test = strip(value.condition);
    const empty = strip(value.whenTrue);
    const git = strip(value.whenFalse);
    return (
      ts.isBinaryExpression(test) &&
      test.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
      strip(test.right).getText(source) === "undefined" &&
      ts.isObjectLiteralExpression(empty) &&
      empty.properties.length === 0 &&
      ts.isObjectLiteralExpression(git) &&
      git.properties.length === 1 &&
      keyOf(git.properties[0]!) === "git"
    );
  };
  const isSourcesValue = (node: ts.Expression): boolean => {
    const bare = strip(node);
    if (ts.isCallExpression(bare)) return isCreate(bare.expression);
    let at: ts.Expression = bare;
    while (ts.isPropertyAccessExpression(at)) {
      if (/sources$/i.test(at.name.text)) return true;
      at = strip(at.expression);
    }
    return ts.isIdentifier(at) && /sources$/i.test(at.text);
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      const original = (node.propertyName ?? node.name).text;
      if (original === "createGitEvidenceSources" && node.name.text !== original) problems.push(`${where(node)} takes createGitEvidenceSources under another name`);
      if (original === "createGitEvidenceSources" && ts.isExportSpecifier(node)) problems.push(`${where(node)} passes createGitEvidenceSources on`);
    }
    if (ts.isCallExpression(node) && isCreate(node.expression)) {
      calls += 1;
      const [input, ...rest] = node.arguments;
      if (input === undefined || rest.length > 0 || !ts.isObjectLiteralExpression(strip(input))) {
        problems.push(`${where(node)} calls createGitEvidenceSources with something other than one object literal`);
      } else {
        for (const property of (strip(input) as ts.ObjectLiteralExpression).properties) {
          if (ts.isSpreadAssignment(property)) {
            if (!isGitSpread(property)) problems.push(`${where(property)} spreads into createGitEvidenceSources`);
            continue;
          }
          const key = keyOf(property);
          if (key === "run" || key === "now" || key === "<computed>") problems.push(`${where(property)} passes createGitEvidenceSources ${key}`);
        }
      }
    }
    if (ts.isObjectLiteralExpression(node) && node.properties.some((property) => ts.isSpreadAssignment(property) && isSourcesValue(property.expression))) {
      for (const property of node.properties) {
        const key = keyOf(property);
        if (key === "run" || key === "now" || key === "<computed>") problems.push(`${where(property)} sets ${key} beside a spread of sources`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { problems, calls };
}

describe("no src caller stands in for git or its clock", () => {
  test("createGitEvidenceSources is called in src only with literal inputs that set neither run nor now, and no sources are extended with either", () => {
    // First, the scan finds each way around runGit and the wall clock, and lets the one spread src passes today.
    const flagged = (code: string) => gitSeamProblems("snippet.ts", code).problems;
    expect(flagged(`createGitEvidenceSources({ registeredCheckouts: [], run: async () => ({ status: 0, stdout: "" }) });`)).toHaveLength(1);
    expect(flagged(`createGitEvidenceSources({ registeredCheckouts: [], now: () => 0 });`)).toHaveLength(1);
    expect(flagged(`createGitEvidenceSources({ registeredCheckouts: [], run });`)).toHaveLength(1);
    expect(flagged(`createGitEvidenceSources({ registeredCheckouts: [], ["run"]: x });`)).toHaveLength(1);
    expect(flagged(`createGitEvidenceSources({ registeredCheckouts: [], ...input });`)).toHaveLength(1);
    expect(flagged(`createGitEvidenceSources({ ...(x ? { run } : {}) });`)).toHaveLength(1);
    expect(flagged(`createGitEvidenceSources(input);`)).toHaveLength(1);
    expect(flagged(`ge.createGitEvidenceSources({ now: Date.now });`)).toHaveLength(1);
    expect(flagged(`const s = { ...sources, run: fake };`)).toHaveLength(1);
    expect(flagged(`const s = { ...facts.sources, now: () => 0 };`)).toHaveLength(1);
    expect(flagged(`const s = { ...createGitEvidenceSources({ registeredCheckouts: [] }), now };`)).toHaveLength(1);
    expect(flagged(`const s = { ...facts.sources!, run: fake };`)).toHaveLength(1);
    expect(flagged(`const s = { ...(sources as GitEvidenceSources), now };`)).toHaveLength(1);
    expect(flagged(`createGitEvidenceSources({ registeredCheckouts: [], run: fake } as GitEvidenceSourcesInput);`)).toHaveLength(1);
    expect(flagged(`createGitEvidenceSources(input satisfies GitEvidenceSourcesInput);`)).toHaveLength(1);
    expect(flagged(`(createGitEvidenceSources as typeof createGitEvidenceSources)({ now: () => 0 });`)).toHaveLength(1);
    expect(flagged(`import { createGitEvidenceSources as make } from "./git-evidence.ts";`)).toHaveLength(1);
    expect(flagged(`export { createGitEvidenceSources } from "./git-evidence.ts";`)).toHaveLength(1);
    expect(flagged(`createGitEvidenceSources({ registeredCheckouts: r, guard: g, cache: null, ...(input.git === undefined ? {} : { git: input.git }) });`)).toEqual([]);
    expect(flagged(`const s = { ...sources, owners: o, git: { ...sources.git, cache: null } };`)).toEqual([]);

    // Then every file under src.
    const root = new URL("../src", import.meta.url).pathname;
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile() && /\.(ts|mts|cts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) files.push(path);
      }
    };
    walk(root);
    const problems: string[] = [];
    const callers: string[] = [];
    for (const path of files) {
      const found = gitSeamProblems(relative(root, path), readFileSync(path, "utf8"));
      problems.push(...found.problems);
      if (found.calls > 0) callers.push(relative(root, path));
    }
    expect(problems).toEqual([]);
    // The scan reached every caller there is today, so a call it failed to see cannot pass for one that is fine.
    expect(callers).toEqual(expect.arrayContaining(["actions/kinds.ts", "actions/locks.ts", "actions/worktree.ts", "resources/scanner.ts"]));
  });
});
