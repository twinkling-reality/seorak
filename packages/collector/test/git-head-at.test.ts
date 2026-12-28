/**
 * git-head-at.test.ts: where HEAD was at a time in the past, or that nobody can say.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { headShaAt, readHeadAt } from "../src/git.ts";

/** The tree without a file, which git knows in every repository. */
const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

let root: string;
let repo: string;

function git(at: string, args: string[], cwd = repo): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_COMMITTER_DATE: `2026-12-01T${at}Z` },
  }).trim();
}

/** Commit at that time and answer with the sha. */
function commit(at: string, ...more: string[]): string {
  git(at, ["commit", "-q", "--allow-empty", "-m", at, ...more]);
  return git(at, ["rev-parse", "HEAD"]);
}

const reflog = () => join(repo, ".git", "logs", "HEAD");
const headAt = (time: string, cwd = repo) => headShaAt(cwd, `2026-12-01T${time}Z`);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-head-at-"));
  repo = root;
  git("08:00:00", ["init", "-q", "-b", "main"]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("headShaAt", () => {
  it("is the newest HEAD from before that time", () => {
    const first = commit("08:00:00");
    const second = commit("09:00:00");
    const third = commit("10:00:00");
    expect(headAt("08:59:59.999")).toBe(first);
    expect(headAt("09:00:01.000")).toBe(second);
    expect(headAt("11:00:00.000")).toBe(third);
  });

  it("follows a checkout, a reset and an amended commit", () => {
    const first = commit("08:00:00");
    const second = commit("09:00:00");
    git("09:10:00", ["reset", "-q", "--hard", first]);
    const amended = commit("09:20:00", "--amend");
    git("09:30:00", ["checkout", "-q", "-b", "side", second]);
    expect(headAt("09:05:00.000")).toBe(second);
    expect(headAt("09:15:00.000")).toBe(first);
    expect(headAt("09:25:00.000")).toBe(amended);
    expect(headAt("09:35:00.000")).toBe(second);
  });

  it("is of the worktree that was asked", () => {
    const first = commit("08:00:00");
    const linked = join(root, "linked");
    git("08:10:00", ["worktree", "add", "-q", "--detach", linked]);
    const second = commit("09:00:00");
    expect(headAt("10:00:00.000")).toBe(second);
    expect(headAt("10:00:00.000", linked)).toBe(first);
  });

  it("reads a name that ends like a time", () => {
    const first = commit("08:00:00");
    git("09:00:00", ["-c", "user.name=> 7 1 +0000", "commit", "-q", "--allow-empty", "-m", "> 7 +0000"]);
    const lines = readFileSync(reflog(), "utf8");
    writeFileSync(reflog(), lines.replaceAll("t <t@t.t>", "a> 9999999999 <t@t.t>"));
    expect(headAt("08:30:00.000")).toBe(first);
    expect(headAt("09:30:00.000")).toBe(git("09:30:00", ["rev-parse", "HEAD"]));
  });

  it("tells where a linked worktree or a clone was made that is younger, and that there was no commit yet", () => {
    const first = commit("08:00:00");
    const main = repo;
    for (const make of [["worktree", "add", "-q", "--detach"], ["clone", "-q", "."]]) {
      repo = join(root, make[0]!);
      git("09:00:00", [...make, repo], root);
      commit("10:00:00");
      expect(readHeadAt(repo, "2026-12-01T08:30:00Z")).toEqual({ sha: null, madeAt: first });
    }
    expect(readHeadAt(root, "2026-12-01T07:30:00Z")).toEqual({ sha: null, madeAt: EMPTY_TREE_SHA1 });
  });

  it("reads the end of a long reflog, and knows nothing of what came before that", () => {
    const first = commit("08:00:00");
    const second = commit("09:00:00");
    const [oldest, newest] = readFileSync(reflog(), "utf8").trimEnd().split("\n") as [string, string];
    const moves = Array.from({ length: 2_000 }, (_, i) =>
      oldest.replace(/ (\d+) \+0000\t.*$/, (_, second) => ` ${Number(second) + i} +0000\t${"m".repeat(200)}`),
    );
    writeFileSync(reflog(), `${[...moves, newest].join("\n")}\n`);
    expect(headAt("10:00:00.000")).toBe(second);
    expect(headAt("08:59:00.000")).toBe(first);
    expect(headAt("08:01:00.000")).toBeNull();
  });

  it("does not follow a link, or read a line that git has not finished", () => {
    commit("08:00:00");
    const whole = readFileSync(reflog(), "utf8");
    writeFileSync(reflog(), whole.trimEnd());
    expect(headAt("09:00:00.000")).toBeNull();
    writeFileSync(reflog(), whole);
    renameSync(reflog(), join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), reflog());
    expect(headAt("09:00:00.000")).toBeNull();
  });

  it("is unknown before the oldest record, without a record, and without a commit", () => {
    expect(headAt("09:00:00.000")).toBeNull();
    commit("08:00:00");
    expect(headAt("07:00:00.000")).toBeNull();
    git("08:00:00", ["reflog", "expire", "--expire=all", "--all"]);
    expect(headAt("09:00:00.000")).toBeNull();
  });

  it("counts a move in that second as made before it", () => {
    commit("08:00:00");
    const second = commit("09:00:00");
    expect(headAt("09:00:00.500")).toBe(second);
  });

  it("is unknown when an older record carries a later time", () => {
    commit("08:00:00");
    commit("12:00:00");
    commit("09:00:00"); // the clock was set back, or the commit was given a date
    expect(headAt("10:00:00.000")).toBeNull();
  });

  it("is unknown when the newest record is not where HEAD is", () => {
    const first = commit("08:00:00");
    commit("09:00:00");
    writeFileSync(join(repo, ".git", "refs", "heads", "main"), `${first}\n`); // no git, no record
    expect(headAt("10:00:00.000")).toBeNull();
  });

  it("is unknown when git has dropped the move that followed, of a commit that was amended", () => {
    commit("08:00:00");
    commit("09:00:00");
    commit("10:00:00", "--amend");
    const last = commit("11:00:00");
    git("12:00:00", ["reflog", "expire", "--expire=never", "--expire-unreachable=now", "--all"]);
    expect(headAt("09:30:00.000")).toBeNull();
    expect(headAt("11:30:00.000")).toBe(last);
  });

  it("is unknown for a time that is none", () => {
    commit("08:00:00");
    expect(headShaAt(repo, "yesterday")).toBeNull();
  });
});
