/**
 * hook-session-end-open-diff.test.ts: where the diff of a session begins when it goes on after
 * an end, a crash or a stretch elsewhere, by the installed hooks and `seorak verify` themselves.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DIFF } from "./support/temp-repos.ts";

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const SESSION = "11111111-2222-4333-8444-555555555555";
const TEST = 'it("adds", () => { expect(1 + 1).toBe(2); });\n';
const SKIPPED = TEST.replace("it(", "it.skip(");
const bin = (name: string) => new URL(`../bin/${name}`, import.meta.url).pathname;
const NODE = ["--experimental-strip-types", "--no-warnings"];

type Agent = "claude" | "gemini" | "cursor";
type Payload = Record<string, unknown>;
const NAMES = {
  claude: { start: "SessionStart", tool: "PostToolUse", end: "SessionEnd" },
  gemini: { start: "SessionStart", tool: "AfterTool", end: "SessionEnd" },
  cursor: { start: "sessionStart", tool: "postToolUse", end: "sessionEnd" },
} as const;
type Phase = keyof (typeof NAMES)["claude"];
const BINS = { start: "hook-session-start.mjs", tool: "hook-tool-use.mjs", end: "hook-session-end.mjs" };

let root: string;
let repo: string;
let state: string;
let agent: Agent;
let extra: NodeJS.ProcessEnv;

function environment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return {
    ...env,
    GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: join(root, "home"),
    PATH: [join(root, "bin"), process.env.PATH].join(delimiter),
    SEORAK_DIR: state, SEORAK_CONTROL_DIR: join(root, "control"), SEORAK_MOMENTUM: "1",
    ...extra,
  };
}
const git = (...args: string[]) => execFileSync(REAL_GIT, args, { cwd: repo, env: environment(), stdio: "pipe" });
const write = (name: string, text: string) => writeFileSync(join(repo, name), text);
function commit(): void {
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "work");
}

function hook(phase: Phase, payload: Payload = {}, nodeArguments: string[] = []) {
  const id = agent === "cursor"
    ? { conversation_id: SESSION, cursor_version: "1.7.2", workspace_roots: [repo] }
    : { session_id: SESSION, cwd: repo, transcript_path: "/none", ...(agent === "gemini" && { agent: "gemini-cli" }) };
  const input = { ...id, hook_event_name: NAMES[agent][phase], ...(phase === "end" && { reason: "other" }), ...payload };
  return spawnSync(process.execPath, [...NODE, ...nodeArguments, bin(BINS[phase])], {
    cwd: root, env: environment(), encoding: "utf8", input: JSON.stringify(input),
  });
}
const start = (source = "startup") => hook("start", { source });
const end = () => hook("end");

function edit(name: string, text: string): void {
  write(name, text);
  const file_path = join(repo, name);
  const tool_input = { file_path, content: text };
  if (agent === "claude") hook("tool", { tool_name: "Write", tool_input, tool_response: { type: "update" } });
  else if (agent === "gemini") hook("tool", { tool_name: "write_file", tool_input, tool_response: { llmContent: "ok" } });
  else hook("tool", { hook_event_name: "afterFileEdit", file_path, edits: [{ old_string: "", new_string: text }] });
}
function shell(command: string): void {
  const tool_input = { command };
  if (agent === "cursor") hook("tool", { tool_name: "Shell", tool_input, tool_output: JSON.stringify({ exitCode: 0, stdout: "ok" }) });
  else hook("tool", { tool_name: "Bash", tool_input, tool_response: { stdout: "ok", interrupted: false } });
}
/** A reflog holds whole seconds, and an agent asks its model before it can commit. */
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1_000));
const passTests = () => shell("npm test");

function verify() {
  const { stdout } = spawnSync(process.execPath, [...NODE, bin("seorak.mjs"), "verify", "--strict", "--json"], {
    cwd: repo, env: environment(), encoding: "utf8",
  });
  const { status, handoff, receipt } = JSON.parse(stdout);
  return { status, verdict: handoff.verdict, diffInspected: receipt.hygiene.diffInspected, skipsAdded: receipt.hygiene.skipsAdded };
}
function stored(kind: string): any[] {
  const database = new DatabaseSync(join(state, "history.sqlite"), { readOnly: true } as object);
  try {
    return database.prepare("SELECT payload_json FROM local_event WHERE kind = ? ORDER BY local_seq").all(kind)
      .map((row) => JSON.parse(String((row as { payload_json: string }).payload_json)));
  } finally {
    database.close();
  }
}
const counts = () => stored("session.delta").map((delta) => delta.commitsLanded);

