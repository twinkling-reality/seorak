import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEvent } from "@seorak/types";
import { appendLocalEvent, appendLocalEvents, importLegacyEventLog, openLocalHistory } from "../src/local-store.ts";
import { localHistoryDatabasePath } from "../src/paths.ts";

const temporary: string[] = [];

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function bareDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), "seorak-local-times-"));
  temporary.push(path);
  return path;
}

function directory(): string {
  const path = bareDirectory();
  openLocalHistory(path).close();
  return path;
}

const SESSION = "session-1";
const envelope = (eventId: string, at: string) => ({ eventId, sessionId: SESSION, at });
const start = (eventId: string, at: string, extra: Record<string, unknown> = {}): SessionEvent =>
  ({ kind: "session.start", ...envelope(eventId, at), repoId: "a".repeat(64), repoLabel: "seorak", agent: "codex", agentVersion: "1.0.0", ...extra }) as SessionEvent;
const tool = (eventId: string, at: string): SessionEvent =>
  ({
    kind: "tool.call",
    ...envelope(eventId, at),
    toolName: "Read",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    errored: false,
  }) as SessionEvent;
const end = (eventId: string, at: string): SessionEvent => ({ kind: "session.end", ...envelope(eventId, at), reason: "other" }) as SessionEvent;
const turn = (eventId: string, at: string, outcome: "completed" | "failed"): SessionEvent =>
  ({ kind: "session.turn", ...envelope(eventId, at), outcome }) as SessionEvent;
const prompt = (eventId: string, at: string): SessionEvent => ({ kind: "session.prompt", ...envelope(eventId, at) }) as SessionEvent;
const needsYou = (eventId: string, at: string): SessionEvent =>
  ({ kind: "session.notification", ...envelope(eventId, at), notificationType: "permission_prompt" }) as SessionEvent;

function read<T>(dir: string, sql: string): T[] {
  const database = new DatabaseSync(
    localHistoryDatabasePath(dir),
    { readOnly: true } as unknown as ConstructorParameters<typeof DatabaseSync>[1],
  );
  try {
    return database.prepare(sql).all() as T[];
  } finally {
    database.close();
  }
}

function write(dir: string, sql: string): void {
  const database = openLocalHistory(dir);
  try {
    database.exec(sql);
  } finally {
    database.close();
  }
}

/** Every time projectEvent stored for the session, by where it is kept. */
function times(dir: string) {
  const [session] = read<{ started_at: string; last_event_at: string; ended_at: string | null }>(
    dir,
    `SELECT started_at, last_event_at, ended_at FROM local_session WHERE session_id = '${SESSION}'`,
  );
  if (session === undefined) throw new Error(`expected local_session row for ${SESSION}`);
  return {
    session,
    turn: read<{ outcome: string; ended_at: string }>(dir, `SELECT outcome, ended_at FROM local_session_turn WHERE session_id = '${SESSION}'`)[0] ?? null,
    prompt: read<{ prompted_at: string }>(dir, `SELECT prompted_at FROM local_session_prompt WHERE session_id = '${SESSION}'`)[0]?.prompted_at ?? null,
    github: read<{ recorded_at: string }>(dir, `SELECT recorded_at FROM local_session_github_repository WHERE session_id = '${SESSION}'`)[0]?.recorded_at ?? null,
    machineStart: read<{ recorded_at: string }>(dir, `SELECT recorded_at FROM local_session_machine_start WHERE session_id = '${SESSION}'`)[0]?.recorded_at ?? null,
    transitions: read<{ at: string; transition: string }>(dir, `SELECT at, transition FROM local_transition WHERE session_id = '${SESSION}' ORDER BY at, transition`),
    buckets: read<{ bucket: string }>(dir, `SELECT bucket FROM local_hour WHERE session_id = '${SESSION}' ORDER BY bucket`).map((row) => row.bucket),
    events: read<{ at: string }>(dir, `SELECT at FROM local_event WHERE session_id = '${SESSION}' ORDER BY local_seq`).map((row) => row.at),
  };
}

