/**
 * credit-truth.test.ts: random histories in which every line names who wrote it, swept like
 * any repository. At the end the survival records are held against the lines in the commits.
 *
 * A seed always tells the same history. To look for more, play others.
 */
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileIdentityForPath } from "../src/file-id.ts";
import { resetLedgerCache } from "../src/ledger.ts";
import { eventsLogPath, survivalPendingDir } from "../src/paths.ts";
import { registerRepoFromCwd } from "../src/registry.ts";
import { RepoSweep } from "../src/repo-sweep.ts";
import type { AttributionPending } from "../src/survival.ts";

const MINUTE = 60_000;
const STEPS = 45;
const FILES = ["a.txt", "b.txt", "c.txt"];

type Step = "edit" | "commit" | "hand" | "amend" | "branch" | "merge" | "rebase" | "pull" | "sweep";
const deck = (counts: Partial<Record<Step, number>>): Step[] =>
  Object.entries(counts).flatMap(([step, count]) => Array<Step>(count).fill(step as Step));

const HISTORIES = {
  "one folder": deck({ edit: 6, commit: 4, hand: 1, amend: 2, branch: 1, merge: 1, rebase: 1, sweep: 3 }),
  "three worktrees": deck({ edit: 8, commit: 5, hand: 2, amend: 1, merge: 2, rebase: 1, sweep: 3 }),
  "three clones": deck({ edit: 8, commit: 5, hand: 2, amend: 1, pull: 3, sweep: 3 }),
};

let root: string;
const directory = process.env.SEORAK_DIR;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-truth-")));
  process.env.SEORAK_DIR = join(root, "state");
  mkdirSync(join(root, "state"));
  resetLedgerCache();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.SEORAK_DIR = directory;
  rmSync(root, { recursive: true, force: true });
});

