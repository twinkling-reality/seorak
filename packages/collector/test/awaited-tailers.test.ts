/**
 * awaited-tailers.test.ts: a passive tailer asks git about the folder of a conversation when it
 * begins and when its end is inferred. The daemon answers everybody else meanwhile, and what
 * they change in that time is not undone. Told once and run on all three agents.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionEvent, SessionStartEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { PASSIVE_CONVERSATIONS, type PassiveConversation } from "./support/passive-conversations.ts";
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

const { captureSettingsPath, repoIdentityLedgerPath } = await import("../src/paths.ts");
const { forgetRepo, loadRegistry, registerRepoFromCwd } = await import("../src/registry.ts");

const AGENTS = Object.keys(PASSIVE_CONVERSATIONS) as (keyof typeof PASSIVE_CONVERSATIONS)[];
const EARLIER = "2026-12-01T08:30:00.000Z";
const BEGUN = "2026-12-01T09:00:00.000Z";
const FIRST_POLL = "2026-12-01T09:00:10.000Z";
const END_POLL = "2026-12-01T09:31:00.000Z";
const LATER = "2026-12-01T09:45:00.000Z";
const saved = { ...process.env };
let sandbox: string;
let repo: string;

function gitAt(at: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: repo, stdio: "ignore", env: { ...process.env, GIT_COMMITTER_DATE: at } });
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "seorak-awaited-tail-")));
  process.env.GIT_COMMITTER_DATE = "2026-12-01T08:00:00Z";
  repo = makeRepo(sandbox, "repo");
  delete process.env.GIT_COMMITTER_DATE;
  process.env.SEORAK_MOMENTUM = "1";
});

afterEach(() => {
  restoreGit();
  for (const name of ["SEORAK_DIR", "SEORAK_CODEX_DIR", "SEORAK_MOMENTUM"]) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(sandbox, { recursive: true, force: true });
});

const realNow = performance.now.bind(performance);
let passedMs = 0;
let clock: MockInstance<() => number>;
beforeEach(() => {
  clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + passedMs);
});

/** A conversation with one prompt and two edits, whose files are its own, under one salt. */
function begin(agent: (typeof AGENTS)[number], name = "only", folder = repo) {
  const files = join(sandbox, name);
  const stateDir = join(files, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "repo-salt"), "5".repeat(64));
  process.env.SEORAK_DIR = stateDir;
  const talk = PASSIVE_CONVERSATIONS[agent](files, stateDir, folder);
  const { poll } = talk;
  talk.poll = (...args) => {
    passedMs += 30_000; // the daemon polls each half minute
    return poll(...args);
  };
  talk.prompt(BEGUN);
  talk.work("2026-12-01T09:00:02.000Z", "edits");
  held.commands = [];
  const log = join(stateDir, "events.jsonl");
  const stored = (): SessionEvent[] =>
    (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).map((line) => {
      // How busy the machine is can change between two conversations.
      const { startedIntoFullMachine: _, ...event } = JSON.parse(line) as SessionStartEvent;
      return event as SessionEvent;
    });
  return { talk, stored };
}

/** What the conversation comes to when nothing disturbs it, with a commit before its end. */
async function undisturbed(agent: (typeof AGENTS)[number], folder = repo): Promise<SessionEvent[]> {
  const { talk, stored } = begin(agent, "undisturbed", folder);
  await talk.poll(FIRST_POLL);
  await talk.poll(END_POLL);
  return stored();
}

const kinds = (events: SessionEvent[]): string[] => events.map((event) => event.kind);

/** What git is asked for first, for the state of the folder, and last. */
const FIRST = "--show-toplevel";
const STATE = "symbolic-ref -q HEAD";

/** A package in a linked worktree of the repository, which by its path alone is another one. */
function packageInWorktree(): string {
  const folder = join(sandbox, "linked", "packages", "web");
  gitAt(BEGUN, "worktree", "add", "-q", join(sandbox, "linked"));
  mkdirSync(folder, { recursive: true });
  return folder;
}

/** From now on git ends without an answer when it is asked for `command`. */
const silenceGit = (command: string): void =>
  standInForGit(sandbox, `case "$*" in *"${command}"*) kill -KILL $$;; esac\nreal_git "$@"`);

