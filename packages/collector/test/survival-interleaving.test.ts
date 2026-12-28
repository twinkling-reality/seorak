/**
 * survival-interleaving.test.ts: what the rest of the daemon can do while the survival
 * sweep is at work, and what it cannot change by doing it.
 *
 * The sweep awaits the blame of a file and gives the event loop back before every record and
 * every file. Whatever runs there, a stop included, must leave a record either graded on all
 * of its files or still owed.
 *
 * Real git against a real temporary repository. The only thing that is watched is the
 * git command that is about to run.
 */
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRepo, restoreGit, standInForGit } from "./support/temp-repos.ts";

/** Called with a git command that is about to run, and with a file about to be blamed. */
const watch = vi.hoisted(() => ({
  onGit: (_args: string[], _isAwaited: boolean): void => {},
  onBlame: (_file: string): void => {},
  /** Called when the blame of a file has its answer. */
  onBlamed: (): void => {},
}));

vi.mock("../src/git/runner.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/git/runner.ts")>();
  return {
    ...real,
    git: (cwd: string, args: string[], options: Parameters<typeof real.git>[2] = {}) => {
      watch.onGit(args, options.stop !== undefined);
      if (args[0] === "blame") watch.onBlame(args.at(-1)!);
      const answer = real.git(cwd, args, options);
      return answer instanceof Promise ? answer.finally(() => watch.onBlamed()) : answer;
    },
    runGitStatus: (cwd: string, args: string[]) => {
      watch.onGit(args, false);
      return real.runGitStatus(cwd, args);
    },
  };
});

const { resetCaptureSettingsCache } = await import("../src/capture-settings.ts");
const { captureSettingsPath, eventsLogPath, survivalPendingPath } = await import(
  "../src/paths.ts"
);
const { RepoSweep } = await import("../src/repo-sweep.ts");
const { markPendingEmitted, recordAttributionPending, survivalEventId, sweepAttributedSurvival } =
  await import("../src/survival.ts");

const FILES = ["one.txt", "two.txt", "three.txt"];
const DAY_MS = 24 * 60 * 60 * 1000;

let root: string;
let repo: string;
let sha: string;
/** Every file in the order it was blamed. */
let blamed: string[];
const directory = process.env.SEORAK_DIR;

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

/** Write `lines` lines into each file, in one commit. */
function commit(files: string[], lines: number, text: string): string {
  for (const file of files) {
    writeFileSync(
      join(repo, file),
      Array.from({ length: lines }, (_, at) => `${file} ${text} ${at}\n`).join(""),
    );
  }
  git("add", "-A");
  git("commit", "-q", "-m", text);
  return git("rev-parse", "HEAD");
}

/** Credit a session with every line that `commitSha` added to `files`, four days ago. */
function owe(sessionId: string, files = FILES, commitSha = sha): void {
  const added = files.map((path) => ({ path, added: 2 }));
  const recorded = recordAttributionPending({
    version: 2,
    sessionId,
    agent: "codex",
    repoId: "f".repeat(64),
    repoLabel: "the-repo",
    toplevel: repo,
    branch: "main",
    commits: [{ sha: commitSha, added: 2 * files.length, contested: 0, files: added }],
    lastCommitAt: Date.now() - 4 * DAY_MS,
  });
  expect(recorded).toBe(true);
}

const sweep = (signal?: AbortSignal) =>
  sweepAttributedSurvival(new Date().toISOString(), signal);
const recordOf = (sessionId: string): string =>
  readFileSync(survivalPendingPath(sessionId), "utf8");

/** Do `act` while the n-th file of the test is blamed, counting from 1. */
function during(nth: number, act: () => void): void {
  watch.onBlame = (file) => {
    if (blamed.push(file) === nth) setImmediate(act);
  };
}

/** Stop while the n-th file of the test is blamed. */
function stopDuring(nth: number): AbortSignal {
  const stop = new AbortController();
  watch.onBlame = (file) => {
    if (blamed.push(file) === nth) stop.abort();
  };
  return stop.signal;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-survival-interleaving-"));
  process.env.SEORAK_DIR = join(root, "state");
  mkdirSync(join(root, "state"));
  resetCaptureSettingsCache();
  vi.spyOn(console, "log").mockImplementation(() => {});
  // A machine that is busy must not end a sweep of this file early.
  vi.stubEnv("SEORAK_SURVIVAL_BLAME_BUDGET_MS", "600000");
  repo = makeRepo(root, "repo");
  sha = commit(FILES, 2, "work");
  blamed = [];
  watch.onBlame = (file) => blamed.push(file);
});

