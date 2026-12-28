/**
 * attribution-durability.test.ts: a session keeps the credit for its commits when the
 * daemon dies or the disk takes no more, whatever the sweep was writing at that moment.
 *
 * The sweep reads each landed commit once. Then its cursor moves on, and what the commit
 * earned goes to the survival record of the session whose work is in it. If only the
 * cursor reaches the disk, that credit is gone for good. If only the credit does, the
 * commit is read again, and by then its history or the event log may say something else.
 *
 * So these tests let every change to the disk fail in turn, against real repositories.
 */
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import type { AgentId, SessionEvent } from "@seorak/types";

/** The disk as the sweep sees it. */
const disk = vi.hoisted(() => ({
  /** Every change asked of it since `watch` was set, in order. */
  changes: [] as string[],
  watch: false,
  /** What change number `index` fails with, if it does. */
  failure: (_index: number): string | undefined => undefined,
  /** The files that a power cut empties: no flush has taken their content to the disk. */
  unflushed: new Set<string>(),
  /** The name of a file that is there and cannot be read. */
  unreadable: undefined as string | undefined,
  /** The files that were read since `watch` was set. */
  reads: [] as string[],
  read: (path: unknown): void => {
    if (disk.watch) disk.reads.push(String(path).split("/").at(-1)!);
    if (disk.unreadable === undefined || String(path).split("/").at(-1) !== disk.unreadable) return;
    throw Object.assign(new Error(`EMFILE: too many open files, open '${path}'`), { code: "EMFILE" });
  },
}));

/** The turns the sweep gave the event loop, and what happens at each. */
const turns = vi.hoisted(() => ({ taken: 0, onTurn: (_turn: number): void => {} }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const opened = new Map<number, string>();
  const change = (what: string, path: string, onFailure = (): void => {}): void => {
    if (!disk.watch) return;
    const code = disk.failure(disk.changes.push(`${what} ${path.split("/").at(-1)}`) - 1);
    if (code === undefined) return;
    onFailure();
    throw Object.assign(new Error(`${code}: ${what} '${path}'`), { code });
  };
  return {
    ...fs,
    mkdirSync: (path: string, options: object) => {
      change("mkdir", path);
      return fs.mkdirSync(path, options);
    },
    readFileSync: (path: string, options: object) => {
      disk.read(path);
      return fs.readFileSync(path, options);
    },
    openSync: (path: string, flags: string | number, mode?: number) => {
      if (/[wa+]/.test(String(flags))) change("open", path);
      const descriptor = fs.openSync(path, flags, mode);
      opened.set(descriptor, path);
      return descriptor;
    },
    writeFileSync: (target: string | number, text: string, options?: { flush?: boolean }) => {
      const path = typeof target === "number" ? opened.get(target)! : target;
      // A write that fails for want of space leaves what still found room.
      change("write", path, () => fs.writeFileSync(target, text.slice(0, text.length / 2)));
      fs.writeFileSync(target, text, options as object);
      if (options?.flush !== true) disk.unflushed.add(path);
    },
    fsyncSync: (descriptor: number) => {
      change("flush", opened.get(descriptor)!);
      fs.fsyncSync(descriptor);
      disk.unflushed.delete(opened.get(descriptor)!);
    },
    renameSync: (from: string, to: string) => {
      change("rename", from);
      fs.renameSync(from, to);
      disk.unflushed.delete(to);
      if (disk.unflushed.delete(from)) disk.unflushed.add(to);
    },
    unlinkSync: (path: string) => {
      change("remove", path);
      fs.unlinkSync(path);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      disk.read(args[0]);
      return fs.open(...args);
    },
  };
});

vi.mock("node:timers/promises", async (importOriginal) => {
  const timers = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...timers,
    setImmediate: async () => {
      await timers.setImmediate();
      turns.onTurn((turns.taken += 1));
    },
  };
});

/** What an agent does in a repository right before the sweep asks what landed there. */
const agent = vi.hoisted(() => ({ atWorkIn: (_repo: string): void => {} }));

// Momentum has its own tests, and it costs up to 17 git commands a repository.
vi.mock("../src/git.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/git.ts")>();
  return {
    ...real,
    gitContext: () => "clean",
    buildGitMomentum: () => undefined,
    listWorktrees: (...args: Parameters<typeof real.listWorktrees>) => {
      agent.atWorkIn(args[0].split("/").at(-1)!);
      return real.listWorktrees(...args);
    },
  };
});

