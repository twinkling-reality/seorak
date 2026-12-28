/**
 * check-recovery.test.ts - what it takes to get a failed check to pass again. The
 * worker holds the same rules and the same cases.
 */
import { describe, expect, it } from "vitest";
import { priceModelUsage, type SessionEvent } from "@seorak/types";
import { foldRunReceipt, openFailuresOf } from "../src/integrity/receipt.ts";
import {
  buildCheckRecovery,
  type CheckRecoverySessionInput,
} from "../src/local-projection/check-recovery.ts";
import {
  emptySessionPerformanceState,
  foldSessionPerformanceEvent,
} from "../src/local-projection/performance.ts";

const T0 = Date.parse("2026-06-04T12:00:00.000Z");
const MODEL = "claude-opus-4-8";
const priceOf = (inputTokens: number, outputTokens = 0): number =>
  priceModelUsage(MODEL, { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 })
    .costUsd;

type Step = [atSeconds: number, event: Record<string, unknown>];

const call = (at: number, extra: Record<string, unknown> = {}): Step => [
  at,
  {
    kind: "tool.call",
    toolName: "Bash",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    ...extra,
  },
];
const tokens = (inputTokens: number, model = MODEL) => ({
  inputTokens,
  models: [{ model, inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }],
});
const check = (passed: boolean) => (at: number, kind = "test", extra = {}): Step =>
  call(at, { verificationKind: kind, verificationPassed: passed, ...extra });
const pass = check(true);
const fail = check(false);
const edit = (at: number, extra = {}): Step => call(at, { toolName: "Edit", ...extra });

const eventsOf = (steps: Step[]): SessionEvent[] =>
  steps.map(
    ([at, event], i) =>
      ({
        eventId: `e${i}`,
        sessionId: "s",
        at: new Date(T0 + at * 1000).toISOString(),
        ...event,
      }) as unknown as SessionEvent,
  );

function stateOf(steps: Step[]) {
  const state = emptySessionPerformanceState();
  for (const event of eventsOf(steps)) foldSessionPerformanceEvent(state, event);
  return state;
}

const session = (steps: Step[], pricesCalls = true): CheckRecoverySessionInput => ({
  recovery: stateOf(steps).recovery,
  pricesCalls,
});

const build = (...sessions: Step[][]) => buildCheckRecovery(sessions.map((s) => session(s)));

/** A failure at 0 that passes after `seconds`, with `calls` calls after the failure. */
const loop = (seconds: number, calls: number, spend = {}): Step[] => [
  fail(0),
  ...Array.from({ length: calls - 1 }, () => edit(seconds / 2)),
  pass(seconds, "test", spend),
];
const five = (last: Step[]) =>
  build(loop(10, 2), loop(20, 3), loop(30, 4), loop(40, 5), last)!;