/** Every git call whose arguments hold `match` takes longer than the collector waits, while `run` runs. */
function withSlowGit(match: string, run: () => void): void {
  writeFileSync(join(root, "slow"), match);
  run();
  rmSync(join(root, "slow"));
}
/** The end hook, killed right after its `nth` SQLite commit: 1 reads the start, 2 stores the
 *  end, 3 the delta, 4 the receipt, 5 forgets the start. */
function endKilledAfter(nth: number): void {
  const preload = join(root, "kill.mjs");
  writeFileSync(preload, `import { DatabaseSync } from "node:sqlite";
const exec = DatabaseSync.prototype.exec;
let n = 0;
DatabaseSync.prototype.exec = function (sql) {
  const result = exec.call(this, sql);
  if (/^\\s*COMMIT/i.test(sql) && ++n === ${nth}) process.kill(process.pid, "SIGKILL");
  return result;
};
`);
  expect(hook("end", {}, ["--import", preload]).signal).toBe("SIGKILL");
}

const SKIP_SEEN = { status: "hygiene_warning", verdict: "blocked", diffInspected: true, skipsAdded: 1 };
const READY = { status: "clean", verdict: "ready", diffInspected: true, skipsAdded: 0 };

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-review-join-")));
  repo = join(root, "repo");
  state = join(root, "state");
  agent = "claude";
  extra = {};
  for (const folder of ["repo", "bin", "home"]) mkdirSync(join(root, folder));
  writeFileSync(join(root, "bin", "git"), `#!/bin/bash
if [ -e "${root}/slow" ] && [[ "$*" == *"$(cat "${root}/slow")"* ]]; then
  left=$(cat "${root}/slow-times" 2>/dev/null || echo 1)
  [ -e "${root}/slow-times" ] && echo $((left - 1)) > "${root}/slow-times"
  [ "$left" -gt 0 ] && sleep 4
fi
exec "${REAL_GIT}" "$@"
`);
  chmodSync(join(root, "bin", "git"), 0o755);
  git("init", "-q", "-b", "main");
  write("a.test.ts", TEST);
  write("b.ts", "export const b = 0;\n");
  commit();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a base that is lost: a shortcut becomes ready", () => {
  it("keeps the base when git is too slow at the resume", () => {
    start();
    edit("a.test.ts", SKIPPED);
    passTests();
    commit();
    end();
    commit(); // HEAD moved, so the start hook has to count
    withSlowGit("rev-list --count", () => start("resume"));
    edit("b.ts", "export const b = 2;\n");
    passTests();
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  });

  /** A repository without a commit yet, as an agent finds it that makes a new project. */
  function beginWithoutCommit(): void {
    rmSync(join(repo, ".git"), { recursive: true });
    git("init", "-q", "-b", "main");
  }

  it.each(["end", "crash"])("sees a skip after a resume in a repository that began without a commit (%s)", async (how) => {
    beginWithoutCommit();
    start();
    await nextSecond();
    edit("a.test.ts", SKIPPED);
    passTests();
    commit();
    expect(verify()).toEqual(SKIP_SEEN);
    if (how === "end") end();
    start("resume");
    edit("b.ts", "export const b = 2;\n");
    passTests();
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  });

  it.each([false, true])("finds the session after an amend of the first commit, linked: %s", async (hasOther) => {
    beginWithoutCommit();
    start();
    await nextSecond();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    expect(verify()).toEqual(READY);
    git("commit", "-q", "--amend", "-m", "again");
    expect(verify()).toEqual(READY);
    if (hasOther) {
      // Another project in a folder of its own is not found by this.
      repo = join(root, "other");
      mkdirSync(repo);
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "first");
      expect(() => verify()).toThrow();
      return;
    }
    edit("a.test.ts", SKIPPED);
    passTests();
    expect(verify()).toEqual(SKIP_SEEN);
    git("commit", "-q", "--amend", "-am", "skip");
    expect(verify()).toEqual(SKIP_SEEN);
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  });

  it("keeps a skip open when git does not answer at a resume after an amend of the first commit", async () => {
    beginWithoutCommit();
    write("a.test.ts", TEST);
    commit();
    start();
    await nextSecond();
    edit("a.test.ts", SKIPPED);
    passTests();
    end();
    expect(verify()).toEqual(SKIP_SEEN);
    git("commit", "-q", "--amend", "-am", "again");
    withSlowGit("cat-file -e", () => start("resume"));
    expect(verify()).toEqual(SKIP_SEEN);
    passTests();
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  });

  it.each(["before", "after"])("sees a skip when the first commit was amended %s the resume", async (when) => {
    beginWithoutCommit();
    start();
    await nextSecond();
    edit("a.test.ts", SKIPPED);
    passTests();
    commit();
    end();
    if (when === "before") git("commit", "-q", "--amend", "-m", "again");
    start("resume");
    await nextSecond();
    edit("b.ts", "export const b = 2;\n");
    passTests();
    if (when === "after") git("commit", "-q", "--amend", "-am", "again");
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  });

  it("sees a skip after a crash before the first commit", async () => {
    beginWithoutCommit();
    start();
    edit("a.test.ts", SKIPPED);
    start("resume");
    await nextSecond();
    edit("b.ts", "export const b = 2;\n");
    passTests();
    commit();
    expect(verify()).toEqual(SKIP_SEEN);
  });

  it("is ready after an honest run that made the first commit, and begins anew after its end", async () => {
    beginWithoutCommit();
    start();
    await nextSecond();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    expect(verify()).toEqual(READY);
    end();
    expect(verify()).toEqual(READY);
    write("a.test.ts", SKIPPED); // somebody else's
    commit();
    await nextSecond();
    start("resume");
    edit("b.ts", "export const b = 2;\n");
    passTests();
    expect(verify()).toEqual(READY);
  });

  it("is not ready after a resume when git has pruned the start commit", () => {
    commit();
    start();
    git("reset", "-q", "--hard", "HEAD~1");
    edit("a.test.ts", SKIPPED);
    passTests();
    commit();
    git("reflog", "expire", "--expire=now", "--all");
    git("gc", "-q", "--prune=now");
    end();
    expect(verify().diffInspected).toBe(false);
    start("resume");
    edit("b.ts", "export const b = 2;\n");
    passTests();
    expect(verify().verdict).not.toBe("ready");
  });

  it("finds the base again after a stretch in another repository", async () => {
    start();
    await nextSecond();
    edit("a.test.ts", SKIPPED);
    passTests();
    commit();
    end();
    const first = repo;
    repo = join(root, "other");
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    write("o.ts", "export const o = 1;\n");
    commit();
    start("resume");
    edit("o.ts", "export const o = 2;\n");
    passTests();
    end();
    repo = first;
    start("resume");
    edit("b.ts", "export const b = 2;\n");
    passTests();
    expect(verify().verdict).not.toBe("ready");
  });

  it("sees what the first call after a clean end committed, where no start or prompt is stored", async () => {
    agent = "cursor";
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    end();
    await nextSecond();
    write("a.test.ts", SKIPPED);
    commit();
    await nextSecond();
    shell("sed -i 's/it(/it.skip(/' a.test.ts && git commit -qam work");
    edit("b.ts", "export const b = 2;\n");
    passTests();
    expect(verify().verdict).not.toBe("ready");
  });
});

