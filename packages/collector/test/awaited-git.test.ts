/**
 * awaited-git.test.ts: the daemon waits for no git command with its thread, and what it is told
 * is what a hook is told.
 *
 * A question to git has one text and two forms. A hook runs its commands synchronously, the
 * daemon awaits them. Each question is put here in both forms to the same repository, with a
 * git that is well, slow, dead, or refuses or says too much at any one of its commands.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PassiveEnd } from "../src/adapters/passive.ts";
import { duringGit, makeRepo, restoreGit, standInForGit } from "./support/temp-repos.ts";

/** The git commands that held the thread of whoever ran them. */
const held = vi.hoisted(() => ({ commands: [] as string[] }));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawnSync: (...args: Parameters<typeof real.spawnSync>) => {
      if (args[0] === "git") held.commands.push((args[1] ?? []).join(" "));
      return real.spawnSync(...args);
    },
  };
});

const { eventsLogPath, repoIdentityLedgerPath, repoSaltPath, reposConfigPath, reposRegistryPath } = await import("../src/paths.ts");
const { loadRegistry, registerConfiguredRepos, registerRepoFromCwd } = await import("../src/registry.ts");
const {
  awaitSteps,
  buildGitMomentum,
  finishSteps,
  gitContextIfAnswered,
  headSha,
  leftEveryBranch,
  locateRepo,
  readGitContext,
  readGitMomentum,
  repoIdentity,
} = await import("../src/git.ts");
const { git: runGit, ifGitAnswers } = await import("../src/git/runner.ts");
const { MachineProcessObserver, parsePsSnapshot } = await import("../src/machine-observer.ts");
const { EndsOfTick, folderAtStart, repoAtEnd } = await import("../src/adapters/passive.ts");
const { RepoSweep } = await import("../src/repo-sweep.ts");

const NOW = "2026-12-20T10:00:00.000Z";
const LATER = "2026-12-20T11:00:00.000Z";
const directory = process.env.SEORAK_DIR;
let root: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/** Write down every git command from here on, after `script`. */
function recordGit(script = ""): () => string[] {
  const log = join(root, "git.log");
  writeFileSync(log, "");
  standInForGit(root, `echo "$PWD $*" >> '${log}'\n${script}\nreal_git "$@"`);
  return () => readFileSync(log, "utf8").split("\n").filter((line) => line !== "");
}

/** Do `act` while git is asked for `command` for the first time by `work`, a sweep. */
const during = <T = number>(
  command: string,
  act: (stop: AbortController) => void,
  work = (signal: AbortSignal): Promise<T> => new RepoSweep().tick({ signal }) as Promise<T>,
): Promise<T> => duringGit(root, command, act, work);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-awaited-git-")));
  process.env.SEORAK_DIR = join(root, "state");
  mkdirSync(join(root, "state"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  held.commands = [];
});

afterEach(() => {
  restoreGit();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.env.SEORAK_DIR = directory;
  rmSync(root, { recursive: true, force: true });
});