afterEach(() => {
  watch.onGit = () => {};
  watch.onBlame = () => {};
  watch.onBlamed = () => {};
  restoreGit();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.env.SEORAK_DIR = directory;
  resetCaptureSettingsCache();
  rmSync(root, { recursive: true, force: true });
});

describe("the survival sweep gives the event loop back", () => {
  /**
   * Sweep, and ask a server a question at each git command that `asks` picks. The question
   * waits in the socket until the event loop handles input again, which a promise that is
   * merely awaited does not do. Returns how many were answered by each time one was asked.
   */
  async function sweepAndAsk(asks: (args: string[]) => boolean): Promise<number[]> {
    let answered = 0;
    const server = createServer((socket) => {
      socket.on("data", (questions) => {
        answered += questions.length;
      });
    }).listen(join(root, "ask"));
    await once(server, "listening");
    const client = connect(join(root, "ask"));
    await once(client, "connect");
    const answeredBefore: number[] = [];
    watch.onGit = (args) => {
      if (!asks(args)) return;
      answeredBefore.push(answered);
      client.write("?");
    };
    try {
      await sweep();
    } finally {
      client.destroy();
      await new Promise((closed) => server.close(closed));
    }
    return answeredBefore;
  }

  it("before each file of a record", async () => {
    owe("a");
    expect(await sweepAndAsk(([command]) => command === "blame")).toEqual([0, 1, 2]);
  });

  it.each([
    ["the plain blame", " blame "],
    ["the full blame", "--line-porcelain"],
  ])("while git is at work on one file: %s", async (_name, isSlow) => {
    // The plain blame does not name the first commit then, so the full one is asked.
    git("config", "blame.blankBoundary", "true");
    owe("a", ["a.txt"], git("rev-list", "--max-parents=0", "HEAD"));
    standInForGit(root, `case "$*" in *"${isSlow}"*) sleep 0.3;; esac\nreal_git "$@"`);
    let turns = 0;
    watch.onBlame = () => {
      turns = 0;
    };
    const beat = setInterval(() => {
      turns += 1;
    }, 10);
    let longest = 0;
    watch.onBlamed = () => {
      longest = Math.max(longest, turns);
    };
    const [graded] = await sweep();
    clearInterval(beat);
    expect(longest).toBeGreaterThan(5);
    expect(graded?.event).toMatchObject({ fate: "retained", linesSurviving: 1 });
  });

  it("while git looks for changed files in the checkout, and the event says what it found", async () => {
    owe("asks");
    writeFileSync(join(repo, "new.txt"), "");
    const [asked, answered] = [join(root, "asked"), join(root, "answered")];
    // Git goes on when it has its answer, which only a loop that is free can give.
    standInForGit(
      root,
      `case "$*" in *"status --porcelain"*) echo >> '${asked}'; until [ -e '${answered}' ]; do sleep 0.01; done;; esac\nreal_git "$@"`,
    );
    const answering = setInterval(() => {
      if (existsSync(asked)) writeFileSync(answered, "");
    }, 5);
    const swept = await sweep();
    clearInterval(answering);
    expect(swept.map(({ event }) => event.gitContext)).toEqual(["dirty-at-start"]);
  });

  it("before each record, also when no file of it is read", async () => {
    git("checkout", "-q", "--orphan", "nowhere");
    const gone = commit(["one.txt"], 2, "gone");
    git("checkout", "-q", "main");
    git("branch", "-q", "-D", "nowhere");
    for (const sessionId of ["a", "b", "c"]) owe(sessionId, ["one.txt"], gone);

    // The first thing asked about a record is whether its folder is a repository.
    const asked = await sweepAndAsk((args) => args.includes("--is-inside-work-tree"));
    expect(asked).toEqual([0, 1, 2]);
    expect(blamed).toEqual([]);
  });

  it("now and then, also when no record owes a check", async () => {
    for (let n = 0; n < 101; n += 1) {
      owe(`session-${n}`);
      const eventId = survivalEventId(`session-${n}`, [sha], "3d");
      markPendingEmitted(survivalPendingPath(`session-${n}`), "3d", eventId);
    }
    let turns = 0;
    let isOver = false;
    const next = (): void => {
      if (isOver) return;
      turns += 1;
      setImmediate(next);
    };
    setImmediate(next);
    expect(await sweep()).toEqual([]);
    isOver = true;
    expect(turns).toBeGreaterThanOrEqual(2);
  });

  it("and still grades a record when what ran there took longer than the time it has", async () => {
    vi.stubEnv("SEORAK_SURVIVAL_BLAME_BUDGET_MS", "50");
    owe("a");
    owe("b");
    setImmediate(() => {
      const end = performance.now() + 100;
      while (performance.now() < end);
    });
    expect((await sweep()).length).toBe(1);
  });
});

