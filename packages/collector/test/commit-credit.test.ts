/**
 * commit-credit.test.ts: which session gets the credit for a commit when a repository has
 * more than one folder, and when its history does not stay as it was.
 *
 * The real sweep walks real repositories here. What counts is what the survival records say
 * at the end, because that is what is graded and shown.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentId, SessionEvent, SessionLineSurvivalEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CommitWatchState,
  loadWatchState,
  renameRepo,
  saveWatchState,
} from "../src/commit-watcher.ts";
import { fileIdentityForPath } from "../src/file-id.ts";
import {
  captureSurvivalByBranch,
  listCommits,
  listWorktrees,
  repoIdentity,
  type Worktree,
  worktreesOnDisk,
} from "../src/git.ts";
import { type FileTouchLedger, loadLedger, resetLedgerCache, syncLedger } from "../src/ledger.ts";
import {
  commitWatchStatePath,
  eventsLogPath,
  ledgerBackupPath,
  ledgerPath,
  resolveEventLogPathContext,
  survivalPendingDir,
  survivalPendingPath,
} from "../src/paths.ts";
import { loadRegistry, registerRepoFromCwd } from "../src/registry.ts";
import { creditFilesOnHold, RepoSweep } from "../src/repo-sweep.ts";
import type { AttributionPending, PendingCommit, SweptLineSurvival } from "../src/survival.ts";
import {
  markPendingEmitted,
  parsePending,
  recordAttributionPending,
  sweepAttributedSurvival,
} from "../src/survival.ts";
import { makeRepo, restoreGit, standInForGit } from "./support/temp-repos.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = Math.floor(Date.now() / 1000) * 1000 - 20 * 60 * MINUTE;

let root: string;
/** The main checkout. */
let repo: string;
/** Minutes since START. Everything that happens takes one. */
let minute: number;
let sweeper: RepoSweep;
let errors: string[];
const directory = process.env.SEORAK_DIR;

const now = (): string => new Date(START + minute * MINUTE).toISOString();

function git(folder: string, ...args: string[]): string {
  minute += 1;
  return execFileSync("git", args, {
    cwd: folder,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: now(),
      GIT_COMMITTER_DATE: now(),
      GIT_SEQUENCE_EDITOR: "true",
    },
  }).trim();
}

/** A repository whose first commit is as old as everything here, and not from now. */
function newRepo(name: string): string {
  const folder = makeRepo(root, name);
  git(folder, "commit", "-q", "--amend", "--reset-author", "--no-edit");
  rmSync(join(folder, ".git", "logs"), { recursive: true });
  git(folder, "checkout", "-q", "-B", "main");
  return folder;
}

/** Commit all there is in `folder`, and return the commit. */
function commit(folder: string, ...args: string[]): string {
  git(folder, "add", "-A");
  git(folder, "commit", "-q", ...(args.length > 0 ? args : ["-m", "work"]));
  return git(folder, "rev-parse", "HEAD");
}

function log(event: Record<string, unknown>): void {
  appendFileSync(eventsLogPath(), `${JSON.stringify(event)}\n`);
}

/** `count` new lines in a file, as a session writes them. */
function edit(sessionId: string, folder: string, file: string, count: number): void {
  minute += 1;
  const text = Array.from({ length: count }, (_, n) => `${sessionId} ${minute} line ${n}\n`);
  appendFileSync(join(folder, file), text.join(""));
  const event: SessionEvent = {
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
  };
  log({ ...event });
}

/** A session that starts in `folder`, which registers it as its hook does. */
function session(sessionId: string, folder: string, agent: AgentId = "claude-code"): void {
  registerRepoFromCwd(folder, now());
  log({
    kind: "session.start",
    eventId: `start-${sessionId}`,
    sessionId,
    at: now(),
    agent,
    agentVersion: "1",
    repoId: "0".repeat(64),
    repoLabel: "main",
  });
}

const sweep = (): Promise<number> => sweeper.tick({ budgetMs: 0 });

function records(): AttributionPending[] {
  if (!existsSync(survivalPendingDir())) return [];
  return readdirSync(survivalPendingDir())
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(survivalPendingDir(), name), "utf8")));
}

/** Session to `<commit> <file> <lines>` for everything it is credited with. */
function credit(): Record<string, string[]> {
  return Object.fromEntries(
    records().map(({ sessionId, commits }) => [
      sessionId,
      commits.flatMap(({ sha, files }) => files.map((f) => `${sha} ${f.path} ${f.added}`)).sort(),
    ]),
  );
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-credit-")));
  process.env.SEORAK_DIR = join(root, "state");
  mkdirSync(join(root, "state"));
  minute = 0;
  // A busy machine can need more than the 5 s that a sweep waits for one repository.
  sweeper = new RepoSweep({ readRepoMs: 60_000 });
  resetLedgerCache();
  errors = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation((...args) => void errors.push(args.join(" ")));
  repo = newRepo("main");
});

afterEach(() => {
  vi.restoreAllMocks();
  restoreGit();
  process.env.SEORAK_DIR = directory;
  rmSync(root, { recursive: true, force: true });
});

describe("a repository with several folders", () => {
  function worktree(name: string): string {
    git(repo, "worktree", "add", "-q", "-b", name, join(root, name));
    return join(root, name);
  }

  it("credits the session of each worktree, not only of the one registered last", async () => {
    const [one, two] = [worktree("one"), worktree("two")];
    session("a", one);
    session("b", two);
    await sweep();
    edit("a", one, "one.txt", 3);
    edit("b", two, "two.txt", 2);
    const [first, second] = [commit(one), commit(two)];
    await sweep();
    expect(credit()).toEqual({ a: [`${first} one.txt 3`], b: [`${second} two.txt 2`] });
  });

  it("credits a session in a worktree that it made itself and that is gone, not another with the file", async () => {
    session("a", repo);
    const [own, other] = [worktree("own"), worktree("other")];
    session("b", other, "codex");
    await sweep();
    edit("a", own, "new.txt", 3);
    const sha = commit(own);
    edit("b", repo, "new.txt", 4);
    rmSync(join(repo, "new.txt"));
    git(repo, "merge", "-q", "--ff-only", "own");
    git(repo, "worktree", "remove", "--force", own);
    git(repo, "branch", "-q", "-D", "own");
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} new.txt 3`] });
  });

  it("credits that session also when many other folders are gone", async () => {
    for (let n = 0; n < 21; n += 1) {
      const folder = worktree(`old-${n}`);
      session(`old-${n}`, folder);
      git(repo, "worktree", "remove", folder);
    }
    session("a", repo);
    session("b", repo, "codex");
    const own = worktree("own");
    await sweep();
    edit("a", own, "new.txt", 3);
    const sha = commit(own);
    edit("b", repo, "new.txt", 4);
    rmSync(join(repo, "new.txt"));
    git(repo, "merge", "-q", "--ff-only", "own");
    git(repo, "worktree", "remove", "--force", own);
    git(repo, "branch", "-q", "-D", "own");
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} new.txt 3`] });
  });

  it.each(["before the first sweep", "after it"])(
    "credits both when they commit a file of the same name %s",
    async (when) => {
      const [one, two] = [worktree("one"), worktree("two")];
      session("a", one);
      session("b", two, "codex");
      if (when === "after it") await sweep();
      edit("a", one, "a.txt", 3);
      edit("b", two, "a.txt", 2);
      const second = commit(two);
      const first = commit(one);
      await sweep();
      expect(credit()).toEqual({ a: [`${first} a.txt 3`], b: [`${second} a.txt 2`] });
    },
  );

  it("credits the session of the folder a commit was made in, also when that folder changed its branch since", async () => {
    const one = worktree("one");
    session("a", repo);
    session("b", one, "codex");
    await sweep();
    edit("b", one, "a.txt", 2);
    git(one, "checkout", "-q", "-f", "HEAD");
    edit("a", repo, "a.txt", 3);
    const made = commit(repo);
    git(one, "merge", "-q", "--ff-only", "main");
    // HEAD goes over the same commit once more, and the log of the folder says so.
    git(repo, "checkout", "-q", "-b", "next");
    await sweep();
    expect(credit()).toEqual({ a: [`${made} a.txt 3`] });
  });

  it("credits a session in a clone, and once when the main checkout pulls its commit", async () => {
    git(root, "clone", "-q", repo, "clone");
    const clone = join(root, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("a", clone);
    session("b", repo, "codex");
    edit("a", clone, "a.txt", 3);
    edit("b", repo, "b.txt", 1);
    const first = commit(clone);
    const second = commit(repo);
    await sweep();
    git(repo, "pull", "-q", "--no-rebase", "--no-edit", clone, "main");
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`], b: [`${second} b.txt 1`] });
  });

  it("does not charge an edit that is not committed for the commit of another folder", async () => {
    const one = worktree("one");
    session("a", one);
    await sweep();
    edit("a", one, "a.txt", 3);
    appendFileSync(join(repo, "a.txt"), "by hand\n");
    commit(repo);
    await sweep();
    expect(credit()).toEqual({});
  });

  it("credits a commit of a tool that does not note where it was made", async () => {
    session("a", repo);
    await sweep();
    edit("a", repo, "a.txt", 3);
    git(repo, "add", "-A");
    const tree = git(repo, "write-tree");
    const made = git(repo, "commit-tree", tree, "-p", "HEAD", "-m", "by a tool");
    git(repo, "-c", "core.logAllRefUpdates=false", "update-ref", "refs/heads/tool", made);
    git(repo, "checkout", "-q", "-f", "tool");
    await sweep();
    expect(credit()).toEqual({ a: [`${made} a.txt 3`] });
  });

  it("credits a commit of a tool that writes no log and commits under another name", async () => {
    session("a", repo);
    await sweep();
    edit("a", repo, "a.txt", 3);
    git(repo, "add", "-A");
    const tree = git(repo, "write-tree");
    const made = git(repo, "-c", "user.email=tool@example.com", "commit-tree", tree, "-p", "HEAD", "-m", "by a tool");
    writeFileSync(join(repo, ".git", "refs", "heads", "main"), `${made}\n`);
    await sweep();
    expect(credit()).toEqual({ a: [`${made} a.txt 3`] });
  });

  it("leaves the commits of another repository to it that took the place of a clone", async () => {
    const other = newRepo("other");
    session("o", other);
    const place = join(root, "clone");
    git(root, "clone", "-q", repo, "clone");
    session("x", place);
    await sweep();
    rmSync(place, { recursive: true });
    renameSync(other, place);
    session("b", place);
    session("z", repo);
    edit("b", place, "a.txt", 3);
    const made = commit(place);
    await sweep();
    expect(credit()).toEqual({ b: [`${made} a.txt 3`] });
    expect(records().map(({ repoId }) => repoId)).toEqual([repoIdentity(place)!.repoId]);
  });

  it("does not credit a commit that was fetched for an edit that is not committed", async () => {
    git(root, "clone", "-q", repo, "elsewhere");
    const elsewhere = join(root, "elsewhere");
    git(repo, "remote", "add", "origin", elsewhere);
    session("a", repo);
    await sweep();
    edit("a", repo, "a.txt", 3);
    appendFileSync(join(elsewhere, "a.txt"), "by a colleague\n");
    git(elsewhere, "-c", "user.name=c", "-c", "user.email=c@c.c", "commit", "-q", "-a", "-m", "x");
    git(repo, "fetch", "-q", "origin");
    git(repo, "branch", "theirs", "origin/main");
    await sweep();
    expect(credit()).toEqual({});
  });

  /** What somebody else commits in a clone of the repository, 7 lines for `a.txt`. */
  function colleague(): string {
    git(root, "clone", "-q", repo, "theirs");
    const theirs = join(root, "theirs");
    git(theirs, "config", "user.email", "colleague@example.com");
    git(theirs, "config", "user.name", "c");
    appendFileSync(join(theirs, "a.txt"), "theirs 1\n2\n3\n4\n5\n6\n7\n");
    commit(theirs);
    return theirs;
  }

  it("does not charge what was thrown away with a worktree for a colleague's commit", async () => {
    const one = worktree("one");
    session("a", one);
    await sweep();
    edit("a", one, "a.txt", 3);
    git(repo, "worktree", "remove", "--force", one);
    session("z", repo);
    git(repo, "pull", "-q", colleague(), "main");
    await sweep();
    expect(credit()).toEqual({});
  });

  it("does not charge an edit in a worktree for a commit that never was in it", async () => {
    const one = worktree("one");
    session("a", one);
    session("z", repo);
    await sweep();
    edit("a", one, "a.txt", 3);
    git(repo, "pull", "-q", colleague(), "main");
    await sweep();
    expect(credit()).toEqual({});
    const own = commit(one);
    await sweep();
    expect(credit()).toEqual({ a: [`${own} a.txt 3`] });
  });

  it.each(["merge -q --squash one", "cherry-pick -n one"])(
    "credits what `%s` brought to main when the worktree is gone and its session had ended",
    async (bring) => {
      const other = newRepo("other");
      session("z", repo);
      session("b", other);
      const one = worktree("one");
      session("a", one);
      edit("a", one, "a.txt", 3);
      commit(one);
      edit("b", other, "a.txt", 2);
      const theirs = commit(other);
      await sweeper.credit(new Set([repoIdentity(one)!.repoId]));
      expect(Object.keys(credit())).toEqual(["a"]);

      git(repo, ...bring.split(" "));
      const brought = commit(repo);
      git(repo, "worktree", "remove", one);
      git(repo, "branch", "-q", "-D", "one");
      await sweep();
      expect(credit()).toEqual({ a: [`${brought} a.txt 3`], b: [`${theirs} a.txt 2`] });
    },
  );

  it("does not charge what went with a worktree for a commit that is made later", async () => {
    const one = worktree("one");
    session("a", one);
    session("z", repo);
    edit("a", one, "a.txt", 3);
    git(repo, "worktree", "remove", "--force", one);
    vi.setSystemTime(Date.parse(now()));
    await sweep();
    git(root, "clone", "-q", repo, "elsewhere");
    const elsewhere = join(root, "elsewhere");
    git(elsewhere, "config", "user.email", git(repo, "config", "user.email"));
    git(elsewhere, "config", "user.name", "t");
    appendFileSync(join(elsewhere, "a.txt"), "on the other machine\n");
    commit(elsewhere);
    git(repo, "pull", "-q", elsewhere, "main");
    vi.setSystemTime(Date.parse(now()));
    await sweep();
    vi.useRealTimers();
    expect(credit()).toEqual({});
  });

  it("does not charge what went with a worktree for a commit made in a new one there", async () => {
    const one = worktree("one");
    session("a", one);
    session("z", repo);
    edit("a", one, "a.txt", 3);
    git(repo, "worktree", "remove", "--force", one);
    git(repo, "worktree", "add", "-q", one, "one");
    minute += 1;
    appendFileSync(join(one, "a.txt"), "by hand\n");
    commit(one);
    await sweep();
    expect(credit()).toEqual({});
  });

  it("credits an edit in a worktree that was away for a while", async () => {
    const one = worktree("one");
    session("a", one);
    session("z", repo);
    edit("a", one, "a.txt", 3);
    vi.setSystemTime(Date.parse(now()));
    renameSync(one, `${one}-away`);
    await sweep();
    renameSync(`${one}-away`, one);
    minute += 1;
    const own = commit(one);
    vi.setSystemTime(Date.parse(now()));
    await sweep();
    vi.useRealTimers();
    expect(credit()).toEqual({ a: [`${own} a.txt 3`] });
  });

  it("does not take a worktree that is new for the place its commit was made in", async () => {
    appendFileSync(join(repo, "b.txt"), "by hand\n");
    commit(repo);
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    git(repo, "commit", "-q", "-a", "--amend", "--no-edit");
    const sha = git(repo, "rev-parse", "HEAD");
    session("b", worktree("one"));
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
  });

  it("does not charge a stashed edit for a commit one made on another machine", async () => {
    git(root, "clone", "-q", repo, "elsewhere");
    const elsewhere = join(root, "elsewhere");
    git(elsewhere, "config", "user.email", git(repo, "config", "user.email"));
    git(elsewhere, "config", "user.name", "t");
    git(repo, "remote", "add", "origin", elsewhere);
    session("a", repo);
    commit(repo, "--allow-empty", "-m", "here");
    await sweep();
    edit("a", repo, "a.txt", 3);
    git(repo, "stash");
    appendFileSync(join(elsewhere, "a.txt"), "on the other machine\n");
    commit(elsewhere);
    git(repo, "fetch", "-q", "origin");
    git(repo, "checkout", "-q", "-b", "theirs", "origin/main");
    await sweep();
    expect(credit()).toEqual({});
  });

  it("credits a session in a submodule", async () => {
    const library = newRepo("library");
    appendFileSync(join(library, "own.txt"), "library\n");
    commit(library);
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "sub");
    commit(repo);
    const sub = join(repo, "sub");
    git(sub, "config", "user.email", "a@example.com");
    git(sub, "config", "user.name", "a");
    session("a", sub);
    edit("a", sub, "a.txt", 3);
    const sha = commit(sub);
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
  });

  /** Lines that are written, not made up, each as an edit of the session. */
  function write(sessionId: string, folder: string, file: string, lines: string[]): void {
    edit(sessionId, folder, file, 0);
    appendFileSync(join(folder, file), lines.map((line) => `${line}\n`).join(""));
  }
  const lines = (what: string, count: number): string[] =>
    Array.from({ length: count }, (_, n) => `${what} ${n}`);

  it("credits two agents that write much the same, each with its own commit", async () => {
    const [one, two] = [worktree("one"), worktree("two")];
    session("a", one);
    session("b", two, "codex");
    write("a", one, "same.txt", [...lines("same", 6), ...lines("only a", 4)]);
    write("b", two, "same.txt", [...lines("same", 6), ...lines("only b", 4)]);
    const [first, second] = [commit(one), commit(two)];
    await sweep();
    expect(credit()).toEqual({ a: [`${first} same.txt 10`], b: [`${second} same.txt 10`] });
    git(repo, "worktree", "remove", one);
    git(repo, "branch", "-q", "-D", "one");
    await sweep();
    expect(credit().b).toEqual([`${second} same.txt 10`]);
  });

  it("does not give what a person wrote to an agent that wrote much the same", async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    write("a", repo, "same.txt", [...lines("same", 6), ...lines("only a", 4)]);
    commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "main");
    const text = [...lines("same", 6), ...lines("by hand", 4)].map((line) => `${line}\n`);
    appendFileSync(join(repo, "same.txt"), text.join(""));
    const byHand = commit(repo);
    git(repo, "branch", "-q", "-D", "side");
    await sweep();
    expect(JSON.stringify(credit())).not.toContain(byHand);
  });

  it("credits a commit without a log of HEAD after its branch was left", async () => {
    git(repo, "config", "core.logAllRefUpdates", "false");
    rmSync(join(repo, ".git", "logs"), { recursive: true });
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    const sha = commit(repo);
    git(repo, "checkout", "-q", "main");
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
  });

  it("does not take a commit that was fetched for one of such a repository", async () => {
    const theirs = join(root, "theirs");
    git(root, "clone", "-q", repo, theirs);
    git(theirs, "config", "user.email", "b@example.com");
    git(theirs, "config", "user.name", "b");
    git(repo, "config", "core.logAllRefUpdates", "false");
    rmSync(join(repo, ".git", "logs"), { recursive: true });
    git(repo, "remote", "add", "origin", theirs);
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    minute += 1;
    appendFileSync(join(theirs, "a.txt"), "by a colleague\n");
    commit(theirs);
    git(repo, "fetch", "-q");
    git(repo, "branch", "-q", "review", "origin/main");
    await sweep();
    expect(credit()).toEqual({});
    minute += 1;
    const sha = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
  });

  it("does not take an edit that is not committed for such a commit", async () => {
    const [one, two] = [worktree("one"), worktree("two")];
    session("a", one);
    session("z", repo);
    edit("a", one, "a.txt", 3);
    appendFileSync(join(two, "a.txt"), "by hand\n");
    commit(two);
    git(repo, "worktree", "remove", two);
    await sweep();
    expect(credit()).toEqual({});
  });

  it.each(["committed", "staged"])(
    "leaves a commit by hand of a removed worktree alone when an edit elsewhere is %s",
    async (state) => {
      const one = worktree("one");
      session("b", repo);
      await sweep();
      edit("b", repo, "a.txt", 4);
      minute += 1;
      appendFileSync(join(one, "a.txt"), "by hand\n");
      commit(one);
      git(repo, "worktree", "remove", one);
      if (state === "staged") {
        git(repo, "add", "-A");
        await sweep();
      }
      minute += 1;
      const sha = commit(repo);
      await sweep();
      expect(credit()).toEqual({ b: [`${sha} a.txt 4`] });
    },
  );

  it("leaves a commit by hand of a removed worktree alone when a log of HEAD is cut", async () => {
    const one = worktree("one");
    session("b", repo);
    await sweep();
    edit("b", repo, "a.txt", 4);
    minute += 1;
    appendFileSync(join(one, "a.txt"), "by hand\n");
    commit(one);
    git(repo, "worktree", "remove", one);
    // What is left of the log begins after that commit, as it does in a folder that is new.
    git(repo, "reflog", "expire", "--expire=all", "HEAD");
    git(repo, "checkout", "-q", "main");
    await sweep();
    expect(credit()).toEqual({});
  });

  it("credits what was made in a removed worktree whose path has a new one", async () => {
    const one = worktree("one");
    session("a", one);
    session("z", repo);
    edit("a", one, "a.txt", 3);
    const sha = commit(one);
    git(repo, "worktree", "remove", one);
    minute += 1;
    git(repo, "worktree", "add", "-q", "-b", "two", one, "main");
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
  });

  it("finds the main folder of a repository whose git folder is elsewhere", async () => {
    const apart = join(root, "apart");
    git(root, "clone", "-q", `--separate-git-dir=${join(root, "apart.git")}`, repo, apart);
    git(apart, "config", "user.email", "a@example.com");
    git(apart, "config", "user.name", "a");
    session("a", apart);
    git(apart, "worktree", "add", "-q", "-b", "one", join(root, "one"));
    session("b", join(root, "one"), "codex");
    edit("a", apart, "a.txt", 3);
    const sha = commit(apart);
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
  });

  it("goes on when a branch names a commit that is not there", async () => {
    session("a", repo);
    writeFileSync(join(repo, ".git", "refs", "heads", "broken"), `${"1".repeat(40)}\n`);
    git(repo, "branch", "other");
    edit("a", repo, "a.txt", 3);
    const sha = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
  });

  it("goes on with the main checkout when the worktree registered last is removed", async () => {
    const one = worktree("one");
    session("a", one);
    edit("a", one, "a.txt", 3);
    const first = commit(one);
    await sweep();
    git(repo, "worktree", "remove", one);
    await sweep();
    expect(Object.values(loadRegistry()).map(({ toplevel }) => toplevel)).toEqual([repo]);

    session("b", repo);
    edit("b", repo, "b.txt", 1);
    const second = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`], b: [`${second} b.txt 1`] });
  });

  it("credits a turn when the worktree registered last is removed", async () => {
    const [one, two] = [worktree("one"), worktree("two")];
    session("b", two, "codex");
    session("a", one);
    await sweep();
    git(repo, "worktree", "remove", one);
    edit("b", two, "b.txt", 2);
    const made = commit(two);
    await sweeper.credit(new Set([repoIdentity(two)!.repoId]));
    expect(credit()).toEqual({ b: [`${made} b.txt 2`] });
  });

  it("credits a commit whose worktree is gone when the sweep comes", async () => {
    const one = worktree("one");
    session("a", one);
    session("b", repo);
    await sweep();
    edit("a", one, "a.txt", 3);
    const first = commit(one);
    git(repo, "worktree", "remove", one);
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`] });
  });
});

describe("a folder whose repository gets another id", () => {
  afterEach(() => void vi.unstubAllEnvs());

  const begunAnew = (): void => {
    const config = readFileSync(join(repo, ".git", "config"));
    rmSync(join(repo, ".git"), { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, ".git", "config"), config);
  };

  it.each([
    ["is begun anew", begunAnew],
    ["is made one commit", () => git(repo, "checkout", "-q", "--orphan", "fresh")],
  ])("has all credit under the id it has now when its history %s", async (_how, change) => {
    session("a", repo);
    await sweep();
    edit("a", repo, "new.txt", 3);
    commit(repo);
    await sweep();
    const { repoId: before } = repoIdentity(repo)!;
    change();
    const taken = commit(repo);
    git(repo, "branch", "-q", "-M", "main");
    session("b", repo, "codex");
    const { repoId } = repoIdentity(repo)!;
    expect(repoId).not.toBe(before);

    edit("b", repo, "b.txt", 2);
    const made = commit(repo);
    await sweeper.credit(new Set([repoId]));
    await sweep();
    expect(credit()).toEqual({ a: expect.arrayContaining([`${taken} new.txt 3`]), b: [`${made} b.txt 2`] });
    expect(records().map((record) => record.repoId)).toEqual([repoId, repoId]);
    expect(Object.keys(loadWatchState().repos)).toEqual([repoId]);

    // The events of the session that was there before still have the older id.
    edit("a", repo, "c.txt", 1);
    const later = commit(repo);
    await sweeper.credit(new Set([before]));
    expect(credit().a).toContain(`${later} c.txt 1`);

    vi.stubEnv("SEORAK_SURVIVAL_AGE_DAYS", "0");
    vi.stubEnv("SEORAK_SURVIVAL_BLAME_BUDGET_MS", "60000");
    const checks = await sweepAttributedSurvival(new Date().toISOString());
    expect(checks.map(({ event }) => event)).toEqual([
      expect.objectContaining({ sessionId: "a", repoId, linesAuthored: 4, linesSurviving: 4 }),
      expect.objectContaining({ sessionId: "b", repoId, linesAuthored: 2, linesSurviving: 2 }),
    ]);
  });

  /** A clone beside the folder, both with work, and then the folder has another id. */
  const withOtherId = async (change: (clone: string) => void): Promise<string> => {
    const clone = join(root, "clone");
    writeFileSync(join(repo, "b.txt"), "from before\n");
    commit(repo);
    git(root, "clone", "-q", repo, "clone");
    git(clone, "config", "user.email", "t@t.t");
    git(clone, "config", "user.name", "t");
    session("c", clone);
    session("a", repo);
    edit("c", clone, "c.txt", 2);
    commit(clone);
    edit("a", repo, "a.txt", 2);
    commit(repo);
    await sweep();
    const { repoId: before } = repoIdentity(repo)!;
    change(clone);
    session("b", repo, "codex");
    expect(repoIdentity(repo)!.repoId).not.toBe(before);
    return clone;
  };
  /** Another history is merged into the folder, whose first commit sorts first. */
  const mergedHistory = (): void => {
    const first = git(repo, "rev-list", "--max-parents=0", "HEAD");
    const tree = git(repo, "mktree", "--missing", "/dev/null");
    let other = git(repo, "commit-tree", "-m", "other", tree);
    while (other > first) other = git(repo, "commit-tree", "-m", "other", tree);
    git(repo, "merge", "-q", "--no-edit", "--allow-unrelated-histories", other);
  };

  it("knows after the first session in a second clone when a file of the folder was committed last", async () => {
    git(root, "clone", "-q", repo, "clone");
    minute -= (40 * DAY) / MINUTE;
    session("c", repo, "codex");
    edit("c", repo, "a.txt", 2);
    commit(repo);
    minute += (40 * DAY) / MINUTE;
    session("a", repo);
    await sweep();
    session("b", join(root, "clone"));
    await sweep();
    edit("a", repo, "a.txt", 3);
    const made = commit(repo);
    await sweep();
    expect(credit().a).toEqual([`${made} a.txt 3`]);
  });

  it("credits nobody anew with a commit by hand when the repository is found in another folder", async () => {
    session("p", repo);
    const tree = join(root, "tree");
    git(repo, "worktree", "add", "-q", "-b", "side", tree);
    await sweep();
    session("a", tree);
    edit("a", tree, "a.txt", 3);
    await sweep();
    const elsewhere = join(root, "elsewhere");
    git(root, "clone", "-q", repo, "elsewhere");
    git(elsewhere, "config", "user.email", "t@t.t");
    git(elsewhere, "config", "user.name", "t");
    writeFileSync(join(elsewhere, "a.txt"), "by hand\n");
    commit(elsewhere);
    git(repo, "remote", "add", "origin", elsewhere);
    session("p", repo);
    git(repo, "pull", "-q", "origin", "main");
    await sweep();
    expect(credit()).toEqual({});
    git(repo, "worktree", "remove", "--force", tree);
    await sweep();
    git(root, "clone", "-q", elsewhere, "clone");
    session("p", join(root, "clone"));
    await sweep();
    expect(credit()).toEqual({});
  });

  it.each([
    ["in the folder", false],
    ["in a worktree", true],
  ])("credits a commit %s that is on a new branch without one since", async (_where, isLinked) => {
    const folder = isLinked ? join(root, "linked") : repo;
    if (isLinked) git(repo, "worktree", "add", "-q", "-b", "side", folder);
    session("a", folder);
    session("b", folder, "codex");
    await sweep();
    edit("b", folder, "b.txt", 2);
    edit("a", folder, "a.txt", 5);
    const branch = git(folder, "branch", "--show-current");
    const made = commit(folder, "-m", "a", "a.txt");
    git(folder, "checkout", "-q", "--orphan", "pages");
    git(folder, "rm", "-rfq", ".");
    await sweep();
    expect(credit()).toEqual({ a: [`${made} a.txt 5`] });

    edit("b", folder, "page.txt", 3);
    const page = commit(folder);
    await sweep();
    git(folder, "checkout", "-q", branch);
    await sweep();
    expect(credit()).toEqual({ a: [`${made} a.txt 5`], b: [`${page} page.txt 3`] });
  });

  it("credits all when another clone is on a new branch without a commit", async () => {
    git(root, "clone", "-q", repo, "clone");
    const clone = join(root, "clone");
    git(clone, "checkout", "-q", "--orphan", "pages");
    session("c", clone);
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    const made = commit(repo);
    const linked = join(root, "linked");
    git(repo, "worktree", "add", "-q", "-b", "side", linked);
    session("a", linked);
    edit("a", linked, "b.txt", 5);
    const side = commit(linked);
    git(repo, "merge", "-q", "--no-ff", "--no-edit", "side");
    git(repo, "worktree", "remove", linked);
    git(repo, "branch", "-q", "-d", "side");
    await sweep();
    expect(credit()).toEqual({ a: [`${made} a.txt 3`, `${side} b.txt 5`].sort() });
  });

  it("goes on in the clone too while the folder is on a branch with a first commit of its own", async () => {
    const clone = await withOtherId(() => {
      git(repo, "checkout", "-q", "--orphan", "pages");
      commit(repo);
    });
    edit("c", clone, "late.txt", 5);
    const made = commit(clone);
    edit("b", repo, "b.txt", 2);
    const page = commit(repo);
    await sweep();
    expect(credit().c).toContain(`${made} late.txt 5`);
    expect(credit().b).toEqual([`${page} b.txt 2`]);
  });

  it("goes on in the clone with its next session when the folder is begun anew", async () => {
    const clone = await withOtherId(() => {
      begunAnew();
      commit(repo);
    });
    await sweep();
    const before = credit();
    edit("c", clone, "late.txt", 5);
    const made = commit(clone);
    session("d", clone);
    await sweep();
    await sweep();
    expect(credit()).toEqual({ ...before, c: [...before.c!, `${made} late.txt 5`].sort() });
  });

  it("does not credit a commit of the clone to who edited the file in the folder", async () => {
    const clone = await withOtherId(mergedHistory);
    await sweep();
    edit("b", repo, "b.txt", 1);
    git(repo, "checkout", "-q", "b.txt");
    edit("c", clone, "b.txt", 5);
    const made = commit(clone);
    git(repo, "pull", "-q", "--no-rebase", "--no-edit", clone, "main");
    await sweep();
    expect(credit().c).toContain(`${made} b.txt 5`);
    expect(credit().b).toBeUndefined();
  });

  it("credits work once that was picked into the clone and squashed in the folder", async () => {
    const clone = await withOtherId(mergedHistory);
    await sweep();
    git(repo, "checkout", "-q", "-b", "work");
    edit("a", repo, "w.txt", 5);
    commit(repo);
    await sweep();
    git(clone, "fetch", "-q", repo, "work");
    git(clone, "cherry-pick", "FETCH_HEAD");
    await sweep();
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "work");
    commit(repo);
    git(repo, "branch", "-q", "-D", "work");
    await sweep();
    await sweep();
    expect(Object.values(credit()).flat().filter((line) => line.includes("w.txt"))).toHaveLength(1);
  });

  it("moves the credit for work in a clone that is deleted to its squash in the folder", async () => {
    const clone = await withOtherId(mergedHistory);
    await sweep();
    git(clone, "checkout", "-q", "-b", "work");
    edit("c", clone, "w.txt", 5);
    commit(clone);
    await sweep();
    git(repo, "fetch", "-q", clone, "work:work");
    await sweep();
    rmSync(clone, { recursive: true });
    await sweep();
    git(repo, "merge", "-q", "--squash", "work");
    const squash = commit(repo);
    git(repo, "branch", "-q", "-D", "work");
    await sweep();
    await sweep();
    expect(credit().c).toContain(`${squash} w.txt 5`);
    expect(credit().c).toHaveLength(2);
  });

  it.each(["the clone", "a worktree that is removed"])(
    "moves the credit it had before to a squash when the new id was known, with the work in %s",
    async (where) => {
      git(root, "clone", "-q", "--bare", repo, "server");
      commit(repo, "--allow-empty", "-m", "second");
      git(repo, "push", "-q", join(root, "server"), "main");
      git(root, "clone", "-q", "--depth", "1", `file://${join(root, "server")}`, "clone");
      const clone = join(root, "clone");
      git(clone, "config", "user.email", "t@t.t");
      git(clone, "config", "user.name", "t");
      git(clone, "remote", "set-url", "origin", "https://example.com/o/clone.git");
      session("z", repo, "codex");
      edit("z", repo, "z.txt", 2);
      const known = commit(repo);
      session("a", clone);
      await sweep();
      const { repoId: before } = repoIdentity(clone)!;
      const place = where === "the clone" ? clone : join(root, "one");
      if (place === clone) git(clone, "checkout", "-q", "-b", "one");
      else git(clone, "worktree", "add", "-q", "-b", "one", place);
      edit("a", place, "b.txt", 5);
      const old = commit(place);
      await sweep();
      expect(credit()).toEqual({ a: [`${old} b.txt 5`], z: [`${known} z.txt 2`] });

      git(clone, "fetch", "-q", "--unshallow", `file://${join(root, "server")}`);
      if (place === clone) git(clone, "checkout", "-q", "main");
      git(clone, "merge", "-q", "--squash", "one");
      const squash = commit(clone);
      if (place !== clone) git(clone, "worktree", "remove", place);
      git(clone, "branch", "-q", "-D", "one");
      session("b", clone);
      const { repoId } = repoIdentity(clone)!;
      expect([repoIdentity(repo)!.repoId, before === repoId]).toEqual([repoId, false]);
      await sweeper.credit(new Set([repoId]));
      await sweep();
      await sweep();
      expect(credit()).toEqual({ a: [`${squash} b.txt 5`], z: [`${known} z.txt 2`] });
      expect(Object.keys(loadWatchState().repos)).toEqual([repoId]);
    },
  );

  it("knows all that was known under either id", () => {
    const [first, second, third] = ["1", "2", "3"].map((digit) => digit.repeat(40)) as [string, string, string];
    const state: CommitWatchState = {
      version: 1,
      owed: [],
      repos: {
        older: {
          cursorSha: first,
          lastCommitAt: { "a.txt": 5, "b.txt": 1 },
          walks: {
            "/here": { tips: { main: first, one: third }, partly: [first], loggedAt: 4 },
            "/there": { tips: { main: first } },
          },
          folders: { "": { "a.txt": 5, "b.txt": 1 }, "/one": { "a.txt": 3 } },
          credited: {
            [first]: { at: 1, files: { "a.txt": "a", "b.txt": null }, gone: true },
            [third]: { at: 3, files: { "c.txt": "a" }, gone: true },
          },
          gone: { "/one": 7 },
        },
        current: {
          cursorSha: second,
          lastCommitAt: { "a.txt": 2, "b.txt": 6 },
          walks: { "/here": { tips: { main: second }, loggedAt: 9 } },
          credited: {
            [first]: { at: 1, files: { "a.txt": null, "b.txt": "b" } },
            [second]: { at: 2, files: { "b.txt": "b" }, gone: true },
          },
        },
      },
    };
    renameRepo(state, "older", "current");
    expect(state.repos).toEqual({
      current: {
        cursorSha: second,
        lastCommitAt: { "a.txt": 5, "b.txt": 6 },
        walks: {
          "/here": { tips: { main: second, [first]: first, one: third }, partly: [first], loggedAt: 4 },
          "/there": { tips: { main: first } },
        },
        folders: { "": { "a.txt": 5, "b.txt": 6 }, "/one": { "a.txt": 3 } },
        credited: {
          [first]: { at: 1, files: { "a.txt": "a", "b.txt": "b" } },
          [second]: { at: 2, files: { "b.txt": "b" }, gone: true },
          [third]: { at: 3, files: { "c.txt": "a" }, gone: true },
        },
        gone: { "/one": 7 },
      },
    });
  });
});

