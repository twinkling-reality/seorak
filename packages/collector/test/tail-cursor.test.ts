/**
 * tail-cursor.test.ts: where the tailers of append-only transcripts stand in a file that
 * was cut, replaced, copied, or left with half a row, and what the calls in it come to.
 */
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { SessionEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollAntigravityOnce } from "../src/antigravity-tailer.ts";
import { sweepCodexRollouts } from "../src/codex-tailer.ts";
import { withFailingAppends } from "./support/passive-conversations.ts";
import { makeRepo } from "./support/temp-repos.ts";

const ID = "019f4ccd-0cea-7492-a137-e55d0be08fee";
const OTHER_ID = "019f4ccd-0cea-7492-a137-e55d0be08fef";
const at = (minute: number, second = 0): string =>
  new Date(Date.UTC(2026, 11, 1, 9, minute, second)).toISOString();

let sandbox: string;
let repo: string;
let stateDir: string;
const saved = { ...process.env };

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-cursor-"));
  repo = makeRepo(sandbox, "repo");
  stateDir = join(sandbox, "state");
  mkdirSync(stateDir);
  process.env.SEORAK_DIR = stateDir;
  process.env.SEORAK_CODEX_DIR = join(sandbox, "codex");
  process.env.SEORAK_MOMENTUM = "1";
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const name of ["SEORAK_DIR", "SEORAK_CODEX_DIR", "SEORAK_MOMENTUM"]) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  vi.restoreAllMocks();
  rmSync(sandbox, { recursive: true, force: true });
});

