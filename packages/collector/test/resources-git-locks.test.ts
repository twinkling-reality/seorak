import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  GIT_LOCK_NAMES,
  SHARED_GIT_LOCK_NAMES,
  STALE_LOCK_AGE_MS,
  gitLockPaths,
  gitProcessMayHoldLocks,
  isGitProcess,
  isStaleGitLock,
} from "../src/resources/git-locks.ts";
import type { ProcessSnapshot } from "../src/resources/platform/types.ts";

const NOW_MS = Date.parse("2026-12-08T12:00:00Z");

function snapshot(processes: Array<[number, string, string?]>): ProcessSnapshot {
  const taken: ProcessSnapshot = { takenAtMs: NOW_MS, processes: [], cwd: new Map(), text: new Map(), open: new Map() };
  for (const [pid, command, cwd] of processes) {
    taken.processes.push({ pid, ppid: 1, uid: 501, startedAtMs: NOW_MS - 1_000, command, rssBytes: 0, shell: false, stdioMcpServer: false });
    if (cwd !== undefined) taken.cwd.set(pid, cwd);
  }
  return taken;
}

describe("git lock rules the ledger and the runner share", () => {
  test("the lock names are fixed, and a day is the stale age", () => {
    expect([...GIT_LOCK_NAMES]).toEqual(["index.lock", "HEAD.lock", "config.lock", "packed-refs.lock", "shallow.lock"]);
    expect(STALE_LOCK_AGE_MS).toBe(24 * 60 * 60_000);
  });

  test("lock paths name each lock in the gitdir, then only the shared ones in another common dir, and a shared dir once", () => {
    expect([...SHARED_GIT_LOCK_NAMES]).toEqual(["config.lock", "packed-refs.lock", "shallow.lock"]);
    expect(gitLockPaths({ git: "/r/.git/worktrees/wt", common: "/r/.git" })).toEqual([
      ...GIT_LOCK_NAMES.map((name) => `/r/.git/worktrees/wt/${name}`),
      "/r/.git/config.lock",
      "/r/.git/packed-refs.lock",
      "/r/.git/shallow.lock",
    ]);
    expect(gitLockPaths({ git: "/r/.git", common: "/r/.git" })).toEqual(GIT_LOCK_NAMES.map((name) => `/r/.git/${name}`));
  });

  // Why: in a linked worktree's common dir, the index and HEAD locks are the main checkout's, as git itself shows.
  for (const binary of ["/usr/bin/git", "/opt/homebrew/bin/git"].filter((path) => existsSync(path))) {
    test(`a linked worktree's index and HEAD locks sit in its own git dir, and the common dir's are the main checkout's (${binary})`, () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-git-locks-")));
      try {
        const env = {
          ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
          HOME: root,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        };
        const fixed = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false"];
        const git = (cwd: string, ...args: string[]) => execFileSync(binary, [...fixed, ...args], { cwd, env, stdio: "ignore" });
        /** Git's exit status for `args` in `cwd`. */
        const status = (cwd: string, ...args: string[]) => spawnSync(binary, [...fixed, ...args], { cwd, env, stdio: "ignore" }).status;
        const main = join(root, "app");
        const linked = join(root, "app-wt");
        mkdirSync(main);
        git(main, "init", "-q", "-b", "main");
        writeFileSync(join(main, "a.txt"), "one\n");
        git(main, "add", "a.txt");
        git(main, "commit", "-q", "-m", "one");
        git(main, "worktree", "add", "-q", "-b", "wt", linked);
        const common = join(main, ".git");
        const admin = join(common, "worktrees", "app-wt");
        /** Exit statuses of a staging in each checkout, then a commit in each, while `lock` exists. */
        const blocked = (lock: string, op: "add" | "commit") => {
          writeFileSync(lock, "");
          try {
            writeFileSync(join(main, "a.txt"), `${lock}\n`);
            writeFileSync(join(linked, "a.txt"), `${lock}\n`);
            return op === "add"
              ? [status(main, "add", "a.txt"), status(linked, "add", "a.txt")]
              : [status(main, "commit", "-q", "-a", "-m", "m"), status(linked, "commit", "-q", "-a", "-m", "w")];
          } finally {
            rmSync(lock);
          }
        };
        expect(blocked(join(common, "index.lock"), "add")).toEqual([128, 0]);
        expect(blocked(join(common, "HEAD.lock"), "commit")).toEqual([128, 0]);
        expect(blocked(join(admin, "index.lock"), "add")).toEqual([0, 128]);
        expect(blocked(join(admin, "HEAD.lock"), "commit")).toEqual([0, 128]);
        // A shared one holds both.
        writeFileSync(join(common, "config.lock"), "");
        expect([status(main, "config", "x.y", "1"), status(linked, "config", "x.y", "1")]).toEqual([255, 255]);
        rmSync(join(common, "config.lock"));
        // And the paths: the linked worktree's are its own two, and the shared three.
        const named = gitLockPaths({ git: admin, common });
        expect(named).toContain(join(admin, "index.lock"));
        expect(named).toContain(join(admin, "HEAD.lock"));
        expect(named).not.toContain(join(common, "index.lock"));
        expect(named).not.toContain(join(common, "HEAD.lock"));
        expect(named).toContain(join(common, "config.lock"));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("a lock is stale from exactly a day old; younger, from the future, or unreadable times are not", () => {
    expect(isStaleGitLock(NOW_MS - STALE_LOCK_AGE_MS, NOW_MS)).toBe(true);
    expect(isStaleGitLock(NOW_MS - 2 * STALE_LOCK_AGE_MS, NOW_MS)).toBe(true);
    expect(isStaleGitLock(NOW_MS - STALE_LOCK_AGE_MS + 1, NOW_MS)).toBe(false);
    expect(isStaleGitLock(NOW_MS + 60_000, NOW_MS)).toBe(false);
    expect(isStaleGitLock(Number.NaN, NOW_MS)).toBe(false);
    expect(isStaleGitLock(Number.NEGATIVE_INFINITY, NOW_MS)).toBe(false);
  });

  test("git and its helpers are git processes; other names are not", () => {
    for (const command of ["git", "git-remote-https", "git-upload-pack", "git:fetch"]) expect(isGitProcess(command), command).toBe(true);
    for (const command of ["gitk", "github-desktop", "node", "lazygit", ""]) expect(isGitProcess(command), command).toBe(false);
  });

  test("a git process working in a place, or one whose folder is unknown, may hold its locks", () => {
    const places = ["/r/wt", "/r/.git/worktrees/wt", "/r/.git"];
    expect(gitProcessMayHoldLocks(snapshot([]), places)).toBe(false);
    expect(gitProcessMayHoldLocks(snapshot([[7, "git", "/r/wt"]]), places)).toBe(true);
    expect(gitProcessMayHoldLocks(snapshot([[7, "git", "/r/wt/src/deep"]]), places)).toBe(true);
    expect(gitProcessMayHoldLocks(snapshot([[7, "git-upload-pack", "/r/.git"]]), places)).toBe(true);
    expect(gitProcessMayHoldLocks(snapshot([[7, "git"]]), places)).toBe(true);
    // Elsewhere, a prefix that is not a parent, or not git at all: no hold.
    expect(gitProcessMayHoldLocks(snapshot([[7, "git", "/r/other"]]), places)).toBe(false);
    expect(gitProcessMayHoldLocks(snapshot([[7, "git", "/r/wt-two"]]), places)).toBe(false);
    expect(gitProcessMayHoldLocks(snapshot([[7, "node", "/r/wt"], [8, "vim"]]), places)).toBe(false);
  });

  test("a git process in another case or Unicode form of a place may hold its locks, on every platform and volume", () => {
    const places = ["/r/wt", "/r/.git/worktrees/wt", "/r/caf\u00e9/.git"];
    expect(gitProcessMayHoldLocks(snapshot([[7, "git", "/R/WT/src"]]), places)).toBe(true);
    expect(gitProcessMayHoldLocks(snapshot([[7, "git", "/r/.GIT/worktrees/WT"]]), places)).toBe(true);
    expect(gitProcessMayHoldLocks(snapshot([[7, "git", "/r/CAFE\u0301/.git/"]]), places)).toBe(true);
    expect(gitProcessMayHoldLocks(snapshot([[7, "git", "/R/WT-two"]]), places)).toBe(false);
  });

  test("re-check of e5c4a4b1, B2: a git process may hold a place's locks when any reading of its folder lies in it", () => {
    const places = ["/r/wt\u0001x"];
    // lsof printed the folder as /r/wt^Ax: either the control character or a caret and an A.
    const ambiguous = { ...snapshot([[7, "git", "/r/wt^Ax/src"]]), cwdAlso: new Map([[7, ["/r/wt\u0001x/src"]]]) };
    expect(gitProcessMayHoldLocks(ambiguous, places)).toBe(true);
    expect(gitProcessMayHoldLocks(ambiguous, ["/r/wt^Ax"])).toBe(true);
    expect(gitProcessMayHoldLocks(ambiguous, ["/r/wt"])).toBe(false);
  });
});
