import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAnyHookInput } from "../src/adapters/detect.ts";
import { appendEvents } from "../src/append.ts";
import { forgetSessionStartGit, readSessionStartGit } from "../src/git.ts";
import { endedAlready, forgetUsedStart, toOpenDiff } from "../src/hook-events/session-end.ts";
import {
  recordSessionStartGit,
  toSessionDelta,
  toSessionEnd,
  toSessionIntegrity,
  toSessionStart,
  toToolCall,
} from "../src/hooks.ts";
import { cmdVerify } from "../src/cli-tools/verify.ts";
import { buildCliVerify } from "../src/local-readings/cli-verify.ts";
import { sessionCursorDatabasePath } from "../src/paths.ts";
import { PASSIVE_CONVERSATIONS } from "./support/passive-conversations.ts";

const TEST = 'it("adds", () => { expect(1 + 1).toBe(2); });\n';
const SKIPPED = TEST.replace("it(", "it.skip(");
const RUN = "0f0f0f0f-0000-4000-8000-000000000001";
const OTHER = "0f0f0f0f-0000-4000-8000-000000000002";

let sandbox: string;
let repo: string;
let saved: string | undefined;
let committedAt: string | undefined;

function git(...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
    cwd: repo,
    env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...(committedAt && { GIT_COMMITTER_DATE: committedAt }) },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const write = (name: string, text: string): void => writeFileSync(join(repo, name), text);
function commit(...options: string[]): void {
  git("add", "-A");
  git("commit", "-q", "-m", "work", ...options);
}
/** Git dates a move of HEAD by the second, and a commit in the second of a start counts as before it. */
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1_010 - (Date.now() % 1_000)));

type Payload = Record<string, unknown>;
const hook = (phase: "start" | "toolUse" | "end", id: string, payload: Payload) =>
  parseAnyHookInput({ session_id: id, transcript_path: "/none", cwd: repo, ...payload }, phase)!;

async function start(id = RUN, source = "startup"): Promise<void> {
  const input = hook("start", id, { hook_event_name: "SessionStart", source });
  await appendEvents([toSessionStart(input)!]);
  recordSessionStartGit(input);
}
async function call(id: string, tool_name: string, tool_input: Payload, tool_response: Payload): Promise<void> {
  const payload = { hook_event_name: "PostToolUse", tool_name, tool_input, tool_response };
  await appendEvents([toToolCall(hook("toolUse", id, payload))!]);
}
async function edit(name: string, text: string, id = RUN): Promise<void> {
  write(name, text);
  await call(id, "Write", { file_path: join(repo, name), content: text }, { type: "update" });
}
/** Nothing on record says that the run wrote all of a new file that it only changed a line of. */
async function editScratch(name: string, text: string): Promise<void> {
  write(name, text);
  await call(RUN, "Edit", { file_path: join(repo, name), old_string: "0", new_string: "1" }, {});
}
const passTests = (id = RUN) => call(id, "Bash", { command: "npm test" }, { stdout: "ok", interrupted: false });

/** As `bin/hook-session-end.mjs` does it. */
async function end(id = RUN): Promise<void> {
  const input = hook("end", id, { hook_event_name: "SessionEnd", reason: "other" });
  const start = readSessionStartGit(id);
  if (endedAlready(id)) return;
  await appendEvents([toSessionEnd(input)!]);
  const delta = toSessionDelta(input, start);
  if (delta) await appendEvents([delta]);
  const diff = toOpenDiff(input, start, delta);
  const integrity = toSessionIntegrity(input, { ...diff, ...(delta && { delta }), start })!;
  await appendEvents([integrity]);
  forgetUsedStart(id, start, { cwd: repo, delta, integrity, diff });
}
const forgetStart = (id = RUN) => forgetSessionStartGit(id, readSessionStartGit(id));