const jsonl = (rows: object[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

function stored(): SessionEvent[] {
  const log = join(stateDir, "events.jsonl");
  return existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map((row) => JSON.parse(row) as SessionEvent)
    : [];
}

function storedOf<K extends SessionEvent["kind"]>(kind: K): Extract<SessionEvent, { kind: K }>[] {
  return stored().filter((e): e is Extract<SessionEvent, { kind: K }> => e.kind === kind);
}

/** The times of the stored prompts, each of which must be stored once. */
const prompts = (): string[] => storedOf("session.prompt").map((event) => event.at);

/** One transcript as each of the two agents writes it. */
interface Transcript {
  path: string;
  /** The first rows of a conversation. */
  begin(when: string, id?: string): object[];
  prompt(when: string): object;
  /** A request to run the tests, without its result. */
  call(when: string): object;
  poll(now: string): Promise<number>;
}

const TRANSCRIPTS: Record<string, () => Transcript> = {
  codex: () => {
    const path = join(sandbox, "codex", "2026", "12", "01", `rollout-2026-12-01T09-00-00-${ID}.jsonl`);
    const event = (timestamp: string, payload: object) => ({ timestamp, type: "event_msg", payload });
    const prompt = (when: string) => event(when, { type: "user_message", message: "go" });
    return {
      path,
      begin: (when, id = ID) => [
        { timestamp: when, type: "session_meta", payload: { id, cwd: repo, cli_version: "0.180.0" } },
        prompt(when),
      ],
      prompt,
      call: (timestamp) => ({
        timestamp,
        type: "response_item",
        payload: { type: "function_call", name: "exec_command", call_id: "c", arguments: '{"cmd":"npm test"}' },
      }),
      poll: (now) => sweepCodexRollouts(now),
    };
  },
  antigravity: () => {
    const root = join(sandbox, "antigravity");
    const prompt = (created_at: string) => ({ type: "USER_INPUT", created_at });
    return {
      path: join(root, "brain", ID, ".system_generated", "logs", "transcript.jsonl"),
      begin: (when) => [prompt(when)],
      prompt,
      call: (created_at) => ({
        type: "PLANNER_RESPONSE",
        created_at,
        tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
      }),
      poll: (nowIso) =>
        pollAntigravityOnce({
          antigravityDirs: [root, join(sandbox, "antigravity-2")],
          collectorDirectory: stateDir,
          nowIso,
        }),
    };
  },
};

describe.each(Object.keys(TRANSCRIPTS))("%s", (agent) => {
  let talk: Transcript;

  beforeEach(() => {
    talk = TRANSCRIPTS[agent]!();
    mkdirSync(dirname(talk.path), { recursive: true });
  });

  /** Write `content`, dated `when`. */
  function put(content: string, when: string): void {
    writeFileSync(talk.path, content);
    utimesSync(talk.path, new Date(when), new Date(when));
  }

  it("captures what follows a cut, and nothing twice", async () => {
    const rows = [...talk.begin(at(0)), talk.prompt(at(1)), talk.prompt(at(2))];
    put(jsonl(rows), at(2));
    await talk.poll(at(2, 5));
    expect(prompts()).toEqual([at(0), at(1), at(2)]);

    put(jsonl(rows.slice(0, -1)), at(3));
    await talk.poll(at(3));
    appendFileSync(talk.path, jsonl([talk.prompt(at(4))]));
    await talk.poll(at(4, 5));
    appendFileSync(talk.path, jsonl([talk.prompt(at(5)), talk.prompt(at(6))]));
    await talk.poll(at(6, 5));
    expect(prompts()).toEqual([at(0), at(1), at(2), at(4), at(5), at(6)]);
    expect(new Set(stored().map((event) => event.eventId)).size).toBe(stored().length);
    expect(storedOf("session.start")).toHaveLength(1);
  });

  it("notices a cut when the file grew past its cursor in the same tick", async () => {
    const rows = [...talk.begin(at(0)), talk.prompt(at(1)), talk.prompt(at(2))];
    put(jsonl(rows), at(2));
    await talk.poll(at(2, 5));
    put(jsonl([...rows.slice(0, -1), talk.prompt(at(4)), talk.prompt(at(5)), talk.prompt(at(6))]), at(6));
    await talk.poll(at(6, 5));
    expect(prompts()).toEqual([at(0), at(1), at(2), at(4), at(5), at(6)]);
  });

  it("reads no more new rows in one poll after a cut than it does without one", async () => {
    const rows = [...talk.begin(at(0)), talk.prompt(at(1)), talk.prompt(at(2))];
    put(jsonl(rows), at(2));
    await talk.poll(at(2, 5));
    // More old rows than a poll reads come first. They cost next to nothing.
    const old = Array.from({ length: 600 }, () => talk.prompt(at(1)));
    const added = Array.from({ length: 501 }, (_, i) => at(4, i));
    put(jsonl([...rows.slice(0, 1), ...old, ...added.map((when) => talk.prompt(when))]), at(5));
    const polls: number[] = [];
    for (let n = 0; n < 3; n += 1) polls.push(await talk.poll(at(20, n)));
    expect(polls).toEqual([500, 1, 0]);
    expect(prompts().slice(-501)).toEqual(added);
  });

  it("does not end a conversation again for a cut that brought nothing new", async () => {
    const rows = [...talk.begin(at(0)), talk.prompt(at(1)), talk.prompt(at(2))];
    put(jsonl(rows), at(2));
    await talk.poll(at(2, 5));
    await talk.poll(at(40));
    expect(storedOf("session.integrity")).toHaveLength(1);
    put(jsonl(rows.slice(0, -1)), at(41));
    await talk.poll(at(41, 5));
    await talk.poll(at(80));
    expect(storedOf("session.integrity")).toHaveLength(1);
  });

  it("goes idle in front of half a row, and reads on when the program writes again", async () => {
    const half = JSON.stringify(talk.prompt(at(2))).slice(0, 40);
    put(jsonl(talk.begin(at(0))) + half, at(3));
    await talk.poll(at(3, 5));
    await talk.poll(at(32, 59));
    expect(storedOf("session.integrity")).toHaveLength(0);
    await talk.poll(at(33));
    await talk.poll(at(34));
    expect(storedOf("session.integrity")).toHaveLength(1);

    // The program ends the half row when it goes on, and only that row is lost.
    appendFileSync(talk.path, `\n${jsonl([talk.prompt(at(50))])}`);
    await talk.poll(at(50, 5));
    expect(prompts()).toEqual([at(0), at(50)]);
  });

  it("stores a call whose program was killed, without a result, after a day", async () => {
    put(jsonl([...talk.begin(at(0)), talk.call(at(1))]), at(1));
    await talk.poll(at(1, 5));
    await talk.poll(at(31));
    expect(storedOf("tool.call")).toHaveLength(0);
    expect(storedOf("session.integrity")).toHaveLength(1);

    await talk.poll(at(24 * 60));
    expect(storedOf("tool.call")).toHaveLength(0);
    await talk.poll(at(24 * 60 + 1));
    await talk.poll(at(24 * 60 + 2));
    const calls = storedOf("tool.call");
    expect(calls).toMatchObject([{ at: at(1), verificationKind: "test" }]);
    expect(calls[0]).not.toHaveProperty("errored");
    // The call was made, so the first receipt has it too. The second end adds the event. (Without summaries Antigravity knows no repository.)
    expect(storedOf("session.delta")).toHaveLength(agent === "codex" ? 1 : 0);
    const receipts = storedOf("session.integrity");
    expect(receipts.map((event) => event.receipt.verificationRunsTotal)).toEqual([1, 1]);
    expect(new Set(receipts.map((event) => event.eventId)).size).toBe(2);
  });

  it("does not take an earlier row for the last one because both end alike", async () => {
    // Only the time in front of these rows differs, and more than any prefix follows it.
    const long = (when: string) => ({ ...talk.prompt(when), note: "x".repeat(2000) });
    const rows = [...talk.begin(at(0)), long(at(1)), talk.prompt(at(2)), long(at(3))];
    put(jsonl(rows), at(3));
    await talk.poll(at(3, 5));
    put(jsonl([...rows.slice(0, -1), talk.prompt(at(4))]), at(4));
    await talk.poll(at(4, 5));
    expect(prompts()).toEqual([at(0), at(1), at(2), at(3), at(4)]);
  });

  it.each(["moved", "copied"])("captures nothing twice when a cut transcript is %s", async (how) => {
    const rows = [...talk.begin(at(0)), talk.prompt(at(1)), talk.prompt(at(2))];
    put(jsonl(rows), at(2));
    await talk.poll(at(2, 5));
    put(jsonl(rows.slice(0, -1)), at(3));
    await talk.poll(at(3));
    // The second row stands where no row stood before the cut.
    appendFileSync(talk.path, jsonl([{ note: "later", ...talk.prompt(at(4)) }, talk.prompt(at(4, 1))]));
    await talk.poll(at(4, 5));
    const elsewhere = talk.path
      .replace("/2026/12/01/", "/2026/12/02/")
      .replace("/antigravity/", "/antigravity-2/");
    mkdirSync(dirname(elsewhere), { recursive: true });
    copyFileSync(talk.path, elsewhere);
    if (how === "moved") rmSync(talk.path);
    appendFileSync(elsewhere, jsonl([talk.prompt(at(5))]));
    await talk.poll(at(5, 5));
    const ids = storedOf("session.prompt").map((event) => event.eventId);
    expect(new Set(ids).size).toBe(6);
    expect(new Set(prompts())).toEqual(new Set([at(0), at(1), at(2), at(4), at(4, 1), at(5)]));
  });

  it("passes over the rows that a program writes back one by one after a cut", async () => {
    const rows = [...talk.begin(at(0)), talk.prompt(at(1)), talk.prompt(at(2)), talk.prompt(at(3))];
    put(jsonl(rows), at(3));
    await talk.poll(at(3, 5));
    put(jsonl(rows.slice(0, -3)), at(4));
    await talk.poll(at(4));
    for (const [tick, row] of [...rows.slice(-3), talk.prompt(at(5))].entries()) {
      appendFileSync(talk.path, jsonl([row]));
      await talk.poll(at(5, tick));
    }
    expect(prompts()).toEqual([at(0), at(1), at(2), at(3), at(5)]);
  });

  it.each([
    ["drops the last row passed over", [0, 1, 2], [0, 2], [3, 4]],
    ["drops the last row read", [0, 2, 3], [0, 2], [4]],
  ])("stores what follows a second cut once, which %s", async (_name, first, second, later) => {
    const rows = (minutes: number[]) =>
      jsonl(minutes.flatMap((minute) => (minute === 0 ? talk.begin(at(0)) : [talk.prompt(at(minute))])));
    for (const minutes of [[0, 1, 2, 3], first, second]) {
      put(rows(minutes), at(3));
      await talk.poll(at(3, 5));
    }
    appendFileSync(talk.path, rows(later));
    await talk.poll(at(4, 5));
    expect(prompts()).toEqual([at(0), at(1), at(2), at(3), at(4)]);
  });

  it("passes over both of two equal rows at the end of a cut file", async () => {
    const equal = [talk.prompt(at(2)), talk.prompt(at(2))];
    put(jsonl([...talk.begin(at(0)), talk.prompt(at(1)), ...equal]), at(2));
    await talk.poll(at(2, 5));
    put(jsonl([...talk.begin(at(0)), ...equal]), at(3));
    await talk.poll(at(3));
    expect(prompts()).toEqual([at(0), at(1), at(2), at(2)]);
  });

  it("ends a conversation again that went on after its end and was then cut", async () => {
    const rows = [...talk.begin(at(0)), talk.prompt(at(1))];
    put(jsonl(rows), at(1));
    await talk.poll(at(1, 5));
    await talk.poll(at(31));
    rows.push(talk.prompt(at(40)));
    put(jsonl([...rows, talk.prompt(at(41))]), at(41));
    await talk.poll(at(41, 5));
    put(jsonl(rows), at(42));
    await talk.poll(at(42, 5));
    await talk.poll(at(80));
    expect(storedOf("session.integrity")).toHaveLength(2);
  });

  it("does not store rows again when one before the last was replaced by a newer one", async () => {
    const begun = talk.begin(at(0));
    const rows = [talk.prompt(at(1)), talk.prompt(at(2)), talk.prompt(at(3))];
    put(jsonl([...begun, ...rows]), at(3));
    await talk.poll(at(3, 5));
    const before = prompts();
    // The new row is longer and written later than every row that was read.
    put(jsonl([...begun, { ...talk.prompt(at(4)), note: "x".repeat(40) }, ...rows.slice(1), talk.prompt(at(5))]), at(5));
    await talk.poll(at(5, 5));
    expect(prompts()).toEqual([...before, at(5)]);
  });
});

describe("the end of a session", () => {
  const STATE: Record<string, string> = { codex: "codex-tail.json", antigravity: "antigravity-tail.json" };
  const passed = {
    codex: [
      { timestamp: at(1), type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "t", arguments: '{"cmd":"npm test"}' } },
      { timestamp: at(1), type: "response_item", payload: { type: "function_call_output", call_id: "t", output: "Process exited with code 0\nOutput:\nok" } },
    ],
    antigravity: [
      { type: "PLANNER_RESPONSE", created_at: at(1), tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }] },
      { type: "GENERIC", status: "DONE", created_at: at(1), content: "Command exited with code 0." },
    ],
  };
  const editArgs = { TargetFile: "/w/a.txt", TargetContent: "a", ReplacementContent: "b" };
  const editRequest = {
    codex: { timestamp: at(2), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "p", input: "x" } },
    antigravity: { type: "PLANNER_RESPONSE", created_at: at(2), tool_calls: [{ name: "replace_file_content", args: editArgs }] },
  };

  it.each(["codex", "antigravity"] as const)(
    "counts an edit without a result also when the receipt is earned again (%s)",
    async (agent) => {
      const talk = TRANSCRIPTS[agent]!();
      mkdirSync(dirname(talk.path), { recursive: true });
      writeFileSync(talk.path, jsonl([...talk.begin(at(0)), ...passed[agent], editRequest[agent]]));
      await talk.poll(at(2, 5));
      const file = join(stateDir, STATE[agent]!);
      const state = JSON.parse(readFileSync(file, "utf8")) as { files: Record<string, { receipt?: unknown }> };
      for (const entry of Object.values(state.files)) delete entry.receipt; // as an older build left it
      writeFileSync(file, JSON.stringify(state));
      await talk.poll(at(25 * 60));
      expect(storedOf("session.integrity").at(-1)).toMatchObject({
        receipt: { status: "stale_verification", editCalls: 1 },
      });
    },
  );

  /** Read with the newest build, then saved the way a build that kept no receipt did. */
  const readByAnOlderBuild = async (agent: "codex" | "antigravity") => {
    const talk = TRANSCRIPTS[agent]!();
    mkdirSync(dirname(talk.path), { recursive: true });
    const rows = [...talk.begin(at(0)), ...passed[agent]];
    writeFileSync(talk.path, jsonl([...rows, editRequest[agent], talk.prompt(at(3))]));
    await talk.poll(at(3, 5));
    const file = join(stateDir, STATE[agent]!);
    const state = JSON.parse(readFileSync(file, "utf8")) as { files: Record<string, { receipt?: unknown }> };
    for (const entry of Object.values(state.files)) delete entry.receipt;
    writeFileSync(file, JSON.stringify(state));
    return { talk, rows };
  };

  it.each(["codex", "antigravity"] as const)(
    "has no receipt when the rows of an older build were cut before they were counted again (%s)",
    async (agent) => {
      const { talk, rows } = await readByAnOlderBuild(agent);
      writeFileSync(talk.path, jsonl(rows));
      for (const minute of [4, 40]) await talk.poll(at(minute));
      expect(storedOf("session.integrity")).toEqual([]);
    },
  );

  it.each(["codex", "antigravity"] as const)(
    "has no receipt when they were emptied out before they were counted again (%s)",
    async (agent) => {
      const { talk } = await readByAnOlderBuild(agent);
      writeFileSync(talk.path, "");
      await talk.poll(at(4));
      writeFileSync(talk.path, jsonl([...talk.begin(at(0)), talk.prompt(at(5))]));
      for (const minute of [6, 40]) await talk.poll(at(minute));
      expect(storedOf("session.integrity")).toEqual([]);
    },
  );

  it.each(["codex", "antigravity"] as const)("is not told by an older copy (%s)", async (agent) => {
    const talk = TRANSCRIPTS[agent]!();
    const copy = talk.path
      .replace("/2026/12/01/", "/2026/12/02/")
      .replace("/antigravity/", "/antigravity-2/");
    for (const path of [talk.path, copy]) mkdirSync(dirname(path), { recursive: true });
    const early = [...talk.begin(at(0)), ...passed[agent]];
    writeFileSync(talk.path, jsonl([...early, editRequest[agent], talk.prompt(at(3))]));
    writeFileSync(copy, jsonl([...early, { ...talk.prompt(at(1)), note: "x".repeat(2000) }])); // older, though longer
    for (const minute of [4, 40, 41]) await talk.poll(at(minute));
    expect(storedOf("session.integrity")).toMatchObject([{ receipt: { status: "stale_verification" } }]);
  });
});