describe("getting back to a passing check", () => {
  it("is null when no session ran a check that said whether it passed", () => {
    expect(build()).toBeNull();
    expect(build([call(0), edit(5), call(9, { verificationKind: "test" })])).toBeNull();
  });

  it("counts a session whose checks all passed and has no loop for it", () => {
    expect(build([pass(0), edit(10), pass(20)])).toMatchObject({
      sessionsObserved: 1,
      loops: 0,
      unresolved: 0,
      byKind: [],
    });
  });

  it("ends a loop with the same kind of check and with no other", () => {
    const result = build([fail(0), edit(10), pass(20, "typecheck"), pass(30, "lint")])!;
    expect(result).toMatchObject({ loops: 0, unresolved: 1 });
    expect(result.byKind.map(({ kind, unresolved }) => [kind, unresolved])).toEqual([["test", 1]]);
    expect(build([fail(0), pass(20, "typecheck"), pass(30)])).toMatchObject({
      loops: 1,
      unresolved: 0,
    });
  });

  it("has no cost for a loop in which the usage of a call was left out", () => {
    const priced = { models: tokens(1_000).models };
    const loops = (leftOut: boolean) =>
      buildCheckRecovery(
        Array.from({ length: 5 }, () => {
          const state = emptySessionPerformanceState();
          [fail(0), edit(5), pass(10, "test", priced)].forEach(([at, event], i) =>
            foldSessionPerformanceEvent(
              state,
              {
                eventId: `e${i}`,
                sessionId: "s",
                at: new Date(T0 + at * 1000).toISOString(),
                ...event,
              } as unknown as SessionEvent,
              leftOut && i === 1,
            ),
          );
          return { recovery: state.recovery, pricesCalls: true };
        }),
      );
    expect(loops(false)).toMatchObject({ loops: 5, pricedLoops: 5, medianCostUsd: priceOf(1_000) });
    expect(loops(true)).toMatchObject({ loops: 5, pricedLoops: 0, medianCostUsd: null });
  });

  it("measures from the first failure, over every failure after it", () => {
    const result = five([fail(0), edit(20), fail(40), edit(60), fail(80), edit(90), pass(100)]);
    expect(result).toMatchObject({ loops: 5, medianActiveMsToGreen: 30_000, medianCallsToGreen: 4 });
    const last = build(...Array.from({ length: 5 }, () => [fail(0), fail(40), edit(60), pass(100)]))!;
    expect(last).toMatchObject({ medianActiveMsToGreen: 100_000, medianCallsToGreen: 3 });
  });

  it("does not count the time in which the session waited or lay idle", () => {
    const waited: Step[] = [
      fail(0),
      [10, { kind: "session.turn", outcome: "completed" }],
      [200, { kind: "session.prompt" }],
      edit(210),
      pass(210 + 600),
    ];
    expect(build(...Array.from({ length: 5 }, () => waited))!.medianActiveMsToGreen).toBe(20_000);
  });

  it("states medians from five loops on", () => {
    const four = [loop(10, 2), loop(20, 3), loop(30, 4), loop(40, 5)];
    expect(build(...four)).toMatchObject({
      loops: 4,
      medianActiveMsToGreen: null,
      medianCallsToGreen: null,
    });
    // Four loops of tests and one of another kind: the overall median, not that of a kind.
    const result = build(...four, [fail(0, "build"), pass(50, "build")])!;
    expect(result).toMatchObject({ loops: 5, medianActiveMsToGreen: 30_000 });
    expect(result.byKind).toMatchObject([
      { kind: "test", loops: 4, medianActiveMsToGreen: null },
      { kind: "build", loops: 1, medianActiveMsToGreen: null },
    ]);
  });

  it("reports a pass without an edit in between, and counts it as a loop", () => {
    expect(build([fail(0), call(5), pass(10)], [fail(0), edit(5), pass(10)])).toMatchObject({
      loops: 2,
      passedWithoutEdit: 1,
    });
    expect(build([fail(0), call(5, { toolName: "NotebookEdit" }), pass(10)])!.passedWithoutEdit).toBe(0);
    // An edit before the failure or after the pass is not in between.
    expect(build([edit(0), fail(1), pass(10), edit(11)])).toMatchObject({ passedWithoutEdit: 1 });
  });

  it("prices the calls after the failure up to the pass", () => {
    const result = build([
      fail(0, "test", tokens(9_000_000)),
      edit(5, tokens(100_000)),
      pass(10, "test", tokens(200_000)),
      call(15, tokens(7_000_000)),
    ])!;
    expect(result).toMatchObject({ pricedLoops: 1, medianCostUsd: null });
    expect(result.byKind[0]!.costUsd).toBeCloseTo(priceOf(300_000), 12);
    const many = five(loop(50, 2, tokens(1_000)));
    expect(many).toMatchObject({ loops: 5, pricedLoops: 1, medianCostUsd: null });
    const priced = build(...[1, 2, 3, 4, 5].map((n) => loop(10, 2, tokens(n * 1_000))))!;
    expect(priced.medianCostUsd).toBeCloseTo(priceOf(3_000), 12);
  });

  it("prices input, output and both kinds of cache tokens", () => {
    const used = { inputTokens: 1_000, outputTokens: 20_000, cacheReadTokens: 300_000, cacheWriteTokens: 40_000 };
    const steps = [fail(0), edit(5, { ...used, models: [{ model: MODEL, ...used }] }), pass(10)];
    expect(build(steps)!.byKind[0]!.costUsd).toBeCloseTo(priceModelUsage(MODEL, used).costUsd, 12);
  });

  it("prices the part of the writes that is kept for one hour", () => {
    const wrote = (cacheWrite1hTokens?: number) => {
      const used = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000 };
      const kept = cacheWrite1hTokens === undefined ? {} : { cacheWrite1hTokens };
      return { ...used, models: [{ model: MODEL, ...used, ...kept }] };
    };
    // Opus 4.8: 6.25 $ for five minutes and 10 $ for one hour.
    const result = build([fail(0), edit(5, wrote(1_000_000)), call(6, wrote(0)), pass(10, "test", wrote())])!;
    expect(result.byKind[0]!.costUsd).toBeCloseTo(10 + 6.25 + 6.25, 12);
  });

  it("does not price a model with the name of a member of every object", () => {
    for (const model of ["constructor", "__proto__"]) {
      expect(build([fail(0), edit(5, tokens(5, model)), pass(10)])).toMatchObject({ loops: 1, pricedLoops: 0 });
    }
  });

  it("gives a call that lies in the loops of two kinds to both", () => {
    const result = build([
      fail(0, "test"),
      fail(1, "lint"),
      edit(5, tokens(100_000)),
      pass(10, "lint"),
      pass(11, "test"),
    ])!;
    expect(result.byKind.map((k) => [k.kind, k.costUsd])).toEqual([
      ["test", priceOf(100_000)],
      ["lint", priceOf(100_000)],
    ]);
  });

  it("does not price a loop that it can price in part only", () => {
    const partly = (extra: Record<string, unknown>) =>
      build([fail(0), edit(5, tokens(100_000)), call(6, extra), pass(10)])!;
    expect(partly({}).pricedLoops).toBe(1);
    expect(partly(tokens(5, "not-on-the-price-list")).pricedLoops).toBe(0);
    expect(partly({ costUsd: 0.5 }).pricedLoops).toBe(0);
    expect(partly({ inputTokens: 5 }).byKind[0]!.costUsd).toBeNull();
    const steps = [fail(0), edit(5, tokens(100_000)), pass(10)];
    expect(buildCheckRecovery([session(steps, false)])).toMatchObject({ loops: 1, pricedLoops: 0 });
  });

  it("keeps the count of loops that it does not keep one by one", () => {
    const many = Array.from({ length: 103 }, (_, i): Step[] => [
      fail(i * 100),
      pass(i * 100 + 10),
    ]).flat();
    expect(session(many).recovery?.test?.loops).toHaveLength(100);
    expect(build(many)).toMatchObject({
      loops: 103,
      passedWithoutEdit: 103,
      droppedCount: 3,
      medianActiveMsToGreen: 10_000,
    });
  });

  it("leaves open the checks that the receipt of the same run leaves open", () => {
    // An open ingest sender can say how a check ended with `errored` alone, or say both.
    const said = (extra: object) => (at: number, kind: string): Step => check(true)(at, kind, extra);
    const steps = [
      pass,
      fail,
      call,
      edit,
      said({ errored: true }),
      said({ errored: true, verificationPassed: undefined }),
      said({ errored: false, verificationPassed: undefined }),
    ];
    const kinds = ["test", "build", "typecheck", "lint"];
    let seed = 7;
    const pick = <T>(of: readonly T[]): T => {
      seed = (seed * 48_271) % 2_147_483_647;
      return of[seed % of.length]!;
    };
    let runsLeftOpen = 0;
    for (let run = 0; run < 500; run += 1) {
      const history = Array.from({ length: 8 }, (_, at): Step => {
        const step = pick(steps);
        const kind = pick(kinds);
        // A check whose result is unknown opens and closes nothing in either.
        if (step === call) return call(at, { verificationKind: kind });
        return step === edit ? edit(at) : (step as typeof pass)(at, kind);
      });
      const { recovery = {} } = session(history);
      const open = kinds.filter((kind) => recovery[kind as keyof typeof recovery]?.open);
      expect(open).toEqual(openFailuresOf(foldRunReceipt(eventsOf(history))));
      if (open.length > 0) runsLeftOpen += 1;
    }
    expect(runsLeftOpen).toBeGreaterThan(100);
  });
});