describe("the hourly sweep", () => {
  /** A repository from the user's list, one that a session registered, and one whose folder is
   *  gone while a worktree of it is there. */
  function threeRepos(): void {
    writeFileSync(reposConfigPath(), JSON.stringify([makeRepo(root, "listed")]));
    registerRepoFromCwd(makeRepo(root, "seen"), NOW);
    const main = makeRepo(root, "main");
    git(main, "worktree", "add", "-q", join(root, "other"));
    git(main, "worktree", "add", "-q", join(root, "gone"));
    registerRepoFromCwd(join(root, "other"), NOW);
    registerRepoFromCwd(join(root, "gone"), NOW);
    git(main, "worktree", "remove", join(root, "gone"));
    held.commands = [];
  }

  it("holds the thread for no git command", async () => {
    threeRepos();
    expect(await new RepoSweep().tick()).toBe(3);
    expect(held.commands).toEqual([]);
    expect(Object.values(loadRegistry()).map(({ toplevel }) => toplevel).sort()).toEqual(
      ["listed", "other", "seen"].map((name) => join(root, name)),
    );
  });

  it("asks 15 things to register a repository and to measure it", async () => {
    writeFileSync(reposConfigPath(), JSON.stringify([makeRepo(root, "listed")]));
    const commands = recordGit();
    await new RepoSweep().tick();
    // 3 to register it, 6 for its state, 3 for its id, its week, its files and its age.
    expect(commands().findIndex((command) => command.includes("--format=%ct"))).toBe(14);
  });

  it("leaves a repository to the session that registers it meanwhile", async () => {
    const main = makeRepo(root, "listed");
    git(main, "worktree", "add", "-q", join(root, "other"));
    writeFileSync(reposConfigPath(), JSON.stringify([main]));
    registerRepoFromCwd(main, NOW);
    await during("rev-list --max-parents=0 HEAD", () => registerRepoFromCwd(join(root, "other"), LATER), (signal) =>
      registerConfiguredRepos(NOW, signal),
    );
    expect(Object.values(loadRegistry())).toMatchObject([{ toplevel: join(root, "other"), lastSeenAt: LATER }]);
  });

  it("registers no repository that the user takes from the list meanwhile", async () => {
    writeFileSync(reposConfigPath(), JSON.stringify([makeRepo(root, "listed")]));
    await during("rev-list --max-parents=0 HEAD", () => writeFileSync(reposConfigPath(), "[]"), (signal) =>
      registerConfiguredRepos(NOW, signal),
    );
    expect(loadRegistry()).toEqual({});
  });

  it("brings no repository back that is removed while its other folder is looked for", async () => {
    const main = makeRepo(root, "main");
    for (const name of ["other", "gone"]) {
      git(main, "worktree", "add", "-q", join(root, name));
      registerRepoFromCwd(join(root, name), NOW);
    }
    git(main, "worktree", "remove", join(root, "gone"));
    await during("rev-list --max-parents=0 HEAD", () => writeFileSync(reposRegistryPath(), "{}"));
    expect(loadRegistry()).toEqual({});
  });

  it("does so for one whose folder is gone, too", async () => {
    const main = makeRepo(root, "main");
    for (const name of ["other", "third", "gone"]) {
      git(main, "worktree", "add", "-q", join(root, name));
      registerRepoFromCwd(join(root, name), NOW);
    }
    git(main, "worktree", "remove", join(root, "gone"));
    await during("rev-list --max-parents=0 HEAD", () => registerRepoFromCwd(join(root, "third"), LATER));
    expect(Object.values(loadRegistry())).toMatchObject([{ toplevel: join(root, "third"), lastSeenAt: LATER }]);
  });

  it("does not forget a repository because it was stopped while it looked for its other folder", async () => {
    const main = makeRepo(root, "main");
    for (const name of ["other", "gone"]) {
      git(main, "worktree", "add", "-q", join(root, name));
      registerRepoFromCwd(join(root, name), NOW);
    }
    git(main, "worktree", "remove", join(root, "gone"));
    const before = loadRegistry();
    await during("rev-list --max-parents=0 HEAD", (stop) => stop.abort());
    expect(loadRegistry()).toEqual(before);
  });

  it.each([
    ["nothing", "kill -KILL $$", 1],
    ["nothing about where the folder is", 'case "$*" in *--show-toplevel*) kill -KILL $$;; esac', 1],
    ["that the other folder is none", "exit 128", 0],
  ])("forgets a repository whose folder is gone only when git speaks: it says %s", async (_name, fault, kept) => {
    const main = makeRepo(root, "main");
    git(main, "worktree", "add", "-q", join(root, "gone"));
    for (const folder of [main, join(root, "gone")]) registerRepoFromCwd(folder, NOW);
    git(main, "worktree", "remove", join(root, "gone"));
    standInForGit(root, `${fault}\nreal_git "$@"`);
    await new RepoSweep().tick();
    expect(Object.keys(loadRegistry())).toHaveLength(kept);
    restoreGit();
    await new RepoSweep().tick();
    expect(Object.values(loadRegistry()).map(({ toplevel }) => toplevel)).toEqual(kept === 1 ? [main] : []);
  });

  it("keeps no weaker name for a repository when it is stopped while it asks for the best", async () => {
    writeFileSync(reposConfigPath(), JSON.stringify([makeRepo(root, "listed")]));
    await during("rev-list --max-parents=0 HEAD", (stop) => stop.abort());
    expect(existsSync(repoIdentityLedgerPath())).toBe(false);
    expect(loadRegistry()).toEqual({});
  });

  it.each([
    ["it is switched off", () => vi.stubEnv("SEORAK_MOMENTUM", "0")],
    ["the daemon stops", (stop: AbortController) => stop.abort()],
  ])("records no momentum when %s while git answers the last question", async (_name, act) => {
    registerRepoFromCwd(makeRepo(root, "seen"), NOW);
    expect(await during("--format=%ct", act)).toBe(0);
    expect(existsSync(eventsLogPath())).toBe(false);
  });

  it("ends the command it waits for when the daemon stops", async () => {
    registerRepoFromCwd(makeRepo(root, "seen"), NOW);
    const pid = join(root, "pid");
    standInForGit(root, `case "$*" in *ls-files*) echo $$ > '${pid}'; exec sleep 30;; esac\nreal_git "$@"`);
    const stop = new AbortController();
    const sweeping = new RepoSweep().tick({ signal: stop.signal });
    await vi.waitFor(() => expect(readFileSync(pid, "utf8")).toMatch(/\n/), { timeout: 5_000 });
    const stoppedAt = performance.now();
    stop.abort();
    await sweeping;
    expect(performance.now() - stoppedAt).toBeLessThan(500);
    await vi.waitFor(() => expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow());
  });
});