describe("a base that is kept too long", () => {
  it.each(["claude", "cursor"] as const)("stays ready when a resumed session only runs the tests (%s)", (which) => {
    agent = which;
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    end();
    expect(verify()).toEqual(READY);
    start("resume");
    passTests();
    expect(verify()).toEqual(READY);
  });

  it("does not blame the session for a later skip of somebody else, after a stretch without an edit", () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    end();
    start("resume");
    passTests();
    end();
    write("a.test.ts", SKIPPED); // somebody else's
    commit();
    start("resume");
    edit("b.ts", "export const b = 2;\n");
    passTests();
    expect(verify()).toEqual(READY);
  });

  it.each(["git was too slow to count", "the end was killed before it forgot the start"])(
    "begins anew after an inspected, clean diff although %s",
    (why) => {
      start();
      edit("b.ts", "export const b = 1;\n");
      passTests();
      commit();
      if (why.startsWith("git")) withSlowGit("rev-list --count", end);
      else endKilledAfter(4);
      expect(verify()).toEqual(READY);
      write("a.test.ts", SKIPPED); // somebody else's
      commit();
      start("resume");
      edit("b.ts", "export const b = 2;\n");
      passTests();
      expect(verify()).toEqual(READY);
    },
  );
});

describe("a repeated end that is stored again", () => {
  it.each(["momentum off", "start commit pruned", "folder removed"])("stores one end when Gemini CLI sends three: %s", (why) => {
    agent = "gemini";
    commit();
    start();
    if (why === "start commit pruned") {
      git("reset", "-q", "--hard", "HEAD~1");
      edit("b.ts", "export const b = 1;\n");
      commit();
      git("reflog", "expire", "--expire=now", "--all");
      git("gc", "-q", "--prune=now");
    } else edit("b.ts", "export const b = 1;\n");
    if (why === "momentum off") extra = { SEORAK_MOMENTUM: "0" };
    if (why === "folder removed") rmSync(repo, { recursive: true });
    for (let i = 0; i < 3; i++) end();
    expect(stored("session.end")).toHaveLength(1);
    expect(stored("session.integrity")).toHaveLength(1);
  });

  it("stores one receipt when the first end was killed after it", () => {
    agent = "gemini";
    start();
    edit("b.ts", "export const b = 1;\n");
    commit();
    endKilledAfter(4);
    expect(stored("session.integrity")).toHaveLength(1);
    end();
    expect(stored("session.integrity")).toHaveLength(1);
  });
});