describe("the tokens of a model with the name of a member of every object", () => {
  // The wire refuses "__proto__", the log of a plane may still hold it.
  it.each(["constructor", "toString", "__proto__"])("counts %s like any other name", (model) => {
    const used = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 };
    const globals = Object.getOwnPropertyNames(Object);
    const counted = (name: string): string => {
      const paid = { ...used, models: [{ model: name, ...used }] };
      // The cache has expired between the second call and the third.
      return JSON.stringify(stateOf([call(0, paid), call(5, paid), call(4_000, paid)]));
    };
    expect(counted(model)).toBe(counted("some-model").replaceAll('"some-model"', `"${model}"`));
    expect(counted("some-model")).toContain('"cacheExpiryModels":{"some-model":4}');
    expect(Object.getOwnPropertyNames(Object)).toEqual(globals);
  });
});

describe("a line that proves a second kind", () => {
  const cycles = (steps: Step[]) => {
    const state = emptySessionPerformanceState();
    steps.forEach(([at, event], i) =>
      foldSessionPerformanceEvent(state, {
        eventId: `e${i}`,
        sessionId: "s",
        at: new Date(T0 + at * 1000).toISOString(),
        ...event,
      } as unknown as SessionEvent),
    );
    return state;
  };
  const both = { alsoPassedKinds: ["lint"] };

  it("ends the loop and the cycle of that kind, and counts no first try for it", () => {
    const state = cycles([fail(0, "lint"), edit(10), pass(20, "test", both)]);
    expect(state.recovery?.lint?.open).toBeUndefined();
    expect(state.recovery?.lint?.loops).toMatchObject([{ ms: 20_000, calls: 2 }]);
    expect(state.verifyPending.lint).toBeUndefined();
    expect(state.verifyCyclesByKind).toEqual({ lint: [1] });
    expect(state.verifyFirstTryByKind).toEqual({ test: 1 });
  });

  it("does so when its own kind has no known result", () => {
    const state = cycles([fail(0, "lint"), edit(10), call(20, { verificationKind: "test", ...both })]);
    expect(state.recovery?.lint?.loops).toHaveLength(1);
    expect(state.verifyCyclesByKind).toEqual({ lint: [1] });
    expect(state.verifyFirstTryByKind).toEqual({});
  });

  it("changes nothing without an open failure", () => {
    expect(cycles([pass(0, "test", both)])).toEqual(cycles([pass(0)]));
  });
});
