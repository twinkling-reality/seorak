/** hook-repo-asked-once.test.ts: a hook program asks git once which repository a folder is of. */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { repoIdentity } from "../src/git.ts";
import { repoIdentityLedgerPath } from "../src/paths.ts";
import type { RepoIdentityLedger } from "../src/repo-identity.ts";
import { makeRepo, restoreGit, standInForGit } from "./support/temp-repos.ts";

let root: string;
let repo: string;
let asked: string;
const savedDir = process.env.SEORAK_DIR;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-asked-once-")));
  repo = makeRepo(root, "repo");
  asked = join(root, "asked");
  process.env.SEORAK_DIR = join(root, "state");
});
afterEach(() => {
  restoreGit();
  if (savedDir === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = savedDir;
  rmSync(root, { recursive: true, force: true });
});

/** Run a hook program. The questions about the root commit, which only the identity asks. */
function hook(phase: "start" | "end"): number {
  rmSync(asked, { force: true });
  const { status } = spawnSync(
    process.execPath,
    ["--no-warnings", fileURLToPath(new URL(`../bin/hook-session-${phase}.mjs`, import.meta.url))],
    {
      cwd: repo,
      env: { ...process.env, SEORAK_CONTROL_DIR: join(root, "control"), SEORAK_MOMENTUM: "1", HOME: root },
      input: JSON.stringify({
        session_id: "once-1",
        cwd: repo,
        hook_event_name: phase === "start" ? "SessionStart" : "SessionEnd",
        source: "startup",
        reason: "other",
      }),
    },
  );
  expect(status).toBe(0);
  return rootQuestions();
}
const rootQuestions = (): number =>
  existsSync(asked) ? readFileSync(asked, "utf8").match(/rev-list --max-parents=0 HEAD/g)?.length ?? 0 : 0;
const repoIds = (): Set<unknown> =>
  new Set(
    readFileSync(join(root, "state", "events.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as SessionEvent)
      .flatMap((event) => ("repoId" in event ? [event.repoId] : [])),
  );

it("at a start and at an end, and both name the same one", () => {
  standInForGit(root, `echo "$*" >> "${asked}"\nreal_git "$@"`);
  expect([hook("start"), hook("end")]).toEqual([1, 1]);
  expect([...repoIds()]).toEqual([repoIdentity(repo)!.repoId]);
});

it("asks again when git did not say all the first time", () => {
  standInForGit(
    root,
    `echo "$*" >> "${asked}"\ncase "$*" in *max-parents=0*) [ -e "${root}/slow" ] || { touch "${root}/slow"; exec sleep 3; } ;; esac\nreal_git "$@"`,
  );
  expect(hook("start")).toBe(2);
});

it("asks each time in the daemon, where a repository can get another origin", () => {
  const before = repoIdentity(repo)!;
  standInForGit(root, `echo "$*" >> "${asked}"\nreal_git "$@"`);
  expect(repoIdentity(repo)).toEqual(before);
  expect(repoIdentity(repo)).toEqual(before);
  expect(rootQuestions()).toBe(2);
});

describe("a program that asks once", () => {
  const run = (cwd: string, ...args: string[]): void => {
    execFileSync("git", args, { cwd, stdio: "ignore" });
  };
  const commit = (cwd: string): void =>
    run(cwd, "-c", "user.name=t", "-c", "user.email=t@t.t", "commit", "-q", "--allow-empty", "-m", "first");
  /** The identity as a program sees it that has not asked before. */
  const seenAnew = async (cwd: string) => {
    vi.resetModules();
    return (await import("../src/git/identity.ts")).repoIdentity(cwd);
  };
  let once: typeof import("../src/git/identity.ts");
  beforeEach(async () => {
    vi.resetModules();
    once = await import("../src/git/identity.ts");
    once.askOnceForEachRepo();
  });

  it("sees a repository that is made in the folder, or in a folder below another one", async () => {
    const plain = join(root, "plain");
    const below = join(repo, "below");
    for (const folder of [plain, below]) mkdirSync(folder);
    expect(once.repoIdentity(plain)).toBeNull();
    const outer = once.repoIdentity(below)!;
    for (const folder of [plain, below]) {
      run(folder, "init", "-q");
      commit(folder);
    }
    expect(once.repoIdentity(plain)).toEqual(await seenAnew(plain));
    expect(once.repoIdentity(below)?.repoId).not.toBe(outer.repoId);
    expect(once.repoIdentity(below)).toEqual(await seenAnew(below));
  });

  it("sees the first commit of a repository, also in a linked worktree", () => {
    const empty = join(root, "empty");
    mkdirSync(empty);
    run(empty, "init", "-q");
    once.repoIdentity(empty);
    commit(empty);
    once.repoIdentity(empty);
    const linked = join(root, "linked");
    run(repo, "worktree", "add", "-q", "--orphan", linked);
    once.repoIdentity(linked);
    commit(linked);
    once.repoIdentity(linked);
    const { entries } = JSON.parse(readFileSync(repoIdentityLedgerPath(), "utf8")) as RepoIdentityLedger;
    for (const folder of [empty, linked]) {
      expect(entries.find(({ toplevels }) => toplevels.includes(folder))?.rootKey, folder).toBeDefined();
    }
  });

  it("sees that a worktree was removed, and that another repository took its place", () => {
    const linked = join(root, "linked");
    run(repo, "worktree", "add", "-q", linked);
    const before = once.repoIdentity(linked)!;
    rmSync(linked, { recursive: true });
    expect(once.repoIdentity(linked)).toBeNull();
    mkdirSync(linked);
    run(linked, "init", "-q");
    writeFileSync(join(linked, "other.txt"), "other");
    run(linked, "add", "-A");
    commit(linked);
    expect(once.repoIdentity(linked)?.repoId).not.toBe(before.repoId);
  });

  it.each(["rev-parse", "origin", "rev-list"])(
    "asks again when git did not say the first time, silent for %s",
    (question) => {
      run(repo, "remote", "add", "origin", "https://example.com/some/project.git");
      standInForGit(root, `case "$*" in *${question}*) [ -e "${root}/asked" ] || { touch "${root}/asked"; exec sleep 3; };; esac\nreal_git "$@"`);
      once.repoIdentity(repo);
      expect(existsSync(join(root, "asked"))).toBe(true);
      expect(once.repoIdentity(repo)).not.toBeNull();
      const { entries } = JSON.parse(readFileSync(repoIdentityLedgerPath(), "utf8")) as RepoIdentityLedger;
      expect(entries).toEqual([expect.objectContaining({
        origins: ["https://example.com/some/project"],
        rootKey: expect.any(String),
      })]);
    },
  );
});
