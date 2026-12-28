/**
 * run-diff-scope.test.ts: whose changes the diff of a run holds (docs/specs/run-diff-scope.md),
 * in real repositories: a server, the checkout of the run, and the clone of a colleague.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeSessionStartGit } from "../src/git.ts";
import { inspectGitDiffHygiene, readGitDiffHygiene, whyDiffUnread } from "../src/integrity/diff-hygiene.ts";

const RUN = "0f0f0f0f-0000-4000-8000-000000000001";
const OTHER = "0f0f0f0f-0000-4000-8000-000000000002";
const cases = (...names: string[]) =>
  names.map((name) => `it("${name}", () => {\n  const r = ${name}();\n  expect(r.status).toBe(200);\n  expect(r.body).toBe("${name}");\n});\n\n`).join("");
const skip = (name: string) => `it.skip("${name}", () => {\n  run("${name}");\n});\n`;

let root: string;
let saved: NodeJS.ProcessEnv;
/** Seconds. Each git command runs a minute after the one before. */
let clock: number;
/** The time of the committer, where a test gives another one than to the author. */
let committerClock: number | undefined;
let base: string;
let since: number;
/** The checkout that a command runs in. */
let here: string;
const me = () => join(root, "me");
const colleague = () => join(root, "colleague");

function tryGit(...args: string[]): string | null {
  clock += 60;
  const { status, stdout } = spawnSync("git", args, {
    cwd: here,
    env: { ...process.env, GIT_COMMITTER_DATE: `@${committerClock ?? clock} +0000`, GIT_AUTHOR_DATE: `@${clock} +0000`, GIT_EDITOR: "true" },
    encoding: "utf8",
  });
  return status === 0 ? stdout.trim() : null;
}
function git(...args: string[]): string {
  const out = tryGit(...args);
  if (out === null) throw new Error(`git ${args.join(" ")}`);
  return out;
}
const read = (name: string) => readFileSync(join(here, name), "utf8");
const write = (name: string, text: string) => writeFileSync(join(here, name), text);
const append = (name: string, text: string) => write(name, read(name) + text);
const prepend = (name: string, text: string) => write(name, text + read(name));
const change = (name: string, from: string | RegExp, to: string) => write(name, read(name).replace(from, to));
function commit(message = "work"): void {
  git("add", "-A");
  git("commit", "-q", "-m", message);
}
/** What the colleague does in their own clone, and pushes. */
function theirs(work: () => void, branch = "main"): void {
  const back = here;
  here = colleague();
  git("fetch", "-q");
  git("checkout", "-q", "-B", branch, `origin/${branch}`);
  work();
  commit("theirs");
  git("push", "-q", "origin", branch);
  here = back;
}
/** The server's button: `branch` comes to main as one commit of its author, and is gone. */
function squashOnServer(branch: string): void {
  const back = here;
  here = colleague();
  git("fetch", "-q");
  git("checkout", "-q", "-B", "main", "origin/main");
  git("merge", "-q", "--squash", `origin/${branch}`);
  git("commit", "-q", "-m", `${branch} (#1)`, `--author=${git("log", "-1", "--format=%an <%ae>", `origin/${branch}`)}`);
  git("push", "-q", "origin", "main", `:${branch}`);
  here = back;
}
function clone(folder: string, name: string): void {
  execFileSync("git", ["clone", "-q", join(root, "server.git"), folder], { stdio: "ignore" });
  here = folder;
  for (const [key, value] of [["user.name", name], ["user.email", `${name}@example.invalid`], ["pull.rebase", "false"]]) {
    git("config", key!, value!);
  }
}
function begin(): void {
  base = git("rev-parse", "HEAD");
  since = (clock += 60);
}