describe("a look at the machine", () => {
  /** An observer that saw one `make` in `folder` a while ago, and sees it at work in each look, 10 s apart. */
  async function observing(folder: string) {
    let looks = 0;
    const observer = new MachineProcessObserver({
      platform: () => "darwin",
      selfPid: 1,
      readHardware: () => ({ chip: "c", logicalCores: 4, physicalCores: 4, memoryBytes: 2 ** 34, platform: "darwin", arch: "arm64" }),
      sampleLoadAndSwap: () => ({ load1m: 1, load5m: 1, load15m: 1, swapUsedBytes: 0, swapTotalBytes: 0 }),
      runPsSnapshot: () => parsePsSnapshot(`8000 1 0:0${looks * 4}.00 1000 00:${looks * 10 + 10} make`, new Map([[8000, "make"]])),
      readActiveCodexRolloutPaths: () => new Map(),
      lookupProcessCwds: () => new Map([[8000, folder]]),
    });
    const look = async (signal?: AbortSignal) => {
      const seen = await observer.observeTick({
        nowMs: Date.parse(NOW) + looks * 10_000,
        activeSessions: [],
        sessionPids: [],
        signal,
      });
      looks += 1;
      return seen;
    };
    await look();
    return look;
  }

  it("holds the thread for no git command", async () => {
    const repo = makeRepo(root, "repo");
    const look = await observing(repo);
    const commands = recordGit();
    const projects = (await look())?.byProject.map(({ repoId, project }) => ({ repoId, repoLabel: project }));
    expect(commands()).toHaveLength(3);
    expect(held.commands).toEqual([]);
    expect(projects).toEqual([repoIdentity(repo)]);
  });

  it("asks again in the next look when git was silent", async () => {
    const repo = makeRepo(root, "repo");
    const linked = join(root, "linked");
    execFileSync("git", ["worktree", "add", "-q", linked], { cwd: repo, stdio: "ignore" });
    const { repoId } = repoIdentity(repo)!;
    const look = await observing(linked);
    standInForGit(root, "kill -KILL $$");
    const silent = await look();
    restoreGit();
    expect(silent?.byProject.map((project) => project.repoId) ?? []).not.toContain(repoId);
    expect((await look())?.byProject.map((project) => project.repoId)).toEqual([repoId]);
  });

  it("keeps no weaker name for a repository when it is stopped while it asks for the best", async () => {
    const look = await observing(makeRepo(root, "repo"));
    await during("rev-list --max-parents=0 HEAD", (stop) => stop.abort(), look);
    expect(existsSync(repoIdentityLedgerPath())).toBe(false);
  });
});

describe("the ends of sessions in one tick", () => {
  const stop = new AbortController().signal;
  const end = (sessionId: string): PassiveEnd => ({
    sessionId, eventId: sessionId, at: NOW, quietSinceMs: Date.parse(NOW), open: false,
  });

  it("wait for the next one behind an end for which git took long", async () => {
    const repo = makeRepo(root, "repo");
    standInForGit(root, `case "$*" in *" status "*) sleep 2.2;; esac\nreal_git "$@"`);
    const ask = (sessionId: string, tick: InstanceType<typeof EndsOfTick>) =>
      awaitSteps(repoAtEnd(repo, sessionId, end(sessionId), tick, stop));
    const tick = new EndsOfTick();
    expect((await ask("first", tick))?.delta).toBeDefined();
    const commands = recordGit();
    // It is no silence of git, so it can wait more often than three times.
    for (let i = 0; i < 5; i++) expect(await ask("second", tick)).toBeNull();
    expect(commands()).toEqual([]);
    expect((await ask("second", new EndsOfTick()))?.delta).toBeDefined();
  });

  it("do not wait behind an end for which git was quick", async () => {
    const repo = makeRepo(root, "repo");
    const tick = new EndsOfTick();
    for (const sessionId of ["first", "second", "third"]) {
      expect((await awaitSteps(repoAtEnd(repo, sessionId, end(sessionId), tick, stop)))?.delta).toBeDefined();
    }
  });
});

