/**
 * Claude Code writes one model reply as several transcript rows, one per content
 * block, and every row carries the usage of the whole reply. These tests hold the
 * reader to one count per reply, however its rows are spread over hook runs.
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { subagentKeyOf, type ToolCallEvent } from "@seorak/types";
import { parseClaudeCodeHook } from "../src/adapters/claude-code.ts";
import { checkEmittable } from "../src/append.ts";
import { newCountedEventId } from "../src/hook-events/envelope.ts";
import { toToolCall } from "../src/hooks.ts";
import { writeSessionCursor } from "../src/session-cursors.ts";

const SESSION = "11111111-2222-4333-8444-555555555555";
const MODEL = "claude-opus-5-5";

let dir: string;
let transcript: string;
let savedDir: string | undefined;
let rows = 0;

beforeEach(() => {
  savedDir = process.env.SEORAK_DIR;
  dir = mkdtempSync(join(tmpdir(), "seorak-replies-"));
  process.env.SEORAK_DIR = join(dir, "state");
  transcript = join(dir, `${SESSION}.jsonl`);
  writeFileSync(transcript, "", "utf8");
  rows = 0;
});

afterEach(() => {
  if (savedDir === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = savedDir;
  rmSync(dir, { recursive: true, force: true });
});

/** Input, output, cache read, cache write. */
type Usage = readonly [number, number, number, number];

/** One assistant row, as Claude Code writes it. */
function row(
  replyId: string | undefined,
  usage: Usage,
  uuid = `row-${++rows}`,
  extra: Record<string, unknown> = {},
): string {
  return `${JSON.stringify({
    ...extra,
    type: "assistant",
    uuid,
    message: {
      ...(replyId === undefined ? {} : { id: replyId }),
      model: MODEL,
      content: [],
      usage: {
        input_tokens: usage[0],
        output_tokens: usage[1],
        cache_read_input_tokens: usage[2],
        cache_creation_input_tokens: usage[3],
      },
    },
  })}\n`;
}

const write = (...lines: string[]): void => appendFileSync(transcript, lines.join(""), "utf8");

const prompt = (): string =>
  `${JSON.stringify({ type: "user", uuid: `row-${++rows}`, message: { content: "x" } })}\n`;

/** The row that answers a tool call, with whatever else the person or the agent wrote. */
const toolResult = (...more: unknown[]): string =>
  `${JSON.stringify({
    type: "user",
    uuid: `row-${++rows}`,
    message: { content: [{ type: "tool_result", content: "x" }, ...more] },
  })}\n`;

/** Appends to a file under the session's own folder, as Claude Code does for a subagent. */
function writeSubagent(path: string, ...lines: string[]): void {
  const file = join(dir, SESSION, "subagents", path);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, lines.join(""), "utf8");
}

/** What the tool-use hook stores for one call, of the main agent or of a subagent. The
 *  hook input names the main transcript for both. */
function call(agentId?: string): ToolCallEvent {
  const input = parseClaudeCodeHook({
    hook_event_name: "PostToolUse",
    session_id: SESSION,
    transcript_path: transcript,
    tool_name: "Read",
    ...(agentId === undefined ? {} : { agent_id: agentId, agent_type: "general-purpose" }),
  });
  const event = input && toToolCall(input);
  if (event?.kind !== "tool.call") throw new Error("the hook built no tool.call");
  checkEmittable(event);
  return event;
}

const tokens = (event: ToolCallEvent): Usage => [
  event.inputTokens,
  event.outputTokens,
  event.cacheReadTokens,
  event.cacheWriteTokens,
];

const REPLY: Usage = [3, 200, 40_000, 1_000];

