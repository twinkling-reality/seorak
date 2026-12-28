/**
 * session-time.test.ts - who the seconds of a session belong to: the agent, the
 * person it waits for, or nobody. The worker folds the same cases.
 */
import { describe, expect, it } from "vitest";
import type { SessionEvent } from "@seorak/types";
import {
  emptySessionPerformanceState,
  foldSessionPerformanceEvent,
} from "../src/local-projection/performance.ts";
import { buildHumanWaits } from "../src/local-projection/wait-kinds.ts";

const T0 = Date.parse("2026-06-04T12:00:00.000Z");
const MIN = 60;

type Step = [atSeconds: number, kind: string, extra?: Record<string, unknown>];

const PROMPT = "session.prompt";
const CALL = "tool.call";
const END = "session.end";
const START = "session.start";
const COMPACT = "session.compact";
const done = (at: number): Step => [at, "session.turn", { outcome: "completed" }];
const failed = (at: number): Step => [at, "session.turn", { outcome: "failed" }];
const notice = (at: number, notificationType: string): Step => [
  at,
  "session.notification",
  { notificationType },
];
const idle = (at: number): Step => notice(at, "idle_prompt");
const approval = (at: number): Step => notice(at, "permission_prompt");
const call = (at: number, durationS?: number): Step => [
  at,
  CALL,
  durationS === undefined ? {} : { durationMs: durationS * 1000 },
];

function fold(steps: Step[]) {
  const state = emptySessionPerformanceState();
  steps.forEach(([at, kind, extra], i) => {
    const event = {
      kind,
      eventId: `e${i}`,
      sessionId: "s",
      at: new Date(T0 + at * 1000).toISOString(),
      ...(kind === CALL
        ? { toolName: "Bash", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 }
        : {}),
      ...extra,
    } as unknown as SessionEvent;
    foldSessionPerformanceEvent(state, event);
  });
  return state;
}

/** Seconds as [work, wait, idle, number of waits]. */
function split(...steps: Step[]): [number, number, number, number] {
  const s = fold(steps);
  return [s.agentWorkingMs / 1000, s.waitingOnHumanMs / 1000, s.idleMs / 1000, s.waitTransitions];
}