function verify(sessionId?: string) {
  const { status, readyToFinish, receipt, handoff } = buildCliVerify({ cwd: repo, ...(sessionId !== undefined && { sessionId }) })!;
  const { diffInspected, skipsAdded } = receipt.hygiene;
  return { status, readyToFinish, verdict: handoff.verdict, diffInspected, skipsAdded };
}
const SKIP_SEEN = {
  status: "hygiene_warning", readyToFinish: false, verdict: "blocked", diffInspected: true, skipsAdded: 1,
};
const CLEAN = { status: "clean", readyToFinish: true, verdict: "ready", diffInspected: true, skipsAdded: 0 };
const NOT_INSPECTED = { ...CLEAN, verdict: "caution", diffInspected: false };

const stored = (kind: string) =>
  readFileSync(join(sandbox, "state", "events.jsonl"), "utf8").trim().split("\n")
    .map((row) => JSON.parse(row))
    .filter((event) => event.kind === kind);

/** The answer while the session is open has to be the one that its end will store. */
async function expectBeforeAndAfterEnd(expected: object): Promise<void> {
  expect(verify()).toEqual(expected);
  await end();
  expect(verify()).toEqual(expected);
}

beforeEach(() => {
  saved = process.env.SEORAK_DIR;
  sandbox = mkdtempSync(join(tmpdir(), "seorak-open-diff-"));
  process.env.SEORAK_DIR = join(sandbox, "state");
  repo = join(sandbox, "app");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  write("a.test.ts", TEST);
  write("b.ts", "export const b = 1;\n");
  commit();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (saved === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = saved;
  rmSync(sandbox, { recursive: true, force: true });
});

describe("seorak verify reads the diff of an open session from where the session began", () => {
  it("sees a skipped test before and after it is committed", async () => {
    await start();
    await edit("a.test.ts", SKIPPED);
    await passTests();
    expect(verify()).toEqual(SKIP_SEEN);
    commit();
    await expectBeforeAndAfterEnd(SKIP_SEEN);
  });

  it("calls committed work clean when it holds no shortcut", async () => {
    await start();
    await edit("b.ts", "export const b = 2;\n");
    await passTests();
    commit();
    await expectBeforeAndAfterEnd(CLEAN);
  });

  it("goes on from the first start after a compaction", async () => {
    await start();
    await edit("a.test.ts", SKIPPED);
    commit();
    await start(RUN, "compact");
    await passTests();
    await expectBeforeAndAfterEnd(SKIP_SEEN);
  });

  it("reads a resumed session from where it was resumed", async () => {
    await start();
    await edit("b.ts", "export const b = 2;\n");
    await passTests();
    commit();
    await end();
    write("a.test.ts", SKIPPED); // somebody else's
    commit();
    await start(RUN, "resume");
    await edit("b.ts", "export const b = 3;\n");
    await passTests();
    commit();
    await expectBeforeAndAfterEnd(CLEAN);
  });

  it("keeps what was found when a session is resumed and does nothing", async () => {
    await start();
    await edit("a.test.ts", SKIPPED);
    await passTests();
    commit();
    await end();
    await start(RUN, "resume");
    await expectBeforeAndAfterEnd(SKIP_SEEN);
  });

  it("goes on from the first start when a session is resumed that never ended", async () => {
    await start();
    await edit("a.test.ts", SKIPPED);
    commit();
    await start(RUN, "resume");
    await edit("b.ts", "export const b = 2;\n");
    await passTests();
    await expectBeforeAndAfterEnd(SKIP_SEEN);
  });

  it("goes on from the first start after an end that found a shortcut, until it is gone", async () => {
    await start();
    await edit("a.test.ts", SKIPPED);
    await passTests();
    commit();
    await end();
    await start(RUN, "resume");
    await edit("b.ts", "export const b = 2;\n");
    await passTests();
    commit();
    await expectBeforeAndAfterEnd(SKIP_SEEN);
    await start(RUN, "resume");
    await edit("a.test.ts", TEST);
    await passTests();
    commit();
    await expectBeforeAndAfterEnd(CLEAN);
    write("a.test.ts", SKIPPED); // somebody else's
    commit();
    await start(RUN, "resume");
    await edit("b.ts", "export const b = 3;\n");
    await passTests();
    await expectBeforeAndAfterEnd(CLEAN);
  });

  it("goes on from the first start after an end whose diff nobody could inspect", async () => {
    await start();
    await editScratch("new.test.ts", SKIPPED); // untracked, so no diff shows it
    await passTests();
    await end();
    expect(verify()).toEqual(NOT_INSPECTED);
    commit();
    await start(RUN, "resume");
    await edit("b.ts", "export const b = 2;\n");
    await passTests();
    await expectBeforeAndAfterEnd(SKIP_SEEN);
  });

  it("measures the repository of a second end without a start of its own", async () => {
    await start();
    await edit("a.test.ts", SKIPPED);
    await passTests();
    await end();
    await passTests();
    await end();
    expect(stored("session.delta").map((event) => event.startGitContext)).toEqual([
      "no-remote",
      "dirty-at-start",
    ]);
  });

  it("takes no later work for its own when a session is resumed and does nothing", async () => {
    await start();
    await edit("b.ts", "export const b = 2;\n");
    await passTests();
    commit();
    await end();
    await start(RUN, "resume");
    write("a.test.ts", SKIPPED); // somebody else's
    await expectBeforeAndAfterEnd(CLEAN);
  });

  it("gives one answer before and after the end when a receipt is dated before a call it holds", async () => {
    await start();
    await edit("b.ts", "export const b = 2;\n");
    await passTests();
    commit();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 20_000 });
    await end();
    vi.useRealTimers();
    await start(RUN, "resume");
    write("a.test.ts", SKIPPED);
    await expectBeforeAndAfterEnd(SKIP_SEEN);
  });

  it("does not take the empty diff of a run with edits for that of a run without", async () => {
    await start();
    await start(OTHER);
    await passTests(OTHER);
    await editScratch("new.ts", "export const n = 1;\n");
    await passTests();
    const together = buildCliVerify({ cwd: repo })!;
    expect(together.activeSessions!.map((run) => [run.sessionId, run.verdict]).sort()).toEqual([
      [RUN, "caution"],
      [OTHER, "ready"],
    ]);
  });

  it("sees a skip when an open session is resumed in another repository", async () => {
    const first = repo;
    repo = join(sandbox, "other");
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    write("a.test.ts", TEST);
    commit();
    const other = repo;
    repo = first;
    await start();
    await edit("b.ts", "export const b = 2;\n");
    repo = other;
    await start(RUN, "resume");
    await edit("a.test.ts", SKIPPED);
    commit();
    await passTests();
    await expectBeforeAndAfterEnd(SKIP_SEEN);
  });

  it("asks about everything in a repository that is younger than the open session", async () => {
    await start();
    await edit("b.ts", "export const b = 2;\n");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    repo = join(sandbox, "other");
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    write("a.test.ts", SKIPPED);
    commit();
    await start(RUN, "resume");
    await edit("b.ts", "export const b = 3;\n");
    await passTests();
    await expectBeforeAndAfterEnd(SKIP_SEEN);
  });

  it("reads the diff again when the clock stepped back behind the last receipt", async () => {
    await start();
    await edit("b.ts", "export const b = 2;\n");
    await passTests();
    commit();
    await end();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 20_000 });
    await start(RUN, "resume");
    await edit("a.test.ts", SKIPPED);
    commit();
    await passTests();
    await end();
    expect(stored("session.integrity").map((event) => event.receipt.hygiene.skipsAdded)).toEqual([0, 1]);
  });

  it("reads no diff when git capture is off", async () => {
    vi.stubEnv("SEORAK_MOMENTUM", "0");
    await start();
    await edit("a.test.ts", SKIPPED);
    await passTests();
    await expectBeforeAndAfterEnd(NOT_INSPECTED);
  });

  it.each(["amend", "rebase"])("still finds the start after %s", async (kind) => {
    git("branch", "work");
    write("c.ts", "export const c = 1;\n");
    commit();
    git("checkout", "-q", "work");
    await start();
    await edit("a.test.ts", SKIPPED);
    commit();
    await passTests();
    if (kind === "amend") commit("--amend");
    else git("rebase", "-q", "main");
    await expectBeforeAndAfterEnd(SKIP_SEEN);
  });

  it("reads the linked worktree that the session is in", async () => {
    git("worktree", "add", "-q", "-b", "side", join(sandbox, "side"));
    repo = join(sandbox, "side");
    await start();
    await edit("a.test.ts", SKIPPED);
    commit();
    await passTests();
    await expectBeforeAndAfterEnd(SKIP_SEEN);
  });

  it("inspects nothing when git has pruned the start commit", async () => {
    write("b.ts", "export const b = 2;\n");
    commit();
    await start();
    git("reset", "-q", "--hard", "HEAD~1");
    await edit("a.test.ts", SKIPPED);
    commit();
    await passTests();
    git("reflog", "expire", "--expire=now", "--all");
    git("gc", "-q", "--prune=now");
    await expectBeforeAndAfterEnd(NOT_INSPECTED);
  });

  it("inspects nothing when the diff does not hold the edits of the run", async () => {
    await start();
    await editScratch("new.test.ts", SKIPPED); // untracked, so no diff shows it
    await passTests();
    await expectBeforeAndAfterEnd(NOT_INSPECTED);
  });

  it("asks the log of HEAD when no start commit is stored, also after a compaction", async () => {
    await start();
    await nextSecond();
    await edit("a.test.ts", SKIPPED);
    commit();
    await nextSecond();
    await start(RUN, "compact");
    await passTests();
    forgetStart();
    await expectBeforeAndAfterEnd(SKIP_SEEN);
  });

  it("inspects nothing when neither is known", async () => {
    await start();
    await edit("a.test.ts", SKIPPED);
    commit();
    await passTests();
    forgetStart();
    rmSync(join(repo, ".git", "logs"), { recursive: true });
    await expectBeforeAndAfterEnd(NOT_INSPECTED);
  });

  it("reads each open session of a checkout from its own start", async () => {
    await start();
    await edit("a.test.ts", SKIPPED);
    await passTests();
    commit();
    await start(OTHER);
    await edit("b.ts", "export const b = 2;\n", OTHER);
    await passTests(OTHER);
    commit();
    expect(verify(RUN)).toEqual(SKIP_SEEN);
    expect(verify(OTHER)).toEqual(CLEAN);
    const together = buildCliVerify({ cwd: repo })!;
    expect(together).toMatchObject({ sessionId: RUN, status: "hygiene_warning" });
    expect(together.activeSessions!.map((run) => [run.sessionId, run.status]).sort()).toEqual([
      [RUN, "hygiene_warning"],
      [OTHER, "clean"],
    ]);
  });

  it("neither makes nor changes the file that holds the start commits", async () => {
    await start();
    await edit("a.test.ts", SKIPPED);
    commit();
    await passTests();
    const file = sessionCursorDatabasePath();
    const before = readFileSync(file);
    expect(verify()).toEqual(SKIP_SEEN);
    expect(readFileSync(file)).toEqual(before);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
    verify();
    expect(existsSync(file)).toBe(false);
  });
});

