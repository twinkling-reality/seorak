/**
 * repo-sweep.test.ts: the daemon's walk over every registered repository, against real
 * temporary repositories.
 *
 * Git is awaited, so the rest of the daemon goes on meanwhile. What the walk also owes it is
 * the time between two repositories, and an end when it is asked to stop.
 */
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRepo, restoreGit, standInForGit } from "./support/temp-repos.ts";

interface Look {
  /** What the walk was about to do, and with which repository. */
  what: "register" | "measure" | "attribute";
  repo: string;
  /** How many of the questions asked at the looks before this one had been answered. */
  answered: number;
  /** How many events had been recorded when it did. */
  recorded: number;
}

/** Everything the walk looked at, in order, and a chance to act on each look. */
const walk = vi.hoisted(() => ({
  looks: [] as Look[],
  answered: 0,
  onLook: (_look: Look): void => {},
  look: (_what: Look["what"], _cwd: string): void => {},
}));

vi.mock("../src/git.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/git.ts")>();
  return {
    ...real,
    locateRepo: (...args: Parameters<typeof real.locateRepo>) => {
      walk.look("register", args[0]);
      return real.locateRepo(...args);
    },
    readGitContext: (...args: Parameters<typeof real.readGitContext>) => {
      walk.look("measure", args[0]);
      return real.readGitContext(...args);
    },
    listBranches: (...args: Parameters<typeof real.listBranches>) => {
      if (args[1] === "refs/heads") walk.look("attribute", args[0]);
      return real.listBranches(...args);
    },
  };
});

const { eventsLogPath, reposConfigPath, reposRegistryPath, survivalPendingPath } = await import(
  "../src/paths.ts"
);
const { loadWatchState } = await import("../src/commit-watcher.ts");
const { loadRegistry, registerConfiguredRepos, registerRepoFromCwd } = await import("../src/registry.ts");
const { RepoSweep } = await import("../src/repo-sweep.ts");

const NOW = "2026-12-20T10:00:00.000Z";

let root: string;
let server: Server;
let client: Socket;
const directory = process.env.SEORAK_DIR;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "seorak-repo-sweep-"));
  process.env.SEORAK_DIR = join(root, "state");
  mkdirSync(join(root, "state"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  // Every look asks this server a question, which waits in the socket until the event
  // loop handles input again.
  walk.answered = 0;
  server = createServer((socket) => {
    socket.on("data", (questions) => {
      walk.answered += questions.length;
    });
  }).listen(join(root, "ask"));
  await once(server, "listening");
  client = connect(join(root, "ask"));
  await once(client, "connect");
  walk.look = (what, cwd) => {
    const look = {
      what,
      repo: basename(cwd),
      answered: walk.answered,
      recorded: recorded().length,
    };
    walk.looks.push(look);
    client.write("?");
    walk.onLook(look);
  };
});

afterEach(async () => {
  client.destroy();
  await new Promise((closed) => server.close(closed));
  walk.look = () => {};
  walk.onLook = () => {};
  vi.restoreAllMocks();
  process.env.SEORAK_DIR = directory;
  restoreGit();
  rmSync(root, { recursive: true, force: true });
});

/** Make and register one repository per name, and forget that the walk looked at them. */
function registerRepos(...names: string[]): void {
  for (const name of names) registerRepoFromCwd(makeRepo(root, name), NOW);
  walk.looks = [];
}

/** The repositories the user listed. Nothing has registered them yet. */
function listRepos(...names: string[]): void {
  writeFileSync(reposConfigPath(), JSON.stringify(names.map((name) => makeRepo(root, name))));
  walk.looks = [];
}

/** The repositories with a momentum event in the event log, in the order they got it. */
function recorded(): string[] {
  return events().filter((event) => event.kind === "git.momentum").map((event) => event.repoLabel);
}

