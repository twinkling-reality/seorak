/**
 * passive-tailers.test.ts: what holds for every tailer that reads an agent's own files
 * (Codex, Antigravity, OpenCode), told once and run on all three.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PASSIVE_CONVERSATIONS,
  withFailingAppends,
  type PassiveConversation,
} from "./support/passive-conversations.ts";
import { makeRepo } from "./support/temp-repos.ts";

const AGENTS = Object.keys(PASSIVE_CONVERSATIONS) as (keyof typeof PASSIVE_CONVERSATIONS)[];
const saved = { ...process.env };

let sandbox: string;
let repo: string;

/** Run git as if it were `at`: a commit and the reflog both take that time. */
function gitAt(at: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: repo, env: { ...process.env, GIT_COMMITTER_DATE: at } });
}
const commitAt = (at: string, message: string): void =>
  gitAt(at, "commit", "-q", "--allow-empty", "-m", message);

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-passive-"));
  process.env.GIT_COMMITTER_DATE = "2026-12-01T08:00:00Z";
  repo = makeRepo(sandbox, "repo");
  delete process.env.GIT_COMMITTER_DATE;
  process.env.SEORAK_MOMENTUM = "1";
});

afterEach(() => {
  for (const name of ["SEORAK_DIR", "SEORAK_CODEX_DIR", "SEORAK_MOMENTUM"]) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  vi.restoreAllMocks();
  rmSync(sandbox, { recursive: true, force: true });
});

/** A conversation with files of its own, and the salt that makes file ids comparable. */
function begin(agent: (typeof AGENTS)[number], name = "only"): {
  talk: PassiveConversation;
  stateDir: string;
  stored: <K extends SessionEvent["kind"]>(kind: K) => Extract<SessionEvent, { kind: K }>[];
} {
  const files = join(sandbox, name);
  const stateDir = join(files, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "repo-salt"), "5".repeat(64));
  process.env.SEORAK_DIR = stateDir;
  const log = join(stateDir, "events.jsonl");
  return {
    talk: PASSIVE_CONVERSATIONS[agent](files, stateDir, repo),
    stateDir,
    stored: <K extends SessionEvent["kind"]>(kind: K) =>
      (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [])
        .map((line) => JSON.parse(line) as SessionEvent)
        .filter((event): event is Extract<SessionEvent, { kind: K }> => event.kind === kind),
  };
}

describe.each(AGENTS)("%s with a tail state that cannot be read", (agent) => {
  it("reads nothing in that tick and keeps its place", async () => {
    const { talk, stateDir, stored } = begin(agent);
    talk.prompt("2026-12-01T09:00:00.000Z");
    await talk.poll("2026-12-01T09:00:10.000Z");
    const path = join(stateDir, `${agent}-tail.json`);
    renameSync(path, `${path}.aside`);
    symlinkSync(path, path); // reading it fails, and it is there
    talk.work("2026-12-01T09:00:20.000Z");
    await expect(talk.poll("2026-12-01T09:00:30.000Z")).rejects.toThrow("ELOOP");
    expect(stored("tool.call")).toEqual([]);

    renameSync(`${path}.aside`, path);
    await talk.poll("2026-12-01T09:00:40.000Z");
    expect(stored("session.start")).toHaveLength(1);
    expect(stored("tool.call").length).toBeGreaterThan(0);
  });
});

describe.each(AGENTS)("%s after an append that failed", (agent) => {
  it("counts the rows of that batch once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tail = async (name: string, failing: boolean) => {
      const { talk, stateDir, stored } = begin(agent, name);
      talk.prompt("2026-12-01T09:00:00.000Z");
      talk.work("2026-12-01T09:00:05.000Z");
      const poll = () => talk.poll("2026-12-01T09:00:10.000Z");
      if (failing) await withFailingAppends(stateDir, poll);
      else await poll();
      expect(stored("session.start")).toHaveLength(failing ? 0 : 1);

      await talk.poll("2026-12-01T09:00:40.000Z");
      const entry = talk.saved();
      await talk.poll("2026-12-01T09:31:00.000Z");
      return { entry, receipts: stored("session.integrity").map((event) => event.receipt) };
    };

    const undisturbed = await tail("undisturbed", false);
    expect(undisturbed.receipts).toMatchObject([
      { status: "clean", editCalls: 2, verificationRunsTotal: 1, verificationRunsPassed: 1 },
    ]);
    expect(await tail("failing", true)).toEqual(undisturbed);
  });
});

