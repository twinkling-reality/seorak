/**
 * The looks at a folder that tell which edits were undone. What they change for the credit is
 * in commit-credit.test.ts.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FolderLook, lookAtFolders, readLook, wasUndone } from "../src/undone-edits.ts";

const MINUTE = 60_000;
let repo: string;
let clock: number;

function git(...args: string[]): void {
  const date = new Date(clock).toISOString();
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.t", ...args], {
    cwd: repo,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
    stdio: "pipe",
  });
}

function pass(minutes: number): void {
  clock += minutes * MINUTE;
  vi.setSystemTime(clock);
}

async function look(last: FolderLook | undefined): Promise<FolderLook> {
  pass(1);
  const looks = await lookAtFolders([repo], last === undefined ? {} : { [repo]: last }, clock, new AbortController().signal);
  pass(1);
  return looks[repo]!;
}

beforeEach(() => {
  clock = Math.floor(Date.now() / 1000) * 1000;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
  repo = mkdtempSync(join(tmpdir(), "seorak-undone-"));
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "first\n");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(repo, { recursive: true, force: true });
});

describe("the looks at a folder", () => {
  const edit = (): void => appendFileSync(join(repo, "a.txt"), "edit\n");

  it("see that an edit is gone from a file, for what is committed after that", async () => {
    pass(1);
    const claim = { agent: "claude-code" as const, at: clock };
    edit();
    const before = await look(undefined);
    expect(before).toMatchObject({ tracked: ["a.txt"], undone: {} });
    git("checkout", "--", "a.txt");
    const after = await look(before);
    expect(after).toMatchObject({ tracked: [], undone: { "a.txt": after.at } });
    expect(wasUndone(after, "a.txt", claim, clock)).toBe(true);
    expect(wasUndone(after, "a.txt", claim, after.at)).toBe(false);
    expect(wasUndone(after, "a.txt", { ...claim, at: clock }, clock + MINUTE)).toBe(false);
    expect(wasUndone(after, "b.txt", claim, clock)).toBe(false);
  });

  it.each([0, -600])("see no edit undone that was committed, dated %i minutes from now", async (minutes) => {
    edit();
    const before = await look(undefined);
    pass(minutes);
    git("commit", "-q", "-a", "-m", "second");
    pass(-minutes);
    expect((await look(before)).undone).toEqual({});
  });

  it("see no edit undone that was committed on a branch that HEAD has left again", async () => {
    edit();
    const before = await look(undefined);
    git("checkout", "-q", "-b", "side");
    git("commit", "-q", "-a", "-m", "second");
    git("checkout", "-q", "main");
    const after = await look(before);
    expect(after.head).toBe(before.head);
    expect(after.undone).toEqual({});
  });

  it("forget an edit that was undone when the clock is set back, and when it is too old", async () => {
    edit();
    const before = await look(undefined);
    git("checkout", "--", "a.txt");
    const after = await look(before);
    pass(-60);
    expect((await look(after)).undone).toEqual({});
    pass(100 * 24 * 60);
    expect((await look(after)).undone).toEqual({});
  });

  it("go on where they stopped when there are more folders than there is time for", async () => {
    const folders = [repo, ...["one", "two"].map((name) => join(repo, name))];
    for (const folder of folders.slice(1)) git("worktree", "add", "-q", folder);
    let passed = 0;
    // Each look takes longer than all of them may.
    vi.spyOn(performance, "now").mockImplementation(() => (passed += 300));
    let looks: Record<string, FolderLook> = {};
    const seen: number[] = [];
    for (let n = 0; n < 4; n += 1) {
      pass(1);
      looks = await lookAtFolders(folders, looks, clock, new AbortController().signal);
      seen.push(Object.keys(looks).length);
    }
    expect(seen).toEqual([1, 2, 3, 3]);
  });

  it("are not used when a part of what was saved is damaged", async () => {
    const whole = { at: 1, head: "x", tracked: ["a"], untracked: [], undone: { b: 1 } };
    expect(readLook(whole)).toEqual(whole);
    for (const part of Object.keys(whole)) {
      expect(readLook({ ...whole, [part]: undefined })).toBeUndefined();
    }
    expect(readLook({ ...whole, tracked: [1] })).toBeUndefined();
    expect(readLook({ ...whole, undone: { b: "1" } })).toBeUndefined();
  });
});