describe.each(AGENTS)("%s asks a git that is silent", (agent) => {
  it.each([FIRST, "config --get remote.origin.url", "rev-list --max-parents=0"])(
    "again in the next poll, for the repository of a start (%s)",
    async (command) => {
      const folder = packageInWorktree();
      const expected = await undisturbed(agent, folder);
      const { talk, stored } = begin(agent, "only", folder);
      silenceGit(command);
      await talk.poll(FIRST_POLL);
      expect(stored()).toEqual([]);
      expect(existsSync(repoIdentityLedgerPath())).toBe(false);
      restoreGit();
      await talk.poll(FIRST_POLL);
      await talk.poll(END_POLL);
      expect(stored()).toEqual(expected);
    },
  );

  it.each([FIRST, STATE, "ls-files"])("again in the next poll, at an end (%s)", async (command) => {
    const folder = packageInWorktree();
    const expected = await undisturbed(agent, folder);
    const { talk, stored } = begin(agent, "only", folder);
    await talk.poll(FIRST_POLL);
    const before = stored();
    silenceGit(command);
    await talk.poll(END_POLL);
    expect(stored()).toEqual(before);
    restoreGit();
    await talk.poll(END_POLL);
    expect(stored()).toEqual(expected);
  });

  it("three times for one start and for one end, and then goes on without it", async () => {
    const { talk, stored } = begin(agent, "only", packageInWorktree());
    silenceGit("");
    const waited = async (at: string, kind: string): Promise<number> => {
      for (let polls = 0; polls < 10; polls++) {
        await talk.poll(at);
        if (kinds(stored()).includes(kind)) return polls;
      }
      return Infinity;
    };
    expect(await waited(FIRST_POLL, "session.start")).toBe(3);
    expect(await waited(END_POLL, "session.integrity")).toBe(3);
  });

  it.each([STATE, "--git-dir --git-common-dir", "config --list", "--git-common-dir --git-dir"])("again in the next poll, for the state at a start (%s)", async (command) => {
    const expected = await undisturbed(agent);
    const { talk, stored } = begin(agent);
    silenceGit(command);
    let isHeldUp = false;
    await talk.poll(FIRST_POLL, undefined, () => (isHeldUp = true));
    expect(stored()).toEqual([]);
    expect(isHeldUp).toBe(true);
    restoreGit();
    await talk.poll(FIRST_POLL);
    await talk.poll(END_POLL);
    expect(stored()).toEqual(expected);
  });

  it("not at a start when it is only silent about changed files", async () => {
    const { talk, stored } = begin(agent);
    silenceGit(" status ");
    await talk.poll(FIRST_POLL);
    expect(kinds(stored())).toContain("session.start");
  });

  it("and counts a wait once in half a minute, however often it is polled", async () => {
    const { talk, stored } = begin(agent);
    silenceGit("");
    for (let polls = 0; polls < 10; polls++) {
      passedMs -= 29_000;
      await talk.poll(FIRST_POLL);
    }
    expect(stored()).toEqual([]);
  });

  it("three times again for a later end", async () => {
    const { talk, stored } = begin(agent);
    await talk.poll(FIRST_POLL);
    silenceGit(STATE);
    for (let polls = 0; polls < 3; polls++) await talk.poll(END_POLL);
    talk.work("2026-12-01T09:40:00.000Z", "edits");
    await talk.poll("2026-12-01T09:40:10.000Z");
    for (let polls = 0; polls < 3; polls++) {
      await talk.poll("2026-12-01T10:20:00.000Z");
      expect(kinds(stored())).not.toContain("session.integrity");
    }
    restoreGit();
    await talk.poll("2026-12-01T10:20:00.000Z");
    expect(kinds(stored())).toEqual(expect.arrayContaining(["session.delta", "session.integrity"]));
  });

  it("not again at an end when all the time there is was used", async () => {
    const { talk, stored } = begin(agent);
    await talk.poll(FIRST_POLL);
    silenceGit(" status ");
    let looks = 0;
    clock.mockImplementation(() => realNow() + passedMs + 31_000 * looks++);
    await talk.poll(END_POLL);
    expect(kinds(stored())).toContain("session.integrity");
  });

  it("not at all when it is only slow to read the files at an end", async () => {
    const folder = packageInWorktree();
    const expected = await undisturbed(agent, folder);
    const { talk, stored } = begin(agent, "only", folder);
    await talk.poll(FIRST_POLL);
    standInForGit(sandbox, `case "$*" in *" status "*|*" diff "*|*ls-files*) sleep 2.2;; esac\nreal_git "$@"`);
    await talk.poll(END_POLL);
    expect(stored()).toEqual(expected);
  });

  it("not again when its folder is gone", async () => {
    const { talk, stored } = begin(agent, "only", join(sandbox, "gone"));
    await talk.poll(FIRST_POLL);
    await talk.poll(END_POLL);
    expect(kinds(stored())).toEqual(expect.arrayContaining(["session.start", "session.integrity"]));
  });
});

