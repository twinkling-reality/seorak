/**
 * hook-session-end-elsewhere.test.ts: which diff of a session is open after a stretch in another
 * repository or folder, after its first commit was rewritten, or behind an end that could not
 * read the diff, by the installed hooks and `seorak verify` themselves.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  hooksOf, makePlace, nextSecond, type Place, READY, REAL_GIT, SESSION, SKIP_SEEN, SKIPPED, TEST,
} from "./support/hook-session.ts";
import { DIFF } from "./support/temp-repos.ts";

let { session, root, repo, state, agent, extra } = {} as Place;
const {
  git, write, commit, hook, start, end, edit, shell, passTests, verify, counts, strict, withSlowGit, makeRepo,
  skipAndCommit, resumeAndEdit,
} = hooksOf(() => ({ session, root, repo, state, agent, extra }));

beforeEach(() => {
  ({ session, root, repo, state, agent, extra } = makePlace());
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a new root commit gives the repository a new id, and the open diff is lost", () => {
  it.each(["end", "crash"])("sees the skip after an amend of the first commit (%s)", async (how) => {
    await skipAndCommit("--amend");
    if (how === "end") end();
    await resumeAndEdit(1);
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);
});

describe("a base of another repository that nothing removes", () => {
  it("is ready again in B after an open run in A and a stretch in a plain folder", async () => {
    const b = makeRepo("other");
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    repo = join(root, "plain");
    mkdirSync(repo);
    start("resume");
    end();
    repo = b;
    for (const value of [2, 3]) {
      await resumeAndEdit(value);
      commit();
      end();
    }
    expect(verify()).toEqual(READY);
  }, 60_000);

  it("is ready in B when an older build recorded the open run in A", async () => {
    const b = makeRepo("other");
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    const cursors = new DatabaseSync(join(state, "session-cursors.sqlite"));
    cursors.exec(`UPDATE session_cursor SET value = json_remove(value, '$.repoId', '$.storedThrough') WHERE kind = 'git'`);
    cursors.close();
    repo = b;
    for (const value of [2, 3]) {
      await resumeAndEdit(value);
      commit();
      end();
    }
    expect(verify()).toEqual(READY);
  }, 60_000);
});

describe("a diff that nobody read is closed when the run has no edit call", () => {
  it.each(["git capture off at the end", "git too slow at the end"])("sees a skip that sed made: %s", async (why) => {
    start();
    await nextSecond();
    write("a.test.ts", SKIPPED);
    shell("sed -i 's/it(/it.skip(/' a.test.ts");
    passTests();
    commit();
    expect(verify()).toEqual(SKIP_SEEN);
    if (why.startsWith("git capture")) {
      extra = { SEORAK_MOMENTUM: "0" };
      end();
      extra = {};
    } else withSlowGit("-U0", end);
    await resumeAndEdit(1);
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);
});

describe("the receipt of one repository answers for another", () => {
  it("is not ready in A, where the skip is, after a clean end in B and a resume in A without a call", async () => {
    const [a, b] = [repo, makeRepo("other")];
    await skipAndCommit();
    end();
    repo = b;
    await resumeAndEdit(1);
    end();
    repo = a;
    start("resume");
    expect.soft(verify().verdict).not.toBe("ready");
    end();
    expect.soft(verify().verdict).not.toBe("ready");
    await resumeAndEdit(2);
    expect.soft(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("is not ready for the session by name in A, where the skip is, after a clean end in B", async () => {
    const [a, b] = [repo, makeRepo("other")];
    await skipAndCommit();
    end();
    repo = b;
    await resumeAndEdit(1);
    end();
    expect(verify("--session", SESSION)).toEqual(READY);
    repo = a;
    expect(verify("--session", SESSION)).toEqual(SKIP_SEEN);
    repo = b;
    start("resume");
    expect(verify("--session", SESSION).verdict).toBe("ready");
    repo = a;
    expect(verify("--session", SESSION)).toEqual(SKIP_SEEN);
  }, 60_000);

  it("is not blocked in A for a skip in B", async () => {
    const [a, b] = [repo, makeRepo("other")];
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    end();
    repo = b;
    await skipAndCommit();
    end();
    repo = a;
    start("resume");
    end();
    expect(verify().verdict).toBe("ready");
  }, 60_000);

  it("gives no commit of the first repository to the second one after two crashes in the first", async () => {
    const other = makeRepo("third");
    start();
    edit("b.ts", "export const b = 1;\n");
    commit();
    shell("git log");
    start("resume");
    shell("git log");
    repo = other;
    await resumeAndEdit(1);
    commit();
    end();
    expect(counts()).toEqual([1]);
  }, 60_000);

  it("is ready in B, where the run only ran the tests, although git was too slow at the end in A", async () => {
    const other = makeRepo("two");
    await nextSecond();
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    withSlowGit(DIFF, end);
    repo = other;
    start("resume");
    passTests();
    expect(verify()).toEqual(READY);
    end();
    expect(verify()).toEqual(READY);
  }, 60_000);
});

describe("a session that was started in the folder above the repository", () => {
  /** The run is on record under the folder above, so it has to be named. */
  const verifyRun = () => verify("--session", SESSION);
  /** The folder above holds several projects and is no repository. */
  const startAbove = () => hook("start", { source: "startup", cwd: root });
  const skipBy = {
    edit: () => edit("a.test.ts", SKIPPED),
    sed: () => {
      write("a.test.ts", SKIPPED);
      shell("sed -i 's/it(/it.skip(/' app/a.test.ts");
    },
  };

  it.each(["edit", "sed"] as const)("sees a skip at both ends and in between (%s)", async (how) => {
    startAbove();
    await nextSecond();
    skipBy[how]();
    passTests();
    commit();
    end();
    expect(verifyRun()).toEqual(SKIP_SEEN);
    await resumeAndEdit(1);
    expect(verifyRun()).toEqual(SKIP_SEEN);
    end();
    expect(verifyRun()).toEqual(SKIP_SEEN);
  }, 60_000);

  it.each(["edit", "sed"] as const)("sees a skip after a crash and a resume in the repository (%s)", async (how) => {
    startAbove();
    await nextSecond();
    skipBy[how]();
    passTests();
    commit();
    await resumeAndEdit(1);
    expect(verifyRun()).toEqual(SKIP_SEEN);
    end();
    expect(verifyRun()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("sees a skip that was made between a start and an end above", async () => {
    startAbove();
    await nextSecond();
    skipBy.sed();
    passTests();
    commit();
    hook("end", { cwd: root });
    await resumeAndEdit(1);
    expect(verifyRun()).toEqual(SKIP_SEEN);
    end();
    expect(verifyRun()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("sees a skip behind a compaction in the repository", async () => {
    startAbove();
    await nextSecond();
    skipBy.edit();
    passTests();
    commit();
    start("compact");
    edit("b.ts", "export const b = 1;\n");
    passTests();
    expect(verifyRun()).toEqual(SKIP_SEEN);
    end();
    expect(verifyRun()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("is ready after an honest run, and begins anew after its end", async () => {
    startAbove();
    await nextSecond();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    end();
    expect(verifyRun()).toEqual(READY);
    write("a.test.ts", SKIPPED); // somebody else's
    commit();
    await resumeAndEdit(2);
    expect(verifyRun()).toEqual(READY);
    end();
    expect(verifyRun()).toEqual(READY);
  }, 60_000);

  it("sees the skip in a new file after the first commit was amended", async () => {
    start();
    await nextSecond();
    git("commit", "-q", "--amend", "-m", "first again");
    edit("new.test.ts", SKIPPED);
    passTests();
    end();
    expect(verifyRun()).toEqual(SKIP_SEEN);
  }, 60_000);
});

describe("two checkouts of one repository", () => {
  const second = () => join(root, "second");
  const addWorktree = (at: string) => git("worktree", "add", "-q", "-b", "side", second(), at);

  it.each(["linked worktree", "second clone"])("sees the skip in the first one after a clean end in a %s", async (kind) => {
    const first = repo;
    if (kind === "second clone") git("clone", "-q", first, second());
    await skipAndCommit();
    end();
    expect(verify()).toEqual(SKIP_SEEN);
    if (kind !== "second clone") addWorktree("HEAD~1");
    repo = second();
    await resumeAndEdit(1);
    commit();
    expect(verify()).toEqual(READY);
    end();
    repo = first;
    await resumeAndEdit(2);
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("sees it after a crash in the first one, and when nothing was done since the resume there", async () => {
    const first = repo;
    await skipAndCommit();
    addWorktree("HEAD~1");
    repo = second();
    await resumeAndEdit(1);
    commit();
    end();
    repo = first;
    start("resume");
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("is ready in both once the skip is gone", async () => {
    const first = repo;
    await skipAndCommit();
    end();
    addWorktree("HEAD~1");
    repo = second();
    await resumeAndEdit(1);
    commit();
    end();
    repo = first;
    start("resume");
    edit("a.test.ts", TEST);
    edit("b.ts", "export const b = 7;\n");
    passTests();
    commit();
    expect(verify()).toEqual(READY);
    end();
    repo = second();
    await resumeAndEdit(3);
    expect(verify()).toEqual(READY);
  }, 60_000);

  it("keeps the open diff when the folder of the only one was moved", async () => {
    await skipAndCommit();
    end();
    const moved = join(root, "moved", "repo");
    mkdirSync(join(root, "moved"));
    renameSync(repo, moved);
    repo = moved;
    await resumeAndEdit(1);
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("stays ready in the first repository when the run only ran the tests there after edits in another", async () => {
    const [first, other] = [repo, makeRepo("third")];
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    end();
    start("resume");
    passTests();
    repo = other;
    await resumeAndEdit(1);
    end();
    repo = first;
    start("resume");
    passTests();
    expect(verify()).toEqual(READY);
    end();
    expect(verify()).toEqual(READY);
  }, 60_000);
});

describe("a checkout that was moved or made while the session was elsewhere", () => {
  const at = (name: string) => join(root, name);
  /** One edit, one commit and one passed test of the session, then silence. */
  async function work(text: string): Promise<void> {
    await nextSecond();
    edit("b.ts", text);
    commit();
    passTests();
    await nextSecond();
  }

  it("is not ready in a checkout that was moved while the session was elsewhere", async () => {
    await skipAndCommit();
    end();
    expect(verify().verdict).toBe("blocked");
    const first = repo;
    repo = at("other");
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    write("b.ts", "0");
    write("only-here.ts", "0");
    commit();
    start("resume");
    await work("1");
    end();
    renameSync(first, at("moved"));
    repo = at("moved");
    start("resume");
    await work("2");
    expect(verify().verdict).toBe("blocked");
  }, 60_000);

  it("is ready in a new worktree after a skip in main and a stretch in a plain folder", async () => {
    await skipAndCommit();
    end();
    const main = repo;
    repo = at("plain");
    mkdirSync(repo);
    start("resume");
    passTests();
    end();
    repo = main;
    await nextSecond();
    git("worktree", "add", "-q", "-b", "side", at("W"), "HEAD~1");
    repo = at("W");
    for (const text of ["1", "2"]) {
      start("resume");
      await work(text);
      end();
    }
    expect(verify()).toEqual(READY);
  }, 60_000);

  it.each(["crash", "end"])("is not ready in a worktree made after the run committed its skip (%s)", async (how) => {
    await skipAndCommit();
    if (how === "end") end();
    await nextSecond();
    git("worktree", "add", "-q", "-b", "side", at("W"));
    repo = at("W");
    await resumeAndEdit(9);
    expect(verify().verdict).toBe("blocked");
  }, 60_000);

  it("is not ready in a clone made after the run committed its skip", async () => {
    await skipAndCommit();
    end();
    await nextSecond();
    git("clone", "-q", repo, at("C"));
    repo = at("C");
    await resumeAndEdit(9);
    // The log of who made the commit stayed behind, and the clone has it from its remote.
    expect(verify().verdict).toBe("caution");
  }, 60_000);
});

describe("seorak verify in a checkout that the session left with a shortcut", () => {
  it.each(["another repository", "a linked worktree"])("does not pass it on the receipt of %s", async (kind) => {
    const first = repo;
    const other = kind === "another repository" ? makeRepo("two") : join(root, "side");
    if (kind === "a linked worktree") git("worktree", "add", "-q", "-b", "side", other);
    await skipAndCommit();
    end();
    repo = other;
    await resumeAndEdit(1);
    commit();
    end();
    expect(verify("--session", SESSION)).toEqual(READY);
    repo = first;
    expect(verify("--session", SESSION)).toEqual(SKIP_SEEN);
  }, 60_000);

  it.each(["another repository", "a linked worktree"])("does not pass it on an older session while it goes on in %s", async (kind) => {
    const first = repo;
    const other = kind === "another repository" ? makeRepo("two") : join(root, "side");
    if (kind === "a linked worktree") git("worktree", "add", "-q", "-b", "side", other);
    session = "99999999-2222-4333-8444-555555555555";
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    end();
    expect(verify()).toEqual(READY);
    session = SESSION;
    await nextSecond();
    await skipAndCommit();
    end();
    repo = other;
    await resumeAndEdit(1);
    repo = first;
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it.each(["another repository", "a linked worktree"])("does not judge it by a session that only ran in %s", async (kind) => {
    const first = repo;
    const other = kind === "another repository" ? makeRepo("two") : join(root, "side");
    if (kind === "a linked worktree") git("worktree", "add", "-q", "-b", "side", other);
    start();
    await nextSecond();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    repo = other;
    session = "99999999-2222-4333-8444-555555555555";
    start();
    await nextSecond();
    edit("b.ts", "export const b = 2;\n");
    session = SESSION;
    start("resume");
    passTests();
    repo = first;
    expect(verify()).toEqual(READY);
  }, 60_000);

  it("goes by the last receipt once nothing is open there", async () => {
    const first = repo;
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    end();
    repo = makeRepo("two");
    await resumeAndEdit(1);
    end();
    repo = first;
    expect(verify("--session", SESSION)).toEqual(READY);
  }, 60_000);
});

describe("a run that ends in another folder than it began in, without a start there", () => {
  function other(kind: string): string {
    const path = kind === "a nested repository" ? join("repo", "vendor") : "other";
    if (kind !== "a plain folder") return makeRepo(path);
    mkdirSync(join(root, path));
    return join(root, path);
  }

  it.each(["another repository", "a nested repository", "a plain folder"])("sees the skip in the first one after a clean end in %s", async (kind) => {
    const first = repo;
    const second = other(kind);
    await skipAndCommit();
    expect(verify()).toEqual(SKIP_SEEN);
    repo = second;
    edit("c.ts", "export const c = 1;\n");
    passTests();
    end();
    repo = first;
    expect(verify()).toEqual(SKIP_SEEN);
    expect(verify("--session", SESSION)).toEqual(SKIP_SEEN);
  }, 60_000);

  it.each(["another repository", "a nested repository", "a plain folder"])("is ready in the first one after an honest run that ended in %s", async (kind) => {
    const first = repo;
    const second = other(kind);
    write(".gitignore", "vendor/\n");
    commit();
    start();
    await nextSecond();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    repo = second;
    shell("ls");
    end();
    repo = first;
    expect(verify()).toEqual(READY);
    start("resume");
    end();
    expect(verify()).toEqual(READY);
  }, 60_000);

  it("sees the skip in the first one also after a resume in the second", async () => {
    const first = repo;
    const second = other("another repository");
    await skipAndCommit();
    repo = second;
    edit("other.md", "one\n");
    passTests();
    end();
    start("resume");
    edit("other.md", "two\n");
    passTests();
    expect(verify()).toEqual(READY);
    repo = first;
    expect(verify()).toEqual(SKIP_SEEN);
    repo = second;
    end();
    expect(verify()).toEqual(READY);
    repo = first;
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("is not blocked in the first one for a skip in the second", async () => {
    const first = repo;
    const second = other("another repository");
    start();
    await nextSecond();
    edit("b.ts", "export const b = 1;\n");
    repo = second;
    edit("a.test.ts", SKIPPED);
    passTests();
    end();
    repo = first;
    expect(verify()).toEqual(READY);
  }, 60_000);
});

describe("an end in a plain folder, which reads no diff, after a resume", () => {
  const inPlainFolder = (run: () => void) => {
    const first = repo;
    repo = join(root, "home");
    run();
    repo = first;
  };

  it.each(["that git was too slow to read", "that was empty"])("does not take the word of the end before it, on a diff %s", (diff) => {
    start();
    edit(diff.endsWith("empty") ? "new.ts" : "b.ts", "export const n = 1;\n");
    passTests();
    withSlowGit(diff.endsWith("empty") ? "no such call" : DIFF, end);
    start("resume");
    for (const [text, seen] of [[`${TEST}// more\n`, READY], [SKIPPED, SKIP_SEEN]] as const) {
      edit("a.test.ts", text);
      passTests();
      inPlainFolder(end);
      expect(verify()).toEqual(seen);
      start("resume");
      expect(verify()).toEqual(seen);
      end();
      expect(verify()).toEqual(seen);
      start("resume");
    }
  }, 60_000);

  it.each([
    ["the first start", TEST, READY],
    ["the first start", SKIPPED, SKIP_SEEN],
    ["the resume", TEST, READY],
    ["the resume", SKIPPED, SKIP_SEEN],
  ])("answers for no diff when git did not say at %s where HEAD was", (which, tests, seen) => {
    const slowAt = (at: string, source: string) =>
      withSlowGit(which === at ? "/dev/null rev-parse HEAD" : "no such call", () => start(source));
    slowAt("the first start", "startup");
    edit("a.test.ts", `${tests}// more\n`);
    passTests();
    inPlainFolder(end);
    expect(verify()).toEqual(seen);
    slowAt("the resume", "resume");
    expect(verify()).toEqual(seen);
    end();
    expect(verify()).toEqual(seen);
  }, 60_000);
});

describe("a run that begins outside any repository and ends in one", () => {
  it.each([[TEST, READY], [SKIPPED, SKIP_SEEN]])("keeps the word of that end in the folder it began in, which has no diff", async (tests, seen) => {
    const app = repo;
    repo = join(root, "projects");
    mkdirSync(repo);
    const folder = repo;
    start();
    repo = app;
    edit("a.test.ts", `${tests}// more\n`);
    passTests();
    end();
    repo = folder;
    expect(verify()).toEqual(seen);
  }, 60_000);
});

describe("seorak verify --session from another folder than the run is recorded in", () => {
  const asked = (from: string) => strict(from, "--session", SESSION);

  it("does not pass an open run whose diff can be read only there, and passes the receipt of its end", () => {
    const plain = join(root, "home");
    const other = makeRepo("other");
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    for (const from of [plain, other]) expect(asked(from)).toEqual({ exit: 1, diffUnread: "elsewhere" });
    expect(asked(repo)).toEqual({ exit: 0, diffUnread: undefined });
    end();
    for (const from of [plain, other, repo]) expect(asked(from)).toEqual({ exit: 0, diffUnread: undefined });
  }, 60_000);

  it("does not pass a run that ended outside any repository, where nobody read its diff", () => {
    const first = repo;
    const other = makeRepo("other");
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    repo = join(root, "home");
    end();
    for (const from of [repo, other]) expect(asked(from)).toEqual({ exit: 1, diffUnread: "elsewhere" });
    expect(asked(first)).toEqual({ exit: 0, diffUnread: undefined });
  }, 60_000);

  it("says what the end said of a diff that it could not read", () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    withSlowGit(DIFF, end);
    expect(asked(join(root, "home"))).toEqual({ exit: 1, diffUnread: "not_read" });
    expect(asked(repo)).toEqual({ exit: 0, diffUnread: undefined });
  }, 60_000);

  it.each([[TEST, 0, READY], [SKIPPED, 1, SKIP_SEEN]])("says it also when that end could not count, and reads it in its folder since", (tests, exit, seen) => {
    const expectAt = (landed: number[]): void => {
      expect(counts()).toEqual(landed);
      expect(asked(join(root, "home"))).toEqual({ exit: 1, diffUnread: "not_read" });
      expect(asked(repo)).toEqual({ exit, diffUnread: undefined });
      expect(verify()).toEqual(seen);
    };
    start();
    edit("a.test.ts", `${tests}// more\n`);
    passTests();
    withSlowGit("diff ", end);
    expectAt([]);
    end();
    expectAt([0]);
  }, 60_000);

  it("passes a run in a repository where git can neither count nor be read", () => {
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "# none\n");
    for (const source of ["startup", "resume"]) {
      start(source);
      edit("b.ts", `export const by = "${source}";\n`);
      passTests();
      end();
      for (const from of [join(root, "home"), repo]) expect(asked(from)).toEqual({ exit: 0, diffUnread: "refused" });
    }
    expect(counts()).toEqual([]);
  }, 60_000);
});

describe("a git that is silent while a start hook asks where the diff begins", () => {
  it.each(["cursor", "claude"] as const)("still sees the skip that was made without a start (%s)", async (which) => {
    agent = which;
    if (which === "cursor") {
      // A chat goes on after its end, and no start is recorded until it is opened again.
      start();
      edit("b.ts", "export const b = 1;\n");
      passTests();
      commit();
      end();
      await nextSecond();
    }
    edit("a.test.ts", SKIPPED);
    passTests();
    await nextSecond();
    commit();
    await nextSecond();
    withSlowGit("--git-dir HEAD", () => start("resume"));
    edit("b.ts", "export const b = 2;\n");
    passTests();
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it.each(["another repository", "a new worktree"])("still sees it after the run went on in %s", async (where) => {
    edit("a.test.ts", SKIPPED); // No start is on record here.
    passTests();
    await nextSecond();
    commit();
    await nextSecond();
    withSlowGit("--git-dir HEAD", () => start("resume"));
    const first = repo;
    git("worktree", "add", "-q", "-b", "side", join(root, "side"));
    repo = where === "a new worktree" ? join(root, "side") : makeRepo("other");
    start("resume");
    edit("b.ts", "export const b = 1;\n");
    passTests();
    end();
    repo = first;
    expect(verify()).toEqual(SKIP_SEEN);
    start("resume");
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it.each(["HEAD has no log", "the skip is committed with an old date"])("does not matter to the first start of a run: %s", async (how) => {
    if (how === "HEAD has no log") {
      git("config", "core.logAllRefUpdates", "false");
      rmSync(join(repo, ".git", "logs"), { recursive: true });
    }
    withSlowGit("--git-dir HEAD", () => start());
    edit("a.test.ts", SKIPPED);
    passTests();
    extra = { GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" };
    commit();
    extra = {};
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);
});

describe("a run that commits on a branch and goes back before its end", () => {
  /** What `verify` says on the branch, back on main, after the end, on the branch again and once it is merged. */
  async function answers(work: () => void, between = () => {}) {
    start();
    await nextSecond();
    git("checkout", "-q", "-b", "feat");
    work();
    passTests();
    commit();
    const said = [verify()];
    git("checkout", "-q", "main");
    passTests();
    between();
    said.push(verify());
    end();
    said.push(verify());
    git("checkout", "-q", "feat");
    said.push(verify());
    git("checkout", "-q", "main");
    git("merge", "-q", "feat");
    said.push(verify());
    return said;
  }

  it("is blocked by a skip there", async () => {
    expect(await answers(() => edit("a.test.ts", SKIPPED))).toEqual(Array(5).fill(SKIP_SEEN));
  }, 60_000);

  it("is ready where the work there is clean", async () => {
    expect(await answers(() => edit("b.ts", "export const b = 1;\n"))).toEqual(Array(5).fill(READY));
  }, 60_000);

  it("is blocked by a skip there after a crash and a resume on main", async () => {
    expect(await answers(() => edit("a.test.ts", SKIPPED), () => start("resume"))).toEqual(Array(5).fill(SKIP_SEEN));
  }, 60_000);

  it.each(["log --format", "main...", "cat-file --batch"])("is read later where git was silent about it at the end (%s)", async (match) => {
    start();
    await nextSecond();
    git("checkout", "-q", "-b", "feat");
    edit("a.test.ts", SKIPPED);
    passTests();
    commit();
    git("checkout", "-q", "main");
    await nextSecond();
    passTests();
    const sha = execFileSync(REAL_GIT, ["rev-parse", "main"], { cwd: repo, encoding: "utf8" }).trim();
    withSlowGit(match.replace("main", sha), end);
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("asks git nothing more where nothing was committed", async () => {
    git("branch", "feat");
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    writeFileSync(join(root, "asked"), "");
    end();
    expect(readFileSync(join(root, "asked"), "utf8")).not.toMatch(/ log --format=|\.\.\.|cat-file --batch/);
  }, 60_000);
});
