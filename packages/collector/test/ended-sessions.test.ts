/**
 * ended-sessions.test.ts: a repository is credited soon after a session in it ends, against a
 * real history and real temporary repositories.
 */
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { appendEvent } from "../src/append.ts";
import { EndedSessions } from "../src/ended-sessions.ts";
import { fileIdentityForPath } from "../src/file-id.ts";
import { repoIdentity } from "../src/git.ts";
import { eventsLogPath, localHistoryDatabasePath, survivalPendingPath } from "../src/paths.ts";
import { registerRepoFromCwd } from "../src/registry.ts";
import { makeRepo } from "./support/temp-repos.ts";

let root: string;
const directory = process.env.SEORAK_DIR;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-ended-"));
  process.env.SEORAK_DIR = join(root, "state");
});

afterEach(() => {
  if (directory === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = directory;
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

const REPO = "a".repeat(64);
let events = 0;

async function report(sessionId: string, event: Record<string, unknown>): Promise<void> {
  events += 1;
  const envelope = { eventId: `event-${events}`, sessionId, at: new Date().toISOString() };
  await appendEvent({ ...envelope, ...event } as unknown as SessionEvent);
}

const start = (sessionId: string, repoId = REPO): Promise<void> =>
  report(sessionId, {
    kind: "session.start",
    agent: "claude-code",
    agentVersion: "1",
    repoId,
    repoLabel: "atlas",
  });

const turn = (sessionId: string): Promise<void> =>
  report(sessionId, { kind: "session.turn", outcome: "completed" });

const end = (sessionId: string): Promise<void> =>
  report(sessionId, { kind: "session.end", reason: "other" });

/** What every tool call has. */
const CALL = {
  kind: "tool.call",
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  errored: false,
};

describe("the repositories of ended sessions", () => {
  let known: string;
  /** What was credited. A credit takes `takes` ms, or until that is resolved. */
  function watched(takes: number | Promise<void> = 0): {
    ended: EndedSessions;
    credited: (string[] | "all")[];
  } {
    const credited: (string[] | "all")[] = [];
    const ended = new EndedSessions(async (repoIds) => {
      credited.push(repoIds === null ? "all" : [...repoIds]);
      if (repoIds !== null) await (typeof takes === "number" ? delay(takes) : takes);
    }, { settleMs: 5, longestRestMs: 1_000 });
    return { ended, credited };
  }
  const never = new AbortController().signal;

  it("are those of sessions that ended since the last look, each once", async () => {
    const other = "b".repeat(64);
    await start("before");
    await end("before");
    const { ended, credited } = watched();
    await ended.look(never);
    await start("one");
    await start("two");
    await start("three", other);
    await ended.look(never);
    expect(credited).toEqual(["all"]);
    await end("one");
    await end("two");
    await ended.look(never);
    await ended.look(never);
    await end("three");
    await ended.look(never);
    expect(credited).toEqual(["all", [REPO], [other]]);
  });

  it("are found at the end of a turn, after which a session can go on in another folder", async () => {
    const { ended, credited } = watched();
    await ended.look(never);
    await start("one");
    await report("one", { kind: "session.prompt" });
    await ended.look(never);
    expect(credited).toEqual(["all"]);
    await report("one", { kind: "session.turn", outcome: "completed" });
    await ended.look(never);
    expect(credited).toEqual(["all", [REPO]]);
  });

  it("are found by the delta, which a tailed agent has in place of an end and which knows better", async () => {
    const { ended, credited } = watched();
    await ended.look(never);
    await start("one");
    const other = "b".repeat(64);
    await report("one", {
      kind: "session.delta",
      repoId: other,
      repoLabel: "atlas",
      gitContext: "clean",
      startGitContext: "clean",
      headMoved: false,
      filesTouchedUncommitted: 0,
      linesAddedUncommitted: 0,
      linesDeletedUncommitted: 0,
      generatedLinesExcludedUncommitted: 0,
    });
    await ended.look(never);
    expect(credited).toEqual(["all", [other]]);
  });

  it("are found during a turn when a tool was called and a HEAD has moved", async () => {
    const repo = makeRepo(root, "atlas");
    registerRepoFromCwd(repo, new Date().toISOString());
    const { repoId } = repoIdentity(repo)!;
    const git = (...args: string[]): void => void execFileSync("git", args, { cwd: repo });
    const { ended, credited } = watched();
    await start("one", repoId);
    await ended.look(never);
    const call = async (): Promise<number> => {
      const before = credited.length;
      await report("one", { ...CALL, toolName: "Bash" });
      await ended.look(never);
      return credited.length - before;
    };
    expect(await call()).toBe(0);
    git("commit", "-q", "--allow-empty", "-m", "main");
    expect(await call()).toBe(1);
    expect(await call()).toBe(0);
    git("worktree", "add", "-q", "-b", "side", join(root, "side"));
    expect(await call()).toBe(1);
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "side"], { cwd: join(root, "side") });
    expect(await call()).toBe(1);
    expect(credited.at(-1)).toEqual([repoId]);
    git("commit", "-q", "--allow-empty", "-m", "end");
    await end("one");
    await ended.look(never);
    // What was credited at the end is not looked at again.
    expect(await call()).toBe(0);
  });

  it.each([
    ["the next prompt", (): Promise<unknown> => report("one", { kind: "session.prompt" })],
    ["the start of another session", (): Promise<unknown> => start("two", known)],
  ])("are found by %s when somebody has committed since the last turn", async (_what, next) => {
    const repo = makeRepo(root, "atlas");
    registerRepoFromCwd(repo, new Date().toISOString());
    known = repoIdentity(repo)!.repoId;
    const { ended, credited } = watched();
    await start("one", known);
    await ended.look(never);
    await report("one", { kind: "session.turn", outcome: "completed" });
    await ended.look(never);
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "by hand"], { cwd: repo });
    await next();
    await ended.look(never);
    await report("one", { kind: "session.prompt" });
    await ended.look(never);
    expect(credited).toEqual(["all", [known], [known]]);
  });

  it("are looked for again when a session ends while others are credited", async () => {
    let finish = (): void => {};
    const { ended, credited } = watched(new Promise((resolve) => (finish = resolve)));
    await ended.look(never);
    await start("one");
    await end("one");
    const work = ended.look(never);
    while (credited.length < 2) await delay(2);
    await end("one");
    // So nobody has to wait once for each event.
    expect(ended.look(never)).toBe(work);
    finish();
    await work;
    expect(credited).toEqual(["all", [REPO], [REPO]]);
  });

  /** How long after the credit of a turn in `REPO` something else is credited. */
  async function restBefore(takesMs: number, next: () => Promise<void>): Promise<number> {
    const { ended, credited } = watched(takesMs);
    await ended.look(never);
    await start("one");
    await start("other", "b".repeat(64));
    await turn("one");
    await ended.look(never);
    const began = performance.now();
    await next();
    await ended.look(never);
    expect(credited).toHaveLength(3);
    return performance.now() - began - takesMs;
  }

  it("rest ten times as long as crediting took", async () => {
    expect(await restBefore(20, () => turn("one"))).toBeGreaterThan(180);
  });

  it("never rest longer than the limit, however long crediting had to wait", async () => {
    expect(await restBefore(300, () => turn("one"))).toBeLessThan(1_700);
  });

  it.each([
    ["the end of a session", () => end("one")],
    ["a turn in another repository", () => turn("other")],
  ])("rest just as long as crediting took before %s", async (_what, next) => {
    const rested = await restBefore(100, next);
    expect(rested).toBeGreaterThan(80);
    expect(rested).toBeLessThan(500);
  });

  it("are credited in a rest that a turn began when a session ends in it", async () => {
    const { ended, credited } = watched(60);
    await ended.look(never);
    await start("one");
    await turn("one");
    await ended.look(never);
    const began = performance.now();
    await turn("one");
    const work = ended.look(never);
    await delay(100);
    await end("one");
    void ended.look(never);
    await work;
    expect(credited).toEqual(["all", [REPO], [REPO]]);
    expect(performance.now() - began).toBeLessThan(450);
  });

  it("are all of them once more when the history was replaced", async () => {
    const { ended, credited } = watched();
    for (const session of ["one", "two", "three"]) await start(session);
    await ended.look(never);
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${localHistoryDatabasePath()}${suffix}`, { force: true });
    }
    await start("one");
    await end("one");
    await ended.look(never);
    expect(credited).toEqual(["all", "all"]);
  });

  it("are left when the daemon stops during a rest", async () => {
    const { ended, credited } = watched(20);
    await ended.look(never);
    await start("one");
    await end("one");
    const stop = new AbortController();
    await ended.look(stop.signal);
    await turn("one");
    const work = ended.look(stop.signal);
    await delay(20);
    const began = performance.now();
    stop.abort();
    await work;
    expect(performance.now() - began).toBeLessThan(150);
  });
});

describe("a daemon", () => {
  it("credits soon after a turn of a session ends, or a commit in it, and at its start what ended before that", async () => {
    const repo = makeRepo(root, "atlas");
    registerRepoFromCwd(repo, new Date().toISOString());
    const { repoId } = repoIdentity(repo)!;
    /** Two lines that a session adds and commits. */
    const work = async (sessionId: string, file: string, folder = repo): Promise<void> => {
      await start(sessionId, repoId);
      appendFileSync(join(folder, file), "one\ntwo\n");
      await report(sessionId, {
        ...CALL,
        toolName: "Edit",
        ...fileIdentityForPath(join(folder, file), false),
      });
      await delay(1_000); // git counts in seconds
      execFileSync("git", ["add", "-A"], { cwd: folder });
      execFileSync("git", ["commit", "-q", "-m", "work"], { cwd: folder });
    };
    const isCredited = (sessionId: string) => existsSync(survivalPendingPath(sessionId));
    await work("early", "early.txt");
    await end("early");
    const child = spawn(
      process.execPath,
      ["--no-warnings", fileURLToPath(new URL("../bin/daemon.mjs", import.meta.url))],
      {
        cwd: root,
        env: {
          ...process.env,
          HOME: root,
          SEORAK_CONTROL_DIR: join(root, "control"),
          SEORAK_CODEX: "0",
          SEORAK_ANTIGRAVITY: "0",
          SEORAK_OPENCODE: "0",
          SEORAK_MACHINE: "0",
          SEORAK_LOCAL_PLANE: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (text) => (output += String(text)));
    child.stderr.on("data", (text) => (output += String(text)));
    const until = async (isSo: () => boolean): Promise<void> => {
      for (let n = 0; !isSo(); n += 1) {
        if (n > 400 || child.exitCode !== null) throw new Error(output);
        await delay(25);
      }
    };
    try {
      await until(() => isCredited("early"));
      await work("one", "a.txt");
      await report("one", { kind: "session.turn", outcome: "completed" });
      await until(() => isCredited("one"));
      expect(JSON.parse(readFileSync(survivalPendingPath("one"), "utf8"))).toMatchObject({
        commits: [{ files: [{ path: "a.txt", added: 2 }] }],
      });

      // Work that is gone with its worktree by the end of the turn.
      const side = join(root, "side");
      const git = (...args: string[]): string =>
        execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
      git("worktree", "add", "-q", "-b", "side", side);
      await work("two", "b.txt", side);
      await report("two", { ...CALL, toolName: "Bash" });
      await until(() => isCredited("two"));
      git("merge", "-q", "--squash", "side");
      git("commit", "-q", "-m", "squashed");
      git("worktree", "remove", "--force", side);
      git("branch", "-q", "-D", "side");
      await report("two", { kind: "session.turn", outcome: "completed" });
      const landed = git("rev-parse", "HEAD");
      await until(() => readFileSync(survivalPendingPath("two"), "utf8").includes(landed));
    } finally {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  });

  it("has its momentum from the daemon soon after a start, whose hook does not ask for it", async () => {
    const repo = makeRepo(root, "started");
    const env = {
      ...process.env, HOME: root, SEORAK_CONTROL_DIR: join(root, "control"), SEORAK_CODEX: "0",
      SEORAK_ANTIGRAVITY: "0", SEORAK_OPENCODE: "0", SEORAK_MACHINE: "0", SEORAK_LOCAL_PLANE: "0",
      SEORAK_CODEX_POLL_MS: "1000",
    };
    const begin = (sessionId: string): void => {
      execFileSync(process.execPath, [fileURLToPath(new URL("../bin/hook-session-start.mjs", import.meta.url))], {
        cwd: repo,
        env,
        input: JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: sessionId, cwd: repo }),
        stdio: ["pipe", "ignore", "ignore"],
      });
    };
    const momentum = (): SessionEvent[] =>
      readFileSync(eventsLogPath(), "utf8").split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as SessionEvent)
        .filter(({ kind }) => kind === "git.momentum");
    begin("without-daemon");
    expect(momentum()).toEqual([]);
    const child = spawn(
      process.execPath,
      ["--no-warnings", fileURLToPath(new URL("../bin/daemon.mjs", import.meta.url))],
      { cwd: root, env, stdio: "ignore" },
    );
    try {
      await vi.waitFor(() => expect(momentum()).toMatchObject([{ repoLabel: "started", commits: 1 }]), 10_000);
      execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "second"], { cwd: repo });
      begin("with-daemon");
      await vi.waitFor(() => expect(momentum()[1]).toMatchObject({ repoLabel: "started", commits: 2 }), 10_000);
    } finally {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  });
});