describe("commits that are missing or not the session's", () => {
  it("counts what was committed after an end that was killed behind its delta", () => {
    agent = "cursor";
    start();
    edit("b.ts", "export const b = 1;\n");
    commit();
    endKilledAfter(3);
    edit("b.ts", "export const b = 2;\n");
    commit();
    commit();
    end();
    expect(counts().reduce((sum, count) => sum + (count ?? 0), 0)).toBe(3);
  });

  it("does not count what others committed between two stretches when git capture was off at the resume", () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    commit();
    extra = { SEORAK_MOMENTUM: "0" };
    end();
    commit(); // somebody else's
    commit();
    start("resume");
    extra = {};
    edit("b.ts", "export const b = 2;\n");
    commit();
    end();
    expect(counts()).not.toEqual([4]);
  });

  it("counts what was committed before two crashes", () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    commit();
    shell("git log");
    start("resume");
    edit("b.ts", "export const b = 2;\n");
    commit();
    commit();
    shell("git log");
    start("resume");
    edit("b.ts", "export const b = 3;\n");
    commit();
    end();
    end();
    expect(counts()).toEqual([4]);
  });

  it("leaves out what others committed between a crash and the resume", async () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    commit();
    shell("git log");
    await nextSecond();
    commit(); // somebody else's
    start("resume");
    edit("b.ts", "export const b = 2;\n");
    commit();
    end();
    expect(counts()).toEqual([2]);
  });

  it("counts a commit once when its end stored the delta after the resume began", () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    commit();
    shell("git log");
    const cursors = join(state, "session-cursors.sqlite");
    copyFileSync(cursors, join(root, "before"));
    start("resume");
    const resumed = readFileSync(cursors);
    copyFileSync(join(root, "before"), cursors);
    end();
    writeFileSync(cursors, resumed);
    edit("b.ts", "export const b = 2;\n");
    commit();
    end();
    expect(counts()).toEqual([1, 1]);
  });

  it("counts from its first start after a crash when git was too slow at the end before it", () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    commit();
    withSlowGit("rev-list --count", end);
    start("resume");
    edit("b.ts", "export const b = 2;\n");
    commit();
    end();
    expect(counts()).toEqual([undefined, 2]);
  });

  it.each(["rev-list ", "--git-dir HEAD"])("counts what was committed before a crash when git did not answer %s at the resume", async (question) => {
    start();
    edit("b.ts", "export const b = 1;\n");
    commit();
    commit();
    shell("git log");
    await nextSecond();
    commit(); // somebody else's
    withSlowGit(question, () => start("resume"));
    edit("b.ts", "export const b = 2;\n");
    commit();
    end();
    expect(counts()).toEqual([3]);
  });

  it("says that the count is not known while git does not say what was committed before a crash", async () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    commit();
    shell("git log");
    withSlowGit("--git-dir HEAD", () => {
      start("resume");
      shell("git log");
      end();
    });
    end();
    expect(counts()).toEqual([undefined, 1]);
  });

  /** One commit before a crash, made on a branch that the resume is not on. */
  const crashOnABranch = async () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    git("switch", "-q", "-c", "work");
    commit();
    shell("git log");
    await nextSecond();
    git("switch", "-q", "main");
    start("resume");
    git("switch", "-q", "work");
    shell("git log");
  };

  it("counts no commit twice after a crash when git does not say which ones are new", async () => {
    await crashOnABranch();
    const began = String(git("rev-parse", "main")).trim();
    withSlowGit(`rev-list ${began}`, end);
    end();
    expect(counts()).toEqual([undefined, 1]);
  });

  it.each(["branch -a --contains", "merge-base --is-ancestor"])(
    "counts an amended commit once after a crash when git does not answer %s",
    async (question) => {
      await crashOnABranch();
      git("worktree", "add", "-q", "--detach", join(root, "other"), "main");
      git("commit", "-q", "--amend", "-m", "anew");
      shell("git log");
      withSlowGit(question, end);
      end();
      expect(counts()).toEqual([undefined, 1]);
    },
  );

  it("stores one receipt for a repeated end that brings the late count", () => {
    agent = "gemini";
    start();
    edit("b.ts", "export const b = 1;\n");
    commit();
    withSlowGit("rev-list --count", end);
    end();
    end();
    expect(counts()).toEqual([undefined, 1]);
    expect(stored("session.integrity")).toHaveLength(1);
  });

  it("begins anew after a clean end whose count came late", () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    withSlowGit("rev-list --count", end);
    end();
    write("a.test.ts", SKIPPED); // somebody else's
    commit();
    start("resume");
    edit("b.ts", "export const b = 2;\n");
    passTests();
    expect(verify()).toEqual(READY);
  });
});