describe("codex", () => {
  const talk = (): Transcript => TRANSCRIPTS.codex!();

  it("counts a copy of a transcript once, and ends its session once", async () => {
    const { path, begin, prompt, poll } = talk();
    mkdirSync(dirname(path), { recursive: true });
    const rows = [...begin(at(0)), prompt(at(1))];
    writeFileSync(path, jsonl(rows));
    writeFileSync(join(dirname(path), `${basename(path, ".jsonl")} copy.jsonl`), jsonl(rows));
    writeFileSync(join(dirname(path), `${basename(path, ".jsonl")} (1).jsonl`), jsonl(rows.slice(0, -1)));
    await poll(at(1, 5));
    await poll(at(40));
    const ids = (kind: SessionEvent["kind"]) => new Set(storedOf(kind).map((event) => event.eventId));
    expect(ids("session.start").size).toBe(1);
    expect(ids("session.prompt").size).toBe(2);
    expect(storedOf("session.integrity")).toHaveLength(1);
  });

  it("ends its session by the longer copy when both end in the same millisecond", async () => {
    const { path, begin, prompt, poll } = talk();
    mkdirSync(dirname(path), { recursive: true });
    const changes = { "a.ts": { type: "add", content: "a" } };
    const patch = {
      timestamp: at(1),
      type: "event_msg",
      payload: { type: "patch_apply_end", call_id: "p", success: true, changes },
    };
    const rows = [...begin(at(0)), prompt(at(1)), patch];
    writeFileSync(path, jsonl(rows));
    writeFileSync(join(dirname(path), `${basename(path, ".jsonl")} (1).jsonl`), jsonl(rows.slice(0, -1)));
    await poll(at(1, 5));
    await poll(at(40));
    expect(storedOf("session.integrity")).toMatchObject([{ receipt: { editCalls: 1 } }]);
  });

  it("stores a patch once that was approved after more than a day", async () => {
    const { path, begin, poll } = talk();
    mkdirSync(dirname(path), { recursive: true });
    const row = (timestamp: string, type: string, payload: object) => ({ timestamp, type, payload });
    const request = { type: "custom_tool_call", name: "apply_patch", call_id: "p", input: "x" };
    writeFileSync(path, jsonl([...begin(at(0)), row(at(1), "response_item", request)]));
    await poll(at(1, 5));
    await poll(at(40));
    await poll(at(26 * 60));
    await poll(at(26 * 60, 5));
    const ends = [{ receipt: { editCalls: 1 } }, { receipt: { editCalls: 1 } }];
    expect(storedOf("tool.call")).toMatchObject([{ toolName: "ApplyPatch", at: at(1) }]);
    expect(storedOf("tool.call")[0]).not.toHaveProperty("errored");
    expect(storedOf("session.integrity")).toMatchObject(ends);
    const changes = { "a.ts": { type: "add", content: "a" } };
    const applied = { type: "patch_apply_end", call_id: "p", success: true, changes };
    appendFileSync(path, jsonl([row(at(27 * 60), "event_msg", applied)]));
    await poll(at(27 * 60, 5));
    await poll(at(28 * 60));
    expect(storedOf("tool.call")).toHaveLength(1);
    expect(storedOf("session.integrity").at(-1)).toMatchObject({ receipt: { editCalls: 1 } });
  });

  it("gives no commit of a later day to a session that was killed in the middle of a row", async () => {
    const { path, begin, prompt, poll } = talk();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, jsonl(begin(at(0))));
    await poll(at(0, 5));
    appendFileSync(path, JSON.stringify(prompt(at(1))).slice(0, 40));
    utimesSync(path, new Date(at(1)), new Date(at(1)));
    await poll(at(1, 5));
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "of a later day"], { cwd: repo });
    await poll(at(3 * 24 * 60));
    expect(storedOf("session.integrity")).toHaveLength(1);
    expect(storedOf("session.delta")).toEqual([]);
  });

  it("ends a session once whose killed script had reported its work", async () => {
    const { path, begin, poll } = talk();
    mkdirSync(dirname(path), { recursive: true });
    const row = (timestamp: string, type: string, payload: object) => ({ timestamp, type, payload });
    const command = ["/bin/bash", "-lc", "npm test"];
    const item = { type: "CommandExecution", id: "exec-1", command, exit_code: 0 };
    writeFileSync(path, jsonl([
      ...begin(at(0)),
      row(at(1), "response_item", { type: "custom_tool_call", name: "exec", call_id: "s", input: "x" }),
      row(at(2), "event_msg", { type: "item_completed", item }),
    ]));
    for (const minute of [3, 40, 26 * 60, 27 * 60]) await poll(at(minute));
    expect(storedOf("tool.call")).toMatchObject([{ toolName: "Shell", errored: false }]);
    expect(storedOf("session.integrity")).toHaveLength(1);
  });

  it("keeps the id of a held call when a cut puts another call in its place", async () => {
    const { path, begin, call, poll } = talk();
    mkdirSync(dirname(path), { recursive: true });
    const second = JSON.parse(JSON.stringify(call(at(2))).replace('"c"', '"d"')) as object;
    const answer = (call_id: string) => ({
      timestamp: at(3),
      type: "response_item",
      payload: { type: "function_call_output", call_id, output: "Process exited with code 0" },
    });
    writeFileSync(path, jsonl([...begin(at(0)), call(at(1))]));
    await poll(at(1, 5));
    writeFileSync(path, jsonl(begin(at(0))));
    await poll(at(1, 10));
    appendFileSync(path, jsonl([second, answer("c"), answer("d")]));
    await poll(at(3, 5));
    const calls = storedOf("tool.call");
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map((event) => event.eventId)).size).toBe(2);
  });

  it("reads a file that another conversation took over from its first row", async () => {
    const { path, begin, prompt, poll } = talk();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, jsonl([...begin(at(0)), prompt(at(1)), prompt(at(2))]));
    await poll(at(2, 5));
    writeFileSync(path, jsonl(begin(at(1), OTHER_ID)));
    await poll(at(3));
    await poll(at(3, 5));
    expect(storedOf("session.start").map((event) => event.sessionId)).toEqual([ID, OTHER_ID]);
    expect(storedOf("session.prompt").at(-1)).toMatchObject({ sessionId: OTHER_ID, at: at(1) });
  });

  it("logs a stuck transcript once", async () => {
    const { path, begin, poll } = talk();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, jsonl(begin(at(0))));
    await poll(at(0, 5));
    truncateSync(path, 65 * 1024 * 1024); // one row without an end, longer than a read
    const error = vi.mocked(console.error);
    error.mockClear();
    for (const second of [10, 20, 30]) await poll(at(0, second));
    expect(error.mock.calls.filter(([text]) => String(text).includes("no line boundary"))).toHaveLength(1);
  });
});