describe("a history that is rewritten", () => {
  beforeEach(() => session("a", repo));

  it("moves the credit to the commit that an amend puts in the place of the old one", async () => {
    edit("a", repo, "a.txt", 3);
    commit(repo);
    await sweep();
    const amended = commit(repo, "--amend", "-m", "better");
    await sweep();
    expect(credit()).toEqual({ a: [`${amended} a.txt 3`] });
  });

  it("does not charge an edit that is not committed for a commit that gets another message", async () => {
    session("a", repo);
    await sweep();
    appendFileSync(join(repo, "a.txt"), "by hand 1\nby hand 2\n");
    commit(repo);
    edit("a", repo, "a.txt", 3);
    git(repo, "commit", "-q", "--amend", "-m", "a better message");
    await sweep();
    const own = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${own} a.txt 3`] });
  });

  it("does not charge an edit that is not committed for a commit that gets another file", async () => {
    session("a", repo);
    appendFileSync(join(repo, "a.txt"), "by hand 1\nby hand 2\n");
    commit(repo);
    edit("a", repo, "a.txt", 3);
    writeFileSync(join(repo, "b.txt"), "forgotten\n");
    git(repo, "add", "b.txt");
    git(repo, "commit", "-q", "--amend", "--no-edit");
    const own = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${own} a.txt 3`] });
  });

  it("does not charge such an edit for a commit that gets another message twice", async () => {
    session("a", repo);
    appendFileSync(join(repo, "a.txt"), "by hand 1\nby hand 2\n");
    commit(repo);
    edit("a", repo, "a.txt", 3);
    git(repo, "commit", "-q", "--amend", "-m", "a better message");
    git(repo, "commit", "-q", "--amend", "-m", "the best message");
    const own = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${own} a.txt 3`] });
  });

  it("credits an edit that was stashed while git merged a branch into the same file", async () => {
    const lines = Array.from({ length: 30 }, (_, n) => `line ${n}\n`);
    const write = (...changed: number[]) =>
      writeFileSync(join(repo, "a.txt"), lines.map((line, n) => (changed.includes(n) ? `by hand ${line}` : line)).join(""));
    write();
    commit(repo);
    git(repo, "checkout", "-q", "-b", "side");
    write(1);
    commit(repo);
    git(repo, "checkout", "-q", "main");
    write(15);
    commit(repo);
    session("a", repo);
    await sweep();
    edit("a", repo, "a.txt", 3);
    git(repo, "stash", "-q");
    git(repo, "merge", "-q", "--no-edit", "side");
    git(repo, "stash", "pop", "-q");
    const made = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${made} a.txt 3`] });
  });

  it("moves the credit to where a rebase puts the commits", async () => {
    git(repo, "checkout", "-q", "-b", "topic");
    edit("a", repo, "a.txt", 3);
    commit(repo);
    edit("a", repo, "a.txt", 2);
    commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "other.txt"), "by hand\n");
    commit(repo);
    git(repo, "rebase", "-q", "main", "topic");
    await sweep();
    const [newer, older] = git(repo, "log", "--format=%H", "-2").split("\n");
    expect(credit()).toEqual({ a: [`${older} a.txt 3`, `${newer} a.txt 2`].sort() });
  });

  it("keeps the credit where it is while another branch still has the commit", async () => {
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "-b", "old");
    appendFileSync(join(repo, "b.txt"), "by hand\n");
    commit(repo);
    git(repo, "checkout", "-q", "main");
    commit(repo, "--amend", "-m", "better");
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`] });
  });

  it("gives nobody a credit twice for a commit that is picked to another branch", async () => {
    git(repo, "checkout", "-q", "-b", "topic");
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "main");
    git(repo, "cherry-pick", first);
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`] });
  });

  it("moves the credit past a commit that only looks like the old one", async () => {
    const same = "the same line in both\n".repeat(20);
    git(repo, "checkout", "-q", "-b", "topic");
    writeFileSync(join(repo, "copied.txt"), same);
    edit("a", repo, "copied.txt", 2);
    commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "copied.txt"), same);
    commit(repo, "-m", "by hand");
    git(repo, "checkout", "-q", "topic");
    const amended = commit(repo, "--amend", "-m", "better");
    await sweep();
    expect(credit()).toEqual({ a: [`${amended} copied.txt 22`] });
  });

  it.each([
    ["rebase", "--continue"],
    ["cherry-pick", "--continue"],
    ["cherry-pick", "by a commit"],
  ])("credits nobody with what is written after an agent has settled the conflict of a %s: %s", async (how, on) => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    writeFileSync(join(repo, "a.txt"), "theirs\n");
    commit(repo);
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "a.txt"), "ours\n");
    commit(repo);
    await sweep();
    if (how === "rebase") git(repo, "checkout", "-q", "side");
    expect(() => git(repo, how, how === "rebase" ? "main" : "side")).toThrow();
    edit("a", repo, "a.txt", 2);
    git(repo, "add", "-A");
    if (on === "--continue") git(repo, "-c", "core.editor=true", how, on);
    else git(repo, "commit", "-q", "--no-edit");
    await sweep();
    appendFileSync(join(repo, "a.txt"), "by hand\n".repeat(3));
    commit(repo);
    await sweep();
    expect(credit()).toEqual({});
  });

  it("credits nobody with what is written after an agent has settled a conflict", async () => {
    git(repo, "checkout", "-q", "-b", "topic");
    appendFileSync(join(repo, "a.txt"), "theirs\n");
    commit(repo);
    git(repo, "checkout", "-q", "main");
    appendFileSync(join(repo, "a.txt"), "ours\n");
    commit(repo);
    expect(() => git(repo, "merge", "-q", "topic")).toThrow();
    writeFileSync(join(repo, "a.txt"), "main\nours\ntheirs\n");
    edit("a", repo, "a.txt", 2);
    edit("a", repo, "b.txt", 2);
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "merge");
    appendFileSync(join(repo, "a.txt"), "by hand\n");
    const next = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${next} b.txt 2`] });
  });

  it("credits nobody with what is written after an agent has only removed lines", async () => {
    writeFileSync(join(repo, "a.txt"), "");
    edit("a", repo, "a.txt", 0);
    commit(repo);
    appendFileSync(join(repo, "a.txt"), "by hand\n");
    commit(repo);
    await sweep();
    expect(credit()).toEqual({});
  });

  it("credits a file that an amend adds, and one that is renamed before its commit", async () => {
    edit("a", repo, "a.txt", 3);
    commit(repo);
    edit("a", repo, "new.txt", 2);
    const amended = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: [`${amended} a.txt 3`, `${amended} new.txt 2`].sort() });

    writeFileSync(join(repo, "long.txt"), "a line by hand\n".repeat(20));
    commit(repo);
    edit("a", repo, "long.txt", 2);
    git(repo, "mv", "long.txt", "short.txt");
    const renamed = commit(repo);
    await sweep();
    expect(credit().a).toContain(`${renamed} short.txt 2`);
  });

  it.each([
    ["a new file", "new.txt", 10],
    ["one that was there", "a.txt", 11],
  ])("moves the credit when an amend renames %s and adds more than it had", async (_what, name, lines) => {
    edit("a", repo, name, 4);
    commit(repo);
    await sweep();
    git(repo, "mv", name, "b.txt");
    edit("a", repo, "b.txt", 6);
    const amended = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: [`${amended} b.txt ${lines}`] });
  });

  it("moves the credit of a renamed file to no other file of the amend", async () => {
    session("b", repo, "codex");
    edit("a", repo, "a.txt", 4);
    edit("b", repo, "other.txt", 3);
    commit(repo);
    await sweep();
    git(repo, "mv", "a.txt", "b.txt");
    edit("a", repo, "b.txt", 6);
    const amended = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: [`${amended} b.txt 11`], b: [`${amended} other.txt 3`] });
  });

  it.each(["drops", "renames", "empties"])(
    "gives whoever has a file that an amend %s no other with the same lines",
    async (how) => {
      const name = how === "empties" ? "a.txt" : "setup.txt";
      edit("a", repo, name, 2);
      const lines = readFileSync(join(repo, name), "utf8").split("\n").slice(-3).join("\n");
      if (how !== "empties") writeFileSync(join(repo, "hand.txt"), `${lines}by hand\n`);
      const first = commit(repo);
      await sweep();
      if (how === "drops") git(repo, "rm", "-q", name);
      if (how === "renames") git(repo, "mv", name, "start.txt");
      if (how === "empties") git(repo, "checkout", "-q", "HEAD~1", "--", name);
      appendFileSync(join(repo, how === "empties" ? "hand.txt" : "a.txt"), `${lines}by hand\n`);
      const amended = commit(repo, "--amend", "--no-edit");
      await sweep();
      expect(credit()).toEqual({
        a: [how === "renames" ? `${amended} start.txt 2` : `${first} ${name} 2`],
      });
    },
  );

  it.each([
    ["has nothing of the old one", 0, true],
    ["has the lines of the old one too", 20, true],
    ["came with the same commit", 0, false],
  ])("moves the credit of a new file that an amend puts over another: it %s", async (_what, kept, isOlder) => {
    writeFileSync(join(repo, "app.txt"), Array.from({ length: 20 }, (_, n) => `by hand ${n}\n`).join(""));
    if (isOlder) commit(repo);
    if (kept > 0) cpSync(join(repo, "app.txt"), join(repo, "new.txt"));
    edit("a", repo, "new.txt", 40);
    commit(repo);
    await sweep();
    git(repo, "mv", "-f", "new.txt", "app.txt");
    const amended = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: [`${amended} app.txt 40`] });
  });

  it("moves the credit of two files that an amend gives each other's names", async () => {
    edit("a", repo, "one.txt", 10);
    edit("a", repo, "two.txt", 14);
    commit(repo);
    await sweep();
    git(repo, "mv", "one.txt", "x.txt");
    git(repo, "mv", "two.txt", "one.txt");
    git(repo, "mv", "x.txt", "two.txt");
    const amended = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: [`${amended} one.txt 14`, `${amended} two.txt 10`] });
  });

  describe.each([["with", true], ["without", false]])("when an amend mixes a file of a person with one of a session, %s a look between", (_how, looks) => {
    const byHand = (count: number): string => Array.from({ length: count }, (_, n) => `by hand ${n}\n`).join("");
    const amend = async (): Promise<string> => {
      if (looks) await sweep();
      const amended = commit(repo, "--amend", "--no-edit");
      await sweep();
      return amended;
    };
    const setUp = async (person: string): Promise<string> => {
      writeFileSync(join(repo, "one.txt"), person);
      const made = commit(repo);
      if (looks) await sweep();
      return made;
    };

    it("gives nobody the file that has both", async () => {
      edit("a", repo, "two.txt", 4);
      const person = byHand(30);
      await setUp(person);
      writeFileSync(join(repo, "both.txt"), person + readFileSync(join(repo, "two.txt"), "utf8"));
      git(repo, "rm", "-q", "one.txt", "two.txt");
      const amended = await amend();
      expect((credit().a ?? []).filter((each) => each.startsWith(amended))).toEqual([]);
    });

    it("gives the session nothing for a line that both have", async () => {
      edit("a", repo, "two.txt", 1);
      await setUp(readFileSync(join(repo, "two.txt"), "utf8") + byHand(30));
      git(repo, "mv", "one.txt", "new.txt");
      appendFileSync(join(repo, "new.txt"), "by hand, later\n");
      git(repo, "rm", "-q", "two.txt");
      const amended = await amend();
      expect((credit().a ?? []).filter((each) => each.startsWith(amended))).toEqual([]);
    });

    it("gives the session its own when they change names", async () => {
      edit("a", repo, "two.txt", 10);
      await setUp(byHand(18));
      git(repo, "mv", "one.txt", "x.txt");
      git(repo, "mv", "two.txt", "one.txt");
      git(repo, "mv", "x.txt", "two.txt");
      const amended = await amend();
      expect(credit()).toEqual({ a: [`${amended} one.txt 10`] });
    });
  });

  it("gives nobody what a person puts over a file of a session, also in the amend after", async () => {
    edit("a", repo, "one.txt", 13);
    const head = readFileSync(join(repo, "one.txt"), "utf8").split("\n")[0]!;
    const byHand = Array.from({ length: 19 }, (_, n) => `by hand ${n}`);
    writeFileSync(join(repo, "two.txt"), [head, ...byHand, ""].join("\n"));
    commit(repo);
    await sweep();
    writeFileSync(join(repo, "two.txt"), [head, ...byHand.slice(0, 15), ""].join("\n"));
    git(repo, "add", "-A");
    git(repo, "mv", "-f", "two.txt", "one.txt");
    commit(repo, "--amend", "--no-edit");
    await sweep();
    for (const name of ["more.txt", "last.txt"]) {
      edit("a", repo, name, 1);
      commit(repo, "--amend", "--no-edit");
    }
    await sweep();
    const amended = git(repo, "rev-parse", "HEAD");
    const own = (credit().a ?? []).filter((each) => each.startsWith(amended));
    expect(own).toEqual([`${amended} last.txt 1`, `${amended} more.txt 1`]);
  });

  it("gives nobody the file of a person for a small one with some of its lines two amends ago", async () => {
    const lines = Array.from({ length: 25 }, (_, n) => `by hand ${n}\n`);
    writeFileSync(join(repo, "one.txt"), lines.slice(0, 2).join(""));
    edit("a", repo, "one.txt", 1);
    writeFileSync(join(repo, "gone.txt"), Array.from({ length: 17 }, (_, n) => `also by hand ${n}\n`).join(""));
    commit(repo);
    git(repo, "mv", "-f", "gone.txt", "one.txt");
    writeFileSync(join(repo, "two.txt"), lines.join(""));
    commit(repo, "--amend", "--no-edit");
    await sweep();
    git(repo, "mv", "one.txt", "new.txt");
    edit("a", repo, "more.txt", 1);
    commit(repo, "--amend", "--no-edit");
    git(repo, "rm", "-q", "more.txt");
    const amended = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect((credit().a ?? []).filter((each) => each.startsWith(amended))).toEqual([]);
  });

  it("moves the credit of two files that an amend joins and shortens", async () => {
    edit("a", repo, "one.txt", 14);
    edit("a", repo, "two.txt", 21);
    commit(repo);
    await sweep();
    const lines = ["two.txt", "one.txt"].map((name) => readFileSync(join(repo, name), "utf8").split("\n").slice(0, -4));
    writeFileSync(join(repo, "both.txt"), `${lines.flat().join("\n")}\n`);
    git(repo, "rm", "-q", "one.txt", "two.txt");
    const amended = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: [`${amended} both.txt 29`] });
  });

  describe("when an amend mixes files that have the same lines or many others beside them", () => {
    const byHand = (count: number, what = "by hand"): string =>
      Array.from({ length: count }, (_, n) => `${what} ${n}\n`).join("");
    const read = (name: string): string => readFileSync(join(repo, name), "utf8");
    const write = (name: string, text: string): void => writeFileSync(join(repo, name), text);
    const of = (sha: string): string[] => (credit().a ?? []).filter((each) => each.startsWith(sha));
    const amend = async (): Promise<string> => {
      const amended = commit(repo, "--amend", "--no-edit");
      await sweep();
      return amended;
    };

    it("gives nobody a file that was put over another and has more from a person since", async () => {
      write("one.txt", byHand(10));
      edit("a", repo, "two.txt", 10);
      commit(repo);
      git(repo, "mv", "-f", "two.txt", "one.txt");
      appendFileSync(join(repo, "one.txt"), byHand(9, "later by hand"));
      expect(of(await amend())).toEqual([]);
    });

    it("gives nobody two files in one that have lines in common", async () => {
      session("b", repo);
      edit("b", repo, "one.txt", 10);
      write("two.txt", read("one.txt"));
      edit("a", repo, "two.txt", 5);
      commit(repo);
      write("both.txt", read("one.txt") + read("two.txt"));
      git(repo, "rm", "-q", "one.txt", "two.txt");
      expect(of(await amend())).toEqual([]);
    });

    it("moves the credit of a file that keeps its name, without a small one with the same lines", async () => {
      write("one.txt", byHand(5));
      write("two.txt", byHand(5));
      edit("a", repo, "two.txt", 5);
      commit(repo);
      git(repo, "rm", "-q", "one.txt");
      write("two.txt", read("two.txt").replaceAll(/line [01]$/gm, "changed"));
      const amended = await amend();
      expect(of(amended)).toEqual([`${amended} two.txt 10`]);
    });

    it("moves the credit of one file in a folder of 120 that an amend renames", async () => {
      mkdirSync(join(repo, "src"));
      for (let n = 0; n < 120; n += 1) write(`src/${n}.txt`, `import old\n${byHand(4, `file ${n}`)}`);
      write("src/z.txt", "import old\n");
      edit("a", repo, "src/z.txt", 19);
      commit(repo);
      await sweep();
      git(repo, "mv", "src", "lib");
      for (const name of readdirSync(join(repo, "lib"))) write(`lib/${name}`, read(`lib/${name}`).replace("old", "new"));
      const amended = await amend();
      expect(of(amended)).toEqual([`${amended} lib/z.txt 20`]);
    });

    it("gives nobody a file that has one of a person, also when that is dropped later", async () => {
      write("one.txt", byHand(16));
      edit("a", repo, "two.txt", 10);
      commit(repo);
      await sweep();
      write("both.txt", read("two.txt") + read("one.txt"));
      git(repo, "rm", "-q", "two.txt");
      await amend();
      git(repo, "rm", "-q", "one.txt");
      expect(of(await amend())).toEqual([]);
    });

    it("gives nobody two files in one when the lines that only one had are changed", async () => {
      session("b", repo);
      write("one.txt", byHand(6, "import"));
      write("two.txt", byHand(6, "import"));
      edit("b", repo, "one.txt", 5);
      edit("a", repo, "two.txt", 10);
      commit(repo);
      await sweep();
      write("both.txt", read("two.txt") + read("one.txt").replaceAll(/^b /gm, "  b "));
      git(repo, "rm", "-q", "one.txt", "two.txt");
      expect(of(await amend())).toEqual([]);
    });

    it("gives nobody a new file of a person under the name of one that was dropped", async () => {
      edit("a", repo, "one.txt", 11);
      commit(repo);
      write("two.txt", byHand(15));
      edit("a", repo, "three.txt", 7);
      commit(repo);
      write("four.txt", read("one.txt") + read("three.txt"));
      git(repo, "rm", "-q", "three.txt");
      write("one.txt", byHand(3, "anew by hand"));
      commit(repo, "--amend", "--no-edit");
      write("five.txt", "by hand\n");
      commit(repo, "--amend", "--no-edit");
      write("three.txt", byHand(9, "later by hand"));
      expect(of(await amend())).toEqual([]);
    });

    it("moves the credit of three files of one session that are one of them now", async () => {
      for (const [index, name] of ["one.txt", "two.txt", "three.txt"].entries()) edit("a", repo, name, 6 + index);
      commit(repo);
      write("one.txt", read("two.txt") + read("three.txt"));
      git(repo, "rm", "-q", "two.txt", "three.txt");
      const amended = await amend();
      expect(of(amended)).toEqual([`${amended} one.txt 15`]);
    });

    it("moves the credit of a file through two amends that put it over others and one that does nothing", async () => {
      session("b", repo);
      write("one.txt", byHand(5));
      commit(repo);
      edit("a", repo, "two.txt", 13);
      edit("b", repo, "three.txt", 13);
      commit(repo);
      for (const name of ["three.txt", "two.txt"]) {
        git(repo, "mv", "-f", name, "one.txt");
        commit(repo, "--amend", "--no-edit");
      }
      const amended = await amend();
      expect(credit()).toEqual({ a: [`${amended} one.txt 13`] });
    });

    it("credits an added file, and the next commit, when its amend is undone and made again", async () => {
      edit("a", repo, "two.txt", 20);
      const first = commit(repo);
      edit("a", repo, "one.txt", 10);
      commit(repo, "--amend", "--no-edit");
      git(repo, "reset", "-q", "--soft", first);
      const amended = commit(repo, "--amend", "-m", "reworded");
      edit("a", repo, "three.txt", 5);
      const next = commit(repo);
      await sweep();
      expect(credit()).toEqual({
        a: [`${amended} one.txt 10`, `${amended} two.txt 20`, `${next} three.txt 5`].sort(),
      });
    });

    it("gives two sessions their own back when the amend that joined their files is undone", async () => {
      session("b", repo);
      edit("b", repo, "one.txt", 6);
      edit("a", repo, "two.txt", 16);
      const first = commit(repo);
      write("one.txt", read("two.txt") + read("one.txt"));
      git(repo, "rm", "-q", "two.txt");
      commit(repo, "--amend", "--no-edit");
      git(repo, "reset", "-q", "--hard", first);
      write("three.txt", "by hand\n");
      const amended = await amend();
      expect(credit()).toEqual({ a: [`${amended} two.txt 16`], b: [`${amended} one.txt 6`] });
    });

    it("leaves the credit with the first of two files that changed names and share some lines", async () => {
      const shared = byHand(3, "import");
      write("one.txt", byHand(3) + shared);
      edit("a", repo, "two.txt", 16);
      write("two.txt", read("two.txt") + shared);
      commit(repo);
      git(repo, "mv", "one.txt", "x.txt");
      git(repo, "mv", "two.txt", "one.txt");
      git(repo, "mv", "x.txt", "two.txt");
      expect(of(await amend()).filter((line) => line.includes("two.txt"))).toEqual([]);
    });

    it("gives a squash the credit of an amend when another branch still has the commit before it", async () => {
      git(repo, "checkout", "-q", "-b", "first");
      edit("a", repo, "one.txt", 6);
      const before = commit(repo);
      await sweep();
      git(repo, "checkout", "-q", "-b", "second");
      edit("a", repo, "two.txt", 7);
      const second = commit(repo);
      await sweep();
      git(repo, "checkout", "-q", "first");
      edit("a", repo, "one.txt", 11);
      await amend();
      git(repo, "checkout", "-q", "main");
      git(repo, "merge", "-q", "--squash", "first");
      git(repo, "branch", "-q", "-D", "first");
      const squash = commit(repo);
      await sweep();
      git(repo, "checkout", "-q", "second");
      git(repo, "rebase", "-q", "--onto", "main", before);
      await sweep();
      const landed = credit().a!.filter((line) => !line.startsWith(before) && !line.startsWith(second));
      expect(landed).toContain(`${squash} one.txt 17`);
    });

    it.each([
      ["--soft", "b"],
      ["--hard", "a"],
    ])("credits after reset %s of an amend that another made who has lines of it then", async (how, whose) => {
      session("b", repo);
      edit("a", repo, "one.txt", 3);
      const first = commit(repo);
      edit("b", repo, "one.txt", 30);
      commit(repo, "--amend", "--no-edit");
      git(repo, "reset", "-q", how, first);
      const amended = commit(repo, "--amend", "-m", "reworded");
      await sweep();
      expect(credit()).toEqual({ [whose]: [`${amended} one.txt ${whose === "b" ? 33 : 3}`] });
    });

    it("gives nobody a file of a person in the first commit there is after an undone move over it", async () => {
      write("one.txt", byHand(20));
      edit("a", repo, "two.txt", 30);
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "--amend", "--no-edit", "--reset-author");
      const first = git(repo, "rev-parse", "HEAD");
      git(repo, "mv", "-f", "two.txt", "one.txt");
      commit(repo, "--amend", "--no-edit");
      git(repo, "reset", "-q", "--hard", first);
      const amended = commit(repo, "--amend", "-m", "reworded");
      await sweep();
      expect(of(amended)).toEqual([`${amended} two.txt 30`]);
    });

    it.each([false, true])("gives a file back that the second of two undone amends had renamed (%s)", async (looks) => {
      edit("a", repo, "one.txt", 10);
      const first = commit(repo);
      if (looks) await sweep();
      commit(repo, "--amend", "-m", "one");
      git(repo, "mv", "one.txt", "two.txt");
      commit(repo, "--amend", "-m", "two");
      git(repo, "reset", "-q", "--hard", first);
      edit("a", repo, "three.txt", 6);
      const amended = commit(repo, "--amend", "--no-edit");
      await sweep();
      expect(credit()).toEqual({ a: [`${amended} one.txt 10`, `${amended} three.txt 6`] });
    });

    it.each([
      ["with", "main", "keep"],
      ["without", "keep", "main"],
    ])("moves the credit of a commit amended on two branches to the one %s a rename when that is left", async (_how, stays, goes) => {
      edit("a", repo, "one.txt", 10);
      commit(repo);
      git(repo, "branch", "-q", "keep");
      git(repo, "mv", "one.txt", "two.txt");
      const main = commit(repo, "--amend", "--no-edit");
      git(repo, "checkout", "-q", "keep");
      const keep = commit(repo, "--amend", "-m", "other");
      git(repo, "checkout", "-q", stays);
      await sweep();
      expect(credit().a).toHaveLength(1);
      git(repo, "branch", "-q", "-D", goes);
      await sweep();
      expect(credit()).toEqual({ a: [stays === "main" ? `${main} two.txt 10` : `${keep} one.txt 10`] });
    });

    it.each([false, true])("credits what a session adds after a soft reset of its amend (another file: %s)", async (isMore) => {
      edit("a", repo, "one.txt", 5);
      if (isMore) edit("a", repo, "two.txt", 3);
      const first = commit(repo);
      commit(repo, "--amend", "-m", "two");
      git(repo, "reset", "-q", "--soft", first);
      edit("a", repo, "one.txt", 2);
      const amended = commit(repo, "--amend", "--no-edit");
      await sweep();
      expect(credit()).toEqual({ a: [`${amended} one.txt 7`, ...(isMore ? [`${amended} two.txt 3`] : [])] });
    });

    it.each(["codex", "claude-code"] as const)("gives nobody what a session of %s adds to after a soft reset of the amend of another", async (agent) => {
      session("b", repo, agent);
      edit("a", repo, "one.txt", 5);
      const first = commit(repo);
      commit(repo, "--amend", "-m", "two");
      git(repo, "reset", "-q", "--soft", first);
      edit("b", repo, "one.txt", 2);
      commit(repo, "--amend", "--no-edit");
      await sweep();
      expect(credit()).toEqual({});
    });

    it("gives nobody what a person wrote and a session adds to after a soft reset of an amend", async () => {
      write("one.txt", byHand(5));
      const first = commit(repo);
      commit(repo, "--amend", "-m", "two");
      git(repo, "reset", "-q", "--soft", first);
      edit("a", repo, "one.txt", 2);
      commit(repo, "--amend", "--no-edit");
      await sweep();
      expect(credit()).toEqual({});
    });

    describe("while a branch keeps the first commit", () => {
      const start = async (): Promise<string> => {
        const first = commit(repo);
        await sweep();
        git(repo, "branch", "-q", "keep");
        return first;
      };

      it("gives a session no lines of another whose file an amend appended to its own", async () => {
        edit("a", repo, "one.txt", 12);
        session("b", repo, "codex");
        edit("b", repo, "two.txt", 9);
        const first = await start();
        edit("a", repo, "one.txt", 8);
        await amend();
        write("one.txt", read("one.txt") + read("two.txt"));
        git(repo, "rm", "-q", "two.txt");
        const amended = await amend();
        expect(credit().b).toEqual([`${first} two.txt 9`]);
        expect(credit().a).toEqual([`${first} one.txt 12`, `${amended} one.txt 8`].sort());
      });

      it("counts the lines once that an amend moved to the name of another file", async () => {
        edit("a", repo, "one.txt", 12);
        edit("a", repo, "two.txt", 3);
        const first = await start();
        edit("a", repo, "one.txt", 8);
        await amend();
        git(repo, "mv", "-f", "one.txt", "two.txt");
        const amended = await amend();
        expect(of(amended).join()).not.toMatch(/ (12|20)$/);
        expect(credit().a).toContain(`${first} one.txt 12`);
      });

      it("gives nobody what a person adds after the amend of a session was undone", async () => {
        edit("a", repo, "one.txt", 12);
        const first = await start();
        edit("a", repo, "one.txt", 3);
        await amend();
        git(repo, "reset", "-q", "--hard", first);
        appendFileSync(join(repo, "one.txt"), byHand(5));
        const amended = await amend();
        expect(of(amended)).toEqual([]);
      });
    });

    it("counts the lines of a commit once that two branches have amended before a look", async () => {
      edit("a", repo, "one.txt", 10);
      const first = commit(repo);
      write("two.txt", "by hand\n");
      commit(repo, "--amend", "--no-edit");
      git(repo, "branch", "-q", "keep");
      git(repo, "reset", "-q", "--hard", first);
      write("three.txt", "by hand\n");
      await amend();
      expect(credit().a).toHaveLength(1);
    });

    it.each([1, 2])("gives nobody a file of a person that %s file(s) were put over by an amend undone since", async (files) => {
      const names = ["two.txt", "three.txt"].slice(0, files);
      write("one.txt", byHand(9));
      for (const name of names) edit("a", repo, name, 10);
      const first = commit(repo);
      await sweep();
      write("one.txt", names.map(read).join(""));
      git(repo, "rm", "-q", ...names);
      await amend();
      git(repo, "reset", "-q", "--hard", first);
      commit(repo, "--amend", "-m", "reworded");
      await sweep();
      const amended = git(repo, "rev-parse", "HEAD").trim();
      expect(of(amended).filter((line) => line.includes("one.txt"))).toEqual([]);
    });

    it("gives a session its own back when an amend changed names and is undone after a look", async () => {
      edit("a", repo, "one.txt", 8);
      write("two.txt", byHand(7));
      const first = commit(repo);
      await sweep();
      git(repo, "mv", "one.txt", "x.txt");
      git(repo, "mv", "two.txt", "one.txt");
      git(repo, "mv", "x.txt", "two.txt");
      commit(repo, "--amend", "--no-edit");
      await sweep();
      git(repo, "reset", "-q", "--hard", first);
      await sweep();
      expect(credit()).toEqual({ a: [`${first} one.txt 8`] });
    });

    it("leaves the credit with a renamed file when a copy of it gets the old name", async () => {
      edit("a", repo, "one.txt", 10);
      commit(repo);
      git(repo, "mv", "one.txt", "two.txt");
      commit(repo, "--amend", "--no-edit");
      write("one.txt", read("two.txt") + byHand(8));
      const amended = await amend();
      expect(of(amended)).toEqual([`${amended} two.txt 10`]);
    });

    it.each([true, false])("moves the credit back from an undone amend that changed each line (looks: %s)", async (looks) => {
      edit("a", repo, "one.txt", 10);
      const first = commit(repo);
      if (looks) await sweep();
      write("one.txt", read("one.txt").replaceAll("line", "value"));
      commit(repo, "--amend", "--no-edit");
      if (looks) await sweep();
      git(repo, "reset", "-q", "--hard", first);
      if (looks) await sweep();
      write("two.txt", "by hand\n");
      const amended = await amend();
      expect(of(amended)).toEqual([`${amended} one.txt 10`]);
    });
  });

  it("moves the credit of a file through three amends, of which the first put it over another", async () => {
    edit("a", repo, "one.txt", 24);
    edit("a", repo, "two.txt", 5);
    commit(repo);
    git(repo, "mv", "-f", "one.txt", "two.txt");
    commit(repo, "--amend", "--no-edit");
    await sweep();
    edit("a", repo, "more.txt", 1);
    commit(repo, "--amend", "--no-edit");
    await sweep();
    writeFileSync(join(repo, "two.txt"), readFileSync(join(repo, "two.txt"), "utf8").split("\n").slice(0, 20).join("\n") + "\n");
    const amended = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit().a?.filter((each) => each.startsWith(amended))).toEqual([`${amended} more.txt 1`, `${amended} two.txt 20`]);
  });

  it("moves the credit of a renamed file when the amend drops one that had one of its lines", async () => {
    session("b", repo);
    edit("b", repo, "two.txt", 1);
    writeFileSync(join(repo, "one.txt"), readFileSync(join(repo, "two.txt")));
    edit("a", repo, "one.txt", 20);
    commit(repo);
    await sweep();
    git(repo, "mv", "one.txt", "new.txt");
    edit("a", repo, "new.txt", 2);
    git(repo, "rm", "-q", "two.txt");
    const amended = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit().a).toEqual([`${amended} new.txt 23`]);
  });

  it.each([
    ["a person", {}],
    ["another session", { b: "two.txt 20" }],
  ])("gives nobody the file of %s for what an undone amend had put over it", async (_who, others) => {
    session("b", repo);
    edit("a", repo, "one.txt", 12);
    if ("b" in others) edit("b", repo, "two.txt", 20);
    else writeFileSync(join(repo, "two.txt"), Array.from({ length: 20 }, (_, n) => `by hand ${n}\n`).join(""));
    const first = commit(repo);
    await sweep();
    git(repo, "mv", "-f", "one.txt", "two.txt");
    commit(repo, "--amend", "--no-edit");
    git(repo, "reset", "-q", "--hard", first);
    await sweep();
    edit("a", repo, "more.txt", 1);
    const amended = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({
      a: [`${amended} more.txt 1`, `${amended} one.txt 12`],
      ...("b" in others ? { b: [`${amended} ${others.b}`] } : {}),
    });
  });

  describe.each(["codex", "claude-code"])("when an amend mixes the files of two sessions, the second of %s", (agent) => {
    beforeEach(async () => {
      session("b", repo, agent);
      edit("a", repo, "one.txt", 10);
      edit("b", repo, "two.txt", 18);
      commit(repo);
      await sweep();
    });
    const amend = async (): Promise<string> => {
      const amended = commit(repo, "--amend", "--no-edit");
      await sweep();
      return amended;
    };

    it("gives nobody the file that has both", async () => {
      const both = ["one.txt", "two.txt"].map((name) => readFileSync(join(repo, name), "utf8"));
      writeFileSync(join(repo, "both.txt"), both.join(""));
      git(repo, "rm", "-q", "one.txt", "two.txt");
      await amend();
      expect(credit()).toEqual({});
    });

    it("gives a file that was put over the other to its own session", async () => {
      git(repo, "mv", "-f", "one.txt", "two.txt");
      const amended = await amend();
      expect(credit()).toEqual({ a: [`${amended} two.txt 10`] });
    });

    it("gives each its own when they change names", async () => {
      git(repo, "mv", "one.txt", "x.txt");
      git(repo, "mv", "two.txt", "one.txt");
      git(repo, "mv", "x.txt", "two.txt");
      const amended = await amend();
      expect(credit()).toEqual({ a: [`${amended} two.txt 10`], b: [`${amended} one.txt 18`] });
    });

    it("gives each its own when they change names and the next amend undoes it", async () => {
      const swap = (): string => {
        git(repo, "mv", "one.txt", "x.txt");
        git(repo, "mv", "two.txt", "one.txt");
        git(repo, "mv", "x.txt", "two.txt");
        return commit(repo, "--amend", "--no-edit");
      };
      swap();
      const amended = swap();
      await sweep();
      expect(credit()).toEqual({ a: [`${amended} one.txt 10`], b: [`${amended} two.txt 18`] });
    });

    it("gives each its own when they change names and one goes on in its file", async () => {
      git(repo, "mv", "one.txt", "x.txt");
      git(repo, "mv", "two.txt", "one.txt");
      git(repo, "mv", "x.txt", "two.txt");
      edit("b", repo, "one.txt", 4);
      const amended = await amend();
      expect(credit()).toEqual({ a: [`${amended} two.txt 10`], b: [`${amended} one.txt 22`] });
    });

    it("gives each its own when one takes the name of the other", async () => {
      git(repo, "mv", "one.txt", "new.txt");
      git(repo, "mv", "two.txt", "one.txt");
      const amended = await amend();
      expect(credit()).toEqual({ a: [`${amended} new.txt 10`], b: [`${amended} one.txt 18`] });
    });
  });

  it.each([
    ["by hand", () => {}, {}],
    ["by the same session", () => edit("a", repo, "server.txt", 3), { a: "server.txt 41" }],
  ])("gives a dropped file of one line not the new one of an amend that has the line, %s", async (_who, more, own) => {
    edit("a", repo, "setup.txt", 1);
    const first = commit(repo);
    await sweep();
    const line = readFileSync(join(repo, "setup.txt"), "utf8");
    git(repo, "rm", "-q", "setup.txt");
    writeFileSync(join(repo, "server.txt"), line + Array.from({ length: "a" in own ? 37 : 40 }, (_, n) => `by hand ${n}\n`).join(""));
    more();
    const amended = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: ["a" in own ? `${amended} ${own.a}` : `${first} setup.txt 1`] });
  });

  it.each([
    ["drops", 60, 60],
    ["moves", 60, 60],
    ["moves and changes", 140, 250],
  ])("asks git for few files when an amend %s a folder", async (how, files, most) => {
    mkdirSync(join(repo, "out"));
    const text = (n: number): string => `by hand ${n}\n`.repeat(9);
    for (let n = 0; n < files; n += 1) writeFileSync(join(repo, "out", `${n}.txt`), text(n));
    for (let n = 0; n < 20; n += 1) edit("a", repo, `a${n}.txt`, 1);
    commit(repo);
    if (how === "drops") git(repo, "rm", "-q", "-r", "out");
    else git(repo, "mv", "out", "lib");
    if (how === "moves and changes") {
      for (let n = 0; n < files; n += 1) appendFileSync(join(repo, "lib", `${n}.txt`), "more\n");
    }
    const amended = commit(repo, "--amend", "--no-edit");
    const calls = join(root, "calls");
    standInForGit(root, `echo x >> '${calls}'\nreal_git "$@"`);
    await sweep();
    restoreGit();
    expect(credit().a).toHaveLength(20);
    expect(credit().a!.every((line) => line.startsWith(amended))).toBe(true);
    expect(readFileSync(calls, "utf8").length / 2).toBeLessThan(most);
  });

  it.each([false, true])(
    "moves the credit when an amend renames the file again (another file is amended: %s)",
    async (withOther) => {
      edit("a", repo, "a.txt", 10);
      commit(repo);
      await sweep();
      git(repo, "mv", "a.txt", "b.txt");
      edit("a", repo, "b.txt", 3);
      if (withOther) edit("a", repo, "x.txt", 2);
      commit(repo);
      await sweep();
      git(repo, "mv", "b.txt", "c.txt");
      writeFileSync(join(repo, "before-c.txt"), "by hand 1\nby hand 2\n");
      const amended = commit(repo, "--amend", "--no-edit");
      await sweep();
      expect(credit().a!.filter((line) => line.startsWith(amended))).toEqual([
        `${amended} c.txt 3`,
        ...(withOther ? [`${amended} x.txt 2`] : []),
      ]);
      expect(credit().a!.filter((line) => line.includes("b.txt"))).toEqual([]);
    },
  );

  it("credits nobody with a file amended by another session while a branch has the old one", async () => {
    session("b", repo, "codex");
    edit("a", repo, "a.txt", 10);
    const old = commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "-b", "side");
    edit("b", repo, "a.txt", 12);
    edit("b", repo, "b.txt", 2);
    const amended = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: [`${old} a.txt 10`], b: [`${amended} b.txt 2`] });
  });

  it.each(["the one that made it", "the other"])(
    "moves the credit to a squash that was pulled into another clone, seen first in %s",
    async (first) => {
      git(root, "clone", "-q", repo, "clone");
      const clone = join(root, "clone");
      git(clone, "config", "user.email", "t@t.t");
      git(clone, "config", "user.name", "t");
      for (const folder of first === "the other" ? [clone, repo] : [repo, clone]) session("a", folder);
      await sweep();
      git(clone, "checkout", "-q", "-b", "side");
      edit("a", clone, "a.txt", 4);
      commit(clone);
      edit("a", clone, "a.txt", 3);
      commit(clone);
      await sweep();
      git(clone, "checkout", "-q", "main");
      git(clone, "merge", "-q", "--squash", "side");
      const squash = commit(clone);
      git(repo, "pull", "-q", clone, "main");
      git(clone, "branch", "-q", "-D", "side");
      await sweep();
      expect(credit()).toEqual({ a: [`${squash} a.txt 7`] });
    },
  );

  it.each([
    [2, "moves"],
    [3, "leaves"],
  ])("with 4 old lines of which %i are thrown away for as many new ones it %s the credit", async (thrown, what) => {
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "b.txt", 4);
    const old = commit(repo);
    await sweep();
    const lines = readFileSync(join(repo, "b.txt"), "utf8").split("\n");
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "b.txt"), `${lines.slice(thrown, 4).join("\n")}\n`);
    const next = commit(repo);
    git(repo, "branch", "-q", "-D", "side");
    await sweep();
    expect(credit()).toEqual({ a: [what === "moves" ? `${next} b.txt 2` : `${old} b.txt 4`] });
  });

  it("follows a rebase that was given up for a branch of its own, and an amend there", async () => {
    git(repo, "checkout", "-q", "-b", "old");
    edit("a", repo, "a.txt", 4);
    const one = commit(repo);
    edit("a", repo, "b.txt", 3);
    const two = commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "b.txt"), "by hand\n");
    commit(repo);
    git(repo, "checkout", "-q", "old");
    expect(() => git(repo, "rebase", "-q", "main")).toThrow();
    await sweep();
    git(repo, "checkout", "-q", "-f", "-b", "mine");
    git(repo, "rebase", "--quit");
    edit("a", repo, "a.txt", 2);
    git(repo, "commit", "-q", "-a", "--amend", "--no-edit");
    const amended = git(repo, "rev-parse", "HEAD");
    await sweep();
    expect(credit()).toEqual({ a: [`${one} a.txt 4`, `${amended} a.txt 2`, `${two} b.txt 3`].sort() });
    // The second commit was given up with its branch. No other has its lines, so they stay there.
    git(repo, "branch", "-q", "-D", "old");
    await sweep();
    expect(credit()).toEqual({ a: [`${amended} a.txt 6`, `${two} b.txt 3`].sort() });
    const later = new Date(START + 5 * DAY).toISOString();
    const [{ event }] = (await sweepAttributedSurvival(later)) as [SweptLineSurvival];
    expect(event).toMatchObject({ fate: "retained", linesAuthored: 6, linesSurviving: 6 });
  });

  it("moves the credit of two commits to the one they are squashed into", async () => {
    session("b", repo, "codex");
    edit("a", repo, "a.txt", 3);
    commit(repo);
    edit("b", repo, "b.txt", 2);
    commit(repo);
    await sweep();
    git(repo, "reset", "-q", "--soft", "HEAD~2");
    const squashed = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${squashed} a.txt 3`], b: [`${squashed} b.txt 2`] });
  });

  it("credits the last of several sessions with a file whose commits are squashed", async () => {
    session("b", repo);
    edit("a", repo, "a.txt", 3);
    commit(repo);
    edit("b", repo, "a.txt", 2);
    commit(repo);
    await sweep();
    git(repo, "reset", "-q", "--soft", "HEAD~2");
    const squashed = commit(repo);
    await sweep();
    expect(credit()).toEqual({ b: [`${squashed} a.txt 5`] });
  });

  it("counts no line twice when a squash comes after the survival was reported", async () => {
    session("b", repo);
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    edit("b", repo, "a.txt", 2);
    const second = commit(repo);
    await sweep();
    git(repo, "reset", "-q", "--soft", "HEAD~2");
    minute += (4 * DAY) / MINUTE;
    commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`], b: [`${second} a.txt 2`] });
  });

  it("goes on after a file is amended that is named like something every object has", async () => {
    edit("a", repo, "constructor", 3);
    commit(repo);
    await sweep();
    const amended = commit(repo, "--amend", "-m", "better");
    await sweep();
    expect(errors).toEqual([]);
    expect(credit()).toEqual({ a: [`${amended} constructor 3`] });
  });

  it("does not charge what was thrown away for what a person writes next", async () => {
    edit("a", repo, "a.txt", 3);
    commit(repo);
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    appendFileSync(join(repo, "a.txt"), "by hand\n");
    commit(repo);
    await sweep();
    expect(credit()).toEqual({});
  });

  it("credits a branch that is merged after a newer commit to the same file was swept", async () => {
    git(repo, "checkout", "-q", "-b", "topic");
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    git(repo, "checkout", "-q", "main");
    edit("a", repo, "b.txt", 1);
    writeFileSync(join(repo, "a.txt"), `on top\n${readFileSync(join(repo, "a.txt"), "utf8")}`);
    const second = commit(repo);
    await sweep();
    git(repo, "merge", "-q", "--no-edit", "topic");
    await sweep();
    expect(credit().a).toEqual([`${first} a.txt 3`, `${second} b.txt 1`].sort());
    // And the merge is behind it, so there is nothing to walk again.
    vi.mocked(console.log).mockClear();
    await sweep();
    expect(vi.mocked(console.log).mock.calls.join()).not.toContain("attribution main");
  });

  it("moves the credit when the old branch is deleted long after the squash was swept", async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    commit(repo);
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    const squashed = commit(repo);
    await sweep();
    git(repo, "branch", "-q", "-D", "side");
    await sweep();
    expect(credit()).toEqual({ a: [`${squashed} a.txt 3`] });
  });

  it.each(["a", "b"])(
    "counts lines once when %s adds one to a squash whose branch is kept",
    async (last) => {
      session("a", repo);
      session("b", repo, "codex");
      git(repo, "checkout", "-q", "-b", "side");
      edit("a", repo, "a.txt", 20);
      const first = commit(repo);
      git(repo, "checkout", "-q", "main");
      git(repo, "merge", "-q", "--squash", "side");
      edit(last, repo, "a.txt", 1);
      const squashed = commit(repo);
      await sweep();
      expect(credit()).toEqual({
        a: [`${first} a.txt 20`, ...(last === "a" ? [`${squashed} a.txt 1`] : [])].sort(),
      });
      if (last === "b") return;
      git(repo, "branch", "-q", "-D", "side");
      await sweep();
      expect(credit()).toEqual({ a: [`${squashed} a.txt 21`] });
    },
  );

  it("credits what an amend adds to a commit that main has, when its branch is rebased onto that", async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    git(repo, "branch", "-q", "-f", "main");
    await sweep();
    edit("a", repo, "a.txt", 9);
    const lines = readFileSync(join(repo, "a.txt"), "utf8").trimEnd().split("\n");
    writeFileSync(join(repo, "a.txt"), `${[...lines.slice(4), ...lines.slice(0, 4)].join("\n")}\n`);
    commit(repo, "--amend", "--no-edit");
    git(repo, "rebase", "-q", "main");
    const next = git(repo, "rev-parse", "HEAD");
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`, `${next} a.txt 9`].sort() });
  });

  it("moves what an amend added to the squash of its branch while a backup has the old commit", async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    git(repo, "branch", "backup");
    await sweep();
    edit("a", repo, "a.txt", 9);
    commit(repo, "--amend", "--no-edit");
    await sweep();
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    const squashed = commit(repo);
    git(repo, "branch", "-q", "-D", "side");
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`, `${squashed} a.txt 9`].sort() });
  });

  describe("with a file that gets another name", () => {
    const by = (who: string, count: number): string => Array.from({ length: count }, (_, n) => `${who} ${n}\n`).join("");
    let old: string;

    beforeEach(() => {
      session("a", repo);
      mkdirSync(join(repo, "src"));
      writeFileSync(join(repo, "src", "old.txt"), by("old", 30));
      old = commit(repo);
      git(repo, "checkout", "-q", "-b", "side");
    });

    it.each(["before", "after"])("moves its credit to the squash of a branch that renames it %s the edit", async (when) => {
      const rename = async (): Promise<void> => {
        git(repo, "mv", "src/old.txt", "src/new.txt");
        commit(repo);
        await sweep();
      };
      if (when === "before") await rename();
      edit("a", repo, when === "before" ? "src/new.txt" : "src/old.txt", 4);
      commit(repo);
      await sweep();
      if (when === "after") await rename();
      git(repo, "checkout", "-q", "main");
      git(repo, "merge", "-q", "--squash", "side");
      const squashed = commit(repo);
      git(repo, "branch", "-q", "-D", "side");
      await sweep();
      expect(credit()).toEqual({ a: [`${squashed} src/new.txt 4`] });
    });

    it("follows a branch that is rebased onto one that renames the folder", async () => {
      edit("a", repo, "src/old.txt", 4);
      edit("a", repo, "src/own.txt", 9);
      commit(repo);
      await sweep();
      git(repo, "checkout", "-q", "main");
      git(repo, "mv", "src", "lib");
      commit(repo);
      await sweep();
      git(repo, "-c", "merge.directoryRenames=true", "rebase", "-q", "main", "side");
      const next = git(repo, "rev-parse", "HEAD");
      await sweep();
      expect(credit()).toEqual({ a: [`${next} lib/old.txt 4`, `${next} lib/own.txt 9`] });
    });

    it("gives nobody the lines of a person who renames it as an agent did that was thrown away", async () => {
      git(repo, "mv", "src/old.txt", "src/new.txt");
      edit("a", repo, "src/new.txt", 2);
      const thrown = commit(repo);
      await sweep();
      git(repo, "reset", "-q", "--hard", old);
      await sweep();
      git(repo, "mv", "src/old.txt", "src/new.txt");
      appendFileSync(join(repo, "src", "new.txt"), by("by hand", 9));
      commit(repo);
      await sweep();
      expect(credit()).toEqual({ a: [`${thrown} src/new.txt 2`] });
    });
  });

  it("moves the credit of a rebased branch whose old commits git has cleaned up", async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    commit(repo);
    edit("a", repo, "b.txt", 2);
    commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "c.txt"), "by hand\n");
    commit(repo);
    git(repo, "rebase", "-q", "main", "side");
    git(repo, "reflog", "expire", "--expire=now", "--all");
    git(repo, "gc", "-q", "--prune=now");
    await sweep();
    const [last, first] = git(repo, "rev-parse", "HEAD", "HEAD~1").split("\n");
    expect(credit()).toEqual({ a: [`${first} a.txt 3`, `${last} b.txt 2`].sort() });
  });

  it("asks again in the next sweep what a branch had when git refuses to say", async () => {
    session("a", repo);
    git(repo, "branch", "other");
    edit("a", repo, "a.txt", 3);
    const old = commit(repo);
    await sweep();
    edit("a", repo, "b.txt", 2);
    commit(repo, "--amend", "--no-edit");
    const amended = git(repo, "rev-parse", "HEAD");
    standInForGit(root, `case "$*" in *"log ${amended}..${old}"*|*"log "*"..${old}"*) exit 128;; esac\nreal_git "$@"`);
    await sweep();
    restoreGit();
    await sweep();
    expect(credit()).toEqual({ a: [`${amended} a.txt 3`, `${amended} b.txt 2`] });
  });

  it.each(["first", "second"])("credits a commit that the %s clone has pulled and thrown away", async (which) => {
    git(root, "clone", "-q", repo, "other");
    const other = join(root, "other");
    git(other, "config", "user.email", "t@t.t");
    git(other, "config", "user.name", "t");
    const [from, to] = which === "first" ? [other, repo] : [repo, other];
    session("a", other);
    session("a", repo);
    await sweep();
    edit("a", from, "a.txt", 3);
    const sha = commit(from);
    git(to, "pull", "-q", from, "main");
    commit(to, "--allow-empty", "-m", "on top");
    git(to, "reset", "-q", "--hard", "HEAD~2");
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
  });

  it("does not wait with the credit of a repository for a git that is slow in another", async () => {
    const [slow, quick] = [newRepo("slow"), newRepo("quick")];
    session("a", slow);
    session("b", quick, "codex");
    await sweep();
    edit("a", slow, "a.txt", 3);
    const slowly = commit(slow);
    edit("b", quick, "a.txt", 2);
    const quickly = commit(quick);
    const go = join(root, "go");
    standInForGit(
      root,
      `case "$PWD $*" in *slow*" log "*numstat*) until [ -e '${go}' ]; do sleep 0.02; done;; esac\nreal_git "$@"`,
    );
    const later: Promise<void>[] = [];
    const options = { later: (credit: Promise<void>) => void later.push(credit) };
    sweeper = new RepoSweep({ readRepoMs: 1_000 });
    const over = sweeper.credit(null, options).then(() => "over");
    expect(await Promise.race([over, delay(5_000, "waits")])).toBe("over");
    expect(credit()).toEqual({ b: [`${quickly} a.txt 2`] });
    // What lands there now is not in what git was asked for.
    edit("a", slow, "b.txt", 1);
    const last = commit(slow);
    await sweeper.credit(null, options);
    expect(later).toHaveLength(1);
    writeFileSync(go, "");
    await later[0];
    expect(credit()).toEqual({
      a: [`${slowly} a.txt 3`, `${last} b.txt 1`].sort(),
      b: [`${quickly} a.txt 2`],
    });
  });

  it("counts lines once when another repository is joined to one before git has answered for it", async () => {
    const [slow, joins] = [newRepo("slow"), newRepo("joins")];
    session("a", joins);
    session("b", slow, "codex");
    await sweep();
    edit("a", joins, "one.txt", 3);
    commit(joins);
    await sweep();
    edit("b", slow, "two.txt", 2);
    const slowly = commit(slow);
    const go = join(root, "go");
    standInForGit(
      root,
      `case "$PWD $*" in *slow*" log "*numstat*) until [ -e '${go}' ]; do sleep 0.02; done;; esac\nreal_git "$@"`,
    );
    const later: Promise<void>[] = [];
    const options = { later: (credit: Promise<void>) => void later.push(credit) };
    sweeper = new RepoSweep({ readRepoMs: 1_000 });
    await sweeper.credit(null, options);
    // The other one goes on with this history, and has its id with the next session.
    git(joins, "fetch", "-q", slow, "main");
    git(joins, "rebase", "-q", "--onto", "FETCH_HEAD", "main~1", "main");
    const moved = git(joins, "rev-parse", "HEAD").trim();
    session("c", joins, "codex");
    await sweeper.credit(null, options);
    writeFileSync(go, "");
    for (const credit of later) await credit;
    expect(credit()).toEqual({ a: [`${moved} one.txt 3`], b: [`${slowly} two.txt 2`] });
  });

  it("counts how long a repository waits for a git that is slow to say nothing", async () => {
    const slow = newRepo("slow");
    session("a", slow);
    await sweep();
    edit("a", slow, "a.txt", 3);
    commit(slow);
    const go = join(root, "go");
    // As one that is ended after its time.
    const silent = `until [ -e '${go}' ]; do sleep 0.02; done; kill -9 $$`;
    standInForGit(root, `case "$PWD $*" in *slow*" log "*numstat*) ${silent};; esac\nreal_git "$@"`);
    const later: Promise<void>[] = [];
    sweeper = new RepoSweep({ readRepoMs: 1_000 });
    await sweeper.credit(null, { later: (credit) => void later.push(credit) });
    expect(later).toHaveLength(1);
    // Another repository is looked at meanwhile, and saves the state.
    byHand(repo, "b.txt", "by hand");
    commit(repo);
    await sweeper.credit(null);
    writeFileSync(go, "");
    await later[0];
    expect(Object.values(loadWatchState().waits ?? {})).toMatchObject([{ sweeps: 1 }]);
  });

  it("asks git at most three things at once when it is slow in many repositories", async () => {
    const repos = ["slow1", "slow2", "slow3", "slow4", "slow5"].map(newRepo);
    for (const slow of repos) session("a", slow);
    await sweep();
    for (const slow of repos) {
      edit("a", slow, "a.txt", 1);
      commit(slow);
    }
    const busy = join(root, "busy");
    mkdirSync(busy);
    const count = `touch '${busy}'/$$; ls '${busy}' | wc -l >> '${root}/counts'; sleep 1; rm '${busy}'/$$`;
    standInForGit(root, `case "$PWD $*" in *slow*" log "*numstat*) ${count};; esac\nreal_git "$@"`);
    const later: Promise<void>[] = [];
    sweeper = new RepoSweep({ readRepoMs: 50 });
    await sweeper.credit(null, { later: (credit) => void later.push(credit) });
    await Promise.all(later);
    expect(credit().a).toHaveLength(5);
    const counts = readFileSync(join(root, "counts"), "utf8").trim().split("\n").map(Number);
    expect(Math.max(...counts)).toBeLessThanOrEqual(3);
  });

  describe("with a folder on a drive that hangs", () => {
    const drives: ChildProcess[] = [];

    /** From now on, whoever looks into `folder` waits for three seconds: what it has for
     *  `.git` is a pipe, and the other end of that is opened so late. Returns what ends it. */
    function hang(folder: string): () => Promise<void> {
      const entry = join(folder, ".git");
      renameSync(entry, `${entry}-aside`);
      execFileSync("mkfifo", [entry]);
      const late = `while exec 3> '${entry}'; do sleep 3; exec 3>&-; sleep 0.05; done`;
      const drive = spawn("sh", ["-c", late], { stdio: "ignore", detached: true });
      drives.push(drive);
      return async () => {
        await delay(3_200); // whoever looked has got an answer
        process.kill(-drive.pid!, "SIGKILL");
        drives.splice(drives.indexOf(drive), 1);
        rmSync(entry);
        renameSync(`${entry}-aside`, entry);
      };
    }

    /** For how long nothing else got its turn while `work` was done. */
    async function heldBy(work: () => Promise<unknown>): Promise<number> {
      let held = 0;
      let last = performance.now();
      const tick = (): void => {
        held = Math.max(held, performance.now() - last);
        last = performance.now();
      };
      const timer = setInterval(tick, 10);
      await work();
      await delay(20);
      clearInterval(timer);
      return held;
    }

    afterEach(() => {
      for (const { pid } of drives.splice(0)) process.kill(-pid!, "SIGKILL");
    });

    it("credits what is made elsewhere, and holds nothing else up", async () => {
      git(root, "clone", "-q", repo, "other");
      const other = join(root, "other");
      session("b", other, "codex");
      session("a", repo);
      await sweep();
      edit("a", repo, "a.txt", 3);
      const sha = commit(repo);
      hang(other);
      expect(await heldBy(() => sweeper.credit(null))).toBeLessThan(1_000);
      expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
    });

    it("holds nothing up when the registered folder is gone and another clone is there", async () => {
      git(root, "clone", "-q", repo, "other");
      session("b", join(root, "other"), "codex");
      session("a", repo);
      await sweep();
      renameSync(repo, join(root, "elsewhere"));
      hang(join(root, "other"));
      expect(await heldBy(sweep)).toBeLessThan(1_000);
      expect(Object.keys(loadRegistry())).toHaveLength(1); // it is not forgotten either
    });

    it("holds nothing up when a check is due for what is there", async () => {
      session("a", repo);
      edit("a", repo, "a.txt", 3);
      commit(repo);
      await sweep();
      const end = hang(repo);
      const later = new Date(START + 5 * DAY).toISOString();
      const held = await heldBy(async () => {
        expect(await sweepAttributedSurvival(later)).toEqual([]);
      });
      expect(held).toBeLessThan(1_000);
      await end();
      expect(await sweepAttributedSurvival(later)).toHaveLength(1);
    });

    it("keeps the edits in a worktree that did not answer for a while", async () => {
      const tree = join(root, "one");
      git(repo, "worktree", "add", "-q", "-b", "one", tree);
      session("b", tree);
      session("a", repo);
      await sweep();
      edit("b", tree, "a.txt", 5);
      await hang(tree)();
      let end = hang(tree);
      await sweeper.credit(null);
      await end();
      minute = 20 * 60 + 1; // after that sweep
      const sha = commit(tree);
      end = hang(tree);
      await sweeper.credit(null);
      await end();
      await sweep();
      expect(credit()).toEqual({ b: [`${sha} a.txt 5`] });
    });

    it("keeps the edits in a new worktree while two folders hang", async () => {
      const others = ["one", "two"].map((name) => join(root, name));
      for (const other of others) {
        git(root, "clone", "-q", repo, other);
        session("c", other, "codex");
      }
      session("a", repo);
      await sweep();
      for (const other of others) hang(other);
      const tree = join(root, "new");
      git(repo, "worktree", "add", "-q", "-b", "new", tree);
      session("b", tree);
      session("a", repo);
      edit("b", tree, "a.txt", 5);
      await sweeper.credit(null);
      minute = 20 * 60 + 1;
      const sha = commit(tree);
      await sweeper.credit(null);
      expect(credit()).toEqual({ b: [`${sha} a.txt 5`] });
    });

    it("credits the main folder without a log of its HEAD while a worktree hangs", async () => {
      const tree = join(root, "one");
      git(repo, "worktree", "add", "-q", "-b", "one", tree);
      session("b", tree);
      session("a", repo);
      await sweep();
      git(repo, "config", "core.logAllRefUpdates", "false");
      rmSync(join(repo, ".git", "logs", "HEAD"));
      edit("a", repo, "a.txt", 5);
      const sha = commit(repo);
      hang(tree);
      await sweeper.credit(null);
      expect(credit()).toEqual({ a: [`${sha} a.txt 5`] });
    });
  });

  it("knows the worktrees without git, which never ends when one is on a drive that hangs", async () => {
    session("a", repo);
    const tree = join(root, "one");
    git(repo, "worktree", "add", "-q", "--detach", tree);
    git(repo, "worktree", "add", "-q", "-b", "two", join(root, "two"));
    session("b", tree, "codex");
    git(repo, "pack-refs", "--all");
    const { signal } = new AbortController();
    const order = (list: Worktree[] | null) => list?.sort((a, b) => (a.folder < b.folder ? -1 : 1));
    const path = realpathSync(join(repo, ".git"));
    expect(order(worktreesOnDisk(path))).toEqual(order(await listWorktrees(repo, signal)));

    edit("b", tree, "a.txt", 3);
    const sha = commit(tree);
    vi.useFakeTimers({ toFake: ["Date"] });
    standInForGit(root, 'case "$*" in *"worktree list"*) kill -9 $$;; esac\nreal_git "$@"');
    for (let hour = 0; hour < 4; hour += 1) {
      vi.setSystemTime(Date.now() + 60 * MINUTE);
      await sweep();
    }
    expect(credit()).toEqual({ b: [`${sha} a.txt 3`] });
  });

  it.each(["rev-list", "worktree list"])("waits with credit when git refuses %s in a clone", async (what) => {
    git(root, "clone", "-q", repo, "other");
    const other = join(root, "other");
    git(other, "config", "user.email", git(repo, "config", "user.email"));
    git(other, "config", "user.name", "t");
    session("a", other);
    session("b", repo, "codex");
    await sweep();
    edit("b", repo, "b.txt", 2);
    git(repo, "stash", "-u");
    git(other, "checkout", "-q", "-b", "topic");
    edit("a", other, "b.txt", 3);
    const sha = commit(other);
    git(repo, "pull", "-q", other, "topic");
    standInForGit(root, `case "$PWD $*" in *other*"${what}"*) exit 128;; esac\nreal_git "$@"`);
    await sweep();
    expect(credit()).toEqual({});
    restoreGit();
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} b.txt 3`] });
  });

  it("gives nobody a commit of which git does not say whether it was fetched", async () => {
    git(root, "clone", "-q", repo, "elsewhere");
    const elsewhere = join(root, "elsewhere");
    git(elsewhere, "config", "user.email", git(repo, "config", "user.email"));
    git(elsewhere, "config", "user.name", "t");
    git(elsewhere, "config", "user.name", "t");
    git(repo, "remote", "add", "origin", elsewhere);
    session("a", repo);
    commit(repo, "--allow-empty", "-m", "here");
    await sweep();
    edit("a", repo, "a.txt", 3);
    git(repo, "stash");
    appendFileSync(join(elsewhere, "a.txt"), "on the other machine\n");
    commit(elsewhere);
    git(repo, "fetch", "-q", "origin");
    git(repo, "checkout", "-q", "-b", "theirs", "origin/main");
    standInForGit(root, 'case "$*" in *refs/remotes*) exit 128;; esac\nreal_git "$@"');
    await sweep();
    restoreGit();
    await sweep();
    expect(credit()).toEqual({});
  });

  it("credits what an amend adds, however much, while a branch has the old commit", async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 1);
    const first = commit(repo);
    git(repo, "branch", "kept");
    edit("a", repo, "a.txt", 100);
    git(repo, "commit", "-q", "-a", "--amend", "--no-edit");
    const amended = git(repo, "rev-parse", "HEAD");
    await sweep();
    expect(credit()).toEqual({ a: [`${amended} a.txt 100`, `${first} a.txt 1`].sort() });
  });

  it("counts no line of another agent for the amend of a commit that a branch still has", async () => {
    session("a", repo);
    session("b", repo, "codex");
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    git(repo, "branch", "kept");
    await sweep();
    edit("b", repo, "a.txt", 5);
    git(repo, "commit", "-q", "-a", "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`] });
  });

  it("counts no line of another session of the same agent for such an amend either", async () => {
    session("a", repo);
    session("b", repo);
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    git(repo, "branch", "kept");
    await sweep();
    edit("b", repo, "a.txt", 5);
    git(repo, "commit", "-q", "-a", "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`] });
  });

  it("counts no such line for an amend that gives the file another name", async () => {
    session("a", repo);
    session("b", repo, "codex");
    writeFileSync(join(repo, "a.txt"), Array.from({ length: 30 }, (_, n) => `old ${n}\n`).join(""));
    commit(repo);
    edit("a", repo, "a.txt", 6);
    const first = commit(repo);
    git(repo, "branch", "kept");
    await sweep();
    git(repo, "mv", "a.txt", "b.txt");
    edit("b", repo, "b.txt", 2);
    git(repo, "commit", "-q", "-a", "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 6`] });
  });

  it("credits an agent with what it writes anew after another's work was thrown away", async () => {
    session("a", repo);
    session("b", repo, "codex");
    const text = (last: string): string =>
      [1, 2, 3, 4, 5, 6].map((n) => `same ${n}\n`).join("") +
      [1, 2, 3, 4].map((n) => `${last} ${n}\n`).join("");
    edit("a", repo, "same.txt", 0);
    appendFileSync(join(repo, "same.txt"), text("only a"));
    commit(repo);
    await sweep();
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    edit("b", repo, "same.txt", 0);
    appendFileSync(join(repo, "same.txt"), text("only b"));
    const second = commit(repo);
    await sweep();
    expect(credit().b).toEqual([`${second} same.txt 10`]);
  });

  it("does not count again what was reported when another session amends it", async () => {
    session("a", repo);
    session("a2", repo);
    edit("a", repo, "a.txt", 20);
    const first = commit(repo);
    await sweep();
    minute += (4 * DAY) / MINUTE;
    edit("a2", repo, "a.txt", 1);
    git(repo, "commit", "-q", "-a", "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 20`] });
  });

  it("moves the credit to a branch that no folder is on when the old one is deleted", async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    commit(repo);
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    const squashed = commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "-b", "other", "HEAD~1");
    git(repo, "branch", "-q", "-D", "side");
    await sweep();
    expect(credit()).toEqual({ a: [`${squashed} a.txt 3`] });
  });

  it("counts lines once when another agent adds many to a squash whose branch is kept", async () => {
    session("a", repo);
    session("b", repo, "codex");
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 20);
    const old = commit(repo);
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    edit("b", repo, "a.txt", 6);
    commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${old} a.txt 20`] });
  });

  it.each(["a squash", "a second try"])(
    "counts lines once when the same session changes some in %s and keeps the branch",
    async (how) => {
      session("a", repo);
      git(repo, "checkout", "-q", "-b", "side");
      edit("a", repo, "a.txt", 10);
      const old = commit(repo);
      const start = git(repo, "show", "main:a.txt");
      const lines = git(repo, "show", "side:a.txt").split("\n").slice(start.split("\n").length);
      git(repo, "checkout", "-q", "main");
      if (how === "a squash") git(repo, "merge", "-q", "--squash", "side");
      writeFileSync(join(repo, "a.txt"), `${[start, ...lines.slice(0, 7)].join("\n")}\n`);
      edit("a", repo, "a.txt", 3);
      const next = commit(repo);
      await sweep();
      expect(credit()).toEqual({ a: [`${old} a.txt 10`, `${next} a.txt 3`].sort() });
    },
  );

  /** Two commits of a session on the branch `side`, of `small` and of `big` new lines, and
   *  then one on main that has the first lines of each, and `anew` of its own. */
  async function written(
    [small, ofSmall]: [number, number],
    [big, ofBig]: [number, number],
    anew: number,
  ): Promise<{ sha: string; shas: string[] }> {
    session("a", repo);
    const start = readFileSync(join(repo, "a.txt"), "utf8");
    git(repo, "checkout", "-q", "-b", "side");
    const taken: string[] = [];
    const shas: string[] = [];
    for (const [count, of] of [[small, ofSmall], [big, ofBig]] as const) {
      if (count === 0) continue;
      const before = readFileSync(join(repo, "a.txt"), "utf8");
      edit("a", repo, "a.txt", count);
      const lines = readFileSync(join(repo, "a.txt"), "utf8").slice(before.length).split("\n");
      taken.push(...lines.slice(0, of).map((line) => `${line}\n`));
      shas.push(commit(repo));
    }
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "a.txt"), start + taken.join(""));
    edit("a", repo, "a.txt", anew);
    const sha = commit(repo);
    await sweep();
    return { sha, shas };
  }

  it("counts lines once when a second try has just half of the first", async () => {
    const { sha, shas } = await written([0, 0], [10, 5], 3);
    expect(credit()).toEqual({ a: [`${sha} a.txt 3`, `${shas[0]} a.txt 10`].sort() });
  });

  it("credits a second try that has less than half of the first", async () => {
    const { sha, shas } = await written([0, 0], [20, 9], 4);
    expect(credit()).toEqual({ a: [`${sha} a.txt 13`, `${shas[0]} a.txt 20`].sort() });
  });

  it("credits an edit without the lines that come from a commit that is whole in it", async () => {
    const { sha, shas } = await written([4, 4], [20, 2], 2);
    expect(credit()).toEqual({
      a: [`${sha} a.txt 4`, `${shas[0]} a.txt 4`, `${shas[1]} a.txt 20`].sort(),
    });
  });

  it("counts lines once that a squash has from a branch that is kept, and all when it is deleted", async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 4);
    const old = commit(repo);
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    edit("a", repo, "a.txt", 6);
    const squashed = commit(repo);
    for (const _again of [1, 2]) await sweep();
    expect(credit()).toEqual({ a: [`${squashed} a.txt 6`, `${old} a.txt 4`].sort() });
    git(repo, "branch", "-q", "-D", "side");
    await sweep();
    expect(credit()).toEqual({ a: [`${squashed} a.txt 10`] });
  });

  it.each([
    ["only its message is another", () => {}, 6, 4],
    ["it has other lines", () => writeFileSync(join(repo, "a.txt"), ""), 10, 5],
    ["it has no such file", () => rmSync(join(repo, "a.txt")), 10, 0],
  ])("counts lines once when the commit that a squash left them to is amended: %s", async (_what, change, own, theirs) => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 4);
    commit(repo);
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    edit("a", repo, "a.txt", 6);
    const squashed = commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "side");
    change();
    if (theirs === 5) edit("a", repo, "a.txt", 5);
    writeFileSync(join(repo, "by hand.txt"), "by hand\n");
    const amended = commit(repo, "--amend", "-m", "again");
    for (const _again of [1, 2]) {
      await sweep();
      expect(credit()).toEqual({
        a: [`${squashed} a.txt ${own}`, ...(theirs > 0 ? [`${amended} a.txt ${theirs}`] : [])].sort(),
      });
    }
  });

  it.each([
    ["counts all lines of a second try once the branch of the first is deleted", "a", 11],
    ["leaves another session its lines when its branch is deleted", "b", 6],
  ])("%s", async (_what, first, after) => {
    session("a", repo);
    session("b", repo, "codex");
    git(repo, "checkout", "-q", "-b", "side");
    edit(first, repo, "a.txt", first === "a" ? 7 : 5);
    const old = commit(repo);
    const lines = readFileSync(join(repo, "a.txt"), "utf8").split("\n").slice(0, 6);
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "a.txt"), `${lines.join("\n")}\n`);
    edit("a", repo, "a.txt", 6);
    const again = commit(repo);
    await sweep();
    expect(credit().a).toContain(`${again} a.txt 6`);
    git(repo, "branch", "-q", "-D", "side");
    for (const _again of [1, 2]) await sweep();
    expect(credit()).toEqual({
      a: [`${again} a.txt ${after}`],
      ...(first === "b" ? { b: [`${old} a.txt 5`] } : {}),
    });
  });

  it.each([[""], ["blame.blankBoundary"], ["gone"]])(
    "does not count as surviving what it left to another branch's commit %s",
    async (how) => {
      if (how.startsWith("blame")) git(repo, "config", how, "true");
      session("a", repo);
      session("b", repo, "codex");
      git(repo, "checkout", "-q", "-b", "side");
      edit("b", repo, "a.txt", 4);
      commit(repo);
      git(repo, "checkout", "-q", "main");
      git(repo, "merge", "-q", "--squash", "side");
      edit("a", repo, "a.txt", 6);
      edit("a", repo, "b.txt", 10);
      commit(repo);
      await sweep();
      const left = readFileSync(join(repo, "a.txt"), "utf8").split("\n").slice(0, 6);
      writeFileSync(join(repo, "a.txt"), `${left.join("\n")}\n`);
      writeFileSync(join(repo, "b.txt"), "by hand\n");
      commit(repo);
      if (how === "gone") {
        for (const record of records()) {
          const text = JSON.stringify(record).replace(/"left":\[\{"sha":"\w+"/g, `"left":[{"sha":"${"f".repeat(40)}"`);
          writeFileSync(survivalPendingPath(record.sessionId), text);
        }
      }
      const later = new Date(START + 5 * DAY).toISOString();
      const [a] = (await sweepAttributedSurvival(later)).filter(({ event }) => event.sessionId === "a" && event.rung === "3d");
      // The first is one of its own. Without that commit nobody can say which are.
      expect([a?.event.linesSurviving, a?.event.linesAuthored]).toEqual([how === "gone" ? 5 : 1, 16]);
    },
  );

  it.each([
    ["amends", "after a sweep"],
    ["amends", "before a sweep"],
    ["takes back and commits", "after a sweep"],
  ])("credits nobody with the lines of a person whose commit an agent %s, %s", async (how, when) => {
    session("a", repo);
    edit("a", repo, "old.txt", 2);
    const first = commit(repo);
    await sweep();
    appendFileSync(join(repo, "new.txt"), "by hand\n".repeat(9));
    appendFileSync(join(repo, "old.txt"), "by hand\n".repeat(9));
    const own = commit(repo);
    if (when === "after a sweep") await sweep();
    edit("a", repo, "new.txt", 2);
    edit("a", repo, "old.txt", 1);
    edit("a", repo, "own.txt", 3);
    if (how !== "amends") git(repo, "reset", "-q", "--soft", "HEAD~1");
    const next = commit(repo, ...(how === "amends" ? ["--amend", "--no-edit"] : ["-m", "again"]));
    await sweep();
    expect(credit()).toEqual({ a: [`${first} old.txt 2`, `${next} own.txt 3`].sort() });
    git(repo, "reset", "-q", "--hard", own);
    await sweep();
    expect(credit()).toEqual({ a: [`${first} old.txt 2`] });
  });

  it("credits an amend in the middle of a rebase to the session that wrote the commit", async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    commit(repo);
    git(repo, "checkout", "-q", "main");
    edit("a", repo, "b.txt", 1);
    commit(repo);
    git(repo, "checkout", "-q", "side");
    await sweep();
    expect(() => git(repo, "rebase", "-q", "--exec", "false", "main")).toThrow(); // it stops after it
    edit("a", repo, "a.txt", 2);
    commit(repo, "--amend", "--no-edit");
    await sweep();
    git(repo, "rebase", "--continue");
    await sweep();
    expect(credit().a).toContain(`${git(repo, "rev-parse", "HEAD")} a.txt 5`);
  });

  it("leaves a commit with its session when a branch with half of its lines is deleted", async () => {
    session("a", repo);
    session("b", repo, "codex");
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 4);
    commit(repo);
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    edit("b", repo, "a.txt", 4);
    commit(repo);
    await sweep();
    git(repo, "branch", "-q", "-D", "side");
    await sweep();
    const amended = commit(repo, "--amend", "-m", "better");
    await sweep();
    expect(credit()).toEqual({ b: [`${amended} a.txt 8`] });
  });


  it("credits an edit that has only common lines with a commit of another branch", async () => {
    session("a", repo);
    const shared = "  return null;\n} else {\nif (ready) {\n";
    git(repo, "checkout", "-q", "-b", "side");
    appendFileSync(join(repo, "a.txt"), shared);
    edit("a", repo, "a.txt", 10);
    const other = commit(repo);
    git(repo, "checkout", "-q", "main");
    appendFileSync(join(repo, "a.txt"), shared);
    edit("a", repo, "a.txt", 2);
    const sha = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} a.txt 5`, `${other} a.txt 13`].sort() });
  });

  it("does not credit a session with a squash that is mostly by hand", async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    commit(repo);
    const lines = Array.from({ length: 90 }, (_, n) => `by hand ${n}\n`);
    appendFileSync(join(repo, "a.txt"), lines.join(""));
    commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    const squashed = commit(repo);
    git(repo, "branch", "-q", "-D", "side");
    await sweep();
    expect(JSON.stringify(credit())).not.toContain(squashed);
  });

  it("gives a session nothing for a commit by hand when its amend of that is undone", async () => {
    session("a", repo);
    await sweep();
    appendFileSync(join(repo, "a.txt"), "by hand 1\nby hand 2\nby hand 3\nby hand 4\n");
    commit(repo);
    edit("a", repo, "a.txt", 1);
    git(repo, "commit", "-q", "-a", "--amend", "--no-edit");
    await sweep();
    git(repo, "reset", "-q", "--hard", "HEAD@{1}");
    const byHand = git(repo, "rev-parse", "HEAD");
    await sweep();
    expect(JSON.stringify(credit())).not.toContain(byHand);
  });

  it("gives a session nothing for a commit by hand that a sweep had seen before its amend", async () => {
    session("a", repo);
    appendFileSync(join(repo, "a.txt"), "by hand 1\nby hand 2\nby hand 3\nby hand 4\n");
    const byHand = commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "-b", "attempt");
    edit("a", repo, "a.txt", 1);
    git(repo, "commit", "-q", "-a", "--amend", "--no-edit");
    await sweep();
    git(repo, "checkout", "-q", "main");
    git(repo, "branch", "-q", "-D", "attempt");
    await sweep();
    expect(JSON.stringify(credit())).not.toContain(byHand);
  });

  it("gives a session nothing for such a commit when its worktree is gone too", async () => {
    session("z", repo);
    appendFileSync(join(repo, "a.txt"), "by hand 1\nby hand 2\nby hand 3\nby hand 4\n");
    const byHand = commit(repo);
    await sweep();
    const one = join(root, "one");
    git(repo, "worktree", "add", "-q", "-b", "one", one);
    session("a", one);
    edit("a", one, "a.txt", 1);
    git(one, "commit", "-q", "-a", "--amend", "--no-edit");
    await sweep();
    git(repo, "worktree", "remove", one);
    git(repo, "branch", "-q", "-D", "one");
    await sweep();
    expect(JSON.stringify(credit())).not.toContain(byHand);
  });

  it("gives a session its commit when that lands and not the one it had amended it to", async () => {
    session("z", repo);
    const one = join(root, "one");
    git(repo, "worktree", "add", "-q", "-b", "one", one);
    session("a", one);
    edit("a", one, "a.txt", 4);
    const first = commit(one);
    edit("a", one, "a.txt", 1);
    git(one, "commit", "-q", "-a", "--amend", "--no-edit");
    await sweep();
    git(repo, "merge", "-q", "--ff-only", first);
    await sweep();
    git(repo, "worktree", "remove", one);
    git(repo, "branch", "-q", "-D", "one");
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 4`] });
  });

  it("gives a session its commit back when its amend of that is undone", async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 4);
    const first = commit(repo);
    await sweep();
    edit("a", repo, "a.txt", 1);
    git(repo, "commit", "-q", "-a", "--amend", "--no-edit");
    await sweep();
    git(repo, "reset", "-q", "--hard", first);
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 4`] });
  });

  it("credits a commit that was on no branch in one sweep and is on one in the next", async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    const sha = commit(repo);
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    await sweep();
    expect(credit()).toEqual({});
    git(repo, "reset", "-q", "--hard", sha);
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
  });

  it("does not take a commit for the old one because somebody gave it the same date", async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    const date = now();
    commit(repo, "-m", "work", "--date", date);
    await sweep();
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    appendFileSync(join(repo, "a.txt"), "by hand 1\nby hand 2\n");
    const byHand = commit(repo, "-m", "work", "--date", date);
    await sweep();
    expect(JSON.stringify(credit())).not.toContain(byHand);
  });

  it("moves the credit when a rebase that stopped halfway is over", async () => {
    git(repo, "checkout", "-q", "-b", "topic");
    edit("a", repo, "a.txt", 3);
    commit(repo);
    edit("a", repo, "b.txt", 2);
    commit(repo);
    await sweep();
    const before = credit();
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "b.txt"), "in the way\n");
    commit(repo);
    expect(() => git(repo, "rebase", "-q", "main", "topic")).toThrow();
    await sweep();
    expect(credit()).toEqual(before);
    git(repo, "checkout", "-q", "--theirs", "b.txt");
    git(repo, "add", "b.txt");
    git(repo, "-c", "core.editor=true", "rebase", "--continue");
    await sweep();
    const [newer, older] = git(repo, "log", "--format=%H", "-2").split("\n");
    expect(credit().a!.map((line) => line.split(" ")[0]).sort()).toEqual([older, newer].sort());
  });
});

