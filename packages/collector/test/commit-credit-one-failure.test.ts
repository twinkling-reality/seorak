/**
 * commit-credit-one-failure.test.ts: one command of git that has no answer, as on a machine
 * that is busy, costs no credit: whichever it is, the next sweep makes up for it. Every
 * command of a sweep is failed once, in a run of its own.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileIdentityForPath } from "../src/file-id.ts";
import { resetLedgerCache } from "../src/ledger.ts";
import { commitWatchStatePath, eventsLogPath, repoSaltPath, survivalPendingDir } from "../src/paths.ts";
import { loadRegistry, registerRepoFromCwd } from "../src/registry.ts";
import { RepoSweep } from "../src/repo-sweep.ts";
import { forgetKeptSaltsForTests } from "../src/salt.ts";
import type { AttributionPending } from "../src/survival.ts";
import { restoreGit, standInForGit } from "./support/temp-repos.ts";

const START = Math.floor(Date.now() / 1000) * 1000 - 20 * 60 * 60_000;
const DAY = 24 * 60;
const directory = process.env.SEORAK_DIR;
let root: string;
let world: string;
let repo: string;
let minute: number;
let errors: string[];

const now = (): string => new Date(START + minute * 60_000).toISOString();

function git(folder: string, ...args: string[]): string {
  minute += 1;
  return execFileSync("git", args, {
    cwd: folder,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_AUTHOR_DATE: now(), GIT_COMMITTER_DATE: now(), GIT_EDITOR: "true" },
  }).trim();
}

function commit(folder: string, message = "work"): string {
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", message);
  return git(folder, "rev-parse", "HEAD");
}

function log(event: Record<string, unknown>): void {
  appendFileSync(eventsLogPath(), `${JSON.stringify(event)}\n`);
}

function session(sessionId: string, folder: string, agent = "codex"): void {
  registerRepoFromCwd(folder, now());
  const repoId = "0".repeat(64);
  const what = { agent, agentVersion: "1", repoId, repoLabel: "main" };
  log({ kind: "session.start", eventId: `start-${sessionId}`, sessionId, at: now(), ...what });
}

function edit(sessionId: string, folder: string, file: string, count: number): void {
  minute += 1;
  const lines = Array.from({ length: count }, (_, n) => `${sessionId} ${minute} line ${n}\n`);
  appendFileSync(join(folder, file), lines.join(""));
  log({
    kind: "tool.call",
    eventId: `${sessionId}-${minute}`,
    sessionId,
    at: now(),
    toolName: "Edit",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    errored: false,
    ...fileIdentityForPath(join(folder, file), false),
  });
}

function credit(): Record<string, string[]> {
  if (!existsSync(survivalPendingDir())) return {};
  const records = readdirSync(survivalPendingDir(), { withFileTypes: true }).map(
    ({ name }) =>
      JSON.parse(readFileSync(join(survivalPendingDir(), name), "utf8")) as AttributionPending,
  );
  return Object.fromEntries(
    records.map(({ sessionId, commits }) => [
      sessionId,
      commits.flatMap(({ sha, files }) => files.map((f) => `${sha} ${f.path} ${f.added}`)).sort(),
    ]),
  );
}

const sweep = (sweeper: RepoSweep): Promise<number> => sweeper.tick({ budgetMs: 0 });

/** Count the commands of git, and end the one numbered `failing` without an answer, or with
 *  `-ge` all from there on. With `exit 1` it says no instead. */
function failOne(failing: number, which = "-eq", how = "kill -9 $$"): () => number {
  const calls = join(root, "calls");
  writeFileSync(calls, "");
  standInForGit(
    root,
    `echo x >> '${calls}'\n[ "$(wc -l < '${calls}')" ${which} ${failing} ] && ${how}\nreal_git "$@"`,
  );
  return () => readFileSync(calls, "utf8").length / 2;
}

function begin(name: string): string {
  const folder = join(world, name);
  mkdirSync(folder);
  git(folder, "init", "-q", "-b", "main");
  git(folder, "config", "user.email", "t@t.t");
  git(folder, "config", "user.name", "t");
  git(folder, "config", "commit.gpgsign", "false");
  writeFileSync(join(folder, "a.txt"), Array.from({ length: 40 }, (_, n) => `main ${n}\n`).join(""));
  commit(folder, "first");
  return folder;
}

/** What a session commits in a worktree of `folder` that is gone by the next look. */
function commitInWorktree(sessionId: string, folder: string, file: string, count: number): string {
  const tree = join(world, "tree");
  git(folder, "worktree", "add", "-q", "-b", "work", tree);
  session(sessionId, tree);
  edit(sessionId, tree, file, count);
  const made = commit(tree);
  git(folder, "merge", "-q", "--ff-only", "work");
  git(folder, "worktree", "remove", tree);
  git(folder, "branch", "-q", "-d", "work");
  return made;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-one-failure-")));
  world = join(root, "world");
  mkdirSync(join(world, "state"), { recursive: true });
  process.env.SEORAK_DIR = join(world, "state");
  errors = [];
  minute = 0;
  vi.stubEnv("SEORAK_SURVIVAL_AGE_DAYS", "3");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation((...args) => void errors.push(args.join(" ")));
  repo = begin("main");
  resetLedgerCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  restoreGit();
  if (directory === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = directory;
  rmSync(root, { recursive: true, force: true });
});