describe.each(AGENTS)("the receipt of a session of %s goes to the repository of its start", (agent) => {
  it.each([
    ["its worktree is gone", () => rmSync(join(sandbox, "linked"), { recursive: true })],
    ["git is silent for good", () => silenceGit("")],
  ])("when %s at its end", async (_name, act) => {
    const { talk, stored } = begin(agent, "only", packageInWorktree());
    await talk.poll(FIRST_POLL);
    const start = stored().find((event) => event.kind === "session.start") as SessionStartEvent;
    act();
    for (let polls = 0; polls < 4; polls++) await talk.poll(END_POLL);
    expect(stored().filter((event) => event.kind === "session.integrity")).toMatchObject([
      { repoId: start.repoId, repoLabel: start.repoLabel },
    ]);
    expect(kinds(stored())).not.toContain("session.delta");
  });

  it("once the history can be read, and it waits until then", async () => {
    const { talk, stored } = begin(agent);
    await talk.poll(FIRST_POLL);
    const before = stored();
    const history = join(process.env.SEORAK_DIR!, "history.sqlite");
    renameSync(history, `${history}.away`);
    mkdirSync(history);
    await talk.poll(END_POLL);
    expect(stored()).toEqual(before);
    rmSync(history, { recursive: true });
    renameSync(`${history}.away`, history);
    await talk.poll(END_POLL);
    expect(kinds(stored())).toEqual(expect.arrayContaining(["session.delta", "session.integrity"]));
  });
});