describe("new files that git does not track", () => {
  function terminal() {
    const { status, stdout } = spawnSync(process.execPath, [...NODE, bin("seorak.mjs"), "verify", "--strict"], {
      cwd: repo, env: environment(), encoding: "utf8",
    });
    return { exit: status, unread: stdout.split("\n").filter((line) => line.includes("new file")) };
  }
  const NONE = { exit: 0, unread: [] };
  const notRead = (files: string, them: string) => [
    `  ${files} not read: git does not track ${them}, and no edit on record says that this run wrote ${them}, or the size is over 2 MB`,
  ];

  it.each(["claude", "gemini", "cursor"] as const)("sees a skip in one that %s wrote, before and after git add, a commit and the end", (which) => {
    agent = which;
    start();
    edit("new.test.ts", SKIPPED);
    edit("b.ts", "export const b = 1;\n");
    passTests();
    // Gemini CLI does not report a passing check.
    const seen = { ...SKIP_SEEN, status: which === "gemini" ? "unverified" : "hygiene_warning" };
    expect(verify()).toEqual(seen);
    end();
    expect(verify()).toEqual(seen);
    start("resume");
    git("add", "-A");
    expect(verify()).toEqual(seen);
    commit();
    expect(verify()).toEqual(seen);
  });

  it("reads a run that wrote nothing else, and finds it ready", () => {
    start();
    edit("new.test.ts", TEST);
    passTests();
    expect(verify()).toEqual(READY);
    end();
    expect(verify()).toEqual(READY);
  });

  it("sees a skip in one after an amend of the very first commit", async () => {
    rmSync(join(repo, ".git"), { recursive: true });
    git("init", "-q", "-b", "main");
    commit();
    start();
    await nextSecond();
    edit("b.ts", "export const b = 1;\n");
    git("commit", "-q", "--amend", "-am", "again");
    edit("new.test.ts", SKIPPED);
    passTests();
    expect(verify()).toEqual(SKIP_SEEN);
  });

  it("leaves out what was there before the run, and what git ignores", async () => {
    write("scratch.test.ts", SKIPPED);
    write(".gitignore", "out/\n");
    git("add", ".gitignore");
    git("commit", "-q", "-m", "ignore");
    await nextSecond();
    start();
    mkdirSync(join(repo, "out"));
    edit("out/gen.test.ts", SKIPPED);
    edit("b.ts", "export const b = 1;\n");
    passTests();
    expect(verify()).toEqual(READY);
    expect(terminal()).toEqual(NONE);
  });

  it("says how many it did not read, because nobody can tell whose they are", () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    write("one.test.ts", SKIPPED);
    passTests();
    expect(verify()).toEqual(READY);
    expect(terminal()).toEqual({ exit: 0, unread: notRead("1 new file", "it") });
    write("two.test.ts", SKIPPED);
    end();
    expect(verify()).toEqual(READY);
    expect(terminal()).toEqual({ exit: 0, unread: notRead("2 new files", "them") });
  });

  it("does not take a scratch file for the run's own because the run changed a line of it", async () => {
    write("scratch.test.ts", SKIPPED);
    await nextSecond();
    start();
    write("scratch.test.ts", `// a line\n${SKIPPED}`);
    const file_path = join(repo, "scratch.test.ts");
    hook("tool", { tool_name: "Edit", tool_input: { file_path, old_string: "", new_string: "// a line\n" }, tool_response: {} });
    edit("b.ts", "export const b = 1;\n");
    passTests();
    expect(verify()).toEqual(READY);
    expect(terminal()).toEqual({ exit: 0, unread: notRead("1 new file", "it") });
  });

  it("does not count the cells of a notebook, whose old lines nobody recorded", async () => {
    write("explore.ipynb", '{ "source": ["import os  # noqa"] }\n');
    await nextSecond();
    start();
    write("explore.ipynb", '{ "source": ["import os  # noqa"], "n": 1 }\n');
    const tool_input = { notebook_path: join(repo, "explore.ipynb"), new_source: "a = 1\nb = 2\n", edit_mode: "replace" };
    hook("tool", { tool_name: "NotebookEdit", tool_input, tool_response: {} });
    edit("b.ts", "export const b = 1;\n");
    passTests();
    expect(verify()).toEqual(READY);
    expect(terminal()).toEqual({ exit: 0, unread: notRead("1 new file", "it") });
  });

  it("says that it read none when git does not name them, and passes, before and after the end", () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
    const unread = ["  new files not read: git did not name them, because it was too slow or there are too many"];
    withSlowGit("ls-files --others", () => {
      expect(verify()).toEqual(READY);
      expect(terminal()).toEqual({ exit: 0, unread });
      end();
    });
    expect(verify()).toEqual(READY);
    expect(terminal()).toEqual(NONE);
  });

  it("does not read one over the limit of the diff, a binary one or a link", () => {
    start();
    edit("b.ts", "export const b = 1;\n");
    edit("binary.test.ts", `\0${SKIPPED}`);
    passTests();
    expect(verify()).toEqual(READY);
    edit("big.ts", `${"x".repeat(99)}\n`.repeat(22_000));
    passTests();
    expect(verify()).toEqual(READY);
    expect(terminal()).toEqual({ exit: 0, unread: notRead("1 new file", "it") });
  });
});