/** One of each kind of event whose time projectEvent keeps, at the given times in order. */
function lifecycle(at: [string, string, string, string, string, string]): SessionEvent[] {
  return [
    start("e-start", at[0], { githubRepository: "octo/app", startedIntoFullMachine: false }),
    needsYou("e-needs", at[1]),
    tool("e-tool", at[2]),
    prompt("e-prompt", at[3]),
    turn("e-turn", at[4], "completed"),
    end("e-end", at[5]),
  ];
}

describe("the history keeps every time it takes from an event in one spelling: UTC, milliseconds, Z", () => {
  it.each([
    ["an ordinary time", "2026-12-09T11:37:57.454Z"],
    ["a whole second", "2026-12-09T11:37:57.000Z"],
    ["the last millisecond of a second", "2026-12-09T11:37:57.999Z"],
    ["the last millisecond of a day", "2026-12-09T23:59:59.999Z"],
    ["a leap day", "2028-02-29T12:00:00.000Z"],
  ])("stores %s in toISOString form byte for byte", (_label, at) => {
    const dir = directory();
    appendLocalEvents(lifecycle([at, at, at, at, at, at]), dir);
    expect(times(dir)).toEqual({
      session: { started_at: at, last_event_at: at, ended_at: at },
      turn: { outcome: "completed", ended_at: at },
      prompt: at,
      github: at,
      machineStart: at,
      transitions: [
        { at, transition: "completed" },
        { at, transition: "needs-you" },
        { at, transition: "resumed" },
        { at, transition: "started" },
      ],
      buckets: [at.slice(0, 13)],
      events: [at, at, at, at, at, at],
    });
  });

  it.each([
    ["an offset behind UTC", "2026-12-09T06:37:57.454-05:00", "2026-12-09T11:37:57.454Z"],
    ["an offset ahead of UTC, past midnight", "2026-12-10T05:07:57.454+05:30", "2026-12-09T23:37:57.454Z"],
    ["no fraction", "2026-12-09T11:37:57Z", "2026-12-09T11:37:57.000Z"],
    ["one fraction digit", "2026-12-09T11:37:57.5Z", "2026-12-09T11:37:57.500Z"],
    ["six fraction digits", "2026-12-09T11:37:57.123456Z", "2026-12-09T11:37:57.123Z"],
    ["six fraction digits near the next millisecond, cut as the owner cell cuts them", "2026-12-09T11:37:57.512999Z", "2026-12-09T11:37:57.512Z"],
    ["an offset SQLite does not read", "2026-12-09T11:37:57.454+23:59", "2026-12-08T11:38:57.454Z"],
  ])("stores a time written with %s as UTC with three digits in every column, and keeps the event's payload as given", (_label, at, utc) => {
    const dir = directory();
    appendLocalEvents(lifecycle([at, at, at, at, at, at]), dir);
    const stored = times(dir);
    expect(stored.session).toEqual({ started_at: utc, last_event_at: utc, ended_at: utc });
    expect(stored.turn).toEqual({ outcome: "completed", ended_at: utc });
    expect([stored.prompt, stored.github, stored.machineStart]).toEqual([utc, utc, utc]);
    expect(stored.transitions.map((row) => row.at)).toEqual([utc, utc, utc, utc]);
    expect(stored.buckets).toEqual([utc.slice(0, 13)]);
    expect(stored.events).toEqual([utc, utc, utc, utc, utc, utc]);
    expect(read<{ payload_json: string }>(dir, "SELECT payload_json FROM local_event ORDER BY local_seq").map((row) => row.payload_json)).toEqual(
      lifecycle([at, at, at, at, at, at]).map((event) => JSON.stringify(event)),
    );
  });

  it("stores the time in the one spelling when the events.jsonl log is imported too", async () => {
    const dir = directory();
    const log = join(dir, "events.jsonl");
    const line = JSON.stringify(tool("e-logged", "2026-12-09T20:37:57+09:00"));
    writeFileSync(log, `${line}\n`);
    expect(await importLegacyEventLog(log, dir)).toMatchObject({ accepted: 1, rejected: 0 });
    expect(read(dir, "SELECT at, payload_json FROM local_event")).toEqual([{ at: "2026-12-09T11:37:57.000Z", payload_json: line }]);
  });

  it("keeps a time as given when its instant has no spelling in the one shape, as a year before 0000 once its offset is taken", () => {
    // The instant is in year -1, which no time in the one shape can name.
    const at = "0000-01-01T01:00:00.000+05:00";
    const dir = directory();
    appendLocalEvents(lifecycle([at, at, at, at, at, at]), dir);
    const stored = times(dir);
    expect(stored.session).toEqual({ started_at: at, last_event_at: at, ended_at: at });
    expect(stored.turn).toEqual({ outcome: "completed", ended_at: at });
    expect([stored.prompt, stored.github, stored.machineStart]).toEqual([at, at, at]);
    expect(stored.transitions.map((row) => row.at)).toEqual([at, at, at, at]);
    expect(stored.buckets).toEqual([at.slice(0, 13)]);
    expect(stored.events).toEqual([at, at, at, at, at, at]);
    // Kept as given, it is a time SQLite and Date.parse both read, so the compares and the readers still read it.
    const [read_] = read<{ sqlite: number | null }>(dir, `SELECT julianday(last_event_at) AS sqlite FROM local_session WHERE session_id = '${SESSION}'`);
    expect(read_!.sqlite).not.toBeNull();
    expect(Number.isNaN(Date.parse(at))).toBe(false);
    appendLocalEvents([turn("e-trailing", "2026-12-09T10:00:00.000Z", "completed")], dir);
    expect(times(dir).session).toEqual({ started_at: at, last_event_at: "2026-12-09T10:00:00.000Z", ended_at: at });
  });
});

