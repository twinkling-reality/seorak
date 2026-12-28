/**
 * When a session says it waits for the developer (`awaiting_input`), and what
 * ends the wait. Every history is appended one event at a time, as the hooks do.
 * The hosted worker holds the same histories in its own waiting-state.test.ts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_NOTIFICATION_SETTINGS, type SessionEvent, type SettingsDocument } from "@seorak/types";
import { parseClaudeCodeHook } from "../src/adapters/claude-code.ts";
import { toSessionNotification } from "../src/hooks.ts";
import { sweepLocalInterventions } from "../src/local-intervention.ts";
import { buildLocalDeveloperModel, buildLocalOverview } from "../src/local-projection.ts";
import { appendLocalEvent, appendLocalEvents, openLocalHistory } from "../src/local-store.ts";

const ID = "session-1";
const BASE = Date.parse("2026-12-09T12:00:00.000Z");
const at = (second: number): string => new Date(BASE + second * 1_000).toISOString();
const temporary: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

let next = 0;
const envelope = (kind: string, second: number) => ({
  eventId: `${kind}-${(next += 1)}`,
  sessionId: ID,
  at: at(second),
});
const begin = (second: number): SessionEvent =>
  ({
    kind: "session.start",
    ...envelope("start", second),
    repoId: "a".repeat(64),
    repoLabel: "seorak",
    agent: "claude-code",
    agentVersion: "1.0.0",
  }) as SessionEvent;
const call = (second: number): SessionEvent =>
  ({
    kind: "tool.call",
    ...envelope("call", second),
    toolName: "Read",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    errored: false,
  }) as SessionEvent;
const fails = (second: number, costUsd = 0): SessionEvent =>
  ({ ...call(second), errored: true, costUsd }) as SessionEvent;
const notify = (
  second: number,
  notificationType: "permission_prompt" | "idle_prompt" | "other" = "permission_prompt",
): SessionEvent =>
  ({ kind: "session.notification", ...envelope("notify", second), notificationType }) as SessionEvent;
const turn = (second: number, outcome: "completed" | "failed" = "completed"): SessionEvent =>
  ({ kind: "session.turn", ...envelope("turn", second), outcome }) as SessionEvent;
const type = (second: number): SessionEvent =>
  ({ kind: "session.prompt", ...envelope("prompt", second) }) as SessionEvent;
const finish = (second: number): SessionEvent =>
  ({ kind: "session.end", ...envelope("end", second), reason: "other" }) as SessionEvent;

/**
 * The session row and its transitions after every event, appended one by one.
 * `clocks` is what this computer's clock says at each append, in seconds.
 */
function play(events: SessionEvent[], clocks: number[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "seorak-waiting-"));
  temporary.push(dir);
  events.forEach((event, index) => {
    appendLocalEvent(event, dir, clocks[index] === undefined ? undefined : BASE + clocks[index] * 1_000);
  });
  const database = openLocalHistory(dir);
  try {
    const row = database
      .prepare("SELECT awaiting_input, last_event_at, ended_at FROM local_session WHERE session_id = ?")
      .get(ID) as { awaiting_input: number; last_event_at: string; ended_at: string | null };
    const transitions = database
      .prepare("SELECT transition FROM local_transition WHERE session_id = ? ORDER BY at")
      .all(ID) as Array<{ transition: string }>;
    return {
      waiting: row.awaiting_input === 1,
      last: row.last_event_at,
      ended: row.ended_at !== null,
      transitions: transitions.map((entry) => entry.transition),
    };
  } finally {
    database.close();
  }
}