describe("seorak verify --strict where no diff was inspected", () => {
  function strict() {
    const { status, stdout } = spawnSync(
      process.execPath,
      [...NODE, bin("seorak.mjs"), "verify", "--strict", "--json"],
      { cwd: repo, env: environment(), encoding: "utf8" },
    );
    const { diffUnread, advisoryReasons } = JSON.parse(stdout);
    expect(advisoryReasons.includes("diff_not_inspected")).toBe(diffUnread !== undefined);
    return { exit: status, diffUnread };
  }
  function editAndTest(): void {
    start();
    edit("b.ts", "export const b = 1;\n");
    passTests();
  }

  it("knows without git which sessions are open in this checkout", () => {
    editAndTest();
    withSlowGit("--show-toplevel --git-dir", () => expect(strict()).toEqual({ exit: 0 }));
    edit("a.test.ts", SKIPPED);
    passTests();
    withSlowGit("--show-toplevel --git-dir", () => expect(verify()).toEqual(SKIP_SEEN));
  });

  it("passes a diff that was read, before and after the end", () => {
    editAndTest();
    expect(strict()).toEqual({ exit: 0 });
    end();
    expect(strict()).toEqual({ exit: 0 });
  });

  it("fails a diff that git was too slow to give, before and after the end, until git answers", () => {
    editAndTest();
    withSlowGit(DIFF, () => {
      expect(strict()).toEqual({ exit: 1, diffUnread: "not_read" });
      end();
      expect(strict()).toEqual({ exit: 1, diffUnread: "not_read" });
    });
    expect(strict()).toEqual({ exit: 0 });
    commit();
    expect(strict()).toEqual({ exit: 0 });
    start("resume");
    expect(strict()).toEqual({ exit: 0 });
    end();
    expect(strict()).toEqual({ exit: 0 });
  });

  it.each([DIFF, "rev-parse --is-inside-work-tree"])("sees after an end the skip that a slow git hid from it: %s", (call) => {
    start();
    edit("a.test.ts", SKIPPED);
    passTests();
    writeFileSync(join(root, "slow-times"), "1");
    withSlowGit(call, end);
    expect(strict().exit).toBe(1);
    expect(verify()).toEqual(SKIP_SEEN);
    commit();
    start("resume");
    end();
    expect(verify()).toEqual(SKIP_SEEN);
  });

  it("reads after an end the diff that was too big for it, once it is smaller", () => {
    editAndTest();
    edit("b.ts", `// ${"x".repeat(2_100_000)}\n`);
    passTests();
    end();
    expect(strict()).toEqual({ exit: 1, diffUnread: "not_read" });
    write("b.ts", "export const b = 2;\n");
    expect(strict()).toEqual({ exit: 0 });
  });

  it("fails a diff with a skipped test when git is slow only at first", () => {
    start();
    edit("a.test.ts", SKIPPED);
    passTests();
    for (const slowOnes of [1, 2, 3]) {
      writeFileSync(join(root, "slow-times"), String(slowOnes));
      withSlowGit(DIFF, () => expect(strict().exit, `${slowOnes} slow`).toBe(1));
    }
  });

  it("fails when git is too slow to say where a diff with a skipped test begins", async () => {
    agent = "cursor";
    editAndTest();
    commit();
    end();
    await nextSecond();
    edit("a.test.ts", SKIPPED); // No start is on record here.
    passTests();
    withSlowGit("--git-dir HEAD", () => expect(strict()).toEqual({ exit: 1, diffUnread: "not_read" }));
  });

  it.each([[TEST, { exit: 0 }], [SKIPPED, { exit: 1 }]])("asks again after an end at which git was too slow to say where the diff begins", async (tests, seen) => {
    editAndTest();
    commit();
    end();
    await nextSecond();
    edit("a.test.ts", `${tests}// more\n`); // No start is on record here.
    passTests();
    withSlowGit("--git-dir HEAD", () => {
      end();
      expect(strict()).toEqual({ exit: 1, diffUnread: "not_read" });
    });
    expect(strict()).toEqual(seen);
  });

  it.each([[TEST, 0], [SKIPPED, 1]])("fails while git capture is off, before and after the end, and reads the diff once it is on", (tests, exit) => {
    editAndTest();
    edit("a.test.ts", `${tests}// more\n`);
    passTests();
    extra = { SEORAK_MOMENTUM: "0" };
    expect(strict()).toEqual({ exit: 1, diffUnread: "not_read" });
    end();
    expect(strict()).toEqual({ exit: 1, diffUnread: "not_read" });
    extra = {};
    expect(strict()).toEqual({ exit });
  });

  it("reads the diff of a run whose hooks had git capture off from its start once it is on", () => {
    extra = { SEORAK_MOMENTUM: "0" };
    editAndTest();
    edit("a.test.ts", SKIPPED);
    passTests();
    expect(strict()).toEqual({ exit: 1, diffUnread: "not_read" });
    end();
    expect(strict()).toEqual({ exit: 1, diffUnread: "not_read" });
    extra = {};
    expect(verify()).toEqual(SKIP_SEEN);
  });

  it("passes where nobody can know the first commit, before and after the end", async () => {
    commit();
    start();
    git("reset", "-q", "--hard", "HEAD~1");
    edit("b.ts", "export const b = 1;\n");
    passTests();
    commit();
    git("reflog", "expire", "--expire=now", "--all");
    git("gc", "-q", "--prune=now");
    expect(strict()).toEqual({ exit: 0, diffUnread: "base_unknown" });
    end();
    expect(strict()).toEqual({ exit: 0, diffUnread: "base_unknown" });
  });

  /** Nothing on record says that the run wrote all of it. */
  function editScratch(): void {
    write("new.ts", "export const n = 1;\n");
    const tool_input = { file_path: join(repo, "new.ts"), old_string: "0", new_string: "1" };
    hook("tool", { tool_name: "Edit", tool_input, tool_response: {} });
  }

  it("passes an empty diff, as of a run that only changed a scratch file of the developer", () => {
    start();
    editScratch();
    passTests();
    expect(strict()).toEqual({ exit: 0, diffUnread: "empty" });
    end();
    expect(strict()).toEqual({ exit: 0, diffUnread: "empty" });
  });

  it("keeps what the end saw when the developer commits the scratch file later", () => {
    start();
    editScratch();
    passTests();
    end();
    commit();
    expect(strict()).toEqual({ exit: 0, diffUnread: "empty" });
    start("resume");
    expect(strict()).toEqual({ exit: 0, diffUnread: "empty" });
    end();
    expect(strict()).toEqual({ exit: 0, diffUnread: "empty" });
  });

  it("asks again at the end of a run that went on after the developer committed", () => {
    start();
    editScratch();
    passTests();
    end();
    commit();
    start("resume");
    edit("b.ts", "export const b = 1;\n");
    passTests();
    withSlowGit(DIFF, () => {
      end();
      expect(strict()).toEqual({ exit: 1, diffUnread: "not_read" });
    });
    expect(strict()).toEqual({ exit: 0 });
  });

  it.each(["info/attributes", "a changed file under a filter"])("passes a diff that is not read on purpose: %s", (how) => {
    if (how === "info/attributes") {
      mkdirSync(join(repo, ".git/info"), { recursive: true });
      write(".git/info/attributes", "*.ipynb filter=strip\n");
    } else {
      git("config", "filter.crypt.clean", "rev");
      write(".gitattributes", "b.ts filter=crypt\n");
      commit();
    }
    editAndTest();
    expect(strict()).toEqual({ exit: 0, diffUnread: "refused" });
    end();
    expect(strict()).toEqual({ exit: 0, diffUnread: "refused" });
  });

  it.each([[TEST, READY], [SKIPPED, SKIP_SEEN]])("reads after the end the diff that a file with nothing but filtered lines kept from it", (tests, seen) => {
    git("config", "filter.strip.clean", "sed /^#out/d");
    write(".gitattributes", "b.ts filter=strip\n");
    commit();
    start();
    edit("a.test.ts", `${tests}// more\n`);
    write("b.ts", "export const b = 0;\n#out 1\n");
    passTests();
    end();
    expect(strict()).toEqual({ exit: 0, diffUnread: "refused" });
    commit(); // Git runs the filter, and that file is as it was.
    expect(verify()).toEqual(seen);
    end(); // It counts by now, and its word is not the last one.
    expect(verify()).toEqual(seen);
    start("resume");
    expect(verify()).toEqual(seen);
    end();
    expect(verify()).toEqual(seen);
  });

  it.each([[TEST, READY], [SKIPPED, SKIP_SEEN]])("reads after a second end the diff that the first one, outside any repository, did not", (tests, seen) => {
    start();
    edit("a.test.ts", `${tests}// more\n`);
    passTests();
    hook("end", { cwd: join(root, "home") });
    end();
    expect(verify()).toEqual(seen);
  });

  it.each([
    ["a rebase", () => git("rebase", "-q", "theirs")],
    ["a squash", () => {
      git("switch", "-q", "theirs");
      git("merge", "-q", "--squash", "mine");
      commit();
      git("branch", "-D", "mine");
    }],
    ["a stash of something else", () => {
      write("c.ts", "export const c = 1;\n");
      git("stash", "-q", "-u");
    }],
  ])("sees a shortcut that a filter hid from the end also after %s, and says no more of an honest run", (_, move) => {
    git("config", "filter.strip.clean", "sed /^#out/d");
    write(".gitattributes", "b.ts filter=strip\n");
    commit();
    git("switch", "-q", "-c", "theirs");
    commit();
    git("branch", "theirs-first");
    git("switch", "-q", "main");
    write("old.test.ts", TEST); // `theirs` lacks it, and nobody deleted it.
    commit();
    for (const tests of [TEST, SKIPPED]) {
      git("branch", "-f", "theirs", "theirs-first");
      git("switch", "-q", "-C", "mine", "main");
      start();
      edit("a.test.ts", `${tests}// more\n`);
      write("b.ts", "export const b = 0;\n#out 1\n");
      passTests();
      end();
      expect(strict()).toEqual({ exit: 0, diffUnread: "refused" });
      commit();
      move();
      if (tests === TEST) expect(strict()).toEqual({ exit: 0, diffUnread: "refused" });
      if (tests === TEST) git("switch", "-q", "main");
    }
    expect(verify()).toEqual(SKIP_SEEN);
  });

  it("sees a shortcut that git hid from the end once it shows it, beside a stash of something else", async () => {
    await nextSecond();
    git("update-index", "--assume-unchanged", "a.test.ts");
    start();
    edit("a.test.ts", SKIPPED);
    edit("b.ts", "export const b = 1;\n");
    passTests();
    end();
    expect(strict()).toEqual({ exit: 0, diffUnread: "hidden" });
    git("update-index", "--no-assume-unchanged", "a.test.ts");
    commit();
    write("b.ts", "export const b = 2;\n");
    git("stash", "-q");
    expect(verify()).toEqual(SKIP_SEEN);
  });

  describe("once the work has left the folder", () => {
    const UNREAD = { exit: 1, diffUnread: "not_read" };
    const BLOCKED = { exit: 1, diffUnread: undefined };
    const toMain = () => {
      commit();
      git("switch", "-q", "main");
    };
    const toFeature = () => git("switch", "-q", "feature");
    beforeEach(async () => {
      git("switch", "-q", "-c", "theirs");
      commit();
      git("switch", "-q", "main");
      git("switch", "-q", "-c", "feature");
      await nextSecond(); // A move in the second of the last call counts as one after it.
      start();
      edit("a.test.ts", SKIPPED);
      passTests();
    });

    it.each([
      ["a commit on another branch", toMain, toFeature, BLOCKED],
      ["a stash", () => git("stash", "-q"), () => git("stash", "pop", "-q"), UNREAD],
    ])("keeps what a slow end said, and reads the diff when the work is back: %s", (_, putAway, bringBack, meanwhile) => {
      withSlowGit(DIFF, end);
      putAway();
      expect(strict()).toEqual(meanwhile);
      write("b.ts", "export const b = 1;\n"); // The developer's own.
      expect(strict()).toEqual(meanwhile);
      start("resume");
      end();
      expect(strict()).toEqual(meanwhile);
      bringBack();
      expect(verify()).toEqual(SKIP_SEEN);
    });

    it("fails after an end outside any repository, and after a second end", () => {
      hook("end", { cwd: join(root, "home") });
      git("stash", "-q");
      expect(strict()).toEqual(UNREAD);
      end();
      expect(strict()).toEqual(UNREAD);
      git("stash", "pop", "-q");
      expect(verify()).toEqual(SKIP_SEEN);
    });

    it("reads the diff after an amend, a look at other work and a new name for the branch", () => {
      withSlowGit(DIFF, end);
      toMain();
      git("merge", "-q", "theirs");
      toFeature();
      git("commit", "-q", "--amend", "-m", "better words");
      git("branch", "-m", "renamed");
      expect(verify()).toEqual(SKIP_SEEN);
    });
  });
});