const { fileIdentityForPath } = await import("../src/file-id.ts");
const { resetLedgerCache, syncLedger } = await import("../src/ledger.ts");
const { commitWatchStatePath, eventsLogPath, resolveEventLogPathContext, survivalPendingDir } =
  await import("../src/paths.ts");
const { registerRepoFromCwd } = await import("../src/registry.ts");
const { RepoSweep } = await import("../src/repo-sweep.ts");

const START = Date.now() - 5 * 60 * 60_000;
/** The instant `minutes` into the history below. */
const at = (minutes: number): string => new Date(START + minutes * 60_000).toISOString();

let root: string;
let sweep: InstanceType<typeof RepoSweep>;
const directory = process.env.SEORAK_DIR;
/** What a commit is called here, by its sha. */
const titles = new Map<string, string>();
/** The newest commit of each repository. */
const tips = new Map<string, string>();

function git(repo: string, args: string[], when = at(0)): string {
  return execFileSync("git", args, {
    cwd: join(root, repo),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
  }).trim();
}

/** Commit what is in the working tree at `minutes`, and remember the commit as `title`. */
function commit(repo: string, title: string, minutes: number, ...options: string[]): void {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", title, ...options], at(minutes));
  titles.set(git(repo, ["rev-parse", "HEAD"]), title);
}

function write(repo: string, file: string, lines: number): void {
  const text = Array.from({ length: lines }, (_, n) => `${file} ${n}\n`).join("");
  writeFileSync(join(root, repo, file), text, { flag: "a" });
}

function appendToLog(...events: SessionEvent[]): void {
  writeFileSync(eventsLogPath(), events.map((event) => `${JSON.stringify(event)}\n`).join(""), {
    flag: "a",
  });
}

const started = (sessionId: string, agent: AgentId): SessionEvent => ({
  kind: "session.start",
  eventId: `start-${sessionId}`,
  sessionId,
  at: at(0),
  agent,
  agentVersion: "1",
  repoId: "0".repeat(64),
  repoLabel: "one",
});

const edited = (sessionId: string, repo: string, file: string, minutes: number): SessionEvent => ({
  kind: "tool.call",
  eventId: `edit-${sessionId}-${file}-${minutes}`,
  sessionId,
  at: at(minutes),
  toolName: "Edit",
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  errored: false,
  ...fileIdentityForPath(join(root, repo, file), false),
});

/** The history as it was in the beginning, and a daemon that has not swept it yet. */
function startOver(): void {
  for (const [repo, tip] of tips) {
    if (git(repo, ["rev-parse", "HEAD"]) !== tip) git(repo, ["reset", "-q", "--hard", tip]);
    // Nor has anybody committed there since.
    cpSync(join(root, `${repo}.logs`), join(root, repo, ".git", "logs"), { recursive: true });
  }
  process.env.SEORAK_DIR = join(root, "state");
  rmSync(join(root, "state"), { recursive: true, force: true });
  cpSync(join(root, "unswept"), join(root, "state"), { recursive: true });
  restartDaemon();
}

/** A new process has nothing of what the old one held in memory. */
function restartDaemon(): void {
  resetLedgerCache();
  // A busy machine can need more than the 5 s that a sweep waits for one repository.
  sweep = new RepoSweep({ readRepoMs: 60_000 });
}

/** Sweep while the disk fails as `failure` says. Returns the changes the sweep asked for. */
async function sweepWhile(failure: (index: number) => string | undefined): Promise<string[]> {
  Object.assign(disk, { changes: [], reads: [], watch: true, failure });
  disk.unflushed.clear();
  try {
    await sweep.tick();
  } finally {
    disk.watch = false;
  }
  return disk.changes;
}

/** What each session is credited with on the disk: the commit, the file and its new lines. */
function credit(): Record<string, string[]> {
  const sessions: Record<string, string[]> = {};
  if (!existsSync(survivalPendingDir())) return sessions;
  for (const name of readdirSync(survivalPendingDir()).filter((each) => each.endsWith(".json"))) {
    const record = JSON.parse(readFileSync(join(survivalPendingDir(), name), "utf8")) as {
      sessionId: string;
      commits: { sha: string; files: { path: string; added: number }[] }[];
    };
    sessions[record.sessionId] = record.commits
      .flatMap(({ sha, files }) =>
        files.map((file) => `${titles.get(sha)}: ${file.path} ${file.added}`),
      )
      .sort();
  }
  return sessions;
}

/** Two sessions of two agents, three commits in two repositories. */
const EARNED = {
  codex: ["first: x.txt 3", "second: y.txt 4", "third: z.txt 5"],
  claude: ["second: x.txt 2"],
};

const ALL_EARNED = Object.values(EARNED).flat().sort();