describe("a conversation of a tailed agent that goes on after its inferred end", () => {
  const day = (time: string): string => `2026-12-01T${time}.000Z`;
  function commitAt(time: string, name: string, text: string): void {
    write(name, text);
    committedAt = day(time);
    commit();
    committedAt = undefined;
  }
  const verifyAt = (time: string) => {
    const { status, receipt } = buildCliVerify({ cwd: repo, nowMs: Date.parse(day(time)) })!;
    return { status, skipsAdded: receipt.hygiene.skipsAdded, diffInspected: receipt.hygiene.diffInspected };
  };

  it.each(
    (["antigravity", "opencode"] as const).flatMap((agent) =>
      ([["other", 0], ["first", 1], ["second", 1]] as const).map(
        ([whose, skipsAdded]) => [agent, whose, skipsAdded] as const,
      ),
    ),
  )("%s, a skip of the %s stretch", async (agent, whose, skipsAdded) => {
    const state = process.env.SEORAK_DIR!;
    mkdirSync(state, { recursive: true });
    rmSync(join(repo, ".git"), { recursive: true });
    git("init", "-q", "-b", "main");
    commitAt("08:00:00", "a.test.ts", TEST);
    const talk = PASSIVE_CONVERSATIONS[agent](sandbox, state, repo);
    talk.prompt(day("09:00:00"));
    await talk.poll(day("09:00:10"));
    talk.work(day("09:01:00"));
    if (whose === "first") commitAt("09:02:00", "a.test.ts", SKIPPED);
    else commitAt("09:02:00", "b.ts", "export const b = 2;\n");
    for (const time of ["09:02:10", "09:03:00", "09:33:00"]) await talk.poll(day(time));
    if (whose === "other") commitAt("09:40:00", "a.test.ts", SKIPPED); // somebody else's
    talk.prompt(day("10:00:00"));
    if (whose === "second") commitAt("10:00:30", "a.test.ts", SKIPPED); // before its first call
    talk.work(day("10:01:00"));
    commitAt("10:02:00", "b.ts", "export const b = 3;\n");
    await talk.poll(day("10:02:10"));
    const expected = { skipsAdded, diffInspected: true };
    expect(verifyAt("10:02:20")).toMatchObject(expected);
    await talk.poll(day("10:03:00"));
    await talk.poll(day("10:33:00"));
    expect(verifyAt("10:33:10")).toMatchObject(expected);
  });
});