describe("projectEvent buckets an event by the UTC hour of its instant", () => {
  it("counts a token snapshot written at an offset into the hour its session's other events are counted in", () => {
    const dir = directory();
    const snapshot = {
      kind: "session.tokens",
      ...envelope("e-tokens", "2026-12-09T06:40:00.000-05:00"),
      models: [{ model: "gpt-5", inputTokens: 700, outputTokens: 70, cacheReadTokens: 7, cacheWriteTokens: 0 }],
    } as SessionEvent;
    appendLocalEvents([start("e-start", "2026-12-09T11:30:00.000Z"), snapshot], dir);
    expect(read<{ bucket: string; input_tokens: number; output_tokens: number }>(dir, `SELECT bucket, input_tokens, output_tokens FROM local_hour WHERE session_id = '${SESSION}'`)).toEqual([
      { bucket: "2026-12-09T11", input_tokens: 700, output_tokens: 70 },
    ]);
  });
});

describe("projectEvent compares stored times as instants", () => {
  // 11:30Z written at -05:00: as text it sorts before 11:00Z.
  const LATER_AS_MINUS_05 = "2026-12-09T06:30:00.000-05:00";

  it("keeps the latest last event and the earliest start, whatever their spelling", () => {
    const dir = directory();
    appendLocalEvents([start("e-1", "2026-12-09T11:00:00.000Z"), tool("e-2", LATER_AS_MINUS_05)], dir);
    expect(times(dir).session).toMatchObject({ started_at: "2026-12-09T11:00:00.000Z", last_event_at: "2026-12-09T11:30:00.000Z" });
    // A resumed start later in time but earlier as text moves neither the start back nor the last event back.
    appendLocalEvents([start("e-3", "2026-12-09T06:15:00.000-05:00")], dir);
    expect(times(dir).session).toMatchObject({ started_at: "2026-12-09T11:00:00.000Z", last_event_at: "2026-12-09T11:30:00.000Z" });
    // A re-shipped start from before the first moves the start back, and leaves the last event.
    appendLocalEvents([start("e-4", "2026-12-09T05:45:00.000-05:00")], dir);
    expect(times(dir).session).toMatchObject({ started_at: "2026-12-09T10:45:00.000Z", last_event_at: "2026-12-09T11:30:00.000Z" });
  });

  it("keeps the later of two times in one offset when only one has a fraction", () => {
    const dir = directory();
    appendLocalEvents([start("e-1", "2026-12-09T11:59:59Z"), tool("e-2", "2026-12-09T11:59:59.500Z")], dir);
    expect(times(dir).session.last_event_at).toBe("2026-12-09T11:59:59.500Z");
  });

  it("keeps the newest turn and the newest prompt by instant, and a re-shipped older one changes neither", () => {
    const dir = directory();
    appendLocalEvents([start("e-1", "2026-12-09T10:00:00.000Z"), turn("t-1", "2026-12-09T11:00:00.000Z", "completed"), prompt("p-1", "2026-12-09T11:00:00.000Z")], dir);
    appendLocalEvents([turn("t-2", LATER_AS_MINUS_05, "failed"), prompt("p-2", LATER_AS_MINUS_05)], dir);
    expect(times(dir)).toMatchObject({ turn: { outcome: "failed", ended_at: "2026-12-09T11:30:00.000Z" }, prompt: "2026-12-09T11:30:00.000Z" });
    appendLocalEvents([turn("t-3", "2026-12-09T11:15:00.000Z", "completed"), prompt("p-3", "2026-12-09T11:15:00.000Z")], dir);
    expect(times(dir)).toMatchObject({ turn: { outcome: "failed", ended_at: "2026-12-09T11:30:00.000Z" }, prompt: "2026-12-09T11:30:00.000Z" });
    // A turn at the same instant, in any spelling, still sets the outcome, as it always has.
    appendLocalEvents([turn("t-4", "2026-12-09T11:30:00Z", "completed")], dir);
    expect(times(dir).turn).toEqual({ outcome: "completed", ended_at: "2026-12-09T11:30:00.000Z" });
  });

  it("keeps the stored text of an equal instant, and replaces it with a later one in the one spelling", () => {
    const dir = directory();
    appendLocalEvents([start("e-1", "2026-12-09T10:00:00.000Z")], dir);
    // A row an older build wrote, holding the same instant in another spelling.
    write(dir, `UPDATE local_session SET last_event_at = '2026-12-09T06:00:00.000-05:00' WHERE session_id = '${SESSION}'`);
    appendLocalEvents([tool("e-2", "2026-12-09T11:00:00.000Z")], dir);
    expect(times(dir).session.last_event_at).toBe("2026-12-09T06:00:00.000-05:00");
    appendLocalEvents([tool("e-3", "2026-12-09T11:00:00.001Z")], dir);
    expect(times(dir).session.last_event_at).toBe("2026-12-09T11:00:00.001Z");
  });

  it("keeps the stored text of an equal instant in a start's first and last event and in the prompt too", () => {
    const dir = directory();
    appendLocalEvents([start("e-1", "2026-12-09T10:00:00.000Z"), prompt("p-1", "2026-12-09T10:00:00.000Z")], dir);
    // Rows an older build left: the same instant, spelled at -05:00.
    const legacy = "2026-12-09T05:00:00.000-05:00";
    write(dir, `UPDATE local_session SET started_at = '${legacy}', last_event_at = '${legacy}' WHERE session_id = '${SESSION}'`);
    write(dir, `UPDATE local_session_prompt SET prompted_at = '${legacy}' WHERE session_id = '${SESSION}'`);
    appendLocalEvents([start("e-2", "2026-12-09T10:00:00.000Z"), prompt("p-2", "2026-12-09T10:00:00.000Z")], dir);
    expect(times(dir)).toMatchObject({ session: { started_at: legacy, last_event_at: legacy }, prompt: legacy });
  });

  // The shared schema takes these, and their offsets move them past year 9999, which the one shape cannot spell and SQLite does not read.
  const UNREADABLE = "9999-12-31T23:00:00.000-05:00";
  const ALSO_UNREADABLE = "9999-12-31T22:00:00.000-05:00";

  it("lets a time it cannot read replace nothing, and keeps it as given only where nothing was stored", () => {
    const dir = directory();
    appendLocalEvents([start("e-1", "2026-12-09T10:00:00.000Z"), turn("t-1", "2026-12-09T10:00:00.000Z", "completed"), prompt("p-1", "2026-12-09T10:00:00.000Z")], dir);
    appendLocalEvents([start("e-2", UNREADABLE), tool("e-3", UNREADABLE), turn("t-2", UNREADABLE, "failed"), prompt("p-2", UNREADABLE)], dir);
    expect(times(dir)).toMatchObject({
      session: { started_at: "2026-12-09T10:00:00.000Z", last_event_at: "2026-12-09T10:00:00.000Z" },
      turn: { outcome: "completed", ended_at: "2026-12-09T10:00:00.000Z" },
      prompt: "2026-12-09T10:00:00.000Z",
    });
    // A session whose only time cannot be read is kept with that time as given: the row's columns cannot be empty.
    const other = directory();
    appendLocalEvents([start("e-1", UNREADABLE), turn("t-1", UNREADABLE, "completed"), prompt("p-1", UNREADABLE)], other);
    expect(times(other)).toMatchObject({
      session: { started_at: UNREADABLE, last_event_at: UNREADABLE, ended_at: null },
      turn: { outcome: "completed", ended_at: UNREADABLE },
      prompt: UNREADABLE,
    });
    // And another time it cannot read does not replace it either.
    appendLocalEvents([start("e-2", ALSO_UNREADABLE), tool("e-3", ALSO_UNREADABLE), turn("t-2", ALSO_UNREADABLE, "failed"), prompt("p-2", ALSO_UNREADABLE)], other);
    expect(times(other)).toMatchObject({
      session: { started_at: UNREADABLE, last_event_at: UNREADABLE },
      turn: { outcome: "completed", ended_at: UNREADABLE },
      prompt: UNREADABLE,
    });
  });

  it("lets an end it cannot read replace no end it can, and keeps it as given only where no end was stored", () => {
    const dir = directory();
    appendLocalEvents([start("e-1", "2026-12-09T10:00:00.000Z"), end("e-2", "2026-12-09T10:05:00.000Z")], dir);
    appendLocalEvents([end("e-3", UNREADABLE)], dir);
    expect(times(dir).session.ended_at).toBe("2026-12-09T10:05:00.000Z");
    // Of two readable ends the newer one counts, in either order.
    appendLocalEvents([end("e-4", "2026-12-09T10:04:00.000Z")], dir);
    expect(times(dir).session.ended_at).toBe("2026-12-09T10:05:00.000Z");
    appendLocalEvents([end("e-5", "2026-12-09T10:06:00.000Z")], dir);
    expect(times(dir).session.ended_at).toBe("2026-12-09T10:06:00.000Z");
    const other = directory();
    appendLocalEvents([start("e-1", "2026-12-09T10:00:00.000Z"), end("e-2", UNREADABLE)], other);
    expect(times(other).session.ended_at).toBe(UNREADABLE);
    // An event with no end leaves it, as it leaves any end.
    appendLocalEvents([turn("e-turn", "2026-12-09T10:07:00.000Z", "completed")], other);
    expect(times(other).session.ended_at).toBe(UNREADABLE);
    // Another it cannot read takes its place, and a readable one replaces it.
    appendLocalEvents([end("e-3", ALSO_UNREADABLE)], other);
    expect(times(other).session.ended_at).toBe(ALSO_UNREADABLE);
    appendLocalEvents([end("e-4", "2026-12-09T10:06:00.000Z")], other);
    expect(times(other).session.ended_at).toBe("2026-12-09T10:06:00.000Z");
  });

  it.each([UNREADABLE, "0000-01-01T01:00:00.000+05:00", "2026-12-09T10:05:00.000Z"])(
    "takes back the end %s when a tool call newer than the session's last event follows it",
    (ended) => {
      const dir = directory();
      appendLocalEvents([start("e-1", "2026-12-09T10:00:00.000Z"), end("e-2", ended)], dir);
      expect(times(dir).session.ended_at).toBe(ended);
      appendLocalEvents([tool("e-3", "2026-12-09T10:07:00.000Z")], dir);
      expect(times(dir).session).toMatchObject({ last_event_at: "2026-12-09T10:07:00.000Z", ended_at: null });
    },
  );

  it("replaces a stored time it cannot read with a readable one, in every column it compares", () => {
    const dir = directory();
    appendLocalEvents([start("e-1", "2026-12-09T10:00:00.000Z"), turn("t-1", "2026-12-09T10:00:00.000Z", "completed"), prompt("p-1", "2026-12-09T10:00:00.000Z")], dir);
    write(dir, `UPDATE local_session SET started_at = 'garbage', last_event_at = 'garbage' WHERE session_id = '${SESSION}'`);
    write(dir, `UPDATE local_session_turn SET ended_at = 'garbage' WHERE session_id = '${SESSION}'`);
    write(dir, `UPDATE local_session_prompt SET prompted_at = 'garbage' WHERE session_id = '${SESSION}'`);
    // Each readable time is earlier than the one the garbage stood for, and still replaces it.
    appendLocalEvents([start("e-2", "2026-12-09T09:00:00.000Z"), turn("t-2", "2026-12-09T09:00:00.000Z", "failed"), prompt("p-2", "2026-12-09T09:00:00.000Z")], dir);
    expect(times(dir)).toMatchObject({
      session: { started_at: "2026-12-09T09:00:00.000Z", last_event_at: "2026-12-09T09:00:00.000Z" },
      turn: { outcome: "failed", ended_at: "2026-12-09T09:00:00.000Z" },
      prompt: "2026-12-09T09:00:00.000Z",
    });
  });
});