describe.each(AGENTS)("%s asks git", (agent) => {
  it("without the thread of the daemon, when a conversation begins and when it ends", async () => {
    const { talk, stored } = begin(agent);
    await talk.poll(FIRST_POLL);
    gitAt("2026-12-01T09:10:00Z", "commit", "-q", "--allow-empty", "-m", "work");
    await talk.poll(END_POLL);
    expect(kinds(stored())).toEqual(expect.arrayContaining(["session.start", "session.delta", "session.integrity"]));
    expect(stored().find((event) => event.kind === "session.delta")).toMatchObject({ commitsLanded: 1, startGitContext: "no-remote" });
    expect(new Set(stored().flatMap((event) => ("repoId" in event ? [event.repoId] : []))).size).toBe(1);
    expect(held.commands).toEqual([]);
  });

  it("for no command twice in a start", async () => {
    const { talk } = begin(agent);
    const log = join(sandbox, "git.log");
    standInForGit(sandbox, `echo "$*" >> '${log}'\nreal_git "$@"`);
    await talk.poll(FIRST_POLL);
    const commands = readFileSync(log, "utf8").trim().split("\n");
    expect(new Set(commands).size).toBe(commands.length);
    expect(commands.length).toBeLessThanOrEqual(12);
  });

  it.each([["for the repository", FIRST], ["for its state", STATE]])(
    "again in the next poll when the daemon was stopped while it was asked %s of a start",
    async (_name, command) => {
      const expected = await undisturbed(agent);
      const { talk, stored } = begin(agent);
      await duringGit(sandbox, command, (stop) => stop.abort(), (signal) => talk.poll(FIRST_POLL, signal));
      expect(stored()).toEqual([]);
      if (command === FIRST) expect(existsSync(repoIdentityLedgerPath())).toBe(false);
      restoreGit();
      await talk.poll(FIRST_POLL);
      await talk.poll(END_POLL);
      expect(stored()).toEqual(expected);
    },
  );

  it.each([["for the repository", FIRST], ["for its state", STATE]])(
    "again in the next poll when the daemon was stopped while it was asked %s at an end",
    async (_name, command) => {
      const expected = await undisturbed(agent);
      const { talk, stored } = begin(agent);
      await talk.poll(FIRST_POLL);
      const before = stored();
      await duringGit(sandbox, command, (stop) => stop.abort(), (signal) => talk.poll(END_POLL, signal));
      expect(stored()).toEqual(before);
      restoreGit();
      await talk.poll(END_POLL);
      expect(stored()).toEqual(expected);
    },
  );

  it("and leaves the repository to the session that registers it meanwhile", async () => {
    const { talk } = begin(agent);
    const other = join(sandbox, "other");
    gitAt(BEGUN, "worktree", "add", "-q", other);
    await duringGit(sandbox, FIRST, () => registerRepoFromCwd(other, LATER), (signal) => talk.poll(FIRST_POLL, signal));
    expect(Object.values(loadRegistry())).toMatchObject([{ toplevel: other, lastSeenAt: LATER }]);
  });

  it.each([
    ["forgets it, because its other folder is gone", (): void => {
      for (const [repoId, entry] of Object.entries(loadRegistry())) forgetRepo(repoId, entry);
    }],
    ["finds a folder of it that nobody has worked in since", () => registerRepoFromCwd(join(sandbox, "other"), EARLIER)],
  ])("and registers the repository also when the sweep %s meanwhile", async (_name, sweep) => {
    const { talk } = begin(agent);
    for (const name of ["other", "third"]) gitAt(BEGUN, "worktree", "add", "-q", join(sandbox, name));
    registerRepoFromCwd(join(sandbox, "third"), EARLIER);
    await duringGit(sandbox, FIRST, sweep, (signal) => talk.poll(FIRST_POLL, signal));
    expect(Object.values(loadRegistry())).toMatchObject([{ toplevel: repo, lastSeenAt: BEGUN }]);
  });

  it("and keeps nothing of the state when that is switched off meanwhile", async () => {
    const { talk, stored } = begin(agent);
    const off = (): void => void (process.env.SEORAK_MOMENTUM = "0");
    await duringGit(sandbox, STATE, off, (signal) => talk.poll(FIRST_POLL, signal));
    expect(kinds(stored())).toContain("session.start");
    expect(talk.saved()).not.toHaveProperty("startGitContext");

    process.env.SEORAK_MOMENTUM = "1";
    await duringGit(sandbox, STATE, off, (signal) => talk.poll(END_POLL, signal));
    expect(kinds(stored())).toContain("session.integrity");
    expect(kinds(stored())).not.toContain("session.delta");
  });

  it("and leaves out the name on GitHub, and the state, when both are switched off meanwhile", async () => {
    gitAt(BEGUN, "remote", "add", "origin", "https://github.com/acme/widgets.git");
    const { talk, stored } = begin(agent);
    const allow = (githubRepository: boolean): void =>
      writeFileSync(captureSettingsPath(), JSON.stringify({ githubRepository }));
    allow(true);
    const nothing = (): void => {
      allow(false);
      process.env.SEORAK_MOMENTUM = "0";
    };
    // The first time it is asked for the id of the repository.
    await duringGit(sandbox, "config --get remote.origin.url", nothing, (signal) => talk.poll(FIRST_POLL, signal), 2);
    expect(stored().find((event) => event.kind === "session.start")).not.toHaveProperty("githubRepository");
    expect(talk.saved()).not.toHaveProperty("startGitContext");
    process.env.SEORAK_MOMENTUM = "1";
    const named = begin(agent, "named");
    allow(true);
    await named.talk.poll(FIRST_POLL);
    expect(named.stored().find((event) => event.kind === "session.start")).toMatchObject({ githubRepository: "acme/widgets" });
  });

  it("while the conversation goes on, whose new rows are read once in the next poll", async () => {
    const { talk, stored }: { talk: PassiveConversation; stored: () => SessionEvent[] } = begin(agent);
    const write = (): void => talk.work("2026-12-01T09:00:09.000Z", "edits");
    await duringGit(sandbox, FIRST, write, (signal) => talk.poll(FIRST_POLL, signal));
    await talk.poll("2026-12-01T09:00:40.000Z");
    await talk.poll("2026-12-01T09:01:10.000Z");
    expect(kinds(stored()).filter((kind) => kind === "tool.call")).toHaveLength(4);
    expect(kinds(stored()).filter((kind) => kind === "session.start")).toHaveLength(1);
  });
});

it.each(["repo", "other"])("opencode goes on with the other sessions when git is silent in %s", async (silent) => {
  const other = makeRepo(sandbox, "other");
  const { talk, stored } = begin("opencode");
  await talk.poll(FIRST_POLL);
  await talk.poll(END_POLL);
  const known = stored().length;
  const database = new DatabaseSync(talk.path);
  for (const [id, folder] of [["ses_one", repo], ["ses_two", other]] as const) {
    database.exec(`
      INSERT INTO session_v2 SELECT '${id}', '${folder}', version, NULL, NULL, time_created, time_updated, time_idle, NULL FROM session_v2 LIMIT 1;
      INSERT INTO session_message SELECT '${id}', seq, type, data, time_created FROM session_message WHERE session_id NOT LIKE 'ses_%';
    `);
  }
  database.close();
  const folder = join(sandbox, silent);
  standInForGit(sandbox, `case "$PWD" in "${folder}") kill -KILL $$;; esac\nreal_git "$@"`);
  const begun = async (): Promise<string[]> => {
    await talk.poll(FIRST_POLL);
    return stored().slice(known).filter((event) => event.kind === "session.start").map((event) => event.sessionId);
  };
  expect(await begun()).toEqual([silent === "repo" ? "ses_two" : "ses_one"]);
});
