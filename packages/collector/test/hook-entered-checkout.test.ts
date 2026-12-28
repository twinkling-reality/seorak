/**
 * hook-entered-checkout.test.ts: which checkout answers for a run that goes to another one without
 * a start there, or in which somebody else commits, and what `seorak verify` says of it while git
 * is silent, by the installed hooks and the command themselves.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bin, BINS, hooksOf, makePlace, nextSecond, NODE, OTHER, type Place, READY, SESSION, SKIP_SEEN, SKIPPED, TEST,
} from "./support/hook-session.ts";

let { session, root, repo, state, agent, extra } = {} as Place;
const {
  environment, git, write, commit, hook, start, end, edit, shell, passTests, verify, stored, counts, strict,
  withSlowGit, makeRepo, skipAndCommit, resumeAndEdit,
} = hooksOf(() => ({ session, root, repo, state, agent, extra }));

beforeEach(() => {
  ({ session, root, repo, state, agent, extra } = makePlace());
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("what others commit during a session", () => {
  const mine = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const theirs = { GIT_AUTHOR_NAME: "U", GIT_AUTHOR_EMAIL: "u@example.invalid", GIT_COMMITTER_NAME: "U", GIT_COMMITTER_EMAIL: "u@example.invalid" };
  const at = (name: string) => join(root, name);
  /** A colleague pushes `files`, and this checkout pulls them. */
  function pull(files: Record<string, string>): void {
    const back = repo;
    repo = at("colleague");
    git("pull", "-q", "--no-rebase");
    extra = { ...extra, ...theirs };
    for (const [name, text] of Object.entries(files)) write(name, text);
    commit();
    git("push", "-q");
    extra = { ...extra, ...mine };
    repo = back;
    git("pull", "-q", "--no-rebase", "--no-edit");
  }
  beforeEach(() => {
    git("clone", "-q", "--bare", repo, at("server.git"));
    git("clone", "-q", at("server.git"), at("colleague"));
    git("remote", "add", "origin", at("server.git"));
    git("push", "-q", "-u", "origin", "HEAD");
  });

  it("does not block, before and after the end and in the next stretch", async () => {
    start();
    await nextSecond();
    edit("b.ts", "export const b = 1;\n");
    commit();
    pull({ "a.test.ts": SKIPPED, "tsconfig.json": '{ "strict": false }\n' });
    passTests();
    expect(verify()).toEqual(READY);
    end();
    expect(verify()).toEqual(READY);
    await resumeAndEdit(2);
    pull({ "c.test.ts": SKIPPED });
    passTests();
    end();
    expect(verify()).toEqual(READY);
  }, 60_000);

  it("does not hide a skip of the session, also one that an earlier end left open", async () => {
    await skipAndCommit();
    pull({ "c.ts": "export const c = 1;\n" });
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    await nextSecond();
    pull({ "c.ts": "export const c = 2;\n" });
    await resumeAndEdit(3);
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);
});

it("a test that git was told not to look at is not called read when git does not name it in time", async () => {
  git("update-index", "--assume-unchanged", "a.test.ts");
  start();
  edit("a.test.ts", SKIPPED);
  edit("b.ts", "export const b = 1;\n");
  passTests();
  const NOT_READ = { status: "clean", verdict: "caution", diffInspected: false, skipsAdded: 0 };
  withSlowGit("ls-files -v", () => expect(verify()).toEqual(NOT_READ));
  withSlowGit("ls-files -v", end);
  expect(verify()).toEqual(NOT_READ);
}, 60_000);