describe("one reply counts once", () => {
  it("however many rows it was written as", () => {
    write(row("msg_a", REPLY), row("msg_a", REPLY), row("msg_a", REPLY));
    const event = call();
    expect(tokens(event)).toEqual(REPLY);
    expect(event.models).toMatchObject([{ model: MODEL, outputTokens: 200, cacheReadTokens: 40_000 }]);
    // 3 * $4 + 200 * $20 + 40,000 * $0.20 + 1,000 * $5, per million.
    expect(event.costUsd).toBeCloseTo(0.017012, 9);
  });

  it("when a later call reads the rest of its rows", () => {
    write(row("msg_a", REPLY), row("msg_a", REPLY));
    expect(tokens(call())).toEqual(REPLY);
    write(row("msg_a", REPLY));
    const second = call();
    expect(tokens(second)).toEqual([0, 0, 0, 0]);
    expect(second.costUsd).toBe(0);
    expect(second.models).toEqual([
      {
        model: MODEL,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
      },
    ]);
    write(row("msg_a", REPLY), row("msg_b", [1, 20, 41_000, 300]));
    expect(tokens(call())).toEqual([1, 20, 41_000, 300]);
  });

  it("with the largest value of each field, whichever row and whichever call brings it", () => {
    write(row("msg_a", [3, 1, 40_000, 1_000]), row("msg_a", [3, 90, 40_000, 1_000]));
    expect(tokens(call())).toEqual([3, 90, 40_000, 1_000]);
    write(
      row("msg_a", [3, 200, 40_000, 1_000]),
      row("msg_a", [3, 150, 0, 0]),
      row("msg_a", [3, 201, 40_000, 1_000]),
    );
    expect(tokens(call())).toEqual([0, 111, 0, 0]);
  });

  it("and another reply with the same numbers counts too", () => {
    write(row("msg_a", REPLY), row("msg_b", REPLY));
    expect(tokens(call())).toEqual([6, 400, 80_000, 2_000]);
    write(row("msg_c", REPLY));
    expect(tokens(call())).toEqual(REPLY);
  });

  it("and a row that names no reply counts in full", () => {
    write(row(undefined, REPLY), row(undefined, REPLY));
    expect(tokens(call())).toEqual([6, 400, 80_000, 2_000]);
    write(row(undefined, REPLY));
    expect(tokens(call())).toEqual(REPLY);
  });

  it("when the file has to be read from its start again", () => {
    write(row("msg_a", [3, 90, 40_000, 1_000], "early"), row("msg_a", REPLY, "anchor"));
    expect(tokens(call())).toEqual(REPLY);
    // Another first row moves every byte offset, so the saved one no longer fits.
    writeFileSync(
      transcript,
      `${JSON.stringify({ type: "summary", summary: "x" })}\n` +
        row("msg_a", [3, 90, 40_000, 1_000], "early") +
        row("msg_a", REPLY, "anchor") +
        row("msg_a", REPLY),
      "utf8",
    );
    expect(tokens(call())).toEqual([0, 0, 0, 0]);
    write(row("msg_b", [1, 20, 41_000, 300]));
    expect(tokens(call())).toEqual([1, 20, 41_000, 300]);
  });

  it.each([
    ["a bare row id", () => "anchor"],
    ["a row id and an offset", (offset: number) => JSON.stringify({ uuid: "anchor", lastByteOffset: offset })],
  ])("after a version that saved its place as %s", (_name, saved) => {
    const before = row("msg_a", REPLY, "early");
    write(before, row("msg_a", REPLY, "anchor"));
    writeSessionCursor("transcript", SESSION, saved(Buffer.byteLength(before)));
    write(row("msg_a", [3, 210, 40_000, 1_000]), row("msg_b", [1, 20, 41_000, 300]));
    expect(tokens(call())).toEqual([1, 30, 41_000, 300]);
  });
});