describe("antigravity", () => {
  const CHILD = "aaaaaaaa-0cea-4492-a137-e55d0be08fee";
  const root = (): string => join(sandbox, "antigravity");
  const poll = (nowIso: string): Promise<number> =>
    pollAntigravityOnce({ antigravityDirs: [root()], collectorDirectory: stateDir, nowIso });

  function write(id: string, rows: object[]): string {
    const logs = join(root(), "brain", id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "transcript.jsonl"), jsonl(rows));
    return join(root(), "brain", id);
  }
  const prompt = (created_at: string) => ({ type: "USER_INPUT", created_at });

  it("ends a session once that is found days after it was killed during a call", async () => {
    const check = { name: "run_command", args: { CommandLine: "npm test" } };
    write(ID, [
      prompt(at(0)),
      { type: "PLANNER_RESPONSE", created_at: at(1), tool_calls: [check] },
      { type: "GENERIC", status: "RUNNING", created_at: at(1) },
    ]);
    for (const second of [0, 5, 10]) await poll(at(3 * 24 * 60, second));
    expect(storedOf("tool.call")).toHaveLength(1);
    expect(storedOf("session.integrity")).toHaveLength(1);
  });

  it.each([
    ["its time", { created_at: at(2) }],
    ["no time", {}],
  ])("reads on after a day behind a call that never ended, with %s on its rows", async (_name, when) => {
    const check = { name: "run_command", args: { CommandLine: "npm test" } };
    const row = { type: "GENERIC", ...when };
    const folder = write(ID, [
      prompt(at(0)),
      { type: "PLANNER_RESPONSE", created_at: at(1), tool_calls: [check] },
      { ...row, status: "RUNNING" },
      { ...row, status: "DONE", content: "Command exited with code 0." },
    ]);
    utimesSync(join(folder, ".system_generated", "logs", "transcript.jsonl"), new Date(at(2)), new Date(at(2)));
    for (const minute of [3, 32, 24 * 60 + 2, 24 * 60 + 3]) await poll(at(minute));
    expect(storedOf("tool.call")).toMatchObject([{ errored: false, verificationPassed: true }]);
    const passes = storedOf("session.integrity").map((event) => event.receipt.verificationRunsPassed);
    expect(passes).toEqual([0, 1]);
  });

  it("reads on behind a running call that more rows follow than one poll reads", async () => {
    write(ID, [
      prompt(at(0)),
      { type: "GENERIC", status: "RUNNING", created_at: at(0) },
      ...Array.from({ length: 500 }, () => ({ type: "OTHER" })),
      prompt(at(1)),
    ]);
    await poll(at(1, 5));
    await poll(at(1, 10));
    expect(prompts()).toEqual([at(0), at(1)]);
  });

  it("credits an ended session with no later commit when the append at its release fails", async () => {
    const check = { name: "run_command", args: { CommandLine: "npm test" } };
    write(ID, [
      prompt(at(0)),
      { type: "PLANNER_RESPONSE", created_at: at(1), tool_calls: [check] },
      { type: "GENERIC", status: "RUNNING", created_at: at(1) },
    ]);
    openSummaries(ID).close();
    await poll(at(1, 5));
    await poll(at(32));
    expect(storedOf("session.delta")).toHaveLength(1);
    await withFailingAppends(stateDir, () => poll(at(24 * 60 + 2)));
    await poll(at(24 * 60 + 3));
    expect(storedOf("tool.call")).toHaveLength(1);
    expect(storedOf("session.delta")).toHaveLength(1);
  });

  function openSummaries(conversation = CHILD): DatabaseSync {
    const db = new DatabaseSync(join(root(), "conversation_summaries.db"));
    db.exec(
      "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, status TEXT)",
    );
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, 1, 'IDLE')").run(
      conversation,
      JSON.stringify([pathToFileURL(repo).href]),
      conversation === ID ? null : ID,
    );
    return db;
  }

  // Root may search any folder, so the mode bits prove nothing there.
  it.skipIf(process.getuid?.() === 0)(
    "keeps its place in a conversation whose folder cannot be searched for a tick",
    async () => {
      const folder = write(ID, [prompt(at(0))]);
      await poll(at(0, 5));
      chmodSync(folder, 0o000);
      await poll(at(0, 10)).finally(() => chmodSync(folder, 0o755));
      await poll(at(0, 15));
      expect(prompts()).toEqual([at(0)]);
    },
  );

  it("waits for the parent and repository of a new conversation while the summaries are locked", async () => {
    write(CHILD, [prompt(at(0))]);
    const db = openSummaries();
    db.exec("BEGIN EXCLUSIVE");
    await poll(at(0, 5));
    expect(stored()).toEqual([]);
    db.exec("COMMIT");
    db.close();
    await poll(at(0, 10));
    expect(storedOf("session.start")).toMatchObject([{ parentSessionId: ID, repoLabel: "repo" }]);
  });

  it("keeps the lineage that leads through a vanished parent while the summaries are locked", async () => {
    write(CHILD, [prompt(at(0))]);
    const db = openSummaries();
    await poll(at(0, 5));
    const file = join(stateDir, "antigravity-tail.json");
    const known = { inferredParents: { [ID]: OTHER_ID }, inferredCwds: { [ID]: repo } };
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...known }));
    db.exec("BEGIN EXCLUSIVE");
    await poll(at(0, 10));
    db.exec("COMMIT");
    db.close();
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject(known);
  });

  it("does not wait for locked summaries for good", async () => {
    write(CHILD, [prompt(at(0))]);
    const db = openSummaries();
    db.exec("BEGIN EXCLUSIVE");
    await poll(at(0, 5));
    await poll(at(5, 4));
    expect(stored()).toEqual([]);
    await poll(at(5, 5));
    expect(storedOf("session.start")).toHaveLength(1);
    db.exec("COMMIT");
    db.close();
  });

  it("knows the parent of a child whose transcript appears many ticks after the call", async () => {
    write(ID, [
      prompt(at(0)),
      { type: "PLANNER_RESPONSE", created_at: at(0, 1), tool_calls: [{ name: "invoke_subagent", args: {} }] },
      { type: "GENERIC", created_at: at(0, 2), status: "DONE", content: { conversationId: CHILD } },
    ]);
    for (const second of [5, 10, 15, 20]) await poll(at(0, second));
    write(CHILD, [prompt(at(0, 21))]);
    await poll(at(0, 25));
    expect(storedOf("session.start").find((event) => event.sessionId === CHILD)).toMatchObject({
      parentSessionId: ID,
      depth: 1,
    });
  });

  describe("calls that one response made side by side", () => {
    const test = { name: "run_command", args: { CommandLine: "npm test" } };
    const lint = { name: "run_command", args: { CommandLine: "npm run lint" } };
    const passed = { status: "DONE", content: "Command exited with code 0." };
    const failed = { status: "DONE", content: "Command exited with code 1." };

    const spawn = { name: "invoke_subagent", args: {} };
    const edit = {
      name: "replace_file_content",
      args: { TargetFile: "/w/a.txt", TargetContent: "a", ReplacementContent: "b" },
    };

    async function run(calls: object[], results: object[], after: object[] = [], tickEach = false) {
      const rows = [
        prompt(at(0)),
        { type: "PLANNER_RESPONSE", step_index: 1, created_at: at(0, 1), tool_calls: calls },
        ...results.map((row, i) => ({ type: "GENERIC", step_index: i + 2, created_at: at(0, 2 + i), ...row })),
        ...after,
      ];
      for (let end = tickEach ? 1 : rows.length; end <= rows.length; end += 1) {
        write(ID, rows.slice(0, end));
        await poll(at(0, 30));
      }
      return storedOf("tool.call").map((call) => call.errored);
    }

    it("have no known result when their results differ", async () => {
      expect(await run([test, lint], [passed, failed])).toEqual([undefined, undefined]);
    });

    it.each([false, true])("have one when all results are the same (a restart after each row: %s)", async (tickEach) => {
      expect(await run([test, lint], [failed, failed], [], tickEach)).toEqual([true, true]);
      expect(storedOf("tool.call")[0]).not.toHaveProperty("durationMs"); // whose end is which is unknown
    });

    it.each([false, true])("take the last row of a step for its result (a restart after each row: %s)", async (tickEach) => {
      const again = { step_index: 2, ...passed };
      expect(await run([test, lint], [failed, again], [], tickEach)).toEqual([]);
      const last = { step_index: 3, ...passed };
      expect(await run([test, lint], [failed, again, last], [], tickEach)).toEqual([false, false]);
    });

    it("have the result that a later row than the running one gives", async () => {
      expect(await run([test], [{ status: "RUNNING" }, { step_index: 2, ...passed }])).toEqual([false]);
    });

    it("wait for the result of a call without a name too", async () => {
      expect(await run([{}, test], [passed])).toEqual([]);
      expect(await run([{}, test], [passed], [prompt(at(1))])).toEqual([undefined]);
    });

    it.each([
      ["whole", 0, [failed, failed], [true, true]],
      ["without the call it had stored", 1, [failed], [undefined]],
    ])("are read on from the state of an older build, %s", async (_name, taken, results, errored) => {
      await run([test, lint], []);
      const file = join(stateDir, "antigravity-tail.json");
      const state = JSON.parse(readFileSync(file, "utf8")) as { files: Record<string, { pendingToolCalls: { batchSize?: number }[] }> };
      for (const entry of Object.values(state.files)) {
        entry.pendingToolCalls.splice(0, taken);
        for (const call of entry.pendingToolCalls) delete call.batchSize;
      }
      writeFileSync(file, JSON.stringify(state));
      expect(await run([test, lint], results)).toEqual(errored);
    });

    const named = { status: "DONE", content: { conversationId: CHILD } };
    it.each([
      ["as many rows name one as calls began one", [named, passed], [], CHILD],
      ["more rows name one", [named, named], [], undefined],
      ["a result is missing", [named], [prompt(at(1))], undefined],
    ])("have the conversation they began when %s", async (_name, results, after, child) => {
      await run([spawn, test], results, after, true);
      expect(storedOf("tool.call").map((call) => call.spawnedSessionId)).toEqual([child, undefined]);
    });

    it.each([
      [at(0, 2), 1000],
      [at(0), undefined],
      [at(24 * 60, 2), undefined],
    ])("last until the only result, at %s", async (created_at, durationMs) => {
      await run([test], [{ ...passed, created_at }]);
      expect(storedOf("tool.call").map((call) => call.durationMs)).toEqual([durationMs]);
    });

    it("changed no file for certain when an edit got no result", async () => {
      expect(await run([edit], [], [prompt(at(1))])).toEqual([undefined]);
      for (const field of ["linesAdded", "fileId"]) expect(storedOf("tool.call")[0]).not.toHaveProperty(field);
    });

    it("keep their ids when a cut puts another call in the place of a held one", async () => {
      await run([test], []);
      write(ID, [prompt(at(0))]);
      await poll(at(0, 30));
      const row = { step_index: 3, created_at: at(0, 9) };
      write(ID, [
        prompt(at(0)),
        { type: "PLANNER_RESPONSE", ...row, tool_calls: [lint] },
        { type: "GENERIC", ...row, step_index: 4, ...passed },
      ]);
      await poll(at(0, 30));
      const calls = storedOf("tool.call");
      expect(calls.map((call) => call.errored)).toEqual([undefined, false]);
      expect(new Set(calls.map((call) => call.eventId)).size).toBe(2);
    });

    it("are waited for with half a row behind them", async () => {
      const logs = join(write(ID, []), ".system_generated", "logs", "transcript.jsonl");
      const rows = [
        prompt(at(0)),
        { type: "PLANNER_RESPONSE", created_at: at(0, 1), tool_calls: [test] },
      ];
      const row = { type: "GENERIC", created_at: at(0, 1) };
      writeFileSync(logs, `${jsonl([...rows, { ...row, status: "RUNNING" }])}{"type"`);
      await poll(at(0, 5));
      writeFileSync(logs, jsonl([...rows, { ...row, ...passed }]));
      await poll(at(0, 10));
      expect(storedOf("tool.call")).toMatchObject([{ errored: false }]);
    });

    it("are stored without a result when one of them got none", async () => {
      expect(await run([test, lint], [passed])).toEqual([]);
      expect(await run([test, lint], [passed], [prompt(at(1))])).toEqual([undefined, undefined]);
    });

    it("are stored at once when the result comes in a later row of the same step", async () => {
      expect(
        await run([test], [{ status: "RUNNING" }, { step_index: 2, ...passed }]),
      ).toEqual([false]);
    });

    it("do not take the late result of an earlier response for their own", async () => {
      const next = { type: "PLANNER_RESPONSE", step_index: 3, created_at: at(0, 5), tool_calls: [lint] };
      const row = { type: "GENERIC", created_at: at(0, 6) };
      expect(
        await run([test], [{ status: "RUNNING" }], [
          next,
          { ...row, step_index: 2, ...failed },
          { ...row, step_index: 4, ...passed },
        ]),
      ).toEqual([undefined, false]);
    });
  });
});