describe("the time of a session while it waits for the person", () => {
  it.each<[string, Step[], [number, number, number, number]]>([
    // The minute until the idle notification was counted as the agent's work.
    ["an idle notification keeps the wait that the end of the turn began",
      [[0, PROMPT], done(60), idle(120), [180, PROMPT]], [60, 120, 0, 1]],
    ["so does an approval notification",
      [[0, PROMPT], done(60), approval(66), [180, PROMPT]], [60, 120, 0, 1]],
    ["a repeated notification keeps the wait too",
      [[0, PROMPT], approval(60), approval(120), idle(180), call(240)], [60, 180, 0, 1]],
    ["another kind of notification changes nothing",
      [[0, PROMPT], done(60), notice(90, "other"), [180, PROMPT]], [60, 120, 0, 1]],
    ["a notification that waits for nobody is ordinary time",
      [[0, PROMPT], notice(30, "other"), call(60)], [60, 0, 0, 0]],
    ["a compaction while it waits is part of the wait",
      [[0, PROMPT], done(60), [100, COMPACT], [180, PROMPT]], [60, 120, 0, 1]],
    ["so is a resumed session",
      [[0, PROMPT], done(60), [100, START], [180, PROMPT]], [60, 120, 0, 1]],
  ])("%s", (_name, steps, expected) => {
    expect(split(...steps)).toEqual(expected);
  });

  it.each<[string, Step[], [number, number, number, number]]>([
    ["ends where the approved call began", [[0, PROMPT], approval(60), call(240, 50)], [110, 130, 0, 1]],
    ["ends with the call when its duration is unknown", [[0, PROMPT], approval(60), call(240)], [60, 180, 0, 1]],
    // A duration that reaches back before the notification was measured from the
    // question on, so it holds the wait itself and cannot say when the call began.
    ["ends with the call when its duration holds the wait", [[0, PROMPT], approval(60), call(250, 196)], [60, 190, 0, 1]],
    ["ends where a call began that followed the notification at once", [[0, PROMPT], approval(60), call(90, 30)], [90, 0, 0, 1]],
    ["that an ended turn began is confirmed by its notification",
      [[0, PROMPT], done(60), approval(66), call(180, 20)], [80, 100, 0, 1]],
    ["leaves a call of more than five minutes idle, as without a wait",
      [[0, PROMPT], approval(60), call(120 + 6 * MIN, 6 * MIN)], [60, 60, 360, 1]],
    ["ends with the turn when the person said no", [[0, PROMPT], approval(60), done(100), [130, PROMPT]], [60, 70, 0, 2]],
    ["ends with a failed turn, which begins no wait", [[0, PROMPT], approval(60), failed(100), [130, PROMPT]], [90, 40, 0, 1]],
  ])("an approval wait %s", (_name, steps, expected) => {
    expect(split(...steps)).toEqual(expected);
  });

  it.each<[string, Step[], [number, number, number, number]]>([
    ["a call", [[0, PROMPT], done(60), call(100, 10)], [100, 0, 0, 0]],
    ["a call after a notification that asks for nobody",
      [[0, PROMPT], done(60), notice(66, "other"), call(180, 20)], [180, 0, 0, 0]],
    ["a call after more than five minutes", [[0, PROMPT], done(60), call(60 + 6 * MIN)], [60, 0, 360, 0]],
    ["a call after a compaction", [[0, PROMPT], done(60), [90, COMPACT], call(100)], [100, 0, 0, 0]],
    ["another turn", [[0, PROMPT], done(60), done(100), [130, PROMPT]], [100, 30, 0, 1]],
    ["a failed turn", [[0, PROMPT], done(60), failed(100), [130, PROMPT]], [130, 0, 0, 0]],
  ])("the end of a turn was no wait when the agent goes on by itself: %s", (_name, steps, expected) => {
    expect(split(...steps)).toEqual(expected);
  });

  it("is work up to exactly five minutes and idle up to exactly thirty without a wait", () => {
    expect(split([0, PROMPT], call(5 * MIN))).toEqual([300, 0, 0, 0]);
    expect(split([0, PROMPT], call(5 * MIN + 1))).toEqual([0, 0, 301, 0]);
    expect(split([0, PROMPT], call(30 * MIN))).toEqual([0, 0, 1800, 0]);
    expect(split([0, PROMPT], call(30 * MIN + 1))).toEqual([0, 0, 0, 0]);
  });

  it("counts a wait of exactly thirty minutes and leaves out a longer one", () => {
    expect(split(done(0), [30 * MIN, PROMPT])).toEqual([0, 1800, 0, 1]);
    expect(split(done(0), idle(60), [30 * MIN + 1, PROMPT], call(30 * MIN + 11))).toEqual([10, 0, 0, 0]);
    expect(split(approval(0), call(31 * MIN + 20, 20))).toEqual([20, 0, 0, 0]);
  });

  it("gives the time between a wait and the end of the session to nobody", () => {
    expect(split([0, PROMPT], done(60), [100, END])).toEqual([60, 0, 0, 0]);
    expect(split([0, PROMPT], approval(60), [100, END])).toEqual([60, 0, 0, 0]);
    expect(split([0, PROMPT], done(60), [100, END], [110, START], [130, PROMPT])).toEqual([90, 0, 0, 0]);
  });

  it("gives the same seconds whatever the order of events at the same time", () => {
    expect(split([0, PROMPT], idle(60), done(60), [100, PROMPT])).toEqual([60, 40, 0, 2]);
    expect(split([0, PROMPT], done(60), idle(60), [100, PROMPT])).toEqual([60, 40, 0, 1]);
  });
});