/** Another machine commits to a file that a session edited here and put away. */
async function fetched(first: () => Promise<void>, withoutLog: boolean): Promise<void> {
  session("a", repo);
  git(repo, "worktree", "add", "-q", "-b", "other", join(world, "other"));
  git(world, "clone", "-q", repo, "server");
  const server = join(world, "server");
  git(server, "config", "user.email", "t@t.t");
  git(server, "config", "user.name", "t");
  await first();
  edit("a", repo, "b.txt", 2);
  git(repo, "stash", "-q", "-u");
  writeFileSync(join(server, "b.txt"), "by another machine\n");
  commit(server);
  git(repo, "remote", "add", "origin", server);
  edit("a", repo, "c.txt", 2);
  commit(repo);
  git(repo, "pull", "-q", "--rebase", "origin", "main");
  if (withoutLog) rmSync(join(repo, ".git", "logs", "HEAD"));
}

/** What happens between two sweeps, after the first of which nothing may be forgotten. */
const HISTORIES: [string, (first: () => Promise<void>) => Promise<void>][] = [
  ["a commit from before the last 30 days", async (first) => {
    session("a", repo);
    await first();
    minute -= 35 * DAY;
    edit("a", repo, "b.txt", 4);
    commit(repo);
    minute += 35 * DAY;
  }],
  ["an amend", async (first) => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    commit(repo);
    await first();
    edit("a", repo, "a.txt", 2);
    git(repo, "commit", "-q", "-a", "--amend", "--no-edit");
  }],
  ["a squash that was swept before its branch was deleted", async (first) => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    commit(repo);
    await first();
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    commit(repo);
    await first();
    git(repo, "branch", "-q", "-D", "side");
  }],
  ["a squash of a branch that is kept", async (first) => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    commit(repo);
    await first();
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    commit(repo);
  }],
  ["a rename, a merge that settled a conflict, and a commit back on a branch", async (first) => {
    session("a", repo);
    session("b", repo, "claude-code");
    edit("a", repo, "long.txt", 9);
    const old = commit(repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 2);
    commit(repo);
    git(repo, "checkout", "-q", "main");
    await first();
    edit("b", repo, "a.txt", 1);
    commit(repo);
    try {
      git(repo, "merge", "-q", "side");
    } catch {
      writeFileSync(join(repo, "a.txt"), "settled\n");
    }
    edit("b", repo, "a.txt", 1);
    commit(repo);
    edit("a", repo, "a.txt", 4);
    git(repo, "mv", "long.txt", "longer.txt");
    edit("a", repo, "longer.txt", 2);
    commit(repo);
    git(repo, "branch", "kept", old);
  }],
  ["a rename alone, where git looks for none by itself", async (first) => {
    git(repo, "config", "diff.renames", "false");
    session("a", repo);
    await first();
    git(repo, "mv", "a.txt", "b.txt");
    edit("a", repo, "b.txt", 2);
    commit(repo);
  }],
  ["a file that is written again after it was thrown away", async (first) => {
    session("a", repo);
    edit("a", repo, "b.txt", 5);
    commit(repo);
    const text = readFileSync(join(repo, "b.txt"));
    await first();
    git(repo, "rm", "-q", "b.txt");
    git(repo, "commit", "-q", "-m", "away");
    edit("a", repo, "b.txt", 5);
    writeFileSync(join(repo, "b.txt"), text);
    commit(repo);
  }],
  ["a commit that was fetched", (first) => fetched(first, false)],
  ["a commit that was fetched, where HEAD has no log", (first) => fetched(first, true)],
];

