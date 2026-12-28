/**
 * The hourly sweep looks for commits in the thread that also takes hooks. Git can hang for its
 * whole time limit over one command, so none may hold it. One that is awaited holds nobody.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NoAnswer } from "../src/answer-limit.ts";
import { makeRepo } from "./support/temp-repos.ts";

const loop = vi.hoisted(() => ({
  /** The commands that hold the event loop. */
  held: [] as string[],
  awaited: 0,
  hangs: (_args: string[]): boolean => false,
}));

vi.mock("../src/git/runner.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/git/runner.ts")>();
  const note = (args: string[]): void => {
    loop.held.push(args.join(" "));
  };
  return {
    ...real,
    git: (cwd: string, args: string[], options: Parameters<typeof real.git>[2] = {}) => {
      const { stop, mustAnswer } = options;
      if (stop !== undefined) {
        loop.awaited += 1;
        if (!loop.hangs(args)) return real.git(cwd, args, options);
        return new Promise((resolve, silent) => {
          setImmediate(() => (mustAnswer ? silent(new NoAnswer("git did not answer")) : resolve(null)));
        });
      }
      note(args);
      if (!loop.hangs(args)) return real.git(cwd, args, options);
      if (mustAnswer) throw new NoAnswer("git did not answer");
      return null;
    },
    runGitStatus: (cwd: string, args: string[]) => {
      note(args);
      return loop.hangs(args) ? null : real.runGitStatus(cwd, args);
    },
  };
});

const { landedCommits } = await import("../src/commit-watcher.ts");
const { loadRegistry, registerRepoFromCwd } = await import("../src/registry.ts");

const directory = process.env.SEORAK_DIR;
let root: string;
let repo: string;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function commit(file: string, ...args: string[]): string {
  appendFileSync(join(repo, file), `${file} ${Math.random()}\n`);
  git("add", "-A");
  git("commit", "-q", ...(args.length > 0 ? args : ["-m", file]));
  return git("rev-parse", "HEAD");
}

/** Walk the repository, and return what landed and the commands that held the event loop. */
async function walk(state?: Parameters<typeof landedCommits>[2]) {
  const [[repoId, entry]] = Object.entries(loadRegistry()) as [[string, never]];
  loop.held = [];
  loop.awaited = 0;
  let landed = null;
  // A git that does not answer ends a sweep, until it has been waited for in three of them.
  for (let hours = 0; landed === null && hours < 4; hours += 1) {
    const at = Date.now() + hours * 60 * 60_000;
    landed = await landedCommits(repoId, entry, state && structuredClone(state), at);
  }
  return { landed, held: loop.held };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-turns-")));
  process.env.SEORAK_DIR = join(root, "state");
  mkdirSync(join(root, "state"));
  repo = makeRepo(root, "main");
  registerRepoFromCwd(repo, new Date().toISOString());
  loop.hangs = () => false;
});

afterEach(() => {
  process.env.SEORAK_DIR = directory;
  rmSync(root, { recursive: true, force: true });
});

it("waits for no git without the event loop, whatever it answers", async () => {
  const first = commit("one.txt");
  git("checkout", "-q", "-b", "side");
  commit("a.txt");
  git("checkout", "-q", "main");
  commit("a.txt");
  expect(() => git("merge", "-q", "side")).toThrow();
  commit("a.txt");
  git("branch", "-q", "-D", "side");
  const before = {
    lastCommitAt: {},
    folders: { "": {} },
    cursorSha: null,
    credited: { [first]: { at: 1000, files: { "one.txt": "s" } }, ["1".repeat(40)]: { at: 1, files: { "a.txt": "s" }, gone: true as const } },
    walks: { [join(repo, ".git")]: { tips: { "refs/heads/side": first, "refs/heads/gone": "2".repeat(40) } } },
  };
  for (const hangs of [
    () => false,
    (args: string[]) => args.includes("--numstat"),
    (args: string[]) => args.includes("for-each-ref"),
    (args: string[]) => args.includes("branch"),
    (args: string[]) => args.includes("diff"),
    (args: string[]) => args.some((each) => each.includes("..")),
  ]) {
    loop.hangs = hangs;
    for (const state of [undefined, before]) {
      const { held } = await walk(state);
      expect(held).toEqual([]);
      expect(loop.awaited).toBeGreaterThan(3);
    }
  }
});