describe("the waits of a window by kind", () => {
  const waitsBy = (agent: string, ...sessions: Step[][]) =>
    buildHumanWaits(sessions.map((steps) => ({ agent, stats: fold(steps) })));
  const waitsOf = (...sessions: Step[][]) => waitsBy("claude-code", ...sessions);
  const none = { count: 0, totalMs: 0, medianMs: null, overLimit: 0, droppedCount: 0 };

  it("names a wait by what confirmed it first", () => {
    expect(waitsOf([[0, PROMPT], done(10), idle(70), approval(80), [110, PROMPT]])).toEqual({
      sessionsObserved: 1,
      approval: none,
      idlePrompt: { ...none, count: 1, totalMs: 100_000 },
      turnEnd: none,
    });
    expect(waitsOf([done(10), approval(16), idle(70), call(80, 10)]).approval).toEqual({
      ...none,
      count: 1,
      totalMs: 60_000,
    });
    expect(waitsOf([done(10), [30, PROMPT]]).turnEnd).toEqual({ ...none, count: 1, totalMs: 20_000 });
  });

  it("is null when no session reported a turn or a notification", () => {
    const unseen = { sessionsObserved: 0, approval: null, idlePrompt: null, turnEnd: null };
    expect(waitsOf()).toEqual(unseen);
    expect(waitsOf([[0, PROMPT], call(10), [100, PROMPT], [200, END]])).toEqual(unseen);
    expect(buildHumanWaits([{ agent: "claude-code", stats: undefined }])).toEqual(unseen);
  });

  it("counts a session that reported a turn and never waited", () => {
    expect(waitsOf([[0, PROMPT], failed(5)], [[0, PROMPT], call(10)])).toEqual({
      sessionsObserved: 1,
      approval: none,
      idlePrompt: none,
      turnEnd: none,
    });
  });

  it("counts a session that reported a notification and no turn", () => {
    expect(waitsOf([[0, PROMPT], approval(10), call(40, 5)])).toEqual({
      sessionsObserved: 1,
      approval: { ...none, count: 1, totalMs: 25_000 },
      idlePrompt: none,
      // Claude Code set up before Seorak read its Stop hook reports no end of a turn.
      turnEnd: null,
    });
  });

  it("is null for a kind that no agent in the window reports", () => {
    // It asks for permission, and says nothing when a turn ends.
    const approvals: Step[] = [[0, PROMPT], approval(10), call(40, 5)];
    const seen = { ...none, count: 1, totalMs: 25_000 };
    expect(waitsBy("gemini-cli", approvals)).toEqual({
      sessionsObserved: 1,
      approval: seen,
      idlePrompt: null,
      turnEnd: null,
    });
    expect(waitsBy("own-agent", [[0, PROMPT], done(10), [30, PROMPT]])).toEqual({
      sessionsObserved: 1,
      approval: null,
      idlePrompt: null,
      turnEnd: { ...none, count: 1, totalMs: 20_000 },
    });
    // An open ingest sender can call its agent anything, a name every object has too.
    expect(waitsBy("constructor", [[0, PROMPT], notice(10, "other")])).toEqual({
      sessionsObserved: 1,
      approval: null,
      idlePrompt: null,
      turnEnd: null,
    });
    // One session of an agent that reports every kind makes the zero of the others true.
    expect(
      buildHumanWaits([
        { agent: "gemini-cli", stats: fold(approvals) },
        { agent: "claude-code", stats: fold([[0, PROMPT], done(5)]) },
      ]),
    ).toEqual({ sessionsObserved: 2, approval: seen, idlePrompt: none, turnEnd: none });
  });

  it("is zero for a kind that a session reported and that was no wait in the end", () => {
    expect(waitsBy("own-agent", [approval(10), [40, END]], [failed(5)], [idle(5)])).toEqual({
      sessionsObserved: 3,
      approval: none,
      idlePrompt: none,
      turnEnd: none,
    });
  });

  it("leaves out a stored state that did not keep its waits", () => {
    const { waits: _waits, ...older } = fold([done(0), [10, PROMPT]]);
    const newer = fold([done(0), [30, PROMPT]]);
    const stored = [older, newer].map((stats: Partial<typeof newer>) => ({ agent: "claude-code", stats }));
    expect(buildHumanWaits(stored)).toMatchObject({
      sessionsObserved: 1,
      turnEnd: { count: 1, totalMs: 30_000 },
    });
  });

  it("states a median from five waits on and counts a wait over the limit apart", () => {
    const waited = (...seconds: number[]) =>
      waitsOf(...seconds.map((s): Step[] => [done(0), [s, PROMPT]])).turnEnd;
    expect(waited(10, 20, 30, 40)).toMatchObject({ count: 4, totalMs: 100_000, medianMs: null });
    expect(waited(50, 20, 30, 10, 40)).toMatchObject({ count: 5, medianMs: 30_000 });
    expect(waited(10, 20, 30, 40, 31 * MIN)).toEqual({
      ...none,
      count: 4,
      totalMs: 100_000,
      overLimit: 1,
    });
  });

  it("keeps the count and the total of waits that it does not keep one by one", () => {
    const many = Array.from({ length: 205 }, (_, i): Step[] => [
      done(i * 100),
      [i * 100 + (i < 200 ? 10 : 50), PROMPT],
    ]).flat();
    expect(fold(many).waits?.turnEnd?.ms).toHaveLength(200);
    expect(waitsOf(many).turnEnd).toEqual({
      ...none,
      count: 205,
      totalMs: 2_250_000,
      medianMs: 10_000,
      droppedCount: 5,
    });
  });
});