/** Another commit with the same work and the same author date takes the place of `second`. */
function amendSecond(): void {
  commit("one", "second", 50, "--amend");
  expect(git("one", ["rev-parse", "HEAD"])).not.toBe(tips.get("one"));
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-durability-"));
  process.env.SEORAK_DIR = join(root, "unswept");
  mkdirSync(join(root, "unswept"));
  for (const repo of ["one", "two"]) {
    mkdirSync(join(root, repo));
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "t@t.t"]);
    git(repo, ["config", "user.name", "t"]);
    git(repo, ["config", "commit.gpgsign", "false"]);
  }
  write("one", "x.txt", 3);
  commit("one", "first", 10);
  write("one", "x.txt", 2);
  write("one", "y.txt", 4);
  commit("one", "second", 20);
  write("two", "z.txt", 5);
  commit("two", "third", 30);
  for (const repo of ["one", "two"]) {
    registerRepoFromCwd(join(root, repo), at(0));
    tips.set(repo, git(repo, ["rev-parse", "HEAD"]));
    cpSync(join(root, repo, ".git", "logs"), join(root, `${repo}.logs`), { recursive: true });
  }
  appendToLog(
    started("codex", "codex"),
    started("claude", "claude-code"),
    edited("codex", "one", "x.txt", 5),
    edited("claude", "one", "x.txt", 15),
    edited("codex", "one", "y.txt", 16),
    edited("codex", "two", "z.txt", 25),
  );
});

afterAll(() => {
  process.env.SEORAK_DIR = directory;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  disk.unreadable = undefined;
  turns.onTurn = () => {};
  agent.atWorkIn = () => {};
});

/** The ways in which it can go wrong at change number `k`, and what comes after. */
const TROUBLE = {
  "the daemon is killed": {
    failure: (k: number) => (index: number) => (index >= k ? "EIO" : undefined),
    recover: () => restartDaemon(),
  },
  "the power is cut": {
    failure: (k: number) => (index: number) => (index >= k ? "EIO" : undefined),
    recover: () => {
      for (const path of disk.unflushed) truncateSync(path);
      restartDaemon();
    },
  },
  "the disk is full": {
    failure: (k: number) => (index: number) =>
      index >= k && /^(mkdir|open|write)/.test(disk.changes[index]!) ? "ENOSPC" : undefined,
    recover: () => {},
  },
  "the disk fails once": {
    failure: (k: number) => (index: number) => (index === k ? "EIO" : undefined),
    recover: () => {},
  },
};

describe.each(Object.entries(TROUBLE))("when %s", (_name, { failure, recover }) => {
  /** Let it go wrong at each change of a sweep in turn and once after the last, and look at
   *  the credit after the next sweep. */
  async function atEveryChange(
    meanwhile: () => void,
    check: (where: string) => void,
  ): Promise<void> {
    startOver();
    const { length } = await sweepWhile(() => undefined);
    for (let k = 0; k <= length; k += 1) {
      startOver();
      const changes = await sweepWhile(failure(k));
      recover();
      meanwhile();
      await sweep.tick();
      check(`at change ${k}, ${changes[k] ?? "after the last"}`);
    }
    expect(length).toBeGreaterThan(5);
  }

  it("credits every session with all of its commits after the next sweep", async () => {
    await atEveryChange(
      () => {},
      (where) => expect(credit(), where).toEqual(EARNED),
    );
  });

  it("counts work once when its commit is amended before the next sweep", async () => {
    await atEveryChange(
      amendSecond,
      (where) => expect(credit(), where).toEqual(EARNED),
    );
  });

  it("counts work once when an edit is heard of only before the next sweep", async () => {
    await atEveryChange(
      () => appendToLog(started("codex-2", "codex"), edited("codex-2", "one", "y.txt", 17)),
      (where) => expect(Object.values(credit()).flat().sort(), where).toEqual(ALL_EARNED),
    );
  });
});

