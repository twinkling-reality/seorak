/**
 * One model reply is one turn of context depth. Its usage reaches the store with its
 * first call only, so the calls after it carry none, or a few late output tokens. They
 * still belong to that turn, and never to a turn of another agent.
 */
import { describe, expect, it } from "vitest";
import {
  countedOnceEventId,
  resolveCapabilities,
  type SessionEvent,
  type ToolCallEvent,
} from "@seorak/types";
import {
  buildPerformanceSnapshot,
  emptySessionPerformanceState,
  foldSessionPerformanceEvent,
  type SessionPerformanceState,
} from "../src/local-projection/performance.ts";

const T0 = Date.parse("2026-12-20T09:00:00.000Z");
const MINUTE = 60_000;
let next = 0;

/** Input, output, cache read, cache write. */
type Usage = readonly [number, number, number, number];
const NOTHING_NEW: Usage = [0, 0, 0, 0];

function call(
  minute: number,
  usage: Usage,
  more: Partial<ToolCallEvent> & { subagent?: string; id?: string; noModels?: boolean } = {},
): SessionEvent {
  const { subagent, id, noModels, ...fields } = more;
  const uuid = `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`;
  const [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens] = usage;
  const tokens = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd: 0 };
  return {
    kind: "tool.call",
    eventId: id ?? countedOnceEventId(uuid, subagent),
    sessionId: "s1",
    at: new Date(T0 + minute * MINUTE).toISOString(),
    toolName: "Read",
    ...tokens,
    ...(noModels ? {} : { models: [{ model: "claude-opus-5-5", ...tokens }] }),
    ...fields,
  };
}

function fold(events: readonly SessionEvent[]): SessionPerformanceState {
  const state = emptySessionPerformanceState();
  for (const event of events) foldSessionPerformanceEvent(state, event);
  return state;
}

const snapshot = (stats: SessionPerformanceState) =>
  buildPerformanceSnapshot({
    sessions: [
      {
        sessionId: "s1",
        repoId: "r1",
        project: "p",
        agent: "claude-code",
        capabilities: resolveCapabilities("claude-code"),
        measuredWork: true,
        billableTokens: null,
        costUsd: undefined,
        editCalls: 1,
        stats,
      },
    ],
    exploration: {
      readCalls: 0,
      editCalls: 0,
      priorReadCalls: 0,
      priorEditCalls: 0,
      daily: new Map(),
      byRepo: new Map(),
      priorByRepo: new Map(),
    },
    projectLabels: new Map(),
    shipBySession: new Map(),
    survivalFateBySession: new Map(),
    filesBySession: new Map(),
  });

/** Per band: turns, edits, results seen, errors, checks run, output tokens. */
function bands(state: SessionPerformanceState): Record<string, readonly number[]> {
  return Object.fromEntries(
    Object.entries(state.bands).map(([id, band]) => [
      id,
      [
        band.turns,
        band.edits,
        band.erroredReturned,
        band.errored,
        band.verificationRuns,
        Object.values(band.models).reduce((sum, model) => sum + model.output, 0),
      ],
    ]),
  );
}

