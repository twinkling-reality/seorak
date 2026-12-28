/**
 * git-runner.test.ts: git that says no and git that says nothing are two things for the walk
 * over the commits of a repository.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoAnswer } from "../src/answer-limit.ts";
import { listCommits } from "../src/git.ts";
import { makeRepo, restoreGit, standInForGit } from "./support/temp-repos.ts";

let root: string;
let repo: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-runner-")));
  repo = makeRepo(root, "one");
});

afterEach(() => {
  restoreGit();
  rmSync(root, { recursive: true, force: true });
});

const ask = (cwd = repo, stop = new AbortController().signal) =>
  listCommits(cwd, null, "HEAD", null, stop);

describe("git that is awaited and has to answer", () => {
  it("says null for what git refuses", async () => {
    expect(await ask()).toHaveLength(1);
    expect(await ask(root)).toBeNull();
  });

  it("says null for more than is read", async () => {
    standInForGit(root, "head -c 17000000 /dev/zero | tr '\\0' x");
    expect(await ask()).toBeNull();
  });

  it("throws when git was killed", async () => {
    standInForGit(root, "kill -9 $$");
    await expect(ask()).rejects.toBeInstanceOf(NoAnswer);
  });

  it("throws when git could not be started", async () => {
    await expect(ask(join(root, "not-there"))).rejects.toBeInstanceOf(NoAnswer);
  });

  it("throws when it is told to stop, before and meanwhile", async () => {
    standInForGit(root, "exec sleep 30");
    await expect(ask(repo, AbortSignal.abort())).rejects.toBeInstanceOf(NoAnswer);
    const stop = new AbortController();
    const asked = ask(repo, stop.signal);
    stop.abort();
    await expect(asked).rejects.toBeInstanceOf(NoAnswer);
  });
});