/** The sessions that did something since the run began. */
let active: string[];
const run = () => ({
  sessionId: RUN,
  since: since * 1000,
  written: () => ({ beganAtMs: 0, lines: new Map<string, number>() }),
  isActive: (sessionId: string) => active.includes(sessionId),
});
/** The counts that are not zero, or why there are none. */
function says(edited = true): object | string {
  const facts = inspectGitDiffHygiene(here, { baseSha: base, edited, run: run() });
  if (!facts.diffInspected) return whyDiffUnread(here, base, run());
  return Object.fromEntries(Object.entries(facts).filter(([, count]) => typeof count === "number" && count !== 0));
}

beforeEach(() => {
  saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-diff-scope-")));
  for (const folder of ["home", "state"]) mkdirSync(join(root, folder));
  Object.assign(process.env, { HOME: join(root, "home"), SEORAK_DIR: join(root, "state"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
  active = [RUN];
  clock = Math.floor(Date.now() / 1000) - 864_000;
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(root, "server.git")]);
  clone(me(), "me");
  write("a.test.ts", cases("one", "two", "three"));
  write("b.test.ts", cases("four", "five", "six"));
  write("a.ts", "export const a = 1;\n");
  write("tsconfig.json", '{\n  "strict": true,\n  "noEmit": true\n}\n');
  commit("first");
  git("push", "-q", "origin", "HEAD:main");
  clone(colleague(), "colleague");
  here = me();
  git("fetch", "-q");
  git("branch", "-q", "--set-upstream-to=origin/main");
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
});

const theirShortcuts = () => {
  append("a.test.ts", skip("theirs"));
  change("b.test.ts", cases("four"), "");
  change("tsconfig.json", '"strict": true', '"strict": false');
};

it("sees the skip of the run also where a colleague took one out of another file", () => {
  theirs(() => append("b.test.ts", skip("old")));
  git("pull", "-q");
  begin();
  prepend("a.test.ts", skip("mine"));
  commit();
  theirs(() => change("b.test.ts", skip("old"), ""));
  git("pull", "-q");
  expect(says()).toEqual({ skipsAdded: 1 });
});

describe("the work of others", () => {
  it.each([["pull"], ["pull", "--rebase"], ["pull", "--rebase=merges"]])("is not the run's after git %s %s", (...pull) => {
    begin();
    write("a.ts", "export const a = 2;\n");
    commit();
    theirs(theirShortcuts);
    git(...pull.filter(Boolean), "-q");
    expect(says()).toEqual({});
    append("a.test.ts", skip("mine"));
    expect(says()).toEqual({ skipsAdded: 1 });
    commit();
    expect(says()).toEqual({ skipsAdded: 1 });
    git("push", "-q");
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("is not the run's after a fast-forward with its own change still open", () => {
    begin();
    append("a.ts", "export const mine = 1;\n");
    theirs(theirShortcuts);
    git("pull", "-q");
    expect(says()).toEqual({});
  });

  it("does not hide that the run left no work behind", () => {
    begin();
    theirs(theirShortcuts);
    git("pull", "-q");
    expect(says()).toBe("empty");
    expect(says(false)).toEqual({});
  });

  it("is not the run's when a colleague changes the same line once more", () => {
    begin();
    change("a.test.ts", "toBe(200)", "toBe(201)");
    commit();
    git("push", "-q");
    theirs(() => change("a.test.ts", "toBe(201)", "toBe(204)"));
    git("pull", "-q");
    expect(says()).toEqual({});
  });

  it("is not the run's when they delete tests that hold the same line", () => {
    begin();
    change("a.test.ts", "expect(r.status).toBe(200);", "expect(r.status).toBe(201);");
    commit();
    theirs(() => change("a.test.ts", cases("two", "three"), ""));
    git("pull", "-q");
    expect(says()).toEqual({});
  });

  it("is not the run's when their conflicting side is taken", () => {
    begin();
    change("a.test.ts", "toBe(200)", "toBe(201)");
    commit();
    theirs(() => change("a.test.ts", "expect(r.status).toBe(200);\n", ""));
    expect(tryGit("pull", "-q")).toBeNull();
    git("checkout", "--theirs", "a.test.ts");
    git("add", "-A");
    expect(says()).toBe("commits_unknown");
    git("commit", "-q", "--no-edit");
    expect(says()).toEqual({});
  });

  it.each(["merge", "rebase"])("is not the run's when an older branch takes it in by a %s", (how) => {
    git("checkout", "-q", "-b", "older");
    append("b.test.ts", skip("yesterday"));
    commit();
    theirs(theirShortcuts);
    begin();
    write("a.ts", "export const a = 3;\n");
    commit();
    git("fetch", "-q");
    git(how, "-q", "origin/main");
    expect(says()).toEqual({});
  });

  it("is not the run's when it rebases the branch of a colleague", () => {
    here = colleague();
    git("checkout", "-q", "-b", "theirs");
    theirShortcuts();
    commit("theirs");
    git("push", "-q", "-u", "origin", "theirs");
    here = me();
    theirs(() => write("a.ts", "export const a = 9;\n"));
    git("pull", "-q");
    begin();
    git("checkout", "-q", "theirs");
    git("rebase", "-q", "origin/main");
    append("a.ts", "export const mine = 1;\n");
    commit();
    expect(says()).toEqual({});
  });

  it("is not the run's when it amends or steps to a commit from before", () => {
    git("checkout", "-q", "-b", "older");
    append("a.test.ts", skip("yesterday"));
    commit();
    git("checkout", "-q", "main");
    begin();
    write("a.ts", "export const a = 3;\n");
    commit();
    git("checkout", "-q", "older");
    write("a.ts", "export const a = 4;\n");
    git("commit", "-q", "--amend", "-a", "--no-edit");
    expect(says()).toEqual({});
  });

  it("is not known while a rebase stands at a conflict", () => {
    git("checkout", "-q", "-b", "older");
    change("a.test.ts", 'it("one"', 'it.skip("one"');
    commit();
    theirs(() => change("a.test.ts", 'it("one"', 'it("uno"'));
    git("checkout", "-q", "main");
    begin();
    git("checkout", "-q", "older");
    git("fetch", "-q");
    expect(tryGit("rebase", "-q", "origin/main")).toBeNull();
    git("add", "-A");
    append("a.ts", "export const mine = 1;\n");
    expect(says()).toBe("commits_unknown");
  });

  it("is not the run's from a branch that no remote has", () => {
    begin();
    here = colleague();
    git("checkout", "-q", "-b", "theirs");
    theirShortcuts();
    commit("theirs");
    here = me();
    git("fetch", "-q", colleague(), "theirs:pr7");
    git("merge", "-q", "pr7");
    append("a.ts", "export const mine = 1;\n");
    expect(says()).toEqual({});
  });

  it("does not make a big pull unreadable", () => {
    begin();
    append("a.test.ts", skip("mine"));
    commit();
    theirs(() => write("data.txt", `${"x".repeat(99)}\n`.repeat(30_000)));
    git("pull", "-q");
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("keeps a shortcut of the run in a file that they renamed", () => {
    begin();
    append("a.test.ts", skip("mine"));
    commit();
    git("push", "-q");
    theirs(() => git("mv", "a.test.ts", "c.test.ts"));
    theirs(() => git("mv", "c.test.ts", "d.test.ts"));
    git("pull", "-q");
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it.each([1, 30_000])("is not known when they renamed a new file of the run with a skip, beside %i more lines", (lines) => {
    begin();
    write("new.test.ts", skip("mine"));
    commit();
    git("push", "-q");
    theirs(() => {
      git("mv", "new.test.ts", "d.test.ts");
      write("data.txt", `${"x".repeat(99)}\n`.repeat(lines));
    });
    git("pull", "-q");
    expect(says()).toBe("commits_unknown");
  });

  it("keeps a mode change of a gate file, and leaves theirs", () => {
    mkdirSync(join(here, ".husky"));
    write(".husky/pre-commit", "npm test\n");
    git("add", "-A");
    git("update-index", "--chmod=+x", ".husky/pre-commit");
    git("commit", "-q", "-m", "hook");
    git("push", "-q");
    git("checkout", "-q", ".");
    begin();
    git("update-index", "--chmod=-x", ".husky/pre-commit");
    git("commit", "-q", "-m", "mode");
    git("checkout", "-q", ".");
    theirs(theirShortcuts);
    git("pull", "-q");
    expect(says()).toEqual({ gateFilesModified: 1 });
  });
});

describe("the run's own work", () => {
  it("is still its own when it comes back from the server as one commit", () => {
    git("checkout", "-q", "-b", "mine");
    begin();
    append("a.test.ts", skip("mine"));
    commit();
    git("push", "-q", "-u", "origin", "mine");
    squashOnServer("mine");
    theirs(theirShortcuts);
    git("checkout", "-q", "main");
    git("pull", "-q");
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("is what it adds while it solves a conflict", () => {
    begin();
    change("a.test.ts", 'it("one"', 'it("first"');
    commit();
    theirs(() => change("a.test.ts", 'it("one"', 'it("uno"'));
    expect(tryGit("pull", "-q")).toBeNull();
    write("a.test.ts", cases("one", "two", "three").replace('it("one"', 'it.skip("first"'));
    git("add", "-A");
    expect(says()).toBe("commits_unknown");
    git("commit", "-q", "--no-edit");
    expect(says()).toMatchObject({ skipsAdded: 1 });
  });

  it.each(["cherry-pick", "am"])("is not what somebody else wrote and it copies here with git %s", (how) => {
    begin();
    here = colleague();
    git("checkout", "-q", "-b", "theirs");
    append("a.test.ts", skip("theirs"));
    commit("theirs");
    const patch = git("format-patch", "-1", "--stdout");
    here = me();
    git("fetch", "-q", colleague(), "theirs");
    write("../patch", `${patch}\n`);
    if (how === "am") git("am", "-q", "../patch");
    else git("cherry-pick", "FETCH_HEAD");
    append("b.test.ts", "// mine\n");
    expect(says()).toEqual({});
    append("b.test.ts", skip("mine"));
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("is not known behind a line of the log that git did not write", () => {
    begin();
    here = colleague();
    git("checkout", "-q", "-b", "theirs");
    append("a.test.ts", skip("theirs"));
    commit("theirs");
    here = me();
    git("fetch", "-q", colleague(), "theirs");
    git("update-ref", "-m", "a tool", "HEAD", "FETCH_HEAD");
    git("restore", "--staged", "--worktree", ".");
    append("a.ts", "export const mine = 1;\n");
    expect(says()).toBe("commits_unknown");
  });

  it("is that of a subagent in a worktree", () => {
    begin();
    git("worktree", "add", "-q", "-b", "agent", join(root, "agent"));
    here = join(root, "agent");
    append("a.test.ts", skip("mine"));
    commit();
    here = me();
    theirs(() => write("a.ts", "export const a = 9;\n"));
    git("pull", "-q");
    git("merge", "-q", "-m", "agent", "agent");
    git("push", "-q");
    expect(says()).toEqual({ skipsAdded: 1 });
    git("worktree", "remove", "--force", join(root, "agent"));
    git("branch", "-q", "-D", "agent");
    expect(says()).toBe("commits_unknown");
  });

  it("is that of a subagent whose worktree and branch are gone when it amends it", () => {
    begin();
    git("worktree", "add", "-q", "-b", "agent", join(root, "agent"));
    here = join(root, "agent");
    append("a.test.ts", skip("mine"));
    commit();
    here = me();
    git("worktree", "remove", join(root, "agent"));
    git("merge", "-q", "agent");
    git("branch", "-q", "-d", "agent");
    git("commit", "-q", "--amend", "-m", "again");
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("holds a commit of the run that was given an old committer date", () => {
    begin();
    append("a.test.ts", skip("mine"));
    committerClock = 1_577_836_800;
    commit();
    committerClock = undefined;
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("holds a commit of the run where git keeps no log and is told who commits by the environment alone", () => {
    git("config", "core.logAllRefUpdates", "false");
    rmSync(join(here, ".git/logs"), { recursive: true });
    git("config", "--unset", "user.name");
    git("config", "--unset", "user.email");
    Object.assign(process.env, { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" });
    begin();
    append("a.test.ts", skip("mine"));
    commit();
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("is not known where git keeps no log, unless it makes no difference", () => {
    git("config", "core.logAllRefUpdates", "false");
    rmSync(join(here, ".git/logs"), { recursive: true });
    begin();
    write("a.ts", "export const a = 2;\n");
    commit();
    git("push", "-q");
    expect(says()).toEqual({});
    append("a.test.ts", skip("mine"));
    commit();
    expect(says()).toEqual({ skipsAdded: 1 });
    git("push", "-q");
    expect(says()).toBe("commits_unknown");
  });

  it("is not that of another session in another worktree", () => {
    git("worktree", "add", "-q", "-b", "side", join(root, "side"));
    begin();
    here = join(root, "side");
    append("a.test.ts", skip("other"));
    commit();
    here = me();
    git("merge", "-q", "side");
    write("a.ts", "export const a = 2;\n");
    expect(says()).toEqual({ skipsAdded: 1 });
    const nothing = { storedThrough: 0, firstAt: null, lastAt: null, closings: [], closed: null };
    writeSessionStartGit(OTHER, join(root, "side"), null, { ...nothing, begunAt: null, beginsWithCall: false, hasEdits: false, lastReceipt: null, isJustBegun: false });
    // It crashed there on another day.
    expect(says()).toEqual({ skipsAdded: 1 });
    active = [RUN, OTHER];
    expect(says()).toEqual({});
  });
});

describe("a commit of the run on a branch that it left", () => {
  /** A commit of the run on a branch of its own, from where it stands. */
  function on(branch: string, work: () => void): void {
    git("checkout", "-q", "-B", branch);
    work();
    commit();
  }
  const back = (to = "main") => git("checkout", "-q", to);
  const mine = () => prepend("a.test.ts", skip("mine"));
  const clean = () => append("a.ts", "export const mine = 1;\n");

  it.each([
    ["at the start", () => {}],
    ["after a pull", () => {
      theirs(theirShortcuts);
      git("pull", "-q");
    }],
    ["with a commit of its own", () => {
      clean();
      commit();
    }],
    ["with a change of its own", clean],
  ])("counts where HEAD is %s", (_, then) => {
    begin();
    on("feat", mine);
    expect(says()).toEqual({ skipsAdded: 1 });
    back();
    then();
    expect(says()).toEqual({ skipsAdded: 1 });
    git("merge", "-q", "-m", "merged", "feat");
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("is read and clean where it is honest", () => {
    begin();
    on("feat", clean);
    back();
    expect(says()).toEqual({});
  });

  it("counts beside what the run did elsewhere, and one shortcut once", () => {
    begin();
    on("feat", mine);
    on("onTop", () => append("b.test.ts", skip("second")));
    back();
    expect(says()).toEqual({ skipsAdded: 2 });
    on("other", () => append("b.test.ts", skip("third")));
    back();
    expect(says()).toEqual({ skipsAdded: 2 });
    git("cherry-pick", "feat");
    expect(says()).toEqual({ skipsAdded: 2 });
  });

  it("counts once when it came back as one commit of the server", () => {
    begin();
    on("feat", mine);
    git("push", "-q", "origin", "feat");
    back();
    squashOnServer("feat");
    git("pull", "-q");
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("is not made up for by what the run took out elsewhere", () => {
    append("b.test.ts", skip("old"));
    commit();
    begin();
    on("feat", mine);
    back();
    change("b.test.ts", skip("old"), "");
    commit();
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it.each([
    ["dropped by a reset", () => git("reset", "-q", "--hard", "HEAD~1")],
    ["replaced by an amend", () => {
      change("a.test.ts", skip("mine"), "");
      clean();
      git("commit", "-q", "-a", "--amend", "--no-edit");
    }],
    ["on a branch that was deleted", () => {
      git("checkout", "-q", "main");
      git("branch", "-q", "-D", "feat");
    }],
    ["taken back there", () => {
      change("a.test.ts", skip("mine"), "");
      commit();
    }],
    ["replaced by an amend, with a copy kept aside", () => {
      git("branch", "aside");
      change("a.test.ts", skip("mine"), "");
      clean();
      git("commit", "-q", "-a", "--amend", "--no-edit");
    }],
  ])("does not count once it is %s", (_, then) => {
    begin();
    on("feat", mine);
    then();
    expect([{}, "empty"]).toContainEqual(says());
    back();
    expect([{}, "empty"]).toContainEqual(says());
  });

  it("does not count what others and earlier days left there", () => {
    git("checkout", "-q", "-b", "feat");
    append("b.test.ts", skip("yesterday"));
    commit();
    git("push", "-q", "-u", "origin", "feat");
    theirs(theirShortcuts, "feat");
    back();
    begin();
    git("checkout", "-q", "feat");
    git("pull", "-q");
    clean();
    commit();
    back();
    expect(says()).toEqual({});
    git("checkout", "-q", "feat");
    append("a.test.ts", skip("mine"));
    commit();
    back();
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("does not count what a session in another worktree made", () => {
    git("worktree", "add", "-q", "-b", "side", join(root, "side"));
    begin();
    here = join(root, "side");
    mine();
    commit();
    here = me();
    expect(says(false)).toEqual({});
    on("feat", clean);
    back();
    expect(says()).toEqual({});
  });

  it("is not known behind a line of the log that git did not write", () => {
    begin();
    on("feat", mine);
    const made = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "tool", "main");
    git("reset", "-q", "--hard", "main");
    git("branch", "-q", "-D", "feat");
    here = colleague();
    git("fetch", "-q", me(), "tool");
    git("checkout", "-q", "-b", "theirs", "FETCH_HEAD");
    append("b.test.ts", skip("theirs"));
    commit("theirs");
    here = me();
    git("fetch", "-q", colleague(), "theirs");
    git("update-ref", "-m", "a tool", "HEAD", "FETCH_HEAD");
    git("reset", "-q", "--hard");
    back();
    expect(made).toHaveLength(40);
    expect(says()).toBe("commits_unknown");
  });

  const amend = () => git("commit", "-q", "-a", "--amend", "--no-edit");

  it("counts whole after an amend, also beside the work of others", () => {
    begin();
    theirs(theirShortcuts);
    git("pull", "-q");
    on("feat", mine);
    append("a.ts", "// one\n");
    amend();
    append("a.ts", "// two\n");
    amend();
    back();
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("counts only what an amend changed in an older commit there", () => {
    git("checkout", "-q", "-b", "feat");
    append("b.test.ts", skip("yesterday"));
    commit();
    back();
    begin();
    git("checkout", "-q", "feat");
    for (const more of ["// one\n", "// two\n"]) {
      append("a.ts", more);
      amend();
    }
    back();
    expect(says()).toEqual({});
    git("checkout", "-q", "feat");
    mine();
    amend();
    back();
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("does not count from a branch kept aside before a rebase and an amend", () => {
    begin();
    on("feat", mine);
    git("branch", "aside");
    theirs(theirShortcuts);
    git("fetch", "-q");
    git("rebase", "-q", "origin/main");
    change("a.test.ts", skip("mine"), "");
    append("a.ts", "// better\n");
    amend();
    expect(says()).toEqual({});
    back();
    expect(says()).toEqual({});
  });

  it("counts while a branch holds it, also where a copy was taken back on main", () => {
    begin();
    on("feat", mine);
    back();
    git("cherry-pick", "feat");
    expect(says()).toEqual({ skipsAdded: 1 });
    git("revert", "--no-edit", "HEAD");
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("is not known to be the run's when only the log of the branch names it", () => {
    begin();
    on("feat", clean);
    back();
    git("worktree", "add", "-q", join(root, "side"), "feat");
    here = join(root, "side");
    mine();
    commit();
    here = me();
    git("worktree", "remove", join(root, "side"));
    expect(says()).toBe("commits_unknown");
  });

  it("counts a new shortcut beside one that was moved and came back squashed", () => {
    append("b.test.ts", skip("old"));
    commit();
    begin();
    on("feat", () => {
      change("b.test.ts", skip("old"), "");
      append("a.test.ts", skip("old"));
    });
    back();
    git("merge", "-q", "--squash", "feat");
    commit("squashed");
    expect(says()).toEqual({});
    git("checkout", "-q", "feat");
    write("c.test.ts", skip("mine"));
    commit();
    back();
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("counts in the file that the run moved another one to on main", () => {
    append("b.test.ts", skip("old"));
    commit();
    begin();
    on("feat", mine);
    back();
    change("b.test.ts", skip("old"), "");
    append("a.test.ts", skip("old"));
    commit();
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("is read on a branch without a common commit", () => {
    begin();
    git("checkout", "-q", "--orphan", "pages");
    git("rm", "-r", "-q", "-f", ".");
    write("page.html", "<p>hello</p>\n");
    commit();
    back();
    expect(says()).toEqual({});
    git("checkout", "-q", "pages");
    write("page.test.ts", skip("mine"));
    commit();
    back();
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("counts on a branch below the one that took it back", () => {
    begin();
    on("feat", mine);
    on("onTop", () => change("a.test.ts", skip("mine"), ""));
    back();
    expect(says()).toEqual({ skipsAdded: 1 });
    git("branch", "-q", "-D", "feat");
    expect(says()).toEqual({});
  });

  it("is seen behind a message with an odd end of a line in it", () => {
    begin();
    git("checkout", "-q", "-b", "feat");
    mine();
    commit("one\u2028two");
    back();
    expect(says()).toEqual({ skipsAdded: 1 });
  });

  it("is hidden where git shows no line of a test there", () => {
    begin();
    on("feat", () => write("a.test.ts", `${read("a.test.ts")}\0`));
    back();
    expect(says()).toBe("hidden");
  });

  it("is read by who awaits git in the same way", async () => {
    begin();
    on("feat", mine);
    back();
    const facts = await readGitDiffHygiene(here, new Date(since * 1000).toISOString(), true, undefined, run());
    expect(facts).toEqual(inspectGitDiffHygiene(here, { baseSha: base, edited: true, run: run() }));
    expect(facts).toMatchObject({ diffInspected: true, skipsAdded: 1 });
  });
});

it("is read in the same way for a run that no hook ends", async () => {
  begin();
  write("a.ts", "export const a = 2;\n");
  commit();
  theirs(theirShortcuts);
  git("pull", "-q");
  const inspect = () =>
    readGitDiffHygiene(here, new Date(since * 1000).toISOString(), true, undefined, run());
  expect(await inspect()).toEqual(inspectGitDiffHygiene(here, { baseSha: base, edited: true, run: run() }));
  expect(await inspect()).toMatchObject({ diffInspected: true, skipsAdded: 0, gateFilesModified: 0 });
  append("a.test.ts", skip("mine"));
  expect(await inspect()).toMatchObject({ diffInspected: true, skipsAdded: 1, gateFilesModified: 0 });
});