describe.each(AGENTS)("%s after a row with a time that no Date can hold", (agent) => {
  it("goes on with the rows behind it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { talk, stored } = begin(agent);
    talk.prompt("2026-12-01T09:00:00.000Z");
    talk.prompt(9e15);
    talk.prompt("2026-12-01T09:00:02.000Z");
    await talk.poll("2026-12-01T09:00:10.000Z");
    await talk.poll("2026-12-01T09:00:40.000Z");
    expect(stored("session.prompt").map((event) => event.at)).toEqual(
      expect.arrayContaining(["2026-12-01T09:00:00.000Z", "2026-12-01T09:00:02.000Z"]),
    );
  });
});

describe.each(AGENTS)("%s commits landed", (agent) => {
  // The newest end is what the outcome of a session, the ship rate and a rescue read.
  it("stay with a conversation that shipped when it is asked one more question", async () => {
    const { talk, stored } = begin(agent);
    talk.prompt("2026-12-01T09:00:00.000Z");
    await talk.poll("2026-12-01T09:00:10.000Z");
    commitAt("2026-12-01T09:01:00Z", "one");
    commitAt("2026-12-01T09:02:00Z", "two");
    await talk.poll("2026-12-01T09:31:00.000Z");

    talk.prompt("2026-12-01T10:00:00.000Z");
    await talk.poll("2026-12-01T10:00:10.000Z");
    await talk.poll("2026-12-01T10:31:00.000Z");
    expect(stored("session.delta").map((event) => event.commitsLanded)).toEqual([2, 2]);
  });

  it("count one that was made before the first poll", async () => {
    commitAt("2026-12-01T08:59:00Z", "of somebody else");
    const { talk, stored } = begin(agent);
    talk.prompt("2026-12-01T09:00:00.000Z");
    commitAt("2026-12-01T09:00:05Z", "one");
    await talk.poll("2026-12-01T09:00:10.000Z");
    commitAt("2026-12-01T09:05:00Z", "two");
    await talk.poll("2026-12-01T09:31:00.000Z");
    expect(stored("session.delta")).toMatchObject([{ commitsLanded: 2, headMoved: true }]);
  });

  it("stay unknown when the repository keeps no record of where HEAD was", async () => {
    gitAt("2026-12-01T08:00:00Z", "reflog", "expire", "--expire=all", "--all");
    const { talk, stored } = begin(agent);
    talk.prompt("2026-12-01T09:00:00.000Z");
    await talk.poll("2026-12-01T09:00:10.000Z");
    await talk.poll("2026-12-01T09:31:00.000Z");
    expect(stored("session.delta")).toHaveLength(1);
    expect(stored("session.delta")[0]).not.toHaveProperty("commitsLanded");
  });

  it.each([
    ["in polls 30 minutes apart", [], ["01T09:05", "01T09:35"]],
    ["days after its end", ["02T10:00"], ["03T14:00", "03T14:30"]],
  ])("are known for a conversation that is first read %s", async (_, others, polls) => {
    const { talk, stored } = begin(agent);
    talk.prompt("2026-12-01T09:00:00.000Z");
    commitAt("2026-12-01T09:01:00Z", "its own");
    talk.work("2026-12-01T09:02:00.000Z");
    for (const time of others) commitAt(`2026-12-${time}:00Z`, "of somebody else");
    for (const time of polls) await talk.poll(`2026-12-${time}:00.000Z`);
    expect(stored("session.delta").map((event) => event.commitsLanded)).toEqual([1]);
  });

  /** One commit of its own, a last row of 09:05, and a daemon that is off until two days later. */
  async function metLate(others: string[], leaveOpen = false) {
    const { talk, stored } = begin(agent);
    talk.prompt("2026-12-01T09:00:00.000Z");
    await talk.poll("2026-12-01T09:00:10.000Z");
    commitAt("2026-12-01T09:01:00Z", "its own");
    if (leaveOpen) talk.begin("2026-12-01T09:05:00.000Z", "check");
    else talk.work("2026-12-01T09:05:00.000Z");
    for (const at of others) commitAt(at, "of somebody else");
    await talk.poll("2026-12-03T14:00:00.000Z");
    await talk.poll("2026-12-03T14:00:30.000Z");
    return stored("session.delta").map((event) => event.commitsLanded);
  }

  it("leave out what landed while the daemon was off, after the end", async () => {
    expect(await metLate(["2026-12-02T10:00:00Z", "2026-12-03T10:00:00Z"])).toEqual([1]);
  });

  it("stay unknown when one landed while a poll in time would still have waited for the end", async () => {
    expect(await metLate(["2026-12-01T09:20:00Z"])).toEqual([undefined]);
  });

  it.each([
    ["40 minutes", "2026-12-01T09:45:00.000Z"],
    ["75 minutes", "2026-12-01T10:20:00.000Z"],
  ])("leave out what landed after the wait for an end that is found after %s", async (_, now) => {
    const { talk, stored } = begin(agent);
    talk.prompt("2026-12-01T09:00:00.000Z");
    await talk.poll("2026-12-01T09:00:10.000Z");
    commitAt("2026-12-01T09:01:00Z", "its own");
    talk.work("2026-12-01T09:05:00.000Z");
    commitAt("2026-12-01T09:40:00Z", "of somebody else");
    await talk.poll(now);
    await talk.poll("2026-12-01T10:21:00.000Z");
    expect(stored("session.delta").map((event) => event.commitsLanded)).toEqual([1]);
  });

  it("are unknown for one found 75 minutes later when a commit landed in the wait", async () => {
    const { talk, stored } = begin(agent);
    talk.prompt("2026-12-01T09:00:00.000Z");
    await talk.poll("2026-12-01T09:00:10.000Z");
    talk.work("2026-12-01T09:05:00.000Z");
    commitAt("2026-12-01T09:20:00Z", "of somebody else");
    await talk.poll("2026-12-01T10:20:00.000Z");
    await talk.poll("2026-12-01T10:21:00.000Z");
    expect(stored("session.delta").map((event) => event.commitsLanded)).toEqual([undefined]);
  });

  it("are unknown a month later, when git may have dropped where HEAD was", async () => {
    const { talk, stored } = begin(agent);
    talk.prompt("2026-12-01T09:00:00.000Z");
    await talk.poll("2026-12-01T09:00:10.000Z");
    talk.work("2026-12-01T09:05:00.000Z");
    await talk.poll("2027-01-02T09:00:00.000Z");
    await talk.poll("2027-01-02T09:00:30.000Z");
    expect(stored("session.delta").map((event) => event.commitsLanded)).toEqual([undefined]);
  });

  it("are no number for a conversation that is found days later with a call left open", async () => {
    expect((await metLate(["2026-12-02T10:00:00Z"], true)).filter(Number.isInteger)).toEqual([]);
  });
});