describe("the calls of one reply", () => {
  it("are one turn, with every edit, error and check in its band", () => {
    const state = fold([
      call(0, [5, 300, 100_000, 900], { errored: false }),
      call(1, NOTHING_NEW, { errored: true }),
      call(2, NOTHING_NEW, { toolName: "Edit", errored: false }),
      call(3, NOTHING_NEW, {
        toolName: "Bash",
        errored: false,
        verificationKind: "test",
        verificationPassed: true,
      }),
    ]);

    expect(bands(state)).toEqual({ "80k_150k": [1, 1, 4, 1, 1, 300] });
  });

  it("stay one turn when a later call brings the output the first one could not see", () => {
    const state = fold([call(0, [5, 8, 100_000, 900]), call(1, [0, 640, 0, 0])]);

    expect(bands(state)).toEqual({ "80k_150k": [1, 0, 0, 0, 0, 648] });
  });

  it("belong to no turn without one before them, and need not name a model to join it", () => {
    const noRowsYet = { noModels: true, toolName: "Edit" } as const;
    expect(bands(fold([call(0, NOTHING_NEW, noRowsYet)]))).toEqual({});
    expect(bands(fold([call(0, NOTHING_NEW, { toolName: "Edit" })]))).toEqual({});
    expect(
      bands(fold([call(0, [5, 300, 100_000, 900]), call(1, NOTHING_NEW, noRowsYet)])),
    ).toEqual({ "80k_150k": [1, 1, 0, 0, 0, 300] });
  });

  it("do not take in a call whose usage could not be read", () => {
    const unread = { id: "u0-00000000-0000-4000-8000-000000000000", noModels: true } as const;
    const state = fold([
      call(0, [5, 300, 100_000, 900]),
      call(1, NOTHING_NEW, { ...unread, toolName: "Edit" }),
      call(2, NOTHING_NEW, { toolName: "Edit" }),
    ]);
    expect(bands(state)).toEqual({ "80k_150k": [1, 1, 0, 0, 0, 300] });
  });
});

describe("the calls of a subagent", () => {
  it("join its own last turn, also when others work at the same time", () => {
    const edit = { toolName: "Edit" } as const;
    const state = fold([
      call(0, [5, 10, 200_000, 900]),
      call(1, [5, 20, 10_000, 900], { subagent: "aaaaaaaa" }),
      call(2, [5, 30, 50_000, 900], { subagent: "11111111" }),
      call(3, NOTHING_NEW, { ...edit, subagent: "aaaaaaaa" }),
      call(4, NOTHING_NEW, edit),
      call(5, NOTHING_NEW, { ...edit, subagent: "11111111" }),
      call(6, NOTHING_NEW, { ...edit, subagent: "bbbbbbbb" }),
    ]);

    expect(bands(state)).toEqual({
      "150k_plus": [1, 1, 0, 0, 0, 10],
      lt_30k: [1, 1, 0, 0, 0, 20],
      "30k_80k": [1, 1, 0, 0, 0, 30],
    });
  });

  it("neither hide nor invent an expired cache of the main agent", () => {
    const hidden = fold([
      call(0, [5, 10, 40_000, 900]),
      call(8, [5, 10, 40_000, 900], { subagent: "aaaaaaaa" }),
      call(10, [5, 10, 0, 41_000]),
    ]);
    expect([hidden.cacheExpiryCount, hidden.cacheExpiryWriteTokens]).toEqual([1, 41_000]);

    const invented = fold([
      call(0, [5, 10, 40_000, 900]),
      call(8, [5, 10, 0, 30_000], { subagent: "aaaaaaaa" }),
    ]);
    expect([invented.cacheExpiryCount, invented.cacheEligibleTurns]).toEqual([0, 0]);
  });

  it("have a cache of their own that can expire", () => {
    const state = fold([
      call(0, [5, 10, 0, 30_000], { subagent: "aaaaaaaa" }),
      call(9, [5, 10, 0, 31_000], { subagent: "aaaaaaaa" }),
    ]);
    expect([state.cacheExpiryCount, state.cacheExpiryWriteTokens]).toEqual([1, 31_000]);
  });

  it("are remembered for the 32 subagents seen last, and a forgotten one joins no turn", () => {
    const key = (n: number) => n.toString(16).padStart(8, "0");
    const events = Array.from({ length: 40 }, (_, n) =>
      call(n, [5, 1, 100_000, 900], { subagent: key(n) }),
    );
    const state = fold([
      ...events,
      call(41, NOTHING_NEW, { subagent: key(0), toolName: "Edit" }),
      call(42, NOTHING_NEW, { subagent: key(39), toolName: "Edit" }),
    ]);

    expect(Object.keys(state.subagentTurns ?? {})).toHaveLength(32);
    expect(bands(state)).toEqual({ "80k_150k": [40, 1, 0, 0, 0, 40] });
  });

  it("are seen again with every call that joins their turn", () => {
    // Keys of digits alone, which an object would sort by value and not by age.
    const key = (n: number) => String(10_000_000 + n);
    const turn = (n: number) => call(n, [5, 1, 100_000, 900], { subagent: key(n) });
    const state = fold([
      ...Array.from({ length: 32 }, (_, n) => turn(32 - n)),
      call(33, NOTHING_NEW, { subagent: key(32), toolName: "Edit" }),
      turn(40),
      call(41, NOTHING_NEW, { subagent: key(32), toolName: "Edit", errored: false }),
      call(42, NOTHING_NEW, { subagent: key(31), toolName: "Edit" }),
    ]);
    expect(bands(state)).toEqual({ "80k_150k": [33, 2, 1, 0, 0, 33] });
  });
});