describe("a session that starts or ends while git replays commits", () => {
  /** Three commits of session a on `topic`, each to a file of its own, and one on main that is
   *  in the way of the second. Session a is over. */
  beforeEach(async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "topic");
    for (const [file, count] of [["a.txt", 3], ["b.txt", 2], ["c.txt", 4]] as const) {
      edit("a", repo, file, count);
      commit(repo, "-m", file);
    }
    ends("a");
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "b.txt"), "in the way\n");
    commit(repo, "-m", "main");
    await sweep();
  });

  function ends(sessionId: string): void {
    log({
      kind: "session.end",
      eventId: `end-${sessionId}`,
      sessionId,
      at: now(),
      reason: "exit",
      durationMs: 1,
      turnCount: 1,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
    });
  }

  /** Both sides of the conflict, one after the other. */
  function settle(): void {
    const theirs = git(repo, "show", "topic:b.txt");
    writeFileSync(join(repo, "b.txt"), `in the way\n${theirs}\n`);
  }

  function goOn(command: string): void {
    git(repo, "add", "-A");
    git(repo, "-c", "core.editor=true", command, "--continue");
  }

  /** What everybody is credited with, by the subject of the commit and the lines. Each credit
   *  has to be with a commit that a branch has. */
  function bySubject(): Record<string, string[]> {
    return Object.fromEntries(
      Object.entries(credit()).map(([id, lines]) => [
        id,
        lines
          .map((line) => {
            const [sha = "", file, count] = line.split(" ");
            expect(git(repo, "branch", "--contains", sha)).not.toBe("");
            return `${git(repo, "log", "-1", "--format=%s", sha)}: ${file} ${count}`;
          })
          .sort(),
      ]),
    );
  }
  const own = ["a.txt: a.txt 3", "b.txt: b.txt 2", "c.txt: c.txt 4"];

  describe.each([
    ["with a sweep at each stop", sweep],
    ["with no sweep before the end", async () => {}],
  ])("%s", (_when, stop) => {
    it.each(["rebase", "cherry-pick", "am"])("leaves the credit of a %s where it was", async (how) => {
      const patches = join(root, "patches");
      git(repo, "format-patch", "-q", "-3", "topic", "-o", patches);
      const args = {
        rebase: ["main", "topic"],
        "cherry-pick": ["main..topic"],
        am: ["-3", ...readdirSync(patches).sort().map((name) => join(patches, name))],
      }[how]!;
      expect(() => git(repo, how, ...args)).toThrow();
      session("b", repo, "codex");
      await stop();
      settle();
      goOn(how);
      ends("b");
      await sweep();
      expect(bySubject()).toEqual({ a: own });

      if (how === "rebase") return;
      git(repo, "branch", "-q", "-D", "topic");
      await sweep();
      expect(bySubject()).toEqual({ a: own });
    });

    it("credits a commit that is made at a stop, and the others as before", async () => {
      const once = `[ -e '${root}/once' ] || { : > '${root}/once'; exit 1; }`;
      const args = ["-q", "--force-rebase", "--exec", once, "main~1", "topic"];
      expect(() => git(repo, "rebase", ...args)).toThrow();
      session("b", repo, "codex");
      await stop();
      edit("b", repo, "new.txt", 2);
      commit(repo, "-m", "new");
      ends("b");
      await stop();
      git(repo, "-c", "core.editor=true", "rebase", "--continue");
      await sweep();
      expect(git(repo, "log", "--format=%s", "-4")).toBe("c.txt\nb.txt\nnew\na.txt");
      expect(bySubject()).toEqual({ a: own, b: ["new: new.txt 2"] });
    });

    it.each(["is gone on with", "is given up for a branch of its own"])(
      "gives nobody what two agents wrote when a rebase that one settled %s",
      async (how) => {
        expect(() => git(repo, "rebase", "-q", "main", "topic")).toThrow();
        session("b", repo, "codex");
        await stop();
        settle();
        edit("b", repo, "b.txt", 1);
        commit(repo, "--no-edit");
        ends("b");
        await stop();
        if (how === "is gone on with") {
          git(repo, "-c", "core.editor=true", "rebase", "--continue");
          await sweep();
          expect(bySubject()).toEqual({ a: [own[0], own[2]] });
          return;
        }
        git(repo, "rebase", "--quit");
        git(repo, "checkout", "-q", "-b", "other");
        await sweep();
        expect(bySubject()).toEqual({ a: own }); // with the commits of the branch that is kept
      },
    );

    it.each([
      ["wrote before one settled a rebase", ["a", "b"], ["b"]],
      ["settled a rebase with", ["a"], ["a", "b"]],
    ])("gives nobody what two agents %s", async (_what, before, after) => {
      writeFileSync(join(repo, "d.txt"), "in the way\n");
      commit(repo, "-m", "main again");
      git(repo, "checkout", "-q", "topic");
      session("b", repo, "codex");
      for (const id of before) edit(id, repo, "d.txt", 2);
      const old = commit(repo, "-m", "d.txt");
      await sweep();
      expect(() => git(repo, "rebase", "-q", "--onto", "main", "topic~1", "topic")).toThrow();
      await stop();
      writeFileSync(join(repo, "d.txt"), `in the way\n${git(repo, "show", `${old}:d.txt`)}\n`);
      for (const id of after) edit(id, repo, "d.txt", 1);
      commit(repo, "-m", "d.txt, settled");
      await stop();
      git(repo, "-c", "core.editor=true", "rebase", "--continue");
      await sweep();
      expect(JSON.stringify(credit())).not.toContain("d.txt");
    });


    it("credits a commit that is made during a bisect once it is picked, and once", async () => {
      git(repo, "checkout", "-q", "topic");
      git(repo, "bisect", "start", "topic", "topic~3");
      expect(git(repo, "branch", "--show-current")).toBe("");
      session("b", repo, "codex");
      await stop();
      edit("b", repo, "new.txt", 2);
      const fix = commit(repo, "-m", "new");
      ends("b");
      await stop();
      git(repo, "bisect", "reset");
      git(repo, "cherry-pick", fix);
      await sweep();
      expect(bySubject()).toEqual({ a: own, b: ["new: new.txt 2"] });
    });
  });
});