describe("when a file cannot be written for a while", () => {
  const owed = (): unknown[] => JSON.parse(readFileSync(commitWatchStatePath(), "utf8")).owed;

  /** The branch in the record of codex, and its commits in the order they are in there. */
  function recordOfCodex(): (string | undefined)[] {
    const record = JSON.parse(readFileSync(join(survivalPendingDir(), "codex.json"), "utf8")) as {
      branch: string;
      commits: { sha: string }[];
    };
    return [record.branch, ...record.commits.map(({ sha }) => titles.get(sha))];
  }

  /** Put a folder where the sweep wants to write `file`. Returns how to take it away. */
  function block(file: string): () => void {
    const path = join(root, "state", file);
    mkdirSync(path, { recursive: true });
    return () => rmdirSync(path);
  }

  it("credits the other sessions, and the one with that record as soon as it can", async () => {
    startOver();
    const unblock = block("survival/codex.json.tmp");
    await sweep.tick();
    await sweep.tick();
    expect(credit()).toEqual({ claude: EARNED.claude });
    unblock();
    await sweep.tick();
    expect(credit()).toEqual(EARNED);
  });

  it("adds what the session earns meanwhile to what it is owed", async () => {
    startOver();
    const unblock = block("survival/codex.json.tmp");
    await sweep.tick();
    git("one", ["checkout", "-q", "-B", "newer"]);
    onTestFinished(() => {
      git("one", ["checkout", "-q", "main"]);
      git("one", ["branch", "-q", "-D", "newer"]);
    });
    write("one", "y.txt", 6);
    commit("one", "fourth", 40);
    appendToLog(edited("codex", "one", "y.txt", 35));
    await sweep.tick();
    expect(owed()).toHaveLength(1);

    unblock();
    await sweep.tick();
    expect(recordOfCodex()).toEqual(["newer", "first", "second", "third", "fourth"]);
  });

  it("keeps the order in which the work landed when only one write fails", async () => {
    startOver();
    let failures = 0;
    await sweepWhile((index) =>
      disk.changes[index] === "write codex.json.tmp" && ++failures === 1 ? "EIO" : undefined,
    );
    expect(failures).toBeGreaterThan(0);
    await sweep.tick();
    expect(recordOfCodex()).toEqual(["main", "first", "second", "third"]);
  });

  it("stops trying when that record would have expired", async () => {
    startOver();
    block("survival/codex.json.tmp");
    await sweep.tick();
    expect(owed()).toHaveLength(1);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 92 * 24 * 60 * 60_000);
    await sweep.tick();
    expect(owed()).toEqual([]);
  });

  it("goes on when an entry of what is owed is no record", async () => {
    startOver();
    const damaged = [null, 7, {}, { version: 9, sessionId: "codex", commits: [] }];
    writeFileSync(
      commitWatchStatePath(),
      JSON.stringify({ version: 1, repos: {}, owed: damaged }),
    );
    await sweep.tick();
    expect(credit()).toEqual(EARNED);
    expect(owed()).toEqual([]);
  });

  it("credits nobody before the cursor is on the disk", async () => {
    startOver();
    const unblock = block("commit-watch.json.tmp");
    await sweep.tick();
    amendSecond();
    unblock();
    await sweep.tick();
    expect(credit()).toEqual(EARNED);
  });
});

describe("when a file cannot be read during a sweep", () => {
  it("does not begin again from nothing for want of the cursor", async () => {
    startOver();
    await sweep.tick();
    amendSecond();
    utimesSync(commitWatchStatePath(), 1, 1); // so that it is read at all
    disk.unreadable = "commit-watch.json";
    await sweep.tick();
    disk.unreadable = undefined;
    await sweep.tick();
    expect(credit()).toEqual(EARNED);
  });

  it("does not pass a commit without the edits that led to it", async () => {
    startOver();
    disk.unreadable = "events.jsonl";
    await sweep.tick();
    disk.unreadable = undefined;
    await sweep.tick();
    expect(credit()).toEqual(EARNED);
  });

  it("does not give up the edits of an event log that has been rolled over since", async () => {
    startOver();
    await syncLedger(Date.now());
    rmSync(eventsLogPath());
    writeFileSync(resolveEventLogPathContext().generation, "1");
    appendToLog(started("later", "codex"));
    restartDaemon();
    disk.unreadable = "ledger.json";
    await sweep.tick();
    disk.unreadable = undefined;
    await sweep.tick();
    expect(credit()).toEqual(EARNED);
  });

  it("adds to a session's record rather than put a new one in its place", async () => {
    startOver();
    await sweep.tick();
    write("one", "y.txt", 6);
    commit("one", "fourth", 40);
    appendToLog(edited("codex", "one", "y.txt", 35));
    disk.unreadable = "codex.json";
    await sweep.tick();
    disk.unreadable = undefined;
    await sweep.tick();
    expect(credit()).toEqual({ ...EARNED, codex: [...EARNED.codex, "fourth: y.txt 6"].sort() });
  });
});