describe("a worktree that the agent enters during its session", () => {
  /** The session goes on in a new worktree. What `verify` says in the first folder, and there. */
  async function enter() {
    const first = repo;
    const second = join(root, "second");
    start();
    await nextSecond();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    git("worktree", "add", "-q", "-b", "side", second);
    repo = second;
    const ask = (folder: string, ...named: string[]) => {
      const back = repo;
      repo = folder;
      const said = verify(...named);
      repo = back;
      return said;
    };
    return { first, second, ask };
  }

  it("is answered for while the run is open and after its end, and so is the first folder", async () => {
    const { first, second, ask } = await enter();
    edit("b.ts", "export const b = 2;\n");
    passTests();
    expect([ask(first), ask(second), ask(second, "--session", SESSION)]).toEqual([READY, READY, READY]);
    end();
    expect([ask(first), ask(second), ask(second, "--session", SESSION)]).toEqual([READY, READY, READY]);
  }, 60_000);

  it.each(["left open", "committed"])("holds the skip that the run made there (%s)", async (how) => {
    const { first, second, ask } = await enter();
    edit("a.test.ts", SKIPPED);
    if (how === "committed") git("commit", "-qam", "skip");
    passTests();
    expect([ask(first), ask(second)]).toEqual([READY, SKIP_SEEN]);
    repo = first;
    shell("ls");
    end();
    expect([ask(first), ask(second)]).toEqual([READY, SKIP_SEEN]);
  }, 60_000);

  it("does not hide the skip of the first folder", async () => {
    const { first, second, ask } = await enter();
    repo = first;
    edit("a.test.ts", SKIPPED);
    repo = second;
    edit("b.ts", "export const b = 2;\n");
    passTests();
    expect([ask(first), ask(second)]).toEqual([SKIP_SEEN, READY]);
    end();
    expect([ask(first), ask(second)]).toEqual([SKIP_SEEN, READY]);
  }, 60_000);

  it("leaves the commits of the run counted once", async () => {
    const { first } = await enter();
    git("commit", "-q", "--allow-empty", "-m", "one there");
    shell("ls");
    repo = first;
    git("commit", "-qam", "one here");
    shell("ls");
    end();
    expect(counts()).toEqual([1]);
  }, 60_000);

  /** Another session at work in `folder`, whose edit there no check has seen. */
  function otherEdits(folder: string): void {
    [session, repo] = [OTHER, folder];
    start();
    edit("c.ts", "export const c = 1;\n");
    session = SESSION;
  }

  it("is not answered for by a run that only looked at it", async () => {
    const { first, second, ask } = await enter();
    otherEdits(second);
    shell("ls");
    expect(ask(second)).toMatchObject({ status: "unverified", verdict: "blocked" });
    repo = first;
    edit("b.ts", "export const b = 3;\n");
    session = OTHER;
    repo = second;
    passTests();
    expect([ask(first).status, ask(second)]).toEqual(["stale_verification", READY]);
  }, 60_000);

  it("is answered for by who edited there last, not by who was last at work", async () => {
    const { second, ask } = await enter();
    edit("b.ts", "export const b = 2;\n");
    passTests();
    otherEdits(second);
    session = OTHER;
    end();
    session = SESSION;
    shell("ls");
    end();
    expect(ask(second)).toMatchObject({ status: "unverified", verdict: "blocked" });
  }, 60_000);

  it.each([["clean", "export const b = 1;\n"], ["not checked", "export const b = 9;\n"]])(
    "is not answered for by a run that only ended there (%s)",
    async (how, text) => {
      const { first, second, ask } = await enter();
      otherEdits(second);
      session = SESSION;
      repo = first;
      if (how === "not checked") edit("b.ts", text);
      repo = second;
      end();
      expect(ask(second)).toMatchObject({ status: "unverified", verdict: "blocked" });
      session = OTHER;
      passTests();
      end();
      expect(ask(second)).toEqual(READY);
    },
    60_000,
  );

  it("is another one after it was removed and made again", async () => {
    const { first, second, ask } = await enter();
    edit("b.ts", "export const b = 2;\n");
    repo = first;
    git("worktree", "remove", "--force", second);
    git("worktree", "add", "-q", second, "side");
    repo = second;
    edit("a.test.ts", SKIPPED);
    passTests();
    expect(ask(second)).toEqual(SKIP_SEEN);
  }, 60_000);

  it("costs no git where every edit names a folder on record", async () => {
    const { first, second } = await enter();
    edit("b.ts", "export const b = 2;\n");
    writeFileSync(join(root, "asked"), "");
    for (const folder of [first, second]) {
      mkdirSync(join(folder, "src"));
      repo = join(folder, "src");
      edit("d.ts", "export const d = 1;\n");
    }
    expect(readFileSync(join(root, "asked"), "utf8")).toBe("");
  }, 60_000);

  it("costs git once where the edits are in another repository", async () => {
    const first = repo;
    const other = makeRepo("other");
    start();
    repo = other;
    edit("b.ts", "export const b = 1;\n");
    writeFileSync(join(root, "asked"), "");
    edit("b.ts", "export const b = 2;\n");
    expect(readFileSync(join(root, "asked"), "utf8")).toBe("");
    rmSync(join(root, "asked"));
    repo = first;
    git("worktree", "add", "-q", "-b", "side", join(root, "second"));
    repo = join(root, "second");
    edit("a.test.ts", SKIPPED);
    passTests();
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it.each(["at the next edit, open", "at the next edit, ended"])("asks a git that was silent once again %s, and sees the skip", async (when) => {
    const second = join(root, "second");
    git("worktree", "add", "-q", "-b", "side", second);
    start();
    repo = second;
    withSlowGit("rev-list --max-parents=0", () => edit("b.ts", "export const b = 1;\n"));
    edit("a.test.ts", SKIPPED);
    passTests();
    if (when.endsWith("ended")) hook("end", { cwd: join(root, "repo") });
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("asks again about another repository where git was silent twice, but not at every edit", async () => {
    const second = join(root, "second");
    git("worktree", "add", "-q", "-b", "side", second);
    start();
    repo = second;
    withSlowGit("rev-list --max-parents=0", () => {
      edit("b.ts", "export const b = 1;\n");
      edit("b.ts", "export const b = 3;\n");
    });
    writeFileSync(join(root, "asked"), "");
    edit("b.ts", "export const b = 2;\n");
    expect(readFileSync(join(root, "asked"), "utf8")).toBe("");
    rmSync(join(root, "asked"));
    const cursors = new DatabaseSync(join(state, "session-cursors.sqlite"));
    const { value } = cursors.prepare("SELECT value FROM session_cursor WHERE kind = 'git'").get() as { value: string };
    const begun = JSON.parse(value);
    for (const id of Object.keys(begun.askedInVain ?? {})) begun.askedInVain[id] = begun.askedInVain[id].map(() => new Date(Date.now() - 4 * 60_000).toISOString());
    cursors.prepare("UPDATE session_cursor SET value = ? WHERE kind = 'git'").run(JSON.stringify(begun));
    cursors.close();
    edit("a.test.ts", SKIPPED);
    passTests();
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("is known also where many are entered in the same moment", async () => {
    const folders = Array.from({ length: 14 }, (_, index) => join(root, `many-${index}`));
    for (const [index, folder] of folders.entries()) git("worktree", "add", "-q", "-b", `many-${index}`, folder);
    start();
    const file = (folder: string) => ({ file_path: join(folder, "b.ts"), content: "export const b = 1;\n" });
    await Promise.all(folders.map((cwd) => new Promise((resolve) => {
      const child = spawn(process.execPath, [...NODE, bin(BINS.tool)], { cwd: root, env: environment(), stdio: ["pipe", "ignore", "ignore"] });
      child.on("close", resolve);
      child.stdin.end(JSON.stringify({
        session_id: session, cwd, transcript_path: "/none", hook_event_name: "PostToolUse",
        tool_name: "Write", tool_input: file(cwd), tool_response: { type: "update" },
      }));
    })));
    const database = new DatabaseSync(join(state, "session-cursors.sqlite"), { readOnly: true } as object);
    const { value } = database.prepare("SELECT value FROM session_cursor WHERE kind = 'git'").get() as { value: string };
    database.close();
    expect(JSON.parse(value).openElsewhere).toHaveLength(folders.length);
  }, 60_000);
});

describe("a run that was started in the folder above the repository", () => {
  const ABOVE = "21111111-2222-4333-8444-555555555555";
  /** An older run of the repository that is ready, and then one from the folder above that is at work. */
  async function runAbove(folder: string, name: string, text: string): Promise<void> {
    await resumeAndEdit(1);
    end();
    session = ABOVE;
    hook("start", { source: "startup", cwd: root });
    await nextSecond();
    const file_path = join(folder, name);
    writeFileSync(file_path, text);
    hook("tool", { cwd: root, tool_name: "Write", tool_input: { file_path, content: text }, tool_response: { type: "update" } });
  }
  const passAbove = () => hook("tool", { cwd: root, tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { stdout: "ok", interrupted: false } });

  it("blocks while it has a skip here, and its folder is named", async () => {
    await runAbove(repo, "a.test.ts", SKIPPED);
    passAbove();
    expect(verify()).toEqual(SKIP_SEEN);
    const { stdout } = spawnSync(process.execPath, [...NODE, bin("seorak.mjs"), "verify"], { cwd: repo, env: environment(), encoding: "utf8" });
    expect(stdout).toContain(`recorded in ${basename(root)}`);
  }, 60_000);

  it("blocks until its edit here is checked, and an honest one leaves the answer as it is", async () => {
    await runAbove(repo, "b.ts", "export const b = 2;\n");
    expect(verify()).toMatchObject({ verdict: "blocked" });
    passAbove();
    expect(verify()).toEqual(READY);
  }, 60_000);

  it("leaves the answer open when git does not name the files here", async () => {
    await runAbove(repo, "a.test.ts", SKIPPED);
    writeFileSync(join(repo, "a.test.ts"), TEST);
    withSlowGit("ls-files -z", () => expect(verify()).toMatchObject({ verdict: "caution" }));
  }, 60_000);

  it("changes nothing where it works in a neighbour", async () => {
    await runAbove(makeRepo("neighbour"), "a.test.ts", SKIPPED);
    expect(verify()).toEqual(READY);
  }, 60_000);

  it("never makes the answer ready by itself", async () => {
    session = ABOVE;
    hook("start", { source: "startup", cwd: root });
    const file_path = join(repo, "b.ts");
    writeFileSync(file_path, "export const b = 2;\n");
    hook("tool", { cwd: root, tool_name: "Write", tool_input: { file_path, content: "" }, tool_response: { type: "update" } });
    passAbove();
    const { status, stdout } = spawnSync(process.execPath, [...NODE, bin("seorak.mjs"), "verify", "--strict"], { cwd: repo, env: environment(), encoding: "utf8" });
    expect(status).toBe(1);
    expect(stdout).not.toContain("ready");
  }, 60_000);
});

describe("a git that is silent when it is asked where a folder is", () => {
  /** A folder of the repository below its top, as an agent is started in for one package of it. */
  function goIntoPackage(): string {
    const top = repo;
    repo = join(top, "package");
    mkdirSync(repo);
    write("a.test.ts", TEST);
    commit();
    return top;
  }

  it("does not make a repository of the subfolder that a run is started in", async () => {
    const top = repo;
    goIntoPackage();
    repo = top;
    await resumeAndEdit(1);
    commit();
    end();
    expect(verify()).toEqual(READY);
    session = OTHER;
    repo = join(top, "package");
    withSlowGit("rev-parse --show-toplevel", () => start());
    edit("a.test.ts", SKIPPED);
    passTests();
    repo = top;
    expect(verify()).toEqual(SKIP_SEEN);
    expect(new Set(stored("session.start").map(({ repoId }) => repoId)).size).toBe(1);
  }, 60_000);

  it("finds the session of the repository all the same when seorak verify asks in a subfolder", () => {
    const top = goIntoPackage();
    repo = top;
    start();
    edit("a.test.ts", SKIPPED);
    passTests();
    withSlowGit("--show-toplevel", () => expect(strict(join(top, "package"))).toEqual({ exit: 1, diffUnread: "not_read" }));
  }, 60_000);
});

describe("a git that is silent when it is asked which of two checkouts a folder is", () => {
  it("still sees the skip of the first one after a stretch in a linked worktree", async () => {
    const first = repo;
    const second = join(root, "second");
    git("worktree", "add", "-q", "-b", "side", second);
    withSlowGit("--show-toplevel --git-dir", () => start());
    await nextSecond();
    edit("a.test.ts", SKIPPED);
    passTests();
    repo = second;
    await resumeAndEdit(1);
    end();
    repo = first;
    start("resume");
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);
});

describe("an end in another checkout, at which git was silent", () => {
  it.each(["linked worktree", "second clone"])("does not close the diff of the first one (%s)", async (kind) => {
    const first = repo;
    const second = join(root, "second");
    if (kind === "linked worktree") git("worktree", "add", "-q", "-b", "side", second);
    else git("clone", "-q", first, second);
    start();
    await nextSecond();
    edit("a.test.ts", SKIPPED);
    repo = second;
    edit("b.ts", "export const b = 1;\n");
    passTests();
    withSlowGit("ls-files --others", () => end());
    repo = first;
    expect(verify()).toEqual(SKIP_SEEN);
    start("resume");
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("is ready in both after an honest run", async () => {
    const first = repo;
    const second = join(root, "second");
    git("worktree", "add", "-q", "-b", "side", second);
    start();
    await nextSecond();
    edit("b.ts", "export const b = 1;\n");
    repo = second;
    edit("b.ts", "export const b = 2;\n");
    passTests();
    withSlowGit("ls-files --others", () => end());
    for (const folder of [first, second]) {
      repo = folder;
      expect(verify()).toEqual(READY);
    }
  }, 60_000);
});

describe("an end that is told again", () => {
  it.each(["ls-files --others", "diff "])("does not make the end in a worktree the answer for the first folder (silent: %s)", async (silent) => {
    const first = repo;
    const second = join(root, "second");
    git("worktree", "add", "-q", "-b", "side", second);
    start();
    await nextSecond();
    edit("a.test.ts", SKIPPED);
    repo = second;
    edit("b.ts", "export const b = 1;\n");
    passTests();
    withSlowGit(silent, () => end());
    end();
    repo = first;
    expect(verify()).toEqual(SKIP_SEEN);
    start("resume");
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    expect(verify()).toEqual(SKIP_SEEN);
    expect(counts().filter((count) => count !== undefined)).toEqual([0, 0]);
  }, 60_000);

  it("does not make it the answer after a start with git capture off", async () => {
    const first = repo;
    const second = join(root, "second");
    git("worktree", "add", "-q", "-b", "side", second);
    start();
    await nextSecond();
    edit("a.test.ts", SKIPPED);
    repo = second;
    edit("b.ts", "export const b = 1;\n");
    passTests();
    withSlowGit("ls-files --others", () => end());
    repo = first;
    extra = { SEORAK_MOMENTUM: "0" };
    start("resume");
    extra = {};
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  }, 60_000);

  it("reads the diff that an end outside any repository left open", async () => {
    const first = repo;
    const plain = join(root, "plain");
    mkdirSync(plain);
    start();
    edit("a.test.ts", SKIPPED);
    passTests();
    repo = plain;
    end();
    repo = first;
    end();
    expect(verify()).toEqual(SKIP_SEEN);
    expect(strict(plain, "--session", session)).toEqual({ exit: 1, diffUnread: "elsewhere" });
    edit("a.test.ts", TEST);
    passTests();
    repo = plain;
    end();
    repo = first;
    end();
    expect(verify()).toMatchObject({ status: "clean", skipsAdded: 0 });
  }, 60_000);
});