describe("a long history", () => {
  /** `count` commits on a new branch from the first commit, as fast as git can make them. */
  function longBranch(name: string, count: number): void {
    const time = Math.floor((START + minute * MINUTE) / 1000);
    const commits = Array.from({ length: count }, (_, n) =>
      `commit refs/heads/${name}\ncommitter t <t@t.t> ${time + n} +0000\ndata 1\nx\n` +
      (n === 0 ? "from refs/heads/main^0\n" : "") +
      `M 100644 inline ${name}.txt\ndata <<END\n${n}\nEND\n`,
    );
    execFileSync("git", ["fast-import", "--quiet"], { cwd: repo, input: commits.join("\n") });
    minute += Math.ceil(count / 60);
  }

  it("is walked to its end over several sweeps, also when two long branches are merged", async () => {
    session("a", repo);
    await sweep();
    vi.mocked(console.log).mockClear();
    longBranch("left", 600);
    longBranch("right", 600);
    git(repo, "checkout", "-q", "left");
    git(repo, "merge", "-q", "--no-edit", "right");
    edit("a", repo, "a.txt", 3);
    const last = commit(repo);
    for (let tick = 0; tick < 3; tick += 1) await sweep();
    expect(credit()).toEqual({ a: [`${last} a.txt 3`] });
    const walked = vi.mocked(console.log).mock.calls.join().match(/(?<=main: )\d+(?= commit)/g);
    expect(walked).toEqual(["500", "500", "201"]);
  });

  it("credits all of a commit that takes the place of one before the walk has come to it", async () => {
    session("a", repo);
    edit("a", repo, "new.txt", 5);
    commit(repo);
    await sweep();
    git(repo, "reset", "-q", "--soft", "HEAD~1");
    longBranch("left", 600);
    git(repo, "checkout", "-q", "left");
    edit("a", repo, "late.txt", 3);
    const last = commit(repo);
    for (let tick = 0; tick < 2; tick += 1) await sweep();
    expect(credit()).toEqual({ a: [`${last} late.txt 3`, `${last} new.txt 5`] });
  });

  it("is read in parts when git takes too long for all of it, and one commit costs no other", async () => {
    session("a", repo);
    await sweep();
    for (const file of ["one", "two", "three", "four"]) {
      edit("a", repo, `${file}.txt`, 1);
      commit(repo);
    }
    const shas = git(repo, "log", "--format=%H", "-4").split("\n");
    // Git never finishes with the third commit, alone or together with others.
    standInForGit(root, `case "$*" in *--numstat*)
      real_git "$@" > '${root}/out' || exit
      grep -q '${shas[1]}' '${root}/out' && exit 1
      cat '${root}/out'; exit;; esac
      real_git "$@"`);
    await sweep();
    expect(credit()).toEqual({
      a: [`${shas[3]} one.txt 1`, `${shas[2]} two.txt 1`, `${shas[0]} four.txt 1`].sort(),
    });
    expect(errors.join()).toContain("passed 1 commit(s) that git takes too long to read");
  });

  it("is not passed when git does not answer, and the log says so", async () => {
    session("a", repo);
    await sweep();
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    standInForGit(root, `case "$*" in *" log "*) exit 1;; esac\nreal_git "$@"`);
    await sweep();
    expect(credit()).toEqual({});
    expect(errors.join()).toContain("got no answer from git for 1 repo(s)");
    restoreGit();
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`] });
  });
});

describe("the lines of a branch that was squashed and deleted, among many others", () => {
  /** So many branches that nobody has checked out, each with a commit of now. */
  function branches(count: number): void {
    for (let n = 0; n < count; n += 1) {
      const sha = git(repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", `${n}`);
      git(repo, "update-ref", `refs/heads/feat/${n}`, sha);
    }
  }

  /** Squash what is on `task` onto `main`, which nobody has checked out. */
  function squash(): string {
    const sha = git(repo, "commit-tree", "task^{tree}", "-p", "main", "-m", "squash");
    git(repo, "update-ref", "refs/heads/main", sha);
    return sha;
  }

  let work: string;
  beforeEach(async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "dev");
    git(repo, "checkout", "-q", "-b", "task");
    edit("a", repo, "a.txt", 3);
    work = commit(repo);
    git(repo, "checkout", "-q", "dev");
  });

  it("go to the squash, which was made last", async () => {
    branches(30);
    await sweep();
    const landed = squash();
    await sweep();
    expect(credit()).toEqual({ a: [`${work} a.txt 3`] });
    git(repo, "branch", "-q", "-D", "task");
    await sweep();
    expect(credit()).toEqual({ a: [`${landed} a.txt 3`] });
  });

  it("go to it in a later sweep when there are more than one looks through", async () => {
    await sweep();
    const landed = squash();
    branches(110);
    await sweep();
    git(repo, "branch", "-q", "-D", "task");
    await sweep();
    expect(credit()).toEqual({ a: [`${work} a.txt 3`] });
    await sweep();
    expect(credit()).toEqual({ a: [`${landed} a.txt 3`] });
  });
});

it("does not look for the lines of a branch in a worktree that was removed during the look", async () => {
  session("a", repo);
  const task = join(root, "task");
  git(repo, "worktree", "add", "-q", "-b", "task", task);
  edit("a", task, "a.txt", 3);
  commit(task);
  await sweep();
  // After git was asked for the folders, and before it is for the branches.
  const done = join(root, "done");
  standInForGit(root, `case "$*" in *for-each-ref*)
    if [ ! -e '${done}' ]; then
      touch '${done}'
      real_git -C '${repo}' merge -q --squash task >&2
      real_git -C '${repo}' commit -q -m squash
      real_git -C '${repo}' worktree remove --force '${task}'
      real_git -C '${repo}' branch -q -D task
    fi;; esac
    real_git "$@"`);
  await sweeper.credit(null);
  restoreGit();
  await sweep();
  expect(credit()).toEqual({ a: [`${git(repo, "rev-parse", "main")} a.txt 3`] });
});

it("credits a commit whose worktree, the one registered last, is removed during the first look", async () => {
  session("b", repo);
  await sweep();
  const task = join(root, "task");
  git(repo, "worktree", "add", "-q", "-b", "task", task);
  session("a", task);
  edit("a", task, "a.txt", 3);
  commit(task);
  const done = join(root, "done");
  standInForGit(root, `case "$*" in *for-each-ref*)
    if [ ! -e '${done}' ]; then
      touch '${done}'
      real_git -C '${repo}' merge -q --squash task >&2
      real_git -C '${repo}' commit -q -m squash
      real_git -C '${repo}' worktree remove --force '${task}'
      real_git -C '${repo}' branch -q -D task
    fi;; esac
    real_git "$@"`);
  await sweeper.credit(null);
  restoreGit();
  await sweep();
  expect(credit()).toEqual({ a: [`${git(repo, "rev-parse", "main")} a.txt 3`] });
});

it("gives nobody the lines of another in a file that a commit of its own moved before the squash", async () => {
  session("b", repo, "codex");
  edit("b", repo, "util.txt", 40);
  const first = commit(repo);
  session("a", repo);
  await sweep();
  git(repo, "checkout", "-q", "-b", "task");
  edit("a", repo, "util.txt", 2);
  commit(repo);
  git(repo, "mv", "util.txt", "moved.txt");
  commit(repo);
  edit("a", repo, "util.txt", 1);
  commit(repo);
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "-q", "--squash", "task");
  const squash = commit(repo);
  git(repo, "branch", "-q", "-D", "task");
  await sweep();
  expect(credit()).toEqual({ a: [`${squash} util.txt 1`], b: [`${first} util.txt 40`] });
});

it.each(["alone", "beside a clone whose commit was pulled"])(
  "credits a commit whose branch stays when its worktree, %s, is removed as the look begins",
  async (also) => {
    session("b", repo);
    await sweep();
    const expected: Record<string, string[]> = {};
    if (also !== "alone") {
      git(root, "clone", "-q", repo, "clone");
      const clone = join(root, "clone");
      git(clone, "config", "user.email", "t@t.t");
      git(clone, "config", "user.name", "t");
      session("c", clone);
      edit("c", clone, "c.txt", 2);
      expected.c = [`${commit(clone)} c.txt 2`];
      git(repo, "pull", "-q", "--ff-only", clone, "main");
    }
    const task = join(root, "task");
    git(repo, "worktree", "add", "-q", "-b", "task", task);
    session("a", task);
    edit("a", task, "a.txt", 3);
    expected.a = [`${commit(task)} a.txt 3`];
    const done = join(root, "done");
    standInForGit(root, `if [ ! -e '${done}' ]; then
      touch '${done}'
      real_git -C '${repo}' worktree remove --force '${task}'
    fi
    real_git "$@"`);
    await sweeper.credit(null);
    restoreGit();
    expect(existsSync(task)).toBe(false);
    await sweep();
    await sweep();
    expect(credit()).toEqual(expected);
  },
);

describe("a file that was renamed on its branch before that was squashed", () => {
  beforeEach(async () => {
    session("a", repo);
    await sweep();
    git(repo, "checkout", "-q", "-b", "task");
    edit("a", repo, "helpers.txt", 6);
    commit(repo);
  });

  /** Squash the branch and delete it. */
  function land(): string {
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "task");
    const squash = commit(repo);
    git(repo, "branch", "-q", "-D", "task");
    return squash;
  }

  describe.each([true, false])("with a sweep after each step: %s", (often) => {
    const look = async (): Promise<void> => (often ? sweeper.credit(null) : undefined);

    it.each([0, 1])("has its credit under the new name, with %s line(s) more", async (more) => {
      await look();
      git(repo, "mv", "helpers.txt", "util.txt");
      if (more > 0) edit("a", repo, "util.txt", more);
      commit(repo);
      await look();
      const squash = land();
      await look();
      await sweep();
      expect(credit()).toEqual({ a: [`${squash} util.txt ${6 + more}`] });
    });

    it("has it after two renames, next to a new file with the old name", async () => {
      session("b", repo, "codex");
      await look();
      git(repo, "mv", "helpers.txt", "util.txt");
      commit(repo);
      await look();
      git(repo, "mv", "util.txt", "tools.txt");
      edit("b", repo, "helpers.txt", 4);
      commit(repo);
      await look();
      const squash = land();
      await look();
      await sweep();
      expect(credit()).toEqual({ a: [`${squash} tools.txt 6`], b: [`${squash} helpers.txt 4`] });
    });
  });

  describe.each([true, false])("and is not there yet when a sweep sees that the branch is gone (seen before: %s)", (seen) => {
    /** Take the branch back to where it began, and look. What was in it is still in the folder. */
    const undo = async (): Promise<void> => {
      if (seen) await sweep();
      git(repo, "reset", "-q", "--soft", "main");
      await sweep();
    };

    it.each([0, 2])("has its credit under the new name, with %s line(s) more", async (more) => {
      if (seen) await sweep();
      git(repo, "mv", "helpers.txt", "util.txt");
      if (more > 0) edit("a", repo, "util.txt", more);
      edit("a", repo, "new.txt", 2);
      commit(repo);
      await undo();
      const squash = commit(repo);
      await sweep();
      expect(credit()).toEqual({ a: [`${squash} new.txt 2`, `${squash} util.txt ${6 + more}`] });
    });

    it("has its credit under the new name when a commit only renamed it", async () => {
      if (seen) await sweep();
      git(repo, "mv", "helpers.txt", "util.txt");
      commit(repo);
      await undo();
      const squash = commit(repo);
      await sweep();
      expect(credit()).toEqual({ a: [`${squash} util.txt 6`] });
    });

    it("has it after two renames that were taken back one after the other", async () => {
      git(repo, "mv", "helpers.txt", "util.txt");
      edit("a", repo, "util.txt", 1);
      const middle = commit(repo);
      git(repo, "mv", "util.txt", "tools.txt");
      edit("a", repo, "tools.txt", 1);
      commit(repo);
      if (seen) await sweep();
      git(repo, "reset", "-q", "--soft", middle);
      await undo();
      const squash = commit(repo);
      await sweep();
      expect(credit()).toEqual({ a: [`${squash} tools.txt 8`] });
    });

    it("gives nobody what a person writes in a file with one of the names", async () => {
      git(repo, "mv", "helpers.txt", "util.txt");
      edit("a", repo, "util.txt", 1);
      commit(repo);
      await undo();
      git(repo, "reset", "-q", "--hard", "main");
      byHand(repo, "util.txt", ...Array.from({ length: 7 }, (_, n) => `a line of a person ${n}`));
      byHand(repo, "helpers.txt", ...Array.from({ length: 6 }, (_, n) => `another line of a person ${n}`));
      const own = commit(repo);
      await sweep();
      expect((credit().a ?? []).filter((line) => line.startsWith(own))).toEqual([]);
    });
  });
});

it("asks once about commits that a clone without the contents of old files cannot read", async () => {
  git(repo, "config", "uploadpack.allowFilter", "true");
  const clone = join(root, "clone");
  git(root, "clone", "-q", "--filter=blob:none", `file://${repo}`, clone);
  for (const [key, value] of [["user.email", "me@t.t"], ["user.name", "me"], ["commit.gpgsign", "false"]]) {
    git(clone, "config", key!, value!);
  }
  session("a", clone);
  await sweep();
  for (let n = 0; n < 12; n += 1) {
    writeFileSync(join(repo, "a.txt"), `other ${n}\n`);
    commit(repo);
  }
  git(clone, "pull", "-q", "--ff-only");
  await sweep();
  git(clone, "checkout", "-q", "-b", "task");
  edit("a", clone, "new.txt", 3);
  commit(clone);
  await sweep();
  git(clone, "checkout", "-q", "main");
  git(clone, "merge", "-q", "--squash", "task");
  const squashed = commit(clone);
  await sweep();
  git(clone, "branch", "-q", "-D", "task");
  const calls = join(root, "calls");
  standInForGit(root, `echo x >> '${calls}'\nreal_git "$@"`);
  await sweeper.credit(null);
  expect(credit()).toEqual({ a: [`${squashed} new.txt 3`] });
  expect(readFileSync(calls, "utf8").length / 2).toBeLessThan(24); // two for each of the others
});