describe("the state of the commits in a sweep that finds nothing new", () => {
  const STATE = "commit-watch.json";
  const touching = (name: string, all: string[]): string[] => all.filter((each) => each.includes(name));

  it.each(["committed", "changed"])("is neither read nor written, with all files %s", async (how) => {
    startOver();
    if (how === "changed") {
      onTestFinished(() => void git("one", ["checkout", "-q", "--", "y.txt"]));
      write("one", "y.txt", 6);
      appendToLog(edited("codex", "one", "y.txt", 35));
    }
    await sweep.tick();
    const before = readFileSync(commitWatchStatePath(), "utf8");
    for (const _ of [1, 2]) {
      expect(touching(STATE, await sweepWhile(() => undefined))).toEqual([]);
      expect(touching(STATE, disk.reads)).toEqual([]);
    }
    expect(readFileSync(commitWatchStatePath(), "utf8")).toBe(before);
  });

  it("is written when a commit landed, and not read again", async () => {
    startOver();
    await sweep.tick();
    write("one", "y.txt", 6);
    commit("one", "fourth", 40);
    appendToLog(edited("codex", "one", "y.txt", 35));
    expect(await sweepWhile(() => undefined)).toContain(`rename ${STATE}.tmp`);
    expect(touching(STATE, disk.reads)).toEqual([]);
    expect(credit()).toEqual({ ...EARNED, codex: [...EARNED.codex, "fourth: y.txt 6"].sort() });
    restartDaemon();
    await sweep.tick();
    expect(credit()).toEqual({ ...EARNED, codex: [...EARNED.codex, "fourth: y.txt 6"].sort() });
  });

  it.each(["taken away", "replaced", "changed in place", "made a folder"])(
    "is read again after the file was %s",
    async (how) => {
      startOver();
      await sweep.tick();
      const path = commitWatchStatePath();
      const text = readFileSync(path, "utf8").replace('"version":1', '"version":1,"by":"other"');
      if (how !== "changed in place") rmSync(path);
      if (how === "made a folder") mkdirSync(path);
      if (how === "replaced" || how === "changed in place") writeFileSync(path, text);
      await sweepWhile(() => undefined);
      expect(touching(STATE, disk.reads)).not.toEqual([]);
      expect(credit()).toEqual(EARNED);
      if (how === "made a folder") return;
      expect(touching(STATE, disk.changes).length > 0).toBe(how === "taken away");
    },
  );
});

describe("when an agent commits while a sweep is at work", () => {
  it("credits the commit with the edit that led to it", async () => {
    startOver();
    agent.atWorkIn = (repo) => {
      agent.atWorkIn = () => {};
      appendToLog(edited("claude", repo, "w.txt", 35));
      write(repo, "w.txt", 7);
      commit(repo, "meanwhile", 40);
    };
    await sweep.tick();
    expect(credit()).toEqual({ ...EARNED, claude: ["meanwhile: w.txt 7", ...EARNED.claude] });
  });

  it.each([
    ["the clock goes on", 100, 102],
    ["the clock is set back", 103, 95],
  ])("counts that edit once, and what a person commits next for nobody, when %s", async (_name, begun, then) => {
    startOver();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(at(begun)) });
    agent.atWorkIn = (repo) => {
      if (repo !== "two") return;
      agent.atWorkIn = () => {};
      vi.setSystemTime(Date.parse(at(then)));
      appendToLog(edited("codex", "two", "z.txt", 101));
      write("two", "z.txt", 1);
      commit("two", "fourth", 102);
    };
    await sweep.tick();

    vi.setSystemTime(Date.parse(at(110)));
    write("two", "z.txt", 7);
    commit("two", "by hand", 105);
    await sweep.tick();
    expect(credit().codex).toEqual(["first: x.txt 3", "fourth: z.txt 1", "second: y.txt 4", "third: z.txt 5"]);
  });
});

describe("when the daemon is told to stop during a sweep", () => {
  it("credits every session once after the next sweep, whatever turn it stopped at", async () => {
    startOver();
    turns.taken = 0;
    await sweep.tick();
    const { taken } = turns;
    for (let turn = 1; turn <= taken; turn += 1) {
      startOver();
      const stop = new AbortController();
      turns.taken = 0;
      turns.onTurn = (now) => {
        if (now === turn) stop.abort();
      };
      await sweep.tick({ signal: stop.signal });
      // Up to the one write it has done nothing, and after it there is little left to do.
      const saved = existsSync(commitWatchStatePath());
      expect(turns.taken, "it stops there").toBe(saved ? taken : turn);
      expect(credit()).toEqual(saved ? EARNED : {});
      restartDaemon();
      amendSecond();
      await sweep.tick();
      expect(credit(), `stopped at turn ${turn}`).toEqual(EARNED);
    }
    expect(taken).toBeGreaterThan(5);
  });
});