describe("a subagent's replies", () => {
  const FIRST: Usage = [2, 30, 500, 60];
  const SECOND: Usage = [1, 5, 600, 7];

  it("count from its own file, and the main agent's from the main one", () => {
    write(prompt(), row("msg_main", REPLY));
    writeSubagent("agent-a1.jsonl", prompt(), row("msg_1", FIRST), row("msg_1", FIRST));
    expect(tokens(call("a1"))).toEqual(FIRST);
    expect(tokens(call())).toEqual(REPLY);
    writeSubagent("agent-a1.jsonl", row("msg_1", FIRST), row("msg_2", SECOND));
    expect(tokens(call())).toEqual([0, 0, 0, 0]);
    expect(tokens(call("a1"))).toEqual(SECOND);
  });

  it("count for each subagent on its own, an agent of a workflow too", () => {
    writeSubagent("agent-a1.jsonl", prompt(), row("msg_1", FIRST));
    writeSubagent("workflows/wf_1/agent-a2.jsonl", prompt(), row("msg_2", SECOND));
    writeSubagent("workflows/wf_2/agent-a3.jsonl", prompt(), row("msg_3", REPLY));
    expect(tokens(call("a3"))).toEqual(REPLY);
    expect(tokens(call("a1"))).toEqual(FIRST);
    expect(tokens(call("a2"))).toEqual(SECOND);
    expect(tokens(call("a2"))).toEqual([0, 0, 0, 0]);
  });

  it("leave out the launching reply that a forked subagent's file starts with", () => {
    write(prompt(), row("msg_main", REPLY));
    writeSubagent("agent-a1.jsonl", row("msg_main", REPLY));
    expect(call("a1").models).toBeUndefined();
    writeSubagent("agent-a1.jsonl", prompt(), row("msg_1", FIRST));
    expect(tokens(call("a1"))).toEqual(FIRST);
    expect(tokens(call())).toEqual(REPLY);
  });

  it("count from the first row on when the file goes on with a subagent that was at work", () => {
    writeSubagent("agent-a1.jsonl", row("msg_1", FIRST), toolResult());
    expect(tokens(call("a1"))).toEqual(FIRST);
    writeSubagent("agent-a1.jsonl", row("msg_2", SECOND), toolResult());
    expect(tokens(call("a1"))).toEqual(SECOND);
  });

  it("leave out a fork's launching reply when the first prompt also answers its call", () => {
    writeSubagent("agent-a1.jsonl", row("msg_main", REPLY), toolResult({ type: "text", text: "x" }));
    writeSubagent("agent-a1.jsonl", row("msg_1", FIRST));
    expect(tokens(call("a1"))).toEqual(FIRST);
  });

  it("are unknown while its file is missing, and count once it is there", () => {
    write(prompt(), row("msg_main", REPLY));
    const early = call("a1");
    expect(tokens(early)).toEqual([0, 0, 0, 0]);
    expect(early.models).toBeUndefined();
    writeSubagent("agent-a1.jsonl", prompt(), row("msg_1", FIRST));
    expect(tokens(call("a1"))).toEqual(FIRST);
    expect(tokens(call())).toEqual(REPLY);
  });

  it.each(["x/../other", "mate@crew", "a".repeat(129)])(
    "are unknown when its id cannot name a file: %j",
    (id) => {
      write(prompt(), row("msg_main", REPLY));
      writeSubagent("other.jsonl", prompt(), row("msg_1", FIRST));
      const unknown = call(id);
      expect(tokens(unknown)).toEqual([0, 0, 0, 0]);
      expect(unknown.models).toBeUndefined();
      expect(tokens(call())).toEqual(REPLY);
    },
  );
});

describe("a forked session", () => {
  const PARENT = "99999999-2222-4333-8444-555555555555";
  const GRANDPARENT = "88888888-2222-4333-8444-555555555555";
  /** A row that the fork copied: it names the session that asked for the reply. */
  const copied = (from: string, replyId: string, usage: Usage): string =>
    row(replyId, usage, undefined, { sessionId: SESSION, requestSessionId: from });
  const own = (replyId: string, usage: Usage): string =>
    row(replyId, usage, undefined, { sessionId: SESSION });

  it("leaves the replies it copied to the session that asked for them", () => {
    write(copied(PARENT, "msg_p1", REPLY), copied(PARENT, "msg_p1", REPLY), prompt());
    write(own("msg_f1", [1, 20, 41_000, 300]));
    expect(tokens(call())).toEqual([1, 20, 41_000, 300]);
    write(own("msg_f2", [2, 30, 42_000, 400]));
    expect(tokens(call())).toEqual([2, 30, 42_000, 400]);
  });

  it("also those that its parent had copied before", () => {
    write(copied(GRANDPARENT, "msg_g1", REPLY), copied(PARENT, "msg_p1", REPLY), prompt());
    write(own("msg_f1", [1, 20, 41_000, 300]));
    expect(tokens(call())).toEqual([1, 20, 41_000, 300]);
  });

  it("leaves out what a subagent had done for the parent when the person branched", () => {
    const done = (replyId: string, usage: Usage): string =>
      row(replyId, usage, undefined, { sessionId: PARENT });
    writeSubagent("agent-a1.jsonl", prompt(), done("msg_1", REPLY), done("msg_2", REPLY));
    writeSubagent("agent-a1.jsonl", own("msg_3", [1, 20, 41_000, 300]));
    expect(tokens(call("a1"))).toEqual([1, 20, 41_000, 300]);
    writeSubagent("agent-a1.jsonl", own("msg_4", [2, 30, 42_000, 400]));
    expect(tokens(call("a1"))).toEqual([2, 30, 42_000, 400]);
  });

  it("counts a reply whose row names the session itself", () => {
    write(row("msg_f1", REPLY, undefined, { sessionId: SESSION, requestSessionId: SESSION }));
    expect(tokens(call())).toEqual(REPLY);
  });
});