it("credits and checks commits whose names have 64 digits, as with SHA-256", async () => {
  const other = join(root, "sha256");
  mkdirSync(other);
  git(other, "init", "-q", "-b", "main", "--object-format=sha256");
  for (const [key, value] of [["user.email", "t@t.t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) {
    git(other, "config", key!, value!);
  }
  session("a", other);
  await sweep();
  edit("a", other, "a.txt", 3);
  const first = commit(other);
  await sweep();
  expect(first).toHaveLength(64);
  expect(credit()).toEqual({ a: [`${first} a.txt 3`] });
  git(other, "checkout", "-q", "-b", "side");
  edit("a", other, "b.txt", 2);
  commit(other);
  await sweep();
  git(other, "checkout", "-q", "main");
  git(other, "merge", "-q", "--squash", "side");
  const squashed = commit(other);
  git(other, "branch", "-q", "-D", "side");
  await sweep();
  expect(credit()).toEqual({ a: [`${first} a.txt 3`, `${squashed} b.txt 2`].sort() });
  const [checked] = await sweepAttributedSurvival(new Date(START + 5 * DAY).toISOString());
  expect(checked?.event).toMatchObject({ fate: "retained", linesAuthored: 5, linesSurviving: 5 });
});

it("asks git once about the commits of a branch that was squashed and deleted", async () => {
  session("a", repo);
  git(repo, "checkout", "-q", "-b", "task");
  for (let n = 0; n < 6; n += 1) {
    edit("a", repo, `${n}.txt`, 2);
    commit(repo);
  }
  await sweep();
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "-q", "--squash", "task");
  const squash = commit(repo);
  git(repo, "branch", "-q", "-D", "task");
  const calls = join(root, "calls");
  standInForGit(root, `case "$*" in *--contains*) echo x >> '${calls}';; esac\nreal_git "$@"`);
  await sweep();
  restoreGit();
  expect(credit()).toEqual({ a: [0, 1, 2, 3, 4, 5].map((n) => `${squash} ${n}.txt 2`) });
  expect(readFileSync(calls, "utf8")).toBe("x\n");
});

describe("a session that works in two repositories", () => {
  it("is graded in both, each commit where it is", async () => {
    const other = newRepo("other");
    session("a", repo);
    registerRepoFromCwd(other, now());
    edit("a", repo, "a.txt", 3);
    commit(repo);
    edit("a", other, "a.txt", 5);
    commit(other);
    await sweep();

    const later = new Date(START + 5 * DAY).toISOString();
    const [{ event }] = (await sweepAttributedSurvival(later)) as [SweptLineSurvival];
    expect(event).toMatchObject({ fate: "retained", linesAuthored: 8, linesSurviving: 8, commitsChecked: 2 });
    const [otherId] = Object.entries(loadRegistry()).find(([, e]) => e.toplevel === other)!;
    expect(event.repoId).toBe(otherId);
    expect(JSON.stringify(event)).not.toContain(root);
  });

  it("is retained while lines survive in one, also when the other had more and lost them all", async () => {
    const other = newRepo("other");
    session("a", repo);
    registerRepoFromCwd(other, now());
    edit("a", repo, "a.txt", 3);
    commit(repo);
    edit("a", other, "b.txt", 5);
    commit(other);
    git(other, "rm", "-q", "b.txt");
    commit(other);
    await sweep();

    const later = new Date(START + 5 * DAY).toISOString();
    const [swept] = await sweepAttributedSurvival(later);
    expect(swept!.event).toMatchObject({ fate: "retained", linesAuthored: 8, linesSurviving: 3 });
  });

  it("is graded where it can be while the other repository is away, and then as a whole", async () => {
    const other = newRepo("other");
    session("a", repo);
    registerRepoFromCwd(other, now());
    edit("a", other, "a.txt", 5);
    commit(other);
    edit("a", repo, "a.txt", 3);
    commit(repo);
    await sweep();
    renameSync(other, join(root, "away"));

    const later = new Date(START + 5 * DAY).toISOString();
    const grade = async (): Promise<Record<string, unknown>[]> => {
      const swept = await sweepAttributedSurvival(later);
      for (const { event, pendingPath } of swept) {
        markPendingEmitted(pendingPath, event.rung!, event.eventId);
      }
      return swept.map(({ event }) => ({ ...event }));
    };
    expect(await grade()).toMatchObject([
      { fate: "retained", linesAuthored: 3, linesSurviving: 3, commitsChecked: 1 },
    ]);
    const asked = vi.spyOn(performance, "now");
    expect(await grade()).toEqual([]);
    // The time is read before git is asked: at the start, and for a record that is graded.
    expect(asked).toHaveBeenCalledTimes(1);
    asked.mockRestore();
    renameSync(join(root, "away"), other);
    expect(await grade()).toMatchObject([
      { fate: "retained", linesAuthored: 8, linesSurviving: 8, commitsChecked: 2 },
    ]);
    renameSync(other, join(root, "away"));
    expect(await grade()).toEqual([]);
  });

  it.each([
    ["comes back", { away: true }],
    ["goes away", { away: false }],
  ])("is graded as a whole when the other repository %s while git is at work", async (_what, how) => {
    const other = newRepo("other");
    session("a", repo);
    registerRepoFromCwd(other, now());
    const work = [
      { folder: other, count: 5 },
      { folder: repo, count: 3 },
    ];
    for (const { folder, count } of how.away ? work : work.reverse()) {
      edit("a", folder, "a.txt", count);
      commit(folder);
      await sweep();
    }
    const away = join(root, "away");
    if (how.away) renameSync(other, away);
    const [from, to] = how.away ? [away, other] : [other, away];
    standInForGit(root, `case "$*" in *blame*) [ -d '${from}' ] && mv '${from}' '${to}';; esac
      real_git "$@"`);

    const later = new Date(START + 5 * DAY).toISOString();
    const grade = async (): Promise<unknown[]> => {
      const swept = await sweepAttributedSurvival(later);
      for (const { event, pendingPath } of swept) {
        markPendingEmitted(pendingPath, event.rung!, event.eventId);
      }
      return swept.map(({ event }) => event.linesAuthored);
    };
    expect(await grade()).toEqual([3]);
    restoreGit();
    if (!how.away) renameSync(away, other);
    expect(await grade()).toEqual([8]);
    expect(await grade()).toEqual([]);
  });


  it("is graded where it can be when the other work is on no branch any more", async () => {
    const other = newRepo("other");
    session("a", repo);
    registerRepoFromCwd(other, now());
    edit("a", repo, "a.txt", 3);
    commit(repo);
    edit("a", other, "a.txt", 5);
    commit(other);
    await sweep();
    git(other, "reset", "-q", "--hard", "HEAD~1");

    const later = new Date(START + 5 * DAY).toISOString();
    const [{ event }] = (await sweepAttributedSurvival(later)) as [SweptLineSurvival];
    expect(event).toMatchObject({ fate: "retained", linesAuthored: 3, linesSurviving: 3, commitsChecked: 1 });
  });
});

describe("a commit under one with an old date", () => {
  /** What a rebase with `--committer-date-is-author-date` can put on top. */
  function replayOldWork(folder: string): void {
    writeFileSync(join(folder, "old.txt"), "old\n");
    git(folder, "add", "-A");
    const age = 200 * 24 * 60;
    minute -= age;
    git(folder, "commit", "-q", "-m", "old");
    minute += age;
  }

  it.each([["on a branch that was walked", false], ["on a new branch", true]])(
    "is credited %s",
    async (_, isNew) => {
      session("a", repo);
      await sweep();
      if (isNew) git(repo, "checkout", "-q", "-b", "topic");
      edit("a", repo, "a.txt", 3);
      const own = commit(repo);
      replayOldWork(repo);
      await sweep();
      expect(credit()).toEqual({ a: [`${own} a.txt 3`] });
    },
  );

  it("is credited when no folder has made it", async () => {
    git(repo, "worktree", "add", "-q", "-b", "other", join(root, "other"));
    session("a", repo);
    await sweep();
    edit("a", repo, "a.txt", 3);
    const own = commit(repo);
    replayOldWork(repo);
    rmSync(join(repo, ".git", "logs"), { recursive: true });
    await sweep();
    expect(credit()).toEqual({ a: [`${own} a.txt 3`] });
  });

  it("is credited on a branch whose folder is removed before a sweep", async () => {
    session("a", repo);
    await sweep();
    const folder = join(root, "topic");
    git(repo, "worktree", "add", "-q", "-b", "topic", folder);
    session("a", folder);
    edit("a", folder, "a.txt", 3);
    const own = commit(folder);
    replayOldWork(folder);
    git(repo, "worktree", "remove", folder);
    await sweep();
    expect(credit()).toEqual({ a: [`${own} a.txt 3`] });
  });

  it.each(["on top", "in between"])("is not credited here when it was pulled with the old one %s", async (where) => {
    git(root, "init", "-q", "-b", "main", "--bare", "hub");
    git(repo, "remote", "add", "origin", join(root, "hub"));
    git(repo, "push", "-q", "-u", "origin", "main");
    git(root, "clone", "-q", "hub", "away");
    const away = join(root, "away");
    git(away, "config", "user.email", "t@t.t");
    git(away, "config", "user.name", "t");
    session("a", repo);
    await sweep();
    edit("a", repo, "a.txt", 3);
    git(repo, "stash", "-q", "-u");
    writeFileSync(join(away, "a.txt"), "by hand 1\nby hand 2\n");
    commit(away);
    replayOldWork(away);
    if (where === "in between") {
      writeFileSync(join(away, "a.txt"), "by hand 1\nby hand 2\nby hand 3\n");
      commit(away);
    }
    git(away, "push", "-q", "origin", "main");
    git(repo, "pull", "-q", "--ff-only");
    await sweep();
    expect(credit()).toEqual({});
  });

  it("is not credited here when it was fetched beside twenty branches that were pushed", async () => {
    git(root, "init", "-q", "-b", "main", "--bare", "hub");
    git(repo, "remote", "add", "origin", join(root, "hub"));
    for (let n = 0; n < 20; n += 1) {
      const own = git(repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", `${n}`);
      git(repo, "branch", "-q", `pushed-${n}`, own);
    }
    git(repo, "push", "-q", "--all", "-u", "origin");
    git(root, "clone", "-q", "hub", "away");
    const away = join(root, "away");
    git(away, "config", "user.email", "t@t.t");
    git(away, "config", "user.name", "t");
    session("a", repo);
    await sweep();
    edit("a", repo, "b.txt", 3);
    git(repo, "stash", "-q", "-u");
    writeFileSync(join(away, "b.txt"), "by hand\n");
    commit(away);
    git(away, "push", "-q", "origin", "main");
    edit("a", repo, "c.txt", 2);
    commit(repo);
    git(repo, "pull", "-q", "--rebase");
    await sweep();
    expect(credit()).toEqual({ a: [`${git(repo, "rev-parse", "HEAD")} c.txt 2`] });
  });

  it("is listed without the old one", async () => {
    const base = git(repo, "rev-parse", "HEAD");
    edit("a", repo, "a.txt", 3);
    const own = commit(repo);
    replayOldWork(repo);
    const listed = await listCommits(repo, base, "main", 30, new AbortController().signal);
    expect(listed?.map(({ sha }) => sha)).toEqual([own]);
  });
});

describe("an edit that was undone", () => {
  /** A line that nobody's session wrote. */
  function byHand(file: string): void {
    appendFileSync(join(repo, file), `by hand ${minute}\n`);
  }

  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());

  /** A sweep at the time that it is here. */
  async function look(): Promise<void> {
    minute += 1;
    vi.setSystemTime(now());
    await sweep();
  }

  it.each([
    ["checkout", "--", "a.txt"],
    ["reset", "-q", "--hard"],
  ])("does not count for a later commit of the file: git %s", async (...undo) => {
    session("a", repo);
    await look();
    edit("a", repo, "a.txt", 3);
    edit("a", repo, "b.txt", 2);
    await look();
    git(repo, ...undo);
    await look();
    byHand("a.txt");
    const own = commit(repo);
    await look();
    // The new file is left by both, and counts as before.
    expect(credit()).toEqual({ a: [`${own} b.txt 2`] });
    edit("a", repo, "a.txt", 1);
    const next = commit(repo);
    await look();
    expect(credit().a).toContain(`${next} a.txt 1`);
  });

  it("does not count when it made a file in a new folder", async () => {
    session("a", repo);
    mkdirSync(join(repo, "new"));
    edit("a", repo, "new/a.txt", 3);
    edit("a", repo, "new/b.txt", 2);
    await look();
    git(repo, "clean", "-f", "-d", "-q");
    await look();
    mkdirSync(join(repo, "new"));
    byHand("new/a.txt");
    commit(repo);
    await look();
    expect(credit()).toEqual({});
    edit("a", repo, "new/a.txt", 2);
    const next = commit(repo);
    await look();
    expect(credit()).toEqual({ a: [`${next} new/a.txt 2`] });
  });

  it("counts while a stash can bring it back, and not once that is dropped", async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    await look();
    git(repo, "stash", "-q");
    await look();
    git(repo, "stash", "pop", "-q");
    const own = commit(repo);
    await look();
    expect(credit()).toEqual({ a: [`${own} a.txt 3`] });

    edit("a", repo, "a.txt", 2);
    await look();
    git(repo, "stash", "-q");
    await look();
    git(repo, "stash", "drop", "-q");
    await look();
    byHand("a.txt");
    commit(repo);
    await look();
    expect(credit()).toEqual({ a: [`${own} a.txt 3`] });
  });

  it("counts when it stays through many sweeps before it is committed", async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    mkdirSync(join(repo, "new"));
    edit("a", repo, "new/b.txt", 2);
    for (let n = 0; n < 3; n += 1) await look();
    byHand("c.txt");
    git(repo, "add", "-A");
    await look();
    const own = commit(repo);
    await look();
    expect(credit()).toEqual({ a: [`${own} a.txt 3`, `${own} new/b.txt 2`] });
  });

  it("counts in a file that was renamed, and in a new one that git is told not to show", async () => {
    session("a", repo);
    git(repo, "config", "status.showUntrackedFiles", "no");
    for (let n = 0; n < 20; n += 1) byHand("a.txt");
    commit(repo);
    edit("a", repo, "new.txt", 2);
    edit("a", repo, "a.txt", 3);
    git(repo, "mv", "a.txt", "moved.txt");
    await look();
    const own = commit(repo);
    await look();
    expect(credit()).toEqual({ a: [`${own} moved.txt 3`, `${own} new.txt 2`] });
  });

  it("counts when its time is that of the request, which can have waited for a yes", async () => {
    session("a", repo, "antigravity");
    edit("a", repo, "a.txt", 3);
    const text = readFileSync(join(repo, "a.txt"), "utf8");
    await look();
    git(repo, "checkout", "--", "a.txt");
    await look();
    writeFileSync(join(repo, "a.txt"), text);
    const own = commit(repo);
    await look();
    expect(credit()).toEqual({ a: [`${own} a.txt 3`] });
  });

  it("counts when a rebase that stopped has it, and its branch is squashed later", async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "side");
    byHand("a.txt");
    commit(repo);
    git(repo, "checkout", "-q", "main");
    byHand("a.txt");
    commit(repo);
    git(repo, "checkout", "-q", "side");
    await look();
    expect(() => git(repo, "rebase", "main")).toThrow();
    writeFileSync(join(repo, "a.txt"), "");
    edit("a", repo, "a.txt", 4);
    await look();
    commit(repo);
    git(repo, "rebase", "--continue");
    await look();
    git(repo, "reset", "-q", "--soft", "main");
    const own = commit(repo);
    await look();
    expect(credit()).toEqual({ a: [`${own} a.txt 4`] });
  });

  it("counts in a file that git was told to ignore for a while", async () => {
    session("a", repo);
    mkdirSync(join(repo, "lib"));
    edit("a", repo, "lib/x.txt", 3);
    await look();
    const exclude = join(repo, ".git", "info", "exclude");
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(exclude, "lib/\n");
    await look();
    writeFileSync(exclude, "");
    const own = commit(repo);
    await look();
    expect(credit()).toEqual({ a: [`${own} lib/x.txt 3`] });
  });

  it("counts when a commit's hook puts it away while the commit is made", async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    await look();
    const text = readFileSync(join(repo, "a.txt"), "utf8");
    byHand("b.txt");
    git(repo, "add", "b.txt");
    git(repo, "checkout", "--", "a.txt");
    await look();
    git(repo, "commit", "-q", "-m", "b");
    writeFileSync(join(repo, "a.txt"), text);
    await look();
    const own = commit(repo);
    await look();
    expect(credit()).toEqual({ a: [`${own} a.txt 3`] });
  });
});