it.each([
  ["ended", 0],
  ["killed", undefined],
])("opencode counts nothing that landed before its %s session was touched without a new turn", async (how, count) => {
  const { talk, stored } = begin("opencode");
  talk.prompt("2026-12-01T09:00:00.000Z");
  await talk.poll("2026-12-01T09:00:10.000Z");
  if (how === "killed") talk.begin("2026-12-01T09:05:00.000Z", "check");
  commitAt("2026-12-02T10:00:00Z", "of somebody else");
  const database = new DatabaseSync(talk.path);
  database.prepare("UPDATE session_v2 SET time_updated = ?").run(Date.parse("2026-12-03T13:30:00Z"));
  database.close();
  await talk.poll("2026-12-03T14:00:00.000Z");
  expect(stored("session.delta").map((event) => event.commitsLanded)).toEqual([count]);
});

describe.each(AGENTS)("%s after an update from a build that saved model names as written", (agent) => {
  const counts = (inputTokens: number) => ({
    inputTokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    ...(agent === "opencode" ? { cacheWriteTokens: 0 } : {}),
  });

  it("adds up the counts of two names that are one on the wire", async () => {
    const { talk, stored } = begin(agent);
    talk.prompt("2026-12-01T09:00:00.000Z");
    talk.tokens("2026-12-01T09:00:01.000Z", "llama3:8b");
    await talk.poll("2026-12-01T09:00:10.000Z");
    talk.resave((entry) => {
      entry.tokensByModel = { "llama3:8b": counts(40), "llama3-8b": counts(60), "gpt-5.5": counts(7) };
    });
    talk.tokens("2026-12-01T09:00:20.000Z", "llama3:8b");
    await talk.poll("2026-12-01T09:00:30.000Z");
    expect(stored("session.tokens").at(-1)?.models).toEqual([
      expect.objectContaining({ model: "gpt-5.5", inputTokens: 7 }),
      expect.objectContaining({ model: "llama3-8b", inputTokens: 200 }),
    ]);
    expect(Object.keys(talk.saved().tokensByModel as object).sort()).toEqual(["gpt-5.5", "llama3-8b"]);
  });
});