/** Name, history, and the wait, last event and transitions kept after it. */
const HISTORIES: Array<[string, SessionEvent[], boolean, number, string[]]> = [
  ["a permission prompt starts it", [begin(0), call(10), notify(20)], true, 20, ["started", "needs-you"]],
  ["a finished tool call ends it", [begin(0), call(10), notify(20), call(30)], false, 30, ["started", "needs-you", "resumed"]],
  ["the end of the session ends it", [begin(0), call(10), notify(20), finish(30)], false, 30, ["started", "needs-you", "completed"]],
  ["a turn that ends in text ends it", [begin(0), call(10), notify(20), turn(30)], false, 30, ["started", "needs-you", "resumed"]],
  ["a turn that fails ends it", [begin(0), call(10), notify(20), turn(30, "failed")], false, 30, ["started", "needs-you", "resumed"]],
  ["a typed prompt ends it", [begin(0), call(10), notify(20), type(30)], false, 30, ["started", "needs-you", "resumed"]],
  ["a new start under the same id ends it", [begin(0), call(10), notify(20), begin(30)], false, 30, ["started", "needs-you", "started"]],
  ["an idle notification leaves it", [begin(0), call(10), notify(20), notify(80, "idle_prompt")], true, 80, ["started", "needs-you"]],
  ["any other notification leaves it", [begin(0), call(10), notify(20), notify(30, "other")], true, 30, ["started", "needs-you"]],
  ["a second permission prompt keeps it", [begin(0), call(10), notify(20), notify(40)], true, 40, ["started", "needs-you", "needs-you"]],
];

describe("what starts and ends the wait for the developer", () => {
  it.each(HISTORIES)("%s", (_name, events, waiting, last, transitions) => {
    expect(play(events)).toMatchObject({ waiting, last: at(last), transitions });
  });

  it("reads a permission prompt after a turn has ended as a wait, as a subagent still at work gives it", () => {
    expect(play([begin(0), call(10), turn(20), notify(26)])).toMatchObject({ waiting: true, last: at(26) });
  });

  it("a typed prompt that answers nothing moves nothing, and a new start says the session goes on", () => {
    expect(play([begin(0), call(10), type(30)])).toMatchObject({ waiting: false, last: at(10), transitions: ["started"] });
    expect(play([begin(0), call(10), begin(30)])).toMatchObject({ waiting: false, last: at(30) });
  });

  it("a session that ended waits for nobody, also when it asks afterwards", () => {
    expect(play([begin(0), call(10), finish(20), notify(21)])).toMatchObject({
      waiting: false,
      last: at(21),
      ended: true,
      transitions: ["started", "completed"],
    });
  });

  it("changes nothing for a permission prompt delivered twice", () => {
    const wait = notify(20);
    expect(play([begin(0), call(10), wait, call(30), wait])).toMatchObject({ waiting: false, last: at(30) });
  });

  it("changes nothing for a start delivered twice, the second time with a later time", () => {
    const first = begin(0);
    expect(play([first, call(10), notify(20), { ...first, at: at(30) }])).toMatchObject({ waiting: true, last: at(20) });
  });
});

/** The notification_type Claude Code gives its Notification hook, and whether the session then waits. */
const CLAUDE_CODE_NOTIFICATIONS: Array<[string | undefined, boolean]> = [
  ["permission_prompt", true],
  ["elicitation_dialog", true],
  ["elicitation_url_dialog", true],
  ["elicitation_response", false],
  ["elicitation_complete", false],
  ["idle_prompt", false],
  ["agent_needs_input", false],
  ["agent_completed", false],
  ["auth_success", false],
  [undefined, false],
];

describe("which Claude Code notifications say that the agent waits for the developer", () => {
  it.each(CLAUDE_CODE_NOTIFICATIONS)("%s: %s", (notificationType, waiting) => {
    const input = parseClaudeCodeHook({
      hook_event_name: "Notification",
      session_id: ID,
      notification_type: notificationType,
      message: "Claude Code needs your input",
    });
    const reported = toSessionNotification(input!)!;
    expect(play([begin(0), call(10), { ...reported, at: at(20) }])).toMatchObject({ waiting, last: at(20) });
  });
});