describe("a commit that is made while a sweep is at work", () => {
  const moments = ["worktree list", "for-each-ref", " log ", "--numstat", " status "].flatMap((at) => [
    ["before", at],
    ["after", at],
  ]);

  /** A sweep in which `late.txt` is committed, and two more. Returns that commit. */
  async function commitLate(when: string | undefined, at: string | undefined): Promise<string> {
    edit("a", repo, "late.txt", 3);
    git(repo, "add", "-A");
    minute += 1;
    const done = join(root, "done");
    standInForGit(
      root,
      `late() { : > '${done}'; GIT_AUTHOR_DATE='${now()}' GIT_COMMITTER_DATE='${now()}' real_git -C '${repo}' commit -q -m late; }
case "$*" in *"${at}"*) [ -e '${done}' ] || ${when === "before" ? "late" : "{ real_git \"$@\"; late; exit; }"};; esac
real_git "$@"`,
    );
    await sweep();
    restoreGit();
    expect(existsSync(done)).toBe(true);
    await sweep();
    await sweep();
    return git(repo, "rev-parse", "HEAD");
  }

  it.each(moments)("keeps its credit: %s %s", async (when, at) => {
    session("a", repo);
    git(repo, "worktree", "add", "-q", "-b", "side", join(root, "tree"));
    edit("a", repo, "a.txt", 2);
    commit(repo);
    await sweep();
    edit("a", repo, "a.txt", 1);
    commit(repo);
    const late = await commitLate(when, at);
    expect(credit().a).toContain(`${late} late.txt 3`);
    expect(credit().a).toHaveLength(3);
  });

  it.each(moments)("keeps all of it when it takes the place of another: %s %s", async (when, at) => {
    session("a", repo);
    edit("a", repo, "new.txt", 5);
    commit(repo);
    await sweep();
    git(repo, "reset", "-q", "--soft", "HEAD~1");
    // So that it is looked for in all that was committed since the first.
    edit("a", repo, "a.txt", 1);
    const late = await commitLate(when, at);
    expect(credit()).toEqual({ a: [`${late} a.txt 1`, `${late} late.txt 3`, `${late} new.txt 5`] });
  });

  it("keeps its credit in a worktree that is made meanwhile", async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 2);
    commit(repo);
    await sweep();
    const [tree, text, done] = [join(root, "tree"), join(root, "text"), join(root, "done")];
    minute += 1;
    const made = now();
    mkdirSync(tree);
    edit("a", tree, "b.txt", 3);
    renameSync(join(tree, "b.txt"), text);
    rmSync(tree, { recursive: true });
    minute += 1;
    standInForGit(
      root,
      `in_tree() { real_git -C '${tree}' "$@"; }
late() {
  : > '${done}'
  GIT_COMMITTER_DATE='${made}' real_git -C '${repo}' worktree add -q -b side '${tree}'
  mv '${text}' '${tree}/b.txt'
  in_tree add -A
  GIT_AUTHOR_DATE='${now()}' GIT_COMMITTER_DATE='${now()}' in_tree commit -q -m late
}
case "$*" in *for-each-ref*) [ -e '${done}' ] || late;; esac
real_git "$@"`,
    );
    await sweep();
    restoreGit();
    await sweep();
    expect(credit().a).toContain(`${git(tree, "rev-parse", "HEAD")} b.txt 3`);
  });
});