describe("a blame that has no answer", () => {
  const blameSays = (script: string): void =>
    standInForGit(root, `case "$*" in *" blame "*) ${script};; esac\nreal_git "$@"`);

  it("waits longer for a blame than for another git command", async () => {
    owe("a", ["one.txt"]);
    blameSays("sleep 2.5");
    expect((await sweep()).map(({ event }) => event.linesSurviving)).toEqual([2]);
  });

  it("stores the check as unknown after three sweeps without one, and asks no more", async () => {
    owe("a");
    blameSays("exit 1");
    expect(await sweep()).toEqual([]);
    expect(await sweep()).toEqual([]);
    const swept = await sweep();
    expect(swept.map(({ event }) => event)).toMatchObject([
      { rung: "3d", fate: "unknown", linesSurviving: 0, linesAuthored: 6, commitsChecked: 1 },
    ]);
    for (const { event, pendingPath } of swept) markPendingEmitted(pendingPath, event.rung, event.eventId);
    let commands = 0;
    watch.onGit = () => {
      commands += 1;
    };
    expect(await sweep()).toEqual([]);
    expect(commands).toBe(0);
  });

  it("asks three times again once the session has another commit", async () => {
    owe("a");
    blameSays("exit 1");
    for (let nth = 0; nth < 2; nth += 1) expect(await sweep()).toEqual([]);
    restoreGit();
    owe("a", ["four.txt"], commit(["four.txt"], 2, "fourth"));
    blameSays("exit 1");
    for (let nth = 0; nth < 2; nth += 1) expect(await sweep()).toEqual([]);
    expect(await sweep()).toMatchObject([{ event: { fate: "unknown", commitsChecked: 2 } }]);
  });

  it("grades the record all the same when the third sweep has an answer", async () => {
    owe("a");
    blameSays("exit 1");
    for (let nth = 0; nth < 2; nth += 1) expect(await sweep()).toEqual([]);
    restoreGit();
    expect(await sweep()).toMatchObject([{ event: { fate: "retained", linesSurviving: 6 } }]);
  });

  it("grades what is on another branch without the work that has none", async () => {
    owe("a");
    git("checkout", "-q", "-b", "other");
    owe("a", ["four.txt"], commit(["four.txt"], 2, "fourth"));
    git("branch", "-q", "-D", "main");
    git("checkout", "-q", "-b", "main", sha);
    blameSays(`case "$*" in *four.txt*) exit 1;; esac`);
    for (let nth = 0; nth < 2; nth += 1) expect(await sweep()).toEqual([]);
    expect(await sweep()).toMatchObject([
      { event: { fate: "retained", linesSurviving: 6, linesAuthored: 6, commitsChecked: 1 } },
    ]);
  });

  it("does not take a file that git refuses to look for as one that is gone", async () => {
    owe("a");
    standInForGit(root, `case "$*" in *one.txt*) exit 128;; esac\nreal_git "$@"`);
    expect(await sweep()).toEqual([]);
    standInForGit(root, `case "$*" in *"-e "*one.txt*|*--batch*) exit 128;; esac\nreal_git "$@"`);
    expect(await sweep()).toEqual([]);
    restoreGit();
    expect(await sweep()).toMatchObject([{ event: { linesSurviving: 6, linesAuthored: 6 } }]);
  });

  it("does not take a file as gone whose content a partial clone has not fetched", async () => {
    const server = repo;
    git("config", "uploadpack.allowFilter", "true");
    repo = join(root, "partial");
    execFileSync("git", ["clone", "-q", "--filter=blob:none", pathToFileURL(server).href, repo], { cwd: root, stdio: "ignore" });
    owe("a");
    writeFileSync(join(server, "one.txt"), `more\n${readFileSync(join(server, "one.txt"), "utf8")}`);
    execFileSync("git", ["commit", "-q", "-a", "-m", "more"], { cwd: server });
    git("checkout", "-q", "-b", "side");
    git("fetch", "-q", "origin", "main:main");
    for (let nth = 0; nth < 2; nth += 1) expect(await sweep()).toEqual([]);
    expect(await sweep()).toMatchObject([{ event: { fate: "unknown", linesSurviving: 0 } }]);
  });

  it("counts neither a git that says nothing at all nor a stop", async () => {
    owe("a");
    standInForGit(root, "exit 1");
    for (let nth = 0; nth < 4; nth += 1) expect(await sweep()).toEqual([]);
    restoreGit();
    for (let nth = 0; nth < 4; nth += 1) {
      blamed.length = 0;
      expect(await sweep(stopDuring(2))).toEqual([]);
    }
    watch.onBlame = () => {};
    blameSays("exit 1");
    expect(await sweep()).toEqual([]);
  });
});