describe("a call whose usage is left out", () => {
  /** One entry per call: the call, and whether its usage counts. */
  function foldSome(calls: readonly (readonly [SessionEvent, boolean])[]): SessionPerformanceState {
    const state = emptySessionPerformanceState();
    for (const [event, counts] of calls) foldSessionPerformanceEvent(state, event, !counts);
    return state;
  }

  it("opens no turn, and a reply that was open before it takes no further call", () => {
    const edit = { toolName: "Edit" } as const;
    const state = foldSome([
      [call(0, [5, 10, 200_000, 900]), true],
      [call(1, [5, 20, 10_000, 900], { subagent: "aaaaaaaa" }), true],
      [call(2, [9, 9, 100_000, 9], edit), false],
      [call(3, NOTHING_NEW, edit), true],
      [call(4, [0, 640, 0, 0], { ...edit, subagent: "aaaaaaaa" }), true],
    ]);

    expect(bands(state)).toEqual({
      "150k_plus": [1, 0, 0, 0, 0, 10],
      lt_30k: [1, 0, 0, 0, 0, 20],
    });
    expect([state.toolCallCount, state.sawEdit]).toEqual([5, true]);
  });

  it("leaves nothing to measure a pause from", () => {
    const state = foldSome([
      [call(0, [5, 10, 40_000, 900]), true],
      [call(8, [5, 10, 40_000, 900]), false],
      [call(10, [5, 10, 0, 41_000]), true],
      [call(20, [5, 10, 0, 42_000]), true],
    ]);
    expect([state.cacheEligibleTurns, state.cacheExpiryCount, state.cacheExpiryWriteTokens]).toEqual(
      [1, 1, 42_000],
    );
  });

  it("before the first edit leaves the tokens up to it unmeasured, and after it does not", () => {
    const edit = (minute: number) => call(minute, NOTHING_NEW, { toolName: "Edit" });
    const before = foldSome([
      [call(0, [5, 300, 100_000, 900]), false],
      [call(1, [5, 300, 100_000, 900]), true],
      [edit(2), true],
    ]);
    const after = foldSome([
      [call(0, [5, 300, 100_000, 900]), true],
      [edit(1), true],
      [call(2, [5, 300, 100_000, 900]), false],
    ]);
    const explorationOf = (state: SessionPerformanceState) =>
      snapshot(state).exploration;

    expect(explorationOf(before)).toMatchObject({
      medianCallsToFirstEdit: 2,
      medianTokensToFirstEdit: null,
      sessionsWithTokensToFirstEdit: 0,
      byProject: [{ medianTokensToFirstEdit: null, sessionsWithTokensToFirstEdit: 0 }],
    });
    expect(explorationOf(after)).toMatchObject({
      medianCallsToFirstEdit: 1,
      medianTokensToFirstEdit: 101_205,
      sessionsWithTokensToFirstEdit: 1,
    });
  });
});