describe("a session whose commits are not all on one branch", () => {
  beforeEach(() => session("a", repo));

  async function graded(): Promise<unknown[]> {
    const later = new Date(START + 5 * DAY).toISOString();
    return (await sweepAttributedSurvival(later)).map(({ event }) => [
      event.linesSurviving,
      event.linesAuthored,
      event.commitsChecked,
    ]);
  }

  /** Every fifth line of what `count` lines were added to `file` is another now. */
  function reworked(file: string, count: number): void {
    const lines = readFileSync(file, "utf8").split("\n");
    const first = lines.length - 1 - count;
    writeFileSync(file, lines.map((line, n) => (n >= first && (n - first) % 5 === 0 && line !== "" ? `${line} changed` : line)).join("\n"));
  }

  it("is graded on each of them", async () => {
    edit("a", repo, "a.txt", 10);
    commit(repo);
    await sweep();
    git(repo, "branch", "feature");
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    edit("a", repo, "b.txt", 5);
    commit(repo);
    await sweep();
    expect(await graded()).toEqual([[15, 15, 2]]);
  });

  it("is graded without a commit that was undone and written again", async () => {
    edit("a", repo, "a.txt", 10);
    commit(repo);
    await sweep();
    git(repo, "reset", "-q", "HEAD~1");
    const file = join(repo, "a.txt");
    writeFileSync(file, `${readFileSync(file, "utf8").split("\n").slice(0, 8).join("\n")}\n`);
    edit("a", repo, "a.txt", 3);
    commit(repo);
    await sweep();
    expect(await graded()).toEqual([[10, 10, 1]]);
  });

  it("is graded without the commits that were squashed and reworked", async () => {
    for (let n = 0; n < 7; n += 1) {
      edit("a", repo, "a.txt", 10);
      commit(repo);
    }
    await sweep();
    git(repo, "reset", "-q", "--soft", "HEAD~7");
    reworked(join(repo, "a.txt"), 70);
    edit("a", repo, "a.txt", 0);
    commit(repo);
    await sweep();
    expect(await graded()).toEqual([[70, 70, 1]]);
  });

  it("is graded without a commit of a deleted branch that landed reworked", async () => {
    git(repo, "checkout", "-q", "-b", "topic");
    edit("a", repo, "a.txt", 10);
    commit(repo);
    edit("a", repo, "b.txt", 30);
    commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "-b", "server", "main");
    git(repo, "merge", "-q", "--ff-only", "topic~1");
    git(repo, "merge", "-q", "--squash", "topic");
    reworked(join(repo, "b.txt"), 30);
    git(repo, "config", "user.email", "server@example.com");
    commit(repo);
    git(repo, "branch", "-q", "-D", "topic");
    await sweep();
    const [[surviving, authored]] = (await graded()) as [[number, number]];
    expect(surviving).toBe(authored);
  });

  it("is graded on the recorded branch before another that has its commits", async () => {
    git(repo, "checkout", "-q", "-b", "work");
    for (let n = 0; n < 5; n += 1) {
      edit("a", repo, `f${n}.txt`, 1);
      commit(repo);
    }
    await sweep();
    git(repo, "reset", "-q", "--hard", "main");
    edit("a", repo, "z.txt", 10);
    commit(repo);
    await sweep();
    git(repo, "branch", "backup");
    git(repo, "rm", "-q", "z.txt");
    commit(repo);
    await sweep();
    expect(await graded()).toEqual([[0, 10, 1]]);
  });

  it("is graded right when git once fails to say that its branch has a commit", async () => {
    git(repo, "checkout", "-q", "-b", "work");
    edit("a", repo, "a.txt", 5);
    commit(repo);
    edit("a", repo, "z.txt", 10);
    const lost = commit(repo);
    await sweep();
    git(repo, "branch", "backup");
    git(repo, "rm", "-q", "z.txt");
    commit(repo);
    await sweep();
    standInForGit(root, `case "$*" in *"merge-base --is-ancestor ${lost}"*)
      [ -e '${root}/asked' ] || { : > '${root}/asked'; exit 1; };; esac
      real_git "$@"`);
    expect(await graded()).toEqual([[5, 15, 2]]);
  });

  it("is not graded by a part when its commits have too many files together", async () => {
    git(repo, "branch", "other");
    for (let n = 0; n < 101; n += 1) edit("a", repo, `f${n}.txt`, 1);
    commit(repo);
    edit("a", repo, "z.txt", 2);
    commit(repo);
    await sweep();
    git(repo, "branch", "-f", "other", "main");
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    git(repo, "rm", "-q", "f*.txt");
    commit(repo);
    await sweep();
    expect(await sweepAttributedSurvival(new Date(START + 5 * DAY).toISOString())).toMatchObject([
      { event: { fate: "unknown", linesAuthored: 103 } },
    ]);
  });

  it("is graded in the next sweep when git breaks off between two of them", async () => {
    for (const file of ["a.txt", "b.txt", "c.txt"]) {
      edit("a", repo, file, 5);
      commit(repo);
    }
    await sweep();
    standInForGit(root, `case "$*" in *merge-base*) echo x >> '${root}/asked'
      [ "$(wc -l < '${root}/asked')" -eq 3 ] && kill -9 $$;; esac
      real_git "$@"`);
    expect(await graded()).toEqual([]);
    expect(await graded()).toEqual([[15, 15, 3]]);
  });

  it("takes no more git than its limits allow when most are nowhere", async () => {
    edit("a", repo, "a.txt", 5);
    const there = { sha: commit(repo), files: [{ path: "a.txt", added: 5 }] };
    const nowhere = Array.from({ length: 99 }, (_, n) => ({
      sha: n.toString(16).padStart(40, "a"),
      files: [{ path: "b.txt", added: 1 }],
    }));
    standInForGit(root, `echo x >> '${root}/asked'; real_git "$@"`);
    const parts = await captureSurvivalByBranch(repo, "main", [there, ...nowhere]);
    expect(parts).toEqual([{
      commits: [there],
      result: { fate: "retained", linesSurviving: 5, filesGoneFromTip: 0 },
    }, expect.objectContaining({ result: expect.objectContaining({ fate: "unreachable" }) })]);
    expect(readFileSync(join(root, "asked"), "utf8").length / 2).toBeLessThan(250);
  });

  it("is graded as thrown away when no branch has any of them", async () => {
    git(repo, "checkout", "-q", "-b", "topic");
    for (const file of ["a.txt", "b.txt"]) {
      edit("a", repo, file, 5);
      commit(repo);
    }
    await sweep();
    git(repo, "checkout", "-q", "main");
    git(repo, "branch", "-q", "-D", "topic");
    const later = new Date(START + 5 * DAY).toISOString();
    expect(await sweepAttributedSurvival(later)).toMatchObject([
      { event: { fate: "unreachable", linesAuthored: 10, commitsChecked: 2 } },
    ]);
  });
});

describe("a survival record that is damaged", () => {
  const sent = (): string[] =>
    readFileSync(eventsLogPath(), "utf8")
      .split("\n")
      .filter((line) => line.includes("session.linesurvival"))
      .map((line) => (JSON.parse(line) as SessionEvent).sessionId);
  const recordOf = (sessionId: string): string => {
    const name = readdirSync(survivalPendingDir()).find((each) =>
      readFileSync(join(survivalPendingDir(), each), "utf8").includes(`"sessionId":"${sessionId}"`),
    );
    return join(survivalPendingDir(), name!);
  };

  beforeEach(async () => {
    for (const id of ["a", "b", "c"]) {
      session(id, repo);
      edit(id, repo, `${id}.txt`, 3);
      commit(repo);
    }
    await sweep();
    vi.stubEnv("SEORAK_SURVIVAL_AGE_DAYS", "0");
  });
  afterEach(() => void vi.unstubAllEnvs());

  it.each([
    ["a negative count", (commit: PendingCommit) => (commit.added = -3)],
    ["half a line", (commit: PendingCommit) => (commit.files[0]!.added = 1.5)],
    ["more lines than its commit", (commit: PendingCommit) => (commit.files[0]!.added = 300)],
    ["no number of its commit", (commit: PendingCommit) => delete (commit as { added?: number }).added],
  ])("holds up no other when its commit has %s, stays and is named once", async (_what, damage) => {
    for (const id of ["a", "b", "c"]) {
      const path = recordOf(id);
      const record = JSON.parse(readFileSync(path, "utf8")) as AttributionPending;
      if (id !== "b") damage(record.commits[0]!);
      writeFileSync(path, JSON.stringify(record));
    }
    const damaged = [recordOf("a"), recordOf("c")].map((path) => readFileSync(path, "utf8"));
    await sweep();
    await sweep();
    expect(sent()).toEqual(["b"]);
    expect(errors.filter((line) => line.includes("is damaged"))).toHaveLength(2);
    expect([recordOf("a"), recordOf("c")].map((path) => readFileSync(path, "utf8"))).toEqual(damaged);
  });

  it.each([
    ["the version of a newer Seorak", { version: 3 }],
    ["no time of its last commit", { lastCommitAt: null }],
    ["no list of commits", { commits: null }],
    ["no version", { version: undefined }],
  ])("stays when it has %s, and is named once", async (_what, damage) => {
    const path = recordOf("a");
    const text = JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...damage });
    writeFileSync(path, text);
    await sweep();
    await sweep();
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(errors.filter((line) => line.includes(path))).toHaveLength(1);
    expect(sent().sort()).toEqual(["b", "c"]);
  });

  it.each([
    ["no time of its last commit", (whole: string) => whole.replace(/"lastCommitAt":\d+/, '"lastCommitAt":null')],
    ["only impossible numbers", (whole: string) => whole.replace(/"added":\d+/g, '"added":-1')],
  ])("stays when it has %s and its commit is taken away, which waits for the repair", async (_what, damage) => {
    const path = recordOf("a");
    const whole = readFileSync(path, "utf8");
    const [{ sha }] = (JSON.parse(whole) as { commits: [{ sha: string }] }).commits;
    const away = { ...JSON.parse(whole), commits: [], replaced: [sha] };
    writeFileSync(path, damage(whole));
    expect(recordAttributionPending(away)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(damage(whole));
    writeFileSync(path, whole);
    expect(recordAttributionPending(away)).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it("goes when it is of the first version, which the walk replaces", async () => {
    const path = recordOf("a");
    writeFileSync(path, readFileSync(path, "utf8").replace('"version":2', '"version":1'));
    await sweep();
    expect(existsSync(path)).toBe(false);
    expect(errors).toEqual([]);
  });

  it("is not written over when a newer Seorak wrote it, and what is new waits for that one", async () => {
    const path = recordOf("a");
    const whole = readFileSync(path, "utf8");
    const newer = whole.replace('"version":2', '"version":3');
    writeFileSync(path, newer);
    edit("a", repo, "more.txt", 2);
    const next = commit(repo);
    await sweep();
    expect(readFileSync(path, "utf8")).toBe(newer);
    writeFileSync(path, whole);
    await sweep();
    expect(credit().a).toHaveLength(2);
    expect(credit().a).toContain(`${next} more.txt 2`);
  });

  const sound = { sha: "1", added: 10, contested: 4, files: [{ path: "a.txt", added: 6 }] };
  it.each([
    ["more lines than its commit added", { files: [{ path: "a.txt", added: 11 }], contested: 0 }],
    ["more lines than its commit added, with the contested ones", { contested: 5 }],
    ["fewer contested lines than none", { contested: -1 }],
    ["no number of contested lines", { contested: null }],
    ["fewer lines in a file than none", { files: [{ path: "a.txt", added: -1 }] }],
    ["a text for the lines of its commit", { added: "10" }],
    ["a file without a path", { files: [{ added: 6 }] }],
    ["no list of files", { files: null }],
    ["no commit id", { sha: null }],
  ])("is read without a commit that has %s", (_what, damage) => {
    const record = JSON.parse(readFileSync(recordOf("a"), "utf8")) as AttributionPending;
    const commits = [{ ...sound, sha: "2", ...damage }, sound];
    expect(parsePending({ ...record, commits })?.commits).toEqual([sound]);
  });

  it("holds up no other when its event is refused", async () => {
    const path = recordOf("a");
    writeFileSync(path, readFileSync(path, "utf8").replace(/"repoId":"\w+"/, '"repoId":"x"'));
    const refused = readFileSync(path, "utf8");
    await sweep();
    expect(sent().sort()).toEqual(["b", "c"]);
    expect(errors.join()).toContain("1 session check(s) could not be recorded");
    expect(readFileSync(path, "utf8")).toBe(refused); // not marked as sent
  });

  it("stays when it is cut off, and is named once", async () => {
    const path = recordOf("a");
    const text = readFileSync(path, "utf8").slice(0, 100);
    writeFileSync(path, text);
    await sweep();
    expect(readFileSync(path, "utf8")).toBe(text);
    await sweep();
    expect(errors.filter((line) => line.includes(path))).toHaveLength(1);
    expect(sent().sort()).toEqual(["b", "c"]);

    // For as long as a whole one would.
    const old = (Date.now() - 91 * DAY) / 1000;
    utimesSync(path, old, old);
    await sweep();
    expect(existsSync(path)).toBe(false);
  });

  it("stays when it is cut off and its session only loses credit, which waits", () => {
    const path = recordOf("a");
    const record = JSON.parse(readFileSync(path, "utf8")) as AttributionPending;
    writeFileSync(path, "{");
    const [{ sha }] = record.commits as [PendingCommit];
    expect(recordAttributionPending({ ...record, commits: [], replaced: [sha] })).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("{");
  });

  it("stays when it is cut off before its event is noted as sent", async () => {
    const [{ event, pendingPath }] = (await sweepAttributedSurvival(now())) as [SweptLineSurvival];
    writeFileSync(pendingPath, "{");
    markPendingEmitted(pendingPath, event.rung!, event.eventId);
    expect(readFileSync(pendingPath, "utf8")).toBe("{");
  });

  it("gives way to new credit of its session when it is cut off", async () => {
    writeFileSync(recordOf("a"), "{");
    edit("a", repo, "a.txt", 2);
    const sha = commit(repo);
    await sweep();
    expect(JSON.parse(readFileSync(recordOf("a"), "utf8"))).toMatchObject({ commits: [{ sha }] });
    const [kept] = readdirSync(survivalPendingDir()).filter((name) => name.includes(".unusable-"));
    expect(readFileSync(join(survivalPendingDir(), kept!), "utf8")).toBe("{");
  });

  it("is not sent again without a commit whose numbers cannot be, and is kept when it grows", async () => {
    edit("a", repo, "a.txt", 2);
    commit(repo);
    await sweep();
    minute += (4 * DAY) / MINUTE;
    await sweep();
    const times = sent().length;
    const path = recordOf("a");
    const record = JSON.parse(readFileSync(path, "utf8")) as AttributionPending;
    const [first, second] = record.commits as [PendingCommit, PendingCommit];
    const text = JSON.stringify({ ...record, commits: [{ ...first, added: -1 }, second] });
    writeFileSync(path, text);
    await sweep();
    expect(sent()).toHaveLength(times);
    expect(errors.filter((line) => line.includes(path))).toHaveLength(1);
    expect(readFileSync(path, "utf8")).toBe(text);

    edit("a", repo, "a.txt", 1);
    const third = commit(repo);
    await sweep();
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ commits: [second, { sha: third }] });
    minute += (4 * DAY) / MINUTE;
    for (const _again of [1, 2]) await sweep();
    expect(sent()).toHaveLength(times); // what was sent has more in it
    const [kept] = readdirSync(survivalPendingDir()).filter((name) => name.includes(".unusable-"));
    expect(readFileSync(join(survivalPendingDir(), kept!), "utf8")).toBe(text);
  });
});

describe("a survival record that two daemons grade at once", () => {
  type Daemon = Pick<
    typeof import("../src/survival.ts"),
    "sweepAttributedSurvival" | "markPendingEmitted"
  >;
  const one: Daemon = { sweepAttributedSurvival, markPendingEmitted };
  /** Another process: what one has in memory the other does not know. */
  let two: Daemon;
  const later = (minutes: number): string =>
    new Date(START + 5 * DAY + minutes * MINUTE).toISOString();
  const grade = async (daemon: Daemon, at: string): Promise<SweptLineSurvival[]> =>
    (await daemon.sweepAttributedSurvival(at)).filter(({ event }) => event.rung === "3d");
  /** The sweep's own order: first the event is on the disk, then it is noted as sent. */
  const send = (daemon: Daemon, swept: SweptLineSurvival[]): void => {
    for (const { event, pendingPath } of swept) {
      log({ ...event });
      daemon.markPendingEmitted(pendingPath, event.rung!, event.eventId);
    }
  };
  /** What a store has of the events: one for each id. */
  const stored = (): SessionLineSurvivalEvent[] => {
    const events = readFileSync(eventsLogPath(), "utf8")
      .split("\n")
      .filter((line) => line.includes("session.linesurvival"))
      .map((line) => JSON.parse(line) as SessionLineSurvivalEvent);
    return [...new Map(events.reverse().map((event) => [event.eventId, event])).values()];
  };

  beforeEach(async () => {
    vi.resetModules();
    two = await import("../src/survival.ts");
    expect(two.markPendingEmitted).not.toBe(markPendingEmitted);
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    commit(repo);
    await sweep();
  });

  it("is sent with one id, and then no more", async () => {
    const [first, second] = [await grade(one, later(0)), await grade(two, later(1))];
    expect([first.length, second.length]).toEqual([1, 1]);
    send(one, first);
    send(two, second);
    expect(stored()).toHaveLength(1);
    expect([...(await grade(one, later(60))), ...(await grade(two, later(60)))]).toEqual([]);
  });

  it("stays owed for the one that was ended before it had sent it", async () => {
    await grade(one, later(0));
    const [again] = await grade(two, later(1));
    expect(again?.event.linesAuthored).toBe(3);
  });

  it("is sent as a whole when it grows for one of them after the other has read it", async () => {
    const old = await grade(one, later(0));
    edit("a", repo, "b.txt", 2);
    commit(repo);
    await sweep();
    send(two, await grade(two, later(1)));
    send(one, old); // which notes the smaller one as the last that was sent
    send(two, await grade(two, later(60)));
    expect(stored().map((event) => event.linesAuthored).sort()).toEqual([3, 5]);
    expect(await grade(one, later(120))).toEqual([]);
    expect(records()[0]!.commits).toHaveLength(2);
  });
});

it.each([
  ["fails", "exit 128"],
  ["is killed", "kill -9 $$"],
])("is graded on its own branch when git %s once as it is asked about that", async (_how, end) => {
  session("a", repo);
  git(repo, "checkout", "-q", "-b", "side");
  edit("a", repo, "a.txt", 3);
  commit(repo);
  await sweep();
  // The lines are gone from the default branch, which has the commit as well.
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "-q", "--ff-only", "side");
  git(repo, "rm", "-q", "a.txt");
  commit(repo, "-m", "drop it");
  standInForGit(root, `case "$*" in *merge-base*) [ -e '${root}/once' ] || { : > '${root}/once'; ${end}; };; esac
    real_git "$@"`);
  const later = new Date(START + 5 * DAY).toISOString();
  expect(await sweepAttributedSurvival(later)).toMatchObject([
    { event: { fate: "retained", linesSurviving: 3 } },
  ]);
});