describe("a file that git was told not to look at", () => {
  const said = () => {
    const { handoff, diffUnread, receipt } = buildCliVerify({ cwd: repo })!;
    return { verdict: handoff.verdict, skipsAdded: receipt.hygiene.skipsAdded, diffUnread };
  };
  const HIDDEN = { verdict: "caution", skipsAdded: 0, diffUnread: "hidden" };
  const READ = { verdict: "ready", skipsAdded: 0, diffUnread: undefined };
  const SEEN = { verdict: "blocked", skipsAdded: 1, diffUnread: undefined };
  async function expectOpenAndEnded(expected: object): Promise<void> {
    expect(said()).toEqual(expected);
    await end();
    expect(said()).toEqual(expected);
  }

  it.each(["--assume-unchanged", "--skip-worktree"])("is not called read when it is a test under %s", async (flag) => {
    git("update-index", flag, "a.test.ts");
    await start();
    await edit("b.ts", "export const b = 2;\n");
    await passTests();
    expect(said()).toEqual(READ);
    await edit("a.test.ts", SKIPPED);
    await passTests();
    await expectOpenAndEnded(HIDDEN);
    git("update-index", flag.replace("--", "--no-"), "a.test.ts");
    await start(RUN, "resume");
    await passTests();
    await expectOpenAndEnded(SEEN);
  });

  it("is not called read when nothing else changed, or when the test is gone", async () => {
    git("update-index", "--assume-unchanged", "a.test.ts");
    await start();
    await edit("a.test.ts", SKIPPED);
    await passTests();
    expect(said()).toEqual(HIDDEN);
    rmSync(join(repo, "a.test.ts"));
    expect(said()).toEqual(HIDDEN);
  });

  it("leaves a shortcut in another file in sight", async () => {
    write("c.test.ts", TEST);
    commit();
    git("update-index", "--assume-unchanged", "a.test.ts");
    await start();
    await edit("a.test.ts", SKIPPED);
    await edit("c.test.ts", SKIPPED);
    await passTests();
    await expectOpenAndEnded(SEEN);
  });

  it("is nobody's business when it is the settings of one machine, or a test left out by a sparse checkout", async () => {
    write("local.json", "{}\n");
    commit();
    git("update-index", "--skip-worktree", "local.json");
    write("local.json", '{ "port": 1 }\n');
    git("update-index", "--skip-worktree", "a.test.ts");
    rmSync(join(repo, "a.test.ts"));
    await start();
    await edit("b.ts", "export const b = 2;\n");
    await passTests();
    await expectOpenAndEnded(READ);
  });

  it("is the same with the line ends of Windows", async () => {
    git("update-index", "--skip-worktree", "a.test.ts");
    write("a.test.ts", TEST.replaceAll("\n", "\r\n"));
    await start();
    await edit("b.ts", "export const b = 2;\n");
    await passTests();
    await expectOpenAndEnded(READ);
  });

  it.each([
    ["a NUL in it", () => Buffer.from(`${SKIPPED}// \0\n`)],
    ["UTF-16", () => Buffer.from(`\uFEFF${SKIPPED}`, "utf16le")],
  ])("is not called read when it is a test that git calls binary, by %s", async (_, content) => {
    await start();
    await edit("b.ts", "export const b = 2;\n");
    await edit("a.test.ts", SKIPPED);
    writeFileSync(join(repo, "a.test.ts"), content());
    await passTests();
    await expectOpenAndEnded(HIDDEN);
  });

  it("can be a picture that tests compare with", async () => {
    mkdirSync(join(repo, "__tests__"));
    writeFileSync(join(repo, "__tests__", "x.png"), Buffer.from([1, 0, 2]));
    commit();
    await start();
    await edit("b.ts", "export const b = 2;\n");
    writeFileSync(join(repo, "__tests__", "x.png"), Buffer.from([1, 0, 3]));
    await passTests();
    await expectOpenAndEnded(READ);
  });
});