/** Name, history whose last event is older than the one before it, and what stays. */
const LATE: Array<[string, SessionEvent[], boolean, number, string[]]> = [
  ["an older tool call leaves the wait", [begin(0), notify(20), call(15)], true, 20, ["started", "needs-you"]],
  ["an older turn leaves the wait", [begin(0), notify(20), turn(15)], true, 20, ["started", "needs-you"]],
  ["an older notification leaves the wait", [begin(0), notify(20), notify(15, "other")], true, 20, ["started", "needs-you"]],
  ["an older typed prompt leaves the wait", [begin(0), notify(20), type(15)], true, 20, ["started", "needs-you"]],
  ["an older start leaves the wait", [begin(10), notify(20), begin(5)], true, 20, ["started", "started", "needs-you"]],
  ["an older permission prompt starts none", [begin(0), call(30), notify(20)], false, 30, ["started"]],
  ["a permission prompt older than the newest typed prompt starts none", [begin(0), call(10), type(30), notify(20)], false, 20, ["started"]],
];

describe("an event that arrives after a newer one", () => {
  it.each(LATE)("%s", (_name, events, waiting, last, transitions) => {
    expect(play(events)).toMatchObject({ waiting, last: at(last), transitions });
  });

  it("two events of one instant count in the order they arrive", () => {
    expect(play([begin(0), call(20), notify(20)])).toMatchObject({ waiting: true });
    expect(play([begin(0), notify(20), call(20)])).toMatchObject({ waiting: false });
  });

  it("a permission prompt older than the end starts none on a session that has ended", () => {
    expect(play([begin(0), call(10), finish(30), notify(20)])).toMatchObject({ waiting: false, ended: true });
  });
});

/** Name, history after which the session goes on although it reported its end, its last event and transitions. */
const GOES_ON: Array<[string, SessionEvent[], boolean, number, string[]]> = [
  ["a resume under the same id", [begin(0), call(10), finish(20), begin(30)], false, 30, ["started", "completed", "started"]],
  ["a tool call that finished later", [begin(0), call(10), finish(20), call(30)], false, 30, ["started", "completed", "resumed"]],
  ["a resume that asks for permission", [begin(0), finish(20), begin(30), notify(40)], true, 40, ["started", "completed", "started", "needs-you"]],
  ["a later start, whose end arrives after it", [begin(0), begin(30), finish(20)], false, 30, ["started", "started"]],
  ["a later start that arrives after a question, and then the end", [begin(0), notify(40), begin(30), finish(20)], true, 40, ["started", "started", "needs-you"]],
  ["a start older than the newest one, and then the end", [begin(0), begin(60), begin(30), finish(45)], false, 60, ["started", "started", "started"]],
  ["a later tool call, whose end arrives after it", [begin(0), call(40), finish(20), notify(50)], true, 50, ["started", "needs-you"]],
];

/** Name, history after which the session stays ended, and its last event. */
const STAYS_ENDED: Array<[string, SessionEvent[], number]> = [
  ["the end of a turn that trails it", [begin(0), finish(20), turn(21)], 21],
  ["a notification that trails it", [begin(0), finish(20), notify(21, "other")], 21],
  ["a typed prompt", [begin(0), finish(20), type(30)], 20],
  ["a start older than the end", [begin(10), finish(20), begin(5)], 20],
  ["a second end after a resume", [begin(0), finish(20), begin(30), finish(40)], 40],
  ["an older end than its last", [begin(0), finish(40), finish(20)], 40],
  ["an end that a wrong clock dated before its only start", [begin(10), turn(20), finish(5)], 20],
];