describe("a call that reads nothing new", () => {
  it("is measured, with the model of the reply that an earlier call read", () => {
    write(row("msg_a", REPLY));
    call();
    const parallel = call();
    expect(tokens(parallel)).toEqual([0, 0, 0, 0]);
    expect(parallel.models).toMatchObject([{ model: MODEL, inputTokens: 0, outputTokens: 0 }]);
  });

  it("stays unknown when no earlier call read a reply", () => {
    write(prompt());
    expect(call().models).toBeUndefined();
  });

  it("stays unknown when the file no longer has the place that was saved", () => {
    write(row("msg_a", REPLY));
    call();
    writeFileSync(transcript, row("msg_b", REPLY), "utf8");
    expect(call().models).toBeUndefined();
  });
});

describe("the id of a tool.call says how its usage was counted", () => {
  const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

  it("for the main agent", () => {
    write(row("m1", [3, 20, 9000, 400]));
    expect(call().eventId).toMatch(new RegExp(`^u2-${UUID}$`));
  });

  it("and for a subagent also which one it was", () => {
    writeSubagent("agent-a1.jsonl", prompt(), row("s1", [4, 1, 0, 12_000]));
    writeSubagent("agent-b2.jsonl", prompt(), row("s2", [5, 2, 0, 11_000]));

    const [first, again, other] = [call("a1"), call("a1"), call("b2")].map((event) => {
      expect(event.eventId).toMatch(new RegExp(`^u2-s[0-9a-f]{8}-${UUID}$`));
      return subagentKeyOf(event.eventId);
    });

    expect(again).toBe(first);
    expect(other).not.toBe(first);
  });

  it("in a way that nobody can find out by trying names, for a teammate's id holds its name", () => {
    writeSubagent("agent-reviewer.jsonl", prompt(), row("s1", [4, 1, 0, 12_000]));
    const here = subagentKeyOf(call("reviewer").eventId);
    expect(subagentKeyOf(call("reviewer").eventId)).toBe(here);
    process.env.SEORAK_DIR = join(dir, "another-machine");
    expect(subagentKeyOf(call("reviewer").eventId)).not.toBe(here);
  });

  it("in a way that does not tell that a teammate of two sessions has one name", () => {
    const [one, other] = ["one", "other"].map((id) => subagentKeyOf(newCountedEventId(id, "reviewer")));
    expect(one).toBeDefined();
    expect(other).not.toBe(one);
  });

  it("also when the call runs before its reply is written, for the next call brings it", () => {
    write(prompt());
    const early = call();
    expect(early.models).toBeUndefined();
    expect(early.eventId).toMatch(new RegExp(`^u2-${UUID}$`));
    write(row("m1", REPLY));
    expect(tokens(call())).toEqual(REPLY);
  });

  it("and that it could not be read, when no later call will bring it", () => {
    const unread = new RegExp(`^u0-${UUID}$`);
    expect(call("mate@crew").eventId).toMatch(unread);
    expect(call("a1").eventId).toMatch(unread);
    write(row("m1", REPLY));
    call();
    writeFileSync(transcript, row("m2", REPLY), "utf8");
    expect(call().eventId).toMatch(unread);
    rmSync(transcript);
    expect(call().eventId).toMatch(unread);
  });

  it("while a call of a tool whose usage this hook never reads has a plain one", () => {
    const event = toToolCall({ phase: "toolUse", sessionId: SESSION, agent: "cursor", toolName: "Read" });
    expect(event?.eventId).toMatch(new RegExp(`^${UUID}$`));
  });
});