function events(): { kind: string; repoLabel: string }[] {
  if (!existsSync(eventsLogPath())) return [];
  return readFileSync(eventsLogPath(), "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

const looksTo = (what: Look["what"]): Look[] => walk.looks.filter((look) => look.what === what);
const reposOf = (looks: Look[]): string[] => looks.map((look) => look.repo);

/** Write down every git command from here on, as `<folder> <arguments>`. */
function recordGit(): () => string[] {
  const log = join(root, "git.log");
  writeFileSync(log, "");
  standInForGit(root, `echo "$PWD $*" >> '${log}'\nreal_git "$@"`);
  return () => readFileSync(log, "utf8").split("\n").filter((line) => line.length > 0);
}

describe("the walk over the registered repositories", () => {
  it("asks git for the state of each repository once", async () => {
    registerRepos("one", "two");
    const commands = recordGit();

    expect(await new RepoSweep().tick()).toBe(2);

    const asked = (what: string): number =>
      commands().filter((command) => command.includes(what)).length;
    expect(asked("symbolic-ref -q HEAD")).toBe(2);
    expect(asked("status --porcelain")).toBe(2);
  });

  it.each([
    ["dirty-at-start", "one.ts"],
    ["no-remote", null],
  ])("waits for a slow git status, and says %s", async (gitContext, untracked) => {
    registerRepos("one");
    if (untracked !== null) writeFileSync(join(root, "one", untracked), "");
    standInForGit(root, `case "$*" in *"status --porcelain"*) sleep 2.3;; esac\nreal_git "$@"`);
    expect(await new RepoSweep().tick()).toBe(1);
    expect(events()).toMatchObject([{ kind: "git.momentum", gitContext, commits: 1 }]);
  });

  it("waits for the slow log of a busy repository", async () => {
    registerRepos("one");
    standInForGit(root, `case "$*" in *" log --since="*) sleep 2.4;; esac\nreal_git "$@"`);
    expect(await new RepoSweep().tick()).toBe(1);
    expect(events()).toMatchObject([{ kind: "git.momentum", commits: 1 }]);
  });

  it.each([
    ["is too old for --attr-source", `case "$*" in *"--attr-source="*) exit 129;; esac`],
    ["refuses to look for changed files", `case "$*" in *"status --porcelain"*) exit 128;; esac`],
    ["must not look for changed files", `case "$*" in *--show-object-format*) real_git "$@" | sed s/sha1/sha256/; exit;; esac`],
  ])("keeps the counts of a repository where git %s", async (_name, script) => {
    registerRepos("one");
    standInForGit(root, `${script}\nreal_git "$@"`);
    expect(await new RepoSweep().tick()).toBe(1);
    expect(events()).toMatchObject([{ kind: "git.momentum", gitContext: "no-remote", commits: 1 }]);
  });

  it("records nothing of a repository whose state git does not tell, and keeps it", async () => {
    registerRepos("one");
    standInForGit(root, `case "$*" in *"status --porcelain"*) kill -KILL $$;; esac\nreal_git "$@"`);
    expect(await new RepoSweep().tick()).toBe(0);
    expect(Object.keys(loadRegistry())).toHaveLength(1);
  });

  it("records one repository before it looks at the next", async () => {
    registerRepos("one", "two", "three");
    await new RepoSweep().tick();
    expect(looksTo("measure").map((look) => look.recorded)).toEqual([0, 1, 2]);
    expect(recorded()).toEqual(["one", "two", "three"]);
  });

  it("answers whoever asks between two repositories, also when it records nothing", async () => {
    listRepos("one", "two", "three");
    // Git answers for the walk's own look at the repository and fails after it, so no
    // event is written, and nothing but the walk itself can give the event loop back.
    standInForGit(root, `case "$*" in *"rev-parse --is-inside-work-tree") exit 1;; esac\nreal_git "$@"`);
    const sweep = new RepoSweep();
    expect(await sweep.tick()).toBe(0);
    await vi.waitFor(() => expect(walk.answered).toBe(walk.looks.length));

    // The second time, no commit has landed since either.
    Object.assign(walk, { looks: [], answered: 0 });
    expect(await sweep.tick()).toBe(0);

    expect(walk.looks.map(({ what, answered }) => `${what} ${answered}`)).toEqual([
      "register 0", "register 1", "register 2",
      "measure 3", "measure 4", "measure 5",
      "attribute 6", "attribute 7", "attribute 8",
    ]);
  });

  it.each([
    ["looks for changed files in", "status --porcelain"],
    ["walks the commits of", "core.quotePath=false log --since=7 days ago --numstat"],
  ])("answers whoever asks while git %s one repository, and records what it says", async (_name, command) => {
    registerRepos("one");
    const asked = join(root, "asked");
    const answered = join(root, "answered");
    // Git goes on when it has its answer, which only a loop that is free can give.
    standInForGit(
      root,
      `case "$*" in *"${command}"*) echo >> '${asked}'; until [ -e '${answered}' ]; do sleep 0.01; done;; esac\nreal_git "$@"`,
    );
    const answering = setInterval(() => {
      if (existsSync(asked)) writeFileSync(answered, "");
    }, 5);
    expect(await new RepoSweep().tick()).toBe(1);
    clearInterval(answering);
    expect(readFileSync(asked, "utf8")).toBe("\n");
    expect(JSON.parse(readFileSync(eventsLogPath(), "utf8").split("\n")[0]!)).toMatchObject({
      kind: "git.momentum",
      repoLabel: "one",
      commits: 1,
      filesTouched: 1,
      linesAdded: 1,
    });
  });

  it("answers whoever asks during every log that git reads for the credit of commits", async () => {
    registerRepos("one");
    const asked = join(root, "asked");
    const answers = join(root, "answers");
    mkdirSync(asked);
    mkdirSync(answers);
    // Each goes on when it has its own answer, and gives up when nobody is free to give it. The
    // one for the age of the repository is not for the credit.
    standInForGit(
      root,
      `case " $* " in *" --max-parents=0 "*) ;; *" log "*) : > '${asked}/'$$; n=0; until [ -e '${answers}/'$$ ]; do sleep 0.01; n=$((n+1)); [ $n -lt 150 ] || exit 1; done; echo x >> '${root}/logs';; esac\nreal_git "$@"`,
    );
    const answering = setInterval(() => {
      for (const pid of readdirSync(asked)) writeFileSync(join(answers, pid), "");
    }, 5);
    expect(await new RepoSweep().tick()).toBe(1);
    clearInterval(answering);
    expect(readFileSync(join(root, "logs"), "utf8").trim().split("\n")).toHaveLength(readdirSync(asked).length);
    expect(readdirSync(asked).length).toBeGreaterThan(2);
  });

  it("ends the walk over the commits of a repository when it is told to stop, and records nothing of it", async () => {
    registerRepos("one");
    const pid = join(root, "pid");
    standInForGit(
      root,
      `case "$*" in *"core.quotePath=false log --since="*) echo $$ > '${pid}.new'; mv '${pid}.new' '${pid}'; exec sleep 30;; esac\nreal_git "$@"`,
    );
    const stop = new AbortController();
    const sweep = new RepoSweep().tick({ signal: stop.signal });
    await vi.waitFor(() => expect(existsSync(pid)).toBe(true), 5_000);
    const isAtWork = () => process.kill(Number(readFileSync(pid, "utf8")), 0);
    expect(isAtWork()).toBe(true);
    stop.abort();
    expect(await sweep).toBe(0);
    expect(recorded()).toEqual([]);
    await vi.waitFor(() => expect(isAtWork).toThrow());
  });

  it("ends after the repository it is at when it is told to stop", async () => {
    registerRepos("one", "two", "three");
    const stop = new AbortController();
    walk.onLook = (look) => {
      if (look.what === "measure" && look.repo === "two") stop.abort();
    };

    // A stop ends git's walk over the commits of the one it is at, so that one has no answer.
    expect(await new RepoSweep().tick({ signal: stop.signal })).toBe(1);

    expect(recorded()).toEqual(["one"]);
    expect(reposOf(walk.looks)).toEqual(["one", "two"]);
  });

  it("registers no further repository of the user's list when it is told to stop", async () => {
    listRepos("one", "two", "three");
    const stop = new AbortController();
    walk.onLook = (look) => {
      if (look.repo === "two") stop.abort();
    };

    expect(await new RepoSweep().tick({ signal: stop.signal })).toBe(0);

    expect(reposOf(walk.looks)).toEqual(["one", "two"]);
    expect(Object.values(loadRegistry()).map((entry) => entry.repoLabel)).toEqual(["one"]);
  });

  it("does not begin to check survival when it is told to stop before that", async () => {
    registerRepos("one");
    const expired = survivalPendingPath("expired");
    mkdirSync(dirname(expired));
    writeFileSync(expired, JSON.stringify({
      version: 2, sessionId: "expired", agent: "codex", repoId: "r", repoLabel: "r",
      toplevel: root, branch: null, commits: [], lastCommitAt: 0,
    }));
    const stop = new AbortController();
    walk.onLook = (look) => {
      if (look.what === "attribute") stop.abort();
    };

    await new RepoSweep().tick({ signal: stop.signal });
    expect(existsSync(expired)).toBe(true);

    await new RepoSweep().tick();
    expect(existsSync(expired), "a sweep that gets there removes it").toBe(false);
  });

  it("credits single repositories only when no sweep is at work, and looks at no other", async () => {
    registerRepos("one", "two", "three");
    const sweep = new RepoSweep();
    const two = Object.entries(loadRegistry()).find(([, entry]) => entry.repoLabel === "two")!;
    const only = new Set([two[0]]);
    let credited: Promise<void> | undefined;
    walk.onLook = (look) => {
      if (look.what === "measure") credited ??= sweep.credit(only);
    };

    await sweep.tick();
    const inSweep = walk.looks.length;
    await credited;

    const attributed = (looks: Look[]) => looks.filter(({ what }) => what === "attribute");
    expect(reposOf(attributed(walk.looks.slice(0, inSweep)))).toEqual(["one", "two", "three"]);
    expect(reposOf(walk.looks.slice(inSweep))).toEqual(["two"]);
  });

  it("goes on after a sweep that failed", async () => {
    registerRepos("one");
    const sweep = new RepoSweep();
    vi.spyOn(Date.prototype, "toISOString").mockImplementationOnce(() => {
      throw new Error("no time");
    });
    await expect(sweep.tick()).rejects.toThrow("no time");
    expect(await sweep.tick()).toBe(1);
  });

  it("goes on with the other repositories when one cannot be recorded", async () => {
    registerRepos("one", "two", "three");
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("no such luck");
    walk.onLook = (look) => {
      if (look.what === "measure" && look.repo === "two") throw failure;
    };

    expect(await new RepoSweep().tick()).toBe(2);

    expect(recorded()).toEqual(["one", "three"]);
    expect(reposOf(looksTo("attribute"))).toEqual(["one", "two", "three"]);
    expect(said.mock.calls).toEqual([
      ["[seorak/collector] momentum sweep could not record 1 repo snapshot(s)", failure],
    ]);
  });

  it("goes on with the commits of the other repositories when one entry cannot be used", async () => {
    registerRepos("one", "two");
    const others = loadRegistry();
    writeFileSync(reposRegistryPath(), JSON.stringify({ broken: null, ...others }));
    const said = vi.spyOn(console, "error").mockImplementation(() => {});

    await new RepoSweep().tick();

    expect(Object.keys(loadWatchState().repos)).toEqual(Object.keys(others));
    expect(said).toHaveBeenCalledWith(
      "[seorak/collector] attribution could not walk 1 repo(s); the next sweep tries again",
      expect.any(TypeError),
    );
  });

  it("leaves the repositories it has no time for to the next sweep, which starts with them", async () => {
    registerRepos("one", "two", "three");
    const sweep = new RepoSweep();
    const measured = async (budgetMs?: number): Promise<string[]> => {
      walk.looks = [];
      await sweep.tick(budgetMs === undefined ? {} : { budgetMs });
      return reposOf(looksTo("measure"));
    };

    expect(await measured(0)).toEqual(["one"]);
    expect(await measured(0)).toEqual(["two"]);
    expect(await measured(0)).toEqual(["three"]);
    expect(await measured(0)).toEqual(["one"]);

    // One of the two that wait is dropped from the registry, and another one is new.
    const registry = loadRegistry();
    const two = Object.keys(registry).find((repoId) => registry[repoId]!.repoLabel === "two")!;
    delete registry[two];
    writeFileSync(reposRegistryPath(), JSON.stringify(registry));
    registerRepos("four");
    expect(await measured(0)).toEqual(["three"]);
    expect(await measured(0)).toEqual(["one"]);

    expect(await measured(), "with time for all").toEqual(["four", "three", "one"]);
  });

  it("attributes commits also when the time for momentum is used up", async () => {
    registerRepos("one", "two");
    await new RepoSweep().tick({ budgetMs: 0 });
    expect(reposOf(looksTo("attribute"))).toEqual(["one", "two"]);
  });
});

describe("the momentum of a repository in which a session began", () => {
  const { signal } = new AbortController();
  const LATER = "2026-12-21T00:00:00.000Z";
  const sweep = (): InstanceType<typeof RepoSweep> => new RepoSweep({ settleMs: 1, longestRestMs: 40 });
  const seen = (name: string, at: string): void =>
    registerRepoFromCwd(join(root, name), at, { isStart: true });
  const startIn = (...names: string[]): void => {
    registerRepos(...names);
    for (const name of names) seen(name, NOW);
  };

  it("is recorded once, the newest first", async () => {
    startIn("one", "two");
    seen("two", LATER);
    const daemon = sweep();
    expect(await daemon.measureSeen(signal)).toBe(2);
    expect(recorded()).toEqual(["two", "one"]);
    expect(await daemon.measureSeen(signal)).toBe(0);
    // Nor is it in the next life of the daemon, which finds it in the history.
    expect(await sweep().measureSeen(signal)).toBe(0);
    expect(recorded()).toHaveLength(2);
  });

  it("is recorded again when another one begins, but not at once", async () => {
    startIn("one");
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    walk.onLook = ({ what }) => {
      if (what === "measure") now += 50; // It rests ten times as long.
    };
    const daemon = new RepoSweep({ settleMs: 1 });
    await daemon.measureSeen(signal);
    seen("one", "2099-01-01T00:00:00.000Z");
    now += 499;
    expect(await daemon.measureSeen(signal)).toBe(0);
    now += 1;
    expect(await daemon.measureSeen(signal)).toBe(1);
    now += 500;
    expect(await daemon.measureSeen(signal)).toBe(0);
  });

  it("is not recorded a second time after a sweep that measured it", async () => {
    listRepos("one");
    const daemon = sweep();
    expect(await daemon.tick()).toBe(1);
    expect(await daemon.measureSeen(signal)).toBe(0);
  });

  it("is one that began while another one was measured, for all who ask", async () => {
    startIn("one", "two");
    rmSync(reposRegistryPath());
    seen("one", NOW);
    walk.onLook = ({ repo }) => {
      if (repo === "one") seen("two", LATER);
    };
    const daemon = sweep();
    expect(await Promise.all([daemon.measureSeen(signal), daemon.measureSeen(signal)])).toEqual([2, 2]);
    expect(recorded()).toEqual(["one", "two"]);
  });

  it("waits for the hourly sweep when git does not say it", async () => {
    startIn("one", "two");
    standInForGit(root, `case "$PWD" in */one) exit 128;; esac\nreal_git "$@"`);
    const daemon = sweep();
    expect(await daemon.measureSeen(signal)).toBe(1);
    await delay(50);
    walk.looks = [];
    expect(await daemon.measureSeen(signal)).toBe(0);
    expect(walk.looks).toEqual([]);
  });

  it("is not looked for when it is switched off, nor once the daemon stops", async () => {
    startIn("one", "two");
    walk.looks = [];
    vi.stubEnv("SEORAK_MOMENTUM", "0");
    expect(await sweep().measureSeen(signal)).toBe(0);
    vi.unstubAllEnvs();
    const stop = new AbortController();
    walk.onLook = () => stop.abort();
    expect(await sweep().measureSeen(stop.signal)).toBe(0);
    expect(walk.looks).toHaveLength(1);
  });

  it("is not recorded for a repository that is only seen or on the user's list", async () => {
    registerRepos("one");
    listRepos("two");
    const daemon = sweep();
    await registerConfiguredRepos(NOW, signal);
    expect(await daemon.measureSeen(signal)).toBe(0);
    seen("one", NOW);
    expect(await daemon.measureSeen(signal)).toBe(1);
    await delay(50);
    registerRepoFromCwd(join(root, "one"), "2099-01-01T00:00:00.000Z");
    expect(await daemon.measureSeen(signal)).toBe(0);
  });

  it("is recorded after a rest when it could not be stored", async () => {
    startIn("one");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const daemon = sweep();
    walk.onLook = () => {
      throw new Error("locked");
    };
    expect(await daemon.measureSeen(signal)).toBe(0);
    walk.onLook = () => {};
    await delay(50);
    expect(await daemon.measureSeen(signal)).toBe(1);
  });

  it("is recorded after the clock was put back", async () => {
    startIn("one");
    seen("one", "2099-01-01T00:00:00.000Z");
    const daemon = sweep();
    expect(await daemon.measureSeen(signal)).toBe(1);
    await delay(50);
    seen("one", new Date().toISOString());
    expect(await daemon.measureSeen(signal)).toBe(1);
  });

  it("is recorded from another folder when the one it began in is gone", async () => {
    startIn("one");
    const tree = join(root, "tree");
    execFileSync("git", ["-C", join(root, "one"), "worktree", "add", "-q", tree]);
    await new RepoSweep().tick();
    seen("tree", new Date(Date.now() + 1).toISOString());
    rmSync(tree, { recursive: true });
    expect(await sweep().measureSeen(signal)).toBe(1);
  });
});