describe("one command of git without an answer", () => {
  it.each(HISTORIES)("costs no credit after %s", async (_what, happens) => {
    const before = new RepoSweep();
    await happens(async () => void (await sweep(before)));
    const saved = join(root, "saved");
    cpSync(world, saved, { recursive: true });
    const again = (): void => {
      rmSync(world, { recursive: true });
      cpSync(saved, world, { recursive: true });
      resetLedgerCache();
      errors = [];
    };

    const calls = failOne(0);
    await sweep(new RepoSweep());
    const count = calls();
    const whole = credit();
    expect(errors).toEqual([]);
    expect(count).toBeGreaterThan(5);
    expect(whole).not.toEqual({});

    const wrong: string[] = [];
    const each = Array.from({ length: count }, (_, n) => n + 1);
    const cases = [
      ...each.map((n): [string, () => void] => [`only ${n}`, () => failOne(n)]),
      ...each.map((n): [string, () => void] => [`from ${n} on`, () => failOne(n, "-ge")]),
      ...each.map((n): [string, () => void] => [`a no for ${n}`, () => failOne(n, "-eq", "exit 1")]),
      ...["--numstat", " log ", "-U0", "--contains", "refs/remotes"].map(
        (kind): [string, () => void] => [
          `all with ${kind}`,
          () => standInForGit(root, `case "$*" in *"${kind}"*) kill -9 $$;; esac\nreal_git "$@"`),
        ],
      ),
    ];
    for (const [what, fail] of cases) {
      again();
      fail();
      const sweeper = new RepoSweep();
      await sweep(sweeper);
      restoreGit();
      await sweep(sweeper);
      if (JSON.stringify(credit()) !== JSON.stringify(whole)) {
        wrong.push(`${what}: ${JSON.stringify(credit())} for ${JSON.stringify(whole)}`);
      }
    }
    expect(wrong).toEqual([]);
    // About a minute on an idle Mac, and several times that while the other suites run.
  }, 600_000);

  it("is waited for some hours, and then the repository gets its credit without it", async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    commit(repo);
    await sweep(new RepoSweep());
    const before = credit();
    edit("a", repo, "b.txt", 2);
    const next = commit(repo);
    standInForGit(root, `case "$*" in *" log "*..*%P*) kill -9 $$;; esac\nreal_git "$@"`);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    // Asleep for most of the time, so that it is not the clock alone that counts.
    for (const hours of [0, 8, 9]) {
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
      expect(credit()).toEqual(before);
      expect(errors.splice(0).join()).toContain("got no answer from git for 1 repo(s)");
    }
    vi.setSystemTime(start + 10 * 60 * 60_000);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [...before.a!, `${next} b.txt 2`].sort() });
    expect(errors.join()).toContain("went on without");
  });

  it("does not take a branch for begun anew because git is silent about where it was", async () => {
    minute = -40 * DAY;
    repo = begin("older");
    session("a", repo);
    await sweep(new RepoSweep());
    edit("a", repo, "a.txt", 3);
    const old = commit(repo);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${old} a.txt 3`] });
    minute = 0;
    edit("a", repo, "b.txt", 2);
    commit(repo);
    standInForGit(root, `case "$*" in *..${old}*) kill -9 $$;; esac\nreal_git "$@"`);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const hours of [0, 1, 2, 3]) {
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
    }
    expect(errors.join()).toContain("went on without 1 answer(s)");
    restoreGit();
    git(repo, "reset", "-q", "--soft", "HEAD~2");
    const squashed = commit(repo);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${squashed} a.txt 3`, `${squashed} b.txt 2`] });
  });

  it("waits once for a clone that never answers, and not for every commit again", async () => {
    git(world, "clone", "-q", repo, "clone");
    session("b", join(world, "clone"));
    session("a", repo);
    await sweep(new RepoSweep());
    standInForGit(root, `case "$PWD $*" in *"/clone worktree"*|*"/clone "*"worktree list"*) kill -9 $$;; esac\nreal_git "$@"`);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    let hours = 0;
    const nextSweep = async () => {
      hours += 1;
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
    };
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    for (let n = 0; n < 4; n += 1) await nextSweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`] });
    edit("a", repo, "b.txt", 2);
    const second = commit(repo);
    await nextSweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`, `${second} b.txt 2`].sort() });
    // Once it has answered it is waited for again.
    restoreGit();
    await nextSweep();
    standInForGit(root, `case "$*" in *"worktree list"*) kill -9 $$;; esac\nreal_git "$@"`);
    edit("a", repo, "c.txt", 1);
    commit(repo);
    await nextSweep();
    expect(credit().a).toHaveLength(2);
  });

  it("is waited for in a good folder while a clone never answers", async () => {
    git(world, "clone", "-q", repo, "clone");
    session("b", join(world, "clone"));
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    const old = commit(repo);
    await sweep(new RepoSweep());
    const dead = `case "$PWD " in *"/clone "*) kill -9 $$;; esac`;
    standInForGit(root, `${dead}\nreal_git "$@"`);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const hours of [0, 1, 2, 3]) {
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
    }
    expect(errors.join()).toContain("went on without");
    expect(credit()).toEqual({ a: [`${old} a.txt 3`] });
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    const squash = commit(repo);
    git(repo, "branch", "-q", "-D", "side");
    standInForGit(root, `${dead}\ncase "$*" in *--contains*) kill -9 $$;; esac\nreal_git "$@"`);
    vi.setSystemTime(start + 3.3 * 60 * 60_000);
    await new RepoSweep().credit(null);
    standInForGit(root, `${dead}\nreal_git "$@"`);
    vi.setSystemTime(start + 4 * 60 * 60_000);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${squash} a.txt 3`] });
  });

  it.each([
    ["gives no answer", "kill -9 $$", 4],
    ["is broken", "exit 128", 4],
  ])("costs the others nothing in the clone registered last when it %s there", async (_how, does, sweeps) => {
    git(world, "clone", "-q", repo, "clone");
    session("a", repo);
    await sweep(new RepoSweep());
    session("b", join(world, "clone"));
    await sweep(new RepoSweep());
    standInForGit(root, `case "$PWD " in *"/clone "*) ${does};; esac\nreal_git "$@"`);
    edit("a", repo, "a.txt", 3);
    const made = [`${commit(repo)} a.txt 3`];
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let hours = 0; hours < sweeps; hours += 1) {
      expect(credit()).toEqual({});
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
    }
    expect(credit()).toEqual({ a: made });
    const [name] = readdirSync(survivalPendingDir());
    const record = JSON.parse(readFileSync(join(survivalPendingDir(), name!), "utf8")) as AttributionPending;
    expect(record.toplevel).toBe(repo);
    // At the end of a turn too, and once the clone answers nothing is credited again.
    edit("a", repo, "b.txt", 2);
    made.push(`${commit(repo)} b.txt 2`);
    await new RepoSweep().credit(null);
    expect(credit()).toEqual({ a: made.sort() });
    restoreGit();
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: made });
  });

  it.each([
    ["was never looked at", false],
    ["was looked at before", true],
  ])("forgets no credit while the folder registered last is broken and its clone %s", async (_how, looked) => {
    git(world, "clone", "-q", repo, "clone");
    if (looked) session("c", join(world, "clone"));
    session("a", repo);
    await sweep(new RepoSweep());
    edit("a", repo, "a.txt", 2);
    const kept = commit(repo);
    git(repo, "checkout", "-q", "-b", "work");
    edit("a", repo, "w.txt", 5);
    commit(repo);
    git(repo, "checkout", "-q", "main");
    await sweep(new RepoSweep());
    if (!looked) session("c", join(world, "clone"));
    session("b", repo, "claude-code");
    standInForGit(root, `case "$PWD " in *"/main "*) exit 128;; esac\nreal_git "$@"`);
    await sweep(new RepoSweep());
    restoreGit();
    git(repo, "merge", "-q", "--squash", "work");
    const squash = commit(repo);
    git(repo, "branch", "-q", "-D", "work");
    await sweep(new RepoSweep());
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${kept} a.txt 2`, `${squash} w.txt 5`].sort() });
  });

  it.each([
    ["is broken", "first"],
    ["is broken", "last"],
    ["is on an orphan branch", "first"],
    ["is on an orphan branch", "last"],
  ])("gives a commit of a folder that %s to nobody else in its clone, registered %s", async (how, order) => {
    const clone = join(world, "clone");
    git(world, "clone", "-q", repo, "clone");
    git(clone, "config", "user.email", "t@t.t");
    if (order === "first") session("a", repo);
    session("c", clone, "claude-code");
    if (order === "last") session("a", repo);
    await sweep(new RepoSweep());
    edit("c", clone, "a.txt", 1);
    git(clone, "checkout", "-q", "a.txt");
    edit("a", repo, "a.txt", 5);
    const made = commit(repo);
    git(clone, "pull", "-q", repo, "main");
    if (how === "is broken") standInForGit(root, `case "$PWD " in *"/main "*) exit 128;; esac\nreal_git "$@"`);
    else git(repo, "checkout", "-q", "--orphan", "pages");
    await sweep(new RepoSweep());
    // A folder on a new branch still has its log.
    expect(credit()).toEqual(how === "is broken" ? {} : { a: [`${made} a.txt 5`] });
    if (how === "is broken") restoreGit();
    else git(repo, "checkout", "-q", "-f", "main");
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${made} a.txt 5`] });
  });

  it("goes on in a clone when the folder registered last stays broken", async () => {
    const clone = join(world, "clone");
    git(world, "clone", "-q", repo, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("c", clone);
    session("a", repo);
    edit("c", clone, "c.txt", 2);
    const old = commit(clone);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ c: [`${old} c.txt 2`] });
    standInForGit(root, `case "$PWD " in *"/main "*) exit 128;; esac\nreal_git "$@"`);
    git(clone, "commit", "-q", "--amend", "-m", "other words");
    const amended = git(clone, "rev-parse", "HEAD");
    edit("c", clone, "d.txt", 5);
    const next = commit(clone);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let hours = 0; hours < 4; hours += 1) {
      expect(credit()).toEqual({ c: [`${old} c.txt 2`] });
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
    }
    expect(credit()).toEqual({ c: [`${amended} c.txt 2`, `${next} d.txt 5`].sort() });
  });

  it("goes on in a clone when the folder registered last was broken before the first look", async () => {
    const clone = join(world, "clone");
    git(world, "clone", "-q", repo, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("c", clone);
    session("a", repo);
    standInForGit(root, `case "$PWD " in *"/main "*) exit 128;; esac\nreal_git "$@"`);
    edit("c", clone, "c.txt", 2);
    const made = commit(clone);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let hours = 0; hours < 4; hours += 1) {
      expect(credit()).toEqual({});
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
    }
    expect(credit()).toEqual({ c: [`${made} c.txt 2`] });
  });

  it("gives a commit of a clone that stays broken to no worktree that is gone", async () => {
    const clone = join(world, "clone");
    git(world, "clone", "-q", repo, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    git(repo, "worktree", "add", "-q", "-b", "work", join(world, "tree"));
    session("w", join(world, "tree"));
    session("c", clone);
    session("a", repo);
    await sweep(new RepoSweep());
    edit("w", join(world, "tree"), "a.txt", 1);
    git(repo, "worktree", "remove", "--force", join(world, "tree"));
    edit("c", clone, "a.txt", 5);
    commit(clone);
    git(repo, "pull", "-q", clone, "main");
    standInForGit(root, `case "$PWD " in *"/clone "*) exit 128;; esac\nreal_git "$@"`);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let hours = 0; hours < 5; hours += 1) {
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
      expect(credit()).toEqual({});
    }
  });

  it.each([
    ["goes on", true],
    ["counts from the start when an older version wrote the state", false],
  ])("waits for a broken folder while each sweep is that of another daemon, and %s", async (_how, isKept) => {
    const clone = join(world, "clone");
    git(world, "clone", "-q", repo, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("c", clone);
    session("a", repo);
    await sweep(new RepoSweep());
    edit("c", clone, "c.txt", 5);
    const made = commit(clone);
    standInForGit(root, `case "$PWD " in *"/main "*) exit 128;; esac\nreal_git "$@"`);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let hours = 0; hours < 4; hours += 1) {
      expect(credit()).toEqual({});
      vi.setSystemTime(start + hours * 60 * 60_000);
      vi.resetModules();
      const { RepoSweep: Another } = await import("../src/repo-sweep.ts");
      await sweep(new Another());
      if (isKept) continue;
      const { waits: _waits, ...older } = JSON.parse(readFileSync(commitWatchStatePath(), "utf8"));
      writeFileSync(commitWatchStatePath(), JSON.stringify(older));
    }
    expect(credit()).toEqual(isKept ? { c: [`${made} c.txt 5`] } : {});
  });

  it("is in doubt about what a clone made that was whole and broken again while no daemon ran", async () => {
    const clone = join(world, "clone");
    git(world, "clone", "-q", repo, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    git(repo, "worktree", "add", "-q", "-b", "work", join(world, "tree"));
    session("w", join(world, "tree"));
    session("c", clone);
    session("a", repo);
    await sweep(new RepoSweep());
    const breaks = () => standInForGit(root, `case "$PWD " in *"/clone "*) exit 128;; esac\nreal_git "$@"`);
    breaks();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(now()) });
    await sweep(new RepoSweep());
    restoreGit();
    edit("w", join(world, "tree"), "a.txt", 1);
    git(repo, "worktree", "remove", "--force", join(world, "tree"));
    edit("c", clone, "a.txt", 5);
    const made = commit(clone);
    git(repo, "pull", "-q", clone, "main");
    breaks();
    vi.setSystemTime(Date.parse(now()) + 60 * 60_000);
    vi.resetModules();
    const { RepoSweep: Another } = await import("../src/repo-sweep.ts");
    await sweep(new Another());
    expect(credit()).toEqual({});
    restoreGit();
    await sweep(new Another());
    expect(credit()).toEqual({ c: [`${made} a.txt 5`] });
  });

  it("counts from the start when the saved count cannot be one", async () => {
    session("a", repo);
    await sweep(new RepoSweep());
    const state = JSON.parse(readFileSync(commitWatchStatePath(), "utf8"));
    const [repoId] = Object.keys(state.repos);
    writeFileSync(commitWatchStatePath(), JSON.stringify({ ...state, waits: { [repoId!]: { sweeps: -9, at: 0, missed: 0 } } }));
    standInForGit(root, `case "$*" in *for-each-ref*) kill -9 $$;; esac\nreal_git "$@"`);
    await sweep(new RepoSweep());
    expect(JSON.parse(readFileSync(commitWatchStatePath(), "utf8")).waits[repoId!]).toMatchObject({ sweeps: 1 });
  });

  it("is in doubt only about what was committed before a clone was found broken", async () => {
    git(world, "clone", "-q", repo, "clone");
    session("c", join(world, "clone"));
    session("a", repo);
    await sweep(new RepoSweep());
    standInForGit(root, `case "$PWD " in *"/clone "*) exit 128;; esac\nreal_git "$@"`);
    await sweep(new RepoSweep());
    minute += DAY;
    const made = commitInWorktree("a", repo, "w.txt", 5);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(now()) });
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${made} w.txt 5`] });
  });

  it.each([
    ["is on an orphan branch", ["checkout", "-q", "--orphan", "pages"], true],
    ["was begun anew", ["init", "-q"], true],
    ["is broken", null, false],
  ])("holds nothing up for a clone that %s", async (_how, begins, isKnown) => {
    const clone = join(world, "clone");
    git(world, "clone", "-q", repo, "clone");
    session("c", clone);
    session("a", repo);
    await sweep(new RepoSweep());
    if (begins?.[0] === "init") rmSync(join(clone, ".git"), { recursive: true });
    if (begins !== null) git(clone, ...begins);
    else standInForGit(root, `case "$PWD " in *"/clone "*) exit 128;; esac\nreal_git "$@"`);
    const made = commitInWorktree("a", repo, "w.txt", 5);
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    const next = commit(repo);
    await sweep(new RepoSweep());
    // What no folder has in its log can be from that one.
    expect(credit()).toEqual({ a: [`${next} a.txt 3`, ...(isKnown ? [`${made} w.txt 5`] : [])].sort() });
    expect(errors).toEqual([]);
  });

  it("goes on in a clone after a turn too", async () => {
    const clone = join(world, "clone");
    git(world, "clone", "-q", repo, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("c", clone);
    session("a", repo);
    standInForGit(root, `case "$PWD " in *"/main "*) exit 128;; esac\nreal_git "$@"`);
    const turn = () => new RepoSweep().credit(new Set(Object.keys(loadRegistry())));
    edit("c", clone, "c.txt", 1);
    const first = commit(clone);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let hours = 0; hours < 3; hours += 1) {
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
      await turn();
      expect(credit()).toEqual({});
    }
    vi.setSystemTime(start + 3 * 60 * 60_000);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ c: [`${first} c.txt 1`] });
    edit("c", clone, "c.txt", 2);
    const second = commit(clone);
    await turn();
    expect(credit()).toEqual({ c: [`${first} c.txt 1`, `${second} c.txt 2`].sort() });
  });

  it("does not go on in another project that was put in the place of the clone", async () => {
    const clone = join(world, "clone");
    git(world, "clone", "-q", repo, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("c", clone);
    session("a", repo);
    const [repoId] = Object.keys(loadRegistry());
    const turn = (id: string) => new RepoSweep().credit(new Set([id]));
    standInForGit(root, `case "$PWD " in *"/main "*) exit 128;; esac\nreal_git "$@"`);
    edit("c", clone, "c.txt", 1);
    const made = commit(clone);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let hours = 0; hours < 4; hours += 1) {
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
    }
    expect(credit()).toEqual({ c: [`${made} c.txt 1`] });
    rmSync(clone, { recursive: true });
    git(world, "init", "-q", "-b", "main", "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    git(clone, "commit", "-q", "--allow-empty", "-m", "another project");
    session("o", clone);
    edit("o", clone, "other.txt", 7);
    const other = commit(clone);
    await turn(repoId!);
    expect(credit()).toEqual({ c: [`${made} c.txt 1`] });
    await turn(Object.keys(loadRegistry()).find((id) => id !== repoId)!);
    expect(credit()).toEqual({ c: [`${made} c.txt 1`], o: [`${other} other.txt 7`] });
  });

  it("knows since when it cannot walk the folder registered last", async () => {
    const clone = join(world, "clone");
    git(world, "clone", "-q", repo, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("c", clone);
    session("a", repo);
    await sweep(new RepoSweep());
    edit("a", repo, "a.txt", 1);
    const damaged = commit(repo);
    rmSync(join(repo, ".git", "objects", damaged.slice(0, 2), damaged.slice(2)));
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let hours = 0; hours < 4; hours += 1) {
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
    }
    minute += DAY;
    const made = commitInWorktree("c", clone, "w.txt", 5);
    session("a", repo);
    vi.setSystemTime(Date.parse(now()));
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ c: [`${made} w.txt 5`] });
  });

  it("waits no longer when the clock was ahead for a while", async () => {
    const clone = join(world, "clone");
    git(world, "clone", "-q", repo, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("c", clone);
    session("a", repo);
    standInForGit(root, `case "$PWD " in *"/main "*) exit 128;; esac\nreal_git "$@"`);
    edit("c", clone, "c.txt", 2);
    const made = commit(clone);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start + DAY * 60_000 });
    await sweep(new RepoSweep());
    for (let hours = 0; hours < 3; hours += 1) {
      expect(credit()).toEqual({});
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
    }
    expect(credit()).toEqual({ c: [`${made} c.txt 2`] });
  });

  it("does not wait for what git refuses", async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    commit(repo);
    git(repo, "branch", "damaged");
    // More than is read, and taken back.
    writeFileSync(join(repo, "data.json"), "x".repeat(17 * 1024 * 1024));
    edit("a", repo, "data.json", 1);
    commit(repo);
    git(repo, "reset", "-q", "--soft", "HEAD~1");
    writeFileSync(join(repo, "data.json"), "small\n");
    edit("a", repo, "data.json", 1);
    const small = commit(repo);
    const gone = git(repo, "commit-tree", "-m", "gone", "-p", "HEAD~1", "HEAD^{tree}");
    const damaged = git(repo, "commit-tree", "-m", "damaged", "-p", gone, "HEAD^{tree}");
    git(repo, "update-ref", "refs/heads/damaged", damaged);
    git(repo, "update-ref", "refs/remotes/origin/damaged", damaged);
    const missing = join(repo, ".git", "objects", gone.slice(0, 2), gone.slice(2));
    renameSync(missing, join(root, "missing"));
    await sweep(new RepoSweep());
    expect(errors).toEqual([]);
    expect(credit().a).toContain(`${small} data.json 2`);

    // The branch was not taken for walked, so it is once it is whole.
    renameSync(join(root, "missing"), missing);
    edit("a", repo, "b.txt", 2);
    git(repo, "checkout", "-q", "damaged");
    const next = commit(repo);
    const asked = join(root, "asked");
    standInForGit(root, `echo "$*" >> '${asked}'\nreal_git "$@"`);
    await sweep(new RepoSweep());
    expect(credit().a).toContain(`${next} b.txt 2`);
    expect(readFileSync(asked, "utf8")).not.toContain(`${damaged}..${next}`);
  });

  it("holds up everything while git does not say what a clone is", async () => {
    git(world, "clone", "-q", repo, "clone");
    const clone = join(world, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("b", repo);
    await sweep(new RepoSweep());
    session("a", clone);
    edit("b", repo, "b.txt", 2);
    git(repo, "stash", "-q", "-u");
    edit("a", clone, "b.txt", 4);
    const own = commit(clone);
    git(repo, "pull", "-q", clone, "main");
    for (const what of ["--max-parents=0 HEAD", "worktree list"]) {
      standInForGit(root, `case "$PWD $*" in *"${what}"*) kill -9 $$;; esac\nreal_git "$@"`);
      await sweep(new RepoSweep());
      expect(credit()).toEqual({});
    }
    restoreGit();
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${own} b.txt 4`] });

    // The first commit does not change, and git reads the whole history for it.
    const asked = join(root, "asked");
    standInForGit(root, `echo "$*" >> '${asked}'\nreal_git "$@"`);
    await new RepoSweep().credit(new Set(Object.keys(loadRegistry())));
    expect(readFileSync(asked, "utf8")).toContain("worktree list");
    expect(readFileSync(asked, "utf8")).not.toContain("--max-parents=0");
  });

  it("knows a clone again that was on a branch without a common commit", async () => {
    git(world, "clone", "-q", repo, "clone");
    const clone = join(world, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("a", clone);
    session("a", repo);
    git(clone, "checkout", "-q", "--orphan", "pages");
    git(clone, "commit", "-q", "-m", "pages");
    const sweeper = new RepoSweep();
    await sweep(sweeper);
    git(clone, "checkout", "-q", "main");
    edit("a", clone, "b.txt", 3);
    const own = commit(clone);
    await sweep(sweeper);
    expect(credit()).toEqual({ a: [`${own} b.txt 3`] });
  });

  it.each([1, 4])("waits for a clone that can have the id a folder had, silent in %s sweep(s)", async (sweeps) => {
    git(world, "clone", "-q", repo, "clone");
    const clone = join(world, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("c", clone);
    session("a", repo);
    await sweep(new RepoSweep());
    git(repo, "checkout", "-q", "--orphan", "pages");
    commit(repo);
    session("a", repo);
    edit("a", repo, "b.txt", 2);
    const page = commit(repo);
    standInForGit(root, `case "$PWD " in *"/clone "*) kill -9 $$;; esac\nreal_git "$@"`);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let hours = 0; hours < sweeps; hours += 1) {
      expect(credit()).toEqual({});
      vi.setSystemTime(start + hours * 60 * 60_000);
      await sweep(new RepoSweep());
    }
    if (sweeps > 3) expect(credit()).toEqual({ a: [`${page} b.txt 2`] });
    restoreGit();
    edit("c", clone, "c.txt", 3);
    const made = commit(clone);
    session("c", clone);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${page} b.txt 2`], c: [`${made} c.txt 3`] });
  });

  it("waits for a clone of which git says all but what its first commit is", async () => {
    git(world, "clone", "-q", repo, "clone");
    const clone = join(world, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("c", clone);
    session("a", repo);
    await sweep(new RepoSweep());
    edit("c", clone, "c.txt", 3);
    const made = commit(clone);
    rmSync(repo, { recursive: true });
    standInForGit(root, `case "$PWD $*" in *"/clone "*--max-parents=0*) kill -9 $$;; esac\nreal_git "$@"`);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({});
    expect(Object.values(loadRegistry()).map(({ toplevel }) => toplevel)).toEqual([repo]);
    restoreGit();
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ c: [`${made} c.txt 3`] });
  });

  it("asks nothing about another folder with an older id at the end of a turn", async () => {
    git(world, "clone", "-q", repo, "clone");
    const own = begin("own");
    session("c", join(world, "clone"));
    session("a", repo);
    session("b", own);
    await sweep(new RepoSweep());
    git(repo, "checkout", "-q", "--orphan", "pages");
    commit(repo);
    session("a", repo);
    edit("b", own, "b.txt", 2);
    const made = commit(own);
    const asked = join(root, "asked");
    standInForGit(root, `case "$PWD " in *"/own "*) ;; *) echo x >> '${asked}'; kill -9 $$;; esac\nreal_git "$@"`);
    const ids = Object.entries(loadRegistry()).filter(([, entry]) => entry.toplevel === own).map(([repoId]) => repoId);
    await new RepoSweep().credit(new Set(ids));
    expect(credit()).toEqual({ b: [`${made} b.txt 2`] });
    expect(existsSync(asked)).toBe(false);
  });

  /** Another clone of the server that `repo` has, with a session in each, last in `repo`. */
  function secondClone(...options: string[]): string {
    const server = `file://${join(world, "server.git")}`;
    git(world, "clone", "-q", "--bare", repo, "server.git");
    git(repo, "remote", "add", "origin", server);
    git(world, "clone", "-q", ...options, server, "clone");
    const clone = join(world, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("a", clone);
    session("a", repo);
    return clone;
  }

  it.each(["is shallow", "has another history merged into it"])("knows a clone again that %s", async (how) => {
    writeFileSync(join(repo, "c.txt"), "second\n");
    commit(repo);
    const clone = secondClone(...(how === "is shallow" ? ["--depth", "1"] : []));
    if (how !== "is shallow") {
      const [tree, first] = [git(clone, "rev-parse", "HEAD^{tree}"), git(clone, "rev-list", "--max-parents=0", "HEAD")];
      let other = "";
      // Of several first commits the one with the smallest name counts.
      for (let n = 0; other === "" || other > first; n++) other = git(clone, "commit-tree", "-m", `other ${n}`, tree);
      git(clone, "merge", "-q", "-s", "ours", "--allow-unrelated-histories", "-m", "merged", other);
    }
    edit("a", clone, "b.txt", 5);
    const own = commit(clone);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${own} b.txt 5`] });
  });

  it("credits work in a partial clone that lacks the files of an old rename", async () => {
    git(repo, "config", "uploadpack.allowFilter", "true");
    minute = -60 * DAY;
    git(repo, "mv", "a.txt", "renamed.txt");
    writeFileSync(join(repo, "renamed.txt"), Array.from({ length: 40 }, (_, n) => `main ${n + 4}\n`).join(""));
    commit(repo);
    minute = -40 * DAY;
    writeFileSync(join(repo, "renamed.txt"), "all new\n");
    commit(repo);
    minute = 0;
    git(world, "clone", "-q", "--filter=blob:none", `file://${repo}`, "clone");
    const clone = join(world, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("a", clone);
    // Nobody can say whether an edit from before that day was committed on it.
    minute = -61 * DAY;
    edit("b", clone, "renamed.txt", 1);
    git(clone, "checkout", "-q", "renamed.txt");
    minute = 10;
    edit("a", clone, "renamed.txt", 5);
    const own = commit(clone);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${own} renamed.txt 5`] });
    edit("a", clone, "a.txt", 2);
    const next = commit(clone);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${own} renamed.txt 5`, `${next} a.txt 2`].sort() });
  });

  it.each(["first", "last"])("reads the oldest commit of a shallow clone in the whole one, registered %s", async (order) => {
    writeFileSync(join(repo, "b.txt"), "by hand\n".repeat(20));
    commit(repo);
    await sweep(new RepoSweep());
    edit("a", repo, "b.txt", 5);
    const own = commit(repo);
    const clone = secondClone("--depth", "1");
    registerRepoFromCwd(order === "first" ? repo : clone, now());
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${own} b.txt 5`] });
  });

  it("credits nobody with the oldest commit of a shallow clone when no other has it", async () => {
    writeFileSync(join(repo, "b.txt"), "by hand\n".repeat(20));
    commit(repo);
    edit("a", repo, "b.txt", 5);
    commit(repo);
    const clone = secondClone("--depth", "1");
    renameSync(repo, `${repo}-away`);
    edit("a", clone, "b.txt", 3);
    const own = commit(clone);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${own} b.txt 3`] });
  });

  it("goes on without a clone in which git never answers, also at the end of a turn", async () => {
    const clone = secondClone();
    await sweep(new RepoSweep());
    standInForGit(root, `case "$PWD" in '${clone}'*) kill -9 $$;; esac\nreal_git "$@"`);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    edit("a", repo, "a.txt", 1);
    const first = commit(repo);
    for (const minutes of [0, 60, 120]) {
      vi.setSystemTime(start + minutes * 60_000);
      await sweep(new RepoSweep());
      expect(credit()).toEqual({});
    }
    vi.setSystemTime(start + 180 * 60_000);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${first} a.txt 1`] });
    edit("a", repo, "a.txt", 2);
    const second = commit(repo);
    vi.setSystemTime(start + 181 * 60_000);
    await new RepoSweep().credit(new Set(Object.keys(loadRegistry())));
    expect(credit()).toEqual({ a: [`${first} a.txt 1`, `${second} a.txt 2`].sort() });
  });

  it("waits again for a commit that comes after one it had to pass", async () => {
    session("a", repo);
    await sweep(new RepoSweep());
    standInForGit(root, `case "$*" in *--numstat*) kill -9 $$;; esac\nreal_git "$@"`);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    edit("a", repo, "a.txt", 1);
    commit(repo);
    for (const minutes of [0, 60, 120, 180]) {
      vi.setSystemTime(start + minutes * 60_000);
      await sweep(new RepoSweep());
    }
    expect(errors.join()).toContain("passed 1 commit(s)");
    edit("a", repo, "a.txt", 2);
    const second = commit(repo);
    vi.setSystemTime(start + 240 * 60_000);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({});
    restoreGit();
    vi.setSystemTime(start + 300 * 60_000);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${second} a.txt 2`] });
  });

  it("holds the daemon once in a look for the .git of a clone, as it can be on a drive that hangs", async () => {
    git(world, "clone", "-q", repo, "clone");
    const place = join(world, "clone", ".git");
    session("b", join(world, "clone"));
    session("a", repo);
    await sweep(new RepoSweep());
    rmSync(place, { recursive: true });
    execFileSync("mkfifo", [place]);
    const reads = join(root, "reads");
    // Whoever reads it waits for this to come round. The next reader gets a new pipe, because a
    // slow one still has the old one open, and would be counted twice.
    const script = 'while :; do mkfifo "$0.next"; exec 3> "$0"; mv -f "$0.next" "$0"; echo x >> "$1"; exec 3>&-; done';
    const drive = spawn("sh", ["-c", script, place, reads], { stdio: "ignore" });
    try {
      await new RepoSweep().credit(null);
      // Two more reads hold nothing up. They ask, with a limit, whether the folder answers.
      expect(readFileSync(reads, "utf8")).toBe("x\n".repeat(3));
    } finally {
      drive.kill("SIGKILL");
    }
  });

  it("holds up what one clone has while git is slow in another", async () => {
    git(world, "clone", "-q", repo, "clone");
    const clone = join(world, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("a", clone);
    session("a", repo);
    edit("a", clone, "b.txt", 5);
    const old = commit(clone);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${old} b.txt 5`] });
    edit("a", clone, "b.txt", 1);
    git(clone, "commit", "-q", "-a", "--amend", "--no-edit");
    const amended = git(clone, "rev-parse", "HEAD");
    git(repo, "pull", "-q", clone, "main");
    standInForGit(root, `case "$PWD $*" in *"${clone}"*" log "*) kill -9 $$;; esac\nreal_git "$@"`);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${old} b.txt 5`] });
    restoreGit();
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${amended} b.txt 6`] });
  });

  it("passes one commit that is too much for git in every sweep, and no other", async () => {
    session("a", repo);
    await sweep(new RepoSweep());
    edit("a", repo, "a.txt", 1);
    const own = commit(repo);
    writeFileSync(join(repo, "huge.txt"), "huge\n");
    const huge = commit(repo);
    standInForGit(root, `case "$*" in *..${huge}*--numstat*|*${own}..${huge}*) kill -9 $$;; esac\nreal_git "$@"`);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    // The end of a session has a sweep as well, and those do not count.
    for (const minutes of [0, 1, 2, 3, 60, 120, 121]) {
      vi.setSystemTime(start + minutes * 60_000);
      await sweep(new RepoSweep());
      expect(credit()).toEqual({});
    }
    vi.setSystemTime(start + 180 * 60_000);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${own} a.txt 1`] });
    expect(errors.join()).toContain("passed 1 commit(s)");
  });

  it("does not wait for a damaged branch when HEAD is on none", async () => {
    session("a", repo);
    await sweep(new RepoSweep());
    git(repo, "checkout", "-q", "--detach");
    edit("a", repo, "a.txt", 1);
    const own = commit(repo);
    const gone = git(repo, "commit-tree", "-m", "gone", "-p", "HEAD~1", "HEAD^{tree}");
    const damaged = git(repo, "commit-tree", "-m", "damaged", "-p", gone, "HEAD^{tree}");
    git(repo, "update-ref", "refs/heads/another", damaged);
    rmSync(join(repo, ".git", "objects", gone.slice(0, 2), gone.slice(2)), { force: true });
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${own} a.txt 1`] });
  });

  it("asks the other branches about work that was squashed beside a damaged one", async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    const old = commit(repo);
    git(repo, "branch", "kept");
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    const squash = commit(repo);
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${old} a.txt 3`] });
    const gone = git(repo, "commit-tree", "-m", "gone", "-p", "HEAD~1", "HEAD^{tree}");
    const damaged = git(repo, "commit-tree", "-m", "damaged", "-p", gone, "HEAD^{tree}");
    git(repo, "update-ref", "refs/heads/damaged", damaged);
    rmSync(join(repo, ".git", "objects", gone.slice(0, 2), gone.slice(2)), { force: true });
    git(repo, "branch", "-q", "-D", "side");
    // There is nothing new but the damaged branch, and another still has the old commit.
    await sweep(new RepoSweep());
    expect(errors).toEqual([]);
    expect(credit()).toEqual({ a: [`${old} a.txt 3`] });
    git(repo, "branch", "-q", "-D", "kept");
    await sweep(new RepoSweep());
    expect(credit()).toEqual({ a: [`${squash} a.txt 3`] });
  });
});

it("waits with the credit while the salt cannot be read, as no edit is known under other ids", async () => {
  const sweeper = new RepoSweep();
  session("a", repo);
  edit("a", repo, "a.txt", 3);
  await sweep(sweeper);
  const salt = readFileSync(repoSaltPath(), "utf8");
  rmSync(repoSaltPath());
  mkdirSync(repoSaltPath());
  vi.spyOn(console, "error").mockImplementation(() => {});
  forgetKeptSaltsForTests();
  const sha = commit(repo);
  await sweep(sweeper);
  expect(credit()).toEqual({});
  rmdirSync(repoSaltPath());
  writeFileSync(repoSaltPath(), salt, { mode: 0o600 });
  await sweep(sweeper);
  expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
});