describe("a call says how long its cache writes are kept", () => {
  /** A row that wrote `writes` tokens, with what it says of the two kinds. */
  const wrote = (
    replyId: string | undefined,
    writes: number,
    kinds?: { fiveMinutes?: unknown; oneHour?: unknown } | null,
    model = "claude-opus-4-8",
  ): string => {
    const line = JSON.parse(row(replyId, [0, 0, 0, writes]));
    line.message.model = model;
    if (kinds !== undefined) {
      line.message.usage.cache_creation =
        kinds && {
          ephemeral_5m_input_tokens: kinds.fiveMinutes,
          ephemeral_1h_input_tokens: kinds.oneHour,
        };
    }
    return `${JSON.stringify(line)}\n`;
  };
  const hour = (event: ToolCallEvent) => event.models?.map((m) => m.cacheWrite1hTokens);

  it("as the transcript does", () => {
    write(wrote("m1", 1000, { fiveMinutes: 0, oneHour: 1000 }));
    const main = call();
    expect(hour(main)).toEqual([1000]);
    // $10 for a million that are kept for one hour.
    expect(main.costUsd).toBeCloseTo(0.01, 9);
    expect(main.models![0]!.costUsd).toBeCloseTo(0.01, 9);
    write(wrote("m2", 1000, { fiveMinutes: 1000, oneHour: 0 }));
    const five = call();
    expect(hour(five)).toEqual([0]);
    expect(five.costUsd).toBeCloseTo(0.00625, 9);
    write(wrote("m3", 1000, { fiveMinutes: 400, oneHour: 600 }));
    expect(hour(call())).toEqual([600]);
  });

  it("in one sum over the replies of a call", () => {
    write(
      wrote("m1", 1000, { fiveMinutes: 0, oneHour: 1000 }),
      wrote("m2", 500, { fiveMinutes: 200, oneHour: 300 }),
    );
    const both = call();
    expect(both.cacheWriteTokens).toBe(1500);
    expect(hour(both)).toEqual([1300]);
  });

  it("without the hour of writes that the call before counted", () => {
    write(wrote("m1", 1000));
    expect(hour(call())).toEqual([undefined]);
    // A later row of that reply names the kinds and adds a part of its writes.
    write(wrote("m1", 1500, { fiveMinutes: 0, oneHour: 1500 }));
    const later = call();
    expect(later.cacheWriteTokens).toBe(500);
    expect(hour(later)).toEqual([500]);
  });

  it("only when each row that adds writes says it in two numbers that add up", () => {
    const silent: [string, Parameters<typeof wrote>[2]][] = [
      ["no kinds", undefined],
      ["null", null],
      ["one kind", { oneHour: 1000 }],
      ["a word", { fiveMinutes: "0", oneHour: 1000 }],
      ["less than the total", { fiveMinutes: 0, oneHour: 900 }],
      ["more than the total", { fiveMinutes: 500, oneHour: 1000 }],
      ["a negative one", { fiveMinutes: -1, oneHour: 1001 }],
    ];
    for (const [what, kinds] of silent) {
      write(wrote(undefined, 1000, kinds));
      const event = call();
      expect(event.models, what).toEqual([expect.not.objectContaining({ cacheWrite1hTokens: expect.anything() })]);
      expect(event.costUsd, what).toBeCloseTo(0.00625, 9);
    }
    write(wrote("a", 1000, { fiveMinutes: 0, oneHour: 1000 }), wrote("b", 500));
    const mixed = call();
    expect(hour(mixed)).toEqual([undefined]);
    // As the event says it, so as the worker prices it.
    expect(mixed.costUsd).toBeCloseTo(0.009375, 9);
  });

  it("and nothing of a call that wrote nothing", () => {
    write(wrote("m1", 0, { fiveMinutes: 0, oneHour: 0 }), row("m2", [5, 0, 0, 0]));
    expect(call().models!.every((m) => !("cacheWrite1hTokens" in m))).toBe(true);
    expect(call().models!.every((m) => !("cacheWrite1hTokens" in m))).toBe(true);
  });

  it("for each model on its own", () => {
    write(
      wrote("m1", 1000, { fiveMinutes: 0, oneHour: 1000 }),
      wrote("m2", 1000, undefined, "claude-sonnet-4-5"),
    );
    expect(hour(call())).toEqual([1000, undefined]);
  });

  it("once for a reply of several rows, whichever of them says it and whenever they are read", () => {
    const kinds = { fiveMinutes: 0, oneHour: 1000 };
    write(wrote("m1", 1000, kinds), wrote("m1", 1000, kinds));
    expect(hour(call())).toEqual([1000]);
    write(wrote("m1", 1000, kinds));
    expect(call().models).toEqual([expect.objectContaining({ cacheWriteTokens: 0 })]);

    // The later row adds nothing, so what it says is of no write.
    write(wrote("m2", 1000), wrote("m2", 1000, kinds));
    expect(hour(call())).toEqual([undefined]);
    write(wrote("m3", 1000, kinds), wrote("m3", 1000));
    expect(hour(call())).toEqual([1000]);
    // A reply that grows: each row says all of it so far.
    write(wrote("m4", 400, { fiveMinutes: 0, oneHour: 400 }));
    expect(hour(call())).toEqual([400]);
    write(wrote("m4", 1000, { fiveMinutes: 100, oneHour: 900 }));
    const rest = call();
    expect([rest.cacheWriteTokens, hour(rest)]).toEqual([600, [500]]);
  });

  it("in the transcript of a subagent, and not for the copied rows of a fork", () => {
    writeSubagent("agent-a1.jsonl", wrote("lost", 9000, { fiveMinutes: 0, oneHour: 9000 }), prompt());
    writeSubagent("agent-a1.jsonl", wrote("m1", 1000, { fiveMinutes: 1000, oneHour: 0 }));
    const event = call("a1");
    expect([event.cacheWriteTokens, hour(event)]).toEqual([1000, [0]]);
    const copied = JSON.parse(wrote("m2", 5000, { fiveMinutes: 0, oneHour: 5000 }));
    write(
      `${JSON.stringify({ ...copied, sessionId: SESSION, requestSessionId: "parent" })}\n`,
      wrote("m3", 1000, { fiveMinutes: 0, oneHour: 1000 }),
    );
    const own = call();
    expect([own.cacheWriteTokens, hour(own)]).toEqual([1000, [1000]]);
  });
});