describe("projectEvent decides a wait for the developer by instant", () => {
  const NOW = Date.parse("2026-12-09T12:00:00.000Z");
  const waits = (dir: string) =>
    read<{ awaiting_input: number }>(dir, "SELECT awaiting_input FROM local_session")[0]!.awaiting_input === 1;

  it.each([
    ["an offset ahead of UTC", "2026-12-09T19:05:00.000+09:00"],
    ["an offset behind UTC", "2026-12-09T01:05:00.000-09:00"],
    ["no fraction", "2026-12-09T10:05:00Z"],
  ])("next to a last event an older build kept with %s", (_label, kept) => {
    const dir = directory();
    const add = (event: SessionEvent) => appendLocalEvents([event], dir, NOW);
    const respell = () => write(dir, `UPDATE local_session SET last_event_at = '${kept}'`);
    add(start("start", "2026-12-09T10:05:00.000Z"));
    respell();
    add(needsYou("late-ask", "2026-12-09T10:04:59.999Z"));
    expect(waits(dir)).toBe(false);
    add(needsYou("ask", "2026-12-09T10:05:00.001Z"));
    expect(waits(dir)).toBe(true);
    respell();
    add(tool("late-call", "2026-12-09T10:04:59.999Z"));
    expect(waits(dir)).toBe(true);
    add(tool("call", "2026-12-09T10:05:00.000Z"));
    expect(waits(dir)).toBe(false);
  });

  it("and by arrival for two events of one instant, however each is spelled", () => {
    const first = "2026-12-09T10:05:00.1239Z";
    const second = "2026-12-09T19:05:00.1231+09:00";
    for (const [events, waiting] of [
      [[needsYou("ask", first), tool("call", second)], false],
      [[tool("call", first), needsYou("ask", second)], true],
    ] as const) {
      const dir = directory();
      appendLocalEvents([start("start", "2026-12-09T10:00:00.000Z"), ...events], dir, NOW);
      expect(waits(dir)).toBe(waiting);
    }
  });
});