describe("a call whose id does not say that replies are counted once", () => {
  it("is a turn whenever it brought tokens, and in no band when it brought none", () => {
    const own = { id: "run-17/step-4" };
    const state = fold([
      call(0, [5, 300, 100_000, 900], own),
      call(1, [0, 70, 0, 0], own),
      call(2, NOTHING_NEW, { ...own, toolName: "Edit" }),
    ]);

    expect(bands(state)).toEqual({
      "80k_150k": [1, 0, 0, 0, 0, 300],
      lt_30k: [1, 0, 0, 0, 0, 70],
    });
  });

  it("is no turn that a call of a reply counted once could join", () => {
    const state = fold([
      call(0, [5, 300, 100_000, 900], { id: "run-17/step-4" }),
      call(1, NOTHING_NEW, { toolName: "Edit" }),
    ]);
    expect(bands(state)).toEqual({ "80k_150k": [1, 0, 0, 0, 0, 300] });
  });
});

describe("the cache of an agent", () => {
  /** A turn that writes 1,000 tokens to the cache, `oneHour` of them for one hour. */
  const wrote = (minute: number, oneHour?: number, subagent?: string) => {
    const tokens = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1000, costUsd: 0 };
    const kept = oneHour === undefined ? {} : { cacheWrite1hTokens: oneHour };
    return call(minute, [0, 0, 0, 1000], {
      models: [{ model: "claude-opus-5-5", ...tokens, ...kept }],
      ...(subagent === undefined ? {} : { subagent }),
    });
  };
  const read = (minute: number) => call(minute, [0, 0, 1000, 0]);
  const expiries = (...events: SessionEvent[]) => fold(events).cacheExpiryCount;

  it("expires after the time that the turn before it wrote for", () => {
    expect(expiries(wrote(0, 1000), wrote(59, 1000))).toBe(0);
    expect(expiries(wrote(0, 1000), wrote(61, 1000))).toBe(1);
    expect(expiries(wrote(0, 0), wrote(6, 0))).toBe(1);
    expect(expiries(wrote(0), wrote(6))).toBe(1);
    expect(expiries(wrote(0, 1000), wrote(10, 0), wrote(20, 1000))).toBe(1);
    expect(expiries(wrote(0, 1000), wrote(10), wrote(20, 1000))).toBe(1);
  });

  it("lives on as long as it did after a turn that only read", () => {
    expect(expiries(wrote(0, 1000), read(50), wrote(100, 1000))).toBe(0);
    expect(expiries(wrote(0, 1000), read(50), wrote(111, 1000))).toBe(1);
    expect(expiries(wrote(0, 0), read(4), wrote(10, 0))).toBe(1);
  });

  it("has the life of nobody's turn after a call whose usage is left out", () => {
    const state = emptySessionPerformanceState();
    foldSessionPerformanceEvent(state, wrote(0, 1000));
    foldSessionPerformanceEvent(state, call(1, NOTHING_NEW), true);
    for (const event of [read(2), wrote(10, 0)]) foldSessionPerformanceEvent(state, event);
    expect(state.cacheExpiryCount).toBe(1);
  });

  it("is another one for each subagent", () => {
    expect(
      expiries(wrote(0, 1000), wrote(1, 0, "aaaaaaaa"), wrote(20, 1000), wrote(21, 0, "aaaaaaaa")),
    ).toBe(1);
    expect(expiries(wrote(0, 0), wrote(1, 1000, "aaaaaaaa"), wrote(30, 0, "aaaaaaaa"))).toBe(0);
  });

  it("costs what the write behind it costs, and so does its band", () => {
    const state = fold([wrote(0, 0), wrote(10, 400)]);
    // Opus 5.5 takes 4 $ for a million tokens of input: 5 $ to keep them for five minutes, 8 $
    // for one hour.
    const { cacheExpiry, bands: depth } = snapshot(state).contextDepth!;
    expect(cacheExpiry!.estimatedCostUsd).toBeCloseTo((600 * 5 + 400 * 8) / 1e6, 12);
    expect(depth.find((band) => band.turns > 0)!.pricedCostUsd).toBeCloseTo((1600 * 5 + 400 * 8) / 1e6, 12);
  });
});
