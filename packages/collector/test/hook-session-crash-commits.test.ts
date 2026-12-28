/**
 * hook-session-crash-commits.test.ts: how many commits a session is counted that was killed and
 * went on, with a rebase, an amend or somebody else in between, by the installed hooks themselves.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hooksOf, makePlace, nextSecond, type Place } from "./support/hook-session.ts";

let { session, root, repo, state, agent, extra } = {} as Place;
const {
  git, write, commit, start, end, edit, passTests, stored, counts, withSlowGit, endKilledAfter,
} = hooksOf(() => ({ session, root, repo, state, agent, extra }));

beforeEach(() => {
  ({ session, root, repo, state, agent, extra } = makePlace());
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("commits that were made before a crash", () => {
  const at = (name: string) => join(root, name);
  /** One edit, one commit and one passed test of the session, then silence. */
  async function work(text: string): Promise<void> {
    await nextSecond();
    edit("b.ts", text);
    commit();
    passTests();
    await nextSecond();
  }
  const total = () => counts().reduce((sum, count) => sum + (count ?? 0), 0);

  it("counts the commits before a crash once when a later end was killed behind its delta", async () => {
    start();
    await work("1"); // crash
    start("resume");
    await work("2");
    endKilledAfter(3);
    start("resume");
    await work("3");
    end();
    expect(total()).toBe(3);
  }, 60_000);

  it("does not count the commits of others in main after a crash in a worktree that was removed", async () => {
    git("worktree", "add", "-q", "-b", "side", at("W"));
    for (let i = 0; i < 3; i++) commit(); // somebody else's, before the session
    await nextSecond();
    const main = repo;
    repo = at("W");
    start();
    await work("1"); // crash
    repo = main;
    git("worktree", "remove", "--force", at("W"));
    start("resume");
    passTests();
    end();
    expect(total()).toBeLessThanOrEqual(1);
  }, 60_000);

  it.each(["merge", "amend"])("counts a commit made before a crash once after a %s", async (how) => {
    if (how === "merge") git("checkout", "-q", "-b", "side");
    start();
    await work("1"); // crash
    if (how === "merge") git("checkout", "-q", "main");
    start("resume");
    await nextSecond();
    if (how === "merge") git("merge", "-q", "--ff-only", "side");
    else git("commit", "-q", "--amend", "-m", "again");
    passTests();
    end();
    expect(total()).toBe(1);
  }, 60_000);

  it("does not count commits from before a crash that the resumed run threw away", async () => {
    start();
    await work("1");
    await work("2"); // crash
    start("resume");
    git("reset", "-q", "--hard", "HEAD~2");
    passTests();
    end();
    expect(total()).toBe(0);
  }, 60_000);

  it("does not count a commit from before a crash that was thrown away before the next one", async () => {
    start();
    await work("1"); // crash
    start("resume");
    await nextSecond();
    git("reset", "-q", "--hard", "HEAD~1");
    passTests();
    await nextSecond(); // crash
    start("resume");
    passTests();
    end();
    expect(total()).toBe(0);
  }, 60_000);

  it("counts a commit once that was amended between two crashes", async () => {
    start();
    await work("1"); // crash
    start("resume");
    await nextSecond();
    git("commit", "-q", "--amend", "-m", "again");
    passTests();
    await nextSecond(); // crash
    start("resume");
    passTests();
    end();
    expect(total()).toBe(1);
  }, 60_000);

  it.each(["end", "crash"])("counts a commit once that was amended on a branch the resume was not on (%s)", async (how) => {
    git("checkout", "-q", "-b", "side");
    start();
    await work("1"); // crash
    git("checkout", "-q", "main");
    await nextSecond();
    start("resume");
    git("checkout", "-q", "side");
    git("commit", "-q", "--amend", "-m", "again");
    passTests();
    if (how === "crash") {
      await nextSecond();
      start("resume");
      passTests();
    }
    end();
    expect(total()).toBe(1);
  }, 60_000);

  it.each([
    ["one crash, when the run commits again", 1, 1],
    ["two crashes, when the run did nothing between them", 2, 0],
    ["two crashes, when the run committed before each", 3, 0],
  ])("counts the commits of a branch that somebody else squashed after %s", async (_when, crashes, commitsAfter) => {
    git("checkout", "-q", "-b", "side");
    start();
    await work("1"); // crash
    if (crashes === 3) {
      start("resume");
      await work("2"); // crash
    }
    git("checkout", "-q", "main");
    git("merge", "-q", "--squash", "side");
    commit(); // somebody else's
    git("branch", "-q", "-D", "side");
    await nextSecond();
    start("resume");
    if (commitsAfter === 1) await work("3");
    if (crashes === 2) {
      passTests();
      await nextSecond(); // crash
      start("resume");
    }
    end();
    expect(total()).toBe(crashes === 3 ? 2 : 1 + commitsAfter);
  }, 60_000);

  const goOn = () => git("-c", "core.editor=true", "rebase", "--continue");
  const solve = () => {
    write("b.ts", "export const both = 1;\n");
    git("add", "-A");
    goOn();
  };
  /** The run commits in the worktree W, and then a rebase there stands at a conflict in `b.ts`. */
  async function stopInRebase(names: string[], older = 0, place = ["-b", "side"]): Promise<void> {
    git("worktree", "add", "-q", ...place, at("W"));
    const main = repo;
    repo = at("W");
    for (let i = 0; i < older; i++) {
      write(`older${i}.ts`, "export const theirs = 1;\n");
      commit(); // somebody else's
    }
    await nextSecond();
    start();
    await nextSecond();
    for (const name of names) {
      edit(name, "export const mine = 1;\n");
      commit();
    }
    passTests();
    await nextSecond();
    repo = main;
    for (let i = 0; i < 5; i++) {
      write("b.ts", `export const theirs = ${i};\n`);
      commit();
    }
    repo = at("W");
    expect(() => git("rebase", "main")).toThrow();
  }
  const OWN = ["one.ts", "b.ts", "three.ts"];

  it.each([
    ["a branch", "somebody else gives it up"],
    ["a branch", "the resumed run gives it up"],
    ["a branch", "the resumed run goes on with it"],
    ["a branch", "the resumed run goes on with it, and steps to another branch"],
    ["a branch", "the resumed run goes on with it, and the next one undoes it after another crash"],
    ["a branch", "the resumed run ends there, and the next one goes on with it"],
    ["a branch", "its call was killed too, and the resumed run goes on with it"],
    ["a detached HEAD", "the resumed run gives it up"],
    ["a detached HEAD", "the resumed run goes on with it"],
  ])("counts only the commits of the run, once, when a rebase on %s stood at a conflict in a crash and %s", async (place, how) => {
    await stopInRebase(OWN, 0, place === "a branch" ? ["-b", "side"] : ["--detach"]);
    if (!how.startsWith("its call")) passTests();
    await nextSecond(); // crash
    if (how.startsWith("somebody")) git("rebase", "--abort");
    start("resume");
    await nextSecond();
    if (how.endsWith("run gives it up")) git("rebase", "--abort");
    if (how.includes("ends there")) {
      passTests();
      end();
      start("resume");
      await nextSecond();
    }
    if (how.includes("goes on with it")) solve();
    if (how.endsWith("another branch")) git("checkout", "-q", "-b", "other", "main");
    if (how.endsWith("another crash")) {
      passTests();
      await nextSecond(); // crash
      start("resume");
      await nextSecond();
      git("reset", "-q", "--hard", "ORIG_HEAD");
    }
    passTests();
    end();
    expect(total()).toBe(3);
  }, 60_000);

  const amend = () => {
    write("three.ts", "export const mine = 2;\n");
    git("add", "-A");
    git("commit", "-q", "--amend", "--no-edit");
  };

  it.each([
    ["that stood at a conflict in it", "amends its last commit", 3],
    ["that stood at a conflict in it", "throws its last commit away", 2],
    ["that began after it", "amends its last commit", 3],
    ["that began after it", "undoes that and throws its last commit away", 2],
  ])("counts its commits once after a crash when somebody else went on with a rebase %s and the resumed run %s", async (which, how, expected) => {
    await stopInRebase(OWN);
    const isLater = which === "that began after it";
    if (isLater) git("rebase", "--abort");
    passTests();
    await nextSecond(); // crash
    if (isLater) expect(() => git("rebase", "main")).toThrow();
    solve();
    await nextSecond();
    start("resume");
    await nextSecond();
    if (how.startsWith("undoes")) git("reset", "-q", "--hard", "ORIG_HEAD");
    if (how.startsWith("amends")) amend();
    else git("reset", "-q", "--hard", "HEAD~1");
    passTests();
    end();
    expect(total()).toBe(expected);
  }, 60_000);

  it("does not take an amend for the copy of a rebase that was given up before a second crash", async () => {
    await stopInRebase(OWN);
    passTests();
    await nextSecond(); // crash
    start("resume");
    await nextSecond();
    git("rebase", "--abort");
    passTests();
    await nextSecond(); // crash
    start("resume");
    await nextSecond();
    amend();
    passTests();
    end();
    expect(total()).toBe(3);
  }, 60_000);

  it.each([
    ["made at a stop of a rebase that went through later", 3],
    ["made and moved by a rebase that its run began and ended", 4],
  ])("counts the commits that were %s, also when somebody else squashes the branch after a second crash", async (which, expected) => {
    const isStopped = which.startsWith("made at a stop");
    git("checkout", "-q", "-b", "side");
    start();
    await work("1");
    await work("2"); // crash, or the rebase stops
    if (isStopped) {
      git("-c", "sequence.editor=sed -i.bak 1s/pick/edit/", "rebase", "-q", "-i", "--no-ff", "HEAD~2");
      edit("c.ts", "export const mine = 1;\n");
      commit();
      passTests();
      await nextSecond(); // crash
      start("resume");
      await nextSecond();
      goOn();
      passTests();
      await nextSecond(); // crash
    } else {
      git("checkout", "-q", "main");
      write("c.ts", "export const theirs = 1;\n");
      commit(); // somebody else's
      git("checkout", "-q", "side");
      await nextSecond();
      start("resume");
      await nextSecond();
      git("rebase", "-q", "main");
      await work("3"); // crash
    }
    git("checkout", "-q", "main");
    git("merge", "-q", "--squash", "side");
    commit(); // somebody else's
    git("branch", "-q", "-D", "side");
    await nextSecond();
    start("resume");
    passTests();
    end();
    expect(total()).toBe(expected);
  }, 60_000);

  it.each(["somebody else", "the run"])("does not count the older commits of its branch when %s began the rebase that stood at a conflict at the resume", async (who) => {
    await stopInRebase(["b.ts"], 5);
    if (who === "the run") passTests();
    await nextSecond(); // crash
    start("resume");
    await nextSecond();
    solve();
    passTests();
    end();
    expect(total()).toBe(1);
  }, 60_000);

  it.each([
    ["is killed too, and somebody else goes on with it", [3]],
    ["ends there, and somebody else goes on with it", [undefined, 3]],
    ["is killed too, and somebody else squashes the branch", [3]],
  ])("counts its commits once when a rebase stood at a conflict in a crash, the resumed run %s", async (how, expected) => {
    await stopInRebase(OWN);
    passTests();
    await nextSecond(); // crash
    start("resume");
    passTests();
    if (how.startsWith("ends")) end();
    await nextSecond();
    if (how.endsWith("squashes the branch")) {
      git("rebase", "--abort");
      git("checkout", "-q", "--detach", "main");
      commit();
      git("branch", "-q", "-D", "side");
    } else {
      solve();
    }
    await nextSecond();
    start("resume");
    passTests();
    end();
    expect(counts()).toEqual(expected);
  }, 60_000);

  it("counts its commits once when a rebase stood at a conflict in a crash, and the run went on and ended in main", async () => {
    await stopInRebase(OWN);
    passTests();
    await nextSecond(); // crash
    repo = at("repo");
    start("resume");
    await nextSecond();
    repo = at("W");
    solve();
    repo = at("repo");
    passTests();
    end();
    expect(total()).toBe(3);
  }, 60_000);

  it.each(["--path-format", "rev-list"])("counts its commits once when a rebase stood at a conflict in a crash, and git was too slow for %s at the resume", async (call) => {
    await stopInRebase(OWN);
    passTests();
    await nextSecond(); // crash
    withSlowGit(call, () => start("resume"));
    await nextSecond();
    solve();
    passTests();
    end();
    expect(total()).toBe(3);
  }, 60_000);

  it.each([
    "somebody else gives it up",
    "the resumed run gives it up",
    "the resumed run goes on with it",
  ])("counts what the run committed at a stop of a rebase before a crash only where that ends: %s", async (how) => {
    await stopInRebase(OWN);
    write("b.ts", "export const both = 1;\n");
    commit();
    passTests();
    await nextSecond(); // crash
    if (how.startsWith("somebody")) git("rebase", "--abort");
    start("resume");
    await nextSecond();
    if (how.endsWith("run gives it up")) git("rebase", "--abort");
    if (how.endsWith("goes on with it")) goOn();
    passTests();
    end();
    expect(total()).toBe(3);
  }, 60_000);

  it("counts all that was picked before a crash at a stop of a rebase, where one commit was split", async () => {
    start();
    // A script does all of this in one second.
    const second = `@${Math.floor(Date.now() / 1_000)} +0000`;
    extra = { GIT_AUTHOR_DATE: second, GIT_COMMITTER_DATE: second };
    for (const name of ["one.ts", "two.ts", "three.ts"]) {
      edit(name, "export const mine = 1;\n");
      commit();
    }
    git("-c", "sequence.editor=sed -i.bak 3s/pick/edit/", "rebase", "-q", "-i", "--no-ff", "HEAD~3");
    git("reset", "-q", "HEAD~1");
    await nextSecond(); // The author's second tells the parts from the copy of the split commit.
    for (const name of ["a.ts", "b.ts"]) {
      write(name, "export const part = 1;\n");
      git("add", name);
      git("commit", "-q", "-m", name);
    }
    extra = {};
    passTests();
    await nextSecond(); // crash
    start("resume");
    await nextSecond();
    rmSync(join(repo, "three.ts"));
    goOn();
    passTests();
    end();
    expect(total()).toBe(4);
  }, 60_000);

  it("counts what was committed on a detached HEAD after a rebase, which git does not call finished there", async () => {
    git("worktree", "add", "-q", "--detach", at("W"));
    write("c.ts", "export const theirs = 1;\n");
    commit(); // somebody else's
    repo = at("W");
    start();
    await work("1");
    git("rebase", "-q", "main");
    await work("2");
    await work("3"); // crash
    start("resume");
    await work("4");
    end();
    // The commit of somebody else is among them, as without a crash.
    expect(total()).toBe(5);
  }, 60_000);

  it.each([0, 2])("does not count the way back from an old commit where HEAD stood in a crash (%i commits)", async (made) => {
    for (let i = 0; i < 6; i++) commit(); // somebody else's
    await nextSecond();
    start();
    for (let i = 0; i < made; i++) await work(`${i}`);
    git("checkout", "-q", "--detach", "HEAD~5");
    passTests();
    await nextSecond(); // crash
    start("resume");
    await nextSecond();
    git("checkout", "-q", "main");
    passTests();
    end();
    expect(total()).toBe(made);
  }, 60_000);

  it.each([
    ["a rebase", ["rebase", "-q", "main", "side"], 1],
    ["checkout -B", ["checkout", "-q", "-B", "side", "main"], 0],
  ])("does not count a commit that %s took off its branch while HEAD was on another", async (_how, command, expected) => {
    git("checkout", "-q", "-b", "side");
    start();
    await work("1"); // crash
    git("checkout", "-q", "main");
    write("c.ts", "export const theirs = 1;\n");
    commit(); // somebody else's
    await nextSecond();
    start("resume");
    await nextSecond();
    git(...command);
    passTests();
    end();
    expect(total()).toBe(expected);
  }, 60_000);

  it.each([
    ["a merge whose message has a scope", [
      ["merge", "-q", "--no-commit", "--no-ff", "side"],
      ["commit", "-q", "-m", "feat(edit): take it in"],
      ["reset", "-q", "--soft", "HEAD~1"],
      ["commit", "-q", "-m", "all in one"],
    ]],
    ["a cherry-pick that only moved HEAD", [
      ["cherry-pick", "--ff", "side"],
      ["commit", "-q", "--amend", "-m", "again"],
    ]],
  ])("counts a commit once that the resumed run got by %s, and then replaced", async (_how, commands) => {
    git("checkout", "-q", "-b", "side");
    start();
    await work("1"); // crash
    git("checkout", "-q", "main");
    await nextSecond();
    start("resume");
    await nextSecond();
    for (const command of commands) git(...command);
    git("branch", "-q", "-D", "side");
    passTests();
    end();
    expect(total()).toBe(1);
  }, 60_000);

  it("asks git about many places of HEAD at once", async () => {
    for (let i = 0; i < 40; i++) commit();
    start();
    await work("1"); // crash
    start("resume");
    await nextSecond();
    for (let i = 1; i <= 40; i++) git("checkout", "-q", "--detach", `main~${i}`);
    git("checkout", "-q", "main");
    passTests();
    writeFileSync(join(root, "asked"), "");
    end();
    const asked = readFileSync(join(root, "asked"), "utf8").split("\n");
    const lists = asked.filter((command) => command.includes("rev-list"));
    expect(lists.length).toBeGreaterThan(0);
    expect(lists.length).toBeLessThan(10);
    expect(total()).toBe(1);
  }, 60_000);

  it("counts the commits before a crash after a stretch in a plain folder", async () => {
    start();
    await work("1"); // crash
    const main = repo;
    repo = at("plain");
    mkdirSync(repo);
    start("resume");
    end();
    repo = main;
    start("resume");
    await work("2");
    end();
    expect(total()).toBe(2);
  }, 60_000);

  it("stores a receipt and a count after a squash behind an end killed after its delta", async () => {
    start();
    await work("1");
    await work("2");
    await work("3");
    endKilledAfter(3);
    start("resume");
    await nextSecond();
    git("reset", "-q", "--soft", "HEAD~3");
    git("commit", "-q", "--allow-empty", "-m", "squash");
    passTests();
    const ended = end();
    expect(ended.stderr).toBe("");
    expect(stored("session.integrity")).toHaveLength(1);
    expect(counts()).toEqual([3, 0]);
  }, 60_000);

  it("counts a commit made in a detached worktree before a crash, after a commit in main", async () => {
    git("worktree", "add", "-q", "--detach", at("W"));
    const main = repo;
    repo = at("W");
    start();
    await work("1");
    repo = main;
    start("resume");
    await work("2");
    end();
    expect(total()).toBe(2);
  }, 60_000);

  it("counts commits before a crash when git was too slow at the resume", async () => {
    start();
    await work("1");
    withSlowGit("rev-parse HEAD", () => start("resume"));
    await work("2");
    end();
    start("resume");
    await work("3");
    end();
    expect(total()).toBeGreaterThanOrEqual(2);
  }, 60_000);
});