describe("appendLocalEvents takes only what the shared schema takes, and stores its payload as given", () => {
  const refused: Array<[string, string]> = [
    ["no zone", "2026-12-09T12:00:00.000"],
    ["no zone, a space for T", "2026-12-09 12:00:00.000"],
    ["an offset with no colon", "2026-12-09T12:00:00.000+0500"],
    ["an offset in hours only", "2026-12-09T12:00:00.000+05"],
    ["no seconds", "2026-12-09T12:00Z"],
  ];

  it.each(refused)("refuses a time with %s, and stores nothing of the batch, not even the history file", (_label, at) => {
    const dir = bareDirectory();
    expect(() => appendLocalEvents([start("e-good", "2026-12-09T11:00:00.000Z"), start("e-bad", at)], dir)).toThrow(
      "event failed shared protocol validation",
    );
    expect(existsSync(localHistoryDatabasePath(dir))).toBe(false);
  });

  it.each(refused)("refuses a time with %s one event at a time too, and leaves an existing history as it was", (_label, at) => {
    const dir = directory();
    expect(appendLocalEvent(start("e-first", "2026-12-09T11:00:00.000Z"), dir)).toBe(true);
    expect(() => appendLocalEvent(start("e-bad", at), dir)).toThrow("event failed shared protocol validation");
    expect(() => appendLocalEvents([start("e-good", "2026-12-09T11:30:00.000Z"), start("e-bad", at)], dir)).toThrow(
      "event failed shared protocol validation",
    );
    expect(read<{ event_id: string }>(dir, "SELECT event_id FROM local_event").map((row) => row.event_id)).toEqual(["e-first"]);
    expect(times(dir).session.last_event_at).toBe("2026-12-09T11:00:00.000Z");
  });

  it("refuses an event the schema refuses for any other reason, an unknown key among them, before the history is opened", () => {
    const dir = bareDirectory();
    const unknownKey = { ...start("e-extra", "2026-12-09T12:00:00.000Z"), note: "free text" } as unknown as SessionEvent;
    expect(() => appendLocalEvents([unknownKey], dir)).toThrow("event failed shared protocol validation");
    expect(existsSync(localHistoryDatabasePath(dir))).toBe(false);
  });

  it("stores the event it was given byte for byte, never the schema's parsed copy of it", () => {
    const dir = directory();
    // Keys in an order of their own, optional keys present, and a nested object: a parsed copy would come back in the
    // schema's key order.
    const given = {
      agentVersion: "1.0.0",
      agent: "codex",
      startedIntoFullMachine: true,
      capabilities: { toolResult: "both", cost: "none", hasCacheTokens: false, hasTokens: true },
      repoLabel: "seorak",
      repoId: "a".repeat(64),
      githubRepository: "octo/app",
      at: "2026-12-09T06:00:00.5-05:00",
      sessionId: SESSION,
      eventId: "e-given",
      kind: "session.start",
    } as unknown as SessionEvent;
    expect(appendLocalEvents([given], dir)).toBe(1);
    const [row] = read<{ at: string; payload_json: string }>(dir, "SELECT at, payload_json FROM local_event WHERE event_id = 'e-given'");
    expect(row).toEqual({ at: "2026-12-09T11:00:00.500Z", payload_json: JSON.stringify(given) });
    expect(times(dir).session.started_at).toBe("2026-12-09T11:00:00.500Z");
  });
});