describe("a stop in the middle of the survival sweep", () => {
  it("leaves the record it is at as it was, and the next sweep grades all of its files", async () => {
    owe("a");
    const before = recordOf("a");

    expect(await sweep(stopDuring(2))).toEqual([]);
    expect(blamed).toEqual(["one.txt", "two.txt"]);
    expect(recordOf("a")).toBe(before);

    blamed = [];
    const [checked, ...rest] = await sweep();
    expect(rest).toEqual([]);
    expect(blamed).toEqual(FILES);
    expect(checked!.event).toMatchObject({ fate: "retained", linesAuthored: 6, linesSurviving: 6 });
  });

  it("keeps the answer for a record whose last file was just read", async () => {
    owe("a");
    const stop = new AbortController();
    watch.onBlamed = () => {
      if (blamed.length === 3) stop.abort();
    };
    expect((await sweep(stop.signal)).map(({ event }) => event.linesSurviving)).toEqual([6]);
  });

  it("waits for no one who holds the output of a git that has ended", async () => {
    owe("a");
    const pid = join(root, "pid");
    standInForGit(
      root,
      `case "$*" in *" blame "*) sleep 8 & echo $! > '${pid}.new'; mv '${pid}.new' '${pid}'; exit 0;; esac\nreal_git "$@"`,
    );
    const stop = new AbortController();
    const swept = sweep(stop.signal);
    await vi.waitFor(() => expect(existsSync(pid)).toBe(true), 5_000);
    const stoppedAt = performance.now();
    stop.abort();
    expect(await swept).toEqual([]);
    expect(performance.now() - stoppedAt).toBeLessThan(1_000);
    process.kill(Number(readFileSync(pid, "utf8")));
  });

  it("ends the blame that runs, and the record waits", async () => {
    owe("a");
    const pid = join(root, "pid");
    standInForGit(root, `case "$*" in *" blame "*) echo $$ > '${pid}.new'; mv '${pid}.new' '${pid}'; exec sleep 30;; esac\nreal_git "$@"`);
    const stop = new AbortController();
    let isOver = false;
    const swept = sweep(stop.signal).finally(() => {
      isOver = true;
    });
    await vi.waitFor(() => expect(existsSync(pid)).toBe(true), 5_000);
    expect(isOver, "git is at work").toBe(false);
    const stoppedAt = performance.now();
    stop.abort();
    expect(await swept).toEqual([]);
    expect(performance.now() - stoppedAt).toBeLessThan(1_000);
    await vi.waitFor(() => expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow());
    expect(blamed).toEqual(["one.txt"]);
  });

  it("records the sessions it has graded, once, and leaves the others owed", async () => {
    const sessions = ["a", "b", "c"];
    for (const sessionId of sessions) owe(sessionId, ["one.txt", "two.txt"]);
    const before = new Map(sessions.map((sessionId) => [sessionId, recordOf(sessionId)]));
    const checked = (): string[] =>
      existsSync(eventsLogPath())
        ? readFileSync(eventsLogPath(), "utf8")
            .split("\n")
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line) as { sessionId: string })
            .map((event) => event.sessionId)
        : [];

    // The third file is the first of the second record.
    expect(await new RepoSweep().tick({ signal: stopDuring(3) })).toBe(1);
    // Which of them is first depends on where the sweep before this one ended.
    const graded = checked();
    expect(graded).toHaveLength(1);
    expect(sessions.filter((each) => recordOf(each) !== before.get(each))).toEqual(graded);

    watch.onBlame = () => {};
    expect(await new RepoSweep().tick()).toBe(2);
    expect(checked().sort()).toEqual(["a", "b", "c"]);
    expect(await new RepoSweep().tick()).toBe(0);
  });

  it("asks git nothing about a record it has not begun", async () => {
    owe("a");
    const asked: string[][] = [];
    watch.onGit = (args) => asked.push(args);
    expect(await sweep(AbortSignal.abort())).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe("what happens between two files does not change the answer", () => {
  it("when a commit lands that rewrites the files still to be read", async () => {
    owe("a");
    during(1, () => commit(FILES, 2, "rewritten"));

    const [checked] = await sweep();
    expect(blamed).toEqual(FILES);
    expect(git("log", "-1", "--format=%s"), "it landed while the sweep was at work").toBe(
      "rewritten",
    );
    // All three files as they were when the record was taken up, not one old and two new.
    expect(checked!.event).toMatchObject({ fate: "retained", linesSurviving: 6 });
  });

  it("when the session is credited with another commit, which the next sweep grades with the rest", async () => {
    owe("a");
    const later = commit(["four.txt"], 2, "later");
    during(1, () => owe("a", ["four.txt"], later));

    const [first] = await sweep();
    expect(first!.event).toMatchObject({ commitsChecked: 1, linesAuthored: 6, linesSurviving: 6 });
    markPendingEmitted(first!.pendingPath, first!.event.rung, first!.event.eventId);

    const [second] = await sweep();
    expect(second!.event).toMatchObject({ commitsChecked: 2, linesAuthored: 8, linesSurviving: 8 });
    expect(second!.event.eventId).not.toBe(first!.event.eventId);
  });

  it("but a repository name that is switched off meanwhile is in none of the events", async () => {
    const showNames = (repoLabels: boolean): void => {
      writeFileSync(captureSettingsPath(), JSON.stringify({ repoLabels }));
      resetCaptureSettingsCache();
    };
    owe("a", ["one.txt"]);
    owe("b", ["one.txt", "two.txt"]);
    showNames(true);
    expect((await sweep()).map(({ event }) => event.repoLabel)).toEqual(["the-repo", "the-repo"]);

    blamed = [];
    during(2, () => showNames(false));
    const swept = await sweep();
    expect(swept.map(({ event }) => event.sessionId).sort()).toEqual(["a", "b"]);
    expect(JSON.stringify(swept)).not.toContain("the-repo");
  });
});

describe("while the branch that has the work is looked for", () => {
  const LOOKS = ["merge-base", "cat-file", "branch"];
  let looks: number;

  beforeEach(() => {
    looks = 0;
    // On no branch any more, so every way to find it is tried.
    git("checkout", "-q", "-b", "gone");
    const lost = commit(["lost.txt"], 2, "lost");
    git("checkout", "-q", "main");
    git("branch", "-q", "-D", "gone");
    owe("a", ["lost.txt"], lost);
  });

  it("the event loop goes on during every question", async () => {
    const held: string[] = [];
    watch.onGit = ([command], isAwaited) => {
      if (LOOKS.includes(command!)) looks += 1;
      if (!isAwaited) held.push(command!);
    };
    const [graded] = await sweep();
    expect(graded?.event.fate).toBe("unreachable");
    expect(looks).toBeGreaterThan(2);
    expect(held).toEqual([]);
  });

  it("also when the commits of a record are on several branches", async () => {
    git("checkout", "-q", "-b", "side");
    owe("b", ["side.txt"], commit(["side.txt"], 2, "side"));
    git("checkout", "-q", "main");
    owe("b", ["main.txt"], commit(["main.txt"], 2, "main"));
    owe("b", ["again.txt"], commit(["again.txt"], 2, "again"));
    const held: string[] = [];
    watch.onGit = ([command], isAwaited) => {
      if (!isAwaited) held.push(command!);
    };
    const events = (await sweep()).map(({ event }) => event);
    expect(events.sort((a, b) => a.sessionId.localeCompare(b.sessionId))).toMatchObject([
      { sessionId: "a", fate: "unreachable" },
      { sessionId: "b", fate: "retained", linesSurviving: 6, commitsChecked: 3 },
    ]);
    expect(held).toEqual([]);
  });

  it.each([1, 2])("a stop after question %i ends it, and the record waits", async (nth) => {
    const stop = new AbortController();
    watch.onGit = ([command]) => {
      if (LOOKS.includes(command!) && ++looks === nth) stop.abort();
    };
    const before = recordOf("a");
    expect(await sweep(stop.signal)).toEqual([]);
    expect(looks).toBe(nth);
    expect(recordOf("a")).toBe(before);
  });
});