describe("a session that reported its end", () => {
  it.each(GOES_ON)("is open again after %s", (_name, events, waiting, last, transitions) => {
    expect(play(events)).toEqual({ waiting, last: at(last), ended: false, transitions });
  });

  it.each(STAYS_ENDED)("stays ended after %s", (_name, events, last) => {
    expect(play(events)).toMatchObject({ waiting: false, last: at(last), ended: true });
  });

  describe("two hours ago, or fell silent then,", () => {
    const LATER = 2 * 3_600;
    const seconds = (event: SessionEvent) => (Date.parse(event.at) - BASE) / 1_000;
    const every5 = (from: number, to: number): SessionEvent[] => {
      const turns = [];
      for (let second = from; second <= to; second += 300) turns.push(turn(second));
      return turns;
    };
    const worked = [begin(0), ...[8, 9, 10].map((second) => fails(second)), finish(20)];
    const watched = (events: SessionEvent[], last = seconds(events.at(-1)!)) => {
      const directory = mkdtempSync(join(tmpdir(), "seorak-waiting-"));
      temporary.push(directory);
      appendLocalEvents(events, directory);
      const settings = { notifications: DEFAULT_NOTIFICATION_SETTINGS } as SettingsDocument;
      const nowMs = BASE + (last + 660) * 1_000;
      return sweepLocalInterventions(settings, { directory, nowMs }).map((fire) => fire.body);
    };

    it.each<[string, SessionEvent[]]>([
      ["it is opened again, perhaps only to read it", [begin(LATER)]],
      ["and its idle reminder follows", [begin(LATER), notify(LATER + 60, "idle_prompt")]],
      ["it is opened again a minute after its end", [begin(80)]],
      ["it is opened again in the instant of its end", [begin(20)]],
    ])("is not watched when %s", (_name, events) => {
      expect(watched([...worked, ...events])).toEqual([]);
    });

    it("is not watched when only an idle reminder follows a silence", () => {
      expect(watched([begin(0), call(10), notify(LATER, "idle_prompt")])).toEqual([]);
    });

    it("is watched from the new start on once it works", () => {
      expect(watched([...worked, begin(LATER), call(LATER + 30)])).toEqual([
        "Went quiet, no activity for 11 minutes. Stalled, or did you step away?",
      ]);
      expect(watched([...worked, begin(LATER), type(LATER + 30)], LATER)).toEqual([
        "Went quiet, no activity for 11 minutes. Stalled, or did you step away?",
      ]);
      const busy = [];
      for (let minute = 1; minute <= 61; minute += 5) busy.push(turn(LATER + minute * 60));
      expect(watched([...worked, begin(LATER), ...busy])).toEqual([
        "Running long, 61 minutes in. Might be a moment to step in.",
        "Went quiet, no activity for 11 minutes. Stalled, or did you step away?",
      ]);
      expect(watched([...worked, call(LATER), ...[1, 2, 3].map((second) => fails(LATER + second))])).toEqual([
        "Went quiet, no activity for 11 minutes. Stalled, or did you step away?",
        "Stuck retrying, failed Read 3 times in a row.",
      ]);
      // The cost of a whole session is spread over its whole time, so only its sum is news.
      expect(watched([...worked, begin(LATER), fails(LATER + 100, 6)])).toEqual([
        "Estimated cost is adding up. $6.00 so far, past the $5.00 mark.",
        "Went quiet, no activity for 11 minutes. Stalled, or did you step away?",
      ]);
    });

    it("is not burning fast because its first call after the new start brings the cost of earlier answers", () => {
      expect(watched([begin(0), call(60), finish(1_800), begin(LATER), fails(LATER + 30, 2)])).toEqual([
        "Went quiet, no activity for 11 minutes. Stalled, or did you step away?",
      ]);
    });

    it("is not burning fast because it was expensive before its end", () => {
      const costly = [begin(0), fails(60, 4), finish(120), begin(LATER)];
      for (const costUsd of [0.01, 0.6]) {
        expect(watched([...costly, fails(LATER + 60, costUsd)])).toEqual([
          "Went quiet, no activity for 11 minutes. Stalled, or did you step away?",
        ]);
      }
    });

    it("runs long from the new start on", () => {
      const events = [begin(0), ...every5(60, 2_460), finish(2_470), begin(LATER)];
      expect(watched([...events, ...every5(LATER + 60, LATER + 2_460)])).toEqual(["Went quiet, no activity for 11 minutes. Stalled, or did you step away?"]);
    });

    it("counts the call that opens it again", () => {
      expect(watched([...worked, ...[0, 1, 2].map((second) => fails(LATER + second))])).toEqual([
        "Went quiet, no activity for 11 minutes. Stalled, or did you step away?",
        "Stuck retrying, failed Read 3 times in a row.",
      ]);
    });

    it("did not work when that was exactly 30 minutes before its last report", () => {
      expect(watched([begin(0), call(10), notify(1_810, "idle_prompt")])).toEqual([]);
      expect(watched([begin(0), call(11), notify(1_810, "idle_prompt")])).toEqual(["Went quiet, no activity for 11 minutes. Stalled, or did you step away?"]);
    });

    it.each<[string, SessionEvent[], string[]]>([
      [
        "an end older than a tool call closes nothing",
        [begin(0), call(40), finish(20), ...every5(60, 3_600), call(3_700)],
        ["Running long, 61 minutes in. Might be a moment to step in.", "Went quiet, no activity for 11 minutes. Stalled, or did you step away?"],
      ],
      [
        "an end older than the last one changes nothing",
        [begin(0), call(10), finish(2_400), finish(20), begin(2_460), fails(2_520, 10)],
        ["Estimated cost is adding up. $10.00 so far, past the $5.00 mark.", "Went quiet, no activity for 11 minutes. Stalled, or did you step away?"],
      ],
      [
        "an end dated before the only start still closes the session",
        [begin(10), finish(5), begin(LATER), call(LATER + 30)],
        ["Went quiet, no activity for 11 minutes. Stalled, or did you step away?"],
      ],
      [
        "an end older than another end changes nothing, also when the only start came between",
        [finish(50), begin(60), finish(20), begin(LATER), call(LATER + 30)],
        ["Running long, 119 minutes in. Might be a moment to step in.", "Went quiet, no activity for 11 minutes. Stalled, or did you step away?"],
      ],
      [
        "a tool call older than a reminder after the end opens nothing",
        [begin(0), finish(2_400), notify(2_460, "idle_prompt"), call(2_430), begin(LATER), call(LATER + 30)],
        ["Went quiet, no activity for 11 minutes. Stalled, or did you step away?"],
      ],
      [
        "a start older than the newest one does not replace it",
        [begin(0), begin(60), begin(30), finish(45), call(LATER)],
        ["Running long, 120 minutes in. Might be a moment to step in.", "Went quiet, no activity for 11 minutes. Stalled, or did you step away?"],
      ],
    ])("when a report arrives late: %s", (_name, events, bodies) => {
      expect(watched(events)).toEqual(bodies);
    });

    it("is watched by the time a late call finished", () => {
      expect(watched([begin(0), call(10), notify(LATER, "idle_prompt"), call(LATER - 600)], LATER)).toEqual([
        "Running long, 120 minutes in. Might be a moment to step in.",
        "Went quiet, no activity for 11 minutes. Stalled, or did you step away?",
      ]);
    });

    it("is watched from its first start on when it had only fallen silent", () => {
      expect(watched([begin(0), call(10), begin(LATER), call(LATER + 30)])).toEqual([
        "Running long, 120 minutes in. Might be a moment to step in.",
        "Went quiet, no activity for 11 minutes. Stalled, or did you step away?",
      ]);
    });
  });
});