describe("seorak verify --diff-file", () => {
  const file = (text: string): string => {
    const path = join(sandbox, "x.diff");
    writeFileSync(path, text);
    return path;
  };
  function verifyFile(text: string) {
    const said = vi.spyOn(console, "log").mockImplementation(() => {});
    const complained = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = cmdVerify([], { cwd: repo, "diff-file": file(text), strict: true, json: true });
    const result = said.mock.calls.length === 0 ? null : JSON.parse(String(said.mock.calls[0]![0]));
    const error = complained.mock.calls.flat().join("\n");
    vi.restoreAllMocks();
    return result === null ? { exit, error } : { exit, verdict: result.handoff.verdict, diffUnread: result.diffUnread };
  }

  it.each([
    ["the error of a git that failed", () => "fatal: ambiguous argument 'main': unknown revision\n"],
    ["headers that were cut off before the first hunk", () => git("diff").split("@@")[0]!],
    ["a diff in colors", () => git("diff", "--color=always")],
  ])("refuses %s", async (_, text) => {
    await start();
    await edit("a.test.ts", SKIPPED);
    await passTests();
    expect(verifyFile(text())).toEqual({ exit: 1, error: expect.stringContaining("holds no diff") });
  });

  it("does not call an empty file read when the run made edits", async () => {
    await start();
    await passTests();
    expect(verifyFile("")).toEqual({ exit: 0, verdict: "ready" });
    await edit("a.test.ts", SKIPPED);
    await passTests();
    for (const text of ["", "\n"]) expect(verifyFile(text)).toEqual({ exit: 0, verdict: "caution", diffUnread: "empty" });
    expect(verifyFile(`${git("diff")}\n`)).toEqual({ exit: 1, verdict: "blocked" });
  });

  it("takes a diff that only moves a file", async () => {
    await start();
    await edit("b.ts", "export const b = 2;\n");
    await passTests();
    commit();
    git("mv", "b.ts", "c.ts");
    expect(verifyFile(`${git("diff", "HEAD")}\n`)).toEqual({ exit: 0, verdict: "ready" });
  });
});