it("codex counts the tokens after such an update for the model that was in use", async () => {
  const { talk, stored } = begin("codex");
  talk.prompt("2026-12-01T09:00:00.000Z");
  talk.tokens("2026-12-01T09:00:01.000Z", "llama3:8b");
  await talk.poll("2026-12-01T09:00:10.000Z");
  talk.resave((entry) => {
    entry.activeModel = "llama3:8b";
  });
  talk.tokens("2026-12-01T09:00:20.000Z", false);
  await talk.poll("2026-12-01T09:00:30.000Z");
  expect(stored("session.tokens").at(-1)?.models).toMatchObject([
    { model: "llama3-8b", inputTokens: 200 },
  ]);
});

describe.each(AGENTS)("the running totals of %s in a transcript that is read late", (agent) => {
  const input = (event: Extract<SessionEvent, { kind: "session.tokens" }>) =>
    [event.at.slice(11, 16), event.models.reduce((sum, model) => sum + model.inputTokens, 0)];

  // Midnight in Kolkata is at 18:30 UTC, and in Kathmandu at 18:15.
  it("are one for each quarter of an hour, so that a day has what it used", async () => {
    const { talk, stored } = begin(agent);
    talk.prompt("2026-12-01T18:00:00.000Z");
    for (const time of ["18:01", "18:10", "18:14", "18:15", "18:29", "18:31", "23:59", "23:59"]) {
      talk.tokens(`2026-12-01T${time}:00.000Z`, "gpt-5.5");
    }
    await talk.poll("2026-12-02T00:05:00.000Z");
    expect(stored("session.tokens").map(input)).toEqual([
      ["18:14", 300],
      ["18:29", 500],
      ["18:31", 600],
      ["23:59", 800],
    ]);
  });
});

it("codex goes on in a thread whose running totals are refused", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { talk, stored } = begin("codex");
  talk.prompt("2026-12-01T09:00:00.000Z");
  for (let model = 0; model < 17; model++) talk.tokens("2026-12-01T09:01:00.000Z", `model-${model}`);
  talk.tokens("2026-12-01T10:01:00.000Z", "gpt-5.5");
  talk.work("2026-12-01T10:02:00.000Z");
  await talk.poll("2026-12-01T10:03:00.000Z");
  expect(stored("session.tokens")).toEqual([]);
  expect(stored("session.start")).toHaveLength(1);
  expect(stored("tool.call").length).toBeGreaterThan(0);
});