describe("a time kept while this computer's clock was an hour ahead", () => {
  it("does not silence the watches of a session at work", () => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-waiting-"));
    temporary.push(directory);
    for (const [event, arrives] of [
      [begin(0), 0],
      [call(60), 60],
      [notify(3_600, "idle_prompt"), 120],
      ...[300, 360, 420].map((second) => [fails(second), second] as const),
    ] as const) {
      appendLocalEvents([event], directory, BASE + arrives * 1_000);
    }
    const settings = { notifications: DEFAULT_NOTIFICATION_SETTINGS } as SettingsDocument;
    const fired = sweepLocalInterventions(settings, { directory, nowMs: BASE + 480_000 });
    expect(fired.map((fire) => fire.kind)).toContain("stuck_loop");
  });

  it.each<[string, Array<[SessionEvent, number]>]>([
    ["the session ended then", [[finish(3_600), 20]]],
    ["the session worked then and ended after the clock was set right", [[call(3_600), 15], [finish(20), 20]]],
  ])("does not make old numbers news when %s and is only opened again", (_name, before) => {
    const directory = mkdtempSync(join(tmpdir(), "seorak-waiting-"));
    temporary.push(directory);
    for (const [event, arrives] of [
      [begin(0), 0],
      ...[8, 9, 10].map((second) => [fails(second), second] as const),
      ...before,
      [begin(80), 80],
    ] as const) {
      // The store keeps when a report arrived by this computer's clock.
      vi.useFakeTimers({ now: BASE + arrives * 1_000, toFake: ["Date"] });
      appendLocalEvents([event], directory, BASE + arrives * 1_000);
    }
    const settings = { notifications: DEFAULT_NOTIFICATION_SETTINGS } as SettingsDocument;
    expect(sweepLocalInterventions(settings, { directory, nowMs: BASE + 300_000 })).toEqual([]);
  });

  it("holds back no wait that starts after the clock was set right", () => {
    expect(play([begin(0), call(3_600), notify(20)], [0, 3_600, 20])).toMatchObject({ waiting: true });
  });

  it("holds back no answer that comes after the clock was set right", () => {
    expect(play([begin(0), notify(3_600), call(20)], [0, 3_600, 20])).toMatchObject({ waiting: false });
    expect(play([begin(0), notify(3_600), begin(20)], [0, 3_600, 20])).toMatchObject({ waiting: false });
  });

  it("holds back no resume that comes after the clock was set right", () => {
    expect(play([begin(0), finish(3_600), begin(20)], [0, 3_600, 20])).toMatchObject({ ended: false });
  });

  it("holds back no wait that starts after a prompt typed at that time", () => {
    expect(play([begin(0), type(3_600), notify(20)], [0, 3_600, 20])).toMatchObject({ waiting: true });
  });
});