/** The same numbers for the same seed (mulberry32). */
function dice(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

/** Play one history. Returns the credit that no line explains, and the lines without credit. */
async function play(kind: keyof typeof HISTORIES, seed: number) {
  const roll = dice(seed);
  const pick = <T>(list: readonly T[]): T => list[roll(list.length)]!;
  let now = Math.floor(Date.now() / 1000) * 1000 - 24 * 60 * MINUTE;
  let serial = 0;
  const git = (cwd: string, ...args: string[]): string | null => {
    const at = new Date(now).toISOString();
    const own = ["rebase", "pull"].includes(args[0]!) || args.includes("--amend");
    try {
      return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          ...process.env,
          GIT_COMMITTER_DATE: at,
          GIT_EDITOR: "true",
          ...(own ? {} : { GIT_AUTHOR_DATE: at }),
        },
      }).trim();
    } catch {
      return null;
    }
  };

  const main = join(root, "main");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.email", "t@t.t");
  git(main, "config", "user.name", "t");
  for (const file of FILES) writeFileSync(join(main, file), "base\n".repeat(30));
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "base");
  // The first commit is what a repository is known by, so nothing below may amend it.
  git(main, "commit", "-q", "--allow-empty", "-m", "start");
  const folders = [main];
  for (const n of kind === "one folder" ? [] : [1, 2]) {
    const folder = join(root, `other${n}`);
    if (kind === "three clones") git(root, "clone", "-q", main, folder);
    else git(main, "worktree", "add", "-q", "-b", `other${n}`, folder);
    git(folder, "config", "user.email", "t@t.t");
    git(folder, "config", "user.name", "t");
    folders.push(folder);
  }
  const log = (event: object): void =>
    appendFileSync(
      eventsLogPath(),
      `${JSON.stringify({ eventId: `e${serial++}`, at: new Date(now).toISOString(), ...event })}\n`,
    );
  // Two sessions of different agents in each folder.
  const sessions = folders.map((folder, n) =>
    ["claude-code", "codex"].map((agent, k) => {
      const sessionId = `s${n}${k}`;
      registerRepoFromCwd(folder, new Date(now).toISOString());
      log({ kind: "session.start", sessionId, agent, agentVersion: "1", repoId: "0".repeat(64), repoLabel: "main" });
      return sessionId;
    }),
  );

  const write = (folder: string, who: string): string => {
    const path = join(folder, pick(FILES));
    const lines = readFileSync(path, "utf8").split("\n");
    lines.splice(roll(lines.length), 0, `${who}:${serial++}`, `${who}:${serial++}`);
    writeFileSync(path, lines.join("\n"));
    return path;
  };
  const commit = (folder: string, ...how: string[]): void => {
    git(folder, "add", "-A");
    git(folder, "commit", "-q", "-m", `at ${serial}`, ...how);
  };
  /** Do what can end in a conflict, and take it back when it does. */
  const attempt = (folder: string, verb: string, ...args: string[]): void => {
    if (git(folder, verb, "-q", "-X", "theirs", ...args) !== null) return;
    for (const each of ["merge", "rebase"]) git(folder, each, "--abort");
    git(folder, "reset", "-q", "--hard");
  };
  const branches = kind === "one folder" ? ["main", "topic"] : ["main", "other1", "other2"];
  // A busy machine can need more than the 5 s that a sweep waits for one repository.
  const sweeper = new RepoSweep({ readRepoMs: 60_000 });

  for (let step = 0; step < STEPS; step++) {
    now += (1 + roll(3)) * MINUTE;
    const n = roll(folders.length);
    const folder = folders[n]!;
    const what = pick(HISTORIES[kind]);
    if (what === "sweep") await sweeper.tick({ budgetMs: 0 });
    else if (what === "hand") write(folder, "hand");
    else if (what === "edit") {
      const sessionId = pick(sessions[n]!);
      const path = write(folder, sessionId);
      log({
        kind: "tool.call",
        sessionId,
        toolName: "Edit",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        errored: false,
        linesAdded: 2,
        linesRemoved: 0,
        ...fileIdentityForPath(path, false),
      });
    } else if (what === "amend") commit(folder, "--amend");
    else {
      commit(folder);
      now += MINUTE;
      if (what === "branch") {
        const branch = pick(branches);
        if (git(folder, "checkout", "-q", branch) === null) git(folder, "checkout", "-q", "-b", branch);
      }
      if (what === "merge") attempt(folder, "merge", "--no-ff", "--no-edit", pick(branches));
      if (what === "rebase") attempt(folder, "rebase", "main");
      if (what === "pull") {
        attempt(folder, "pull", roll(2) ? "--rebase" : "--no-rebase", "--no-edit", pick(folders), "main");
      }
    }
  }
  now += MINUTE;
  for (const folder of folders) commit(folder);
  for (let n = 0; n < 2; n++) await sweeper.tick({ budgetMs: 0 });

  /** Commit and file to who added what there, for each commit that a branch has. */
  const truth = new Map<string, string[]>();
  for (const folder of folders) {
    let sha = "";
    let place = "";
    const shown = git(folder, "log", "--branches", "--no-merges", "-p", "-U0", "--format=commit:%H")!;
    for (const line of shown.split("\n")) {
      if (line.startsWith("commit:")) sha = line.slice(7);
      else if (line.startsWith("+++ b/")) truth.set((place = `${sha} ${line.slice(6)}`), []);
      else if (/^\+(s\d\d|hand):\d+$/.test(line)) truth.get(place)!.push(line.slice(1));
    }
  }
  const credited = new Set<string>();
  const wrong: string[] = [];
  for (const name of existsSync(survivalPendingDir()) ? readdirSync(survivalPendingDir()) : []) {
    const record: AttributionPending = JSON.parse(readFileSync(join(survivalPendingDir(), name), "utf8"));
    for (const { sha, files } of record.commits) {
      for (const { path } of files) {
        const place = `${sha} ${path}`;
        const own = truth.get(place)?.filter((line) => line.startsWith(`${record.sessionId}:`));
        if (!own?.length) wrong.push(`${record.sessionId} in ${place}`);
        for (const line of own ?? []) credited.add(line);
      }
    }
  }
  // A file that two agents edited goes to nobody, and that is right. A line that is in two
  // commits, as after a pull with a rebase, has its credit in one of them.
  const alone = new Set<string>();
  for (const lines of truth.values()) {
    const agents = lines.filter((line) => !line.startsWith("hand:"));
    if (new Set(agents.map((line) => line.slice(0, 3))).size !== 1) continue;
    for (const line of agents) alone.add(line);
  }
  return { wrong, lost: [...alone].filter((line) => !credited.has(line)), checked: alone.size };
}

describe("the credit in the survival records is what the lines say", () => {
  it.each(Object.keys(HISTORIES) as (keyof typeof HISTORIES)[])("in %s", async (kind) => {
    const { wrong, lost, checked } = await play(kind, 1);
    expect({ wrong, lost }).toEqual({ wrong: [], lost: [] });
    expect(checked).toBeGreaterThan(5);
  });
});