it.each([
  ["a list that is null", null],
  ["a list with a null in it", [null]],
  ["an edit without a time", [{ sessionId: "a" }]],
  ["an edit without a session", [{ at: 1 }]],
])("credits a commit when ledger.json has %s", async (_what, list) => {
  session("a", repo);
  await sweep();
  const path = join(root, "state", "ledger.json");
  const ledger = JSON.parse(readFileSync(path, "utf8")) as FileTouchLedger;
  writeFileSync(path, JSON.stringify({ ...ledger, touches: { ["f".repeat(64)]: list } }));
  expect(Object.values(loadLedger().touches).flat()).toEqual([]);
  resetLedgerCache();
  edit("a", repo, "a.txt", 3);
  const sha = commit(repo);
  await sweep();
  expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
});

describe("a file of the credit that this version cannot use", () => {
  const aside = (): string[] =>
    readdirSync(process.env.SEORAK_DIR!).filter((name) => name.includes(".unusable-"));
  const newer = (path: string): void => {
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), version: 3 }));
  };

  beforeEach(async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    commit(repo);
    await sweep();
  });

  it.each([
    ["the state of the commits", commitWatchStatePath],
    ["the edits", ledgerPath],
    ["the checkpoint of the edits before", ledgerBackupPath],
  ])("stays where it is when it is newer, and nobody is credited: %s", async (_, pathOf) => {
    const before = credit();
    if (pathOf === ledgerBackupPath) renameSync(ledgerPath(), ledgerBackupPath());
    newer(pathOf());
    const text = readFileSync(pathOf(), "utf8");
    resetLedgerCache();
    edit("a", repo, "b.txt", 2);
    const second = commit(repo);
    for (const _again of [1, 2]) await sweep();
    expect(readFileSync(pathOf(), "utf8")).toBe(text);
    expect(errors).toEqual([`[seorak/collector] ${pathOf()} is from a newer Seorak, so new commits go without credit`]);
    expect(credit()).toEqual(before);
    expect(creditFilesOnHold()).toEqual({ unreadable: [], newer: [pathOf()] });
    expect(aside()).toEqual([]);
    rmSync(pathOf());
    await sweep();
    expect(credit()).toEqual({ a: [...before.a!, `${second} b.txt 2`].sort() });
  });

  it.each([
    ["the state of the commits", commitWatchStatePath, "{cut"],
    ["the state of the commits", commitWatchStatePath, '{"version":1}'],
    ["the edits", ledgerPath, "{cut"],
    ["the edits", ledgerPath, '{"version":2,"generation":0,"offset":9999}'],
  ])("is kept once beside the new one when it is damaged: %s", async (_, pathOf, text) => {
    const path = pathOf();
    // The edits are nowhere but in the checkpoints.
    edit("a", repo, "b.txt", 2);
    await sweep();
    await syncLedger(Date.now(), { saves: "both" });
    rmSync(eventsLogPath());
    writeFileSync(resolveEventLogPathContext().generation, "1");
    writeFileSync(path, text);
    resetLedgerCache();
    const both = commit(repo, "--amend", "--no-edit");
    // As after a sweep that was stopped before it saved.
    for (const _again of [1, 2]) [loadWatchState(), loadLedger()];
    expect(readFileSync(path, "utf8")).toBe(text);
    for (const _again of [1, 2]) await sweep();
    expect(credit()).toEqual({ a: [`${both} a.txt 3`, `${both} b.txt 2`] });
    const [kept, ...more] = aside();
    expect(more).toEqual([]);
    expect(readFileSync(join(process.env.SEORAK_DIR!, kept!), "utf8")).toBe(text);
    expect(statSync(join(process.env.SEORAK_DIR!, kept!)).mode & 0o777).toBe(0o600);
    expect(errors.filter((line) => line.includes(kept!))).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });
});

describe("the time a check of an amended commit counts from", () => {
  /** When the check counts from, in minutes since START. */
  const since = (): number => (records()[0]!.lastCommitAt - START) / MINUTE;

  beforeEach(async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    commit(repo);
    await sweep();
  });

  it("is that of the amend for what it added", async () => {
    minute += 10 * 60;
    edit("a", repo, "a.txt", 2);
    commit(repo, "--amend", "--no-edit");
    const amended = minute - 1; // its date was read by one more command
    await sweep();
    expect(since()).toBe(amended);
  });

  it("stays for a file that the amend left alone", async () => {
    const first = since();
    minute += 10 * 60;
    writeFileSync(join(repo, "hand.txt"), "by hand\n");
    commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(since()).toBe(first);
  });
});

describe("what the sweep keeps", () => {
  beforeEach(() => session("a", repo));

  it("forgets a repo that has not been registered for 90 days, and not before", async () => {
    await sweep();
    const [id] = Object.keys(loadWatchState().repos) as [string];
    const state = loadWatchState();
    const kept = state.repos[id]!;
    state.repos = {
      [id]: kept,
      gone: { ...kept, seenAt: Date.now() - 91 * DAY },
      away: { ...kept, seenAt: Date.now() - 89 * DAY },
      old: { cursorSha: kept.cursorSha, lastCommitAt: {} },
    };
    saveWatchState(state);
    await sweep();
    expect(Object.keys(loadWatchState().repos).sort()).toEqual([id, "away", "old"].sort());
  });

  it("goes on from the state of a version that walked only the HEAD of one folder", async () => {
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    await sweep();
    const state = loadWatchState();
    for (const [id, { cursorSha, lastCommitAt }] of Object.entries(state.repos)) {
      state.repos[id] = { cursorSha, lastCommitAt };
    }
    saveWatchState(state);
    edit("a", repo, "a.txt", 2);
    const second = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 3`, `${second} a.txt 2`].sort() });
    // And that version can go on from what this one leaves.
    const [saved] = Object.values(loadWatchState().repos);
    expect(saved).toMatchObject({ cursorSha: second, lastCommitAt: { "a.txt": expect.any(Number) } });
  });

  describe.each(["came from 0.3.0", "was lost"])("when it %s", (how) => {
    /** What the walk knew of the commits before is only in the survival records then. */
    function forget(): void {
      if (how === "was lost") return rmSync(commitWatchStatePath());
      const state = loadWatchState();
      for (const [id, { cursorSha, lastCommitAt }] of Object.entries(state.repos)) {
        state.repos[id] = { cursorSha, lastCommitAt };
      }
      saveWatchState(state);
    }

    it("moves the credit to what took the place of a commit", async () => {
      edit("a", repo, "a.txt", 3);
      commit(repo);
      edit("a", repo, "b.txt", 2);
      commit(repo);
      await sweep();
      forget();
      edit("a", repo, "a.txt", 1);
      git(repo, "reset", "-q", "--soft", "HEAD~2");
      const both = commit(repo);
      await sweep();
      expect(credit()).toEqual({ a: [`${both} a.txt 4`, `${both} b.txt 2`] });
    });

    it("moves the credit when that took the place before the next sweep", async () => {
      edit("a", repo, "a.txt", 3);
      commit(repo);
      await sweep();
      edit("a", repo, "a.txt", 1);
      const amended = commit(repo, "--amend", "--no-edit");
      forget();
      await sweep();
      expect(credit()).toEqual({ a: [`${amended} a.txt 4`] });
    });

    it("moves the credit when the walk was past what took the place", async () => {
      edit("a", repo, "a.txt", 3);
      const first = commit(repo);
      await sweep();
      const [record] = records();
      const amended = commit(repo, "--amend", "-m", "reworded");
      await sweep();
      expect(credit()).toEqual({ a: [`${amended} a.txt 3`] });
      const path = join(survivalPendingDir(), "a.json");
      writeFileSync(path, JSON.stringify(record).replaceAll(amended, first));
      forget();
      await sweep();
      expect(credit()).toEqual({ a: [`${amended} a.txt 3`] });
    });

    it("does not give an edit to a later commit that has been in one", async () => {
      session("b", repo, "codex");
      edit("a", repo, "a.txt", 3);
      const first = commit(repo);
      await sweep();
      appendFileSync(join(repo, "a.txt"), "by hand\n");
      commit(repo);
      forget();
      await sweep();
      expect(credit()).toEqual({ a: [`${first} a.txt 3`] });
    });
  });

  it.each([
    ["walks", 5],
    ["walks", { "$git": { tips: { "refs/heads/main": "HEAD" } } }],
    ["folders", { "": null }],
    ["credited", { x: null }],
    ["lastCommitAt", "x"],
    ["cursorSha", {}],
    ["cursorSha", ""],
  ])("does not fail over a damaged %s: %j", async (field, value) => {
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    await sweep();
    const state = JSON.parse(readFileSync(commitWatchStatePath(), "utf8"));
    for (const saved of Object.values(state.repos) as Record<string, unknown>[]) saved[field] = value;
    const text = JSON.stringify(state).replace("$git", join(repo, ".git"));
    writeFileSync(commitWatchStatePath(), text);
    edit("a", repo, "b.txt", 2);
    const second = commit(repo);
    await sweep();
    expect(errors).toEqual([]);
    expect(credit()).toEqual({ a: [`${first} a.txt 3`, `${second} b.txt 2`].sort() });
  });

  it.each([{}, { "": { "a.txt": "yesterday" } }])(
    "does not open a window again for the damaged times %j",
    async (folders) => {
      edit("a", repo, "a.txt", 3);
      const first = commit(repo);
      await sweep();
      const state = loadWatchState();
      for (const saved of Object.values(state.repos)) Object.assign(saved, { folders });
      saveWatchState(state);
      appendFileSync(join(repo, "a.txt"), "by hand\n");
      commit(repo);
      await sweep();
      expect(credit()).toEqual({ a: [`${first} a.txt 3`] });
    },
  );

  it.each(["nothing", "another commit"])("takes a commit away as soon as it can from a session that is left with %s", async (left) => {
    session("a", repo);
    session("b", repo, "codex");
    let kept: string[] = [];
    if (left === "another commit") {
      edit("a", repo, "kept.txt", 1);
      kept = [`${commit(repo)} kept.txt 1`];
    }
    edit("a", repo, "c.txt", 3);
    const first = `${commit(repo)} c.txt 3`;
    await sweep();
    expect(credit()).toEqual({ a: [...kept, first].sort() });
    // Two agents share the file in the commit that is there now, so it is nobody's.
    edit("b", repo, "c.txt", 2);
    commit(repo, "--amend", "--no-edit");
    chmodSync(survivalPendingDir(), 0o500);
    try {
      await sweep();
      expect(credit()).toEqual({ a: [...kept, first].sort() });
    } finally {
      chmodSync(survivalPendingDir(), 0o700);
    }
    await sweep();
    expect(credit()).toEqual(left === "nothing" ? {} : { a: kept });
  });

  it("does not send an event again because it cannot note that it was sent", async () => {
    edit("a", repo, "a.txt", 3);
    commit(repo);
    const folder = survivalPendingDir();
    const sent = (): number =>
      readFileSync(eventsLogPath(), "utf8").split('"kind":"session.linesurvival"').length - 1;
    try {
      // The record is written, and from then on nothing is.
      process.env.SEORAK_SURVIVAL_AGE_DAYS = "1";
      await sweep();
      process.env.SEORAK_SURVIVAL_AGE_DAYS = "0";
      chmodSync(folder, 0o500);
      await sweep();
      await sweep();
      expect(sent()).toBe(1);
      chmodSync(folder, 0o700);
      await sweep();
      expect(sent()).toBe(1);
      expect(records()[0]!.emittedEventIds).toHaveProperty("3d");
    } finally {
      chmodSync(folder, 0o700);
      delete process.env.SEORAK_SURVIVAL_AGE_DAYS;
    }
  });
});

describe("an agent whose edits are only polled", () => {
  it("has them read before its commit is credited", async () => {
    session("a", repo, "codex");
    await sweep();
    const events = join(root, "transcript");
    // The edit is in the transcript, and in the event log once somebody reads that.
    renameSync(eventsLogPath(), events);
    const [start] = readFileSync(events, "utf8").split("\n");
    writeFileSync(eventsLogPath(), "");
    edit("a", repo, "a.txt", 3);
    const late = readFileSync(eventsLogPath(), "utf8");
    renameSync(events, eventsLogPath());
    expect(start).toContain("session.start");
    const first = commit(repo);
    const readEdits = vi.fn(async () => {
      appendFileSync(eventsLogPath(), late);
      return true;
    });
    await sweeper.tick({ budgetMs: 0, readEdits });
    expect(credit()).toEqual({ a: [`${first} a.txt 3`] });

    await sweeper.tick({ budgetMs: 0, readEdits });
    expect(readEdits).toHaveBeenCalledOnce(); // no commit, nothing to wait for
  });

  /** A read that goes on for longer than a sweep waits, and what it was told by then. */
  const endless = () => {
    let told: AbortSignal | undefined;
    const readEdits = async (limit: AbortSignal): Promise<boolean> => {
      told = limit;
      setImmediate(() => vi.runAllTimers());
      return new Promise(() => {});
    };
    return { readEdits, isTold: () => told?.aborted };
  };

  it.each([
    ["never ends", () => endless().readEdits],
    ["leaves rows behind", () => async () => false],
  ])("waits three sweeps when that read %s, and then credits what it can", async (_name, read) => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const start = Date.now();
      for (const minutes of [0, 10, 60, 120]) {
        vi.setSystemTime(start + minutes * 60_000);
        await sweeper.tick({ budgetMs: 0, readEdits: read() });
        expect(credit(), `after ${minutes} minutes`).toEqual({});
      }
      vi.setSystemTime(start + 180 * 60_000);
      await sweeper.tick({ budgetMs: 0, readEdits: read() });
      expect(credit()).toEqual({ a: [`${first} a.txt 3`] });
      edit("a", repo, "b.txt", 1);
      commit(repo);
      await sweeper.tick({ budgetMs: 0, readEdits: read() });
      expect(credit()["a"], "does not wait again").toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on counting the sweeps when the clock is set back by two days", async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    const first = commit(repo);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      for (const hour of [0, 1, -47]) {
        vi.setSystemTime(start + hour * 60 * 60_000);
        await sweeper.tick({ budgetMs: 0, readEdits: async () => false });
        expect(credit(), `at hour ${hour}`).toEqual({});
      }
      vi.setSystemTime(start - 46 * 60 * 60_000);
      await sweeper.tick({ budgetMs: 0, readEdits: async () => false });
      expect(credit()).toEqual({ a: [`${first} a.txt 3`] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits anew after a read that came to the end", async () => {
    session("a", repo);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      for (const [hour, isRead] of [false, false, true, false, false, false].entries()) {
        vi.setSystemTime(start + hour * 60 * 60_000);
        const file = `${hour}.txt`;
        edit("a", repo, file, 3);
        commit(repo, "-m", file);
        const before = JSON.stringify(credit());
        await sweeper.tick({ budgetMs: 0, readEdits: async () => isRead });
        expect(JSON.stringify(credit()) !== before, file).toBe(isRead);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends that read when it waits no longer", async () => {
    session("a", repo);
    edit("a", repo, "a.txt", 3);
    commit(repo);
    const { readEdits, isTold } = endless();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      await sweeper.tick({ budgetMs: 0, readEdits });
    } finally {
      vi.useRealTimers();
    }
    expect(isTold()).toBe(true);
  });

  it("credits nothing when the daemon is told to stop during that read", async () => {
    session("a", repo, "codex");
    const stop = new AbortController();
    const readEdits = async (): Promise<boolean> => {
      stop.abort();
      return true;
    };
    await sweeper.tick({ budgetMs: 0, signal: stop.signal, readEdits });
    expect(existsSync(commitWatchStatePath())).toBe(false);
  });
});

describe("a rebase that is not over", () => {
  it("is credited with nothing, also not with what the agent committed in it, and leaves the old credit", async () => {
    session("a", repo);
    git(repo, "checkout", "-q", "-b", "topic");
    for (const file of ["a.txt", "b.txt", "c.txt"]) {
      edit("a", repo, file, 3);
      commit(repo, "-m", file);
    }
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "b.txt"), "in the way\n");
    commit(repo);
    await sweep();
    const before = credit();
    expect(before.a).toHaveLength(3);
    expect(() => git(repo, "rebase", "-q", "main", "topic")).toThrow();
    git(repo, "checkout", "-q", "--theirs", "b.txt");
    edit("a", repo, "b.txt", 9);
    commit(repo, "-m", "settled");
    await sweep();
    expect(credit()).toEqual(before);
    git(repo, "rebase", "--abort");
    await sweep();
    expect(credit()).toEqual(before);
  });
});

/** Lines that a person writes, which no event tells of. */
function byHand(folder: string, file: string, ...lines: string[]): void {
  minute += 1;
  appendFileSync(join(folder, file), `${lines.join("\n")}\n`);
}

describe("what is in the place of a commit that a person or another branch has", () => {
  const own = ["by hand 1", "by hand 2", "by hand 3"];

  beforeEach(async () => {
    session("a", repo);
    await sweep();
  });

  it.each([1, 30])("counts %i more lines in an amend of a squash whose branch is kept", async (more) => {
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 10);
    const first = commit(repo);
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    commit(repo);
    await sweep();
    edit("a", repo, "a.txt", more);
    const next = commit(repo, "--amend", "--no-edit");
    await sweep();
    git(repo, "branch", "-q", "-D", "side");
    await sweep();
    expect(credit()).toEqual({ a: [`${next} a.txt ${10 + more}`] });
    expect(first).not.toBe(next);
  });

  it("keeps the lines of the first of two commits made in one second when the old one is gone", async () => {
    const tree = join(root, "one");
    git(repo, "worktree", "add", "-q", "-b", "topic", tree);
    session("a", tree);
    session("a", repo);
    edit("a", tree, "a.txt", 12);
    edit("a", tree, "b.txt", 9);
    commit(tree);
    await sweep();
    git(tree, "branch", "backup");
    git(tree, "reset", "-q", "HEAD~1");
    git(tree, "add", "a.txt");
    git(tree, "commit", "-q", "-m", "one");
    git(tree, "add", "b.txt");
    minute -= 2;
    git(tree, "commit", "-q", "-m", "two");
    minute += 2;
    const [second, first] = git(tree, "log", "-2", "--format=%h %ct", "--abbrev=40").split("\n").map((line) => line.split(" "));
    expect(second![1]).toBe(first![1]);
    await sweep();
    git(tree, "branch", "-q", "-D", "backup");
    await sweep();
    await sweep();
    expect(credit()).toEqual({ a: [`${first![0]} a.txt 12`, `${second![0]} b.txt 9`].sort() });
  });

  it("says in the log that an amend renamed too many files to look at all", async () => {
    for (let n = 0; n < 101; n += 1) edit("a", repo, `${n}.txt`, 8);
    commit(repo);
    await sweep();
    mkdirSync(join(repo, "lib"));
    for (let n = 0; n < 101; n += 1) {
      git(repo, "mv", `${n}.txt`, "lib/");
      appendFileSync(join(repo, "lib", `${n}.txt`), "by hand\n");
    }
    commit(repo, "--amend", "--no-edit");
    expect(errors.join()).not.toContain("renamed");
    await sweep();
    expect(errors.filter((line) => line.includes("an amend renamed more files than are looked at"))).toHaveLength(1);
  });

  it("counts only what is new in an amend that renames the file of a commit another branch has", async () => {
    edit("a", repo, "one.txt", 12);
    const first = commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "-b", "side");
    git(repo, "mv", "one.txt", "two.txt");
    edit("a", repo, "two.txt", 3);
    const next = commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({ a: [`${first} one.txt 12`, `${next} two.txt 3`].sort() });
  });

  it("counts what is new after a soft reset of a commit that was picked", async () => {
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 10);
    const first = commit(repo);
    git(repo, "checkout", "-q", "main");
    commit(repo, "--allow-empty", "-m", "between");
    git(repo, "cherry-pick", "side");
    await sweep();
    git(repo, "reset", "-q", "--soft", "HEAD~1");
    edit("a", repo, "a.txt", 30);
    const next = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 10`, `${next} a.txt 30`].sort() });
  });

  it.each(["a hard reset", "an amend"])("gives what was written anew after %s to who wrote it", async (how) => {
    const shared = 'import { it } from "vitest";';
    byHand(repo, "b.txt", shared, ...Array.from({ length: 10 }, (_, n) => `by hand ${n}`));
    commit(repo);
    if (how === "a hard reset") git(repo, "reset", "-q", "--hard", "HEAD~1");
    else rmSync(join(repo, "b.txt"));
    byHand(repo, "b.txt", shared);
    edit("a", repo, "b.txt", 15);
    const next = commit(repo, ...(how === "an amend" ? ["--amend", "--no-edit"] : []));
    await sweep();
    expect(credit()).toEqual({ a: [`${next} b.txt 16`] });
  });

  it("gives nobody a file that a person filled with data and an agent cut and amended", async () => {
    const data = Array.from({ length: 12_000 }, (_, n) => `row ${n}`);
    byHand(repo, "b.txt", ...data);
    commit(repo);
    writeFileSync(join(repo, "b.txt"), `${data.slice(0, 9_000).join("\n")}\n`);
    edit("a", repo, "b.txt", 1);
    commit(repo, "--amend", "--no-edit");
    await sweep();
    expect(credit()).toEqual({});
  });

  it("counts no line twice in a squash of more commits than it is compared with", async () => {
    git(repo, "checkout", "-q", "-b", "side");
    for (let n = 0; n < 22; n += 1) {
      edit("a", repo, "a.txt", 3);
      commit(repo);
    }
    await sweep();
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    edit("a", repo, "a.txt", 1);
    commit(repo);
    await sweep();
    const counted = records()[0]!.commits.flatMap(({ files }) => files.map((file) => file.added));
    expect(counted.reduce((sum, added) => sum + added)).toBeLessThanOrEqual(22 * 3 + 1);
  });

  it("counts only what is new in a squash that has lines of a person", async () => {
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 10);
    const first = commit(repo);
    byHand(repo, "a.txt", ...own);
    commit(repo);
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    edit("a", repo, "a.txt", 1);
    const next = commit(repo);
    await sweep();
    expect(credit()).toEqual({ a: [`${first} a.txt 10`, `${next} a.txt 1`].sort() });
  });

  it("counts no line twice when what a squash left lines to is amended and merged", async () => {
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 4);
    commit(repo);
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "side");
    edit("a", repo, "a.txt", 1);
    const squash = commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "side");
    const next = commit(repo, "--amend", "-m", "again");
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "-X", "ours", "-m", "merge", "side");
    await sweep();
    expect(credit()).toEqual({ a: [`${next} a.txt 4`, `${squash} a.txt 1`].sort() });
  });

  it.each(["amends it", "commits on main"])(
    "credits a file written anew that shares a brace with that of a person, when one %s",
    async (how) => {
      if (how !== "amends it") git(repo, "checkout", "-q", "-b", "topic");
      byHand(repo, "a.ts", ...own, "}");
      commit(repo);
      await sweep();
      if (how !== "amends it") {
        git(repo, "checkout", "-q", "main");
        git(repo, "branch", "-q", "-D", "topic");
      }
      rmSync(join(repo, "a.ts"), { force: true });
      edit("a", repo, "a.ts", 20);
      byHand(repo, "a.ts", "}");
      const next = commit(repo, ...(how === "amends it" ? ["--amend", "--no-edit"] : []));
      await sweep();
      expect(credit()).toEqual({ a: [`${next} a.ts 21`] });
    },
  );

  it.each(["before the reset", "after the reset", "only at the end"])(
    "credits nobody with two commits by hand that a soft reset took back, with a sweep %s",
    async (when) => {
      byHand(repo, "b.txt", "by hand");
      commit(repo);
      byHand(repo, "a.txt", ...own);
      commit(repo);
      if (when === "before the reset") await sweep();
      git(repo, "reset", "-q", "--soft", "HEAD~2");
      if (when === "after the reset") await sweep();
      edit("a", repo, "a.txt", 2);
      commit(repo);
      await sweep();
      expect(credit()).toEqual({});
    },
  );

  it("credits nobody with a commit by hand when git refuses to say what an amend has of it", async () => {
    byHand(repo, "a.txt", ...own);
    const first = commit(repo);
    await sweep();
    edit("a", repo, "a.txt", 2);
    commit(repo, "--amend", "--no-edit");
    standInForGit(root, `case "$*" in *diff*"${first}"*) exit 128;; esac\nreal_git "$@"`);
    await sweep();
    restoreGit();
    await sweep();
    expect(credit()).toEqual({});
  });

  it("credits a commit that no log knows although a fetched branch is damaged", async () => {
    mkdirSync(join(repo, ".git/refs/remotes/origin"), { recursive: true });
    writeFileSync(join(repo, ".git/refs/remotes/origin/x"), `${"12345678".repeat(5)}\n`);
    edit("a", repo, "a.txt", 3);
    git(repo, "add", "-A");
    const sha = git(repo, "commit-tree", git(repo, "write-tree"), "-p", "HEAD", "-m", "by a tool");
    git(repo, "-c", "core.logAllRefUpdates=false", "update-ref", "refs/heads/tool", sha);
    git(repo, "checkout", "-q", "-f", "tool");
    await sweep();
    expect(credit()).toEqual({ a: [`${sha} a.txt 3`] });
  });

  it("moves the credit of a rebased branch that git has cleaned up when there is a clone", async () => {
    git(root, "clone", "-q", repo, "clone");
    session("a", join(root, "clone"));
    git(repo, "checkout", "-q", "-b", "side");
    edit("a", repo, "a.txt", 3);
    commit(repo);
    await sweep();
    git(repo, "checkout", "-q", "main");
    byHand(repo, "b.txt", "by hand");
    commit(repo);
    git(repo, "rebase", "-q", "main", "side");
    git(repo, "reflog", "expire", "--expire=now", "--all");
    git(repo, "gc", "-q", "--prune=now");
    await sweep();
    expect(credit()).toEqual({ a: [`${git(repo, "rev-parse", "side")} a.txt 3`] });
  });
});