describe("a conversation that is older than what Seorak recorded", () => {
  const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
  const said = (replyId: string, minutesAgo: number, usage = REPLY): string =>
    row(replyId, usage, undefined, { timestamp: ago(minutesAgo) });

  /** The first start of all made the salt, so many minutes ago. */
  function recordingSince(minutesAgo: number): void {
    const state = process.env.SEORAK_DIR!;
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "repo-salt"), "a".repeat(64), { mode: 0o600 });
    utimesSync(join(state, "repo-salt"), new Date(ago(minutesAgo)), new Date(ago(minutesAgo)));
  }

  it("counts from the first start on record", () => {
    recordingSince(60);
    write(said("m1", 3 * 24 * 60), said("m2", 61), said("m3", 59), said("m4", 1));
    const first = call();
    expect(tokens(first)).toEqual(REPLY.map((n) => 2 * n));
    expect(first.models).toEqual([expect.objectContaining({ outputTokens: 400 })]);
    expect(first.eventId).toMatch(/^u2-/);
    // The place of the last read is stored as before, so nothing left out comes later.
    write(said("m5", 0));
    expect(tokens(call())).toEqual(REPLY);
  });

  it("whole where nothing says when it was", () => {
    write(said("m1", 3 * 24 * 60), said("m2", 1));
    expect(tokens(call())).toEqual(REPLY.map((n) => 2 * n));
    // This process made the salt, so no start came before it.
    recordingSince(-1);
    writeSubagent("agent-a2.jsonl", prompt(), said("m5", 90), said("m6", 1));
    expect(tokens(call("a2"))).toEqual(REPLY.map((n) => 2 * n));
    recordingSince(60);
    // The copy of a transcript without times, and one whose time is no time.
    writeSubagent("agent-a1.jsonl", prompt(), row("m3", REPLY), row("m4", REPLY, undefined, { timestamp: "x" }));
    expect(tokens(call("a1"))).toEqual(REPLY.map((n) => 2 * n));
  });

  it("in a subagent too, and never after a place that is stored", () => {
    recordingSince(60);
    writeSubagent("agent-a1.jsonl", prompt(), said("m1", 90), said("m2", 30));
    expect(tokens(call("a1"))).toEqual(REPLY);
    writeSessionCursor("transcript", SESSION, "seen");
    write(row("m3", REPLY, "seen"), said("m4", 90));
    expect(tokens(call())).toEqual(REPLY);
  });
});