describe("the end reasons in the overview and the developer model", () => {
  const outcomes = (events: SessionEvent[], second: number) => {
    const dir = mkdtempSync(join(tmpdir(), "seorak-waiting-"));
    temporary.push(dir);
    for (const event of events) appendLocalEvent(event, dir, Date.parse(event.at));
    const snapshot = buildLocalOverview({ directory: dir, rangeDays: 7, nowMs: Date.parse(at(second)) });
    const { endReasons, endedCount } = snapshot.outcomes;
    const portrait = buildLocalDeveloperModel({ directory: dir, rangeDays: 7, nowMs: Date.parse(at(second)) });
    expect(portrait.outcomes.endReasons).toEqual(endReasons);
    return { endReasons, endedCount };
  };

  it("counts no reason while the session is open again", () => {
    expect(outcomes([begin(0), call(10), finish(20), begin(30), call(40)], 41)).toEqual({
      endReasons: [],
      endedCount: 0,
    });
  });

  it("counts no reason for a session that never worked", () => {
    expect(outcomes([begin(0), finish(20)], 51)).toEqual({ endReasons: [], endedCount: 0 });
  });

  it("counts the newest reason when it has ended twice", () => {
    const cleared = { ...finish(20), reason: "clear" } as SessionEvent;
    expect(outcomes([begin(0), call(10), cleared, begin(30), call(40), finish(50)], 51)).toEqual({
      endReasons: [{ reason: "other", count: 1 }],
      endedCount: 1,
    });
  });

  it("puts reasons with equal counts in the order of their names, not of their arrival", () => {
    const ended = (sessionId: string, second: number, reason: string) =>
      [begin(second), call(second + 1), { ...finish(second + 2), reason }].map(
        (event) => ({ ...event, sessionId }) as SessionEvent,
      );
    const names = ["other", "logout", "clear"];
    const events = names.flatMap((reason, index) => ended(`session-${index}`, index * 10, reason));
    expect(outcomes(events, 51).endReasons).toEqual(
      ["clear", "logout", "other"].map((reason) => ({ reason, count: 1 })),
    );
  });
});