describe("a question to git in both of its forms", () => {
  const stop = new AbortController().signal;
  const LATER_THAN_ALL = "2100-01-01T00:00:00.000Z";
  // It takes any name of a commit, and the longest of the repositories below has two.
  const END: PassiveEnd = {
    startSha: "HEAD~1", sessionId: "s", eventId: "e", at: LATER_THAN_ALL, quietSinceMs: Date.parse(LATER_THAN_ALL), open: false,
  };
  /** Another one for each question, because a session waits only so often for a silent git. */
  const another = (): string => randomUUID();
  /** Each question, as a hook and as the daemon asks it. */
  const QUESTIONS: [string, (cwd: string) => unknown, (cwd: string) => Promise<unknown>][] = [
    ["which repository", (cwd) => finishSteps(locateRepo(cwd)), (cwd) => awaitSteps(locateRepo(cwd, stop))],
    ["its state", (cwd) => gitContextIfAnswered(cwd), (cwd) => readGitContext(cwd, stop)],
    [
      "its momentum",
      (cwd) => buildGitMomentum(cwd, "s", "e", NOW),
      async (cwd) => {
        const context = await readGitContext(cwd, stop);
        return context === null ? undefined : await readGitMomentum(cwd, "s", "e", NOW, context, stop);
      },
    ],
    [
      "where a session begins",
      (cwd) => finishSteps(folderAtStart(cwd, LATER_THAN_ALL, {}, { sessionId: another(), branch: true })),
      (cwd) => awaitSteps(folderAtStart(cwd, LATER_THAN_ALL, {}, { sessionId: another(), branch: true }, stop)),
    ],
    [
      "where a session ends",
      (cwd) => finishSteps(repoAtEnd(cwd, another(), END, new EndsOfTick())),
      (cwd) => awaitSteps(repoAtEnd(cwd, another(), END, new EndsOfTick(), stop)),
    ],
  ];

  /** Both answers and how many commands each took, from the same state on the disk. */
  async function askBoth(cwd: string, [, hook, daemon]: (typeof QUESTIONS)[number], fault = "") {
    const count = join(root, "count");
    if (fault !== "") {
      standInForGit(root, `n=$(($(cat '${count}') + 1)); echo $n > '${count}'\n${fault}\nreal_git "$@"`);
    }
    const fresh = (): void => {
      rmSync(process.env.SEORAK_DIR!, { recursive: true, force: true });
      mkdirSync(process.env.SEORAK_DIR!);
      writeFileSync(repoSaltPath(), "5".repeat(64));
      writeFileSync(count, "0");
    };
    const commands = (): number => Number(readFileSync(count, "utf8"));
    fresh();
    const held = { answer: hook(cwd), commands: commands() };
    fresh();
    const awaited = { answer: await daemon(cwd), commands: commands() };
    return { held, awaited };
  }

  /** A repository with an origin and a Git LFS file that looks changed and is not, so that a
   *  question about it takes git as many commands as it can. */
  function longest(): string {
    const repo = makeRepo(root, "repo");
    const content = "one\n";
    const oid = createHash("sha256").update(content).digest("hex");
    const noLfsFilter = [
      "-c",
      "filter.lfs.clean=",
      "-c",
      "filter.lfs.smudge=",
      "-c",
      "filter.lfs.process=",
      "-c",
      "filter.lfs.required=false",
    ];
    writeFileSync(join(repo, ".gitattributes"), "*.bin filter=lfs\n");
    writeFileSync(join(repo, "a.bin"), `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 4\n`);
    git(repo, ...noLfsFilter, "add", "-A");
    git(repo, ...noLfsFilter, "commit", "-qm", "lfs");
    git(repo, "config", "filter.lfs.process", "git-lfs filter-process");
    git(repo, "remote", "add", "origin", "https://example.com/a/b.git");
    writeFileSync(join(repo, "a.bin"), content);
    return repo;
  }

  const FOLDERS: [string, () => string][] = [
    ["no repository", () => root],
    ["a folder that is not there", () => join(root, "nowhere")],
    ["a folder that nobody named", () => ""],
    ["git's own folder", () => join(makeRepo(root, "repo"), ".git")],
    ["a file that is not in git", () => {
      const repo = makeRepo(root, "repo");
      writeFileSync(join(repo, "new.txt"), "");
      return repo;
    }],
    ["a HEAD on no branch", () => {
      const repo = makeRepo(root, "repo");
      git(repo, "checkout", "-q", "--detach");
      return repo;
    }],
    ["no commit", () => {
      git(root, "init", "-q", "empty");
      return join(root, "empty");
    }],
    ["a part of the history", () => {
      const repo = makeRepo(root, "repo");
      git(repo, "commit", "-q", "--allow-empty", "-m", "two");
      git(root, "clone", "-q", "--depth", "1", `file://${repo}`, "shallow");
      return join(root, "shallow");
    }],
    ["another worktree", () => {
      git(makeRepo(root, "repo"), "worktree", "add", "-q", join(root, "other"));
      return join(root, "other");
    }],
    ["a folder inside, a remote and an LFS file", () => {
      const repo = longest();
      mkdirSync(join(repo, "inside"));
      return join(repo, "inside");
    }],
  ];

  const FAULTS: [string, string][] = [
    ["refuses", "exit 1"],
    ["is killed", "kill -KILL $$"],
    ["is ended with a terminal", "kill -HUP $$"],
    ["says too much", "head -c 17000000 /dev/zero | tr '\\0' x; exit"],
    ["says nothing", "exit 0"],
  ];

  it("the same when git ends without reading what it was given", async () => {
    standInForGit(root, "echo done; exit 0");
    const input = "x".repeat(1024 * 1024);
    const [held, awaited] = [ifGitAnswers(() => runGit(root, ["version"], { input })), await runGit(root, ["version"], { input, stop })];
    expect([held, awaited]).toEqual(["done", "done"]);
  });

  for (const question of QUESTIONS) {
    it.each(FOLDERS)(`${question[0]}: the same for %s`, async (_name, make) => {
      const { held, awaited } = await askBoth(make(), question);
      expect(awaited).toEqual(held);
    });

    // The longer questions begin with the first two, which are asked with every fault already.
    it.each(["which repository", "its state"].includes(question[0]) ? FAULTS : FAULTS.slice(0, 3))(`${question[0]}: the same when git %s at any one command`, async (_name, fault) => {
      const repo = longest();
      const { held } = await askBoth(repo, question, ":");
      expect(held.answer).toBeTruthy();
      for (let nth = 1; nth <= held.commands; nth += 1) {
        const both = await askBoth(repo, question, `[ $n = ${nth} ] && { ${fault}; }`);
        expect({ nth, ...both.awaited }).toEqual({ nth, ...both.held });
      }
    });

    it(`${question[0]}: the same when git takes its time, and when it never answers`, async () => {
      const repo = longest();
      const { held } = await askBoth(repo, question);
      const slow = await askBoth(repo, question, "sleep 0.05");
      expect([slow.held.answer, slow.awaited.answer]).toEqual([held.answer, held.answer]);
      const dead = await askBoth(repo, question, "kill -KILL $$");
      expect(dead.awaited).toEqual(dead.held);
      const hung = await askBoth(repo, question, "[ $n = 1 ] && exec sleep 30");
      expect(hung.awaited).toEqual(hung.held);
      // The sweep and the end of a session give the look at the files more time. A start does not:
      // the page waits for it.
      if (question[0] !== "where a session begins") return;
      const unread = await askBoth(repo, question, 'case "$*" in *" status "*) exec sleep 30;; esac');
      expect(unread.awaited).toEqual(unread.held);
    });
  }
});

it("waits longer than a hook could for whether a commit left every branch", async () => {
  const repo = makeRepo(root, "slow");
  const sha = headSha(repo)!;
  git(repo, "checkout", "-q", "--orphan", "other");
  git(repo, "commit", "-q", "--allow-empty", "-m", "other");
  standInForGit(root, `case "$*" in *cat-file*|*merge-base*) sleep 2.3;; esac\nreal_git "$@"`);
  const { signal } = new AbortController();
  expect(
    await Promise.all([sha, "0".repeat(40)].map((commit) => leftEveryBranch(repo, commit, sha, signal))),
  ).toEqual([false, true]);
});
